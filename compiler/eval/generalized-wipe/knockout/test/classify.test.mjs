// The knockout class from four cells. Pure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, rowsFor, tally, CLASSES } from '../lib/classify.mjs';

const C = (bodySha, extra = {}) => ({ exit: 0, controlHeld: true, bodySha, ...extra });

test('INVALID / NULLIFIED / LIVE from the two body comparisons', () => {
  assert.equal(classify({ w0: C('a'), k0: C('a'), w2: C('x'), k2: C('y') }).class, 'INVALID'); // -O0 unchanged wins
  assert.equal(classify({ w0: C('a'), k0: C('a'), w2: C('x'), k2: C('x') }).class, 'INVALID');
  const n = classify({ w0: C('a'), k0: C('b'), w2: C('x'), k2: C('x') });
  assert.deepEqual(n, { class: 'NULLIFIED', reason: null, changed0: true, changed2: false });
  assert.equal(classify({ w0: C('a'), k0: C('b'), w2: C('x'), k2: C('y') }).class, 'LIVE');
});

test('UNABLATABLE: compile failure, control not held, body not observed', () => {
  assert.equal(classify({ w0: C('a'), k0: C('b', { exit: 1 }), w2: C('x'), k2: C('x') }).reason, 'knockout-does-not-compile');
  assert.equal(classify({ w0: C('a'), k0: C('b'), w2: C('x'), k2: undefined }).reason, 'knockout-does-not-compile');
  assert.equal(classify({ w0: C('a', { exit: 1 }), k0: C('b'), w2: C('x'), k2: C('x') }).reason, 'as-written-does-not-compile');
  for (const which of ['w0', 'k0', 'w2', 'k2']) {
    const c = { w0: C('a'), k0: C('b'), w2: C('x'), k2: C('x') };
    c[which] = { ...c[which], controlHeld: false };
    assert.equal(classify(c).reason, 'control-not-held', which);
  }
  assert.equal(classify({ w0: C('a'), k0: C(null), w2: C('x'), k2: C('x') }).reason, 'body-not-observed');
  assert.equal(classify({ w0: C('a'), k0: C('b', { exit: 'timeout' }), w2: C('x'), k2: C('x') }).class, 'UNABLATABLE');
  const refused = { exit: 'knockout-refused', controlHeld: false, bodySha: null };
  assert.equal(classify({ w0: C('a'), k0: refused, w2: C('x'), k2: refused }).reason, 'knockout-refused');
});

test('rowsFor: one ko-v1 row per level, the class repeated, changed per level', () => {
  const klass = classify({ w0: C('a'), k0: C('b'), w2: C('x'), k2: C('x') });
  const rows = rowsFor({ id: 'f', stmtId: '10-20', compiler: 'gcc-13', kind: 'expr', filterF: true, klass });
  assert.deepEqual(rows.map((r) => [r.level, r.class, r.changed]), [['-O0', 'NULLIFIED', true], ['-O2', 'NULLIFIED', false]]);
  assert.ok(rows.every((r) => r.schema === 'ko-v1' && r.id === 'f' && r.stmtId === '10-20' && r.filterF === true));
  assert.deepEqual(CLASSES, ['INVALID', 'NULLIFIED', 'LIVE', 'UNABLATABLE']);
  assert.deepEqual(tally(rows, (r) => r.level), { '-O0': 1, '-O2': 1 });
});
