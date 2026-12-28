// Tests for compiler/driver/tools/derive-fallback-table.mjs and
// compiler/schema/fallback-table.schema.json.
//
//   node --test compiler/driver/test/derive-fallback-table.test.mjs
//
// Nothing here compiles anything. The generator is a pure function of an
// envelope, so every case is a hand-written envelope in
// ./fallback-table-envelopes.mjs and every assertion is about a decision, not a
// measurement. The fixture names are `p.alpha` and `s-a` on purpose: a number
// that escapes from that module into a result should be obviously fake.
//
// WHAT IS BEING DEFENDED
//
// Three ways this generator could be wrong while still producing a plausible
// table, each with a test that fails if the defence is removed:
//
//   * two-subjects — a property carried by two programs, the second of
//     which was never measured at the candidate configuration. Aggregating by
//     property instead of by subject makes this row say `fallback`, citing the
//     wrong program. The test asserts it says `not-observed`, and also asserts
//     that the trap is really in the fixture (the first subject does hold).
//   * control-cells — positive controls parked at the same (subject,
//     config) coordinates as real cells, contradicting them. Indexing without
//     removing them makes a control silently overwrite a measurement.
//   * measured-absent / not-observed — a candidate that was measured
//     ABSENT, and a candidate that was never measured. Collapsing either into
//     "lost" turns "we did not look" into "there is nothing there".
//   * wipe-* — a wipe the IR still has and the machine code does not. The
//     backend runs after the last IR checkpoint, so a table built on the IR
//     reading alone sends a lost wipe to a level that loses it again.
//
// And two exits that must not be quiet: exit 3 when nothing in the envelope is
// usable, exit 2 when a LOST cell exists that no row accounts for. Both are
// asserted to leave no output file behind, because a partial table on disk is
// what a later step would read.
//
// ABOUT THE VALIDATOR IN THIS FILE
//
// compiler/driver/lib/jsonschema.mjs implements fifteen draft-07 keywords and
// refuses the rest by name rather than guessing — the right call, and the
// reason it cannot check this schema: the whole point of fallback-table.schema
// .json is the `if`/`then`/`else` that stops a row saying `fallback` while
// pointing at a null. So the subset validator below implements exactly the
// keywords this schema uses, refuses anything else, and the first test asserts
// both halves of that claim rather than trusting it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { validate as inRepoValidate } from '../lib/jsonschema.mjs';
import { IR_SETTLED_EXTRACTORS, WIPE_EXTRACTOR, deriveTable, verdictFor } from '../tools/derive-fallback-table.mjs';
import { ENVELOPES } from './fallback-table-envelopes.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TOOL = join(HERE, '..', 'tools', 'derive-fallback-table.mjs');
const SCHEMA_PATH = join(HERE, '..', '..', 'schema', 'fallback-table.schema.json');
// The measured envelope, TRACKED since 2026-12-07 (compiler/llvm-pass/data/).
// Until then this read compiler/llvm-pass/_results/envelope/envelope.json, which is
// gitignored, so the test below skipped in every fresh checkout and in CI -- the one
// test of the derivation on real data had never run anywhere but the author's lab.
const REAL_ENVELOPE = join(HERE, '..', '..', 'llvm-pass', 'data', 'envelope.json');

const SCHEMA = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'));

// Derived from the module rather than restated, so a new envelope cannot be
// added without the coverage tests below picking it up.
const FIXTURE_NAMES = Object.keys(ENVELOPES).sort();

const WORK = mkdtempSync(join(tmpdir(), 'fallback-table-test-'));
test.after(() => rmSync(WORK, { recursive: true, force: true }));

let runCounter = 0;

/** Run the CLI on a fixture. Returns { status, stderr, stdout, outPath, table }. */
function derive(fixture, { out } = {}) {
  runCounter += 1;
  // Synthetic envelopes live in a module, not in a data directory — see the
  // note at the top of fallback-table-envelopes.mjs. They are written into the
  // scratch directory here because the generator's interface is a path.
  let envelope;
  if (fixture.endsWith('.json')) {
    envelope = fixture;
  } else {
    const doc = ENVELOPES[fixture];
    assert.ok(doc, `no synthetic envelope named ${fixture}`);
    envelope = join(WORK, `${runCounter}-in-${fixture}.json`);
    writeFileSync(envelope, JSON.stringify(doc, null, 2));
  }
  const outPath = out ?? join(WORK, `${runCounter}-${fixture.replace(/[\\/:]/g, '_')}.json`);
  const r = spawnSync(process.execPath, [TOOL, '--envelope', envelope, '--out', outPath], { encoding: 'utf8' });
  const table = r.status === 0 && existsSync(outPath) ? JSON.parse(readFileSync(outPath, 'utf8')) : null;
  return { status: r.status, stderr: r.stderr, stdout: r.stdout, outPath, table };
}

/** Write one synthetic envelope into the scratch dir and return its path. */
function writeEnvelope(name) {
  runCounter += 1;
  const p2 = join(WORK, `${runCounter}-in-${name}.json`);
  writeFileSync(p2, JSON.stringify(ENVELOPES[name], null, 2));
  return p2;
}

/** `derive`, plus the envelope it was given, for tests that reconcile the two. */
function deriveWithEnvelope(fixture) {
  const envelope = fixture.endsWith('.json') ? JSON.parse(readFileSync(fixture, 'utf8')) : ENVELOPES[fixture];
  return { ...derive(fixture), envelope };
}

const rowFor = (table, propertyId, pred = () => true) => table.rows.find((r) => r.propertyId === propertyId && pred(r));

// ── a draft-07 subset validator that implements `if` ────────────────────────

const IMPLEMENTED_KEYWORDS = Object.freeze([
  '$id', '$ref', '$schema', 'additionalProperties', 'const', 'definitions', 'description',
  'else', 'enum', 'if', 'items', 'minItems', 'minimum', 'properties', 'required', 'then',
  'title', 'type',
]);

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function matchesType(v, name) {
  switch (name) {
    case 'null': return v === null;
    case 'array': return Array.isArray(v);
    case 'object': return v !== null && typeof v === 'object' && !Array.isArray(v);
    case 'integer': return typeof v === 'number' && Number.isInteger(v);
    case 'number': return typeof v === 'number' && Number.isFinite(v);
    case 'string': return typeof v === 'string';
    case 'boolean': return typeof v === 'boolean';
    default: return false;
  }
}

function deref(schema, root, depth = 0) {
  if (depth > 16) throw new Error('$ref nesting too deep');
  if (!schema || typeof schema !== 'object' || typeof schema.$ref !== 'string') return schema;
  let node = root;
  for (const seg of schema.$ref.slice(2).split('/')) {
    node = node?.[seg];
    if (node === undefined) throw new Error(`unresolvable $ref ${schema.$ref}`);
  }
  return deref(node, root, depth + 1);
}

function check(schema, value, pointer, root, errors) {
  const s = deref(schema, root);
  if (s === true) return;
  if (s === false) { errors.push(`${pointer}: schema forbids any value`); return; }
  if (!s || typeof s !== 'object') return;

  for (const key of Object.keys(s)) {
    if (!IMPLEMENTED_KEYWORDS.includes(key)) {
      errors.push(`${pointer}: unsupported keyword \`${key}\` — this validator refuses to guess`);
      return;
    }
  }

  if (s.type !== undefined) {
    const names = Array.isArray(s.type) ? s.type : [s.type];
    if (!names.some((n) => matchesType(value, n))) {
      errors.push(`${pointer}: expected ${names.join('|')}, got ${typeOf(value)}`);
      return;
    }
  }
  if (s.const !== undefined && value !== s.const) {
    errors.push(`${pointer}: must be ${JSON.stringify(s.const)}, got ${JSON.stringify(value)}`);
  }
  if (Array.isArray(s.enum) && !s.enum.includes(value)) {
    errors.push(`${pointer}: must be one of ${JSON.stringify(s.enum)}, got ${JSON.stringify(value)}`);
  }
  if (typeof s.minimum === 'number' && typeof value === 'number' && value < s.minimum) {
    errors.push(`${pointer}: must be >= ${s.minimum}`);
  }
  if (Array.isArray(value)) {
    if (typeof s.minItems === 'number' && value.length < s.minItems) {
      errors.push(`${pointer}: needs at least ${s.minItems} item(s), has ${value.length}`);
    }
    if (s.items !== undefined) value.forEach((v, i) => check(s.items, v, `${pointer}/${i}`, root, errors));
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const name of s.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(value, name)) errors.push(`${pointer}: missing required \`${name}\``);
    }
    for (const [name, sub] of Object.entries(s.properties ?? {})) {
      if (Object.prototype.hasOwnProperty.call(value, name)) check(sub, value[name], `${pointer}/${name}`, root, errors);
    }
    if (s.additionalProperties === false) {
      for (const name of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(s.properties ?? {}, name)) {
          errors.push(`${pointer}: unexpected property \`${name}\``);
        }
      }
    }
  }
  if (s.if !== undefined) {
    const probe = [];
    check(s.if, value, pointer, root, probe);
    const branch = probe.length === 0 ? s.then : s.else;
    if (branch !== undefined) check(branch, value, pointer, root, errors);
  }
}

