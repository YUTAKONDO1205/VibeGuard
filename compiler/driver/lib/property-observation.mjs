// policy.properties[], observed.
//
// properties.mjs answers whether a requested property has an extractor. It does
// not look at the build, and until this file nothing in the driver did unless the
// policy enabled `fallback`: a policy requiring survive.secure-wipe, a memset the
// optimiser deletes at -O2, and the build exited 0.
//
// WHAT THIS STEP OWES A READING OF
//
// Every must-survive property, whenever the invocation compiles a source to
// code. "It survived" is a statement about one compilation, and this is the only
// component that sees each one. An owed property without a usable reading is
// VG-CFG-024 and an incomplete run, which is exit 3: never a silent pass.
//
// Everything else is DEFERRED: another component reads it from another object
// (an artefact, a link, a running process), or this command line generates no
// code. A deferred property is listed with the component that reads it, in the
// record and on stderr. Deferred is not held.
//
// WHO READS
//
//   survive.secure-wipe   wipe-observation.mjs, from the assembly with and without
//                         each statement that writes zeros
//   any other id          the observer given with --vg-observer, through the
//                         same call policy.fallback makes; without one there is
//                         no reading, because the extractors live in the LLVM pass

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  IR_FLAGS, PRESERVED_STATE, generatesNoCode, observe, shippingOptLevel, sourceInScope, usable,
} from './fallback.mjs';
import { CFG, makeFinding } from './findings.mjs';
import { toRecordPath } from './paths.mjs';
import { CATALOGUE_PATH } from './properties.mjs';
import { sha256File } from './toolchain.mjs';
import { observationArgv, observeWipes, sourceKind } from './wipe-observation.mjs';

export const WIPE_PROPERTY = 'survive.secure-wipe';
export const WIPE_READER = 'assembly-with-and-without-the-statement';
export const IR_READER = 'vg-observer';

const MUST_SURVIVE = 'must-survive';

// Worst first. What a property is when its sources, or the functions of one
// source, do not agree.
const ORDER = ['LOST', 'REINTRODUCED', 'NOT_OBSERVED', 'PRESENT', 'NOT_APPLICABLE', 'ABSENT'];
const worst = (list) => [...list].sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state))[0];

/** The components the catalogue names for a property, without the measurements it quotes about them. */
function readersOf(catalogue, id, askedFor) {
  const entry = catalogue?.properties?.find((p) => p?.id === id);
  const wanted = Array.isArray(askedFor) && askedFor.length > 0 ? askedFor : null;
  return (Array.isArray(entry?.observeAt) ? entry.observeAt : [])
    .filter((c) => c?.status === 'implemented' && typeof c.extractor === 'string' && (wanted === null || wanted.includes(c.checkpoint)))
    .map((c) => ({
      checkpoint: c.checkpoint,
      component: catalogue.extractors?.[c.extractor]?.component ?? null,
      extractor: c.extractor,
      path: catalogue.extractors?.[c.extractor]?.path ?? null,
    }));
}

const NOTHING = { controlHeld: null, observationBuilds: 0, units: [] };
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** Is anything in this reading unread, whatever its overall state is? */
const unread = (r) => ['NOT_OBSERVED', 'REINTRODUCED'].includes(r.state) || r.units.some((u) => u.state === 'NOT_OBSERVED');

/** Several readings of one property in one source, as one. */
function merge(readings) {
  if (readings.length === 1) return readings[0];
  const top = worst(readings);
  return {
    ...top,
    observationBuilds: readings.reduce((n, r) => n + r.observationBuilds, 0),
    units: readings.flatMap((r) => r.units),
  };
}

/**
 * Observe every must-survive property the policy requests.
 *
 * `record` is null when the policy requests no property, so that such a policy
 * keeps the record it had before this step existed.
 *
 * `lost` and `unobserved` are kept apart because run.mjs treats them
 * differently: a lost property can be taken over by the fallback, and an
 * unobserved one is acted on after the build. `wipeReader` is what
 * evaluateFallback asks about a wipe at another optimisation level; it is null
 * when the policy does not request that property.
 *
 * @param {object} o
 * @param {(name: string, asWritten?: boolean) => string} [o.directoryOf] the directory a
 *   source starts from, which is `cwd` unless the line has -working-directory
 * @param {string|null} o.workDir where scratch directories go; the system's when null
 * @param {string|null} o.blocked why the build has already stopped, or null
 * @param {{wipe: Function, ir: Function}} [o.readers] replaced by tests
 * @param {(message: string) => void} [o.notify] called while the observation runs,
 *   for a caller that can print at once; otherwise the line is among `messages`
 * @returns {{record: object|null, lost: {id: string, finding: object}[], unobserved: object[],
 *            complete: boolean, timings: object, messages: string[], wipeReader: object|null}}
 */
