// `fallback.profile: "auto"` for the ids a policy can really name.
//
// The table here is NOT written by hand. fallback-auto.test.mjs writes its tables
// under catalogue ids (`survive.authorization-check`), which is how `auto` stayed
// green while the real envelope files the same cells under `authz.failclosed` and
// no accepted policy could resolve. So the table is derived from the envelope in
// the tree by the tool that derives it, and the ids are checked against both files.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { normalise } from '../lib/cmdline.mjs';
import { resolveAutoProfile } from '../lib/fallback.mjs';
import { MEASURED_PROPERTY_IDS, measuredIdsFor } from '../lib/measured-property-ids.mjs';
import { findAbsolutePaths } from '../lib/paths.mjs';
import { deriveTable } from '../tools/derive-fallback-table.mjs';

const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const ENVELOPE_TEXT = read('../../llvm-pass/data/envelope.json');
const ENVELOPE = JSON.parse(ENVELOPE_TEXT);
const CATALOGUE = JSON.parse(read('../../schema/properties.json'));

const derived = () => deriveTable(ENVELOPE, {
  sourcePath: 'envelope.json',
  sourceSha256: createHash('sha256').update(ENVELOPE_TEXT).digest('hex'),
}).table;

/** Resolve against the derived table, or against what `edit` made of it. */
function resolveWith(t, requested, argv, edit = () => {}) {
  const root = mkdtempSync(join(tmpdir(), 'vg-measured-ids-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const table = derived();
  edit(table);
  writeFileSync(join(root, 'table.json'), JSON.stringify(table));
  writeFileSync(join(root, 'envelope.json'), ENVELOPE_TEXT);
  const r = resolveAutoProfile({ tablePath: 'table.json', requested, normalised: normalise(argv, { mode: 'c' }), root });
  assert.deepEqual(findAbsolutePaths(r.record), [], 'an absolute path reached the record');
  return r;
}

const at = (level, ...more) => ['-c', 'a.c', level, ...more];

// ---------------------------------------------------------------------------
// The map against the two files it translates between
// ---------------------------------------------------------------------------

test('every must-survive property of the catalogue is a key of the map, measured or not', () => {
  const ids = CATALOGUE.properties.filter((p) => p.kind === 'must-survive').map((p) => p.id).sort();
  assert.deepEqual(Object.keys(MEASURED_PROPERTY_IDS).sort(), ids);
});

test('every mapped id is still in the envelope, read with the extractor the catalogue names', () => {
  for (const [id, pairs] of Object.entries(MEASURED_PROPERTY_IDS)) {
    const extractor = CATALOGUE.properties.find((p) => p.id === id).extractor;
    for (const p of pairs) {
      assert.equal(p.extractor, extractor, `${id} is read with ${extractor} and ${p.id} is mapped to it with ${p.extractor}`);
      const cells = ENVELOPE.cells.filter((c) => c.propertyId === p.id);
      assert.ok(cells.length > 0, `${id} is mapped to ${p.id} and the envelope has no such cell`);
      for (const c of cells) assert.equal(c.extractor, extractor, `${c.cellId} was read with ${c.extractor}`);
    }
  }
});

test('the envelope still says what the ndebug.failclosed rule rests on', () => {
  const cells = ENVELOPE.cells.filter((c) => c.propertyId === 'ndebug.failclosed');
  const state = (ndebug) => [...new Set(cells.filter((c) => c.config.ndebug === ndebug && c.state !== 'NOT_APPLICABLE').map((c) => c.state))];
  assert.deepEqual(state(true), ['ABSENT'], 'some level keeps an assertion in an NDEBUG build, so the refusal is no longer right');
  assert.deepEqual(state(false), ['PRESENT'], 'a build without NDEBUG can lose this, so it has to be asked for there too');
});

// ---------------------------------------------------------------------------
// Resolving, on the derived table
// ---------------------------------------------------------------------------

test('survive.secure-wipe resolves on the table derived from the real envelope', (t) => {
  // -O1 as well: the wipe is in the IR there and not in the machine code.
  for (const level of ['-O1', '-O2', '-O3']) {
    const lost = resolveWith(t, ['survive.secure-wipe'], at(level));
    assert.equal(lost.profile, '-O0', lost.detail);
  }
  const r = resolveWith(t, ['survive.secure-wipe'], at('-O2'));
  assert.equal(r.ok, true, r.detail);
  assert.equal(r.record.envelopeCheck, 'matched');
  assert.deepEqual(r.record.rows.map(({ propertyId, matchedAs, measuredOn }) => ({ propertyId, matchedAs, measuredOn })), [
    { propertyId: 'erasure.wipe', matchedAs: ['survive.secure-wipe'], measuredOn: ['erasure'] },
  ]);
});

test('an authorization check takes the level that keeps both programs measured under its id, and says which', (t) => {
  // authz-live keeps its guard at every level. authz-folded does not, and the
  // level has to be the one that keeps it.
  for (const level of ['-O1', '-O2', '-O3']) {
    const r = resolveWith(t, ['survive.authorization-check'], at(level));
    assert.equal(r.ok, true, r.detail);
    assert.equal(r.profile, '-O0');
    assert.deepEqual(r.record.rows[0].measuredOn, ['authz-folded', 'authz-live']);
  }
});

test('a row that quotes only one of the programs of its id is refused', (t) => {
  const keepOnly = (subject) => (table) => {
    for (const row of table.rows) if (row.propertyId === 'authz.failclosed') row.evidence = row.evidence.filter((e) => e.subject === subject);
  };
  for (const [subject, missing] of [['authz-live', /authz-folded/], ['authz-folded', /authz-live/]]) {
    const r = resolveWith(t, ['survive.authorization-check'], at('-O2'), keepOnly(subject));
    assert.equal(r.reason, 'fallback-row-subject-not-covered', subject);
    assert.match(r.detail, missing);
  }
  const none = resolveWith(t, ['survive.authorization-check'], at('-O2'), keepOnly('nobody'));
  assert.equal(none.reason, 'fallback-row-subject-not-covered');
  assert.match(none.detail, /cites no program/);
});

test('evidence that is not a held reading of the property covers nobody', (t) => {
  for (const spoiled of [{ controlHeld: false }, { state: 'ABSENT' }, { measurement: 'NOT_MEASURED' }]) {
    const r = resolveWith(t, ['survive.secure-wipe'], at('-O2'), (table) => {
      for (const row of table.rows) for (const e of row.evidence) Object.assign(e, spoiled);
    });
    assert.equal(r.reason, 'fallback-row-subject-not-covered', JSON.stringify(spoiled));
  }
});

test('a program the table only lists as lost, or as rejected, still has to be covered', (t) => {
  // In a row for another configuration, so that nothing in the row itself says it.
  for (const mention of [{ lostSubjects: ['wipe-in-a-loop'] }, { rejected: [{ subject: 'wipe-in-a-loop' }] }]) {
    const r = resolveWith(t, ['survive.secure-wipe'], at('-O2'), (table) => {
      const other = structuredClone(table.rows.find((row) => row.propertyId === 'erasure.wipe'));
      table.rows.push({ ...other, from: { ...other.from, ndebug: true, target: 'elsewhere' }, ...mention });
    });
    assert.equal(r.reason, 'fallback-row-subject-not-covered', JSON.stringify(mention));
    assert.match(r.detail, /wipe-in-a-loop/);
  }
});

test('-O is -O1, for the build and for the row that is looked up', (t) => {
  for (const id of ['survive.authorization-check', 'survive.secure-wipe']) {
    const r = resolveWith(t, [id], at('-O'));
    assert.equal(r.profile, '-O0', r.detail);
    assert.equal(r.record.rows[0].from.opt, '-O1');
  }
  // Nothing is lost at -O0, so no row is about it.
  assert.equal(resolveWith(t, ['survive.secure-wipe'], at('-O0')).reason, 'fallback-no-matching-row');
});

test('a fail-closed branch resolves without NDEBUG and is refused with it', (t) => {
  const plain = resolveWith(t, ['survive.fail-closed-branch'], at('-O2'));
  assert.equal(plain.ok, true, plain.detail);
  assert.equal(plain.profile, '-O0');
  // Defined, and defined where the driver does not look inside.
  for (const flag of ['-DNDEBUG', '-Wp,-DNDEBUG']) {
    const r = resolveWith(t, ['survive.fail-closed-branch'], at('-O2', flag));
    assert.equal(r.ok, false, flag);
    assert.match(r.detail, /ndebug\.failclosed/, flag);
  }
  const defined = resolveWith(t, ['survive.fail-closed-branch'], at('-O2', '-DNDEBUG'));
  assert.equal(defined.reason, 'fallback-property-not-in-table');
  assert.match(defined.detail, /removed by the preprocessor/);
  assert.deepEqual(defined.record.uncoveredProperties, ['survive.fail-closed-branch']);
});

// ---------------------------------------------------------------------------
// Refusing
// ---------------------------------------------------------------------------

test('a property no envelope program carries is refused by name, alone and beside one that resolves', (t) => {
  for (const id of ['survive.audit-record', 'survive.bounds-check', 'survive.input-validation']) {
    for (const requested of [[id], ['survive.secure-wipe', id]]) {
      const r = resolveWith(t, requested, at('-O2'));
      assert.equal(r.reason, 'fallback-property-not-measured', requested.join('+'));
      assert.ok(r.detail.includes(id), r.detail);
      assert.match(r.detail, /no program that carries the property/);
      assert.deepEqual(r.record.uncoveredProperties, [id]);
    }
  }
});

test('an id neither file knows is still refused, and is not taken for an alias', (t) => {
  const alone = resolveWith(t, ['survive.key-erasure'], at('-O2'));
  assert.equal(alone.reason, 'fallback-no-matching-row');
  const beside = resolveWith(t, ['survive.secure-wipe', 'survive.key-erasure'], at('-O2'));
  assert.equal(beside.reason, 'fallback-property-not-in-table');
  assert.deepEqual(beside.record.uncoveredProperties, ['survive.key-erasure']);
});

test('two mapped properties whose tables disagree on the level are not averaged', (t) => {
  const both = ['survive.secure-wipe', 'survive.authorization-check'];
  assert.equal(resolveWith(t, both, at('-O2')).profile, '-O0');
  // The measured rows agree, so one of them is sent to -O1 here.
  const r = resolveWith(t, both, at('-O2'), (table) => {
    for (const row of table.rows) if (row.propertyId === 'erasure.wipe' && row.to) Object.assign(row, { profile: '-O1', to: { ...row.to, opt: '-O1' } });
  });
  assert.equal(r.reason, 'fallback-profile-disagreement', `resolved to ${r.profile}`);
});

test('a table filed under the policy\'s own id is read as it is, without the map', () => {
  assert.deepEqual(measuredIdsFor(['survive.bounds-check'], new Set(['survive.bounds-check']), false), {
    asked: [{ measured: 'survive.bounds-check', note: null, requested: 'survive.bounds-check' }], unmeasured: [],
  });
  // An axis the command line hides counts as "may be defined".
  assert.deepEqual(measuredIdsFor(['survive.fail-closed-branch'], new Set(), undefined).asked.map((a) => a.measured),
    ['authz.failclosed', 'ndebug.failclosed']);
});
