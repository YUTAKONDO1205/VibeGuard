import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FATES, decideFate, joinObjects, fsFileProblem, bsFileProblem, finalsOf, ledgerRowsForCell, ledgerInvariants, fateTally, rowClass,
} from '../lib/fate.mjs';
import { fsObj, fsRow, fsFile, bsFile, bsRow } from './fixtures/synth.mjs';

const cell = (objs, rows, bsRows, bsf = {}, fsx = {}) => ledgerRowsForCell({
  fileId: 'f1', set: 'synthetic', fn: 'handle', compiler: 'clang-18', level: '-O2',
  fsFile: fsFile('f1', 'handle', '-O2', objs, rows, fsx), bsFile: bsFile('f1', 'handle', '-O2', bsf), bsRows,
});

test('the vocabulary is the six prereg fates', () => {
  assert.deepEqual([...FATES].sort(), ['handed-out', 'left', 'never-in-memory', 'overwritten-deleted', 'overwritten-kept', 'unknown']);
});

test('decideFate: each fate from its operational definition', () => {
  const o = fsObj(0, 'k', 32);
  const b = bsRow('f1', '-O2', 0, 'k', 32);
  const fin = [fsRow(0, 'k')];
  assert.equal(decideFate({ fsObj: o, bsRow: b, finals: fin }).fate, 'overwritten-kept');
  assert.equal(decideFate({ fsObj: o, bsRow: { ...b, delta: 1 }, finals: fin }).fate, 'overwritten-deleted');
  assert.equal(decideFate({ fsObj: o, bsRow: b, finals: [] }).fate, 'left');
  assert.equal(decideFate({ fsObj: o, bsRow: { ...b, delta: 2 }, finals: [] }).fate, 'left', 'a delta without a final overwrite is not an overwrite');
  assert.equal(decideFate({ fsObj: o, bsRow: { ...b, stockPresent: false }, finals: fin }).fate, 'never-in-memory');
  assert.equal(decideFate({ fsObj: { ...o, escaped: true }, bsRow: b, finals: fin }).fate, 'handed-out');
  const u = decideFate({ problem: 'fs-record-missing', fsObj: null, bsRow: null, finals: [] });
  assert.equal(u.fate, 'unknown');
  assert.equal(u.reason, 'fs-record-missing');
});

test('decideFate: a final overwrite the sensor did not read is unknown, not kept', () => {
  const o = fsObj(0, 'k', 32);
  const d = decideFate({ fsObj: o, bsRow: bsRow('f1', '-O2', 0, 'k', 32, { state: 'refused' }), finals: [fsRow(0, 'k')] });
  assert.equal(d.fate, 'unknown');
  assert.match(d.reason, /^sensor-not-read:refused/);
  const d2 = decideFate({ fsObj: o, bsRow: bsRow('f1', '-O2', 0, 'k', 32, { sensorPresent: false }), finals: [fsRow(0, 'k')] });
  assert.equal(d2.fate, 'unknown');
  assert.match(d2.reason, /no-sensor-alloca/);
  // without a final overwrite the sensor is not needed
  assert.equal(decideFate({ fsObj: o, bsRow: bsRow('f1', '-O2', 0, 'k', 32, { state: 'refused' }), finals: [] }).fate, 'left');
});

test('decideFate: precedence is recorded when several predicates hold', () => {
  const d = decideFate({ fsObj: fsObj(0, 'h', 3), bsRow: bsRow('f1', '-O2', 0, 'h', 3, { stockPresent: false, delta: 2 }), finals: [] });
  assert.equal(d.fate, 'never-in-memory');
  assert.deepEqual(d.predicates, ['never-in-memory', 'left']);
  assert.equal(d.byPrecedence, true);
  const e = decideFate({ fsObj: fsObj(0, 'h', 3, { escaped: true }), bsRow: bsRow('f1', '-O2', 0, 'h', 3), finals: [fsRow(0, 'h')] });
  assert.equal(e.fate, 'handed-out');
  assert.deepEqual(e.predicates, ['handed-out', 'overwritten-kept']);
  const one = decideFate({ fsObj: fsObj(0, 'h', 3), bsRow: bsRow('f1', '-O2', 0, 'h', 3), finals: [] });
  assert.equal(one.byPrecedence, false);
});

test('joinObjects: by census index, name and size must agree', () => {
  const j = joinObjects([fsObj(0, 'a', 8), fsObj(1, 'b', 16), fsObj(2, 'c', 4), fsObj(3, null, 4)],
    [bsRow('f', '-O2', 0, 'a', 8), bsRow('f', '-O2', 1, 'b', 32), bsRow('f', '-O2', 2, 'x', 4), bsRow('f', '-O2', 3, 'd', 4), bsRow('f', '-O2', 4, 'e', 1)]);
  assert.deepEqual(j.map((x) => [x.idx, x.joinProblem]), [
    [0, null], [1, 'join-size-differs'], [2, 'join-name-differs'], [3, 'join-name-differs'], [4, 'join-missing-in-final-store'],
  ]);
  const k = joinObjects([fsObj(0, 'a', 8)], []);
  assert.equal(k[0].joinProblem, 'join-missing-in-sensor');
  const dup = joinObjects([fsObj(0, 'a', 8)], [bsRow('f', '-O2', 0, 'a', 8), bsRow('f', '-O2', 0, 'a', 8)]);
  assert.equal(dup[0].joinProblem, 'join-duplicate-index');
});

