/**
 * L2' packet selection, pure (prereg-stage1.json l2prime). Labels, key entries
 * and plant records in; cells, plant edits, cell ids and batches out. The
 * runner (build-l2prime.mjs) reads the lab, compiles and writes.
 *
 * This file is in the corpus lane, which the fence exempts: it names the call
 * it rewrites (memset -> explicit_bzero) because it builds a test set.
 */
import { createHash } from 'node:crypto';
import { byStr } from './common.mjs';

export const KEY_SCHEMA = 'gw-l2p-key-v1';
export const ORIGINS = Object.freeze(['d2', 'census']);
const rep = (n, xs) => Array.from({ length: n }, () => xs).flat();
/** Per origin: c2, g2 x 8, then c0, g0 x 2. */
export const SLOTS = Object.freeze([
  ...rep(8, [['clang-18', '-O2'], ['gcc-13', '-O2']]),
  ...rep(2, [['clang-18', '-O0'], ['gcc-13', '-O0']]),
]);
export const NO_BUILTIN_TOGGLE = Object.freeze({ 'clang-18': '-fno-builtin-memset', 'gcc-13': '-U_FORTIFY_SOURCE -fno-builtin-memset' });
export const NO_BUILTIN_SLOTS = Object.freeze([['clang-18', '-O2'], ['gcc-13', '-O2'], ['clang-18', '-O2'], ['gcc-13', '-O2']]);
export const BZERO_SLOTS = Object.freeze([['clang-18', '-O2'], ['gcc-13', '-O2']]);
export const DELETED_SLOTS = Object.freeze([['clang-18', '-O2'], ['gcc-13', '-O2'], ['clang-18', '-O2'], ['gcc-13', '-O2'], ['clang-18', '-O0'], ['gcc-13', '-O0']]);
export const BATCHES = 4;

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

/** Erasers that are compiled: not inactiveBranch, with a statement id. */
export function activeErasers(label) {
  return (label?.erasers ?? []).filter((e) => !e.inactiveBranch && typeof e.stmtId === 'string');
}

/** [begin, end) byte range of a statement id 'b-e' or 'b-e~k'. */
export function stmtRange(stmtId) {
  const m = /^(\d+)-(\d+)(?:~\d+)?$/.exec(stmtId ?? '');
  if (!m) throw new Error(`bad statement id ${stmtId}`);
  const b = Number(m[1]), e = Number(m[2]);
  if (!(e > b)) throw new Error(`empty statement range ${stmtId}`);
  return [b, e];
}

/**
 * Population: held-out label rows (origin d2 or census) with >= 1 active
 * eraser, joined to their key entry. group = d2 spelling / census task.
 */
export function population(labels, keyEntries) {
  const out = [];
  for (const l of labels) {
    if (!ORIGINS.includes(l.origin)) continue;
    const act = activeErasers(l);
    if (!act.length) continue;
    const e = keyEntries[l.fileId];
    if (!e) throw new Error(`${l.fileId}: no key entry`);
    if (e.origin !== l.origin) throw new Error(`${l.fileId}: label origin ${l.origin} != key origin ${e.origin}`);
    const group = l.origin === 'd2' ? e.spelling : e.task;
    if (!group) throw new Error(`${l.fileId}: no ${l.origin === 'd2' ? 'spelling' : 'task'} in the key entry`);
    out.push({ fileId: l.fileId, origin: l.origin, id: e.id, sha256: e.sha256, path: e.path, fn: l.fn ?? e.fn, group, erasers: act });
  }
  return out;
}

const fileOrder = (a, b) => byStr(a.sha256, b.sha256) || byStr(a.fileId, b.fileId);

