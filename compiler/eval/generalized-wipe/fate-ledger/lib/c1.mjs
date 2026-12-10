/**
 * C1 of prereg.json combinations.measured: idea 2 candidates -> idea 1 knockout
 * (T1; cost only). Pure. No compile: the knockout rows idea 1 already wrote are
 * re-read, restricted to the statements final-store proposes.
 *
 * Statement identity is the base stmt-v1 id "<begin>-<end>[~k]" (byte range).
 * final-store maps each candidate row to the deepest statement holding it
 * (`stmtId`, plus `stmtAlt` when several statements tie); a row that maps to no
 * statement (in a return, a declaration, an asm) has nothing to knock out.
 *
 * Restriction modes:
 *   exact      the knockout statements whose id is a final-store candidate's
 *              statement (the pre-registered reading: "the statements final-store
 *              proposes")
 *   enclosing  also every statement that encloses one (its range contains the
 *              candidate's): what final-store's own T1 scoring credits ("the row
 *              lies in the eraser"), reported beside
 *
 * Idea 1's T1 rule is the knockout lane's (knockout/README.md, lib/report.mjs):
 * a candidate is a statement NULLIFIED at -O2 on at least one vendor whose
 * filter F holds; it is a wipe when its range equals, contains or lies inside
 * an eraser's statement range. An eraser is found when some candidate of its
 * file nests with it.
 *
 * Compiles. Idea 1: every knockout cell its rows record as compiled (cache hits
 * counted as compiles: the cost is the work), plus the as-written cells, one per
 * (compiler, level) of each file with a compiled knockout cell. C1: the same
 * cells of the restricted statements only, plus the as-written cells of the
 * files that have one. final-store's own plugin compiles (2 per analysed file)
 * are reported beside, as the cost of the prefilter.
 */
import { unitsFromRows, rangeOfId, nests, COMPILERS } from '../../knockout/lib/report.mjs';

export { unitsFromRows, rangeOfId, nests, COMPILERS };

/** Reasons of a ko-v1 row under which no knockout cell was compiled. */
export const NOT_COMPILED = Object.freeze(['file-refused-by-clang', 'enumeration-failed', 'knockout-refused']);
export const koCellCompiled = (r) => !!r.stmtId && !(r.reason && (NOT_COMPILED.includes(r.reason) || String(r.reason).startsWith('not-ablatable')));

const unitKey = (id, stmtId) => `${id}|${stmtId}`;

/**
 * final-store's candidate statements of one file.
 * @returns {{stmtIds: string[], unmapped: string[]}} unmapped = unit keys of rows with no statement
 */
export function fsCandidateStmts(fsFile, { valueFilter = true } = {}) {
  const ids = new Set();
  const unmapped = new Set();
  if (!fsFile || fsFile.ok !== true || !Array.isArray(fsFile.rows)) return { stmtIds: [], unmapped: [] };
  for (const r of fsFile.rows) {
    if (valueFilter && r.valueConst !== true) continue;
    if (r.stmtId) { ids.add(r.stmtId); for (const a of r.stmtAlt || []) ids.add(a); }
    else unmapped.add(`r:${r.objectIdx}:${r.line}:${(r.accesses || []).join('.')}`);
  }
  return { stmtIds: [...ids].sort(), unmapped: [...unmapped].sort() };
}

const contains = ([b, e], [B, E]) => b <= B && E <= e;

/**
 * The knockout units (unitsFromRows) a mode keeps for each file.
 * @param {Map} units           key id|stmtId -> unit
 * @param {Map} fsStmtsByFile   id -> string[] of final-store statement ids
 * @param {'exact'|'enclosing'} mode
 * @returns {Set<string>} unit keys
 */
export function restrictUnits(units, fsStmtsByFile, mode = 'exact') {
  const keep = new Set();
  const ranges = new Map();
  for (const [id, list] of fsStmtsByFile) ranges.set(id, list.map((s) => ({ s, r: rangeOfId(s) })));
  for (const [k, u] of units) {
    const fsList = ranges.get(u.id);
    if (!fsList || fsList.length === 0) continue;
    if (fsList.some((x) => x.s === u.stmtId)) { keep.add(k); continue; }
    if (mode === 'enclosing') {
      const r = rangeOfId(u.stmtId);
      if (fsList.some((x) => contains(r, x.r))) keep.add(k);
    }
  }
  return keep;
}

/** Idea 1's T1 candidates (NULLIFIED at -O2 on at least one vendor, and F), optionally within `keep`. */
export function idea1Candidates(units, keep = null) {
  const out = [];
  for (const [k, u] of units) {
    if (keep && !keep.has(k)) continue;
    if (u.filterF !== true) continue;
    if (!COMPILERS.some((cc) => u.class[cc] === 'NULLIFIED')) continue;
    out.push({ id: u.id, stmtId: u.stmtId });
  }
  return out;
}

const frac = (n, d) => ({ n, d, value: d ? n / d : null });

/**
 * T1 of a candidate list against labels.
 * @param {{id, stmtId}[]} candidates
 * @param {{id, erasers: {stmtId: string|null}[]}[]} labels   only active erasers
 */
