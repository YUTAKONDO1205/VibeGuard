/**
 * T1 (statement level) on L1a. Pure.
 *
 * Unit = an active L1a eraser of a labelled file. A method proposes candidate
 * statements (or spans) per file; a candidate matches an eraser when their byte
 * ranges nest (equal, contains, inside: decision D1, the knockout lane's
 * judgement). An eraser is found when some candidate of its file matches it;
 * found implies answered. Otherwise it is answered or not by the method's own
 * rule (decision D2). recall = found / answered erasers; precision = matching
 * candidates / candidates (a candidate that nests only with an inactive-branch
 * eraser is left out: D21). D2 recall (held-out): per D2 file, the erasers whose
 * lines meet plantedTruth's; found when all are found (D6).
 */
import { rangeOfId, nests, unitsFromRows, COMPILERS, fsCandidateStmts, restrictUnits, idea1Candidates } from '../../fate-ledger/lib/c1.mjs';
import { fsFileProblem } from '../../fate-ledger/lib/fate.mjs';
import { linesMeet } from './labels.mjs';

export { rangeOfId, nests, unitsFromRows };

const safeRange = (stmtId) => { try { return stmtId ? rangeOfId(stmtId) : null; } catch { return null; } };
const push = (m, k, v) => { if (!m.has(k)) m.set(k, []); m.get(k).push(v); };

/**
 * Score one method.
 * @param {object} p
 * @param {object[]} p.labels      L1a (labels.mjs shape)
 * @param {Map} p.clusterOf        id -> cluster
 * @param {Map<string, {range: number[]|null}[]>} p.cands   per labelled file
 * @param {(id: string, e: object) => boolean} p.answered    the method's rule for an eraser it did not find
 * @returns {{erasers: object[], precisionUnits: object[], nonWipe: number, candidates: number}}
 */
