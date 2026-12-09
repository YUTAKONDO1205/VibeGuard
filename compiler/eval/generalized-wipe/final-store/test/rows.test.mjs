// joinLines, statement mapping and row building on synthetic records (no compiler).
import test from 'node:test';
import assert from 'node:assert/strict';
import { joinLines, lineStarts, stmtAt, ancestry, rowsOf, unionBytes, applyValueFilter, SKELETON } from '../lib/rows.mjs';

const acc = (i, o = {}) => ({ i, op: 'store', kind: 'store-set', read: false, write: true, unknown: false, line: null, col: null, lo: null, hi: null, valueConst: true, prov: ['const'], calleeDefinedInTU: null, summary: null, volatile: false, mayAlias: false, resultUsed: null, reachable: true, args: [], after: [], must: [], ...o });
const rec = (accesses, extra = {}) => ({ schema: 'final-store-facts-v1', functions: [{ name: 'f', objects: [{ idx: 0, name: null, bytes: 8, escaped: false, accesses }] }], ...extra });

test('joinLines takes line, column and name from the line build when the skeleton agrees', () => {
  const stock = rec([acc(0, { lo: 0, hi: 1 }), acc(1, { lo: 1, hi: 2 })]);
  const lined = rec([acc(0, { lo: 0, hi: 1, line: 5, col: 3 }), acc(1, { lo: 1, hi: 2, line: 6, col: 3 })]);
  lined.functions[0].objects[0].name = 'buf';
  const { rec: j, mismatches } = joinLines(stock, lined);
  assert.deepEqual(mismatches, []);
  assert.equal(j.functions[0].objects[0].name, 'buf');
  assert.deepEqual(j.functions[0].objects[0].accesses.map((a) => [a.line, a.col]), [[5, 3], [6, 3]]);
  assert.equal(stock.functions[0].objects[0].accesses[0].line, null, 'the stock record is not modified');
});

test('joinLines reports a skeleton difference and withholds the line', () => {
  const stock = rec([acc(0, { valueConst: true })]);
  const lined = rec([acc(0, { valueConst: false, line: 9, col: 1 })]);
  const { rec: j, mismatches } = joinLines(stock, lined);
  assert.equal(mismatches.length, 1);
  assert.equal(j.functions[0].objects[0].accesses[0].line, null);
  for (const k of ['after', 'must', 'valueConst', 'unknown']) assert.ok(SKELETON.includes(k));
});

test('joinLines: a function absent from the line build', () => {
  const { mismatches } = joinLines(rec([acc(0)]), { functions: [] });
  assert.equal(mismatches.length, 1);
});

// A tiny source and a stmt-v1 record for it, by hand.
const SRC = Buffer.from('void f(void) {\n  a = 1;\n  for (i = 0; i < 4; i++) b[i] = 0;\n  c = 2; d = 3;\n}\n');
const S = (id, b, e, bl, el, depth, parentId = null) => ({ id, beginOffset: b, endOffset: e, beginLine: bl, endLine: el, depth, parentId });
const st = lineStarts(SRC);
const off = (line, col) => st[line - 1] + col - 1;
const STMTS = { stmts: [
  S('a', off(2, 3), off(2, 9), 2, 2, 0),
  S('for', off(3, 3), off(3, 37), 3, 3, 0),
  S('body', off(3, 27), off(3, 37), 3, 3, 1, 'for'),
  S('c', off(4, 3), off(4, 9), 4, 4, 0),
  S('d', off(4, 10), off(4, 16), 4, 4, 0),
] };

test('lineStarts', () => {
  assert.deepEqual(lineStarts(Buffer.from('a\nbc\n')), [0, 2, 5]);
});

test('stmtAt by offset picks the deepest statement holding the column', () => {
  assert.deepEqual(stmtAt(STMTS, SRC, 3, 32), { stmtId: 'body', via: 'offset', alt: [] });
  assert.equal(stmtAt(STMTS, SRC, 4, 12).stmtId, 'd');
  assert.equal(stmtAt(STMTS, SRC, 4, 4).stmtId, 'c');
});

test('stmtAt by line when the column is missing or outside every statement', () => {
  const r = stmtAt(STMTS, SRC, 4, null);
  assert.equal(r.via, 'line');
  assert.deepEqual([r.stmtId, ...r.alt].sort(), ['c', 'd']);
  assert.deepEqual(stmtAt(STMTS, SRC, 1, null), { stmtId: null, via: null, alt: [] });
  assert.deepEqual(stmtAt(null, SRC, 3, 1), { stmtId: null, via: null, alt: [] });
});

test('ancestry follows parentId', () => {
  assert.deepEqual(ancestry(STMTS, 'body'), ['body', 'for']);
  assert.deepEqual(ancestry(STMTS, 'nope'), []);
});

test('rowsOf: stores of one object on one line make one store-set row', () => {
  const accesses = [
    acc(0, { line: 3, col: 32, lo: 0, hi: 1 }),
    acc(1, { line: 3, col: 32, lo: 1, hi: 2 }),
    acc(2, { line: 4, col: 4, op: 'call', kind: 'call', write: true, unknown: true, read: true, valueConst: false, resultUsed: false }),
  ];
  const r = rec(accesses);
  r.functions[0].objects[0].name = 'b';
  const rows = rowsOf(r, { file: 'x.c', fn: 'f', src: SRC, stmts: STMTS });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0].accesses, [0, 1]);
  assert.equal(rows[0].coverageBytes, 2);
  assert.equal(rows[0].stmtId, 'body');
  assert.equal(rows[0].object, 'b');
  assert.equal(rows[1].kind, 'call');
  assert.equal(rows[1].valueConst, false);
  assert.deepEqual(applyValueFilter(rows).map((x) => x.stmtId), ['body']);
});

test('rowsOf: an object without a name is named by its index; other functions are skipped', () => {
  const r = rec([acc(0, { line: 2, col: 5, lo: 0, hi: 4 })]);
  r.functions.push({ name: 'g', objects: [{ idx: 0, name: 'z', bytes: 4, escaped: false, accesses: [acc(0)] }] });
  const rows = rowsOf(r, { file: 'x.c', fn: 'f', src: SRC, stmts: STMTS });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].object, '#0');
  assert.equal(rows[0].coverageBytes, 4);
});

test('unionBytes', () => {
  assert.equal(unionBytes([[0, 4], [2, 6], [10, 12]]), 8);
  assert.equal(unionBytes([]), 0);
});
