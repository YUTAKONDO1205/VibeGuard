/**
 * The hand-reading sample of phase B: 30 attributed statements, picked by a rule
 * fixed in this file before any phase-B attribution was read (2026-12-09).
 * Pure: attribution records in, a sample out; no compiler, no lab, no file reads.
 *
 * Unit: a distinct statement (id, stmtId). A statement is ATTRIBUTED when its
 * restoring set is non-empty on at least one compiler (both compilers count
 * here: the reading is descriptive, not a threshold).
 *
 * Rule:
 *   stratum A  attributed statements whose restoring set includes a non-erasure
 *              toggle on some compiler; the first nA of them in sha256 order of
 *              "id|stmtId"
 *   stratum B  every other attributed statement, in the same order, filling the
 *              sample to n
 *   if A holds fewer than nA, B fills the rest; if B runs out, A does.
 * Stratum A is over-sampled on purpose: the non-erasure attributions are the
 * claim the success and refute counts rest on, so they are the ones to read.
 */
import { createHash } from 'node:crypto';
import { NON_ERASURE_IDS } from './toggles.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const unitKey = (a) => `${a.id}|${a.stmtId}`;

/** Group attribution records by statement: {key, id, stmtId, fam, kind4, wipe, byCompiler: {c: restoring}}. */
export function statementsOf(attrs) {
  const m = new Map();
  for (const a of attrs) {
    const k = unitKey(a);
    if (!m.has(k)) m.set(k, { key: k, id: a.id, stmtId: a.stmtId, fam: a.fam ?? null, kind4: a.kind4 ?? null, wipe: a.wipe ?? null, byCompiler: {} });
    m.get(k).byCompiler[a.compiler] = [...(a.restoring || [])];
  }
  return [...m.values()];
}

export const isAttributed = (s) => Object.values(s.byCompiler).some((r) => r.length > 0);
export const hasNonErasure = (s) => Object.values(s.byCompiler).some((r) => r.some((t) => NON_ERASURE_IDS.includes(t)));

/** The sample. Returns the chosen statements in reading order, each with its stratum. */
export function handSample(attrs, { n = 30, nA = 15 } = {}) {
  const order = (xs) => [...xs].sort((a, b) => { const x = sha(a.key), y = sha(b.key); return x < y ? -1 : x > y ? 1 : 0; });
  const att = statementsOf(attrs).filter(isAttributed);
  const A = order(att.filter(hasNonErasure));
  const B = order(att.filter((s) => !hasNonErasure(s)));
  const takeA = Math.min(nA, A.length);
  const takeB = Math.min(n - takeA, B.length);
  const moreA = Math.min(n - takeA - takeB, A.length - takeA);
  return [
    ...A.slice(0, takeA + moreA).map((s) => ({ ...s, stratum: 'A' })),
    ...B.slice(0, takeB).map((s) => ({ ...s, stratum: 'B' })),
  ];
}
