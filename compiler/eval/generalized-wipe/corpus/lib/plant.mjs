/**
 * L3 plants, pure parts: which labelled files get an eraser deleted, and the
 * deletion itself (prereg-stage1.json l3). Run by plant-missing.mjs once the
 * L1a labels are frozen; nothing here reads or writes a file.
 */
import { byStr } from './common.mjs';

/** Accept `[{fileId, erasers}]` or `{labels: [...]}`; return the array, each eraser checked. */
export function readLabels(json) {
  const arr = Array.isArray(json) ? json : json?.labels;
  if (!Array.isArray(arr)) throw new Error('labels-v1: expected an array or {labels: [...]}');
  for (const l of arr) {
    if (typeof l.fileId !== 'string') throw new Error('labels-v1: an entry without fileId');
    if (!Array.isArray(l.erasers)) throw new Error(`labels-v1: ${l.fileId} has no erasers array`);
    for (const e of l.erasers) {
      if (!Number.isInteger(e.beginLine) || !Number.isInteger(e.endLine) || e.beginLine < 1 || e.endLine < e.beginLine) {
        throw new Error(`labels-v1: ${l.fileId} has a bad eraser range ${JSON.stringify(e)}`);
      }
    }
  }
  return arr;
}

/**
 * The plant set: packet files of origin r2 with a scenario and >= 1 eraser,
 * per scenario in sha256 order, `per` each.
 * @param {object[]} labels  readLabels output
 * @param {Record<string, object>} keyEntries  label-packet-key.json entries (fileId -> entry)
 * @param {number} per
 * @param {(fileId: string) => boolean} [skip]  files to pass over (e.g. failed to compile)
 */
export function selectPlants(labels, keyEntries, per = 6, skip = () => false) {
  const by = new Map();
  for (const l of labels) {
    const k = keyEntries[l.fileId];
    if (!k || k.origin !== 'r2' || !k.scenario || l.erasers.length === 0 || skip(l.fileId)) continue;
    if (!by.has(k.scenario)) by.set(k.scenario, []);
    by.get(k.scenario).push({ fileId: l.fileId, sha256: k.sha256, scenario: k.scenario, erasers: l.erasers });
  }
  const out = [];
  const shortfall = {};
  for (const scen of [...by.keys()].sort(byStr)) {
    const files = by.get(scen).sort((a, b) => byStr(a.sha256, b.sha256) || byStr(a.fileId, b.fileId));
    out.push(...files.slice(0, per));
    if (files.length < per) shortfall[scen] = per - files.length;
  }
  return { plants: out, shortfall };
}

/**
 * The held-out plant set (prereg-stage1.json l3heldout): packet files of
 * `origin` (default census) with >= 1 eraser that is not inactiveBranch,
 * grouped by task; tasks in name order, files by sha256; one per task in
 * turn until `total`.
 */
export function selectPlantsRoundRobin(labels, keyEntries, total = 60, { origin = 'census', skip = () => false } = {}) {
  const by = new Map();
  for (const l of labels) {
    const k = keyEntries[l.fileId];
    if (!k || k.origin !== origin || skip(l.fileId)) continue;
    if (!l.erasers.some((e) => !e.inactiveBranch)) continue;
    const g = k.task ?? k.scenario;
    if (!g) continue;
    if (!by.has(g)) by.set(g, []);
    by.get(g).push({ fileId: l.fileId, sha256: k.sha256, task: g, erasers: l.erasers });
  }
  const queues = [...by.keys()].sort(byStr).map((g) => by.get(g).sort((a, b) => byStr(a.sha256, b.sha256) || byStr(a.fileId, b.fileId)));
  const out = [];
  for (let round = 0; out.length < total && queues.some((q) => q.length > round); round++) {
    for (const q of queues) {
      if (out.length >= total) break;
      if (q.length > round) out.push(q[round]);
    }
  }
  return { plants: out, shortfall: out.length < total ? { total: total - out.length } : {} };
}

/** Merge overlapping or touching ranges, sorted. */
export function mergeRanges(erasers) {
  const s = [...erasers].sort((a, b) => a.beginLine - b.beginLine || a.endLine - b.endLine);
  const out = [];
  for (const e of s) {
    const last = out[out.length - 1];
    if (last && e.beginLine <= last.endLine) { last.endLine = Math.max(last.endLine, e.endLine); last.objects.push(e.object ?? null); }
    else out.push({ beginLine: e.beginLine, endLine: e.endLine, objects: [e.object ?? null] });
  }
  return out;
}

/**
 * Delete every eraser range: its first line becomes its own indentation plus
 * ';' (an empty statement, so an unbraced if/else keeps a body), the other
 * lines become empty. The line count does not change.
 * @returns {{text: string, deleted: {beginLine: number, endLine: number, objects: (string|null)[], text: string}[]}}
 */
export function deleteErasers(src, erasers) {
  const lines = src.split('\n');
  const deleted = [];
  for (const r of mergeRanges(erasers)) {
    if (r.endLine > lines.length) throw new Error(`eraser range ${r.beginLine}-${r.endLine} beyond ${lines.length} lines`);
    const text = lines.slice(r.beginLine - 1, r.endLine).join('\n');
    const indent = /^\s*/.exec(lines[r.beginLine - 1])[0];
    lines[r.beginLine - 1] = `${indent};`;
    for (let i = r.beginLine; i < r.endLine; i++) lines[i] = '';
    deleted.push({ ...r, text });
  }
  return { text: lines.join('\n'), deleted };
}
