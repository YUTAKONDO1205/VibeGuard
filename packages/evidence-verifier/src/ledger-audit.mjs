// The evidence-v1 ledger, audited without the producer's arithmetic.
//
// A v1 record says which properties it was supposed to look at and at which
// checkpoints, and every such (property, checkpoint) cell has to land in
// exactly one of four accounts: present, absent, unobserved, unresolved. A cell
// in none of them is a cell the record went quiet about, and quiet is the one
// thing a record must not be able to buy a clean verdict with.
//
// ── WRITTEN FROM THE RULES, NOT FROM THE OTHER READER ───────────────────────
//
// The toolchain side has its own implementation of these rules. Importing it is
// forbidden here, and copying it would be worse: two copies agree about a bug.
// The two walk the record in opposite directions on purpose. That one asks each
// planned cell "what did the record say about you?"; this one first files
// everything the record says, then takes the plan away from the pile and looks
// at both leftovers — cells planned and never filed, and filings nobody
// planned. What they share is `ledger-vectors.json`, and only that.
//
// ── WHOSE LIST OF ACCOUNTS ──────────────────────────────────────────────────
//
// Strongest first, by how little the record's author controls it: a declaration
// the caller names, then the `declares` block of the bundle's manifest, then
// the record's own. Never `properties.length`, which balances by construction.
// With only the record's own declaration, a producer that dropped a property
// from every place it was mentioned emits a record that balances; the result
// says which source was used so a reader can tell.
//
// ── IDS (shared with the toolchain side: one condition, one id) ─────────────
//
//   VG-ART-064  a planned cell is in none of the four accounts
//   VG-ART-065  the tally written in the record is not the recomputed one
//   VG-ART-066  a property is reported that nobody declared
//   VG-ART-067  the record's own declaration is not the one in force
//   VG-ART-068  a state is reported at a checkpoint not planned for it

export const LEDGER_SCHEMA_VERSION = 'evidence-v1';
export const DECLARATION_SCHEMA_VERSION = 'evidence-declaration-v1';

/** Which account each verdict files under. */
const ACCOUNT_OF = new Map([
  ['PRESENT', 'present'],
  ['ABSENT', 'absent'],
  ['UNOBSERVED', 'unobserved'],
]);
const COLUMNS = Object.freeze(['declared', 'present', 'absent', 'unobserved', 'unresolved']);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isName = (v) => typeof v === 'string' && v.length > 0;
const isNameList = (v) => Array.isArray(v) && v.length > 0 && v.every(isName);
const cellKey = (propertyId, checkpoint) => JSON.stringify([propertyId, checkpoint]);
const minus = (a, b) => [...a].filter((x) => !b.has(x)).sort();

class UnusableDeclaration extends Error {}

/**
 * A declaration as a plan: every checkpoint in order, and for each property the
 * checkpoints it is planned at. Anything that would make the denominator
 * uncountable is refused, so the ledger is "not checked" rather than balanced
 * over whatever was left.
 *
 * @param {unknown} value
 * @returns {{checkpoints: string[], plan: Map<string, Set<string>>}}
 */