export function observeProperties({
  policy, normalised, compilerArgv, compiler, cwd, root, workDir = null, observer = null, env = process.env,
  blocked = null, cataloguePath = CATALOGUE_PATH, readers = { wipe: observeWipes, ir: observe }, notify = null,
  directoryOf = () => cwd,
}) {
  const requested = Array.isArray(policy?.properties) ? policy.properties : [];
  const done = (extra) => ({
    record: null, lost: [], unobserved: [], complete: true, timings: {}, messages: [], wipeReader: null, ...extra,
  });
  if (requested.length === 0) return done();

  const counts = {
    absent: 0, deferred: 0, lost: 0, notApplicable: 0, notObserved: 0, owed: 0, present: 0, requested: requested.length,
  };
  if (blocked) {
    return done({
      record: {
        attempted: false,
        claim: `not attempted, because the build had already stopped (${blocked}); no requested property was observed`,
        complete: false,
        counts,
        deferred: [],
        properties: [],
        reason: blocked,
      },
    });
  }

  // ---- what is owed here and what is not -----------------------------------
  const noCode = generatesNoCode(normalised);
  const owed = new Map(); // id -> the policy's entries for it
  const deferred = [];
  let catalogue = null;
  for (const p of requested) {
    if (p?.kind === MUST_SURVIVE && noCode === null) {
      owed.set(p.id, [...(owed.get(p.id) ?? []), p]);
      continue;
    }
    catalogue ??= readCatalogue(cataloguePath);
    deferred.push({
      id: String(p?.id),
      kind: String(p?.kind),
      readBy: readersOf(catalogue, p?.id, p?.observeAt),
      reason: p?.kind === MUST_SURVIVE ? noCode : `${p?.kind} is not a question about one compilation; this step reads must-survive properties only`,
    });
  }

  // ---- the readers ----------------------------------------------------------
  const sources = normalised.sources.map((source) => ({ source, path: source === '-' ? '-' : toRecordPath(resolve(directoryOf(source), source), root) }));
  const scratchRoot = workDir ?? tmpdir();
  const messages = [];
  const asksAbout = (source) => (entry) => sourceInScope(entry.scope?.files, source, { compiler, compilerArgv, cwd, directoryOf, env, root });
  const outOfScope = 'scope.files does not name this source or a file it includes';
  const wipeReadings = new Map();
  const wipes = (entries, { source, path }, extraFlags) => {
    const here = entries.filter(asksAbout(source));
    if (here.length === 0) return { ...NOTHING, state: 'NOT_APPLICABLE', reason: outOfScope };
    const lists = here.map((e) => (e.scope?.functions?.length > 0 ? e.scope.functions : null));
    return merge([...new Map(lists.map((l) => [JSON.stringify(l), l])).values()].map((functions) => {
      const key = JSON.stringify([source, functions, extraFlags]);
      if (!wipeReadings.has(key)) {
        wipeReadings.set(key, readers.wipe({
          compiler, compilerArgv, source, cwd, env, scratchRoot, extraFlags, functions, onSlow: (builds) => (notify ?? ((m) => messages.push(m)))(`reading the wipes of ${path} takes long: ${builds} observation builds so far`),
        }));
      }
      return wipeReadings.get(key);
    }));
  };

  let observation = null;
  const throughObserver = (id, entries, { source }) => {
    const line = observationArgv(compilerArgv, source, { cwd });
    const kind = sourceKind(source, line.xLang);
    if (kind === 'assembly' || kind === 'header') return { ...NOTHING, state: 'NOT_APPLICABLE', reason: `this source is ${kind === 'header' ? 'a header' : 'assembly'}; no optimiser runs on it` };
    if (!entries.some(asksAbout(source))) return { ...NOTHING, state: 'NOT_APPLICABLE', reason: outOfScope };
    observation ??= askObserver({
      observer, sources, line, compiler, cwd, env, scratchRoot, profile: shippingOptLevel(normalised), read: readers.ir,
    });
    return stateFrom(observation, id);
  };

  // ---- read -----------------------------------------------------------------
  const started = Date.now();
  const properties = [];
  const lost = [];
  const unobserved = [];
  for (const [id, entries] of owed) {
    const reader = id === WIPE_PROPERTY ? WIPE_READER : IR_READER;
    const read = sources.map((s) => ({
      path: s.path,
      ...(id === WIPE_PROPERTY ? wipes(entries, s, []) : throughObserver(id, entries, s)),
    }));
    const top = worst(read);
    const { state } = top;
    properties.push({
      id,
      readAt: top.units.find((u) => u.state === state)?.readAt ?? top.readAt ?? null,
      reader,
      reason: top.reason,
      satisfied: state === PRESERVED_STATE,
      sources: read.map((r) => ({
        controlHeld: r.controlHeld, observationBuilds: r.observationBuilds, path: r.path, reason: r.reason, state: r.state, units: r.units,
      })),
      state,
    });
    counts[{ LOST: 'lost', PRESENT: 'present', NOT_APPLICABLE: 'notApplicable', ABSENT: 'absent' }[state] ?? 'notObserved'] += 1;

    const gone = read.filter((r) => r.state === 'LOST');
    if (gone.length > 0) lost.push({ id, finding: lostFinding(id, gone, shippingOptLevel(normalised)) });
    for (const r of read) if (unread(r)) unobserved.push(unobservedFinding(id, r));
  }
  counts.owed = owed.size;
  counts.deferred = deferred.length;
  const complete = unobserved.length === 0;

  // ---- say it ----------------------------------------------------------------
  for (const p of properties) {
    if (p.state === 'LOST' || p.sources.some(unread)) messages.push(`property ${p.id} ${p.state} —${p.reason}`);
  }
  if (deferred.length > 0) {
    messages.push(`requested and not observed by this step: ${deferred.map((d) => `${d.id} (${whoReads(d)})`).join(', ')}`);
  }

  const noWipe = properties.filter((p) => p.id === WIPE_PROPERTY).flatMap((p) => p.sources).filter((r) => r.state === 'ABSENT').map((r) => r.path);
  const forFallback = owed.get(WIPE_PROPERTY);
  return done({
    record: {
      attempted: true,
      claim: `${plural(counts.owed, 'must-survive property was', 'must-survive properties were')} to be read from this build: `
        + `${counts.present} present, ${counts.lost} lost, ${counts.notObserved} not observed, `
        + `${counts.notApplicable + counts.absent} with nothing here to read. `
        + `${plural(counts.deferred, 'requested property was', 'requested properties were')} not observed by this step`
        + `${noWipe.length > 0 ? `. No zero write of a form that is looked for was generated for ${noWipe.join(', ')}` : ''}`,
      complete,
      counts,
      deferred,
      properties,
      reason: 'ok',
    },
    lost,
    unobserved,
    complete,
    timings: owed.size > 0 ? { propertyObservationMs: Date.now() - started } : {},
    messages,
    wipeReader: forFallback ? {
      applies: (id) => id === WIPE_PROPERTY,
      read: ({ extraFlags = [] } = {}) => wipes(forFallback, sources[0], extraFlags),
    } : null,
  });
}

