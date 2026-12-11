#!/usr/bin/env node
/**
 * buffer-sensor, the main runner: per (file, clang-18, level), compile the
 * stock and the sensor build, read both in post-optimisation IR per object
 * (lib/ir-read.mjs), and write sensor-v1 rows.
 *
 *   node run-sensor.mjs [--split dev|heldout] [--set erasure|negatives|l3|probe]
 *                       [--levels -O2,-O0] [--conc 2] [--limit N] [--manifest PATH]
 *   node run-sensor.mjs ... --check [--sample 10] [--check-against FILES.jsonl]
 *
 * --split heldout takes the held-out rows' id, path and fn from the corpus
 * manifest (corpus/data/corpus-manifest.json) and nothing else; a path that
 * starts with gw-corpus/ (pathBase "lab") is read under LAB.
 *
 * Needs LAB, clang-18 and LAB/gw-buffer-sensor/toggle.json (run-build-plugin.mjs).
 * Output: LAB/gw-buffer-sensor/<split>/<set>/{files.jsonl, rows.jsonl, summary.json, progress.log}.
 * Six compiles per (file, level), all through the shared cache (compileCell);
 * lib/rows.mjs says what each is for.
 *
 * --check recomputes the records of `--sample` rows (default 10), sampled by
 * sha256 of "<id>\t<level>", with every compile done afresh in a scratch
 * directory (no cache read or written) and compares them with the stored
 * records, cell keys included.
 *
 * Exit: 0 done / check held; 1 check found a mismatch; 2 a row failed for a
 * reason other than a compile error; 4 bad argument or LAB not set; 5 an input,
 * the plugin or the compiler is missing.
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { labPath } from '../../lib/lab.mjs';
import {
  compileCell, readAsm, bodyOf, controlPresent, pool, CONTROL, FLAGS, withControl, toggleArgs, cellKey, compilerVersion,
} from '../base/lib/cells.mjs';
import { compile } from '../../ai-generated/lib/ablation-cell.mjs';
import { REPO } from '../base/lib/corpus.mjs';
import { parseArgs, selectRows, rowLocation, sampleKeys } from './lib/select.mjs';
import { sensorToggle } from './lib/toggle.mjs';
import { compareBuilds } from './lib/ir-read.mjs';
import { buildRecords, comparable, CELL_NAMES } from './lib/rows.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const run = promisify(execFile);
const COMPILER = 'clang-18';
const CTL_FN = /void\s+(\w+)\s*\(\s*void\s*\)\s*\{/.exec(CONTROL)[1];
const sha = (b) => createHash('sha256').update(b).digest('hex');
const die = (code, msg) => { process.stderr.write(`run-sensor: ${msg}\n`); process.exit(code); };

const o = parseArgs(process.argv.slice(2));
if (o.error) die(o.exit, o.error);

let LAB, OUT_ROOT;
try { LAB = labPath('', { flag: 'lab' }).replace(/\/+$/, ''); OUT_ROOT = labPath('gw-buffer-sensor', { flag: 'lab' }); }
catch (e) { die(e.exitCode || 4, e.message); }

// ---- the plugin --------------------------------------------------------------
const togglePath = join(OUT_ROOT, 'toggle.json');
if (!existsSync(togglePath)) die(5, `${togglePath} is missing: run run-build-plugin.mjs first`);
const T = JSON.parse(readFileSync(togglePath, 'utf8'));
if (!existsSync(T.pluginPath)) die(5, 'the plugin named in toggle.json is not on disk');
if (sha(readFileSync(T.pluginPath)) !== T.pluginSha256) die(5, 'the plugin on disk does not match toggle.json pluginSha256');
const PLUGIN = T.pluginPath;

// ---- rows --------------------------------------------------------------------
function loadRows() {
  if (o.split === 'heldout' && o.set === 'l3h') {
    const tp = join(LAB, 'gw-corpus', 'l3-heldout', 'truth.json');
    if (!existsSync(tp)) die(5, 'LAB/gw-corpus/l3-heldout/truth.json is missing');
    const t = JSON.parse(readFileSync(tp, 'utf8'));
    return t.plants.map((p) => ({ id: p.id, path: p.labPath, pathBase: 'lab', fn: p.fn })).sort((a, b) => (a.id < b.id ? -1 : 1));
  }
  if (o.split === 'heldout' || o.set === 'erasure' || o.set === 'negatives') {
    const mpath = o.manifest || join(HERE, '..', 'corpus', 'data', 'corpus-manifest.json');
    if (!existsSync(mpath)) die(5, `manifest not found: ${mpath}`);
    return selectRows(JSON.parse(readFileSync(mpath, 'utf8')), o);
  }
  if (o.set === 'l3') {
    const tp = join(LAB, 'gw-corpus', 'l3', 'truth.json');
    if (!existsSync(tp)) die(5, 'LAB/gw-corpus/l3/truth.json is missing');
    const t = JSON.parse(readFileSync(tp, 'utf8'));
    return t.plants.map((p) => ({ id: p.id, path: p.labPath, pathBase: 'lab', fn: p.fn })).sort((a, b) => (a.id < b.id ? -1 : 1));
  }
  if (o.set === 'probe') {
    return [{ id: 'probe-positive-control', path: 'compiler/eval/generalized-wipe/buffer-sensor/probes/positive-control.c', pathBase: 'repo', fn: 'pc_target' }];
  }
  die(4, `no rows for ${o.split}/${o.set}`);
  return [];
}
const rowsAll = loadRows();
const rows = o.limit ? rowsAll.slice(0, o.limit) : rowsAll;
const absOf = (row) => { const loc = rowLocation(row); return join(loc.where === 'lab' ? LAB : REPO, loc.rel); };
for (const r of rows) if (!existsSync(absOf(r))) die(5, `input missing: ${r.id} (${r.pathBase}:${r.path})`);

const OUT = join(OUT_ROOT, o.split, o.set);
mkdirSync(OUT, { recursive: true });

// ---- one (file, level) ---------------------------------------------------------
function togglesFor(fn) {
  return {
    plain: '',
    tagAsm: sensorToggle(PLUGIN, fn, { mode: 'tag', names: true }),
    sensorAsm: sensorToggle(PLUGIN, fn),
    sensorNamesAsm: sensorToggle(PLUGIN, fn, { names: true }),
    tagIr: sensorToggle(PLUGIN, fn, { mode: 'tag', names: true, ir: true }),
    sensorIr: sensorToggle(PLUGIN, fn, { names: true, ir: true }),
  };
}

const digest = (text, exit, key, fn) => {
  if (exit !== 0 || text === null) return { exit, key, body: null, ctl: null, controlOk: false };
  const b = bodyOf(text, fn), c = bodyOf(text, CTL_FN);
  return { exit, key, body: b === null ? null : sha(b), ctl: c === null ? null : sha(c), controlOk: controlPresent(text).ok };
};

/** A compile without the cache: same argv as compileCell, in a scratch dir. */
async function fresh(src, level, toggle, scratch) {
  const compiledBytes = withControl(src);
  const version = await compilerVersion(COMPILER);
  const key = cellKey({ compiledBytes, compiler: COMPILER, version, level, flags: FLAGS, toggle });
  const dir = mkdtempSync(join(scratch, 'c-'));
  try {
    const s = join(dir, 'src.c'), out = join(dir, 'src.s');
    writeFileSync(s, compiledBytes);
    const args = [level, ...toggleArgs(toggle)];
    const text = await compile(COMPILER, args, s, out);
    if (text !== null) return { text, exit: 0, key };
    // compileCell records the exit code of a diagnostic re-run; do the same.
    let exit = 'unstable';
    try { await run(COMPILER, [...FLAGS, ...args, '-o', out, s], { timeout: 90000 }); }
    catch (e) { exit = e.killed ? 'timeout' : (typeof e.code === 'number' ? e.code : String(e.code)); }
    return { text: null, exit, key };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

async function measure(row, level, { cache = true, scratch = null } = {}) {
  const src = readFileSync(absOf(row));
  const tg = togglesFor(row.fn);
  const cells = {};
  const texts = {};
  for (const name of CELL_NAMES) {
    if (cache) {
      const c = await compileCell(src, { compiler: COMPILER, level, toggle: tg[name], fn: row.fn, variant: `gwbs:${name}` });
      const text = readAsm(c);
      texts[name] = text;
      cells[name] = digest(text, c.exit, c.key, row.fn);
    } else {
      const f = await fresh(src, level, tg[name], scratch);
      texts[name] = f.text;
      cells[name] = digest(f.text, f.exit, f.key, row.fn);
    }
  }
  // An IR listing has no assembly body: the digests of the IR cells carry exit and key only.
  for (const name of ['tagIr', 'sensorIr']) cells[name] = { ...cells[name], body: null, ctl: null, controlOk: null };
  const cmp = cells.tagIr.exit === 0 && cells.sensorIr.exit === 0 ? compareBuilds(texts.tagIr, texts.sensorIr, row.fn) : null;
  return buildRecords({ id: row.id, compiler: COMPILER, level, fn: row.fn, cells, cmp });
}

const keyOf = (id, level) => `${id}\t${level}`;
const readJsonl = (p) => readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

// ---- --check ---------------------------------------------------------------------
if (o.check) {
  const filesPath = o.checkAgainst || join(OUT, 'files.jsonl');
  const rowsPath = join(dirname(filesPath), 'rows.jsonl');
  if (!existsSync(filesPath) || !existsSync(rowsPath)) die(5, `nothing to check: ${filesPath} / rows.jsonl missing`);
  const files = readJsonl(filesPath);
  const objRows = readJsonl(rowsPath);
  const byKey = new Map(files.map((f) => [keyOf(f.id, f.level), f]));
  const rowById = new Map(rows.map((r) => [r.id, r]));
  const keys = sampleKeys([...byKey.keys()].filter((k) => rowById.has(k.split('\t')[0])), o.sample);
  const scratch = mkdtempSync(join(OUT_ROOT, 'tmp-check-'));
  let bad = 0;
  try {
    for (const k of keys) {
      const [id, level] = k.split('\t');
      const stored = byKey.get(k);
      const storedRows = objRows.filter((r) => r.id === id && r.level === level);
      const now = await measure(rowById.get(id), level, { cache: false, scratch });
      const same = comparable(stored, storedRows) === comparable(now.file, now.rows);
      process.stdout.write(`${same ? 'same    ' : 'MISMATCH'} ${id} ${level} objects=${now.file.objects} deltaObjects=${now.file.deltaObjects}\n`);
      if (!same) bad++;
    }
  } finally { rmSync(scratch, { recursive: true, force: true }); }
  process.stdout.write(`check: ${keys.length - bad}/${keys.length} recomputed without the cache agree\n`);
  process.exit(bad ? 1 : 0);
}

// ---- the run ---------------------------------------------------------------------
const jobs = [];
for (const r of rows) for (const level of o.levels) jobs.push({ row: r, level });
const progress = join(OUT, 'progress.log');
writeFileSync(progress, `${new Date().toISOString()} start ${o.split}/${o.set} jobs=${jobs.length} conc=${o.conc}\n`);
let done = 0, failed = 0;
const results = await pool(jobs, async (j) => {
  try {
    const rec = await measure(j.row, j.level);
    return rec;
  } catch (e) {
    failed++;
    appendFileSync(progress, `FAILED ${j.row.id} ${j.level}: ${String(e.message).slice(0, 300)}\n`);
    return null;
  } finally {
    done++;
    if (done % 20 === 0 || done === jobs.length) appendFileSync(progress, `${new Date().toISOString()} ${done}/${jobs.length}\n`);
  }
}, o.conc);

const ok = results.filter(Boolean);
ok.sort((a, b) => (keyOf(a.file.id, a.file.level) < keyOf(b.file.id, b.file.level) ? -1 : 1));
writeFileSync(join(OUT, 'files.jsonl'), ok.map((r) => JSON.stringify(r.file)).join('\n') + '\n');
writeFileSync(join(OUT, 'rows.jsonl'), ok.flatMap((r) => r.rows).map((x) => JSON.stringify(x)).join('\n') + '\n');

const summary = { schema: 'gw-buffer-sensor-run-v1', split: o.split, set: o.set, levels: o.levels, files: rows.length, jobs: jobs.length, failed, byLevel: {} };
for (const level of o.levels) {
  const fs = ok.filter((r) => r.file.level === level).map((r) => r.file);
  summary.byLevel[level] = {
    records: fs.length,
    compiled: fs.filter((f) => f.compiled).length,
    objects: fs.reduce((s, f) => s + f.objects, 0),
    sensed: fs.reduce((s, f) => s + f.sensed, 0),
    refused: fs.reduce((s, f) => s + f.refused, 0),
    filesWithDelta: fs.filter((f) => f.deltaObjects > 0).length,
    deltaObjects: fs.reduce((s, f) => s + f.deltaObjects, 0),
    tagInert: fs.filter((f) => f.tagInert).length,
    namesInert: fs.filter((f) => f.namesInert).length,
    controlHeld: fs.filter((f) => f.controlHeld).length,
    censusAgrees: fs.filter((f) => f.censusAgrees).length,
    asmBodyChanged: fs.filter((f) => f.asmBodyChanged).length,
  };
}
writeFileSync(join(OUT, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
appendFileSync(progress, `${new Date().toISOString()} done failed=${failed}\n`);
process.stdout.write(`${JSON.stringify(summary)}\n`);
process.exit(failed ? 2 : 0);
