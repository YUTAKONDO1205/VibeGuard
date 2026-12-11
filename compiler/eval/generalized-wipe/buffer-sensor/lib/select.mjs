/**
 * Argument parsing and row selection of run-sensor.mjs. Pure: no file is
 * read here (the manifest is passed in), so the tests run on synthetic
 * manifests.
 *
 * Held-out rows: only `id`, `path`, `pathBase` and `fn` are taken from a
 * held-out manifest row. Nothing else of that row (in particular not its
 * planted truth) is copied, looked at or returned.
 */
import { createHash } from 'node:crypto';

export const SPLITS = Object.freeze(['dev', 'heldout']);
export const DEV_SETS = Object.freeze(['erasure', 'negatives', 'l3', 'probe']);
export const LEVELS_OK = Object.freeze(['-O0', '-O1', '-O2', '-O3', '-Os']);

const fail = (msg) => ({ error: msg, exit: 4 });

/**
 * argv (without node and the script) -> options, or {error, exit: 4}.
 *   --split dev|heldout          default dev
 *   --set erasure|negatives|l3|probe   dev only, default erasure
 *   --set l3h                    held-out only: the held-out L3 plants (stage 3, an input path only)
 *   --levels -O2,-O0             default: dev erasure -O2,-O0; otherwise -O2
 *   --conc N                     1 or 2, default 2 (the lane worker budget)
 *   --limit N                    the first N rows only (a smoke run)
 *   --manifest PATH              default: the corpus lane's corpus-manifest.json
 *   --check                      recompute sampled rows without the cache
 *   --check-against PATH         the files.jsonl to check (default: the run's own)
 *   --sample N                   rows sampled by --check, default 10
 */
export function parseArgs(argv) {
  const o = { split: 'dev', set: null, levels: null, conc: 2, limit: null, manifest: null, check: false, checkAgainst: null, sample: 10 };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const val = () => {
      if (i + 1 >= argv.length || String(argv[i + 1]).startsWith('--')) return undefined;
      return argv[++i];
    };
    if (k === '--split') { const v = val(); if (v === undefined) return fail('--split needs a value'); o.split = v; }
    else if (k === '--set') { const v = val(); if (v === undefined) return fail('--set needs a value'); o.set = v; }
    else if (k === '--levels') { const v = val(); if (v === undefined) return fail('--levels needs a value'); o.levels = v.split(',').map((x) => x.trim()).filter(Boolean); }
    else if (k === '--conc') { const v = Number(val()); if (!Number.isInteger(v) || v < 1 || v > 2) return fail('--conc must be 1 or 2 (the lane worker budget)'); o.conc = v; }
    else if (k === '--limit') { const v = Number(val()); if (!Number.isInteger(v) || v < 1) return fail('--limit must be a positive integer'); o.limit = v; }
    else if (k === '--manifest') { const v = val(); if (v === undefined) return fail('--manifest needs a path'); o.manifest = v; }
    else if (k === '--check') o.check = true;
    else if (k === '--check-against') { const v = val(); if (v === undefined) return fail('--check-against needs a path'); o.checkAgainst = v; }
    else if (k === '--sample') { const v = Number(val()); if (!Number.isInteger(v) || v < 1) return fail('--sample must be a positive integer'); o.sample = v; }
    else return fail(`unknown argument ${k}`);
  }
  if (!SPLITS.includes(o.split)) return fail(`--split must be one of ${SPLITS.join(', ')}`);
  if (o.split === 'heldout') {
    if (o.set !== null && o.set !== 'all' && o.set !== 'l3h') return fail('--set with --split heldout is all (every held-out row) or l3h (the held-out L3 plants)');
    if (o.set === null) o.set = 'all';
  } else {
    if (o.set === null) o.set = 'erasure';
    if (!DEV_SETS.includes(o.set)) return fail(`--set must be one of ${DEV_SETS.join(', ')}`);
  }
  if (o.levels === null) o.levels = o.split === 'dev' && o.set === 'erasure' ? ['-O2', '-O0'] : ['-O2'];
  if (o.levels.length === 0 || !o.levels.every((l) => LEVELS_OK.includes(l))) return fail(`--levels must be a comma list of ${LEVELS_OK.join(' ')}`);
  if (o.checkAgainst !== null && !o.check) return fail('--check-against needs --check');
  return o;
}

/**
 * The rows a run compiles, from a corpus-v1 manifest object.
 * heldout: every row with split 'heldout', reduced to {id, path, pathBase, fn}.
 * dev erasure: split dev, origin r2, fam erasure. dev negatives: fam authz or configguard.
 * (l3 and probe are not manifest sets: run-sensor.mjs builds them.)
 */
export function selectRows(manifest, { split, set }) {
  if (!manifest || !Array.isArray(manifest.rows)) throw new Error('manifest has no rows');
  const pick = (r) => ({ id: r.id, path: r.path, pathBase: r.pathBase, fn: r.fn });
  let rows;
  if (split === 'heldout') rows = manifest.rows.filter((r) => r.split === 'heldout');
  else if (split === 'dev' && set === 'erasure') rows = manifest.rows.filter((r) => r.split === 'dev' && r.origin === 'r2' && r.fam === 'erasure');
  else if (split === 'dev' && set === 'negatives') rows = manifest.rows.filter((r) => r.split === 'dev' && r.origin === 'r2' && (r.fam === 'authz' || r.fam === 'configguard'));
  else throw new Error(`no manifest selection for split ${split}, set ${set}`);
  const out = rows.map(pick);
  for (const r of out) {
    if (typeof r.id !== 'string' || typeof r.path !== 'string' || typeof r.fn !== 'string' || !r.fn) throw new Error(`manifest row without id/path/fn: ${JSON.stringify(r.id)}`);
  }
  const ids = new Set();
  for (const r of out) { if (ids.has(r.id)) throw new Error(`duplicate id ${r.id}`); ids.add(r.id); }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * Where a row's file is: under LAB when pathBase is 'lab' or the path starts
 * with gw-corpus/, otherwise under the repository. Returns {where, rel}; the
 * runner joins it with the actual root (so this stays pure).
 */
export function rowLocation(row) {
  const p = String(row.path);
  if (p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || p.split(/[\\/]/).includes('..')) throw new Error(`refusing a path that is absolute or climbs: ${p}`);
  if (row.pathBase === 'lab' || p.startsWith('gw-corpus/')) return { where: 'lab', rel: p };
  return { where: 'repo', rel: p };
}

const sha = (s) => createHash('sha256').update(s).digest('hex');

/** Deterministic sample of n keys: ordered by sha256 of the key. */
export function sampleKeys(keys, n) {
  return [...keys].sort((a, b) => { const x = sha(a), y = sha(b); return x < y ? -1 : x > y ? 1 : 0; }).slice(0, n);
}
