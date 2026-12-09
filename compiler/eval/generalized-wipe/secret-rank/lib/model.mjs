/**
 * Two small learners in plain JS, zero dependencies, deterministic (weights start
 * at 0, full-batch gradient descent with a fixed step and a fixed number of
 * steps, no random numbers anywhere). Hyper-parameters are fixed constants here,
 * set before any fold was scored, and are not tuned on any fold.
 *
 *   rankerFit / rankerScore   conditional logit: within one file, P(candidate)
 *                             = softmax(w . x) over the file's candidates; fit
 *                             maximises the mean log-likelihood of the true
 *                             object, minus an L2 penalty
 *   logitFit / logitProb      binary logistic regression with class-balanced
 *                             weights and an L2 penalty
 *
 * A feature vector is sparse: {i: Int32Array|number[], v: Float64Array|number[]}.
 */

export const RANKER_HP = Object.freeze({ lambda: 0.01, lr: 0.5, steps: 600, momentum: 0.9 });
export const LOGIT_HP = Object.freeze({ lambda: 0.01, lr: 0.5, steps: 800, momentum: 0.9 });

const dot = (w, x) => { let s = 0; for (let k = 0; k < x.i.length; k++) s += w[x.i[k]] * x.v[k]; return s; };

/**
 * @param {{cands: {i, v}[], y: number}[]} files  y = index of the true candidate
 * @param {number} dim
 * @returns {Float64Array} weights
 */
export function rankerFit(files, dim, hp = RANKER_HP) {
  const w = new Float64Array(dim);
  const vel = new Float64Array(dim);
  const g = new Float64Array(dim);
  const usable = files.filter((f) => f.cands.length >= 2 && f.y >= 0);
  const m = Math.max(1, usable.length);
  for (let step = 0; step < hp.steps; step++) {
    g.fill(0);
    // Nesterov look-ahead point
    const look = new Float64Array(dim);
    for (let k = 0; k < dim; k++) look[k] = w[k] + hp.momentum * vel[k];
    for (const f of usable) {
      const s = f.cands.map((x) => dot(look, x));
      const mx = Math.max(...s);
      const e = s.map((z) => Math.exp(z - mx));
      const Z = e.reduce((a, b) => a + b, 0);
      for (let c = 0; c < f.cands.length; c++) {
        const p = e[c] / Z - (c === f.y ? 1 : 0);
        if (p === 0) continue;
        const x = f.cands[c];
        for (let k = 0; k < x.i.length; k++) g[x.i[k]] += p * x.v[k];
      }
    }
    for (let k = 0; k < dim; k++) {
      const grad = g[k] / m + hp.lambda * look[k];
      vel[k] = hp.momentum * vel[k] - hp.lr * grad;
      w[k] += vel[k];
    }
  }
  return w;
}

export const rankerScore = (w, x) => dot(w, x);

/** Mean log-likelihood of the true candidates (a fit diagnostic). */
export function rankerLogLik(w, files) {
  let ll = 0, m = 0;
  for (const f of files) {
    if (f.cands.length < 2 || f.y < 0) continue;
    const s = f.cands.map((x) => dot(w, x));
    const mx = Math.max(...s);
    const Z = s.reduce((a, z) => a + Math.exp(z - mx), 0);
    ll += s[f.y] - mx - Math.log(Z);
    m++;
  }
  return m ? ll / m : 0;
}

/**
 * Binary logistic regression; rows {x: {i, v}, y: 0|1}. A bias feature is added
 * at index `dim`. Class weights make both classes count half.
 * @returns {{w: Float64Array, oneClass: number|null}}  oneClass set when the
 *          training rows hold one class only (the model then predicts it)
 */
export function logitFit(rows, dim, hp = LOGIT_HP) {
  const D = dim + 1;
  const w = new Float64Array(D);
  const n1 = rows.filter((r) => r.y === 1).length, n0 = rows.length - n1;
  if (n1 === 0 || n0 === 0) return { w, oneClass: n1 === 0 ? 0 : 1 };
  const cw = { 1: rows.length / (2 * n1), 0: rows.length / (2 * n0) };
  const vel = new Float64Array(D);
  const g = new Float64Array(D);
  for (let step = 0; step < hp.steps; step++) {
    g.fill(0);
    const look = new Float64Array(D);
    for (let k = 0; k < D; k++) look[k] = w[k] + hp.momentum * vel[k];
    for (const r of rows) {
      const z = dot(look, r.x) + look[dim];
      const p = 1 / (1 + Math.exp(-z));
      const d = cw[r.y] * (p - r.y);
      for (let k = 0; k < r.x.i.length; k++) g[r.x.i[k]] += d * r.x.v[k];
      g[dim] += d;
    }
    for (let k = 0; k < D; k++) {
      const grad = g[k] / rows.length + (k === dim ? 0 : hp.lambda * look[k]);
      vel[k] = hp.momentum * vel[k] - hp.lr * grad;
      w[k] += vel[k];
    }
  }
  return { w, oneClass: null };
}

export function logitProb(model, x) {
  if (model.oneClass !== null) return model.oneClass;
  const dim = model.w.length - 1;
  const z = dot(model.w, x) + model.w[dim];
  return 1 / (1 + Math.exp(-z));
}

/**
 * Column standardisation fitted on training rows of dense numeric vectors.
 * Columns with zero spread are left centred (scale 1).
 */
export function standardizer(rows) {
  const d = rows.length ? rows[0].length : 0;
  const mu = new Float64Array(d), sd = new Float64Array(d);
  for (const r of rows) for (let k = 0; k < d; k++) mu[k] += r[k];
  for (let k = 0; k < d; k++) mu[k] /= Math.max(1, rows.length);
  for (const r of rows) for (let k = 0; k < d; k++) sd[k] += (r[k] - mu[k]) ** 2;
  for (let k = 0; k < d; k++) { sd[k] = Math.sqrt(sd[k] / Math.max(1, rows.length)); if (!(sd[k] > 1e-12)) sd[k] = 1; }
  return { mu: [...mu], sd: [...sd], apply: (r) => ({ i: r.map((_, k) => k), v: r.map((x, k) => (x - mu[k]) / sd[k]) }) };
}

/**
 * Vocabulary learned from training token sets: tokens present in at least
 * `minDf` training FILES. Returns token -> column.
 * @param {Set<string>[][]} filesTokens  per training file, per candidate, a token set
 */
export function buildVocab(filesTokens, minDf = 2) {
  const df = new Map();
  for (const f of filesTokens) {
    const seen = new Set();
    for (const t of f) for (const tok of t) seen.add(tok);
    for (const tok of seen) df.set(tok, (df.get(tok) || 0) + 1);
  }
  const toks = [...df.entries()].filter(([, k]) => k >= minDf).map(([t]) => t).sort();
  return new Map(toks.map((t, k) => [t, k]));
}

/** A token set as a sparse binary vector over a vocabulary (unknown tokens dropped). */
export function tokensToVec(tokens, vocab) {
  const idx = [...tokens].map((t) => vocab.get(t)).filter((k) => k !== undefined).sort((a, b) => a - b);
  return { i: idx, v: idx.map(() => 1) };
}
