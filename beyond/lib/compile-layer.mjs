// Compile layer: what VibeGuard Compiler observed, converted to the common
// observation. Read, never re-decided.
//
// The design plan, section 18: "on the Beyond side, VibeGuard Compiler's own
// information is converted into the common Observation". The information here
// is the PropertyObserver's TSV log (compiler/pass-instrumentation/observer),
// read with that component's own reader. This file does not count call sites,
// does not decide LOST, and does not attribute a pass. It maps the observer's
// answer onto the common fields and says how far the answer can be trusted.
//
// The one judgement it does make is the observer's own rule, applied as the
// observer states it: a reading whose control did not survive has disowned
// itself, and a subject name that resolved to nothing in the module was never
// observed. Both are NOT_OBSERVED, never LOST. That is what
// compiler/eval/comparison's red controls show the observer can be made to
// print, and a converter that passed the raw SUMMARY through would launder it.
//
// Licence: MIT (see LICENSE at the repository root).

import { createHash } from 'node:crypto';

import {
  parseObserverLog, roleVerdict, resolutionFor,
} from '../../compiler/pass-instrumentation/observer/lib/observer-log.mjs';
import { RESOLUTIONS } from '../../compiler/pass-instrumentation/observer/lib/subject-resolution.mjs';

/**
 * Property kinds (policy.schema.json) whose violation is the effect being
 * missing, which is what an effect count can show. For these, LOST and ABSENT
 * are findings. For any other kind the observer's count answers a different
 * question (a must-not-appear property is violated by presence, and is read
 * from the artifact, not from IR), so the reading is carried but not judged.
 */
export const PRESENCE_KINDS = Object.freeze(['must-survive', 'must-be-configured']);

/**
 * The observer's own rules for when its subject reading is not evidence, in
 * the order they are checked. Each turns the state to NOT_OBSERVED and says why.
 */
function gateReading(parsed, subject, control, resolution, property) {
  const no = (why) => ({ state: 'NOT_OBSERVED', confidence: 'not-measured', unobserved: [why] });
  if (parsed.evRecordCount === 0) return no('the observer log has no EV record: the observer saw no pass boundary');
  if (subject.state === 'NOT_OBSERVED') return no(subject.reason);
  // Strict on purpose, `not-scanned` included: a log with no SUBJECTRES row
  // never said the name had a referent, and saying less than was measured is
  // never a lie.
  if (resolution.resolution !== RESOLUTIONS.RESOLVED) {
    return no(`the subject name ${property.targetFn} is ${resolution.resolution} in this module, not ${RESOLUTIONS.RESOLVED}`);
  }
  if (control.state !== 'PRESENT') return no(`the control ${property.controlFn} is ${control.state}, so the reading disowns itself`);
  return { state: subject.state, confidence: 'measured-with-control', unobserved: [] };
}

/**
 * Findings for a gated reading. Manifests spell kinds `Must-Survive` and the
 * policy schema `must-survive`; both mean the same, so the comparison is on the
 * lower case. A kind outside PRESENCE_KINDS adds a reason to `unobserved`.
 */
function judge(state, subject, property, unobserved) {
  const kind = String(property.kind ?? 'must-survive').toLowerCase();
  if (!PRESENCE_KINDS.includes(kind)) {
    if (state !== 'NOT_OBSERVED') {
      unobserved.push(`${property.id} is a ${kind} property; an effect count does not decide whether it holds, so this reading is carried, not judged`);
    }
    return [];
  }
  if (state !== 'LOST' && state !== 'ABSENT') return [];
  const how = state === 'LOST'
    ? `, first lost at ${subject.firstLossPass} (seq ${subject.firstLossSeq})`
    : ', never present at any IR boundary';
  return [{
    id: 'BEYOND-CMP-001', severity: 'high', artifact: null,
    title: `A ${kind} property is missing after compilation (read from VibeGuard Compiler)`,
    detail: `${property.id} on ${property.targetFn} is ${state}${how}; control ${property.controlFn} PRESENT.`,
  }];
}

/**
 * @param {string} text  the observer's TSV log
 * @param {{id: string, kind?: string, targetFn: string, controlFn: string,
 *          sourceFile?: string|null, toolIdentity?: object}} property
 */
export function compileLayer(text, property) {
  // The digest names the bytes as given. The parse sees LF line ends, because
  // the observer's parser splits on '\n' and keeps a trailing '\r' in the last
  // field. Measured on 2026-12-11: the three logs in test/data/observer, saved
  // with CRLF, all read NOT_OBSERVED (a LOST and a PRESENT among them), because
  // "PRESENT\r" is no state word. A log opened and saved on Windows would
  // otherwise change this layer's answer without a word.
  const evidenceDigest = createHash('sha256').update(text).digest('hex');
  const parsed = parseObserverLog(text.replace(/\r\n/g, '\n'));
  const subject = roleVerdict(parsed, 'subject');
  const control = roleVerdict(parsed, 'control');
  const resolution = resolutionFor(parsed, 'subject');
  const stats = parsed.stats[0] ?? null;
  const { state, confidence, unobserved } = gateReading(parsed, subject, control, resolution, property);
  const lost = state === 'LOST';
  const observation = {
    layer: 'compile',
    propertyId: property.id,
    propertyState: state,
    delta: lost ? { from: 'PRESENT', to: 'LOST', pass: subject.firstLossPass, seq: Number(subject.firstLossSeq) } : null,
    sourceAnchor: { file: property.sourceFile ?? null, function: property.targetFn },
    artifactLocation: null,
    causeStage: lost ? 'compile' : null,
    toolIdentity: property.toolIdentity ?? { tool: 'PropertyObserver' },
    evidenceDigest,
    coverage: stats ? { passesSeen: Number(stats.passesSeen), evRecords: Number(stats.evRecords) } : null,
    confidence,
    explanationState: 'NOT_APPLICABLE',
    control: { function: property.controlFn, state: control.state },
    subjectResolution: resolution.resolution,
  };

  const findings = judge(state, subject, property, unobserved);
  return {
    layer: 'compile',
    verdict: {
      state: findings.length > 0 ? 'FINDINGS_PRESENT' : (unobserved.length > 0 ? 'VERIFICATION_INCOMPLETE' : 'VERIFIED_CLEAN'),
      unobserved,
    },
    observation,
    findings,
  };
}
