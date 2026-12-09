#!/usr/bin/env node
/**
 * Fill the shared cache for the as-written variant "w" of every r2 file, and
 * enumerate every r2 target function's statements.
 *
 *   node run-base.mjs [--conc 8] [--only stmts|cells]
 *   node run-base.mjs --check [--sample 10]
 *
 * Writes (lab, through labPath): $LAB/gw-base/stmts/<id>.json (stmt-v1),
 * $LAB/gw-base/index-w.json (one line per w cell: id, compiler, level, key,
 * bodySha, controlHeld, exit), and the cells themselves in $LAB/gw-base/cache/.
 * Writes (tracked): data/run-base-summary.json - counts, toolchain version
 * lines, FLAGS, corpus digest. No path, host name or time.
 *
 * --check recomputes a deterministic sample of w cells WITHOUT the cache (fresh
 * temp directory, same compile()) and compares bodySha and controlHeld with the
 * index. Exit 1 on any mismatch.
 *
 * Exit: 0 done / check held; 1 check mismatch; 2 run done but an invariant of
 * the statement enumeration did not hold (listed on stderr); 4 bad arguments or
 * LAB not set; 5 a compiler or the index could not be read.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { labPath } from '../../lib/lab.mjs';
import { enumerateStmts, stmtInvariantProblems } from './lib/stmts.mjs';
import { compileCell, compilerVersion, pool, sampleCells, FLAGS, COMPILERS, LEVELS } from './lib/cells.mjs';
import { listR2, corpusDigest, R2_REL } from './lib/corpus.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SUMMARY_OUT = join(HERE, 'data', 'run-base-summary.json');

function die(code, msg) { process.stderr.write(`run-base: ${msg}\n`); process.exit(code); }

function parseArgs(argv) {
  const a = { conc: 8, check: false, sample: 10, only: null };
  for (let i = 0; i < argv.length; i++) {
    const f = argv[i];
    const need = () => { if (i + 1 >= argv.length) die(4, `${f} needs a value`); return argv[++i]; };
    if (f === '--conc') a.conc = Number(need());
    else if (f === '--check') a.check = true;
    else if (f === '--sample') a.sample = Number(need());
    else if (f === '--only') a.only = need();
    else if (f === '-h' || f === '--help') { process.stdout.write('usage: node run-base.mjs [--conc N] [--only stmts|cells] | --check [--sample N]\n'); process.exit(0); }
    else die(4, `unknown argument ${f}`);
  }
  if (!Number.isInteger(a.conc) || a.conc < 1) die(4, '--conc must be a positive integer');
  if (!Number.isInteger(a.sample) || a.sample < 1) die(4, '--sample must be a positive integer');
  if (a.only && !['stmts', 'cells'].includes(a.only)) die(4, '--only takes stmts or cells');
  return a;
}

const args = parseArgs(process.argv.slice(2));
let LAB_BASE;
try { LAB_BASE = labPath('gw-base', { flag: 'lab' }); } catch (e) { die(e.exitCode || 4, e.message); }
const STMTS_DIR = join(LAB_BASE, 'stmts');
const INDEX = join(LAB_BASE, 'index-w.json');

async function runStmts(files) {
  mkdirSync(STMTS_DIR, { recursive: true });
  const problems = [];
  const failures = [];
  const notCompilable = [];
  const recs = await pool(files, async (f) => {
    try {
      const rec = await enumerateStmts(f.path, f.fn, { file: f.file });
      for (const p of stmtInvariantProblems(rec)) problems.push(`${f.id}: ${p}`);
      writeFileSync(join(STMTS_DIR, `${f.id}.json`), JSON.stringify(rec));
      return rec;
    } catch (e) {
      // A file clang refuses has no statements to enumerate; that is the file,
      // not the enumerator, and it is counted apart from real failures.
      if (e.code === 'COMPILE_ERROR') notCompilable.push(`${f.id} (${f.fam})`);
      else failures.push(`${f.id}: ${String(e.message).split('\n')[0]}`);
      return null;
    }
  }, args.conc);
  const ok = recs.filter(Boolean);
  const byKind = {}, byMacro = {}, unabl = {};
  let n = 0;
  for (const r of ok) for (const s of r.stmts) {
    n++;
    byKind[s.kind] = (byKind[s.kind] || 0) + 1;
    byMacro[String(s.macro)] = (byMacro[String(s.macro)] || 0) + 1;
    if (!s.ablatable) unabl[s.unablatableReason] = (unabl[s.unablatableReason] || 0) + 1;
  }
  const famOf = new Map(files.map((f) => [f.id, f.fam]));
  const perFam = {};
  for (const r of ok) {
    const fam = famOf.get(r.file.split('/').pop().slice(0, -2));
    perFam[fam] = perFam[fam] || { files: 0, stmts: 0, ablatable: 0 };
    perFam[fam].files++; perFam[fam].stmts += r.stmts.length; perFam[fam].ablatable += r.stmts.filter((s) => s.ablatable).length;
  }
  return {
    files: files.length, enumerated: ok.length, notCompilable: notCompilable.length, notCompilableFiles: notCompilable.sort(),
    failed: failures.length, failures,
    stmts: n, byKind, byMacro, unablatable: unabl, perFamily: perFam,
    invariantProblems: problems.length, problems: problems.slice(0, 50),
  };
}

async function runCells(files) {
  const jobs = [];
  for (const f of files) for (const compiler of COMPILERS) for (const level of LEVELS) jobs.push({ f, compiler, level });
  let done = 0;
  const t0 = Date.now();
  const cells = await pool(jobs, async (j) => {
    const cell = await compileCell(readFileSync(j.f.path), { compiler: j.compiler, level: j.level, variant: 'w', fn: j.f.fn });
    if (++done % 500 === 0) process.stderr.write(`  ${done}/${jobs.length} cells (${((Date.now() - t0) / 1000).toFixed(0)} s)\n`);
    return { id: j.f.id, fam: j.f.fam, compiler: j.compiler, level: j.level, key: cell.key, bodySha: cell.bodySha,
      controlHeld: cell.controlHeld, exit: cell.exit, cached: cell.cached };
  }, args.conc);
  writeFileSync(INDEX, cells.map((c) => JSON.stringify(c)).join('\n') + '\n');
  const by = (pred) => cells.filter(pred).length;
  const perConfig = {};
  for (const c of cells) {
    const k = `${c.compiler} ${c.level}`;
    perConfig[k] = perConfig[k] || { cells: 0, compiled: 0, failed: 0, controlHeld: 0, bodyFound: 0 };
    const p = perConfig[k];
    p.cells++; if (c.exit === 0) p.compiled++; else p.failed++;
    if (c.controlHeld) p.controlHeld++; if (c.bodySha) p.bodyFound++;
  }
  return {
    cells: cells.length,
    compiled: by((c) => c.exit === 0),
    failed: by((c) => c.exit !== 0),
    failedCells: cells.filter((c) => c.exit !== 0).map((c) => `${c.id} ${c.compiler} ${c.level} exit=${c.exit}`),
    controlHeld: by((c) => c.controlHeld),
    controlNotHeld: by((c) => c.exit === 0 && !c.controlHeld),
    bodyFound: by((c) => !!c.bodySha),
    bodyNotFound: by((c) => c.exit === 0 && !c.bodySha),
    cacheHits: by((c) => c.cached),
    perConfig,
    seconds: Math.round((Date.now() - t0) / 1000),
  };
}

async function runCheck(files) {
  if (!existsSync(INDEX)) die(5, 'no index-w.json in the lab; run without --check first');
  const index = readFileSync(INDEX, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const byId = new Map(files.map((f) => [f.id, f]));
  const sample = sampleCells(index, args.sample);
  let bad = 0;
  const results = await pool(sample, async (c) => {
    const f = byId.get(c.id);
    const src = readFileSync(f.path);
    // Three readings of one cell: the index line, the cached .s read back now,
    // and a fresh compile in a temp directory that touches no cache.
    const cached = await compileCell(src, { compiler: c.compiler, level: c.level, variant: 'w', fn: f.fn });
    const fresh = await compileCell(src, { compiler: c.compiler, level: c.level, variant: 'w', fn: f.fn, cache: false });
    const same = cached.cached === true && fresh.key === c.key
      && fresh.bodySha === c.bodySha && cached.bodySha === c.bodySha
      && fresh.controlHeld === c.controlHeld && cached.controlHeld === c.controlHeld && fresh.exit === c.exit;
    return { c, cached, fresh, same };
  }, Math.min(args.conc, 4));
  for (const { c, cached, fresh, same } of results) {
    if (!same) bad++;
    process.stdout.write(`${same ? 'SAME    ' : 'MISMATCH'} ${c.id} ${c.compiler} ${c.level} bodySha index ${String(c.bodySha).slice(0, 12)}`
      + ` cache ${String(cached.bodySha).slice(0, 12)}${cached.cached ? '' : '(not cached)'} fresh ${String(fresh.bodySha).slice(0, 12)}`
      + ` control ${c.controlHeld}/${cached.controlHeld}/${fresh.controlHeld}\n`);
  }
  process.stdout.write(`check: ${results.length - bad}/${results.length} recomputed cells match the cache\n`);
  process.exit(bad ? 1 : 0);
}

async function main() {
  const files = listR2();
  if (files.length !== 720) process.stderr.write(`note: ${files.length} r2 files, not 720\n`);
  const unknown = files.filter((f) => !f.fn);
  if (unknown.length) die(5, `${unknown.length} files with no scenario in scenarios.json`);
  const versions = {};
  for (const cc of COMPILERS) {
    try { versions[cc] = await compilerVersion(cc); } catch { die(5, `${cc} --version failed`); }
  }
  if (args.check) return runCheck(files);

  const prev = existsSync(SUMMARY_OUT) ? JSON.parse(readFileSync(SUMMARY_OUT, 'utf8')) : {};
  const summary = {
    schema: 'gw-run-base-summary-v1',
    generatedBy: 'compiler/eval/generalized-wipe/base/run-base.mjs',
    corpus: R2_REL,
    corpusDigest: corpusDigest(files),
    files: files.length,
    perFamily: files.reduce((m, f) => { m[f.fam] = (m[f.fam] || 0) + 1; return m; }, {}),
    toolchain: versions,
    flags: [...FLAGS],
    compilers: [...COMPILERS],
    levels: [...LEVELS],
    concurrency: args.conc,
    stmts: prev.stmts || null,
    cells: prev.cells || null,
  };
  let problems = 0;
  if (args.only !== 'cells') {
    process.stderr.write(`statements: ${files.length} files\n`);
    const s = await runStmts(files);
    summary.stmts = { ...s, problems: undefined, failures: s.failures.slice(0, 50) };
    problems += s.invariantProblems + s.failed;
    for (const p of s.problems) process.stderr.write(`  invariant: ${p}\n`);
    for (const p of s.failures) process.stderr.write(`  failed: ${p}\n`);
    process.stderr.write(`statements: ${s.enumerated}/${s.files} files, ${s.stmts} statements, ${s.invariantProblems} invariant problems\n`);
  }
  if (args.only !== 'stmts') {
    process.stderr.write(`cells: ${files.length} x ${COMPILERS.length} x ${LEVELS.length}, concurrency ${args.conc}\n`);
    const c = await runCells(files);
    summary.cells = { ...c, seconds: undefined, cacheHits: undefined };
    process.stderr.write(`cells: ${c.cells} total, ${c.compiled} compiled, ${c.failed} failed, ${c.controlHeld} control held, `
      + `${c.bodyFound} body found, ${c.cacheHits} from cache, ${c.seconds} s\n`);
  }
  mkdirSync(dirname(SUMMARY_OUT), { recursive: true });
  writeFileSync(SUMMARY_OUT, JSON.stringify(summary, null, 1) + '\n');
  process.exit(problems ? 2 : 0);
}

await main();
