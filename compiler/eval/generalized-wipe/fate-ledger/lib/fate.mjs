/**
 * The fate ledger of prereg.json experiments.idea7-fate-ledger. Pure: every
 * input is passed in already parsed; nothing here reads a file or compiles.
 *
 * Two inputs, both produced by other lanes and both clang-18 only:
 *
 *   final-store (idea 2)    start-of-pipeline facts of the target function:
 *                           per aggregate alloca {idx, name, bytes, escaped},
 *                           and the candidate rows (`rows`): the writes after
 *                           which nothing reads the object before its lifetime
 *                           ends or the function returns ("final overwrites").
 *   buffer-sensor (idea 5)  per aggregate alloca and (compiler, level), the
 *                           post-optimisation reading of the stock build
 *                           against the build with a reader at every lifetime
 *                           end: {object (census index), name, bytes, state,
 *                           stockPresent, sensorPresent, stockWrites,
 *                           sensorWrites, delta, onlyStock, ...}, and a file
 *                           record carrying the instrument controls.
 *
 * Unit. One row per (file, object, compiler, level). Neither input says which
 * exit a write belongs to: final-store's `after`/`must` sets pool every path
 * to every lifetime end, and buffer-sensor's `delta` is a multiset difference
 * over the whole function. So the finest unit the inputs give is the object,
 * and every row carries exit '*' (all exits pooled). `barriersPlaced` (the
 * number of lifetime ends the sensor read) is copied onto the row as the count
 * of exits that were pooled.
 *
 * Join. A final-store object and a buffer-sensor row are the same object when
 * the census index (final-store `idx`, buffer-sensor `object`) is equal AND the
 * name and the byte size agree. Both plugins number the aggregate allocas of
 * the target function in instruction order at pipeline start. Anything else is
 * a join problem and the row is `unknown`.
 *
 * Fates (closed vocabulary, exactly one per row), decided in this order:
 *
 *   unknown              an input needed for the decision is missing or did
 *                        not pass its own controls: no final-store record, it
 *                        failed, or the target function was not found; no
 *                        buffer-sensor record, it did not compile, or one of
 *                        its instrument controls (tagInert, namesInert,
 *                        controlHeld, censusAgrees) failed; the object is in one
 *                        input only, or the two disagree on name or size; or the
 *                        object has a final overwrite but the sensor did not
 *                        read it (state other than 'sensor', or no alloca in the
 *                        sensor build), so kept and deleted cannot be told apart.
 *   never-in-memory      buffer-sensor stockPresent === false: the stock
 *                        post-optimisation IR holds no alloca for the object
 *                        (promoted to registers, or removed). Its contents are
 *                        not in memory at any exit, whatever was written.
 *   handed-out           final-store escaped === true: the object's address was
 *                        stored to memory, captured by a callee in the unit, or
 *                        used by an instruction the plugin does not follow, so
 *                        code outside the function's own accesses may reach the
 *                        contents.
 *   left                 the object has no final overwrite in final-store's
 *                        rows: nothing writes it after its last read. (The
 *                        optimiser can only remove writes, so the stock build
 *                        has none either.)
 *   overwritten-deleted  it has a final overwrite, the sensor read it, and
 *                        delta > 0: a write that reaches the end of the
 *                        object's life is present only in the sensor build,
 *                        i.e. stock removed a final overwrite (on at least one
 *                        path; the exits are pooled).
 *   overwritten-kept     it has a final overwrite, the sensor read it, and
 *                        delta === 0: no final overwrite was removed.
 *
 * "Final overwrite" = a final-store candidate row of the object, after the
 * value-constant filter (valueConst === true), the pre-registered row set of
 * idea 2. `valueFilter: false` reads the unfiltered rows instead (reported, not
 * the headline). A candidate is a known write (store, fill/transfer, a callee
 * summarised as write-only: class 'W') or a call that receives the object and
 * whose effect is not known (class 'C'); a row records which classes its final
 * overwrites were, so a `overwritten-kept` that rests on unknown-effect calls
 * alone can be counted.
 *
 * Every row also lists the raw predicates that held before the order above
 * picked one (`predicates`), so a row where more than one fate applied is
 * visible (`byPrecedence: true`).
 */

