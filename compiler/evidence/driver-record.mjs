// The driver's record (`<evidence.out>/driver/driver-<16 hex>.json`), verified.
//
// `verify.mjs --record` refuses it, correctly: a driver record says
// `recordVersion`, not `schemaVersion`, and has none of the fields the
// evidence-v0/v1 checks read. This is the check that was missing for it.
//
//   node verify.mjs --driver-record <file> --root <dir>
//   node verify.mjs --driver-records <dir> --root <dir>
//
// CLEAN MEANS FOUR THINGS AND NOTHING ELSE
//
//   - the record is the one that was sealed: its digest re-derives, and the
//     name it is filed under is that digest;
//   - every artefact it lists is under `--root` with those bytes (`--record-root`
//     says where its paths start, when that is another directory under the root);
//   - the driver exited 0 for this invocation;
//   - nothing in the record says a check did not finish, that a property the
//     policy asked for is gone, or that one the driver had to read was not read.
//
// Nothing here says a security property holds. `checks.properties.verdict` is
// `all-requested-reachable` when every property the policy names is in the
// catalogue and has an extractor somewhere (compiler/driver/lib/properties.mjs).
// That is a statement about the catalogue. It is printed as one, on every run,
// because the words read like a pass. `checks.propertyObservation` is what the
// driver read in the build, and is printed as the driver's word
// (property-observation.mjs says which of its states are what).
//
// The driver's own findings below its policy's threshold do not change the
// answer: the policy accepted them. They are listed on every run. One id is the
// exception, because calling that record clean would contradict it (VG-ART-097).
//
// Nor does it say who wrote the record. A digest is integrity, not
// authenticity: whoever can write the evidence directory can write a record
// that agrees with itself and with the files beside it. That is what
// ../provenance/tools/verify-signature.mjs is for.
//
// FINDING IDS
//
//   050, 051, 060, 061 and 063 mean here what they mean in verify.mjs.
//   VG-ART-093  a path in the record is not a plain relative one, or leaves the root
//   VG-ART-094  the file is named after a different digest
//   VG-ART-095  the record contradicts itself
//   VG-ART-096  the driver did not exit 0 for this invocation
//   VG-ART-097  the record reports a must-survive property as gone

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';

import { plainRelativeProblem, resolveInside } from './fsguard.mjs';
import { findAbsolutePaths } from './paths.mjs';
import { readPropertyObservation } from './property-observation.mjs';
import { finding, MalformedRecordError, rederiveDigest, SEVERITY_ORDER } from './verify.mjs';

/**
 * The driver record versions this reads. The one place to add one, and adding
 * one means reading what changed: an unknown version is UNSUPPORTED, never
 * checked on a best-effort basis.
 */
export const DRIVER_RECORD_VERSIONS = Object.freeze(['compiler-evidence-v0']);

/** `writeRecord` in the driver names the file after the first 16 digits of the digest. */
const CONTENT_ADDRESSED = /^driver-([0-9a-f]{16})\.json$/i;

const SHA256 = /^[0-9a-f]{64}$/;

/**
 * The fields a verdict here rests on. One that is missing is a check that
 * cannot be made: without this list a record could buy a clean answer by
 * leaving out the line that says a check did not finish.
 */