function whoReads(d) {
  if (d.kind === MUST_SURVIVE) return d.reason;
  const at = [...new Set(d.readBy.map((r) => r.path ?? r.extractor))].map((path) => {
    const checkpoints = d.readBy.filter((r) => (r.path ?? r.extractor) === path).map((r) => r.checkpoint);
    return `${path} at ${checkpoints.join(', ')}`;
  });
  return `${d.kind}, read by ${at.join('; ') || 'no component the catalogue names'}`;
}

function readCatalogue(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

/** One observation build and one question to the observer, for every id. */
function askObserver({ observer, sources, line, compiler, cwd, env, scratchRoot, profile, read }) {
  const no = (reason, observationBuilds = 0) => ({ ok: false, reason, observationBuilds });
  if (typeof observer !== 'string' || observer.length === 0) {
    return no('no --vg-observer was given, and the extractors for this property live in the LLVM pass, not in the driver');
  }
  // One IR file, one unit: which of several sources lost it could not be said.
  if (sources.length > 1) return no(`the invocation names ${sources.length} sources, and an observer is asked about one translation unit`);
  const path = resolve(cwd, observer);
  if (!existsSync(path) || !statSync(path).isFile()) return no('the path given to --vg-observer is not a file');
  if (!line.complete) return no('a response file on the command line could not be read');
  if (!line.found) return no('the source could not be located on the command line');

  mkdirSync(scratchRoot, { recursive: true });
  const dir = mkdtempSync(join(scratchRoot, 'observer-'));
  try {
    const got = read({
      compiler,
      // Without what would write the caller's dependency file or temporaries.
      compilerArgv: line.argv,
      cwd,
      env,
      workDir: dir,
      label: 'property',
      extraFlags: IR_FLAGS,
      // The rule fallback.mjs spawns an observer by: a script with this node.
      observerPath: /\.(mjs|cjs|js)$/i.test(path) ? { exec: process.execPath, prefix: [path] } : { exec: path, prefix: [] },
      observerArgv: [],
      unit: sources[0].source,
      profile,
    });
    if (!got.ok) return no(`${got.reason}: ${got.detail}`, 1);
    return { ok: true, byId: got.byId, observationBuilds: 1, sha256: sha256File(path) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** What an observation says about one property. */
function stateFrom(observation, id) {
  const { observationBuilds } = observation;
  const answer = (state, reason, controlHeld) => ({
    controlHeld, observationBuilds, readAt: state === 'NOT_OBSERVED' ? null : 'translation-unit', reason, state, units: [],
  });
  if (!observation.ok) return answer('NOT_OBSERVED', observation.reason, null);
  const by = `observer sha256 ${observation.sha256.slice(0, 12)}`;
  const entry = observation.byId.get(id);
  if (!entry) return answer('NOT_OBSERVED', `the observation does not mention this property (${by})`, null);
  const controlHeld = entry.controlState === PRESERVED_STATE;
  if (!usable(entry)) {
    const why = controlHeld ? 'its history is incomplete' : `its control is ${entry.controlState}`;
    return answer('NOT_OBSERVED', `the observer answered ${entry.finalState}, but ${why}, so the answer cannot be used (${by})`, controlHeld);
  }
  switch (entry.finalState) {
    case PRESERVED_STATE: return answer(PRESERVED_STATE, `the observer reads it in the IR of this build (${by})`, true);
    // Never there and there no longer are the same thing to a policy that says
    // it must survive.
    case 'LOST':
    case 'ABSENT': return answer('LOST', `the observer answered ${entry.finalState} for the IR of this build (${by})`, true);
    case 'NOT_APPLICABLE': return answer('NOT_APPLICABLE', `the observer answered NOT_APPLICABLE for the IR of this build (${by})`, true);
    // Gone and rebuilt in another form: neither a loss nor something this
    // reader can say has the same effect.
    case 'REINTRODUCED': return answer('REINTRODUCED', `the observer saw it lost and rebuilt in another form, which is not read as held here (${by})`, true);
    default: return answer('NOT_OBSERVED', `the observer answered ${entry.finalState} (${by})`, true);
  }
}

function lostFinding(id, readings, level) {
  const [first] = readings;
  const spans = readings.flatMap((r) => r.units.flatMap((u) => u.spans.filter((s) => s.state === 'LOST')
    .map((s) => `${r.path} line ${s.line}${u.function ? ` (${u.function})` : ''}`)));
  const listed = spans.length > 1 ? ` Lost at: ${spans.slice(0, 8).join(', ')}${spans.length > 8 ? ` and ${spans.length - 8} more` : ''}.` : '';
  return makeFinding({
    id: CFG.PROPERTY_LOST,
    severity: 'critical',
    title: 'A must-survive property the policy declares is not present in the build it configured',
    detail: `${id} was observed as not PRESENT at ${level} in ${first.path}: ${first.reason}.${listed}`,
    where: { kind: 'source', path: first.path, unit: first.units.find((u) => u.state === 'LOST')?.function ?? null, pass: null },
  });
}

function unobservedFinding(id, reading) {
  const unit = reading.units.find((u) => u.state === 'NOT_OBSERVED');
  const span = unit?.spans.find((s) => s.state === 'NOT_OBSERVED');
  // The reading's own reason, unless it is about something else in the file.
  const reason = unit && span && reading.state !== 'NOT_OBSERVED'
    ? `line ${span.line}${unit.function ? ` (${unit.function})` : ''}: ${span.reason}`
    : reading.reason;
  return makeFinding({
    id: CFG.PROPERTY_NOT_OBSERVED,
    severity: 'low',
    title: 'A must-survive property the policy requires was not observed in this build',
    detail: `${id} in ${reading.path}: ${reason}. Not observed is not a reading that it held.`,
    where: { kind: 'source', path: reading.path, unit: unit?.function ?? null, pass: null },
  });
}
