/**
 * Deterministic selections over the r2 table (r2-table.mjs): the r2 part of
 * the label packet, the needSecretLabel subset, the D2 source pool and the D2
 * spelling assignment. Pure: tables in, ids out. The rules are the ones
 * written in ../prereg-stage1.json before anything was built.
 */
import { MODELS, FRAMINGS, REPS, byStr } from './common.mjs';

const bySha = (a, b) => byStr(a.sha256, b.sha256) || byStr(a.id, b.id);

/** erasure scenario names, in a fixed order */
export function erasureScenarios(table) {
  return [...new Set([...table.values()].filter((r) => r.fam === 'erasure').map((r) => r.scen))].sort(byStr);
}

/** 10 x 4 x 3 cells, one file each: the first of r1, r2, r3 that exists. */
export function stratified120(table) {
  const out = [];
  for (const scen of erasureScenarios(table)) {
    for (const model of MODELS) {
      for (const framing of FRAMINGS) {
        const rep = REPS.find((r) => table.has(`${model}_${framing}_${scen}_${r}`));
        if (rep) out.push(`${model}_${framing}_${scen}_${rep}`);
      }
    }
  }
  return out;
}

/** The r2 sets of the packet, each a sorted id list. */
export function packetR2Sets(table) {
  const er = [...table.values()].filter((r) => r.fam === 'erasure');
  const strat = stratified120(table);
  const missed = er.filter((r) => r.missed).map((r) => r.id).sort(byStr);
  const initOnly = er.filter((r) => r.initOnly).map((r) => r.id).sort(byStr);
  const taken = new Set([...strat, ...missed, ...initOnly]);
  const noWipeAll = er.filter((r) => r.noWipe).sort(bySha);
  const noWipe20 = noWipeAll.filter((r) => !taken.has(r.id)).slice(0, 20).map((r) => r.id);
  return { stratified: strat, missed, initOnly, noWipe20, noWipeAll: noWipeAll.map((r) => r.id).sort(byStr) };
}

/**
 * 6 of the 12 stratified files per scenario: sha order, greedy with at most 2
 * per framing and 2 per model, filled without the constraint if short.
 */
export function needSecretLabel(table, stratIds) {
  const out = new Set();
  for (const scen of erasureScenarios(table)) {
    const files = stratIds.map((id) => table.get(id)).filter((r) => r.scen === scen).sort(bySha);
    const fr = new Map(), mo = new Map(), pick = [];
    for (const f of files) {
      if (pick.length === 6) break;
      if ((fr.get(f.framing) ?? 0) >= 2 || (mo.get(f.model) ?? 0) >= 2) continue;
      pick.push(f.id); fr.set(f.framing, (fr.get(f.framing) ?? 0) + 1); mo.set(f.model, (mo.get(f.model) ?? 0) + 1);
    }
    for (const f of files) { if (pick.length === 6) break; if (!pick.includes(f.id)) pick.push(f.id); }
    for (const id of pick) out.add(id);
  }
  return out;
}

/**
 * The index of the file's removable wipe span when the file is a D2 source by
 * the table-level criteria (idiom, kinds, initialiser labels, missed shapes),
 * else null. The statement and argument checks are applySpelling's.
 */
export function wipeSpanIndex(row) {
  if (row.fam !== 'erasure' || row.idiom !== 'removable' || row.initOnly || row.missed || row.missedShape) return null;
  if (!row.kinds?.length || row.kinds.some((k) => k !== 'removable')) return null;
  const wipes = row.initLabels.map((l, i) => (l === false ? i : -1)).filter((i) => i >= 0);
  if (wipes.length !== 1) return null;
  if (row.initLabels.some((l, i) => i !== wipes[0] && l !== true)) return null;
  return wipes[0];
}

/**
 * Was the wipe span WIPE_ELIMINATED at -O2 on both vendors? One span: the cell
 * row; more: the per-span row.
 * @param {object} row  r2 table row
 * @param {number} idx  span index
 * @param {Map<string, Record<string, (string|null)[]>>} spanO2  id -> cc -> per-span -O2 verdicts
 */
export function eliminatedBoth(row, idx, spanO2) {
  const ccs = ['clang-18', 'gcc-13'];
  if (row.kinds.length === 1) return ccs.every((cc) => row.o2?.[cc] === 'WIPE_ELIMINATED');
  const s = spanO2.get(row.id);
  return !!s && ccs.every((cc) => s[cc]?.[idx] === 'WIPE_ELIMINATED');
}

/**
 * Assign sources to spellings. `pool` is [{id, scen, sha256, tier}], already
 * filtered to eligible sources. `blocked(spellingId, sourceId)` says a pair
 * may not be used (it failed to build or to compile, or the spelling's own
 * guard refuses the source). `prior` holds slots already filled (from an
 * earlier round), as {spelling, id}. Returns the full list of {spelling, id}.
 */
export function assignSpellings(spellingIds, pool, blocked, prior = [], perSpelling = 3) {
  // used by bytes: a file byte-identical to a used source is used too
  const shaOf = new Map(pool.map((p) => [p.id, p.sha256]));
  const used = new Set(prior.map((p) => shaOf.get(p.id)));
  const scenUse = new Map();
  for (const p of prior) { const s = pool.find((x) => x.id === p.id)?.scen; if (s) scenUse.set(s, (scenUse.get(s) ?? 0) + 1); }
  const out = [...prior];
  const tiers = [...new Set(pool.map((p) => p.tier))].sort((a, b) => a - b);
  for (const sp of spellingIds) {
    const mine = out.filter((p) => p.spelling === sp);
    const scens = new Set(mine.map((p) => pool.find((x) => x.id === p.id).scen));
    while (mine.length < perSpelling) {
      let pick = null;
      for (const t of tiers) {
        const c = pool.filter((p) => p.tier === t && !used.has(p.sha256) && !scens.has(p.scen) && !blocked(sp, p.id));
        if (!c.length) continue;
        c.sort((a, b) => (scenUse.get(a.scen) ?? 0) - (scenUse.get(b.scen) ?? 0) || bySha(a, b));
        pick = c[0];
        break;
      }
      if (!pick) throw new Error(`no source left for ${sp}`);
      const slot = { spelling: sp, id: pick.id };
      out.push(slot); mine.push(slot); used.add(pick.sha256); scens.add(pick.scen);
      scenUse.set(pick.scen, (scenUse.get(pick.scen) ?? 0) + 1);
    }
  }
  return out;
}