const REQUIRED = Object.freeze({
  '/build/artifacts': Array.isArray,
  '/build/shipping/attempted': isBoolean,
  // Always written. Without these two, deleting the line that says the compiler was
  // killed verified cleaner than keeping it.
  '/build/shipping/signal': (v) => v === null || isWord(v),
  '/build/shipping/spawnError': (v) => v === null || isWord(v),
  '/checks/flags/environmentOverride/recoverable': isBoolean,
  '/checks/pluginIntegrity/complete': isBoolean,
  '/checks/pluginIntegrity/findingCount': isCount,
  '/checks/pluginIntegrity/malformedFindings': isCount,
  '/checks/properties/complete': isBoolean,
  '/checks/properties/requested': isCount,
  '/checks/properties/unanswerable': isCount,
  '/checks/responseFiles/unresolved': isCount,
  '/checks/toolchainPin/compilerInPinSet': (v) => v === null || isBoolean(v),
  '/checks/toolchainPin/mismatchCount': isCount,
  '/checks/toolchainPin/status': isWord,
  '/checks/toolchainPin/unobservedCount': isCount,
  '/exitCode': Number.isInteger,
  '/exitReason': (v) => typeof v === 'string',
  '/findings': Array.isArray,
  '/invocation/output': (v) => v === null || typeof v === 'string',
  '/invocation/unpairedXclang': isCount,
  '/policy/failOn': isSeverity,
});

/** The same for the blocks a run writes only when its policy asks for them. */
const REQUIRED_WITH = Object.freeze([
  ['/checks/fallback', '/checks/fallback/complete', isBoolean],
  ['/checks/flags/configured', '/checks/flags/configured/undecided', Array.isArray],
  ['/checks/propertyObservation', '/checks/propertyObservation/complete', isBoolean],
]);

/** Lists the record also gives the length of. Absent says nothing; present, it has to be a list and that long. */
const COUNTED = Object.freeze([
  ['/checks/properties/entries', '/checks/properties/requested'],
  ['/checks/toolchainPin/mismatches', '/checks/toolchainPin/mismatchCount'],
  ['/checks/toolchainPin/unobserved', '/checks/toolchainPin/unobservedCount'],
]);

/**
 * The unfinished checks `failOnIncomplete` turns into exit 3 (lib/run.mjs). An
 * unfinished anything-else is reported just the same, and does not make the
 * recorded exit code a contradiction. `checks.properties.complete` is not here:
 * the driver answers it with 3 whatever the policy says.
 */
const DECIDES_EXIT = ['/checks/pluginIntegrity/', '/checks/fallback/complete', '/checks/propertyObservation/complete',
  '/checks/responseFiles/', '/checks/toolchainPin/', '/checks/flags/', '/invocation/unpairedXclang'];

/** Top-level fields and `checks` this file knows. Anything else is named, not judged. */
const KNOWN_TOP = ['build', 'checks', 'component', 'context', 'driver', 'evidenceDigest', 'exitCode', 'exitReason',
  'findings', 'invocation', 'mode', 'policy', 'recordVersion', 'toolchain'];
const KNOWN_CHECKS = ['fallback', 'flags', 'pluginIntegrity', 'properties', 'propertyObservation', 'responseFiles', 'toolchainPin'];

/** The driver's ids for a must-survive property that is not in the build it configured, and for one nobody read (lib/findings.mjs). */
const PROPERTY_LOST = 'VG-CFG-020';
const PROPERTY_NOT_OBSERVED = 'VG-CFG-024';

function isBoolean(v) { return typeof v === 'boolean'; }
function isWord(v) { return typeof v === 'string' && v !== ''; }
function isCount(v) { return Number.isInteger(v) && v >= 0; }
// `Object.hasOwn` alone turns `['critical']` into the word in it.
function isSeverity(v) { return typeof v === 'string' && Object.hasOwn(SEVERITY_ORDER, v); }
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const own = (o, k) => (isObject(o) && Object.hasOwn(o, k) ? o[k] : undefined);
const at = (record, pointer) => pointer.slice(1).split('/').reduce(own, record);

/**
 * Where the record carries an observation other than the one that is read
 * (`checks.propertyObservation`). By the word and not by a path: a list of guessed
 * paths said "not in this record" over the one that was then chosen.
 */
function observationsNotJudged(record) {
  const in_ = (o, pointer) => Object.keys(isObject(o) ? o : {}).filter((k) => /observ/i.test(k)).map((k) => `${pointer}/${k}`);
  return [...in_(record, ''), ...in_(record.checks, '/checks'), ...in_(at(record, '/checks/properties'), '/checks/properties')]
    .filter((pointer) => pointer !== '/checks/propertyObservation');
}

