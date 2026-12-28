// Verify an evidence-carrying artefact bundle.
//
// ── WHAT THIS ANSWERS, AND WHAT IT CANNOT ───────────────────────────────────
//
// The question is "do the files in this directory agree with each other, and
// does the record agree with the artefact it names?" Every check below is a
// re-derivation from bytes on disk, so a disagreement is a fact about the
// bundle rather than an opinion about it.
//
// It is NOT tamper detection, and the difference is not a technicality:
//
//   * a MODIFIED bundle is caught, because the modification makes two things
//     that were written together stop matching;
//   * a REGENERATED bundle is not caught, and cannot be. Every digest here is
//     computed from the bundle's own contents, so a bundle rebuilt from
//     different inputs agrees with itself perfectly and verifies clean —
//     correctly, given the question. Closing that needs a signature over the
//     canonical form, a key, and a way to distribute the public half; none of
//     the three exists in this package. Anyone who can write the directory can
//     write a bundle that passes.
//
// That limit is reported in the result as `limits[]` and printed by the CLI on
// every clean run, so a reader who never opens the README still meets it.
//
// ── WHICH BYTES ARE COVERED ─────────────────────────────────────────────────
//
//   every byte of every file except manifest.json   manifest.files[].sha256
//   manifest.json's meaning                         manifest.bundleDigest
//   manifest.json's context subtree                 manifest.contextDigest
//   manifest.json's insignificant whitespace        NOT COVERED, on purpose
//
// The last row is what a canonical form IS: reformatting a JSON file does not
// change what it claims, and a check that reddened on an indent would be
// telling the truth about bytes and lying about evidence. A file also cannot
// commit to its own bytes — only to its own meaning.
//
// ── FINDING IDS ─────────────────────────────────────────────────────────────
//
//   VG-ART-050  the record's evidenceDigest does not seal the record  (shared)
//   VG-ART-060  the artefact the record names is not in the bundle    (shared)
//   VG-ART-061  the artefact's bytes do not hash to what the record says (shared)
//   VG-ART-062  the manifest names a different evidenceDigest         (shared)
//   VG-ART-063  a path is reached through a link                      (shared)
//   VG-ART-064..068  the evidence-v1 ledger, see ledger-audit.mjs     (shared)
//   VG-ART-080  bundleDigest does not match the manifest it seals
//   VG-ART-081  the manifest's two copies of evidenceDigest disagree
//   VG-ART-082  the manifest lists no files, so it commits to nothing
//   VG-ART-083  a file the manifest lists is missing from the bundle
//   VG-ART-084  a listed file's length differs — truncated or extended
//   VG-ART-085  a listed file's content differs
//   VG-ART-086  the bundle holds a file the manifest does not list
//   VG-ART-087  the manifest and the record name different artefacts
//   VG-ART-088  a measurement's control count is zero
//   VG-ART-089  a verdict and its effect count disagree on zero-vs-nonzero
//   VG-ART-090  a state name outside the six-state vocabulary
//   VG-ART-091  REINTRODUCED with no preceding loss in the same history
//   VG-ART-092  contextDigest does not match the context it commits to
//   VG-ART-093  a path is not a plain relative path inside the bundle (shared)
//
// The ones marked `(shared)` name conditions the toolchain-side verifier
// already names. Reusing the id is deliberate: one condition, one id.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { isDriverRecordShape } from './driver-record.mjs';
import { PATH_ESCAPES, PATH_THROUGH_LINK, isDirectory, plainPathProblem, resolveInside } from './inside.mjs';
import { RepeatedNameError, parseJsonText } from './json-text.mjs';
import { LEDGER_SCHEMA_VERSION, auditLedger, unresolvedList } from './ledger-audit.mjs';
import {
  MalformedRecordError,
  rederiveCanonicalTextRaw,
  rederiveDigest,
  sha256Hex,
} from './rederive.mjs';

export const BUNDLE_SCHEMA_VERSION = 'evidence-bundle-v0';
/**
 * The record versions a bundle may hold. evidence-v1 is evidence-v0 plus a
 * ledger, and it is accepted BECAUSE the ledger is audited below: accepting the
 * version without the audit would let an unbalanced record read as clean by
 * raising a number.
 */
export const RECORD_SCHEMA_VERSIONS = Object.freeze(['evidence-v0', LEDGER_SCHEMA_VERSION]);
export const EVIDENCE_FILE = 'evidence.json';
export const MANIFEST_FILE = 'manifest.json';
export const BUNDLE_SELF_DIGEST_KEY = 'bundleDigest';

export const VERDICT = Object.freeze({
  CLEAN: 'VERIFIED_CLEAN',
  FINDINGS: 'FINDINGS_PRESENT',
  INCOMPLETE: 'VERIFICATION_INCOMPLETE',
  UNSUPPORTED: 'UNSUPPORTED',
  MALFORMED: 'EVIDENCE_MISMATCH',
});

