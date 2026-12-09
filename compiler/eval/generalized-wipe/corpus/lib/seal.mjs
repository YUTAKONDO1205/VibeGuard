/**
 * The held-out seal: sha256 over the sorted (id, sha256) pairs of the D2 and
 * census held-out files. Pure.
 */
import { sha256, byStr } from './common.mjs';

export const SEAL_SERIALIZATION = "UTF-8 of the lines '<id>\\t<sha256>\\n', one per held-out file, sorted by id (code-unit order)";

/** @param {{id: string, sha256: string}[]} files */
export function heldOutSeal(files) {
  const lines = files.map((f) => `${f.id}\t${f.sha256}\n`).sort(byStr);
  if (new Set(files.map((f) => f.id)).size !== files.length) throw new Error('duplicate id in the held-out set');
  return { sha256: sha256(lines.join('')), members: files.length, serialization: SEAL_SERIALIZATION };
}