function readPlan(value) {
  if (!isObject(value)) throw new UnusableDeclaration('it is not a JSON object');
  if (value.schemaVersion !== undefined && value.schemaVersion !== DECLARATION_SCHEMA_VERSION) {
    throw new UnusableDeclaration(
      `it says schemaVersion ${JSON.stringify(value.schemaVersion)}, not ${DECLARATION_SCHEMA_VERSION}`,
    );
  }
  const checkpoints = value.plannedCheckpoints;
  if (!isNameList(checkpoints)) {
    throw new UnusableDeclaration('plannedCheckpoints is not a non-empty list of names');
  }
  if (new Set(checkpoints).size !== checkpoints.length) {
    throw new UnusableDeclaration('plannedCheckpoints names a checkpoint twice');
  }
  if (!Array.isArray(value.properties) || value.properties.length === 0) {
    throw new UnusableDeclaration('it lists no properties, so it opens no accounts');
  }
  const plan = new Map();
  for (const [i, property] of value.properties.entries()) {
    const id = property?.propertyId;
    if (!isName(id)) throw new UnusableDeclaration(`properties[${i}] has no propertyId`);
    if (plan.has(id)) throw new UnusableDeclaration(`${id} is declared twice`);
    const own = property.plannedCheckpoints === undefined ? checkpoints : property.plannedCheckpoints;
    // `[]` is the quiet way to drop a property while still counting it as
    // declared: it is planned nowhere, so no cell of it can ever be missing.
    if (!isNameList(own)) {
      throw new UnusableDeclaration(`${id} is planned at no checkpoint, or at something that is not a name`);
    }
    const stray = own.filter((c) => !checkpoints.includes(c));
    if (stray.length > 0) {
      throw new UnusableDeclaration(`${id} plans ${JSON.stringify(stray)}, which plannedCheckpoints does not`);
    }
    plan.set(id, new Set(own));
  }
  return { checkpoints: [...checkpoints], plan };
}

const declarationInRecord = (record) => ({
  plannedCheckpoints: record.ledger?.plannedCheckpoints,
  properties: record.declaredProperties,
});

/** Everything the record says, filed by cell, before any plan is consulted. */
function fileRecord(record) {
  const carried = new Map();
  const filed = new Map();
  const unnamed = [];
  for (const [n, property] of (Array.isArray(record.properties) ? record.properties : []).entries()) {
    const id = property?.propertyId;
    if (!isName(id)) {
      unnamed.push(`properties[${n}].propertyId`);
      continue;
    }
    carried.set(id, (carried.get(id) ?? 0) + 1);
    for (const [i, state] of (Array.isArray(property.states) ? property.states : []).entries()) {
      if (!isName(state?.checkpoint)) {
        unnamed.push(`${id}.states[${i}].checkpoint`);
        continue;
      }
      const key = cellKey(id, state.checkpoint);
      if (!filed.has(key)) filed.set(key, { id, checkpoint: state.checkpoint, verdicts: [] });
      filed.get(key).verdicts.push(state.verdict);
    }
  }
  // An entry that names a property and no checkpoint settles nothing. Letting
  // one line cover a whole property would make `unresolved[]` a place to put
  // everything a run skipped.
  const suspense = new Set();
  const entries = [];
  for (const entry of unresolvedList(record)) {
    const at = typeof entry?.checkpoint === 'string' ? [entry.checkpoint] : entry?.checkpoints;
    const keys = (Array.isArray(at) ? at : []).map((checkpoint) => cellKey(entry.propertyId, checkpoint));
    for (const key of keys) suspense.add(key);
    entries.push(keys);
  }
  return { carried, filed, suspense, entries, unnamed };
}

/**
 * What the record says it could not decide. Anything other than a list is one
 * entry that cannot be read, and not an empty list.
 *
 * @param {Record<string, unknown>} record
 * @returns {unknown[]}
 */
export function unresolvedList(record) {
  const said = record.unresolved ?? [];
  return Array.isArray(said) ? said : [said];
}

/** The account one planned cell lands in, or why it lands in none. */
function settle(id, checkpoint, { carried, filed, suspense }) {
  if ((carried.get(id) ?? 0) > 1) return { why: 'the record carries this property more than once' };
  const key = cellKey(id, checkpoint);
  const verdicts = filed.get(key)?.verdicts ?? [];
  if (verdicts.length > 1) return { why: `${verdicts.length} states claim this checkpoint` };
  if (verdicts.length === 0) {
    return suspense.has(key)
      ? { account: 'unresolved' }
      : { why: 'no state is recorded here and no unresolved[] entry names it' };
  }
  const account = ACCOUNT_OF.get(verdicts[0]);
  return account ? { account } : { why: `the verdict is ${JSON.stringify(verdicts[0] ?? null)}` };
}