export const FATE_SCHEMA = 'fate-v1';
export const FATES = Object.freeze(['overwritten-kept', 'overwritten-deleted', 'never-in-memory', 'handed-out', 'left', 'unknown']);
export const EXIT_ALL = '*';
export const SENSOR_CONTROLS = Object.freeze(['tagInert', 'namesInert', 'controlHeld', 'censusAgrees']);

/** Why a final-store file output cannot be used, or null. */
export function fsFileProblem(fsFile, fn) {
  if (!fsFile) return 'fs-record-missing';
  if (fsFile.ok !== true) return 'fs-not-compiled';
  if (fsFile.fnFound === false) return 'fs-fn-not-found';
  if (fn && fsFile.fn && fsFile.fn !== fn) return 'fs-fn-differs';
  if (!Array.isArray(fsFile.objects) || !Array.isArray(fsFile.rows)) return 'fs-record-malformed';
  return null;
}

/** Why a buffer-sensor file record cannot be used, or null. */
export function bsFileProblem(bsFile) {
  if (!bsFile) return 'sensor-record-missing';
  if (bsFile.compiled !== true) return 'sensor-not-compiled';
  if (bsFile.fnInStock === false || bsFile.fnInSensor === false) return 'sensor-fn-not-found';
  const failed = SENSOR_CONTROLS.filter((k) => bsFile[k] !== true);
  if (failed.length) return `sensor-control-failed:${failed.join(',')}`;
  return null;
}

/** The class of a final-store candidate row: 'C' (unknown effect) or 'W' (known write). */
export const rowClass = (r) => (r.unknown === true ? 'C' : 'W');

/** The final overwrites of one object (by census index) in a final-store file output. */
export function finalsOf(fsFile, objectIdx, { valueFilter = true } = {}) {
  const rows = fsFile && Array.isArray(fsFile.rows) ? fsFile.rows : [];
  return rows.filter((r) => r.objectIdx === objectIdx && (!valueFilter || r.valueConst === true));
}

/**
 * Pair the final-store objects with the buffer-sensor rows of one cell.
 * @returns {{idx, name, bytes, fs, bs, joinProblem}[]} sorted by idx
 */
export function joinObjects(fsObjects, bsRows) {
  const fs = new Map();
  const bs = new Map();
  const dup = new Set();
  for (const o of fsObjects || []) { if (fs.has(o.idx)) dup.add(`fs:${o.idx}`); fs.set(o.idx, o); }
  for (const r of bsRows || []) { if (bs.has(r.object)) dup.add(`bs:${r.object}`); bs.set(r.object, r); }
  const idxs = [...new Set([...fs.keys(), ...bs.keys()])].sort((a, b) => a - b);
  return idxs.map((idx) => {
    const f = fs.get(idx) || null;
    const b = bs.get(idx) || null;
    let joinProblem = null;
    if (dup.has(`fs:${idx}`) || dup.has(`bs:${idx}`)) joinProblem = 'join-duplicate-index';
    else if (!f) joinProblem = 'join-missing-in-final-store';
    else if (!b) joinProblem = 'join-missing-in-sensor';
    else if (f.name == null || f.name !== b.name) joinProblem = 'join-name-differs';
    else if (f.bytes !== b.bytes) joinProblem = 'join-size-differs';
    return { idx, name: f && f.name != null ? f.name : (b ? b.name : null), bytes: f ? f.bytes : (b ? b.bytes : null), fs: f, bs: b, joinProblem };
  });
}

/**
 * The fate of one (object, cell).
 * @param {object} p
 * @param {string|null} p.problem   a file-level or join problem (-> unknown)
 * @param {object|null} p.fsObj     the final-store object
 * @param {object|null} p.bsRow     the buffer-sensor row
 * @param {object[]} p.finals       its final overwrites (already filtered as the caller decides)
 * @returns {{fate, reason, predicates: string[], byPrecedence: boolean}}
 */