function validateTable(doc) {
  const errors = [];
  check(SCHEMA, doc, '', SCHEMA, errors);
  return errors;
}

/** Every keyword the schema uses, ignoring `properties`/`definitions` key names. */
function keywordsUsedBy(schema) {
  const seen = new Set();
  const walk = (node, insideNames) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach((n) => walk(n, false)); return; }
    for (const [key, value] of Object.entries(node)) {
      if (!insideNames) seen.add(key);
      walk(value, key === 'properties' || key === 'definitions');
    }
  };
  walk(schema, false);
  return [...seen].sort();
}

// ── the schema, and why it is not checked by the in-repo validator ──────────

test('the schema uses only keywords this file implements', () => {
  const unimplemented = keywordsUsedBy(SCHEMA).filter((k) => !IMPLEMENTED_KEYWORDS.includes(k));
  assert.deepEqual(unimplemented, [], `schema grew keywords the test validator does not implement: ${unimplemented}`);
});

test('the in-repo validator refuses this schema, by name, rather than half-checking it', () => {
  // Not a defect in either component. jsonschema.mjs is documented to refuse
  // what it does not implement, and `if` is what this schema is for. Asserted
  // so that a future widening of jsonschema.mjs is noticed here.
  // A real table, so the walk actually reaches `definitions/row` where the
  // conditional lives — a stub would fail on missing properties first and the
  // assertion would pass for the wrong reason.
  const { table } = derive('fallback-simple');
  const errs = inRepoValidate(SCHEMA, table);
  assert.ok(errs.length > 0, 'expected the in-repo validator to object');
  assert.ok(
    errs.some((e) => /unsupported keyword/.test(e.message)),
    `expected an "unsupported keyword" refusal, got ${JSON.stringify(errs)}`,
  );
});

test('the schema forbids a `fallback` row that names no target', () => {
  const { table } = derive('fallback-simple');
  assert.deepEqual(validateTable(table), []);

  const broken = structuredClone(table);
  broken.rows[0].to = null;
  broken.rows[0].profile = null;
  broken.rows[0].evidence = [];
  const errs = validateTable(broken);
  assert.ok(errs.length > 0, 'a fallback row with to=null must not validate');
  assert.ok(errs.some((e) => /\/to: expected object/.test(e)), errs.join('\n'));
});

test('the schema forbids a refusal row that names a target anyway', () => {
  const { table } = derive('not-observed');
  assert.deepEqual(validateTable(table), []);

  const broken = structuredClone(table);
  broken.rows[0].to = { cc: 'cc-fixture', freestanding: false, lto: 'none', ndebug: false, opt: '-O0', target: 'host' };
  broken.rows[0].profile = '-O0';
  const errs = validateTable(broken);
  assert.ok(errs.some((e) => /\/to: expected null/.test(e)), errs.join('\n'));
  assert.ok(errs.some((e) => /\/profile: expected null/.test(e)), errs.join('\n'));
});

test('the schema pins the three resolution words', () => {
  const { table } = derive('fallback-simple');
  const broken = structuredClone(table);
  broken.rows[0].resolution = 'probably-fine';
  const errs = validateTable(broken);
  assert.ok(errs.some((e) => /resolution: must be one of/.test(e)), errs.join('\n'));
});

// ── the branches ────────────────────────────────────────────────────────────

test('fallback: the highest surviving optimisation level is chosen, and cited', () => {
  const { status, table, stderr } = derive('fallback-simple');
  assert.equal(status, 0);
  assert.deepEqual(validateTable(table), []);
  assert.equal(table.counts.rows, 1);

  const row = table.rows[0];
  assert.equal(row.resolution, 'fallback');
  assert.equal(row.to.opt, '-O1', 'must not over-weaken to -O0 when -O1 was measured to hold');
  assert.equal(row.profile, '-O1');
  assert.deepEqual(row.lostSubjects, ['s-a']);
  assert.equal(row.evidence.length, 1);
  assert.equal(row.evidence[0].state, 'PRESENT');
  assert.equal(row.evidence[0].controlHeld, true);
  assert.match(stderr, /^rows=1 lost=1 lostByMachineOnly=0 control=0 byResolution=\{.*\}\n$/);
});

test('no-safe-target: every candidate was measured and every candidate lost', () => {
  const { status, table } = derive('no-safe-target');
  assert.equal(status, 0);
  assert.deepEqual(validateTable(table), []);
  assert.equal(table.counts.byResolution['no-safe-target'], 3);
  assert.equal(table.counts.byResolution['not-observed'], 0);

  const o2 = rowFor(table, 'p.beta', (r) => r.from.opt === '-O2');
  assert.equal(o2.resolution, 'no-safe-target');
  assert.deepEqual([...new Set(o2.rejected.map((x) => x.why))], ['measured-lost']);
  assert.deepEqual(o2.rejected.map((x) => x.config.opt), ['-O1', '-O0'], 'candidates must be tried strongest first');

  // The already-weakest row: "no-safe-target" with nothing rejected means
  // "there was nothing to try", which is a different sentence, so it is named.
  const o0 = rowFor(table, 'p.beta', (r) => r.from.opt === '-O0');
  assert.equal(o0.resolution, 'no-safe-target');
  assert.deepEqual(o0.rejected, []);
  assert.ok(table.anomalies.some((a) => a.startsWith('already-weakest:')), table.anomalies.join('\n'));
});

test('not-observed: a broken instrument and a missing cell are not a measured loss', () => {
  const { status, table } = derive('not-observed');
  assert.equal(status, 0);
  assert.deepEqual(validateTable(table), []);

  const row = table.rows[0];
  assert.equal(row.resolution, 'not-observed', 'a broken candidate must not be read as "everything was tried"');
  assert.equal(row.to, null);
  assert.equal(row.profile, null);
  assert.deepEqual(row.evidence, []);
  assert.deepEqual(row.rejected.map((x) => x.why), ['broken-measurement', 'absent-from-envelope']);
});

test('measured-absent: ABSENT is an observation, and it is not LOST', () => {
  const { status, table } = derive('measured-absent');
  assert.equal(status, 0);
  assert.deepEqual(validateTable(table), []);

  const row = table.rows[0];
  assert.deepEqual(row.rejected.map((x) => x.why), ['measured-absent']);
  assert.ok(!row.rejected.some((x) => x.why === 'measured-lost'), 'ABSENT must never be recorded as a loss');
  assert.equal(row.resolution, 'not-observed', 'no candidate held, and not every candidate was lost');
  assert.ok(table.anomalies.some((a) => a.startsWith('measured-absent-candidate:')), table.anomalies.join('\n'));
});

