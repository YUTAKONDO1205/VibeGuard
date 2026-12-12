#!/usr/bin/env node
/**
 * disable-dse-batch -- gcc's dead-store elimination taken out by name, over the
 * corpus.
 *
 * `./intervene-batch.mjs` ran gcc's `-fdisable-tree-<pass>` channel over the
 * 665 cells of the corpus with the pass gcc's own dump walk names, and the wipe
 * came back in 0 of 407 data points. The walk never names `dse1`, so that
 * measured the walk's position and not dead-store elimination itself. This runs
 * the other candidate over the same cells: a fixed set of passes, named in
 * advance (`../lib/gcc-disable-set.mjs`, `VARIANTS`):
 *
 *   --variant dse1        -fdisable-tree-dse1
 *   --variant every-dse   -fdisable-tree-dse1 .. -fdisable-tree-dse5,
 *                         -fdisable-rtl-dse1, -fdisable-rtl-dse2
 *
 * ONE CELL, SAME INSTRUMENT. The subject is the corpus file with the find
 * step's co-resident control appended, every wipe span deleted in the ablated
 * unit, and no fixture-own control declared (a corpus file has none) -- exactly
 * how `./intervene-batch.mjs` drives `./intervene.mjs`. Per cell:
 *
 *   1. the stock compile, both units, read by the find step's `verdictOf`; no
 *      loss there is `no-loss-to-replay` and the cell stops;
 *   2. the undisturbed dump build (`-fdump-tree-all -fdump-rtl-all`, nothing
 *      taken out), read by `./intervene.mjs`'s own `readingFrom`: it must
 *      reproduce the loss with the controls PRESENT, and it is the walk the
 *      walk channel reads;
 *   3. control (b), once per stage the set reaches: a misspelled pass name in
 *      that stage must fail the build;
 *   4. the reading: both units with the set taken out and the dumps on. Every
 *      pass must be announced in both units (control (a)) and a taken-out pass
 *      whose dump step 2 wrote must write none (control (a'));
 *   5. the gate, through `../lib/gcc-disable-set.mjs`'s `decideSetCell`.
 *
 * The anchor is the hand-written fixture at -O2, span 1, read with its own
 * `wipe_kept` control (`./lib/disable-dse-batch.mjs`, `DSE_ANCHOR`).
 *
 *   node disable-dse-batch.mjs --out <lab dir> --variant dse1|every-dse [--cc gcc-13]
 *                              [--opts -O0,-O1,-O2,-O3,-Os] [--ids removable|a,b,c] [--conc 4]
 *                              [--anchor-fixture <dir>] [--keep-work] [--write-data]
 *
 * --out must lie outside the repository. The lab gets `cells/<id><opt>/` (the
 * cell's report and run log; its `work/` is deleted unless --keep-work),
 * `anchor/` and `disable-dse-batch.json`. --write-data also writes
 * `../data/r2-disable-<variant>-<cc>.json`, and only for the whole sweep with
 * no cell the batch could not classify and the anchor reproduced.
 *
 * Exit codes (`../../../schema/interfaces.md` section 7): 0 every cell was run
 * and classified (a cell whose controls did not hold is a classified, counted
 * result about that cell); 3 at least one cell could not be classified, and
 * nothing is written to data/; 4 an argument it cannot act on, --out inside the
 * repository, an id the corpus does not hold, or --write-data on a run that is
 * not the sweep or has no anchor; 5 a file it depends on could not be read, the
 * anchor did not reproduce under --write-data, or the record carried an
 * absolute path -- and nothing was written.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, readdirSync, appendFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, resolve, join, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { FLAGS, CONTROL, wipeSpans, ablateSpans, verdictOf } from '../../ai-generated/lib/ablation-cell.mjs';
import { metaOf } from '../lib/corpus.mjs';
import { vendorOf } from '../lib/vendor.mjs';
import { absolutePathHits } from '../lib/provenance.mjs';
import { orderDumps, STAGES, transitionsOf, flipBacks } from '../lib/gcc-disable-tree.mjs';
import {
  VARIANTS, passName, disableFlag, stagesOf, noteSeen, unknownRefused, misspelledFor, stillDumped, dumpCheckedPasses,
  setReadingStatus, setCameBack, walkStep, channelStep, readingStep,
} from '../lib/gcc-disable-set.mjs';
import { readingFrom, gccFixtureControl } from './intervene.mjs';
import { removableIds, findVerdict } from './lib/intervene-batch.mjs';
import {
  OPTS, cellRow, summarise, summaryLines, anchorMismatches, writeDataProblems, DSE_ANCHOR,
} from './lib/disable-dse-batch.mjs';

const run = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const LANE = resolve(HERE, '..');
const REPO = resolve(LANE, '..', '..', '..');
const FIND_ROWS = resolve(LANE, '..', 'ai-generated', 'data', 'r2-build-rows.json');
const SCENARIOS = resolve(LANE, '..', 'ai-generated', 'scenarios.json');
const CORPUS = resolve(LANE, '..', 'ai-generated', 'generated-corpus', 'r2');
const REP_STOS = resolve(REPO, 'compiler', 'gcc-repair', 'scripts', 'lib', 'asm-presence.mjs');

/** Paths as the record names them: repository-relative, never absolute. */
const REL = Object.freeze({
  batch: 'compiler/eval/repair-loop/tools/disable-dse-batch.mjs',
  batchLib: 'compiler/eval/repair-loop/tools/lib/disable-dse-batch.mjs',
  setLib: 'compiler/eval/repair-loop/lib/gcc-disable-set.mjs',
  treeLib: 'compiler/eval/repair-loop/lib/gcc-disable-tree.mjs',
  walkTool: 'compiler/eval/repair-loop/tools/intervene.mjs',
  findRows: 'compiler/eval/ai-generated/data/r2-build-rows.json',
  corpus: 'compiler/eval/ai-generated/generated-corpus/r2',
  fixture: 'compiler/llvm-pass/tools/make-fixtures.sh (erasure/target.c)',
});

