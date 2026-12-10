/**
 * T3 baselines: does an existing finder say the target function leaves a secret
 * readable after it returns (a wipe never written, or written and lost)?
 * Scored on the L3 plants (an L1a eraser deleted) and their unplanted originals.
 * Pure: run-baseline.mjs reads the files, runs the finders and calls these.
 *
 * The two finders and what "flagged" means for each:
 *
 *   VG-MEM-006  the shipped rule (packages/rules, run from its built dist, as the
 *               T4 arm runs it). It reports `memset(<secret-named>, 0, ...)`
 *               lines anywhere in the file; its evidence names the object.
 *               flagged       = a finding on a line of the target function's body
 *                               (stmt-v1 body range); null when the body could
 *                               not be enumerated
 *               flaggedInFile = a finding anywhere in the file (reported beside it)
 *   hook        compiler/claude-code/hook/check_wipe.py check(path, fn, ccs, opt):
 *               finds the target function's wipe statements, compiles the file
 *               with and without them and compares the function's instructions.
 *               Its result is the hook's own decision:
 *                 ELIMINATED     a wipe was deleted by the optimiser   flagged, strict
 *                 NO_WIPE_FOUND  the function has no wipe the hook sees flagged
 *                 SURVIVED       every wipe kept on every compiler     not flagged
 *                 FUNC_NOT_FOUND / UNDECIDED / an error                  no answer (null)
 *               flaggedStrict = ELIMINATED only (the hook's exit 1; the deployed
 *               PostToolUse hook returns 0 when it finds no wipe). It names
 *               statements, not objects, so its object is always null.
 */

export const T3_TRUTH_SCHEMA = 'gw-l3-truth-v1';

const isStr = (x) => typeof x === 'string' && x.length > 0;

/**
 * Validate an L3 truth file (corpus/plant-missing.mjs) and reduce it to what the
 * baselines need. Each plant has exactly one original: its source.
 * @returns {{meta: object, plants: {id, sourceId, fn, labPath, sha256, sourcePath, sourceSha256, plantedObjects: string[]}[]}}
 */
export function readT3Truth(json) {
  if (!json || typeof json !== 'object') throw new Error('L3 truth: not an object');
  if (json.schema !== T3_TRUTH_SCHEMA) throw new Error(`L3 truth: schema ${json.schema}, expected ${T3_TRUTH_SCHEMA}`);
  if (!Array.isArray(json.plants)) throw new Error('L3 truth: no plants array');
  const seen = new Set();
  const plants = json.plants.map((p, i) => {
    for (const k of ['id', 'sourceId', 'fn', 'labPath', 'sha256', 'sourcePath', 'sourceSha256']) {
      if (!isStr(p && p[k])) throw new Error(`L3 truth: plant ${i} lacks ${k}`);
    }
    if (!Array.isArray(p.deleted) || p.deleted.length === 0) throw new Error(`L3 truth: plant ${p.id} has no deleted range`);
    if (seen.has(p.id)) throw new Error(`L3 truth: duplicate plant id ${p.id}`);
    seen.add(p.id);
    const objs = [];
    for (const d of p.deleted) for (const o of d.objects || []) if (isStr(o) && !objs.includes(o)) objs.push(o);
    return { id: p.id, sourceId: p.sourceId, fn: p.fn, labPath: p.labPath, sha256: p.sha256, sourcePath: p.sourcePath, sourceSha256: p.sourceSha256, plantedObjects: objs };
  });
  const ids = new Set(plants.map((p) => p.id));
  for (const p of plants) if (ids.has(p.sourceId)) throw new Error(`L3 truth: source id ${p.sourceId} is also a plant id`);
  return { meta: { schema: json.schema, rule: json.rule ?? null, origin: json.origin ?? null, plants: plants.length }, plants };
}

/** The hook's check() result as a T3 decision. */
export function hookDecision(result) {
  switch (result) {
    case 'ELIMINATED': return { flagged: true, flaggedStrict: true };
    case 'NO_WIPE_FOUND': return { flagged: true, flaggedStrict: false };
    case 'SURVIVED': return { flagged: false, flaggedStrict: false };
    default: return { flagged: null, flaggedStrict: null };
  }
}

/** 1-based first and last line of the byte range [begin, end) of `bytes`. */
export function lineRangeOf(bytes, begin, end) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  let line = 1, first = null;
  const last = Math.max(begin, end - 1);
  for (let i = 0; i <= last && i < buf.length; i++) {
    if (i === begin) first = line;
    if (buf[i] === 10 && i < last) line++;
  }
  if (first === null) throw new Error(`byte range [${begin}, ${end}) outside the source`);
  return [first, line];
}

