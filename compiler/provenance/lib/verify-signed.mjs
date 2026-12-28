// Verify the detached signature on the records this project writes: the seven
// kinds in the README's table. `sign-evidence.mjs` signs any JSON document, and
// for one of another kind the signature is checked and the run is exit 3, because
// what lies outside the signature is not known for it.
//
// WHY THIS IS NOT verify-core.mjs
//
//   `verifyProvenance` starts by refusing whatever is not a provenance record,
//   and it should: the checks after that read a SLSA statement. But
//   `sign-evidence.mjs` signs every JSON document it is given, so until
//   2026-12-22 a signed build record had a signature nothing could check.
//   Loosening `recordProblems` would have let a record that states no builder,
//   no commit and no subject through a tool whose exit 0 says those were
//   checked. This one says less, about more kinds of record.
//
// WHAT A PASS SAYS
//
//   The holder of the key asserted exactly this record, apart from the parts
//   listed as not covered. Nothing about whether the record is true: that is
//   `verify-provenance.mjs` for provenance, and `../../evidence/verify.mjs` for
//   a build record and the files it names.
//
// WHAT THE SIGNATURE DOES NOT COVER
//
//   The signed bytes leave out the top-level `context` and `evidenceDigest`
//   (interfaces.md section 5, rule 1). A record can take `context` back in with
//   a `contextDigest`; provenance records and bundle manifests do, build and
//   evidence records do not. For those, `context` can be edited after signing
//   and the signature still verifies, so it is reported NOT_OBSERVED and never
//   as intact. That holds for a record with no `context` too: taking it out is
//   one of the edits the signature does not see. It is a fact about the record, not
//   a failure of the check, which is why it takes `--strict` to turn it into exit 3.
//
//   The signature is over what the text parses to, not over the text. A second
//   `"exitCode"` written above the first parses to the same record, so a record
//   whose text gives one name twice is refused when the caller passes the text.
//
// The finding ids are verify-core.mjs's, one id per condition.

import { makeFinding } from '../../driver/lib/findings.mjs';
import { unsupportedDriverRecord } from '../../evidence/driver-record.mjs';
import { rederiveDigest, unsupportedVersion } from '../../evidence/verify.mjs';
import { contextDigest, envelopeClaims, envelopeProblems, verifyDetached } from './signing.mjs';
import { RECORD_VERSION } from './record.mjs';
import { ART, noteEnvelopeClaims, repeatedNameFailure } from './verify-core.mjs';

const own = (o, k) => (Object.hasOwn(o, k) ? o[k] : undefined);

/**
 * The records this can speak about. `seal` is the field holding the record's
 * digest of itself.
 *
 * A closed list, because "covered by the signature" is a statement about one
 * format's fields. A record that is not on it still has its signature checked,
 * and the run is exit 3: a new version may have a field that matters outside
 * the signed bytes, and nobody has looked.
 */
const KINDS = [
  { name: 'provenance record', seal: 'evidenceDigest', is: (r) => own(r, 'recordVersion') === RECORD_VERSION },
  { name: 'driver record', seal: 'evidenceDigest', is: (r) => unsupportedDriverRecord(r) === null },
  { name: 'link record', seal: 'evidenceDigest', is: (r) => own(r, 'recordVersion') === 'link-v0' },
  { name: 'evidence record', seal: 'evidenceDigest', is: (r) => !Object.hasOwn(r, 'recordVersion') && unsupportedVersion(r) === null },
  { name: 'measurement record', seal: 'evidenceDigest', is: (r) => own(r, 'schemaVersion') === 'measurement-v0' },
  { name: 'wipe-pin record', seal: 'evidenceDigest', is: (r) => ['wipe-pin-v2', 'wipe-pin-v3'].includes(own(r, 'schemaVersion')) },
  { name: 'bundle manifest', seal: 'bundleDigest', is: (r) => own(r, 'schemaVersion') === 'evidence-bundle-v0' },
];

/** @returns {{name: string, seal: string}|null} */
export function recordKind(record) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return null;
  return KINDS.find((k) => k.is(record)) ?? null;
}

