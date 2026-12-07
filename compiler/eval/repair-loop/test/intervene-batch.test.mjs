/**
 * The corpus sweep of the gcc `-fdisable-tree-<pass>` channel: the batch's own
 * decisions, its command-line refusals, and the tracked record it wrote.
 *
 * No compiler runs here. The pure half (`../tools/lib/intervene-batch.mjs`) is
 * driven over synthetic reports shaped like the ones `../tools/intervene.mjs`
 * writes; the CLI is spawned only on invocations it must refuse before it asks
 * for a compiler; and `../data/r2-fdisable-tree-gcc-13.json` is read back and
 * held to the find step's tracked rows and to its own summary, so a cell the
 * sweep dropped, a verdict the gate does not give, or a summary that drifted
 * from the rows fails here.
 *
 * WHAT NONE OF THIS IS: evidence that gcc behaves any particular way. The record
 * is that evidence, and `pin-families.test.mjs` recomputes the ratio the table
 * cites from it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OPTS, OUTCOMES, RATIO_OUTCOMES, removableIds, findVerdict, classify, cellRow, isDataPoint, controlsNotHeld,
  summarise, anchorMismatches, writeDataProblems, ANCHOR_RUN, refusalOf,
} from '../tools/lib/intervene-batch.mjs';
import { interventionVerdict } from '../lib/pin-families.mjs';
import { GCC_EXIT_REASONS, fixtureControlHeld } from '../lib/gcc-disable-tree.mjs';
import { absolutePathHits } from '../lib/provenance.mjs';
import { sweepCoverage } from '../../version-ladder/run-version-ladder.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LANE = path.resolve(HERE, '..');
const REPO = path.resolve(LANE, '..', '..', '..');
const BATCH = path.join(LANE, 'tools', 'intervene-batch.mjs');
const FIND = JSON.parse(readFileSync(path.resolve(LANE, '..', 'ai-generated', 'data', 'r2-build-rows.json'), 'utf8'));
const RECORD_PATH = path.join(LANE, 'data', 'r2-fdisable-tree-gcc-13.json');

// ---------------------------------------------------------------------------
// synthetic reports, in the shape intervene.mjs writes them

const EV = (over = {}) => ({
  positionsTried: 2, asmChannelRead: true, irChannelRead: true, cameBackAt: [],
  replayReproducedLoss: true, controlHeld: true, ...over,
});
const report = (over = {}) => ({
  stock: { verdict: 'WIPE_ELIMINATED', control: 'PRESENT' },
  controls: { coResident: 'vgctl_control', fixtureOwn: null },
  verdict: { verdict: 'NEVER_CAME_BACK', why: 'x' },
  gateEvidence: EV(),
  dumpWalk: {
    status: 'first-indifferent-dump-located', firstIndifferentDump: '043t.cddce1', dumpsCompared: 185, dumpsObserved: 181,
    treeDumps: 121, unpaired: { unpaired: 0 }, transitions: [1, 2], flipBacks: [1],
  },
  channelControls: { misspelledPass: 'cddce1xx', exitCode: 1, refused: true },
  interventions: [
    { disabledPasses: ['cddce1'], status: 'intervened', asm: 'WIPE_ELIMINATED', control: 'PRESENT', fixtureControl: 'NOT_DECLARED', cameBack: false, firstIndifferentDumpAfter: '102t.ccp2' },
    { disabledPasses: ['ccp2'], status: 'intervened', asm: 'WIPE_ELIMINATED', control: 'PRESENT', fixtureControl: 'NOT_DECLARED', cameBack: false, firstIndifferentDumpAfter: '043t.cddce1' },
    { disabledPasses: ['cddce1', 'ccp2'], status: 'intervened', asm: 'WIPE_ELIMINATED', control: 'PRESENT', fixtureControl: 'NOT_DECLARED', cameBack: false, firstIndifferentDumpAfter: null },
  ],
  ...over,
});
const cell = (over = {}, rep = report()) => cellRow({ id: 'm_N_s_r1', fn: 'f', opt: '-O2', exit: 0, report: rep, find: 'WIPE_ELIMINATED', ...over });

// ---------------------------------------------------------------------------
// the selection

test('the selection is the version-ladder sweep\'s: every id the tracked rows call kind=erasure, idiom=removable', () => {
  const ids = removableIds(FIND);
  assert.equal(ids.length, 133);
  assert.equal(ids.length, sweepCoverage(FIND, []).removableTotal, 'the two lanes must mean one set by "the removable files"');
  assert.deepEqual(ids, [...ids].sort(), 'sorted');
  assert.equal(new Set(ids).size, ids.length, 'unique');
  const covered = sweepCoverage(FIND, ids.map((id) => ({ id, anchorable: true })));
  assert.equal(covered.complete, true, 'the version ladder reads this selection as the complete sweep');
  assert.deepEqual(removableIds([{ kind: 'erasure', idiom: 'both', id: 'x' }, { kind: 'authz', idiom: 'removable', id: 'y' }]), []);
});

test('findVerdict is the one tracked row for (file, compiler, level), and null when there is not exactly one', () => {
  const rows = [{ kind: 'erasure', id: 'a', cc: 'gcc-13', opt: '-O2', verdict: 'WIPE_ELIMINATED' }];
  assert.equal(findVerdict(rows, { id: 'a', cc: 'gcc-13', opt: '-O2' }), 'WIPE_ELIMINATED');
  assert.equal(findVerdict(rows, { id: 'a', cc: 'gcc-13', opt: '-O1' }), null);
  assert.equal(findVerdict([...rows, ...rows], { id: 'a', cc: 'gcc-13', opt: '-O2' }), null, 'two rows for one cell is no anchor');
});

// ---------------------------------------------------------------------------
// one cell's outcome

test('every outcome word comes from the state that produces it', () => {
  assert.deepEqual(classify({ exit: 0, report: report() }), { outcome: 'never-came-back', why: null });
  assert.equal(classify({ exit: 0, report: report({ verdict: { verdict: 'CAME_BACK' }, gateEvidence: EV({ cameBackAt: ['cddce1'] }) }) }).outcome, 'came-back');
  assert.equal(classify({ exit: 0, report: report({ verdict: { verdict: 'NOT_ENOUGH_EVIDENCE' }, gateEvidence: EV({ positionsTried: 0, asmChannelRead: false }) }) }).outcome, 'not-enough-evidence');
  assert.equal(classify({ exit: 0, report: report({ stock: { verdict: 'WIPE_SURVIVED' }, verdict: undefined }) }).outcome, 'no-loss-to-replay');
  assert.equal(classify({ exit: 2, report: report({ stock: { verdict: 'ABLATION_DID_NOT_COMPILE' }, verdict: undefined }) }).outcome, 'ablation-did-not-compile');
  assert.equal(classify({ exit: 2, report: report({ verdict: { verdict: 'BROKEN_MEASUREMENT', reason: 'CHANNEL_NOT_CHECKED' } }) }).outcome, 'no-reading');
  assert.equal(classify({ exit: 2, report: report({ verdict: { verdict: 'BROKEN_MEASUREMENT' }, gateEvidence: EV({ controlHeld: false }) }) }).outcome, 'no-reading');
  for (const w of OUTCOMES) assert.ok(typeof w === 'string');
  assert.deepEqual([...RATIO_OUTCOMES], ['came-back', 'never-came-back']);
});

test('a stock compile with no verdict about the wipe is NOT "no loss to replay"', () => {
  // intervene.mjs exits 0 with NO_LOSS_TO_REPLAY whenever the stock verdict is
  // not WIPE_ELIMINATED -- including a blind control. Folding that into
  // no-loss-to-replay would file a broken cell as "the wipe survived".
  for (const v of ['VERIFICATION_INCOMPLETE', 'NOT_OBSERVED', 'COMPILE_ERROR']) {
    assert.equal(classify({ exit: 0, report: report({ stock: { verdict: v }, verdict: undefined }) }).outcome, 'stock-not-read', v);
  }
  const blind = cell({}, report({ stock: { verdict: 'VERIFICATION_INCOMPLETE', control: 'ABSENT' }, verdict: undefined }));
  assert.equal(blind.controlsNotHeld, true, 'a blind co-resident control in the stock compile is a control that did not hold');
});

test('a recorded verdict the gate does not give for the recorded evidence is a tool error, not a result', () => {
  const r = classify({ exit: 0, report: report({ verdict: { verdict: 'NEVER_CAME_BACK' }, gateEvidence: EV({ positionsTried: 1 }) }) });
  assert.equal(r.outcome, 'tool-error');
  assert.match(r.why, /the gate gives NOT_ENOUGH_EVIDENCE/);
  assert.equal(classify({ exit: 0, report: report({ gateEvidence: undefined }) }).outcome, 'tool-error', 'no evidence, no verdict');
});

test('exits other than 0 and 2, a missing report, and an unnamed refusal are tool errors', () => {
  for (const exit of [1, 3, 4, 5, -1]) assert.equal(classify({ exit, report: report() }).outcome, 'tool-error', `exit ${exit}`);
  assert.equal(classify({ exit: 0, report: null }).outcome, 'tool-error');
  assert.equal(classify({ exit: 2, report: report({ verdict: { verdict: 'BROKEN_MEASUREMENT', reason: 'NOT_A_REASON' } }) }).outcome, 'tool-error');
  assert.equal(classify({ exit: 2, report: report({ verdict: { verdict: 'NEVER_CAME_BACK' } }) }).outcome, 'tool-error');
  assert.equal(classify({ exit: 0, report: report({ verdict: undefined }) }).outcome, 'tool-error',
    'a loss with no verdict recorded is not a cell the batch may classify');
  assert.equal(classify({ exit: 0, report: report({ stock: { verdict: 'ABLATION_DID_NOT_COMPILE' }, verdict: undefined }) }).outcome, 'tool-error',
    'intervene.mjs exits 2 when the ablated unit does not compile; the same verdict at exit 0 is not that run');
});

test('controls that did not hold are named by the run\'s own words, and only by them', () => {
  const ctl = cell({ exit: 2 }, report({ verdict: { verdict: 'BROKEN_MEASUREMENT', reason: 'CONTROL_NOT_PRESENT' } }));
  assert.equal(ctl.controlsNotHeld, true);
  const gate = cell({ exit: 2 }, report({ verdict: { verdict: 'BROKEN_MEASUREMENT' }, gateEvidence: EV({ controlHeld: false }) }));
  assert.equal(gate.controlsNotHeld, true, 'the gate\'s BROKEN_MEASUREMENT with controlHeld false is a control that did not hold');
  assert.equal(refusalOf(gate), 'gate:BROKEN_MEASUREMENT');
  const other = cell({ exit: 2 }, report({ verdict: { verdict: 'BROKEN_MEASUREMENT', reason: 'NO_DUMPS' } }));
  assert.equal(other.controlsNotHeld, false, 'a walk with no dumps is broken, but not by a control');
  assert.equal(refusalOf(other), 'NO_DUMPS');
  assert.equal(cell().controlsNotHeld, false);
});

test('a data point is a gate reading with controls held whose stock compile agrees with the find step', () => {
  assert.equal(isDataPoint(cell()), true);
  assert.equal(isDataPoint(cell({ find: 'WIPE_SURVIVED' })), false, 'a loss the find step did not see is not a tracked cell');
  assert.equal(isDataPoint(cell({ find: null })), false);
  assert.equal(isDataPoint(cell({}, report({ verdict: { verdict: 'NOT_ENOUGH_EVIDENCE' }, gateEvidence: EV({ positionsTried: 0, asmChannelRead: false }) }))), false);
  const tampered = { ...cell(), gateEvidence: EV({ controlHeld: false }) };
  assert.equal(isDataPoint(tampered), false, 'controlHeld is checked on the point itself, not inferred from the outcome word');
});

test('the summary counts every cell once and builds the ratio from the data points only', () => {
  const cells = [
    cell({ id: 'a' }),
    cell({ id: 'b' }, report({ verdict: { verdict: 'CAME_BACK' }, gateEvidence: EV({ cameBackAt: ['cddce1'] }) })),
    cell({ id: 'c' }, report({ verdict: { verdict: 'NOT_ENOUGH_EVIDENCE' }, gateEvidence: EV({ positionsTried: 0, asmChannelRead: false }) })),
    cell({ id: 'd', exit: 2 }, report({ verdict: { verdict: 'BROKEN_MEASUREMENT', reason: 'CONTROL_NOT_PRESENT' } })),
    cell({ id: 'e', find: 'WIPE_SURVIVED' }, report({ stock: { verdict: 'WIPE_SURVIVED' }, verdict: undefined })),
    cell({ id: 'f', find: 'WIPE_SURVIVED' }),
  ];
  const s = summarise(cells);
  assert.equal(s.cells, 6);
  assert.equal(Object.values(s.byOutcome).reduce((a, b) => a + b, 0), 6);
  assert.deepEqual(s.ratio, { num: 1, den: 2 }, 'f reads never-came-back but its stock disagrees with the find step');
  assert.deepEqual(s.controlsNotHeld, ['d|-O2']);
  assert.deepEqual(s.anchorDisagreements, [{ id: 'f', opt: '-O2', find: 'WIPE_SURVIVED', stock: 'WIPE_ELIMINATED' }]);
  assert.equal(s.findEliminations, 4);
  assert.deepEqual(s.byRefusal, { CONTROL_NOT_PRESENT: 1 });
  assert.deepEqual(s.cameBackAt, { cddce1: 1 });
});

// ---------------------------------------------------------------------------
// the anchor, and what may be written to data/

const anchorRow = (over = {}, rep = {}) => cellRow({
  id: 'fixture', fn: 'handle_request', opt: '-O2', exit: 0, find: null,
  report: report({ dumpWalk: { ...report().dumpWalk, dumpsCompared: 186, dumpsObserved: 181 }, ...rep }), ...over,
});

test('the anchor reproduces the 2026-11-11 run or says field by field how it does not', () => {
  assert.deepEqual(anchorMismatches(anchorRow()), []);
  assert.deepEqual(ANCHOR_RUN.positions, ['cddce1', 'ccp2']);
  assert.ok(anchorMismatches(anchorRow({}, { dumpWalk: { ...report().dumpWalk, dumpsCompared: 185, dumpsObserved: 181 } }))
    .some((m) => /^dumpsCompared/.test(m)));
  assert.ok(anchorMismatches(anchorRow({}, { dumpWalk: { ...report().dumpWalk, firstIndifferentDump: '042t.dse1', dumpsCompared: 186, dumpsObserved: 181 } }))
    .some((m) => /^firstIndifferentDump/.test(m)));
  assert.ok(anchorMismatches(anchorRow({ opt: '-O1' })).some((m) => /^opt/.test(m)));
  assert.ok(anchorMismatches(anchorRow({}, { verdict: { verdict: 'CAME_BACK' }, gateEvidence: EV({ cameBackAt: ['cddce1'] }) }))
    .some((m) => /^verdict/.test(m)));
  // every field the 2026-11-11 run printed can match and the cell still not be a
  // result: a recorded verdict the gate does not give is a tool error, and an
  // anchor that is a tool error reproduced nothing
  const unread = anchorMismatches(anchorRow({}, { gateEvidence: EV({ positionsTried: 1 }) }));
  assert.deepEqual(unread, ['outcome tool-error']);
  assert.deepEqual(anchorMismatches(null), ['no anchor run']);
});

test('data/ gets the whole sweep or nothing', () => {
  const ids = ['a', 'b'];
  const full = ids.flatMap((id) => OPTS.map((opt) => cell({ id, opt })));
  const ok = { cells: full, ids, opts: [...OPTS], anchor: anchorRow() };
  assert.deepEqual(writeDataProblems(ok), []);
  assert.ok(writeDataProblems({ ...ok, cells: full.slice(1) }).some((p) => /were not run/.test(p)));
  assert.ok(writeDataProblems({ ...ok, cells: [...full, full[0]] }).some((p) => /more than once/.test(p)));
  assert.ok(writeDataProblems({ ...ok, cells: [...full, cell({ id: 'z' })] }).some((p) => /not in the selection/.test(p)));
  assert.ok(writeDataProblems({ ...ok, opts: ['-O2'] }).some((p) => /levels/.test(p)));
  assert.ok(writeDataProblems({ ...ok, anchor: null }).some((p) => /anchor did not reproduce/.test(p)));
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
const LAB = path.join(tmpdir(), 'vg-intervene-batch-test');

test('the CLI refuses what it cannot act on with 4, before any compiler is run', () => {
  assert.equal(batch(['--out', path.join(LANE, 'lab')]).code, 4, '--out inside the repository');
  assert.equal(batch([]).code, 4, 'no --out');
  assert.equal(batch(['--out', LAB, '--cc', 'clang-18']).code, 4, 'the clang channel is not this batch');
  assert.equal(batch(['--out', LAB, '--opts', '-O9']).code, 4, 'a level the lane does not measure');
  assert.equal(batch(['--out', LAB, '--ids', 'no_such_file_r9']).code, 4, 'an id the corpus does not hold');
  assert.equal(batch(['--out', LAB, '--bogus']).code, 4, 'an unknown argument');
  const one = removableIds(FIND)[0];
  const partial = batch(['--out', LAB, '--ids', one, '--write-data', '--anchor-fixture', LAB]);
  assert.equal(partial.code, 4, '--write-data on one file is not the sweep');
  assert.match(partial.stderr, /--write-data records the corpus sweep/);
  const noAnchor = batch(['--out', LAB, '--write-data']);
  assert.equal(noAnchor.code, 4, '--write-data without the anchor');
  assert.match(noAnchor.stderr, /needs --anchor-fixture/);
});

// ---------------------------------------------------------------------------
// the tracked record

const RECORD = existsSync(RECORD_PATH) ? JSON.parse(readFileSync(RECORD_PATH, 'utf8')) : null;

test('the tracked sweep exists and is the whole sweep: 133 removable files at five levels, one row each', () => {
  assert.ok(RECORD, 'data/r2-fdisable-tree-gcc-13.json is missing');
  assert.equal(RECORD.schemaVersion, 'fdisable-tree-sweep/1');
  assert.equal(RECORD.toolchain.cc, 'gcc-13');
  assert.deepEqual(RECORD.selection.opts, [...OPTS]);
  const ids = removableIds(FIND);
  assert.equal(RECORD.selection.files, ids.length);
  assert.deepEqual(writeDataProblems({ cells: RECORD.cells, ids, opts: RECORD.selection.opts, anchor: RECORD.anchor }), []);
  assert.equal(RECORD.cells.length, ids.length * OPTS.length);
});

test('every row\'s find-step verdict is the tracked row\'s, and every find-step elimination is in the sweep once', () => {
  for (const c of RECORD.cells) {
    assert.equal(c.find, findVerdict(FIND, { id: c.id, cc: 'gcc-13', opt: c.opt }), `${c.id} ${c.opt}`);
  }
  const found = FIND.filter((r) => r.kind === 'erasure' && r.cc === 'gcc-13' && r.verdict === 'WIPE_ELIMINATED');
  const byKey = new Map(RECORD.cells.map((c) => [`${c.id}|${c.opt}`, c]));
  for (const r of found) assert.ok(byKey.has(`${r.id}|${r.opt}`), `the find step's elimination ${r.id} ${r.opt} has no row in the sweep`);
  assert.equal(found.length, 432, 'the find step\'s gcc-13 eliminations, every one of them in the removable files');
});

test('every gate outcome in the record is the gate\'s verdict for the evidence the row carries', () => {
  let n = 0;
  for (const c of RECORD.cells) {
    if (!['came-back', 'never-came-back', 'not-enough-evidence'].includes(c.outcome)) continue;
    assert.equal(interventionVerdict(c.gateEvidence).verdict, c.verdict, `${c.id} ${c.opt}`);
    n++;
  }
  assert.ok(n > 400, `only ${n} gate outcomes`);
  for (const c of RECORD.cells) {
    if (c.outcome === 'no-reading' && c.reason !== null) assert.ok(c.reason in GCC_EXIT_REASONS, `${c.id} ${c.opt}: ${c.reason}`);
  }
});

test('the record\'s summary is the summary of its rows', () => {
  assert.deepEqual(RECORD.summary, summarise(RECORD.cells));
});

test('the anchor in the record reproduces the 2026-11-11 run, and the prose still quotes that run', () => {
  assert.deepEqual(anchorMismatches(RECORD.anchor), []);
  assert.equal(RECORD.anchor.fixtureControl, 'wipe_kept', 'the fixture is read with its own control, not with none');
  const md = readFileSync(path.join(LANE, 'PIN-FAMILIES.md'), 'utf8').replace(/\s+/g, ' ');
  assert.ok(md.includes(`the walk compared ${ANCHOR_RUN.dumpsCompared} dumps, ${ANCHOR_RUN.dumpsObserved} of which held the target function in both units`));
  assert.ok(md.includes(`The walk located \`${ANCHOR_RUN.firstIndifferentDump}\``));
  assert.ok(md.includes(`Disabling \`${ANCHOR_RUN.positions[0]}\`, then \`${ANCHOR_RUN.positions[1]}\``));
});

test('every corpus cell ran with no fixture-own control declared, and every reading says so', () => {
  for (const c of RECORD.cells) {
    assert.equal(c.fixtureControl, null, `${c.id} ${c.opt}`);
    for (const r of c.readings) assert.equal(r.fixtureControl, 'NOT_DECLARED', `${c.id} ${c.opt} ${r.passes.join('+')}`);
  }
});

test('every row\'s gate evidence is what its own readings say, so a reading cannot move without the verdict moving', () => {
  // Added 2026-12-07 after a mutation pass on this record. The gate test above
  // re-derives each verdict from `gateEvidence`, and `gateEvidence` is copied
  // from the report. Nothing tied it to `readings`, the per-compile rows printed
  // beside it. One reading turned into `WIPE_SURVIVED, cameBack: true`, or one
  // control turned `ABSENT`, left the whole suite green with the verdict still
  // NEVER_CAME_BACK. intervene.mjs computes `cameBackAt` and `controlHeld` from
  // exactly these readings, so the record has to agree with itself the same way.
  let checked = 0;
  for (const c of RECORD.cells) {
    if (!c.gateEvidence) { assert.deepEqual(c.readings, [], `${c.id} ${c.opt}: readings with no gate evidence`); continue; }
    const at = `${c.id} ${c.opt}`;
    for (const r of c.readings) {
      // gcc-disable-tree.mjs cameBack(), with the record's flattened words and the
      // declaration this sweep ran under (no fixture-own control)
      const want = r.status === 'intervened' && r.asm === 'WIPE_SURVIVED' && r.control === 'PRESENT'
        && fixtureControlHeld({ verdict: r.fixtureControl }, false);
      assert.equal(r.cameBack, want, `${at} ${r.passes.join('+')}: cameBack ${r.cameBack}, the reading says ${want}`);
    }
    assert.deepEqual(c.gateEvidence.cameBackAt, c.readings.filter((r) => r.cameBack).map((r) => r.passes.join('+')), `${at}: cameBackAt`);
    assert.equal(c.gateEvidence.positionsTried, c.readings.filter((r) => r.passes.length === 1 && r.status === 'intervened').length, `${at}: positionsTried`);
    if (c.gateEvidence.controlHeld === true) {
      for (const r of c.readings) {
        assert.equal(r.control, 'PRESENT', `${at} ${r.passes.join('+')}: controlHeld with this reading's control ${r.control}`);
        assert.ok(fixtureControlHeld({ verdict: r.fixtureControl }, false), `${at} ${r.passes.join('+')}: fixture-own ${r.fixtureControl}`);
      }
    }
    checked++;
  }
  assert.equal(checked, 432, 'every find-step elimination carries gate evidence');
});

test('the walk never names dse1, the pass that deletes the memset call: the measured candidate is the walk\'s position', () => {
  // PIN-FAMILIES.md says the 0/n is a statement about the position the walk
  // picks, not about taking dead-store elimination out. That sentence rests on
  // this: in no row of the sweep did the walk locate, or the channel disable,
  // dse1. If a re-record ever does, the sentence is stale and this goes red.
  for (const c of RECORD.cells) {
    assert.notEqual(c.walk?.firstIndifferentDump?.endsWith('.dse1'), true, `${c.id} ${c.opt}`);
    for (const r of c.readings) assert.ok(!r.passes.includes('dse1'), `${c.id} ${c.opt}: ${r.passes.join('+')}`);
  }
  assert.ok(!Object.keys(RECORD.summary.located).some((k) => k.endsWith('.dse1')));
});

test('PIN-FAMILIES.md prints the sweep\'s counts as the record has them, table and sentences both', () => {
  // The section's numbers are typed prose. They are read back here, so a re-record
  // that moves a count turns this red instead of leaving the prose describing a
  // run that no longer is the tracked one.
  const md = readFileSync(path.join(LANE, 'PIN-FAMILIES.md'), 'utf8');
  const start = md.indexOf('#### gcc — run over the corpus, 2026-12-07');
  assert.ok(start >= 0, 'PIN-FAMILIES.md no longer has the corpus-sweep section');
  const sec = md.slice(start, md.indexOf('\n#### ', start + 10));
  const s = RECORD.summary;
  const rows = sec.split('\n').filter((l) => /^\| `[a-z-]+` \|/.test(l));
  assert.equal(rows.length, 5, 'the outcome table lost a row');
  for (const l of rows) {
    const cells = l.split('|').map((x) => x.trim()).filter(Boolean);
    const word = cells[0].replace(/`/g, '');
    const nums = cells.slice(1).map(Number);
    OPTS.forEach((o, i) => assert.equal(nums[i], s.byOpt[o]?.[word] ?? 0, `${word} at ${o}`));
    assert.equal(nums[5], s.byOutcome[word] ?? 0, `${word} total`);
  }
  // every outcome the record holds is a row of the prose table
  for (const w of Object.keys(s.byOutcome)) assert.ok(rows.some((l) => l.startsWith(`| \`${w}\` |`)), `${w} is not in the prose table`);
  const flat = sec.replace(/\s+/g, ' ');
  assert.equal(s.cells, 665);
  assert.ok(flat.includes(`665 runs`));
  assert.deepEqual(s.byExit, { 0: 665 }, 'the prose says every run exited 0');
  assert.deepEqual(s.byRefusal, {});
  assert.deepEqual(s.toolErrors, []);
  assert.deepEqual(s.anchorDisagreements, [], 'the prose says the stock compile agreed with the find step in all 665 cells');
  assert.deepEqual(s.controlsNotHeld, []);
  assert.equal(s.findEliminations, 432);
  const readings = RECORD.cells.flatMap((c) => c.readings);
  assert.ok(flat.includes(`${readings.length} of them — was announced in both units`), `the prose's reading count, ${readings.length}`);
  assert.ok(readings.every((r) => r.status === 'intervened'), 'every reading announced in both units');
  const replayed = RECORD.cells.filter((c) => c.stock === 'WIPE_ELIMINATED');
  assert.equal(replayed.length, 432);
  assert.ok(replayed.every((c) => c.misspell?.refused === true), 'the misspelled pass was refused in every run with a loss to replay');
  for (const [dump, n] of Object.entries(s.located)) assert.ok(flat.includes(`\`${dump}\` in ${n}`), `located ${dump} ${n}`);
  for (const [pair, n] of Object.entries(s.positionsTried)) {
    const second = pair.split(' then ')[1];
    assert.ok(flat.includes(`\`${second}\` (${n})`), `second position ${pair} ${n}`);
  }
  const nee = RECORD.cells.filter((c) => c.outcome === 'not-enough-evidence');
  assert.ok(flat.includes(`${nee.length} cells with no position in this channel**, in ${new Set(nee.map((c) => c.id)).size} files`));
  assert.ok(nee.every((c) => c.walk.status === 'no-indifference-observed' && c.gateEvidence.positionsTried === 0));
  assert.ok(flat.includes(`**${s.ratio.num}/${s.ratio.den}**`));
});

test('the record carries no absolute path, and the files it names exist', () => {
  assert.deepEqual(absolutePathHits(readFileSync(RECORD_PATH, 'utf8')), []);
  for (const rel of Object.keys(RECORD.tools)) assert.ok(existsSync(path.join(REPO, rel)), rel);
  // every module that decided a cell's outcome is digested: the tool, its gcc
  // channel's rules, the batch, and the batch's classifier
  assert.deepEqual(Object.keys(RECORD.tools).sort(), [
    'compiler/eval/repair-loop/lib/gcc-disable-tree.mjs',
    'compiler/eval/repair-loop/tools/intervene-batch.mjs',
    'compiler/eval/repair-loop/tools/intervene.mjs',
    'compiler/eval/repair-loop/tools/lib/intervene-batch.mjs',
  ]);
  assert.ok(Object.values(RECORD.tools).every((h) => /^[0-9a-f]{64}$/.test(h)));
  assert.ok(existsSync(path.join(REPO, RECORD.selection.findRows)));
  assert.ok(existsSync(path.join(REPO, RECORD.selection.corpus)));
});
