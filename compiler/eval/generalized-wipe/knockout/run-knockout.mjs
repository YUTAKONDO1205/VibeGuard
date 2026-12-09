#!/usr/bin/env node
/**
 * Idea 1 (prereg.json experiments["idea1-knockout"]): knock out every statement
 * of the target function, one at a time, and read what the optimiser had
 * already removed.
 *
 *   node run-knockout.mjs --conc 4                      # dev: the 720 r2 files
 *   node run-knockout.mjs --split heldout --conc 4      # stage 3 (frozen code)
 *   node run-knockout.mjs --check [--n 10] [--rows F]   # recompute sampled rows without the cache
 *   node run-knockout.mjs --split heldout --dry-run     # print the selected rows, read nothing
 *
 * Per ablatable statement S and compiler C in {clang-18, gcc-13}: knockout(src,
 * [S]) (ablateSpans' substitution), compiled with the shared FLAGS and the
 * co-resident control at -O0 and -O2, each body compared with the as-written
 * cell of the same compiler and level. Class (lib/classify.mjs): INVALID /
 * NULLIFIED / LIVE / UNABLATABLE. Filter F from clang's AST (lib/filterf.mjs).
 *
 * Inputs: corpus/data/corpus-manifest.json (dev: origin r2 rows; heldout: only
 * id, path, pathBase, fn of split "heldout"); dev statements from the base
 * cache $LAB/gw-base/stmts/<id>.json, held-out statements enumerated here.
 * Outputs (lab): $LAB/gw-knockout/{ko-rows.jsonl, nullified-O2.json,
 * summary.json, f/<id>.json, progress.log}; held-out under gw-knockout/heldout/.
 * Tracked (dev only): data/ko-summary-dev.json.
 *
 * Exit: 0 done / --check held; 1 --check mismatch; 2 finished with a problem
 * (a source whose sha256 differs from the manifest, a statement record that
 * does not line up, a failure other than "clang refuses the file"); 4 bad
 * argument or LAB not set; 5 a compiler or an input could not be read.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { enumerateStmts, dumpAst, stmtInvariantProblems } from '../base/lib/stmts.mjs';
import { compileCell, knockout, pool, FLAGS, COMPILERS, LEVELS, compilerVersion } from '../base/lib/cells.mjs';
import { REPO } from '../base/lib/corpus.mjs';
import { labPath } from '../../lib/lab.mjs';
import { filterF } from './lib/filterf.mjs';
import { classify, rowsFor, tally, KO_SCHEMA } from './lib/classify.mjs';
import { parseArgs, selectRows, resolveRowPath, sampleUnits } from './lib/split.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const GW = join(HERE, '..');
const DEFAULT_MANIFEST = join(GW, 'corpus', 'data', 'corpus-manifest.json');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const log = (m) => process.stderr.write(`${m}\n`);
const firstLine = (e) => String((e && e.message) || e).split(/\r?\n/)[0];

function writeAtomic(path, text) {
  const t = `${path}.tmp-${process.pid}`;
  writeFileSync(t, text);
  renameSync(t, path);
}

/** Statements of one file: the base cache for dev, enumerated otherwise. */
async function statementsOf(row, abs, bytes, split) {
  if (split === 'dev') {
    const p = labPath(`gw-base/stmts/${row.id}.json`, { flag: 'lab' });
    if (existsSync(p)) {
      const rec = JSON.parse(readFileSync(p, 'utf8'));
      if (rec.sha256 !== sha(bytes) || rec.fn !== row.fn) throw new Error(`base stmt record of ${row.id} does not match the file`);
      return { rec, via: 'base-cache' };
    }
  }
  try {
    return { rec: await enumerateStmts(abs, row.fn, { file: row.path }), via: 'enumerated' };
  } catch (e) {
    if (e.code === 'COMPILE_ERROR') return { rec: null, via: 'refused', why: e.message };
    throw e;
  }
}

