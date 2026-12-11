/**
 * lib/censust4.mjs (post-hoc census T4, REVIEW.md §11) on synthetic files, and
 * the argument refusals of run-census-t4.mjs. Nothing here reads a lab directory.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { censusTruth, censusT4, idea4Refutes, READINGS } from '../lib/censust4.mjs';
import { costTable } from '../lib/cost.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const RUNNER = resolve(HERE, '../run-census-t4.mjs');

const cand = (name, off, role = 'local') => ({ id: `${role}:${name}@${off}`, name, declOffset: off });
const label = (id, task, names) => ({ id, task, unresolved: false, why: null, secretObjects: names.map((n) => ({ name: n, kind: 'local' })) });
const unres = (id, task) => ({ id, task, unresolved: true, why: `no role-table row for task ${task}`, secretObjects: [] });
const rank = (id, arm, fold, objects) => objects.map((o, i) => ({ id, arm, fold, object: o, rank: i + 1 }));

/** Four census files over two tasks, one unresolved, one whose secret is not a candidate. */
function world() {
  const files = [
    { id: 'c1', candidates: [cand('key', 10), cand('iv', 20), cand('out', 30)], a0Rule: { pick: 'local:iv@20' } },
    { id: 'c2', candidates: [cand('key', 10), cand('tmp', 20)], a0Rule: { pick: 'local:key@10' } },
    { id: 'c3', candidates: [cand('buf', 10), cand('hash', 20), cand('n', 30)], a0Rule: { pick: null } },
    { id: 'c4', candidates: [cand('other', 10)], a0Rule: { pick: 'local:other@10' } },
    { id: 'c5', candidates: [cand('p', 10)], a0Rule: { pick: 'local:p@10' } },
  ];
  const manifest = { rows: [['c1', 'aeskey'], ['c2', 'aeskey'], ['c3', 'pwverify'], ['c4', 'pwverify'], ['c5', 'heapkey']].map(([id, scenario]) => ({ id, scenario, split: 'heldout', origin: 'census' })) };
  const labelsFile = { schema: 'gw-labels-l4-census-v1', labels: [label('c1', 'aeskey', ['key']), label('c2', 'aeskey', ['key']), label('c3', 'pwverify', ['buf']), label('c4', 'pwverify', ['secret']), unres('c5', 'heapkey')] };
  const rankRows = [];
  for (const arm of ['A1', 'A1nc', 'A2', 'A2nx', 'A2r']) {
    rankRows.push(...rank('c1', arm, 'heldout', ['local:key@10', 'local:iv@20', 'local:out@30']));
    rankRows.push(...rank('c2', arm, 'heldout', ['local:key@10', 'local:tmp@20']));
    rankRows.push(...rank('c3', arm, 'heldout', ['local:hash@20', 'local:buf@10', 'local:n@30']));
    rankRows.push(...rank('c4', arm, 'heldout', ['local:other@10']));
  }
  // the LSO rows rank c3 right and c1 wrong, so the two readings differ
  const lso = [];
  for (const arm of ['A1', 'A1nc', 'A2', 'A2nx']) {
    lso.push(...rank('c1', arm, 'LSO:aeskey', ['local:iv@20', 'local:key@10', 'local:out@30']));
    lso.push(...rank('c2', arm, 'LSO:aeskey', ['local:key@10', 'local:tmp@20']));
    lso.push(...rank('c3', arm, 'LSO:pwverify', ['local:buf@10', 'local:hash@20', 'local:n@30']));
    lso.push(...rank('c4', arm, 'LSO:pwverify', ['local:other@10']));
  }
  const inp = { manifest, baseline: { T4: { files } }, rankRows, niPhenotype: null, koF: null, l1a: { labels: [] } };
  const sb = { refuteRecompute: {}, costs: costTable({ koRows: null, niCells: null, niKnockout: null, bsFiles: null, c1: null }) };
  return { inp, labelsFile, lso, sb };
}

const row = (r, m, metric, scope = 'all') => r.rows.find((x) => x.method === m && x.metric === metric && x.scope === scope);

test('censusTruth: resolved files give the truth; unresolved ones are kept with their reason, never dropped', () => {
  const { labelsFile } = world();
  const { truth, unresolved } = censusTruth(labelsFile);
  assert.deepEqual([...truth.keys()].sort(), ['c1', 'c2', 'c3', 'c4']);
  assert.deepEqual([...truth.get('c1')], ['key']);
  assert.deepEqual(unresolved, [{ id: 'c5', task: 'heapkey', why: 'no role-table row for task heapkey' }]);
});

