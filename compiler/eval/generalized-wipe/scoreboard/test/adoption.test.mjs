import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideTask, clauseVerdicts, barsFor, membersOf, CLAUSES, CANDIDATES } from '../lib/adoption.mjs';
import { costTooHigh } from '../lib/cost.mjs';

const row = (method, task, labelSet, scope, metric, value, answerRate = 1, extra = {}) => ({ method, task, labelSet, scope, metric, value, answerRate, ...extra });

const costs = {
  idea1: { perFile: 20, plugin: false }, idea3: { perFile: 4, plugin: false }, 'idea3@T1': { perFile: 13, plugin: false },
  idea5: { perFile: 12, plugin: true }, idea7: { perFile: 14, plugin: true }, idea8b: { perFile: 4, plugin: false },
  'C6-AND': { perFile: 24, plugin: false }, 'C6-OR': { perFile: 24, plugin: false }, 'base-verdictOf': { perFile: 8 },
  'base-union': { perFile: 0 }, idea2: { perFile: 2, plugin: true }, C1: { perFile: 6, plugin: true },
  'base-hook': { perFile: 4 }, 'C5-A2-a': { perFile: 2, plugin: true }, 'base-A0': { perFile: 0 },
  'idea4-A2': { perFile: 0, plugin: false }, 'idea8a-A1': { perFile: 0, plugin: false }, C2: { perFile: 13, plugin: false },
};

const t2Good = (m, ls) => [row(m, 'T2', ls, 'all', 'agreement', 0.99), row(m, 'T2', ls, 'all', 'falseStillThere', 0)];

test('T2: bars on every label set, refute -> notAdopted, tie-break by compiles then plugin', () => {
  const rows = [...t2Good('idea1', 'L2'), ...t2Good('idea1', 'L2p'), ...t2Good('idea8b', 'L2'), ...t2Good('idea8b', 'L2p'),
    ...t2Good('idea3', 'L2p'), ...t2Good('idea5', 'L2'), row('idea5', 'T2', 'L2p', 'all', 'agreement', 0.99), row('idea5', 'T2', 'L2p', 'all', 'falseStillThere', 0.02)];
  const clauses = clauseVerdicts('dev');
  const d = decideTask('T2', rows, clauses, costs, { idea1: ['L2', 'L2p'], idea3: ['L2p'], idea5: ['L2', 'L2p'], idea8b: ['L2', 'L2p'] });
  const st = Object.fromEntries(d.candidates.map((c) => [c.method, c.status]));
  assert.equal(st.idea8b, 'notAdopted', '8b refute was hit on dev');
  assert.equal(st.idea5, 'failsBars', "fails false still there on L2'");
  assert.equal(st.idea7, 'notScored');
  assert.equal(d.adopted, 'idea3', 'idea 3 (4 compiles) beats idea 1 (20) on the tie-break');
  assert.equal(st.idea1, 'meetsBars');
});

test('answer rate < 90% or cost > 10x makes a method secondary only', () => {
  const rows = [row('idea1', 'T2', 'L2', 'all', 'agreement', 0.99, 0.85), row('idea1', 'T2', 'L2', 'all', 'falseStillThere', 0)];
  const d = decideTask('T2', rows, clauseVerdicts('dev'), costs, { idea1: ['L2'] });
  const c = d.candidates.find((x) => x.method === 'idea1');
  assert.equal(c.status, 'failsBars', 'the T2 bars include answer rate >= 90%');
  const t3 = [row('idea7', 'T3', 'L3', 'all', 'plantRecall', 1, 0.5), row('idea7', 'T3', 'L3', 'all', 'falseAlarm', 0, 1)];
  const d3 = decideTask('T3', t3, clauseVerdicts('dev'), costs);
  const c3 = d3.candidates.find((x) => x.method === 'idea7');
  assert.equal(c3.status, 'secondaryDiagnosticOnly');
  assert.match(c3.reasons.join(), /answer rate 0.5/);
  assert.equal(costTooHigh(costs, 'C2-A2-k1', 'T4'), true, '13 > 10 x max(1, 0)');
  assert.equal(costTooHigh(costs, 'idea1', 'T2'), false, '20 <= 10 x 8');
});

test('a broken control is no verdict, never negative, and a combination inherits it from a member', () => {
  const rows = [...t2Good('idea3', 'L2p'), ...t2Good('C6-AND', 'L2p'), ...t2Good('C6-OR', 'L2p')];
  const clauses = clauseVerdicts('heldout', { 'idea3.R1': { hit: true, value: '9/100' }, 'idea3.R3': { hit: false, value: '0/100' } });
  const d = decideTask('T2', rows, clauses, costs, { idea3: ['L2p'], 'C6-AND': ['L2p'], 'C6-OR': ['L2p'] });
  const st = Object.fromEntries(d.candidates.map((c) => [c.method, c.status]));
  assert.equal(st.idea3, 'noVerdict');
  assert.equal(st['C6-AND'], 'noVerdict');
  assert.equal(d.adopted, null);
});

