// Build Monitor: is every artifact this build left behind explained by an
// observed compiler invocation?
//
// The design plan's question for this layer is "were dangerous elements added
// during build that the approved inputs cannot explain". The compiler side
// (compiler/driver) answers what one invocation did. It cannot see a build
// script that copies a prebuilt object in, a post-link step that patches the
// binary, or a compile that went round $CC. This layer can, because it does
// not watch invocations: it compares the tree before and after the build with
// what the invocations' own records say they wrote.
//
// For each artifact the build created or modified (snapshot.mjs decides what is
// an artifact, by its bytes), exactly one explanation state:
//
//   EXPLAINED             a verified record lists this path with these bytes,
//                         and that record's exit code is 0 -- its own verdict
//                         under its own policy. Checks the record itself marks
//                         incomplete are listed beside it (`incompleteChecks`),
//                         never dropped: a policy with failOnIncomplete=false
//                         lets them through, and this layer does not overrule
//                         the policy, but it does not hide them either.
//   EXPLAINED_INCOMPLETE  a verified record lists these bytes, but every such
//                         record exited non-zero (its own checks did not finish)
//   CHANGED_AFTER_BUILD   verified records list this path, none with these
//                         bytes: something rewrote the file after the observed
//                         write. The evidence no longer describes the artifact.
//   UNEXPLAINED           no verified record lists this path at all
//
// As a state of the artifact-level property `beyond.artifact-explained`, in the
// six-state vocabulary of compiler/schema/interfaces.md §3 (not extended):
// EXPLAINED / EXPLAINED_INCOMPLETE are PRESENT; CHANGED_AFTER_BUILD is LOST
// (observed missing where it had been present -- at the observed write);
// UNEXPLAINED is ABSENT (it was never established for this file).
//
// Artifacts that existed before the build and were not touched are not judged
// here -- they are inputs, not outputs, and what a link consumed is
// compiler/link-wrapper's question. They are listed, so that "not judged" is
// visible rather than silent.
//
// Licence: MIT (see LICENSE at the repository root).

import { isArtifactKind } from './snapshot.mjs';

export const EXPLANATION_STATES = Object.freeze([
  'EXPLAINED', 'EXPLAINED_INCOMPLETE', 'CHANGED_AFTER_BUILD', 'UNEXPLAINED',
]);

export const PROPERTY_STATE_OF = Object.freeze({
  EXPLAINED: 'PRESENT',
  EXPLAINED_INCOMPLETE: 'PRESENT',
  CHANGED_AFTER_BUILD: 'LOST',
  UNEXPLAINED: 'ABSENT',
});

/** One artifact's explanation, from the claims the verified records make about its path. */
export function explain(artifact, claims) {
  if (!claims || claims.length === 0) return { state: 'UNEXPLAINED', by: [] };
  const same = claims.filter((c) => c.sha256 === artifact.sha256);
  if (same.length === 0) {
    return { state: 'CHANGED_AFTER_BUILD', by: [], recordedSha256: [...new Set(claims.map((c) => c.sha256))] };
  }
  const clean = same.filter((c) => c.exitCode === 0);
  return clean.length > 0
    ? { state: 'EXPLAINED', by: clean }
    : { state: 'EXPLAINED_INCOMPLETE', by: same };
}

/**
 * @param {{created, modified, deleted}} diff   diffSnapshots(before, after)
 * @param {Map} after                           the after snapshot
 * @param {{accepted, rejected, byPath}} records readRecords(...)
 * @param {{exitCode: number|null, signal?: string|null}} build  the build command's result
 */
