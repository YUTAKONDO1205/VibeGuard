#!/usr/bin/env node
// derive-fallback-table — turn a measured security-configuration envelope into a
// lookup table that answers one question and refuses to answer any other:
//
//   "Property P was LOST at configuration C. Is there a weaker configuration C'
//    where P was actually measured to survive?"
//
//   node tools/derive-fallback-table.mjs --envelope <path> --out <path>
//
// WHAT THIS IS NOT
//
// It is not a model of the optimiser. Nothing here predicts. Every answer is a
// citation of a cell that was compiled, linked and observed, or it is one of the
// two words that say we have no such citation. The three-word resolution
// vocabulary is load-bearing and must not be collapsed:
//
//   fallback        a C' exists whose cells are all PRESENT under a held control,
//                   and for a wipe, PRESENT in the machine code as well
//   no-safe-target  every candidate C' was measured, and every one of them LOST
//   not-observed    some candidate is missing, broken or unsupported, and no
//                   candidate held. We do not know. Saying "no-safe-target" here
//                   would upgrade an absence of measurement into a measurement.
//
// FOUR THINGS THAT LOOK LIKE DETAILS AND ARE NOT
//
// 1. The envelope's identity is (subject, propertyId, config), and all three are
//    needed. One property can be carried by more than one program —
//    `authz.failclosed` is carried by both `authz-folded` and `authz-live` — and
//    without the subject two different programs are merged, and then a fallback is
//    chosen because *the other* program survived there. One program can carry more
//    than one property, and without the propertyId a guard that is PRESENT at a
//    level answers for a wipe that nobody measured there.
//
// 2. Even that identity collides, because the envelope carries positive
//    controls for the observer's two silent-failure modes (plugin absent,
//    observer unregistered) at the same coordinates as a real measurement. They
//    are statements about the instrument, not about the property. Cells whose
//    cellId contains `ctl=` are removed from the search population, counted in
//    `counts.controlCells`, and listed one by one in `anomalies` — excluded, but
//    never silently.
//
// 3. Aggregation across subjects is conservative on purpose. At run time the
//    driver knows a property, not a subject: the user's program is not in the
//    envelope. So a row is looked up by (propertyId, config) but is only allowed
//    to say `fallback` when EVERY subject carrying that property held at C'.
//    "One of them held" is exactly the mistake in (1) wearing a different hat.
//    A property whose second subject was only ever measured on one target will
//    therefore report `not-observed` on the other targets. That is the correct
//    answer, not a gap to be papered over.
//
// 4. A wipe the IR still has is not a wipe the program has. The IR observer's
//    last checkpoint is the end of the IR optimiser, and the backend deletes a
//    dead memset after it: at -O1 on the host target the envelope's own erasure
//    cell reads PRESENT and the object code of the same fixture holds no wipe.
//    So a cell measured by `ir.wipe-effect` counts as held only when its
//    `machine` reading is PRESENT too, and a machine reading of LOST is a loss
//    with a row of its own whatever the IR said and whichever extractor the cell
//    names. A cell with no machine reading is `not-observed`. The rule is the
//    default and not a case: only the extractors in `IR_SETTLED_EXTRACTORS` need
//    no second reading, and a cell that names any other, or none, is held to it.
//
//    The driver's own fallback step can answer "not read" when its two readings
//    disagree. A table recommends a level for programs nobody has measured, so it
//    takes the stricter reading: both have to hold, and either one can lose.
//
// EXIT CODES
//   0  a table was written
//   1  the command line is wrong
//   2  an invariant failed: a LOST cell exists that no row accounts for. No
//      table is written, because a table that quietly drops a loss is worse
//      than none
//   3  nothing to reason from: the envelope could not be read, or a cell in it
//      could not, or not one cell carries `measurement === "OK"`. A cell filed
//      under a misspelt axis or property id is a measurement that is missing from
//      where it belongs, and what is missing may be a loss at the very level the
//      table would send somebody to
//
// There is no path that finishes quietly with rc=0 and no summary. The last
// thing written to stderr on success is always the counting line.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';

import {
  IR_SETTLED_EXTRACTORS, WIPE_EXTRACTOR, machineHeld, machineLost, needsMachineReading,
} from '../../envelope/fragility.mjs';
import { isEntryPoint } from '../../evidence/entry.mjs';

// Which cells need the second reading is one rule, and the fragility score of
// the same envelope reads it from the same place.
export { IR_SETTLED_EXTRACTORS, WIPE_EXTRACTOR, machineLost, needsMachineReading };

