/**
 * L2' packet selection (prereg-stage1.json l2prime), on synthetic labels and
 * key entries. Pure: nothing is read from or written to the lab.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SLOTS, activeErasers, stmtRange, population, sampleCells, splitArgs, directMemsetArgs, isZeroArg,
  eligibility, toExplicitBzero, cellId, dealBatches, shownErasers,
} from '../lib/l2prime.mjs';

test('slots: per origin 8 x (clang -O2, gcc -O2) then 2 x (clang -O0, gcc -O0)', () => {
  assert.equal(SLOTS.length, 20);
  const n = (cc, l) => SLOTS.filter(([a, b]) => a === cc && b === l).length;
  assert.deepEqual([n('clang-18', '-O2'), n('gcc-13', '-O2'), n('clang-18', '-O0'), n('gcc-13', '-O0')], [8, 8, 2, 2]);
  assert.deepEqual(SLOTS.slice(0, 2), [['clang-18', '-O2'], ['gcc-13', '-O2']]);
  assert.deepEqual(SLOTS.slice(16), [['clang-18', '-O0'], ['gcc-13', '-O0'], ['clang-18', '-O0'], ['gcc-13', '-O0']]);
});

test('activeErasers drops inactive branches and erasers without a statement id', () => {
  const l = { erasers: [{ stmtId: '1-5' }, { stmtId: '6-9', inactiveBranch: true }, { stmtId: null }] };
  assert.deepEqual(activeErasers(l), [{ stmtId: '1-5' }]);
  assert.deepEqual(activeErasers(null), []);
});

test('stmtRange reads plain and macro-member ids and refuses bad ones', () => {
  assert.deepEqual(stmtRange('10-25'), [10, 25]);
  assert.deepEqual(stmtRange('10-25~2'), [10, 25]);
  assert.throws(() => stmtRange('25-10'));
  assert.throws(() => stmtRange('x'));
});

function synth() {
  const labels = [], entries = {};
  for (let i = 0; i < 30; i++) {
    const origin = i < 15 ? 'd2' : 'census';
    const fileId = `f${String(i).padStart(2, '0')}`;
    labels.push({ fileId, origin, fn: 'g', erasers: i === 3 ? [] : [{ stmtId: '1-5', beginLine: 1, endLine: 1, object: 'k' }] });
    entries[fileId] = { origin, id: `x${i}`, sha256: (1000 - i).toString(16), path: 'p.c', fn: 'g', ...(origin === 'd2' ? { spelling: `d0${i % 3}` } : { task: `t${i % 5}` }) };
  }
  labels.push({ fileId: 'r', origin: 'r2', erasers: [{ stmtId: '1-5' }] });
  return { labels, entries };
}

test('population: held-out origins with an active eraser, grouped by spelling or task', () => {
  const { labels, entries } = synth();
  const pop = population(labels, entries);
  assert.equal(pop.length, 29);
  assert.ok(!pop.some((p) => p.fileId === 'f03' || p.fileId === 'r'));
  assert.equal(pop.find((p) => p.fileId === 'f00').group, 'd00');
  assert.equal(pop.find((p) => p.fileId === 'f15').group, 't0');
  assert.throws(() => population([{ fileId: 'zz', origin: 'd2', erasers: [{ stmtId: '1-2' }] }], {}), /no key entry/);
});

test('sampleCells: least-used group first, file order within, each file once, deterministic', () => {
  const { labels, entries } = synth();
  const pop = population(labels, entries);
  // 14 d2 and 15 census files: enough for 20 slots? no - the d2 side must run out
  assert.throws(() => sampleCells(pop), /ran out/);
  const big = [];
  for (let i = 0; i < 60; i++) big.push({ fileId: `g${i}`, origin: i % 2 ? 'census' : 'd2', sha256: (5000 - i).toString(16), group: `G${i % 7}`, erasers: [{}] });
  const used = new Set();
  const a = sampleCells(big, used);
  const b = sampleCells(big);
  assert.deepEqual(a.map((c) => c.file.fileId), b.map((c) => c.file.fileId));
  assert.equal(a.length, 40);
  assert.equal(new Set(a.map((c) => c.file.fileId)).size, 40);
  assert.equal(used.size, 40);
  for (const origin of ['d2', 'census']) {
    const mine = a.filter((c) => c.file.origin === origin);
    assert.equal(mine.length, 20);
    // the first 7 slots of an origin cover the 7 groups once each
    assert.equal(new Set(mine.slice(0, 7).map((c) => c.file.group)).size, 7);
    // the very first pick is the lowest sha256 of that origin
    const low = big.filter((f) => f.origin === origin).sort((x, y) => (x.sha256 < y.sha256 ? -1 : 1))[0];
    assert.equal(mine[0].file.fileId, low.fileId);
    assert.deepEqual([mine[0].compiler, mine[0].level], ['clang-18', '-O2']);
  }
});

test('splitArgs skips literals and nested brackets', () => {
  assert.deepEqual(splitArgs("a, '\\0', sizeof(b)"), ['a', "'\\0'", 'sizeof(b)']);
  assert.deepEqual(splitArgs('f(x, y), ",", z[1,2]'), ['f(x, y)', '","', 'z[1,2]']);
  assert.equal(splitArgs('a, (b'), null);
  assert.equal(splitArgs("a, 'x"), null);
});

test('directMemsetArgs: a single direct call only', () => {
  assert.deepEqual(directMemsetArgs('memset(key, 0, sizeof key);'), ['key', '0', 'sizeof key']);
  assert.deepEqual(directMemsetArgs("(void) memset(&s, '\\0', n);"), ['&s', "'\\0'", 'n']);
  assert.equal(directMemsetArgs('memset(a, 0, n); memset(b, 0, n);'), null);
  assert.equal(directMemsetArgs('my_memset(a, 0, n);'), null);
  assert.equal(directMemsetArgs('if (x) memset(a, 0, n);'), null);
  assert.equal(directMemsetArgs('memset(a, 0);'), null);
});

test('isZeroArg', () => {
  for (const z of ['0', '00', '0x0', '0X00', "'\\0'", ' 0 ']) assert.ok(isZeroArg(z), z);
  for (const z of ['0xA5', '1', "'0'", '(0)', 'ZERO']) assert.ok(!isZeroArg(z), z);
});

test('eligibility and the explicit_bzero rewrite keep everything but the statement', () => {
  const src = Buffer.from('int g(void) {\n  char k[8];\n  use(k);\n  memset(k, 0,\n         sizeof k);\n  return 0;\n}\n');
  const b = src.indexOf('memset'), e = src.indexOf(';', b) + 1;
  const f = { erasers: [{ stmtId: `${b}-${e}`, beginLine: 4, endLine: 5, object: 'k' }] };
  const el = eligibility(f, src);
  assert.deepEqual(el.args, ['k', '0', 'sizeof k']);
  assert.ok(el.zero);
  const r = toExplicitBzero(src, el.range, el.args);
  assert.equal(r.bytes.toString(), 'int g(void) {\n  char k[8];\n  use(k);\n  explicit_bzero(k, sizeof k);\n  return 0;\n}\n');
  assert.deepEqual([r.beginLine, r.endLine], [4, 4]);
  assert.equal(r.bytes.subarray(r.stmtRange[0], r.stmtRange[1]).toString(), r.text);
  assert.equal(eligibility({ erasers: [f.erasers[0], f.erasers[0]] }, src), null);
});

test('cellId depends on every field; dealBatches is round-robin by id and refuses duplicates', () => {
  const base = { kind: 'sampled', fileId: 'f1', compiler: 'clang-18', level: '-O2', toggle: '' };
  const id = cellId(base);
  assert.match(id, /^c[0-9a-f]{10}$/);
  for (const k of Object.keys(base)) assert.notEqual(cellId({ ...base, [k]: base[k] + 'x' }), id, k);
  const cells = Array.from({ length: 9 }, (_, i) => ({ cellId: `c${i}` }));
  const d = dealBatches(cells, 4);
  assert.deepEqual(d.map((c) => c.batch), [1, 2, 3, 4, 1, 2, 3, 4, 1]);
  assert.throws(() => dealBatches([{ cellId: 'a' }, { cellId: 'a' }]), /duplicate/);
});

test('shownErasers numbers the erasers and carries the statement text', () => {
  const src = Buffer.from('abc memset(k,0,1); xyz');
  const s = shownErasers([{ stmtId: '4-18', beginLine: 1, endLine: 1, object: 'k' }], src);
  assert.deepEqual(s, [{ n: 1, beginLine: 1, endLine: 1, object: 'k', text: 'memset(k,0,1);' }]);
});
