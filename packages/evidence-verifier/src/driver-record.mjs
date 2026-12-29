// Verify one driver record: the JSON document a compiler driver writes beside a
// build, saying what it ran, what it checked and which files came out.
//
// It is a different document from the evidence record a bundle holds. It has
// `recordVersion` and no `schemaVersion`, it lists several artefacts instead of
// one, and its paths are relative to a directory the record cannot name — so
// the caller has to, with `root`.
//
// ── WHAT CLEAN MEANS HERE ───────────────────────────────────────────────────
//
// All of these, and anything short of them is a finding or "not checked":
//
//   the digest re-derives           the record says what it said when sealed
//   the file name agrees            when the name carries a digest prefix
//   every artefact's bytes match    under the root the caller names
//   the record's own exitCode is 0  it describes a run that ended clean
//   nothing in it is unfinished     every `complete` is `true`, and none of the
//                                   other ways this format says it is not
//   every requested property read   by the driver, and none of them as lost
//
// "Unfinished" is wider than a search for `complete: false` because the driver
// writes some unfinished checks as counts. A policy that sets
// `failOnIncomplete: false` lets all of them through with exitCode 0, and a
// reader who takes that 0 as "everything was checked" has been told something
// the record does not say.
//
// The last line is there for the same reason. With `failOn: critical` a driver from
// before 2026-12-29 exits 0 on a build in which it read a must-survive property as
// gone, when its fallback had brought the property back in a second file: that
// finding was `high`. This file is not free to call it clean without a word. The
// record's other findings below its own threshold do not change the answer, and are
// listed in the result. A property that was requested and that nobody read is "not
// checked", and a record written before the driver recorded its readings is in that
// position.
//
// ── WHAT IT NEVER MEANS ─────────────────────────────────────────────────────
//
// `checks.properties` looks up the requested property ids in a catalogue. Its
// `all-requested-reachable` says an extractor EXISTS for each of them. It does
// not say one ran, and it does not say a property holds in the artefact.
// `checks.propertyObservation` says that one ran and what it answered. That is
// the driver's word, read here and not repeated: see property-observation.mjs.
//
// ── IDS (every condition the toolchain side also names carries its id) ──────
//
//   VG-ART-050  the digest does not seal the record
//   VG-ART-060  an artefact the record names is not under the root
//   VG-ART-061  an artefact's bytes are not what the record says
//   VG-ART-063  an artefact is reached through a link
//   VG-ART-093  an artefact path is not a plain path under the root
//   VG-ART-094  the file name carries another record's digest
//   VG-ART-095  the record contradicts itself
//   VG-ART-096  the run the record describes did not end clean
//   VG-ART-097  the record reports a must-survive property as gone
//
// 050 and 094 stop the run and are exit 4: every other field would be read out
// of a record that is not the one that was written.

import { readFileSync } from 'node:fs';

import { PATH_ESCAPES, PATH_THROUGH_LINK, isNullDevice, plainPathProblem, resolveFrom, resolveInside } from './inside.mjs';
import { RepeatedNameError, parseJsonText } from './json-text.mjs';
import { readPropertyObservation } from './property-observation.mjs';
import { MalformedRecordError, rederiveDigest, sha256Hex } from './rederive.mjs';

/**
 * The driver record versions this file knows how to read. A new version is
 * added here only after reading what changed in it: until then it is
 * UNSUPPORTED and exit 3, because a check written for one shape and run on
 * another reports a pass it has not earned. New FIELDS do not need a new entry;
 * they are listed in the result as not read.
 */
export const DRIVER_RECORD_VERSIONS = Object.freeze(['compiler-evidence-v0']);
export const DRIVER_COMPONENT = 'driver';

export const CATALOGUE_NOTE =
  'checks.properties is a CATALOGUE check: it says whether an extractor exists for each requested ' +
  'property, not that one ran, and not that any property holds in the artefact.';

