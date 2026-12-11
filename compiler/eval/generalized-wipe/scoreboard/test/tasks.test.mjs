import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreMethod, d2Units, baselineSpanMethod } from '../lib/t1.mjs';
import { t3Units, readUnits, scoreT3, hookT3Reader, idea7T3Reader, idea3T3Reader, vgMem006T3Reader, t3Stat, t3Vector } from '../lib/t3.mjs';
import { t4Files, rankings, armOutcomes, a0Outcomes, c2Outcomes, idea3Outcomes, perCluster } from '../lib/t4.mjs';
import { l1aHeldout } from '../lib/labels.mjs';

test('T1: nesting match, answered rule, precision leaves out inactive-only candidates', () => {
  const labels = [{ id: 'f', erasers: [{ stmtId: '100-120' }, { stmtId: '200-210' }], inactiveErasers: [{ stmtId: '300-310' }] }];
  const cands = new Map([['f', [{ range: [90, 130] }, { range: [300, 310] }, { range: [400, 410] }]]]);
  const s = scoreMethod({ labels, clusterOf: new Map([['f', 'S']]), cands, answered: (id, e) => e.stmtId === '100-120' });
  assert.deepEqual(s.erasers.map((e) => [e.found, e.answered]), [[true, true], [false, false]]);
  assert.deepEqual(s.precisionUnits, [{ id: 'f', cluster: 'S', num: 1, den: 2 }]);
  assert.equal(s.nonWipe, 1);
});

test('T1 D2 recall: all planted erasers found; a miss beats an unanswered one', () => {
  const er = (id, found, answered, beginLine) => ({ id, cluster: 'S', found, answered, eraser: { beginLine, endLine: beginLine } });
  const labels = [{ id: 'a', origin: 'd2' }, { id: 'b', origin: 'd2' }, { id: 'c', origin: 'd2' }, { id: 'd', origin: 'census' }, { id: 'e', origin: 'd2' }];
  const erasers = [er('a', true, true, 10), er('a', false, false, 50), er('b', false, true, 10), er('b', false, false, 11), er('c', false, false, 10), er('e', true, true, 99)];
  const pt = { plantedTruth: { beginLine: 10, endLine: 11, spelling: 'd01' } };
  const m = new Map([['a', pt], ['b', pt], ['c', pt], ['e', pt]]);
  const d = d2Units({ erasers, labels, manifestById: m });
  assert.deepEqual(d.units.map((u) => [u.id, u.answered, u.found]), [['a', true, true], ['b', true, false], ['c', false, false]]);
  assert.deepEqual(d.noLabel, ['e']);
});

test('T1 baselines: union always answers; the hook answers only when it detected', () => {
  const files = [{ id: 'f', union: [{ begin: 1, end: 5 }], hook: { how: 'no-wipe-found', spans: [] } }];
  const labels = [{ id: 'f', erasers: [{ stmtId: '1-5' }] }];
  const u = baselineSpanMethod(files, labels, 'union');
  const h = baselineSpanMethod(files, labels, 'hook');
  assert.equal(u.answered('f'), true);
  assert.equal(h.answered('f'), false);
  assert.deepEqual(u.cands.get('f'), [{ range: [1, 5] }]);
});

test('T3 under D-T3FA: -O0 residue and "no wipe written" are false alarms, an -O2-only loss is not', () => {
  const plants = [{ id: 'p', sourceId: 'o', scenario: 'S', deletedObjects: ['k'] }];
  const units = t3Units(plants, new Map());
  assert.deepEqual(units.map((u) => [u.key, u.kind]), [['p', 'plant'], ['o', 'original']]);
  const files = [{ id: 'p', hook: { result: 'NO_WIPE_FOUND' } }, { id: 'o', hook: { result: 'ELIMINATED' } }];
  const hook = readUnits(units, hookT3Reader(files));
  assert.deepEqual(hook.map((u) => [u.flagged, u.fa, u.o2only]), [[true, false, false], [true, false, true]]);
  const files2 = [{ id: 'o', hook: { result: 'NO_WIPE_FOUND' } }];
  assert.equal(readUnits(units, hookT3Reader(files2))[1].fa, true);
  const t3 = [{ unitId: 'p', objectSource: 'l4', fate: 'left' }, { unitId: 'o', objectSource: 'l4', fate: 'overwritten-deleted' }];
  const i7 = readUnits(units, idea7T3Reader(t3, ['l4']));
  assert.deepEqual(i7.map((u) => [u.flagged, u.fa, u.o2only]), [[true, false, false], [true, false, true]]);
  assert.equal(readUnits(units, idea7T3Reader(t3, []))[0].answered, false, 'held-out: no given object');
  const cells = [{ id: 'o', variant: 'w', arm: 'stock', level: '-O0', profile: 'failure', class: 'RESIDUE' }, { id: 'o', variant: 'w', arm: 'stock', level: '-O2', profile: 'success', class: 'RESIDUE' }];
  const i3 = readUnits(units, idea3T3Reader([], cells));
  assert.equal(i3[0].answered, false);
  assert.deepEqual([i3[1].flagged, i3[1].fa], [true, true]);
  const vg = readUnits(units, vgMem006T3Reader([{ id: 'p', vgMem006: { flagged: null } }, { id: 'o', vgMem006: { flagged: true } }]));
  assert.deepEqual(vg.map((u) => [u.answered, u.fa, u.o2only]), [[false, false, false], [true, false, true]]);
  const rows = scoreT3('base-hook', hook, { split: 'dev', level: '-O2', B: 50 });
  assert.deepEqual(rows.map((r) => [r.metric, r.num, r.den, r.level]), [['plantRecall', 1, 1, '-O2'], ['falseAlarm', 0, 1, '-O2'], ['anyFlagOriginal', 1, 1, '-O2'], ['o2OnlyFlags', 1, 1, '-O2']]);
  assert.equal(t3Stat(hook.map(t3Vector).reduce((a, v) => a.map((x, i) => x + v[i]), [0, 0, 0, 0])), 1);
});