export function t1Score(candidates, labels) {
  const byFile = new Map();
  for (const c of candidates) { if (!byFile.has(c.id)) byFile.set(c.id, []); byFile.get(c.id).push(rangeOfId(c.stmtId)); }
  let erasers = 0, found = 0, noStmt = 0, cand = 0, wipe = 0;
  for (const l of labels) {
    const cr = byFile.get(l.id) || [];
    const er = l.erasers.filter((e) => e.stmtId).map((e) => rangeOfId(e.stmtId));
    noStmt += l.erasers.filter((e) => !e.stmtId).length;
    erasers += l.erasers.length;
    found += er.filter((x) => cr.some((c) => nests(c, x))).length;
    cand += cr.length;
    wipe += cr.filter((c) => er.some((x) => nests(c, x))).length;
  }
  return { files: labels.length, erasers, erasersWithoutStatement: noStmt, recall: frac(found, erasers), candidates: cand, wipeCandidates: wipe, nonWipe: cand - wipe, precision: frac(wipe, cand) };
}

/**
 * Compiles implied by a set of knockout units (null = all units).
 * @param {object[]} koRows   ko-v1 rows
 * @param {Set<string>|null} keep   unit keys
 */
export function compileCount(koRows, keep = null) {
  let koCells = 0;
  const wByFile = new Map();
  for (const r of koRows) {
    if (!koCellCompiled(r)) continue;
    if (keep && !keep.has(unitKey(r.id, r.stmtId))) continue;
    koCells++;
    if (!wByFile.has(r.id)) wByFile.set(r.id, new Set());
    wByFile.get(r.id).add(`${r.compiler}|${r.level}`);
  }
  let wCells = 0;
  for (const s of wByFile.values()) wCells += s.size;
  const units = new Set(koRows.filter((r) => koCellCompiled(r) && (!keep || keep.has(unitKey(r.id, r.stmtId)))).map((r) => unitKey(r.id, r.stmtId)));
  return { units: units.size, files: wByFile.size, koCells, wCells, total: koCells + wCells };
}

export function jaccard(a, b) {
  const A = new Set(a), B = new Set(b);
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  const union = A.size + B.size - inter;
  return { intersection: inter, union, onlyFirst: A.size - inter, onlySecond: B.size - inter, value: union ? inter / union : null };
}

/**
 * Everything C1 reports, for one split.
 * @param {object} p
 * @param {object[]} p.koRows         ko-v1 rows (every file of the split)
 * @param {Map<string, object>} p.fsFiles   id -> final-store file output (-O2)
 * @param {{id, erasers}[]} p.labels  labelled files of the split (active erasers only)
 * @param {number} p.fsCompilesPerFile  plugin compiles per analysed file (2)
 */
export function c1Summary({ koRows, fsFiles, labels, fsCompilesPerFile = 2 }) {
  const units = unitsFromRows(koRows);
  const labelled = new Set(labels.map((l) => l.id));
  const allIdea1 = idea1Candidates(units);
  const idea1Labelled = allIdea1.filter((c) => labelled.has(c.id));
  const idea1Key = new Set(allIdea1.map((c) => unitKey(c.id, c.stmtId)));
  const idea1Cost = compileCount(koRows, null);
  const fsAnalysed = fsFiles.size;
  const prefilterCompiles = fsAnalysed * fsCompilesPerFile;

  const out = {
    idea1: {
      rule: 'NULLIFIED at -O2 on at least one vendor, and filter F',
      t1Labelled: t1Score(idea1Labelled, labels),
      candidatesAll: allIdea1.length,
      compiles: idea1Cost,
    },
    prefilter: { filesAnalysed: fsAnalysed, compilesPerFile: fsCompilesPerFile, compiles: prefilterCompiles },
    rowSets: {},
  };

  for (const [rsName, valueFilter] of [['valueFilter', true], ['unfiltered', false]]) {
    const stmtsByFile = new Map();
    const fsUnits = new Set();
    const fsUnitsMapped = new Set();
    let unmapped = 0;
    for (const [id, f] of fsFiles) {
      const c = fsCandidateStmts(f, { valueFilter });
      stmtsByFile.set(id, c.stmtIds);
      for (const s of c.stmtIds) { fsUnits.add(unitKey(id, s)); fsUnitsMapped.add(unitKey(id, s)); }
      for (const u of c.unmapped) fsUnits.add(unitKey(id, u));
      unmapped += c.unmapped.length;
    }
    const labelledKeys = (set) => [...set].filter((k) => labelled.has(k.split('|')[0]));
    const block = {
      fsCandidateUnits: fsUnits.size,
      fsUnmappedUnits: unmapped,
      jaccardWithIdea1: {
        all: jaccard(fsUnits, idea1Key),
        allMappedOnly: jaccard(fsUnitsMapped, idea1Key),
        labelled: jaccard(labelledKeys(fsUnits), labelledKeys(idea1Key)),
      },
      modes: {},
    };
    for (const mode of ['exact', 'enclosing']) {
      const keep = restrictUnits(units, stmtsByFile, mode);
      const cands = idea1Candidates(units, keep);
      const cost = compileCount(koRows, keep);
      const t1 = t1Score(cands.filter((c) => labelled.has(c.id)), labels);
      const idea1Recall = out.idea1.t1Labelled.recall.value;
      block.modes[mode] = {
        restrictedUnits: keep.size,
        candidatesAll: cands.length,
        t1Labelled: t1,
        recallLossPoints: idea1Recall !== null && t1.recall.value !== null ? (idea1Recall - t1.recall.value) * 100 : null,
        compiles: cost,
        compileRatio: idea1Cost.total ? cost.total / idea1Cost.total : null,
        compilesWithPrefilter: cost.total + prefilterCompiles,
        compileRatioWithPrefilter: idea1Cost.total ? (cost.total + prefilterCompiles) / idea1Cost.total : null,
      };
    }
    out.rowSets[rsName] = block;
  }
  return out;
}
