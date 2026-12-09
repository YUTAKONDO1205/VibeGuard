// Pure tests of lib/rows.mjs and lib/score.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRecords, deltaPositive, comparable, CELL_NAMES } from '../lib/rows.mjs';
import { lostCells, identifiers, judgeDeltaObjects, per10, cellsWithDelta, crossTab, deltaOnErased, verdict } from '../lib/score.mjs';

const cell = (body, ctl, controlOk = true) => ({ exit: 0, key: `k-${body}-${ctl}`, body, ctl, controlOk });
const cmp = {
  stockPresent: true, sensorPresent: true, censusAgrees: true,
  objects: [
    { object: 0, bytes: 32, name: 'key', state: 'sensor', refused: null, barriersPlaced: 1, barriersSeen: 1, stockPresent: true, sensorPresent: true, stockWrites: 2, sensorWrites: 3, delta: 1, onlyStock: 0, sensorOnly: ['call|32|0|-|d'] },
    { object: 1, bytes: 16, name: 'tmp', state: 'sensor', refused: null, barriersPlaced: 1, barriersSeen: 1, stockPresent: true, sensorPresent: true, stockWrites: 1, sensorWrites: 1, delta: 0, onlyStock: 0, sensorOnly: [] },
  ],
  stockUntaggedAllocas: 0, sensorUntaggedAllocas: 0, stockUnknownWrites: 0, sensorUnknownWrites: 0, stockStrayBarriers: 0,
};
const goodCells = () => ({
  plain: cell('A', 'C'), tagAsm: cell('A', 'C'), sensorAsm: cell('B', 'C'), sensorNamesAsm: cell('B', 'C'),
  tagIr: { exit: 0, key: 'ti', body: null, ctl: null, controlOk: null }, sensorIr: { exit: 0, key: 'si', body: null, ctl: null, controlOk: null },
});

test('buildRecords: one row per object, the checks on the file record', () => {
  const { file, rows } = buildRecords({ id: 'x', compiler: 'clang-18', level: '-O2', fn: 'f', cells: goodCells(), cmp });
  assert.equal(rows.length, 2);
  assert.deepEqual(Object.keys(rows[0]).slice(0, 5), ['schema', 'id', 'compiler', 'level', 'object']);
  for (const k of ['stockWrites', 'sensorWrites', 'delta', 'controlHeld']) assert.ok(k in rows[0], k);
  assert.equal(file.compiled, true);
  assert.equal(file.tagInert, true);
  assert.equal(file.namesInert, true);
  assert.equal(file.controlHeld, true);
  assert.equal(file.asmBodyChanged, true);
  assert.equal(file.deltaObjects, 1);
  assert.deepEqual(Object.keys(file.exits), [...CELL_NAMES]);
});

test('buildRecords: a control body that moved under the sensor, or a tag that moved the target, is reported', () => {
  const c1 = goodCells(); c1.sensorAsm = cell('B', 'D');
  assert.equal(buildRecords({ id: 'x', compiler: 'c', level: '-O2', fn: 'f', cells: c1, cmp }).file.controlHeld, false);
  const c2 = goodCells(); c2.tagAsm = cell('Z', 'C');
  assert.equal(buildRecords({ id: 'x', compiler: 'c', level: '-O2', fn: 'f', cells: c2, cmp }).file.tagInert, false);
  const c3 = goodCells(); c3.plain = cell('A', 'C', false);
  assert.equal(buildRecords({ id: 'x', compiler: 'c', level: '-O2', fn: 'f', cells: c3, cmp }).file.controlHeld, false);
  const c4 = goodCells(); c4.sensorIr = { exit: 1, key: 'si' };
  const r4 = buildRecords({ id: 'x', compiler: 'c', level: '-O2', fn: 'f', cells: c4, cmp: null });
  assert.equal(r4.file.compiled, false);
  assert.equal(r4.rows.length, 0);
});

