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
// explain any binary they liked. `verifyRecord` itself is not used: it gates on
// the evidence-bundle versions (evidence-v0/v1), and a driver record is
// `compiler-evidence-v0`. Measured on a real driver record on 2026-12-11: it
// returns UNSUPPORTED ("schemaVersion undefined is not one of evidence-v0,
// evidence-v1"), so using it here would have explained nothing at all.
//
// What this check does NOT establish is who wrote the record: a
// digest is integrity, not authenticity, and an attacker who can write the
// evidence directory can also write a self-consistent record. Signing is the
// evidence bundle's job (compiler/evidence), not this reader's.
//
// Paths inside a record are relative to the directory of the policy the driver
// ran under (compiler/driver/lib/run.mjs: "record paths are relative to the
// policy's directory"). The caller says where that is; it is usually the root
// of the tree being built.
//
// Licence: MIT (see LICENSE at the repository root).

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep, isAbsolute } from 'node:path';

import { rederiveDigest } from '../../compiler/evidence/verify.mjs';

export const DRIVER_RECORD_VERSION = 'compiler-evidence-v0';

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
    names = readdirSync(dir).filter((n) => n.endsWith('.json')).sort();
  } catch (e) {
    return { accepted, rejected, byPath, unreadable: String(e.message) };
  }
  for (const name of names) {
    let rec;
    try {
      rec = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    } catch (e) {
      rejected.push({ record: name, reason: `not JSON: ${e.message}` });
      continue;
    }
    if (rec?.component !== 'driver') {
      rejected.push({ record: name, reason: `not a driver record (component=${JSON.stringify(rec?.component)})` });
      continue;
    }
    if (rec.recordVersion !== DRIVER_RECORD_VERSION) {
      rejected.push({ record: name, reason: `recordVersion ${JSON.stringify(rec.recordVersion)} is not ${DRIVER_RECORD_VERSION}, the shape this reader knows` });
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
      if (rel.startsWith('..')) continue; // written outside the tree being watched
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
