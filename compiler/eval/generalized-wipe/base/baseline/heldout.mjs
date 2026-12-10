/**
 * Arguments of run-baseline.mjs, and the held-out rows it reads. Pure.
 *
 * Held-out rows come from corpus/data/corpus-manifest.json (corpus-v1). Only
 * five fields of a held-out row are read: id, path, pathBase, fn, sha256.
 * selectHeldoutRows builds each returned row field by field, so a row's
 * plantedTruth (or anything else in it) never reaches the baseline code.
 *
 * Paths: a corpus-v1 path is repo-relative (pathBase "repo") or lab-relative
 * (pathBase "lab", or a path that starts with gw-corpus/). The same rule
 * resolves the paths of an L3 truth file (labPath, sourcePath).
 */

export const SPLITS = Object.freeze(['dev', 'heldout']);

export function usageError(msg) {
  const e = new Error(msg);
  e.exitCode = 4;
  return e;
}

/**
 * @returns {{split: string, conc: number, check: boolean, manifest: string|null, l3: string|null, out: string|null}}
 * Throws an Error with exitCode 4 on an argument it cannot act on.
 */
export function parseArgs(argv) {
  const o = { split: 'dev', conc: 8, check: false, manifest: null, l3: null, out: null };
  const need = (i) => {
    if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw usageError(`${argv[i]} needs a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--split') { o.split = need(i); i++; }
    else if (a === '--conc') { o.conc = Number(need(i)); i++; }
    else if (a === '--check') o.check = true;
    else if (a === '--manifest') { o.manifest = need(i); i++; }
    else if (a === '--l3') { o.l3 = need(i); i++; }
    else if (a === '--out') { o.out = need(i); i++; }
    else throw usageError(`unknown argument ${a}`);
  }
  if (!SPLITS.includes(o.split)) throw usageError(`--split must be one of ${SPLITS.join(', ')}`);
  if (!Number.isInteger(o.conc) || o.conc < 1) throw usageError('--conc must be a positive integer');
  if (o.check && o.split !== 'dev') throw usageError('--check recomputes the tracked dev file only');
  if (o.check && o.out) throw usageError('--check writes nothing; --out does not apply');
  if (o.manifest && o.split !== 'heldout') throw usageError('--manifest applies to --split heldout only (dev reads r2 directly)');
  return o;
}

/** Is this corpus path under the lab? */
export const isLabRel = (path, pathBase = null) => pathBase === 'lab' || String(path || '').startsWith('gw-corpus/');

/** Absolute path of a corpus path: lab paths under `lab`, the rest under `repo`. */
export function resolveRel(path, { pathBase = null, repo, lab }) {
  const join = (a, b) => `${String(a).replace(/[\\/]+$/, '')}/${b}`;
  if (isLabRel(path, pathBase)) {
    if (!lab) throw usageError(`${path} is a lab path and LAB is not set`);
    return join(lab, path);
  }
  if (pathBase !== null && pathBase !== 'repo') throw new Error(`unknown pathBase ${pathBase} for ${path}`);
  return join(repo, path);
}

/**
 * The held-out rows: every row of split "heldout", reduced to
 * {id, path, pathBase, fn, sha256}, sorted by id. Throws on a row without id,
 * path or fn, and on a duplicate id.
 */
export function selectHeldoutRows(manifest) {
  const rows = Array.isArray(manifest) ? manifest : manifest && manifest.rows;
  if (!Array.isArray(rows)) throw new Error('manifest has no rows');
  const out = rows.filter((r) => r && r.split === 'heldout').map((r) => ({
    id: r.id, path: r.path, pathBase: r.pathBase || null, fn: r.fn, sha256: r.sha256 || null,
  }));
  for (const r of out) if (!r.id || !r.path || !r.fn) throw new Error(`held-out row ${r.id || '?'} lacks id, path or fn`);
  const seen = new Set();
  for (const r of out) { if (seen.has(r.id)) throw new Error(`duplicate held-out id ${r.id}`); seen.add(r.id); }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * A message (an error's first line) made safe to record: every `<root>/` prefix
 * is dropped (so a lab or repository path becomes relative), and any other
 * absolute path under /home, /root, /mnt, /Users or /tmp (or a drive-letter
 * path) becomes `<path>`. An error from reading or compiling a file names it
 * absolutely; recorded as is, it would trip the absolute-path guard and the
 * run would write nothing.
 */
export function scrubPaths(text, roots = []) {
  let s = String(text).split('\\').join('/');
  for (const r of roots) {
    if (!r) continue;
    const n = String(r).split('\\').join('/').replace(/\/+$/, '');
    s = s.split(`${n}/`).join('');
  }
  return s.replace(/(?:[A-Za-z]:)?\/(?:home|root|mnt|Users|tmp)\/[^\s'":,)]*/g, '<path>');
}

/** May the held-out output be written at `outAbs`? Not inside the repository (it is never tracked). */
export function heldoutOutAllowed(outAbs, repo) {
  const norm = (p) => String(p).split('\\').join('/').replace(/\/+$/, '');
  const a = norm(outAbs), r = norm(repo);
  return a !== r && !a.startsWith(`${r}/`);
}

/**
 * How an input path is recorded in an output: lab-relative when it lies under
 * the lab, repo-relative when under the repository, else its last component.
 * Never absolute.
 */
export function recordedPath(abs, { repo, lab }) {
  const norm = (p) => String(p).split('\\').join('/').replace(/\/+$/, '');
  const a = norm(abs);
  for (const root of [lab, repo]) {
    if (!root) continue;
    const r = norm(root);
    if (a.startsWith(`${r}/`)) return a.slice(r.length + 1);
  }
  return a.slice(a.lastIndexOf('/') + 1);
}
