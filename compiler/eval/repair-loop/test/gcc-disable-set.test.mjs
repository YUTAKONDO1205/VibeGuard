/**
 * gcc's dead-store elimination taken out by name: the channel's decisions,
 * without a compiler.
 *
 * `../lib/gcc-disable-set.mjs` holds every decision `../tools/disable-dse-batch.mjs`
 * makes about one cell. Each guard in `decideSetCell` has a case here that goes
 * red when the guard is deleted, and the two stderr messages each control reads
 * are quoted as gcc 13.3.0 printed them on 2026-12-11, in both stages.
 *
 * WHAT NONE OF THIS IS: evidence about gcc. The tracked sweeps are that, and
 * `disable-dse-batch.test.mjs` holds them.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GCC13_DSE_PASSES, VARIANTS, STAGE_LETTER, passName, disableFlag, stagesOf, noteSeen, unknownRefused,
  misspelledFor, dumpOf, stillDumped, dumpCheckedPasses, SET_READING_STATUSES, setReadingStatus, setCameBack,
  SET_EXIT_REASONS, setBrokenBecause, decideSetCell,
} from '../lib/gcc-disable-set.mjs';
import { GCC_EXIT_REASONS, orderDumps } from '../lib/gcc-disable-tree.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LANE = path.resolve(HERE, '..');

// ---------------------------------------------------------------------------
// the pass set and the two variants

test('the set is the seven dse passes gcc 13.3 lists, and the two variants are dse1 alone and all seven', () => {
  assert.deepEqual(GCC13_DSE_PASSES.map(passName),
    ['tree-dse1', 'tree-dse2', 'tree-dse3', 'tree-dse4', 'tree-dse5', 'rtl-dse1', 'rtl-dse2']);
  assert.deepEqual(VARIANTS.dse1.passes.map(disableFlag), ['-fdisable-tree-dse1']);
  assert.deepEqual(VARIANTS['every-dse'].passes.map(disableFlag), [
    '-fdisable-tree-dse1', '-fdisable-tree-dse2', '-fdisable-tree-dse3', '-fdisable-tree-dse4', '-fdisable-tree-dse5',
    '-fdisable-rtl-dse1', '-fdisable-rtl-dse2',
  ]);
  assert.deepEqual(stagesOf(VARIANTS.dse1.passes), ['tree']);
  assert.deepEqual(stagesOf(VARIANTS['every-dse'].passes), ['tree', 'rtl']);
  assert.deepEqual(Object.values(VARIANTS).map((v) => v.candidate), ['gcc/fdisable-tree-dse1', 'gcc/fdisable-every-dse-pass']);
  assert.deepEqual(STAGE_LETTER, { tree: 't', rtl: 'r' });
});

// ---------------------------------------------------------------------------
// the stderr controls, per stage, quoted

const NOTE = (p) => `cc1: note: disable pass ${p} for functions in the range of [0, 4294967295]\n`;

test('control (a): the disable note is read per stage, and a note for one stage is not a note for the other', () => {
  const tree1 = { stage: 'tree', pass: 'dse1' }, rtl1 = { stage: 'rtl', pass: 'dse1' };
  assert.equal(noteSeen(NOTE('tree-dse1'), tree1), true);
  assert.equal(noteSeen(NOTE('rtl-dse1'), rtl1), true);
  assert.equal(noteSeen(NOTE('tree-dse1'), rtl1), false, 'tree-dse1 is not rtl-dse1: the two stages share pass names');
  assert.equal(noteSeen(NOTE('rtl-dse1'), tree1), false);
  assert.equal(noteSeen(NOTE('tree-dse10'), tree1), false, 'tree-dse10 is not tree-dse1');
  assert.equal(noteSeen('', tree1), false);
  assert.equal(noteSeen(undefined, tree1), false);
});

test('control (b): an unknown name fails the build, read per stage, in gcc\'s own words', () => {
  const bogusRtl = misspelledFor('rtl', ['dse1', 'dse2']);
  assert.deepEqual(bogusRtl, { stage: 'rtl', pass: 'dse1xx' });
  // the message as gcc 13.3.0 printed it here (its quotes are the locale's)
  const r = { code: 1, stderr: 'cc1: error: unknown pass rtl-dse1xx specified in ‘-fdisable’\n' };
  assert.equal(unknownRefused(r, bogusRtl), true);
  assert.equal(unknownRefused({ ...r, code: 0 }, bogusRtl), false, 'a build that succeeded refused nothing');
  assert.equal(unknownRefused(r, { stage: 'tree', pass: 'dse1xx' }), false, 'an RTL refusal is not a tree refusal');
  assert.equal(unknownRefused({ code: 1, stderr: 'cc1: error: something else' }, bogusRtl), false, 'a failure for another reason is not the control');
  // the misspelling never collides with a name the walk saw
  assert.equal(misspelledFor('tree', ['dse1xx', 'dse1xxx']).pass, 'dse1xxxx');
});

// ---------------------------------------------------------------------------
// control (a'), the dump

const listing = (names) => orderDumps(names.map((n) => `out.c.${n}`));

test('control (a\'): a taken-out pass whose dump the undisturbed build wrote must write none', () => {
  const walk = listing(['041t.mergephi1', '042t.dse1', '116t.dse2', '282r.dse1']);
  const all = VARIANTS['every-dse'].passes;
  assert.equal(dumpOf(walk, { stage: 'rtl', pass: 'dse1' }).key, '282r.dse1');
  assert.equal(dumpOf(walk, { stage: 'tree', pass: 'dse4' }), null);
  assert.deepEqual(dumpCheckedPasses(all, walk), ['tree-dse1', 'tree-dse2', 'rtl-dse1'],
    'only the passes the undisturbed build dumped can be checked; tree-dse4 is not, on a file where it does not run');
  assert.deepEqual(stillDumped(all, { walkDumps: walk, readW: listing(['041t.mergephi1']), readWo: listing(['041t.mergephi1']) }), []);
  assert.deepEqual(stillDumped(all, { walkDumps: walk, readW: listing(['282r.dse1']), readWo: [] }), ['rtl-dse1'],
    'one unit is enough to fail it');
  assert.deepEqual(stillDumped(all, { walkDumps: walk, readW: [], readWo: listing(['042t.dse1']) }), ['tree-dse1'],
    'either unit: the ablated one too');
  // a pass the walk never dumped is not "still dumped" when it appears: that is not this control's question
  assert.deepEqual(stillDumped(all, { walkDumps: walk, readW: listing(['177t.dse4']), readWo: [] }), []);
});

// ---------------------------------------------------------------------------
// one reading

const reading = (over = {}) => ({
  codes: { w: 0, wo: 0 },
  notes: [{ pass: 'tree-dse1', w: true, wo: true }],
  stillDumped: [],
  asm: { verdict: 'WIPE_ELIMINATED', control: 'PRESENT' },
  fixtureControl: { verdict: 'NOT_DECLARED' },
  ...over,
});

test('a reading is intervened only when both units built, every disable was announced in both, and no taken-out pass dumped', () => {
  assert.deepEqual([...SET_READING_STATUSES], ['intervened', 'compile-failed', 'no-note', 'still-dumped']);
  assert.equal(setReadingStatus(reading()), 'intervened');
  assert.equal(setReadingStatus(reading({ codes: { w: 0, wo: 1 } })), 'compile-failed');
  assert.equal(setReadingStatus(reading({ notes: [{ pass: 'tree-dse1', w: true, wo: false }] })), 'no-note',
    'announced in one unit is not announced');
  assert.equal(setReadingStatus(reading({ notes: [] })), 'no-note', 'no notes at all is no announcement');
  assert.equal(setReadingStatus(reading({ stillDumped: ['tree-dse1'] })), 'still-dumped');
  // a build that failed is a failed build first, whatever its stderr says
  assert.equal(setReadingStatus(reading({ codes: { w: 1, wo: 1 }, notes: [] })), 'compile-failed');
});

test('the wipe came back only in an intervened reading whose ASSEMBLY survived with both controls held', () => {
  const back = reading({ asm: { verdict: 'WIPE_SURVIVED', control: 'PRESENT' } });
  assert.equal(setCameBack(back, { fixtureDeclared: false }), true);
  assert.equal(setCameBack(back), false, 'by default a fixture-own control is held to PRESENT, and NOT_DECLARED is not that');
  assert.equal(setCameBack({ ...back, fixtureControl: { verdict: 'PRESENT' } }), true);
  assert.equal(setCameBack({ ...back, asm: { verdict: 'WIPE_SURVIVED', control: 'ABSENT' } }, { fixtureDeclared: false }), false);
  assert.equal(setCameBack({ ...back, notes: [{ pass: 'tree-dse1', w: true, wo: false }] }, { fixtureDeclared: false }), false);
  assert.equal(setCameBack({ ...back, stillDumped: ['tree-dse1'] }, { fixtureDeclared: false }), false);
  assert.equal(setCameBack(reading(), { fixtureDeclared: false }), false);
});

// ---------------------------------------------------------------------------
// the decision, guard by guard

const walk = (over = {}) => ({
  codes: { w: 0, wo: 0 },
  dumpsCompared: 185,
  sequence: [{ key: '042t.dse1' }],
  located: { status: 'first-indifferent-dump-located' },
  unpaired: { overThreshold: false, unpaired: 0, union: 185 },
  asm: { verdict: 'WIPE_ELIMINATED', control: 'PRESENT' },
  fixtureControl: { verdict: 'NOT_DECLARED' },
  ...over,
});
const SPELLED = [{ stage: 'tree', refused: true }, { stage: 'rtl', refused: true }];
const decide = (over = {}) => decideSetCell({
  walk: walk(), misspell: SPELLED, reading: reading(), passes: VARIANTS.dse1.passes, fixtureDeclared: false, ...over,
});

test('a clean cell reaches the gate: one pass out and gone reads NOT_ENOUGH_EVIDENCE, all seven out and gone NEVER_CAME_BACK', () => {
  const one = decide();
  assert.equal(one.verdict.verdict, 'NOT_ENOUGH_EVIDENCE', 'one position: the gate will not write "never comes back"');
  assert.equal(one.exit, 0);
  assert.deepEqual(one.gateEvidence, {
    positionsTried: 1, asmChannelRead: true, irChannelRead: true, cameBackAt: [], replayReproducedLoss: true, controlHeld: true,
  });
  const notes7 = VARIANTS['every-dse'].passes.map((p) => ({ pass: passName(p), w: true, wo: true }));
  const seven = decide({ passes: VARIANTS['every-dse'].passes, reading: reading({ notes: notes7 }) });
  assert.equal(seven.verdict.verdict, 'NEVER_CAME_BACK');
  assert.equal(seven.gateEvidence.positionsTried, 7);
  const back = decide({ passes: VARIANTS['every-dse'].passes, reading: reading({ notes: notes7, asm: { verdict: 'WIPE_SURVIVED', control: 'PRESENT' } }) });
  assert.equal(back.verdict.verdict, 'CAME_BACK');
  assert.deepEqual(back.gateEvidence.cameBackAt, ['tree-dse1+tree-dse2+tree-dse3+tree-dse4+tree-dse5+rtl-dse1+rtl-dse2']);
});

test('every refusal of the undisturbed build is named, exits 2, and carries the evidence as it stood', () => {
  const cases = [
    [{ walk: walk({ codes: { w: 1, wo: 0 } }) }, 'DUMP_BUILD_FAILED'],
    [{ walk: walk({ dumpsCompared: 0 }) }, 'NO_DUMPS'],
    [{ walk: walk({ located: { status: 'function-in-no-dump' } }) }, 'FUNCTION_IN_NO_DUMP'],
    [{ walk: walk({ unpaired: { overThreshold: true, unpaired: 50, union: 185 } }) }, 'DUMP_SETS_DISAGREE'],
    [{ walk: walk({ asm: { verdict: 'WIPE_SURVIVED', control: 'PRESENT' } }) }, 'REPLAY_DID_NOT_REPRODUCE'],
    [{ walk: walk({ asm: { verdict: 'WIPE_ELIMINATED', control: 'ABSENT' } }) }, 'CONTROL_NOT_PRESENT'],
    // a run that declared a fixture-own control is held to PRESENT
    [{ walk: walk(), fixtureDeclared: true }, 'CONTROL_NOT_PRESENT'],
  ];
  for (const [over, key] of cases) {
    const d = decide(over);
    assert.equal(d.exit, 2, key);
    assert.equal(d.verdict.verdict, 'BROKEN_MEASUREMENT', key);
    assert.equal(d.verdict.reason, key);
    assert.equal(d.gateEvidence.fatality, key);
    assert.equal(d.gateEvidence.positionsTried, 0, `${key}: no position was tried`);
    assert.equal(d.gateEvidence.asmChannelRead, false, `${key}: no reading was taken`);
  }
});

test('control (b) must hold in EVERY stage the set reaches, before any reading is believed', () => {
  const all = VARIANTS['every-dse'].passes;
  const notes7 = all.map((p) => ({ pass: passName(p), w: true, wo: true }));
  const r = reading({ notes: notes7 });
  assert.equal(decide({ passes: all, reading: r }).verdict.verdict, 'NEVER_CAME_BACK');
  const treeOnly = decide({ passes: all, reading: r, misspell: [{ stage: 'tree', refused: true }] });
  assert.equal(treeOnly.verdict.reason, 'CHANNEL_NOT_CHECKED', 'the RTL stage was never checked');
  assert.equal(decide({ passes: all, reading: r, misspell: [{ stage: 'tree', refused: true }, { stage: 'rtl', refused: false }] }).verdict.reason,
    'CHANNEL_NOT_CHECKED');
  assert.equal(decide({ misspell: [] }).verdict.reason, 'CHANNEL_NOT_CHECKED');
  // the dse1 variant reaches the tree stage only, and needs nothing from rtl
  assert.equal(decide({ misspell: [{ stage: 'tree', refused: true }] }).verdict.verdict, 'NOT_ENOUGH_EVIDENCE');
});

test('a reading that did not intervene is refused under its own name, never read', () => {
  assert.equal(decide({ reading: reading({ codes: { w: 0, wo: 1 } }) }).verdict.reason, 'INTERVENTION_BUILD_FAILED');
  assert.equal(decide({ reading: reading({ notes: [{ pass: 'tree-dse1', w: false, wo: true }] }) }).verdict.reason, 'INTERVENTION_NOT_ANNOUNCED');
  const ran = decide({ reading: reading({ stillDumped: ['tree-dse1'], asm: { verdict: 'WIPE_SURVIVED', control: 'PRESENT' } }) });
  assert.equal(ran.verdict.reason, 'DISABLED_PASS_RAN', 'a survival read in a build where the pass ran anyway is not a reading');
  assert.equal(ran.exit, 2);
});

test('a control lost in the reading is the gate\'s BROKEN_MEASUREMENT, exit 2, and the survival it shows is not counted', () => {
  const d = decide({ reading: reading({ asm: { verdict: 'WIPE_SURVIVED', control: 'ABSENT' } }) });
  assert.equal(d.verdict.verdict, 'BROKEN_MEASUREMENT');
  assert.equal(d.exit, 2);
  assert.deepEqual(d.gateEvidence.cameBackAt, []);
  assert.equal(d.gateEvidence.controlHeld, false);
  const unread = decide({ reading: reading({ asm: { verdict: 'NOT_OBSERVED' } }) });
  assert.equal(unread.gateEvidence.asmChannelRead, false);
  assert.equal(unread.verdict.verdict, 'BROKEN_MEASUREMENT', 'an unread control is not a held one');
});

// ---------------------------------------------------------------------------
// the reasons, and that the prose names them

test('the refusal reasons are the walk channel\'s plus one, each a sentence, and an unnamed one throws', () => {
  for (const k of Object.keys(GCC_EXIT_REASONS)) assert.equal(SET_EXIT_REASONS[k], GCC_EXIT_REASONS[k], k);
  assert.deepEqual(Object.keys(SET_EXIT_REASONS).filter((k) => !(k in GCC_EXIT_REASONS)), ['DISABLED_PASS_RAN']);
  assert.match(setBrokenBecause('DISABLED_PASS_RAN', 'tree-dse1').why, /tree-dse1$/);
  assert.throws(() => setBrokenBecause('NOT_A_REASON'), /not a named reason/);
  const md = readFileSync(path.join(LANE, 'PIN-FAMILIES.md'), 'utf8');
  assert.ok(md.includes('`DISABLED_PASS_RAN`'), 'PIN-FAMILIES.md does not name the refusal this candidate adds');
});