export const SEVERITY_ORDER = Object.freeze({ low: 0, medium: 1, high: 2, critical: 3 });

/** The six states of schema/interfaces.md section 3. Listed here, not imported. */
const PROPERTY_STATES = new Set([
  'PRESENT',
  'ABSENT',
  'LOST',
  'REINTRODUCED',
  'NOT_APPLICABLE',
  'NOT_OBSERVED',
]);

/**
 * The verdict each state goes with. NOT_APPLICABLE goes with none of them: the
 * question had nothing to be asked of, so there is no reading to put a word on.
 */
const VERDICT_OF_STATE = new Map([
  ['PRESENT', 'PRESENT'],
  ['REINTRODUCED', 'PRESENT'],
  ['ABSENT', 'ABSENT'],
  ['LOST', 'ABSENT'],
  ['NOT_OBSERVED', 'UNOBSERVED'],
]);

/**
 * What this verifier cannot see, stated on every run rather than in a footnote.
 * Order matters: the first one is the one people assume is covered.
 */
export const LIMITS = Object.freeze([
  'A bundle that was REGENERATED is not detected. Every digest here is computed from the ' +
    "bundle's own contents, so a bundle rebuilt from different inputs is internally consistent " +
    'and verifies clean. Detecting it requires a signature over the canonical form by a key the ' +
    'forger does not hold; there is none in this package, so anyone who can write the bundle ' +
    'directory can write a bundle that passes.',
  'A change confined to insignificant whitespace in manifest.json is not detected, because the ' +
    'manifest commits to its canonical MEANING and a file cannot commit to its own bytes. Every ' +
    'other file in the bundle is covered byte-for-byte by manifest.files[].',
  'The record\'s internal semantics — the confidence table, the stage table, coverage against ' +
    'states[], the recorded command line — are the toolchain-side verifier\'s job and are not ' +
    're-checked here. What this package checks is the BINDING between the artefact, the record and ' +
    'the manifest, plus the ledger of an evidence-v1 record.',
  'An evidence-v1 ledger held against no outside declaration is held against a list the bundle ' +
    'carries itself. A property dropped from every place it was mentioned leaves books that balance; ' +
    'only a declaration named by the caller can show it.',
  'A path is checked before the file is read, not while it is. A file swapped in between, and a hard ' +
    'link to a file outside, are not seen.',
]);

const isName = (v) => typeof v === 'string' && v !== '';

function finding(id, severity, title, detail, where = {}) {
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

function posixRelative(root, abs) {
  return relative(root, abs).split(sep).join('/');
}

/** The finding for a path {@link resolveInside} refused. */
function refusedPath(at, field, value) {
  const spelled = JSON.stringify(value) ?? String(value);
  return at.id === PATH_THROUGH_LINK
    ? finding(
        PATH_THROUGH_LINK,
        'critical',
        'A path in the bundle is reached through a link',
        `${field} is ${spelled}, and ${at.reason}. The file at the far end was not read: a digest of it ` +
          'would be a true statement about a file this report does not name.',
        { path: value },
      )
    : finding(
        PATH_ESCAPES,
        'critical',
        'A path does not name a file inside the bundle',
        `${field} is ${spelled}: ${at.reason}. The file was not read and does not count as part of the ` +
          'bundle, whatever it hashes to.',
        { path: typeof value === 'string' ? value : null },
      );
}

/**
 * Everything under `dir` as sorted POSIX-relative paths, split into regular
 * files and the rest. The rest (links, sockets, pipes) cannot be covered by a
 * digest in the manifest, so it has to be seen rather than skipped.
 *
 * `undecodable` is what no manifest can name. A file name is bytes, and two
 * names that differ only in bytes that are not UTF-8 decode to one string, so a
 * listed name would answer for a file nobody listed.
 *
 * @returns {{files: string[], others: string[], undecodable: string[]}}
 */
function walk(dir) {
  const files = [];
  const others = [];
  const undecodable = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true, encoding: 'buffer' })) {
      const name = entry.name.toString('utf8');
      const abs = join(current, name);
      if (!Buffer.from(name, 'utf8').equals(entry.name)) undecodable.push(posixRelative(dir, abs));
      else if (entry.isDirectory()) stack.push(abs);
      else (entry.isFile() ? files : others).push(posixRelative(dir, abs));
    }
  }
  return { files: files.sort(), others: others.sort(), undecodable: undecodable.sort() };
}

function readJson(file) {
  return parseJsonText(readFileSync(file));
}

/**
 * Why this verifier does not know how to check a record, or `null` when it
 * does. A record that carries both version keys is one of two things and says
 * it is both, so neither reading is taken.
 */