export const DRIVER_LIMITS = Object.freeze([
  'A record that was REGENERATED is not detected. The digest is computed from the record itself, so ' +
    'anyone who can write the file can write one that verifies. Knowing who wrote it takes a signature.',
  CATALOGUE_NOTE,
  "What checks.propertyObservation says about a property is the driver's own reading. It is held against " +
    'the rest of the record and is not repeated on the artefact.',
  "The record's `context` (time, host, timings) is outside its digest and can be edited without a trace.",
  'The recorded command line, flags and toolchain are covered by the digest and are not judged here.',
  'An artefact path is checked before the file is read, not while it is; a file swapped in between, ' +
    'and a hard link to a file elsewhere, are not seen.',
  'An absolute path elsewhere in the record is not looked for. The toolchain-side verifier reports one ' +
    '(VG-ART-051), so it can refuse a record that is clean here.',
]);

const SEVERITY_RANK = new Map(['low', 'medium', 'high', 'critical'].map((s, i) => [s, i]));

/** The driver's ids for a must-survive property that is not in the build it configured, and for one it could not read. */
const PROPERTY_LOST = 'VG-CFG-020';
const PROPERTY_NOT_OBSERVED = 'VG-CFG-024';

/**
 * What this file knows the format to contain, for the blocks listed. Anything
 * else in them is reported as not read. The other blocks (the command line, the
 * flags, the toolchain, the policy) are not judged at all, which is a limit
 * printed on every run.
 */
const KNOWN_FIELDS = Object.freeze({
  '': [
    'build', 'checks', 'component', 'context', 'driver', 'evidenceDigest', 'exitCode', 'exitReason',
    'findings', 'invocation', 'mode', 'policy', 'recordVersion', 'toolchain',
  ],
  '/build': ['artifacts', 'observation', 'shipping'],
  '/checks': ['fallback', 'flags', 'pluginIntegrity', 'properties', 'propertyObservation', 'responseFiles', 'toolchainPin'],
  '/checks/properties': [
    'catalogue', 'claim', 'complete', 'configured', 'counts', 'entries', 'requested', 'unanswerable', 'usable',
    'verdict',
  ],
  '/checks/propertyObservation': ['attempted', 'claim', 'complete', 'counts', 'deferred', 'properties', 'reason'],
});

const isBoolean = (v) => typeof v === 'boolean';
const isCount = (v) => Number.isInteger(v) && v >= 0;
const isWord = (v) => typeof v === 'string' && v !== '';
const more = (n) => n > 0;

/**
 * Fields every driver run writes, what they have to be, and — where the driver
 * records an unfinished check without the word `complete` — the value that
 * means so. A field that is missing is not a field that was fine: a record must
 * not verify cleaner for saying less.
 */
const ALWAYS_WRITTEN = Object.freeze([
  ['/build/shipping/attempted', isBoolean],
  // `null` is the driver's word for "there was none", in both.
  ['/build/shipping/signal', (v) => v === null || isWord(v)],
  ['/build/shipping/spawnError', (v) => v === null || isWord(v)],
  ['/checks/flags/environmentOverride/recoverable', isBoolean, (v) => !v],
  ['/checks/pluginIntegrity/complete', isBoolean],
  ['/checks/pluginIntegrity/findingCount', isCount],
  ['/checks/pluginIntegrity/malformedFindings', isCount, more],
  ['/checks/properties/complete', isBoolean],
  ['/checks/properties/requested', isCount],
  ['/checks/properties/unanswerable', isCount],
  ['/checks/responseFiles/unresolved', isCount, more],
  // `null` is the driver's word for "no pin was configured to compare with".
  ['/checks/toolchainPin/compilerInPinSet', (v) => v === null || isBoolean(v)],
  ['/checks/toolchainPin/mismatchCount', isCount],
  ['/checks/toolchainPin/status', isWord],
  ['/checks/toolchainPin/unobservedCount', isCount, more],
  ['/exitReason', (v) => typeof v === 'string'],
  ['/findings', Array.isArray],
  ['/invocation/unpairedXclang', isCount, more],
  ['/policy/failOn', (v) => SEVERITY_RANK.has(v)],
]);

/** The same for the blocks a run writes only when its policy asks for them. */
const WRITTEN_WHEN_ASKED = Object.freeze([
  ['/checks/fallback', '/checks/fallback/complete', isBoolean],
  ['/checks/propertyObservation', '/checks/propertyObservation/complete', isBoolean],
  ['/checks/flags/configured', '/checks/flags/configured/undecided', Array.isArray],
]);

