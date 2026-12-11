// Pure tests of lib/hand.mjs: no compiler, no lab.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { statementsOf, handSample, isAttributed, hasNonErasure } from '../lib/hand.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const at = (id, stmtId, compiler, restoring) => ({ id, stmtId, compiler, fam: 'erasure', kind4: 'call', wipe: 'unlabelled', restoring });

test('statementsOf groups the two compilers of one statement', () => {
  const s = statementsOf([at('a', '1-2', 'clang-18', ['sensor']), at('a', '1-2', 'gcc-13', []), at('b', '1-2', 'gcc-13', [])]);
  assert.equal(s.length, 2);
  assert.deepEqual(s[0].byCompiler, { 'clang-18': ['sensor'], 'gcc-13': [] });
  assert.equal(isAttributed(s[0]), true);
  assert.equal(isAttributed(s[1]), false);
  assert.equal(hasNonErasure(s[0]), false);
  assert.equal(hasNonErasure(statementsOf([at('c', '1-2', 'gcc-13', ['no-builtin', 'wrapv'])])[0]), true);
});

test('handSample: stratum A first (capped), B fills, unattributed never drawn, order by sha256 of id|stmtId', () => {
  const attrs = [];
  for (let i = 0; i < 20; i++) attrs.push(at(`n${i}`, '1-2', 'gcc-13', ['no-delete-null-pointer-checks']));
  for (let i = 0; i < 40; i++) attrs.push(at(`e${i}`, '1-2', 'clang-18', ['no-builtin']));
  for (let i = 0; i < 5; i++) attrs.push(at(`z${i}`, '1-2', 'clang-18', []));
  const s = handSample(attrs);
  assert.equal(s.length, 30);
  assert.equal(s.filter((x) => x.stratum === 'A').length, 15);
  assert.equal(s.filter((x) => x.stratum === 'B').length, 15);
  assert.ok(s.every((x) => !x.id.startsWith('z')));
  const a = s.filter((x) => x.stratum === 'A').map((x) => sha(x.key));
  assert.deepEqual(a, [...a].sort());
  const expectedA = Array.from({ length: 20 }, (_, i) => `n${i}|1-2`).sort((x, y) => (sha(x) < sha(y) ? -1 : 1)).slice(0, 15);
  assert.deepEqual(s.filter((x) => x.stratum === 'A').map((x) => x.key), expectedA);
});

test('handSample: a short stratum is filled from the other one', () => {
  const few = [at('n0', '1-2', 'gcc-13', ['wrapv']), ...Array.from({ length: 40 }, (_, i) => at(`e${i}`, '1-2', 'clang-18', ['sensor']))];
  const s = handSample(few);
  assert.equal(s.length, 30);
  assert.equal(s.filter((x) => x.stratum === 'A').length, 1);
  const manyA = Array.from({ length: 40 }, (_, i) => at(`n${i}`, '1-2', 'gcc-13', ['wrapv'])).concat([at('e0', '1-2', 'clang-18', ['sensor'])]);
  const t = handSample(manyA);
  assert.equal(t.length, 30);
  assert.equal(t.filter((x) => x.stratum === 'B').length, 1);
  assert.equal(t.filter((x) => x.stratum === 'A').length, 29);
  assert.equal(handSample([at('a', '1-2', 'clang-18', [])]).length, 0);
});
