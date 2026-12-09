/**
 * Cross-validation folds, ranking and the scores the prereg asks for. Pure.
 *
 * Schemes (prereg idea4 "CV"): leave-scenario-out (10 folds), leave-model-out
 * (4), leave-framing-out (3). A file's fold under a scheme is the value of its
 * scenario / model / framing.
 */

export const SCHEMES = Object.freeze({ LSO: 'scen', LMO: 'model', LFO: 'framing' });

export const foldOf = (scheme, file) => {
  const k = SCHEMES[scheme];
  if (!k) throw new Error(`unknown scheme ${scheme}`);
  return file[k];
};

/** Sorted fold values of a scheme over a file list. */
export const foldValues = (scheme, files) => [...new Set(files.map((f) => foldOf(scheme, f)))].sort();

/**
 * Rank candidates by score, highest first; ties go to the candidate declared
 * first (the A0 baseline's own tie rule). Returns rows in rank order.
 * @param {{id: string, declOffset: number, score: number}[]} cands
 */
export function rankBy(cands) {
  const s = [...cands].sort((a, b) => (b.score - a.score) || (a.declOffset - b.declOffset) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return s.map((c, k) => ({ ...c, rank: k + 1, tiedTop: s.filter((x) => x.score === s[0].score).length }));
}

/**
 * Top-1 scores of one arm over a set of files.
 * @param {{id, fold, nCand, pick: string|null, truth: string}[]} rows
 */
export function top1Summary(rows) {
  const all = { n: 0, hit: 0, abstain: 0, rand: 0 };
  const three = { n: 0, hit: 0, abstain: 0, rand: 0 };
  for (const r of rows) {
    for (const acc of r.nCand >= 3 ? [all, three] : [all]) {
      acc.n++;
      acc.rand += 1 / r.nCand;
      if (r.pick === null) acc.abstain++;
      else if (r.pick === r.truth) acc.hit++;
    }
  }
  const fin = (a) => ({ n: a.n, hit: a.hit, abstain: a.abstain, top1: a.n ? round(a.hit / a.n) : null, random: a.n ? round(a.rand / a.n) : null });
  return { all: fin(all), threePlus: fin(three) };
}

/** Per fold summaries, and the worst fold on the 3+ metric (folds with no 3+ file are skipped) and on all files. */
export function foldTable(rows) {
  const by = new Map();
  for (const r of rows) { if (!by.has(r.fold)) by.set(r.fold, []); by.get(r.fold).push(r); }
  const folds = {};
  for (const k of [...by.keys()].sort()) folds[k] = top1Summary(by.get(k));
  const worst = (sel) => {
    let w = null;
    for (const [k, v] of Object.entries(folds)) {
      const s = sel(v);
      if (!s.n) continue;
      if (w === null || s.top1 < w.top1 || (s.top1 === w.top1 && k < w.fold)) w = { fold: k, top1: s.top1, n: s.n, hit: s.hit };
    }
    return w;
  };
  return { pooled: top1Summary(rows), folds, worstThreePlus: worst((v) => v.threePlus), worstAll: worst((v) => v.all) };
}

/** Binary confusion counts and balanced accuracy; rows {y: 0|1, pred: 0|1|null}. */
export function confusion(rows) {
  const c = { n: 0, tp: 0, tn: 0, fp: 0, fn: 0, unanswered: 0 };
  for (const r of rows) {
    if (r.pred === null || r.pred === undefined) { c.unanswered++; continue; }
    c.n++;
    if (r.y === 1 && r.pred === 1) c.tp++;
    else if (r.y === 0 && r.pred === 0) c.tn++;
    else if (r.y === 0 && r.pred === 1) c.fp++;
    else c.fn++;
  }
  const pos = c.tp + c.fn, neg = c.tn + c.fp;
  c.accuracy = c.n ? round((c.tp + c.tn) / c.n) : null;
  c.tpr = pos ? round(c.tp / pos) : null;
  c.tnr = neg ? round(c.tn / neg) : null;
  c.balancedAccuracy = pos && neg ? round((c.tp / pos + c.tn / neg) / 2) : null;
  return c;
}

export function round(x, d = 4) { const p = 10 ** d; return Math.round(x * p) / p; }

/** Deterministic sample of n items: order by a key string, take every k-th. */
export function spreadSample(items, n, keyOf) {
  const s = [...items].sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0));
  if (s.length <= n) return s;
  const out = [];
  for (let k = 0; k < n; k++) out.push(s[Math.floor((k * s.length) / n)]);
  return out;
}
