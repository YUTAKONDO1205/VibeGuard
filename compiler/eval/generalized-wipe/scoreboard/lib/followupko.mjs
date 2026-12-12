/**
 * Post-hoc (written after stage 4; REVIEW.md §12): idea 3's knockout step for
 * the held-out originals it never reached (noninterference
 * `--phase followup-knockout`, heldout/followup-knockout/), laid over the §9
 * configuration in memory. Pure.
 *
 * The follow-up rows are appended to the knockout rows and their plans to the
 * plans; pinfloor.mjs reclassNi then re-derives every phenotype from the rows
 * (lib/phenotype.mjs, the lane's code), so the follow-up phenotypes are the
 * lane's rule applied to the follow-up rows and nothing else.
 *
 * Refused: a follow-up file that already has stored knockout rows or a stored
 * plan (the follow-up is for the files step 4 never reached); a row without its
 * reading (`objectRegions` with the fixed-width log, or `addedHarness` with
 * `harness: 'post-hoc'`); a row whose statement is not in its file's plan; a
 * row twice.
 */
import { cellKeyOf } from './objregion.mjs';
import { idea3Method, rangeOfId, nests } from './t1.mjs';

/**
 * @param {object} ni        noninterference rows ({cells, knockout, phenotype, l3}), after the §8/§9 overlays
 * @param {Map} plans        id -> stored knockout plan
 * @param {object[]} koRows  follow-up knockout rows
 * @param {object[]} koPlans follow-up plans
 * @returns {{ni: object, plans: Map, counts: object}}
 */
export function overlayFollowupKnockout(ni, plans, koRows, koPlans) {
  const storedIds = new Set((ni.knockout || []).map((r) => r.id));
  const fPlans = new Map();
  for (const p of koPlans || []) {
    if (fPlans.has(p.id)) throw new Error(`follow-up plan ${p.id} twice`);
    if (plans.has(p.id) || storedIds.has(p.id)) throw new Error(`follow-up plan ${p.id}: step 4 already has this file`);
    fPlans.set(p.id, p);
  }
  const seen = new Set();
  for (const r of koRows || []) {
    const k = cellKeyOf(r);
    if (seen.has(k)) throw new Error(`follow-up knockout row ${k} twice`);
    seen.add(k);
    if (r.reading === 'objectRegions') { if (r.logFormat !== 'fixed-width') throw new Error(`follow-up row ${k}: object regions without the fixed-width log`); }
    else if (r.reading === 'addedHarness') { if (r.harness !== 'post-hoc') throw new Error(`follow-up row ${k}: added harness not marked post-hoc`); }
    else throw new Error(`follow-up row ${k}: unknown reading ${r.reading}`);
    const p = fPlans.get(r.id);
    if (!p) throw new Error(`follow-up row ${k}: no follow-up plan for ${r.id}`);
    if (!p.stmtIds.includes(r.stmtId)) throw new Error(`follow-up row ${k}: statement ${r.stmtId} not in the plan`);
    if (r.level !== '-O0' || r.arm !== 'stock') throw new Error(`follow-up row ${k}: not a -O0 stock knockout cell`);
  }
  const files = [...fPlans.keys()].sort();
  return {
    ni: { ...ni, knockout: [...(ni.knockout || []), ...(koRows || [])] },
    plans: new Map([...plans, ...fPlans]),
    counts: { files: files.length, rows: (koRows || []).length, ids: files },
  };
}

/**
 * Per original: idea 3's phenotypes, and its T1 reading of each active L1a
 * eraser of the file before and after (found / missed / unanswered), with the
 * scoreboard's own matching (t1.mjs: idea3Method's candidates and rule; byte
 * ranges nest).
 */
export function originalsReadout(ids, l1aLabels, phenBefore, phenAfter) {
  const labels = (l1aLabels || []).filter((l) => ids.includes(l.id));
  const read = (phen) => {
    const m = idea3Method(phen, labels);
    const out = new Map();
    for (const l of labels) {
      const cr = (m.cands.get(l.id) || []).map((c) => c.range);
      out.set(l.id, l.erasers.map((e) => {
        let r = null; try { r = e.stmtId ? rangeOfId(e.stmtId) : null; } catch { r = null; }
        const found = !!r && cr.some((c) => c && nests(c, r));
        return found ? 'found' : m.answered(l.id, e) ? 'missed' : 'unanswered';
      }));
    }
    return out;
  };
  const before = read(phenBefore), after = read(phenAfter);
  return ids.map((id) => {
    const l = labels.find((x) => x.id === id);
    const ph = (phenAfter || []).filter((p) => p.id === id);
    const by = {};
    for (const p of ph) by[p.phenotype] = (by[p.phenotype] || 0) + 1;
    return {
      id,
      statements: ph.length,
      byPhenotype: by,
      wipeStatements: ph.filter((p) => p.wipe).map((p) => ({ stmtId: p.stmtId, cells: p.cells })),
      l1a: l ? l.erasers.map((e, i) => ({ stmtId: e.stmtId, object: e.object ?? null, beginLine: e.beginLine ?? null, before: before.get(id)[i], after: after.get(id)[i] })) : null,
      note: l ? null : 'no L1a label for this file',
    };
  });
}