export const EXIT_OK = 0;
export const EXIT_USAGE = 1;
export const EXIT_INVARIANT = 2;
export const EXIT_INCOMPLETE = 3;

export const TABLE_SCHEMA_VERSION = 'vibeguard.fallback-table/1';
// '2': a wipe needs a machine-code reading as well. The same envelope gives a
// different table under '1', so the number has to move.
export const GENERATOR_VERSION = '2';

/** Weakest first. "Weakening" the opt axis means moving towards index 0. */
export const OPT_ORDER = Object.freeze(['-O0', '-O1', '-O2', '-O3']);

/** Emitted in this order everywhere, so two runs produce identical bytes. */
const CONFIG_KEYS = Object.freeze(['cc', 'freestanding', 'lto', 'ndebug', 'opt', 'target']);

/**
 * Axes a candidate may vary. Anything else would be a different program.
 *
 * `lto` is NOT one of them, and the reason is in the sweep rather than in the
 * driver. `compiler/llvm-pass/scripts/observe-config.sh` maps `full-prelink`
 * and `full-backend` onto the *same* compiler invocation — both add `-flto` —
 * and separates them by `STAGE`, i.e. by where the observer looks. The same
 * holds for the two `thin-*` values. So the envelope's `lto` label is a build
 * flag fused with an observation stage, not a build axis on its own, and
 * "weakening" it would compare a build against a measurement position. On top
 * of that, link-time optimisation is a whole-programme link decision while
 * this fallback recompiles one translation unit, so a row telling the driver
 * to drop LTO would not be a thing the driver could do.
 */
const VARIABLE_AXES = Object.freeze(['opt']);
const FIXED_AXES = Object.freeze(['cc', 'target', 'ndebug', 'freestanding', 'lto']);

/**
 * The profiles compiler/schema/policy.schema.json's `fallback.profile` enum can
 * express today. A row may legitimately point at a configuration outside this
 * set; when it does we say so in `anomalies` rather than hiding the row, because
 * the measurement is real even when the driver cannot yet act on it.
 */
const DRIVER_EXPRESSIBLE_PROFILES = Object.freeze(['-O0', '-O1']);

// ── shapes ──────────────────────────────────────────────────────────────────

/** A config object with exactly CONFIG_KEYS, in CONFIG_KEYS order. */
export function canonConfig(config) {
  const out = {};
  for (const k of CONFIG_KEYS) out[k] = config?.[k] ?? null;
  return out;
}

/** Stable identity string for a config. Used for keys and for sorting. */
export function configKey(config) {
  return JSON.stringify(canonConfig(config));
}

/** A cell is a positive control iff its id carries the `ctl=` discriminator. */
export function isControlCell(cell) {
  return String(cell?.cellId ?? '').includes('ctl=');
}

/** Was it measured to be missing from the IR, by an observer that worked? */
function irLost(cell) {
  return cell.state === 'LOST' && cell.measurement === 'OK';
}

function measuredKey(subject, propertyId, config) {
  return [subject, propertyId, configKey(config)].join('\u0000');
}

/** Count cells by one field, key order sorted so two runs agree byte for byte. */
function tallyBy(cells, field) {
  const seen = new Map();
  for (const c of cells) {
    const k = String(c?.[field] ?? 'null');
    seen.set(k, (seen.get(k) ?? 0) + 1);
  }
  const out = {};
  for (const k of [...seen.keys()].sort()) out[k] = seen.get(k);
  return out;
}

// ── candidate generation ────────────────────────────────────────────────────

/**
 * Every configuration reachable from `from` by weakening only, strongest first.
 *
 * Preference order, in the order it is applied:
 *   1. highest-opt-first — give up as little optimisation as possible
 *   2. lexicographic-config — a tie-break that never fires with one axis, kept
 *      so the order is total rather than accidentally total
 *
 * `from` itself is never a candidate. An `opt` this ladder does not know
 * (`-Os`, `-Oz`, `-Og`) yields no candidates and is reported separately by the
 * caller: not knowing what is weaker than `-Os` is a gap in the ladder, not a
 * finding that nothing weaker holds.
 */
export function candidatesFor(from) {
  const base = canonConfig(from);
  const fromOpt = OPT_ORDER.indexOf(base.opt);
  if (fromOpt < 0) return [];

  const out = [];
  for (let i = fromOpt - 1; i >= 0; i -= 1) {
    out.push(canonConfig({ ...base, opt: OPT_ORDER[i] }));
  }
  // (2) only orders what (1) left tied; with one axis it is a no-op, and it is
  // here so that adding a second variable axis cannot make the output flap.
  return out;
}

