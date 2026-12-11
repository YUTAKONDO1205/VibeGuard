/**
 * Argument parsing and row selection of run-knockout.mjs. Pure.
 *
 * Row selection reads ONLY {id, path, pathBase, fn} (and, for dev, origin /
 * scenario / fam / sha256) from corpus-v1 rows. A held-out row's planted truth
 * is never copied: selectRows builds each returned row field by field.
 */
import { createHash } from 'node:crypto';

export const SPLITS = Object.freeze(['dev', 'heldout']);

export function usageError(msg) {
  const e = new Error(msg);
  e.exitCode = 4;
  return e;
}

/**
 * @returns {{split, conc, check, n, rows, ids, limit, manifest, dryRun, out}}
 * Throws an Error with exitCode 4 on a bad argument.
 */
export function parseArgs(argv) {
  const o = { split: 'dev', conc: null, check: false, n: 10, rows: null, ids: null, limit: null, manifest: null, dryRun: false, out: null };
  const need = (i) => { if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw usageError(`${argv[i]} needs a value`); return argv[i + 1]; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--split') { o.split = need(i); i++; }
    else if (a === '--conc') { o.conc = Number(need(i)); i++; }
    else if (a === '--check') o.check = true;
    else if (a === '--n') { o.n = Number(need(i)); i++; }
    else if (a === '--rows') { o.rows = need(i); i++; }
    else if (a === '--ids') { o.ids = need(i).split(',').map((x) => x.trim()).filter(Boolean); i++; }
    else if (a === '--limit') { o.limit = Number(need(i)); i++; }
    else if (a === '--manifest') { o.manifest = need(i); i++; }
    else if (a === '--out') { o.out = need(i); i++; }
    else if (a === '--dry-run') o.dryRun = true;
    else throw usageError(`unknown argument ${a}`);
  }
  if (!SPLITS.includes(o.split)) throw usageError(`--split must be one of ${SPLITS.join(', ')}`);
  if (o.conc !== null && !(Number.isInteger(o.conc) && o.conc >= 1)) throw usageError('--conc must be a positive integer');
  if (!(Number.isInteger(o.n) && o.n >= 1)) throw usageError('--n must be a positive integer');
  if (o.limit !== null && !(Number.isInteger(o.limit) && o.limit >= 1)) throw usageError('--limit must be a positive integer');
  if (!o.check && !o.dryRun && o.conc === null) throw usageError('--conc is required (pass the lane\'s worker count explicitly)');
  if (o.check && o.split !== 'dev') throw usageError('--check recomputes dev rows only');
  return o;
}

/** Is this corpus-v1 path under the lab? (pathBase "lab", or a path starting with gw-corpus/) */
export const isLabPath = (row) => row.pathBase === 'lab' || String(row.path || '').startsWith('gw-corpus/');

/**
 * The rows a split runs on.
 * dev:     origin r2 rows of split "dev" (the 720 r2 files)
 * heldout: every row of split "heldout"; only id, path, pathBase, fn are kept
 */
export function selectRows(manifest, split, { ids = null, limit = null } = {}) {
  const rows = Array.isArray(manifest) ? manifest : manifest.rows;
  if (!Array.isArray(rows)) throw new Error('manifest has no rows');
  let out;
  if (split === 'dev') {
    out = rows.filter((r) => r.split === 'dev' && r.origin === 'r2').map((r) => ({
      id: r.id, path: r.path, pathBase: r.pathBase || 'repo', fn: r.fn,
      origin: r.origin, scenario: r.scenario, fam: r.fam, model: r.model, framing: r.framing, sha256: r.sha256,
    }));
  } else if (split === 'heldout') {
    out = rows.filter((r) => r.split === 'heldout').map((r) => ({ id: r.id, path: r.path, pathBase: r.pathBase || null, fn: r.fn }));
  } else throw new Error(`unknown split ${split}`);
  for (const r of out) if (!r.id || !r.path || !r.fn) throw new Error(`row ${r.id || '?'} lacks id, path or fn`);
  const seen = new Set();
  for (const r of out) { if (seen.has(r.id)) throw new Error(`duplicate id ${r.id}`); seen.add(r.id); }
  out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (ids) { const want = new Set(ids); out = out.filter((r) => want.has(r.id)); }
  if (limit) out = out.slice(0, limit);
  return out;
}

/** Absolute path of a row: lab rows under `lab`, the rest under `repo`. */
export function resolveRowPath(row, { repo, lab }) {
  const join = (a, b) => `${String(a).replace(/\/+$/, '')}/${b}`;
  if (isLabPath(row)) {
    if (!lab) throw usageError(`row ${row.id} is a lab path and LAB is not set`);
    return join(lab, row.path);
  }
  return join(repo, row.path);
}

const sha = (s) => createHash('sha256').update(s).digest('hex');

/**
 * The deterministic --check sample over (id, stmtId, compiler) units: units in
 * sha256 order of "id|stmtId|compiler", dealt round-robin over the classes so
 * that every class present is sampled.
 */
export function sampleUnits(units, n) {
  const byClass = new Map();
  for (const u of [...units].sort((a, b) => { const x = sha(`${a.id}|${a.stmtId}|${a.compiler}`), y = sha(`${b.id}|${b.stmtId}|${b.compiler}`); return x < y ? -1 : x > y ? 1 : 0; })) {
    if (!byClass.has(u.class)) byClass.set(u.class, []);
    byClass.get(u.class).push(u);
  }
  const keys = [...byClass.keys()].sort();
  const out = [];
  for (let r = 0; out.length < n; r++) {
    let added = false;
    for (const k of keys) { const g = byClass.get(k); if (r < g.length && out.length < n) { out.push(g[r]); added = true; } }
    if (!added) break;
  }
  return out;
}