function unsupportedRecord(record) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    return `${EVIDENCE_FILE} is not a JSON object`;
  }
  if (record.schemaVersion !== undefined && record.recordVersion !== undefined) {
    return (
      `${EVIDENCE_FILE} declares schemaVersion ${JSON.stringify(record.schemaVersion)} and recordVersion ` +
      `${JSON.stringify(record.recordVersion)}. A record is one kind of document; this one is refused.`
    );
  }
  if (isDriverRecordShape(record)) {
    return (
      `${EVIDENCE_FILE} is a driver record, and a bundle cannot carry one: sealing would rewrite it. ` +
      'Check it on its own with bin/verify-driver-record.mjs.'
    );
  }
  return RECORD_SCHEMA_VERSIONS.includes(record.schemaVersion)
    ? null
    : `${EVIDENCE_FILE} declares schemaVersion ${JSON.stringify(record.schemaVersion)}, not one of ` +
        RECORD_SCHEMA_VERSIONS.join(', ');
}

/**
 * The state and oracle checks, re-derived here rather than imported from the
 * generator. Section 3's rule — keep the WHOLE sequence, never stop at the
 * first loss — is why this walks to the end instead of using `findIndex`.
 *
 * @param {Record<string, unknown>} record
 * @param {string[]} checked
 * @param {string[]} unchecked
 * @returns {object[]} findings
 */