/** Prepare one file: bytes, statements, F. */
async function prepare(row, ctx) {
  const abs = resolveRowPath(row, { repo: REPO, lab: process.env.LAB });
  const bytes = readFileSync(abs);
  const u = { row, abs, bytes, problems: [] };
  if (row.sha256 && row.sha256 !== sha(bytes)) u.problems.push(`sha256 of ${row.id} differs from the manifest`);
  let st;
  try { st = await statementsOf(row, abs, bytes, ctx.split); } catch (e) {
    // one file's failure is that file's row, not the run's end (stage 3 runs frozen code)
    u.problems.push(`${row.id}: statements not enumerated (${firstLine(e)})`);
    st = { rec: null, via: 'failed', why: 'enumeration-failed' };
  }
  u.via = st.via;
  u.rec = st.rec;
  if (!u.rec) { u.refused = st.via === 'refused' ? 'file-refused-by-clang' : 'enumeration-failed'; return u; }
  const inv = stmtInvariantProblems(u.rec);
  if (inv.length) u.problems.push(`${row.id}: ${inv.length} statement invariant problems`);
  const fPath = join(ctx.out, 'f', `${row.id}.json`);
  try { u.f = filterF(await dumpAst(abs, row.fn), bytes, u.rec); } catch (e) {
    u.f = { schema: 'ko-f-v1', file: u.rec.file, sha256: u.rec.sha256, fn: row.fn, ok: false, why: `AST not read: ${firstLine(e)}`, stmts: {} };
  }
  if (!u.f.ok) u.problems.push(`${row.id}: filter F unavailable (${u.f.why})`);
  writeAtomic(fPath, JSON.stringify(u.f));
  return u;
}

const cellInfo = (c) => ({ exit: c.exit, controlHeld: c.controlHeld, bodySha: c.bodySha, cached: c.cached });

