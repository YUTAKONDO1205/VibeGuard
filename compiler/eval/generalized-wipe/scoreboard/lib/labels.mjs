/**
 * Labels and the cluster map, as the scoring modules use them. Pure: parsed
 * files are passed in.
 *
 *   L1a   dev labels-dev.json; held-out labels-v1.json + the packet key
 *         (fileId -> manifest id). Erasers with inactiveBranch true are not
 *         compiled and are left out of every task (counted).
 *   L2    noninterference's own success-profile class of a stock as-written cell:
 *         RESIDUE = lost, NONE / FRAGMENT = kept, anything else = no label (O4).
 *   L2'   held-out hand reading: label kept | lost; no-label and any cell with a
 *         toggle are left out (the plants are not labels).
 *   L4    dev: labels-l4.json secretObjects names. Held-out D2: the source file's
 *         names plus plantedTruth.object. Census: none.
 */
import { cellKey } from '../../fate-ledger/lib/readings.mjs';
import { plantsOf } from '../../fate-ledger/lib/args.mjs';

export { cellKey, plantsOf };

export const COMPILERS = Object.freeze(['clang-18', 'gcc-13']);
export const LEVELS = Object.freeze(['-O0', '-O2']);

const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** id -> cluster (manifest scenario; census rows carry their task there). */
export function clusterMap(manifest) {
  const m = new Map();
  for (const r of (manifest && manifest.rows) || []) m.set(r.id, r.scenario != null ? String(r.scenario) : `file:${r.id}`);
  return m;
}

/** id -> manifest row. */
export const manifestIndex = (manifest) => new Map(((manifest && manifest.rows) || []).map((r) => [r.id, r]));

const eraserOf = (x) => ({
  beginLine: Number.isFinite(x.beginLine) ? x.beginLine : null,
  endLine: Number.isFinite(x.endLine) ? x.endLine : null,
  object: x.object ?? null,
  stmtId: x.stmtId || null,
});

/** Dev L1a: [{id, origin, fn, erasers, inactive}]. */
export function l1aDev(labelsDev) {
  return ((labelsDev && labelsDev.labels) || []).map((l) => {
    const all = l.erasers || [];
    const act = all.filter((e) => e.inactiveBranch !== true);
    return { id: l.id, origin: 'r2', fn: l.fn, erasers: act.map(eraserOf), inactive: all.length - act.length, inactiveErasers: all.filter((e) => e.inactiveBranch === true).map(eraserOf) };
  }).sort(byId);
}

/** Held-out L1a with line ranges: {labels, problems}. */
export function l1aHeldout(labelsV1, key) {
  const problems = [];
  const entries = (key && key.entries) || {};
  const out = [];
  for (const l of (labelsV1 && labelsV1.labels) || []) {
    if (l.split !== 'heldout') continue;
    const e = entries[l.fileId];
    if (!e || typeof e.id !== 'string') { problems.push(`L1a label ${l.fileId}: not in the packet key`); continue; }
    const all = Array.isArray(l.erasers) ? l.erasers : [];
    const act = all.filter((x) => x.inactiveBranch !== true);
    out.push({
      id: e.id, origin: l.origin || e.origin || null, fn: l.fn || e.fn || null,
      erasers: act.map(eraserOf), inactive: all.length - act.length,
      inactiveErasers: all.filter((x) => x.inactiveBranch === true).map(eraserOf),
      uncertain: l.uncertain ?? null, adjudicated: l.adjudicated ?? null,
    });
  }
  const seen = new Set();
  for (const l of out) { if (seen.has(l.id)) problems.push(`two held-out L1a labels for ${l.id}`); seen.add(l.id); }
  return { labels: out.sort(byId), problems };
}

/** The noninterference stock as-written cells of the success (or another) profile. */
export const stockCells = (cells, profile = 'success') => (cells || []).filter((r) => (r.variant === 'w' || r.variant === undefined) && (r.arm === 'stock' || r.arm === undefined) && r.profile === profile);

export const niClassReading = (cls) => (cls === 'RESIDUE' ? 'lost' : cls === 'NONE' || cls === 'FRAGMENT' ? 'kept' : 'unanswered');

/** L2: cellKey -> 'lost' | 'kept' (cells with no label are absent). */
export function l2Labels(cells) {
  const m = new Map();
  for (const r of stockCells(cells, 'success')) {
    const lab = niClassReading(r.class);
    if (lab !== 'unanswered') m.set(cellKey(r.id, r.compiler, r.level), lab);
  }
  return m;
}

/** L2': {labels: cellKey -> label, rows: [...], counts} */
export function l2PrimeLabels(file) {
  const m = new Map();
  const counts = { total: 0, kept: 0, lost: 0, noLabel: 0, toggled: 0, duplicate: 0 };
  for (const l of (file && file.labels) || []) {
    counts.total++;
    if (l.toggle) { counts.toggled++; continue; }
    if (l.label !== 'kept' && l.label !== 'lost') { counts.noLabel++; continue; }
    const k = cellKey(l.id, l.compiler, l.level);
    if (m.has(k)) { counts.duplicate++; continue; }
    m.set(k, l.label);
    counts[l.label]++;
  }
  return { labels: m, counts };
}

/** Dev L4 truth: id -> Set of secret object names. */
export function l4Dev(labelsL4) {
  const m = new Map();
  for (const l of (labelsL4 && labelsL4.labels) || []) m.set(l.id, new Set((l.secretObjects || []).map((o) => o.name).filter(Boolean)));
  return m;
}

/** Held-out L4 truth for D2 files: id -> Set (source's L4 names + plantedTruth.object). */
export function l4HeldoutD2(manifest, labelsL4) {
  const dev = l4Dev(labelsL4);
  const m = new Map();
  const problems = [];
  for (const r of (manifest && manifest.rows) || []) {
    if (r.split !== 'heldout' || r.origin !== 'd2') continue;
    const names = new Set(dev.get(r.sourceId) || []);
    if (r.plantedTruth && r.plantedTruth.object) names.add(r.plantedTruth.object);
    if (!dev.has(r.sourceId)) problems.push(`D2 ${r.id}: source ${r.sourceId} has no L4 row`);
    m.set(r.id, names);
  }
  return { truth: m, problems };
}

/** Line ranges intersect (inclusive). */
export const linesMeet = (a0, a1, b0, b1) => a0 != null && a1 != null && b0 != null && b1 != null && a0 <= b1 && b0 <= a1;
