/**
 * Synthetic inputs for the fate-ledger tests. Every record here is made up;
 * the shapes follow the real outputs of the lanes this lane reads:
 *   final-store  final-store-file-v1 (run-final-store.mjs analyseFile)
 *   sensor       sensor-file-v1 / sensor-v1 (buffer-sensor lib/rows.mjs)
 *   knockout     ko-v1 (knockout lib/classify.mjs rowsFor)
 *   secret-rank  rank-v1 (secret-rank run-secret-rank.mjs rankRows)
 */

export const fsObj = (idx, name, bytes, extra = {}) => ({ idx, name, bytes, escaped: false, accesses: 3, ...extra });

export const fsRow = (objectIdx, object, extra = {}) => ({
  schema: 'final-store-row-v1', objectIdx, object, kind: 'store-set', line: 10 + objectIdx, col: 5,
  valueConst: true, unknown: false, resultUsed: null, rule: 'strict', accesses: [2], stmtId: null, stmtAlt: [], ...extra,
});

export const fsFile = (id, fn, level, objects, rows, extra = {}) => ({
  schema: 'final-store-file-v1', id, set: 'synthetic', fn, level, ok: true, fnFound: true, objects, rows, ...extra,
});

export const bsFile = (id, fn, level, extra = {}) => ({
  schema: 'sensor-file-v1', id, compiler: 'clang-18', level, fn, compiled: true, fnInStock: true, fnInSensor: true,
  tagInert: true, namesInert: true, controlHeld: true, censusAgrees: true, ...extra,
});

export const bsRow = (id, level, object, name, bytes, extra = {}) => ({
  schema: 'sensor-v1', id, compiler: 'clang-18', level, object, name, bytes, state: 'sensor', refused: null,
  barriersPlaced: 1, barriersSeen: 1, stockPresent: true, sensorPresent: true, stockWrites: 3, sensorWrites: 3,
  delta: 0, onlyStock: 0, sensorOnly: [], controlHeld: true, ...extra,
});

/** Four ko-v1 rows of one statement (two compilers x two levels), one class per compiler. */
export function koRows(id, stmtId, { clang = 'LIVE', gcc = 'LIVE', filterF = false, kind = 'expr', reason = null } = {}) {
  const out = [];
  for (const [compiler, klass] of [['clang-18', clang], ['gcc-13', gcc]]) {
    for (const level of ['-O0', '-O2']) {
      out.push({ schema: 'ko-v1', id, stmtId, compiler, level, class: klass, changed: null, reason, kind, filterF });
    }
  }
  return out;
}

export const rankRow = (id, object, arm, rank, fold) => ({ schema: 'rank-v1', id, object, arm, score: 10 - rank, rank, fold });
