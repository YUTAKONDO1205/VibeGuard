/**
 * The label packet's pure parts: merging set memberships into one entry per
 * file, and dealing entries into batches. Rules: prereg-stage1.json packet.
 */
import { packetFileId, byStr } from './common.mjs';

export const ORIGIN_ORDER = Object.freeze(['r2', 'd2', 'census']);

/**
 * One entry per distinct corpus file. `items` are {key, origin, membership,
 * sha256, ...}; the same key in several sets is merged (memberships unioned).
 * Two keys with the same bytes stay two entries with two fileIds (the corpus
 * key is part of the id); a fileId collision is refused.
 */
export function mergeEntries(items) {
  const byKey = new Map();
  for (const it of items) {
    const e = byKey.get(it.key);
    if (e) {
      if (e.sha256 !== it.sha256) throw new Error(`${it.key}: two different contents`);
      for (const m of it.membership) if (!e.membership.includes(m)) e.membership.push(m);
      e.needSecretLabel = e.needSecretLabel || !!it.needSecretLabel;
    } else {
      byKey.set(it.key, { ...it, membership: [...it.membership], needSecretLabel: !!it.needSecretLabel, fileId: packetFileId(it.sha256, it.key) });
    }
  }
  const out = [...byKey.values()];
  const ids = new Map();
  for (const e of out) {
    if (ids.has(e.fileId)) throw new Error(`fileId collision: ${ids.get(e.fileId)} and ${e.key} (same bytes?)`);
    ids.set(e.fileId, e.key);
  }
  return out;
}

/** Deal entries into `n` batches: origin groups in ORIGIN_ORDER, fileId order inside, one running counter. */
export function dealBatches(entries, n = 3) {
  const batches = Array.from({ length: n }, () => []);
  let k = 0;
  for (const origin of ORIGIN_ORDER) {
    const group = entries.filter((e) => e.origin === origin).sort((a, b) => byStr(a.fileId, b.fileId));
    for (const e of group) { batches[k % n].push(e); k++; }
  }
  const rest = entries.filter((e) => !ORIGIN_ORDER.includes(e.origin));
  if (rest.length) throw new Error(`unknown origin ${rest[0].origin}`);
  return batches.map((b) => b.sort((x, y) => byStr(x.fileId, y.fileId)));
}

/** The labeller-facing view of an entry: nothing but the four fields. */
export function publicEntry(e, srcDir) {
  return { fileId: e.fileId, wslPath: `${srcDir}/${e.fileId}.c`, fn: e.fn, needSecretLabel: e.needSecretLabel };
}
