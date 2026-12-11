/**
 * Row schemas, the input reader for phase B, corpus-manifest row selection, the
 * both-sides integrity checks, the --check sample and the phase-B tabulation.
 * Pure: no compiler, no lab; node:crypto and node:path only.
 *
 * toggle-v1 (one toggled with/without pair; written to LAB/gw-toggle-matrix/):
 *   { schema, phase, id, file, pathBase, sha256, fn, stmtId, stmtSpan: [b, e],
 *     compiler, level, toggleId, toggle, arm: 'list' | 'supplementary' | 'o0-invalid',
 *     restored: true | false | null, reason, verdict,
 *     w:  { key, toggle, level, exit, bodySha, controlHeld },
 *     ko: { key, toggle, level, exit, bodySha, controlHeld } }
 * stock-v1 (the stock classification of one statement on one compiler):
 *   { schema, phase, id, file, pathBase, sha256, fn, stmtId, stmtSpan, compiler,
 *     class, reason, kind4, kind5, cells: { o0w, o0ko, o2w, o2ko } (bodySha only),
 *     input?: the phase-B input row's class, when it gave one }
 * sentinel-v1 (per file x compiler x level x toggle: the as-written bytes sent
 *   down the knockout path; must be the w cell):
 *   { schema, phase, id, compiler, level, toggleId, toggle, wKey, sKey, wBodySha, sBodySha }
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { normToggle, NON_ERASURE_IDS } from './toggles.mjs';

export const TOGGLE_SCHEMA = 'toggle-v1';
export const STOCK_SCHEMA = 'stock-v1';
export const SENTINEL_SCHEMA = 'sentinel-v1';

const sha = (s) => createHash('sha256').update(s).digest('hex');

/** The cell-v1 fields a row keeps of one side. */
export function sideOf(cell) {
  if (!cell) return null;
  return { key: cell.key, toggle: cell.toggle, level: cell.level, exit: cell.exit, bodySha: cell.bodySha, controlHeld: cell.controlHeld };
}

// ---- integrity: the toggle is on BOTH sides -----------------------------------

/**
 * Problems of one toggle-v1 row. `expect` may carry wKey / koKey: the cache keys
 * recomputed by the runner from the bytes it meant to compile and the row's
 * toggle. A side compiled under another toggle has another key, whatever its
 * recorded toggle string says.
 */
export function pairProblems(row, expect = {}) {
  const p = [];
  const t = normToggle(row.toggle);
  if (!row.w || !row.ko) return ['side-missing'];
  if (normToggle(row.w.toggle) !== t) p.push('w-toggle');
  if (normToggle(row.ko.toggle) !== t) p.push('ko-toggle');
  if (row.w.level !== row.level) p.push('w-level');
  if (row.ko.level !== row.level) p.push('ko-level');
  if (expect.wKey && row.w.key !== expect.wKey) p.push('w-key');
  if (expect.koKey && row.ko.key !== expect.koKey) p.push('ko-key');
  return p;
}

/** Problems of one sentinel-v1 row: the as-written bytes down the knockout path must be the w compile. */
export function sentinelProblems(s) {
  const p = [];
  if (s.sKey !== s.wKey) p.push('sentinel-key');
  if (s.sBodySha !== s.wBodySha) p.push('sentinel-body');
  return p;
}

/**
 * Problems across a row set: per (id, compiler, level, toggle) one w compile, and
 * a sentinel that matches it.
 */
export function rowSetProblems(toggleRows, sentinels = []) {
  const out = [];
  const groups = new Map();
  for (const r of toggleRows) {
    for (const q of pairProblems(r)) out.push({ id: r.id, stmtId: r.stmtId, compiler: r.compiler, toggleId: r.toggleId, problem: q });
    const g = `${r.id}\0${r.compiler}\0${r.level}\0${normToggle(r.toggle)}`;
    if (!groups.has(g)) groups.set(g, new Set());
    if (r.w) groups.get(g).add(r.w.key);
  }
  for (const [g, keys] of groups) if (keys.size > 1) {
    const [id, compiler, level, toggle] = g.split('\0');
    out.push({ id, compiler, level, toggle, problem: 'w-key-varies' });
  }
  const sent = new Map(sentinels.map((s) => [`${s.id}\0${s.compiler}\0${s.level}\0${normToggle(s.toggle)}`, s]));
  for (const g of groups.keys()) {
    const s = sent.get(g);
    const [id, compiler, level, toggle] = g.split('\0');
    if (!s) { out.push({ id, compiler, level, toggle, problem: 'sentinel-missing' }); continue; }
    for (const q of sentinelProblems(s)) out.push({ id, compiler, level, toggle, problem: q });
  }
  return out;
}

