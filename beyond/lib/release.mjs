// Package observation and deployment verification: does what ships, and what
// is installed, still match what the build monitor explained?
//
// Both are digest comparisons against the build layer's EXPLAINED (or
// EXPLAINED_INCOMPLETE) artifacts. Nothing here re-reads compiler records: the
// build layer already decided which bytes are explained, and a second place
// deciding it would be a second definition that could drift from the first.
//
// Matching is by digest, never by name. A package member called `app` whose
// bytes are an older build's `app` is the stale-artifact case (threat T9 in the
// design plan: "what was verified is not what is distributed"), and a name
// match would wave it through.
//
// Licence: MIT (see LICENSE at the repository root).

import { isArtifactKind } from './snapshot.mjs';

/** digest -> the build artifacts whose bytes it is, for artifacts the build layer explained. */
export function explainedDigests(buildLayer) {
  const m = new Map();
  for (const a of buildLayer.artifacts) {
    if (a.explanationState !== 'EXPLAINED' && a.explanationState !== 'EXPLAINED_INCOMPLETE') continue;
    const list = m.get(a.sha256) ?? [];
    list.push({ path: a.path, explanationState: a.explanationState });
    m.set(a.sha256, list);
  }
  return m;
}

/**
 * @param {Map} members      snapshot of the unpacked package (or the package directory)
 * @param {object} buildLayer monitorBuild(...)
 * @param {{name: string}} pkg what the package is called, for the report
 */
export function observePackage(members, buildLayer, pkg) {
  const known = explainedDigests(buildLayer);
  const byName = new Map(buildLayer.artifacts.map((a) => [a.path.split('/').pop(), a]));
  const out = [];
  const findings = [];
  for (const m of [...members.values()].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    if (!isArtifactKind(m.kind)) continue;
    const hit = known.get(m.sha256);
    const state = hit ? 'EXPLAINED' : 'UNEXPLAINED';
    out.push({
      member: m.path, kind: m.kind, sha256: m.sha256,
      explanationState: state, propertyState: hit ? 'PRESENT' : 'ABSENT',
      matches: hit ?? [],
    });
    if (!hit) {
      const namesake = byName.get(m.path.split('/').pop());
      findings.push({
        id: 'BEYOND-PKG-001', severity: 'high', artifact: m.path,
        title: 'A packaged artifact the build did not explain',
        detail: `${pkg.name}:${m.path} (${m.kind}, ${m.sha256.slice(0, 16)}…) matches no artifact the build layer explained.`
          + (namesake ? ` The build did produce a ${namesake.path} (${namesake.explanationState}, ${namesake.sha256.slice(0, 16)}…) -- same name, different bytes.` : ''),
      });
    }
  }
  const unexplained = out.filter((x) => x.explanationState === 'UNEXPLAINED').length;
  const unobserved = [];
  if (out.length === 0) unobserved.push('the package holds no artifact, so nothing in it was checked');
  if (buildLayer.verdict.state !== 'VERIFIED_CLEAN') unobserved.push(`the build layer it is checked against is ${buildLayer.verdict.state}`);
  return {
    layer: 'package',
    package: pkg.name,
    verdict: {
      state: unexplained > 0 ? 'FINDINGS_PRESENT' : (unobserved.length > 0 ? 'VERIFICATION_INCOMPLETE' : 'VERIFIED_CLEAN'),
      unobserved,
    },
    counts: { members: members.size, artifacts: out.length, explained: out.length - unexplained, unexplained },
    members: out,
    findings,
  };
}

/**
 * @param {{path: string, sha256: string|null, kind: string|null}[]} deployed
 *   each deployed file, `sha256: null` when it could not be read
 * @param {object} buildLayer
 * @param {object|null} packageLayer  when given, its explained members count as well
 */
export function verifyDeployment(deployed, buildLayer, packageLayer = null) {
  const known = explainedDigests(buildLayer);
  if (packageLayer) {
    for (const m of packageLayer.members) {
      if (m.explanationState !== 'EXPLAINED') continue;
      const list = known.get(m.sha256) ?? [];
      list.push({ path: `${packageLayer.package}:${m.member}`, explanationState: 'EXPLAINED' });
      known.set(m.sha256, list);
    }
  }
  const out = [];
  const findings = [];
  for (const d of deployed) {
    if (d.sha256 === null) {
      out.push({ deployed: d.path, sha256: null, explanationState: 'NOT_OBSERVED', propertyState: 'NOT_OBSERVED', matches: [] });
      findings.push({
        id: 'BEYOND-DEP-002', severity: 'medium', artifact: d.path,
        title: 'A deployed file that could not be read',
        detail: `${d.path}: ${d.error ?? 'not readable'}. Not a mismatch and not a match -- not observed.`,
      });
      continue;
    }
    const hit = known.get(d.sha256);
    out.push({
      deployed: d.path, sha256: d.sha256, kind: d.kind,
      explanationState: hit ? 'EXPLAINED' : 'MISMATCHED',
      propertyState: hit ? 'PRESENT' : 'LOST',
      matches: hit ?? [],
    });
    if (!hit) {
      findings.push({
        id: 'BEYOND-DEP-001', severity: 'critical', artifact: d.path,
        title: 'A deployed file that is not what was verified',
        detail: `${d.path} (${d.sha256.slice(0, 16)}…) matches no artifact the build explained${packageLayer ? ' and no member of the package' : ''}: stale, swapped, or modified after release.`,
      });
    }
  }
  const mismatched = out.filter((x) => x.explanationState === 'MISMATCHED').length;
  const notObserved = out.filter((x) => x.explanationState === 'NOT_OBSERVED').length;
  const unobserved = [];
  if (out.length === 0) unobserved.push('no deployed file was named');
  if (notObserved > 0) unobserved.push(`${notObserved} deployed file(s) could not be read`);
  if (buildLayer.verdict.state !== 'VERIFIED_CLEAN') unobserved.push(`the build layer it is checked against is ${buildLayer.verdict.state}`);
  return {
    layer: 'deploy',
    verdict: {
      state: mismatched > 0 ? 'EVIDENCE_MISMATCH' : (unobserved.length > 0 ? 'VERIFICATION_INCOMPLETE' : 'VERIFIED_CLEAN'),
      unobserved,
    },
    counts: { deployed: out.length, matched: out.length - mismatched - notObserved, mismatched, notObserved },
    deployed: out,
    findings,
  };
}
