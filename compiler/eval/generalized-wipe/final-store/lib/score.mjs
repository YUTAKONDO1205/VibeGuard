/**
 * Scoring of candidate rows against the frozen L1a labels (T1) and against the
 * L4 secret objects on L3 plants (T3). Pure.
 *
 * Unit. A candidate is compared at the statement level (base stmt-v1), the unit
 * L1a labels: an L1a eraser (a statement id) is hit when a candidate row lies
 * in it (the row's statement is the eraser or a descendant of it). A candidate
 * UNIT is a distinct statement of the file; a row that maps to no statement is
 * a unit of its own. An extra candidate is a unit that lies in no eraser.
 */
import { ancestry } from './rows.mjs';

/** The candidate units of one file: [{key, stmtId, chain: Set, rows}] */
export function unitsOf(rows, stmtRec) {
  const by = new Map();
  for (const r of rows) {
    const key = r.stmtId ? `s:${r.stmtId}` : `r:${r.objectIdx}:${r.line}:${r.accesses.join('.')}`;
    if (!by.has(key)) {
      const chain = new Set();
      if (r.stmtId) for (const id of ancestry(stmtRec, r.stmtId)) chain.add(id);
      for (const alt of r.stmtAlt || []) for (const id of ancestry(stmtRec, alt)) chain.add(id);
      by.set(key, { key, stmtId: r.stmtId, chain, rows: [] });
    }
    by.get(key).rows.push(r);
  }
  return [...by.values()];
}

/** Is an eraser object a local aggregate (the objects this lane enumerates)? */
export function eraserInScope(stmtRec, objectName) {
  const objs = (stmtRec && stmtRec.objects) || [];
  return objs.some((o) => o.name === objectName && o.role === 'local' && o.aggregate === true);
}

/**
 * T1 for one labelled file.
 * @param {{id, erasers: {stmtId, object}[]}} label
 * @param {object[]} rows      candidate rows of the file
 * @param {object} stmtRec     stmt-v1 record
 */
export function t1File(label, rows, stmtRec) {
  const units = unitsOf(rows, stmtRec);
  const erasers = label.erasers.map((e) => {
    const hitUnits = units.filter((u) => u.chain.has(e.stmtId));
    return { stmtId: e.stmtId, object: e.object, inScope: eraserInScope(stmtRec, e.object), hit: hitUnits.length > 0 };
  });
  const eraserIds = new Set(label.erasers.map((e) => e.stmtId));
  const extra = units.filter((u) => ![...eraserIds].some((id) => u.chain.has(id)));
  return {
    id: label.id,
    erasers,
    units: units.length,
    extras: extra.length,
    extraUnits: extra.map((u) => ({ stmtId: u.stmtId, objects: [...new Set(u.rows.map((r) => r.object))], rules: [...new Set(u.rows.map((r) => r.rule))], kinds: [...new Set(u.rows.map((r) => r.kind))] })),
  };
}

const frac = (n, d) => ({ n, d, value: d ? n / d : null });

/** Totals over many t1File results. */
export function t1Totals(results) {
  let er = 0, hit = 0, inS = 0, hitIn = 0, extras = 0, units = 0;
  for (const r of results) {
    for (const e of r.erasers) { er++; if (e.hit) hit++; if (e.inScope) { inS++; if (e.hit) hitIn++; } }
    extras += r.extras;
    units += r.units;
  }
  return {
    files: results.length,
    erasers: er,
    recall: frac(hit, er),
    recallInScope: frac(hitIn, inS),
    erasersOutOfScope: er - inS,
    candidateUnits: units,
    extras,
    extrasPerFile: frac(extras, results.length),
  };
}

/** Candidates among given statement ids (e.g. the initialiser statements of a file). */
export function candidatesAmong(rows, stmtRec, ids) {
  const want = new Set(ids);
  return unitsOf(rows, stmtRec).filter((u) => [...want].some((id) => u.chain.has(id))).map((u) => u.stmtId);
}

/**
 * T3 for one file: is the secret object left (no final overwrite)?
 * @param {object[]} rows          candidate rows (already filtered as the caller decides)
 * @param {string[]} secretNames   L4 secret object names
 * @param {object} rec             the joined facts record (to tell "no such aggregate")
 * @returns {'left'|'overwritten'|'not-an-aggregate'}
 */
export function t3Verdict(rows, secretNames, rec, fn) {
  const f = (rec.functions || []).find((x) => x.name === fn);
  const names = new Set(secretNames);
  const objs = f ? f.objects.filter((o) => names.has(o.name)) : [];
  if (objs.length === 0) return 'not-an-aggregate';
  const idx = new Set(objs.map((o) => o.idx));
  return rows.some((r) => r.fn === fn && idx.has(r.objectIdx)) ? 'overwritten' : 'left';
}

export function t3Totals(plants, originals) {
  const count = (xs, v) => xs.filter((x) => x.verdict === v).length;
  const scoredP = plants.filter((x) => x.verdict !== 'not-an-aggregate');
  const scoredO = originals.filter((x) => x.verdict !== 'not-an-aggregate');
  return {
    plants: plants.length,
    plantRecall: frac(count(scoredP, 'left'), plants.length),
    plantNotAnAggregate: count(plants, 'not-an-aggregate'),
    originals: originals.length,
    falseAlarms: frac(count(scoredO, 'left'), originals.length),
    originalNotAnAggregate: count(originals, 'not-an-aggregate'),
  };
}