/**
 * The `complete` fields the driver turns into exitCode 3 when its policy
 * asks for that. An unfinished anything-else is reported all the same, and is
 * not enough to call the exit code wrong.
 */
const COUNTED_BY_POLICY = Object.freeze([
  '/checks/fallback/complete',
  '/checks/pluginIntegrity/complete',
  '/checks/properties/complete',
  '/checks/propertyObservation/complete',
]);

/**
 * What stops the driver before it builds, whatever its policy tolerates. None of
 * these can stand beside exitCode 0.
 */
const STOPS_THE_BUILD = Object.freeze([
  ['/checks/properties/complete', (v) => v === false],
  ['/checks/properties/unanswerable', more],
  ['/checks/toolchainPin/compilerInPinSet', (v) => v === false],
  ['/checks/toolchainPin/mismatchCount', more],
  ['/checks/toolchainPin/status', (v) => v.startsWith('unreadable')],
]);

/** Lists the driver writes with their length beside them. The length is what it acted on. */
const COUNTED_LISTS = Object.freeze([
  ['/checks/properties/entries', '/checks/properties/requested'],
  ['/checks/toolchainPin/mismatches', '/checks/toolchainPin/mismatchCount'],
  ['/checks/toolchainPin/unobserved', '/checks/toolchainPin/unobservedCount'],
]);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** True for a document that presents itself as a driver record, of any version. */
export function isDriverRecordShape(record) {
  return (
    isObject(record) &&
    record.component === DRIVER_COMPONENT &&
    record.recordVersion !== undefined &&
    record.schemaVersion === undefined
  );
}

/**
 * Why this is not a record this file can check, or `null` when it is.
 *
 * @param {unknown} record
 * @returns {string|null}
 */
export function unsupportedDriverRecord(record) {
  if (!isObject(record)) return 'the document is not a JSON object';
  if (record.schemaVersion !== undefined) {
    return record.recordVersion === undefined
      ? `the document declares schemaVersion ${JSON.stringify(record.schemaVersion)}, which is not a driver record`
      : `the document declares both schemaVersion ${JSON.stringify(record.schemaVersion)} and recordVersion ` +
          `${JSON.stringify(record.recordVersion)}, so it is not one kind of document`;
  }
  if (record.component !== DRIVER_COMPONENT) {
    return `component is ${JSON.stringify(record.component)}, not ${JSON.stringify(DRIVER_COMPONENT)}`;
  }
  if (!DRIVER_RECORD_VERSIONS.includes(record.recordVersion)) {
    return (
      `recordVersion ${JSON.stringify(record.recordVersion)} is not one of ` +
      `${DRIVER_RECORD_VERSIONS.join(', ')}. A version nobody has read is not checked on a guess.`
    );
  }
  return null;
}

const at = (value, pointer) =>
  pointer === '' ? value : pointer.slice(1).split('/').reduce((v, k) => v?.[k], value);

/**
 * JSON pointers to every `complete` in a value that is not `true`, wherever it
 * sits. `null` and `"false"` do not say that a check finished either. `context`
 * is left out: it is outside the digest, so anybody can write one there.
 */
function incompletePointers(value, pointer = '', out = []) {
  if (value === null || typeof value !== 'object') return out;
  for (const [k, v] of Object.entries(value)) {
    if (pointer === '' && k === 'context') continue;
    const here = `${pointer}/${k.replaceAll('~', '~0').replaceAll('/', '~1')}`;
    if (k === 'complete' && v !== true) out.push(here);
    else incompletePointers(v, here, out);
  }
  return out;
}

function fieldsNotRead(record) {
  const out = [];
  for (const [pointer, known] of Object.entries(KNOWN_FIELDS)) {
    const block = at(record, pointer);
    if (!isObject(block)) continue;
    for (const k of Object.keys(block)) if (!known.includes(k)) out.push(`${pointer}/${k}`);
  }
  return out.sort();
}

function finding(id, severity, title, detail, path = null) {
  return { id, severity, title, detail, where: { kind: 'artifact', path, unit: null, pass: null } };
}