/**
 * The driver's words for a loss, on a row and on the whole block. `restored` is
 * one: the recompiled candidate has the property, and the artefact the record
 * lists still does not (lib/fallback.mjs).
 */
const FALLBACK_LOSS = ['lost', 'still-lost', 'restored', 'reject'];
/** And the block's words for "nothing was read, and nothing was owed". */
const FALLBACK_NOT_ASKED = ['disabled', 'not-applicable', 'not-attempted'];

/**
 * A row whose build the driver read in the machine code too: 'lost', 'held',
 * 'nothing-here' or 'unread'.
 *
 * The machine code decides there, and `before` is the word of the IR beside it. The
 * back end deletes what the IR kept, and each of the two readers knows forms of a
 * wipe that the other does not, so ABSENT in the IR is not a loss when the code has
 * the wipe. LOST in the IR and not in the code is a question the driver leaves open.
 */
function settledInCode(row, before, verdict) {
  const [state, held] = ['state', 'controlHeld'].map((k) => at(row, `/machine/before/${k}`));
  if (state === 'LOST' && held === true) return 'lost';
  if (verdict === 'preserved' && state === 'PRESENT' && held === true && before !== 'LOST') return 'held';
  if (verdict !== 'not-applicable') return 'unread';
  return state === 'NOT_APPLICABLE' || (state === 'ABSENT' && !['LOST', 'PRESENT', 'REINTRODUCED'].includes(before))
    ? 'nothing-here' : 'unread';
}

/**
 * What `checks.fallback` read in the build as it was configured, one row for each
 * property, and what it says about all of them (`verdict`).
 *
 * Where only the IR was read, the one row that holds is `preserved` beside PRESENT.
 * A row that says neither that nor a loss is one nobody read. `not-applicable` is
 * the driver saying that there was nothing to recompile, which it writes with
 * `complete: true`.
 */
function readFallback(record) {
  const lost = [];
  const unchecked = [];
  const block = at(record, '/checks/fallback');
  if (block === undefined) return { lost, unchecked };
  const rows = own(block, 'properties');
  if (!Array.isArray(rows)) unchecked.push('checks.fallback has no list of properties');
  for (const row of Array.isArray(rows) ? rows : []) {
    const [id, before, verdict] = ['id', 'before', 'verdict'].map((k) => own(row, k) ?? null);
    const inCode = own(row, 'machine') === undefined ? null : settledInCode(row, before, verdict);
    const name = JSON.stringify(id);
    if (inCode === 'lost') lost.push(`checks.fallback read ${name} as LOST in the machine code`);
    else if (FALLBACK_LOSS.includes(verdict)) lost.push(`checks.fallback calls ${name} ${JSON.stringify(verdict)}`);
    else if (inCode !== null) {
      if (inCode === 'unread') unchecked.push(`checks.fallback has no usable reading of ${name}`);
    } else if (verdict === 'not-applicable' && (before === null || before === 'NOT_APPLICABLE')) continue;
    else if (typeof before === 'string' && before !== 'PRESENT' && verdict !== 'unusable') lost.push(`checks.fallback read ${name} as ${JSON.stringify(before)}`);
    else if (before !== 'PRESENT' || verdict !== 'preserved') unchecked.push(`checks.fallback has no usable reading of ${name}`);
  }
  const verdict = own(block, 'verdict') ?? null;
  if (FALLBACK_LOSS.includes(verdict)) {
    if (lost.length === 0) lost.push(`checks.fallback ends in ${JSON.stringify(verdict)} and names no property`);
  } else if (own(block, 'complete') !== false && !FALLBACK_NOT_ASKED.includes(verdict) && (verdict !== 'no-loss' || rows?.length === 0)) {
    // With `complete: false` the block has said so itself, and that is reported.
    unchecked.push(`checks.fallback ends in ${JSON.stringify(verdict)}, and that is not a reading of any property`);
  }
  return { lost, unchecked };
}