test('deltaPositive and comparable', () => {
  const { file, rows } = buildRecords({ id: 'x', compiler: 'c', level: '-O2', fn: 'f', cells: goodCells(), cmp });
  assert.deepEqual(deltaPositive(rows), [0]);
  const a = comparable(file, rows);
  assert.equal(a, comparable(file, [...rows].reverse()));
  const mutated = rows.map((r) => (r.object === 1 ? { ...r, delta: 1 } : r));
  assert.notEqual(a, comparable(file, mutated));
});

test('lostCells picks clang -O2 removable eliminated rows only', () => {
  const t2 = [
    { id: 'a', cc: 'clang-18', opt: '-O2', idiom: 'removable', verdict: 'WIPE_ELIMINATED' },
    { id: 'b', cc: 'clang-18', opt: '-O2', idiom: 'removable', verdict: 'WIPE_SURVIVED' },
    { id: 'c', cc: 'gcc-13', opt: '-O2', idiom: 'removable', verdict: 'WIPE_ELIMINATED' },
    { id: 'd', cc: 'clang-18', opt: '-O0', idiom: 'removable', verdict: 'WIPE_ELIMINATED' },
    { id: 'e', cc: 'clang-18', opt: '-O2', idiom: 'both', verdict: 'WIPE_ELIMINATED' },
  ];
  assert.deepEqual(lostCells(t2), ['a']);
});

test('judgeDeltaObjects: labels where they exist, union-span identifiers elsewhere', () => {
  const rows = [
    { id: 'L', object: 0, name: 'key', delta: 1 },
    { id: 'L', object: 1, name: 'hex', delta: 2 },
    { id: 'L', object: 2, name: 'buf', delta: 0 },
    { id: 'U', object: 0, name: 'pin', delta: 1 },
    { id: 'U', object: 1, name: 'pinx', delta: 1 },
    { id: 'U', object: 2, name: '', delta: 1 },
  ];
  const labelsById = new Map([['L', { erasers: [{ object: 'key' }] }]]);
  const unionTextById = new Map([['U', ['wipe_it(pin, sizeof pin);']]]);
  const j = judgeDeltaObjects(rows, { labelsById, unionTextById });
  assert.deepEqual(j.map((x) => [x.id, x.name, x.judgedBy, x.wipe]), [
    ['L', 'key', 'label', true], ['L', 'hex', 'label', false], ['U', 'pin', 'union', true], ['U', 'pinx', 'union', false], ['U', '', 'union', false],
  ]);
  assert.deepEqual(per10(j.filter((x) => x.judgedBy === 'label'), 10), { nonWipe: 1, files: 10, per10: 1 });
  assert.ok(identifiers('a_b(c1, d)').has('c1'));
});

test('cellsWithDelta, crossTab, deltaOnErased, verdict', () => {
  const fileByKey = new Map([['a\t-O2', { deltaObjects: 1 }], ['b\t-O2', { deltaObjects: 0 }]]);
  assert.deepEqual(cellsWithDelta(['a', 'b', 'c'], fileByKey), { num: 1, den: 3, missed: ['b', 'c'] });
  const t2 = [{ id: 'a', cc: 'clang-18', opt: '-O2', idiom: 'removable', verdict: 'WIPE_ELIMINATED' }, { id: 'b', cc: 'clang-18', opt: '-O2', idiom: 'nonremovable', verdict: 'WIPE_SURVIVED' }];
  assert.deepEqual(crossTab(t2, fileByKey), { 'nonremovable WIPE_SURVIVED nodelta': 1, 'removable WIPE_ELIMINATED delta': 1 });
  const rows = [{ id: 'a', level: '-O2', delta: 1, name: 'key' }];
  const labels = new Map([['a', { erasers: [{ object: 'key' }] }], ['b', { erasers: [{ object: 'pin' }] }]]);
  assert.deepEqual(deltaOnErased(['a', 'b', 'z'], rows, labels), { num: 1, den: 2, off: ['b'] });
  assert.equal(verdict('c', '>= 95%', 109, 113, true).value, '109/113 = 96.5%');
});