/** Compare the tally the record carries with the recomputed rows. */
function compareTally(written, rows) {
  const problems = [];
  let leftOut = false;
  const waiting = new Map(rows.map((r) => [r.checkpoint, r]));
  const seen = new Set();
  for (const entry of written) {
    const checkpoint = entry?.checkpoint;
    if (!isName(checkpoint)) {
      problems.push('an entry names no checkpoint');
    } else if (seen.has(checkpoint)) {
      problems.push(`${checkpoint} has two entries`);
    } else if (!waiting.has(checkpoint)) {
      problems.push(`${checkpoint} has an entry and is not planned`);
    } else {
      for (const column of COLUMNS) {
        const said = entry[column];
        // A count that is not there is a count nobody compared. Skipping it in
        // silence would make an entry with no numbers in it pass.
        if (said === undefined) leftOut = true;
        else if (said !== waiting.get(checkpoint)[column]) {
          problems.push(
            `${checkpoint}: ${column} is written as ${JSON.stringify(said)} and recomputes to ` +
              `${waiting.get(checkpoint)[column]}`,
          );
        }
      }
      waiting.delete(checkpoint);
    }
    if (isName(checkpoint)) seen.add(checkpoint);
  }
  for (const checkpoint of waiting.keys()) problems.push(`${checkpoint} is planned and has no entry`);
  return { problems, leftOut };
}

/**
 * Audit one evidence-v1 record.
 *
 * @param {Record<string, unknown>} record
 * @param {{declared?: unknown, manifest?: Record<string, unknown>|null}} [opts]
 * @returns {{
 *   source: 'external'|'manifest'|'record'|null, why: string|null,
 *   rows: object[], suspense: string[],
 *   findings: Array<{id: string, severity: string, title: string, detail: string}>,
 *   checked: string[], unchecked: string[],
 * }} `unchecked` is what stops an un-audited ledger from reading as a clean one.
 *   `suspense` is the cells nobody decided: those the record says so about, over
 *   which the books may balance, and those it leaves out, over which they do not.
 *   Neither is a clean answer, whatever threshold the findings are held to.
 */
