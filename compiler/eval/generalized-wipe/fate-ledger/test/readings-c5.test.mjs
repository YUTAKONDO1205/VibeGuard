import { test } from 'node:test';
import assert from 'node:assert/strict';
import { t2Reading, t3Reading, fateByName, indexByCell, cellKey } from '../lib/readings.mjs';
import { parseRankObject, top1, c5Decide, c5Totals } from '../lib/c5.mjs';
import { fsObj, fsRow, fsFile, rankRow } from './fixtures/synth.mjs';

const r = (object, fate, extra = {}) => ({ fileId: 'f', compiler: 'clang-18', level: '-O2', object, objectIdx: 0, fate, ...extra });

test('T2: lost if any given object is deleted, kept only if all are kept', () => {
  const rows = [r('a', 'overwritten-kept'), r('b', 'overwritten-deleted'), r('c', 'left'), r('d', 'never-in-memory')];
  assert.equal(t2Reading(rows, ['a', 'b']).reading, 'lost');
  assert.equal(t2Reading(rows, ['b', 'c']).reading, 'lost');
  assert.equal(t2Reading(rows, ['a']).reading, 'kept');
  assert.equal(t2Reading(rows, ['a', 'a']).reading, 'kept');
  assert.equal(t2Reading(rows, ['a', 'c']).reading, 'unanswered');
  assert.equal(t2Reading(rows, ['a', 'd']).reading, 'unanswered');
  assert.equal(t2Reading(rows, ['a', 'zz']).reading, 'unanswered', 'an object absent from the ledger is unknown');
  assert.equal(t2Reading(rows, []).reading, 'unanswered');
  assert.equal(t2Reading([], ['a']).reading, 'unanswered');
  assert.deepEqual(t2Reading(rows, ['b', 'a']).fates, { a: 'overwritten-kept', b: 'overwritten-deleted' });
});

test('a name held by two rows reads as unknown', () => {
  const rows = [r('a', 'left'), r('a', 'left', { objectIdx: 1 })];
  assert.equal(fateByName(rows, 'a'), 'unknown');
  assert.deepEqual(t3Reading(rows, 'a'), { fate: 'unknown', flagged: false, answered: false });
});

test('T3: flagged when left, answered unless unknown', () => {
  const rows = [r('a', 'left'), r('b', 'overwritten-kept'), r('c', 'unknown'), r('d', 'handed-out')];
  assert.deepEqual(t3Reading(rows, 'a'), { fate: 'left', flagged: true, answered: true });
  assert.deepEqual(t3Reading(rows, 'b'), { fate: 'overwritten-kept', flagged: false, answered: true });
  assert.deepEqual(t3Reading(rows, 'c'), { fate: 'unknown', flagged: false, answered: false });
  assert.deepEqual(t3Reading(rows, 'd'), { fate: 'handed-out', flagged: false, answered: true });
  assert.deepEqual(t3Reading(rows, 'none'), { fate: 'unknown', flagged: false, answered: false });
});

test('indexByCell groups by (file, compiler, level)', () => {
  const m = indexByCell([r('a', 'left'), r('b', 'left'), { ...r('a', 'left'), level: '-O0' }]);
  assert.equal(m.get(cellKey('f', 'clang-18', '-O2')).length, 2);
  assert.equal(m.get(cellKey('f', 'clang-18', '-O0')).length, 1);
});

test('C5: rank object ids and the top-1', () => {
  assert.deepEqual(parseRankObject('local:key@120'), { role: 'local', name: 'key' });
  assert.deepEqual(parseRankObject('param:p@7'), { role: 'param', name: 'p' });
  assert.equal(parseRankObject('key'), null);
  assert.deepEqual(top1([]), { object: null, problem: 'no-rank-row' });
  assert.deepEqual(top1([rankRow('f', 'local:a@1', 'A2', 1, 'heldout'), rankRow('f', 'local:b@2', 'A2', 1, 'heldout')]), { object: null, problem: 'several-rank-1' });
  assert.deepEqual(top1([rankRow('f', 'local:a@1', 'A2', 2, 'heldout'), rankRow('f', 'local:b@2', 'A2', 1, 'heldout')]), { object: 'local:b@2', problem: null });
});

test('C5: variants a (no final overwrite) and b (fate left)', () => {
  const fs = fsFile('p', 'h', '-O2', [fsObj(0, 'key', 32), fsObj(1, 'tmp', 8)], [fsRow(1, 'tmp')]);
  const cellRows = [r('key', 'left'), r('tmp', 'overwritten-deleted', { objectIdx: 1 })];
  const left = c5Decide({ top1Object: 'local:key@10', fsFile: fs, fn: 'h', cellRows });
  assert.deepEqual([left.a.flagged, left.a.answered, left.b.flagged, left.b.answered, left.b.fate], [true, true, true, true, 'left']);
  const kept = c5Decide({ top1Object: 'local:tmp@20', fsFile: fs, fn: 'h', cellRows });
  assert.deepEqual([kept.a.flagged, kept.b.flagged, kept.b.fate], [false, false, 'overwritten-deleted']);
  const param = c5Decide({ top1Object: 'param:in@3', fsFile: fs, fn: 'h', cellRows });
  assert.deepEqual([param.a.answered, param.a.reason, param.b.answered], [false, 'top-1-not-a-local', false]);
  const absent = c5Decide({ top1Object: 'local:zz@5', fsFile: fs, fn: 'h', cellRows });
  assert.deepEqual([absent.a.answered, absent.a.reason, absent.b.answered, absent.b.reason], [false, 'top-1-not-a-final-store-object', false, 'fate-unknown']);
  const noFs = c5Decide({ top1Object: 'local:key@10', fsFile: null, fn: 'h', cellRows });
  assert.deepEqual([noFs.a.answered, noFs.a.reason, noFs.b.flagged], [false, 'fs-record-missing', true]);
  const none = c5Decide({ top1Object: null, top1Problem: 'no-rank-row', fsFile: fs, fn: 'h', cellRows });
  assert.deepEqual([none.a.answered, none.b.answered, none.a.reason], [false, false, 'no-rank-row']);
});

test('C5 totals: recall over plants, false alarms over originals, unanswered never flagged', () => {
  const row = (kind, arm, variant, flagged, answered, extra = {}) => ({ kind, arm, variant, flagged, answered, reason: answered ? null : 'x', top1IsDeletedObject: true, top1IsL4Secret: null, ...extra });
  const t = c5Totals([
    row('plant', 'A2', 'a', true, true), row('plant', 'A2', 'a', false, false), row('plant', 'A2', 'a', true, true, { top1IsDeletedObject: false }),
    row('original', 'A2', 'a', true, true), row('original', 'A2', 'a', false, true),
  ]);
  const x = t.A2.a;
  assert.deepEqual([x.plantRecall.n, x.plantRecall.d, x.plantAnswered.n, x.falseAlarms.n, x.falseAlarms.d], [2, 3, 2, 1, 2]);
  assert.equal(x.plantsFlaggedOnAnotherObject, 1);
  assert.equal(x.top1IsL4Secret, null);
  assert.deepEqual(x.unansweredReasons, { x: 1 });
});
