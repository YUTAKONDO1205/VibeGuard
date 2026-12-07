#!/usr/bin/env node
/**
 * intervene-batch -- the gcc `-fdisable-tree-<pass>` channel over the corpus.
 *
 * `./intervene.mjs --cc gcc-13` was run once, on the hand-written erasure
 * fixture, on 2026-11-11, and `../pin-families.json` kept its row `unmeasured`
 * because one fixture is not a {num, den}. This runs the same tool, unchanged in
 * what it decides, over every corpus file the find step's tracked rows call
 * `kind: "erasure", idiom: "removable"` (133 files; the selection rule is
 * `./lib/intervene-batch.mjs`'s `removableIds`, the one `--ids removable` uses in
 * `../../version-ladder/run-version-ladder.mjs`) at the five levels the lane
 * measures, plus the fixture as the anchor, which must reproduce the 2026-11-11
 * run before anything is written.
 *
 * Each cell is ONE `intervene.mjs` process, with the subject copied into the lab
 * as `target.c`, its target function from `scenarios.json` (`../lib/corpus.mjs`
 * `metaOf`), every wipe span deleted (the find step's own ablation) and
 * `--fixture-control none`: a corpus file has no read-after-wipe function, so
 * the co-resident control is the only one, as it was for the find step. The
 * tool's report is read back and classified by `./lib/intervene-batch.mjs`; the
 * verdict is re-derived from the evidence the run recorded, never believed.
 *
 *   node intervene-batch.mjs --out <lab dir> [--cc gcc-13] [--opts -O0,-O1,-O2,-O3,-Os]
 *                            [--ids removable|a,b,c] [--conc 4]
 *                            [--anchor-fixture <dir>] [--keep-work] [--write-data]
 *
 * --out must lie outside the repository. The lab gets one directory per cell
 * (the tool's report and run log; its `work/` is deleted after the report is
 * read unless --keep-work) and `intervene-batch.json`, the whole sweep.
 * --write-data also writes `../data/r2-fdisable-tree-<cc>.json`, and only when
 * the run IS the sweep: every removable file at every lane level, no cell the
 * batch could not classify, and the anchor reproduced.
 *
 * Exit codes (`../../../schema/interfaces.md` section 7): 0 every cell was run
 * and classified (cells whose controls did not hold are classified, counted and
 * listed -- they are results about those cells, not a failed sweep); 3 at least
 * one cell could not be classified, and nothing is written to data/; 4 an
 * argument it cannot act on, --out inside the repository, an id the corpus does
 * not hold, or --write-data on a run that is not the sweep; 5 a file it depends
 * on could not be read, the anchor did not reproduce under --write-data, or the
 * record carried an absolute path -- and nothing was written.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, copyFileSync, rmSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { metaOf } from '../lib/corpus.mjs';
import { vendorOf } from '../lib/vendor.mjs';
import { absolutePathHits } from '../lib/provenance.mjs';
import {
  OPTS, removableIds, findVerdict, cellRow, summarise, summaryLines, anchorMismatches,
  writeDataProblems, ANCHOR_RUN,
} from './lib/intervene-batch.mjs';

const run = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const LANE = resolve(HERE, '..');
const REPO = resolve(LANE, '..', '..', '..');
const TOOL = join(HERE, 'intervene.mjs');
const FIND_ROWS = resolve(LANE, '..', 'ai-generated', 'data', 'r2-build-rows.json');
const SCENARIOS = resolve(LANE, '..', 'ai-generated', 'scenarios.json');
const CORPUS = resolve(LANE, '..', 'ai-generated', 'generated-corpus', 'r2');

/** Paths as the record names them: repository-relative, never absolute. */
const REL = Object.freeze({
  tool: 'compiler/eval/repair-loop/tools/intervene.mjs',
  lib: 'compiler/eval/repair-loop/lib/gcc-disable-tree.mjs',
  batch: 'compiler/eval/repair-loop/tools/intervene-batch.mjs',
  batchLib: 'compiler/eval/repair-loop/tools/lib/intervene-batch.mjs',
  findRows: 'compiler/eval/ai-generated/data/r2-build-rows.json',
  corpus: 'compiler/eval/ai-generated/generated-corpus/r2',
  fixture: 'compiler/llvm-pass/tools/make-fixtures.sh (erasure/target.c)',
});

function usage(msg) { process.stderr.write(`intervene-batch: ${msg}\n`); process.exit(4); }
function setup(msg) { process.stderr.write(`intervene-batch: cannot run: ${msg}\n`); process.exit(5); }

