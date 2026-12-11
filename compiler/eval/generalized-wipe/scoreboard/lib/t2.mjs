/**
 * T2 (cell = file x compiler x level) readings and scoring. Pure.
 *
 * Universe (D7): cells of L1a-labelled files with >= 1 active eraser that carry a
 * label in the label set. A reader returns lost | kept | unanswered per cell.
 * Readers that read one eraser at a time combine them: lost if any eraser
 * reads lost, kept if all read kept, else unanswered.
 *
 * LABEL RULE (prereg labels.L2, brief): idea 3 and every combination containing
 * idea 3 (C6) are scored on L2' ONLY; L2 is idea 3's own reading. scoreT2
 * refuses to score such a method on L2. Every other method is scored on L2 and L2'.
 *
 * Metrics (D8): agreement = agree / answered; false "still there" = (label lost,
 * reads kept) / (label lost, answered); answer rate = answered / labelled cells.
 * Scopes: all (headline), -O2, clang-18.
 */
import { cellKey, indexByCell, t2Reading } from '../../fate-ledger/lib/readings.mjs';
import { bsFileProblem } from '../../fate-ledger/lib/fate.mjs';
import { niClassReading, stockCells, COMPILERS, LEVELS } from './labels.mjs';
import { ratioRow } from './rows.mjs';

export const IDEA3_FAMILY = Object.freeze(['idea3', 'C6-AND', 'C6-OR']);
export const labelSetsFor = (method) => (IDEA3_FAMILY.includes(method) ? ['L2p'] : ['L2', 'L2p']);
export const T2_SCOPES = Object.freeze(['all', '-O2', 'clang-18']);

export function combineErasers(readings) {
  if (!readings.length) return 'unanswered';
  if (readings.some((r) => r === 'lost')) return 'lost';
  if (readings.every((r) => r === 'kept')) return 'kept';
  return 'unanswered';
}

// ---- readers: (id, cc, level, erasers) -> reading ---------------------------------

/** idea 1: the knockout row's `changed` at that level, per eraser statement (D7). */
export function idea1Reader(koRows) {
  const ix = new Map();
  for (const r of koRows || []) if (r.stmtId) ix.set(`${r.id}|${r.stmtId}|${r.compiler}|${r.level}`, r);
  return (id, cc, level, erasers) => combineErasers(erasers.map((e) => {
    const r = e.stmtId ? ix.get(`${id}|${e.stmtId}|${cc}|${level}`) : null;
    if (!r || r.class === 'UNABLATABLE' || typeof r.changed !== 'boolean') return 'unanswered';
    return r.changed ? 'kept' : 'lost';
  }));
}

/** idea 3: its success-profile cell class (one reading per cell, no eraser needed). */
export function idea3Reader(cells) {
  const ix = new Map();
  for (const r of stockCells(cells, 'success')) ix.set(cellKey(r.id, r.compiler, r.level), r.class);
  return (id, cc, level) => niClassReading(ix.get(cellKey(id, cc, level)));
}

/** idea 5: the sensed row of the eraser's object (exact name), clang only (D7). */
export function idea5Reader(bsFiles, bsRows) {
  const files = new Map();
  for (const f of bsFiles || []) files.set(`${f.id}|${f.compiler}|${f.level}`, f);
  const rows = new Map();
  for (const r of bsRows || []) { const k = `${r.id}|${r.compiler}|${r.level}`; if (!rows.has(k)) rows.set(k, []); rows.get(k).push(r); }
  return (id, cc, level, erasers) => {
    const k = `${id}|${cc}|${level}`;
    const f = files.get(k);
    if (!f || bsFileProblem(f) !== null) return 'unanswered';
    const rs = rows.get(k) || [];
    return combineErasers(erasers.map((e) => {
      const hit = rs.filter((r) => e.object != null && r.name === e.object);
      if (hit.length !== 1) return 'unanswered';
      const r = hit[0];
      if (r.state !== 'sensor' || r.refused || typeof r.delta !== 'number') return 'unanswered';
      return r.delta > 0 ? 'lost' : 'kept';
    }));
  };
}

/** idea 7: fate-ledger's t2Reading over the cell's ledger rows for the erasers' objects. */
export function idea7Reader(ledgerRows) {
  const byCell = indexByCell(ledgerRows || []);
  return (id, cc, level, erasers) => {
    const names = erasers.map((e) => e.object).filter((x) => x != null);
    if (!names.length) return 'unanswered';
    return t2Reading(byCell.get(cellKey(id, cc, level)) || [], names).reading;
  };
}

/** idea 8b: arm '8b', the split's fold; pred 1 = lost. */
export function idea8bReader(rows8b, foldOk) {
  const ix = new Map();
  const dup = new Set();
  for (const r of rows8b || []) {
    if (r.arm !== '8b' || !foldOk(r.fold)) continue;
    const k = `${r.id}|${r.compiler}|${r.level}`;
    if (ix.has(k)) dup.add(k);
    ix.set(k, r);
  }
  return (id, cc, level) => {
    const k = `${id}|${cc}|${level}`;
    const r = ix.get(k);
    if (!r || dup.has(k)) return 'unanswered';
    return r.pred === 1 ? 'lost' : r.pred === 0 ? 'kept' : 'unanswered';
  };
}

const verdictReading = (v) => (v === 'WIPE_ELIMINATED' ? 'lost' : v === 'WIPE_SURVIVED' ? 'kept' : 'unanswered');

