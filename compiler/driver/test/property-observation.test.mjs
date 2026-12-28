// The property-observation step with its readers replaced: what is owed, what is
// deferred, and what each reading becomes in the record and in the findings.
//
// property-observation-e2e.test.mjs runs the same step against clang-18.

import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { normalise } from '../lib/cmdline.mjs';
import { observeProperties } from '../lib/property-observation.mjs';
import { CLANG, DRIVER_DIR, OBSERVER_FIXTURE, liveBuildSkipReason, makeScratch } from './helpers.mjs';

const WIPE = 'survive.secure-wipe';
const GUARD = 'survive.authorization-check';
const ROOT = DRIVER_DIR;

const reading = (state, extra = {}) => ({ state, reason: `it is ${state}`, controlHeld: true, observationBuilds: 2, units: [], ...extra });
const unit = (fn, state, line, readAt = 'function') => ({
  function: fn, state, readAt, spans: [{ line, state, reason: `span ${state}`, attributed: true }],
});

/** Run the step over fakes; `wipe` and `ir` answer, and `calls` says what they were asked. */
function step(properties, argv, { wipe = () => reading('PRESENT'), ir = () => ({ ok: true, byId: new Map() }), ...rest } = {}) {
  const calls = { wipe: [], ir: [] };
  const got = observeProperties({
    policy: { properties },
    normalised: normalise(argv, { mode: 'c' }),
    compilerArgv: argv,
    compiler: 'clang-18',
    cwd: ROOT,
    root: ROOT,
    workDir: null,
    readers: {
      wipe: (o) => { calls.wipe.push(o); return wipe(o); },
      ir: (o) => { calls.ir.push(o); return ir(o); },
    },
    ...rest,
  });
  return { ...got, calls };
}
const must = (id, scope) => ({ id, kind: 'must-survive', ...(scope ? { scope } : {}) });
const entry = (finalState, extra = {}) => ({ id: GUARD, kind: 'must-survive', finalState, historyComplete: true, controlState: 'PRESENT', ...extra });
const answers = (e) => () => ({ ok: true, byId: new Map([[GUARD, e]]) });

test('no property requested is no record and no reading', () => {
  for (const properties of [undefined, []]) {
    const r = step(properties, ['-c', 'a.c']);
    assert.equal(r.record, null);
    assert.equal(r.complete, true);
    assert.equal(r.wipeReader, null);
    assert.equal(r.calls.wipe.length, 0);
  }
});

test('each wipe state becomes the finding and the completeness it should', () => {
  const at = (state, units = [unit('f', state, 7)]) => {
    const r = step([must(WIPE)], ['-c', 'a.c', '-O2'], { wipe: () => reading(state, { units }) });
    const [p] = r.record.properties;
    return [p.satisfied, r.lost.map((l) => l.finding.id), r.unobserved.map((f) => f.id), r.complete, r.record.complete];
  };
  assert.deepEqual(at('PRESENT'), [true, [], [], true, true]);
  assert.deepEqual(at('LOST'), [false, ['VG-CFG-020'], [], true, true]);
  assert.deepEqual(at('NOT_OBSERVED'), [false, [], ['VG-CFG-024'], false, false]);
  assert.deepEqual(at('NOT_APPLICABLE'), [false, [], [], true, true]);
  assert.deepEqual(at('ABSENT', []), [false, [], [], true, true]);
});

test('a loss in one function does not hide that another could not be read', () => {
  const r = step([must(WIPE)], ['-c', 'a.c'], {
    wipe: () => reading('LOST', { units: [unit('f', 'LOST', 7), unit('g', 'NOT_OBSERVED', 12)] }),
  });
  assert.equal(r.lost.length, 1);
  assert.equal(r.lost[0].finding.where.unit, 'f');
  assert.equal(r.unobserved.length, 1);
  assert.match(r.unobserved[0].detail, /line 12 \(g\)/);
  assert.equal(r.complete, false);
});

