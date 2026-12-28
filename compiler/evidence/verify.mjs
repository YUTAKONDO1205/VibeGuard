#!/usr/bin/env node
// Independent verifier for evidence records and bundles.
//
// INDEPENDENCE
//
//   Nothing on the verification path imports `canon.mjs`. The canonical text
//   is re-derived here from the written rules, with a different shape of code
//   (an explicit serialiser rather than sort-then-stringify), because a
//   verifier that shares the generator's implementation agrees with it by
//   construction and therefore proves nothing about any record. The only place
//   `canon.mjs` is loaded is the optional cross-check inside `--self-test`,
//   which is reported as its own section and is not part of verifying anything.
//
//   The shared calibration is `testdata/digest-vectors.json`: input/output
//   pairs that both sides must reproduce. A verifier that reproduces all of
//   them has a calibrated canonicaliser; one that does not has a bug in its own
//   serialisation, not a finding about a record.
//
// EXIT CODES (interfaces.md §7)
//
//   0  everything asked for was checked and nothing was found
//   2  findings at or above the failure threshold
//   3  a check could not be completed — a missing file, an unreadable record,
//      a schema version this verifier does not know. Never conflated with 0.
//   4  the record is malformed: it cannot be canonicalised at all (a
//      non-integer number, say), or its text gives one name twice, so nothing
//      downstream of it means anything.
//
// FINDING IDS
//
//   This component emits `VG-ART-05N` and `VG-ART-06N`. The namespace is the
//   artefact verifier's (interfaces.md §2); the 050–069 band is reserved here
//   for record-internal checks so that no other component in the namespace
//   collides with it. `VG-ART-093` to `-097` are here too: 093 is a path that
//   leaves the directory it is read from, and 094-097 belong to `driver-record.mjs`.
//   `VG-ART-080` to `-087` and `-092` are the ids ../../packages/evidence-verifier
//   gives the same conditions on a sealed bundle's manifest, and `-088` to `-091`
//   the ones it gives a `states[]` entry (cells.mjs; 091 is about the history).
//
// SCHEMA VERSIONS
//
//   `evidence-v0` and `evidence-v1` are both verified. v1 adds the double-entry
//   ledger (`ledger.mjs`) and is the only version asked for one; a v0 record is
//   checked exactly as it was before the ledger existed, and the reason that is
//   not a hole is in the README under "Why the ledger is a new schema version".

import { readFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, join, dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCell } from './cells.mjs';
import { findAbsolutePaths } from './paths.mjs';
import { auditDirectClockUse } from './clock.mjs';
import { reportCounts } from './counting.mjs';
import { isEntryPoint } from './entry.mjs';
import { assertNoSymlink, resolveInside, SymlinkRefused } from './fsguard.mjs';
import { ACCOUNTS, auditLedger, LEDGER_SCHEMA_VERSION } from './ledger.mjs';
import { listRecords, parseDocument, RepeatedMemberError } from './record-files.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Re-derivation of the canonical text, written from the rules.
// ---------------------------------------------------------------------------

export class MalformedRecordError extends Error {
  constructor(message, where) {
    super(where ? `${message} (at ${where})` : message);
    this.name = 'MalformedRecordError';
    this.where = where ?? null;
  }
}

/** Rule 1: the top-level keys removed before digesting. `context` goes whole. */
const EXCLUDED = ['context', 'evidenceDigest'];

/** A key the language treats as an array index. Derived here, not imported. */
function isArrayIndexKey(k) {
  if (typeof k !== 'string' || k.length === 0 || k.length > 10) return false;
  if (!/^(0|[1-9][0-9]*)$/.test(k)) return false;
  return Number(k) < 4294967295;
}

function serialise(v, where) {
  if (v === null) return 'null';
  const t = typeof v;
  if (t === 'boolean') return v ? 'true' : 'false';
  // Rule 3 is satisfied by construction: nothing here emits a space.
  if (t === 'string') return JSON.stringify(v);
  if (t === 'number') {
    // Rule 4.
    if (!Number.isFinite(v)) throw new MalformedRecordError(`non-finite number ${String(v)}`, where);
    if (!Number.isInteger(v)) {
      throw new MalformedRecordError(
        `non-integer number ${v}; a ratio is a pair of integer counts, and this is not ` +
          'a rounding question',
        where,
      );
    }
    if (!Number.isSafeInteger(v)) {
      throw new MalformedRecordError(`integer ${v} is outside the exact-integer range`, where);
    }
    return String(v);
  }
  if (Array.isArray(v)) {
    // Rule 2, second half: array order is significant and is never sorted.
    let s = '[';
    for (let i = 0; i < v.length; i++) {
      if (i > 0) s += ',';
      s += serialise(v[i], `${where}[${i}]`);
    }
    return `${s}]`;
  }
  if (t === 'object') {
    // Rule 2, first half: keys sort at every level, arrays of objects included.
    const keys = Object.keys(v).sort();
    let s = '{';
    for (let i = 0; i < keys.length; i++) {
      // A key a JS engine treats as an array index is moved to the front of the
      // property order ahead of every string key, so an implementation that
      // builds an object and stringifies it and one that emits the text
      // directly disagree on the bytes while both obey rule 2. The rule does
      // not say which wins, so the key is refused rather than guessed at.
      if (isArrayIndexKey(keys[i])) {
        throw new MalformedRecordError(
          `the key ${JSON.stringify(keys[i])} is an array index in JavaScript, and rule 2 does ` +
            'not determine the byte order for it',
          where,
        );
      }
      if (i > 0) s += ',';
      s += `${JSON.stringify(keys[i])}:${serialise(v[keys[i]], `${where}.${keys[i]}`)}`;
    }
    return `${s}}`;
  }
  throw new MalformedRecordError(`a value of type ${t} cannot appear in a record`, where);
}

/** The canonical text a digest is taken over, re-derived from the rules. */
export function rederiveCanonicalText(record) {
  let subject = record;
  if (record !== null && typeof record === 'object' && !Array.isArray(record)) {
    // No prototype, so that a top-level `__proto__` key is a member like any other.
    subject = Object.create(null);
    for (const k of Object.keys(record)) {
      if (!EXCLUDED.includes(k)) subject[k] = record[k];
    }
  }
  return serialise(subject, '$');
}

