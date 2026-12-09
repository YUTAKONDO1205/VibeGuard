// Pure tests of lib/classify.mjs: no compiler, no lab.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  stockClass, restoration, restoredFromVerdict, kind4, kind5, outermostAtLines, attribution, scoreOne,
  countOutcomes, plantReading, OUTCOMES,
} from '../lib/classify.mjs';

const C = (bodySha, extra = {}) => ({ exit: 0, bodySha, controlHeld: true, ...extra });

test('stockClass: the six classes of prereg idea 1', () => {
  assert.equal(stockClass({ o0w: C('a'), o0ko: C('b'), o2w: C('x'), o2ko: C('x') }).class, 'NULLIFIED');
  assert.equal(stockClass({ o0w: C('a'), o0ko: C('b'), o2w: C('x'), o2ko: C('y') }).class, 'LIVE');
  assert.equal(stockClass({ o0w: C('a'), o0ko: C('a'), o2w: C('x'), o2ko: C('y') }).class, 'INVALID');
  assert.equal(stockClass({ o0w: C('a'), o0ko: { exit: 1 }, o2w: C('x'), o2ko: C('x') }).class, 'UNABLATABLE');
  assert.equal(stockClass({ o0w: { exit: 1 }, o0ko: C('b'), o2w: C('x'), o2ko: C('x') }).class, 'COMPILE_ERROR');
  assert.equal(stockClass({ o0w: C('a'), o0ko: C('b'), o2w: C('x', { controlHeld: false }), o2ko: C('x') }).class, 'NO_VERDICT');
  assert.equal(stockClass({ o0w: C('a'), o0ko: C(null), o2w: C('x'), o2ko: C('x') }).reason, 'body-not-observed');
  assert.equal(stockClass({ o0w: C('a'), o0ko: C('b'), o2w: C('x'), o2ko: C('x', { controlHeld: false }) }).reason, 'control-not-held', 'the control must hold in all four cells');
  assert.equal(stockClass({ o0w: C('a'), o0ko: C('b'), o2w: C('x'), o2ko: { exit: 'timeout' } }).class, 'UNABLATABLE');
});

test('restoration: changed body under the toggle on both sides', () => {
  assert.deepEqual(restoration(C('x'), C('y')), { restored: true, reason: null });
  assert.deepEqual(restoration(C('x'), C('x')), { restored: false, reason: null });
  assert.equal(restoration({ exit: 1 }, C('x')).restored, null);
  assert.equal(restoration(C('x'), { exit: 1 }).reason, 'knockout-did-not-compile');
  assert.equal(restoration(C('x', { controlHeld: false }), C('y')).reason, 'control-not-held');
  assert.equal(restoration(C(null), C('y')).reason, 'body-not-observed');
});

test('restoredFromVerdict reads verdictOf (WIPE_ELIMINATED = unchanged)', () => {
  assert.equal(restoredFromVerdict('WIPE_SURVIVED'), true);
  assert.equal(restoredFromVerdict('WIPE_ELIMINATED'), false);
  for (const v of ['COMPILE_ERROR', 'ABLATION_DID_NOT_COMPILE', 'NOT_OBSERVED', 'VERIFICATION_INCOMPLETE']) assert.equal(restoredFromVerdict(v), null);
});

test('kind4 / kind5 from the stmt-v1 record only', () => {
  assert.equal(kind5({ kind: 'if' }), 'guarding-if');
  assert.equal(kind5({ kind: 'expr', exprKind: 'CallExpr', callee: { name: 'f', decl: 'function' } }), 'call');
  assert.equal(kind5({ kind: 'expr', exprKind: 'CStyleCastExpr', callee: { name: 'f', decl: 'function' } }), 'call');
  assert.equal(kind5({ kind: 'expr', exprKind: 'CallExpr', callee: null }), 'call');
  assert.equal(kind5({ kind: 'expr', exprKind: 'BinaryOperator', callee: null }), 'final-store');
  assert.equal(kind5({ kind: 'expr', exprKind: 'CompoundAssignOperator', callee: null }), 'final-store');
  assert.equal(kind5({ kind: 'expr', exprKind: 'UnaryOperator', callee: null }), 'final-store');
  assert.equal(kind5({ kind: 'expr', exprKind: 'CStyleCastExpr', callee: null }), 'other');
  assert.equal(kind5({ kind: 'for' }), 'loop');
  assert.equal(kind4({ kind: 'while' }), 'other');
  assert.equal(kind4({ kind: 'do' }), 'other');
  assert.equal(kind4(null), 'other');
});

