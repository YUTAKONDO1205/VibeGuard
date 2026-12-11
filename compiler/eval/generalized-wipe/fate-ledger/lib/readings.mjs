/**
 * The fate ledger's readings for the scoreboard (prereg T2 and T3). Pure:
 * the scoreboard imports these and passes ledger rows (fate-v1, lib/fate.mjs)
 * and the objects it wants read.
 *
 *   T2 (per (file, compiler, level) cell, for a GIVEN set of object names, e.g.
 *       the objects of the cell file's L1a erasers):
 *         lost        some given object is overwritten-deleted
 *         kept        every given object is overwritten-kept
 *         unanswered  otherwise (an object unknown, never-in-memory,
 *                     handed-out, left, absent from the ledger, or no object given)
 *   T3 (per cell, for a GIVEN object name):
 *         flagged     its fate is left
 *         answered    its fate is not unknown (an object absent from the ledger
 *                     is unknown)
 *
 * An object name is looked up among the cell's rows by exact name. A name held
 * by no row, or by more than one row, reads as 'unknown'.
 */

export const T2_READINGS = Object.freeze(['lost', 'kept', 'unanswered']);
export const T2_SCHEMA = 'fate-t2-v1';
export const T3_SCHEMA = 'fate-t3-v1';

export const cellKey = (fileId, compiler, level) => `${fileId}|${compiler}|${level}`;

/** Map cellKey -> rows, from any set of ledger rows. */
export function indexByCell(rows) {
  const m = new Map();
  for (const r of rows) {
    const k = cellKey(r.fileId, r.compiler, r.level);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(r);
  }
  return m;
}

/** The fate of one object name among one cell's rows ('unknown' when 0 or > 1 rows hold it). */
export function fateByName(cellRows, name) {
  const hit = (cellRows || []).filter((r) => r.object != null && r.object === name);
  return hit.length === 1 ? hit[0].fate : 'unknown';
}

/**
 * T2 reading of one cell for the given object names.
 * @returns {{reading: 'lost'|'kept'|'unanswered', fates: Object<string,string>}}
 */
export function t2Reading(cellRows, objectNames) {
  const names = [...new Set((objectNames || []).filter((n) => n != null))].sort();
  const fates = Object.fromEntries(names.map((n) => [n, fateByName(cellRows, n)]));
  const vals = Object.values(fates);
  let reading = 'unanswered';
  if (vals.some((f) => f === 'overwritten-deleted')) reading = 'lost';
  else if (vals.length > 0 && vals.every((f) => f === 'overwritten-kept')) reading = 'kept';
  return { reading, fates };
}

/** T3 reading of one cell for one given object name. */
export function t3Reading(cellRows, objectName) {
  const fate = fateByName(cellRows, objectName);
  return { fate, flagged: fate === 'left', answered: fate !== 'unknown' };
}
