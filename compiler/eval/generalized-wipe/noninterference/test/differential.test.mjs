// The differential reading, on synthetic windows. Pure: no compiler, no process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classOf, secretDependent, longestRun, countOnes, indexOf, hexBytes, registerReading, readCell, readWithObjectRegions, cutAtExecSp, SCORED, ALL_CLASSES,
} from '../lib/differential.mjs';

// a tiny deterministic generator so the tests do not depend on Math.random
function lcg(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s >>> 24; };
}
const bytes = (n, g) => Uint8Array.from({ length: n }, g);

/**
 * Build R and F runs over a window [0, below+above). The secret S (n bytes) is
 * placed at `secretAt` (or not at all), K (32 bytes) at below+kAt. Positions that
 * are noise vary in every run; the rest is constant.
 */
function runsOf({ below = 256, above = 64, n = 16, secretAt = 40, kAt = 8, noiseAt = [200, 201], lo = 0x7000, objAt = 40, objN = 16, delivered = true, nR = 6, nF = 6, kInWindow = true }) {
  const g = lcg(7);
  const base = bytes(below + above, () => 0x11);
  const fixedS = bytes(n, () => g());
  const fixedK = bytes(32, () => g());
  const runs = [];
  for (let i = 0; i < nR + nF; i++) {
    const set = i < nR ? 'R' : 'F';
    const S = set === 'R' ? bytes(n, () => g()) : fixedS;
    const K = set === 'R' ? bytes(32, () => g()) : fixedK;
    const win = Uint8Array.from(base);
    if (secretAt !== null) win.set(S, secretAt);
    if (kInWindow) win.set(K, below + kAt);
    for (const p of noiseAt) win[p] = g();
    runs.push({
      set, ok: true, win, lo, K, delivered,
      objects: objAt === null ? [] : [{ addr: lo + objAt, n: objN }],
      gprHex: Array(16).fill('0000000000000000'), xmmHex: Array(16).fill('00'.repeat(16)),
    });
  }
  return runs;
}

test('classOf: the three floors', () => {
  assert.equal(classOf(0), 'NONE');
  assert.equal(classOf(1), 'FRAGMENT');
  assert.equal(classOf(7), 'FRAGMENT');
  assert.equal(classOf(8), 'RESIDUE');
  assert.equal(classOf(4096), 'RESIDUE');
  assert.throws(() => classOf(-1));
  assert.throws(() => classOf(1.5));
});

test('secretDependent: varies in R and constant in F; noise and constants drop out', () => {
  const R = [Uint8Array.of(1, 5, 9, 3), Uint8Array.of(2, 5, 8, 4)];
  const F = [Uint8Array.of(7, 5, 6, 3), Uint8Array.of(7, 5, 1, 3)];
  // p0: varies in R, constant in F -> 1; p1: constant in both -> 0;
  // p2: varies in both -> 0 (noise); p3: varies in R, constant in F -> 1
  assert.deepEqual([...secretDependent(R, F)], [1, 0, 0, 1]);
  assert.throws(() => secretDependent([R[0]], F));
  assert.throws(() => secretDependent(R, [F[0], Uint8Array.of(1)]));
});

test('longestRun / countOnes / indexOf / hexBytes', () => {
  const m = Uint8Array.of(0, 1, 1, 0, 1, 1, 1, 0);
  assert.deepEqual(longestRun(m), { len: 3, start: 4 });
  assert.deepEqual(longestRun(m, 0, 4), { len: 2, start: 1 });
  assert.deepEqual(longestRun(new Uint8Array(4)), { len: 0, start: -1 });
  assert.equal(countOnes(m), 5);
  assert.equal(countOnes(m, 2, 5), 2);
  assert.equal(indexOf(Uint8Array.of(1, 2, 3, 2, 3), Uint8Array.of(2, 3)), 1);
  assert.equal(indexOf(Uint8Array.of(1, 2), Uint8Array.of(3)), -1);
  assert.equal(indexOf(Uint8Array.of(1), Uint8Array.of()), -1);
  assert.deepEqual([...hexBytes('00ff10')], [0, 255, 16]);
  assert.throws(() => hexBytes('abc'));
});