test('control cells are excluded, counted, and named — and cannot overwrite a measurement', () => {
  const { status, table } = derive('control-cells');
  assert.equal(status, 0);
  assert.deepEqual(validateTable(table), []);

  assert.equal(table.counts.cells, 6);
  assert.equal(table.counts.controlCells, 3);
  assert.equal(
    table.anomalies.filter((a) => a.startsWith('control-excluded:')).length,
    3,
    'every excluded control must be listed, not just counted',
  );

  // pce2 sits on the -O1 coordinates and reports BROKEN_MEASUREMENT. If it were
  // allowed into the index this row would read `not-observed`.
  const row = table.rows[0];
  assert.equal(row.resolution, 'fallback');
  assert.equal(row.to.opt, '-O1');
  for (const e of row.evidence) assert.ok(!e.cellId.includes('ctl='), `a control was cited as evidence: ${e.cellId}`);

  // A positive control that reports a healthy PRESENT did not control anything.
  assert.ok(table.anomalies.some((a) => a.startsWith('control-did-not-fail:')), table.anomalies.join('\n'));
});

test('two subjects: one holding subject is not enough, and the trap is really in the fixture', () => {
  const { status, table } = derive('two-subjects');
  assert.equal(status, 0);
  assert.deepEqual(validateTable(table), []);

  const delta = rowFor(table, 'p.delta');
  assert.equal(delta.resolution, 'not-observed');
  assert.equal(delta.to, null);
  assert.deepEqual(delta.lostSubjects, ['d-folded']);

  // The fixture must actually contain the trap: d-folded DOES hold at -O1, so a
  // generator that aggregated by property alone would have said `fallback` here.
  const envelope = ENVELOPES['two-subjects'];
  const folded = envelope.cells.find((c) => c.subject === 'd-folded' && c.config.opt === '-O1');
  assert.equal(folded.state, 'PRESENT');
  assert.equal(folded.measurement, 'OK');
  assert.deepEqual(
    delta.rejected.map((x) => `${x.config.opt}:${x.subject}:${x.why}`),
    ['-O1:d-live:absent-from-envelope', '-O0:d-live:absent-from-envelope'],
    'the row must be refused because of the unmeasured subject, and say which one',
  );

  // ...and the aggregation is not simply always refusing: with both subjects
  // measured, the same property shape resolves.
  const epsilon = rowFor(table, 'p.epsilon');
  assert.equal(epsilon.resolution, 'fallback');
  assert.equal(epsilon.to.opt, '-O1');
  assert.deepEqual(epsilon.evidence.map((e) => e.subject), ['e-one', 'e-two']);
});

test('dropping LTO is not a fallback, and a row that has only that is not resolved', () => {
  // The fixture offers a target that holds the property, reachable only by
  // dropping LTO. It is not taken, for two reasons that both live outside the
  // driver. observe-config.sh gives `full-prelink` and `full-backend` the same
  // compiler invocation and separates them by where the observer looks, so the
  // envelope's lto label is a build flag fused with an observation stage rather
  // than a build axis; and link-time optimisation is a whole-programme link
  // decision, while this fallback recompiles one translation unit. A row that
  // said "drop LTO" would name something the driver cannot do, on the strength
  // of evidence measured somewhere the recompile does not go.
  const { status, table } = derive('lto-weakening');
  assert.equal(status, 0);
  assert.deepEqual(validateTable(table), []);

  const row = table.rows[0];
  assert.equal(row.from.lto, 'thin-prelink');
  assert.equal(row.to, null);
  assert.equal(row.profile, null);
  assert.notEqual(row.resolution, 'fallback');
  assert.equal(
    table.anomalies.filter((a) => a.startsWith('lto-widened:')).length,
    0,
    'no row should need an lto-widened warning any more; lto is a fixed axis',
  );
});

test('an opt level off the ladder is not-observed, never no-safe-target', () => {
  // -Os is a real level this ladder does not rank, so no candidate can be
  // formed. Zero candidates is "we do not know what is weaker", and calling
  // that no-safe-target would report "everything weaker was measured and lost"
  // on the strength of never having looked. Extending OPT_ORDER would fill this
  // row in; no amount of measuring fills in a genuine no-safe-target.
  const { status, table } = derive('opt-off-ladder');
  assert.equal(status, 0);
  assert.deepEqual(validateTable(table), []);

  assert.equal(table.rows.length, 1);
  const row = table.rows[0];
  assert.equal(row.from.opt, '-Os');
  assert.equal(row.resolution, 'not-observed');
  assert.equal(row.to, null);
  assert.equal(row.profile, null);
  assert.ok(table.anomalies.some((a) => a.startsWith('opt-off-ladder:')), table.anomalies.join('\n'));
  assert.equal(
    table.counts.byResolution['no-safe-target'],
    0,
    'zero candidates must not be reported as "every candidate lost"',
  );
});

test('a LOST reported by a broken instrument gets no row, and does not trip the invariant', () => {
  // verdictFor() already refuses such a cell on the candidate side. If the row
  // side accepted it, the table would recommend a recompile on the strength of
  // a measurement it would not itself accept as evidence — and the exit-2
  // invariant, which wants every LOST cell accounted for, has to learn about
  // the exclusion or it turns a data condition into a crash.
  const { status, table } = derive('lost-under-broken-instrument');
  assert.equal(status, 0, 'an excused LOST cell must not read as an uncovered one');
  assert.deepEqual(validateTable(table), []);

  assert.equal(table.counts.lostCells, 2, 'the envelope still contains two LOST cells');
  assert.equal(table.counts.lostCellsUnderBrokenInstrument, 1);
  assert.equal(table.rows.length, 1, 'only the OK-measured LOST cell earns a row');
  assert.equal(table.rows[0].from.opt, '-O3');
  assert.ok(
    table.anomalies.some((a) => a.startsWith('lost-under-broken-instrument:') && a.includes('s-b+opt=O2+broken')),
    'the excluded cell must be named, not just counted: ' + table.anomalies.join('\n'),
  );
});

test('the table counts reconcile with the envelope it came from', () => {
  // byState and byMeasurement exist so a reader can check the table against the
  // envelope without opening the envelope. If they were derived from the rows
  // rather than from the cells they would agree with the table by construction
  // and check nothing.
  const { table, envelope } = deriveWithEnvelope('two-subjects');
  const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);
  assert.equal(sum(table.counts.byState), envelope.cells.length);
  assert.equal(sum(table.counts.byMeasurement), envelope.cells.length);
  assert.equal(table.counts.byState.LOST ?? 0, envelope.cells.filter((c) => c.state === 'LOST').length);
  assert.equal(table.counts.lostCells, table.counts.byState.LOST ?? 0);
});

test('non-monotonic survival is recorded rather than smoothed', () => {
  const { status, table } = derive('non-monotonic');
  assert.equal(status, 0);
  assert.deepEqual(validateTable(table), []);
  const flagged = table.anomalies.filter((a) => a.startsWith('non-monotonic:'));
  assert.equal(flagged.length, 1, table.anomalies.join('\n'));
  assert.match(flagged[0], /LOST at -O1 .* but PRESENT at -O2/);
});

test('a fixed axis is never varied', () => {
  const { table } = derive('fallback-simple');
  for (const row of table.rows) {
    if (!row.to) continue;
    for (const axis of ['cc', 'target', 'ndebug', 'freestanding', 'lto']) {
      assert.equal(row.to[axis], row.from[axis], `fallback moved the fixed axis ${axis}`);
    }
  }
  assert.deepEqual(table.policy.fixedAxes, ['cc', 'target', 'ndebug', 'freestanding', 'lto']);
  assert.deepEqual(table.policy.variableAxes, ['opt']);
  assert.equal(table.policy.subjectAggregation, 'all-subjects-of-the-property-must-hold');
});

// ── a wipe is held only when the machine code has it too ────────────────────

/** `ENVELOPES[name]` with `fn` applied to every cell, written out and derived. */
function deriveVariant(name, fn) {
  const doc = structuredClone(ENVELOPES[name]);
  doc.cells = doc.cells.map(fn);
  runCounter += 1;
  const path = join(WORK, `${runCounter}-variant-${name}.json`);
  writeFileSync(path, JSON.stringify(doc, null, 2));
  return derive(path);
}