/** Baseline verdictOf (T2 rows of the baseline file). */
export function verdictOfReader(t2Rows) {
  const ix = new Map();
  for (const r of t2Rows || []) ix.set(`${r.id}|${r.cc}|${r.opt}`, r.verdict);
  return (id, cc, level) => verdictReading(ix.get(`${id}|${cc}|${level}`));
}

/** Dev rate table, leave-scenario-out majority of (idiom, vendor, level) over the baseline's T2 rows (D7). */
export function rateTableDevReader(t2Rows, clusterOf) {
  const cnt = new Map();
  const tot = new Map();
  const add = (m, k, e) => { const x = m.get(k) || [0, 0]; x[0] += e; x[1] += 1; m.set(k, x); };
  const idiomOf = new Map();
  for (const r of t2Rows || []) {
    if (r.idiom) idiomOf.set(r.id, r.idiom);
    if (r.verdict !== 'WIPE_ELIMINATED' && r.verdict !== 'WIPE_SURVIVED' || !r.idiom) continue;
    const e = r.verdict === 'WIPE_ELIMINATED' ? 1 : 0;
    const sc = clusterOf.get(r.id) ?? `file:${r.id}`;
    add(cnt, `${sc}|${r.idiom}|${r.cc}|${r.opt}`, e);
    add(tot, `${r.idiom}|${r.cc}|${r.opt}`, e);
  }
  return (id, cc, level) => {
    const idiom = idiomOf.get(id);
    if (!idiom) return 'unanswered';
    const sc = clusterOf.get(id) ?? `file:${id}`;
    const all = tot.get(`${idiom}|${cc}|${level}`) || [0, 0];
    const own = cnt.get(`${sc}|${idiom}|${cc}|${level}`) || [0, 0];
    const num = all[0] - own[0];
    const den = all[1] - own[1];
    if (den <= 0) return 'unanswered';
    return num / den > 0.5 ? 'lost' : 'kept';
  };
}

/** Held-out rate table: the baseline's predictions (fixed from dev). */
export function rateTableHeldoutReader(predictions) {
  const ix = new Map();
  for (const p of predictions || []) ix.set(`${p.id}|${p.cc}|${p.opt}`, p.predict);
  return (id, cc, level) => verdictReading(ix.get(`${id}|${cc}|${level}`));
}

// ---- universe and scoring ------------------------------------------------------------

/**
 * Labelled cells of a label set restricted to files with >= 1 active eraser.
 * @returns {{cells: {id, cc, level, label, erasers}[], excluded: number}}
 */
export function universe(labelMap, l1a) {
  const er = new Map(l1a.filter((l) => l.erasers.length > 0).map((l) => [l.id, l.erasers]));
  const cells = [];
  let excluded = 0;
  for (const [k, label] of labelMap) {
    const [id, cc, level] = k.split('|');
    if (!er.has(id)) { excluded++; continue; }
    if (!COMPILERS.includes(cc) || !LEVELS.includes(level)) { excluded++; continue; }
    cells.push({ id, cc, level, label, erasers: er.get(id) });
  }
  cells.sort((a, b) => (cellKey(a.id, a.cc, a.level) < cellKey(b.id, b.cc, b.level) ? -1 : 1));
  return { cells, excluded };
}

/** Per-cell outcomes of one reader. */
export function readCells(cells, reader, clusterOf) {
  return cells.map((c) => ({
    key: cellKey(c.id, c.cc, c.level), id: c.id, cc: c.cc, level: c.level,
    cluster: clusterOf.get(c.id) ?? `file:${c.id}`,
    label: c.label, reading: reader(c.id, c.cc, c.level, c.erasers),
  }));
}

export const inScope = (scope) => (u) => scope === 'all' || u.level === scope || u.cc === scope;

/**
 * Rows of one method on one label set.
 * @param {string} method
 * @param {string} labelSet  'L2' | 'L2p'
 * @param {object[]} outcomes  readCells output
 */
export function scoreT2(method, labelSet, outcomes, { split, scopes = ['all', '-O2'], note = null, B } = {}) {
  if (labelSet === 'L2' && IDEA3_FAMILY.includes(method)) throw new Error(`label rule: ${method} is never scored on L2`);
  const rows = [];
  for (const scope of scopes) {
    const us = outcomes.filter(inScope(scope));
    const ans = us.filter((u) => u.reading !== 'unanswered');
    rows.push(ratioRow({
      method, task: 'T2', split, labelSet, scope, metric: 'agreement', n: us.length, answered: ans.length, note, B,
      units: us.map((u) => ({ cluster: u.cluster, num: u.reading !== 'unanswered' && u.reading === u.label ? 1 : 0, den: u.reading !== 'unanswered' ? 1 : 0 })),
    }));
    const lost = us.filter((u) => u.label === 'lost');
    const lostAns = lost.filter((u) => u.reading !== 'unanswered');
    rows.push(ratioRow({
      method, task: 'T2', split, labelSet, scope, metric: 'falseStillThere', n: lost.length, answered: lostAns.length, note, B,
      units: lost.map((u) => ({ cluster: u.cluster, num: u.reading === 'kept' ? 1 : 0, den: u.reading !== 'unanswered' ? 1 : 0 })),
    }));
  }
  return rows;
}

/** A cell read correctly (unanswered is not correct). */
export const correct = (u) => u.reading !== 'unanswered' && u.reading === u.label;
