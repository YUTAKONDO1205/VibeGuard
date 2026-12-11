/**
 * The differential (noninterference) reading of one cell. Pure.
 *
 * A cell is 6 runs with a fresh random secret each (R) and 6 runs with one fixed
 * secret (F), all of the same binary, each stopped at the instruction after the
 * target function returns. Each run yields the stack window [rsp-below, rsp+above)
 * as bytes, and the registers.
 *
 *   A byte position is SECRET-DEPENDENT when its value varies across the R runs
 *   and is constant across the F runs.
 *
 * Positions that vary in both (stack addresses under ASLR, the stack-protector
 * canary) are noise and drop out; positions constant in both hold nothing that
 * depends on the secret. The longest run of consecutive secret-dependent
 * positions in the dead region [0, below) gives the class:
 *
 *   >= 8 RESIDUE    1..7 FRAGMENT    0 NONE
 *
 * The live region [below, below+above) is main's frame, where the co-resident
 * control value K sits; it is read only for the control and never enters the
 * headline. Registers are read the same way, per register, and reported in their
 * own column.
 *
 * NONE is a statement about this window at this instant. The heap, other threads,
 * the stack outside the window, ymm/zmm upper halves and kernel-saved state are
 * not observed (the observer's own list), so NONE is residency, not secrecy.
 */

export const RESIDUE_FLOOR = 8;
export const CLASSES = Object.freeze(['RESIDUE', 'FRAGMENT', 'NONE']);
/** Every value a cell's `class` can take. The last five are not readings. */
export const ALL_CLASSES = Object.freeze(['RESIDUE', 'FRAGMENT', 'NONE', 'UNOBSERVED_REGION', 'CONTROL_BROKEN',
  'NOT_OBSERVED', 'HARNESS_MISMATCH']);
export const SCORED = Object.freeze(new Set(['RESIDUE', 'FRAGMENT', 'NONE']));

/** Class of a longest run. */
export function classOf(len) {
  if (!Number.isInteger(len) || len < 0) throw new Error(`bad run length ${len}`);
  if (len >= RESIDUE_FLOOR) return 'RESIDUE';
  if (len >= 1) return 'FRAGMENT';
  return 'NONE';
}

/**
 * The secret-dependence mask over equal-length byte arrays.
 * @param {Uint8Array[]} rand  windows of the random-secret runs (>= 2)
 * @param {Uint8Array[]} fixed windows of the fixed-secret runs (>= 2)
 * @returns {Uint8Array} 1 where secret-dependent
 */
export function secretDependent(rand, fixed) {
  if (!Array.isArray(rand) || !Array.isArray(fixed) || rand.length < 2 || fixed.length < 2) {
    throw new Error('need at least two random and two fixed runs');
  }
  const n = rand[0].length;
  for (const w of [...rand, ...fixed]) if (w.length !== n) throw new Error('windows differ in length');
  const mask = new Uint8Array(n);
  for (let p = 0; p < n; p++) {
    const r0 = rand[0][p];
    let varies = false;
    for (let i = 1; i < rand.length && !varies; i++) if (rand[i][p] !== r0) varies = true;
    if (!varies) continue;
    const f0 = fixed[0][p];
    let constant = true;
    for (let i = 1; i < fixed.length && constant; i++) if (fixed[i][p] !== f0) constant = false;
    if (constant) mask[p] = 1;
  }
  return mask;
}

/** Longest run of 1s in mask[from, to): {len, start}. */
export function longestRun(mask, from = 0, to = mask.length) {
  let best = 0, bestAt = -1, cur = 0, curAt = -1;
  for (let p = from; p < to; p++) {
    if (mask[p]) { if (cur === 0) curAt = p; cur++; if (cur > best) { best = cur; bestAt = curAt; } }
    else cur = 0;
  }
  return { len: best, start: bestAt };
}

/** Number of 1s in mask[from, to). */
export function countOnes(mask, from = 0, to = mask.length) {
  let k = 0;
  for (let p = Math.max(0, from); p < Math.min(to, mask.length); p++) if (mask[p]) k++;
  return k;
}