/** What the record says about the run it describes, held against itself. */
function checkOwnWords(record, observed, findings, checked, unchecked) {
  const { exitCode, exitReason, policy } = record;

  if (!Number.isInteger(exitCode)) {
    unchecked.push('/exitCode is missing or is not a number');
  } else if (exitCode === 3) {
    unchecked.push(`the record's own answer is exitCode 3 (${exitReason}): the driver could not finish a check`);
  } else if (exitCode !== 0) {
    findings.push(
      finding(
        'VG-ART-096',
        'high',
        'The run this record describes did not end clean',
        `The record's own exitCode is ${exitCode} (${exitReason}). The record may be intact; what it ` +
          'describes is not a clean build.',
      ),
    );
  } else {
    checked.push('exitCode');
  }

  const byValue = [];
  const usable = new Set();
  const unusable = new Set();
  for (const [pointer, is, unfinishedWhen] of ALWAYS_WRITTEN) {
    const value = at(record, pointer);
    if (!is(value)) unusable.add(pointer);
    else {
      usable.add(pointer);
      if (unfinishedWhen?.(value)) byValue.push(pointer);
    }
  }
  for (const [block, pointer, is] of WRITTEN_WHEN_ASKED) {
    if (at(record, block) !== undefined && !is(at(record, pointer))) unusable.add(pointer);
  }
  for (const [pointer] of COUNTED_LISTS) {
    const list = at(record, pointer);
    if (list !== undefined && !Array.isArray(list)) unusable.add(pointer);
  }
  const raised = usable.has('/findings') ? record.findings : [];
  for (const [i, f] of raised.entries()) {
    if (!isWord(f?.id)) unusable.add(`/findings/${i}/id`);
    if (!SEVERITY_RANK.has(f?.severity)) unusable.add(`/findings/${i}/severity`);
  }
  const undecided = '/checks/flags/configured/undecided';
  if (!unusable.has(undecided) && at(record, undecided)?.length > 0) byValue.push(undecided);
  const unfinished = [...incompletePointers(record).filter((p) => !unusable.has(p)), ...byValue];
  unchecked.push(...[...unusable].map((p) => `${p} is missing or unusable`));
  unchecked.push(...unfinished.map((p) => `${p} (the record does not say this check finished)`));

  const contradictions = [];
  if (Number.isInteger(exitCode) && (exitCode < 0 || exitCode > 4)) contradictions.push(`exitCode is ${exitCode}, and the driver ends with 0 to 4`);
  const fromPlugins = at(record, '/checks/pluginIntegrity/findingCount');
  if (usable.has('/checks/pluginIntegrity/findingCount') && usable.has('/findings') && fromPlugins > record.findings.length) {
    contradictions.push(`the plugin check found ${fromPlugins} and the record holds ${record.findings.length} finding(s) in all`);
  }
  for (const [pointer, count] of COUNTED_LISTS) {
    const list = at(record, pointer);
    if (Array.isArray(list) && usable.has(count) && list.length !== at(record, count)) {
      contradictions.push(`${pointer} holds ${list.length} and ${count} is ${at(record, count)}`);
    }
  }
  const { status, mismatchCount } = record.checks?.toolchainPin ?? {};
  if (usable.has('/checks/toolchainPin/status') && usable.has('/checks/toolchainPin/mismatchCount') && (status === 'mismatch') !== mismatchCount > 0) {
    contradictions.push(`the pin check says ${JSON.stringify(status)} and counts ${mismatchCount} mismatch(es)`);
  }
  if (Number.isInteger(exitCode) && usable.has('/exitReason') && (exitCode === 0) !== (exitReason === 'clean')) {
    contradictions.push(`exitCode is ${exitCode} and exitReason is ${JSON.stringify(exitReason)}`);
  }
  if (exitCode === 0) {
    const { attempted, exitCode: built } = record.build?.shipping ?? {};
    if (usable.has('/build/shipping/attempted') && (!attempted || built !== 0)) {
      contradictions.push(`exitCode is 0 and the build step says attempted=${attempted} exitCode=${built}`);
    }
    for (const pointer of ['/build/shipping/signal', '/build/shipping/spawnError']) {
      if (usable.has(pointer) && at(record, pointer) !== null) {
        contradictions.push(`exitCode is 0 and ${pointer} is ${JSON.stringify(at(record, pointer))}`);
      }
    }
    if (usable.has('/findings') && usable.has('/policy/failOn')) {
      const floor = SEVERITY_RANK.get(policy.failOn);
      // A severity nobody can read is not one under the threshold.
      const over = record.findings.filter((f) => (SEVERITY_RANK.get(f?.severity) ?? Infinity) >= floor);
      if (over.length > 0) {
        contradictions.push(
          `exitCode is 0 and ${over.length} finding(s) are at or above the recorded threshold ${policy.failOn}: ` +
            over.map((f) => `${f?.id ?? '(no id)'} ${f?.severity ?? '(no severity)'}`).join(', '),
        );
      }
    }
    for (const [pointer, stopped] of STOPS_THE_BUILD) {
      if (usable.has(pointer) && stopped(at(record, pointer))) {
        contradictions.push(`exitCode is 0 and ${pointer} is ${at(record, pointer)}, which stops the build under any policy`);
      }
    }
    const counted = unfinished.filter((p) => COUNTED_BY_POLICY.includes(p) || byValue.includes(p));
    if (policy?.failOnIncomplete === true && counted.length > 0) {
      contradictions.push(`exitCode is 0, the policy fails an unfinished check, and ${counted.join(', ')} is one`);
    }
  }

  contradictions.push(...observed.contradictions);
  if (contradictions.length > 0) {
    findings.push(
      finding(
        'VG-ART-095',
        'high',
        'The record contradicts itself',
        `${contradictions.join('; ')}. These were not written by one run.`,
      ),
    );
  } else {
    checked.push('the exit code against the checks beside it');
  }
}

