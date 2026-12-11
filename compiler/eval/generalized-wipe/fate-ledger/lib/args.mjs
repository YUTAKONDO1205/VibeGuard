/**
 * Arguments, input layout and row selection of run-fate-ledger.mjs. Pure: no
 * file is read here (manifests and label files are passed in), so the tests
 * exercise the held-out path on synthetic inputs.
 *
 * Held-out manifest rows: only `id` and `fn` are taken. Held-out labels: only
 * the fields the T2 / C1 readings need (fileId -> manifest id, erasers).
 */

export const SPLITS = Object.freeze(['dev', 'heldout']);
export const LEVELS_OK = Object.freeze(['-O0', '-O1', '-O2', '-O3', '-Os']);
export const COMPILER = 'clang-18';

export class ArgError extends Error {
  constructor(msg) { super(msg); this.exitCode = 4; }
}

/**
 *   --split dev|heldout   default dev
 *   --levels -O2[,-O0]    held-out only; the cells to read (default -O2: what the
 *                         held-out final-store and sensor runs produce by default)
 *   --manifest PATH       another corpus-v1 manifest (tests)
 *   --check               dev only: recompute, compare with data/dev-summary.json
 *                         and the lab rows, write nothing
 */
export function parseArgs(argv) {
  const o = { split: 'dev', levels: null, manifest: null, check: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const val = () => {
      if (i + 1 >= argv.length || String(argv[i + 1]).startsWith('--')) throw new ArgError(`${k} needs a value`);
      return argv[++i];
    };
    if (k === '--split') o.split = val();
    else if (k === '--levels') o.levels = val().split(',').map((x) => x.trim()).filter(Boolean);
    else if (k === '--manifest') o.manifest = val();
    else if (k === '--check') o.check = true;
    else throw new ArgError(`unknown argument ${k}`);
  }
  if (!SPLITS.includes(o.split)) throw new ArgError(`--split must be one of ${SPLITS.join(', ')}`);
  if (o.split === 'dev' && o.levels !== null) throw new ArgError('--levels is a held-out option (the dev cells are fixed by the inputs: see README)');
  if (o.check && o.split !== 'dev') throw new ArgError('--check is dev-only');
  if (o.levels === null) o.levels = o.split === 'heldout' ? ['-O2'] : null;
  if (o.levels && (o.levels.length === 0 || !o.levels.every((l) => LEVELS_OK.includes(l)))) throw new ArgError(`--levels must be a comma list of ${LEVELS_OK.join(' ')}`);
  return o;
}

/**
 * The sets of a split and where their inputs are (paths relative to LAB).
 * fsDir(level) and bsDir are directories; `files` is filled by the runner.
 */
export function setsOf(split, levels = null) {
  const tag = (l) => l.replace(/^-/, '');
  if (split === 'dev') {
    return [
      { set: 'erasure', levels: ['-O2', '-O0'], fsDir: (l) => `gw-final-store/r2-${tag(l)}`, bsDir: 'gw-buffer-sensor/dev/erasure' },
      { set: 'negatives', levels: ['-O2'], fsDir: (l) => `gw-final-store/r2-${tag(l)}`, bsDir: 'gw-buffer-sensor/dev/negatives' },
      { set: 'l3', levels: ['-O2'], fsDir: (l) => `gw-final-store/l3-${tag(l)}`, bsDir: 'gw-buffer-sensor/dev/l3' },
    ];
  }
  const lv = levels || ['-O2'];
  return [
    { set: 'heldout', levels: lv, fsDir: (l) => `gw-final-store/heldout-${tag(l)}`, bsDir: 'gw-buffer-sensor/heldout/all' },
    { set: 'l3h', levels: lv, fsDir: (l) => `gw-final-store/l3h-${tag(l)}`, bsDir: 'gw-buffer-sensor/heldout/l3h' },
  ];
}

/** The other inputs of a split (relative to LAB, except the tracked ones). */
export function inputsOf(split) {
  if (split === 'dev') {
    return {
      koRows: 'gw-knockout/ko-rows.jsonl',
      rankRows: 'gw-secret-rank/rank-rows.jsonl',
      plants: 'gw-corpus/l3/truth.json',
      out: 'gw-fate-ledger/dev',
    };
  }
  return {
    koRows: 'gw-knockout/heldout/ko-rows.jsonl',
    rankRows: 'gw-secret-rank/heldout/rank-rows.jsonl',
    plants: 'gw-corpus/l3-heldout/truth.json',
    labels: 'gw-labels/labels-v1.json',
    labelKey: 'gw-corpus/label-packet-key.json',
    out: 'gw-fate-ledger/heldout',
  };
}

