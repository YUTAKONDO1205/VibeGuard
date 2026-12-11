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

  let state = subject.state;
  let confidence = 'measured-with-control';
  const unobserved = [];
  if (parsed.evRecordCount === 0) {
    state = 'NOT_OBSERVED';
    confidence = 'not-measured';
    unobserved.push('the observer log has no EV record: the observer saw no pass boundary');
  } else if (subject.state === 'NOT_OBSERVED') {
    confidence = 'not-measured';
    unobserved.push(subject.reason);
  } else if (resolution.resolution !== RESOLUTIONS.RESOLVED) {
    // Strict on purpose, `not-scanned` included: a log with no SUBJECTRES row
    // never said the name had a referent, and saying less than was measured is
    // never a lie.
    state = 'NOT_OBSERVED';
    confidence = 'not-measured';
    unobserved.push(`the subject name ${property.targetFn} is ${resolution.resolution} in this module, not ${RESOLUTIONS.RESOLVED}`);
  } else if (control.state !== 'PRESENT') {
    state = 'NOT_OBSERVED';
    confidence = 'not-measured';
    unobserved.push(`the control ${property.controlFn} is ${control.state}, so the reading disowns itself`);
  }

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

  const findings = [];
  if ((state === 'LOST' || state === 'ABSENT') && (property.kind ?? 'must-survive') === 'must-survive') {
    findings.push({
      id: 'BEYOND-CMP-001', severity: 'high', artifact: null,
      title: 'A must-survive property did not survive compilation (read from VibeGuard Compiler)',
      detail: `${property.id} on ${property.targetFn} is ${state}${lost ? `, first lost at ${subject.firstLossPass} (seq ${subject.firstLossSeq})` : ''}; control ${property.controlFn} PRESENT.`,
    });
  }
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