/** The record's own findings, in the words that name them. */
function ownFindings(record) {
  const said = Array.isArray(record.findings) ? record.findings : [];
  return said.map((f) => ({ id: f?.id ?? null, severity: f?.severity ?? null, title: f?.title ?? null }));
}

/** What `checks.fallback` read, or `null` when the policy asked for none. */
function fallbackReading(record) {
  const block = record.checks?.fallback;
  if (!isObject(block)) return null;
  const rows = Array.isArray(block.properties) ? block.properties : [];
  return {
    status: block.status ?? null,
    verdict: block.verdict ?? null,
    properties: rows.map((p) => ({
      id: p?.id ?? null,
      before: p?.before ?? null,
      after: p?.after ?? null,
      verdict: p?.verdict ?? null,
      // Present only where the driver read the machine code as well.
      ...(p?.machine === undefined ? {} : { machine: p.machine }),
    })),
  };
}

/** The driver's words for a property that the build as it was configured does not have. */
const GONE = ['lost', 'still-lost', 'restored'];

/**
 * Whether a row that is no loss says what a driver may conclude from its reading of
 * the machine code: `preserved` when the code has the property, `not-applicable`
 * when there was nothing of the kind. A word of the IR that contradicts it leaves
 * the question open, and the driver then writes `unusable`.
 */
function agreesWithCode({ before, controlHeld, state, verdict }) {
  switch (verdict) {
    case 'preserved': return state === 'PRESENT' && controlHeld === true && before !== 'LOST';
    case 'not-applicable': return state === 'NOT_APPLICABLE'
      || (state === 'ABSENT' && !['PRESENT', 'REINTRODUCED', 'LOST'].includes(before));
    default: return false;
  }
}

/**
 * What `checks.fallback` says of the build as it was configured. Three places
 * say it: the reading of the IR (`before`), the reading of the machine code
 * where the driver made one, and the driver's own word on each property and on
 * the whole step. The driver's word for a loss is a loss. Of the two readings the
 * one of the machine code decides where it was made: an optimiser's last word is
 * the code, and ABSENT in the IR can be a form that reader does not know. Everything
 * else is a pass only when it is one of the words and shapes known here.
 */
