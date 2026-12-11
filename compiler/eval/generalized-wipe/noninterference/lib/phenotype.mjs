/**
 * The phenotype rows of idea 3's knockout step, from the knockout rows. Pure.
 * Moved out of run-noninterference.mjs (writePhenotype) unchanged, so that the
 * scoreboard's post-hoc floor re-reading derives phenotypes with the same code.
 *
 * Per statement, over its knockout cells (-O0, both compilers, both profiles):
 *   wipe               some cell went NONE -> RESIDUE
 *   wipe-from-fragment some cell went FRAGMENT -> RESIDUE (and none NONE -> RESIDUE)
 *   partial            some cell went NONE -> FRAGMENT
 *   no-effect          answered, none of the above
 *   no-answer          no answered cell
 * `wipe` / `wipeExtended` are the strict / strict-or-from-fragment flips after
 * normalisePhenotype (a flipping loop absorbs the statements inside it).
 */
import { SCORED } from './differential.mjs';
import { normalisePhenotype } from './select.mjs';

/**
 * @param {object[]} ko     knockout rows (ni-v1 with stmtId and baseClass)
 * @param {Map<string, object>} plans  id -> knockout plan ({stmts})
 * @returns {object[]} [{id, stmtId, phenotype, cells, wipe, wipeExtended}]
 */
export function phenotypeRows(ko, plans) {
  const byFile = new Map();
  for (const r of ko) { if (!byFile.has(r.id)) byFile.set(r.id, []); byFile.get(r.id).push(r); }
  const out = [];
  for (const [id, rows] of byFile) {
    const plan = plans.get(id);
    const per = new Map();
    for (const r of rows) { if (!per.has(r.stmtId)) per.set(r.stmtId, []); per.get(r.stmtId).push(r); }
    const strictFlips = new Set(), anyFlips = new Set();
    const detail = [];
    for (const [sid, rs] of per) {
      const strict = rs.some((r) => r.baseClass === 'NONE' && r.class === 'RESIDUE');
      const fromFrag = rs.some((r) => r.baseClass === 'FRAGMENT' && r.class === 'RESIDUE');
      const toFrag = rs.some((r) => r.baseClass === 'NONE' && r.class === 'FRAGMENT');
      const answered = rs.filter((r) => SCORED.has(r.class));
      let phenotype;
      if (strict) phenotype = 'wipe';
      else if (fromFrag) phenotype = 'wipe-from-fragment';
      else if (toFrag) phenotype = 'partial';
      else if (answered.length) phenotype = 'no-effect';
      else phenotype = 'no-answer';
      if (strict) strictFlips.add(sid);
      if (strict || fromFrag) anyFlips.add(sid);
      detail.push({ id, stmtId: sid, phenotype, cells: rs.map((r) => `${r.compiler}/${r.profile}:${r.baseClass}->${r.class}`) });
    }
    const keepStrict = normalisePhenotype(plan?.stmts || [], strictFlips);
    const keepAny = normalisePhenotype(plan?.stmts || [], anyFlips);
    for (const d of detail) { d.wipe = keepStrict.has(d.stmtId); d.wipeExtended = keepAny.has(d.stmtId); out.push(d); }
  }
  return out;
}