test('a wipe the backend deletes at -O1 is not sent to -O1, and -O1 gets a row of its own', () => {
  const { status, table, stderr } = derive('wipe-lost-by-backend');
  assert.equal(status, 0, stderr);
  assert.deepEqual(validateTable(table), []);

  assert.deepEqual(table.rows.map((r) => [r.from.opt, r.resolution, r.profile]), [
    ['-O1', 'fallback', '-O0'],
    ['-O2', 'fallback', '-O0'],
    ['-O3', 'fallback', '-O0'],
  ]);
  const at = (opt) => table.rows.find((r) => r.from.opt === opt);
  assert.deepEqual(at('-O1').lostSubjects, ['w-a']);
  assert.deepEqual(at('-O1').rejected, []);
  // The rejected level keeps the reason it was measured to have.
  assert.deepEqual(at('-O2').rejected.map((x) => [x.config.opt, x.why]), [['-O1', 'measured-lost']]);
  assert.deepEqual(at('-O3').rejected.map((x) => [x.config.opt, x.why]), [['-O2', 'measured-lost'], ['-O1', 'measured-lost']]);

  // And the anomalies say it was the machine code that lost it, twice: once for
  // each row that could have gone to -O1.
  const lostThere = table.anomalies.filter((a) => a.startsWith('cell-note:') && a.includes('"opt":"-O1"'));
  assert.equal(lostThere.length, 2, table.anomalies.join('\n'));
  for (const a of lostThere) assert.match(a, /the machine code has lost the wipe; the IR reading was "PRESENT"/);

  // The evidence cites both readings of the cell it rests on.
  for (const row of table.rows) {
    assert.deepEqual(row.evidence, [{
      subject: 'w-a',
      cellId: 'w-a+opt=O0+ndebug=0+lto=none+target=host+free=0',
      state: 'PRESENT',
      measurement: 'OK',
      controlHeld: true,
      machine: { state: 'PRESENT', controlHeld: true, method: 'fixture-reading' },
    }]);
  }

  // Only the -O1 loss is news to a reader of the state column, so only it is named.
  const named = table.anomalies.filter((a) => a.startsWith('machine-loss:'));
  assert.equal(named.length, 1, table.anomalies.join('\n'));
  assert.match(named[0], /w-a\+opt=O1\+/);
  assert.match(named[0], /state=PRESENT/);

  assert.equal(table.counts.lostCells, table.counts.byState.LOST, 'lostCells still counts the state column');
  assert.equal(table.counts.lostCellsByMachineOnly, 1);
  assert.match(stderr, /^rows=3 lost=2 lostByMachineOnly=1 control=0 /);
  assert.equal(table.policy.wipeEvidence, 'ir-and-machine-code-must-both-hold');
  // Version 1 read the IR alone. A reader tells the two tables apart by this.
  assert.equal(table.generator.version, '2');
});

test('a wipe with only an IR reading never resolves to a level', () => {
  const { status, table } = derive('wipe-ir-only');
  assert.equal(status, 0);
  assert.deepEqual(validateTable(table), []);
  assert.equal(table.rows.length, 1, 'an unread machine column is not a loss, so -O1 earns no row');
  assert.equal(table.rows[0].resolution, 'not-observed');
  assert.equal(table.rows[0].to, null);
  assert.deepEqual(table.rows[0].rejected.map((x) => [x.config.opt, x.why]), [['-O1', 'not-observed'], ['-O0', 'not-observed']]);
  assert.equal(table.anomalies.filter((a) => a.startsWith('cell-note:') && /machine/.test(a)).length, 2, table.anomalies.join('\n'));
  assert.equal(table.counts.lostCellsByMachineOnly, 0);
});

test('a machine reading that was not made, or that its control does not back, is not a held wipe', () => {
  const readings = [
    { state: 'NOT_OBSERVED', controlHeld: null, method: 'fixture-reading', reason: 'the build failed' },
    { state: 'PRESENT', controlHeld: false, method: 'fixture-reading', reason: null },
    { state: 'PRESENT', controlHeld: null, method: 'fixture-reading', reason: null },
    { state: 'PRESENT', method: 'fixture-reading', reason: null },
    { state: 'KEPT', controlHeld: true, method: 'fixture-reading', reason: null },
    null,
  ];
  for (const machine of readings) {
    const { status, table } = deriveVariant('wipe-ir-only', (c) => ({ ...c, machine }));
    assert.equal(status, 0);
    assert.deepEqual(validateTable(table), []);
    assert.deepEqual(table.rows.map((r) => r.resolution), ['not-observed'], JSON.stringify(machine));
  }
});

test('a wipe lost in the machine code at every level is no-safe-target', () => {
  const { status, table } = derive('wipe-lost-everywhere');
  assert.equal(status, 0);
  assert.deepEqual(validateTable(table), []);
  assert.deepEqual(table.rows.map((r) => [r.from.opt, r.resolution]), [
    ['-O0', 'no-safe-target'], ['-O1', 'no-safe-target'], ['-O2', 'no-safe-target'],
  ]);
  assert.equal(table.counts.lostCellsByMachineOnly, 2);
});

test('every extractor the catalogue has for the IR is either the wipe\'s or on the settled list', () => {
  // A new one has to be put on a side on purpose. Until it is, it is read twice.
  const { extractors } = JSON.parse(readFileSync(join(dirname(SCHEMA_PATH), 'properties.json'), 'utf8'));
  const inIr = Object.keys(extractors).filter((name) => name.startsWith('ir.')).sort();
  assert.deepEqual([...IR_SETTLED_EXTRACTORS, WIPE_EXTRACTOR].sort(), inIr);
});

test('a cell whose extractor is not known to be settled by the IR needs both readings, and is named', () => {
  // build-envelope.py writes the manifest's extractor and "" when there is none.
  // A misspelling is in the same position: nothing in the cell says it is a guard.
  const cases = [
    [undefined, 'none'], ['', 'none'], [null, 'none'],
    ['ir.wipe-effect/2', '"not a plain name"'], ['IR.wipe-effect', '"IR.wipe-effect"'], [' ir.wipe-effect ', '" ir.wipe-effect "'],
    ['ir.guarded-call ', '"ir.guarded-call "'], ['ir.guarded-cal', '"ir.guarded-cal"'], ['elf.symbol-table', '"elf.symbol-table"'],
    ['/root/x/plugin.so', '"not a plain name"'],
  ];
  for (const [extractor, named] of cases) {
    const { status, table } = deriveVariant('wipe-ir-only', (c) => ({ ...c, extractor }));
    assert.equal(status, 0);
    assert.deepEqual(validateTable(table), []);
    assert.deepEqual(table.rows.map((r) => r.resolution), ['not-observed'], `extractor=${JSON.stringify(extractor)}`);
    const said = table.anomalies.filter((a) => a.startsWith('unknown-extractor:'));
    assert.equal(said.length, 1, table.anomalies.join('\n'));
    assert.ok(said[0].startsWith(`unknown-extractor: 3 cell(s), the first w-a+opt=O0+ndebug=0+lto=none+target=host+free=0, give the extractor as ${named}, `), said[0]);
    assert.equal(JSON.stringify(table).includes('/root/x'), false);

    const lost = deriveVariant('wipe-lost-by-backend', (c) => ({ ...c, extractor }));
    assert.deepEqual(lost.table.rows.map((r) => [r.from.opt, r.profile]), [['-O1', '-O0'], ['-O2', '-O0'], ['-O3', '-O0']]);
    assert.equal(lost.table.counts.lostCellsByMachineOnly, 1);
  }
  // The names on either list are not remarked on.
  for (const extractor of [WIPE_EXTRACTOR, ...IR_SETTLED_EXTRACTORS]) {
    const { table } = deriveVariant('wipe-ir-only', (c) => ({ ...c, extractor }));
    assert.deepEqual(table.anomalies.filter((a) => a.startsWith('unknown-extractor:')), [], extractor);
    assert.equal(table.rows[0].resolution, extractor === WIPE_EXTRACTOR ? 'not-observed' : 'fallback', extractor);
  }
});

test('a loss measured in the machine code is a loss whatever extractor the cell names', () => {
  // A wipe filed under a guard's extractor. The IR is taken at its word for a
  // guard, and that is no reason to send a build to where the code lost it.
  for (const extractor of IR_SETTLED_EXTRACTORS) {
    const { status, table } = deriveVariant('wipe-lost-by-backend', (c) => ({ ...c, extractor }));
    assert.equal(status, 0);
    assert.deepEqual(validateTable(table), []);
    assert.deepEqual(table.rows.map((r) => [r.from.opt, r.profile]), [['-O1', '-O0'], ['-O2', '-O0'], ['-O3', '-O0']], extractor);
    assert.equal(table.counts.lostCellsByMachineOnly, 1);
  }
});