function checkStatesAndOracle(record, checked, unchecked) {
  const findings = [];
  const props = Array.isArray(record?.properties) ? record.properties : [];
  if (props.length === 0) {
    unchecked.push('properties');
    return findings;
  }

  const wordsAllowed = record.schemaVersion === LEDGER_SCHEMA_VERSION;
  let controlsSeen = 0;
  for (const [n, property] of props.entries()) {
    const pid = typeof property?.propertyId === 'string' ? property.propertyId : '(unnamed)';
    // A reading of something nobody can name is not a reading of a property. The
    // ledger asks this of an evidence-v1 record; an evidence-v0 record has none.
    if (!wordsAllowed && !isName(property?.propertyId)) unchecked.push(`properties[${n}].propertyId`);
    const states = Array.isArray(property?.states) ? property.states : [];
    let everGone = false;
    if (states.length === 0) unchecked.push(`${pid}.states`);

    for (let i = 0; i < states.length; i += 1) {
      const entry = states[i] ?? {};
      if (!wordsAllowed && !isName(entry.checkpoint)) unchecked.push(`${pid}.states[${i}].checkpoint`);
      if (entry.state !== undefined && typeof entry.state !== 'string') unchecked.push(`${pid}.states[${i}].state`);
      const explicit = typeof entry.state === 'string' ? entry.state : null;
      const verdict = typeof entry.verdict === 'string' ? entry.verdict : null;
      const state = explicit ?? (verdict === 'UNOBSERVED' ? 'NOT_OBSERVED' : verdict);

      if (state !== null && !PROPERTY_STATES.has(state)) {
        findings.push(
          finding(
            'VG-ART-090',
            'high',
            'A state name is outside the property-state vocabulary',
            `${pid}: checkpoint ${JSON.stringify(entry.checkpoint ?? null)} is ${JSON.stringify(state)}. ` +
              `The vocabulary is ${[...PROPERTY_STATES].join(', ')}; a name outside it means ` +
              '"we did not see it" and "it is not there" have been merged somewhere upstream.',
            { path: EVIDENCE_FILE },
          ),
        );
      }

      if (state === 'REINTRODUCED' && !everGone) {
        findings.push(
          finding(
            'VG-ART-091',
            'high',
            'REINTRODUCED with no preceding loss',
            `${pid}: checkpoint ${JSON.stringify(entry.checkpoint ?? null)} claims the effect was ` +
              'reconstructed, but nothing earlier in this history recorded it going missing. ' +
              'The whole sequence is kept precisely so this can be checked.',
            { path: EVIDENCE_FILE },
          ),
        );
      }
      // The walk does not stop here. A history is PRESENT, LOST, REINTRODUCED,
      // LOST often enough that stopping at the first loss reports the one a
      // later pass undid and drops the one that reached the artefact.
      if (state === 'ABSENT' || state === 'LOST') everGone = true;

      // Asked before the counts and whatever they are. "We did not look" with a
      // number beside it is still "we did not look", and a cell that says two
      // things does not get the better one. The counts are then not a
      // measurement anybody claims: a control of zero is why nobody could look.
      if (verdict === 'UNOBSERVED' || state === 'NOT_OBSERVED') {
        unchecked.push(`${pid}.states[${i}] (not observed)`);
        continue;
      }
      // LOST and REINTRODUCED are states. As a verdict they say nothing the
      // counts could be held against.
      const graded = verdict === 'PRESENT' || verdict === 'ABSENT';
      if (!graded || (explicit !== null && VERDICT_OF_STATE.get(explicit) !== verdict)) {
        unchecked.push(`${pid}.states[${i}] (state ${explicit} and verdict ${verdict} are not one reading)`);
      }

      const effect = entry.effect;
      const control = entry.control;
      // Whether the instrument worked at all. A cell without the column reads OK
      // (schema/interfaces.md section 3.1): that claim is then made by the
      // control, which is asked next.
      if (graded && (entry.measurement ?? 'OK') !== 'OK') unchecked.push(`${pid}.states[${i}].measurement`);
      // An evidence-v1 state may say in words what evidence-v0 says in counts:
      // `controlHeld` is the producer's reading of the control. With no counts
      // the comparison of verdict and count cannot be made, and is not claimed.
      if (wordsAllowed && graded) {
        if (entry.controlHeld === false) {
          controlsSeen += 1;
          unchecked.push(`${pid}.states[${i}].controlHeld`);
          findings.push(
            finding(
              'VG-ART-088',
              'high',
              'A measurement whose control did not hold',
              `${pid}: checkpoint ${JSON.stringify(entry.checkpoint ?? null)} is ${verdict} with ` +
                'controlHeld=false. A control that fell means the harness measured nothing there, so ' +
                'the verdict is about the harness and not about the subject.',
              { path: EVIDENCE_FILE },
            ),
          );
          continue;
        }
        if (entry.controlHeld === true && effect === undefined && control === undefined) {
          controlsSeen += 1;
          continue;
        }
      }
      if (!Number.isInteger(effect) || !Number.isInteger(control)) {
        unchecked.push(`${pid}.states[${i}].oracle`);
        continue;
      }
      controlsSeen += 1;

      if (control === 0) {
        // Also "not checked": nothing was measured there, and that has to
        // outlive a --fail-on that lets the finding through.
        unchecked.push(`${pid}.states[${i}].control`);
        findings.push(
          finding(
            'VG-ART-088',
            'high',
            'A measurement whose control fell to zero',
            `${pid}: checkpoint ${JSON.stringify(entry.checkpoint ?? null)} reports control=0. ` +
              'Every fixture carries a control whose effect cannot be optimised away, so a zero ' +
              'there means the harness measured nothing — a broken measurement, not a finding ' +
              'about the subject. Reporting the subject from such a run is how a false loss gets ' +
              'a plausible story attached.',
            { path: EVIDENCE_FILE },
          ),
        );
        continue;
      }
      if (control < 0 || effect < 0) {
        findings.push(
          finding(
            'VG-ART-089',
            'high',
            'A negative call-site count',
            `${pid}: effect=${effect} control=${control}. These count call sites and cannot be negative.`,
            { path: EVIDENCE_FILE },
          ),
        );
        continue;
      }
      if (verdict === 'PRESENT' && effect === 0) {
        findings.push(
          finding(
            'VG-ART-089',
            'high',
            'A verdict and its effect count disagree on zero-versus-nonzero',
            `${pid}: checkpoint ${JSON.stringify(entry.checkpoint ?? null)} is PRESENT with ` +
              'effect=0. The verdict was not written by the measurement it is attached to.',
            { path: EVIDENCE_FILE },
          ),
        );
      } else if (verdict === 'ABSENT' && effect !== 0) {
        findings.push(
          finding(
            'VG-ART-089',
            'high',
            'A verdict and its effect count disagree on zero-versus-nonzero',
            `${pid}: checkpoint ${JSON.stringify(entry.checkpoint ?? null)} is ABSENT with ` +
              `effect=${effect}, which is not zero.`,
            { path: EVIDENCE_FILE },
          ),
        );
      }
    }
  }

  // The record's own word on whether it looked everywhere it had planned to.
  // Whether the two numbers are right is the toolchain side's question. Without
  // them it says nothing, and leaving a shortfall out is not a way to be clean.
  const { observed, planned } = record.coverage ?? {};
  if (!Number.isInteger(observed) || !Number.isInteger(planned) || observed < planned) unchecked.push('coverage');

  if (controlsSeen > 0) checked.push('oracle.controls');
  checked.push('properties.states');
  return findings;
}

/**
 * The ledger of an evidence-v1 record. An evidence-v0 record has none, which is
 * not a gap in the record — unless somebody opened accounts for it anyway.
 */