function readFallback(record) {
  const out = { lost: [], unchecked: [] };
  const block = record.checks?.fallback;
  if (!isObject(block)) return out; // Reported by the `complete` it does not have.
  const { properties: rows, verdict: overall } = block;
  if (!Array.isArray(rows)) out.unchecked.push('/checks/fallback/properties is missing or unusable');

  for (const row of Array.isArray(rows) ? rows : []) {
    const { before = null, machine, verdict } = row ?? {};
    const id = JSON.stringify(row?.id) ?? 'a property with no id';
    if (GONE.includes(verdict)) out.lost.push(`checks.fallback calls ${id} ${verdict}`);
    else if (machine !== undefined) {
      const { controlHeld, state } = machine?.before ?? {};
      if (state === 'LOST' && controlHeld === true) out.lost.push(`checks.fallback reads ${id} as LOST in the machine code`);
      else if (!agreesWithCode({ before, controlHeld, state, verdict })) out.unchecked.push(`checks.fallback has no usable reading of ${id} in the machine code`);
    // Its control fell, so a word beside it is not a reading.
    } else if (verdict === 'unusable') out.unchecked.push(`checks.fallback has no usable reading of ${id}`);
    else if (verdict === 'not-applicable' && [null, 'NOT_APPLICABLE'].includes(before)) continue;
    else if (isWord(before) && before !== 'PRESENT') out.lost.push(`checks.fallback reads ${id} as ${before}`);
    else if (before !== 'PRESENT' || verdict !== 'preserved') out.unchecked.push(`checks.fallback has no usable reading of ${id}`);
  }

  if (overall === 'reject' || overall === 'restored') {
    if (out.lost.length === 0) out.lost.push(`checks.fallback ends in ${overall}, which it does only over a property that is gone`);
  } else if (overall === 'no-loss' ? rows?.length === 0 : !['not-applicable', 'disabled'].includes(overall)) {
    out.unchecked.push(`checks.fallback ends in ${JSON.stringify(overall)} and has ${rows?.length ?? 'no'} reading(s)`);
  }
  return out;
}

/**
 * A must-survive property the record reads as gone. Every place is asked, because
 * any one alone can be there: the finding, the driver's reading of each property,
 * and the fallback's.
 */
function checkReportedLosses(record, observed, fallback, findings, unchecked) {
  unchecked.push(...fallback.unchecked, ...observed.unchecked);
  for (const f of ownFindings(record)) {
    if (f.id === PROPERTY_NOT_OBSERVED) unchecked.push(`the record's own finding ${f.id}: a must-survive property was not observed`);
  }

  // A build that was refused shipped nothing to have lost anything. The driver's
  // reading was of the build this command line asks for, and stands either way.
  const shipped = record.build?.shipping?.attempted !== false;
  const lost = [
    ...observed.lost,
    ...(shipped ? ownFindings(record).filter((f) => f.id === PROPERTY_LOST).map((f) => `${f.id} ${f.severity}`) : []),
    ...(shipped ? fallback.lost : []),
  ];
  if (lost.length === 0) return;
  findings.push(
    finding(
      'VG-ART-097',
      'high',
      'The record reports a must-survive property as gone',
      `${lost.join('; ')}. The recorded policy fails a build at ${record.policy?.failOn}, and this one ended with ` +
        `exitCode ${record.exitCode}. An exit code says what the policy accepts, not what the artefact holds.`,
    ),
  );
}

/** What the driver records for a file it read nothing out of. */
const NO_BYTES = sha256Hex('');