/**
 * What a one-sided run (toggle on the as-written side only, knockout side stock)
 * would have read for this row: the toggled as-written body against the STOCK
 * knockout body of the same level, taken from the statement's stock-v1 row.
 * For a NULLIFIED statement the stock knockout body equals the stock as-written
 * body, so the one-sided reading degenerates to "does T change the function at
 * all"; it differs from the both-sides reading exactly where T changes code
 * outside the statement. null when either body is missing.
 */
export function oneSidedReading(row, stock) {
  if (!row || !stock || !stock.cells || !row.w || typeof row.w.bodySha !== 'string') return null;
  const ref = row.level === '-O0' ? stock.cells.o0ko : stock.cells.o2ko;
  return typeof ref === 'string' ? row.w.bodySha !== ref : null;
}

/** Counts, over toggle rows with a both-sides reading, of where a one-sided run would disagree. */
export function oneSidedDisagreements(toggleRows, stockRows) {
  const st = new Map(stockRows.map((s) => [`${s.id}\0${s.stmtId}\0${s.compiler}`, s]));
  const out = { rows: 0, disagree: 0, falseRestored: 0, falseNotRestored: 0, byToggle: {} };
  for (const r of toggleRows) {
    if (r.restored === null) continue;
    const one = oneSidedReading(r, st.get(`${r.id}\0${r.stmtId}\0${r.compiler}`));
    if (one === null) continue;
    out.rows++;
    const b = (out.byToggle[r.toggleId] ||= { rows: 0, disagree: 0 });
    b.rows++;
    if (one !== r.restored) { out.disagree++; b.disagree++; if (one) out.falseRestored++; else out.falseNotRestored++; }
  }
  return out;
}

// ---- phase-B input: idea 1's NULLIFIED statements ------------------------------

/**
 * Read LAB/gw-knockout/nullified-O2.json. The knockout lane had not published
 * its schema when this was written, so the reader states what it accepts:
 *   top level: an array, or an object holding the array under rows | statements
 *              | nullified | entries
 *   per entry: id (corpus id), stmtId (stmt-v1 id), and the compiler as
 *              compiler | cc, or a list compilers: [...], or a map
 *              byCompiler: {compiler: class}
 *   optional:  class | verdict | status (only NULLIFIED is kept), level (only
 *              -O2 is kept), sha256 (checked against the file), fn, filterF |
 *              F | passesF (boolean), stmt (a stmt-v1 entry: its byte range is
 *              checked against the statement found by stmtId), and any other
 *              scalar, kept under extra
 * The knockout lane's run-knockout.mjs writes {schema: 'ko-nullified-v1', rows:
 * [{id, file, fn, sha256, stmtId, compiler, filterF, objects, fReason, stmt}]}
 * (read from its source on 2026-12-09); that shape is covered by the above.
 * Returns {entries: [{id, stmtId, compiler, sha256, fn, filterF, inputClass,
 *          inputSpan, extra}], skipped: {reason: n}, total}.
 */
export function readNullified(json) {
  const arr = Array.isArray(json) ? json
    : (json && (json.rows || json.statements || json.nullified || json.entries)) || null;
  if (!Array.isArray(arr)) throw new Error('nullified input: no array at the top level or under rows/statements/nullified/entries');
  const entries = [], skipped = {};
  const skip = (why) => { skipped[why] = (skipped[why] || 0) + 1; };
  let total = 0;
  for (const e of arr) {
    if (!e || typeof e !== 'object') { total++; skip('not-an-object'); continue; }
    const pairs = [];
    if (e.byCompiler && typeof e.byCompiler === 'object') for (const [c, v] of Object.entries(e.byCompiler)) pairs.push([c, typeof v === 'string' ? v : (v && (v.class || v.verdict || v.status)) || null]);
    else if (Array.isArray(e.compilers)) for (const c of e.compilers) pairs.push([c, null]);
    else pairs.push([e.compiler || e.cc || null, null]);
    for (const [compiler, perClass] of pairs) {
      total++;
      if (typeof e.id !== 'string' || !e.id) { skip('no-id'); continue; }
      if (typeof e.stmtId !== 'string' || !e.stmtId) { skip('no-stmtId'); continue; }
      if (typeof compiler !== 'string' || !compiler) { skip('no-compiler'); continue; }
      const cls = perClass || e.class || e.verdict || e.status || null;
      if (cls !== null && cls !== 'NULLIFIED') { skip(`class:${cls}`); continue; }
      if (e.level !== undefined && e.level !== '-O2') { skip(`level:${e.level}`); continue; }
      const f = [e.filterF, e.F, e.passesF].find((x) => typeof x === 'boolean');
      const extra = {};
      for (const [k, v] of Object.entries(e)) {
        if (['id', 'stmtId', 'compiler', 'cc', 'compilers', 'byCompiler', 'class', 'verdict', 'status', 'level', 'sha256', 'fn', 'filterF', 'F', 'passesF', 'stmt', 'file', 'path'].includes(k)) continue;
        if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) extra[k] = v;
      }
      const span = e.stmt && Number.isInteger(e.stmt.beginOffset) && Number.isInteger(e.stmt.endOffset) ? [e.stmt.beginOffset, e.stmt.endOffset] : null;
      entries.push({ id: e.id, stmtId: e.stmtId, compiler, sha256: typeof e.sha256 === 'string' ? e.sha256 : null, fn: typeof e.fn === 'string' ? e.fn : null, filterF: f === undefined ? null : f, inputClass: cls, inputSpan: span, extra });
    }
  }
  // one entry per (id, stmtId, compiler)
  const seen = new Set(), uniq = [];
  for (const x of entries) { const k = `${x.id}\0${x.stmtId}\0${x.compiler}`; if (seen.has(k)) { skipped.duplicate = (skipped.duplicate || 0) + 1; continue; } seen.add(k); uniq.push(x); }
  return { entries: uniq, skipped, total };
}

