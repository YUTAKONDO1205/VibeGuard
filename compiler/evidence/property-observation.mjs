// `checks.propertyObservation` of a driver record: what the driver read about
// each property the policy requests (compiler/driver writes it, and only for a
// policy that requests one).
//
// Every state in the block is the driver's own reading. Nothing here looks at the
// artefact, so PRESENT is repeated as the driver's word and never as a result of
// this verifier. Three questions are answered: does the block report a loss, does
// it leave something unread, and does it agree with itself.
//
//   LOST              gone. VG-ART-097 at every level, whatever the driver exited
//                     with and whether or not it went on to build.
//   ABSENT            for a source with no units and no control: it holds no
//                     statement the reader recognises, so nothing was read, and
//                     that is neither a loss nor a pass. The driver writes a loss
//                     as LOST, so ABSENT with anything behind it is not a shape it
//                     writes, and is not checked.
//   NOT_APPLICABLE    nothing to ask about here (a source outside scope.files, an
//                     assembly source). Neither, too.
//   PRESENT           a reading, if every source it rests on had a control that
//                     held. The one state `satisfied: true` may stand beside, and
//                     it has to: anything else contradicts itself.
//   NOT_OBSERVED,     not read. The driver counts the second with the first:
//   REINTRODUCED      rebuilt in another form is not held.
//
// `deferred[]` is what another component reads: an artefact, a link, a running
// process. The driver finishes without it and exits 0, so it moves no answer here
// either. It is printed on every run, because this record says nothing about it.
//
// `controlHeld: null` says that no control was run, and is right where nothing
// was measured. `false` says one was run and fell, and then no word beside it
// counts (interfaces.md section 3.1).

const COLUMN = Object.freeze({
  ABSENT: 'absent',
  LOST: 'lost',
  NOT_APPLICABLE: 'notApplicable',
  NOT_OBSERVED: 'notObserved',
  PRESENT: 'present',
  REINTRODUCED: 'notObserved',
});

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isCount = (v) => Number.isInteger(v) && v >= 0;
const isState = (v) => typeof v === 'string' && Object.hasOwn(COLUMN, v);
const list = (v) => (Array.isArray(v) ? v : []);
/** The record's own words, quoted: a line break in one must not write a line of a report. */
const q = (v) => JSON.stringify(v) ?? 'nothing';

/** Every source, unit and span of a property. A list or an entry that cannot be read has `node: null`. */
function* below(node, where, [level, ...deeper] = ['sources', 'units', 'spans']) {
  if (level === undefined || (node[level] === undefined && level !== 'sources')) return;
  if (!Array.isArray(node[level])) {
    yield { where: `${where}.${level}`, node: null };
    return;
  }
  for (const [i, child] of node[level].entries()) {
    const here = `${where}.${level}[${i}]`;
    yield { where: here, node: isObject(child) && isState(child.state) ? child : null };
    if (isObject(child)) yield* below(child, here, deeper);
  }
}

/** The one ABSENT the driver writes: a source it found nothing in to read. */
const nothingInIt = (s) => s?.state === 'ABSENT' && s.controlHeld === null && Array.isArray(s.units) && s.units.length === 0;

/** Neither a loss nor a pass, and the line about `p` has to say so. */
const nothingRead = (p) => ['ABSENT', 'NOT_APPLICABLE'].includes(p?.state)
  && list(p.sources).every((s) => s?.state === 'NOT_APPLICABLE' || nothingInIt(s));

function readProperty(p, where, commandLine, { lost, unchecked, contradictions }) {
  if (!isObject(p) || typeof p.id !== 'string' || p.id === '' || !isState(p.state) || typeof p.satisfied !== 'boolean') {
    unchecked.push(`${where} has no usable id, state and satisfied`);
  }
  if (!isObject(p)) return;
  const sources = list(p.sources).filter(isObject);
  const parts = [...below(p, where)];

  const gone = parts.filter(({ node }) => node?.state === 'LOST');
  if (p.state === 'LOST') lost.push(`the driver read ${q(p.id)} as LOST: ${q(p.reason)}`);
  else if (gone.length > 0) {
    lost.push(`the driver has ${q(p.id)} as ${q(p.state)}, and read LOST at ${gone.map((x) => x.where.slice(where.length + 1)).join(', ')}`);
  }
  if (isState(p.state) && typeof p.satisfied === 'boolean' && p.satisfied !== (p.state === 'PRESENT')) {
    contradictions.push(`checks.propertyObservation has ${q(p.id)} as ${q(p.state)} with satisfied: ${p.satisfied}`);
  }

  // The outermost unread place only, not a line for each statement under it.
  let unread = null;
  for (const { where: at, node } of [{ where, node: isState(p.state) ? p : {} }, ...parts]) {
    if (unread !== null && at.startsWith(`${unread}.`)) continue;
    if (node === null) unchecked.push(`${at} has no usable state`);
    else if (COLUMN[node.state] === 'notObserved') {
      unread = at;
      unchecked.push(`${at} is ${node.state}, so nobody read it: ${q(node.reason)}`);
    } else if (node.state === 'ABSENT' && at !== where && !(sources.includes(node) && nothingInIt(node))) {
      unread = at;
      unchecked.push(`${at} is ABSENT with something behind it, which is not how the driver says that nothing was there to read: ${q(node.reason)}`);
    }
  }
  if (isState(p.state) && !sources.some((s) => s.state === p.state)) unchecked.push(`${where} is ${p.state} and none of its sources is`);
  // The driver writes one entry for each source it was given, so a source with
  // none is one nobody read, and an entry for another file is about another run.
  for (const path of commandLine ?? []) {
    if (!sources.some((s) => s.path === path)) unchecked.push(`${where} ${q(p.id)} has no reading of ${q(path)}, which is on the command line`);
  }
  for (const s of sources) {
    if (commandLine !== null && !commandLine.includes(s.path)) {
      contradictions.push(`checks.propertyObservation has a reading of ${q(p.id)} in ${q(s.path)}, which is not on the recorded command line`);
    }
    // PRESENT with no units is the reader that does not work by function.
    if (s.state === 'PRESENT' && list(s.units).length > 0 && !s.units.some((u) => u?.state === 'PRESENT')) {
      unchecked.push(`${where} ${q(p.id)} is PRESENT in ${q(s.path)} and in none of the units listed there`);
    }
    const measured = s.state === 'PRESENT' || s.state === 'LOST';
    if (s.controlHeld === false || (measured && s.controlHeld !== true)) {
      unchecked.push(`${where} ${q(p.id)} is ${s.state} in ${q(s.path)}, where controlHeld is ${q(s.controlHeld)}`);
    }
  }
}