/**
 * Check one record against its envelope and a TRUSTED key.
 *
 * `incomplete` is true when the record is not of a kind this knows, or lost the
 * digest every record of its kind carries; the caller passes it on to
 * `exitCodeFor`. `text` and `envelopeText` are the files the two were parsed
 * from, and `file` is the name of the first.
 *
 * @param {{record: unknown, envelope: unknown, text?: string|null, envelopeText?: string|null, file?: string|null,
 *          trustedPublicKey: import('node:crypto').KeyObject, label?: string}} args
 * @returns {{kind: string|null, checks: object[], findings: object[], incomplete: boolean}}
 */
export function verifySigned({ record, envelope, text = null, envelopeText = null, file = null, trustedPublicKey, label = 'record' }) {
  const kind = recordKind(record);
  const checks = [];
  const findings = [];
  const note = (name, state, detail) => { checks.push({ detail, name, state }); };
  const fail = (id, severity, title, detail) => {
    findings.push(makeFinding({ id, severity, title, detail, where: { kind: 'artifact', path: label } }));
  };
  let incomplete = kind === null;
  const done = () => ({ kind: kind?.name ?? null, checks, findings, incomplete });

  if (kind === null) {
    note('record-kind', 'NOT_OBSERVED', 'not a record this tool knows, so it cannot say what the signature leaves out');
  } else {
    note('record-kind', 'PRESENT', kind.name);
  }

  const repeated = repeatedNameFailure({ text, envelopeText, label });
  if (repeated !== null) {
    checks.push(repeated.check);
    findings.push(repeated.finding);
    return done();
  }

  const shape = envelopeProblems(envelope);
  if (shape.length > 0) {
    note('signature-shape', 'ABSENT', shape.join('; '));
    fail(ART.SIGNATURE_MALFORMED, 'critical', 'The detached signature is malformed', shape.join('\n'));
    return done();
  }
  note('signature-shape', 'PRESENT', 'the envelope declares an ed25519 detached signature');

  let sig;
  try {
    sig = verifyDetached({ record, envelope, trustedPublicKey });
  } catch (err) {
    note('signed-bytes', 'ABSENT', `the record has no canonical form: ${err.message}`);
    fail(ART.SIGNED_OTHER_BYTES, 'critical', 'The signature is over bytes this record does not produce',
      `The record cannot be canonicalised (${err.message}), so no signature can be over it.`);
    return done();
  }
  const reason = new Set(sig.reasons);

  if (reason.has('untrusted-key')) {
    note('trusted-key', 'ABSENT', `signed by ${envelope.keyId}, trusted key is ${sig.details.trustedKeyId}`);
    fail(ART.UNTRUSTED_KEY, 'critical', 'The signature was made by a key this verifier does not trust',
      `The envelope names key ${envelope.keyId}; the key supplied to the verifier is ${sig.details.trustedKeyId}.`);
  } else {
    note('trusted-key', 'PRESENT', `the envelope names the trusted key ${sig.details.trustedKeyId}`);
  }
  if (reason.has('canonical-digest-mismatch')) {
    note('signed-bytes', 'ABSENT', `envelope covers ${envelope.canonicalDigest}, the record canonicalises to ${sig.details.actualCanonicalDigest}`);
    fail(ART.SIGNED_OTHER_BYTES, 'critical', 'The signature is over bytes this record does not produce',
      `The envelope covers canonical text with digest ${envelope.canonicalDigest}; this record canonicalises to `
      + `${sig.details.actualCanonicalDigest}. It was edited after it was signed, or the signature belongs to another record.`);
  } else {
    note('signed-bytes', 'PRESENT', `the envelope covers this record's canonical text (${sig.details.signedBytes} B)`);
  }
  if (reason.has('signature-does-not-verify')) {
    note('signature', 'ABSENT', 'ed25519 verification failed');
    fail(ART.SIGNATURE_INVALID, 'critical', 'The detached signature does not verify',
      'Ed25519 verification of the canonical text against the trusted public key failed.');
  } else {
    note('signature', 'PRESENT', 'ed25519 verification succeeded against the trusted key');
  }
  if (reason.has('embedded-key-disagrees-with-its-own-id')) {
    fail(ART.SIGNATURE_MALFORMED, 'high', "The envelope's embedded public key is not the key its keyId names",
      'publicKey and keyId in the same envelope describe different keys.');
  }

  if (sig.ok) {
    noteEnvelopeClaims(envelopeClaims({ record, envelope, signedBytes: sig.details.signedBytes, file }), note,
      (title, detail) => fail(ART.SIGNATURE_MALFORMED, 'high', title, detail));
  }

  if (kind !== null) {
    // Outside the signed bytes, so taking it out needs no key. A manifest's
    // `bundleDigest` is inside them: without it the signature does not verify.
    if (kind.seal === 'evidenceDigest' && !Object.hasOwn(record, kind.seal)) incomplete = true;
    checkSeal(record, kind, note, fail);
    checkContext(record, kind, note, fail);
  }
  return done();
}