test('censusT4: counts the scored set, the secret that is not a candidate, and the random baseline', () => {
  const { inp, labelsFile, lso, sb } = world();
  const r = censusT4(inp, labelsFile, lso, sb, { B: 50 });
  assert.equal(r.counts.censusFiles, 5);
  assert.equal(r.counts.resolved, 4);
  assert.equal(r.counts.unresolved, 1);
  assert.equal(r.counts.scored, 4);
  assert.deepEqual(r.counts.truthNotACandidate, ['c4']);
  assert.deepEqual(r.counts.truthAmbiguous, []);
  assert.equal(r.counts.filesWith3Plus, 2);
  // mean of 1/3, 1/2, 1/3, 1/1
  assert.equal(r.counts.randomBaseline.all, Math.round(((1 / 3 + 1 / 2 + 1 / 3 + 1) / 4) * 1e4) / 1e4);
  assert.equal(r.unresolved.length, 1);
});

test('censusT4: the final reading reads fold heldout, the lso reading reads LSO folds; A0 and A2r read alike in both', () => {
  const { inp, labelsFile, lso, sb } = world();
  const r = censusT4(inp, labelsFile, lso, sb, { B: 50 });
  const f = r.readings.final, l = r.readings.lso;
  // final: c1 key hit, c2 key hit, c3 hash miss, c4 other miss (secret not a candidate)
  assert.equal(row(f, 'idea4-A2', 'top1').num, 2);
  assert.equal(row(f, 'idea4-A2', 'top1').den, 4);
  // lso: c1 iv miss, c2 hit, c3 buf hit, c4 miss
  assert.equal(row(l, 'idea4-A2', 'top1').num, 2);
  assert.equal(row(l, 'idea8a-A1', 'worstScenarioTop1').value, 0.5);
  assert.notEqual(JSON.stringify(row(f, 'idea4-A2', 'top1').note), JSON.stringify(row(l, 'idea4-A2', 'top1').note));
  // A0: c1 iv miss, c2 key hit, c3 abstains (unanswered), c4 other miss
  for (const x of [f, l]) {
    const a0 = row(x, 'base-A0', 'top1');
    assert.equal(a0.num, 1); assert.equal(a0.den, 3); assert.equal(a0.n, 4);
    assert.equal(row(x, 'idea4-A2r', 'top1').num, 2);
  }
  // per-scenario worst (all files): A2 final 0/2 in pwverify
  assert.equal(f.worst['idea4-A2'].all.scenario, 'pwverify');
  assert.equal(f.worst['idea4-A2'].all.hits, 0);
  // the bar is evaluated and fails (worst 0 < 0.75); the status order is adoption.mjs's
  const a2 = f.adoption.candidates.find((c) => c.method === 'idea4-A2');
  assert.equal(a2.status, 'failsBars');
  assert.equal(f.adoption.adopted, null);
  // without phenotype inputs idea 3 and C2 are not scored
  assert.equal(f.rows.some((x) => x.method === 'idea3'), false);
  assert.equal(f.adoption.candidates.find((c) => c.method === 'C2-A2-k1').status, 'notScored');
});

test('censusT4: no lso rows -> no lso reading', () => {
  const { inp, labelsFile, sb } = world();
  const r = censusT4(inp, labelsFile, null, sb, { B: 50 });
  assert.deepEqual(Object.keys(r.readings), ['final']);
});

test('READINGS: the fold predicates', () => {
  assert.equal(READINGS.final.fold('heldout'), true);
  assert.equal(READINGS.final.fold('LSO:aeskey'), false);
  assert.equal(READINGS.lso.fold('LSO:aeskey'), true);
  assert.equal(READINGS.lso.fold('heldout'), false);
  assert.equal(READINGS.lso.fixedFold('heldout'), true);
});

test('idea4Refutes: A1 below A0 in three scenarios is a hit; A2 below A0 overall is a hit', () => {
  const o = (cluster, hit, answered = true) => ({ cluster, hit, answered });
  const outc = {
    'idea8a-A1': [o('a', false), o('b', false), o('c', false), o('d', true)],
    'base-A0': [o('a', true), o('b', true), o('c', true), o('d', true)],
    'idea4-A2': [o('a', true), o('b', false), o('c', false), o('d', false)],
  };
  const r = idea4Refutes(outc, 4);
  assert.equal(r['idea4.refuteIdea8a'].hit, true);
  assert.deepEqual(r['idea4.refuteIdea8a'].scenarios, ['a', 'b', 'c']);
  assert.equal(r['idea4.refuteStructure'].hit, true);
  assert.deepEqual(idea4Refutes({}, 0), {});
});

test('run-census-t4: an argument is refused with exit 4; LAB unset is refused with exit 4', () => {
  const a = spawnSync(process.execPath, [RUNNER, '--split', 'dev'], { encoding: 'utf8', env: { ...process.env, LAB: '/nonexistent-lab-for-test' } });
  assert.equal(a.status, 4, a.stderr);
  const env = { ...process.env }; delete env.LAB;
  const b = spawnSync(process.execPath, [RUNNER], { encoding: 'utf8', env });
  assert.equal(b.status, 4, b.stderr);
});