test('one lost property is one finding, however many sources and functions lost it', () => {
  const r = step([must(WIPE)], ['-c', 'a.c', 'b.c'], {
    wipe: ({ source }) => reading('LOST', { units: [unit(`in_${source[0]}`, 'LOST', 3), unit('other', 'LOST', 9)] }),
  });
  assert.equal(r.calls.wipe.length, 2);
  assert.equal(r.lost.length, 1);
  assert.match(r.lost[0].finding.detail, /a\.c line 3 \(in_a\), a\.c line 9 \(other\), b\.c line 3 \(in_b\)/);
  assert.deepEqual(r.record.properties[0].sources.map((s) => s.path), ['a.c', 'b.c']);
  assert.deepEqual(r.record.counts, { absent: 0, deferred: 0, lost: 1, notApplicable: 0, notObserved: 0, owed: 1, present: 0, requested: 1 });
});

test('of several sources, the worst reading is the property\'s', () => {
  const states = { 'a.c': 'PRESENT', 'b.c': 'ABSENT', 'c.c': 'NOT_OBSERVED' };
  const state = (...files) => step([must(WIPE)], ['-c', ...files], { wipe: ({ source }) => reading(states[source]) }).record.properties[0].state;
  assert.equal(state('a.c', 'b.c'), 'PRESENT');
  assert.equal(state('a.c', 'b.c', 'c.c'), 'NOT_OBSERVED');
  assert.equal(state('b.c'), 'ABSENT');
});

test('a source that takes long is said while it is read, or with the other messages', () => {
  const wipe = ({ source, onSlow }) => { if (source === 'b.c') onSlow(12); return reading('PRESENT'); };
  const line = 'reading the wipes of b.c takes long: 12 observation builds so far';
  assert.deepEqual(step([must(WIPE)], ['-c', 'a.c', 'b.c'], { wipe }).messages, [line]);
  const said = [];
  assert.deepEqual(step([must(WIPE)], ['-c', 'a.c', 'b.c'], { wipe, notify: (m) => said.push(m) }).messages, []);
  assert.deepEqual(said, [line]);
});

test('ABSENT is said for what it is: no zero write was generated', () => {
  const claim = (state) => step([must(WIPE)], ['-c', 'a.c'], { wipe: () => reading(state) }).record.claim;
  assert.match(claim('ABSENT'), /No zero write of a form that is looked for was generated for a\.c$/);
  assert.doesNotMatch(claim('PRESENT'), /generated/);
});

test('scope reaches the reader: files choose the sources, functions are passed on', () => {
  // A compiler that lists what b.c includes: it is asked about a source no entry names.
  const dir = makeScratch('po-scope');
  writeFileSync(join(dir, 'lists.mjs'), "console.log('b.o: b.c inc/auth.h')");
  const here = { compiler: process.execPath, compilerArgv: ['lists.mjs', '-c', 'a.c', 'b.c'], cwd: dir, root: dir };
  const scoped = (files, extra = here) => step([must(WIPE, { files, functions: ['f'] })], ['-c', 'a.c', 'b.c'], extra);
  const r = scoped(['a.c']);
  assert.deepEqual(r.calls.wipe.map((c) => [c.source, c.functions]), [['a.c', ['f']]]);
  assert.deepEqual(r.record.properties[0].sources.map((s) => s.state), ['PRESENT', 'NOT_APPLICABLE']);
  assert.match(r.record.properties[0].sources[1].reason, /scope\.files does not name this source or a file it includes/);
  for (const files of [['a.c', 'inc/'], ['a.c', 'auth.h']]) assert.deepEqual(scoped(files).record.properties[0].sources.map((s) => s.state), ['PRESENT', 'PRESENT']);
  // Without a list nothing says that b.c is out of scope.
  assert.equal(scoped(['a.c'], { ...here, compilerArgv: [...here.compilerArgv], compiler: 'no-such-compiler' }).calls.wipe.length, 2);
  rmSync(dir, { recursive: true, force: true });

  // The same id twice: both scopes are read, and it is still one property.
  const twice = step([must(WIPE, { functions: ['f'] }), must(WIPE)], ['-c', 'a.c'], {
    wipe: ({ functions }) => reading(functions ? 'PRESENT' : 'LOST', { units: [unit('f', functions ? 'PRESENT' : 'LOST', 1)] }),
  });
  assert.deepEqual(twice.calls.wipe.map((c) => c.functions), [['f'], null]);
  assert.equal(twice.record.properties.length, 1);
  assert.equal(twice.record.properties[0].state, 'LOST');
  assert.equal(twice.lost.length, 1);
});

