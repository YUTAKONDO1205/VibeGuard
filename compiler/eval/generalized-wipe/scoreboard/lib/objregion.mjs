/**
 * Post-hoc (written after stage 4; REVIEW.md §8): the noninterference cells and
 * plants the stack window refused because their object lies outside it
 * (UNOBSERVED_REGION, object-outside-window: the heap-key files), read again
 * where the object lies (noninterference `--phase heap`, rows/heap.jsonl) and
 * laid over the stored rows in memory. Never a verdict: the pre-registered
 * reading refused these cells and the pre-registered adoption stands. Pure.
 *
 * A heap row replaces exactly the stored row it names (`replaces`, the lane's
 * cell key, and `from`, cells or l3). Every heap row must replace a refused
 * row, and must have been read with the fixed-width log (the harness setting
 * the heap validation found necessary); otherwise the overlay throws. A
 * refused row with no heap row stays refused. Knockout rows are not touched:
 * the refused files were never knocked out, so their T1 phenotype stays
 * unmeasured.
 */
import { t3Units, idea3T3Reader, readUnits } from './t3.mjs';
import { clusterMap, plantsOf } from './labels.mjs';

export const isRefusedOutside = (r) => r.class === 'UNOBSERVED_REGION' && r.reason === 'object-outside-window';
/** The noninterference lane's cell key (run-noninterference.mjs cellKeyOf). */
export const cellKeyOf = (r) => [r.id, r.variant, r.arm, r.compiler, r.level, r.profile, r.stop || 'return'].join('|');
const FROM = Object.freeze(['cells', 'l3']);

/**
 * @param {{cells, knockout, phenotype, l3}} ni  as the scoreboard loads them
 * @param {object[]} heapRows  rows/heap.jsonl
 * @returns {{ni: object, counts: object}}  counts per kind: refused, replaced, and
 *          the replaced rows' classes
 */
export function overlayObjectRegions(ni, heapRows) {
  const ix = new Map();
  for (const h of heapRows || []) {
    if (!FROM.includes(h.from)) throw new Error(`heap row ${h.replaces}: from must be cells or l3, got ${h.from}`);
    if (h.logFormat !== 'fixed-width') throw new Error(`heap row ${h.from}|${h.replaces}: not read with the fixed-width log`);
    const k = `${h.from}|${h.replaces}`;
    if (ix.has(k)) throw new Error(`heap rows: ${k} twice`);
    ix.set(k, h);
  }
  const used = new Set();
  const counts = {};
  const over = (rows, from) => {
    const c = { refused: 0, replaced: 0, classes: {} };
    counts[from] = c;
    if (!rows) return rows;
    return rows.map((r) => {
      if (!isRefusedOutside(r)) return r;
      c.refused++;
      const k = `${from}|${cellKeyOf(r)}`;
      const h = ix.get(k);
      if (!h) return r;
      if (cellKeyOf(h) !== cellKeyOf(r) || h.scenario !== r.scenario) throw new Error(`heap row ${k} names a different cell (${cellKeyOf(h)} ${h.scenario})`);
      used.add(k);
      c.replaced++;
      c.classes[h.class] = (c.classes[h.class] || 0) + 1;
      return h;
    });
  };
  const cells = over(ni.cells, 'cells');
  const l3 = over(ni.l3, 'l3');
  const stray = [...ix.keys()].filter((k) => !used.has(k));
  if (stray.length) throw new Error(`heap rows that replace no refused row: ${stray.slice(0, 3).join(', ')}${stray.length > 3 ? ` (+${stray.length - 3})` : ''}`);
  return { ni: { ...ni, cells, l3 }, counts };
}

/**
 * The heap validation (noninterference `--phase validate-heap`): held when there
 * is at least one expectation, every expectation passed, and every row was read
 * with the fixed-width log.
 */
export function validationHeld(rows) {
  const all = rows || [];
  const expect = all.filter((r) => r.expect !== null && r.expect !== undefined);
  const failed = expect.filter((r) => r.pass !== true);
  const notFixed = all.filter((r) => r.logFormat !== 'fixed-width');
  return {
    rows: all.length, expectations: expect.length, failed: failed.length, notFixedWidth: notFixed.length,
    held: expect.length > 0 && failed.length === 0 && notFixed.length === 0,
  };
}

/**
 * idea 3's T3 units, counted: how many plants and originals it answered and
 * flagged, and the units it left unanswered with the -O0 classes behind them.
 */
export function idea3T3Summary(inp) {
  if (!inp.plantsTruth || !inp.niL3 || !inp.niCells) return null;
  const units = readUnits(t3Units(plantsOf(inp.plantsTruth), clusterMap(inp.manifest)), idea3T3Reader(inp.niL3, inp.niCells));
  const o0 = new Map();
  for (const r of [...inp.niL3, ...inp.niCells]) {
    if (r.level !== '-O0' || !(r.variant === 'w' || r.variant === undefined) || !(r.arm === 'stock' || r.arm === undefined)) continue;
    if (!o0.has(r.id)) o0.set(r.id, new Set());
    o0.get(r.id).add(`${r.class}${r.reason ? `:${r.reason}` : ''}`);
  }
  const count = (kind) => {
    const us = units.filter((u) => u.kind === kind);
    return { n: us.length, answered: us.filter((u) => u.answered).length, flagged: us.filter((u) => u.answered && u.flagged).length };
  };
  return {
    plants: count('plant'),
    originals: count('original'),
    unanswered: units.filter((u) => !u.answered).map((u) => ({ id: u.id, kind: u.kind, reason: u.reason, cellsAtO0: [...(o0.get(u.id) || [])].sort() }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  };
}
