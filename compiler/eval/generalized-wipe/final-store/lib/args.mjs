/**
 * Argument parsing and row selection of run-final-store.mjs. Pure.
 *
 * Held-out rows are taken from corpus/data/corpus-manifest.json and reduced to
 * {id, path, pathBase, fn, sha256}: nothing else of a held-out row is read or
 * passed on (in particular not plantedTruth).
 */
import { isAbsolute, join } from 'node:path';

export const SPLITS = Object.freeze(['dev', 'heldout']);
export const DEV_SETS = Object.freeze(['r2', 'l3', 'cxx']);
/** Held-out sets: the sealed manifest rows, or the held-out L3 plants (LAB gw-corpus/l3-heldout; added in stage 3, an input path only). */
export const HELDOUT_SETS = Object.freeze(['heldout', 'l3h']);
export const LEVELS = Object.freeze(['-O0', '-O1', '-O2', '-O3', '-Os']);

export class ArgError extends Error {
  constructor(msg) { super(msg); this.exitCode = 4; }
}

/**
 * @param {string[]} argv  process.argv.slice(2)
 * @returns {{split, sets, level, conc, check, checkN, plugin, limit, ids, labels, manifest}}
 */
export function parseArgs(argv) {
  const o = { split: 'dev', sets: null, level: '-O2', conc: 1, check: false, plugin: null, limit: null, ids: null, checkN: 10, labels: null, manifest: null };
  const need = (i, flag) => {
    if (i + 1 >= argv.length || String(argv[i + 1]).startsWith('--')) throw new ArgError(`${flag} needs a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--split') { o.split = need(i, a); i++; }
    else if (a === '--set') { o.sets = need(i, a).split(',').map((s) => s.trim()).filter(Boolean); i++; }
    else if (a === '--level') { o.level = need(i, a); i++; }
    else if (a === '--conc') { o.conc = Number(need(i, a)); i++; }
    else if (a === '--plugin') { o.plugin = need(i, a); i++; }
    else if (a === '--limit') { o.limit = Number(need(i, a)); i++; }
    else if (a === '--ids') { o.ids = need(i, a).split(',').map((s) => s.trim()).filter(Boolean); i++; }
    else if (a === '--labels') { o.labels = need(i, a); i++; }
    else if (a === '--manifest') { o.manifest = need(i, a); i++; }
    else if (a === '--check') o.check = true;
    else if (a === '--check-n') { o.checkN = Number(need(i, a)); i++; }
    else throw new ArgError(`unknown argument ${a}`);
  }
  if (!SPLITS.includes(o.split)) throw new ArgError(`--split must be one of ${SPLITS.join(', ')}`);
  if (!LEVELS.includes(o.level)) throw new ArgError(`--level must be one of ${LEVELS.join(', ')}`);
  if (!Number.isInteger(o.conc) || o.conc < 1) throw new ArgError('--conc must be a positive integer');
  if (o.limit !== null && (!Number.isInteger(o.limit) || o.limit < 1)) throw new ArgError('--limit must be a positive integer');
  if (!Number.isInteger(o.checkN) || o.checkN < 1) throw new ArgError('--check-n must be a positive integer');
  if (o.labels && o.split !== 'heldout') throw new ArgError('--labels is used with --split heldout only (dev labels are read from labels/data)');
  if (o.manifest && o.split !== 'heldout') throw new ArgError('--manifest is used with --split heldout only');
  if (o.check && o.split !== 'dev') throw new ArgError('--check samples the dev split');
  if (o.split === 'heldout') {
    o.sets = o.sets || ['heldout'];
    if (o.sets.length !== 1 || !HELDOUT_SETS.includes(o.sets[0])) throw new ArgError(`--set with --split heldout must be one of ${HELDOUT_SETS.join(', ')}`);
    if (o.sets[0] === 'l3h' && (o.labels || o.manifest)) throw new ArgError('--labels and --manifest apply to the manifest rows, not to --set l3h');
  } else {
    o.sets = o.sets || [...DEV_SETS];
    for (const s of o.sets) if (!DEV_SETS.includes(s)) throw new ArgError(`--set must name ${DEV_SETS.join(', ')}`);
  }
  return o;
}

/** The plugin path: --plugin, else FS_PLUGIN. No default (no build path in a tracked file). */
export function pluginPath(o, env = {}) {
  const p = o.plugin || env.FS_PLUGIN || null;
  if (!p) throw new ArgError('the plugin path is not set: pass --plugin <libFinalStore.so> or set FS_PLUGIN');
  return p;
}

/**
 * The held-out rows of a corpus-manifest (corpus-v1), reduced to the fields the
 * runner needs. Throws when the manifest has no such rows or a row lacks a field.
 */
export function heldOutRows(manifest) {
  const rows = (manifest && Array.isArray(manifest.rows)) ? manifest.rows : null;
  if (!rows) throw new ArgError('the manifest has no rows');
  const out = [];
  for (const r of rows) {
    if (r.split !== 'heldout') continue;
    for (const k of ['id', 'path', 'fn']) if (typeof r[k] !== 'string' || !r[k]) throw new ArgError(`held-out row ${r.id || '?'} has no ${k}`);
    out.push({ id: r.id, path: r.path, pathBase: r.pathBase || null, fn: r.fn, sha256: r.sha256 || null });
  }
  if (out.length === 0) throw new ArgError('the manifest has no held-out rows');
  out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return out;
}

/** A manifest path, resolved: lab paths (pathBase 'lab', or starting with gw-corpus/) under LAB, else under the repo. */
export function resolveRowPath(row, { repo, lab }) {
  if (isAbsolute(row.path)) throw new ArgError(`row ${row.id}: absolute path in a manifest`);
  if (row.path.split(/[\\/]/).includes('..')) throw new ArgError(`row ${row.id}: '..' in a manifest path`);
  const isLab = row.pathBase === 'lab' || row.path.startsWith('gw-corpus/');
  if (isLab) {
    if (!lab) throw new ArgError(`row ${row.id} is a lab path and LAB is not set`);
    return join(lab, row.path);
  }
  return join(repo, row.path);
}

/** --ids and --limit applied to a list of rows (stable order). */
export function narrow(rows, { ids = null, limit = null } = {}) {
  let r = rows;
  if (ids) { const s = new Set(ids); r = r.filter((x) => s.has(x.id)); }
  if (limit) r = r.slice(0, limit);
  return r;
}
