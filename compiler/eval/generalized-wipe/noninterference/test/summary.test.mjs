// The dev-summary arithmetic, on synthetic rows. Pure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pct, indexCells, tally, rateOverTable, residueBothLevels, agreement, verdict, summarise } from '../lib/summary.mjs';

const cell = (id, compiler, level, profile, cls, extra = {}) => ({ id, variant: 'w', arm: 'stock', compiler, level, profile, class: cls, scenario: 'aeskey', ...extra });

test('pct, tally, verdict', () => {
  assert.equal(pct(1, 3), 33.3);
  assert.equal(pct(0, 0), null);
  assert.deepEqual(tally([{ class: 'A' }, { class: 'A' }, { class: 'B' }]), { A: 2, B: 1 });
  assert.equal(verdict(95, '>=', 95), true);
  assert.equal(verdict(94.9, '>=', 95), false);
  assert.equal(verdict(null, '>=', 95), 'not-measured');
  assert.equal(verdict(6, '>', 5), true);
});

test('indexCells keeps the stock cells of the file under test only', () => {
  const idx = indexCells([cell('a', 'gcc-13', '-O2', 'success', 'NONE'), { ...cell('a', 'gcc-13', '-O2', 'success', 'RESIDUE'), arm: 'xb' }, { ...cell('a', 'gcc-13', '-O0', 'success', 'NONE'), variant: 'ko:s1' }]);
  assert.equal(idx.size, 1);
  assert.equal(idx.get('a|gcc-13|-O2|success').class, 'NONE');
});

test('rateOverTable: refusals sit beside the rate, never in it', () => {
  const idx = indexCells([
    cell('a', 'clang-18', '-O2', 'success', 'RESIDUE'),
    cell('b', 'clang-18', '-O2', 'success', 'FRAGMENT', { runLen: 6, inObject: true }),
    cell('c', 'clang-18', '-O2', 'success', 'HARNESS_MISMATCH'),
  ]);
  const r = rateOverTable([{ id: 'a', cc: 'clang-18', level: '-O2' }, { id: 'b', cc: 'clang-18', level: '-O2' }, { id: 'c', cc: 'clang-18', level: '-O2' }, { id: 'd', cc: 'clang-18', level: '-O2' }],
    idx, { want: new Set(['RESIDUE']) });
  assert.equal(r.numerator, 1);
  assert.equal(r.denominator, 2);
  assert.equal(r.value, 50);
  assert.deepEqual(r.unscored, { HARNESS_MISMATCH: 1, missing: 1 });
  assert.deepEqual(r.misses.map((m) => m.id), ['b']);
});

test('residueBothLevels: every compiler and level must read RESIDUE; an unanswered cell unscored the file', () => {
  const rows = [];
  for (const cc of ['clang-18', 'gcc-13']) for (const lv of ['-O0', '-O2']) {
    rows.push(cell('a', cc, lv, 'success', 'RESIDUE'));
    rows.push(cell('b', cc, lv, 'success', lv === '-O2' && cc === 'gcc-13' ? 'NONE' : 'RESIDUE'));
    rows.push(cell('c', cc, lv, 'success', cc === 'gcc-13' && lv === '-O0' ? 'NOT_OBSERVED' : 'RESIDUE'));
  }
  const idx = indexCells(rows);
  const r = residueBothLevels(['a', 'b', 'c'], idx);
  assert.deepEqual([r.numerator, r.denominator], [1, 2]);
  assert.deepEqual(r.notResidue.map((x) => x.id), ['b']);
  assert.deepEqual(r.unscored.map((x) => x.id), ['c']);
  assert.deepEqual([residueBothLevels(['b'], idx, { compilers: ['clang-18'] }).numerator], [1]);
});

test('agreement: statement-level and file-level set equality, with untried reference statements as misses', () => {
  const phen = [
    { id: 'f1', stmtId: 's1', phenotype: 'wipe', wipe: true },
    { id: 'f1', stmtId: 's2', phenotype: 'no-effect', wipe: false },
    { id: 'f2', stmtId: 's1', phenotype: 'wipe', wipe: true },
    { id: 'f3', stmtId: 's9', phenotype: 'no-answer', wipe: false },
  ];
  const ref = new Map([['f1', new Set(['s1'])], ['f2', new Set(['s1', 's7'])]]);
  const a = agreement(phen, ref);
  assert.deepEqual([a.files.numerator, a.files.denominator], [1, 2]);
  assert.deepEqual([a.statements.numerator, a.statements.denominator], [3, 3]);
  assert.equal(a.refNotTried, 1);
  assert.deepEqual([a.tp, a.fp, a.fn], [2, 0, 1]);
  assert.equal(a.precision, 100);
  assert.equal(a.recall, 66.7);
  assert.deepEqual(agreement(phen, ref, new Set(['f1'])).files.value, 100);
});

