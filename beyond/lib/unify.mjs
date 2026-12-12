// Unified Finding: every layer's answer in one document, with one verdict.
//
// The design plan, section 18, names the fields every observer's output is
// normalised to, whatever language or layer it came from: Property ID,
// Property State, Delta, Source Anchor, Artifact Location, Cause Stage, Tool
// Identity, Evidence Digest, Coverage, Confidence, Explanation State. Every
// record in `observations` carries all eleven; a field that does not apply is
// `null`, never omitted, because "does not apply" and "nobody wrote it down"
// are different claims (compiler/evidence/canon.mjs makes the same distinction).
//
// THE VERDICT is the worst layer's, in this order, and only layers that were
// given are counted:
//
//   EVIDENCE_MISMATCH > FINDINGS_PRESENT > VERIFICATION_INCOMPLETE > VERIFIED_CLEAN
//
// The words are compiler/schema/observation.schema.json's verdictState, so a
// reader of either document reads one vocabulary. Exit codes follow
// compiler/schema/interfaces.md §7: 0 clean, 2 findings, 3 incomplete,
// 4 evidence mismatch. A document with no layer at all is
// VERIFICATION_INCOMPLETE: a run that looked at nothing is not clean.
//
// Licence: MIT (see LICENSE at the repository root).

export const UNIFIED_VERSION = 'beyond-unified-v0';

export const VERDICT_ORDER = Object.freeze([
  'EVIDENCE_MISMATCH', 'FINDINGS_PRESENT', 'VERIFICATION_INCOMPLETE', 'VERIFIED_CLEAN',
]);

export const EXIT_FOR = Object.freeze({
  VERIFIED_CLEAN: 0, FINDINGS_PRESENT: 2, VERIFICATION_INCOMPLETE: 3, EVIDENCE_MISMATCH: 4,
});

export const ARTIFACT_PROPERTY = 'beyond.artifact-explained';

function record(fields) {
  return {
    layer: fields.layer,
    propertyId: fields.propertyId,
    propertyState: fields.propertyState ?? null,
    delta: fields.delta ?? null,
    sourceAnchor: fields.sourceAnchor ?? null,
    artifactLocation: fields.artifactLocation ?? null,
    causeStage: fields.causeStage ?? null,
    toolIdentity: fields.toolIdentity ?? null,
    evidenceDigest: fields.evidenceDigest ?? null,
    coverage: fields.coverage ?? null,
    confidence: fields.confidence ?? null,
    explanationState: fields.explanationState ?? null,
  };
}

const TOOL = Object.freeze({ tool: 'beyond', version: UNIFIED_VERSION });

function buildRecords(layer) {
  return layer.artifacts.map((a) => record({
    layer: 'build',
    propertyId: ARTIFACT_PROPERTY,
    propertyState: a.propertyState,
    delta: a.explanationState === 'CHANGED_AFTER_BUILD'
      ? { from: 'PRESENT', to: 'LOST', recordedSha256: a.recordedSha256, sha256: a.sha256 }
      : null,
    sourceAnchor: a.explainedBy[0]?.sources?.length ? { file: a.explainedBy[0].sources[0], function: null } : null,
    artifactLocation: a.path,
    causeStage: a.explanationState === 'CHANGED_AFTER_BUILD' ? 'post-build'
      : a.explanationState === 'UNEXPLAINED' ? 'build' : null,
    toolIdentity: TOOL,
    evidenceDigest: a.explainedBy[0]?.evidenceDigest ?? null,
    coverage: null,
    confidence: a.explanationState === 'EXPLAINED' ? 'measured' : 'measured-incomplete',
    explanationState: a.explanationState,
  }));
}

function packageRecords(layer) {
  return layer.members.map((m) => record({
    layer: 'package',
    propertyId: ARTIFACT_PROPERTY,
    propertyState: m.propertyState,
    artifactLocation: `${layer.package}:${m.member}`,
    causeStage: m.explanationState === 'UNEXPLAINED' ? 'package' : null,
    toolIdentity: TOOL,
    evidenceDigest: m.sha256,
    confidence: 'measured',
    explanationState: m.explanationState,
  }));
}

function deployRecords(layer) {
  return layer.deployed.map((d) => record({
    layer: 'deploy',
    propertyId: ARTIFACT_PROPERTY,
    propertyState: d.propertyState,
    delta: d.explanationState === 'MISMATCHED' ? { from: 'PRESENT', to: 'LOST', sha256: d.sha256 } : null,
    artifactLocation: d.deployed,
    causeStage: d.explanationState === 'MISMATCHED' ? 'deploy' : null,
    toolIdentity: TOOL,
    evidenceDigest: d.sha256,
    confidence: d.explanationState === 'NOT_OBSERVED' ? 'not-measured' : 'measured',
    explanationState: d.explanationState,
  }));
}

/** `{build: state, 'compile:<property id>': state, ...}`; a repeated key gets `#2`, `#3`. */
function layerStates(present) {
  const out = {};
  for (const l of present) {
    const base = l.layer === 'compile' ? `compile:${l.observation.propertyId}` : l.layer;
    let key = base;
    for (let n = 2; key in out; n += 1) key = `${base}#${n}`;
    out[key] = l.verdict.state;
  }
  return out;
}

/**
 * @param {{compile?: object[], build?: object, package?: object, deploy?: object}} layers
 *   compile is a list (one per declared property); the others are single layers
 */
export function unify(layers) {
  const present = [];
  const observations = [];
  const findings = [];
  for (const c of layers.compile ?? []) {
    present.push(c);
    observations.push(record(c.observation));
    findings.push(...c.findings.map((f) => ({ ...f, layer: 'compile' })));
  }
  if (layers.build) {
    present.push(layers.build);
    observations.push(...buildRecords(layers.build));
    findings.push(...layers.build.findings.map((f) => ({ ...f, layer: 'build' })));
  }
  if (layers.package) {
    present.push(layers.package);
    observations.push(...packageRecords(layers.package));
    findings.push(...layers.package.findings.map((f) => ({ ...f, layer: 'package' })));
  }
  if (layers.deploy) {
    present.push(layers.deploy);
    observations.push(...deployRecords(layers.deploy));
    findings.push(...layers.deploy.findings.map((f) => ({ ...f, layer: 'deploy' })));
  }

  const unobserved = present.flatMap((l) => l.verdict.unobserved.map((u) => `${l.layer}: ${u}`));
  let state;
  if (present.length === 0) {
    state = 'VERIFICATION_INCOMPLETE';
    unobserved.push('no layer was given, so nothing was looked at');
  } else {
    state = VERDICT_ORDER.find((s) => present.some((l) => l.verdict.state === s));
  }
  return {
    unifiedVersion: UNIFIED_VERSION,
    verdict: {
      state,
      exitCode: EXIT_FOR[state],
      layers: layerStates(present),
      unobserved,
    },
    observations,
    findings,
  };
}
