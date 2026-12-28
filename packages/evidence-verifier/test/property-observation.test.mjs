import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { verifyDriverRecord } from '../src/driver-record.mjs';
import { ARTIFACT_BYTES, driverRecord, observationOf, observedProperty, scratchDir } from './_fixture.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'verify-driver-record.mjs');
const scratch = scratchDir('eca-observed-');
const root = join(scratch.dir, 'tree');
mkdirSync(join(root, 'out'), { recursive: true });
writeFileSync(join(root, 'out', 'wipe.o'), ARTIFACT_BYTES);
test.after(() => scratch.dispose());

const ids = (result) => result.findings.map((f) => f.id);

/** A record whose block is `block`, with the policy check beside it saying the same number. */
const recordWith = (block, edit = () => {}) =>
  driverRecord((r) => {
    r.policy.failOnIncomplete = false;
    // Through the text, as a reader gets it: a member that is undefined is one that is not there.
    r.checks.propertyObservation = JSON.parse(JSON.stringify(block));
    if (block?.properties !== undefined || block?.deferred !== undefined) {
      const asked = [...(block.properties ?? []), ...(block.deferred ?? [])];
      Object.assign(r.checks.properties, { requested: asked.length, entries: asked.map((p) => ({ id: p?.id ?? null })) });
      // The driver reads every property in every source it compiles.
      const read = asked.flatMap((p) => (Array.isArray(p?.sources) ? p.sources.map((s) => s?.path) : []));
      if (read.length > 0) r.invocation.sources = [...new Set(read)];
    }
    edit(r);
  });
const check = (block, edit) => verifyDriverRecord(recordWith(block, edit), { root });