/** Rule 5. */
export function rederiveDigest(record) {
  return createHash('sha256').update(rederiveCanonicalText(record), 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------
// Record-level checks (evidence-v0).
// ---------------------------------------------------------------------------

const CONFIDENCE_BY_LEVEL = Object.freeze({
  'three-method': 'confirmed',
  'two-method': 'provisional',
  single: 'provisional',
  conflict: 'conflict',
  'stage-only': 'stage-only',
  'not-applicable': 'no-loss-observed',
  none: 'unresolved',
});

// A stage names the INTERVAL between the last checkpoint at which the property
// was seen and the first at which it was not. It is not a checkpoint name.
const STAGE_TABLE = Object.freeze([
  { last: null, first: 'preprocess', stage: 'preprocess', namesPass: false },
  { last: 'preprocess', first: 'ast', stage: 'ast', namesPass: false },
  { last: 'ast', first: 'ir-pre', stage: 'frontend-codegen', namesPass: false },
  { last: 'preprocess', first: 'ir-pre', stage: 'frontend-codegen', namesPass: false },
  { last: 'ir-pre', first: 'ir-post', stage: 'ir-pass', namesPass: true },
  { last: 'ir-post', first: 'asm', stage: 'backend', namesPass: false },
  { last: 'asm', first: 'artifact', stage: 'link', namesPass: false },
]);

/**
 * Record schema versions this verifier knows how to check.
 *
 * Both are checked, and they differ in exactly one place: v1 carries the
 * double-entry ledger and is held to it, v0 does not and is not. Anything else
 * is UNSUPPORTED, which here means "this verifier does not know the shape" and
 * lands on exit 3 rather than on 0.
 */
const KNOWN_RECORD_VERSIONS = Object.freeze(['evidence-v0', LEDGER_SCHEMA_VERSION]);

/** The one manifest version, the same way. */
const BUNDLE_SCHEMA_VERSION = 'evidence-bundle-v0';

/**
 * Why this record's `schemaVersion` is not one this verifier knows, or null
 * when it is one.
 *
 * One function, called from both entry points, because the two had drifted:
 * the gate lived in `verifyBundle` alone. That was harmless while no check in
 * `verifyRecord` was keyed on a version and stopped being harmless the moment
 * one was — `checkLedger` returns null for anything that is not exactly
 * `evidence-v1`, so a record relabelled `evidence-v2` went through `--record`
 * with the ledger silently skipped and exit 0, while the same bytes through
 * `--bundle` were UNSUPPORTED and exit 3. A version bump must not be a way to
 * buy a clean verdict, and one gate two callers share cannot be added to one
 * path and forgotten on the other.
 */
export function unsupportedVersion(record) {
  const v = record === null || typeof record !== 'object' ? undefined : record.schemaVersion;
  if (KNOWN_RECORD_VERSIONS.includes(v)) return null;
  const driver = v === undefined && record?.component === 'driver' ? '; this is a driver record, which --driver-record reads' : '';
  return `schemaVersion ${JSON.stringify(v)} is not one of ${KNOWN_RECORD_VERSIONS.join(', ')}${driver}`;
}

/** The stage the interval maps to. Total: anything unlisted is `compile`. */
export function stageForInterval(lastSeen, firstMissing) {
  if (firstMissing === null) return null;
  const row = STAGE_TABLE.find((r) => r.last === lastSeen && r.first === firstMissing);
  return row ? row.stage : 'compile';
}

export function finding(id, severity, title, detail, where = {}) {
  return {
    id,
    severity,
    title,
    detail,
    where: {
      kind: where.kind ?? 'artifact',
      path: where.path ?? null,
      unit: where.unit ?? null,
      pass: where.pass ?? null,
    },
  };
}

/**
 * Check one record. Does not touch the filesystem — see `verifyBundle` for the
 * checks that need the bytes on disk.
 *
 * @returns {{findings: object[], checked: string[], unchecked: string[]}}
 */
export function verifyRecord(record, opts = {}) {
  // The version gate is here rather than only in `verifyBundle`, so that every
  // caller passes it. A shape this verifier does not know is UNSUPPORTED — not
  // checked and not clean — and the checks below are written for the shapes it
  // does know. `verifyBundle` gates before it calls this, so it never sees this
  // return; `--record` used to have no gate at all.
  const unsupported = unsupportedVersion(record);
  if (unsupported !== null) {
    return { verdict: 'UNSUPPORTED', findings: [], checked: [], unchecked: ['*'], error: unsupported };
  }
  const findings = [];
  const checked = [];
  const unchecked = [];
  const path = opts.path ?? null;

  // 2. evidenceDigest matches a re-derivation under the rules.
  const recomputed = rederiveDigest(record);
  if (typeof record.evidenceDigest !== 'string') {
    findings.push(
      finding(
        'VG-ART-050',
        'high',
        'The record carries no evidenceDigest',
        `Re-derivation gives ${recomputed}; the record has no digest to compare it with.`,
        { path },
      ),
    );
  } else if (record.evidenceDigest !== recomputed) {
    findings.push(
      finding(
        'VG-ART-050',
        'critical',
        'evidenceDigest does not match the record it seals',
        `Recorded ${record.evidenceDigest}, re-derived ${recomputed}. This is a disagreement ` +
          'inside the evidence, not a tamper detection: nothing binds a record to an authority, ' +
          'so a record regenerated wholesale would agree with itself.',
        { path },
      ),
    );
  } else {
    checked.push('evidenceDigest');
  }

  // Absolute paths (interfaces.md §5).
  const leaks = findAbsolutePaths(record, { mode: opts.pathMode ?? 'strict' });
  if (leaks.length > 0) {
    findings.push(
      finding(
        'VG-ART-051',
        'medium',
        'The record carries an absolute path',
        leaks.map((l) => `${l.where} (${l.kind}): ${JSON.stringify(l.value)}`).join('; '),
        { path },
      ),
    );
  } else {
    checked.push('pathHygiene');
  }

  // command.argv is never empty.
  if (!record.command || !Array.isArray(record.command.argv)) {
    unchecked.push('command.argv');
  } else if (record.command.argv.length === 0) {
    findings.push(
      finding('VG-ART-052', 'medium', 'command.argv is empty', 'A record describes a compilation; its argv is never empty.', {
        kind: 'invocation',
        path,
      }),
    );
  } else {
    checked.push('command.argv');
  }

  const props = Array.isArray(record.properties) ? record.properties : [];
  if (props.length === 0) unchecked.push('properties');

  let observedFromStates = 0;
  for (const [n, pr] of props.entries()) {
    if (pr === null || typeof pr !== 'object') {
      unchecked.push(`properties[${n}] is not an object`);
      continue;
    }
    const named = typeof pr.propertyId === 'string' && pr.propertyId !== '';
    const pid = named ? pr.propertyId : `properties[${n}]`;
    if (!named) unchecked.push(`${pid} has no propertyId, so nothing says what was read`);
    // Written down as not observed is still not observed. The record is honest
    // about it, and the answer over it is 3 (interfaces.md section 7).
    for (const [i, cell] of (Array.isArray(pr.states) ? pr.states : []).entries()) {
      const at = `${pid} at ${typeof cell?.checkpoint === 'string' ? cell.checkpoint : `states[${i}]`}`;
      const read = readCell(cell, { wordsAllowed: record.schemaVersion === LEDGER_SCHEMA_VERSION });
      unchecked.push(...read.unchecked.map((why) => `${at}: ${why}`));
      findings.push(...read.findings.map(([id, title, detail]) => finding(id, 'high', title, `${at}: ${detail}.`, { path })));
    }
    const states = (Array.isArray(pr.states) ? pr.states : []).filter((s) => s !== null && typeof s === 'object');
    observedFromStates += states.filter((s) => s.verdict !== 'UNOBSERVED').length;

    // 5. confidence is what the table maps agreement.level to.
    const level = pr.agreement?.level;
    if (level === undefined) {
      unchecked.push(`${pid}.agreement.level`);
    } else if (!(level in CONFIDENCE_BY_LEVEL)) {
      findings.push(
        finding('VG-ART-053', 'medium', 'Unknown agreement level', `${pid}: agreement.level ${JSON.stringify(level)} is not in the table.`, { path }),
      );
    } else if (pr.confidence !== CONFIDENCE_BY_LEVEL[level]) {
      findings.push(
        finding(
          'VG-ART-053',
          'high',
          'confidence disagrees with agreement.level',
          `${pid}: level ${level} maps to ${CONFIDENCE_BY_LEVEL[level]}, record says ${JSON.stringify(pr.confidence)}. ` +
            'The map is many-to-one, so only this direction is checked.',
          { path },
        ),
      );
    }

    // 3. firstLoss.stage is the stage the interval maps to; 6. a pass is named
    //    only when the stage is ir-pass.
    const idx = states.findIndex((s) => s.verdict === 'ABSENT');
    let lastSeen = null;
    if (idx > 0) {
      for (let k = idx - 1; k >= 0; k--) {
        if (states[k].verdict === 'PRESENT') {
          lastSeen = states[k].checkpoint;
          break;
        }
      }
    }
    const firstMissing = idx === -1 ? null : states[idx].checkpoint;
    const expectedStage = stageForInterval(lastSeen, firstMissing);
    const recordedStage = pr.firstLoss?.stage ?? null;
    if (states.length === 0) {
      unchecked.push(`${pid}.firstLoss`);
    } else if (recordedStage !== expectedStage) {
      findings.push(
        finding(
          'VG-ART-054',
          'high',
          'firstLoss.stage is not the stage the interval maps to',
          `${pid}: last PRESENT ${lastSeen ?? '(none)'} -> first ABSENT ${firstMissing ?? '(none)'} maps to ` +
            `${JSON.stringify(expectedStage)}, record says ${JSON.stringify(recordedStage)}. A stage names an ` +
            'interval, not a checkpoint.',
          { path },
        ),
      );
    }

    const namedPass = pr.firstLoss?.pass ?? null;
    if (namedPass !== null && recordedStage !== 'ir-pass') {
      findings.push(
        finding(
          'VG-ART-055',
          'high',
          'A pass is named for a stage that cannot attribute one',
          `${pid}: stage ${JSON.stringify(recordedStage)} names pass ${JSON.stringify(namedPass)}; only ir-pass may.`,
          { path, pass: namedPass },
        ),
      );
    }

    // Chain consistency: PRESENT after a loss needs an explicit REINTRODUCED.
    let lost = false;
    let gone = false;
    for (const s of states) {
      if (s.state === 'REINTRODUCED' && !gone) {
        findings.push(finding('VG-ART-091', 'high', 'REINTRODUCED with no preceding loss',
          `${pid}: checkpoint ${JSON.stringify(s.checkpoint)} says the effect came back, and nothing before it says it was gone.`, { path }));
      }
      if (['ABSENT', 'LOST'].includes(s.state ?? s.verdict)) gone = true;
      if (s.verdict === 'ABSENT') lost = true;
      else if (s.verdict === 'PRESENT' && lost && s.state !== 'REINTRODUCED') {
        findings.push(
          finding(
            'VG-ART-056',
            'high',
            'A property reappears as PRESENT after a loss without a REINTRODUCED marker',
            `${pid}: checkpoint ${JSON.stringify(s.checkpoint)} is PRESENT again with state ${JSON.stringify(s.state)}.`,
            { path },
          ),
        );
        lost = false;
      }
    }

    // fragility is range-checked only; it is a property of the whole grid and
    // cannot be derived from one bundle's states[].
    const fr = pr.fragility;
    if (fr && typeof fr === 'object') {
      const ok =
        Number.isInteger(fr.lost) && Number.isInteger(fr.evaluated) && fr.lost >= 0 && fr.lost <= fr.evaluated;
      if (!ok) {
        findings.push(
          finding('VG-ART-057', 'medium', 'fragility is out of range', `${pid}: ${JSON.stringify(fr)} violates 0 <= lost <= evaluated, both integers.`, { path }),
        );
      }
    } else {
      unchecked.push(`${pid}.fragility`);
    }
  }
  if (props.length > 0) checked.push('properties');

  if (!Array.isArray(record.unresolved ?? [])) unchecked.push('unresolved is not a list, so what the record says it could not decide cannot be read');
  for (const u of Array.isArray(record.unresolved) ? record.unresolved : []) {
    unchecked.push(`unresolved: ${u?.propertyId ?? '(no property)'} at ${[u?.checkpoint ?? u?.checkpoints ?? '(no checkpoint)'].flat().join(' and ')}`);
  }

  // 4. coverage agrees with states[].
  const cov = record.coverage;
  if (!cov || !Number.isInteger(cov.observed) || !Number.isInteger(cov.planned)) {
    unchecked.push('coverage');
  } else {
    if (cov.observed !== observedFromStates) {
      findings.push(
        finding(
          'VG-ART-058',
          'high',
          'coverage.observed disagrees with states[]',
          `coverage.observed is ${cov.observed}; states[] holds ${observedFromStates} entries whose verdict is not UNOBSERVED.`,
          { path },
        ),
      );
    }
    if (cov.observed > cov.planned) {
      findings.push(
        finding('VG-ART-058', 'high', 'coverage.observed exceeds coverage.planned', `${cov.observed} > ${cov.planned}. planned comes from the manifest, never from what happened to run.`, { path }),
      );
    }
    const shortfall = cov.planned - cov.observed;
    const unresolved = Array.isArray(record.unresolved) ? record.unresolved : [];
    if (shortfall > 0) unchecked.push(`coverage: ${shortfall} of ${cov.planned} planned checkpoint(s) not observed`);
    if (shortfall > 0 && unresolved.length === 0) {
      findings.push(
        finding('VG-ART-059', 'medium', 'A coverage shortfall is not accounted for', `${shortfall} planned checkpoint(s) were not observed and unresolved[] is empty.`, { path }),
      );
    }
    if (cov.observed === observedFromStates && cov.observed <= cov.planned) checked.push('coverage');
  }

  // 7. The double-entry ledger, for records that declare one.
  const ledger = checkLedger(record, opts, findings, checked, unchecked);

  return ledger === null ? { findings, checked, unchecked } : { findings, checked, unchecked, ledger };
}

/**
 * The ledger section of `verifyRecord`, split out because it is the one check
 * here that is keyed on a schema version and because its four findings would
 * otherwise double the length of the function above.
 *
 * Returns the audit for the report, or `null` for a record that carries no
 * ledger by design. Pushes onto the caller's arrays rather than returning its
 * own, so that the `checked` / `unchecked` lists stay one list each.
 *
 * @returns {object|null}
 */
function checkLedger(record, opts, findings, checked, unchecked) {
  // A v0 record is not asked for a ledger and is not marked unchecked for not
  // having one. "A field nobody checked is not a field that passed" is about a
  // field the schema HAS; v0 has no ledger, so there is nothing to have looked
  // at. Adding it here would turn every record written before today into
  // VERIFICATION_INCOMPLETE, which says nothing true about any of them.
  if (record.schemaVersion !== LEDGER_SCHEMA_VERSION) return null;

  const audit = auditLedger(record, { declared: opts.declared, manifest: opts.manifest });
  const path = opts.path ?? null;

  if (!audit.checkable) {
    // Not a finding. Nothing was looked at, and exit 3 is the code for that.
    unchecked.push('ledger');
    return audit;
  }

  for (const im of audit.imbalances) {
    const cells = im.cells.map((c) => `${c.propertyId} (${c.reason})`).join('; ');
    // A cell in no account was not looked at either. An UNOBSERVED one is
    // unchecked, so this is too: otherwise a threshold above `high` would give
    // the record that leaves the cell out a better answer than the one that
    // says nobody looked.
    for (const c of im.cells) unchecked.push(`${c.propertyId} at ${im.checkpoint}: in no account`);
    findings.push(
      finding(
        'VG-ART-064',
        'high',
        'The ledger does not balance at a planned checkpoint',
        `${im.checkpoint}: the ${audit.source} declaration opens ${im.declared} account(s) here and ` +
          `${ACCOUNTS.join(' + ')} posts ${im.posted}. ` +
          `${im.declared - im.posted} cell(s) are in none of the four accounts: ${cells || '(none named)'}. ` +
          'A cell nobody posted is a checkpoint nobody can say was looked at, which is the difference ' +
          'between "we did not look" and "it was not there" going missing by omission rather than by ' +
          'a wrong word.',
        { path },
      ),
    );
  }
  if (audit.imbalances.length === 0) checked.push('ledger');

  if (audit.writtenLedger.problems.length > 0) {
    findings.push(
      finding(
        'VG-ART-065',
        'high',
        "The record's own ledger disagrees with the recomputed one",
        `${audit.writtenLedger.problems.join('; ')}. The verdict rests on the recomputation, never on ` +
          "the record's totals; this says the record's summary and its own detail were produced by two " +
          'different pieces of arithmetic, and at most one of them is right.',
        { path },
      ),
    );
  }
  if (!audit.writtenLedger.comparable) {
    // The record may keep its own tally for a reader. This verifier never takes
    // a count from it, so its absence costs nothing but is still not a pass.
    unchecked.push('ledger.entries');
  } else if (audit.writtenLedger.uncompared.length > 0) {
    // An entry that leaves a number out is a number nobody compared, and the
    // block is UNCHECKED for it even when everything present agreed. Counting
    // the shell as CHECKED inverted the incentive: `[{"checkpoint":"ir-pre"},
    // {"checkpoint":"ir-post"}]` — the planned names and not one count —
    // compared nothing and bought VERIFIED_CLEAN, while honestly omitting the
    // `entries` key cost exit 3. A producer must never be able to buy a cleaner
    // verdict by writing less, so the two answer the same.
    unchecked.push('ledger.entries');
  } else if (audit.writtenLedger.problems.length === 0) {
    checked.push('ledger.entries');
  }

  if (audit.undeclared.length > 0) {
    findings.push(
      finding(
        'VG-ART-066',
        'medium',
        'The record reports a property the declaration does not open an account for',
        `${JSON.stringify(audit.undeclared)} appear in properties[] and not in the ${audit.source} ` +
          'declaration. Their states are carried in the record and are counted in no column of the ' +
          'ledger, so nothing holds them against a plan.',
        { path },
      ),
    );
  }

  if (audit.posted !== null && audit.posted.offPlan.length > 0) {
    findings.push(
      finding(
        'VG-ART-068',
        'medium',
        'The record carries a state at a checkpoint the declaration does not plan for it',
        `${audit.posted.offPlan.map((o) => `${o.propertyId} at ${o.checkpoint}`).join('; ')}. The ` +
          `${audit.source} declaration plans none of those cells for the property that carries it, so no ` +
          'account was opened for them and the states are posted to no column. This is `VG-ART-066` along ' +
          "the other axis: narrowing `plannedCheckpoints` — the whole list, or one property's own — " +
          'takes a column out of the ledger without taking anything out of the record, and the books ' +
          'then balance because the row is gone rather than because it was accounted for.',
        { path },
      ),
    );
  }

  if (audit.source !== 'record') {
    if (!audit.declarations.comparable) {
      unchecked.push('ledger.declaration');
    } else if (audit.declarations.problems.length > 0) {
      findings.push(
        finding(
          'VG-ART-067',
          'high',
          "The declaration in force and the record's own declaration disagree",
          `${audit.declarations.problems.join('; ')}. The ledger was balanced against the ` +
            `${audit.source} declaration; the record was written against a different list of accounts.`,
          { path },
        ),
      );
    } else {
      checked.push('ledger.declaration');
    }
  }

  return audit;
}

/** Every file under `dir`, as sorted POSIX paths. A link is an entry here and is not followed. */
function filesUnder(dir, prefix = '') {
  return readdirSync(join(dir, prefix), { withFileTypes: true, encoding: 'buffer' }).flatMap((e) => {
    const rel = `${prefix}${e.name.toString('utf8')}`;
    // Such a name decodes to a string that another file can have too, so no list
    // can name it.
    if (!Buffer.from(rel.slice(prefix.length), 'utf8').equals(e.name)) return [`${rel} (a name that is not UTF-8)`];
    return e.isDirectory() ? filesUnder(dir, `${rel}/`) : [rel];
  }).sort();
}

/**
 * The files in the bundle against the list of them.
 *
 * A bundle sealed by packages/evidence-bundle has `manifest.files`, and then every
 * file but the manifest has to be on it with its digest. The bundles this
 * component is tested on have no list. What belongs to one of those is the
 * record, the manifest and the artefact the record names, and anything else is
 * just as unlisted; what cannot be answered without a list is returned, and is
 * printed on every run.
 *
 * The seal is asked for whenever there is a list. Deleting `bundleDigest` would
 * otherwise be the way to add a file, list it, and be clean.
 *
 * @returns {string[]} what was not covered
 */
function checkContents(dir, manifest, record, findings, checked, unchecked) {
  const add = (id, severity, title, detail, path) => findings.push(finding(id, severity, title, detail, { path }));
  const isSealed = sealedForm(manifest);
  if (isSealed) {
    const { bundleDigest, ...sealed } = manifest;
    const recomputed = rederiveDigest(sealed);
    if (recomputed === bundleDigest) checked.push('manifest.bundleDigest');
    else if (typeof bundleDigest === 'string') add('VG-ART-080', 'critical', 'bundleDigest does not match the manifest it seals', `Recorded ${bundleDigest}, re-derived ${recomputed}.`, 'manifest.json');
    else add('VG-ART-080', 'high', 'The manifest carries no bundleDigest', `It is ${JSON.stringify(bundleDigest ?? null)}, so nothing seals the file list. Re-derivation gives ${recomputed}.`, 'manifest.json');
  }
  const files = manifest?.files;
  const listed = Array.isArray(files) && files.length > 0;
  if (isSealed && !listed) add('VG-ART-082', 'high', 'The manifest lists no files', 'files is not a list with anything on it, so the manifest commits to nothing in the bundle.', 'manifest.json');
  const known = new Set(['manifest.json', ...(listed ? files.map((f) => f?.path) : ['evidence.json', record?.artifact?.path])]);
  for (const [i, f] of (listed ? files : []).entries()) {
    const inside = resolveInside(dir, f?.path);
    if ((f?.path ?? null) === null) {
      add('VG-ART-082', 'high', 'An entry of the file list names no file', `files[${i}] is ${JSON.stringify(f ?? null)}.`, 'manifest.json');
    } else if (files.findIndex((other) => other?.path === f.path) !== i) {
      add('VG-ART-093', 'critical', 'The manifest lists one path twice', `files[${i}] ${JSON.stringify(f.path)} is on the list already, and two entries can say two things about one file.`, 'manifest.json');
    } else if (inside.kind === 'escape') {
      add('VG-ART-093', 'critical', 'A path in the manifest does not stay inside the bundle', `files[${i}] ${JSON.stringify(f.path)}: ${inside.reason}. It was not read.`, 'manifest.json');
    } else if (inside.kind === 'link') {
      add('VG-ART-063', 'critical', 'A listed file is reached through a symbolic link', `${f.path}: ${inside.reason}. It was not read.`, f.path);
    } else if (!existsSync(inside.path) || !statSync(inside.path).isFile()) {
      add('VG-ART-083', 'critical', 'A file the manifest lists is missing from the bundle', `${f.path} is not a file in the bundle.`, f.path);
    } else {
      const bytes = readFileSync(inside.path);
      const actual = createHash('sha256').update(bytes).digest('hex');
      if (!Number.isInteger(f.bytes)) unchecked.push(`manifest.files[${i}].bytes`);
      if (Number.isInteger(f.bytes) && bytes.length !== f.bytes) add('VG-ART-084', 'critical', 'A listed file has a different length', `${f.path}: the manifest says ${f.bytes} byte(s), the file has ${bytes.length}.`, f.path);
      else if (actual !== f.sha256) add('VG-ART-085', 'critical', 'A listed file has different content', `${f.path}: the manifest says ${f.sha256}, the bytes hash to ${actual}.`, f.path);
    }
  }
  for (const rel of filesUnder(dir).filter((r) => !known.has(r))) {
    add('VG-ART-086', 'high', 'The bundle holds a file that nothing lists',
      `${rel} is ${listed ? 'not in manifest.files' : 'not evidence.json, manifest.json or the artefact the record names'}, so nothing says it belongs to the bundle and no digest covers it.`, rel);
  }
  if (listed) checked.push('manifest.files');
  if (isSealed) return ['the context of evidence.json is outside its digest, and was not checked'];
  return [
    'this bundle has no file list (manifest.files): a file that was added is reported, one that was taken away is not, except the record and its artefact',
    `no digest covers manifest.json${manifest === null ? ', and there is none here' : ': only its evidenceDigest and declares were held against the record'}`,
    'the context of a document is outside its digest, and was not checked',
  ];
}

/** Whether packages/evidence-bundle wrote this manifest, or somebody who wants it to look so. */
const sealedForm = (manifest) => ['files', 'bundleDigest'].some((k) => manifest?.[k] !== undefined);

/**
 * What a sealed manifest says about the record, the artefact and its own context.
 *
 * Its top-level `evidenceDigest` and `context` are outside `bundleDigest` (rule 1),
 * so they can be edited without moving it. `binds` and `contextDigest` are the
 * sealed copies, and are what is compared.
 */
function checkBinds(manifest, record, findings, checked, unchecked) {
  const add = (id, title, detail) => findings.push(finding(id, 'high', title, detail, { path: 'manifest.json' }));
  const { evidenceDigest: bound = null, artifact = null } = manifest.binds ?? {};
  if (typeof manifest.evidenceDigest !== 'string') unchecked.push('manifest.evidenceDigest');
  if (typeof bound !== 'string') unchecked.push('manifest.binds.evidenceDigest');
  else {
    if (typeof manifest.evidenceDigest === 'string' && manifest.evidenceDigest !== bound) {
      add('VG-ART-081', "The manifest's two copies of evidenceDigest disagree", `The unsealed one says ${manifest.evidenceDigest}, the sealed one ${bound}.`);
    }
    if (bound !== record.evidenceDigest) add('VG-ART-062', 'The manifest names a different evidenceDigest', `manifest.json says ${bound}, evidence.json says ${record.evidenceDigest}.`);
    else checked.push('manifest.binds.evidenceDigest');
  }

  const named = [record.artifact?.path, record.artifact?.sha256];
  if (named.every((v) => typeof v === 'string')) {
    if (artifact === null) unchecked.push('manifest.binds.artifact');
    else if (artifact.path === named[0] && artifact.sha256 === named[1]) checked.push('manifest.binds.artifact');
    else add('VG-ART-087', 'The manifest and the record name different artefacts', `The manifest binds ${JSON.stringify(artifact)}, the record names ${named.join(', ')}.`);
  }

  if (typeof manifest.contextDigest !== 'string') {
    unchecked.push('manifest.contextDigest');
    return;
  }
  let actual;
  try {
    actual = createHash('sha256').update(serialise(manifest.context ?? null, '$.context'), 'utf8').digest('hex');
  } catch (e) {
    if (!(e instanceof MalformedRecordError)) throw e;
    actual = `nothing: ${e.message}`;
  }
  if (actual === manifest.contextDigest) checked.push('manifest.contextDigest');
  else add('VG-ART-092', "contextDigest does not match the manifest's context", `Recorded ${manifest.contextDigest}, the context digests to ${actual}.`);
}

/**
 * `manifest.json`, or why there is nothing to hold the bundle against.
 *
 * `unreadable` is a manifest that is there and says nothing. Neither that nor a
 * bundle without the file is checked; only what is printed about it differs.
 *
 * @returns {{manifest: object|null, unreadable: boolean, malformed?: string, unsupported?: string}}
 */
function readManifest(dir) {
  const path = join(dir, 'manifest.json');
  if (!existsSync(path)) return { manifest: null, unreadable: false };
  let parsed;
  try {
    parsed = parseDocument(readFileSync(path));
  } catch (e) {
    return { manifest: null, unreadable: true, ...(e instanceof RepeatedMemberError ? { malformed: `manifest.json: ${e.message}` } : {}) };
  }
  // A manifest that parses to something that is not a JSON object is a
  // manifest nobody could read: no `evidenceDigest` to compare, no
  // `declares` block to hold the ledger against, nothing cross-checked. It
  // lands on `unchecked` beside the ones that do not parse at all.
  //
  // This guard is on the SHAPE because the version of this code that read
  // the manifest once, for the ledger as well as for the digest, lost it.
  // The code it replaced had both the parse and `man.evidenceDigest` inside
  // one `try`, so a `manifest.json` holding the four bytes `null` threw on
  // the property access and was reported UNCHECKED / exit 3; with the parse
  // alone in the `try` and the access guarded by `manifest !== null`, the
  // same bundle answered VERIFIED_CLEAN / exit 0. That is an unchecked
  // cross-check reported as a clean one, which is the one conflation this
  // component's exit codes exist to prevent. `null`, `[]`, `"x"` and `3`
  // now all answer the way `null` did before, by the rule rather than by
  // which line happened to throw.
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { manifest: null, unreadable: true };
  // As for a record: rules this file does not know are not checked on a best guess.
  if (parsed.schemaVersion !== BUNDLE_SCHEMA_VERSION) {
    return { manifest: null, unreadable: false, unsupported: `manifest.json declares schemaVersion ${JSON.stringify(parsed.schemaVersion)}, not ${BUNDLE_SCHEMA_VERSION}` };
  }
  return { manifest: parsed, unreadable: false };
}

/**
 * Verify a bundle directory: the record, plus the checks that need bytes.
 *
 * @returns {{verdict: string, findings: object[], checked: string[], unchecked: string[], digest: string|null}}
 */
export function verifyBundle(dir, opts = {}) {
  const evidencePath = join(dir, 'evidence.json');
  // Inside a bundle the boundary is the bundle: a link above it is the
  // caller's problem and was already refused when the caller was handed the
  // path, but a link on `evidence.json` or on the artefact is this function's.
  try {
    assertNoSymlink(evidencePath, { boundary: dir, role: 'the record' });
    assertNoSymlink(join(dir, 'manifest.json'), { boundary: dir, role: 'the manifest' });
  } catch (e) {
    if (!(e instanceof SymlinkRefused)) throw e;
    return {
      verdict: 'FINDINGS_PRESENT',
      findings: [
        finding('VG-ART-063', 'critical', `A symbolic link on the path to ${e.role}`, e.message, { path: basename(e.target) }),
      ],
      checked: [],
      unchecked: ['*'],
      digest: null,
      error: e.message,
    };
  }
  const malformed = (error) => ({
    verdict: 'EVIDENCE_MISMATCH', findings: [], checked: [], unchecked: ['*'], digest: null, malformed: true, error,
  });
  // The manifest is read BEFORE the record, because it is the second book: when it
  // carries a `declares` block that is where the ledger's declared accounts come
  // from, and a declaration resolved after the record had already been counted
  // would be a declaration that could not affect the count.
  const read = readManifest(dir);
  if (read.malformed !== undefined) return malformed(read.malformed);
  const { manifest } = read;
  /** No record to check. The files the manifest lists can still be held against it, and the record is one of them. */
  const withoutRecord = (verdict, unchecked, error) => {
    const res = { verdict, findings: [], checked: [], unchecked: [unchecked], digest: null, error };
    try {
      if (sealedForm(manifest)) res.notCovered = checkContents(dir, manifest, null, res.findings, res.checked, res.unchecked);
    } catch (e) {
      if (e instanceof MalformedRecordError) return malformed(e.message);
      throw e;
    }
    return res.findings.length > 0 ? { ...res, verdict: 'FINDINGS_PRESENT' } : res;
  };
  if (read.unsupported !== undefined) return withoutRecord('UNSUPPORTED', '*', read.unsupported);
  if (!existsSync(evidencePath)) return withoutRecord('VERIFICATION_INCOMPLETE', 'evidence.json', `no evidence.json under ${dir}`);
  let record;
  try {
    record = parseDocument(readFileSync(evidencePath));
  } catch (e) {
    if (e instanceof RepeatedMemberError) return malformed(`evidence.json: ${e.message}`);
    return withoutRecord('VERIFICATION_INCOMPLETE', 'evidence.json', `evidence.json does not parse: ${e.message}`);
  }
  const unsupported = unsupportedVersion(record);
  if (unsupported !== null) return withoutRecord('UNSUPPORTED', '*', unsupported);

  let res;
  let notCovered;
  try {
    res = verifyRecord(record, { ...opts, manifest, path: 'evidence.json' });
    notCovered = checkContents(dir, manifest, record, res.findings, res.checked, res.unchecked);
  } catch (e) {
    if (e instanceof MalformedRecordError) return malformed(e.message);
    throw e;
  }
  const { findings, checked, unchecked } = res;

  // 1. artifact.sha256 matches the bytes on disk.
  const art = record.artifact;
  if (art && typeof art.path === 'string' && typeof art.sha256 === 'string') {
    const inside = resolveInside(dir, art.path);
    const p = inside.path;
    if (inside.kind === 'escape') {
      unchecked.push('artifact.sha256');
      findings.push(
        finding('VG-ART-093', 'critical', 'The artefact path does not stay inside the bundle', `${JSON.stringify(art.path)}: ${inside.reason}. It was not read. A digest of a file outside the bundle says nothing about the bundle.`, {
          kind: 'artifact',
          path: art.path,
        }),
      );
    } else if (inside.kind === null && !(existsSync(p) && statSync(p).isFile())) {
      unchecked.push('artifact.sha256');
      findings.push(
        finding('VG-ART-060', 'medium', 'The referenced artefact is not in the bundle', `${art.path} is missing; its digest could not be checked.`, {
          kind: 'artifact',
          path: art.path,
        }),
      );
    } else if (inside.kind === 'link') {
      unchecked.push('artifact.sha256');
      findings.push(
        finding('VG-ART-063', 'critical', 'The referenced artefact is reached through a symbolic link', `${art.path} is, or is under, a link; its bytes were neither read nor hashed. A digest taken through a link is a true statement about a file the report does not name.`, {
          kind: 'artifact',
          path: art.path,
        }),
      );
    } else {
      const actual = createHash('sha256').update(readFileSync(p)).digest('hex');
      if (actual !== art.sha256) {
        findings.push(
          finding(
            'VG-ART-061',
            'critical',
            'The artefact does not match the record',
            `${art.path}: record says ${art.sha256}, bytes hash to ${actual}. This is a disagreement between ` +
              'the artefact and the evidence, not tamper detection.',
            { kind: 'artifact', path: art.path },
          ),
        );
      } else {
        checked.push('artifact.sha256');
      }
    }
  } else {
    unchecked.push('artifact.sha256');
  }

  // Cross-check against the bundle manifest.
  if (read.unreadable) {
    unchecked.push('manifest.json');
  } else if (manifest === null) {
    // No manifest.json at all. Until 2026-12-23 this was silent, on the argument
    // that a document the bundle does not carry has no unchecked field. But the
    // file list, the seal, the context digest and `declares` are all in it, so
    // deleting that one file switched every one of those checks off and the
    // bundle read clean. A record without a bundle is what --record is for.
    unchecked.push('manifest.json');
  } else if (sealedForm(manifest)) {
    checkBinds(manifest, record, findings, checked, unchecked);
  } else if (typeof manifest.evidenceDigest !== 'string') {
    // A manifest that is there and names no digest. `evidence-bundle-v0` has
    // that field, so this is a field nobody compared rather than a document
    // nobody has, and it is UNCHECKED. Leaving it silent would let a producer
    // buy a clean verdict by deleting a line — the same inverted incentive the
    // ledger's own `entries` block is guarded against below.
    unchecked.push('manifest.evidenceDigest');
  } else if (manifest.evidenceDigest !== record.evidenceDigest) {
    findings.push(
      finding('VG-ART-062', 'high', 'The manifest names a different evidenceDigest', `manifest.json says ${manifest.evidenceDigest}, evidence.json says ${record.evidenceDigest}.`, {
        path: 'manifest.json',
      }),
    );
  } else {
    checked.push('manifest.evidenceDigest');
  }

  // A field nobody could check is not a field that passed. Reporting
  // VERIFIED_CLEAN over an unchecked field is exactly the conflation of "we did
  // not look" with "it is clean" that the exit codes exist to prevent, so an
  // unchecked field lands on 3 rather than on 0.
  const verdict =
    findings.length > 0
      ? 'FINDINGS_PRESENT'
      : unchecked.length > 0
        ? 'VERIFICATION_INCOMPLETE'
        : 'VERIFIED_CLEAN';
  const out = { verdict, findings, checked, unchecked, notCovered, digest: record.evidenceDigest ?? null };
  if (res.ledger) out.ledger = res.ledger;
  return out;
}

// ---------------------------------------------------------------------------
// Self-test against the vectors.
// ---------------------------------------------------------------------------

export function loadVectors(file) {
  const p = file ?? join(HERE, 'testdata', 'digest-vectors.json');
  // A vector file reached through a link calibrates this verifier against
  // whatever is at the far end while the report names the near end.
  assertNoSymlink(p, { role: 'the vector file' });
  return JSON.parse(readFileSync(p, 'utf8'));
}

/**
 * Reproduce every vector with the re-derivation above, and, unless asked not
 * to, confirm the generator in `canon.mjs` produces the same bytes.
 *
 * `total` and `negativesTotal` are the counting contract's `inputs` for this
 * entry point. They can be zero — a vector file holding `{"vectors":[]}`
 * reproduces every one of its nought vectors — and the caller must not read
 * that as success. See counting.mjs.
 */
export async function selfTest({ crossCheck = true, file, log = () => {} } = {}) {
  const vec = loadVectors(file);
  const results = { total: 0, passed: 0, failed: [], negativesTotal: 0, negativesPassed: 0, cross: null };

  for (const v of vec.vectors) {
    results.total++;
    let text;
    let digest;
    try {
      text = rederiveCanonicalText(v.input);
      digest = createHash('sha256').update(text, 'utf8').digest('hex');
    } catch (e) {
      results.failed.push({ name: v.name, reason: `threw: ${e.message}` });
      continue;
    }
    if (text !== v.canonicalText) {
      results.failed.push({ name: v.name, reason: `canonicalText\n    want ${JSON.stringify(v.canonicalText)}\n    got  ${JSON.stringify(text)}` });
      continue;
    }
    if (digest !== v.digest) {
      results.failed.push({ name: v.name, reason: `digest want ${v.digest} got ${digest}` });
      continue;
    }
    results.passed++;
    log(`  ok   ${v.name}`);
  }

  for (const v of vec.mustFail ?? []) {
    results.negativesTotal++;
    let threw = null;
    try {
      rederiveCanonicalText(v.input);
    } catch (e) {
      threw = e;
    }
    if (threw) {
      results.negativesPassed++;
      log(`  ok   ${v.name} (rejected: ${threw.message.split('\n')[0].slice(0, 70)})`);
    } else {
      results.failed.push({ name: v.name, reason: 'expected the canonicaliser to refuse this input, it did not' });
    }
  }

  if (crossCheck) {
    const canon = await import('./canon.mjs');
    const mismatches = [];
    for (const v of vec.vectors) {
      const a = canon.canonicalJson(v.input);
      const d = canon.evidenceDigest(v.input);
      if (a !== v.canonicalText) mismatches.push(`${v.name}: canonicalJson ${JSON.stringify(a)}`);
      if (d !== v.digest) mismatches.push(`${v.name}: evidenceDigest ${d}`);
    }
    for (const v of vec.mustFail ?? []) {
      let threw = false;
      try {
        canon.canonicalJson(v.input);
      } catch {
        threw = true;
      }
      if (!threw) mismatches.push(`${v.name}: canon.mjs accepted an input it must refuse`);
    }
    results.cross = { checked: vec.vectors.length + (vec.mustFail?.length ?? 0), mismatches };
  }

  return results;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export const SEVERITY_ORDER = { low: 0, medium: 1, high: 2, critical: 3 };

/**
 * The bundles at or under `root`, and the names of the entries that are none.
 *
 * Either file makes one. Asked for `evidence.json` alone, a bundle left the scan,
 * and the count, when its record was deleted. A link is taken for one unless it
 * leads to a file: `verifyBundle` refuses it by name, and dropping it here would be
 * silent about a bundle somebody can see in the directory.
 */
function findBundleDirs(root) {
  const isBundle = (dir) => ['evidence.json', 'manifest.json'].some((name) => existsSync(join(dir, name)));
  if (isBundle(root)) return { dirs: [root], others: [] };
  const [dirs, others] = [[], []];
  for (const e of readdirSync(root, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const path = join(root, e.name);
    const taken = e.isSymbolicLink() ? !statSync(path, { throwIfNoEntry: false })?.isFile() : e.isDirectory() && isBundle(path);
    if (taken) dirs.push(path);
    else others.push(e.name);
  }
  return { dirs, others };
}

function usage() {
  return [
    'usage: node verify.mjs <mode>',
    '',
    '  --self-test [--no-cross-check]   reproduce every vector in testdata/',
    '  --bundle <dir>                   verify one bundle directory',
    '  --bundles <dir>                  verify every bundle directory under <dir>',
    '  --record <file>                  verify one evidence.json, no filesystem checks',
    '  --declared <file>                hold an evidence-v1 record against THIS declaration',
    '  --driver-record <file>           verify one driver record (driver-<16 hex>.json)',
    '  --driver-records <dir>           verify every driver record in <dir>',
    '  --root <dir>                     the directory no artefact of a driver record may be outside',
    '                                   of. Without it none is compared and the answer is exit 3',
    '  --record-root <dir>              the directory of the policy the driver ran under, which is',
    '                                   what its record\'s paths are relative to. Default: --root.',
    '                                   Needed for an output outside that directory (../build/x.o)',
    '  --digest <file>                  print the re-derived digest of a JSON file',
    '  --clock-audit <dir>              fail if anything but clock.mjs reads a clock',
    '  --paths <file> [--mode m]        report absolute paths in a JSON file',
    '',
    '  --json                           machine-readable output',
    '  --fail-on <low|medium|high|critical>   threshold for exit 2 (default low)',
    '  --allow-empty                    an empty input set is the expected outcome',
    '  --link-boundary <dir>            stop the symlink walk at <dir>',
    '',
    'Every mode prints `inputs=N checked=N skipped=S`, and N=0 exits 3 unless',
    '--allow-empty was passed. A symlink anywhere on the path to an input is',
    'refused rather than followed.',
    '',
    'An evidence-v1 record carries a ledger and is held to it. Without --declared',
    'the declared accounts come from the record itself, which catches a record',
    'that dropped a property from one of its two books and cannot catch one that',
    'dropped it from both; --declared names an outside document and closes that.',
    '',
    'exit: 0 clean, 2 findings at/above threshold, 3 could not complete, 4 malformed record',
  ].join('\n');
}

/** One of these is run. `--clock-audit` may stand alone and then audits this directory. */
const MODES = ['--self-test', '--clock-audit', '--paths', '--digest', '--record', '--driver-record', '--driver-records', '--bundle', '--bundles'];
const TAKES_VALUE = ['--paths', '--digest', '--record', '--driver-record', '--driver-records', '--bundle', '--bundles',
  '--declared', '--root', '--record-root', '--mode', '--vectors', '--fail-on', '--link-boundary'];
/** What `--mode` may say (paths.mjs). Another word reported nothing for a path that starts with a slash. */
const PATH_MODES = ['strict', 'machine-roots'];
const STANDS_ALONE = ['--self-test', '--no-cross-check', '--json', '--allow-empty'];

/**
 * Why this command line cannot be run as written, or null when it can.
 *
 * `val` below takes the first value of an option and nothing reads the rest.
 * `--driver-record dir/*.json`, which a shell turns into several names, checked
 * the first record and exited 0 with a failed one named on the same line. Two
 * modes on one line did the same: the first won and the other was never run.
 */
function argProblem(argv) {
  const isOption = (a) => a === '--clock-audit' || TAKES_VALUE.includes(a) || STANDS_ALONE.includes(a);
  const seen = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!isOption(a)) return `unexpected argument ${JSON.stringify(a)}: an option takes one value, after a space`;
    if (seen.has(a)) return `${a} is given twice and only one of them would be read`;
    seen.add(a);
    if (STANDS_ALONE.includes(a)) continue;
    const hasValue = i + 1 < argv.length && argv[i + 1] !== '' && !isOption(argv[i + 1]);
    if (hasValue) i += 1;
    else if (a !== '--clock-audit') return `${a} needs a value`;
  }
  const oneOf = { '--fail-on': Object.keys(SEVERITY_ORDER), '--mode': PATH_MODES };
  for (const [option, words] of Object.entries(oneOf)) {
    const given = argv[argv.indexOf(option) + 1];
    if (seen.has(option) && !words.includes(given)) return `${option} ${JSON.stringify(given)} is not one of ${words.join(', ')}`;
  }
  if (seen.has('--record-root') && !seen.has('--root')) return '--record-root says where the paths start, and --root has to say where they may end';
  const modes = MODES.filter((m) => seen.has(m));
  return modes.length > 1 ? `${modes.join(' and ')} are different runs; give one` : null;
}

/**
 * The argv reader, the counting reporter and the link guard, built once and
 * handed to whichever mode runs.
 *
 * These four used to be closures at the top of `main`, which is what made every
 * mode below a branch of one 217-line body: seven modes deep, ten-odd decision
 * points, and no way to read the exit-code contract of one of them without
 * scrolling past the other six. Each mode is now its own function taking this,
 * and `main` is the dispatch table it always claimed to be.
 */
function cliContext(argv) {
  const flag = (name) => argv.includes(name);
  const val = (name, dflt = null) => {
    const i = argv.indexOf(name);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : dflt;
  };
  const asJson = flag('--json');
  const allowEmpty = flag('--allow-empty');
  const failOn = SEVERITY_ORDER[val('--fail-on', 'low')]; // argProblem has refused a word that is not in it
  const counts = (inputs, checked, skipped, what, where = null) =>
    reportCounts({ inputs, checked, skipped, allowEmpty, what, where }, { json: asJson });
  /**
   * Refuse a linked input. Returns the exit code to use, or `null` when the
   * path is fine. A link is a finding (2), not an incompleteness (3): the tool
   * could have read something, and the reason it did not is that what it would
   * have read is not what it was asked for.
   */
  const refuseLink = (p, role) => {
    if (!p) return null;
    try {
      assertNoSymlink(p, { role, boundary: val('--link-boundary') });
      return null;
    } catch (e) {
      if (!(e instanceof SymlinkRefused)) throw e;
      process.stderr.write(`${e.message}\n`);
      counts(1, 0, 1, 'input', p);
      return 2;
    }
  };
  /**
   * Read the declaration named by `--declared`, if any.
   *
   * Returns `{value, code}`: `value` is the parsed document, or `null` when the
   * flag was not given, and `code` is the exit code to use when it was given and
   * could not be read. A named declaration that cannot be read is exit 3, one
   * that gives a name twice is exit 4, and neither is a quiet fall back to the record's own list: falling back answers a
   * question about one document by consulting a different one.
   */
  const declared = () => {
    const f = val('--declared');
    if (!f) return { value: null, code: null };
    const guard = refuseLink(f, 'the declaration');
    if (guard !== null) return { value: null, code: guard };
    if (!existsSync(f)) {
      process.stderr.write(`cannot read the declaration ${f}\n`);
      counts(1, 0, 1, 'declaration', f);
      return { value: null, code: 3 };
    }
    try {
      return { value: parseDocument(readFileSync(f)), code: null };
    } catch (e) {
      const repeated = e instanceof RepeatedMemberError;
      process.stderr.write(`the declaration ${repeated ? 'is malformed' : 'does not parse'}: ${e.message}\n`);
      counts(1, 0, 1, 'declaration', f);
      return { value: null, code: repeated ? 4 : 3 };
    }
  };

  return { flag, val, asJson, failOn, counts, refuseLink, declared };
}

/**
 * One line about the ledger, on the human-readable path.
 *
 * It prints the four columns even when they balance. A check whose output is
 * empty when it passes is a check nobody can tell ran, and this one has to be
 * tellable from a log: the whole point of it is that a missing cell is visible.
 */
function ledgerLine(audit) {
  if (!audit) return null;
  if (!audit.checkable) return `ledger: NOT CHECKED - ${audit.why}`;
  const cells = audit.posted.entries.reduce((n, e) => n + e.declared, 0);
  const cols = audit.posted.entries
    .map((e) => `${e.checkpoint} ${ACCOUNTS.map((a) => `${a}=${e[a]}`).join(' ')} of ${e.declared}`)
    .join(', ');
  const n = audit.posted.declaredPropertyCount;
  return `ledger: ${audit.source} declaration, ${n} declared propert${n === 1 ? 'y' : 'ies'}, ${cells} planned cell(s) - ${cols}`;
}

/** `--self-test`: reproduce every calibration vector. */
async function runSelfTest({ flag, val, asJson, counts }) {
  const r = await selfTest({
    crossCheck: !flag('--no-cross-check'),
    file: val('--vectors'),
    log: asJson ? () => {} : (s) => process.stdout.write(`${s}\n`),
  });
  if (asJson) {
    process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
  } else {
    process.stdout.write(`\nvectors: ${r.passed}/${r.total} reproduced, must-fail: ${r.negativesPassed}/${r.negativesTotal} refused\n`);
    if (r.cross) {
      process.stdout.write(
        r.cross.mismatches.length === 0
          ? `cross-check: canon.mjs agrees on all ${r.cross.checked} vectors\n`
          : `cross-check: ${r.cross.mismatches.length} disagreement(s):\n  ${r.cross.mismatches.join('\n  ')}\n`,
      );
    }
    for (const f of r.failed) process.stdout.write(`  FAIL ${f.name}: ${f.reason}\n`);
  }
  // A vector file with nothing in it reproduced every one of its nought
  // vectors and exited 0, from the day this file was written until the day
  // the counting contract was applied to it. `inputs` is both halves of the
  // file — the vectors and the must-fail inputs — because a file that lost
  // one half is as empty a calibration as one that lost both.
  //
  // Every vector that was loaded was examined, so `checked` is `inputs` and
  // `skipped` is nought: a vector that failed to reproduce was checked, and
  // calling it skipped would hide a failure inside a count that reads as
  // housekeeping.
  const inputs = r.total + r.negativesTotal;
  const settled = counts(inputs, inputs, 0, 'vector', val('--vectors') ?? 'testdata/digest-vectors.json');
  const bad = r.failed.length > 0 || (r.cross && r.cross.mismatches.length > 0);
  if (bad) return 3;
  return settled.code ?? 0;
}

/** `--clock-audit`: fail if anything but clock.mjs reads a clock. */
function runClockAudit({ val, asJson, counts }) {
  const dir = val('--clock-audit', HERE);
  const r = auditDirectClockUse(resolve(dir));
  if (asJson) process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
  else {
    process.stdout.write(`clock audit: ${r.filesExamined} of ${r.filesScanned} file(s) examined, ${r.sites.length} direct clock read(s)\n`);
    for (const s of r.sites) process.stdout.write(`  ${s.file}:${s.line}  ${s.kind}  ${s.text}\n`);
  }
  // An empty scan is not a clean scan. Nought findings out of nought files
  // read is the shape of a guard pointed at the wrong directory, and returning
  // 0 for it is how it stays pointed there. The emptiness test now lives in
  // counting.mjs so that this mode and every other one share it.
  // `filesScanned` counts the exempt file too; `filesExamined` is what was
  // read. The difference is the skip, and it is named rather than absorbed.
  const settled = counts(r.filesScanned, r.filesExamined, r.filesScanned - r.filesExamined, 'file', dir);
  if (r.sites.length > 0) return 2;
  return settled.code ?? 0;
}

/** `--paths`: report absolute paths in a JSON file. */
function runPaths({ val, asJson, counts, refuseLink }) {
  const f = val('--paths');
  const guard = refuseLink(f, 'the file to scan');
  if (guard !== null) return guard;
  if (!f || !existsSync(f)) {
    process.stderr.write(`cannot read ${f}\n`);
    counts(1, 0, 1, 'file');
    return 3;
  }
  let value;
  try {
    value = parseDocument(readFileSync(f));
  } catch (e) {
    if (!(e instanceof RepeatedMemberError)) throw e;
    process.stderr.write(`malformed document: ${e.message}\n`);
    counts(1, 0, 1, 'file', f);
    return 4;
  }
  const leaks = findAbsolutePaths(value, { mode: val('--mode', 'strict') });
  if (asJson) process.stdout.write(`${JSON.stringify(leaks, null, 2)}\n`);
  else {
    process.stdout.write(`${leaks.length} absolute path(s)\n`);
    for (const l of leaks) process.stdout.write(`  ${l.where} (${l.in}, ${l.kind}): ${JSON.stringify(l.value)}\n`);
  }
  const settled = counts(1, 1, 0, 'file', f);
  if (leaks.length > 0) return 2;
  return settled.code ?? 0;
}

/** `--digest`: print the re-derived digest of a JSON file. */
function runDigest({ val, counts, refuseLink }) {
  const f = val('--digest');
  const guard = refuseLink(f, 'the file to digest');
  if (guard !== null) return guard;
  if (!f || !existsSync(f)) {
    process.stderr.write(`cannot read ${f}\n`);
    counts(1, 0, 1, 'file');
    return 3;
  }
  try {
    process.stdout.write(`${rederiveDigest(parseDocument(readFileSync(f)))}\n`);
    const settled = counts(1, 1, 0, 'file', f);
    return settled.code ?? 0;
  } catch (e) {
    process.stderr.write(`malformed record: ${e.message}\n`);
    counts(1, 0, 1, 'file', f);
    return 4;
  }
}

/** Read and parse the record named by `--record`, or the exit code to use. */
function readRecord(f, counts) {
  if (!f || !existsSync(f)) {
    process.stderr.write(`cannot read ${f}\n`);
    counts(1, 0, 1, 'record');
    return { code: 3 };
  }
  try {
    return { rec: parseDocument(readFileSync(f)) };
  } catch (e) {
    const repeated = e instanceof RepeatedMemberError;
    process.stderr.write(`${repeated ? 'malformed record' : 'does not parse'}: ${e.message}\n`);
    counts(1, 0, 1, 'record', f);
    return { code: repeated ? 4 : 3 };
  }
}

/** `--record`: verify one evidence.json, no filesystem checks. */
function runRecord({ val, asJson, failOn, counts, refuseLink, declared }) {
  const f = val('--record');
  const guard = refuseLink(f, 'the record');
  if (guard !== null) return guard;
  const dec = declared();
  if (dec.code !== null) return dec.code;
  const read = readRecord(f, counts);
  if (read.code !== undefined) return read.code;
  let r;
  try {
    r = verifyRecord(read.rec, { path: f, declared: dec.value });
  } catch (e) {
    process.stderr.write(`malformed record: ${e.message}\n`);
    counts(1, 0, 1, 'record', f);
    return 4;
  }
  // A schema this verifier does not know: not checked, and therefore not clean.
  // `--bundle` always answered this way; `--record` did not, and a record
  // relabelled to an unknown version exited 0 with the ledger skipped.
  if (r.verdict === 'UNSUPPORTED') {
    if (asJson) process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
    else process.stdout.write(`UNSUPPORTED  ${r.error}\n`);
    counts(1, 0, 1, 'record', f);
    return 3;
  }
  if (asJson) process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
  else {
    process.stdout.write(`checked: ${r.checked.join(', ') || '(nothing)'}\n`);
    if (r.unchecked.length) process.stdout.write(`unchecked: ${r.unchecked.join(', ')}\n`);
    const line = ledgerLine(r.ledger);
    if (line) process.stdout.write(`${line}\n`);
    for (const x of r.findings) process.stdout.write(`  [${x.severity}] ${x.id} ${x.title}\n    ${x.detail}\n`);
    // `--fail-on` is a gate on the EXIT CODE, not on the check. Findings under
    // the threshold are found, printed and carried in `--json`, and the run
    // still exits 0; saying so here keeps that 0 from being read as "nothing
    // was found". Every ledger finding is high or medium, so `--fail-on
    // critical` suppresses all of them.
    const under = r.findings.filter((x) => SEVERITY_ORDER[x.severity] < failOn);
    if (under.length > 0) {
      process.stdout.write(
        `note: ${under.length} finding(s) are below --fail-on and do not change the exit code: ` +
          `${[...new Set(under.map((x) => x.id))].join(', ')}\n`,
      );
    }
  }
  const settled = counts(1, 1, 0, 'record', f);
  if (r.findings.some((x) => SEVERITY_ORDER[x.severity] >= failOn)) return 2;
  // A field nobody could check is not a field that passed. `verifyBundle`
  // has always said so by returning VERIFICATION_INCOMPLETE; this mode used
  // to return 0 over the same unchecked list, so the same record answered
  // differently depending on which flag was used to look at it.
  if (r.unchecked.length > 0) return 3;
  return settled.code ?? 0;
}

/** What the driver read about each requested property, one line for each. */
function printObservation({ observation, notJudged }) {
  const say = (s) => process.stdout.write(`       ${s}\n`);
  const q = (v) => JSON.stringify(v);
  if (observation === null) say('property observation: not in this record');
  for (const p of observation?.properties ?? []) {
    say(`property ${q(p.id)}: ${q(p.state)}, reader ${q(p.reader)}${p.readAt === null ? '' : `, read at ${q(p.readAt)}`}: ${q(p.reason)}`
      + (p.nothingRead ? '. Nothing was read here, so this says nothing about the property' : ''));
  }
  for (const d of observation?.deferred ?? []) {
    const by = d.readBy.map((r) => `${q(r.path ?? r.component ?? r.extractor)} at ${q(r.checkpoint)}`).join(', ');
    say(`property ${q(d.id)}: deferred, read by ${by || 'no component the record names'}: ${q(d.reason)}. This record says nothing about it`);
  }
  if (observation?.properties.length > 0) say("these states are the driver's own reading, and were not repeated here on the artefact");
  if (notJudged.length > 0) say(`another observation in this record, not judged here: ${notJudged.join(', ')}`);
}

/** One driver record, on the human-readable path. */
function printDriverRecord(name, r) {
  const files = r.artifacts ? `  artefacts=${r.artifacts.matched}/${r.artifacts.listed}` : '';
  const exit = r.exitReason === undefined ? '' : `  driver exit ${r.exitCode} (${r.exitReason})`;
  process.stdout.write(`${r.verdict}  ${name}  digest=${(r.digest ?? '-').slice(0, 16)}${files}${exit}\n`);
  for (const f of r.findings) process.stdout.write(`       [${f.severity}] ${f.id} ${f.title}\n         ${f.detail}\n`);
  for (const u of r.unchecked) process.stdout.write(`       unchecked: ${u}\n`);
  if (r.error) process.stdout.write(`       ${r.error}\n`);
  if (!r.properties) return;
  // Quoted: these are the record's words, and a line break in one would otherwise
  // write a line of this report.
  for (const f of r.recordFindings) {
    process.stdout.write(`       the record's own finding: [${JSON.stringify(f.severity)}] ${JSON.stringify(f.id)} ${JSON.stringify(f.title)}\n`);
  }
  process.stdout.write(`       checks.properties.verdict is ${JSON.stringify(r.properties.verdict)}: ${r.properties.meaning}\n`);
  printObservation(r.properties);
  process.stdout.write('       not judged here: the recorded command line, flags, policy and toolchain '
    + `(its pin status is ${JSON.stringify(r.pinStatus)})\n`);
  if (r.notRead.length > 0) process.stdout.write(`       in the record and not judged: ${r.notRead.join(', ')}\n`);
  process.stdout.write('       context (time, host) is outside the digest and was not checked\n');
}

/** `--driver-record` / `--driver-records`: driver records against the files they name. */
async function runDriverRecords({ val, asJson, failOn, counts, refuseLink }) {
  // Loaded here because driver-record.mjs imports this file.
  const { verifyDriverRecord } = await import('./driver-record.mjs');
  const one = val('--driver-record');
  const given = one ?? val('--driver-records');
  const guard = refuseLink(given, one ? 'the record' : 'the record directory')
    ?? refuseLink(val('--root'), 'the artefact root') ?? refuseLink(val('--record-root'), 'the record root');
  if (guard !== null) return guard;
  const [root, recordRoot] = [val('--root'), val('--record-root')];
  for (const [name, dir] of [['--root', root], ['--record-root', recordRoot]]) {
    if (dir !== null && !(existsSync(dir) && statSync(dir).isDirectory())) {
      process.stderr.write(`${name} is not a directory: ${dir}\n`);
      counts(0, 0, 0, 'driver record', given);
      return 3;
    }
  }
  if (!given || !existsSync(given) || statSync(given).isDirectory() === (one !== null)) {
    process.stderr.write(`cannot read ${given}\n`);
    counts(1, 0, 1, 'driver record');
    return 3;
  }
  // Every JSON file, not only the names the driver would have chosen: a record
  // left out because of its name is one nobody hears about.
  const listed = one ? { records: [basename(one)], signatures: [], orphans: [], others: [] } : listRecords(given);
  const from = one ? dirname(one) : given;
  const files = [...listed.records, ...listed.orphans].sort().map((n) => join(from, n));
  const notChecked = (error) => ({ verdict: 'VERIFICATION_INCOMPLETE', findings: [], checked: [], unchecked: ['*'], digest: null, error });
  const report = [];
  let examined = 0;
  for (const f of files) {
    const linked = refuseLink(f, 'the record');
    if (linked !== null) return linked;
    const name = basename(f);
    let r;
    if (listed.orphans.includes(name)) {
      r = notChecked('a detached signature with no record beside it: the record it signs is gone, or has another name');
    } else {
      try {
        if (!statSync(f).isFile()) throw new Error('it is not a regular file');
        r = verifyDriverRecord(parseDocument(readFileSync(f)), { root, recordRoot, fileName: name });
      } catch (e) {
        // One file must not end the run: the records after it have an answer too.
        if (e instanceof RepeatedMemberError) r = { ...notChecked(e.message), verdict: 'EVIDENCE_MISMATCH', malformed: true };
        else r = notChecked(e instanceof SyntaxError ? `does not parse: ${e.message}` : `could not be checked: ${e.message}`);
      }
    }
    if (r.verdict !== 'UNSUPPORTED' && !(r.error && !r.malformed)) examined += 1;
    report.push({ record: name, ...r });
    if (!asJson) printDriverRecord(name, r);
  }
  const say = (s) => (asJson ? process.stderr : process.stdout).write(s);
  if (listed.signatures.length > 0) say(`not checked here, ${listed.signatures.length} detached signature(s): ${listed.signatures.join(', ')}\n`);
  if (listed.others.length > 0) say(`not read, in the same directory: ${listed.others.join(', ')}\n`);
  if (asJson) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    const n = (v) => report.filter((r) => r.verdict === v).length;
    process.stdout.write(`\n${report.length} driver record(s): ${n('VERIFIED_CLEAN')} clean, ${n('FINDINGS_PRESENT')} with findings, `
      + `${n('VERIFICATION_INCOMPLETE') + n('UNSUPPORTED')} incomplete or unsupported, ${n('EVIDENCE_MISMATCH')} not the record that was sealed\n`);
    const carrying = report.filter((r) => r.recordFindings?.length > 0).length;
    if (carrying > 0) process.stdout.write(`records with findings the driver recorded itself, listed above: ${carrying}\n`);
    const under = [...new Set(report.flatMap((r) => r.findings).filter((x) => SEVERITY_ORDER[x.severity] < failOn).map((x) => x.id))];
    if (under.length > 0) process.stdout.write(`note: findings below --fail-on do not change the exit code: ${under.join(', ')}\n`);
    process.stdout.write('clean here means: sealed as written, the files have these bytes, the driver exited 0, no check was left unfinished,\n'
      + "and no property the driver had to read is gone or unread. The driver's other findings below its policy's threshold do not change it.\n"
      + 'It does not mean a security property holds, and it does not say who wrote the record.\n');
  }
  const settled = counts(files.length, examined, files.length - examined, 'driver record', given);
  if (report.some((r) => r.malformed)) return 4;
  if (report.some((r) => r.findings.some((x) => SEVERITY_ORDER[x.severity] >= failOn))) return 2;
  if (report.some((r) => r.unchecked.length > 0)) return 3;
  return settled.code ?? 0;
}

/** One line per bundle, on the human-readable path. */
function printBundle(name, r) {
  const label = { VERIFIED_CLEAN: 'ok  ', VERIFICATION_INCOMPLETE: 'open', UNSUPPORTED: 'open' }[r.verdict] ?? 'FAIL';
  process.stdout.write(`${label} ${name}  ${r.verdict}  digest=${(r.digest ?? '-').slice(0, 16)}  checked=${r.checked.length} unchecked=${r.unchecked.length}\n`);
  const line = ledgerLine(r.ledger);
  if (line) process.stdout.write(`       ${line}\n`);
  for (const f of r.findings) process.stdout.write(`       [${f.severity}] ${f.id} ${f.title}\n         ${f.detail}\n`);
  for (const u of r.unchecked) process.stdout.write(`       unchecked: ${u}\n`);
  if (r.error) process.stdout.write(`       ${r.error}\n`);
  for (const n of r.notCovered ?? []) process.stdout.write(`       not covered: ${n}\n`);
}

/** `--bundle` / `--bundles`: verify one bundle directory, or every one under a root. */
function runBundles({ flag, val, asJson, failOn, counts, refuseLink, declared }) {
  const given = val('--bundle') ?? val('--bundles');
  const guard = refuseLink(given, 'the bundle directory');
  if (guard !== null) return guard;
  const dec = declared();
  if (dec.code !== null) return dec.code;
  const root = resolve(given);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    process.stderr.write(`not a directory: ${root}\n`);
    counts(0, 0, 0, 'bundle', root);
    return 3;
  }
  const { dirs, others } = flag('--bundle') ? { dirs: [root], others: [] } : findBundleDirs(root);
  if (others.length > 0) (asJson ? process.stderr : process.stdout).write(`not a bundle, and not looked at: ${others.join(', ')}\n`);
  if (dirs.length === 0) {
    process.stderr.write(`no bundle directories under ${root}\n`);
    const settled = counts(0, 0, 0, 'bundle', root);
    return settled.code ?? 0;
  }
  const report = [];
  let worst = 0;
  let incomplete = 0;
  let malformed = 0;
  for (const d of dirs) {
    const r = verifyBundle(d, { declared: dec.value });
    const name = d.split(sep).pop();
    report.push({ bundle: name, ...r });
    if (r.malformed) malformed++;
    else if (r.verdict === 'VERIFICATION_INCOMPLETE' || r.verdict === 'UNSUPPORTED') incomplete++;
    for (const f of r.findings) worst = Math.max(worst, SEVERITY_ORDER[f.severity] + 1);
    if (!asJson) printBundle(name, r);
  }
  if (asJson) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    process.stdout.write(`\n${dirs.length} bundle(s): ${report.filter((r) => r.verdict === 'VERIFIED_CLEAN').length} clean, ${report.filter((r) => r.findings.length > 0).length} with findings, ${incomplete} incomplete, ${malformed} malformed\n`);
    // As in `runRecord`: a finding under the threshold is still a finding, and
    // the 0 it exits with is the caller's gate rather than a clean bill.
    const under = report.flatMap((r) => r.findings).filter((x) => SEVERITY_ORDER[x.severity] < failOn);
    if (under.length > 0) {
      process.stdout.write(
        `note: ${under.length} finding(s) are below --fail-on and do not change the exit code: ` +
          `${[...new Set(under.map((x) => x.id))].join(', ')}\n`,
      );
    }
  }
  const settled = counts(dirs.length, dirs.length - malformed, malformed, 'bundle', root);
  if (malformed > 0) return 4;
  if (worst > failOn) return 2;
  // Not `incomplete`: a bundle with a finding under the threshold and a field
  // nobody checked counts as one with findings, and is not clean either.
  if (report.some((r) => r.unchecked.length > 0)) return 3;
  return settled.code ?? 0;
}