export function decideFate({ problem = null, fsObj = null, bsRow = null, finals = [] }) {
  if (problem) return { fate: 'unknown', reason: problem, predicates: ['unknown'], byPrecedence: false };
  const preds = [];
  const nim = bsRow.stockPresent === false;
  const handed = fsObj.escaped === true;
  const hasFinal = finals.length > 0;
  const sensed = bsRow.state === 'sensor' && bsRow.sensorPresent === true;
  if (nim) preds.push('never-in-memory');
  if (handed) preds.push('handed-out');
  let ow = null;
  if (!hasFinal) ow = 'left';
  else if (sensed) ow = Number(bsRow.delta) > 0 ? 'overwritten-deleted' : 'overwritten-kept';
  if (ow) preds.push(ow);
  const byPrecedence = preds.length > 1;
  if (nim) return { fate: 'never-in-memory', reason: null, predicates: preds, byPrecedence };
  if (handed) return { fate: 'handed-out', reason: null, predicates: preds, byPrecedence };
  if (ow) return { fate: ow, reason: null, predicates: preds, byPrecedence };
  return { fate: 'unknown', reason: `sensor-not-read:${bsRow.state}${bsRow.sensorPresent === true ? '' : ',no-sensor-alloca'}`, predicates: ['unknown'], byPrecedence: false };
}

/**
 * The ledger rows of one (file, compiler, level) cell.
 * @param {object} c
 * @param {string} c.fileId
 * @param {string} c.set
 * @param {string} c.fn
 * @param {string} c.compiler
 * @param {string} c.level
 * @param {object|null} c.fsFile    final-store per-file output (final-store-file-v1) or null
 * @param {object|null} c.bsFile    buffer-sensor sensor-file-v1 record or null
 * @param {object[]} c.bsRows       its sensor-v1 rows
 * @param {boolean} [c.valueFilter] default true (the pre-registered row set)
 */
export function ledgerRowsForCell({ fileId, set, fn, compiler, level, fsFile, bsFile, bsRows = [], valueFilter = true }) {
  const fsProblem = fsFileProblem(fsFile, fn);
  const bsProblem = bsFileProblem(bsFile);
  const fsObjects = fsProblem ? [] : fsFile.objects;
  const joined = joinObjects(fsObjects, bsRows);
  const base = { schema: FATE_SCHEMA, fileId, set, compiler, level, exit: EXIT_ALL };
  if (joined.length === 0) {
    if (!fsProblem && !bsProblem) return [];
    return [{ ...base, object: null, objectIdx: null, bytes: null, fate: 'unknown', reason: [fsProblem, bsProblem].filter(Boolean).join('+'),
      predicates: ['unknown'], byPrecedence: false, evidence: null }];
  }
  return joined.map((j) => {
    const problem = fsProblem || bsProblem || j.joinProblem;
    const finals = j.fs && !fsProblem ? finalsOf(fsFile, j.idx, { valueFilter }) : [];
    const finalsAll = j.fs && !fsProblem ? finalsOf(fsFile, j.idx, { valueFilter: false }) : [];
    const d = decideFate({ problem, fsObj: j.fs, bsRow: j.bs, finals });
    const b = j.bs || {};
    return {
      ...base,
      object: j.name,
      objectIdx: j.idx,
      bytes: j.bytes,
      fate: d.fate,
      reason: d.reason,
      predicates: d.predicates,
      byPrecedence: d.byPrecedence,
      evidence: {
        finals: finals.length,
        finalsUnfiltered: finalsAll.length,
        finalClasses: [...new Set(finals.map(rowClass))].sort(),
        escaped: j.fs ? j.fs.escaped === true : null,
        state: b.state ?? null,
        stockPresent: b.stockPresent ?? null,
        sensorPresent: b.sensorPresent ?? null,
        stockWrites: b.stockWrites ?? null,
        sensorWrites: b.sensorWrites ?? null,
        delta: b.delta ?? null,
        onlyStock: b.onlyStock ?? null,
        barriersPlaced: b.barriersPlaced ?? null,
      },
    };
  });
}

/** Structural check of a set of ledger rows: one row per key, every fate in the vocabulary. */
export function ledgerInvariants(rows) {
  const problems = [];
  const seen = new Set();
  for (const r of rows) {
    if (!FATES.includes(r.fate)) problems.push(`${r.fileId} ${r.level} ${r.object}: fate ${r.fate} outside the vocabulary`);
    const k = `${r.set}|${r.fileId}|${r.compiler}|${r.level}|${r.objectIdx}|${r.exit}`;
    if (seen.has(k)) problems.push(`duplicate ledger key ${k}`);
    seen.add(k);
  }
  return problems;
}

/** Count of rows per fate, every fate present (0 included). */
export function fateTally(rows) {
  const out = Object.fromEntries(FATES.map((f) => [f, 0]));
  for (const r of rows) out[r.fate] = (out[r.fate] || 0) + 1;
  return out;
}