function checkLedger(record, { declared, manifest }, findings, checked, unchecked) {
  if (record.schemaVersion !== LEDGER_SCHEMA_VERSION) {
    // With no plan to say which cell an entry belongs to, each one stands for
    // itself: the record says something was not decided.
    unchecked.push(...unresolvedList(record).map((_, i) => `unresolved[${i}]`));
    // Relabelling an unbalanced evidence-v1 record as evidence-v0 must not be a
    // way past the audit.
    const wanted =
      declared !== undefined ||
      manifest?.declares !== undefined ||
      record.ledger !== undefined ||
      record.declaredProperties !== undefined;
    if (!wanted) return null;
    unchecked.push('ledger');
    return {
      source: null,
      why: `accounts were declared and the record is ${record.schemaVersion}, which is not held to a ledger`,
      rows: [],
    };
  }
  const audit = auditLedger(record, { declared, manifest });
  for (const f of audit.findings) {
    findings.push(finding(f.id, f.severity, f.title, f.detail, { path: EVIDENCE_FILE }));
  }
  checked.push(...audit.checked);
  // An account in suspense balances the books and is still a place nobody
  // looked, which is not the same answer as clean. A state that says
  // UNOBSERVED is already unchecked, by checkStatesAndOracle.
  unchecked.push(...audit.unchecked, ...audit.suspense);
  return { source: audit.source, why: audit.why, rows: audit.rows };
}

/**
 * Verify one bundle directory.
 *
 * @param {string} dir
 * @param {{declared?: unknown}} [opts] `declared` is an evidence-declaration-v1
 *   document from outside the bundle; it outranks everything the bundle says
 *   about which properties were in scope. Any value but `undefined` counts as
 *   given, so one that cannot be used leaves the ledger unchecked.
 * @returns {{
 *   dir: string, verdict: string, findings: object[], checked: string[],
 *   unchecked: string[], evidenceDigest: string|null, bundleDigest: string|null,
 *   limits: readonly string[], error?: string, malformed?: boolean,
 *   ledger?: {source: string|null, why: string|null, rows: object[]}|null,
 * }}
 */
