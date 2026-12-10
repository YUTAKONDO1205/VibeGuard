#!/usr/bin/env node
/**
 * run-final-store.mjs -- the final-store lane (prereg.json experiments.idea2-final-store).
 *
 * Per file: two compiles of the file with the FinalStore plugin loaded at the
 * pipeline-start extension point (the IR is not changed):
 *   stock   clang-18 FLAGS <level>                                      -> the facts that decide
 *   lined   clang-18 FLAGS <level> -gline-tables-only -fno-discard-value-names
 *                                                                       -> only line/column and object names
 * joined by lib/rows.mjs joinLines (every other field must agree), the final-write
 * rule of lib/rule.mjs applied, each candidate mapped onto a base stmt-v1
 * statement, and scored (dev only) by lib/score.mjs.
 *
 *   --split dev      (default) sets r2 (720 files), l3 (the 60 L3 dev plants), cxx
 *                    (the four std::fill shapes in test/fixtures/cxx/)
 *   --split heldout  the held-out rows of corpus/data/corpus-manifest.json (id, path,
 *                    fn only); writes candidate rows to the lab and scores nothing,
 *                    unless --labels <file> names the frozen held-out labels
 *   --level -O2      (default) the level the plugin's compile runs at
 *   --conc 1         workers (prereg resources: final-store 1)
 *   --plugin <so>    libFinalStore.so (or FS_PLUGIN)
 *   --manifest <f>   (heldout) another corpus-v1 manifest, for testing the held-out path on synthetic rows
 *   --labels <f>     (heldout) score T1 against the frozen held-out labels ({labels: [{id, erasers}]})
 *   --check          recompute 10 sampled dev files without any cache and compare
 *                    with the stored per-file output; exit 1 on a mismatch
 *
 * Exit: 0 done / --check held; 1 --check mismatch; 2 finished, but a facts join
 * mismatched or a file failed for a reason other than clang refusing it; 4 bad
 * argument or LAB not set; 5 plugin, compiler or an input missing.
 *
 * Lab: $LAB/gw-final-store/{facts/ (cache), <set>-<level>/<id>.json, summary-<split>-<level>.json}.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { listR2 } from '../base/lib/corpus.mjs';
import { enumerateStmts } from '../base/lib/stmts.mjs';
import { FLAGS, pool } from '../base/lib/cells.mjs';
import { labPath } from '../../lib/lab.mjs';
import { parseArgs, pluginPath, heldOutRows, resolveRowPath, narrow, ArgError } from './lib/args.mjs';
import { joinLines, rowsOf, applyValueFilter } from './lib/rows.mjs';
import { sampleForCheck, compareOutputs, summariseDev, scoreHeldout } from './lib/summary.mjs';

const run = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const GW = resolve(HERE, '..');
const REPO = resolve(HERE, '../../../..');
const CC = 'clang-18';
const CXX = 'clang++-18';
/** The C++ flags of the repair-reach C++ harness (FLAGS with the C++ dialect). */
const CXX_FLAGS = ['-S', '-std=gnu++17', '-w', '-fcf-protection=none'];
const LINE_EXTRA = ['-gline-tables-only', '-fno-discard-value-names'];
const SCHEMA_OUT = 'final-store-file-v1';

const sha256 = (x) => createHash('sha256').update(x).digest('hex');
const die = (code, msg) => { process.stderr.write(`run-final-store: ${msg}\n`); process.exit(code); };

const versions = new Map();
async function versionOf(cc) {
  if (!versions.has(cc)) versions.set(cc, run(cc, ['--version'], { timeout: 30000 }).then((r) => r.stdout.split('\n')[0].trim()));
  return versions.get(cc);
}

function writeAtomic(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const t = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  writeFileSync(t, data);
  renameSync(t, path);
}

/**
 * One plugin compile -> the facts record (or {error}).
 * Cache key: source bytes, compiler + version, flags, level, extra args, plugin sha256, fn.
 */