/** Is this `opt` a rung of the ladder at all? */
export function knownOptLevel(opt) {
  return OPT_ORDER.includes(opt);
}

// ── verdict on a single (subject, candidate) cell ───────────────────────────

/**
 * Does this cell count as evidence that the property survives here?
 * Returns `{ held: true }` or `{ held: false, why, note? }`.
 *
 * The `why` vocabulary keeps four distinguishable failures distinguishable:
 * the property was measured to be lost; the property was measured to be absent
 * (a different fact — it was never there to lose); the instrument failed; the
 * cell was never run at all.
 *
 * The machine-code loss is asked first, because it answers the question on its
 * own: it comes from a separate build, so neither the IR state nor a broken IR
 * observer takes it back.
 */
export function verdictFor(cell) {
  if (!cell) return { held: false, why: 'absent-from-envelope' };
  if (machineLost(cell)) {
    return {
      held: false,
      why: 'measured-lost',
      ...(irLost(cell) ? {} : { note: `the machine code has lost the wipe; the IR reading was ${JSON.stringify(cell.state)}` }),
    };
  }

  const m = cell.measurement;
  if (m === 'BROKEN_MEASUREMENT') return { held: false, why: 'broken-measurement' };
  if (m === 'UNSUPPORTED') return { held: false, why: 'unsupported' };
  if (m !== 'OK') {
    return {
      held: false,
      why: 'broken-measurement',
      note: `unknown measurement word ${JSON.stringify(m)} treated as a broken instrument`,
    };
  }

  switch (cell.state) {
    case 'PRESENT':
      if (cell.controlHeld === true) return needsMachineReading(cell) ? machineVerdict(cell) : { held: true };
      // A PRESENT with no held control is an observation we cannot underwrite:
      // the same rc=0 is produced by an observer that ran and by one that never
      // registered. It is not evidence, and it is not a loss either.
      return {
        held: false,
        why: 'not-observed',
        note: `PRESENT with controlHeld=${JSON.stringify(cell.controlHeld)} is not underwritten by a control`,
      };
    case 'LOST':
      return { held: false, why: 'measured-lost' };
    case 'ABSENT':
      return { held: false, why: 'measured-absent' };
    case 'NOT_OBSERVED':
      return { held: false, why: 'not-observed' };
    default:
      return {
        held: false,
        why: 'not-observed',
        note: `unknown state word ${JSON.stringify(cell.state)} treated as not observed`,
      };
  }
}

/**
 * The second half of a wipe's verdict, once the IR has said PRESENT. A loss
 * never reaches here: `verdictFor` has already returned it.
 */
function machineVerdict(cell) {
  if (machineHeld(cell)) return { held: true };
  const { machine } = cell;
  return {
    held: false,
    why: 'not-observed',
    note: machine === undefined || machine === null
      ? 'PRESENT in the IR with no machine-code reading; the backend can still delete a wipe the IR kept'
      : `PRESENT in the IR with a machine-code reading of ${JSON.stringify(machine.state ?? null)} and `
        + `controlHeld=${JSON.stringify(machine.controlHeld ?? null)}, which does not confirm it`,
  };
}

/**
 * The verdict on every cell measured at one (subject, propertyId, config). Held only when
 * all of them held, lost when any of them was measured to be: two readings of
 * one build that disagree do not make it a level to send anybody to.
 */
export function verdictForAll(cells) {
  if (cells.length === 0) return verdictFor(null);
  const verdicts = cells.map(verdictFor);
  return verdicts.find((v) => v.why === 'measured-lost') ?? verdicts.find((v) => !v.held) ?? { held: true };
}

const NAME = /^[\w.+=-]+$/;
const WORD = /^[A-Z][A-Z_]*$/;
/** What the envelope's own producers write under `machine`. */
const MACHINE_KEYS = Object.freeze(['controlHeld', 'method', 'reason', 'state']);

/**
 * What is wrong with one cell's identity, or an empty list. These are the fields
 * a table is keyed by and quotes, so a name is letters, digits and `. _ + = -`:
 * no space or look-alike letter that would make a second key of the first one,
 * and no separator, without which no absolute path can be written
 * (interfaces.md section 5).
 */