/** Every artefact the record names, held against the bytes under `root`. */
function checkArtifacts(record, { root = null, recordRoot = null }, findings, checked, unchecked) {
  const artifacts = record.build?.artifacts;
  if (!Array.isArray(artifacts) || artifacts.length === 0) {
    unchecked.push('build.artifacts (the record names none, so nothing ties it to any bytes)');
    return;
  }
  // The driver leaves an output it could not find out of the list, in silence.
  // With no `-o` it expects one file for each source of a compile.
  const { action, output, sources } = record.invocation ?? {};
  if (typeof output === 'string') {
    if (!artifacts.some((a) => a?.path === output)) {
      unchecked.push(`build.artifacts does not list the output the command line names (${output})`);
    }
  } else if (output !== null) {
    unchecked.push('/invocation/output is missing or unusable');
  } else if (['compile', 'assemble'].includes(action)) {
    // Files and not entries: two sources with one base name are two entries for
    // the one object that the second compile wrote over the first.
    const listed = new Set(artifacts.map((a) => a?.path)).size;
    if (!(listed >= sources?.length)) {
      unchecked.push(`build.artifacts lists ${listed} file(s) and the command line has ${sources?.length ?? 'no list of'} source(s)`);
    }
  }
  for (const [i, art] of artifacts.entries()) {
    const field = `build.artifacts[${i}]`;
    if (isNullDevice(art?.path) && art.bytes === 0 && art.sha256 === NO_BYTES) {
      unchecked.push(`${field} (${art.path}: the null device keeps no bytes, so there are none to compare)`);
      continue;
    }
    // Asked with no root too: no root makes a path with `..` in it one to
    // follow. The record is input, and it would be choosing the file. A
    // recordRoot is the caller saying where the climb starts, and `root` where
    // it has to end.
    const problem = root !== null && recordRoot !== null ? null : plainPathProblem(art?.path);
    let place = null;
    if (problem !== null) place = { ok: false, id: PATH_ESCAPES, reason: problem };
    else if (root !== null) place = recordRoot === null ? resolveInside(root, art.path) : resolveFrom(recordRoot, root, art?.path);
    if (place === null) {
      unchecked.push(`${field} (${art.path}: no --root was given, so its bytes were not looked at)`);
    } else if (!place.ok) {
      unchecked.push(field);
      findings.push(
        finding(
          place.id,
          'critical',
          place.id === PATH_THROUGH_LINK
            ? 'An artefact is reached through a link'
            : 'An artefact path does not name a file under the root',
          `${field}.path is ${JSON.stringify(art?.path) ?? 'undefined'}: ${place.reason}. The file was not read.` +
            (place.id === PATH_ESCAPES && recordRoot === null
              ? " The driver writes paths relative to the policy's directory, so an ordinary output outside that " +
                'directory looks like this too. To check one, name that directory with --record-root and one that ' +
                'holds both with --root.'
              : ''),
          typeof art?.path === 'string' ? art.path : null,
        ),
      );
    } else if (!place.present) {
      unchecked.push(field);
      findings.push(
        finding(
          'VG-ART-060',
          'medium',
          'An artefact the record names is not under the root',
          `${art.path} is not there (${place.why}), so its digest could not be checked.`,
          art.path,
        ),
      );
    } else if (typeof art.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(art.sha256) || !Number.isInteger(art.bytes)) {
      unchecked.push(`${field} (it records no usable digest or no length to compare)`);
    } else {
      const bytes = readFileSync(place.abs);
      const actual = sha256Hex(bytes);
      if (actual === art.sha256 && bytes.length === art.bytes) {
        checked.push(`${field} ${art.path}`);
      } else {
        findings.push(
          finding(
            'VG-ART-061',
            'critical',
            'An artefact does not match the record',
            `${art.path}: the record says ${art.bytes} byte(s) hashing to ${art.sha256}; the file is ` +
              `${bytes.length} byte(s) hashing to ${actual}.`,
            art.path,
          ),
        );
      }
    }
  }
}

/** The answer for a record out of which nothing was read. */
const NOTHING_READ = Object.freeze({
  kind: 'driver-record',
  findings: [],
  checked: [],
  unchecked: ['*'],
  notRead: [],
  evidenceDigest: null,
  exitCode: null,
  exitReason: null,
  propertiesCheck: {
    verdict: null,
    meaning: 'catalogue-check',
    propertyHolds: 'NOT_ESTABLISHED',
    note: CATALOGUE_NOTE,
  },
  observation: 'NOT_IN_RECORD',
  propertyObservation: null,
  recordFindings: [],
  fallback: null,
  limits: DRIVER_LIMITS,
});

/**
 * Verify one driver record.
 *
 * @param {unknown} record  the parsed document
 * @param {{root?: string|null, recordRoot?: string|null, fileName?: string|null}} [opts]
 *   `root` is the directory no artefact may be outside of. The record's paths are
 *   relative to `recordRoot`, or to `root` when that is not given. `fileName` is
 *   the record's own file name, which is content-addressed when the driver
 *   chose it.
 * @returns {{
 *   kind: 'driver-record', verdict: string, findings: object[],
 *   checked: string[], unchecked: string[], notRead: string[],
 *   evidenceDigest: string|null, exitCode: number|null, exitReason: string|null,
 *   propertiesCheck: {verdict: string|null, meaning: 'catalogue-check', propertyHolds: 'NOT_ESTABLISHED', note: string},
 *   observation: 'NOT_IN_RECORD'|'DRIVER_READING'|'NOT_READ',
 *   propertyObservation: object|null,
 *   recordFindings: Array<{id: string|null, severity: string|null, title: string|null}>,
 *   fallback: {status: string|null, verdict: string|null, properties: object[]}|null,
 *   limits: readonly string[], error?: string, malformed?: boolean,
 * }}
 */