test('a level measured twice is held only when both cells are, and lost when either is', () => {
  const machine = (state) => ({ state, controlHeld: true, method: 'fixture-reading', reason: null });
  // One more -O1 cell, on one side of the first by cellId and on the other in
  // the file, so that neither order can stand in for the other.
  const withSecond = (suffix, over, first = 'PRESENT') => {
    const doc = structuredClone(ENVELOPES['wipe-lost-by-backend']);
    const at = doc.cells.findIndex((c) => c.config.opt === '-O1');
    doc.cells[at] = { ...doc.cells[at], cellId: 'w-a+opt=O1+m', machine: machine(first) };
    doc.cells[suffix < 'm' ? 'push' : 'unshift']({ ...doc.cells[at], cellId: `w-a+opt=O1+${suffix}`, ...over });
    runCounter += 1;
    const path = join(WORK, `${runCounter}-second.json`);
    writeFileSync(path, JSON.stringify(doc));
    return derive(path);
  };
  for (const suffix of ['a', 'z']) {
    const why = (over, first) => {
      const { status, table } = withSecond(suffix, over, first);
      assert.equal(status, 0);
      assert.deepEqual(validateTable(table), []);
      const row = table.rows.find((r) => r.from.opt === '-O2');
      return { row, table, rejected: row.rejected.map((x) => [x.config.opt, x.why]) };
    };

    for (const over of [{ machine: machine('LOST') }, { state: 'LOST', machine: machine('LOST') }, { state: 'LOST', machine: machine('PRESENT') }]) {
      const { row, table, rejected } = why(over);
      assert.equal(row.profile, '-O0', `${suffix} ${JSON.stringify(over)}`);
      assert.deepEqual(rejected, [['-O1', 'measured-lost']]);
      // The same table must not send -O2 to a level it has a loss row for.
      assert.equal(table.rows.find((r) => r.from.opt === '-O1').profile, '-O0');
      // The two -O1 cells disagree about one level. That is no order between levels.
      assert.deepEqual(table.anomalies.filter((a) => a.startsWith('non-monotonic:')), []);
      assert.match(table.anomalies.find((a) => a.startsWith('duplicate-cell:')), /held only when all of them are/);
    }

    const unread = why({ machine: machine('NOT_OBSERVED') });
    assert.equal(unread.row.profile, '-O0');
    assert.deepEqual(unread.rejected, [['-O1', 'not-observed']]);
    // Measured lost once is measured lost, whichever of the two is read first.
    assert.deepEqual(why({ machine: machine('LOST') }, 'NOT_OBSERVED').rejected, [['-O1', 'measured-lost']]);

    // Both held: the level is good, and the evidence cites both.
    const both = why({});
    assert.equal(both.row.profile, '-O1');
    assert.deepEqual(both.row.evidence.map((e) => e.cellId), ['w-a+opt=O1+m', `w-a+opt=O1+${suffix}`].sort());
  }
});

test('two cells of a guard at one level are judged together as well', () => {
  const doc = structuredClone(ENVELOPES['fallback-simple']);
  const row = derive('fallback-simple').table.rows[0];
  const target = doc.cells.find((c) => c.config.opt === row.profile);
  doc.cells.push({ ...target, cellId: `${target.cellId}+rep=2`, state: 'LOST' });
  const path = join(WORK, 'guard-twice.json');
  writeFileSync(path, JSON.stringify(doc));
  const { status, table } = derive(path);
  assert.equal(status, 0);
  assert.notEqual(table.rows.find((r) => r.from.opt === row.from.opt).profile, row.profile);
});

test('a program that carries two properties is measured for each of them', () => {
  // The guard of the same program is PRESENT at -O1. The wipe was never measured
  // there, or it was measured lost, and neither is what the guard's cell says.
  const wipes = Object.fromEntries(ENVELOPES['wipe-lost-by-backend'].cells.map((c) => [c.config.opt, c]));
  const guard = (opt, state) => ({
    ...wipes[opt], cellId: `w-a+guard+opt=${opt.slice(1)}`, propertyId: 'p.guard', extractor: 'ir.guarded-call', state, machine: undefined,
  });
  const resolve = (cells, propertyId) => {
    const { table, exitCode } = deriveTable({ cells: cells.map((c) => JSON.parse(JSON.stringify(c))) }, { sourcePath: 'e.json', sourceSha256: '0' });
    assert.equal(exitCode, 0);
    assert.deepEqual(validateTable(table), []);
    const row = table.rows.find((r) => r.propertyId === propertyId && r.from.opt === '-O2');
    return { table, row, rejected: row?.rejected.map((x) => [x.config.opt, x.why]), cited: row?.evidence.map((e) => e.cellId) };
  };
  for (const order of [(l) => l, (l) => [...l].reverse()]) {
    const unmeasured = resolve(order([wipes['-O2'], guard('-O1', 'PRESENT'), guard('-O2', 'PRESENT'), wipes['-O0']]), 'p.wipe');
    assert.equal(unmeasured.row.profile, '-O0');
    assert.deepEqual(unmeasured.rejected, [['-O1', 'absent-from-envelope']]);
    assert.deepEqual(unmeasured.cited, [wipes['-O0'].cellId]);

    // The other way round: a wipe lost at -O1 is no reason against the guard.
    const all = order([wipes['-O2'], wipes['-O1'], wipes['-O0'], guard('-O2', 'LOST'), guard('-O1', 'PRESENT'), guard('-O0', 'PRESENT')]);
    const both = resolve(all, 'p.guard');
    assert.equal(both.row.profile, '-O1');
    assert.deepEqual(both.cited, ['w-a+guard+opt=O1']);
    assert.equal(resolve(all, 'p.wipe').row.profile, '-O0');
    // Nor are the two cells of one level a duplicate, or a wipe lost at -O1 and a
    // guard kept at -O2 an order.
    const above = resolve(order([wipes['-O2'], wipes['-O1'], wipes['-O0'], guard('-O2', 'PRESENT')]), 'p.wipe');
    for (const { table } of [both, above]) assert.deepEqual(table.anomalies.filter((a) => /^(duplicate-cell|non-monotonic):/.test(a)), []);
  }

  // Twice the same property is one, and the note says which property.
  const twice = resolve([wipes['-O2'], wipes['-O0'], { ...wipes['-O0'], cellId: 'w-a+opt=O0+rep=2' }, guard('-O0', 'PRESENT')], 'p.wipe');
  assert.deepEqual(twice.table.anomalies.filter((a) => a.startsWith('duplicate-cell:')).map((a) => a.split(' config=')[0]), ['duplicate-cell: subject=w-a property=p.wipe']);
});

test('a control that reports a loss is an alarm whatever its instrument column says', () => {
  const guard = ENVELOPES['fallback-simple'].cells.find((c) => c.state === 'LOST');
  const at = (opt, over = {}) => ({ ...guard, cellId: `e+opt=${opt.slice(1)}`, config: { ...guard.config, opt }, state: 'PRESENT', measurement: 'OK', controlHeld: true, ...over });
  const lost = at('-O2', { state: 'LOST' });
  const run = (control) => deriveTable({ cells: [lost, at('-O1'), ...control] }, { sourcePath: 'e.json', sourceSha256: '0' });
  assert.equal(run([]).exitCode, 0);
  for (const measurement of ['OK', 'BROKEN_MEASUREMENT', 'INVALID_CONTROL', 'UNSUPPORTED']) {
    const r = run([{ ...lost, cellId: 'e+opt=O2+ctl=1', measurement }]);
    assert.equal(r.exitCode, 2, measurement);
    assert.equal(r.table, null);
    assert.match(r.problems.join('\n'), /LOST cell e\+opt=O2\+ctl=1 .* it is a positive control, and a control is not supposed to measure a loss/);
  }
  assert.equal(run([{ ...lost, cellId: 'e+opt=O2+ctl=1', state: 'NOT_OBSERVED', measurement: 'INVALID_CONTROL' }]).exitCode, 0);
});