export function auditLedger(record, opts = {}) {
  const [source, value] =
    // Only `undefined` is "none was given". A declaration that reads as null
    // was given, and cannot be used.
    opts.declared !== undefined
      ? ['external', opts.declared]
      : opts.manifest?.declares !== undefined
        ? ['manifest', opts.manifest.declares]
        : ['record', declarationInRecord(record)];

  let inForce;
  try {
    inForce = readPlan(value);
  } catch (e) {
    if (!(e instanceof UnusableDeclaration)) throw e;
    return {
      source: null,
      why: `the ${source} declaration cannot be used: ${e.message}`,
      rows: [],
      suspense: [],
      findings: [],
      checked: [],
      unchecked: ['ledger'],
    };
  }

  const findings = [];
  const checked = [];
  const file = fileRecord(record);
  const unchecked = [...file.unnamed];
  const report = (id, severity, title, detail) => findings.push({ id, severity, title, detail });

  // ── Planned cells ──────────────────────────────────────────────────────────
  const rows = [];
  const suspense = [];
  const landed = new Map();
  let balanced = true;
  for (const checkpoint of inForce.checkpoints) {
    const row = { checkpoint, declared: 0, present: 0, absent: 0, unobserved: 0, unresolved: 0 };
    const lost = [];
    for (const [id, planned] of inForce.plan) {
      if (!planned.has(checkpoint)) continue;
      row.declared += 1;
      const { account, why } = settle(id, checkpoint, file);
      if (account === undefined) {
        lost.push(`${id} (${why})`);
        // Leaving a reading out must not do better than saying there was none.
        suspense.push(`${id} at ${checkpoint} (in no account)`);
      }
      else row[account] += 1;
      landed.set(cellKey(id, checkpoint), account);
      if (account === 'unresolved') suspense.push(`${id} at ${checkpoint} (unresolved)`);
    }
    rows.push(row);
    if (lost.length > 0) {
      balanced = false;
      report(
        'VG-ART-064',
        'high',
        'The ledger does not balance at a planned checkpoint',
        `${checkpoint}: the ${source} declaration opens ${row.declared} account(s) and ${lost.length} of ` +
          `them are in none of present, absent, unobserved or unresolved: ${lost.join('; ')}. The record ` +
          'neither reports a reading there nor says that none was taken.',
      );
    }
  }
  if (balanced) checked.push('ledger');

  // An entry that settled nothing still says that something was not decided:
  // one that names no cell, a cell nobody planned, or a cell the record also
  // reports a reading for. Beside UNOBSERVED an entry is the reason for it.
  for (const [i, keys] of file.entries.entries()) {
    if (keys.length > 0 && keys.every((key) => ['unresolved', 'unobserved'].includes(landed.get(key)))) continue;
    suspense.push(`unresolved[${i}] (it settles no planned cell, or one that also has a reading)`);
  }

  // ── The record's own tally ─────────────────────────────────────────────────
  const written = isObject(record.ledger) ? record.ledger.entries : undefined;
  if (!Array.isArray(written)) {
    unchecked.push('ledger.entries');
  } else {
    const { problems, leftOut } = compareTally(written, rows);
    if (problems.length > 0) {
      report(
        'VG-ART-065',
        'high',
        "The record's own ledger disagrees with the recomputed one",
        `${problems.join('; ')}. The verdict rests on the recomputation; the record's summary and its ` +
          'detail were not produced by the same arithmetic.',
      );
    }
    if (leftOut) unchecked.push('ledger.entries');
    else if (problems.length === 0) checked.push('ledger.entries');
  }

  // ── Filed and never planned ────────────────────────────────────────────────
  const undeclared = minus(file.carried.keys(), inForce.plan);
  if (undeclared.length > 0) {
    report(
      'VG-ART-066',
      'medium',
      'The record reports a property the declaration does not open an account for',
      `${undeclared.join(', ')}: in properties[] and not in the ${source} declaration, so no column of ` +
        'the ledger counts what is said about it.',
    );
  }
  const offPlan = [...file.filed.values()].filter(
    ({ id, checkpoint }) =>
      file.carried.get(id) === 1 && inForce.plan.has(id) && !inForce.plan.get(id).has(checkpoint),
  );
  if (offPlan.length > 0) {
    report(
      'VG-ART-068',
      'medium',
      'The record carries a state at a checkpoint the declaration does not plan for it',
      `${offPlan.map((o) => `${o.id} at ${o.checkpoint}`).join('; ')}: the ${source} declaration plans none ` +
        'of these, so the books balance because the row is gone and not because it was accounted for.',
    );
  }

  // ── Two declarations ───────────────────────────────────────────────────────
  // Only when the one in force came from outside. Comparing the record's
  // declaration with itself would report an agreement that means nothing.
  if (source !== 'record') {
    let own = null;
    try {
      own = readPlan(declarationInRecord(record));
    } catch (e) {
      if (!(e instanceof UnusableDeclaration)) throw e;
    }
    if (own === null) {
      unchecked.push('ledger.declaration');
    } else {
      const planned = new Set(inForce.checkpoints);
      const ownPlanned = new Set(own.checkpoints);
      const problems = [
        ['the record does not declare', minus(inForce.plan.keys(), own.plan)],
        ['only the record declares', minus(own.plan.keys(), inForce.plan)],
        ['the record does not plan', minus(planned, ownPlanned)],
        ['only the record plans', minus(ownPlanned, planned)],
      ]
        .filter(([, names]) => names.length > 0)
        .map(([what, names]) => `${what} ${names.join(', ')}`);
      if (problems.length > 0) {
        report(
          'VG-ART-067',
          'high',
          "The declaration in force and the record's own declaration disagree",
          `${problems.join('; ')}. The ledger was balanced against the ${source} declaration; the record ` +
            'was written against a different list of accounts.',
        );
      } else {
        checked.push('ledger.declaration');
      }
    }
  }

  return { source, why: null, rows, suspense, findings, checked, unchecked };
}