/** Why this is not a driver record this file reads, or null when it is one. */
export function unsupportedDriverRecord(record) {
  if (!isObject(record)) return 'the file does not hold a JSON object';
  if (Object.hasOwn(record, 'schemaVersion')) {
    return Object.hasOwn(record, 'recordVersion')
      ? 'the record carries both schemaVersion and recordVersion, so it does not say which rules it was written under'
      : `schemaVersion ${JSON.stringify(record.schemaVersion)} is not a driver record; try --record`;
  }
  if (record.component !== 'driver') return `component ${JSON.stringify(record.component)} is not "driver"`;
  if (!DRIVER_RECORD_VERSIONS.includes(record.recordVersion)) {
    return `recordVersion ${JSON.stringify(record.recordVersion)} is not one of ${DRIVER_RECORD_VERSIONS.join(', ')}`;
  }
  return null;
}

/** JSON pointers to every `complete` in the digested part of the record that is not `true`. */
function incompleteFlags(value, pointer = '', out = []) {
  if (value === null || typeof value !== 'object') return out;
  for (const [k, v] of Object.entries(value)) {
    if (pointer === '' && k === 'context') continue;
    if (k === 'complete' && v !== true) out.push(`${pointer}/complete is ${JSON.stringify(v)}`);
    else incompleteFlags(v, `${pointer}/${k}`, out);
  }
  return out;
}

/**
 * Everything in the record that says a check did not finish.
 *
 * Reading `complete: false` alone is not enough. The driver computes one
 * `complete` from several checks (lib/run.mjs, before "Decide whether to compile
 * at all") and writes only some of them as a field of that name. A response
 * file it could not read, a finding it dropped, a pinned version it could not
 * observe: each leaves a count and no `complete: false`, and under
 * `failOnIncomplete: false` the record still says exit 0, "clean".
 */
export function incompleteIn(record) {
  const out = incompleteFlags(record);
  const counts = {
    '/checks/pluginIntegrity/malformedFindings': 'plugin finding(s) could not be recorded',
    '/checks/responseFiles/unresolved': 'response file(s) could not be read',
    '/checks/toolchainPin/unobservedCount': 'pinned version(s) could not be observed',
    '/invocation/unpairedXclang': 'token(s) could not be paired on the command line',
  };
  for (const [pointer, what] of Object.entries(counts)) {
    if (isCount(at(record, pointer)) && at(record, pointer) > 0) out.push(`${pointer}: ${at(record, pointer)} ${what}`);
  }
  if (at(record, '/checks/flags/environmentOverride/recoverable') === false) {
    out.push('/checks/flags/environmentOverride/recoverable: the compiled command line could not be recovered');
  }
  const undecided = at(record, '/checks/flags/configured/undecided');
  if (Array.isArray(undecided) && undecided.length > 0) {
    out.push(`/checks/flags/configured/undecided: ${undecided.length} flag question(s) had no answer`);
  }
  return out;
}

/**
 * Sentences the driver cannot write, given its own exit decision (lib/run.mjs):
 * the ones checked here, not every one there is. A record edited and sealed again
 * agrees with its digest, so this is what is left that can notice a changed exit
 * code. It notices a careless edit. An edit that changes the other fields to match
 * takes a signature to notice.
 *
 * Only fields that can be read take part. `true` in the place of a count says
 * nothing, so it is not checked, and it contradicts nothing either.
 */