function parseArgs(argv) {
  const a = { out: null, cc: 'gcc-13', opts: [...OPTS], ids: ['removable'], conc: 4, anchorFixture: null, keepWork: false, writeData: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = () => { const x = argv[++i]; if (x === undefined) usage(`${k} needs a value`); return x; };
    if (k === '--out') a.out = v();
    else if (k === '--cc') a.cc = v();
    else if (k === '--opts') a.opts = v().split(',').map((s) => s.trim()).filter(Boolean);
    else if (k === '--ids') a.ids = v().split(',').map((s) => s.trim()).filter(Boolean);
    else if (k === '--conc') { const n = Number(v()); if (!Number.isInteger(n) || n < 1) usage('--conc takes a positive integer'); a.conc = n; }
    else if (k === '--anchor-fixture') a.anchorFixture = v();
    else if (k === '--keep-work') a.keepWork = true;
    else if (k === '--write-data') a.writeData = true;
    else usage(`unknown argument ${k}`);
  }
  return a;
}

/** One intervene.mjs process. Its exit code is the cell's; nothing is retried. */
async function intervene(argv) {
  try {
    const r = await run(process.execPath, [TOOL, ...argv], { timeout: 600000, maxBuffer: 64 * 1024 * 1024 });
    return { exit: 0, stdout: r.stdout, stderr: r.stderr };
  } catch (e) {
    return { exit: typeof e.code === 'number' ? e.code : -1, stdout: e.stdout ?? '', stderr: e.stderr ?? String(e.message ?? e) };
  }
}

function readReport(dir, cc, opt) {
  const p = join(dir, `intervene-${cc}${opt}.json`);
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
}

