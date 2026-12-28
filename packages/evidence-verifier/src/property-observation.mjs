// `checks.propertyObservation` of a driver record: what the driver read about
// each property its policy requests.
//
// Every state in it is the driver's own reading of the build. Nothing here looks
// at the artefact, so PRESENT is quoted and never confirmed. What this file
// answers is narrower: does the block report a loss, does it say that something
// was not read, and does it agree with itself.
//
// ── WHICH STATES ARE AN ANSWER ──────────────────────────────────────────────
//
//   LOST                         gone: a finding, whatever the driver exited with
//   PRESENT                      a reading, when the control behind it held
//   ABSENT                       nothing in the source is what the property is
//                                about, so nothing was read. The driver writes a
//                                loss as LOST and never as this, and it writes
//                                this with no function and no control: with
//                                either, or without a word on them, it is a shape
//                                nobody here can read, and not checked
//   NOT_APPLICABLE               nothing was there to read either
//   NOT_OBSERVED, REINTRODUCED   not read. The driver counts the second with the
//                                first: rebuilt in another form is not held
//
// `satisfied` is true for PRESENT and for nothing else. Any other pair is two
// statements, and a contradiction.
//
// "Nothing was there to read" is no finding and not an unfinished check. It is
// no pass for the property either, and the command says so beside the state.
//
// `deferred[]` is what another component reads from another object, or what this
// command line cannot be asked because it generates no code. The driver finishes
// without it and exits 0, and this record says nothing about it. That is not an
// unfinished check either; a link of objects defers everything. It is printed on
// every run, because nothing else would tell a reader that nobody looked here.
//
// `sources`, `units` and `spans` are walked as well. A loss or an unread place
// that is only written further down is still in the record.

const COLUMN_OF = new Map([
  ['LOST', 'lost'],
  ['ABSENT', 'absent'],
  ['PRESENT', 'present'],
  ['NOT_APPLICABLE', 'notApplicable'],
  ['NOT_OBSERVED', 'notObserved'],
  ['REINTRODUCED', 'notObserved'],
]);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isCount = (v) => Number.isInteger(v) && v >= 0;
/** The words are the record's: quoted, so that a line break in one stays in it. */
const quoted = (v) => JSON.stringify(v) ?? 'nothing';

const isName = (v) => typeof v === 'string' && v !== '';

/** The two words for "nothing was there to read", in the shape the driver writes each of them. */
function nothingThere({ state, controlHeld, units }) {
  if (!Array.isArray(units)) return false;
  return state === 'ABSENT' ? controlHeld === null && units.length === 0 : state === 'NOT_APPLICABLE' && [null, true].includes(controlHeld);
}

/** True when that is the driver's word for a property, and no source says otherwise. */
const nothingToRead = (p) =>
  ['ABSENT', 'NOT_APPLICABLE'].includes(p?.state) && Array.isArray(p.sources) && p.sources.length > 0 && p.sources.every((s) => isObject(s) && nothingThere(s));

/** The places below one property, outermost first. `node` is `null` for one that cannot be read. */
function* placesBelow(node, where, levels = ['sources', 'units', 'spans']) {
  const [level, ...deeper] = levels;
  if (level === undefined || node[level] === undefined) return;
  if (!Array.isArray(node[level])) {
    yield { where: `${where}.${level}`, node: null };
    return;
  }
  for (const [i, child] of node[level].entries()) {
    const here = `${where}.${level}[${i}]`;
    yield { where: here, node: isObject(child) ? child : null };
    if (isObject(child)) yield* placesBelow(child, here, deeper);
  }
}