function cellProblems(cell) {
  if (cell === null || typeof cell !== 'object') return ['is not an object'];
  const named = (v) => typeof v === 'string' && NAME.test(v);
  const out = [];
  for (const k of ['cellId', 'subject', 'propertyId']) if (!named(cell[k])) out.push(`${k} is not a plain name`);
  const config = cell.config ?? {};
  for (const k of CONFIG_KEYS) {
    if (k === 'freestanding' || k === 'ndebug') {
      if (typeof config[k] !== 'boolean') out.push(`config.${k} is not true or false`);
    } else if (!named(config[k])) {
      out.push(`config.${k} is not a plain name`);
    }
  }
  const others = Object.keys(config).filter((k) => !CONFIG_KEYS.includes(k)).length;
  if (others > 0) out.push(`config has ${others} key(s) that are no axis of the table`);
  // A reading that cannot be read may be the loss, so it is not the same as none.
  const machine = cell.machine ?? null;
  const isObject = typeof machine === 'object' && !Array.isArray(machine);
  if (!isObject) out.push('machine is not an object or null');
  const reading = isObject && machine !== null ? machine : null;
  const unknown = Object.keys(reading ?? {}).filter((k) => !MACHINE_KEYS.includes(k)).length;
  if (unknown > 0) out.push(`machine has ${unknown} key(s) other than ${MACHINE_KEYS.join(', ')}`);
  for (const [k, v] of [['state', cell.state], ['measurement', cell.measurement], ...(reading ? [['machine.state', reading.state]] : [])]) {
    if (typeof v !== 'string' || !WORD.test(v)) out.push(`${k} is not a state word`);
  }
  for (const [k, v] of [['controlHeld', cell.controlHeld], ['machine.controlHeld', reading?.controlHeld]]) {
    if (typeof (v ?? false) !== 'boolean') out.push(`${k} is not true, false or null`);
  }
  return out;
}

/**
 * Free text from the envelope, as a table may repeat it, or null when it may
 * not. interfaces.md section 5 allows no absolute path in a record. The names
 * quoted through here need no path separator, and no absolute path can be
 * written without one, so the separator is what is refused.
 */
function quotable(text) {
  return typeof text === 'string' && text.trim() !== '' && !/[\\/]/.test(text) ? text : null;
}

// ── the derivation ──────────────────────────────────────────────────────────

/**
 * @returns {{ table: object, exitCode: number, summary: string, problems: string[] }}
 * `table` is null when exitCode is not 0.
 */
