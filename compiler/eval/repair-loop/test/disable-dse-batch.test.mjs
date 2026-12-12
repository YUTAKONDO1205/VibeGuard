/**
 * gcc's dead-store elimination taken out by name, over the corpus: the batch's
 * decisions, its command-line refusals, and the two tracked records it wrote.
 *
 * No compiler runs here. The pure half (`../tools/lib/disable-dse-batch.mjs`)
 * is driven over synthetic reports and held to the walk channel's classifier;
 * the CLI is spawned only on invocations it must refuse before it asks for a
 * compiler; and `../data/r2-disable-dse1-gcc-13.json` and
 * `../data/r2-disable-every-dse-gcc-13.json` are read back and held to the find
 * step's tracked rows, to the walk channel's record cell by cell, to their own
 * summaries and to the prose that quotes them.
 *
 * WHAT NONE OF THIS IS: evidence that gcc behaves any particular way. The
 * records are that evidence, and `pin-families.test.mjs` recomputes the ratios
 * the table cites from them.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OPTS, OUTCOMES, GATE_OUTCOMES, classify, cellRow, isDataPoint, summarise, anchorMismatches,
  writeDataProblems, DSE_ANCHOR, refusalOf,
} from '../tools/lib/disable-dse-batch.mjs';
import * as walkBatch from '../tools/lib/intervene-batch.mjs';
import { interventionVerdict } from '../lib/pin-families.mjs';
import { VARIANTS, passName, SET_EXIT_REASONS } from '../lib/gcc-disable-set.mjs';
import { GCC_EXIT_REASONS, fixtureControlHeld } from '../lib/gcc-disable-tree.mjs';
import { absolutePathHits } from '../lib/provenance.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LANE = path.resolve(HERE, '..');
const REPO = path.resolve(LANE, '..', '..', '..');
const BATCH = path.join(LANE, 'tools', 'disable-dse-batch.mjs');
const FIND = JSON.parse(readFileSync(path.resolve(LANE, '..', 'ai-generated', 'data', 'r2-build-rows.json'), 'utf8'));
const recordPath = (v) => path.join(LANE, 'data', `r2-disable-${v}-gcc-13.json`);
const RECORDS = Object.fromEntries(Object.keys(VARIANTS).map((v) => [v, existsSync(recordPath(v)) ? JSON.parse(readFileSync(recordPath(v), 'utf8')) : null]));
const WALK = JSON.parse(readFileSync(path.join(LANE, 'data', 'r2-fdisable-tree-gcc-13.json'), 'utf8'));

// ---------------------------------------------------------------------------
// synthetic reports, in the shape the batch writes them

const EV = (over = {}) => ({
  positionsTried: 1, asmChannelRead: true, irChannelRead: true, cameBackAt: [],
  replayReproducedLoss: true, controlHeld: true, ...over,
});
const report = (over = {}) => ({
  stock: { verdict: 'WIPE_ELIMINATED', control: 'PRESENT' },
  controls: { coResident: 'vgctl_control', fixtureOwn: null },
  verdict: { verdict: 'NOT_ENOUGH_EVIDENCE', why: 'x' },
  gateEvidence: EV(),
  dumpWalk: {
    status: 'first-indifferent-dump-located', firstIndifferentDump: '043t.cddce1', dumpsCompared: 185, dumpsObserved: 181,
    treeDumps: 121, unpaired: { unpaired: 0 },
    beforeDse1: { key: '041t.mergephi1', state: 'WIPE_SURVIVED', memsetToken: true },
    dseDumps: [{ key: '042t.dse1', state: 'WIPE_SURVIVED', memsetToken: false }],
  },
  channelControls: [{ stage: 'tree', misspelledPass: 'tree-dse1xx', exitCode: 1, refused: true }],
  interventions: [{
    disabledPasses: ['tree-dse1'], status: 'intervened', disableNoteSeen: [{ pass: 'tree-dse1', w: true, wo: true }],
    dumpChecked: ['tree-dse1'], stillDumped: [], asm: 'WIPE_ELIMINATED', control: 'PRESENT', fixtureControl: 'NOT_DECLARED',
    cameBack: false, firstIndifferentDumpAfter: '116t.dse2', firstIndifferentDumpStatus: 'first-indifferent-dump-located',
  }],
  ...over,
});
const cell = (over = {}, rep = report()) => cellRow({ id: 'm_N_s_r1', fn: 'f', opt: '-O2', exit: 0, report: rep, find: 'WIPE_ELIMINATED', ...over });

// ---------------------------------------------------------------------------
// one cell's outcome, held to the walk channel's words

test('the outcome words are the walk channel\'s, imported, and the gate\'s three readings are a subset of them', () => {
  assert.equal(OUTCOMES, walkBatch.OUTCOMES, 'the same frozen list, not a copy');
  assert.equal(OPTS, walkBatch.OPTS);
  for (const w of GATE_OUTCOMES) assert.ok(OUTCOMES.includes(w), w);
});

test('classify gives the walk channel\'s word for every report both channels can name, and differs only on the reason this one adds', () => {
  const reports = [
    [0, report()],
    [0, report({ verdict: { verdict: 'CAME_BACK' }, gateEvidence: EV({ cameBackAt: ['tree-dse1'] }) })],
    [0, report({ verdict: { verdict: 'NEVER_CAME_BACK' }, gateEvidence: EV({ positionsTried: 7 }) })],
    [0, report({ verdict: { verdict: 'NEVER_CAME_BACK' }, gateEvidence: EV() })], // the gate says NOT_ENOUGH_EVIDENCE
    [0, report({ stock: { verdict: 'WIPE_SURVIVED' }, verdict: undefined })],
    [0, report({ stock: { verdict: 'VERIFICATION_INCOMPLETE' }, verdict: undefined })],
    [0, report({ verdict: undefined })],
    [0, report({ gateEvidence: undefined })],
    [2, report({ stock: { verdict: 'ABLATION_DID_NOT_COMPILE' }, verdict: undefined })],
    [0, report({ stock: { verdict: 'ABLATION_DID_NOT_COMPILE' }, verdict: undefined })],
    [2, report({ verdict: { verdict: 'BROKEN_MEASUREMENT' }, gateEvidence: EV({ controlHeld: false }) })],
    [2, report({ verdict: { verdict: 'NOT_ENOUGH_EVIDENCE' } })],
    [2, report({ verdict: { verdict: 'BROKEN_MEASUREMENT', reason: 'NOT_A_REASON' } })],
    [3, null], [-1, null], [0, null], [5, report()],
    ...Object.keys(GCC_EXIT_REASONS).map((reason) => [2, report({ verdict: { verdict: 'BROKEN_MEASUREMENT', reason } })]),
  ];
  for (const [exit, rep] of reports) {
    assert.equal(classify({ exit, report: rep }).outcome, walkBatch.classify({ exit, report: rep }).outcome,
      `exit ${exit}, verdict ${rep?.verdict?.verdict}, reason ${rep?.verdict?.reason}`);
  }
  const ran = { exit: 2, report: report({ verdict: { verdict: 'BROKEN_MEASUREMENT', reason: 'DISABLED_PASS_RAN' } }) };
  assert.equal(classify(ran).outcome, 'no-reading', 'this candidate names DISABLED_PASS_RAN');
  assert.equal(walkBatch.classify(ran).outcome, 'tool-error', 'the walk channel does not');
  assert.deepEqual(Object.keys(SET_EXIT_REASONS).filter((k) => !(k in GCC_EXIT_REASONS)), ['DISABLED_PASS_RAN']);
});

test('a data point is a reading taken with controls held that the gate read -- NOT_ENOUGH_EVIDENCE included when a pass was taken out', () => {
  assert.equal(isDataPoint(cell()), true, 'one pass out, wipe still gone: a reading of the candidate');
  assert.equal(isDataPoint(cell({}, report({ verdict: { verdict: 'CAME_BACK' }, gateEvidence: EV({ cameBackAt: ['tree-dse1'] }) }))), true);
  assert.equal(isDataPoint(cell({}, report({ gateEvidence: EV({ positionsTried: 0, asmChannelRead: false }) }))), false,
    'NOT_ENOUGH_EVIDENCE with nothing taken out is the walk channel\'s kind, and is not a data point');
  assert.equal(isDataPoint(cell({}, report({ gateEvidence: EV({ positionsTried: 0 }) }))), false,
    'nothing taken out, even with the asm channel read');
  assert.equal(isDataPoint(cell({}, report({ gateEvidence: EV({ asmChannelRead: false }) }))), false);
  assert.equal(isDataPoint(cell({}, report({ stock: { verdict: 'WIPE_SURVIVED', control: 'PRESENT' } }))), false,
    'the stock compile disagrees with the find step');
  assert.equal(isDataPoint(cell({}, report({ gateEvidence: EV({ controlHeld: 1 }) }))), false,
    'controlHeld is the recorded boolean true, not something truthy');
  assert.equal(isDataPoint(cell({ find: 'WIPE_SURVIVED' })), false, 'a loss the find step did not see');
  assert.equal(isDataPoint(cell({ find: null })), false);
  assert.equal(isDataPoint({ ...cell(), gateEvidence: EV({ controlHeld: false }) }), false, 'controlHeld is read on the point');
  assert.equal(isDataPoint({ ...cell(), outcome: 'came-back' }), false, 'an outcome word the gate does not give for the evidence');
  assert.equal(isDataPoint(cell({ exit: 2 }, report({ verdict: { verdict: 'BROKEN_MEASUREMENT' }, gateEvidence: EV({ controlHeld: false }) }))), false);
});

test('the summary counts every cell once and builds the ratio from the data points only', () => {
  const cells = [
    cell({ id: 'a' }),
    cell({ id: 'b' }, report({ verdict: { verdict: 'CAME_BACK' }, gateEvidence: EV({ cameBackAt: ['tree-dse1'] }) })),
    cell({ id: 'c', exit: 2 }, report({ verdict: { verdict: 'BROKEN_MEASUREMENT', reason: 'CONTROL_NOT_PRESENT' }, gateEvidence: { ...EV({ positionsTried: 0, asmChannelRead: false, controlHeld: false }), fatality: 'CONTROL_NOT_PRESENT' } })),
    cell({ id: 'd', find: 'WIPE_SURVIVED' }, report({ stock: { verdict: 'WIPE_SURVIVED' }, verdict: undefined, gateEvidence: undefined, interventions: [] })),
    cell({ id: 'e', find: 'WIPE_SURVIVED' }),
  ];
  const s = summarise(cells);
  assert.equal(s.cells, 5);
  assert.equal(Object.values(s.byOutcome).reduce((x, y) => x + y, 0), 5);
  assert.deepEqual(s.ratio, { num: 1, den: 2 }, 'e reads not-enough-evidence but its stock disagrees with the find step');
  assert.deepEqual(s.controlsNotHeld, ['c|-O2']);
  assert.deepEqual(s.byRefusal, { CONTROL_NOT_PRESENT: 1 });
  assert.equal(refusalOf(cells[2]), 'CONTROL_NOT_PRESENT');
  assert.deepEqual(s.pointsByOutcome, { 'came-back': 1, 'not-enough-evidence': 1 });
  assert.deepEqual(s.notBackNextIndifferent, { '116t.dse2': 1 });
  assert.deepEqual(s.notBackIds, ['a|-O2']);
});

// ---------------------------------------------------------------------------
// the anchor, and what may be written to data/

const anchorRow = (variant, over = {}, rep = {}) => {
  const back = variant === 'every-dse';
  return cellRow({
    id: 'fixture', fn: 'handle_request', opt: '-O2', exit: 0, find: null,
    report: report({
      controls: { coResident: 'vgctl_control', fixtureOwn: 'wipe_kept' },
      dumpWalk: { ...report().dumpWalk, dumpsCompared: 186, dumpsObserved: 181 },
      ...(back ? { verdict: { verdict: 'CAME_BACK' }, gateEvidence: EV({ positionsTried: 7, cameBackAt: ['all'] }) } : {}),
      ...rep,
    }),
    ...over,
  });
};

test('the anchor gives back the 2026-11-11 walk, the 2026-12-07 dump reading and the 2026-12-11 hand reading, or says how it does not', () => {
  for (const v of Object.keys(VARIANTS)) assert.deepEqual(anchorMismatches(anchorRow(v), v), [], v);
  assert.deepEqual(DSE_ANCHOR.outcome, { dse1: 'not-enough-evidence', 'every-dse': 'came-back' });
  const has = (row, v, re) => anchorMismatches(row, v).some((m) => re.test(m));
  assert.ok(has(anchorRow('dse1', {}, { dumpWalk: { ...report().dumpWalk, dumpsCompared: 185, dumpsObserved: 181 } }), 'dse1', /^dumpsCompared/));
  assert.ok(has(anchorRow('dse1', {}, { dumpWalk: { ...report().dumpWalk, dumpsCompared: 186, dumpsObserved: 181, firstIndifferentDump: '042t.dse1' } }), 'dse1', /^firstIndifferentDump/));
  assert.ok(has(anchorRow('dse1', {}, { dumpWalk: { ...report().dumpWalk, dumpsCompared: 186, dumpsObserved: 181, beforeDse1: { key: '041t.mergephi1', memsetToken: false } } }), 'dse1', /^beforeDse1/),
    'the call must still be spelled in the dump before dse1');
  assert.ok(has(anchorRow('dse1', {}, { dumpWalk: { ...report().dumpWalk, dumpsCompared: 186, dumpsObserved: 181, dseDumps: [{ key: '042t.dse1', state: 'WIPE_ELIMINATED', memsetToken: false }] } }), 'dse1', /^dse1/),
    'the regions must still differ at dse1 -- the reason the walk names cddce1');
  assert.ok(has(anchorRow('dse1'), 'every-dse', /^outcome/), 'the dse1 anchor is not the every-dse anchor');
  assert.ok(has(anchorRow('every-dse'), 'dse1', /^outcome/));
  assert.ok(has(anchorRow('dse1', {}, { controls: { coResident: 'vgctl_control', fixtureOwn: null } }), 'dse1', /wipe_kept/));
  assert.ok(has(anchorRow('dse1', {}, { channelControls: [{ stage: 'tree', misspelledPass: 'tree-dse1xx', exitCode: 0, refused: false }] }), 'dse1', /misspelled/));
  assert.ok(has(anchorRow('dse1', {}, { channelControls: [] }), 'dse1', /misspelled/), 'no control (b) at all is not a control that held');
  assert.ok(has(anchorRow('dse1', { opt: '-O1' }), 'dse1', /^opt/));
  assert.deepEqual(anchorMismatches(null, 'dse1'), ['no anchor run']);
  assert.ok(has(anchorRow('dse1'), 'no-such-variant', /no anchor outcome/));
});

test('data/ gets the whole sweep or nothing', () => {
  const ids = ['a', 'b'];
  const full = ids.flatMap((id) => OPTS.map((opt) => cell({ id, opt })));
  const ok = { cells: full, ids, opts: [...OPTS], anchor: anchorRow('dse1'), variant: 'dse1' };
  assert.deepEqual(writeDataProblems(ok), []);
  assert.ok(writeDataProblems({ ...ok, cells: full.slice(1) }).some((p) => /were not run/.test(p)));
  assert.ok(writeDataProblems({ ...ok, cells: [...full, full[0]] }).some((p) => /more than once/.test(p)));
  assert.ok(writeDataProblems({ ...ok, cells: [...full, cell({ id: 'z' })] }).some((p) => /not in the selection/.test(p)));
  assert.ok(writeDataProblems({ ...ok, opts: ['-O2'] }).some((p) => /levels/.test(p)));
  assert.ok(writeDataProblems({ ...ok, anchor: null }).some((p) => /anchor did not reproduce/.test(p)));
  assert.ok(writeDataProblems({ ...ok, variant: 'every-dse' }).some((p) => /anchor did not reproduce/.test(p)), 'the anchor is the variant\'s own');
  const err = [...full]; err[3] = cell({ id: err[3].id, opt: err[3].opt, exit: 5 });
  assert.ok(writeDataProblems({ ...ok, cells: err }).some((p) => /could not classify/.test(p)));
});

// ---------------------------------------------------------------------------
// the command line, on invocations it must refuse before asking for a compiler

function batch(args) {
  try {
    const stdout = execFileSync(process.execPath, [BATCH, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { code: 0, stdout, stderr: '' };
  } catch (e) { return { code: e.status, stdout: String(e.stdout), stderr: String(e.stderr) }; }
}
const LAB = path.join(tmpdir(), 'vg-disable-dse-batch-test');

test('the CLI refuses what it cannot act on with 4, before any compiler is run', () => {
  assert.equal(batch(['--variant', 'dse1']).code, 4, 'no --out');
  assert.equal(batch(['--out', path.join(LANE, 'lab'), '--variant', 'dse1']).code, 4, '--out inside the repository');
  assert.equal(batch(['--out', LAB]).code, 4, 'no --variant');
  assert.equal(batch(['--out', LAB, '--variant', 'dse2']).code, 4, 'a variant that is not one');
  assert.equal(batch(['--out', LAB, '--variant', 'dse1', '--cc', 'clang-18']).code, 4, 'not gcc');
  assert.equal(batch(['--out', LAB, '--variant', 'dse1', '--opts', '-O9']).code, 4, 'a level the lane does not measure');
  assert.equal(batch(['--out', LAB, '--variant', 'dse1', '--ids', 'no_such_file_r9']).code, 4, 'an id the corpus does not hold');
  assert.equal(batch(['--out', LAB, '--variant', 'dse1', '--bogus']).code, 4, 'an unknown argument');
  const one = walkBatch.removableIds(FIND)[0];
  const partial = batch(['--out', LAB, '--variant', 'dse1', '--ids', one, '--write-data', '--anchor-fixture', LAB]);
  assert.equal(partial.code, 4, '--write-data on one file is not the sweep');
  assert.match(partial.stderr, /--write-data records the corpus sweep/);
  const noAnchor = batch(['--out', LAB, '--variant', 'every-dse', '--write-data']);
  assert.equal(noAnchor.code, 4);
  assert.match(noAnchor.stderr, /needs --anchor-fixture/);
});

// ---------------------------------------------------------------------------
// the tracked records, both variants

const each = (fn) => { for (const [v, R] of Object.entries(RECORDS)) fn(v, R); };

test('both tracked sweeps exist and are the whole sweep: 133 removable files at five levels, one row each, the variant named', () => {
  each((v, R) => {
    assert.ok(R, `data/r2-disable-${v}-gcc-13.json is missing`);
    assert.equal(R.schemaVersion, 'disable-set-sweep/1');
    assert.equal(R.toolchain.cc, 'gcc-13');
    assert.match(R.toolchain.banner, /\b13\.3\.0\b/, `${v}: GCC13_DSE_PASSES is gcc 13.3's list`);
    assert.deepEqual(R.variant, {
      id: v, candidate: VARIANTS[v].candidate,
      passes: VARIANTS[v].passes.map(passName), flags: VARIANTS[v].passes.map((p) => `-fdisable-${passName(p)}`),
    });
    const ids = walkBatch.removableIds(FIND);
    assert.equal(R.selection.files, ids.length);
    assert.deepEqual(R.selection.opts, [...OPTS]);
    assert.deepEqual(writeDataProblems({ cells: R.cells, ids, opts: R.selection.opts, anchor: R.anchor, variant: v }), [], v);
    assert.equal(R.cells.length, 665);
  });
});

test('every row\'s find-step verdict is the tracked row\'s, and every find-step elimination is in each sweep once', () => {
  const found = FIND.filter((r) => r.kind === 'erasure' && r.cc === 'gcc-13' && r.verdict === 'WIPE_ELIMINATED');
  assert.equal(found.length, 432);
  each((v, R) => {
    for (const c of R.cells) assert.equal(c.find, walkBatch.findVerdict(FIND, { id: c.id, cc: 'gcc-13', opt: c.opt }), `${v} ${c.id} ${c.opt}`);
    const byKey = new Map(R.cells.map((c) => [`${c.id}|${c.opt}`, c]));
    for (const r of found) assert.ok(byKey.has(`${r.id}|${r.opt}`), `${v}: ${r.id} ${r.opt}`);
  });
});

test('every gate outcome is the gate\'s verdict for the evidence the row carries, and the summary is the summary of the rows', () => {
  each((v, R) => {
    let n = 0;
    for (const c of R.cells) {
      if (!GATE_OUTCOMES.includes(c.outcome)) continue;
      assert.equal(interventionVerdict(c.gateEvidence).verdict, c.verdict, `${v} ${c.id} ${c.opt}`);
      n++;
    }
    assert.equal(n, 432, `${v}: every find-step elimination reached the gate`);
    for (const c of R.cells) if (c.outcome === 'no-reading' && c.reason !== null) assert.ok(c.reason in SET_EXIT_REASONS, `${v} ${c.id}`);
    assert.deepEqual(R.summary, summarise(R.cells), v);
  });
});

test('every row\'s gate evidence is what its own reading says, so a reading cannot move without the verdict moving', () => {
  each((v, R) => {
    const n = VARIANTS[v].passes.length;
    let checked = 0;
    for (const c of R.cells) {
      const at = `${v} ${c.id} ${c.opt}`;
      if (!c.gateEvidence) { assert.deepEqual(c.readings, [], `${at}: readings with no gate evidence`); continue; }
      assert.equal(c.readings.length, 1, `${at}: one reading per cell`);
      const r = c.readings[0];
      const want = r.status === 'intervened' && r.asm === 'WIPE_SURVIVED' && r.control === 'PRESENT'
        && fixtureControlHeld({ verdict: r.fixtureControl }, false);
      assert.equal(r.cameBack, want, `${at}: cameBack`);
      assert.deepEqual(c.gateEvidence.cameBackAt, r.cameBack ? [r.passes.join('+')] : [], `${at}: cameBackAt`);
      assert.equal(c.gateEvidence.positionsTried, r.status === 'intervened' ? n : 0, `${at}: positionsTried`);
      if (c.gateEvidence.controlHeld === true) {
        assert.equal(r.control, 'PRESENT', `${at}: controlHeld with the reading's control ${r.control}`);
        assert.ok(fixtureControlHeld({ verdict: r.fixtureControl }, false), `${at}: fixture-own ${r.fixtureControl}`);
      }
      checked++;
    }
    assert.equal(checked, 432, `${v}: every find-step elimination carries gate evidence`);
  });
});

test('every reading took out exactly the variant\'s passes, each announced in both units, none of them dumped', () => {
  each((v, R) => {
    const want = VARIANTS[v].passes.map(passName);
    for (const c of R.cells) {
      for (const r of c.readings) {
        const at = `${v} ${c.id} ${c.opt}`;
        assert.deepEqual(r.passes, want, at);
        assert.equal(r.status, 'intervened', at);
        assert.deepEqual(r.notes.map((x) => x.pass), want, `${at}: a note per pass`);
        assert.ok(r.notes.every((x) => x.w === true && x.wo === true), `${at}: announced in both units`);
        assert.deepEqual(r.stillDumped, [], at);
        assert.ok(r.dumpChecked.includes('tree-dse1'), `${at}: tree-dse1's dump was there to check`);
        assert.ok(r.dumpChecked.every((p) => want.includes(p)), at);
        assert.equal(r.fixtureControl, 'NOT_DECLARED', at);
      }
      if (c.readings.length) {
        assert.deepEqual(c.misspell.map((m) => m.stage), [...new Set(VARIANTS[v].passes.map((p) => p.stage))], `${v} ${c.id}: control (b) per stage`);
        assert.ok(c.misspell.every((m) => m.refused === true && m.exit !== 0), `${v} ${c.id}: misspelling refused`);
      }
      assert.equal(c.fixtureControl, null, `${v} ${c.id}: no fixture-own control declared`);
    }
  });
});

test('the dump check covers six of the seven passes in every cell, and tree-dse4 exactly where it runs', () => {
  const R = RECORDS['every-dse'];
  const six = ['tree-dse1', 'tree-dse2', 'tree-dse3', 'tree-dse5', 'rtl-dse1', 'rtl-dse2'];
  const dse4 = R.cells.filter((c) => c.walk?.dseDumps.some((d) => /t\.dse4$/.test(d.key)));
  assert.equal(dse4.length, 7);
  assert.ok(dse4.every((c) => c.id.includes('pwverify') && ['-O2', '-O3'].includes(c.opt)), 'pwverify files at -O2 and -O3');
  const flat = readFileSync(path.join(LANE, 'PIN-FAMILIES.md'), 'utf8').replace(/\s+/g, ' ');
  assert.ok(flat.includes(`on the corpus it writes one in ${dse4.length} cells, \`pwverify\` files at -O2 and -O3`), 'the prose\'s count of tree-dse4 cells');
  assert.ok(flat.includes(`and \`tree-dse4\` as well in the ${dse4.length} cells where it runs`), 'the prose\'s dumpChecked sentence');
  for (const c of R.cells) {
    if (!c.readings.length) continue;
    const runs4 = dse4.includes(c);
    assert.deepEqual(c.readings[0].dumpChecked, runs4 ? VARIANTS['every-dse'].passes.map(passName) : six, `${c.id} ${c.opt}`);
  }
});

test('the undisturbed build is the walk channel\'s walk: stock verdict and walk equal its record in every cell, in both sweeps', () => {
  const walk = new Map(WALK.cells.map((c) => [`${c.id}|${c.opt}`, c]));
  const shape = (c) => ({
    stock: c.stock, stockControl: c.stockControl,
    walk: c.walk ? [c.walk.status, c.walk.firstIndifferentDump, c.walk.dumpsCompared, c.walk.dumpsObserved, c.walk.treeDumps, c.walk.unpaired] : null,
  });
  each((v, R) => {
    for (const c of R.cells) assert.deepEqual(shape(c), shape(walk.get(`${c.id}|${c.opt}`)), `${v} ${c.id} ${c.opt}`);
    assert.deepEqual(shape(R.anchor), shape(WALK.anchor), `${v}: the anchor's walk`);
  });
});

test('the anchor in each record reproduces, and is read with the fixture\'s own control', () => {
  each((v, R) => {
    const A = R.anchor;
    assert.deepEqual(anchorMismatches(A, v), [], v);
    assert.equal(A.fixtureControl, 'wipe_kept');
    assert.equal(A.exit, 0, v);
    // the anchor's verdict is the gate's for the evidence it carries, like every row's
    assert.equal(interventionVerdict(A.gateEvidence).verdict, A.verdict, `${v}: the anchor's verdict word`);
    assert.equal(A.outcome, classify({ exit: A.exit, report: { stock: { verdict: A.stock }, verdict: { verdict: A.verdict }, gateEvidence: A.gateEvidence } }).outcome);
    // and its one reading is the variant's, announced, undumped, with both controls PRESENT
    const want = VARIANTS[v].passes.map(passName);
    assert.equal(A.readings.length, 1, v);
    const r = A.readings[0];
    assert.deepEqual(r.passes, want, v);
    assert.equal(r.status, 'intervened', v);
    assert.deepEqual(r.notes.map((x) => x.pass), want, v);
    assert.ok(r.notes.every((x) => x.w === true && x.wo === true), `${v}: the anchor's disables announced in both units`);
    assert.deepEqual(r.stillDumped, [], v);
    assert.ok(!r.dumpChecked.includes('tree-dse4'), `${v}: tree-dse4 writes no dump on the fixture`);
    assert.equal(r.control, 'PRESENT', v);
    assert.equal(r.fixtureControl, 'PRESENT', `${v}: wipe_kept read PRESENT in the reading`);
    assert.equal(r.cameBack, v === 'every-dse', `${v}: the hand reading -- back with every pass out, not with tree-dse1 alone`);
    assert.equal(r.asm, v === 'every-dse' ? 'WIPE_SURVIVED' : 'WIPE_ELIMINATED', v);
    assert.equal(A.gateEvidence.controlHeld, true, v);
    assert.equal(A.gateEvidence.positionsTried, want.length, v);
  });
});

test('PIN-FAMILIES.md prints both sweeps\' counts as the records have them, table and sentences', () => {
  const md = readFileSync(path.join(LANE, 'PIN-FAMILIES.md'), 'utf8');
  const head = '#### gcc — dead-store elimination itself, taken out by name, 2026-12-11';
  const start = md.indexOf(head);
  assert.ok(start >= 0, 'PIN-FAMILIES.md no longer has the dead-store section');
  const sec = md.slice(start, md.indexOf('\n#### ', start + 10));
  const label = { '`tree-dse1`': 'dse1', 'every DSE pass': 'every-dse' };
  const rows = sec.split('\n').filter((l) => /^\| `[a-z-]+` \| /.test(l));
  assert.equal(rows.length, 5, 'the outcome table lost or gained a row');
  for (const l of rows) {
    const cells = l.split('|').map((x) => x.trim()).filter(Boolean);
    const word = cells[0].replace(/`/g, '');
    const v = label[cells[1]];
    assert.ok(v, `unknown candidate label ${cells[1]}`);
    const s = RECORDS[v].summary;
    const nums = cells.slice(2).map(Number);
    OPTS.forEach((o, i) => assert.equal(nums[i], s.byOpt[o]?.[word] ?? 0, `${v} ${word} at ${o}`));
    assert.equal(nums[5], s.byOutcome[word] ?? 0, `${v} ${word} total`);
  }
  each((v, R) => {
    for (const w of Object.keys(R.summary.byOutcome)) {
      const lab = Object.keys(label).find((k) => label[k] === v);
      assert.ok(rows.some((l) => l.startsWith(`| \`${w}\` | ${lab} |`)), `${v} ${w} is not in the prose table`);
    }
    const s = R.summary;
    assert.deepEqual(s.byExit, { 0: 665 }, `${v}: the prose says every cell exited 0`);
    assert.deepEqual(s.byRefusal, {});
    assert.deepEqual(s.toolErrors, []);
    assert.deepEqual(s.anchorDisagreements, []);
    assert.deepEqual(s.controlsNotHeld, []);
    assert.equal(s.findEliminations, 432);
    assert.equal(R.cells.flatMap((c) => c.readings).length, 432, `${v}: 432 readings`);
  });
  const flat = sec.replace(/\s+/g, ' ');
  const a = RECORDS.dse1.summary, b = RECORDS['every-dse'].summary;
  assert.ok(flat.includes(`**\`tree-dse1\` alone: ${a.ratio.num}/${a.ratio.den}**`));
  assert.ok(flat.includes(`**Every DSE pass at once: ${b.ratio.num}/${b.ratio.den}**`));
  assert.ok(flat.includes(`${a.byOpt['-O1']['came-back']} of the ${a.ratio.num} are at -O1`));
  const nb = a.notBackNextIndifferent;
  assert.ok(flat.includes(`in ${nb['116t.dse2']} it now stops making a difference at \`116t.dse2\``));
  const other = Object.entries(nb).filter(([k]) => k !== '116t.dse2' && !k.startsWith('(')).reduce((x, [, n]) => x + n, 0);
  assert.ok(flat.includes(`in ${other} at a copy-propagation or \`stdarg\` dump`));
  assert.ok(Object.keys(nb).filter((k) => k !== '116t.dse2' && !k.startsWith('(')).every((k) => /copyprop|stdarg/.test(k)));
  assert.ok(flat.includes(`in ${nb['(no-indifference-observed)']} the regions still differed`));
  // the 25 cells the walk channel had no position for
  const noPos = WALK.cells.filter((c) => c.outcome === 'not-enough-evidence').map((c) => `${c.id}|${c.opt}`);
  assert.equal(noPos.length, 25);
  const outcomeIn = (R, k) => R.cells.find((c) => `${c.id}|${c.opt}` === k).outcome;
  assert.ok(noPos.every((k) => outcomeIn(RECORDS['every-dse'], k) === 'came-back'), 'every DSE pass brings back all 25');
  const four = noPos.filter((k) => outcomeIn(RECORDS.dse1, k) === 'came-back').length;
  assert.ok(flat.includes(`\`tree-dse1\` alone brings back ${four} of those 25`));
});

test('the records carry no absolute path, and the files they name exist', () => {
  each((v, R) => {
    assert.deepEqual(absolutePathHits(readFileSync(recordPath(v), 'utf8')), [], v);
    assert.deepEqual(Object.keys(R.tools).sort(), [
      'compiler/eval/repair-loop/lib/gcc-disable-set.mjs',
      'compiler/eval/repair-loop/lib/gcc-disable-tree.mjs',
      'compiler/eval/repair-loop/tools/disable-dse-batch.mjs',
      'compiler/eval/repair-loop/tools/intervene.mjs',
      'compiler/eval/repair-loop/tools/lib/disable-dse-batch.mjs',
    ]);
    for (const rel of Object.keys(R.tools)) assert.ok(existsSync(path.join(REPO, rel)), rel);
    assert.ok(Object.values(R.tools).every((h) => /^[0-9a-f]{64}$/.test(h)));
    assert.ok(existsSync(path.join(REPO, R.selection.findRows)));
    assert.ok(existsSync(path.join(REPO, R.selection.corpus)));
  });
  // the two sweeps were run by the same code
  assert.deepEqual(RECORDS.dse1.tools, RECORDS['every-dse'].tools);
});