function contradictions(record, incomplete, usable) {
  const out = [];
  const { exitCode, exitReason } = record;

  // These need no exit code, so a record that lost it is still held to them.
  // Every plugin finding is copied into `findings`.
  const fromPlugins = at(record, '/checks/pluginIntegrity/findingCount');
  if (usable('/findings') && usable('/checks/pluginIntegrity/findingCount') && record.findings.length < fromPlugins) {
    out.push(`checks.pluginIntegrity.findingCount is ${fromPlugins} and the record holds ${record.findings.length} finding(s)`);
  }
  if (usable('/checks/toolchainPin/mismatchCount') && usable('/checks/toolchainPin/status')) {
    const { mismatchCount, status } = record.checks.toolchainPin;
    if ((status === 'mismatch') !== (mismatchCount > 0)) {
      out.push(`checks.toolchainPin.status is ${JSON.stringify(status)} and mismatchCount is ${mismatchCount}`);
    }
  }
  for (const [list, count] of COUNTED) {
    const [listed, said] = [at(record, list), at(record, count)];
    if (usable(count) && Array.isArray(listed) && listed.length !== said) out.push(`${count} is ${said} and ${list} lists ${listed.length}`);
  }

  if (!usable('/exitCode')) return out;
  if (exitCode < 0 || exitCode > 4) out.push(`exitCode is ${exitCode}; the driver exits 0 to 4`);
  if (usable('/exitReason') && (exitReason === 'clean') !== (exitCode === 0)) {
    out.push(`exitCode is ${exitCode} and exitReason is ${JSON.stringify(exitReason)}`);
  }
  if (exitCode !== 0) return out;

  // A mismatch is a critical finding, and a compiler outside the pin or a property
  // nothing can answer stops the build. None of them can end in exit 0.
  const stops = {
    '/checks/toolchainPin/mismatchCount': (v) => v > 0,
    '/checks/toolchainPin/compilerInPinSet': (v) => v === false,
    '/checks/properties/unanswerable': (v) => v > 0,
  };
  for (const [pointer, stopped] of Object.entries(stops)) {
    if (usable(pointer) && stopped(at(record, pointer))) out.push(`exitCode is 0 and ${pointer} is ${at(record, pointer)}`);
  }

  if (usable('/build/shipping/attempted')) {
    const { attempted, exitCode: exited, signal, spawnError } = record.build.shipping;
    const stopped = (usable('/build/shipping/signal') && signal !== null) || (usable('/build/shipping/spawnError') && spawnError !== null);
    if (!attempted || exited !== 0 || stopped) {
      out.push('exitCode is 0 and build.shipping does not say the compiler ran and exited 0');
    }
  }
  const compared = usable('/findings') && usable('/policy/failOn') ? record.findings : [];
  // A severity nobody can read is not a low one.
  const rank = (severity) => (isSeverity(severity) ? SEVERITY_ORDER[severity] : Infinity);
  const over = compared.filter((f) => rank(own(f, 'severity')) >= SEVERITY_ORDER[record.policy.failOn]);
  if (over.length > 0) {
    out.push(`exitCode is 0 and ${over.length} finding(s) are at or above policy.failOn (${record.policy.failOn}): `
      + over.map((f) => own(f, 'id')).join(', '));
  }
  if (at(record, '/checks/properties/complete') === false) {
    out.push('exitCode is 0 and checks.properties.complete is false, which the driver answers with 3 whatever the policy says');
  }
  // `complete: null` is not the driver's word for unfinished.
  const decided = incomplete.filter((line) => DECIDES_EXIT.some((p) => line.startsWith(p)) && !/\/complete is (?!false$)/.test(line));
  if (own(record.policy, 'failOnIncomplete') === true && decided.length > 0) {
    out.push(`exitCode is 0, policy.failOnIncomplete is true, and a check did not finish: ${decided.join('; ')}`);
  }
  return out;
}

/**
 * `-o /dev/null`, which is how a configure script asks whether the compiler takes
 * a flag. The driver writes it as a path that climbs to the filesystem root, with
 * the size and the digest of nothing. That is not an attempt to leave the root,
 * and it is not a checked artefact. Any other size or digest is no null device.
 */