export function deriveTable(envelope, { sourcePath, sourceSha256 }) {
  const cells = Array.isArray(envelope?.cells) ? envelope.cells : [];
  const anomalies = [];
  const problems = [];

  // ── 0. every cell has to be where it says it is ───────────────────────────
  const unreadable = cells.map((c, i) => [i, cellProblems(c)]).filter(([, wrong]) => wrong.length > 0);
  if (unreadable.length > 0) {
    return {
      table: null,
      exitCode: EXIT_INCOMPLETE,
      summary: `unreadable cells: cells=${cells.length} unreadable=${unreadable.length}`,
      problems: unreadable.slice(0, 20).map(([i, wrong]) => `cells[${i}]: ${wrong.join('; ')}`),
    };
  }

  // ── 1. split off the positive controls, loudly ────────────────────────────
  const controls = cells.filter(isControlCell);
  const population = cells.filter((c) => !isControlCell(c));

  for (const c of [...controls].sort((a, b) => String(a.cellId).localeCompare(String(b.cellId)))) {
    anomalies.push(
      `control-excluded: ${c.cellId} state=${c.state} measurement=${c.measurement} `
      // A `ctl=` cell is a control for the IR observer. The machine code of the
      // same build is a real loss at -O2, so it is shown and not judged here.
      + (c.machine?.state ? `machine=${c.machine.state} ` : '')
      + '(positive control for an observer silent-failure mode; not a measurement of the property)',
    );
    // A positive control is supposed to fail to observe. One that reports a
    // healthy PRESENT means the control did not control anything.
    if (c.measurement === 'OK' && c.state === 'PRESENT') {
      anomalies.push(`control-did-not-fail: ${c.cellId} reports PRESENT/OK — the silent-failure control did not trip`);
    }
  }

  // ── 2. refuse to reason from an envelope with no usable cell ──────────────
  const okCells = population.filter((c) => c.measurement === 'OK');
  if (okCells.length === 0) {
    return {
      table: null,
      exitCode: EXIT_INCOMPLETE,
      summary: `no usable cells: cells=${cells.length} control=${controls.length} measurementOK=0`,
      problems: ['not one cell carries measurement="OK"; there is nothing to derive a fallback from'],
    };
  }

  // ── 3. index by (subject, propertyId, config) — see (1) in the header ─────
  const measured = new Map();
  for (const c of population) {
    const k = measuredKey(c.subject, c.propertyId, c.config);
    if (!measured.has(k)) measured.set(k, []);
    measured.get(k).push(c);
  }
  const duplicated = [...measured.entries()].filter(([, v]) => v.length > 1);
  for (const [k, v] of duplicated.sort((a, b) => a[0].localeCompare(b[0]))) {
    const [subject, propertyId, config] = k.split('\u0000');
    anomalies.push(
      `duplicate-cell: subject=${subject} property=${propertyId} config=${config} `
      + `cellIds=${JSON.stringify(v.map((c) => c.cellId).sort())} — a level is held only when all of them are`,
    );
  }
  const byCellId = (a, b) => String(a.cellId).localeCompare(String(b.cellId));
  const cellsAt = (subject, propertyId, config) => [...(measured.get(measuredKey(subject, propertyId, config)) ?? [])].sort(byCellId);

  // A name outside both lists is read as a wipe's, which is the safe side, and
  // it is said here because it is more often a misspelling than a new extractor.
  const unknownExtractors = new Map();
  for (const c of population) {
    if (c.extractor === WIPE_EXTRACTOR || !needsMachineReading(c)) continue;
    const name = c.extractor ? JSON.stringify(quotable(c.extractor) ?? 'not a plain name') : 'none';
    if (!unknownExtractors.has(name)) unknownExtractors.set(name, []);
    unknownExtractors.get(name).push(c);
  }
  for (const [name, named] of [...unknownExtractors].sort((a, b) => a[0].localeCompare(b[0]))) {
    anomalies.push(
      `unknown-extractor: ${named.length} cell(s), the first ${[...named].sort(byCellId)[0].cellId}, give the extractor as ${name}, which is `
      + `neither ${WIPE_EXTRACTOR} nor one the IR settles (${IR_SETTLED_EXTRACTORS.join(', ')}); a machine-code reading is required of them`,
    );
  }

  // ── 4. which subjects carry which property ────────────────────────────────
  const subjectsOfProperty = new Map();
  for (const c of population) {
    if (!subjectsOfProperty.has(c.propertyId)) subjectsOfProperty.set(c.propertyId, new Set());
    subjectsOfProperty.get(c.propertyId).add(c.subject);
  }

  // ── 5. non-monotonic survival, recorded rather than smoothed ──────────────
  const ladders = new Map();
  for (const c of population) {
    if (c.measurement !== 'OK' && !machineLost(c)) continue;
    const k = [c.subject, c.propertyId, c.config?.cc, c.config?.target, c.config?.freestanding, c.config?.ndebug, c.config?.lto].join('|');
    if (!ladders.has(k)) ladders.set(k, []);
    ladders.get(k).push(c);
  }
  for (const k of [...ladders.keys()].sort()) {
    const rung = ladders.get(k).slice().sort((a, b) => OPT_ORDER.indexOf(a.config.opt) - OPT_ORDER.indexOf(b.config.opt));
    for (let i = 0; i < rung.length; i += 1) {
      for (let j = i + 1; j < rung.length; j += 1) {
        // Like with like: a loss seen in the IR is compared with the IR state
        // above it, and one seen only in the machine code with a held reading.
        // Two cells of one level are a duplicate and not an order.
        const higher = OPT_ORDER.indexOf(rung[j].config.opt) > OPT_ORDER.indexOf(rung[i].config.opt)
          && rung[j].state === 'PRESENT' && !machineLost(rung[j]);
        if (higher && (irLost(rung[i]) || (machineLost(rung[i]) && verdictFor(rung[j]).held))) {
          anomalies.push(
            `non-monotonic: ${k} is LOST at ${rung[i].config.opt} (${rung[i].cellId}) `
            + `but PRESENT at ${rung[j].config.opt} (${rung[j].cellId}) — weakening is not a total order here`,
          );
        }
      }
    }
  }

  // ── 6. one row per (propertyId, lost config) ──────────────────────────────
  const lostEverywhere = cells.filter((c) => c.state === 'LOST');

  // A LOST reported by an instrument that also declared itself broken is a
  // statement about the instrument, not about the property. verdictFor()
  // already refuses such a cell when it appears on the candidate side; the row
  // side has to refuse it too, or the table would recommend a recompile on the
  // strength of a measurement it would not accept as evidence.
  const lostButUnmeasured = population.filter((c) => c.state === 'LOST' && c.measurement !== 'OK' && !machineLost(c));
  const lostInPopulation = population.filter((c) => irLost(c) || machineLost(c));
  for (const c of [...lostButUnmeasured].sort((a, b) => String(a.cellId).localeCompare(String(b.cellId)))) {
    anomalies.push(
      `lost-under-broken-instrument: ${c.cellId} reports state=LOST with measurement=${c.measurement}, so it is not `
      + 'a measurement of the property and gets no row. The same cell would be refused as evidence on the candidate side',
    );
  }

  // Losses the state column does not show. Each gets a row like any other, and
  // is named here because a reader who opens the envelope at that cell will find
  // PRESENT in the column every other row is explained by.
  const lostByMachineOnly = lostInPopulation.filter((c) => !irLost(c));
  for (const c of [...lostByMachineOnly].sort((a, b) => String(a.cellId).localeCompare(String(b.cellId)))) {
    anomalies.push(
      `machine-loss: ${c.cellId} reports state=${c.state} measurement=${c.measurement} from the IR and machine=LOST with `
      + 'its control held, so the wipe is not in the program and this configuration has a row',
    );
  }
  for (const c of [...population].sort((a, b) => String(a.cellId).localeCompare(String(b.cellId)))) {
    if (needsMachineReading(c) && irLost(c) && machineHeld(c)) {
      anomalies.push(
        `machine-contradicts-ir: ${c.cellId} reports state=LOST from the IR and machine=PRESENT, and both controls held. `
        + 'The IR extractor counts the forms of a wipe it knows, so a wipe rewritten into another form can be missing from its '
        + 'count and still be in the code. A table takes the stricter of the two readings, so the loss stands',
      );
    }
    if (needsMachineReading(c) && c.machine?.method && quotable(c.machine.method) === null) {
      anomalies.push(
        `method-not-quoted: ${c.cellId} gives machine.method a value that is not a plain name, and a table must not carry a path, `
        + 'so evidence from this cell says "unstated"',
      );
    }
  }

  const groups = new Map();
  for (const c of lostInPopulation) {
    const k = `${c.propertyId}\u0000${configKey(c.config)}`;
    if (!groups.has(k)) groups.set(k, { propertyId: c.propertyId, from: canonConfig(c.config), cells: [] });
    groups.get(k).cells.push(c);
  }

  const rows = [];
  const coveredLostCellIds = new Set();
  const rowAnomalies = [];

  for (const key of [...groups.keys()].sort()) {
    const g = groups.get(key);
    for (const c of g.cells) coveredLostCellIds.add(c.cellId);

    const lostSubjects = [...new Set(g.cells.map((c) => c.subject))].sort();
    const subjects = [...(subjectsOfProperty.get(g.propertyId) ?? new Set())].sort();
    const candidates = candidatesFor(g.from);

    const rejected = [];
    let accepted = null;
    let evidence = [];

    for (const cand of candidates) {
      const perSubject = subjects.map((subject) => {
        const at = cellsAt(subject, g.propertyId, cand);
        return { subject, cells: at, verdict: verdictForAll(at) };
      });
      const failures = perSubject.filter((p) => !p.verdict.held);
      if (failures.length === 0) {
        accepted = cand;
        evidence = perSubject.flatMap((p) => p.cells.map((c) => ({
          subject: p.subject,
          cellId: c.cellId,
          state: c.state,
          measurement: c.measurement,
          controlHeld: c.controlHeld,
          ...(needsMachineReading(c) ? {
            machine: { state: c.machine.state, controlHeld: c.machine.controlHeld, method: quotable(c.machine.method) ?? 'unstated' },
          } : {}),
        })));
        break;
      }
      for (const f of failures) {
        rejected.push({ config: cand, why: f.verdict.why, subject: f.subject });
        if (f.verdict.note) {
          rowAnomalies.push(`cell-note: ${g.propertyId} candidate=${configKey(cand)} subject=${f.subject}: ${f.verdict.note}`);
        }
      }
    }

    let resolution;
    if (accepted) {
      resolution = 'fallback';
    } else if (!knownOptLevel(g.from.opt)) {
      // `-Os` / `-Oz` / `-Og` are real levels this ladder does not rank. There
      // is no candidate because we do not know what is weaker, which is the
      // definition of not-observed. Calling it no-safe-target would turn "we
      // never looked" into "we looked and there is nothing", which is the one
      // substitution the state vocabulary exists to prevent.
      resolution = 'not-observed';
      rowAnomalies.push(
        `opt-off-ladder: ${g.propertyId} at ${configKey(g.from)} sits at opt=${g.from.opt}, which is not a rung of `
        + `${JSON.stringify(OPT_ORDER)}. No candidate could be formed, so this row is "not-observed" (extend the `
        + 'ladder and re-run) rather than "no-safe-target"',
      );
    } else if (candidates.length === 0) {
      resolution = 'no-safe-target';
      rowAnomalies.push(
        `already-weakest: ${g.propertyId} at ${configKey(g.from)} is already at ${OPT_ORDER[0]}, the weakest rung of `
        + `the ${VARIABLE_AXES.join('/')} axis, so there is nothing weaker to try. Unlike opt-off-ladder, measuring `
        + 'more cannot produce a level here',
      );
    } else if (rejected.every((r) => r.why === 'measured-lost')) {
      resolution = 'no-safe-target';
    } else {
      resolution = 'not-observed';
    }

    if (rejected.some((r) => r.why === 'measured-absent')) {
      rowAnomalies.push(
        `measured-absent-candidate: ${g.propertyId} at ${configKey(g.from)} has a candidate where the property `
        + 'is ABSENT, not LOST. ABSENT is an observation, so this row is not "no-safe-target"; it is "not-observed" '
        + 'because no candidate produced a held PRESENT',
      );
    }

    if (accepted) {
      // Every fixed axis is fixed by construction, so a difference here would
      // mean candidatesFor() had drifted from VARIABLE_AXES. The driver cannot
      // read most of these axes, so it could not catch such a row itself.
      for (const axis of FIXED_AXES) {
        if (accepted[axis] !== g.from[axis]) {
          rowAnomalies.push(
            `fixed-axis-moved: ${g.propertyId} at ${configKey(g.from)} resolved to a target differing on ${axis} `
            + `(${g.from[axis]} -> ${accepted[axis]}), which VARIABLE_AXES does not permit`,
          );
        }
      }
      if (!DRIVER_EXPRESSIBLE_PROFILES.includes(accepted.opt)) {
        rowAnomalies.push(
          `profile-outside-driver-enum: ${g.propertyId} at ${configKey(g.from)} resolves to profile ${accepted.opt}, `
          + `which is outside policy.schema.json fallback.profile ${JSON.stringify(DRIVER_EXPRESSIBLE_PROFILES)}`,
        );
      }
    }

    rows.push({
      propertyId: g.propertyId,
      from: g.from,
      lostSubjects,
      resolution,
      to: accepted ? canonConfig(accepted) : null,
      profile: accepted ? accepted.opt : null,
      evidence,
      rejected,
    });
  }

  anomalies.push(...rowAnomalies);

  // ── 7. the invariant: every LOST cell is accounted for ────────────────────
  //
  // "Accounted for" is a row, or an exclusion this run wrote down. A LOST cell
  // under a broken instrument is excluded and named in `anomalies`, which is a
  // data condition rather than a fault in the derivation. A *control* cell that
  // reports LOST stays an alarm however it is measured: a control is not
  // supposed to measure a loss, and letting the instrument column excuse that
  // would hand the alarm an off switch.
  const excusedLostCellIds = new Set(lostButUnmeasured.filter((c) => !isControlCell(c)).map((c) => c.cellId));
  // Taken from the population again and not from the list the rows were made
  // from, which would agree with itself. A control's machine loss is expected.
  const uncovered = [...lostEverywhere, ...population.filter((c) => machineLost(c) && c.state !== 'LOST')].filter(
    (c) => !coveredLostCellIds.has(c.cellId) && !excusedLostCellIds.has(c.cellId),
  );
  if (uncovered.length > 0) {
    for (const c of uncovered) {
      problems.push(
        `LOST cell ${c.cellId} (${c.propertyId}/${c.subject}) produced no row`
        + (isControlCell(c) ? ' — it is a positive control, and a control is not supposed to measure a loss' : ''),
      );
    }
    return {
      table: null,
      exitCode: EXIT_INVARIANT,
      summary: `rows=${rows.length} lost=${lostEverywhere.length} lostByMachineOnly=${lostByMachineOnly.length} `
        + `control=${controls.length} uncovered=${uncovered.length}`,
      problems,
    };
  }

  const byResolution = { fallback: 0, 'no-safe-target': 0, 'not-observed': 0 };
  for (const r of rows) byResolution[r.resolution] += 1;

  const table = {
    schemaVersion: TABLE_SCHEMA_VERSION,
    source: {
      path: sourcePath,
      sha256: sourceSha256,
      cells: cells.length,
      schemaVersion: quotable(envelope?.schemaVersion),
    },
    generator: { name: 'derive-fallback-table', version: GENERATOR_VERSION },
    policy: {
      variableAxes: [...VARIABLE_AXES],
      fixedAxes: [...FIXED_AXES],
      direction: 'weaken-only',
      preferenceOrder: ['highest-opt-first', 'lexicographic-config'],
      subjectAggregation: 'all-subjects-of-the-property-must-hold',
      wipeEvidence: 'ir-and-machine-code-must-both-hold',
    },
    counts: {
      cells: cells.length,
      controlCells: controls.length,
      lostCells: lostEverywhere.length,
      lostCellsByMachineOnly: lostByMachineOnly.length,
      lostCellsUnderBrokenInstrument: lostButUnmeasured.length,
      rows: rows.length,
      byResolution,
      // The envelope's own two columns, carried through so the table can be
      // reconciled against it without opening the envelope. `state` is about
      // the property, `measurement` is about the instrument, and they are
      // counted apart for the same reason they are stored apart.
      byState: tallyBy(cells, 'state'),
      byMeasurement: tallyBy(cells, 'measurement'),
    },
    rows,
    anomalies,
  };

  return {
    table,
    exitCode: EXIT_OK,
    summary:
      `rows=${rows.length} lost=${lostEverywhere.length} lostByMachineOnly=${lostByMachineOnly.length} control=${controls.length} `
      + `byResolution=${JSON.stringify(byResolution)}`,
    problems,
  };
}