test('one level measured lost and one not measured is not-observed, on either side', () => {
  // "No safe target" says every candidate was tried. One that was tried and one
  // that was not is the case where the two words are easiest to confuse.
  const at = (opt) => ENVELOPES['no-safe-target'].cells.find((c) => c.config.opt === opt && c.state === 'LOST');
  const cell = (opt, over = {}) => ({ ...at('-O2'), cellId: `s-a+opt=${opt.slice(1)}`, config: { ...at('-O2').config, opt }, ...over });
  const resolve = (cells) => {
    const { table } = deriveTable({ cells }, { sourcePath: 'e.json', sourceSha256: '0' });
    const row = table.rows.find((r) => r.from.opt === '-O2');
    return [row.resolution, row.rejected.map((x) => [x.config.opt, x.why])];
  };
  const broken = { state: 'NOT_OBSERVED', measurement: 'BROKEN_MEASUREMENT', controlHeld: null };
  assert.deepEqual(resolve([cell('-O2'), cell('-O1'), cell('-O0')]), ['no-safe-target', [['-O1', 'measured-lost'], ['-O0', 'measured-lost']]]);
  assert.deepEqual(resolve([cell('-O2'), cell('-O1'), cell('-O0', broken)]), ['not-observed', [['-O1', 'measured-lost'], ['-O0', 'broken-measurement']]]);
  assert.deepEqual(resolve([cell('-O2'), cell('-O1', broken), cell('-O0')]), ['not-observed', [['-O1', 'broken-measurement'], ['-O0', 'measured-lost']]]);
  assert.deepEqual(resolve([cell('-O2'), cell('-O1')]), ['not-observed', [['-O1', 'measured-lost'], ['-O0', 'absent-from-envelope']]]);
});

test('a cell that is not where it says it is makes no table', () => {
  // The loss at -O1 is in the file each time, and the table must not send -O2
  // there because the cell was filed under a name nobody looks up.
  const second = (over, config = {}) => {
    const doc = structuredClone(ENVELOPES['wipe-lost-by-backend']);
    const kept = doc.cells.find((c) => c.config.opt === '-O1');
    kept.machine = { state: 'PRESENT', controlHeld: true, method: 'fixture-reading', reason: null };
    doc.cells.push({ ...kept, cellId: 'w-b+opt=O1', subject: 'w-b', state: 'LOST', ...over, config: { ...kept.config, ...config } });
    runCounter += 1;
    const path = join(WORK, `${runCounter}-second.json`);
    writeFileSync(path, JSON.stringify(doc));
    return derive(path);
  };
  const good = second({});
  assert.equal(good.status, 0, good.stderr);
  assert.notEqual(good.table.rows.find((r) => r.from.opt === '-O2').profile, '-O1');

  const NO = undefined;
  for (const [over, config, said] of [
    [{}, { target: NO, tgt: 'host' }, /config\.target is not a plain name; config has 1 key\(s\)/],
    [{}, { ndebug: 'false' }, /config\.ndebug is not true or false/],
    [{}, { freestanding: 0 }, /config\.freestanding is not true or false/],
    [{}, { march: 'x' }, /config has 1 key\(s\) that are no axis/],
    [{}, { opt: '-O1 ' }, /config\.opt is not a plain name/],
    [{}, { cc: '/usr/bin/clang-18' }, /config\.cc is not a plain name/],
    [{}, { cc: 'C:\\\\llvm\\\\clang.exe' }, /config\.cc is not a plain name/],
    [{ propertyId: 'p.wipe ' }, {}, /propertyId is not a plain name/],
    [{ propertyId: 'p.wip\u0435' }, {}, /propertyId is not a plain name/],
    [{ propertyId: NO }, {}, /propertyId is not a plain name/],
    [{ subject: '/home/u/x.c' }, {}, /subject is not a plain name/],
    [{ cellId: '/home/u/x.c' }, {}, /cellId is not a plain name/],
    [{ state: 'lost' }, {}, /state is not a state word/],
    [{ state: '/home/u/state' }, {}, /state is not a state word/],
    [{ measurement: '/home/u/m' }, {}, /measurement is not a state word/],
    [{ machine: { state: '/home/u/state', controlHeld: true } }, {}, /machine\.state is not a state word/],
    [{ controlHeld: '/home/u/held' }, {}, /controlHeld is not true, false or null/],
    [{ machine: { state: 'PRESENT', controlHeld: '/home/u/held' } }, {}, /machine\.controlHeld is not true, false or null/],
    // A loss that is written down where the generator does not look for it.
    ...['LOST', 3, true, [{ state: 'LOST', controlHeld: true }]].map((machine) => [{ machine }, {}, /machine is not an object or null/]),
    [{ machine: { state: 'LOST', controlheld: true } }, {}, /machine has 1 key\(s\) other than controlHeld, method, reason, state/],
    [{ machine: { State: 'LOST', controlHeld: true } }, {}, /machine has 1 key\(s\) .*; machine\.state is not a state word/],
    [{ machine: {} }, {}, /machine\.state is not a state word/],
  ]) {
    const { status, stderr, outPath } = second(over, config);
    assert.equal(status, 3, stderr);
    assert.equal(existsSync(outPath), false);
    assert.match(stderr, said);
    assert.match(stderr, /cells\[\d+\]: /, 'the cell is named by its place');
    assert.equal(stderr.includes('/home/u'), false);
  }

  const asGiven = (cells) => deriveTable({ cells }, { sourcePath: 'e.json', sourceSha256: '0' });
  for (const cell of [null, 'x', [], 7, { ...ENVELOPES['wipe-lost-by-backend'].cells[0], config: undefined }]) {
    const r = asGiven([...ENVELOPES['wipe-lost-by-backend'].cells, cell]);
    assert.equal(r.exitCode, 3);
    assert.equal(r.table, null);
  }
});

test('no path the envelope gives as its own version reaches the table', () => {
  const doc = { ...ENVELOPES['fallback-simple'], schemaVersion: '/home/u/envelope-v0' };
  const { table } = deriveTable(doc, { sourcePath: 'e.json', sourceSha256: '0' });
  assert.equal(table.source.schemaVersion, null);
  assert.equal(JSON.stringify(table).includes('/home/u'), false);
});

test('the time to name unknown extractors grows with the cells and not with their square', () => {
  // Copying the list for each cell made four times the cells twelve times the
  // work. Processor time and not the clock, and the better of two runs each.
  const [cell] = ENVELOPES['wipe-lost-by-backend'].cells;
  const cost = (n) => {
    const cells = Array.from({ length: n }, (_, i) => ({ ...cell, extractor: '', cellId: `c${i}`, subject: `s${i}` }));
    const started = process.cpuUsage();
    const { table } = deriveTable({ cells }, { sourcePath: 'e.json', sourceSha256: '0' });
    const { user } = process.cpuUsage(started);
    assert.ok(table.anomalies.some((a) => a.startsWith(`unknown-extractor: ${n} cell(s), the first c0,`)));
    return user;
  };
  const small = Math.min(cost(10000), cost(10000));
  const large = Math.min(cost(40000), cost(40000));
  assert.ok(large < 8 * small, `${Math.round(small / 1000)} ms for 10000 cells and ${Math.round(large / 1000)} ms for 40000`);
});

test('no path the envelope gives as a method reaches the table', () => {
  for (const method of ['/root/x/objdump', 'with /root/x/objdump', '</root/x/objdump>', 'C:\\Users\\u\\objdump.exe', '../x/objdump', 7]) {
    const { status, table } = deriveVariant('wipe-lost-by-backend', (c) => ({ ...c, machine: { ...c.machine, method } }));
    assert.equal(status, 0);
    assert.deepEqual(validateTable(table), []);
    for (const row of table.rows) assert.deepEqual(row.evidence[0].machine, { state: 'PRESENT', controlHeld: true, method: 'unstated' });
    assert.equal(table.anomalies.filter((a) => a.startsWith('method-not-quoted:')).length, 4, 'one for each cell');
    assert.equal(/objdump/.test(JSON.stringify(table)), false);
  }
  // A missing name is `unstated` too, and there is nothing to say about it.
  const { table } = deriveVariant('wipe-lost-by-backend', (c) => ({ ...c, machine: { state: c.machine.state, controlHeld: true } }));
  assert.equal(table.rows[0].evidence[0].machine.method, 'unstated');
  assert.deepEqual(table.anomalies.filter((a) => a.startsWith('method-not-quoted:')), []);
});