test('a property of another kind is deferred to the component the catalogue names', () => {
  const r = step([
    { id: 'notappear.internal-url', kind: 'must-not-appear', observeAt: ['linked'] },
    { id: 'origin.generated-code', kind: 'must-originate-from' },
    must(WIPE),
  ], ['-c', 'a.c']);
  assert.deepEqual(r.record.deferred.map((d) => [d.id, d.readBy.map((x) => [x.checkpoint, x.path])]), [
    ['notappear.internal-url', [['linked', 'compiler/elf-verifier']]],
    ['origin.generated-code', [['linked', 'compiler/link-wrapper']]],
  ]);
  assert.deepEqual([r.record.counts.requested, r.record.counts.owed, r.record.counts.deferred], [3, 1, 2]);
  assert.equal(r.complete, true, 'deferring is not an incomplete check of this step');
  assert.equal(r.messages.length, 1);
  assert.match(r.messages[0], /not observed by this step: notappear\.internal-url \(must-not-appear, read by compiler\/elf-verifier at linked\), origin\./);
});

test('a build that had already stopped is not read', () => {
  const r = step([must(WIPE), must(GUARD)], ['-c', 'a.c'], { blocked: 'findings-at-threshold' });
  assert.equal(r.record.attempted, false);
  assert.equal(r.record.complete, false);
  assert.equal(r.record.reason, 'findings-at-threshold');
  assert.equal(r.calls.wipe.length + r.calls.ir.length, 0);
  assert.equal(r.wipeReader, null);
  assert.deepEqual([r.lost, r.unobserved], [[], []]);
});

// ---------------------------------------------------------------------------
// The observer
// ---------------------------------------------------------------------------

test('without an observer another must-survive property is not observed, and nothing is run', () => {
  for (const observer of [null, 'no-such-observer']) {
    const r = step([must(GUARD)], ['-c', 'a.c'], { observer });
    assert.equal(r.calls.ir.length, 0);
    assert.deepEqual(r.unobserved.map((f) => [f.id, f.severity]), [['VG-CFG-024', 'low']]);
    assert.match(r.unobserved[0].detail, /survive\.authorization-check in a\.c: .*--vg-observer/);
  }
});

test('what the observer answers, and what of it can be used', () => {
  const at = (e) => {
    const r = step([must(GUARD)], ['-c', 'a.c', '-O2'], { observer: OBSERVER_FIXTURE, ir: answers(e) });
    return [r.record.properties[0].state, r.lost.length, r.unobserved.length];
  };
  assert.deepEqual(at(entry('PRESENT')), ['PRESENT', 0, 0]);
  assert.deepEqual(at(entry('LOST')), ['LOST', 1, 0]);
  assert.deepEqual(at(entry('ABSENT')), ['LOST', 1, 0]);
  assert.deepEqual(at(entry('NOT_APPLICABLE')), ['NOT_APPLICABLE', 0, 0]);
  assert.deepEqual(at(entry('REINTRODUCED')), ['REINTRODUCED', 0, 1]);
  assert.deepEqual(at(entry('NOT_OBSERVED')), ['NOT_OBSERVED', 0, 1]);
  assert.deepEqual(at(entry('PRESENT', { controlState: 'LOST' })), ['NOT_OBSERVED', 0, 1]);
  assert.deepEqual(at(entry('LOST', { historyComplete: false })), ['NOT_OBSERVED', 0, 1]);
  assert.deepEqual(at(undefined), ['NOT_OBSERVED', 0, 1]);
});