// ── CLI ─────────────────────────────────────────────────────────────────────

export function parseArgs(argv) {
  const out = { envelope: null, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--envelope') out.envelope = argv[++i];
    else if (a === '--out') out.out = argv[++i];
    else throw new Error(`unknown argument ${a}`);
  }
  if (!out.envelope) throw new Error('--envelope <path> is required');
  if (!out.out) throw new Error('--out <path> is required');
  return out;
}

/** Windows backslashes would make the same run on the same tree hash differently. */
function portablePath(p) {
  return String(p).split('\\').join('/');
}

/**
 * How the table should name the envelope it came from.
 *
 * Not the command-line argument. That argument is whatever the caller typed, so
 * the same envelope derived twice by two invocations produces two different
 * tables — and when it is absolute it writes the operator's home directory into
 * an artefact, which is the thing `interfaces.md` §5 refuses. Relative to the
 * table's own directory is both stable and anchored where the reader is: the
 * driver's staleness check already resolves `source.path` against the table's
 * directory first.
 */
function envelopeRefFor(envelopeAbs, outAbs) {
  const rel = relative(dirname(outAbs), envelopeAbs);
  // `relative` can escape upwards, which is fine and stays machine-independent.
  // It can also come back empty (same path), which cannot happen here but would
  // be meaningless if it did.
  return rel === '' ? portablePath(envelopeAbs) : portablePath(rel);
}