test('a machine reading that did not measure a loss is not taken for one', () => {
  const { status, table, stderr } = derive('wipe-machine-conflicts');
  assert.equal(status, 0, `a machine reading on a ctl= cell must not trip the lost-cell invariant: ${stderr}`);
  assert.deepEqual(validateTable(table), []);

  // LOST under a control that was lost too is a broken reading: no row from
  // -O1, and -O1 is refused as unread rather than as lost.
  assert.deepEqual(table.rows.map((r) => [r.propertyId, r.from.opt, r.profile]), [
    ['p.guard', '-O2', '-O1'],
    ['p.wipe', '-O2', '-O0'],
  ]);
  const wipe = rowFor(table, 'p.wipe');
  assert.deepEqual(wipe.rejected.map((x) => [x.config.opt, x.why]), [['-O1', 'not-observed']]);
  assert.equal(table.counts.lostCellsByMachineOnly, 0);

  // The guard is settled by its IR extractor: it needs no reading of the machine
  // code, and its evidence says nothing of one.
  assert.equal('machine' in rowFor(table, 'p.guard').evidence[0], false);

  // IR LOST and machine PRESENT: a table takes the stricter one, and says which
  // two readings it had. What it says about them has to be possible: clang turns
  // a small memset into a store the IR extractor does not count.
  const clash = table.anomalies.filter((a) => a.startsWith('machine-contradicts-ir:'));
  assert.equal(clash.length, 1, table.anomalies.join('\n'));
  assert.match(clash[0], /w-a\+opt=O2\+ndebug=0\+lto=none\+target=host\+free=0 /);
  assert.match(clash[0], /can be missing from its count and still be in the code/);
  assert.match(clash[0], /the loss stands/);
  // A guard's IR reading is the whole answer, so nothing can contradict it.
  const guard = deriveVariant('fallback-simple', (c) => ({ ...c, machine: { state: 'PRESENT', controlHeld: true, method: 'fixture-reading' } }));
  assert.equal(guard.status, 0);
  assert.deepEqual(guard.table.anomalies.filter((a) => a.startsWith('machine-contradicts-ir:')), []);

  // The control for the IR observer shows its machine state and is not judged by it.
  const ctl = table.anomalies.filter((a) => a.startsWith('control-excluded:'));
  assert.equal(ctl.length, 1, table.anomalies.join('\n'));
  assert.match(ctl[0], / machine=LOST /);
});

test('a machine-code loss counts whatever the IR reading said', () => {
  // The two instruments are separate builds. A cell whose IR reading is ABSENT,
  // or whose IR observer broke, still lost the wipe if the machine code lost it.
  for (const over of [
    { state: 'ABSENT' },
    { state: 'NOT_APPLICABLE' },
    { state: 'NOT_OBSERVED', measurement: 'BROKEN_MEASUREMENT', controlHeld: null },
    { state: 'LOST', measurement: 'BROKEN_MEASUREMENT', controlHeld: null },
  ]) {
    const { status, table } = deriveVariant('wipe-lost-by-backend', (c) => (c.config.opt === '-O1' ? { ...c, ...over } : c));
    assert.equal(status, 0);
    assert.deepEqual(validateTable(table), []);
    assert.deepEqual(table.rows.map((r) => [r.from.opt, r.profile]), [['-O1', '-O0'], ['-O2', '-O0'], ['-O3', '-O0']], JSON.stringify(over));
    assert.deepEqual(table.rows[1].rejected.map((x) => x.why), ['measured-lost']);
    // It has a row, so it is not also filed as a loss nobody measured.
    assert.equal(table.counts.lostCellsByMachineOnly, 1, JSON.stringify(over));
    assert.equal(table.counts.lostCellsUnderBrokenInstrument, 0, JSON.stringify(over));
  }
});

test('survival that comes back at a higher level in the machine code is recorded', () => {
  const { table } = deriveVariant('wipe-lost-by-backend', (c) => (c.config.opt === '-O2'
    ? { ...c, state: 'PRESENT', machine: { ...c.machine, state: 'PRESENT' } } : c));
  const flagged = table.anomalies.filter((a) => a.startsWith('non-monotonic:'));
  assert.equal(flagged.length, 1, table.anomalies.join('\n'));
  assert.match(flagged[0], /LOST at -O1 .* but PRESENT at -O2/);
});

test('the non-monotonic note compares machine code with machine code', () => {
  const noted = (at) => deriveVariant('wipe-lost-by-backend', (c) => ({ ...c, ...at[c.config.opt] }))
    .table.anomalies.filter((a) => a.startsWith('non-monotonic:'));
  const lost = { state: 'LOST', controlHeld: true, method: 'fixture-reading', reason: null };
  const kept = { ...lost, state: 'PRESENT' };

  // Back in the IR at -O2 and still not in the machine code: nothing came back.
  assert.deepEqual(noted({ '-O1': { state: 'LOST', machine: lost }, '-O2': { state: 'PRESENT', machine: lost } }), []);
  // Lost in the machine code at -O0, and nobody read the machine code at -O1.
  assert.deepEqual(noted({ '-O0': { machine: lost }, '-O1': { state: 'PRESENT', machine: null } }), []);
  // A machine-code loss counts here too when the IR observer broke at that level.
  const broken = { state: 'NOT_OBSERVED', measurement: 'BROKEN_MEASUREMENT', controlHeld: null, machine: lost };
  const flagged = noted({ '-O0': broken, '-O1': { state: 'PRESENT', machine: kept } });
  assert.equal(flagged.length, 1, flagged.join('\n'));
  assert.match(flagged[0], /LOST at -O0 .* but PRESENT at -O1/);
});

test('verdictFor holds a wipe in exactly one combination of its readings', () => {
  const states = ['PRESENT', 'ABSENT', 'LOST', 'REINTRODUCED', 'NOT_APPLICABLE', 'NOT_OBSERVED'];
  const controls = [true, false, null];
  let held = 0;
  let cases = 0;
  for (const measurement of ['OK', 'UNSUPPORTED', 'BROKEN_MEASUREMENT']) {
    for (const state of states) {
      for (const controlHeld of controls) {
        for (const machineState of ['PRESENT', 'LOST', 'NOT_OBSERVED']) {
          for (const machineControl of controls) {
            const cell = {
              extractor: 'ir.wipe-effect', state, measurement, controlHeld,
              machine: { state: machineState, controlHeld: machineControl, method: 'fixture-reading', reason: null },
            };
            const v = verdictFor(cell);
            cases += 1;
            if (v.held) {
              held += 1;
              assert.deepEqual([measurement, state, controlHeld, machineState, machineControl], ['OK', 'PRESENT', true, 'PRESENT', true]);
            } else if (machineState === 'LOST' && machineControl === true) {
              assert.equal(v.why, 'measured-lost');
            }
            // Under a guard extractor nothing has to be confirmed, and a loss is one all the same.
            const guard = verdictFor({ ...cell, extractor: 'ir.guarded-call' });
            assert.equal(guard.held, measurement === 'OK' && state === 'PRESENT' && controlHeld === true
              && !(machineState === 'LOST' && machineControl === true));
          }
        }
      }
    }
  }
  assert.equal(cases, 486);
  assert.equal(held, 1);
});

test('the schema refuses evidence whose machine reading is not a held PRESENT', () => {
  const { table } = derive('wipe-lost-by-backend');
  for (const machine of [
    { state: 'LOST', controlHeld: true, method: 'fixture-reading' },
    { state: 'PRESENT', controlHeld: false, method: 'fixture-reading' },
    { state: 'PRESENT', method: 'fixture-reading' },
    null,
  ]) {
    const broken = structuredClone(table);
    broken.rows[0].evidence[0].machine = machine;
    assert.ok(validateTable(broken).some((e) => /evidence\/0\/machine/.test(e)), JSON.stringify(machine));
  }
});