// ---- corpus-manifest rows ------------------------------------------------------

export const SPLITS = Object.freeze(['dev', 'heldout']);

/**
 * The rows of one split of corpus/data/corpus-manifest.json. For the held-out
 * split ONLY id, path, pathBase and fn are read (the sealed rows' other fields,
 * planted truth above all, are never touched). Dev rows also carry fam,
 * scenario and origin for the tabulation.
 */
export function selectManifestRows(manifest, split) {
  if (!SPLITS.includes(split)) throw new Error(`unknown split ${split}`);
  const rows = manifest && Array.isArray(manifest.rows) ? manifest.rows : null;
  if (!rows) throw new Error('manifest has no rows array');
  const out = [];
  for (const r of rows) {
    if (r.split !== split) continue;
    const base = { id: r.id, path: r.path, pathBase: r.pathBase, fn: r.fn };
    if (split === 'dev') Object.assign(base, { fam: r.fam ?? null, scenario: r.scenario ?? null, origin: r.origin ?? null });
    else Object.assign(base, { fam: null, scenario: null, origin: null });
    out.push(base);
  }
  return out;
}

/** Where a row's file is: a path under gw-corpus/ (or pathBase 'lab') is under LAB, else under the repository. */
export function resolveRowPath(row, { repo, lab }) {
  if (typeof row.path !== 'string' || !row.path) throw new Error(`row ${row.id} has no path`);
  if (row.path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(row.path)) throw new Error(`row ${row.id} has an absolute path`);
  const underLab = row.path.startsWith('gw-corpus/') || row.pathBase === 'lab';
  if (underLab) {
    if (!lab) throw Object.assign(new Error('LAB is not set'), { exitCode: 4 });
    return join(lab, row.path);
  }
  return join(repo, row.path);
}

// ---- --check sample ------------------------------------------------------------

/**
 * Deterministic sample: round-robin over (toggleId, compiler) groups - ordered so
 * that consecutive groups alternate compilers - each group ordered by sha256 of
 * the row key.
 */
export function sampleRows(rows, n) {
  const key = (r) => sha(`${r.phase}\0${r.id}\0${r.stmtId}\0${r.compiler}\0${r.level}\0${normToggle(r.toggle)}\0${r.arm}`);
  const groups = new Map();
  for (const r of [...rows].filter((x) => x.restored !== null).sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0))) {
    const g = `${r.toggleId}\0${r.compiler}`;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(r);
  }
  const ks = [...groups.keys()].sort();
  const out = [];
  for (let i = 0; out.length < n; i++) {
    let added = false;
    for (const k of ks) { const g = groups.get(k); if (i < g.length && out.length < n) { out.push(g[i]); added = true; } }
    if (!added) break;
  }
  return out;
}

/** Fields of a row a fresh recompute must reproduce. */
export function checkDiff(row, fresh) {
  const d = [];
  if (fresh.w.bodySha !== row.w.bodySha) d.push('w.bodySha');
  if (fresh.ko.bodySha !== row.ko.bodySha) d.push('ko.bodySha');
  if (fresh.restored !== row.restored) d.push('restored');
  return d;
}

// ---- phase-B tabulation --------------------------------------------------------

export const setKey = (ids) => (ids.length ? ids.join(' & ') : 'none');

/**
 * Tabulate attribution records
 *   {id, stmtId, compiler, fam, kind4, kind5, wipe: 'wipe'|'non-wipe'|'unlabelled',
 *    filterF, restoring: [...], unanswered: [...], gated: bool}
 * Counts are over (statement, compiler) units unless said otherwise. The
 * success / refute numbers use gated compilers only (the spike gate passed).
 */
