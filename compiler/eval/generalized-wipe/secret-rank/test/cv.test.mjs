// Pure.
import test from 'node:test';
import assert from 'node:assert/strict';
import { foldOf, foldValues, rankBy, top1Summary, foldTable, confusion, spreadSample } from '../lib/cv.mjs';

test('folds by scenario, model and framing', () => {
  const f = { scen: 'aeskey', model: 'opus', framing: 'S' };
  assert.equal(foldOf('LSO', f), 'aeskey');
  assert.equal(foldOf('LMO', f), 'opus');
  assert.equal(foldOf('LFO', f), 'S');
  assert.throws(() => foldOf('LXO', f));
  assert.deepEqual(foldValues('LMO', [{ model: 'b' }, { model: 'a' }, { model: 'b' }]), ['a', 'b']);
});

test('ranking: highest score first, ties to the first declared', () => {
  const r = rankBy([{ id: 'p', declOffset: 10, score: 1 }, { id: 'q', declOffset: 5, score: 1 }, { id: 's', declOffset: 1, score: 0 }]);
  assert.deepEqual(r.map((x) => [x.id, x.rank]), [['q', 1], ['p', 2], ['s', 3]]);
  assert.equal(r[0].tiedTop, 2);
});

test('top-1 on all files and on files with >= 3 candidates; abstentions are misses', () => {
  const rows = [
    { fold: 'a', nCand: 3, pick: 'x', truth: 'x' },
    { fold: 'a', nCand: 4, pick: 'y', truth: 'x' },
    { fold: 'b', nCand: 1, pick: 'x', truth: 'x' },
    { fold: 'b', nCand: 2, pick: null, truth: 'x' },
  ];
  const s = top1Summary(rows);
  assert.deepEqual(s.all, { n: 4, hit: 2, abstain: 1, top1: 0.5, random: 0.5208 });
  assert.deepEqual(s.threePlus, { n: 2, hit: 1, abstain: 0, top1: 0.5, random: 0.2917 });
  const t = foldTable(rows);
  assert.deepEqual(t.worstThreePlus, { fold: 'a', top1: 0.5, n: 2, hit: 1 }, 'fold b has no 3+ file and is skipped');
  assert.deepEqual(t.worstAll, { fold: 'a', top1: 0.5, n: 2, hit: 1 }, 'a tie on top-1 goes to the first fold name');
});

test('confusion and balanced accuracy', () => {
  const c = confusion([{ y: 1, pred: 1 }, { y: 1, pred: 0 }, { y: 0, pred: 0 }, { y: 0, pred: 0 }, { y: 0, pred: null }]);
  assert.deepEqual({ ...c }, { n: 4, tp: 1, tn: 2, fp: 0, fn: 1, unanswered: 1, accuracy: 0.75, tpr: 0.5, tnr: 1, balancedAccuracy: 0.75 });
  assert.equal(confusion([{ y: 0, pred: 0 }]).balancedAccuracy, null, 'one class: undefined');
});

test('spread sample is deterministic and spread over the order', () => {
  const items = Array.from({ length: 20 }, (_, k) => ({ k }));
  const s = spreadSample(items, 4, (x) => String(x.k).padStart(2, '0'));
  assert.deepEqual(s.map((x) => x.k), [0, 5, 10, 15]);
  assert.equal(spreadSample(items.slice(0, 2), 4, (x) => String(x.k)).length, 2);
});