/** The 40 sampled cells (20 per origin), in slot order. `used` is filled. */
export function sampleCells(pop, used = new Set()) {
  const cells = [];
  for (const origin of ORIGINS) {
    const files = pop.filter((p) => p.origin === origin).sort(fileOrder);
    const groupUse = new Map();
    for (const [compiler, level] of SLOTS) {
      let best = null;
      for (const f of files) {
        if (used.has(f.fileId)) continue;
        const u = groupUse.get(f.group) ?? 0;
        if (best === null || u < best.u) best = { f, u };
      }
      if (!best) throw new Error(`${origin}: ran out of files for slot ${compiler} ${level}`);
      used.add(best.f.fileId);
      groupUse.set(best.f.group, best.u + 1);
      cells.push({ kind: 'sampled', file: best.f, compiler, level, toggle: '' });
    }
  }
  return cells;
}

/** Split an argument list at depth-0 commas, skipping string and char literals. */
export function splitArgs(s) {
  const args = [];
  let depth = 0, cur = '', i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < s.length && s[j] !== c) j += s[j] === '\\' ? 2 : 1;
      if (j >= s.length) return null;
      cur += s.slice(i, j + 1); i = j + 1; continue;
    }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') { depth--; if (depth < 0) return null; }
    if (c === ',' && depth === 0) { args.push(cur.trim()); cur = ''; i++; continue; }
    cur += c; i++;
  }
  if (depth !== 0) return null;
  args.push(cur.trim());
  return args;
}

/**
 * The three argument texts of a statement that is a single direct call
 * `[(void)] memset(a, b, c);`, or null.
 */
export function directMemsetArgs(text) {
  const m = /^\s*(?:\(\s*void\s*\)\s*)?memset\s*\(([\s\S]*)\)\s*;\s*$/.exec(text);
  if (!m) return null;
  const args = splitArgs(m[1]);
  if (!args || args.length !== 3 || args.some((a) => a === '')) return null;
  return args;
}

export const isZeroArg = (a) => /^(?:0+|0[xX]0+|'\\0')$/.test(a.trim());

/** Plant eligibility: exactly one active eraser, a direct memset call. */
export function eligibility(file, srcBytes) {
  if (file.erasers.length !== 1) return null;
  const [b, e] = stmtRange(file.erasers[0].stmtId);
  const text = srcBytes.subarray(b, e).toString('utf8');
  const args = directMemsetArgs(text);
  if (!args) return null;
  return { args, zero: isZeroArg(args[1]), range: [b, e] };
}

/**
 * Replace the eraser statement [b, e) by `explicit_bzero(OBJ, N);`. Returns the
 * new bytes and the replaced statement's 1-based line range in them.
 */
export function toExplicitBzero(srcBytes, range, args) {
  const [b, e] = range;
  const stmt = `explicit_bzero(${args[0]}, ${args[2]});`;
  const out = Buffer.concat([srcBytes.subarray(0, b), Buffer.from(stmt, 'utf8'), srcBytes.subarray(e)]);
  const line = srcBytes.subarray(0, b).toString('utf8').split('\n').length;
  return { bytes: out, beginLine: line, endLine: line, text: stmt, stmtRange: [b, b + Buffer.byteLength(stmt)] };
}

export function cellId({ kind, fileId, compiler, level, toggle = '' }) {
  return 'c' + sha256(['gw-l2p-v1', kind, fileId, compiler, level, toggle].join('\0')).slice(0, 10);
}

/** Cells by cellId, dealt round-robin to batches 1..n. */
export function dealBatches(cells, n = BATCHES) {
  const sorted = [...cells].sort((a, b) => byStr(a.cellId, b.cellId));
  const ids = new Set(sorted.map((c) => c.cellId));
  if (ids.size !== sorted.length) throw new Error('duplicate cell id');
  return sorted.map((c, i) => ({ ...c, batch: (i % n) + 1 }));
}

/** The eraser list a reader sees: numbered, with the statement text. */
export function shownErasers(erasers, srcBytes) {
  return erasers.map((er, i) => {
    const [b, e] = stmtRange(er.stmtId);
    return { n: i + 1, beginLine: er.beginLine, endLine: er.endLine, object: er.object, text: srcBytes.subarray(b, e).toString('utf8') };
  });
}