async function pool(items, fn, conc) {
  const res = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(conc, items.length) }, async () => {
    for (;;) { const k = i++; if (k >= items.length) return; res[k] = await fn(items[k], k); }
  }));
  return res;
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.out) usage('--out <lab dir> is required (and must lie outside the repository)');
  const out = resolve(args.out);
  if (out === REPO || out.startsWith(REPO + '/') || out.startsWith(REPO + '\\')) {
    usage(`--out ${args.out} is inside the repository; this tool writes lab output there and data/ only with --write-data`);
  }
  if (vendorOf(args.cc) !== 'gcc') usage(`--cc ${args.cc}: this batch drives the gcc -fdisable-tree channel only`);
  for (const o of args.opts) if (!OPTS.includes(o)) usage(`--opts: ${o} is not one of the lane's levels (${OPTS.join(', ')})`);

  let findRows, scenarios;
  try { findRows = JSON.parse(readFileSync(FIND_ROWS, 'utf8')); } catch (e) { setup(`the find step's rows: ${e.message}`); }
  try { scenarios = JSON.parse(readFileSync(SCENARIOS, 'utf8')); } catch (e) { setup(`scenarios.json: ${e.message}`); }
  const removable = removableIds(findRows);
  let ids = [...args.ids];
  if (ids.includes('removable')) ids = [...new Set([...ids.filter((x) => x !== 'removable'), ...removable])].sort();
  const subjects = [];
  for (const id of ids) {
    const p = join(CORPUS, `${id}.c`);
    if (!existsSync(p)) usage(`--ids: ${id} is not a file of the r2 corpus`);
    const meta = metaOf(`${id}.c`, scenarios);
    if (!meta || meta.fam !== 'erasure') usage(`--ids: ${id} is not an erasure file by scenarios.json`);
    subjects.push({ id, fn: meta.fn, path: p });
  }
  const isSweep = JSON.stringify(ids) === JSON.stringify(removable) && JSON.stringify(args.opts) === JSON.stringify([...OPTS]);
  if (args.writeData && !isSweep) {
    usage(`--write-data records the corpus sweep (all ${removable.length} removable erasure files at ${OPTS.join(',')}); this run selects ${ids.length} file(s) at ${args.opts.join(',')}`);
  }
  if (args.writeData && !args.anchorFixture) usage('--write-data needs --anchor-fixture: the sweep is not written without the 2026-11-11 run reproduced beside it');

  const v = await run(args.cc, ['--version']).catch((e) => ({ stdout: '', error: e }));
  if (!v.stdout) setup(`${args.cc} --version did not run`);
  const banner = v.stdout.split('\n')[0].trim();

  mkdirSync(out, { recursive: true });
  const jobs = [];
  for (const s of subjects) {
    const subjDir = join(out, 'subjects', s.id);
    mkdirSync(subjDir, { recursive: true });
    copyFileSync(s.path, join(subjDir, 'target.c'));
    for (const opt of args.opts) jobs.push({ s, opt, subjDir });
  }
  process.stderr.write(`intervene-batch: ${subjects.length} subject(s) x ${args.opts.length} level(s) = ${jobs.length} cells, ${args.cc} (${banner}), conc ${args.conc}\n`);

  let done = 0;
  const cells = await pool(jobs, async ({ s, opt, subjDir }) => {
    const cellDir = join(out, 'cells', `${s.id}${opt}`);
    rmSync(cellDir, { recursive: true, force: true });
    const r = await intervene(['--out', cellDir, '--cc', args.cc, '--opt', opt, '--fixture', subjDir, '--fn', s.fn, '--fixture-control', 'none']);
    const report = readReport(cellDir, args.cc, opt);
    if (!args.keepWork) rmSync(join(cellDir, 'work'), { recursive: true, force: true });
    const row = cellRow({ id: s.id, fn: s.fn, opt, exit: r.exit, report, find: findVerdict(findRows, { id: s.id, cc: args.cc, opt }) });
    done++;
    if (done % 25 === 0 || done === jobs.length) process.stderr.write(`intervene-batch: ${done}/${jobs.length}\n`);
    return row;
  }, args.conc);

  let anchor = null;
  if (args.anchorFixture) {
    const fx = resolve(args.anchorFixture);
    const cellDir = join(out, 'anchor');
    rmSync(cellDir, { recursive: true, force: true });
    const r = await intervene(['--out', cellDir, '--cc', args.cc, '--opt', ANCHOR_RUN.opt, '--fixture', fx,
      '--fn', ANCHOR_RUN.fn, '--span', String(ANCHOR_RUN.span)]);
    const report = readReport(cellDir, args.cc, ANCHOR_RUN.opt);
    if (!args.keepWork) rmSync(join(cellDir, 'work'), { recursive: true, force: true });
    anchor = { ...cellRow({ id: 'llvm-pass-fixture-erasure-target', fn: ANCHOR_RUN.fn, opt: ANCHOR_RUN.opt, exit: r.exit, report, find: null }), source: REL.fixture, span: ANCHOR_RUN.span };
    // the fixture is not a corpus file and has no find-step row: its anchor is the 2026-11-11 run
    delete anchor.anchorAgrees;
  }

  const summary = summarise(cells);
  for (const l of summaryLines(summary)) process.stdout.write(`${l}\n`);
  if (anchor) {
    const mm = anchorMismatches(anchor);
    process.stdout.write(`anchor  fixture -O2 span 1: ${anchor.outcome}, located ${anchor.walk?.firstIndifferentDump ?? '(none)'}, `
      + `${anchor.walk?.dumpsCompared ?? '?'} dumps / ${anchor.walk?.dumpsObserved ?? '?'} held, `
      + `${mm.length ? `DOES NOT REPRODUCE 2026-11-11: ${mm.join('; ')}` : 'reproduces the 2026-11-11 run'}\n`);
  }

  const record = {
    schemaVersion: 'fdisable-tree-sweep/1',
    readMeFirst: 'One row per (corpus file, level): tools/intervene.mjs --cc gcc-13 run on that file with --fixture-control none, its report classified by tools/lib/intervene-batch.mjs. The ratio a table row may cite is recomputed from these rows by lib/pin-families.mjs (claim fdisable-tree-came-back): the cells the gate read CAME_BACK or NEVER_CAME_BACK, whose controls held, and whose stock compile agrees with the find step. Every other cell is in a named bucket of summary and is not a data point. The anchor is the hand-written fixture, which must reproduce the 2026-11-11 run.',
    question: 'over the corpus files the find step calls removable erasure, at every lane level, does the wipe come back when gcc-13 is given -fdisable-tree-<pass> for the pass its own dump walk names, and for the second position the channel picks?',
    measuredOn: new Date().toISOString().slice(0, 10),
    toolchain: { cc: args.cc, banner },
    tools: Object.fromEntries(['tool', 'lib', 'batch', 'batchLib'].map((k) => [REL[k], sha256(readFileSync(resolve(REPO, REL[k])))])),
    selection: {
      rule: 'every id the find step\'s rows give kind=erasure and idiom=removable (run-version-ladder.mjs --ids removable)',
      findRows: REL.findRows,
      findRowsSha256: sha256(readFileSync(FIND_ROWS)),
      corpus: REL.corpus,
      files: subjects.length,
      opts: args.opts,
      fixtureControl: 'none: the co-resident vgctl_control is the only control, as in the find step',
    },
    anchor,
    summary,
    cells,
  };
  const text = `${JSON.stringify(record, null, 1)}\n`;
  const hits = absolutePathHits(text);
  if (hits.length) {
    process.stderr.write(`intervene-batch: the record carries an absolute path (${hits.join(', ')}); not writing it\n`);
    process.exit(5);
  }
  writeFileSync(join(out, 'intervene-batch.json'), text);
  process.stdout.write('record  intervene-batch.json in the lab directory\n');

  if (summary.toolErrors.length) {
    process.stderr.write(`intervene-batch: ${summary.toolErrors.length} cell(s) could not be classified; nothing is written to data/\n`);
    process.exit(3);
  }
  if (args.writeData) {
    const problems = writeDataProblems({ cells, ids, opts: args.opts, anchor });
    if (problems.length) {
      for (const p of problems) process.stderr.write(`intervene-batch: not writing data/: ${p}\n`);
      process.exit(5);
    }
    const dest = join(LANE, 'data', `r2-fdisable-tree-${args.cc}.json`);
    writeFileSync(dest, text);
    process.stdout.write(`data    data/r2-fdisable-tree-${args.cc}.json\n`);
  }
  process.exit(0);
}

await main();