/** One entry of `properties[]`. */
function readProperty(property, index, sourcesAsked, { lost, unchecked, contradictions }) {
  const at = `propertyObservation.properties[${index}]`;
  const usable =
    isObject(property) && isName(property.id) && typeof property.satisfied === 'boolean' && COLUMN_OF.has(property.state);
  if (!usable) {
    unchecked.push(`${at} has no usable id, state and satisfied`);
    if (!isObject(property)) return;
  }
  const { state } = property;
  const name = `${at} ${quoted(property.id)}`;
  if (state === 'LOST') lost.push(`checks.propertyObservation reads ${quoted(property.id)} as LOST`);
  if (COLUMN_OF.get(state) === 'notObserved') unchecked.push(`${name} is ${state}: ${quoted(property.reason)}`);
  // Whatever else is missing: these two can be read, and only one can be true.
  if (typeof property.satisfied === 'boolean' && COLUMN_OF.has(state) && property.satisfied !== (state === 'PRESENT')) {
    contradictions.push(`checks.propertyObservation has ${quoted(property.id)} as ${state} and says satisfied=${property.satisfied}`);
  }

  // One line for the outermost place that was not read, not one for each line of
  // source under it.
  let unread = COLUMN_OF.get(state) === 'notObserved' ? at : null;
  for (const { where, node } of placesBelow(property, at)) {
    if (node?.state === 'ABSENT' && where.includes('.units')) unchecked.push(`${where} is ABSENT, which the driver says of a whole source only`);
    if (node?.state === 'LOST' && state !== 'LOST') lost.push(`${where} is LOST and the property says ${quoted(state)}`);
    if (unread !== null && where.startsWith(`${unread}.`)) continue;
    if (node === null || !COLUMN_OF.has(node.state)) unchecked.push(`${where} has no usable state`);
    else if (COLUMN_OF.get(node.state) === 'notObserved') {
      unread = where;
      unchecked.push(`${where} is ${node.state}: ${quoted(node.reason)}`);
    }
  }

  // The property's word is the word of the sources that share it.
  const sources = (Array.isArray(property.sources) ? property.sources : []).filter(isObject);
  if (!sources.some((s) => s.state === state)) unchecked.push(`${name} is ${quoted(state)} and no source of it is`);
  for (const source of sources) {
    const { controlHeld, path, units } = source;
    const here = `${name} is ${quoted(source.state)} in ${quoted(path)}`;
    if (['PRESENT', 'LOST'].includes(source.state)) {
      if (controlHeld !== true) unchecked.push(`${here}, where controlHeld is ${quoted(controlHeld)}`);
    } else if (['ABSENT', 'NOT_APPLICABLE'].includes(source.state) && !nothingThere(source)) {
      unchecked.push(`${here}, where controlHeld is ${quoted(controlHeld)} and units is ${quoted(units)}: not how the driver writes that nothing was there`);
    }
    // An empty list is a reader that answers for the whole file.
    if (source.state === 'PRESENT' && Array.isArray(units) && units.length > 0 && !units.some((u) => u?.state === 'PRESENT')) {
      unchecked.push(`${here}, and in none of the places listed there`);
    }
  }

  // The driver reads a property in every source of the command line.
  if (sourcesAsked === null) return;
  const read = new Set(sources.map((s) => s.path));
  for (const path of sourcesAsked.filter((p) => !read.has(p))) unchecked.push(`${name} has no answer for ${quoted(path)}, which the command line compiles`);
  const foreign = [...read].filter((p) => !sourcesAsked.includes(p));
  if (foreign.length > 0) contradictions.push(`checks.propertyObservation has ${quoted(property.id)} read in ${foreign.map(quoted).join(', ')}, and the command line has no such source`);
}

/** The counts of the block against its own two lists and the policy check beside it. */
function compareCounts(block, asked, { contradictions, unchecked }) {
  const { counts, deferred, properties } = block;
  const tally = { absent: 0, deferred: deferred.length, lost: 0, notApplicable: 0, notObserved: 0, owed: properties.length, present: 0 };
  // A state nobody knows is reported where it stands; the driver counts it here.
  for (const p of properties) tally[COLUMN_OF.get(p?.state) ?? 'notObserved'] += 1;
  if (isCount(asked)) tally.requested = asked;
  for (const [column, found] of Object.entries(tally)) {
    const said = counts?.[column];
    if (isCount(said) && said === found) continue;
    unchecked.push(`propertyObservation.counts.${column} is ${quoted(said)}, and the record beside it makes it ${found}`);
    if (isCount(said)) contradictions.push(`checks.propertyObservation.counts.${column} is ${said} and the record beside it makes it ${found}`);
  }
}

