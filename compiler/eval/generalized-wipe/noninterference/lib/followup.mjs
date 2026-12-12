/**
 * Post-hoc (written after stage 4; REVIEW.md §12): the knockout step (step 4)
 * for the held-out originals it never reached. Pure.
 *
 * Step 4 knocks a file out at -O0 when its stored -O0 cells read NONE or
 * FRAGMENT. The heap-key originals' -O0 cells were refused as
 * UNOBSERVED_REGION (object-outside-window) and the load_pair original's as
 * HARNESS_MISMATCH (no-harness-for-fn), so step 4 skipped them. After stage 4
 * those cells were read again: the heap-key ones with the object regions
 * (`--phase heap`, rows/heap.jsonl) and the load_pair one with an added harness
 * (`--phase added-harness`, rows/added-harness.jsonl). The bases here are those
 * re-read -O0 cells, with step 4's own rule: the as-written stock cells that
 * read NONE or FRAGMENT, per compiler and profile.
 *
 * Each base carries the reading its cells were made with, and the knockout
 * cells of that file are made with the same one:
 *   objectRegions  fixed-width log, object regions read (as --phase heap)
 *   addedHarness   the post-hoc scenario's harness, the standard reading (as --phase added-harness)
 */

export const READINGS = Object.freeze(['objectRegions', 'addedHarness']);
const BASE_CLASSES = new Set(['NONE', 'FRAGMENT']);
const isBaseCell = (r) => r.from === 'cells' && r.variant === 'w' && r.arm === 'stock' && r.level === '-O0' && (r.stop || 'return') === 'return';

/**
 * A validation file held: at least one expectation, every expectation passed
 * and, unless `requireFixedWidth` is false, every row read with the
 * fixed-width log. The same predicate as the scoreboard's validationHeld
 * (scoreboard/lib/objregion.mjs), which gates the overlays of these rows.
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
 * The follow-up bases.
 * @param {object} p
 * @param {object[]} p.heapRows     rows/heap.jsonl
 * @param {object[]} p.addedRows    rows/added-harness.jsonl
 * @param {Set<string>} p.knockedOut ids step 4 already knocked out (rows/knockout.jsonl)
 * @returns {{bases: object[], skipped: object[]}}  bases: [{id, scenario, reading, profiles:
 *   [{compiler, profile, baseClass, base}]}] sorted by id; skipped: re-read files with no
 *   NONE/FRAGMENT -O0 cell, with their -O0 classes
 */
export function followupBases({ heapRows, addedRows, knockedOut = new Set() }) {
  const files = new Map();
  const add = (r, reading) => {
    if (reading === 'objectRegions' && r.logFormat !== 'fixed-width') throw new Error(`heap row ${r.id} ${r.compiler} ${r.profile}: not read with the fixed-width log`);
    if (reading === 'addedHarness' && r.harness !== 'post-hoc') throw new Error(`added-harness row ${r.id} ${r.compiler} ${r.profile}: not marked harness: 'post-hoc'`);
    if (!files.has(r.id)) files.set(r.id, { id: r.id, scenario: r.scenario, reading, cells: [] });
    const f = files.get(r.id);
    if (f.reading !== reading) throw new Error(`${r.id}: re-read both with the object regions and with an added harness`);
    if (f.scenario !== r.scenario) throw new Error(`${r.id}: re-read under two scenarios (${f.scenario}, ${r.scenario})`);
    const k = `${r.compiler}|${r.profile}`;
    if (f.cells.some((c) => c.k === k)) throw new Error(`${r.id}: two -O0 base cells for ${r.compiler} ${r.profile}`);
    f.cells.push({ k, compiler: r.compiler, profile: r.profile, cls: r.class, base: [r.id, r.variant, r.arm, r.compiler, r.level, r.profile, r.stop || 'return'].join('|') });
  };
  for (const r of heapRows || []) if (isBaseCell(r)) add(r, 'objectRegions');
  for (const r of addedRows || []) if (isBaseCell(r)) add(r, 'addedHarness');
  const bases = [];
  const skipped = [];
  for (const f of [...files.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    if (knockedOut.has(f.id)) throw new Error(`${f.id}: step 4 already knocked it out; the follow-up is for the files it never reached`);
    const profiles = f.cells.filter((c) => BASE_CLASSES.has(c.cls))
      .sort((a, b) => (a.k < b.k ? -1 : 1))
      .map((c) => ({ compiler: c.compiler, profile: c.profile, baseClass: c.cls, base: c.base }));
    if (profiles.length) bases.push({ id: f.id, scenario: f.scenario, reading: f.reading, profiles });
    else skipped.push({ id: f.id, scenario: f.scenario, reading: f.reading, classesAtO0: f.cells.map((c) => `${c.compiler}/${c.profile}:${c.cls}`).sort() });
  }
  return { bases, skipped };
}

/** Per file, the phenotypes of its statements, counted (for the log and the review). */
export function phenotypeSummary(phen) {
  const out = {};
  for (const p of phen || []) {
    const f = out[p.id] || (out[p.id] = { statements: 0, wipe: 0, wipeExtended: 0, byPhenotype: {} });
    f.statements++;
    if (p.wipe) f.wipe++;
    if (p.wipeExtended) f.wipeExtended++;
    f.byPhenotype[p.phenotype] = (f.byPhenotype[p.phenotype] || 0) + 1;
  }
  return out;
}
