// T1 / T3 scoring on synthetic rows and labels (no compiler, no lab).
import test from 'node:test';
import assert from 'node:assert/strict';
import { unitsOf, t1File, t1Totals, candidatesAmong, eraserInScope, t3Verdict, t3Totals } from '../lib/score.mjs';

const STMTS = {
  stmts: [
    { id: 'loop', parentId: null }, { id: 'body', parentId: 'loop' },
    { id: 'call', parentId: null }, { id: 'init', parentId: null }, { id: 'other', parentId: null },
  ],
  objects: [
    { name: 'key', role: 'local', aggregate: true },
    { name: 'n', role: 'local', aggregate: false },
    { name: 'out', role: 'param', aggregate: false },
  ],
};
const row = (stmtId, o = {}) => ({ stmtId, stmtAlt: [], objectIdx: 0, object: 'key', line: 1, accesses: [0], rule: 'strict', kind: 'store-set', fn: 'f', ...o });

test('a row inside an eraser statement hits it; rows of one statement are one unit', () => {
  const label = { id: 'x', erasers: [{ stmtId: 'loop', object: 'key' }, { stmtId: 'call', object: 'key' }] };
  const rows = [row('body'), row('body', { accesses: [1] }), row('other')];
  const r = t1File(label, rows, STMTS);
  assert.deepEqual(r.erasers.map((e) => e.hit), [true, false]);
  assert.equal(r.units, 2);
  assert.equal(r.extras, 1);
  assert.equal(r.extraUnits[0].stmtId, 'other');
});

test('an unmapped row is a unit of its own and an extra', () => {
  const r = t1File({ id: 'x', erasers: [] }, [row(null, { line: 7 }), row(null, { line: 8, accesses: [3] })], STMTS);
  assert.equal(r.units, 2);
  assert.equal(r.extras, 2);
});

test('same-line alternatives count for the hit', () => {
  const r = t1File({ id: 'x', erasers: [{ stmtId: 'call', object: 'key' }] }, [row('other', { stmtAlt: ['call'] })], STMTS);
  assert.equal(r.erasers[0].hit, true);
  assert.equal(r.extras, 0);
});

test('in-scope erasers are local aggregates', () => {
  assert.equal(eraserInScope(STMTS, 'key'), true);
  assert.equal(eraserInScope(STMTS, 'n'), false);
  assert.equal(eraserInScope(STMTS, 'out'), false);
  assert.equal(eraserInScope(STMTS, 'missing'), false);
});

test('t1Totals adds up erasers, hits, in-scope hits and extras', () => {
  const a = t1File({ id: 'a', erasers: [{ stmtId: 'loop', object: 'key' }, { stmtId: 'call', object: 'n' }] }, [row('body')], STMTS);
  const b = t1File({ id: 'b', erasers: [] }, [row('other')], STMTS);
  const t = t1Totals([a, b]);
  assert.deepEqual([t.erasers, t.recall.n, t.recallInScope.n, t.recallInScope.d, t.erasersOutOfScope, t.extras], [2, 1, 1, 1, 1, 1]);
  assert.equal(t.extrasPerFile.value, 0.5);
});

test('candidatesAmong finds rows inside given statements', () => {
  assert.deepEqual(candidatesAmong([row('body'), row('other')], STMTS, ['loop', 'init']), ['body']);
  assert.deepEqual(candidatesAmong([row('other')], STMTS, ['init']), []);
});

test('unitsOf keys rows by statement', () => {
  assert.equal(unitsOf([row('body'), row('body'), row('call')], STMTS).length, 2);
});

test('t3Verdict: left / overwritten / not-an-aggregate', () => {
  const rec = { functions: [{ name: 'f', objects: [{ idx: 0, name: 'key' }, { idx: 1, name: 'tmp' }] }] };
  assert.equal(t3Verdict([row('loop')], ['key'], rec, 'f'), 'overwritten');
  assert.equal(t3Verdict([row('loop', { objectIdx: 1 })], ['key'], rec, 'f'), 'left');
  assert.equal(t3Verdict([], ['key'], rec, 'f'), 'left');
  assert.equal(t3Verdict([row('loop')], ['secret'], rec, 'f'), 'not-an-aggregate');
});

test('t3Totals', () => {
  const t = t3Totals([{ verdict: 'left' }, { verdict: 'overwritten' }, { verdict: 'not-an-aggregate' }], [{ verdict: 'left' }, { verdict: 'overwritten' }]);
  assert.deepEqual([t.plantRecall.n, t.plantRecall.d, t.plantNotAnAggregate, t.falseAlarms.n, t.falseAlarms.d], [1, 3, 1, 1, 2]);
});