export function main(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    stderr.write(`derive-fallback-table: ${err.message}\n`);
    stderr.write('usage: derive-fallback-table.mjs --envelope <path> --out <path>\n');
    return EXIT_USAGE;
  }

  let raw;
  let envelope;
  try {
    raw = readFileSync(resolve(args.envelope));
    envelope = JSON.parse(raw.toString('utf8'));
  } catch (err) {
    stderr.write(`derive-fallback-table: cannot read envelope ${args.envelope}: ${err.message}\n`);
    return EXIT_INCOMPLETE;
  }

  const { table, exitCode, summary, problems } = deriveTable(envelope, {
    sourcePath: envelopeRefFor(resolve(args.envelope), resolve(args.out)),
    sourceSha256: createHash('sha256').update(raw).digest('hex'),
  });

  for (const p of problems) stderr.write(`derive-fallback-table: ${p}\n`);

  if (exitCode !== EXIT_OK) {
    stderr.write(`derive-fallback-table: no table written (exit ${exitCode})\n`);
    stderr.write(`${summary}\n`);
    return exitCode;
  }

  const outPath = resolve(args.out);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(table, null, 2)}\n`, 'utf8');
  stdout.write(`${portablePath(args.out)}\n`);
  stderr.write(`${summary}\n`);
  return EXIT_OK;
}

if (isEntryPoint(import.meta.url)) process.exit(main(process.argv.slice(2)));