export function verifyDriverRecord(record, opts = {}) {
  const unsupported = unsupportedDriverRecord(record);
  if (unsupported !== null) return { ...NOTHING_READ, verdict: 'UNSUPPORTED', error: unsupported };

  const recorded = typeof record.evidenceDigest === 'string' ? record.evidenceDigest : null;
  const mismatch = (rest) => ({
    ...NOTHING_READ,
    verdict: 'EVIDENCE_MISMATCH',
    malformed: true,
    evidenceDigest: recorded,
    ...rest,
  });
  let recomputed;
  try {
    recomputed = rederiveDigest(record);
  } catch (e) {
    if (!(e instanceof MalformedRecordError)) throw e;
    return mismatch({ error: `the record cannot be canonicalised: ${e.message}` });
  }
  if (recorded !== recomputed) {
    return mismatch({
      findings: [
        finding(
          'VG-ART-050',
          'critical',
          'evidenceDigest does not match the record it seals',
          `Recorded ${recorded ?? '(none)'}, re-derived ${recomputed}. The record was changed after it was ` +
            'sealed, or was sealed by something that does not implement the rules.',
        ),
      ],
    });
  }
  const checked = ['evidenceDigest'];

  const named = /^driver-([0-9a-f]{16})\.json$/i.exec(opts.fileName ?? '');
  if (named !== null) {
    if (named[1].toLowerCase() !== recorded.slice(0, 16)) {
      return mismatch({
        checked,
        findings: [
          finding(
            'VG-ART-094',
            'critical',
            "The file name carries another record's digest",
            `${opts.fileName} holds a record whose digest is ${recorded}. The driver names a record after its ` +
              'content, so this one took the place of the record that had the name.',
            opts.fileName,
          ),
        ],
      });
    }
    checked.push('file name');
  }

  const findings = [];
  const unchecked = [];
  const observed = readPropertyObservation(record);
  const fallback = readFallback(record);
  checkOwnWords(record, observed, findings, checked, unchecked);
  checkReportedLosses(record, observed, fallback, findings, unchecked);
  checkArtifacts(record, opts, findings, checked, unchecked);

  const notRead = fieldsNotRead(record);
  return {
    ...NOTHING_READ,
    verdict:
      findings.length > 0
        ? 'FINDINGS_PRESENT'
        : unchecked.length > 0
          ? 'VERIFICATION_INCOMPLETE'
          : 'VERIFIED_CLEAN',
    findings,
    checked,
    unchecked,
    notRead,
    evidenceDigest: recorded,
    exitCode: record.exitCode ?? null,
    exitReason: record.exitReason ?? null,
    propertiesCheck: { ...NOTHING_READ.propertiesCheck, verdict: record.checks?.properties?.verdict ?? null },
    observation:
      (record.build?.observation ?? null) !== null || notRead.some((p) => /observ[^/]*$/i.test(p))
        ? 'NOT_READ'
        : observed.report !== null
          ? 'DRIVER_READING'
          : 'NOT_IN_RECORD',
    propertyObservation: observed.report,
    recordFindings: ownFindings(record),
    fallback: fallbackReading(record),
  };
}

/**
 * {@link verifyDriverRecord} for the text of the file. Only the text can show
 * that a name was written twice, and only its bytes that they are not UTF-8, so
 * a caller that has the file starts here.
 *
 * @param {string|Buffer} text  a SyntaxError is thrown when it is not JSON, or not UTF-8
 * @param {Parameters<typeof verifyDriverRecord>[1]} [opts]
 */
export function verifyDriverRecordText(text, opts = {}) {
  let record;
  try {
    record = parseJsonText(text);
  } catch (e) {
    if (!(e instanceof RepeatedNameError)) throw e;
    return { ...NOTHING_READ, verdict: 'EVIDENCE_MISMATCH', malformed: true, error: e.message };
  }
  return verifyDriverRecord(record, opts);
}
