// --check helpers and the dev summary on synthetic per-file outputs (no compiler, no lab).
import test from 'node:test';
import assert from 'node:assert/strict';
import { sampleForCheck, compareOutputs, summariseDev, scoreHeldout } from '../lib/summary.mjs';

const out = (id, o = {}) => ({ schema: 'final-store-file-v1', id, set: 'r2', fam: 'erasure', ok: true, sha256: 'x', fn: 'f', level: '-O2', fnFound: true, speedupLevel: 2, rows: [], rowsStrict: [], mismatches: [], objects: [], facts: { functions: [{ name: 'f', objects: [] }] }, ...o });

test('sampleForCheck is deterministic, skips failed files and takes n', () => {
  const stored = ['a', 'b', 'c', 'd', 'e'].map((id) => out(id));
  stored.push(out('f', { ok: false }));
  const s1 = sampleForCheck(stored, 3).map((x) => x.id);
  const s2 = sampleForCheck([...stored].reverse(), 3).map((x) => x.id);
  assert.deepEqual(s1, s2);
  assert.equal(s1.length, 3);
  assert.ok(!s1.includes('f'));
});

test('sampleForCheck takes files with candidate rows first', () => {
  const stored = ['a', 'b', 'c', 'd'].map((id) => out(id));
  stored[2].rows = [{ stmtId: '1-2' }];
  assert.equal(sampleForCheck(stored, 1)[0].id, 'c');
  assert.equal(sampleForCheck(stored, 4).length, 4);
});

test('compareOutputs: equal outputs agree; a changed row is reported', () => {
  const row = { stmtId: '1-2', valueConst: true };
  const a = out('a', { rows: [row] });
  assert.deepEqual(compareOutputs(a, JSON.parse(JSON.stringify(a))), []);
  const b = JSON.parse(JSON.stringify(a));
  b.rows[0].valueConst = false;
  assert.deepEqual(compareOutputs(a, b), ['rows differ']);
  const c = JSON.parse(JSON.stringify(a));
  c.sha256 = 'y';
  assert.equal(compareOutputs(a, c).length, 1);
});

test('summariseDev on a two-file corpus', () => {
  const stmts = { s1: { stmts: [{ id: 'w', parentId: null }, { id: 'u', parentId: null }], objects: [{ name: 'key', role: 'local', aggregate: true }] } };
  const r = (stmtId, o = {}) => ({ stmtId, stmtAlt: [], objectIdx: 0, object: 'key', line: 1, accesses: [0], rule: 'strict', kind: 'call', fn: 'f', valueConst: true, unknown: false, resultUsed: null, ...o });
  const facts = { functions: [{ name: 'f', objects: [{ idx: 0, name: 'key' }] }] };
  const results = [
    out('s1', { rows: [r('w'), r('u', { valueConst: false, unknown: true })], rowsStrict: [r('w')], facts }),
    out('l3_s1', { set: 'l3', rows: [r('u', { unknown: true, resultUsed: true })], facts }),
    out('fill', { set: 'cxx', rows: [r(null, { line: 14 })] }),
  ];
  const s = summariseDev(results, {
    labelsDev: { labels: [{ id: 's1', membership: ['r2-stratified'], erasers: [{ stmtId: 'w', object: 'key' }] }] },
    baselineDev: { T1: { files: [{ id: 's1', union: [{ stmtId: 'w' }], hook: { spans: [] } }] } },
    labelsL4: { labels: [{ id: 's1', secretObjects: [{ name: 'key' }] }] },
    stmtsOf: (id) => stmts[id] || null,
    cxxExpected: () => 14,
  });
  assert.equal(s.t1.unfiltered.all.recall.n, 1);
  assert.equal(s.t1.unfiltered.all.extras, 1);
  assert.equal(s.t1.valueFilter.all.extras, 0);
  assert.equal(s.baselineRecallL1a.union.n, 1);
  assert.equal(s.baselineRecallL1a.hook.n, 0);
  assert.equal(s.cxx[0].candidate, true);
  assert.equal(s.t3.valueFilter.plantRecall.n, 0, 'the used-result call on the plant counts as an overwrite here');
  assert.equal(s.t3.valueFilterNoUsedResultCalls.plantRecall.n, 1, 'and not in the variant');
  assert.equal(s.t3.valueFilter.falseAlarms.n, 0);
  assert.equal(s.candidateCounts.erasure.files, 1);
  assert.equal(s.t1.valueFilterNoUsedResultCalls.all.extras, 0);
});

test('scoreHeldout on synthetic held-out rows: grouped by lab origin, unlabelled rows counted', () => {
  const stmts = { h1: { stmts: [{ id: 'w', parentId: null }], objects: [{ name: 'key', role: 'local', aggregate: true }] }, h2: { stmts: [{ id: 'v', parentId: null }], objects: [{ name: 'buf', role: 'local', aggregate: true }] } };
  const r = (stmtId, o = {}) => ({ stmtId, stmtAlt: [], objectIdx: 0, object: 'key', line: 1, accesses: [0], rule: 'strict', kind: 'call', fn: 'f', valueConst: true, ...o });
  const results = [
    out('h1', { set: 'heldout', file: 'gw-corpus/x/h1.c', rows: [r('w')] }),
    out('h2', { set: 'heldout', file: 'compiler/y/h2.c', rows: [r('v', { object: 'buf', valueConst: false })] }),
    out('h3', { set: 'heldout', file: 'gw-corpus/x/h3.c' }),
  ];
  const labels = { labels: [{ id: 'h1', erasers: [{ stmtId: 'w', object: 'key' }] }, { id: 'h2', erasers: [] }] };
  const s = scoreHeldout(results, labels, (id) => stmts[id] || null);
  assert.equal(s.labelsMatched, 2);
  assert.equal(s.unlabelledRows, 1);
  assert.equal(s.unfiltered.recall.n, 1);
  assert.equal(s.unfiltered.extras, 1);
  assert.equal(s.valueFilter.extras, 0);
  assert.deepEqual(Object.keys(s.byOrigin).sort(), ['other', 'x']);
  assert.ok(scoreHeldout(results, { labels: [{ id: 'zz', erasers: [] }] }, () => null).error);
  assert.ok(scoreHeldout(results, {}, () => null).error);
});
