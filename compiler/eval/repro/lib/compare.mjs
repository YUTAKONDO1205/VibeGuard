// Comparing what a run measured with what `expected/` holds.
//
// Everything here is pure, so that the outcomes can be tested without a
// compiler. The one property that matters more than the rest: a part or an
// experiment that is not there never comes out as equal. `judge` starts from
// the parts an experiment is supposed to have, not from the ones that arrived.

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Every place where two JSON values differ, as `{ at, expected, observed }`. */
export function diff(expected, observed, at = '') {
  if (isObject(expected) && isObject(observed)) {
    return [...new Set([...Object.keys(expected), ...Object.keys(observed)])]
      .flatMap((k) => diff(expected[k], observed[k], at ? `${at} > ${k}` : k));
  }
  // `undefined` is what a key held by one side only looks like from here.
  return JSON.stringify(expected) === JSON.stringify(observed) ? [] : [{
    at,
    expected: expected === undefined ? '(absent)' : expected,
    observed: observed === undefined ? '(absent)' : observed,
  }];
}

/**
 * Judge one experiment.
 *
 *   parts      the part names the experiment defines
 *   observed   part name -> value, for the parts this run measured
 *   skipped    part name -> the reason it was not measured
 *   failed     a reason the experiment as a whole produced no record, or null
 *   expected   the parsed expected file, or null
 *   toolchain  differences between the recorded toolchain and this one
 *   controls   the controls of the experiment that did not hold in this run
 */
export function judge({ id, parts, observed, skipped, failed = null, expected, toolchain = [], controls = [] }) {
  const notProduced = parts.filter((p) => observed[p] === undefined && !skipped[p]);
  const compared = parts.filter((p) => observed[p] !== undefined);
  const differences = expected
    ? compared.flatMap((p) => diff(expected.parts?.[p], observed[p], p))
    : [];
  // A part that expected/ has and the experiment no longer defines is a
  // difference as well; otherwise deleting a projection would pass.
  for (const p of Object.keys(expected?.parts ?? {})) {
    if (!parts.includes(p)) differences.push({ at: p, expected: '(a recorded part)', observed: '(absent)' });
  }
  let status;
  if (failed || notProduced.length) status = 'NOT_PRODUCED';
  else if (!expected) status = Object.keys(skipped).length ? 'SKIPPED' : 'NOT_RECORDED';
  else if (toolchain.length) status = 'TOOLCHAIN_DIFFERS';
  else if (differences.length) status = 'DIFFERS';
  // The rows agree, and what was to show that they mean something did not.
  else if (controls.length) status = 'CONTROL_FAILED';
  else if (Object.keys(skipped).length) status = 'SKIPPED';
  else status = 'EQUAL';
  return { id, status, compared, skipped, notProduced, failed, controls, toolchain, differences };
}

const CODE = { EQUAL: 0, DIFFERS: 2, SKIPPED: 3, NOT_RECORDED: 3, TOOLCHAIN_DIFFERS: 3, CONTROL_FAILED: 3, NOT_PRODUCED: 5 };

/**
 * The exit code for a run of `selected` experiments: 5 before 2 before 3 before
 * 0. An experiment with no judgement counts as one that produced nothing.
 */
export function exitCodeFor(selected, judgements) {
  if (selected.length === 0) return 5;
  const codes = selected.map((id) => CODE[judgements.find((j) => j.id === id)?.status] ?? 5);
  return [5, 2, 3].find((c) => codes.includes(c)) ?? 0;
}