test('a refute of a member does not pass to the combination', () => {
  const rows = [...t2Good('C6-AND', 'L2p')];
  const clauses = clauseVerdicts('heldout', { 'idea3.R1': { hit: false, value: '0' }, 'idea3.R3': { hit: true, value: '40/100' }, 'idea1.d2Capture': { hit: true, value: '0/1' } });
  const d = decideTask('T2', rows, clauses, costs, { 'C6-AND': ['L2p'] });
  assert.equal(d.candidates.find((c) => c.method === 'C6-AND').status, 'adopted');
  assert.deepEqual(membersOf('C6-AND'), ['idea1', 'idea3']);
  assert.deepEqual(membersOf('C5-A2-a'), ['idea2', 'idea4-A2']);
  assert.deepEqual(membersOf('C2-A1-k3'), ['idea8a-A1', 'idea3']);
});

test('T1 needs D2 recall: on dev the bars are not evaluable', () => {
  const rows = [row('base-union', 'T1', 'L1a', 'all', 'recall', 0.9), row('idea2', 'T1', 'L1a', 'all', 'recall', 0.95), row('idea2', 'T1', 'L1a', 'all', 'precision', 0.97)];
  const dev = decideTask('T1', rows, clauseVerdicts('dev'), costs);
  assert.equal(dev.candidates.find((c) => c.method === 'idea2').status, 'barsNotEvaluable');
  const ho = decideTask('T1', [...rows, row('idea2', 'T1', 'L1a', 'd2', 'd2Recall', 0.85)], clauseVerdicts('heldout', { 'idea2.candidates': { hit: false, value: '1/1' } }), costs);
  assert.equal(ho.adopted, 'idea2');
});

test('T4: worst scenario >= 0.75 and >= A0 worst + 10pt', () => {
  const rows = [row('base-A0', 'T4', 'L4', 'all', 'worstScenarioTop1', 0.7), row('idea4-A2', 'T4', 'L4', 'all', 'worstScenarioTop1', 0.79), row('idea4-A2', 'T4', 'L4', 'all', 'top1', 0.9),
    row('idea8a-A1', 'T4', 'L4', 'all', 'worstScenarioTop1', 0.81), row('idea8a-A1', 'T4', 'L4', 'all', 'top1', 0.9)];
  const d = decideTask('T4', rows, clauseVerdicts('dev'), costs);
  const st = Object.fromEntries(d.candidates.map((c) => [c.method, c.status]));
  assert.equal(st['idea4-A2'], 'failsBars', '0.79 < 0.70 + 0.10');
  assert.equal(st['idea8a-A1'], 'adopted');
  const b = barsFor('T4', 'idea8a-A1', rows);
  assert.equal(b.met, true);
});

test('T5: idea 6 is not adopted (refute 1 hit on dev) even when its bars hold', () => {
  const rows = [row('idea6', 'T5', 'L5-dev', 'clang-18', 'spikes', 1, 1, { num: 3, den: 3 }), row('idea6', 'T5', 'L5-dev', 'clang-18', 'injected', 1, 1, { num: 30, den: 30 })];
  assert.equal(barsFor('T5', 'idea6', rows).met, true);
  const d = decideTask('T5', rows, clauseVerdicts('heldout'), costs);
  assert.equal(d.candidates[0].status, 'notAdopted');
  assert.equal(d.adopted, null);
});

test('clause table: ids unique, kinds known, every candidate maps to its experiment', () => {
  const ids = CLAUSES.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const c of CLAUSES) assert.ok(['refute', 'control'].includes(c.kind));
  for (const m of ['idea1', 'idea2', 'idea3', 'idea5', 'idea6', 'idea7', 'idea8b', 'idea4-A2', 'idea8a-A1']) assert.ok(CLAUSES.some((c) => c.applies.includes(m)), m);
  for (const t of Object.keys(CANDIDATES)) assert.ok(CANDIDATES[t].length > 0);
  const ho = clauseVerdicts('heldout', {});
  assert.equal(ho.find((c) => c.id === 'idea1.d2Capture').hit, null, 'a missing recomputation is not a hit');
  assert.equal(ho.find((c) => c.id === 'idea6.refute1').hit, true, 'dev-defined clauses keep the dev verdict');
});