test('readCell: a 16-byte secret in the dead region reads RESIDUE, in the object, with the control held', () => {
  const r = readCell({ runs: runsOf({}), below: 256, above: 64 });
  assert.equal(r.class, 'RESIDUE');
  assert.equal(r.runLen, 16);
  assert.equal(r.runStart, 40);
  assert.equal(r.inObject, true);
  assert.equal(r.objectOffset, 40);
  assert.deepEqual(r.control, { held: true, offset: 8, len: 32 });
  assert.equal(r.secretBytes, 16);
  assert.equal(r.nRand, 6);
  assert.equal(r.nFixed, 6);
});

test('readCell: secret absent reads NONE; a short remnant reads FRAGMENT; out of the object is marked', () => {
  assert.equal(readCell({ runs: runsOf({ secretAt: null }), below: 256, above: 64 }).class, 'NONE');
  const f = readCell({ runs: runsOf({ n: 5 }), below: 256, above: 64 });
  assert.equal(f.class, 'FRAGMENT');
  assert.equal(f.runLen, 5);
  const o = readCell({ runs: runsOf({ secretAt: 120 }), below: 256, above: 64 });
  assert.equal(o.class, 'RESIDUE');
  assert.equal(o.inObject, false);
});

test('readCell: the secret in the live region (main frame) never enters the headline', () => {
  // the secret sits above rsp, beside K: dead region holds nothing
  const r = readCell({ runs: runsOf({ secretAt: 256 + 48, objAt: 40 }), below: 256, above: 64 });
  assert.equal(r.class, 'NONE');
  // the early-stop reading ('all') does see it
  const a = readCell({ runs: runsOf({ secretAt: 256 + 48, objAt: 40 }), below: 256, above: 64, region: 'all' });
  assert.equal(a.class, 'RESIDUE');
  assert.equal(a.runLen, 16);
});

test('readCell: the control', () => {
  // K absent from the live region -> CONTROL_BROKEN
  const b = readCell({ runs: runsOf({ kInWindow: false }), below: 256, above: 64 });
  assert.equal(b.class, 'CONTROL_BROKEN');
  assert.equal(b.control.held, false);
  // K found but one of its positions constant across R (an instrument that
  // reads stale bytes) -> not held
  const runs = runsOf({});
  for (const r of runs) r.win[256 + 8 + 5] = 0x33;
  for (const r of runs) r.K[5] = 0x33;
  const c = readCell({ runs, below: 256, above: 64 });
  assert.equal(c.class, 'CONTROL_BROKEN');
  assert.equal(c.control.len, 26); // the longer side of the broken position
});

test('readCell: an object outside the window reads UNOBSERVED_REGION', () => {
  const r = readCell({ runs: runsOf({ objAt: -64 }), below: 256, above: 64 });
  assert.equal(r.class, 'UNOBSERVED_REGION');
  assert.equal(r.reason, 'object-outside-window');
  // the heap: an address far from the stack window
  const h = readCell({ runs: runsOf({ objAt: 0x100000 }), below: 256, above: 64 });
  assert.equal(h.class, 'UNOBSERVED_REGION');
});

