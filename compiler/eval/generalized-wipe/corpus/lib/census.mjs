/**
 * The census held-out sampler, pure. Candidates in, an ordered walk out; the
 * compile check that decides whether a walked file is taken is the runner's.
 * The rule is prereg-stage1.json censusSampling, fixed before sampling.
 */
import { sha256, byStr } from './common.mjs';

export const EXCLUDED_ORIGINS = Object.freeze(['aig-r1', 'aig-r2']);

/** sha256 of a rule object with its own ruleSha256 field left out (key order as written). */
export function ruleHash(rule) {
  const { ruleSha256, ...rest } = rule;
  return sha256(JSON.stringify(rest));
}

/**
 * Does a census row show a wipe present? wipeSpans' count, or the plugin's
 * in-scope zero-fill sighting / buffer-barrier sites in the clang-18 'none'
 * dry-run-with-everything-on record.
 */
export function wipeEvidence(row) {
  const spans = (row?.nSpans ?? 0) > 0;
  const rec = row?.cc?.['clang-18']?.none?.dryon?.rec;
  const plugin = !!rec && ((rec.seen?.zeroFillMemsetInScope ?? 0) > 0 || (rec.bufferBarriers?.sites?.length ?? 0) > 0);
  return { spans, plugin, any: spans || plugin };
}

/**
 * Filter, de-duplicate and order the candidates.
 * @param {{origin: string, id: string, file: string, sha256: string, fn: string|null,
 *          fnOk: boolean, row: object|null}[]} cands
 * @param {Set<string>} trackedShas  sha256 of every tracked r1/r2 corpus file
 * @returns {{walk: object[], dropped: {origin: string, id: string, reason: string}[]}}
 */
export function censusWalk(cands, trackedShas) {
  const dropped = [];
  const seen = new Set();
  const keep = [];
  const ordered = [...cands].sort((a, b) => byStr(a.origin, b.origin) || byStr(a.id, b.id));
  for (const c of ordered) {
    const drop = (reason) => dropped.push({ origin: c.origin, id: c.id, reason });
    if (EXCLUDED_ORIGINS.includes(c.origin)) { drop('excluded origin'); continue; }
    if (!c.file.endsWith('.c')) { drop('not C'); continue; }
    if (!c.row) { drop('no row'); continue; }
    if (!c.fnOk) { drop('target function not identifiable'); continue; }
    if (trackedShas.has(c.sha256)) { drop('copy of a tracked r1/r2 file'); continue; }
    if (seen.has(c.sha256)) { drop('duplicate bytes'); continue; }
    seen.add(c.sha256);
    keep.push({ ...c, tier: wipeEvidence(c.row).any ? 1 : 2 });
  }
  keep.sort((a, b) => a.tier - b.tier || byStr(a.sha256, b.sha256));
  return { walk: keep, dropped };
}
