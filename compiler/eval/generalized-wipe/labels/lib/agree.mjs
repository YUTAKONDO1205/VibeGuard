/**
 * L1a agreement and freeze, pure parts (prereg.json labels.L1a).
 *
 * Two labellers mark eraser statements by line range. Agreement is computed on
 * statements, the unit of prereg's "is this statement a wipe": every statement
 * the base enumerator (base/lib/stmts.mjs, stmt-v1) lists in the target
 * function is one unit, labelled 1 by a labeller when one of their line ranges
 * maps to it. A range that maps to no statement (code in a preprocessor branch
 * that is not compiled, so not in the AST) is not a unit; it is compared as a
 * line range and reported on its own.
 *
 * Nothing here reads a file or knows a call by its name.
 */

/**
 * Map a labelled line range to statement ids.
 *   exact       statements whose lines equal the range (the outermost of them)
 *   inside      no exact match: the outermost statements lying inside the range
 *               (a braced block was labelled; blocks are not units)
 *   containing  neither: the smallest statement containing the range
 *   unmapped    none of these (the range is not in the AST)
 */
export function mapEraser(stmts, e) {
  const outermost = (list) => {
    const ids = new Set(list.map((s) => s.id));
    return list.filter((s) => !s.parentId || !ids.has(s.parentId)).map((s) => s.id);
  };
  const exact = stmts.filter((s) => s.beginLine === e.beginLine && s.endLine === e.endLine);
  if (exact.length) return { ids: outermost(exact), how: 'exact' };
  const inside = stmts.filter((s) => s.beginLine >= e.beginLine && s.endLine <= e.endLine);
  if (inside.length) return { ids: outermost(inside), how: 'inside' };
  const containing = stmts
    .filter((s) => s.beginLine <= e.beginLine && s.endLine >= e.endLine)
    .sort((a, b) => (a.endLine - a.beginLine) - (b.endLine - b.beginLine));
  if (containing.length) return { ids: [containing[0].id], how: 'containing' };
  return { ids: [], how: 'unmapped' };
}

/** Per-file 2x2 counts over statement units and the list of disagreeing units. */
export function unitTable(stmts, posA, posB) {
  const t = { a11: 0, a10: 0, a01: 0, a00: 0, disagreements: [] };
  for (const s of stmts) {
    const a = posA.has(s.id), b = posB.has(s.id);
    if (a && b) t.a11++;
    else if (a) { t.a10++; t.disagreements.push({ stmtId: s.id, lines: [s.beginLine, s.endLine], A: 1, B: 0 }); }
    else if (b) { t.a01++; t.disagreements.push({ stmtId: s.id, lines: [s.beginLine, s.endLine], A: 0, B: 1 }); }
    else t.a00++;
  }
  return t;
}

/** Sum 2x2 tables. */
export function addTables(ts) {
  const o = { a11: 0, a10: 0, a01: 0, a00: 0 };
  for (const t of ts) for (const k of Object.keys(o)) o[k] += t[k];
  return o;
}

/** Cohen's kappa of a 2x2 table; null when undefined (no units, or both labellers constant and equal). */
export function cohenKappa({ a11, a10, a01, a00 }) {
  const n = a11 + a10 + a01 + a00;
  if (!n) return null;
  const po = (a11 + a00) / n;
  const pA = (a11 + a10) / n, pB = (a11 + a01) / n;
  const pe = pA * pB + (1 - pA) * (1 - pB);
  if (pe === 1) return null;
  return (po - pe) / (1 - pe);
}

const rangeKey = (e) => `${e.beginLine}-${e.endLine}`;

/**
 * The frozen eraser list of one file.
 * Agreed statement units become erasers with the statement's own lines; agreed
 * unmapped ranges are kept with inactiveBranch=true. Every disagreeing unit and
 * every unmapped range only one labeller gave must have an adjudication
 * {stmtId|range, decision: 1|0, reason}; otherwise the file is returned with
 * `pending` and nothing may be frozen.
 * @param {object[]} stmts      stmt-v1 stmts of the file
 * @param {object} a, b         the labellers' {erasers:[{beginLine,endLine,object}]}
 * @param {object[]} adj        adjudications for this file
 */
export function consensus(stmts, a, b, adj = []) {
  const byId = new Map(stmts.map((s) => [s.id, s]));
  const mapped = { A: new Map(), B: new Map() };
  const unm = { A: new Map(), B: new Map() };
  for (const [role, lab] of [['A', a], ['B', b]]) {
    for (const e of lab.erasers || []) {
      const m = mapEraser(stmts, e);
      if (m.how === 'unmapped') unm[role].set(rangeKey(e), e);
      for (const id of m.ids) if (!mapped[role].has(id)) mapped[role].set(id, e);
    }
  }
  const decided = (k) => adj.find((x) => x.stmtId === k || x.range === k);
  const erasers = [], pending = [], applied = [];
  const ids = new Set([...mapped.A.keys(), ...mapped.B.keys()]);
  for (const id of [...ids].sort()) {
    const inA = mapped.A.has(id), inB = mapped.B.has(id);
    let keep = inA && inB;
    if (inA !== inB) {
      const d = decided(id);
      if (!d) { pending.push({ stmtId: id }); continue; }
      keep = d.decision === 1; applied.push({ stmtId: id, decision: d.decision, reason: d.reason });
    }
    if (keep) {
      const s = byId.get(id), e = mapped.A.get(id) || mapped.B.get(id);
      erasers.push({ beginLine: s.beginLine, endLine: s.endLine, object: e.object, stmtId: id, inactiveBranch: false });
    }
  }
  const rks = new Set([...unm.A.keys(), ...unm.B.keys()]);
  for (const k of [...rks].sort()) {
    const inA = unm.A.has(k), inB = unm.B.has(k);
    let keep = inA && inB;
    if (inA !== inB) {
      const d = decided(k);
      if (!d) { pending.push({ range: k }); continue; }
      keep = d.decision === 1; applied.push({ range: k, decision: d.decision, reason: d.reason });
    }
    if (keep) {
      const e = unm.A.get(k) || unm.B.get(k);
      erasers.push({ beginLine: e.beginLine, endLine: e.endLine, object: e.object, stmtId: null, inactiveBranch: true });
    }
  }
  erasers.sort((x, y) => x.beginLine - y.beginLine || x.endLine - y.endLine);
  return { erasers, pending, applied };
}

/** Normalised set of object names (labellers may give strings; L4 gives {name}). */
export const nameSet = (arr) => [...new Set((arr || []).map((s) => (typeof s === 'string' ? s : s.name).replace(/\s+/g, '')))].sort();
export const sameSet = (x, y) => JSON.stringify(nameSet(x)) === JSON.stringify(nameSet(y));