test('readCell: harness and instrument refusals, in order', () => {
  const crash = runsOf({});
  crash[3] = { ...crash[3], ok: false, harness: 'target-crashed' };
  assert.deepEqual([readCell({ runs: crash, below: 256, above: 64 }).class, readCell({ runs: crash, below: 256, above: 64 }).reason],
    ['HARNESS_MISMATCH', 'target-crashed']);
  assert.equal(readCell({ runs: runsOf({ delivered: false }), below: 256, above: 64 }).reason, 'secret-not-delivered');
  const bad = runsOf({});
  bad[2] = { ...bad[2], ok: false, why: 'stop-mismatch' };
  assert.deepEqual(readCell({ runs: bad, below: 256, above: 64 }).class, 'NOT_OBSERVED');
  assert.deepEqual(readCell({ runs: bad, below: 256, above: 64 }).reason, 'stop-mismatch');
  const unstable = runsOf({});
  unstable[1] = { ...unstable[1], delivered: false };
  assert.equal(readCell({ runs: unstable, below: 256, above: 64 }).reason, 'delivery-unstable');
  assert.equal(readCell({ runs: runsOf({ nR: 1 }), below: 256, above: 64 }).reason, 'too-few-runs');
  assert.equal(readCell({ runs: runsOf({}), below: 300, above: 64 }).reason, 'short-window');
  const noObj = runsOf({ objAt: null });
  assert.equal(readCell({ runs: noObj, below: 256, above: 64 }).reason, 'object-not-located');
  assert.equal(readCell({ runs: noObj, below: 256, above: 64, requireObject: false }).class, 'RESIDUE');
});

test('registerReading: per-register runs, never spanning two registers; missing dumps read null', () => {
  const g = lcg(3);
  const mk = (set) => {
    const gpr = Array(16).fill('0000000000000000');
    const v = set === 'R' ? bytes(8, () => g()) : Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8);
    gpr[2] = Buffer.from(v).toString('hex');
    const xmm = Array(16).fill('00'.repeat(16));
    const w = set === 'R' ? bytes(3, () => g()) : Uint8Array.of(9, 9, 9);
    xmm[1] = Buffer.from([...w, ...new Uint8Array(13)]).toString('hex');
    return { gprHex: gpr, xmmHex: xmm };
  };
  const R = Array.from({ length: 6 }, () => mk('R'));
  const F = Array.from({ length: 6 }, () => mk('F'));
  const r = registerReading(R, F);
  assert.equal(r.gpr, 8);
  assert.equal(r.gprSlot, 2);
  assert.equal(r.xmm, 3);
  assert.equal(r.xmmSlot, 1);
  const gone = registerReading(R.map((x) => ({ ...x, gprHex: null })), F);
  assert.equal(gone.gpr, null);
});

test('the class vocabulary', () => {
  assert.deepEqual([...SCORED].sort(), ['FRAGMENT', 'NONE', 'RESIDUE']);
  for (const c of SCORED) assert.ok(ALL_CLASSES.includes(c));
  assert.equal(ALL_CLASSES.length, 7);
});

// ---- the object-region reading (post-hoc) ---------------------------------------------

/**
 * Runs whose one object lies far outside the window (a heap buffer), with the
 * observer's read of it. Bytes 0..noise-1 vary in every run (glibc tcache's next
 * pointer and key after free); the rest hold the secret (random in R, fixed in
 * F) unless wiped, or a run-independent constant when `nosecret`.
 */
function heapRuns({ n = 32, noise = 16, wiped = false, nosecret = false, secretBytes = null, ...o } = {}) {
  const runs = runsOf({ objAt: 0x100000, objN: n, secretAt: null, ...o });
  const g = lcg(11);
  const fixed = bytes(n, () => g());
  const constR = bytes(n, () => g());
  return runs.map((r) => {
    const reg = r.set === 'R' ? (nosecret ? Uint8Array.from(constR) : bytes(n, () => g())) : Uint8Array.from(fixed);
    if (secretBytes !== null) reg.fill(0x5a, noise + secretBytes);
    for (let i = 0; i < noise; i++) reg[i] = g();
    if (wiped) reg.fill(0, noise);
    return { ...r, regions: [reg] };
  });
}
const R0 = { below: 256, above: 64 };