export function scoreMethod({ labels, clusterOf, cands, answered }) {
  const erasers = [];
  const precisionUnits = [];
  let nonWipe = 0, candidates = 0;
  for (const l of labels) {
    const cluster = clusterOf.get(l.id) ?? `file:${l.id}`;
    const cr = (cands.get(l.id) || []).map((c) => c.range);
    const er = l.erasers.map((e) => safeRange(e.stmtId));
    const inactive = (l.inactiveErasers || []).map((e) => safeRange(e.stmtId)).filter(Boolean);
    l.erasers.forEach((e, i) => {
      const r = er[i];
      const found = !!r && cr.some((c) => c && nests(c, r));
      erasers.push({ key: `${l.id}|${e.stmtId || `#${i}`}`, id: l.id, cluster, found, answered: found || !!answered(l.id, e), eraser: e });
    });
    let match = 0, count = 0;
    for (const c of cr) {
      const isWipe = !!c && er.some((r) => r && nests(c, r));
      if (!isWipe && c && inactive.some((r) => nests(c, r))) continue;
      count++;
      if (isWipe) match++;
    }
    precisionUnits.push({ id: l.id, cluster, num: match, den: count });
    nonWipe += count - match;
    candidates += count;
  }
  return { erasers, precisionUnits, nonWipe, candidates };
}

/** D2 recall units (D6). */
export function d2Units({ erasers, labels, manifestById }) {
  const units = [];
  const noLabel = [];
  const byFile = new Map();
  for (const e of erasers) push(byFile, e.id, e);
  for (const l of labels) {
    if (l.origin !== 'd2') continue;
    const row = manifestById.get(l.id);
    const pt = row && row.plantedTruth;
    const es = (byFile.get(l.id) || []).filter((e) => pt && linesMeet(e.eraser.beginLine, e.eraser.endLine, pt.beginLine, pt.endLine));
    if (!es.length) { noLabel.push(l.id); continue; }
    const miss = es.some((e) => e.answered && !e.found);
    const all = es.every((e) => e.found);
    const cluster = es[0].cluster;
    const spelling = pt.spelling ?? null;
    if (miss) units.push({ id: l.id, cluster, answered: true, found: false, spelling });
    else if (all) units.push({ id: l.id, cluster, answered: true, found: true, spelling });
    else units.push({ id: l.id, cluster, answered: false, found: false, spelling });
  }
  return { units, noLabel: noLabel.sort() };
}

// ---- candidate builders, one per method ---------------------------------------

const onlyLabelled = (labels) => new Set(labels.map((l) => l.id));

/** idea 1: NULLIFIED at -O2 on >= 1 vendor and filter F (knockout README headline; D3). */
export function idea1Method(koRows, labels, keep = null) {
  const units = unitsFromRows(koRows || []);
  const lab = onlyLabelled(labels);
  const cands = new Map();
  for (const c of idea1Candidates(units, keep)) if (lab.has(c.id)) push(cands, c.id, { range: safeRange(c.stmtId), stmtId: c.stmtId });
  const answered = (id, e) => {
    const u = e.stmtId ? units.get(`${id}|${e.stmtId}`) : null;
    return !!u && COMPILERS.some((cc) => u.class[cc] && u.class[cc] !== 'UNABLATABLE');
  };
  return { cands, answered, units };
}

/** idea 2: final-store -O2 candidate statements (value-filtered or not) plus unmapped rows (D4). */
export function idea2Method(fsFiles, labels, { valueFilter }) {
  const cands = new Map();
  const fnOf = new Map(labels.map((l) => [l.id, l.fn]));
  for (const l of labels) {
    const f = fsFiles.get(l.id);
    if (!f) continue;
    const c = fsCandidateStmts(f, { valueFilter });
    const list = c.stmtIds.map((s) => ({ range: safeRange(s), stmtId: s })).concat(c.unmapped.map((u) => ({ range: null, unmapped: u })));
    if (list.length) cands.set(l.id, list);
  }
  const answered = (id) => fsFileProblem(fsFiles.get(id), fnOf.get(id)) === null;
  return { cands, answered };
}

/** idea 3: phenotype statements with wipe:true (D5); unanswered = not tried or no-answer. */
export function idea3Method(phenotype, labels) {
  const lab = onlyLabelled(labels);
  const cands = new Map();
  const tried = new Map();
  for (const p of phenotype || []) {
    tried.set(`${p.id}|${p.stmtId}`, p.phenotype);
    if (p.wipe === true && lab.has(p.id)) push(cands, p.id, { range: safeRange(p.stmtId), stmtId: p.stmtId });
  }
  const answered = (id, e) => {
    const ph = e.stmtId ? tried.get(`${id}|${e.stmtId}`) : undefined;
    return ph !== undefined && ph !== 'no-answer';
  };
  return { cands, answered };
}

/** C1: idea 1 restricted to final-store's statements (value filter, exact: the pre-registered reading). */
export function c1Method(koRows, fsFiles, labels, { valueFilter = true, mode = 'exact' } = {}) {
  const units = unitsFromRows(koRows || []);
  const stmtsByFile = new Map();
  for (const [id, f] of fsFiles) stmtsByFile.set(id, fsCandidateStmts(f, { valueFilter }).stmtIds);
  const keep = restrictUnits(units, stmtsByFile, mode);
  return idea1Method(koRows, labels, keep);
}

/** Baseline spans (`union` or the hook's), matched by their own byte range. */
export function baselineSpanMethod(t1Files, labels, which) {
  const byId = new Map((t1Files || []).map((f) => [f.id, f]));
  const cands = new Map();
  for (const l of labels) {
    const f = byId.get(l.id);
    if (!f) continue;
    const spans = which === 'union' ? (f.union || []) : ((f.hook && f.hook.spans) || []);
    if (spans.length) cands.set(l.id, spans.map((s) => ({ range: Number.isFinite(s.begin) && Number.isFinite(s.end) ? [s.begin, s.end] : null })));
  }
  const answered = which === 'union'
    ? (id) => byId.has(id)
    : (id) => { const f = byId.get(id); return !!(f && f.hook && f.hook.how === 'detected'); };
  return { cands, answered };
}
