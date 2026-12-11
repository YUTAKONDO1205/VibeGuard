/**
 * Cost of "a barrier on every aggregate" - the pure parts. run-cost.mjs does
 * the compiles and the timing; this file only counts and summarises.
 */

/**
 * Instructions in one function body as bodyOf returns it (comments and the
 * usual directives already gone): a line that is not a label and not a
 * remaining directive.
 */
export function instructionCount(body) {
  if (typeof body !== 'string') return null;
  let n = 0;
  for (const raw of body.split('\n')) {
    const l = raw.trim();
    if (!l || l.startsWith('.') || /^[^\s]+:$/.test(l)) continue;
    n++;
  }
  return n;
}

export function median(xs) {
  const v = xs.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

const r3 = (x) => (x === null ? null : Math.round(x * 1000) / 1000);

/**
 * rows: [{id, objs, cells: {variant: {ms: [..], insns}}}] ->
 * per variant against 'plain': files, median of per-file time ratios (each the
 * ratio of the per-file median times), summed and median body instruction
 * ratios, and how many bodies grew.
 */
export function summariseCost(rows, variants) {
  const out = {};
  for (const v of variants) {
    if (v === 'plain') continue;
    const tRatio = [], iRatio = [];
    let files = 0, grew = 0, iPlain = 0, iVar = 0;
    for (const r of rows) {
      const p = r.cells.plain, c = r.cells[v];
      if (!p || !c || p.insns === null || c.insns === null) continue;
      files++;
      const tp = median(p.ms), tc = median(c.ms);
      if (tp && tc) tRatio.push(tc / tp);
      if (p.insns > 0) iRatio.push(c.insns / p.insns);
      if (c.insns > p.insns) grew++;
      iPlain += p.insns; iVar += c.insns;
    }
    out[v] = {
      files,
      compileTimeRatioMedian: r3(median(tRatio)),
      compileTimeRatioMax: r3(tRatio.length ? Math.max(...tRatio) : null),
      bodyInsnsRatioMedian: r3(median(iRatio)),
      bodyInsnsRatioMax: r3(iRatio.length ? Math.max(...iRatio) : null),
      bodyInsnsTotal: { plain: iPlain, [v]: iVar, ratio: iPlain ? r3(iVar / iPlain) : null },
      bodiesGrew: grew,
    };
  }
  return out;
}