async function main(argv) {
  const cli = cliContext(argv);

  if (argv.length === 0 || cli.flag('--help') || cli.flag('-h')) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }

  const problem = argProblem(argv);
  if (problem !== null) {
    process.stderr.write(`${problem}. Nothing was checked.\n`);
    cli.counts(0, 0, 0, 'input');
    return 3;
  }

  if (cli.flag('--self-test')) return runSelfTest(cli);
  if (cli.flag('--clock-audit')) return runClockAudit(cli);
  if (cli.flag('--paths')) return runPaths(cli);
  if (cli.flag('--digest')) return runDigest(cli);
  if (cli.flag('--record')) return runRecord(cli);
  if (cli.flag('--driver-record') || cli.flag('--driver-records')) return runDriverRecords(cli);
  if (cli.flag('--bundle') || cli.flag('--bundles')) return runBundles(cli);

  process.stderr.write(`${usage()}\n`);
  return 3;
}

if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      // A refused link is an answer, not a crash: the tool could have read
      // something and declined to, because what it would have read is not what
      // it was asked for. That is a finding, and 2 is what a finding exits.
      if (e instanceof SymlinkRefused) {
        process.stderr.write(`${e.message}\n`);
        process.exit(2);
      }
      process.stderr.write(`${e.stack ?? e}\n`);
      process.exit(3);
    },
  );
}