/**
 * What the policy asked for that is in neither list. Two entries of a policy may
 * name one property, and the driver answers them once, so names are compared and
 * not only numbers.
 */
function unaccounted(block, properties) {
  const answered = new Set([...block.properties, ...block.deferred].map((p) => p?.id));
  const entries = Array.isArray(properties?.entries) ? properties.entries : null;
  if (entries !== null && entries.length === properties.requested) {
    return entries.filter((e) => !answered.has(e?.id)).map((e) => quoted(e?.id));
  }
  const short = properties?.requested - (block.properties.length + block.deferred.length);
  return short > 0 ? [`${short} with no name in the record`] : [];
}

/**
 * Read the block.
 *
 * @param {Record<string, unknown>} record
 * @returns {{
 *   report: null | {attempted: unknown, complete: unknown, reason: unknown,
 *     properties: Array<{id: unknown, state: unknown, satisfied: unknown, reader: unknown, readAt: unknown, reason: unknown, nothingToRead: boolean}>,
 *     deferred: Array<{id: unknown, kind: unknown, readBy: unknown, reason: unknown}>},
 *   lost: string[], unchecked: string[], contradictions: string[],
 * }} `report` is `null` when the record has no such block.
 */
export function readPropertyObservation(record) {
  const out = { report: null, lost: [], unchecked: [], contradictions: [] };
  const block = record.checks?.propertyObservation;
  const asked = record.checks?.properties?.requested;
  if (block === undefined) {
    if (asked > 0) {
      out.unchecked.push(
        `the policy requests ${asked} propert${asked === 1 ? 'y' : 'ies'} and the record has no checks.propertyObservation: ` +
          'nothing in it says that anybody read them',
      );
    }
    return out;
  }
  if (!isObject(block)) {
    out.unchecked.push('/checks/propertyObservation is not an object');
    return out;
  }

  const list = (v) => (Array.isArray(v) ? v : []);
  out.report = {
    attempted: block.attempted ?? null,
    complete: block.complete ?? null,
    reason: block.reason ?? null,
    properties: list(block.properties).map((p) => ({
      id: p?.id ?? null,
      state: p?.state ?? null,
      satisfied: p?.satisfied ?? null,
      reader: p?.reader ?? null,
      readAt: p?.readAt ?? null,
      reason: p?.reason ?? null,
      nothingToRead: nothingToRead(p),
    })),
    deferred: list(block.deferred).map((d) => ({ id: d?.id ?? null, kind: d?.kind ?? null, readBy: d?.readBy ?? null, reason: d?.reason ?? null })),
  };

  if (block.attempted !== true) out.unchecked.push(`propertyObservation.attempted is ${quoted(block.attempted)}: ${quoted(block.reason)}`);
  if (!Array.isArray(block.properties) || !Array.isArray(block.deferred)) {
    out.unchecked.push('propertyObservation has no usable properties[] and deferred[]');
  } else {
    compareCounts(block, asked, out);
    if (block.attempted === true) {
      out.unchecked.push(...unaccounted(block, record.checks.properties).map((id) => `propertyObservation says nothing about a requested property: ${id}`));
    }
  }
  const sourcesAsked = Array.isArray(record.invocation?.sources) ? record.invocation.sources : null;
  if (sourcesAsked === null && list(block.properties).length > 0) out.unchecked.push('/invocation/sources is missing or unusable, so nothing says which files had to be read');
  for (const [i, p] of list(block.properties).entries()) readProperty(p, i, sourcesAsked, out);
  for (const [i, d] of list(block.deferred).entries()) {
    if (!isName(d?.id)) out.unchecked.push(`propertyObservation.deferred[${i}] names no property`);
  }
  return out;
}