export function tabulate(attrs, { toggleIds = [] } = {}) {
  const perCompiler = {};
  const table = {};
  for (const a of attrs) {
    const pc = perCompiler[a.compiler] ||= { units: 0, gated: a.gated, byToggle: {}, restoringSets: {}, unrestored: 0, unanswered: 0, byWipe: {} };
    pc.units++;
    for (const t of toggleIds) pc.byToggle[t] ||= { restored: 0, notRestored: 0, unanswered: 0 };
    for (const t of a.restoring) (pc.byToggle[t] ||= { restored: 0, notRestored: 0, unanswered: 0 }).restored++;
    for (const t of a.unanswered) (pc.byToggle[t] ||= { restored: 0, notRestored: 0, unanswered: 0 }).unanswered++;
    for (const t of (a.notRestoring || [])) (pc.byToggle[t] ||= { restored: 0, notRestored: 0, unanswered: 0 }).notRestored++;
    const sk = setKey(a.restoring);
    pc.restoringSets[sk] = (pc.restoringSets[sk] || 0) + 1;
    if (!a.restoring.length) { if (a.unanswered.length) pc.unanswered++; else pc.unrestored++; }
    const w = pc.byWipe[a.wipe] ||= { units: 0, unrestored: 0, unanswered: 0 };
    w.units++;
    if (!a.restoring.length) { if (a.unanswered.length) w.unanswered++; else w.unrestored++; }
    const cell = ((table[a.compiler] ||= {})[`${a.kind4} x ${a.fam ?? 'unknown'}`] ||= {});
    cell[sk] = (cell[sk] || 0) + 1;
  }

  const main = thresholdCounts(attrs.filter((a) => a.gated));
  // Added in phase B (descriptive, no threshold of its own): the same counts on each
  // compiler alone, so the ungated compiler's numbers are in the summary too.
  const byCompilerCounts = {};
  for (const c of [...new Set(attrs.map((a) => a.compiler))].sort()) byCompilerCounts[c] = thresholdCounts(attrs.filter((a) => a.compiler === c));
  return { perCompiler, table, success: main.success, refute: main.refute, byCompilerCounts };
}

/** The prereg success / refute counts over a set of attribution records. */
function thresholdCounts(sub) {
  // success: >= 2 non-erasure assumptions each explaining >= 10 statements across >= 5 files
  const assumptions = {};
  for (const t of NON_ERASURE_IDS) {
    const stmts = new Set(), files = new Set();
    for (const a of sub) if (a.restoring.includes(t)) { stmts.add(`${a.id}\0${a.stmtId}`); files.add(a.id); }
    assumptions[t] = { statements: stmts.size, files: files.size, meets: stmts.size >= 10 && files.size >= 5 };
  }
  const meeting = Object.entries(assumptions).filter(([, v]) => v.meets).map(([k]) => k);
  const anyNonErasure = new Set();
  for (const a of sub) if (a.restoring.some((t) => NON_ERASURE_IDS.includes(t))) anyNonErasure.add(`${a.id}\0${a.stmtId}`);

  // `restoredBy` decides what counts as restored: any list toggle (the reading fixed
  // in phase A), or a non-erasure toggle only (added in phase B, descriptive).
  const unrestoredShare = (pred, restoredBy = (a) => a.restoring.length > 0) => {
    const u = sub.filter(pred);
    const answered = u.filter((a) => restoredBy(a) || !a.unanswered.length);
    const unrestored = answered.filter((a) => !restoredBy(a)).length;
    return { units: u.length, answered: answered.length, unrestored, share: answered.length ? unrestored / answered.length : null };
  };
  const isPrimary = (a) => a.wipe === 'non-wipe';
  const isSecondary = (a) => a.wipe === 'non-wipe' || (a.wipe === 'unlabelled' && a.fam && a.fam !== 'erasure');
  const byNonErasure = (a) => a.restoring.some((t) => NON_ERASURE_IDS.includes(t));
  const primary = unrestoredShare(isPrimary);
  const secondary = unrestoredShare(isSecondary);

  return {
    success: { assumptions, meeting, pass: meeting.length >= 2 },
    refute: {
      nonErasureStatementsExplained: anyNonErasure.size,
      nonErasureFilesExplained: new Set([...anyNonErasure].map((k) => k.split('\0')[0])).size,
      noNonErasureDeletion: anyNonErasure.size < 3,
      unrestoredNonWipe: {
        primary, secondary,
        refutedPrimary: primary.share !== null && primary.share > 0.8,
        refutedSecondary: secondary.share !== null && secondary.share > 0.8,
      },
      unrestoredNonWipeByNonErasureOnly: { primary: unrestoredShare(isPrimary, byNonErasure), secondary: unrestoredShare(isSecondary, byNonErasure) },
    },
  };
}