test('readWithObjectRegions: a cell readCell answers or refuses otherwise comes back exactly as readCell gives it', () => {
  for (const runs of [runsOf({}), runsOf({ secretAt: null }), runsOf({ kInWindow: false }), runsOf({ objAt: null })]) {
    assert.deepEqual(readWithObjectRegions({ runs, ...R0 }), readCell({ runs, ...R0 }));
  }
  const bad = heapRuns();
  bad[3] = { ...bad[3], ok: false, why: 'stop-mismatch' };
  assert.equal(readWithObjectRegions({ runs: bad, ...R0 }).class, 'NOT_OBSERVED');
  assert.equal(readWithObjectRegions({ runs: bad, ...R0 }).reason, 'stop-mismatch');
});

test('readWithObjectRegions: a heap object left holding the secret reads RESIDUE; the words that vary in every run drop out', () => {
  const runs = heapRuns();
  assert.equal(readCell({ runs, ...R0 }).class, 'UNOBSERVED_REGION');
  const r = readWithObjectRegions({ runs, ...R0 });
  assert.equal(r.class, 'RESIDUE');
  assert.equal(r.reason, null);
  assert.equal(r.runLen, 16);
  assert.deepEqual(r.objectRegion, { objects: 1, run: 16, secretBytes: 16, stackRun: 0 });
  assert.equal(r.control.held, true);
});

test('readWithObjectRegions: wiped, or no secret at all, reads NONE; a short remnant FRAGMENT', () => {
  for (const o of [{ wiped: true }, { nosecret: true }]) {
    const r = readWithObjectRegions({ runs: heapRuns(o), ...R0 });
    assert.equal(r.class, 'NONE', JSON.stringify(o));
    assert.equal(r.objectRegion.run, 0);
  }
  const f = readWithObjectRegions({ runs: heapRuns({ secretBytes: 5 }), ...R0 });
  assert.equal(f.class, 'FRAGMENT');
  assert.equal(f.objectRegion.run, 5);
});

test('readWithObjectRegions: the stack run and the object run, the longer decides', () => {
  // a 16-byte secret left on the stack, a 5-byte remnant in the object
  const r = readWithObjectRegions({ runs: heapRuns({ secretBytes: 5, secretAt: 40 }), ...R0 });
  assert.equal(r.class, 'RESIDUE');
  assert.equal(r.runLen, 16);
  assert.equal(r.objectRegion.stackRun, 16);
  assert.equal(r.objectRegion.run, 5);
});

test('readWithObjectRegions: regions that are missing, short, unaligned, moving or empty are NOT_OBSERVED, never a reading', () => {
  const refusal = (runs) => { const r = readWithObjectRegions({ runs, ...R0 }); return `${r.class}:${r.reason}`; };
  const a = heapRuns(); a[2] = { ...a[2], regions: null };
  assert.equal(refusal(a), 'NOT_OBSERVED:object-region-unread');
  const b = heapRuns(); b[5] = { ...b[5], regions: [b[5].regions[0].subarray(0, 20)] };
  assert.equal(refusal(b), 'NOT_OBSERVED:object-region-short');
  const c = heapRuns(); c[4] = { ...c[4], objects: [{ addr: c[4].objects[0].addr, n: 24 }] };
  assert.equal(refusal(c), 'NOT_OBSERVED:object-region-unaligned');
  const d = heapRuns(); d[1] = { ...d[1], objects: [{ addr: d[1].lo + 40, n: 32 }] };
  assert.equal(refusal(d), 'NOT_OBSERVED:object-region-moves-across-window');
  const e = heapRuns({ n: 0, noise: 0 });
  assert.equal(refusal(e), 'NOT_OBSERVED:object-region-empty');
  for (const runs of [a, b, c, d, e]) assert.equal(readWithObjectRegions({ runs, ...R0 }).objectRegion, null);
});

// ---- post-hoc: the early-stop window cut at the exec stack pointer ----------------------