/** Position of the first full occurrence of `needle` in `hay`, or -1. */
export function indexOf(hay, needle) {
  if (!needle.length || needle.length > hay.length) return -1;
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

/** Bytes of a hex string (little-endian register dumps as the observer prints them). */
export function hexBytes(hex) {
  const s = String(hex || '');
  if (s.length % 2) throw new Error('odd-length hex');
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(s.slice(2 * i, 2 * i + 2), 16);
  return out;
}

/**
 * The register column: per register, the longest secret-dependent run inside
 * that register (a run never spans two registers).
 * @param {{gprHex: string[], xmmHex: string[]}[]} rand
 * @param {{gprHex: string[], xmmHex: string[]}[]} fixed
 */
export function registerReading(rand, fixed) {
  const fileOf = (key, width) => {
    const rows = (x) => x.map((r) => {
      const hex = r[key] || [];
      const b = new Uint8Array(16 * width);
      hex.forEach((h, i) => { if (h && i < 16) b.set(hexBytes(h).subarray(0, width), i * width); });
      return b;
    });
    const R = rows(rand), F = rows(fixed);
    if (rand.some((r) => !Array.isArray(r[key]) || r[key].some((h) => !h)) || fixed.some((r) => !Array.isArray(r[key]) || r[key].some((h) => !h))) {
      return { longest: null, bytes: null, slot: null };
    }
    const m = secretDependent(R, F);
    let longest = 0, slot = null;
    for (let s = 0; s < 16; s++) {
      const l = longestRun(m, s * width, (s + 1) * width).len;
      if (l > longest) { longest = l; slot = s; }
    }
    return { longest, bytes: countOnes(m), slot };
  };
  const g = fileOf('gprHex', 8), x = fileOf('xmmHex', 16);
  return { gpr: g.longest, gprBytes: g.bytes, gprSlot: g.slot, xmm: x.longest, xmmBytes: x.bytes, xmmSlot: x.slot };
}

/**
 * Decide one cell from its runs.
 *
 * @param {object} o
 * @param {object[]} o.runs  per run: {set: 'R'|'F', ok: boolean, why?: string,
 *        win: Uint8Array, lo: number, K: Uint8Array, objects: {addr, n}[],
 *        delivered: boolean, gprHex, xmmHex}
 * @param {number} o.below   bytes below rsp in every window (the dead region)
 * @param {number} o.above   bytes above rsp (main's frame: the control)
 * @param {boolean} [o.requireObject=true]  refuse a cell whose object is not located
 * @param {'dead'|'all'} [o.region='dead']  'all' reads the whole window, the control's
 *        32 positions excepted: only for the adversarial early stop, where the target's
 *        frame is still live and lies above rsp
 * @returns {object} the reading (see fields below)
 */
export function readCell({ runs, below, above, requireObject = true, region = 'dead' }) {
  const out = {
    class: null, reason: null, runLen: null, runStart: null, secretBytes: null,
    inObject: null, objectOffset: null, objectBytes: null, secretBytesInObject: null,
    control: { held: false, offset: null, len: null },
    regs: null, windowClass: null, nRand: 0, nFixed: 0,
  };
  const R = runs.filter((r) => r.set === 'R'), F = runs.filter((r) => r.set === 'F');
  out.nRand = R.length; out.nFixed = F.length;

  // 0. the harness: the target crashed, did not return, or was never called
  const hf = runs.find((r) => r.harness);
  if (hf) return { ...out, class: 'HARNESS_MISMATCH', reason: hf.harness };

  // 1. the harness: in runs that were read, did the secret reach the file under test?
  const okRuns = runs.filter((r) => r.ok);
  if (runs.length && okRuns.length === runs.length && !okRuns.some((r) => r.delivered)) {
    return { ...out, class: 'HARNESS_MISMATCH', reason: 'secret-not-delivered' };
  }

  // 2. the instrument: every run stopped where it should and read the whole window.
  const bad = runs.find((r) => !r.ok);
  if (bad) return { ...out, class: 'NOT_OBSERVED', reason: bad.why || 'run-not-ok' };
  if (runs.some((r) => !r.delivered)) return { ...out, class: 'NOT_OBSERVED', reason: 'delivery-unstable' };
  if (R.length < 2 || F.length < 2) return { ...out, class: 'NOT_OBSERVED', reason: 'too-few-runs' };
  const width = below + above;
  if (runs.some((r) => !r.win || r.win.length !== width)) return { ...out, class: 'NOT_OBSERVED', reason: 'short-window' };

  const mask = secretDependent(R.map((r) => r.win), F.map((r) => r.win));

  // 3. the co-resident control: K, found whole at one offset of main's frame in
  //    every run, and every one of its 32 positions secret-dependent.
  const offs = runs.map((r) => indexOf(r.win.subarray(below), r.K)).map((o) => (o < 0 ? -1 : o + below));
  const off0 = offs[0];
  if (off0 >= below && offs.every((o) => o === off0)) {
    const kl = longestRun(mask, off0, off0 + runs[0].K.length).len;
    out.control = { held: kl === runs[0].K.length, offset: off0 - below, len: kl };
  } else {
    out.control = { held: false, offset: null, len: 0 };
  }

  // 4. the headline: the dead region only (or, for the early stop, everything but K).
  let lr;
  if (region === 'all') {
    const m2 = Uint8Array.from(mask);
    if (out.control.offset !== null) m2.fill(0, below + out.control.offset, below + out.control.offset + runs[0].K.length);
    lr = longestRun(m2, 0, width);
    out.secretBytes = countOnes(m2, 0, width);
  } else {
    lr = longestRun(mask, 0, below);
    out.secretBytes = countOnes(mask, 0, below);
  }
  out.runLen = lr.len;
  out.runStart = lr.start;
  out.windowClass = classOf(lr.len);
  out.regs = registerReading(R, F);

  // 5. where the object is: same window offset in every run, inside the dead region.
  const objOffs = runs.map((r) => (r.objects || []).map((o) => ({ off: o.addr - r.lo, n: o.n })));
  const first = objOffs[0] || [];
  const sameEverywhere = objOffs.every((l) => l.length === first.length && l.every((o, i) => o.off === first[i].off && o.n === first[i].n));
  if (first.length) {
    out.objectOffset = first[0].off;
    out.objectBytes = first[0].n;
    const inside = first.every((o) => o.off >= 0 && o.off + o.n <= (region === 'all' ? width : below));
    const hit = (s, len) => first.some((o) => s < o.off + o.n && o.off < s + len);
    out.inObject = lr.len > 0 ? hit(lr.start, lr.len) : null;
    out.secretBytesInObject = first.reduce((a, o) => a + countOnes(mask, Math.max(0, o.off), Math.min(below, o.off + o.n)), 0);
    if (!sameEverywhere) out.objectMoved = true;
    if (!inside) return { ...out, class: out.control.held ? 'UNOBSERVED_REGION' : 'CONTROL_BROKEN', reason: out.control.held ? 'object-outside-window' : 'control-not-read' };
  } else if (requireObject) {
    return { ...out, class: 'HARNESS_MISMATCH', reason: 'object-not-located' };
  }

  if (!out.control.held) return { ...out, class: 'CONTROL_BROKEN', reason: 'control-not-read' };
  return { ...out, class: out.windowClass };
}

/**
 * Post-hoc (stage-4 follow-up, README "Post-hoc / deviations"): the early-stop
 * window cut at the stack pointer the process had at exec.
 *
 * The early stop widens the window upward past main's frame. Above the exec
 * stack pointer lies only the kernel's exec image, and on this kernel a random
 * gap of a different size at every exec moves the argv/env strings within it.
 * Strings that enter the window in an R run and in no F run pass the
 * secret-dependence rule. Cutting every run's window at the lowest exec stack
 * pointer of the cell leaves only the process's own frames.
 *
 * @param {object[]} runs   as readCell; every ok run also carries `execOff`, the
 *        window offset of the exec stack pointer (exec rsp - lo), or null
 * @param {number} below
 * @param {number} above    the window that was read above rsp
 * @returns {{runs: object[], above: number, execAboveRsp: number[], cut: boolean}
 *          | {refused: string}}  `above` is what is left above rsp;
 *          `execAboveRsp` is [min, max] over the ok runs, relative to rsp
 */
export function cutAtExecSp(runs, below, above) {
  const ok = runs.filter((r) => r.ok);
  if (!ok.length) return { runs, above, execAboveRsp: null, cut: false };
  if (ok.some((r) => !Number.isInteger(r.execOff))) return { refused: 'exec-sp-unread' };
  const width = below + above;
  const offs = ok.map((r) => r.execOff);
  const lim = Math.min(width, ...offs);
  if (lim <= below) return { refused: 'exec-sp-not-above-rsp' };
  return {
    runs: runs.map((r) => (r.ok && r.win ? { ...r, win: r.win.subarray(0, lim) } : r)),
    above: lim - below,
    execAboveRsp: [Math.min(...offs) - below, Math.max(...offs) - below],
    cut: lim < width,
  };
}

/**
 * Post-hoc (stage-4 follow-up, README "Post-hoc / deviations"): the reading of a
 * cell whose located object lies outside the stack window -- a heap buffer --
 * with the object read where it lies. readCell refuses such a cell
 * (UNOBSERVED_REGION); here the observer has also read, at the same stop, the
 * bytes of every logged object (`runs[i].regions`, aligned with
 * `runs[i].objects`), and the object region is read by the same differential.
 *
 *   objectRun  the longest secret-dependent run inside an object region that
 *              lies outside the window (the max over such objects)
 *   class      classOf(max(stack run, objectRun)) at the pre-registered floor
 *
 * Every other cell comes back exactly as readCell gives it. A cell whose regions
 * are missing, short, or do not match the logged objects is NOT_OBSERVED, never
 * a reading. The heap outside the logged objects is still not observed.
 *
 * @param {object} o  as readCell, plus per run `regions`: Uint8Array[] | null
 */
export function readWithObjectRegions({ runs, below, above, requireObject = true }) {
  const base = readCell({ runs, below, above, requireObject });
  if (base.class !== 'UNOBSERVED_REGION') return base;
  const refuse = (reason) => ({ ...base, class: 'NOT_OBSERVED', reason, objectRegion: null });
  const n0 = runs[0].objects || [];
  for (const r of runs) {
    const objs = r.objects || [];
    if (objs.length !== n0.length || objs.some((o, i) => o.n !== n0[i].n)) return refuse('object-region-unaligned');
    if (!Array.isArray(r.regions) || r.regions.length !== objs.length) return refuse('object-region-unread');
    if (r.regions.some((b, i) => !(b instanceof Uint8Array) || b.length !== objs[i].n)) return refuse('object-region-short');
  }
  const R = runs.filter((r) => r.set === 'R'), F = runs.filter((r) => r.set === 'F');
  const outside = (r, i) => { const off = r.objects[i].addr - r.lo; return off < 0 || off + r.objects[i].n > below; };
  let objectRun = 0, objectSecretBytes = 0, objectsRead = 0;
  for (let i = 0; i < n0.length; i++) {
    if (!runs.every((r) => outside(r, i))) {
      if (runs.some((r) => outside(r, i))) return refuse('object-region-moves-across-window');
      continue;
    }
    if (n0[i].n === 0) continue;
    const mask = secretDependent(R.map((r) => r.regions[i]), F.map((r) => r.regions[i]));
    objectRun = Math.max(objectRun, longestRun(mask).len);
    objectSecretBytes += countOnes(mask);
    objectsRead++;
  }
  if (!objectsRead) return refuse('object-region-empty');
  const runLen = Math.max(base.runLen, objectRun);
  return {
    ...base,
    class: classOf(runLen),
    reason: null,
    runLen,
    objectRegion: { objects: objectsRead, run: objectRun, secretBytes: objectSecretBytes, stackRun: base.runLen },
  };
}
