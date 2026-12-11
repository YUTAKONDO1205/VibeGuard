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
 *
 * overlayAddedHarness does the same for the rows refused because no harness
 * existed for their function (REVIEW.md §9), with one difference: it may append
 * the profiles the stored reading never ran.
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

export const isRefusedNoHarness = (r) => r.class === 'HARNESS_MISMATCH' && r.reason === 'no-harness-for-fn';

/**
 * Post-hoc (REVIEW.md §9): the cells and plants refused because no harness
 * existed for their function (HARNESS_MISMATCH, no-harness-for-fn), read with a
 * harness written after stage 4 (noninterference `--phase added-harness`,
 * rows/added-harness.jsonl) and laid over the stored rows in memory.
 *
 * A row with `replaces` replaces exactly the stored refused row it names, as in
 * overlayObjectRegions. A row with `replaces: null` is a profile the stored
 * reading never ran (it knew no profiles for a function without a harness): it
 * is appended at the end of its array, after every stored row, so the stored
 * rows keep their positions. An appended row must belong to a file whose refused
 * rows it also replaced, and must not repeat a stored or another appended cell.
 * Every row must carry `harness: 'post-hoc'`. A file is read whole or not at
 * all: when any refused row of a file is replaced, every refused row of it must
 * be (a partial, resumed run would otherwise slip through).
 *
 * @returns {{ni: object, counts: object}}  per kind: refused, replaced, appended,
 *          and the classes of the replaced and of the appended rows
 */
export function overlayAddedHarness(ni, addedRows) {
  const repl = new Map(), adds = new Map();
  for (const h of addedRows || []) {
    if (!FROM.includes(h.from)) throw new Error(`added-harness row ${cellKeyOf(h)}: from must be cells or l3, got ${h.from}`);
    if (h.harness !== 'post-hoc') throw new Error(`added-harness row ${h.from}|${cellKeyOf(h)}: not marked harness: 'post-hoc'`);
    if (typeof h.scenario !== 'string' || !h.scenario) throw new Error(`added-harness row ${h.from}|${cellKeyOf(h)}: no scenario`);
    if (h.replaces !== null && h.replaces !== cellKeyOf(h)) throw new Error(`added-harness row ${h.from}|${h.replaces} names a different cell (${cellKeyOf(h)})`);
    const k = `${h.from}|${cellKeyOf(h)}`;
    if (repl.has(k) || adds.has(k)) throw new Error(`added-harness rows: ${k} twice`);
    (h.replaces === null ? adds : repl).set(k, h);
  }
  const used = new Set();
  const counts = {};
  const out = {};
  for (const from of FROM) {
    const c = { refused: 0, replaced: 0, appended: 0, classes: {}, appendedClasses: {} };
    counts[from] = c;
    const rows = ni[from];
    if (!rows) { out[from] = rows; continue; }
    const stored = new Set(rows.map((r) => `${from}|${cellKeyOf(r)}`));
    const refusedOf = new Map(), replacedOf = new Map();
    const next = rows.map((r) => {
      if (!isRefusedNoHarness(r)) return r;
      c.refused++;
      refusedOf.set(r.id, (refusedOf.get(r.id) || 0) + 1);
      const k = `${from}|${cellKeyOf(r)}`;
      const h = repl.get(k);
      if (!h) return r;
      used.add(k);
      c.replaced++;
      replacedOf.set(r.id, (replacedOf.get(r.id) || 0) + 1);
      c.classes[h.class] = (c.classes[h.class] || 0) + 1;
      return h;
    });
    for (const [id, n] of replacedOf) if (n !== refusedOf.get(id)) throw new Error(`added-harness rows replace ${n} of the ${refusedOf.get(id)} refused ${from} rows of ${id}: a file is read whole or not at all`);
    for (const [k, h] of adds) {
      if (h.from !== from) continue;
      if (stored.has(k)) throw new Error(`added-harness row ${k} appends a cell the stored rows already have`);
      if (!replacedOf.has(h.id)) throw new Error(`added-harness row ${k} appends to a file none of whose refused rows it replaced`);
      used.add(k);
      next.push(h);
      c.appended++;
      c.appendedClasses[h.class] = (c.appendedClasses[h.class] || 0) + 1;
    }
    out[from] = next;
  }
  const stray = [...repl.keys()].filter((k) => !used.has(k));
  if (stray.length) throw new Error(`added-harness rows that replace no refused row: ${stray.slice(0, 3).join(', ')}${stray.length > 3 ? ` (+${stray.length - 3})` : ''}`);
  return { ni: { ...ni, cells: out.cells, l3: out.l3 }, counts };
}

/**
 * A validation file (noninterference `--phase validate-heap` or
 * `--phase validate-added`): held when there is at least one expectation, every
 * expectation passed, and, unless `requireFixedWidth` is false, every row was
 * read with the fixed-width log (the heap phases need it; the added harness
 * logs a stack buffer, whose address width does not vary).
 */
export function validationHeld(rows, { requireFixedWidth = true } = {}) {
  const all = rows || [];
  const expect = all.filter((r) => r.expect !== null && r.expect !== undefined);
  const failed = expect.filter((r) => r.pass !== true);
  const notFixed = all.filter((r) => r.logFormat !== 'fixed-width');
  return {
    rows: all.length, expectations: expect.length, failed: failed.length, notFixedWidth: notFixed.length,
    held: expect.length > 0 && failed.length === 0 && (!requireFixedWidth || notFixed.length === 0),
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
