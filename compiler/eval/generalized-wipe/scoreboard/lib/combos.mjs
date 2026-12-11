/**
 * Combination logic and the betterThanSingle test. Pure.
 *
 * C6 (D12), per two-reader cell:
 *   AND  both lost -> lost; both kept -> kept; otherwise unanswered
 *   OR   either lost -> lost; both kept -> kept; otherwise unanswered
 * Comparison (D10): a combination and every single method are put on the same
 * units with unanswered counted as wrong / not flagged; the difference to the
 * best single METHOD (prereg) and to the best single MEMBER (brief) gets a paired
 * cluster-bootstrap interval. Condition (1) holds when the difference exceeds the
 * half-width of that interval.
 * Error correlation (D11): over units where both members answered and a label
 * exists, P(B wrong | A wrong) and P(A wrong | B wrong); not independent when any
 * defined direction is >= 0.8; not assessable when no direction is defined.
 * A claim needs every condition to hold positively.
 */
import { clusterBootstrap, round4 } from './stats.mjs';

export const ERROR_CORRELATION_BAR = 0.8;

export function andReading(a, b) {
  if (a === 'lost' && b === 'lost') return 'lost';
  if (a === 'kept' && b === 'kept') return 'kept';
  return 'unanswered';
}

export function orReading(a, b) {
  if (a === 'lost' || b === 'lost') return 'lost';
  if (a === 'kept' && b === 'kept') return 'kept';
  return 'unanswered';
}

/**
 * @param {{aAnswered: boolean, aWrong: boolean, bAnswered: boolean, bWrong: boolean}[]} units
 */
export function errorCorrelation(units) {
  const both = units.filter((u) => u.aAnswered && u.bAnswered);
  const aW = both.filter((u) => u.aWrong).length;
  const bW = both.filter((u) => u.bWrong).length;
  const bothW = both.filter((u) => u.aWrong && u.bWrong).length;
  const pBA = aW ? bothW / aW : null;
  const pAB = bW ? bothW / bW : null;
  const dirs = [pBA, pAB].filter((x) => x !== null);
  const assessable = dirs.length > 0;
  const independent = assessable ? dirs.every((x) => x < ERROR_CORRELATION_BAR) : null;
  return {
    bothAnswered: both.length, aWrong: aW, bWrong: bW, bothWrong: bothW,
    pBWrongGivenAWrong: round4(pBA), pAWrongGivenBWrong: round4(pAB),
    assessable, independent,
  };
}

/**
 * Difference of a statistic between two methods on the same units, with a paired
 * cluster-bootstrap interval.
 * @param {{key, cluster, v}[]} a   unit vectors of method A (the combination)
 * @param {{key, cluster, v}[]} b   unit vectors of method B, same keys
 * @param {(v: number[]) => number|null} stat
 */
export function pairedDifference(a, b, stat, { key, B }) {
  const bm = new Map(b.map((u) => [u.key, u]));
  const units = [];
  const missing = [];
  for (const u of a) {
    const w = bm.get(u.key);
    if (!w) { missing.push(u.key); continue; }
    units.push({ cluster: u.cluster, v: [...u.v, ...w.v] });
  }
  if (!units.length) return { diff: null, ciLow: null, ciHigh: null, halfWidth: null, units: 0, missing: missing.length };
  const w = a[0].v.length;
  const st = (v) => {
    const x = stat(v.slice(0, w));
    const y = stat(v.slice(w));
    return x === null || y === null ? null : x - y;
  };
  const bs = clusterBootstrap(units, st, { key, B });
  const half = bs.ciLow !== null && bs.ciHigh !== null ? (bs.ciHigh - bs.ciLow) / 2 : null;
  return { diff: round4(bs.point), ciLow: round4(bs.ciLow), ciHigh: round4(bs.ciHigh), halfWidth: round4(half), units: units.length, missing: missing.length, dropped: bs.dropped };
}

/** The statistic of a method over all its units (sum vector). */
export function pointStat(units, stat) {
  if (!units.length) return null;
  const tot = units[0].v.map(() => 0);
  for (const u of units) u.v.forEach((x, i) => { tot[i] += x; });
  const s = stat(tot);
  return s === null || !Number.isFinite(s) ? null : s;
}

/** The best of several methods by point statistic (ties: name order). */
export function best(methods, stat) {
  let out = null;
  for (const name of Object.keys(methods).sort()) {
    const s = pointStat(methods[name], stat);
    if (s === null) continue;
    if (!out || s > out.value) out = { method: name, value: round4(s) };
  }
  return out;
}

/**
 * The four betterThanSingle conditions and the claim.
 * @param {object} p
 * @param {object|null} p.vsBestMethod   pairedDifference output against the best single method
 * @param {object} p.inventory           inventoryVerdict output
 * @param {object|null} p.errCorr        errorCorrelation output
 */
export function betterThanSingle({ vsBestMethod, inventory, errCorr }) {
  const d = vsBestMethod;
  const c1 = d && d.diff !== null && d.halfWidth !== null ? d.diff > d.halfWidth : null;
  const c3 = errCorr ? (errCorr.assessable ? errCorr.independent : null) : null;
  const conditions = {
    exceedsHalfWidth: { ok: c1, diff: d ? d.diff : null, halfWidth: d ? d.halfWidth : null },
    twoInstruments: { ok: inventory.twoInstruments, why: inventory.why },
    errorCorrelation: { ok: c3, why: !errCorr ? 'not computed' : !errCorr.assessable ? 'not assessable: no member wrong on a unit both answered' : errCorr.independent ? `every direction < ${ERROR_CORRELATION_BAR}` : `a direction >= ${ERROR_CORRELATION_BAR}` },
    labelNotFromMember: { ok: !inventory.labelShared, why: inventory.labelShared ? 'the label shares its source with a member' : 'the label is produced by neither member' },
  };
  const claim = Object.values(conditions).every((x) => x.ok === true);
  return { conditions, claim };
}
