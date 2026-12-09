import { test } from 'node:test';
import assert from 'node:assert/strict';
import { instructionCount, median, summariseCost } from '../lib/cost.mjs';

test('instructionCount skips labels and directives', () => {
  const body = ['handle:', '\tpushq\t%rbx', '.LBB0_1:', '\tmovq\t%rdi, %rbx', '\t.p2align\t4', '\tretq', ''].join('\n');
  assert.equal(instructionCount(body), 3);
  assert.equal(instructionCount(null), null);
  assert.equal(instructionCount(''), 0);
});

test('median of odd, even and empty lists', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([]), null);
  assert.equal(median([null, 5]), 5);
});

test('summariseCost compares each variant with plain, per file', () => {
  const rows = [
    { id: 'a', cells: { plain: { ms: [100, 110, 90], insns: 10 }, sensor: { ms: [120, 120, 120], insns: 12 } } },
    { id: 'b', cells: { plain: { ms: [200], insns: 20 }, sensor: { ms: [200], insns: 20 } } },
    { id: 'c', cells: { plain: { ms: [50], insns: null }, sensor: { ms: [50], insns: 5 } } },
  ];
  const s = summariseCost(rows, ['plain', 'sensor', 'repair']);
  assert.equal(s.sensor.files, 2);
  assert.equal(s.sensor.bodiesGrew, 1);
  assert.deepEqual(s.sensor.bodyInsnsTotal, { plain: 30, sensor: 32, ratio: 1.067 });
  assert.equal(s.sensor.bodyInsnsRatioMax, 1.2);
  assert.equal(s.sensor.compileTimeRatioMedian, 1.1);
  assert.equal(s.repair.files, 0);
  assert.equal(s.repair.bodyInsnsRatioMedian, null);
});