function cli(record, ...args) {
  const file = join(scratch.dir, 'record.json');
  writeFileSync(file, JSON.stringify(record));
  const r = spawnSync(process.execPath, [CLI, '--record', file, '--root', root, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout };
}

const present = observedProperty('demo.erasure', 'PRESENT');
const DEFERRED = {
  id: 'demo.flag', kind: 'must-be-configured', reason: 'it is read from the linked file',
  readBy: [{ checkpoint: 'linked', component: 'demo', extractor: 'demo-flags', path: 'tools/demo-flags' }],
};

test('a property the driver read as PRESENT, its control held, leaves the record clean and is printed as the driver\'s word', () => {
  const record = recordWith(observationOf([present]));
  const result = verifyDriverRecord(record, { root });
  assert.deepEqual([result.verdict, result.unchecked, ids(result)], ['VERIFIED_CLEAN', [], []]);
  assert.equal(result.observation, 'DRIVER_READING');
  assert.equal(result.propertiesCheck.propertyHolds, 'NOT_ESTABLISHED');
  const shown = cli(record);
  assert.equal(shown.code, 0, shown.out);
  assert.match(shown.out, /the driver's reading of "demo\.erasure": "PRESENT", by "demo-reader"/);
  assert.match(shown.out, /This verifier did not read the artefact, so a PRESENT there is not its answer/);
});

/** A state resting on one source changed by `change`. */
const from = (state, change) => {
  const [source] = observedProperty('x', state).sources;
  return observationOf([observedProperty('demo.erasure', state, { sources: [{ ...source, ...change }] })]);
};
const aUnit = (state) => ({ function: 'wipe', readAt: 'function', state });

test('gone is a finding, whatever the exit code and the counts say', () => {
  const blocks = {
    LOST: observationOf([observedProperty('demo.erasure', 'LOST')]),
    'LOST over a control that fell': from('LOST', { controlHeld: false }),
    'one of two': observationOf([present, observedProperty('demo.other', 'LOST')]),
    'LOST beside one nobody read': observationOf([observedProperty('demo.erasure', 'LOST'), observedProperty('demo.other', 'NOT_OBSERVED')]),
    'LOST beside one that is deferred': observationOf([observedProperty('demo.erasure', 'LOST')], { deferred: [DEFERRED] }),
  };
  for (const [what, block] of Object.entries(blocks)) {
    assert.deepEqual(ids(check(block)), ['VG-ART-097'], what);
    const shown = cli(recordWith(block));
    assert.equal(shown.code, 2, what);
    assert.doesNotMatch(shown.out, /Nothing was there to read/, what);
  }
  // The driver refuses the build it reads a loss in. The reading stands.
  const refused = check(blocks.LOST, (r) => {
    Object.assign(r, { exitCode: 2, exitReason: 'findings-at-threshold' });
    r.build = { artifacts: [], observation: null, shipping: { attempted: false, exitCode: null } };
  });
  assert.deepEqual(ids(refused), ['VG-ART-096', 'VG-ART-097']);
});

test('a loss that is only written further down is a finding too', () => {
  for (const put of [
    (p) => { p.sources[0].state = 'LOST'; },
    (p) => { p.sources[0].units[0].state = 'LOST'; },
    (p) => { p.sources[0].units[0].spans[0].state = 'LOST'; },
    (p) => { p.sources.push({ ...structuredClone(p.sources[0]), path: 'src/other.c', state: 'LOST' }); },
  ]) {
    const property = structuredClone(present);
    put(property);
    assert.deepEqual(ids(check(observationOf([property]))), ['VG-ART-097'], String(put));
  }
});

/** Nothing here says a property is gone, and nothing here says it was read. */
const NOT_READ = {
  'attempted: false': observationOf([], { attempted: false, complete: false, reason: 'policy-properties-unanswerable' }),
  'attempted is not there': observationOf([present], { attempted: undefined }),
  'complete: false': observationOf([present], { complete: false }),
  'complete: "true"': observationOf([present], { complete: 'true' }),
  'complete is not there': observationOf([present], { complete: undefined }),
  NOT_OBSERVED: observationOf([observedProperty('demo.erasure', 'NOT_OBSERVED')]),
  'NOT_OBSERVED under complete: true': observationOf([observedProperty('demo.erasure', 'NOT_OBSERVED')], { complete: true }),
  REINTRODUCED: observationOf([observedProperty('demo.erasure', 'REINTRODUCED')]),
  'a deferred entry that names nothing': observationOf([present], { deferred: [{ ...DEFERRED, id: '' }] }),
  'a deferred entry that is no entry': observationOf([present], { deferred: ['demo.flag'] }),
  'an id that is empty': observationOf([observedProperty('', 'PRESENT')]),
  'a state nobody knows': observationOf([observedProperty('demo.erasure', 'HELD')], {
    counts: { ...observationOf([present]).counts, notObserved: 1, present: 0 },
  }),
  'no satisfied': observationOf([observedProperty('demo.erasure', 'PRESENT', { satisfied: undefined })]),
  'no sources': observationOf([observedProperty('demo.erasure', 'PRESENT', { sources: [] })]),
  'sources that are not a list': observationOf([observedProperty('demo.erasure', 'PRESENT', { sources: 'src/wipe.c' })]),
  'no source in that state': observationOf([observedProperty('demo.erasure', 'PRESENT', { sources: observedProperty('x', 'ABSENT').sources })]),
  'a control that fell': observationOf([observedProperty('demo.erasure', 'PRESENT', { sources: [{ ...present.sources[0], controlHeld: false }] })]),
  'no control': observationOf([observedProperty('demo.erasure', 'PRESENT', { sources: [{ ...present.sources[0], controlHeld: null }] })]),
  'NOT_APPLICABLE and a control that fell': observationOf([
    observedProperty('demo.erasure', 'NOT_APPLICABLE', { sources: [{ controlHeld: false, path: 'src/wipe.s', state: 'NOT_APPLICABLE', units: [] }] }),
  ]),
  // The driver writes a loss as LOST, and ABSENT only as "nothing was there".
  'ABSENT where a control held': from('ABSENT', { controlHeld: true }),
  'ABSENT where a control fell': from('ABSENT', { controlHeld: false }),
  'ABSENT over a control that is not there': from('ABSENT', { controlHeld: undefined }),
  'ABSENT over a control that is a number': from('ABSENT', { controlHeld: 0 }),
  'ABSENT over a control that is a word': from('ABSENT', { controlHeld: 'true' }),
  'ABSENT over a control that is a list': from('ABSENT', { controlHeld: [] }),
  'ABSENT in a function that was read': from('ABSENT', { units: [aUnit('ABSENT')] }),
  'ABSENT over a function where it is PRESENT': from('ABSENT', { units: [aUnit('PRESENT')] }),
  'ABSENT and units that are not a list': from('ABSENT', { units: 'wipe' }),
  'ABSENT and units that are not there': from('ABSENT', { units: undefined }),
  'NOT_APPLICABLE over a control that is not there': from('NOT_APPLICABLE', { controlHeld: undefined }),
  'NOT_APPLICABLE and units that are not there': from('NOT_APPLICABLE', { units: undefined }),
  'PRESENT over a function that is ABSENT': from('PRESENT', { units: [aUnit('PRESENT'), aUnit('ABSENT')] }),
  'PRESENT in none of its functions': from('PRESENT', { units: [aUnit('NOT_APPLICABLE')] }),
  'a source nobody read beside one that was': observationOf([
    observedProperty('demo.erasure', 'PRESENT', { sources: [...present.sources, ...observedProperty('x', 'NOT_OBSERVED').sources] }),
  ]),
  'a function nobody read': observationOf([
    observedProperty('demo.erasure', 'PRESENT', { sources: [{ ...present.sources[0], units: [...present.sources[0].units, { function: 'g', state: 'NOT_OBSERVED' }] }] }),
  ]),
  'null': null,
  'a list': [],
  'an empty object': {},
  'properties that are not objects': observationOf([present], { properties: [null], counts: { ...observationOf([present]).counts, notObserved: 1, present: 0 } }),
  'counts that are not there': observationOf([present], { counts: undefined }),
};

test('what the driver did not read, or did not say it read, is exit 3 and never clean', () => {
  for (const [what, block] of Object.entries(NOT_READ)) {
    const result = check(block);
    assert.deepEqual(ids(result), [], what);
    assert.ok(result.unchecked.length > 0, what);
  }
  assert.equal(cli(recordWith(NOT_READ.NOT_OBSERVED)).code, 3);
  for (const what of ['ABSENT where a control held', 'ABSENT over a control that is not there']) {
    const shown = cli(recordWith(NOT_READ[what]));
    assert.equal(shown.code, 3, what);
    assert.doesNotMatch(shown.out, /Nothing was there to read/, what);
  }
  // A threshold that lets a finding through does not let this through.
  assert.equal(cli(recordWith(NOT_READ['counts that are not there']), '--fail-on', 'critical').code, 3);
});

test('nothing was there to read: no finding, nothing left open, and no pass for the property', () => {
  const absent = observationOf([observedProperty('demo.erasure', 'ABSENT')]);
  const native = observationOf([
    observedProperty('demo.erasure', 'NOT_APPLICABLE', { sources: [{ controlHeld: null, path: 'src/wipe.s', state: 'NOT_APPLICABLE', units: [] }] }),
  ]);
  for (const block of [absent, native, observationOf([observedProperty('demo.erasure', 'NOT_APPLICABLE')])]) {
    const result = check(block);
    assert.deepEqual([result.verdict, result.propertiesCheck.propertyHolds], ['VERIFIED_CLEAN', 'NOT_ESTABLISHED']);
    const shown = cli(recordWith(block));
    assert.equal(shown.code, 0, shown.out);
    assert.match(shown.out, /Nothing was there to read, which is not a pass for the property/);
  }
  assert.doesNotMatch(cli(recordWith(observationOf([present]))).out, /Nothing was there to read/);
  // One source has the wipe, and another has nothing to read. The state rests on the first.
  const [nothing] = observedProperty('x', 'ABSENT').sources;
  const mixed = observedProperty('demo.erasure', 'PRESENT', { sources: [...present.sources, { ...nothing, path: 'src/other.c' }] });
  assert.equal(check(observationOf([mixed])).verdict, 'VERIFIED_CLEAN');
  // A reader of the whole file names no function, and its PRESENT is a reading.
  assert.equal(check(from('PRESENT', { units: [] })).verdict, 'VERIFIED_CLEAN');
});

test('satisfied says PRESENT and nothing else, and any other pair is a contradiction', () => {
  for (const [state, satisfied, also] of [
    ['PRESENT', false], ['ABSENT', true], ['NOT_APPLICABLE', true], ['NOT_OBSERVED', true], ['REINTRODUCED', true], ['LOST', true, 'VG-ART-097'],
  ]) {
    const result = check(observationOf([observedProperty('demo.erasure', state, { satisfied })]));
    assert.deepEqual(ids(result), ['VG-ART-095', ...(also ? [also] : [])], state);
    assert.match(result.findings[0].detail, new RegExp(`as ${state} and says satisfied=${satisfied}`));
  }
  // The two can be read without the name of what they are about.
  const nameless = check(observationOf([observedProperty(undefined, 'PRESENT', { satisfied: false })]));
  assert.deepEqual(ids(nameless), ['VG-ART-095']);
});

test('a deferred property leaves the answer alone, and every run says who reads it and that this record does not', () => {
  const beside = observationOf([present], { deferred: [DEFERRED] });
  // A link compiles nothing and defers whatever was asked.
  const alone = observationOf([], { deferred: [DEFERRED, { ...DEFERRED, id: 'demo.erasure', kind: 'must-survive', readBy: [], reason: 'this command line only links' }] });
  for (const block of [beside, alone]) {
    const result = check(block);
    assert.deepEqual([result.verdict, result.unchecked, ids(result)], ['VERIFIED_CLEAN', [], []]);
    assert.deepEqual(result.propertyObservation.deferred, block.deferred);
    const shown = cli(recordWith(block));
    assert.equal(shown.code, 0, shown.out);
    assert.match(
      shown.out,
      /the driver did not read "demo\.flag": it is left to \["tools\/demo-flags","linked"\], because "it is read from the linked file"\. This record says nothing about it/,
    );
    const [report] = JSON.parse(cli(recordWith(block), '--json').out.replace(/^inputs=.*\n/, ''));
    assert.deepEqual(report.propertyObservation.deferred, block.deferred);
  }
  assert.match(cli(recordWith(alone)).out, /did not read "demo\.erasure": it is left to nobody the record names, because "this command line only links"/);
});

test('every source of the command line has an answer, and no other file has one', () => {
  const lines = (sources) => (r) => { r.invocation.sources = sources; };
  const unread = check(observationOf([present]), lines(['src/wipe.c', 'src/other.c']));
  assert.deepEqual([unread.verdict, ids(unread)], ['VERIFICATION_INCOMPLETE', []]);
  assert.match(unread.unchecked.join(), /"demo\.erasure" has no answer for "src\/other\.c", which the command line compiles/);
  const foreign = check(observationOf([present]), lines([]));
  assert.deepEqual(ids(foreign), ['VG-ART-095']);
  const unsaid = check(observationOf([present]), (r) => { delete r.invocation.sources; });
  assert.deepEqual([unsaid.verdict, ids(unsaid)], ['VERIFICATION_INCOMPLETE', []]);
});

test('a count that disagrees with the lists beside it is a contradiction', () => {
  const block = observationOf([present]);
  for (const column of Object.keys(block.counts)) {
    const result = check({ ...block, counts: { ...block.counts, [column]: block.counts[column] + 1 } });
    // `owed` counts what had to be read, the answered ones too: 1 here, and clean.
    assert.deepEqual(ids(result), ['VG-ART-095'], column);
    assert.match(result.findings[0].detail, new RegExp(`counts\\.${column} is`), column);
  }
  const hidden = observationOf([observedProperty('demo.erasure', 'LOST')], { counts: block.counts });
  assert.deepEqual(ids(check(hidden)), ['VG-ART-095', 'VG-ART-097']);
  // Not finished, and the policy fails an unfinished check: not an exit 0.
  const strict = check(observationOf([observedProperty('demo.erasure', 'NOT_OBSERVED')]), (r) => { r.policy.failOnIncomplete = true; });
  assert.deepEqual(ids(strict), ['VG-ART-095']);
});

test('a requested property that is in neither list was not read, and two entries for one property are one reading', () => {
  const asks = (...names) => (r) => {
    Object.assign(r.checks.properties, { requested: names.length, entries: names.map((id) => ({ id })) });
    r.checks.propertyObservation.counts.requested = names.length;
  };
  const dropped = check(observationOf([present]), asks('demo.erasure', 'demo.other'));
  assert.deepEqual([dropped.verdict, ids(dropped)], ['VERIFICATION_INCOMPLETE', []]);
  assert.match(dropped.unchecked.join(), /says nothing about a requested property: "demo\.other"/);
  assert.equal(check(observationOf([present]), asks('demo.erasure', 'demo.erasure')).verdict, 'VERIFIED_CLEAN');
  const unnamed = check(observationOf([present]), (r) => {
    asks('demo.erasure', 'demo.other')(r);
    delete r.checks.properties.entries;
  });
  assert.match(unnamed.unchecked.join(), /1 with no name in the record/);
});

test('no block: nobody read the requested properties, and a policy that requests none needs no block', () => {
  const without = (edit) => driverRecord((r) => { delete r.checks.propertyObservation; edit(r); });
  const asked = without(() => {});
  assert.match(verifyDriverRecord(asked, { root }).unchecked.join(), /requests 1 property and the record has no checks\.propertyObservation/);
  assert.equal(cli(asked).code, 3);
  const none = without((r) => { Object.assign(r.checks.properties, { requested: 0, usable: 0, entries: [], verdict: 'none-requested' }); });
  const result = verifyDriverRecord(none, { root });
  assert.deepEqual([result.verdict, result.observation, result.propertyObservation], ['VERIFIED_CLEAN', 'NOT_IN_RECORD', null]);
  assert.match(cli(none).out, /observation: not in the record/);
  // Leaving the number out as well does not buy the clean answer.
  const silent = without((r) => { delete r.checks.properties.requested; });
  assert.equal(verifyDriverRecord(silent, { root }).verdict, 'VERIFICATION_INCOMPLETE');
});

test("the driver's own finding that a property was not observed is not checked, with the block or without a word of it", () => {
  const finding = { id: 'VG-CFG-024', severity: 'low', title: 'A must-survive property the policy requires was not observed in this build' };
  const unread = observationOf([observedProperty('demo.erasure', 'NOT_OBSERVED')]);
  const ended = check(unread, (r) => Object.assign(r, { exitCode: 3, exitReason: 'checks-incomplete', findings: [finding] }));
  assert.deepEqual([ended.verdict, ids(ended)], ['VERIFICATION_INCOMPLETE', []]);
  const quiet = check(observationOf([present]), (r) => { r.findings = [finding]; });
  assert.deepEqual([quiet.verdict, ids(quiet)], ['VERIFICATION_INCOMPLETE', []]);
});

test('a field added to any level of the block changes nothing, and one at its top is listed as not read', () => {
  const property = structuredClone(present);
  property.sources[0].units[0].spans[0].column = { of: ['anything'] };
  property.sources[0].units[0].readAt = { address: 7 };
  property.sources[0].compiler = 'demo';
  Object.assign(property, { reader: { name: 'demo' }, readAt: ['function'], extra: null });
  const result = check({ ...observationOf([property]), method: 'demo' });
  assert.equal(result.verdict, 'VERIFIED_CLEAN');
  assert.deepEqual(result.notRead, ['/checks/propertyObservation/method']);
  const shown = cli(recordWith({ ...observationOf([property]), method: 'demo' }));
  assert.match(shown.out, /by \{"name":"demo"\}/);
});

test('a name with a line break in it stays on its line', () => {
  const forged = observedProperty('demo\nok   forged  VERIFIED_CLEAN', 'NOT_OBSERVED');
  forged.reason = 'x\nok   forged';
  assert.doesNotMatch(cli(recordWith(observationOf([forged]))).out, /^ok {3}forged/m);
});