async function runSplit(args) {
  const t0 = Date.now();
  const out = args.out || labPath(args.split === 'dev' ? 'gw-knockout' : 'gw-knockout/heldout', { flag: 'out' });
  mkdirSync(join(out, 'f'), { recursive: true });
  const progress = join(out, 'progress.log');
  writeFileSync(progress, `start ${new Date().toISOString()} split=${args.split} conc=${args.conc}\n`);
  const manifest = JSON.parse(readFileSync(args.manifest || DEFAULT_MANIFEST, 'utf8'));
  const rows = selectRows(manifest, args.split, { ids: args.ids, limit: args.limit });
  const versions = {};
  for (const cc of COMPILERS) versions[cc] = await compilerVersion(cc);
  appendFileSync(progress, `files ${rows.length}\n`);

  const ctx = { split: args.split, out };
  const units = await pool(rows, (r) => prepare(r, ctx), args.conc);
  appendFileSync(progress, `prepared ${units.length} files in ${((Date.now() - t0) / 1000).toFixed(1)} s\n`);

  // compile jobs: the as-written cells and every ablatable statement's knockout
  const jobs = [];
  for (const u of units) {
    if (!u.rec) continue;
    for (const compiler of COMPILERS) for (const level of LEVELS) {
      jobs.push({ u, compiler, level, stmt: null });
      for (const s of u.rec.stmts) if (s.ablatable) jobs.push({ u, compiler, level, stmt: s });
    }
  }
  let done = 0, hits = 0;
  const tJobs = Date.now();
  const results = await pool(jobs, async (j) => {
    let src;
    try { src = j.stmt ? knockout(j.u.bytes, [j.stmt]) : j.u.bytes; } catch (e) {
      done++;
      return { exit: 'knockout-refused', controlHeld: false, bodySha: null, cached: false };
    }
    const c = await compileCell(src, { compiler: j.compiler, level: j.level, fn: j.u.row.fn, variant: j.stmt ? `ko:${j.stmt.id}` : 'w', toggle: '' });
    done++; if (c.cached) hits++;
    if (done % 250 === 0 || done === jobs.length) {
      appendFileSync(progress, `cells ${done}/${jobs.length} hits ${hits} elapsed ${((Date.now() - tJobs) / 1000).toFixed(0)} s\n`);
    }
    return cellInfo(c);
  }, args.conc);
  const cell = new Map();
  jobs.forEach((j, i) => cell.set(`${j.u.row.id}|${j.stmt ? j.stmt.id : 'w'}|${j.compiler}|${j.level}`, results[i]));

  const koRows = [];
  const nullified = [];
  const problems = units.flatMap((u) => u.problems);
  const refused = [];
  for (const u of units) {
    const id = u.row.id;
    if (!u.rec) {
      refused.push(id);
      for (const compiler of COMPILERS) for (const level of LEVELS) {
        koRows.push({ schema: KO_SCHEMA, id, stmtId: null, compiler, level, class: 'UNABLATABLE', changed: null, reason: u.refused, kind: null, filterF: null });
      }
      continue;
    }
    for (const s of u.rec.stmts) {
      const f = u.f.ok ? u.f.stmts[s.id] : null;
      for (const compiler of COMPILERS) {
        const g = (k, l) => cell.get(`${id}|${k}|${compiler}|${l}`);
        const klass = s.ablatable
          ? classify({ w0: g('w', '-O0'), k0: g(s.id, '-O0'), w2: g('w', '-O2'), k2: g(s.id, '-O2') })
          : { class: 'UNABLATABLE', reason: `not-ablatable:${s.unablatableReason}`, changed0: null, changed2: null };
        koRows.push(...rowsFor({ id, stmtId: s.id, compiler, kind: s.kind, filterF: f ? f.filterF : null, klass }));
        if (klass.class === 'NULLIFIED') {
          nullified.push({
            id, file: u.row.path, fn: u.row.fn, sha256: u.rec.sha256, stmtId: s.id, compiler,
            filterF: f ? f.filterF : null, objects: f ? f.objects : null, fReason: f ? f.reason : null, stmt: s,
          });
        }
      }
    }
  }
  writeAtomic(join(out, 'ko-rows.jsonl'), koRows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const header = { flags: [...FLAGS], toolchain: versions, compilers: [...COMPILERS], levels: [...LEVELS], split: args.split };
  writeAtomic(join(out, 'nullified-O2.json'), JSON.stringify({
    schema: 'ko-nullified-v1', generatedBy: 'compiler/eval/generalized-wipe/knockout/run-knockout.mjs', ...header,
    note: 'every (id, stmtId, compiler) whose knockout class is NULLIFIED at stock -O2 (-O0 changed, -O2 unchanged); stmt is the stmt-v1 entry',
    rows: nullified,
  }));

  const stmtUnits = koRows.filter((r) => r.level === '-O2' && r.stmtId);
  const allCells = results.length;
  const summary = {
    schema: 'ko-summary-v1',
    generatedBy: 'compiler/eval/generalized-wipe/knockout/run-knockout.mjs',
    ...header,
    concurrency: args.conc,
    files: units.length,
    filesRefusedByClang: refused,
    filesWithFUnavailable: units.filter((u) => u.rec && !u.f.ok).map((u) => u.row.id),
    stmtVia: tally(units, (u) => u.via),
    statements: units.reduce((a, u) => a + (u.rec ? u.rec.stmts.length : 0), 0),
    ablatable: units.reduce((a, u) => a + (u.rec ? u.rec.stmts.filter((s) => s.ablatable).length : 0), 0),
    classByCompiler: tally(stmtUnits, (r) => `${r.compiler} ${r.class}`),
    unablatableReasons: tally(stmtUnits.filter((r) => r.class === 'UNABLATABLE'), (r) => `${r.compiler} ${r.reason}`),
    nullifiedByKind: tally(stmtUnits.filter((r) => r.class === 'NULLIFIED'), (r) => `${r.compiler} ${r.kind}`),
    nullifiedFilterF: tally(stmtUnits.filter((r) => r.class === 'NULLIFIED'), (r) => `${r.compiler} F=${r.filterF}`),
    filterF: tally(stmtUnits.filter((r) => r.compiler === COMPILERS[0]), (r) => `F=${r.filterF}`),
    cost: {
      cellsRequested: allCells,
      compilesMade: results.filter((c) => !c.cached).length,
      cacheHits: results.filter((c) => c.cached).length,
      wallSeconds: Math.round((Date.now() - t0) / 1000),
    },
    problems,
  };
  writeAtomic(join(out, 'summary.json'), JSON.stringify(summary, null, 1));
  if (args.split === 'dev' && !args.ids && !args.limit && !args.out) {
    writeAtomic(join(HERE, 'data', 'ko-summary-dev.json'), JSON.stringify(summary, null, 1) + '\n');
  }
  appendFileSync(progress, `done ${new Date().toISOString()} wall ${summary.cost.wallSeconds} s problems ${problems.length}\n`);
  log(`knockout ${args.split}: ${summary.files} files, ${summary.ablatable} ablatable statements, ${allCells} cells (${summary.cost.compilesMade} compiled, ${summary.cost.cacheHits} cache hits), ${summary.cost.wallSeconds} s`);
  log(`classes: ${JSON.stringify(summary.classByCompiler)}`);
  if (problems.length) { for (const p of problems) log(`PROBLEM ${p}`); return 2; }
  return 0;
}

/** --check: recompute sampled (statement, compiler) units without the cache. */
async function runCheck(args) {
  const out = args.out || labPath('gw-knockout', { flag: 'out' });
  const rowsPath = args.rows || join(out, 'ko-rows.jsonl');
  const rows = readFileSync(rowsPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const units = new Map();
  for (const r of rows) {
    if (!r.stmtId) continue;
    const k = `${r.id}|${r.stmtId}|${r.compiler}`;
    if (!units.has(k)) units.set(k, { id: r.id, stmtId: r.stmtId, compiler: r.compiler, rows: {} });
    const u = units.get(k);
    u.rows[r.level] = r;
    u.class = r.class;
  }
  const sample = sampleUnits([...units.values()], args.n);
  const manifest = JSON.parse(readFileSync(args.manifest || DEFAULT_MANIFEST, 'utf8'));
  const byId = new Map(selectRows(manifest, 'dev').map((r) => [r.id, r]));
  let bad = 0;
  for (const u of sample) {
    const row = byId.get(u.id);
    const abs = resolveRowPath(row, { repo: REPO, lab: process.env.LAB });
    const bytes = readFileSync(abs);
    const rec = await enumerateStmts(abs, row.fn, { file: row.path }); // fresh, not the base cache
    const s = rec.stmts.find((x) => x.id === u.stmtId);
    const f = filterF(await dumpAst(abs, row.fn), bytes, rec);
    let klass;
    if (!s) klass = { class: 'MISSING' };
    else if (!s.ablatable) klass = { class: 'UNABLATABLE', changed0: null, changed2: null };
    else {
      const c = {};
      for (const level of LEVELS) {
        c[`w${level[2]}`] = await compileCell(bytes, { compiler: u.compiler, level, fn: row.fn, cache: false });
        c[`k${level[2]}`] = await compileCell(knockout(bytes, [s]), { compiler: u.compiler, level, fn: row.fn, cache: false, variant: `ko:${s.id}` });
      }
      klass = classify(c);
    }
    const fNow = f.ok && s ? f.stmts[s.id].filterF : null;
    const diffs = [];
    if (klass.class !== u.rows['-O2'].class) diffs.push(`class ${u.rows['-O2'].class} -> ${klass.class}`);
    if (klass.changed0 !== u.rows['-O0'].changed) diffs.push(`changed -O0 ${u.rows['-O0'].changed} -> ${klass.changed0}`);
    if (klass.changed2 !== u.rows['-O2'].changed) diffs.push(`changed -O2 ${u.rows['-O2'].changed} -> ${klass.changed2}`);
    if (fNow !== u.rows['-O2'].filterF) diffs.push(`filterF ${u.rows['-O2'].filterF} -> ${fNow}`);
    if (diffs.length) { bad++; log(`MISMATCH ${u.id} ${u.stmtId} ${u.compiler}: ${diffs.join('; ')}`); }
    else log(`ok ${u.id} ${u.stmtId} ${u.compiler} ${klass.class} F=${fNow}`);
  }
  log(`--check: ${sample.length - bad}/${sample.length} sampled units agree (fresh enumeration, fresh AST, compiles without the cache)`);
  return bad ? 1 : 0;
}

async function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (e) { log(e.message); return e.exitCode || 4; }
  if (args.dryRun) {
    const manifest = JSON.parse(readFileSync(args.manifest || DEFAULT_MANIFEST, 'utf8'));
    const rows = selectRows(manifest, args.split, { ids: args.ids, limit: args.limit });
    const lab = process.env.LAB && process.env.LAB.trim() ? process.env.LAB.trim() : null;
    process.stdout.write(`${JSON.stringify({ split: args.split, rows: rows.map((r) => ({ id: r.id, fn: r.fn, path: resolveRowPath(r, { repo: REPO, lab }) })) })}\n`);
    return 0;
  }
  try { labPath('gw-knockout', { flag: 'out' }); } catch (e) { log(e.message); return 4; }
  try {
    for (const cc of COMPILERS) await compilerVersion(cc);
  } catch (e) { log(`a compiler could not be run: ${e.message}`); return 5; }
  return args.check ? runCheck(args) : runSplit(args);
}

main().then((code) => process.exit(code), (e) => { log(e.stack || String(e)); process.exit(e.exitCode || 5); });