/** The secret-rank fold a split reads: dev, the leave-scenario-out fold of the file; held-out, the final model. */
export const foldOk = (split) => (split === 'dev' ? (f) => typeof f === 'string' && f.startsWith('LSO:') : (f) => f === 'heldout');

/**
 * Manifest rows of a split's file set, reduced to {id, fn}.
 * dev: 'erasure' (r2 erasure) or 'negatives' (r2 authz + configguard); heldout: every held-out row.
 */
export function manifestFiles(manifest, split, set) {
  if (!manifest || !Array.isArray(manifest.rows)) throw new Error('manifest has no rows');
  let rows;
  if (split === 'heldout') rows = manifest.rows.filter((r) => r.split === 'heldout');
  else if (set === 'erasure') rows = manifest.rows.filter((r) => r.split === 'dev' && r.origin === 'r2' && r.fam === 'erasure');
  else if (set === 'negatives') rows = manifest.rows.filter((r) => r.split === 'dev' && r.origin === 'r2' && (r.fam === 'authz' || r.fam === 'configguard'));
  else throw new Error(`no manifest selection for ${split}/${set}`);
  const out = rows.map((r) => ({ id: r.id, fn: r.fn }));
  for (const r of out) if (typeof r.id !== 'string' || typeof r.fn !== 'string' || !r.fn) throw new Error(`manifest row without id/fn: ${JSON.stringify(r.id)}`);
  const seen = new Set();
  for (const r of out) { if (seen.has(r.id)) throw new Error(`duplicate manifest id ${r.id}`); seen.add(r.id); }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** L3 plants of a truth file, reduced to what the readings use. */
export function plantsOf(truth) {
  if (!truth || !Array.isArray(truth.plants)) throw new Error('plants file has no plants');
  return truth.plants.map((p) => ({
    id: p.id, sourceId: p.sourceId, fn: p.fn, scenario: p.scenario || null,
    deletedObjects: [...new Set((p.deleted || []).flatMap((d) => d.objects || []))].sort(),
  })).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * Held-out L1a labels by manifest id.
 * @param {object} labelsV1   {labels: [{fileId, origin, split, fn, erasers: [{beginLine, endLine, object, stmtId, inactiveBranch}]}]}
 * @param {object} key        {entries: {<fileId>: {id, origin, ...}}}
 * @returns {{labels: {id, origin, fn, erasers, inactiveSkipped}[], problems: string[]}}
 */
export function heldoutLabels(labelsV1, key) {
  const problems = [];
  const entries = key && key.entries ? key.entries : {};
  const out = [];
  for (const l of (labelsV1 && labelsV1.labels) || []) {
    if (l.split !== 'heldout') continue;
    const e = entries[l.fileId];
    if (!e || typeof e.id !== 'string') { problems.push(`label ${l.fileId}: not in the packet key`); continue; }
    const all = Array.isArray(l.erasers) ? l.erasers : [];
    const active = all.filter((x) => x.inactiveBranch !== true).map((x) => ({ stmtId: x.stmtId || null, object: x.object ?? null }));
    out.push({ id: e.id, origin: l.origin || e.origin || null, fn: l.fn || e.fn || null, erasers: active, inactiveSkipped: all.length - active.length });
  }
  const seen = new Set();
  for (const l of out) { if (seen.has(l.id)) problems.push(`two held-out labels for ${l.id}`); seen.add(l.id); }
  return { labels: out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)), problems };
}

/** Dev labels (labels-dev.json) in the same shape. */
export function devLabels(labelsDev) {
  return (labelsDev.labels || []).map((l) => ({
    id: l.id, origin: 'r2', fn: l.fn,
    erasers: (l.erasers || []).filter((x) => x.inactiveBranch !== true).map((x) => ({ stmtId: x.stmtId || null, object: x.object ?? null })),
    inactiveSkipped: (l.erasers || []).filter((x) => x.inactiveBranch === true).length,
  })).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