function isNullDevice(entry) {
  return /^(?:\.\.\/)+dev\/null$/.test(String(own(entry, 'path'))) && own(entry, 'bytes') === 0
    && own(entry, 'sha256') === createHash('sha256').digest('hex');
}

/** Hold one `build.artifacts[]` entry against the bytes under `root`. */
function checkArtifact(entry, label, { root, recordRoot }, findings, unchecked) {
  const path = own(entry, 'path');
  const where = { kind: 'artifact', path: typeof path === 'string' ? path : null };
  if (isNullDevice(entry)) {
    unchecked.push(`${label} ${JSON.stringify(path)} is the null device: this command line threw its output away, so there is no file to compare`);
    return false;
  }
  // Asked with no root as well: `../x` is wrong until the caller says where it starts.
  const problem = plainRelativeProblem(path);
  const inside = root === null ? { kind: problem && 'escape', reason: problem } : resolveInside(root, path, { from: recordRoot });
  if (inside.kind === 'link') {
    unchecked.push(label);
    findings.push(finding('VG-ART-063', 'critical', 'The artefact is reached through a symbolic link',
      `${label} ${JSON.stringify(path)}: ${inside.reason}. Its bytes were not read.`, where));
    return false;
  }
  if (inside.kind === 'escape') {
    unchecked.push(label);
    findings.push(finding('VG-ART-093', 'critical', 'An artefact path does not stay inside the root',
      `${label} ${JSON.stringify(path ?? null)}: ${inside.reason}. It was not read.`
        + (recordRoot === null
          ? " The driver writes paths relative to the policy's directory, so an ordinary output outside that directory looks like this too: "
            + 'name the policy\'s directory with --record-root, and a directory that holds both with --root.'
          : ''), where));
    return false;
  }
  if (root === null) {
    unchecked.push(`${label} ${JSON.stringify(path)}: no --root was given, so its bytes were not compared`);
    return false;
  }
  if (!existsSync(inside.path) || !statSync(inside.path).isFile()) {
    unchecked.push(label);
    findings.push(finding('VG-ART-060', 'medium', 'The artefact the record names is not there',
      `${label} ${JSON.stringify(path)} is not a file under the root; its bytes could not be checked.`, where));
    return false;
  }
  const sha256 = own(entry, 'sha256');
  const size = own(entry, 'bytes');
  if (typeof sha256 !== 'string' || !SHA256.test(sha256) || !Number.isInteger(size)) {
    unchecked.push(`${label} (the record holds no usable sha256 and byte count for it)`);
    return false;
  }
  const bytes = readFileSync(inside.path);
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== sha256 || bytes.length !== size) {
    findings.push(finding('VG-ART-061', 'critical', 'The artefact does not match the record',
      `${label} ${JSON.stringify(path)}: the record says ${size} bytes, ${sha256}; the file is ${bytes.length} bytes, ${actual}. `
        + 'It was written again after this record, or changed.', where));
    return false;
  }
  return true;
}

/** What the record says about properties, with the reading it does not support ruled out. */
function propertyClaim(record, observation) {
  return {
    verdict: at(record, '/checks/properties/verdict') ?? null,
    establishesProperty: false,
    meaning: 'this compares the policy with the property catalogue. It does not say that any property holds in the artefact.',
    observation,
    notJudged: observationsNotJudged(record),
  };
}

/**
 * Verify one driver record.
 *
 * @param {unknown} record
 * @param {{root?: string|null, recordRoot?: string|null, fileName?: string|null}} [opts]
 *   `root` is the directory no artefact may be outside of. Without it none is
 *   compared and the answer cannot be clean. The record's paths are relative to
 *   `recordRoot`, the directory of the policy the driver ran under; when that is
 *   not given, `root` is it. Neither is ever taken from the record.
 */
