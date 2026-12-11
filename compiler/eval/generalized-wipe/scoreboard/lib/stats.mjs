/**
 * Deterministic resampling for the scoreboard. Pure; no Math.random.
 *
 * PRNG: mulberry32, seeded by FNV-1a (32 bit) of "gw-scoreboard-v1|<key>", so
 * every row has its own fixed stream and adding a row moves no other row.
 *
 * Cluster bootstrap (decision D9): the resampling unit is the cluster (the
 * manifest scenario; census files: its task). B resamples draw clusters WHOLE
 * with replacement; files are not resampled inside a cluster. Every cell of a
 * file (clang / gcc, -O0 / -O2) and a plant with its original sit in one
 * cluster, so they move together. The statistic is computed from the summed
 * per-cluster vectors. A resample whose statistic is undefined (null / NaN) is
 * dropped and counted. Interval: percentile, linear interpolation at
 * 0.025 / 0.975 over the defined resamples.
 */

export const SEED_PREFIX = 'gw-scoreboard-v1|';
export const B_DEFAULT = 2000;

export function fnv1a32(str) {
  let h = 0x811c9dc5;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** mulberry32: returns a function giving floats in [0, 1). */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const seedFor = (key) => fnv1a32(SEED_PREFIX + key);

/** Quantile with linear interpolation (type 7) of a numeric array. */
export function quantile(xs, q) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return s[lo];
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

const defined = (x) => x !== null && x !== undefined && Number.isFinite(x);

/**
 * Sum unit vectors per cluster.
 * @param {{cluster: string, v: number[]}[]} units
 * @returns {{clusters: string[], sums: number[][]}} clusters sorted, sums aligned
 */
export function clusterSums(units) {
  const m = new Map();
  for (const u of units) {
    const c = String(u.cluster);
    if (!m.has(c)) m.set(c, u.v.map(() => 0));
    const acc = m.get(c);
    if (acc.length !== u.v.length) throw new Error('unit vectors differ in length');
    for (let i = 0; i < u.v.length; i++) acc[i] += u.v[i];
  }
  const clusters = [...m.keys()].sort();
  return { clusters, sums: clusters.map((c) => m.get(c)) };
}

/**
 * One-stage cluster bootstrap of stat(sum vector).
 * @param {{cluster, v}[]} units
 * @param {(v: number[]) => number|null} stat
 * @param {{key: string, B?: number}} o
 * @returns {{point, ciLow, ciHigh, B, dropped, clusters}}
 */
export function clusterBootstrap(units, stat, { key, B = B_DEFAULT }) {
  if (typeof key !== 'string' || !key) throw new Error('clusterBootstrap needs a key');
  const { clusters, sums } = clusterSums(units);
  const width = units.length ? units[0].v.length : 0;
  const total = new Array(width).fill(0);
  for (const s of sums) for (let i = 0; i < width; i++) total[i] += s[i];
  const point = units.length ? stat(total) : null;
  const k = clusters.length;
  if (k === 0) return { point: defined(point) ? point : null, ciLow: null, ciHigh: null, B, dropped: B, clusters: 0 };
  const rnd = mulberry32(seedFor(key));
  const vals = [];
  let dropped = 0;
  const acc = new Array(width);
  for (let b = 0; b < B; b++) {
    acc.fill(0);
    for (let j = 0; j < k; j++) {
      const s = sums[Math.floor(rnd() * k)];
      for (let i = 0; i < width; i++) acc[i] += s[i];
    }
    const x = stat(acc);
    if (defined(x)) vals.push(x); else dropped++;
  }
  return {
    point: defined(point) ? point : null,
    ciLow: vals.length ? quantile(vals, 0.025) : null,
    ciHigh: vals.length ? quantile(vals, 0.975) : null,
    B, dropped, clusters: k,
  };
}

/** Ratio statistic v[0] / v[1] (null when the denominator is 0). */
export const ratio = (v) => (v[1] > 0 ? v[0] / v[1] : null);

/** Paired difference of two ratios sharing a denominator: (v[0] - v[1]) / v[2]. */
export const pairedDiff = (v) => (v[2] > 0 ? (v[0] - v[1]) / v[2] : null);

export const round4 = (x) => (defined(x) ? Math.round(x * 1e4) / 1e4 : null);

export const frac = (n, d) => ({ n, d, value: d > 0 ? round4(n / d) : null });
