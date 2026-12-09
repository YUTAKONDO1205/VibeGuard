// The final-write rule on synthetic facts (no compiler). Each object is a list of
// accesses in program order; `after`/`must` are written out by hand.
import test from 'node:test';
import assert from 'node:assert/strict';
import { finalWrites, isC, isR, isW, overlaps, covers, trailingShape } from '../lib/rule.mjs';

const W = (i, o = {}) => ({ i, op: 'store', kind: 'store-set', read: false, write: true, unknown: false, lo: null, hi: null, valueConst: true, reachable: true, after: [], must: [], ...o });
const FILL = (i, o = {}) => W(i, { op: 'fill-intrinsic', kind: 'mem-intrinsic', ...o });
const R = (i, o = {}) => ({ i, op: 'load', kind: null, read: true, write: false, unknown: false, lo: null, hi: null, valueConst: null, reachable: true, after: [], must: [], ...o });
const C = (i, o = {}) => ({ i, op: 'call', kind: 'call', read: true, write: true, unknown: true, lo: null, hi: null, valueConst: true, resultUsed: false, reachable: true, after: [], must: [], ...o });
/** A straight line: every access is followed (after and must) by all later ones. */
const line = (...accs) => accs.map((a, k) => ({ ...a, i: k, after: accs.map((_, j) => j).filter((j) => j > k), must: accs.map((_, j) => j).filter((j) => j > k) }));
const cands = (accs, bytes = 32, opts) => finalWrites({ bytes, accesses: accs }, opts).map((c) => `${c.i}:${c.rule}`);

test('classes', () => {
  assert.ok(isW(W(0)) && !isR(W(0)) && !isC(W(0)));
  assert.ok(isR(R(0)) && !isW(R(0)));
  assert.ok(isC(C(0)) && !isR(C(0)) && !isW(C(0)));
  assert.ok(trailingShape(C(0)));
  assert.ok(!trailingShape(C(0, { valueConst: false })));
  assert.ok(!trailingShape(C(0, { resultUsed: true })));
});

test('ranges: overlap and cover', () => {
  assert.ok(overlaps({ lo: 0, hi: 4 }, { lo: 3, hi: 8 }));
  assert.ok(!overlaps({ lo: 0, hi: 4 }, { lo: 4, hi: 8 }));
  assert.ok(overlaps({ lo: null, hi: null }, { lo: 4, hi: 8 }));
  assert.ok(covers(W(1, { lo: 0, hi: 32 }), W(0, { lo: 8, hi: 16 }), 32));
  assert.ok(!covers(W(1, { lo: 0, hi: 8 }), W(0, { lo: 4, hi: 16 }), 32));
  assert.ok(covers(W(1, { lo: 0, hi: 32 }), W(0), 32), 'a whole-object write covers a write of unknown range');
  assert.ok(!covers(W(1, { lo: 0, hi: 16 }), W(0), 32));
  assert.ok(!covers(C(1), W(0, { lo: 0, hi: 4 }), 32), 'an unknown call covers nothing');
});

test('a final fill is a strict candidate; the initialiser before a read is not', () => {
  const a = line(FILL(0, { lo: 0, hi: 32 }), C(1, { valueConst: false }), R(2), FILL(3, { lo: 0, hi: 32 }));
  assert.deepEqual(cands(a), ['3:strict']);
});

test('initialiser followed only by calls that hand the contents on: no candidate but the last call', () => {
  // init fill; fill call with another pointer; use call with other data; nothing else
  const a = line(FILL(0, { lo: 0, hi: 32 }), C(1, { valueConst: false }), C(2, { valueConst: false }));
  assert.deepEqual(cands(a), ['2:strict']);
});

test('initialiser, calls, then a summarised write-only helper: only the helper', () => {
  const helper = W(3, { op: 'call', kind: 'call', summary: 'write-first-arg-only' });
  const a = line(FILL(0, { lo: 0, hi: 32 }), C(1), C(2, { resultUsed: true }), helper);
  assert.deepEqual(cands(a), ['3:strict']);
});

test('a use call followed by a definite write is superseded', () => {
  const a = line(C(0), W(1, { lo: 0, hi: 1 }));
  assert.deepEqual(cands(a), ['1:strict']);
});

test('a C followed on SOME path by a known write is superseded (loop zero-trip path)', () => {
  // 0: use call; 1: store in a loop body (not in must: the loop may run zero times)
  const a = [C(0, { after: [1], must: [] }), W(1, { after: [1], must: [] })];
  assert.deepEqual(cands(a), ['1:strict']);
});

test('pitfall: a wipe followed by a barrier call -> the wipe and the barrier', () => {
  const asm = C(1, { op: 'asm' });
  const a = line(FILL(0, { lo: 0, hi: 32 }), asm);
  assert.deepEqual(cands(a), ['0:before-trailing-calls', '1:strict']);
  assert.deepEqual(cands(a, 32, { trailing: false }), ['1:strict'], 'strict only: the barrier alone');
});

test('pitfall: two trailing calls after the wipe are both candidates', () => {
  const a = line(FILL(0, { lo: 0, hi: 32 }), C(1, { op: 'asm' }), C(2));
  assert.deepEqual(cands(a), ['0:before-trailing-calls', '1:trailing-call', '2:strict']);
});

test('pitfall does not fire when a later call hands the contents on or its result is used', () => {
  assert.deepEqual(cands(line(FILL(0, { lo: 0, hi: 32 }), C(1, { valueConst: false }), C(2))), ['2:strict']);
  assert.deepEqual(cands(line(FILL(0, { lo: 0, hi: 32 }), C(1, { resultUsed: true }), C(2))), ['2:strict']);
});

test('pitfall does not fire when a known write follows the call', () => {
  // init fill; fill-like call; terminator store; final call: the store is the last write
  const a = line(FILL(0, { lo: 0, hi: 8 }), C(1), W(2, { lo: 6, hi: 7 }), C(3));
  assert.deepEqual(cands(a), ['2:before-trailing-calls', '3:strict']);
});

test('a loop of stores: the back edge reaches the store again, and a store is not a read', () => {
  const st = W(0, { after: [0], must: [] });
  assert.deepEqual(cands([st]), ['0:strict']);
});

test('a read in the next iteration blocks the store', () => {
  const ld = R(0, { after: [0, 1], must: [1] });
  const st = W(1, { after: [0, 1], must: [] });
  assert.deepEqual(cands([ld, st]), []);
});

test('a read of disjoint bytes does not block; a covering later write supersedes', () => {
  const a = line(W(0, { lo: 0, hi: 8 }), R(1, { lo: 8, hi: 16 }));
  assert.deepEqual(cands(a), ['0:strict']);
  const b = line(FILL(0, { lo: 0, hi: 32 }), FILL(1, { lo: 0, hi: 32, valueConst: true }));
  assert.deepEqual(cands(b), ['1:strict']);
  const c = line(FILL(0, { lo: 0, hi: 32 }), W(1, { lo: 0, hi: 1 }));
  assert.deepEqual(cands(c), ['0:strict', '1:strict'], 'a partial later write keeps both');
});

test('a write on an error path and another at the end are both final', () => {
  // 0: wipe on the error path (its path ends), 1: use, 2: wipe at the end
  const a = [FILL(0, { lo: 0, hi: 32, after: [], must: [] }), C(1, { after: [2], must: [2] }), FILL(2, { lo: 0, hi: 32 })];
  assert.deepEqual(cands(a), ['0:strict', '2:strict']);
});

test('unreachable accesses are never candidates', () => {
  assert.deepEqual(cands([W(0, { reachable: false })]), []);
});