test('T4: tie to the first-declared, truth-ambiguous files unanswered, A0 abstention unanswered', () => {
  const base = [
    { id: 'f', candidates: [{ id: 'local:a@10', name: 'a', declOffset: 10 }, { id: 'local:b@5', name: 'b', declOffset: 5 }], a0Rule: { pick: null } },
    { id: 'g', candidates: [{ id: 'local:k@1', name: 'k', declOffset: 1 }, { id: 'local:k@9', name: 'k', declOffset: 9 }], a0Rule: { pick: 'local:k@1' } },
  ];
  const truth = new Map([['f', new Set(['b'])], ['g', new Set(['k'])]]);
  const { files } = t4Files(base, truth, new Map([['f', 'S'], ['g', 'T']]));
  const rk = rankings([{ id: 'f', arm: 'A2', object: 'local:a@10', rank: 1, fold: 'x' }, { id: 'f', arm: 'A2', object: 'local:b@5', rank: 1, fold: 'x' }], 'A2', () => true);
  assert.deepEqual(rk.get('f'), ['local:b@5', 'local:a@10']);
  const o = armOutcomes(files, rk);
  assert.deepEqual(o.map((x) => [x.id, x.answered, x.hit]), [['f', true, true], ['g', false, false]]);
  assert.equal(o[1].reason, 'truth-ambiguous');
  assert.deepEqual(a0Outcomes(files).map((x) => x.reason), ['A0 abstained', 'truth-ambiguous']);
});

test('C2 moves confirmed objects ahead within the top-k; idea 3 alone takes the first-declared confirmed one', () => {
  const base = [{ id: 'f', candidates: [{ id: 'local:x@1', name: 'x', declOffset: 1 }, { id: 'local:key@2', name: 'key', declOffset: 2 }, { id: 'local:y@3', name: 'y', declOffset: 3 }] }];
  const { files } = t4Files(base, new Map([['f', new Set(['key'])]]), new Map([['f', 'S']]));
  const rk = new Map([['f', ['local:y@3', 'local:x@1', 'local:key@2']]]);
  const conf = new Map([['f', new Set(['key'])]]);
  assert.equal(c2Outcomes(files, rk, conf, 1)[0].hit, false);
  assert.equal(c2Outcomes(files, rk, conf, 2)[0].hit, false);
  assert.equal(c2Outcomes(files, rk, conf, 3)[0].hit, true);
  assert.equal(c2Outcomes(files, rk, conf, 2, { confirmedOnly: true })[0].answered, false);
  assert.equal(idea3Outcomes(files, conf)[0].hit, true);
  const pc = perCluster([{ cluster: 'A', answered: true, hit: true }, { cluster: 'B', answered: true, hit: false }, { cluster: 'C', answered: false, hit: false }]);
  assert.equal(pc.worst.cluster, 'B');
  assert.deepEqual(pc.undefinedClusters, ['C']);
});

test('held-out L1a: packet-key join, inactive erasers out, dev-split labels skipped', () => {
  const r = l1aHeldout({ labels: [
    { fileId: 'F1', split: 'heldout', origin: 'd2', fn: 'f', erasers: [{ beginLine: 1, endLine: 1, object: 'k', stmtId: '1-2' }, { beginLine: 3, endLine: 3, object: 'k', stmtId: '3-4', inactiveBranch: true }] },
    { fileId: 'F2', split: 'heldout', origin: 'census', fn: 'g', erasers: [] },
    { fileId: 'FX', split: 'dev', erasers: [] },
  ] }, { entries: { F1: { id: 'a' } } });
  assert.deepEqual(r.labels.map((l) => [l.id, l.erasers.length, l.inactive]), [['a', 1, 1]]);
  assert.deepEqual(r.problems, ['L1a label F2: not in the packet key']);
});