async function facts(srcBytes, name, { cc, flags, level, extra, fn, plugin, pluginSha, cacheDir }) {
  const version = await versionOf(cc);
  const key = sha256([sha256(srcBytes), cc, version, JSON.stringify(flags), level, JSON.stringify(extra), pluginSha, fn].join('\0'));
  const cpath = cacheDir ? join(cacheDir, key.slice(0, 2), `${key}.json`) : null;
  if (cpath && existsSync(cpath)) return { key, cached: true, ...JSON.parse(readFileSync(cpath, 'utf8')) };
  const dir = mkdtempSync(join(tmpdir(), 'gw-fs-'));
  try {
    const src = join(dir, name);
    const out = join(dir, 'facts.json');
    writeFileSync(src, srcBytes);
    const env = { ...process.env, FS_OUT: out, FS_FN: fn };
    let exit = 0, stderr = '';
    try {
      await run(cc, [...flags, level, `-fpass-plugin=${plugin}`, ...extra, '-o', '/dev/null', src], { env, timeout: 120000, maxBuffer: 64 << 20 });
    } catch (e) {
      exit = typeof e.code === 'number' ? e.code : String(e.code || 'error');
      stderr = String(e.stderr || '').slice(0, 1000);
    }
    let entry;
    if (exit === 0 && existsSync(out)) entry = { exit: 0, record: JSON.parse(readFileSync(out, 'utf8')) };
    else entry = { exit: exit === 0 ? 'no-record' : exit, stderr, record: null };
    if (cpath && entry.exit !== 'timeout') writeAtomic(cpath, JSON.stringify(entry));
    return { key, cached: false, ...entry };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** Both compiles of one file, joined, candidate rows built. */
async function analyseFile(job, ctx) {
  const srcBytes = readFileSync(job.path);
  const isCxx = job.path.endsWith('.cpp');
  const o = { cc: isCxx ? CXX : CC, flags: isCxx ? CXX_FLAGS : FLAGS, level: ctx.level, fn: job.fn, plugin: ctx.plugin, pluginSha: ctx.pluginSha, cacheDir: ctx.cache ? ctx.cacheDir : null };
  const name = basename(job.path);
  const stock = await facts(srcBytes, name, { ...o, extra: [] });
  const lined = await facts(srcBytes, name, { ...o, extra: LINE_EXTRA });
  const out = { schema: SCHEMA_OUT, id: job.id, set: job.set, fam: job.fam || null, file: job.file, fn: job.fn, sha256: sha256(srcBytes), level: ctx.level, keys: { stock: stock.key, lined: lined.key }, cached: { stock: stock.cached, lined: lined.cached } };
  if (stock.exit !== 0 || lined.exit !== 0) {
    return { ...out, ok: false, exit: { stock: stock.exit, lined: lined.exit }, stderr: (stock.stderr || lined.stderr || '').split('\n')[0], rows: [], rowsStrict: [], mismatches: [] };
  }
  const { rec, mismatches } = joinLines(stock.record, lined.record);
  const fnFound = (rec.functions || []).some((f) => f.name === job.fn);
  const stmts = job.stmts || null;
  const rows = rowsOf(rec, { file: job.file, fn: job.fn, src: stmts ? srcBytes : null, stmts });
  const rowsStrict = rowsOf(rec, { file: job.file, fn: job.fn, src: stmts ? srcBytes : null, stmts, trailing: false });
  const f = (rec.functions || []).find((x) => x.name === job.fn);
  const objects = f ? f.objects.map((ob) => ({ idx: ob.idx, name: ob.name, bytes: ob.bytes, escaped: ob.escaped, accesses: ob.accesses.length })) : [];
  return { ...out, ok: true, fnFound, speedupLevel: stock.record.speedupLevel, mismatches, objects, rows, rowsStrict, facts: rec };
}

function readStmts(lab, id) {
  const p = join(lab, 'gw-base', 'stmts', `${id}.json`);
  return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
}

async function stmtsFor(job, lab, store) {
  if (job.set === 'r2') return readStmts(lab, job.id);
  const p = join(store, 'stmts', `${job.id}.json`);
  if (existsSync(p)) return JSON.parse(readFileSync(p, 'utf8'));
  try {
    const rec = await enumerateStmts(job.path, job.fn, { file: job.file });
    writeAtomic(p, JSON.stringify(rec));
    return rec;
  } catch (e) { return null; }
}

function devJobs(o, lab) {
  const jobs = [];
  if (o.sets.includes('r2')) {
    for (const f of listR2()) jobs.push({ set: 'r2', id: f.id, file: f.file, path: f.path, fn: f.fn, fam: f.fam });
  }
  if (o.sets.includes('l3')) {
    const tp = join(lab, 'gw-corpus', 'l3', 'truth.json');
    if (!existsSync(tp)) die(5, 'the L3 dev plants are missing (gw-corpus/l3/truth.json in LAB)');
    const t = JSON.parse(readFileSync(tp, 'utf8'));
    for (const p of t.plants) jobs.push({ set: 'l3', id: p.id, file: p.labPath, path: join(lab, p.labPath), fn: p.fn, sourceId: p.sourceId });
  }
  if (o.sets.includes('cxx')) {
    const d = join(HERE, 'test', 'fixtures', 'cxx');
    for (const n of readdirSync(d).filter((x) => x.endsWith('.cpp')).sort()) {
      jobs.push({ set: 'cxx', id: n.replace(/\.cpp$/, ''), file: `compiler/eval/generalized-wipe/final-store/test/fixtures/cxx/${n}`, path: join(d, n), fn: 'handle' });
    }
  }
  return jobs;
}

async function preflight(plugin) {
  if (!existsSync(plugin)) die(5, 'the plugin file does not exist (build it: see README)');
  for (const cc of [CC, CXX]) {
    try { await versionOf(cc); } catch { die(5, `${cc} is not runnable`); }
  }
}

async function main() {
  let o, lab, plugin;
  try {
    o = parseArgs(process.argv.slice(2));
    lab = labPath('', { flag: 'lab' }).replace(/\/+$/, '');
    plugin = pluginPath(o, process.env);
  } catch (e) { die(e.exitCode || 4, e.message); }
  await preflight(plugin);
  const pluginSha = sha256(readFileSync(plugin));
  const store = join(lab, 'gw-final-store');
  const cacheDir = join(store, 'facts');
  const ctx = { level: o.level, plugin, pluginSha, cacheDir, cache: true };
  const levelTag = o.level.replace(/^-/, '');
  const t0 = Date.now();

  if (o.check) return runCheck(o, lab, store, ctx, levelTag);

  let jobs;
  if (o.split === 'heldout') {
    let manifest;
    const mpath = o.manifest || join(GW, 'corpus', 'data', 'corpus-manifest.json');
    try { manifest = JSON.parse(readFileSync(mpath, 'utf8')); } catch { die(5, 'the corpus manifest cannot be read'); }
    let rows;
    if (o.sets[0] === 'l3h') {
      const tp = join(lab, 'gw-corpus', 'l3-heldout', 'truth.json');
      if (!existsSync(tp)) die(5, 'the held-out L3 plants are missing (gw-corpus/l3-heldout/truth.json in LAB)');
      const t = JSON.parse(readFileSync(tp, 'utf8'));
      rows = t.plants.map((p) => ({ set: 'l3h', id: p.id, file: p.labPath, path: join(lab, p.labPath), fn: p.fn, sourceId: p.sourceId }));
    } else try { rows = heldOutRows(manifest).map((r) => ({ set: 'heldout', id: r.id, file: r.path, path: resolveRowPath(r, { repo: REPO, lab }), fn: r.fn })); } catch (e) { die(e.exitCode || 5, e.message); }
    jobs = narrow(rows, o);
  } else {
    jobs = narrow(devJobs(o, lab), o);
  }

  let done = 0;
  const results = await pool(jobs, async (job) => {
    job.stmts = await stmtsFor(job, lab, store);
    const r = await analyseFile(job, ctx);
    writeAtomic(join(store, `${job.set}-${levelTag}`, `${job.id}.json`), JSON.stringify(r));
    done++;
    if (done % 50 === 0 || done === jobs.length) {
      writeAtomic(join(store, `progress-${o.split}-${levelTag}.txt`), `${done}/${jobs.length} ${new Date().toISOString()}\n`);
    }
    return { job, r };
  }, o.conc);

  const failures = results.filter((x) => !x.r.ok);
  const refused = failures.filter((x) => typeof x.r.exit.stock === 'number' && x.r.exit.stock !== 0);
  const mism = results.filter((x) => x.r.ok && x.r.mismatches.length);
  const meta = {
    split: o.split, level: o.level, pluginSha, llvm: results.find((x) => x.r.ok)?.r.facts?.llvm || null,
    files: results.length, failed: failures.length, compilerRefused: refused.length,
    otherFailures: failures.length - refused.length, joinMismatchFiles: mism.length,
    compiles: results.length * 2, wallSeconds: Math.round((Date.now() - t0) / 1000),
    cacheHits: results.reduce((n, x) => n + (x.r.cached && x.r.cached.stock ? 1 : 0) + (x.r.cached && x.r.cached.lined ? 1 : 0), 0),
  };

  if (o.split === 'heldout') {
    const hs = { meta, files: results.map((x) => ({ id: x.r.id, ok: x.r.ok, rows: x.r.rows.length, rowsFiltered: applyValueFilter(x.r.rows).length })) };
    const outPath = join(store, o.sets[0] === 'l3h' ? `summary-heldout-l3h-${levelTag}.json` : `summary-heldout-${levelTag}.json`);
    if (o.labels) {
      let doc;
      try { doc = JSON.parse(readFileSync(o.labels, 'utf8')); } catch { die(5, 'the --labels file cannot be read'); }
      const stmtsOfHeld = (id) => { const p = join(store, 'stmts', `${id}.json`); return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null; };
      hs.t1 = scoreHeldout(results.map((x) => x.r), doc, stmtsOfHeld);
      if (hs.t1.error) { writeAtomic(outPath, JSON.stringify(hs, null, 1)); die(5, hs.t1.error); }
    }
    writeAtomic(outPath, JSON.stringify(hs, null, 1));
    process.stdout.write(`${JSON.stringify(hs.t1 ? { meta, t1: { unfiltered: hs.t1.unfiltered, valueFilter: hs.t1.valueFilter } } : meta)}\n`);
    process.exit(meta.otherFailures || meta.joinMismatchFiles ? 2 : 0);
  }

  const summary = summariseDev(results.map((x) => x.r), {
    labelsDev: JSON.parse(readFileSync(join(GW, 'labels', 'data', 'labels-dev.json'), 'utf8')),
    baselineDev: JSON.parse(readFileSync(join(GW, 'base', 'data', 'baseline-dev.json'), 'utf8')),
    labelsL4: JSON.parse(readFileSync(join(GW, 'corpus', 'data', 'labels-l4.json'), 'utf8')),
    stmtsOf: (id) => readStmts(lab, id),
    cxxExpected: (id) => expectedCxxLine(id),
  });
  summary.meta = meta;
  writeAtomic(join(store, `summary-dev-${levelTag}.json`), JSON.stringify(summary, null, 1));
  process.stdout.write(`${JSON.stringify(summary.headline || {}, null, 1)}\n`);
  process.exit(meta.otherFailures || meta.joinMismatchFiles ? 2 : 0);
}

/** The line of a C++ fixture carrying the expected-candidate marker (scoring only). */
function expectedCxxLine(id) {
  const p = join(HERE, 'test', 'fixtures', 'cxx', `${id}.cpp`);
  const lines = readFileSync(p, 'utf8').split('\n');
  const k = lines.findIndex((l) => l.includes('/* expected-candidate */'));
  return k < 0 ? null : k + 1;
}

async function runCheck(o, lab, store, ctx, levelTag) {
  const dir = join(store, `r2-${levelTag}`);
  if (!existsSync(dir)) die(5, `no stored dev output to check (run the dev split at ${o.level} first)`);
  const stored = readdirSync(dir).filter((n) => n.endsWith('.json')).map((n) => JSON.parse(readFileSync(join(dir, n), 'utf8')));
  const sample = sampleForCheck(stored, o.checkN);
  const byId = new Map(listR2().map((f) => [f.id, f]));
  let bad = 0;
  for (const s of sample) {
    const f = byId.get(s.id);
    const job = { set: 'r2', id: s.id, file: f.file, path: f.path, fn: f.fn, stmts: readStmts(lab, s.id) };
    const fresh = await analyseFile(job, { ...ctx, cache: false });
    const diff = compareOutputs(s, fresh);
    if (diff.length) { bad++; process.stdout.write(`MISMATCH ${s.id}: ${diff.slice(0, 3).join('; ')}\n`); }
    else process.stdout.write(`ok ${s.id} rows=${s.rows.length}\n`);
  }
  process.stdout.write(`check: ${sample.length - bad}/${sample.length} agree\n`);
  process.exit(bad ? 1 : 0);
}

main().catch((e) => {
  if (e instanceof ArgError) die(4, e.message);
  die(e.exitCode || 5, e.stack || String(e));
});