/** The record's own digest: outside the signed bytes, so re-derived rather than believed. */
function checkSeal(record, kind, note, fail) {
  const recorded = own(record, kind.seal);
  if (recorded === undefined) {
    note('self-digest', 'NOT_OBSERVED', `the ${kind.name} has no ${kind.seal}`
      + (kind.seal === 'evidenceDigest' ? '. Every one is written with it, and the signature cannot say whether it was taken out' : ''));
  } else if (typeof recorded !== 'string') {
    note('self-digest', 'ABSENT', `${kind.seal} is ${JSON.stringify(recorded)}, which is no digest`);
    fail(ART.EVIDENCE_DIGEST_MISMATCH, 'high', `${kind.seal} is not a digest`,
      `The ${kind.name} has ${JSON.stringify(recorded)} there. The writer puts 64 hex digits in it, so it was edited.`);
  } else {
    const subject = { ...record };
    // A manifest's digest of itself is not one of the two names rule 1 removes.
    if (kind.seal !== 'evidenceDigest') delete subject[kind.seal];
    const derived = rederiveDigest(subject);
    if (derived === recorded) {
      note('self-digest', 'PRESENT', `${kind.seal} re-derives (${derived})`);
    } else {
      note('self-digest', 'ABSENT', `carries ${recorded}, re-derives to ${derived}`);
      fail(ART.EVIDENCE_DIGEST_MISMATCH, 'high', `${kind.seal} does not match a re-derivation`,
        `The ${kind.name} carries ${recorded}; recomputing it gives ${derived}.`);
    }
  }
  if (kind.seal === 'evidenceDigest') return;

  // In a manifest `evidenceDigest` is the RECORD's digest, and rule 1 leaves that
  // name out of the signed bytes. `binds.evidenceDigest` is the signed copy.
  const signed = record.binds?.evidenceDigest;
  if (typeof signed !== 'string') {
    note('bound-record', 'NOT_OBSERVED', 'no binds.evidenceDigest, so the signature does not say which record the bundle holds');
  } else if (own(record, 'evidenceDigest') !== signed) {
    note('bound-record', 'ABSENT', `the unsigned evidenceDigest is ${own(record, 'evidenceDigest')}, the signed copy is ${signed}`);
    fail(ART.EVIDENCE_DIGEST_MISMATCH, 'high', "The manifest's unsigned evidenceDigest is not the signed one",
      `The top-level evidenceDigest is outside the signed bytes and says ${own(record, 'evidenceDigest')}; binds.evidenceDigest is inside them and says ${signed}.`);
  } else {
    note('bound-record', 'PRESENT', `the signature covers the record digest ${signed}`);
  }
}

/** `context` is outside the signed bytes. Only a signed `contextDigest` brings it back in. */
function checkContext(record, kind, note, fail) {
  const hasContext = Object.hasOwn(record, 'context');
  if (!Object.hasOwn(record, 'contextDigest')) {
    note('context', 'NOT_OBSERVED', hasContext
      ? `this ${kind.name}'s context subtree is not covered by its signature: it can be edited and the signature still verifies`
      : `this ${kind.name} has no context, and its signature cannot say whether one was taken out`);
    return;
  }
  let actual;
  try {
    actual = hasContext ? contextDigest(record.context) : 'nothing: the context is gone';
  } catch (err) {
    actual = `nothing: ${err.message}`;
  }
  if (actual === record.contextDigest) {
    note('context', 'PRESENT', 'the signed contextDigest matches the context');
  } else {
    note('context', 'ABSENT', `the signed contextDigest is ${JSON.stringify(record.contextDigest)}, the context digests to ${actual}`);
    fail(ART.CONTEXT_ALTERED, 'critical', 'The context subtree has been altered since the record was sealed',
      `contextDigest is ${JSON.stringify(record.contextDigest)}; the context in this file digests to ${actual}.`);
  }
}