function usage(msg) { process.stderr.write(`disable-dse-batch: ${msg}\n`); process.exit(4); }
function setup(msg) { process.stderr.write(`disable-dse-batch: cannot run: ${msg}\n`); process.exit(5); }

function parseArgs(argv) {
  const a = { out: null, cc: 'gcc-13', variant: null, opts: [...OPTS], ids: ['removable'], conc: 4, anchorFixture: null, keepWork: false, writeData: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = () => { const x = argv[++i]; if (x === undefined) usage(`${k} needs a value`); return x; };
    if (k === '--out') a.out = v();
    else if (k === '--cc') a.cc = v();
    else if (k === '--variant') a.variant = v();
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

/** One process, its exit code and output; nothing is retried. */
async function sh(cmd, args, opts = {}, log = null) {
  let code = 0, stdout = '', stderr = '';
  try {
    const r = await run(cmd, args, { timeout: 120000, maxBuffer: 64 * 1024 * 1024, ...opts });
    stdout = r.stdout; stderr = r.stderr;
  } catch (e) {
    code = typeof e.code === 'number' ? e.code : 1;
    stdout = e.stdout ?? ''; stderr = e.stderr ?? String(e.message ?? e);
  }
  if (log) appendFileSync(log, `\n$ ${cmd} ${args.join(' ')}\n${stdout}${stderr}--- exit=${code}\n`);
  return { code, stdout, stderr };
}

/** A build of one unit with the dumps on, in its own directory, so no reading sees another's files. */
async function dumpBuild(ctx, tag, srcPath, extra) {
  const dir = join(ctx.work, tag);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const r = await sh(ctx.cc, [...FLAGS, ctx.level, ...extra, '-fdump-tree-all', '-fdump-rtl-all', '-o', 'out.s', srcPath], { cwd: dir }, ctx.log);
  const asmPath = join(dir, 'out.s');
  return {
    dir, code: r.code, stderr: r.stderr,
    asm: r.code === 0 && existsSync(asmPath) ? readFileSync(asmPath, 'utf8') : null,
    dumps: orderDumps(readdirSync(dir)),
  };
}

/** Both units built with `extra`, read by the walk channel's own `readingFrom`. */
async function pairReading(ctx, tag, extra) {
  const bw = await dumpBuild(ctx, `${tag}-w`, ctx.srcW, extra);
  const bwo = await dumpBuild(ctx, `${tag}-wo`, ctx.srcWo, extra);
  const r = readingFrom(bw, bwo, {
    fn: ctx.fn,
    disabled: [],
    asm: verdictOf(bw.asm, bwo.asm, ctx.fn),
    fixtureControl: gccFixtureControl(bw.asm, ctx.fixtureControl, ctx.repStosZeroFill),
    readDump: (b, file) => readFileSync(join(b.dir, file), 'utf8'),
  });
  return { r, bw, bwo };
}

const entryOf = (e) => (e ? { key: e.key, state: e.state, memsetToken: e.memsetToken } : null);

/**
 * One cell, end to end. Returns `{exit, report}`; `exit` is what the cell would
 * have exited with as a process of its own (0 a result, 2 no reading, 3 the
 * subject has no wipe span), and is recorded in the row.
 */
async function measureCell({ cc, level, targetC, fn, spans, fixtureControl, variant, cellDir, repStosZeroFill }) {
  const work = join(cellDir, 'work');
  mkdirSync(work, { recursive: true });
  const log = join(cellDir, 'run-log.txt');
  const passes = VARIANTS[variant].passes;
  const src = readFileSync(targetC, 'utf8') + CONTROL;
  const ws = wipeSpans(src, fn);
  if (ws.spans.length === 0) return { exit: 3, report: null };
  const chosen = spans ?? ws.spans.map((_, i) => i);
  if (chosen.some((i) => !ws.spans[i])) return { exit: 3, report: null };
  const srcW = join(work, 'w.c'), srcWo = join(work, 'wo.c');
  writeFileSync(srcW, src);
  writeFileSync(srcWo, ablateSpans(src, chosen.map((i) => ws.spans[i])));
  const ctx = { cc, level, work, log, fn, srcW, srcWo, fixtureControl, repStosZeroFill };
  const fixtureDeclared = fixtureControl !== null;

  const report = {
    schemaVersion: 'disable-set-v1',
    tool: REL.batch,
    subject: { module: basename(targetC), fn, spans: ws.spans.length, kinds: ws.kinds, deleted: chosen },
    controls: { coResident: 'vgctl_control', fixtureOwn: fixtureControl },
    cc, opt: level, variant, passes: passes.map(passName), flags: passes.map(disableFlag),
    interventions: [],
  };
  const done = (exit, d) => {
    if (d) { report.verdict = d.verdict; report.gateEvidence = d.gateEvidence; }
    return { exit, report };
  };

  // 1. the stock compile
  const asmOf = async (srcPath, tag) => {
    const o = join(work, `${tag}.s`);
    const r = await sh(cc, [...FLAGS, level, '-o', o, srcPath], {}, log);
    return r.code === 0 && existsSync(o) ? readFileSync(o, 'utf8') : null;
  };
  const stock = verdictOf(await asmOf(srcW, 'stock-w'), await asmOf(srcWo, 'stock-wo'), fn);
  report.stock = stock;
  if (stock.verdict === 'ABLATION_DID_NOT_COMPILE') return done(2, null);
  if (stock.verdict !== 'WIPE_ELIMINATED') return done(0, null);

  // 2. the undisturbed dump build: the walk
  const walk = await pairReading(ctx, 'walk', []);
  const un = walk.r;
  const seq = un.sequence;
  const d1 = seq.findIndex((e) => e.stage === 't' && e.pass === 'dse1');
  report.dumpWalk = {
    dumpsCompared: un.dumpsCompared,
    dumpsObserved: un.observedDumps,
    treeDumps: un.treeDumps,
    unpaired: un.unpaired,
    compileCodes: un.codes,
    asm: un.asm.verdict,
    control: un.asm.control ?? null,
    fixtureControl: un.fixtureControl.verdict,
    status: un.located.status,
    firstIndifferentDump: un.located.entry?.key ?? null,
    firstIndifferentDumpStage: un.located.entry ? STAGES[un.located.entry.stage].what : null,
    stateChanges: transitionsOf(seq).length,
    flipBacks: flipBacks(seq).length,
    beforeDse1: d1 > 0 ? entryOf(seq[d1 - 1]) : null,
    dseDumps: seq.filter((e) => /^dse\d+$/.test(e.pass)).map(entryOf),
  };
  const w = walkStep({ walk: un, fixtureDeclared });
  if (w.stop) return done(2, w.stop);

  // 3. control (b), once per stage the set reaches
  const taken = seq.map((e) => e.pass);
  report.channelControls = [];
  for (const stage of stagesOf(passes)) {
    const bogus = misspelledFor(stage, taken);
    const r = await sh(cc, [...FLAGS, level, disableFlag(bogus), '-o', join(work, `misspell-${stage}.s`), srcW], {}, log);
    report.channelControls.push({ stage, misspelledPass: passName(bogus), exitCode: r.code, refused: unknownRefused(r, bogus) });
  }
  const c = channelStep({ ev: w.ev, misspell: report.channelControls, passes });
  if (c.stop) return done(2, c.stop);

  // 4. the reading, with the set taken out
  const rd = await pairReading(ctx, 'cut', passes.map(disableFlag));
  const walkDumps = [...walk.bw.dumps, ...walk.bwo.dumps];
  const reading = {
    codes: rd.r.codes,
    notes: passes.map((p) => ({ pass: passName(p), w: noteSeen(rd.bw.stderr, p), wo: noteSeen(rd.bwo.stderr, p) })),
    stillDumped: stillDumped(passes, { walkDumps, readW: rd.bw.dumps, readWo: rd.bwo.dumps }),
    asm: rd.r.asm,
    fixtureControl: rd.r.fixtureControl,
  };
  report.interventions.push({
    disabledPasses: passes.map(passName),
    status: setReadingStatus(reading),
    disableNoteSeen: reading.notes,
    dumpChecked: dumpCheckedPasses(passes, walkDumps),
    stillDumped: reading.stillDumped,
    compileCodes: reading.codes,
    asm: reading.asm.verdict,
    control: reading.asm.control ?? null,
    fixtureControl: reading.fixtureControl.verdict,
    fixtureControlVia: reading.fixtureControl.via,
    firstIndifferentDumpAfter: rd.r.located.entry?.key ?? null,
    firstIndifferentDumpStatus: rd.r.located.status,
    dumpsCompared: rd.r.dumpsCompared,
    dumpsObserved: rd.r.observedDumps,
    cameBack: setCameBack(reading, { fixtureDeclared }),
  });

  // 5. the gate
  const d = readingStep({ ev: w.ev, reading, passes, fixtureDeclared });
  return done(d.exit, d);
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
  if (!VARIANTS[args.variant]) usage(`--variant must be one of ${Object.keys(VARIANTS).join(', ')}`);
  if (vendorOf(args.cc) !== 'gcc') usage(`--cc ${args.cc}: this batch drives gcc's -fdisable- flags only`);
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
  if (args.writeData && !args.anchorFixture) usage('--write-data needs --anchor-fixture: the sweep is not written without the anchor reproduced beside it');

  let repStosZeroFill;
  try { ({ repStosZeroFill } = await import(pathToFileURL(REP_STOS).href)); } catch (e) { setup(`the rep-stos reading: ${e.message}`); }
  const v = await run(args.cc, ['--version']).catch(() => ({ stdout: '' }));
  if (!v.stdout) setup(`${args.cc} --version did not run`);
  const banner = v.stdout.split('\n')[0].trim();

  mkdirSync(out, { recursive: true });
  const jobs = [];
  for (const s of subjects) for (const opt of args.opts) jobs.push({ s, opt });
  process.stderr.write(`disable-dse-batch: ${args.variant}, ${subjects.length} subject(s) x ${args.opts.length} level(s) = ${jobs.length} cells, ${args.cc} (${banner}), conc ${args.conc}\n`);

  let finished = 0;
  const runCell = async ({ id, fn, opt, targetC, spans, fixtureControl, cellDir, find }) => {
    rmSync(cellDir, { recursive: true, force: true });
    mkdirSync(cellDir, { recursive: true });
    let r;
    try {
      r = await measureCell({ cc: args.cc, level: opt, targetC, fn, spans, fixtureControl, variant: args.variant, cellDir, repStosZeroFill });
    } catch (e) {
      appendFileSync(join(cellDir, 'run-log.txt'), `\nthrew: ${e.stack ?? e}\n`);
      r = { exit: -1, report: null };
    }
    if (r.report) {
      const text = JSON.stringify(r.report, null, 2);
      if (absolutePathHits(text).length === 0) writeFileSync(join(cellDir, 'report.json'), `${text}\n`);
    }
    if (!args.keepWork) rmSync(join(cellDir, 'work'), { recursive: true, force: true });
    return cellRow({ id, fn, opt, exit: r.exit, report: r.report, find });
  };
  const cells = await pool(jobs, async ({ s, opt }) => {
    const row = await runCell({
      id: s.id, fn: s.fn, opt, targetC: s.path, spans: null, fixtureControl: null,
      cellDir: join(out, 'cells', `${s.id}${opt}`), find: findVerdict(findRows, { id: s.id, cc: args.cc, opt }),
    });
    finished++;
    if (finished % 50 === 0 || finished === jobs.length) process.stderr.write(`disable-dse-batch: ${finished}/${jobs.length}\n`);
    return row;
  }, args.conc);

  let anchor = null;
  if (args.anchorFixture) {
    const fx = resolve(args.anchorFixture, 'target.c');
    if (!existsSync(fx)) setup(`--anchor-fixture: no target.c in ${args.anchorFixture}`);
    anchor = {
      ...await runCell({
        id: 'llvm-pass-fixture-erasure-target', fn: DSE_ANCHOR.fn, opt: DSE_ANCHOR.opt, targetC: fx, spans: [DSE_ANCHOR.span],
        fixtureControl: 'wipe_kept', cellDir: join(out, 'anchor'), find: null,
      }),
      source: REL.fixture,
      span: DSE_ANCHOR.span,
    };
    // the fixture is not a corpus file and has no find-step row
    delete anchor.anchorAgrees;
  }

  const summary = summarise(cells);
  for (const l of summaryLines(summary)) process.stdout.write(`${l}\n`);
  if (anchor) {
    const mm = anchorMismatches(anchor, args.variant);
    process.stdout.write(`anchor  fixture -O2 span 1: ${anchor.outcome}, walk ${anchor.walk?.firstIndifferentDump ?? '(none)'} `
      + `${anchor.walk?.dumpsCompared ?? '?'}/${anchor.walk?.dumpsObserved ?? '?'}, `
      + `${mm.length ? `DOES NOT REPRODUCE: ${mm.join('; ')}` : 'reproduces'}\n`);
  }

  const vr = VARIANTS[args.variant];
  const record = {
    schemaVersion: 'disable-set-sweep/1',
    readMeFirst: 'One row per (corpus file, level): gcc-13 with a fixed set of dead-store elimination passes taken out by -fdisable-, run on that file with no fixture-own control declared, by tools/disable-dse-batch.mjs and classified by tools/lib/disable-dse-batch.mjs into the outcome words of tools/lib/intervene-batch.mjs. The ratio a table row may cite is recomputed from these rows by lib/pin-families.mjs (claim disable-set-came-back): the cells the find step scores WIPE_ELIMINATED whose stock compile agrees, whose reading took at least one pass out with the asm channel read and the controls held, and which the gate did not read BROKEN_MEASUREMENT. The anchor is the hand-written fixture, which must give back the 2026-11-11 walk, the 2026-12-07 hand reading of its dumps and the 2026-12-11 hand reading of this candidate.',
    question: `over the corpus files the find step calls removable erasure, at every lane level, does the wipe come back when gcc-13 is given ${vr.passes.map(disableFlag).join(' ')}?`,
    measuredOn: new Date().toISOString().slice(0, 10),
    toolchain: { cc: args.cc, banner },
    variant: { id: args.variant, candidate: vr.candidate, passes: vr.passes.map(passName), flags: vr.passes.map(disableFlag) },
    tools: Object.fromEntries(['batch', 'batchLib', 'setLib', 'treeLib', 'walkTool'].map((k) => [REL[k], sha256(readFileSync(resolve(REPO, REL[k])))])),
    selection: {
      rule: 'every id the find step\'s rows give kind=erasure and idiom=removable (run-version-ladder.mjs --ids removable), the cells tools/intervene-batch.mjs ran',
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
    process.stderr.write(`disable-dse-batch: the record carries an absolute path (${hits.join(', ')}); not writing it\n`);
    process.exit(5);
  }
  writeFileSync(join(out, 'disable-dse-batch.json'), text);
  process.stdout.write('record  disable-dse-batch.json in the lab directory\n');

  if (summary.toolErrors.length) {
    process.stderr.write(`disable-dse-batch: ${summary.toolErrors.length} cell(s) could not be classified; nothing is written to data/\n`);
    process.exit(3);
  }
  if (args.writeData) {
    const problems = writeDataProblems({ cells, ids, opts: args.opts, anchor, variant: args.variant });
    if (problems.length) {
      for (const p of problems) process.stderr.write(`disable-dse-batch: not writing data/: ${p}\n`);
      process.exit(5);
    }
    const name = `r2-disable-${args.variant}-${args.cc}.json`;
    writeFileSync(join(LANE, 'data', name), text);
    process.stdout.write(`data    data/${name}\n`);
  }
  process.exit(0);
}

await main();
