/**
 * Row selection from the corpus manifest (corpus-v1) and the runner's
 * arguments. Pure apart from nothing: the caller reads the files.
 *
 * Held-out: only `id`, `path`, `pathBase` and `fn` of a held-out row are read;
 * every other field (planted truth included) is dropped here, before anything
 * else sees the row.
 */

export const SPLITS = Object.freeze(['dev', 'heldout']);

/** Project a held-out row to the four fields the runner may use. */
export function heldoutRow(r) {
  return { id: r.id, path: r.path, pathBase: r.pathBase, fn: r.fn };
}

/**
 * Held-out rows of a parsed corpus-v1 manifest, sorted by id.
 * Throws on a malformed row (missing id/path/fn, unknown pathBase, or a
 * lab path that does not start with gw-corpus/).
 */
export function heldoutRows(manifest) {
  if (!manifest || !Array.isArray(manifest.rows)) throw new Error('manifest has no rows');
  const out = [];
  for (const r of manifest.rows) {
    if (!r || r.split !== 'heldout') continue;
    const h = heldoutRow(r);
    if (!h.id || !h.path || !h.fn) throw new Error(`held-out row without id/path/fn: ${JSON.stringify(h)}`);
    if (h.pathBase !== 'lab' && h.pathBase !== 'repo') throw new Error(`held-out row ${h.id}: unknown pathBase ${h.pathBase}`);
    if (h.pathBase === 'lab' && !h.path.startsWith('gw-corpus/')) throw new Error(`held-out row ${h.id}: lab path outside gw-corpus/`);
    out.push(h);
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * Where a row's file is: paths starting with gw-corpus/ (pathBase lab) resolve
 * under LAB, repo paths under the repository root. Pure: both roots are given.
 */
export function resolveRowPath(row, { lab, repo }) {
  if (row.pathBase === 'lab' || row.path.startsWith('gw-corpus/')) {
    if (!lab) { const e = new Error('LAB is not set'); e.exitCode = 4; throw e; }
    return `${lab.replace(/\/+$/, '')}/${row.path}`;
  }
  return `${repo.replace(/\/+$/, '')}/${row.path}`;
}

/** Parse the runner's argv. Throws an Error with exitCode 4 on a bad argument. */
export function parseArgs(argv) {
  const o = { split: 'dev', check: false, workers: 1, only: null, manifest: null };
  const bad = (m) => { const e = new Error(m); e.exitCode = 4; throw e; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { if (i + 1 >= argv.length) bad(`${a} needs a value`); return argv[++i]; };
    if (a === '--split') { o.split = val(); if (!SPLITS.includes(o.split)) bad(`--split must be one of ${SPLITS.join(', ')}`); }
    else if (a === '--check') o.check = true;
    else if (a === '--workers') { const n = Number(val()); if (!Number.isInteger(n) || n < 1) bad('--workers must be a positive integer'); o.workers = n; }
    else if (a === '--only') { o.only = val(); if (!['features', 't4', '8b', 'decl'].includes(o.only)) bad('--only must be features, t4, 8b or decl'); }
    else if (a === '--manifest') o.manifest = val();
    else bad(`unknown argument ${a}`);
  }
  if (o.check && o.split !== 'dev') bad('--check runs on the dev split only');
  if (o.split === 'heldout' && o.only) bad('--only is a dev-split option');
  return o;
}