test('one observation answers every property asked of it, from a command line that writes nothing of the caller\'s', () => {
  const other = 'survive.bounds-check';
  const r = step([must(GUARD), must(other)], ['-c', 'a.c', '-O2', '-MD', '-MF', 'a.d', '-fpass-plugin=x.so'], {
    observer: OBSERVER_FIXTURE,
    ir: () => ({ ok: true, byId: new Map([[GUARD, entry('PRESENT')], [other, entry('LOST')]]) }),
  });
  assert.equal(r.calls.ir.length, 1);
  assert.deepEqual(r.calls.ir[0].compilerArgv, ['-c', 'a.c', '-O2', '-fpass-plugin=x.so']);
  assert.deepEqual(r.calls.ir[0].extraFlags, ['-emit-llvm', '-S']);
  assert.equal(r.calls.ir[0].profile, '-O2');
  assert.deepEqual(r.record.properties.map((p) => p.state), ['PRESENT', 'LOST']);
});

test('several sources, an assembly source, and an observer that fails', () => {
  const ask = (argv, extra = {}) => step([must(GUARD)], argv, { observer: OBSERVER_FIXTURE, ir: answers(entry('PRESENT')), ...extra });
  const two = ask(['-c', 'a.c', 'b.c']);
  assert.equal(two.calls.ir.length, 0);
  assert.equal(two.unobserved.length, 2);
  assert.equal(ask(['-c', 'a.s']).record.properties[0].state, 'NOT_APPLICABLE');
  const failed = ask(['-c', 'a.c'], { ir: () => ({ ok: false, reason: 'observer-failed', detail: 'the observer exited 7' }) });
  assert.match(failed.unobserved[0].detail, /observer-failed: the observer exited 7/);
});

// ---------------------------------------------------------------------------
// What the fallback is handed
// ---------------------------------------------------------------------------

test('wipeReader answers for the wipe property only, at the level it is asked for, once per level', () => {
  const r = step([must(WIPE, { functions: ['f'] }), must(GUARD)], ['-c', 'a.c', '-O2'], {
    wipe: ({ extraFlags }) => reading(extraFlags.includes('-O0') ? 'PRESENT' : 'LOST'),
  });
  assert.equal(r.wipeReader.applies(WIPE), true);
  assert.equal(r.wipeReader.applies(GUARD), false);
  assert.equal(r.wipeReader.read({ extraFlags: [] }).state, 'LOST');
  assert.equal(r.calls.wipe.length, 1, 'the shipping level was read already');
  assert.equal(r.wipeReader.read({ extraFlags: ['-O0'] }).state, 'PRESENT');
  assert.deepEqual(r.calls.wipe.map((c) => c.extraFlags), [[], ['-O0']]);
  assert.deepEqual(r.calls.wipe[1].functions, ['f']);
  assert.equal(step([must(GUARD)], ['-c', 'a.c']).wipeReader, null);
});

test('wipeReader over the real reader: lost at -O2, present at -O0', { skip: liveBuildSkipReason() }, (t) => {
  const dir = makeScratch('po-reader');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'a.c'), 'extern void use(void *);\nvoid f(void) { unsigned char key[32]; use(key); __builtin_memset(key, 0, 32); }\n');
  const argv = ['-c', 'a.c', '-O2'];
  const { wipeReader } = observeProperties({
    policy: { properties: [must(WIPE)] },
    normalised: normalise(argv, { mode: 'c' }),
    compilerArgv: argv,
    compiler: CLANG,
    cwd: dir,
    root: dir,
    workDir: join(dir, 'work'),
  });
  assert.equal(wipeReader.read({ extraFlags: [] }).state, 'LOST');
  const lower = wipeReader.read({ extraFlags: ['-O0'] });
  assert.deepEqual(Object.keys(lower).sort(), ['controlHeld', 'observationBuilds', 'reason', 'state', 'units']);
  assert.equal(lower.state, 'PRESENT');
});