test('file problems: final-store and sensor records', () => {
  assert.equal(fsFileProblem(null), 'fs-record-missing');
  assert.equal(fsFileProblem({ ok: false }), 'fs-not-compiled');
  assert.equal(fsFileProblem({ ok: true, fnFound: false, objects: [], rows: [] }), 'fs-fn-not-found');
  assert.equal(fsFileProblem({ ok: true, fnFound: true, fn: 'g', objects: [], rows: [] }, 'h'), 'fs-fn-differs');
  assert.equal(fsFileProblem(fsFile('f', 'h', '-O2', [], [])), null);
  assert.equal(bsFileProblem(null), 'sensor-record-missing');
  assert.equal(bsFileProblem(bsFile('f', 'h', '-O2', { compiled: false })), 'sensor-not-compiled');
  assert.equal(bsFileProblem(bsFile('f', 'h', '-O2', { controlHeld: false, tagInert: false })), 'sensor-control-failed:tagInert,controlHeld');
  assert.equal(bsFileProblem(bsFile('f', 'h', '-O2')), null);
});

test('finalsOf: the value-constant filter is the default row set', () => {
  const f = fsFile('f', 'h', '-O2', [fsObj(0, 'k', 8)], [fsRow(0, 'k', { valueConst: false }), fsRow(1, 'z')]);
  assert.equal(finalsOf(f, 0).length, 0);
  assert.equal(finalsOf(f, 0, { valueFilter: false }).length, 1);
  assert.equal(rowClass(fsRow(0, 'k', { unknown: true })), 'C');
  assert.equal(rowClass(fsRow(0, 'k')), 'W');
});

test('ledgerRowsForCell: one row per object, exit pooled, evidence copied', () => {
  const rows = cell([fsObj(0, 'key', 32), fsObj(1, 'buf', 64)],
    [fsRow(0, 'key', { unknown: true }), fsRow(1, 'buf', { valueConst: false })],
    [bsRow('f1', '-O2', 0, 'key', 32, { delta: 1, barriersPlaced: 2 }), bsRow('f1', '-O2', 1, 'buf', 64)]);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => [r.object, r.fate, r.exit]), [['key', 'overwritten-deleted', '*'], ['buf', 'left', '*']]);
  assert.equal(rows[0].evidence.barriersPlaced, 2);
  assert.deepEqual(rows[0].evidence.finalClasses, ['C']);
  assert.equal(rows[1].evidence.finals, 0);
  assert.equal(rows[1].evidence.finalsUnfiltered, 1);
  const unf = ledgerRowsForCell({ fileId: 'f1', set: 's', fn: 'handle', compiler: 'clang-18', level: '-O2', valueFilter: false,
    fsFile: fsFile('f1', 'handle', '-O2', [fsObj(1, 'buf', 64)], [fsRow(1, 'buf', { valueConst: false })]),
    bsFile: bsFile('f1', 'handle', '-O2'), bsRows: [bsRow('f1', '-O2', 1, 'buf', 64)] });
  assert.equal(unf[0].fate, 'overwritten-kept');
});

test('ledgerRowsForCell: unusable inputs give unknown rows, never no rows', () => {
  const noFs = ledgerRowsForCell({ fileId: 'f1', set: 's', fn: 'handle', compiler: 'clang-18', level: '-O2', fsFile: null,
    bsFile: bsFile('f1', 'handle', '-O2'), bsRows: [bsRow('f1', '-O2', 0, 'k', 8)] });
  assert.deepEqual(noFs.map((r) => [r.object, r.fate, r.reason]), [['k', 'unknown', 'fs-record-missing']]);
  const ctl = cell([fsObj(0, 'k', 8)], [], [bsRow('f1', '-O2', 0, 'k', 8)], { controlHeld: false });
  assert.equal(ctl[0].fate, 'unknown');
  assert.equal(ctl[0].reason, 'sensor-control-failed:controlHeld');
  const none = ledgerRowsForCell({ fileId: 'f1', set: 's', fn: 'handle', compiler: 'clang-18', level: '-O2', fsFile: { ok: false }, bsFile: null, bsRows: [] });
  assert.equal(none.length, 1);
  assert.equal(none[0].object, null);
  assert.equal(none[0].fate, 'unknown');
  assert.equal(none[0].reason, 'fs-not-compiled+sensor-record-missing');
  assert.deepEqual(cell([], [], []), [], 'a function with no aggregate and both inputs fine has no rows');
});

test('ledgerInvariants and fateTally', () => {
  const rows = cell([fsObj(0, 'k', 8)], [], [bsRow('f1', '-O2', 0, 'k', 8)]);
  assert.deepEqual(ledgerInvariants(rows), []);
  assert.equal(ledgerInvariants([...rows, ...rows]).length, 1);
  assert.equal(ledgerInvariants([{ ...rows[0], fate: 'gone' }]).length, 1);
  const t = fateTally(rows);
  assert.deepEqual(Object.keys(t).sort(), [...FATES].sort());
  assert.equal(t.left, 1);
  assert.equal(t.unknown, 0);
});