test('outermostAtLines maps a label to the outermost statement of its lines', () => {
  const rec = { stmts: [
    { id: '10-40', beginLine: 3, endLine: 3, parentId: null, kind: 'if' },
    { id: '20-30', beginLine: 3, endLine: 3, parentId: '10-40', kind: 'expr' },
    { id: '50-60', beginLine: 4, endLine: 6, parentId: null, kind: 'for' },
    { id: '52-58', beginLine: 5, endLine: 5, parentId: '50-60', kind: 'expr' },
  ] };
  assert.deepEqual(outermostAtLines(rec, 3, 3).map((s) => s.id), ['10-40']);
  assert.deepEqual(outermostAtLines(rec, 3).map((s) => s.id), ['10-40']);
  assert.deepEqual(outermostAtLines(rec, 4, 6).map((s) => s.id), ['50-60']);
  assert.deepEqual(outermostAtLines(rec, 5, 5).map((s) => s.id), ['52-58']);
  assert.deepEqual(outermostAtLines(rec, 7, 7), []);
});

test('attribution splits list readings into restoring / not restoring / unanswered', () => {
  const a = attribution([{ toggleId: 'b', restored: true }, { toggleId: 'a', restored: true }, { toggleId: 'c', restored: false }, { toggleId: 'd', restored: null }]);
  assert.deepEqual(a, { restoring: ['a', 'b'], notRestoring: ['c'], unanswered: ['d'] });
});

test('scoreOne: every outcome', () => {
  const A = (restoring, unanswered = []) => ({ restoring, notRestoring: [], unanswered });
  assert.deepEqual(scoreOne('NULLIFIED', A(['wrapv']), ['wrapv']), { outcome: 'correct', unique: true });
  assert.deepEqual(scoreOne('NULLIFIED', A(['no-builtin', 'wrapv']), ['wrapv']), { outcome: 'correct', unique: false });
  assert.equal(scoreOne('NULLIFIED', A(['no-tree-dse+no-dse']), ['no-builtin']).outcome, 'wrong');
  assert.equal(scoreOne('NULLIFIED', A([]), ['wrapv']).outcome, 'unattributed');
  assert.equal(scoreOne('NULLIFIED', A([], ['wrapv']), ['wrapv']).outcome, 'unanswered');
  assert.equal(scoreOne('LIVE', A([]), ['wrapv']).outcome, 'not-deleted');
  assert.equal(scoreOne('INVALID', A([]), ['wrapv']).outcome, 'invalid');
  assert.equal(scoreOne('UNABLATABLE', A([]), ['wrapv']).outcome, 'unablatable');
  assert.equal(scoreOne('NO_VERDICT', A([]), ['wrapv']).outcome, 'no-verdict');
  assert.equal(scoreOne('COMPILE_ERROR', A([]), ['wrapv']).outcome, 'no-verdict');
});

test('countOutcomes counts every outcome and unique corrects', () => {
  const c = countOutcomes([{ outcome: 'correct', unique: true }, { outcome: 'correct', unique: false }, { outcome: 'not-deleted' }]);
  assert.equal(c.correct, 2); assert.equal(c.uniqueCorrect, 1); assert.equal(c['not-deleted'], 1); assert.equal(c.n, 3);
  for (const o of OUTCOMES) assert.ok(o in c);
});

test('plantReading: attributed / failed / not-deleted, and the gate', () => {
  const R = (o) => ({ outcome: o });
  assert.equal(plantReading({ 'clang-18': R('correct'), 'gcc-13': R('correct') }), 'attributed');
  assert.equal(plantReading({ 'clang-18': R('correct'), 'gcc-13': R('not-deleted') }), 'attributed');
  assert.equal(plantReading({ 'clang-18': R('correct'), 'gcc-13': R('wrong') }), 'failed');
  assert.equal(plantReading({ 'clang-18': R('unattributed'), 'gcc-13': R('invalid') }), 'failed');
  assert.equal(plantReading({ 'clang-18': R('not-deleted'), 'gcc-13': R('invalid') }), 'not-deleted');
  assert.equal(plantReading({ 'clang-18': R('no-verdict'), 'gcc-13': R('not-deleted') }), 'no-verdict');
  // gcc outside the gate: its wrong attribution does not count
  assert.equal(plantReading({ 'clang-18': R('correct'), 'gcc-13': R('wrong') }, ['clang-18']), 'attributed');
  assert.equal(plantReading({ 'clang-18': R('not-deleted'), 'gcc-13': R('correct') }, ['clang-18']), 'not-deleted');
  assert.equal(plantReading({ 'gcc-13': R('correct') }, ['clang-18']), 'no-gated-compiler');
});
