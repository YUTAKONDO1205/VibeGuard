/**
 * Readings of compiled cells and the scoring of attributions. Pure: every
 * function takes cell metadata (the cell-v1 fields exit, bodySha, controlHeld)
 * and returns a reading; nothing here compiles or reads a file.
 *
 * Stock class of one statement S on one compiler (prereg idea1-knockout):
 *   w = the file as written, ko = the file with S knocked out, toggle '' on both
 *   COMPILE_ERROR  w does not compile at -O0 or -O2
 *   UNABLATABLE    ko does not compile at -O0 or -O2 (or S is not ablatable)
 *   NO_VERDICT     the co-resident control is not visible in one of the four cells, or a body
 *                  was not found (a broken control is "no verdict", never a negative)
 *   INVALID        -O0 body unchanged by the knockout
 *   NULLIFIED      -O0 changed, -O2 unchanged
 *   LIVE           both changed
 *
 * Restoration of a NULLIFIED S under toggle T (prereg idea6-toggle-matrix): with
 * T on BOTH sides, the knockout changes the -O2 body. null when the pair cannot
 * be read (no compile, control missing, body missing).
 */

export const STOCK_CLASSES = Object.freeze(['COMPILE_ERROR', 'UNABLATABLE', 'NO_VERDICT', 'INVALID', 'NULLIFIED', 'LIVE']);

const ok = (c) => !!c && c.exit === 0;

/** Stock class from the four cells {o0w, o0ko, o2w, o2ko}. */
export function stockClass({ o0w, o0ko, o2w, o2ko }) {
  if (!ok(o0w) || !ok(o2w)) return { class: 'COMPILE_ERROR', reason: 'w-did-not-compile' };
  if (!ok(o0ko) || !ok(o2ko)) return { class: 'UNABLATABLE', reason: 'knockout-did-not-compile' };
  if (![o0w, o0ko, o2w, o2ko].every((c) => c.controlHeld)) return { class: 'NO_VERDICT', reason: 'control-not-held' };
  if ([o0w, o0ko, o2w, o2ko].some((c) => typeof c.bodySha !== 'string')) return { class: 'NO_VERDICT', reason: 'body-not-observed' };
  if (o0w.bodySha === o0ko.bodySha) return { class: 'INVALID', reason: null };
  if (o2w.bodySha === o2ko.bodySha) return { class: 'NULLIFIED', reason: null };
  return { class: 'LIVE', reason: null };
}

/** Restoration reading of one toggled pair (both sides compiled under the same toggle). */
export function restoration(w, ko) {
  if (!ok(w)) return { restored: null, reason: 'w-did-not-compile' };
  if (!ok(ko)) return { restored: null, reason: 'knockout-did-not-compile' };
  if (!w.controlHeld) return { restored: null, reason: 'control-not-held' };
  if (typeof w.bodySha !== 'string' || typeof ko.bodySha !== 'string') return { restored: null, reason: 'body-not-observed' };
  return { restored: w.bodySha !== ko.bodySha, reason: null };
}

/**
 * verdictOf's verdict (WIPE_ELIMINATED = body unchanged) as a restoration
 * reading. The runner decides with verdictOf through cellVerdict and asserts
 * this agrees with restoration() on the body hashes.
 */
export function restoredFromVerdict(verdict) {
  if (verdict === 'WIPE_SURVIVED') return true;
  if (verdict === 'WIPE_ELIMINATED') return false;
  return null;
}

/**
 * Statement kind from the stmt-v1 record alone (structure, never spelling):
 *   guarding-if  an if without an else (the only if the enumerator lists)
 *   call         an expression statement that is a call (a callee was resolved,
 *                or the node is a CallExpr through a pointer)
 *   final-store  an expression statement that is an assignment, a compound
 *                assignment or a unary operator (++/--). "final" because the
 *                statement is NULLIFIED: the optimiser judged the store dead.
 *   loop         for / while / do
 *   other        anything else (a cast to void, a parenthesised expression)
 * kind4 folds loop into other, giving the prereg's four columns; kind5 keeps it.
 */
const STORE_EXPR = new Set(['BinaryOperator', 'CompoundAssignOperator', 'UnaryOperator']);
const LOOPS = new Set(['for', 'while', 'do']);
export function kind5(stmt) {
  if (!stmt) return 'other';
  if (stmt.kind === 'if') return 'guarding-if';
  if (LOOPS.has(stmt.kind)) return 'loop';
  if (stmt.kind === 'expr') {
    if (stmt.callee || stmt.exprKind === 'CallExpr') return 'call';
    if (STORE_EXPR.has(stmt.exprKind)) return 'final-store';
  }
  return 'other';
}
export const kind4 = (stmt) => { const k = kind5(stmt); return k === 'loop' ? 'other' : k; };