export function monitorBuild(diff, after, records, build) {
  const touched = [...diff.created, ...diff.modified].filter((f) => isArtifactKind(f.kind));
  const artifacts = touched.map((f) => {
    const e = explain(f, records.byPath.get(f.path));
    return {
      path: f.path,
      kind: f.kind,
      sha256: f.sha256,
      bytes: f.bytes,
      change: diff.created.includes(f) ? 'created' : 'modified',
      explanationState: e.state,
      propertyState: PROPERTY_STATE_OF[e.state],
      explainedBy: e.by.map((c) => ({
        record: c.record, evidenceDigest: c.evidenceDigest, exitCode: c.exitCode, action: c.action, sources: c.sources,
        incompleteChecks: c.incompleteChecks ?? [],
      })),
      recordedSha256: e.recordedSha256 ?? null,
    };
  });
  const untouched = [...after.values()]
    .filter((f) => isArtifactKind(f.kind) && !touched.some((t) => t.path === f.path))
    .map((f) => ({ path: f.path, kind: f.kind, sha256: f.sha256 }));

  const findings = [];
  for (const a of artifacts) {
    if (a.explanationState === 'UNEXPLAINED') {
      findings.push({
        id: 'BEYOND-BLD-001', severity: 'high', artifact: a.path,
        title: 'An artifact no observed compiler invocation wrote',
        detail: `${a.path} (${a.kind}) was ${a.change} by the build, and no verified compiler record lists it. It came from something the build ran that was not the observed compiler: a copy, a download, a generator, or a compile that did not go through $CC.`,
      });
    } else if (a.explanationState === 'CHANGED_AFTER_BUILD') {
      findings.push({
        id: 'BEYOND-BLD-002', severity: 'high', artifact: a.path,
        title: 'An artifact whose bytes differ from every observed write of it',
        detail: `${a.path} is ${a.sha256.slice(0, 16)}…; the verified records that wrote it say ${a.recordedSha256.map((d) => `${d.slice(0, 16)}…`).join(', ')}. Something rewrote it after the observed compiler did, so the evidence for this path describes a different file.`,
      });
    } else if (a.explanationState === 'EXPLAINED_INCOMPLETE') {
      findings.push({
        id: 'BEYOND-BLD-003', severity: 'medium', artifact: a.path,
        title: 'An artifact explained only by a compile whose own checks did not finish',
        detail: `${a.path} matches ${a.explainedBy.map((c) => `${c.record} (exit ${c.exitCode})`).join(', ')}; no record with exit 0 lists these bytes.`,
      });
    }
  }
  for (const r of records.rejected) {
    findings.push({
      id: 'BEYOND-BLD-004', severity: 'medium', artifact: null,
      title: 'A record in the evidence directory that the evidence verifier refused',
      detail: `${r.record}: ${r.reason}. It explains nothing.`,
    });
  }
  if (build.exitCode !== 0) {
    findings.push({
      id: 'BEYOND-BLD-005', severity: 'high', artifact: null,
      title: 'The build command did not succeed',
      detail: `exit ${build.exitCode}${build.signal ? `, signal ${build.signal}` : ''}. What it left behind is classified, but a failed build is not a build whose outputs anyone ships.`,
    });
  }

  const count = (s) => artifacts.filter((a) => a.explanationState === s).length;
  const unobserved = [];
  if (artifacts.length === 0) unobserved.push('the build created or modified no artifact, so nothing was explained');
  if (records.unreadable) unobserved.push(`the record directory could not be read: ${records.unreadable}`);
  if (records.rejected.length > 0) unobserved.push(`${records.rejected.length} record(s) refused by the evidence verifier`);
  if (count('EXPLAINED_INCOMPLETE') > 0) unobserved.push(`${count('EXPLAINED_INCOMPLETE')} artifact(s) explained only by an incomplete compile`);
  if (build.exitCode !== 0) unobserved.push('the build command failed');

  let state;
  if (count('CHANGED_AFTER_BUILD') > 0) state = 'EVIDENCE_MISMATCH';
  else if (count('UNEXPLAINED') > 0) state = 'FINDINGS_PRESENT';
  else if (unobserved.length > 0) state = 'VERIFICATION_INCOMPLETE';
  else state = 'VERIFIED_CLEAN';

  return {
    layer: 'build',
    verdict: { state, unobserved },
    counts: {
      artifacts: artifacts.length,
      explained: count('EXPLAINED'),
      explainedIncomplete: count('EXPLAINED_INCOMPLETE'),
      changedAfterBuild: count('CHANGED_AFTER_BUILD'),
      unexplained: count('UNEXPLAINED'),
      untouchedArtifacts: untouched.length,
      otherFilesTouched: [...diff.created, ...diff.modified].length - artifacts.length,
      recordsAccepted: records.accepted.length,
      recordsRejected: records.rejected.length,
    },
    build: { exitCode: build.exitCode, signal: build.signal ?? null },
    artifacts,
    untouchedArtifacts: untouched,
    records: { accepted: records.accepted, rejected: records.rejected },
    findings,
  };
}