export function verifyDriverRecord(record, { root = null, recordRoot = null, fileName = null } = {}) {
  const unsupported = unsupportedDriverRecord(record);
  if (unsupported !== null) {
    return { verdict: 'UNSUPPORTED', findings: [], checked: [], unchecked: ['*'], digest: null, error: unsupported };
  }

  const findings = [];
  const checked = [];
  const unchecked = [];
  const where = { path: fileName };
  const mismatch = () => ({
    verdict: 'EVIDENCE_MISMATCH', findings, checked, unchecked: ['*'], digest: own(record, 'evidenceDigest') ?? null, malformed: true,
  });

  // The seal first, and alone. Every other field is read out of a record this
  // check says is not the one that was written, so nothing below runs without it.
  let recomputed;
  try {
    recomputed = rederiveDigest(record);
  } catch (e) {
    if (!(e instanceof MalformedRecordError)) throw e;
    return { ...mismatch(), error: e.message };
  }
  if (record.evidenceDigest !== recomputed) {
    findings.push(finding('VG-ART-050', 'critical', 'evidenceDigest does not match the record it seals',
      `Recorded ${JSON.stringify(record.evidenceDigest ?? null)}, re-derived ${recomputed}. The record was changed after it was sealed.`, where));
    return mismatch();
  }
  checked.push('evidenceDigest');
  const named = CONTENT_ADDRESSED.exec(fileName ?? '');
  if (named !== null) {
    if (named[1].toLowerCase() !== recomputed.slice(0, 16)) {
      findings.push(finding('VG-ART-094', 'critical', 'The record is filed under a different digest',
        `${fileName} names ${named[1]}; the record in it digests to ${recomputed.slice(0, 16)}. The driver names the file after the `
          + 'digest, so this is another record under that name, or this one edited and sealed again.', where));
      return mismatch();
    }
    checked.push('fileName');
  }

  const leaks = findAbsolutePaths(record);
  if (leaks.length > 0) {
    findings.push(finding('VG-ART-051', 'medium', 'The record carries an absolute path',
      leaks.map((l) => `${l.where} (${l.kind}): ${JSON.stringify(l.value)}`).join('; '), where));
  }

  const missing = [
    ...Object.entries(REQUIRED).filter(([pointer, ok]) => !ok(at(record, pointer))).map(([pointer]) => pointer),
    ...REQUIRED_WITH.filter(([block, pointer, ok]) => at(record, block) !== undefined && !ok(at(record, pointer))).map(([, pointer]) => pointer),
    ...COUNTED.map(([list]) => list).filter((list) => at(record, list) !== undefined && !Array.isArray(at(record, list))),
  ];
  const usable = (pointer) => !missing.includes(pointer);
  unchecked.push(...missing.map((p) => `${p} is missing or has an unusable value`));
  const incomplete = incompleteIn(record);
  const observation = readPropertyObservation(record);
  const fallback = readFallback(record);
  unchecked.push(...incomplete, ...observation.unchecked, ...fallback.unchecked);

  // What is there is read even when something else is missing: a record that
  // leaves a field out does not turn a finding into "not checked".
  const said = usable('/findings') ? record.findings : [];
  if (said.some((f) => own(f, 'id') === PROPERTY_NOT_OBSERVED)) {
    unchecked.push(`the record's own finding ${PROPERTY_NOT_OBSERVED}: a must-survive property was not observed`);
  }
  const problems = [...contradictions(record, incomplete, usable), ...observation.contradictions];
  if (problems.length > 0) {
    findings.push(finding('VG-ART-095', 'high', 'The record contradicts itself', `${problems.join('; ')}.`, where));
  } else if (missing.length === 0) {
    checked.push('exitDecision');
  }
  if (record.exitCode === 3) {
    unchecked.push(`exitCode is 3 (${record.exitReason}): the driver could not complete a check`);
  } else if (usable('/exitCode') && record.exitCode !== 0) {
    findings.push(finding('VG-ART-096', 'high', 'The driver did not exit 0 for this invocation',
      `exitCode is ${record.exitCode} (${record.exitReason}), with ${said.length} finding(s) in the record.`, where));
  }
  // Until 2026-12-29 `failOn: critical` let the driver exit 0 on a build in which it
  // saw a property gone, when its fallback had brought the property back in a second
  // file. Such a record is not clean. A build that was refused shipped nothing to have
  // lost anything; the driver's reading in checks.propertyObservation is of this
  // command line, and stands either way.
  const shipped = at(record, '/build/shipping/attempted') !== false;
  const lost = [
    ...observation.lost,
    ...(shipped ? said.filter((f) => own(f, 'id') === PROPERTY_LOST).map((f) => JSON.stringify(own(f, 'detail') ?? PROPERTY_LOST)) : []),
    ...(shipped ? fallback.lost : []),
  ];
  if (lost.length > 0) {
    findings.push(finding('VG-ART-097', 'high', 'The record reports a must-survive property as gone from the artefact',
      `${lost.join('; ')}. The policy fails a build at ${at(record, '/policy/failOn')}, and the driver exited ${record.exitCode}.`, where));
  }

  const artifacts = { listed: 0, matched: 0 };

  const listed = at(record, '/build/artifacts');
  if (Array.isArray(listed)) {
    artifacts.listed = listed.length;
    const [action, output, sources] = ['action', 'output', 'sources'].map((k) => at(record, `/invocation/${k}`));
    if (listed.length === 0) {
      unchecked.push('build.artifacts lists nothing, so no file is tied to this record');
    } else if (typeof output === 'string' && !listed.some((a) => own(a, 'path') === output)) {
      unchecked.push(`build.artifacts has no digest for the output the command line names (${output})`);
    } else if (output === null && ['compile', 'assemble'].includes(action)) {
      // With no -o the driver looks for one file for each source, and leaves out
      // the ones it does not find. One file named twice is one file.
      const files = new Set(listed.map((a) => own(a, 'path'))).size;
      if (!(files >= sources?.length)) {
        unchecked.push(`build.artifacts lists ${files} file(s) and the command line has ${sources?.length ?? 'no list of'} source(s)`);
      }
    }
    listed.forEach((a, i) => {
      if (checkArtifact(a, `build.artifacts[${i}]`, { root, recordRoot }, findings, unchecked)) artifacts.matched += 1;
    });
    if (listed.length > 0 && artifacts.matched === listed.length) checked.push('build.artifacts');
  }

  return {
    verdict: findings.length > 0 ? 'FINDINGS_PRESENT' : unchecked.length > 0 ? 'VERIFICATION_INCOMPLETE' : 'VERIFIED_CLEAN',
    findings,
    checked,
    unchecked,
    digest: recomputed,
    exitCode: own(record, 'exitCode') ?? null,
    exitReason: own(record, 'exitReason') ?? null,
    artifacts,
    properties: propertyClaim(record, observation.report),
    // Carried whether or not they changed the driver's exit code: a clean answer
    // that kept them to itself would read as "nothing was found".
    recordFindings: said.map((f) => ({ id: own(f, 'id') ?? null, severity: own(f, 'severity') ?? null, title: own(f, 'title') ?? null })),
    pinStatus: at(record, '/checks/toolchainPin/status') ?? null,
    // Fields this file has never heard of, named so that one cannot pass for a
    // field it approved. The recorded command line, flags, policy and toolchain are
    // not judged either; the command line output says so on every run.
    notRead: [
      ...Object.keys(record).filter((k) => !KNOWN_TOP.includes(k)).map((k) => `/${k}`),
      ...Object.keys(record.checks ?? {}).filter((k) => !KNOWN_CHECKS.includes(k)).map((k) => `/checks/${k}`),
    ],
    // Not covered by the digest at all (interfaces.md section 5, rule 1).
    outsideDigest: ['/context'],
  };
}
