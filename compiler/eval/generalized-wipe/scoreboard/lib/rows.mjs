/**
 * The scoreboard's row shape (brief: {method, task, split, labelSet, n, answered,
 * answerRate, metric, value, ciLow, ciHigh, note}), plus `scope`, `num` / `den`
 * (the numerator and denominator of `value`), `level` (T3: the artifact read),
 * `basis` and `extra` where they apply. Pure.
 *
 * value is always computed on ANSWERED units; answerRate = answered / n is a
 * separate field (prereg adoption.answerRate). Numbers are rounded to 4 places.
 */
import { clusterBootstrap, ratio, round4 } from './stats.mjs';

export const ROW_FIELDS = Object.freeze(['method', 'task', 'split', 'labelSet', 'scope', 'n', 'answered', 'answerRate', 'metric', 'value', 'num', 'den', 'ciLow', 'ciHigh', 'note']);

export const rowKey = (r) => [r.method, r.task, r.labelSet, r.scope, r.metric].join('|');

/**
 * A ratio row with a cluster-bootstrap interval.
 * @param {object} p
 * @param {{cluster: string, num: number, den: number}[]} p.units  one per unit counted in n
 *   (num/den are the unit's contribution to value's numerator / denominator; a unit
 *   not answered has den 0)
 */
export function ratioRow({ method, task, split, labelSet, scope = 'all', metric, n, answered, units, note = null, level, extra, B, ci = true }) {
  const key = [method, task, labelSet, scope, metric, split].join('|');
  const num = units.reduce((s, u) => s + u.num, 0);
  const den = units.reduce((s, u) => s + u.den, 0);
  let lo = null, hi = null;
  if (ci && den > 0) {
    const bs = clusterBootstrap(units.map((u) => ({ cluster: u.cluster, v: [u.num, u.den] })), ratio, { key, B });
    lo = round4(bs.ciLow); hi = round4(bs.ciHigh);
  }
  const row = {
    method, task, split, labelSet, scope, n, answered,
    answerRate: n > 0 ? round4(answered / n) : null,
    metric, value: den > 0 ? round4(num / den) : null, num, den,
    ciLow: lo, ciHigh: hi, note,
  };
  if (level !== undefined) row.level = level;
  if (extra !== undefined) row.extra = extra;
  return row;
}

/** A row whose value is given (no interval: a count, a minimum over clusters, a copied dev number). */
export function plainRow({ method, task, split, labelSet, scope = 'all', metric, n, answered, value, num = null, den = null, note = null, level, extra }) {
  const row = {
    method, task, split, labelSet, scope, n, answered,
    answerRate: n > 0 && answered !== null ? round4(answered / n) : null,
    metric, value: round4(value), num, den, ciLow: null, ciHigh: null, note,
  };
  if (level !== undefined) row.level = level;
  if (extra !== undefined) row.extra = extra;
  return row;
}

/** A row that is not computed in this split, with the reason (brief: "say so in the output"). */
export const absent = ({ method, task, labelSet, scope = 'all', metric, why }) => ({ method, task, labelSet, scope, metric, why });

export const sortRows = (rows) => [...rows].sort((a, b) => {
  const ka = [a.task, a.labelSet, a.scope, a.method, a.metric].join('\u0000');
  const kb = [b.task, b.labelSet, b.scope, b.method, b.metric].join('\u0000');
  return ka < kb ? -1 : ka > kb ? 1 : 0;
});