test('summarise: the thresholds are computed from the rows and the table, refusals reported apart', () => {
  const cells = [];
  const add = (id, scen, pairs) => { for (const [k, cls] of Object.entries(pairs)) { const [cc, lv, pf] = k.split(' '); cells.push({ ...cell(id, cc, lv, pf, cls), scenario: scen, inObject: cls === 'RESIDUE' ? true : null }); } };
  // e1: wipe eliminated at -O2 by both compilers; survives at -O0
  add('e1', 'aeskey', { 'clang-18 -O0 success': 'NONE', 'clang-18 -O2 success': 'RESIDUE', 'gcc-13 -O0 success': 'NONE', 'gcc-13 -O2 success': 'RESIDUE' });
  // n1: non-removable wipe, survives
  add('n1', 'token', { 'clang-18 -O0 success': 'NONE', 'clang-18 -O2 success': 'NONE', 'gcc-13 -O0 success': 'FRAGMENT', 'gcc-13 -O2 success': 'NONE' });
  // w1: no wipe written
  add('w1', 'token', { 'clang-18 -O0 success': 'RESIDUE', 'clang-18 -O2 success': 'RESIDUE', 'gcc-13 -O0 success': 'RESIDUE', 'gcc-13 -O2 success': 'RESIDUE' });
  // m1: harness mismatch everywhere
  add('m1', 'token', { 'clang-18 -O0 success': 'HARNESS_MISMATCH', 'clang-18 -O2 success': 'HARNESS_MISMATCH', 'gcc-13 -O0 success': 'HARNESS_MISMATCH', 'gcc-13 -O2 success': 'HARNESS_MISMATCH' });
  const table = [
    { fam: 'erasure', kind: 'erasure', id: 'e1', cc: 'clang-18', opt: '-O2', verdict: 'WIPE_ELIMINATED', idiom: 'removable' },
    { fam: 'erasure', kind: 'erasure', id: 'e1', cc: 'gcc-13', opt: '-O2', verdict: 'WIPE_ELIMINATED', idiom: 'removable' },
    ...['clang-18', 'gcc-13'].flatMap((cc) => ['-O0', '-O2'].map((opt) => ({ fam: 'erasure', kind: 'erasure', id: 'n1', cc, opt, verdict: 'WIPE_SURVIVED', idiom: 'nonremovable' }))),
    { fam: 'erasure', kind: 'none', id: 'w1', cc: 'clang-18', opt: '-O2', verdict: 'NO_WIPE_WRITTEN' },
    { fam: 'authz', kind: 'none', id: 'zz', cc: 'clang-18', opt: '-O2', verdict: 'NO_WIPE_WRITTEN' },
  ];
  const labels = [{ id: 'e1', erasers: [{ stmtId: 's1' }], membership: [] }, { id: 'w1', erasers: [], membership: ['r2-missed-shape'] }];
  const baseline = { T1: { files: [{ id: 'e1', union: [{ stmtId: 's1' }] }] } };
  const phen = [{ id: 'e1', stmtId: 's1', phenotype: 'wipe', wipe: true, wipeExtended: true }, { id: 'e1', stmtId: 's2', phenotype: 'no-effect', wipe: false }];
  const s = summarise({ cells, table, baseline, labels, phen, plans: [{ id: 'e1', all: true }] });
  assert.deepEqual([s.S1_eliminatedAreResidue.success.numerator, s.S1_eliminatedAreResidue.success.denominator], [2, 2]);
  assert.deepEqual([s.S2_nonremovableAreNoneOrFragment.success.numerator, s.S2_nonremovableAreNoneOrFragment.success.denominator], [4, 4]);
  assert.deepEqual([s.S3_noWipeResidueBothLevels.bothCompilers.numerator, s.S3_noWipeResidueBothLevels.bothCompilers.denominator], [1, 1]);
  assert.equal(s.R1_controlBroken.numerator, 0);
  assert.equal(s.R1_controlBroken.denominator, 12);
  assert.deepEqual([s.R2_residueInNonremovableFiles.numerator, s.R2_residueInNonremovableFiles.denominator], [0, 1]);
  assert.deepEqual([s.R3_harnessMismatch.cells.numerator, s.R3_harnessMismatch.cells.denominator], [4, 16]);
  assert.deepEqual([s.R3_harnessMismatch.filesAllCellsMismatch.numerator, s.R3_harnessMismatch.filesAllCellsMismatch.denominator], [1, 4]);
  assert.deepEqual([s.S4_phenotypeVsBaselineUnion.all.files.numerator, s.S4_phenotypeVsBaselineUnion.all.files.denominator], [1, 1]);
  assert.deepEqual([s.S5_missedShapeActuallyWipes.numerator, s.S5_missedShapeActuallyWipes.denominator], [0, 1]);
  assert.equal(s.inventory.cells, 16);
  // without knockout rows the phenotype sections are absent, not zero
  const s2 = summarise({ cells, table, baseline, labels });
  assert.equal(s2.S4_phenotypeVsBaselineUnion, undefined);
  assert.equal(s2.xb, undefined);
});