/** Early-stop runs (window 256 + 128) with the exec stack pointer at window offset `exec`
 *  and, in the first R run only, 40 bytes of argv/env strings at `stringsAt`. */
function earlyRuns({ exec = 256 + 64, stringsAt = 256 + 74, execOf = null } = {}) {
  const runs = runsOf({ below: 256, above: 128 });
  if (stringsAt !== null) runs[0].win.fill(0x2f, stringsAt, stringsAt + 40);
  runs.forEach((r, i) => { r.execOff = execOf ? execOf(i) : exec; });
  return runs;
}

test('cutAtExecSp: strings above the exec stack pointer in one R run read RESIDUE outside the object; cut there, the object decides', () => {
  const runs = earlyRuns();
  const whole = readCell({ runs, below: 256, above: 128, region: 'all' });
  assert.deepEqual([whole.class, whole.runLen, whole.runStart, whole.inObject], ['RESIDUE', 40, 256 + 74, false]);
  const c = cutAtExecSp(runs, 256, 128);
  assert.deepEqual([c.above, c.execAboveRsp, c.cut], [64, [64, 64], true]);
  assert.ok(c.runs.every((r) => r.win.length === 256 + 64));
  const cut = readCell({ runs: c.runs, below: 256, above: c.above, region: 'all' });
  assert.deepEqual([cut.class, cut.runLen, cut.runStart, cut.inObject, cut.control.held], ['RESIDUE', 16, 40, true, true]);
  // the input runs are not modified
  assert.equal(runs[0].win.length, 256 + 128);
});

test('cutAtExecSp: a wiped object reads NONE once the strings are cut away, RESIDUE without the cut', () => {
  const runs = earlyRuns();
  for (const r of runs) r.win.fill(0x11, 40, 56); // the secret's 16 bytes, wiped in every run
  assert.equal(readCell({ runs, below: 256, above: 128, region: 'all' }).class, 'RESIDUE');
  const c = cutAtExecSp(runs, 256, 128);
  assert.equal(readCell({ runs: c.runs, below: 256, above: c.above, region: 'all' }).class, 'NONE');
});

test('cutAtExecSp: an exec stack pointer above the window cuts nothing; the lowest of the runs is the cut', () => {
  const far = cutAtExecSp(earlyRuns({ exec: 4096, stringsAt: null }), 256, 128);
  assert.deepEqual([far.above, far.cut, far.execAboveRsp], [128, false, [3840, 3840]]);
  const varied = cutAtExecSp(earlyRuns({ execOf: (i) => 256 + 64 + (i % 3) * 16 }), 256, 128);
  assert.deepEqual([varied.above, varied.execAboveRsp], [64, [64, 96]]);
});

test('cutAtExecSp: an unread exec stack pointer, or one not above rsp, is a refusal; runs without a reading pass through', () => {
  assert.deepEqual(cutAtExecSp(earlyRuns({ execOf: (i) => (i === 3 ? null : 320) }), 256, 128), { refused: 'exec-sp-unread' });
  assert.deepEqual(cutAtExecSp(earlyRuns({ exec: 256 }), 256, 128), { refused: 'exec-sp-not-above-rsp' });
  const bad = earlyRuns().map((r) => ({ ...r, ok: false, why: 'stop-mismatch', execOff: undefined }));
  const c = cutAtExecSp(bad, 256, 128);
  assert.equal(c.runs, bad);
  assert.equal(readCell({ runs: c.runs, below: 256, above: c.above, region: 'all' }).reason, 'stop-mismatch');
});

test('cutAtExecSp: a cut through the control is CONTROL_BROKEN, never a reading', () => {
  const c = cutAtExecSp(earlyRuns({ exec: 256 + 20 }), 256, 128); // K spans 264..296
  assert.equal(c.above, 20);
  const r = readCell({ runs: c.runs, below: 256, above: c.above, region: 'all' });
  assert.equal(r.class, 'CONTROL_BROKEN');
});
