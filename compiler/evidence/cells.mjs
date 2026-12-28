// One entry of `properties[].states[]`: is it a reading, and does it agree with
// itself?
//
// `verifyRecord` used to read the word in `verdict` and nothing beside it, so
// PRESENT over a measurement that broke, or over a control that fell, was a clean
// answer (until 2026-12-23). Both say something about the harness and nothing
// about the property (interfaces.md sections 3.1 and 4).
//
//   not checked   nobody looked, or what is written cannot be read as one reading
//   VG-ART-088    a measurement whose control did not hold; not checked as well
//   VG-ART-089    a verdict and its count disagree, or a count is negative
//   VG-ART-090    a state outside the vocabulary; not checked as well
//
// ../../packages/evidence-verifier has the same rules and ids, written separately.
// test/data/bundle-vectors.json is what holds the two together.

/** interfaces.md section 3, and the verdict that goes with each. NOT_APPLICABLE goes with none. */
const VERDICT_OF = new Map([
  ['PRESENT', 'PRESENT'],
  ['REINTRODUCED', 'PRESENT'],
  ['ABSENT', 'ABSENT'],
  ['LOST', 'ABSENT'],
  ['NOT_OBSERVED', 'UNOBSERVED'],
  ['NOT_APPLICABLE', null],
]);

const word = (v) => (typeof v === 'string' && v !== '' ? v : null);

/**
 * @param {unknown} cell
 * @param {{wordsAllowed: boolean}} opts evidence-v1 may say in a word what v0
 *   says in counts: `controlHeld: true` with no counts is a control that held.
 * @returns {{unchecked: string[], findings: Array<[id: string, title: string, detail: string]>}}
 */
export function readCell(cell, { wordsAllowed }) {
  const unchecked = [];
  const findings = [];
  const out = { unchecked, findings };
  if (cell === null || typeof cell !== 'object' || Array.isArray(cell)) {
    unchecked.push('it is not an object');
    return out;
  }
  const { checkpoint, controlHeld, effect, control } = cell;
  const [state, verdict] = [word(cell.state), word(cell.verdict)];
  if (word(checkpoint) === null) unchecked.push('it names no checkpoint');
  // A cell may leave `state` out, and then its verdict is all it says.
  if (state === null && cell.state !== undefined) unchecked.push(`its state is ${JSON.stringify(cell.state)}, which is no word for one`);

  const says = state ?? (verdict === 'UNOBSERVED' ? 'NOT_OBSERVED' : verdict);
  if (says !== null && !VERDICT_OF.has(says)) {
    findings.push(['VG-ART-090', 'A state name is outside the property-state vocabulary',
      `it is ${JSON.stringify(says)}, and the states are ${[...VERDICT_OF.keys()].join(', ')}`]);
  }
  // Before the counts and whatever they are. A cell that says nobody looked may
  // carry the counts of the control that fell, and is right to.
  if (says === 'NOT_OBSERVED' || verdict === 'UNOBSERVED') {
    unchecked.push('not observed');
    return out;
  }
  if (!['PRESENT', 'ABSENT'].includes(verdict) || (state !== null && VERDICT_OF.get(state) !== verdict)) {
    unchecked.push(`state ${JSON.stringify(cell.state)} and verdict ${JSON.stringify(cell.verdict)} are not one reading`);
    return out;
  }

  const fell = (how) => {
    unchecked.push(`its control did not hold (${how})`);
    findings.push(['VG-ART-088', 'A measurement whose control did not hold',
      `it is ${verdict} with ${how}. The control is there so that its effect is always seen, so nothing was measured here`]);
  };
  if ((cell.measurement ?? 'OK') !== 'OK') unchecked.push(`its measurement is ${JSON.stringify(cell.measurement)}`);
  if (wordsAllowed && controlHeld === false) fell('controlHeld false');
  else if (wordsAllowed && controlHeld === true && effect === undefined && control === undefined) return out;
  else if (!Number.isInteger(effect) || !Number.isInteger(control)) unchecked.push('it has no usable effect and control counts');
  else if (control === 0) fell('control 0');
  else if (control < 0 || effect < 0) {
    findings.push(['VG-ART-089', 'A negative call-site count', `effect is ${effect} and control is ${control}, and both count call sites`]);
  } else if ((verdict === 'PRESENT') !== (effect > 0)) {
    findings.push(['VG-ART-089', 'A verdict and its effect count disagree', `it is ${verdict} with an effect count of ${effect}`]);
  }
  return out;
}