export function verifyBundle(dir, opts = {}) {
  const base = {
    dir,
    findings: [],
    checked: [],
    unchecked: [],
    evidenceDigest: null,
    bundleDigest: null,
    limits: LIMITS,
  };

  if (!isDirectory(dir)) {
    return { ...base, verdict: VERDICT.INCOMPLETE, unchecked: ['*'], error: `not a directory: ${dir}` };
  }

  // The two files every other check starts from. A link here would make the
  // whole report about a bundle somewhere else, and opening a pipe waits for
  // somebody to write to it.
  for (const name of [MANIFEST_FILE, EVIDENCE_FILE]) {
    const at = resolveInside(dir, name);
    if (at.ok && !at.present && existsSync(at.abs)) {
      return { ...base, verdict: VERDICT.INCOMPLETE, unchecked: ['*'], error: `${name} is ${at.why}, so it was not opened` };
    }
    if (at.ok) continue;
    return {
      ...base,
      verdict: VERDICT.FINDINGS,
      findings: [refusedPath(at, 'the bundle file', name)],
      unchecked: ['*'],
    };
  }

  const { files: onDisk, others, undecodable } = walk(dir);
  if (onDisk.length === 0) {
    // An EMPTY bundle. Not clean, not "nothing to do": a directory with no
    // files makes no claim, and a verifier that answers "verified" to no claim
    // is the empty-scan failure wearing a different hat.
    return {
      ...base,
      verdict: VERDICT.INCOMPLETE,
      unchecked: ['*'],
      error:
        `${dir} contains no files. An empty bundle carries no evidence, so there is nothing to ` +
        'verify — which is a different answer from "verified", and must not be reported as one.',
    };
  }

  const findings = [];
  const checked = [];
  const unchecked = [];
  const regular = new Set(onDisk);

  /** {@link resolveInside}, held to the names the directory listing shows. */
  const locate = (rel) => {
    const at = resolveInside(dir, rel);
    return at.ok && at.present && !regular.has(rel)
      ? { ...at, present: false, why: 'no file of exactly that name' }
      : at;
  };

  // ── The manifest ──────────────────────────────────────────────────────────
  const manifestPath = join(dir, MANIFEST_FILE);
  let manifest = null;
  if (!existsSync(manifestPath)) {
    unchecked.push(MANIFEST_FILE, 'files[]', 'bundleDigest', 'contextDigest');
  } else {
    try {
      manifest = readJson(manifestPath);
    } catch (e) {
      if (e instanceof RepeatedNameError) {
        return {
          ...base,
          verdict: VERDICT.MALFORMED,
          malformed: true,
          unchecked: ['*'],
          error: `${MANIFEST_FILE} does not say one thing: ${e.message}`,
        };
      }
      return {
        ...base,
        verdict: VERDICT.INCOMPLETE,
        unchecked: ['*'],
        error: `${MANIFEST_FILE} does not parse: ${e.message}`,
      };
    }
    if (manifest?.schemaVersion !== BUNDLE_SCHEMA_VERSION) {
      return {
        ...base,
        verdict: VERDICT.UNSUPPORTED,
        unchecked: ['*'],
        error:
          `${MANIFEST_FILE} declares schemaVersion ${JSON.stringify(manifest?.schemaVersion)}, ` +
          `and this verifier only knows ${BUNDLE_SCHEMA_VERSION}. Refusing to guess: a verifier ` +
          'that checks an unknown schema on a best-effort basis reports a pass it has not earned.',
      };
    }
  }

  if (manifest) {
    // bundleDigest — the manifest sealing itself.
    let recomputed = null;
    try {
      recomputed = rederiveDigest(manifest, { selfKey: BUNDLE_SELF_DIGEST_KEY });
    } catch (e) {
      if (e instanceof MalformedRecordError) {
        return {
          ...base,
          verdict: VERDICT.MALFORMED,
          malformed: true,
          unchecked: ['*'],
          error: `${MANIFEST_FILE} cannot be canonicalised: ${e.message}`,
        };
      }
      throw e;
    }
    base.bundleDigest = manifest.bundleDigest ?? null;
    if (typeof manifest.bundleDigest !== 'string') {
      findings.push(
        finding('VG-ART-080', 'high', 'The manifest carries no bundleDigest', `Re-derivation gives ${recomputed}; the manifest has no digest to compare it with.`, {
          path: MANIFEST_FILE,
        }),
      );
    } else if (manifest.bundleDigest !== recomputed) {
      findings.push(
        finding(
          'VG-ART-080',
          'critical',
          'bundleDigest does not match the manifest it seals',
          `Recorded ${manifest.bundleDigest}, re-derived ${recomputed}. The manifest was changed ` +
            'after it was sealed, or was sealed by something that does not implement the rules.',
          { path: MANIFEST_FILE },
        ),
      );
    } else {
      checked.push('bundleDigest');
    }

    // contextDigest — the field that closes the hole rule 1 opens.
    if (typeof manifest.contextDigest !== 'string') {
      unchecked.push('contextDigest');
    } else {
      let actual = null;
      try {
        actual = sha256Hex(Buffer.from(rederiveCanonicalTextRaw(manifest.context ?? null), 'utf8'));
      } catch (e) {
        actual = `uncanonicalisable: ${e.message}`;
      }
      if (actual !== manifest.contextDigest) {
        findings.push(
          finding(
            'VG-ART-092',
            'high',
            'contextDigest does not match the context it commits to',
            `Recorded ${manifest.contextDigest}, re-derived ${actual}. Rule 1 keeps \`context\` out ` +
              'of every other digest, so this field is the only thing standing between the ' +
              'volatile block and a silent edit.',
            { path: MANIFEST_FILE },
          ),
        );
      } else {
        checked.push('contextDigest');
      }
    }

    // The two copies of the record digest.
    const outer = manifest.evidenceDigest ?? null;
    const inner = manifest.binds?.evidenceDigest ?? null;
    if (typeof outer !== 'string' || typeof inner !== 'string') {
      unchecked.push('manifest.evidenceDigest');
    } else if (outer !== inner) {
      findings.push(
        finding(
          'VG-ART-081',
          'high',
          "The manifest's two copies of evidenceDigest disagree",
          `Top level says ${outer}, binds.evidenceDigest says ${inner}. Rule 1 excludes the ` +
            'top-level copy from bundleDigest, so it is the editable one; the inner copy is ' +
            'inside the digest. They disagreeing means the outer one was moved.',
          { path: MANIFEST_FILE },
        ),
      );
    } else {
      checked.push('manifest.evidenceDigest');
    }

    // files[] — the byte coverage.
    const files = Array.isArray(manifest.files) ? manifest.files : null;
    if (files === null || files.length === 0) {
      findings.push(
        finding(
          'VG-ART-082',
          'high',
          'The manifest lists no files',
          'A manifest with an empty files[] commits to nothing. Every file in the bundle except ' +
            'the manifest itself is supposed to be listed with its digest and its length.',
          { path: MANIFEST_FILE },
        ),
      );
    } else {
      const listed = new Set();
      const refused = new Set();
      for (const [i, entry] of files.entries()) {
        const rel = entry?.path ?? null;
        if (rel === null) {
          findings.push(
            finding('VG-ART-082', 'high', 'A files[] entry has no path', JSON.stringify(entry), {
              path: MANIFEST_FILE,
            }),
          );
          continue;
        }
        const at = listed.has(rel)
          ? { ok: false, id: PATH_ESCAPES, reason: 'files[] already names it, and one file has one entry' }
          : locate(rel);
        if (!at.ok) {
          refused.add(rel);
          findings.push(refusedPath(at, 'manifest.files[].path', rel));
          continue;
        }
        listed.add(rel);
        if (!at.present) {
          findings.push(
            finding(
              'VG-ART-083',
              'critical',
              'A file the manifest lists is missing from the bundle',
              `${rel} is listed with digest ${entry.sha256} and ${entry.bytes} byte(s), and is not there ` +
                `(${at.why}).`,
              { path: rel },
            ),
          );
          continue;
        }
        const bytes = readFileSync(at.abs);
        if (!Number.isInteger(entry.bytes)) unchecked.push(`manifest.files[${i}].bytes`);
        else if (bytes.length !== entry.bytes) {
          findings.push(
            finding(
              'VG-ART-084',
              'critical',
              'A listed file has a different length',
              `${rel}: manifest says ${entry.bytes} byte(s), the file is ${bytes.length}. A copy ` +
                'that stopped early and an edit have different causes, which is why the length is ' +
                'recorded next to the digest instead of being left implied by it.',
              { path: rel },
            ),
          );
          continue;
        }
        const actual = sha256Hex(bytes);
        if (actual !== entry.sha256) {
          findings.push(
            finding(
              'VG-ART-085',
              'critical',
              'A listed file has different content',
              `${rel}: manifest says ${entry.sha256}, the bytes hash to ${actual}.`,
              { path: rel },
            ),
          );
          continue;
        }
      }
      checked.push('files[]');

      const unlisted = [...onDisk, ...others].filter(
        (rel) => rel !== MANIFEST_FILE && !listed.has(rel) && !refused.has(rel),
      );
      for (const rel of [...unlisted, ...undecodable]) {
        findings.push(
          finding(
            'VG-ART-086',
            'high',
            'The bundle holds a file the manifest does not list',
            `${rel} is present and unlisted, so nothing commits to its bytes. A bundle is what ` +
              'the manifest says it is; anything else in the directory arrived after it was sealed.',
            { path: rel },
          ),
        );
      }
    }
  }

  // ── The record ────────────────────────────────────────────────────────────
  const evidencePath = join(dir, EVIDENCE_FILE);
  if (!existsSync(evidencePath)) {
    return {
      ...base,
      verdict: findings.length > 0 ? VERDICT.FINDINGS : VERDICT.INCOMPLETE,
      findings,
      checked,
      unchecked: [...unchecked, EVIDENCE_FILE, 'evidenceDigest', 'artifact.sha256'],
      error: `no ${EVIDENCE_FILE} under ${dir}`,
    };
  }

  let record;
  try {
    record = readJson(evidencePath);
  } catch (e) {
    if (e instanceof RepeatedNameError) {
      return {
        ...base,
        verdict: VERDICT.MALFORMED,
        malformed: true,
        findings,
        checked,
        unchecked: [...unchecked, '*'],
        error: `${EVIDENCE_FILE} does not say one thing: ${e.message}`,
      };
    }
    return {
      ...base,
      verdict: findings.length > 0 ? VERDICT.FINDINGS : VERDICT.INCOMPLETE,
      findings,
      checked,
      unchecked: [...unchecked, EVIDENCE_FILE],
      error: `${EVIDENCE_FILE} does not parse: ${e.message}`,
    };
  }

  const unsupported = unsupportedRecord(record);
  if (unsupported !== null) {
    return {
      ...base,
      verdict: VERDICT.UNSUPPORTED,
      findings,
      checked,
      unchecked: [...unchecked, '*'],
      error: unsupported,
    };
  }

  let recomputedRecord;
  try {
    recomputedRecord = rederiveDigest(record);
  } catch (e) {
    if (e instanceof MalformedRecordError) {
      return {
        ...base,
        verdict: VERDICT.MALFORMED,
        malformed: true,
        findings,
        checked,
        unchecked: [...unchecked, '*'],
        error: `${EVIDENCE_FILE} cannot be canonicalised: ${e.message}`,
      };
    }
    throw e;
  }
  base.evidenceDigest = typeof record.evidenceDigest === 'string' ? record.evidenceDigest : null;

  if (typeof record.evidenceDigest !== 'string') {
    findings.push(
      finding('VG-ART-050', 'high', 'The record carries no evidenceDigest', `Re-derivation gives ${recomputedRecord}; the record has no digest to compare it with.`, {
        path: EVIDENCE_FILE,
      }),
    );
  } else if (record.evidenceDigest !== recomputedRecord) {
    findings.push(
      finding(
        'VG-ART-050',
        'critical',
        'evidenceDigest does not match the record it seals',
        `Recorded ${record.evidenceDigest}, re-derived ${recomputedRecord}. This is a disagreement ` +
          'inside the evidence, not a tamper detection: nothing binds a record to an authority, ' +
          'so a record regenerated wholesale would agree with itself.',
        { path: EVIDENCE_FILE },
      ),
    );
  } else {
    checked.push('evidenceDigest');
  }

  if (manifest && typeof manifest.binds?.evidenceDigest === 'string') {
    if (manifest.binds.evidenceDigest !== record.evidenceDigest) {
      findings.push(
        finding(
          'VG-ART-062',
          'high',
          'The manifest names a different evidenceDigest',
          `${MANIFEST_FILE} says ${manifest.binds.evidenceDigest}, ${EVIDENCE_FILE} says ${record.evidenceDigest}.`,
          { path: MANIFEST_FILE },
        ),
      );
    } else {
      checked.push('manifest.binds.evidenceDigest');
    }
  }

  // ── The artefact ──────────────────────────────────────────────────────────
  const art = record.artifact;
  if (art && (art.path ?? null) !== null && typeof art.sha256 === 'string') {
    const at = locate(art.path);
    if (!at.ok) {
      unchecked.push('artifact.sha256');
      findings.push(refusedPath(at, 'the record\'s artifact.path', art.path));
    } else if (!at.present) {
      unchecked.push('artifact.sha256');
      findings.push(
        finding('VG-ART-060', 'medium', 'The referenced artefact is not in the bundle', `${art.path} is missing, so its digest could not be checked.`, {
          path: art.path,
        }),
      );
    } else {
      const actual = sha256Hex(readFileSync(at.abs));
      if (actual !== art.sha256) {
        findings.push(
          finding(
            'VG-ART-061',
            'critical',
            'The artefact does not match the record',
            `${art.path}: the record says ${art.sha256}, the bytes hash to ${actual}. This is a ` +
              'disagreement between the artefact and the evidence that describes it.',
            { path: art.path },
          ),
        );
      } else {
        checked.push('artifact.sha256');
      }
    }
    if (manifest && manifest.binds?.artifact) {
      const bound = manifest.binds.artifact;
      if (bound.path !== art.path || bound.sha256 !== art.sha256) {
        findings.push(
          finding(
            'VG-ART-087',
            'high',
            'The manifest and the record name different artefacts',
            `manifest binds ${JSON.stringify(bound)}, the record names ` +
              `${JSON.stringify({ path: art.path, sha256: art.sha256 })}.`,
            { path: MANIFEST_FILE },
          ),
        );
      } else {
        checked.push('manifest.binds.artifact');
      }
    } else if (manifest) {
      unchecked.push('manifest.binds.artifact');
    }
  } else {
    unchecked.push('artifact.sha256');
  }

  // The manifest's own copy of the path is compared above only when the record
  // names an artefact, so it is asked the same question on its own.
  const bound = manifest?.binds?.artifact?.path ?? null;
  if (bound !== null && bound !== art?.path) {
    const problem = plainPathProblem(bound);
    if (problem !== null) {
      findings.push(refusedPath({ id: PATH_ESCAPES, reason: problem }, 'manifest.binds.artifact.path', bound));
    }
  }

  findings.push(...checkStatesAndOracle(record, checked, unchecked));
  const ledger = checkLedger(record, { declared: opts.declared, manifest }, findings, checked, unchecked);

  // A field nobody could check is not a field that passed. An unchecked field
  // lands on INCOMPLETE rather than on CLEAN, which is the whole reason exit 3
  // exists.
  const verdict =
    findings.length > 0
      ? VERDICT.FINDINGS
      : unchecked.length > 0
        ? VERDICT.INCOMPLETE
        : VERDICT.CLEAN;

  return {
    ...base,
    verdict,
    findings,
    checked,
    unchecked,
    ledger,
  };
}

/**
 * Every bundle directory at or under `root`, and the directories there that are
 * not one. Either of the two files makes a bundle: with only `evidence.json`
 * asked for, deleting it would take a broken bundle out of the scan. A
 * directory holding bundles is not itself one.
 *
 * @param {string} root
 * @returns {{bundles: string[], others: string[]}}
 */
export function scanForBundles(root) {
  const isBundle = (dir) => [EVIDENCE_FILE, MANIFEST_FILE].some((name) => existsSync(join(dir, name)));
  if (!isDirectory(root)) return { bundles: [], others: [] };
  if (isBundle(root)) return { bundles: [root], others: [] };
  const dirs = readdirSync(root).sort().map((name) => join(root, name)).filter(isDirectory);
  return { bundles: dirs.filter(isBundle), others: dirs.filter((dir) => !isBundle(dir)) };
}

/** The bundle directories of {@link scanForBundles}. */
export function findBundleDirs(root) {
  return scanForBundles(root).bundles;
}

/** The worst severity in a set of findings, as an index into SEVERITY_ORDER. */
export function worstSeverity(findings) {
  let worst = -1;
  for (const f of findings) worst = Math.max(worst, SEVERITY_ORDER[f.severity] ?? 0);
  return worst;
}