test('the schema refuses a table that does not say how its wipes were read', () => {
  const { table } = derive('wipe-lost-by-backend');
  for (const drop of [
    (t) => { delete t.policy.wipeEvidence; },
    (t) => { t.policy.wipeEvidence = 'ir-only'; },
    (t) => { delete t.counts.lostCellsByMachineOnly; },
  ]) {
    const broken = structuredClone(table);
    drop(broken);
    assert.notDeepEqual(validateTable(broken), [], String(drop));
  }
});

// ── the two loud exits ──────────────────────────────────────────────────────

test('exit 3 when not one cell is usable, and nothing is written', () => {
  const { status, stderr, outPath } = derive('all-broken');
  assert.equal(status, 3);
  assert.equal(existsSync(outPath), false, 'exit 3 must not leave a table behind');
  assert.match(stderr, /measurement="OK"/);
  assert.match(stderr, /measurementOK=0/);
});

test('exit 2 when a LOST cell exists that no row accounts for, and nothing is written', () => {
  const { status, stderr, outPath } = derive('lost-control-cell');
  assert.equal(status, 2);
  assert.equal(existsSync(outPath), false, 'exit 2 must not leave a partial table behind');
  assert.match(stderr, /produced no row/);
  assert.match(stderr, /ctl=pce1-plugin-absent/, 'the uncovered cell must be named, not counted');
  assert.match(stderr, /uncovered=1/);
});

test('a missing envelope is exit 3, not a cheerful empty table', () => {
  const outPath = join(WORK, 'never-written.json');
  const r = spawnSync(process.execPath, [TOOL, '--envelope', join(WORK, 'no-such-envelope.json'), '--out', outPath], { encoding: 'utf8' });
  assert.equal(r.status, 3);
  assert.equal(existsSync(outPath), false);
  assert.match(r.stderr, /cannot read envelope/);
});

test('a wrong command line is exit 1', () => {
  for (const argv of [[], ['--envelope', writeEnvelope('fallback-simple')], ['--wat']]) {
    const r = spawnSync(process.execPath, [TOOL, ...argv], { encoding: 'utf8' });
    assert.equal(r.status, 1, `expected usage failure for ${JSON.stringify(argv)}`);
    assert.match(r.stderr, /usage: derive-fallback-table\.mjs/);
  }
});

test('paths are arguments, not constants', () => {
  const src = readFileSync(TOOL, 'utf8');
  assert.ok(!/_results[\\/]envelope/.test(src), 'the generator must not hard-code the envelope location');
});

// ── determinism and total coverage of the fixtures ──────────────────────────

test('two runs of the same envelope produce identical bytes', () => {
  for (const name of ['fallback-simple', 'two-subjects', 'control-cells', 'no-safe-target']) {
    // The *same* envelope file for both runs, not two copies of the same
    // content. `source.path` names the envelope relative to the table, so two
    // copies at two paths are two different inputs and would fail this for a
    // reason that has nothing to do with determinism.
    const input = writeEnvelope(name);
    const a = join(WORK, `det-a-${name}.json`);
    const b = join(WORK, `det-b-${name}.json`);
    const ra = derive(input, { out: a });
    const rb = derive(input, { out: b });
    assert.equal(ra.status, 0);
    assert.equal(rb.status, 0);
    assert.equal(readFileSync(a, 'utf8'), readFileSync(b, 'utf8'), `${name} is not byte-stable`);
    assert.equal(ra.stderr, rb.stderr, `${name} summary line is not stable`);
  }
});

test('every fixture is exercised, and every table produced validates', () => {
  const exercised = [];
  for (const name of FIXTURE_NAMES) {
    const { status, table } = derive(name);
    exercised.push(name);
    if (status === 0) {
      assert.ok(table, `${name} exited 0 but wrote no table`);
      assert.deepEqual(validateTable(table), [], `${name} does not validate`);
      const sum = table.counts.byResolution.fallback
        + table.counts.byResolution['no-safe-target']
        + table.counts.byResolution['not-observed'];
      assert.equal(sum, table.counts.rows, `${name}: byResolution does not add up to rows`);
    } else {
      assert.ok([2, 3].includes(status), `${name} exited ${status}, which is not a defined outcome`);
    }
  }
  // The counting contract this repository keeps re-learning: a loop that
  // silently iterated over nothing must not be able to pass.
  assert.equal(exercised.length, FIXTURE_NAMES.length);
  assert.ok(exercised.length >= 10);
});

test('all three resolution words are reached by the fixture set', () => {
  const seen = new Set();
  for (const name of FIXTURE_NAMES) {
    const { table } = derive(name);
    for (const r of table?.rows ?? []) seen.add(r.resolution);
  }
  assert.deepEqual([...seen].sort(), ['fallback', 'no-safe-target', 'not-observed']);
});

// ── the real envelope, when this machine happens to have one ────────────────

test('the measured envelope', () => {
  // No skip: the file is tracked. An absent file is a failure here, because a
  // missing record is exactly what the old skip let pass unseen.
  assert.ok(existsSync(REAL_ENVELOPE), 'compiler/llvm-pass/data/envelope.json is missing from the checkout');
  const { status, table, stderr } = derive(REAL_ENVELOPE);
  assert.equal(status, 0, stderr);
  assert.deepEqual(validateTable(table), []);

  assert.equal(table.counts.cells, table.source.cells);
  assert.equal(table.counts.rows, table.rows.length);
  assert.ok(table.counts.controlCells >= 2, 'the two observer silent-failure controls must be excluded and counted');

  // The conservative aggregation must actually bite on real data: authz
  // .failclosed is carried by two programs and the second is measured on one
  // target only, so some rows cannot be resolved. If this ever reads zero, the
  // aggregation has quietly become "any subject will do".
  assert.ok(
    table.counts.byResolution['not-observed'] > 0,
    'no row is `not-observed` — check that aggregation still requires every subject',
  );
  // The exact counts, so that a change to the rule shows here and not only in a
  // table somebody reads later. Regenerating the envelope is meant to stop here.
  assert.deepEqual(table.counts.byResolution, { fallback: 13, 'no-safe-target': 0, 'not-observed': 6 });
  for (const row of table.rows) {
    if (row.resolution !== 'fallback') {
      const allLost = row.rejected.every((x) => x.why === 'measured-lost');
      assert.equal(row.resolution, allLost && row.from.opt.match(/^-O[0-3]$/) ? 'no-safe-target' : 'not-observed');
      continue;
    }
    assert.ok(row.evidence.length >= 1);
    for (const e of row.evidence) {
      assert.equal(e.state, 'PRESENT');
      assert.equal(e.measurement, 'OK');
      assert.equal(e.controlHeld, true);
    }
  }

  // No wipe is sent to a level on the IR reading alone. Written against the
  // envelope's own extractor column so that it holds with and without machine
  // readings in the file.
  const envelope = JSON.parse(readFileSync(REAL_ENVELOPE, 'utf8'));
  const wipes = new Set(envelope.cells.filter((c) => c.extractor === 'ir.wipe-effect').map((c) => c.propertyId));
  assert.deepEqual([...wipes], ['erasure.wipe']);
  const wipeRows = table.rows.filter((r) => wipes.has(r.propertyId));
  assert.ok(wipeRows.length > 0, 'the envelope no longer loses a wipe anywhere, so this checks nothing');
  for (const row of wipeRows) {
    for (const e of row.evidence) assert.equal(e.machine?.state, 'PRESENT', `${row.from.opt} rests on ${e.cellId} without a machine reading`);
  }
  // The clear that -O2 loses is lost at -O1 as well, in the machine code. So no
  // wipe row names -O1, and -O1 is a row of its own.
  assert.ok(wipeRows.some((r) => r.from.opt === '-O1' && r.resolution === 'fallback'), 'no row says that -O1 loses the wipe');
  for (const row of wipeRows.filter((r) => r.resolution === 'fallback')) assert.equal(row.to.opt, '-O0', row.from.opt);
});
