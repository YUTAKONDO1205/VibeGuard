/**
 * The knockout class of one (statement, compiler), from four cells. Pure.
 *
 * prereg.json experiments["idea1-knockout"]:
 *   INVALID      the -O0 body is unchanged by the knockout (the ablation did not
 *                remove anything the unoptimised build keeps: no effect to lose)
 *   NULLIFIED    -O0 changed and -O2 unchanged (the optimiser had already removed it)
 *   LIVE         both changed
 *   UNABLATABLE  the statement cannot be knocked out, the knockout does not
 *                compile, a body is not observed, or the co-resident control is
 *                not held in every one of the four cells
 * -O0 is only the validity control of the ablation; the headline is -O2.
 *
 * A cell here is the subset of cell-v1 this needs: {exit, controlHeld, bodySha}.
 * bodySha is sha256 of bodyOf(asm, fn); equal shas mean equal bodies.
 */

export const CLASSES = Object.freeze(['INVALID', 'NULLIFIED', 'LIVE', 'UNABLATABLE']);
export const KO_SCHEMA = 'ko-v1';

/**
 * @param {{w0, k0, w2, k2}} c  as-written / knocked-out cells at -O0 and -O2
 * @returns {{class, reason, changed0, changed2}}
 */
export function classify({ w0, k0, w2, k2 }) {
  const out = (cls, reason, changed0 = null, changed2 = null) => ({ class: cls, reason, changed0, changed2 });
  if (!w0 || !w2 || w0.exit !== 0 || w2.exit !== 0) return out('UNABLATABLE', 'as-written-does-not-compile');
  if (!k0 || !k2 || k0.exit !== 0 || k2.exit !== 0) {
    return out('UNABLATABLE', [k0, k2].some((k) => k && k.exit === 'knockout-refused') ? 'knockout-refused' : 'knockout-does-not-compile');
  }
  if (!(w0.controlHeld && k0.controlHeld && w2.controlHeld && k2.controlHeld)) return out('UNABLATABLE', 'control-not-held');
  if (!w0.bodySha || !k0.bodySha || !w2.bodySha || !k2.bodySha) return out('UNABLATABLE', 'body-not-observed');
  const changed0 = k0.bodySha !== w0.bodySha;
  const changed2 = k2.bodySha !== w2.bodySha;
  if (!changed0) return out('INVALID', null, changed0, changed2);
  if (!changed2) return out('NULLIFIED', null, changed0, changed2);
  return out('LIVE', null, changed0, changed2);
}

/** The ko-v1 rows of one (statement, compiler): one per level, the class repeated. */
export function rowsFor({ id, stmtId, compiler, kind, filterF, klass }) {
  return [['-O0', klass.changed0], ['-O2', klass.changed2]].map(([level, changed]) => ({
    schema: KO_SCHEMA, id, stmtId, compiler, level, class: klass.class,
    changed, reason: klass.reason, kind, filterF,
  }));
}

/** Tally of rows by a key function. */
export function tally(xs, key) {
  const t = {};
  for (const x of xs) { const k = key(x); t[k] = (t[k] || 0) + 1; }
  return Object.fromEntries(Object.entries(t).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}
