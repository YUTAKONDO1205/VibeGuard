import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fnv1a32, mulberry32, seedFor, quantile, clusterBootstrap, clusterSums, ratio, round4 } from '../lib/stats.mjs';
import { ratioRow } from '../lib/rows.mjs';

test('FNV-1a 32 matches the published test vectors', () => {
  assert.equal(fnv1a32(''), 0x811c9dc5);
  assert.equal(fnv1a32('a'), 0xe40c292c);
  assert.equal(fnv1a32('foobar'), 0xbf9cf968);
});

test('mulberry32 is deterministic and in [0, 1)', () => {
  const a = mulberry32(seedFor('k')), b = mulberry32(seedFor('k')), c = mulberry32(seedFor('other'));
  const xa = Array.from({ length: 50 }, a), xb = Array.from({ length: 50 }, b), xc = Array.from({ length: 50 }, c);
  assert.deepEqual(xa, xb);
  assert.notDeepEqual(xa, xc);
  for (const x of xa) assert.ok(x >= 0 && x < 1);
});

test('quantile interpolates linearly (type 7)', () => {
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5);
  assert.equal(quantile([0, 10], 0.025), 0.25);
  assert.equal(quantile([5], 0.975), 5);
  assert.equal(quantile([], 0.5), null);
});

const units = [
  { cluster: 's1', v: [1, 1] }, { cluster: 's1', v: [1, 1] },
  { cluster: 's2', v: [0, 1] }, { cluster: 's2', v: [1, 1] },
  { cluster: 's3', v: [0, 1] }, { cluster: 's4', v: [1, 1] },
];

test('cluster bootstrap is deterministic per key and differs across keys', () => {
  const a = clusterBootstrap(units, ratio, { key: 'row-a', B: 500 });
  const b = clusterBootstrap(units, ratio, { key: 'row-a', B: 500 });
  const c = clusterBootstrap(units, ratio, { key: 'row-b', B: 500 });
  assert.deepEqual(a, b);
  assert.equal(a.point, 4 / 6);
  assert.ok(a.ciLow <= a.point && a.point <= a.ciHigh);
  assert.equal(a.clusters, 4);
  const seen = (key) => { const xs = []; clusterBootstrap(units, (v) => { xs.push(v[0]); return ratio(v); }, { key, B: 50 }); return xs; };
  assert.deepEqual(seen('row-a'), seen('row-a'));
  assert.notDeepEqual(seen('row-a'), seen('row-b'), 'another key gives another resample stream');
  void c;
});

test('the units of one cluster move together (sums per cluster)', () => {
  const { clusters, sums } = clusterSums(units);
  assert.deepEqual(clusters, ['s1', 's2', 's3', 's4']);
  assert.deepEqual(sums, [[2, 2], [1, 2], [0, 1], [1, 1]]);
  // one cluster only: every resample is that cluster, so the interval collapses
  const one = clusterBootstrap(units.filter((u) => u.cluster === 's2'), ratio, { key: 'x', B: 200 });
  assert.equal(one.ciLow, 0.5);
  assert.equal(one.ciHigh, 0.5);
});

test('resamples with an undefined statistic are dropped and counted', () => {
  const u = [{ cluster: 'a', v: [1, 1] }, { cluster: 'b', v: [0, 0] }];
  const r = clusterBootstrap(u, ratio, { key: 'drop', B: 400 });
  assert.ok(r.dropped > 0 && r.dropped < 400);
  assert.equal(r.ciLow, 1);
});

test('ratioRow keeps value on answered and the answer rate apart', () => {
  const row = ratioRow({ method: 'm', task: 'T2', split: 'dev', labelSet: 'L2', metric: 'agreement', n: 4, answered: 2, B: 100,
    units: [{ cluster: 'a', num: 1, den: 1 }, { cluster: 'a', num: 0, den: 0 }, { cluster: 'b', num: 1, den: 1 }, { cluster: 'b', num: 0, den: 0 }] });
  assert.equal(row.value, 1);
  assert.equal(row.answerRate, 0.5);
  assert.equal(row.num, 2);
  assert.equal(row.den, 2);
  assert.equal(round4(1 / 3), 0.3333);
});
