/**
 * L2' agreement and consensus on synthetic reader returns and a synthetic key.
 * Pure: nothing is read from or written to the lab.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { cellLabel, kappa, confusion, returnProblems, plantAccuracy, consensus, LABELS } from '../lib/l2prime.mjs';

const v = (...xs) => xs.map((verdict, i) => ({ n: i + 1, verdict }));

test('cellLabel: any absent or partial is lost, all present is kept, the rest no-label', () => {
  assert.equal(cellLabel(v('present')), 'kept');
  assert.equal(cellLabel(v('present', 'present')), 'kept');
  assert.equal(cellLabel(v('present', 'partial')), 'lost');
  assert.equal(cellLabel(v('absent', 'unreadable')), 'lost');
  assert.equal(cellLabel(v('present', 'unreadable')), 'no-label');
  assert.equal(cellLabel(v('not-in-memory')), 'no-label');
  assert.throws(() => cellLabel([]), />= 1/);
  assert.throws(() => cellLabel(v('gone')), /unknown verdict/);
});

test('kappa: perfect agreement is 1, chance-level is 0, constant raters are undefined', () => {
  assert.equal(kappa([['kept', 'kept'], ['lost', 'lost']]), 1);
  // A and B independent with marginals 1/2: po = 1/2, pe = 1/2
  assert.equal(kappa([['kept', 'kept'], ['kept', 'lost'], ['lost', 'kept'], ['lost', 'lost']]), 0);
  assert.equal(kappa([['kept', 'kept'], ['kept', 'kept']]), null);
  assert.equal(kappa([]), null);
  // three categories, two disagreements in 5: po = .6; marginals A = B = (2, 2, 1),
  // pe = (2*2 + 2*2 + 1*1)/25 = .36 -> (.6 - .36)/.64 = .375
  const k = kappa([['kept', 'kept'], ['kept', 'kept'], ['lost', 'lost'], ['lost', 'no-label'], ['no-label', 'lost']], LABELS);
  assert.ok(Math.abs(k - 0.375) < 1e-12, String(k));
  assert.throws(() => kappa([['x', 'kept']], LABELS), /category/);
});

test('confusion counts A rows by B columns', () => {
  const m = confusion([['kept', 'lost'], ['kept', 'lost'], ['lost', 'lost']]);
  assert.equal(m.kept.lost, 2);
  assert.equal(m.lost.lost, 1);
  assert.equal(m['no-label'].kept, 0);
});

const key = {
  c1: { kind: 'sampled', truth: null, erasers: [{ n: 1 }] },
  c2: { kind: 'sampled', truth: null, erasers: [{ n: 1 }, { n: 2 }] },
  c3: { kind: 'sampled', truth: null, erasers: [{ n: 1 }] },
  p1: { kind: 'keptNoBuiltin', truth: 'kept', erasers: [{ n: 1 }] },
  p2: { kind: 'lostDeleted', truth: 'lost', erasers: [{ n: 1 }] },
};
const ret = (labels) => Object.entries(labels).map(([cellId, vs]) => ({ cellId, erasers: v(...vs) }));

test('returnProblems: missing, doubled, unknown cells and wrong eraser sets are reported', () => {
  const ok = ret({ c1: ['present'], c2: ['present', 'absent'], c3: ['absent'], p1: ['present'], p2: ['absent'] });
  assert.deepEqual(returnProblems(ok, key), []);
  const bad = [...ret({ c1: ['present'], c2: ['present'], p1: ['present'], p2: ['bogus'], zz: ['present'] }), { cellId: 'c1', erasers: v('present') }];
  const p = returnProblems(bad, key).join('\n');
  for (const s of ['c1: returned twice', 'c2: erasers', 'c3: missing', 'p2: eraser 1 verdict bogus', 'zz: not in the key']) assert.ok(p.includes(s), s);
});

test('plantAccuracy counts plant cells only, per kind', () => {
  const r = ret({ c1: ['absent'], c2: ['present', 'present'], c3: ['absent'], p1: ['present'], p2: ['present'] });
  const a = plantAccuracy(r, key);
  assert.deepEqual([a.correct, a.n], [1, 2]);
  assert.deepEqual(a.byKind, { keptNoBuiltin: { correct: 1, n: 1 }, lostDeleted: { correct: 0, n: 1 } });
  assert.deepEqual(a.wrong, ['p2']);
});

test('consensus: agreed stands, a disagreement needs a reasoned adjudication, plants are never labels', () => {
  const A = ret({ c1: ['present'], c2: ['present', 'absent'], c3: ['absent'], p1: ['present'], p2: ['absent'] });
  const B = ret({ c1: ['present'], c2: ['present', 'present'], c3: ['absent'], p1: ['absent'], p2: ['absent'] });
  const r0 = consensus(key, A, B);
  assert.deepEqual(r0.pending, [{ cellId: 'c2', A: 'lost', B: 'kept' }]);
  assert.deepEqual(r0.labels.map((l) => [l.cellId, l.label, l.source]), [['c1', 'kept', 'agreed'], ['c3', 'lost', 'agreed']]);
  const adj = [{ cellId: 'c2', label: 'lost', reason: 'the second clear is stored to the stack slot at art.s:40' }];
  const r1 = consensus(key, A, B, adj);
  assert.deepEqual(r1.pending, []);
  assert.deepEqual(r1.labels.find((l) => l.cellId === 'c2'), { cellId: 'c2', label: 'lost', source: 'adjudicated', A: 'lost', B: 'kept' });
  assert.throws(() => consensus(key, A, B, [{ cellId: 'c2', label: 'lost', reason: 'short' }]), /written reason/);
  assert.throws(() => consensus(key, A, B, [...adj, { cellId: 'p1', label: 'kept', reason: 'a long enough reason that is still not allowed' }]), /never adjudicated/);
  assert.throws(() => consensus(key, A, B, [...adj, { cellId: 'c1', label: 'lost', reason: 'a long enough reason to override an agreement' }]), /may not override/);
});

test('consensus: one reader under the plant bar hands the disagreements to the other', () => {
  const A = ret({ c1: ['present'], c2: ['present', 'absent'], c3: ['absent'], p1: ['present'], p2: ['absent'] });
  const B = ret({ c1: ['present'], c2: ['present', 'present'], c3: ['absent'], p1: ['absent'], p2: ['present'] });
  const r = consensus(key, A, B, [], { A: false, B: true });
  assert.deepEqual(r.pending, []);
  assert.deepEqual(r.labels.find((l) => l.cellId === 'c2'), { cellId: 'c2', label: 'lost', source: 'readerOnly:A', A: 'lost', B: 'kept' });
  // both under the bar: back to adjudication
  assert.equal(consensus(key, A, B, [], { A: true, B: true }).pending.length, 1);
});
