/**
 * The idiom x vendor x level rate table as a T2 predictor (the baseline idea
 * 8b is compared with).
 *
 * The table itself is compiler/eval/actuarial's (buildTable, imported). As a
 * predictor it says, for a row (file, vendor, level) with idiom I: ELIMINATED
 * when the cell (I, vendor, level) has num/den > 1/2 among the rows it was built
 * from, else SURVIVED. Positive class = WIPE_ELIMINATED. Rows whose verdict is
 * neither word are not scored. The idiom is wipeSpans' label of the source, so
 * this baseline uses the spelling table by construction - which is why it lives
 * in baseline/.
 */
import { buildTable } from '../../../actuarial/lib/rate-table.mjs';

export { buildTable };
export const ELIM = 'WIPE_ELIMINATED';
export const SURV = 'WIPE_SURVIVED';

const cellKeyOf = (r) => `${r.idiom}/${r.cc}/${r.opt}`;

/** Pure: majority predictor from scored rows -> Map cellKey -> {num, den, predict}. */
export function majorityTable(rows) {
  const m = new Map();
  for (const r of rows) {
    if (r.verdict !== ELIM && r.verdict !== SURV) continue;
    const k = cellKeyOf(r);
    const c = m.get(k) || { num: 0, den: 0 };
    c.den++; if (r.verdict === ELIM) c.num++;
    m.set(k, c);
  }
  for (const c of m.values()) c.predict = c.num * 2 > c.den ? ELIM : SURV;
  return m;
}

/** Pure: confusion counts and accuracies of predictions [{truth, pred}]. */
export function scorePredictions(pairs) {
  let tp = 0, tn = 0, fp = 0, fn = 0, unanswered = 0;
  for (const { truth, pred } of pairs) {
    if (pred !== ELIM && pred !== SURV) { unanswered++; continue; }
    if (truth === ELIM) { if (pred === ELIM) tp++; else fn++; } else if (pred === SURV) tn++; else fp++;
  }
  const n = tp + tn + fp + fn;
  const tpr = tp + fn ? tp / (tp + fn) : null;
  const tnr = tn + fp ? tn / (tn + fp) : null;
  const balanced = tpr === null || tnr === null ? null : (tpr + tnr) / 2;
  return { n, tp, tn, fp, fn, unanswered, accuracy: n ? (tp + tn) / n : null, tpr, tnr, balancedAccuracy: balanced };
}

/** Pure: a majority table as a list sorted by cell key, [{key, num, den, predict}]. */
export function tableCells(table) {
  return [...table.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, c]) => ({ key, num: c.num, den: c.den, predict: c.predict }));
}

/**
 * Pure: the table's prediction for one cell {idiom, cc, opt}. `predict` is null
 * (unanswered) when the file has no idiom (wipeSpans sees no wipe) or the
 * (idiom, vendor, level) cell never occurred in the rows the table was built on.
 */
export function predictCell(table, row) {
  if (!row.idiom) return { cell: null, predict: null };
  const key = cellKeyOf(row);
  const c = table.get(key);
  return { cell: key, predict: c ? c.predict : null };
}

const scored = (rows) => rows.filter((r) => r.verdict === ELIM || r.verdict === SURV);

/** In-sample: the table built on `rows` predicts `rows`. */
export function inSample(rows) {
  const t = majorityTable(rows);
  return scorePredictions(scored(rows).map((r) => ({ truth: r.verdict, pred: (t.get(cellKeyOf(r)) || {}).predict })));
}

/**
 * Leave-one-group-out (group = scenario by default): the table is built on the
 * other groups and predicts the held-out group. A cell never seen in training
 * is unanswered. Returns pooled scores and the per-fold scores.
 */
export function leaveGroupOut(rows, groupOf = (r) => r.scen) {
  const groups = [...new Set(scored(rows).map(groupOf))].sort();
  const pooled = [];
  const folds = {};
  for (const g of groups) {
    const t = majorityTable(rows.filter((r) => groupOf(r) !== g));
    const pairs = scored(rows).filter((r) => groupOf(r) === g).map((r) => ({ truth: r.verdict, pred: (t.get(cellKeyOf(r)) || {}).predict }));
    pooled.push(...pairs);
    folds[g] = scorePredictions(pairs);
  }
  const bal = Object.values(folds).map((f) => f.balancedAccuracy).filter((x) => x !== null);
  const acc = Object.values(folds).map((f) => f.accuracy).filter((x) => x !== null);
  return {
    pooled: scorePredictions(pooled),
    folds,
    worstFoldBalancedAccuracy: bal.length ? Math.min(...bal) : null,
    worstFoldAccuracy: acc.length ? Math.min(...acc) : null,
    foldsWithoutBothClasses: Object.entries(folds).filter(([, f]) => f.balancedAccuracy === null).map(([g]) => g),
  };
}
