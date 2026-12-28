// The outcomes of a comparison, without a compiler.

import test from 'node:test';
import assert from 'node:assert/strict';

import { diff, exitCodeFor, judge } from '../lib/compare.mjs';

const PARTS = ['cells', 'controls'];
const measured = () => ({ cells: { a: 'LOST', b: 'PRESERVED' }, controls: { c: true } });
const outcome = (over = {}) => {
  const j = judge({ id: 'x', parts: PARTS, observed: measured(), skipped: {}, expected: { parts: measured() }, ...over });
  return { status: j.status, code: exitCodeFor(['x'], [j]), at: j.differences.map((d) => d.at) };
};

test('a run that measured everything and matches is equal', () => {
  assert.deepEqual(outcome(), { status: 'EQUAL', code: 0, at: [] });
});

test('one changed verdict on either side is a difference, and it is named', () => {
  const expected = { parts: measured() };
  expected.parts.cells.a = 'PRESERVED';
  assert.deepEqual(outcome({ expected }), { status: 'DIFFERS', code: 2, at: ['cells > a'] });
  const observed = measured();
  observed.cells.a = 'PRESERVED';
  assert.deepEqual(outcome({ observed }), { status: 'DIFFERS', code: 2, at: ['cells > a'] });
});

test('a row on one side only is a difference', () => {
  const observed = measured();
  delete observed.cells.b;
  assert.deepEqual(outcome({ observed }), { status: 'DIFFERS', code: 2, at: ['cells > b'] });
  observed.cells.b = 'PRESERVED';
  observed.cells.extra = 'LOST';
  assert.deepEqual(outcome({ observed }), { status: 'DIFFERS', code: 2, at: ['cells > extra'] });
});

test('a part that expected/ does not have, or that nothing measures any more, is a difference', () => {
  assert.equal(outcome({ expected: { parts: { cells: measured().cells } } }).code, 2);
  assert.deepEqual(outcome({ parts: ['cells'], observed: { cells: measured().cells } }),
    { status: 'DIFFERS', code: 2, at: ['controls'] });
});

test('a skipped part is never equal, and does not hide a difference in another part', () => {
  const observed = { cells: measured().cells };
  const skipped = { controls: 'no checksec' };
  assert.deepEqual(outcome({ observed, skipped }), { status: 'SKIPPED', code: 3, at: [] });
  observed.cells.a = 'PRESERVED';
  assert.deepEqual(outcome({ observed, skipped }), { status: 'DIFFERS', code: 2, at: ['cells > a'] });
});

test('a part that was neither measured nor skipped is not produced', () => {
  assert.deepEqual(outcome({ observed: { cells: measured().cells } }), { status: 'NOT_PRODUCED', code: 5, at: [] });
  assert.equal(outcome({ failed: 'the runner exited 1' }).code, 5);
});

test('another toolchain is undecided, whether or not the results agree', () => {
  assert.equal(outcome({ toolchain: ['clang-18: recorded 18.1.3, here 18.1.8'] }).code, 3);
  const expected = { parts: measured() };
  expected.parts.cells.a = 'PRESERVED';
  assert.deepEqual(outcome({ expected, toolchain: ['x'] }), { status: 'TOOLCHAIN_DIFFERS', code: 3, at: ['cells > a'] });
});

test('a control that did not hold is undecided when the rows agree, and does not hide a difference', () => {
  assert.deepEqual(outcome({ controls: ['pc01'] }), { status: 'CONTROL_FAILED', code: 3, at: [] });
  const observed = measured();
  observed.cells.a = 'PRESERVED';
  assert.equal(outcome({ observed, controls: ['pc01'] }).code, 2);
});

test('nothing recorded is undecided', () => {
  assert.deepEqual(outcome({ expected: null }), { status: 'NOT_RECORDED', code: 3, at: [] });
});

test('an experiment that was selected and has no judgement is not equal', () => {
  const equal = judge({ id: 'x', parts: PARTS, observed: measured(), skipped: {}, expected: { parts: measured() } });
  assert.equal(exitCodeFor(['x', 'y'], [equal]), 5);
  assert.equal(exitCodeFor([], []), 5);
});

test('the worst outcome decides the exit code: 5, then 2, then 3', () => {
  const j = (id, status) => ({ id, status });
  const all = [j('a', 'EQUAL'), j('b', 'SKIPPED'), j('c', 'DIFFERS'), j('d', 'NOT_PRODUCED')];
  assert.equal(exitCodeFor(['a', 'b', 'c', 'd'], all), 5);
  assert.equal(exitCodeFor(['a', 'b', 'c'], all), 2);
  assert.equal(exitCodeFor(['a', 'b'], all), 3);
  assert.equal(exitCodeFor(['a'], all), 0);
});

test('diff goes into nested values and tells null from absent', () => {
  assert.deepEqual(diff({ a: { b: [1, 2] } }, { a: { b: [1, 3] } }), [{ at: 'a > b', expected: [1, 2], observed: [1, 3] }]);
  assert.deepEqual(diff({ a: null }, {}), [{ at: 'a', expected: null, observed: '(absent)' }]);
});