/**
 * The outermost statements of a stmt-v1 record whose line range equals
 * [beginLine, endLine]. Used to map a label (L5 truth, a spike's source anchor)
 * onto a statement id. With endLine null, only the begin line is matched.
 */
export function outermostAtLines(rec, beginLine, endLine = null) {
  const hit = rec.stmts.filter((s) => s.beginLine === beginLine && (endLine === null || s.endLine === endLine));
  const ids = new Set(hit.map((s) => s.id));
  return hit.filter((s) => !ids.has(s.parentId));
}

/**
 * Attribution of one (statement, compiler) from its list-arm toggle readings
 * [{toggleId, restored}]: the restoring set is S's licensing assumption.
 */
export function attribution(readings) {
  const restoring = [], notRestoring = [], unanswered = [];
  for (const r of readings) {
    if (r.restored === true) restoring.push(r.toggleId);
    else if (r.restored === false) notRestoring.push(r.toggleId);
    else unanswered.push(r.toggleId);
  }
  return { restoring: restoring.sort(), notRestoring: notRestoring.sort(), unanswered: unanswered.sort() };
}

/**
 * Score one (plant, compiler) against its expected toggle ids.
 *   correct       NULLIFIED and an expected toggle restores it
 *   wrong         NULLIFIED, something restores it, no expected toggle does
 *   unattributed  NULLIFIED and no toggle restores it (all answered)
 *   unanswered    NULLIFIED, nothing restores it, and some toggle had no reading
 *   not-deleted   LIVE at stock -O2
 *   invalid       -O0 body unchanged at stock (deleted at -O0 already)
 *   unablatable   the knockout does not compile, or the statement is not ablatable
 *   no-verdict    control not held / body not observed / the file does not compile
 * `unique` is true when the restoring set is exactly one expected toggle.
 */
export function scoreOne(stockCls, attr, expectedIds) {
  const exp = new Set(expectedIds || []);
  const base = { outcome: null, unique: false };
  switch (stockCls) {
    case 'LIVE': return { ...base, outcome: 'not-deleted' };
    case 'INVALID': return { ...base, outcome: 'invalid' };
    case 'UNABLATABLE': return { ...base, outcome: 'unablatable' };
    case 'NULLIFIED': break;
    default: return { ...base, outcome: 'no-verdict' };
  }
  const hit = attr.restoring.filter((t) => exp.has(t));
  if (hit.length) return { outcome: 'correct', unique: attr.restoring.length === 1 };
  if (attr.restoring.length) return { ...base, outcome: 'wrong' };
  return { ...base, outcome: attr.unanswered.length ? 'unanswered' : 'unattributed' };
}

export const OUTCOMES = Object.freeze(['correct', 'wrong', 'unattributed', 'unanswered', 'not-deleted', 'invalid', 'unablatable', 'no-verdict']);

/** Counts of outcomes over a list of scored items. */
export function countOutcomes(items) {
  const c = Object.fromEntries(OUTCOMES.map((o) => [o, 0]));
  let unique = 0;
  for (const it of items) { c[it.outcome] = (c[it.outcome] || 0) + 1; if (it.unique) unique++; }
  return { ...c, uniqueCorrect: unique, n: items.length };
}

/**
 * Plant-level reading over compilers (fixed before the L5 run):
 *   a plant is ATTRIBUTED when at least one compiler deleted it at -O2 as
 *   NULLIFIED, and every compiler that did attributes it correctly.
 *   A plant no compiler deleted (LIVE / INVALID everywhere) is NOT-DELETED;
 *   it is neither attributed nor an attribution failure.
 * perCompiler: {compiler: scoreOne result}. `gated`: compilers whose spike gate
 * passed; compilers outside it are ignored (their readings are descriptive).
 */
export function plantReading(perCompiler, gated = null) {
  const cs = Object.keys(perCompiler).filter((c) => !gated || gated.includes(c));
  const deleted = cs.filter((c) => !['not-deleted', 'invalid', 'unablatable', 'no-verdict'].includes(perCompiler[c].outcome));
  if (!cs.length) return 'no-gated-compiler';
  if (!deleted.length) {
    if (cs.every((c) => perCompiler[c].outcome === 'not-deleted' || perCompiler[c].outcome === 'invalid')) return 'not-deleted';
    return 'no-verdict';
  }
  return deleted.every((c) => perCompiler[c].outcome === 'correct') ? 'attributed' : 'failed';
}
