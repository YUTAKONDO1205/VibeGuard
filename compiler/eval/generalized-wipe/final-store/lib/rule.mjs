/**
 * The final-write rule, applied to the facts the FinalStore plugin records
 * (plugin/FinalStore.cpp, schema final-store-facts-v1). Pure.
 *
 * One object = one aggregate alloca of the target function. Its accesses are
 * the instructions that may read or write its contents. Each carries
 *   after  the object's accesses that can run after it before the object's
 *          lifetime ends (lifetime.end/.start of the object, ret, resume,
 *          unreachable): reachable on SOME path;
 *   must   the subset that lies on EVERY path from it to such an end.
 * A loop's back edge is an ordinary edge: going round it reaches the stores of
 * the next iteration, and a store is not a read.
 *
 * Access classes (from the record's read / write / unknown flags):
 *   R   a known read     read && !unknown    a load, a transfer source, a call whose
 *                                            param is readonly or whose summarised
 *                                            body reads through it
 *   W   a known write    write && !unknown   a store, a fill/transfer destination, a
 *                                            summarised write-only callee, a writeonly param
 *   C   unknown          unknown             a call or asm that receives the pointer
 *                                            and whose effect is not known: it may read
 *                                            and it may write
 *   A known read-write access (an in-place transform) is both R and W.
 *
 * A write X is final when
 *   (1) nothing after it reads its bytes: no R in `after` whose byte range
 *       overlaps X's (an access without a known range overlaps everything); and
 *   (2) it is not superseded:
 *       - X a W: no known write Y != X in `must` covers it (both ranges known and
 *         Y's holds X's, or X's unknown and Y covers the whole object);
 *       - X a C: no known write Y != X in `after`. A call that only receives the
 *         pointer, followed on some path by a definite write, is not the last
 *         write on that path, and its bytes are unknown, so nothing finer applies.
 *
 * Rules (each candidate records which one admitted it):
 *   strict                 X writes (W or C), is final, and no C comes after it.
 *   before-trailing-calls  X is a W, is final, and every C after it is a trailing
 *                          call.
 *   trailing-call          a trailing call after a W admitted by before-trailing-calls.
 * A trailing call is a C with no read and no known write after it, which
 * receives nothing but the object and constants (valueConst) and whose result,
 * if it has one, is not used. Those two conditions are structure, not names: a
 * call that hands the object's contents on together with other data, or whose
 * answer the function goes on to use, is a computation on the contents, not a
 * barrier. The last two rules are the pitfall rule of the lane brief: a wipe
 * followed by a call that only receives the pointer (an asm barrier, a release
 * call) is not literally the last write, so "the last write plus every later call
 * that receives the pointer" are all candidates.
 */

export const RULES = Object.freeze(['strict', 'before-trailing-calls', 'trailing-call']);

export const isC = (a) => a.unknown === true;
export const isR = (a) => a.read === true && a.unknown !== true;
export const isW = (a) => a.write === true && a.unknown !== true;
const known = (a) => a.lo != null && a.hi != null;

export function overlaps(x, y) {
  if (!known(x) || !known(y)) return true;
  return x.lo < y.hi && y.lo < x.hi;
}

/** Does the known write y cover the W x's bytes? */
export function covers(y, x, objectBytes) {
  if (!isW(y)) return false;
  if (known(x)) return known(y) && y.lo <= x.lo && x.hi <= y.hi;
  return known(y) && Number.isInteger(objectBytes) && y.lo <= 0 && y.hi >= objectBytes;
}

/** A C that may stand between the last write and the end of the object's life. */
export const trailingShape = (a) => isC(a) && a.valueConst === true && a.resultUsed !== true;

/**
 * The candidates of one object: [{ i, rule }] in access order.
 * @param {{bytes?: number, accesses: object[]}} obj
 * @param {{trailing?: boolean}} [opts]  trailing: false keeps the strict rule only
 */
export function finalWrites(obj, { trailing = true } = {}) {
  const acc = obj.accesses || [];
  const at = (ks) => (ks || []).map((k) => acc[k]).filter(Boolean);
  const readAfter = (a) => at(a.after).some((y) => isR(y) && overlaps(a, y));
  const superseded = (a) => (isC(a)
    ? at(a.after).some((y) => y.i !== a.i && isW(y))
    : at(a.must).some((y) => y.i !== a.i && covers(y, a, obj.bytes)));
  const cAfter = (a) => at(a.after).filter(isC);
  const wAfter = (a) => at(a.after).some(isW);
  const eligible = (a) => a.reachable !== false && (isW(a) || isC(a)) && !readAfter(a) && !superseded(a);

  const trailingOk = new Set(acc.filter((a) => trailingShape(a) && !readAfter(a) && !wAfter(a)).map((a) => a.i));
  const rule = new Map();
  for (const a of acc) {
    if (!eligible(a)) continue;
    const cs = cAfter(a);
    if (cs.length === 0) rule.set(a.i, 'strict');
    else if (trailing && isW(a) && cs.every((c) => trailingOk.has(c.i))) rule.set(a.i, 'before-trailing-calls');
  }
  if (trailing) {
    for (const [i, r] of [...rule]) {
      if (r !== 'before-trailing-calls') continue;
      for (const c of cAfter(acc[i])) if (!rule.has(c.i) && c.reachable !== false) rule.set(c.i, 'trailing-call');
    }
  }
  return acc.filter((a) => rule.has(a.i)).map((a) => ({ i: a.i, rule: rule.get(a.i) }));
}
