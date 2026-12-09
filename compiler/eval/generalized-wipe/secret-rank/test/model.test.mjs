// Pure.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  rankerFit, rankerScore, rankerLogLik, logitFit, logitProb, standardizer, buildVocab, tokensToVec,
} from '../lib/model.mjs';

const sparse = (dense) => ({ i: dense.map((_, k) => k), v: dense });

// toy ranking: feature 0 marks the true candidate, feature 1 is noise
const toy = Array.from({ length: 20 }, (_, n) => {
  const y = n % 3;
  return { cands: [0, 1, 2].map((c) => sparse([c === y ? 1 : 0, ((n + c) % 2)])), y };
});

test('the ranker learns the marking feature and is deterministic', () => {
  const w1 = rankerFit(toy, 2);
  const w2 = rankerFit(toy, 2);
  assert.deepEqual([...w1], [...w2]);
  assert.ok(w1[0] > 1 && Math.abs(w1[1]) < w1[0]);
  for (const f of toy) {
    const s = f.cands.map((x) => rankerScore(w1, x));
    assert.equal(s.indexOf(Math.max(...s)), f.y);
  }
  assert.ok(rankerLogLik(w1, toy) > rankerLogLik(new Float64Array(2), toy));
});

test('files with one candidate or no truth do not move the ranker', () => {
  const w = rankerFit([{ cands: [sparse([1, 1])], y: 0 }, { cands: [sparse([1, 0]), sparse([0, 1])], y: -1 }], 2);
  assert.deepEqual([...w], [0, 0]);
});

test('logistic regression separates a separable set, class-balanced', () => {
  const rows = [];
  for (let k = 0; k < 30; k++) rows.push({ x: sparse([k < 5 ? 2 : -1, k % 2]), y: k < 5 ? 1 : 0 });
  const m = logitFit(rows, 2);
  assert.equal(m.oneClass, null);
  for (const r of rows) assert.equal(logitProb(m, r.x) > 0.5 ? 1 : 0, r.y);
});

test('a training set with one class predicts that class', () => {
  const m = logitFit([{ x: sparse([1]), y: 0 }, { x: sparse([2]), y: 0 }], 1);
  assert.equal(m.oneClass, 0);
  assert.equal(logitProb(m, sparse([5])), 0);
});

test('standardiser: zero-spread columns keep scale 1', () => {
  const s = standardizer([[1, 5], [3, 5]]);
  assert.deepEqual(s.mu, [2, 5]);
  assert.deepEqual(s.sd, [1, 1]);
  assert.deepEqual(s.apply([3, 5]).v, [1, 0]);
});

test('vocabulary keeps tokens seen in >= minDf training files; unknown tokens drop', () => {
  const files = [[new Set(['a', 'b'])], [new Set(['a']), new Set(['c'])], [new Set(['b', 'a'])]];
  const v = buildVocab(files, 2);
  assert.deepEqual([...v.keys()], ['a', 'b']);
  assert.deepEqual(tokensToVec(new Set(['b', 'zzz', 'a']), v), { i: [0, 1], v: [1, 1] });
});
