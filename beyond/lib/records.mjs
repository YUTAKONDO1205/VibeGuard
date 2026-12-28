// The compiler-side records a build left, read back and checked before any of
// them is allowed to explain anything.
//
// The records are the driver's (compiler/driver, `<evidence.out>/driver/*.json`).
// Each one says which files an observed compiler invocation wrote and what their
// bytes were (`build.artifacts[].{path, sha256}`). That is the whole of what the
// build monitor needs from them, and it is read, not re-derived: this layer
// does not decide what a compile produced, the compile's own record does.
//
// A record is checked before it explains anything: its `evidenceDigest` must
// equal the digest compiler/evidence/verify.mjs re-derives from the record's
// own content (`rederiveDigest` -- the independent verifier's re-derivation,
// imported, not reimplemented). A record that fails explains nothing;
// otherwise anyone who can write a JSON file into the evidence directory could
// explain any binary they liked. Which records it reads is
// compiler/evidence/driver-record.mjs's answer too, so an accepted version is
// written down once. The rest of that file's check is not used here: it holds
// one record against the files it names, and this layer holds the files a build
// left against every record. To verify a record on its own, run
// `compiler/evidence/verify.mjs --driver-record <file> --root <dir>`.
//
// What this check does NOT establish is who wrote the record: a
// digest is integrity, not authenticity, and an attacker who can write the
// evidence directory can also write a self-consistent record. For that the
// record has to be signed (compiler/provenance/tools/sign-evidence.mjs) and the
// signature checked against a key the reader already trusts
// (compiler/provenance/tools/verify-signature.mjs). This reader does neither.
//
// Paths inside a record are relative to the directory of the policy the driver
// ran under (compiler/driver/lib/run.mjs: "record paths are relative to the
// policy's directory"). The caller says where that is; it is usually the root
// of the tree being built.
//
// Licence: MIT (see LICENSE at the repository root).

import { readFileSync } from 'node:fs';
import { join, relative, resolve, sep, isAbsolute } from 'node:path';

import { unsupportedDriverRecord } from '../../compiler/evidence/driver-record.mjs';
import { decodeUtf8, listRecords, repeatedMember } from '../../compiler/evidence/record-files.mjs';
import { rederiveDigest } from '../../compiler/evidence/verify.mjs';

const toPosix = (p) => p.split(sep).join('/');

/**
 * Every JSON pointer under a record's `checks` where the record itself says
 * `complete: false`. Read, not judged: whether an incomplete check fails the
 * invocation is the record's policy's decision (`verification.failOnIncomplete`)
 * and is already in its exit code. These are carried beside any explanation
 * the record gives, so that a policy which let them through does not make them
 * disappear. The recorded link in compiler/driver/test/recorded/ is one: until
 * 2026-12-22 the driver marked every link-only invocation
 * `/checks/pluginIntegrity/complete: false`. It now marks a link only when it
 * holds LLVM bitcode or an input the driver cannot read.
 */
export function incompleteIn(checks, pointer = '/checks', out = []) {
  if (checks && typeof checks === 'object') {
    for (const [k, v] of Object.entries(checks)) {
      if (k === 'complete' && v === false) out.push(`${pointer}/complete`);
      else incompleteIn(v, `${pointer}/${k}`, out);
    }
  }
  return out;
}

/**
 * @param {string} dir         the driver's record directory
 * @param {string} recordRoot  the directory record paths are relative to
 * @param {string} treeRoot    the directory the snapshot is relative to
 * @returns {{accepted: object[], rejected: object[], byPath: Map<string, object[]>}}
 *   byPath maps a tree-relative path to every accepted claim about it:
 *   {sha256, record, exitCode, exitReason, evidenceDigest, action, sources}
 */
export function readRecords(dir, recordRoot, treeRoot) {
  const accepted = [];
  const rejected = [];
  const byPath = new Map();
  let names = [];
  try {
    // A detached signature beside its record makes no claim about a file. One with
    // no record says a record is missing, and what that record explained is gone.
    const listed = listRecords(dir);
    names = listed.records;
    for (const n of listed.orphans) rejected.push({ record: n, reason: 'a detached signature with no record beside it' });
  } catch (e) {
    return { accepted, rejected, byPath, unreadable: String(e.message) };
  }
  for (const name of names) {
    let rec;
    let twice;
    try {
      const text = decodeUtf8(readFileSync(join(dir, name)));
      rec = JSON.parse(text);
      twice = repeatedMember(text);
    } catch (e) {
      rejected.push({ record: name, reason: `not JSON: ${e.message}` });
      continue;
    }
    if (twice !== null) {
      rejected.push({ record: name, reason: `it gives ${JSON.stringify(twice)} twice in one object, and its digest covers only the last one` });
      continue;
    }
    const unsupported = unsupportedDriverRecord(rec);
    if (unsupported !== null) {
      rejected.push({ record: name, reason: unsupported });
      continue;
    }
    let recomputed;
    try {
      recomputed = rederiveDigest(rec);
    } catch (e) {
      rejected.push({ record: name, reason: `its digest could not be re-derived: ${e.message}` });
      continue;
    }
    if (rec.evidenceDigest !== recomputed) {
      rejected.push({
        record: name,
        reason: `evidenceDigest ${String(rec.evidenceDigest).slice(0, 16)}… does not match the re-derived ${recomputed.slice(0, 16)}…: the record was changed after it was sealed`,
      });
      continue;
    }
    const incompleteChecks = incompleteIn(rec.checks);
    accepted.push({ record: name, evidenceDigest: rec.evidenceDigest, exitCode: rec.exitCode, exitReason: rec.exitReason, incompleteChecks });
    for (const a of rec.build?.artifacts ?? []) {
      if (typeof a?.path !== 'string' || typeof a?.sha256 !== 'string' || isAbsolute(a.path)) continue;
      const rel = toPosix(relative(treeRoot, resolve(recordRoot, a.path)));
      if (rel.split('/')[0] === '..') continue; // written outside the tree being watched
      const claims = byPath.get(rel) ?? [];
      claims.push({
        sha256: a.sha256,
        record: name,
        exitCode: rec.exitCode,
        exitReason: rec.exitReason,
        evidenceDigest: rec.evidenceDigest,
        action: rec.invocation?.action ?? null,
        sources: rec.invocation?.sources ?? [],
        linkInputs: rec.invocation?.linkInputs ?? [],
        incompleteChecks,
      });
      byPath.set(rel, claims);
    }
  }
  return { accepted, rejected, byPath };
}