/** The object a VG-MEM-006 finding names: the first argument as its evidence prints it. */
export function objectOfEvidence(evidence) {
  const m = /^[A-Za-z_]\w*\((.*), 0, \.\.\.\)$/.exec(String(evidence || ''));
  return m ? m[1] : null;
}

/**
 * The rule's T3 decision on one file.
 * @param {{line: number, evidence: string, confidence: string}[]|null} findings  null: the rule arm is not measured
 * @param {[number, number]|null} bodyLines  the target function's body lines, null when unknown
 */
export function ruleDecision(findings, bodyLines) {
  if (findings === null) return null;
  const fs = findings.map((f) => ({
    line: f.line,
    object: objectOfEvidence(f.evidence),
    confidence: f.confidence,
    inTargetFn: bodyLines ? f.line >= bodyLines[0] && f.line <= bodyLines[1] : null,
  }));
  const inFn = fs.filter((f) => f.inTargetFn === true);
  const objects = [];
  for (const f of inFn) if (f.object !== null && !objects.includes(f.object)) objects.push(f.object);
  return { flagged: bodyLines ? inFn.length > 0 : null, flaggedInFile: fs.length > 0, objects, findings: fs };
}

const r4 = (x) => Math.round(x * 10000) / 10000;
const ratio = (num, den) => (den ? r4(num / den) : null);

/**
 * Pure. rows: [{kind: 'plant'|'original', vgMem006: ruleDecision|null, hook: {result, flagged, flaggedStrict}}].
 * recall / falseAlarmRate are over ALL files of the kind (an unanswered file
 * counts as not flagged); answered and the rate over answered files are beside it.
 */
export function summariseT3(rows) {
  const of = (kind) => rows.filter((r) => r.kind === kind);
  const count = (rs, get) => {
    const vals = rs.map(get);
    const answered = vals.filter((v) => v !== null && v !== undefined).length;
    const flagged = vals.filter((v) => v === true).length;
    return { n: rs.length, answered, flagged, overAll: ratio(flagged, rs.length), overAnswered: ratio(flagged, answered) };
  };
  const tally = (rs, f) => rs.reduce((m, r) => { const k = String(f(r)); m[k] = (m[k] || 0) + 1; return m; }, {});
  const plants = of('plant'), originals = of('original');
  const ruleMeasured = rows.length > 0 && rows.every((r) => r.vgMem006 !== null);
  const vg = ruleMeasured ? {
    decision: 'flagged = a VG-MEM-006 finding on a line of the target function body (stmt-v1); null when the body was not enumerated',
    plants: count(plants, (r) => r.vgMem006.flagged),
    originals: count(originals, (r) => r.vgMem006.flagged),
    inFile: {
      decision: 'a finding anywhere in the file',
      plants: count(plants, (r) => r.vgMem006.flaggedInFile),
      originals: count(originals, (r) => r.vgMem006.flaggedInFile),
    },
  } : { notMeasured: true };
  if (ruleMeasured) { vg.recall = vg.plants.overAll; vg.falseAlarmRate = vg.originals.overAll; }
  const hook = {
    decision: 'flagged = check() result ELIMINATED or NO_WIPE_FOUND; SURVIVED = not flagged; anything else = no answer',
    plants: { ...count(plants, (r) => r.hook.flagged), byResult: tally(plants, (r) => r.hook.result) },
    originals: { ...count(originals, (r) => r.hook.flagged), byResult: tally(originals, (r) => r.hook.result) },
    strict: {
      decision: 'flagged = check() result ELIMINATED only (the hook\'s exit 1)',
      plants: count(plants, (r) => r.hook.flaggedStrict),
      originals: count(originals, (r) => r.hook.flaggedStrict),
    },
  };
  hook.recall = hook.plants.overAll;
  hook.falseAlarmRate = hook.originals.overAll;
  hook.strict.recall = hook.strict.plants.overAll;
  hook.strict.falseAlarmRate = hook.strict.originals.overAll;
  return {
    plants: plants.length,
    originals: originals.length,
    prereg: 'adoption.perTaskOnHeldOut.T3: plant recall >= 95%, false alarms <= 5%',
    note: 'An original is counted as a false alarm when flagged, as the brief defines it. Under the T3 definition an original whose wipe the optimiser deleted does leave the secret readable; hook.originals.byResult separates ELIMINATED from NO_WIPE_FOUND.',
    vgMem006: vg,
    hook,
  };
}