/** `counts` against the lists it counts. The driver derives both in one place. */
function compareCounts(block, requested, { contradictions, unchecked }) {
  const tally = { absent: 0, deferred: block.deferred.length, lost: 0, notApplicable: 0, notObserved: 0, owed: block.properties.length, present: 0 };
  // The driver counts a state it has no column for as not observed.
  for (const p of block.properties) tally[isState(p?.state) ? COLUMN[p.state] : 'notObserved'] += 1;
  if (isCount(requested)) tally.requested = requested;
  for (const [column, n] of Object.entries(tally)) {
    const said = isObject(block.counts) ? block.counts[column] : undefined;
    if (!isCount(said)) unchecked.push(`checks.propertyObservation.counts.${column} is missing or has an unusable value`);
    else if (said !== n) contradictions.push(`checks.propertyObservation.counts.${column} is ${said} and the record makes it ${n}`);
  }
}

/** Requested ids that are in neither list. Two entries for one id are one property. */
function silentOn(block, properties) {
  const answered = new Set([...block.properties, ...block.deferred].map((x) => x?.id));
  const entries = list(properties?.entries);
  if (entries.length === properties?.requested) return entries.filter((e) => !answered.has(e?.id)).map((e) => q(e?.id));
  // No usable list of ids beside the number, so only the number can be compared.
  const short = (properties?.requested ?? 0) - block.properties.length - block.deferred.length;
  return short > 0 ? [`${short} of them, which the record does not name`] : [];
}

/**
 * @param {object} record a driver record, of a version driver-record.mjs reads
 * @returns {{report: object|null, lost: string[], unchecked: string[], contradictions: string[]}}
 *   `report` is what the block says, for printing; null when there is no block.
 *   `complete` is not judged here: driver-record.mjs reads every field of that name.
 */
export function readPropertyObservation(record) {
  const out = { report: null, lost: [], unchecked: [], contradictions: [] };
  const checks = isObject(record.checks) ? record.checks : {};
  const requested = checks.properties?.requested;
  if (!Object.hasOwn(checks, 'propertyObservation')) {
    if (requested > 0) {
      out.unchecked.push(`the policy requests ${requested} propert${requested === 1 ? 'y' : 'ies'} and the record has no `
        + 'checks.propertyObservation: nothing in it says that anybody read them');
    }
    return out;
  }
  const block = checks.propertyObservation;
  if (!isObject(block)) {
    out.unchecked.push('checks.propertyObservation is not an object');
    return out;
  }

  const word = (o, keys) => Object.fromEntries(keys.map((k) => [k, (isObject(o) ? o[k] : undefined) ?? null]));
  out.report = {
    ...word(block, ['attempted', 'reason']),
    properties: list(block.properties).map((p) => ({
      ...word(p, ['id', 'state', 'satisfied', 'reader', 'readAt', 'reason']), nothingRead: nothingRead(p),
    })),
    deferred: list(block.deferred).map((d) => ({
      ...word(d, ['id', 'kind', 'reason']), readBy: list(d?.readBy).map((r) => word(r, ['checkpoint', 'component', 'extractor', 'path'])),
    })),
  };
  if (block.attempted !== true) out.unchecked.push(`checks.propertyObservation.attempted is ${q(block.attempted)}: ${q(block.reason)}`);
  const commandLine = Array.isArray(record.invocation?.sources) ? record.invocation.sources : null;
  if (commandLine === null && list(block.properties).length > 0) {
    out.unchecked.push('invocation.sources is not a list, so nothing says which files these readings had to cover');
  }
  list(block.properties).forEach((p, i) => readProperty(p, `checks.propertyObservation.properties[${i}]`, commandLine, out));
  list(block.deferred).forEach((d, i) => {
    if (typeof d?.id !== 'string' || d.id === '') out.unchecked.push(`checks.propertyObservation.deferred[${i}] has no usable id`);
  });
  if (!Array.isArray(block.properties) || !Array.isArray(block.deferred)) {
    out.unchecked.push('checks.propertyObservation has no usable properties[] and deferred[]');
    return out;
  }
  compareCounts(block, requested, out);
  if (block.attempted === true) {
    out.unchecked.push(...silentOn(block, checks.properties).map((id) => `checks.propertyObservation says nothing about a requested property: ${id}`));
  }
  return out;
}
