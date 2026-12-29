// policy.fallback, without a compiler.
//
// Most of this is a decision the driver makes before it spawns anything, so it
// runs on every host. The `compiler` handed to `evaluateFallback` there is a
// path that does not exist, deliberately: if any of these cases ever reaches a
// spawn, the test fails instead of quietly measuring something. The section on
// wipes does spawn, and what it spawns is a stand-in: node on a script that
// writes down its command line. What a wipe does at a level is given to it, and
// nothing in that section is a measurement.
//
// The live half — a real clang-18 that really loses the guarded call at -O2,
// really keeps it at -O0 and really still loses it at -O1 — is in
// fallback-e2e.test.mjs.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { normalise } from '../lib/cmdline.mjs';
import { splitDriverArgs } from '../lib/cmdline.mjs';
import {
  GRANULARITY, OBSERVATION_VERSION, PRESERVED_STATE, PROPERTY_STATES, evaluateFallback, mustSurviveIds,
  parseObservation, readFallbackPolicy, usable,
} from '../lib/fallback.mjs';
import * as fallback from '../lib/fallback.mjs';
import { findAbsolutePaths } from '../lib/paths.mjs';
import { loadCatalogue } from '../lib/properties.mjs';
import { countCallSites } from './observer-fixture.mjs';

// Relative and non-existent on purpose. If any case below ever reaches a spawn
// the test fails loudly instead of quietly measuring a real compiler, and the
// name carries no absolute path for a record to trip over.
const NOWHERE = 'clang-that-must-never-be-spawned';

function ctx(argv, policy, extra = {}) {
  return {
    policy,
    normalised: normalise(argv, { mode: 'c' }),
    compilerArgv: argv,
    compiler: NOWHERE,
    cwd: process.cwd(),
    root: process.cwd(),
    workDir: 'work-dir-never-written',
    observer: null,
    env: {},
    blocked: null,
    ...extra,
  };
}

const BASE_POLICY = {
  policyVersion: 'policy-v0',
  failOn: 'high',
  properties: [{ id: 'survive.authorization-check', kind: 'must-survive' }],
};

// ---------------------------------------------------------------------------
// The reader
// ---------------------------------------------------------------------------

test('an absent fallback block reads as configured:false and enabled:false', () => {
  assert.deepEqual(readFallbackPolicy({ policyVersion: 'policy-v0' }), {
    configured: false, enabled: false, profile: null, rejectIfStillLost: true,
  });
});

test('an empty fallback block is configured but not enabled — the schema default is false', () => {
  // The one that must never invert. `{}` meaning "on" would turn a policy that
  // mentions fallback into a policy that runs it.
  assert.deepEqual(readFallbackPolicy({ fallback: {} }), {
    configured: true, enabled: false, profile: null, rejectIfStillLost: true,
  });
});

test('rejectIfStillLost defaults to true and is not overwritten when stated', () => {
  assert.deepEqual(readFallbackPolicy({ fallback: { enabled: true, profile: '-O0' } }), {
    configured: true, enabled: true, profile: '-O0', rejectIfStillLost: true,
  });
  assert.deepEqual(readFallbackPolicy({ fallback: { enabled: true, profile: '-O1', rejectIfStillLost: false } }), {
    configured: true, enabled: true, profile: '-O1', rejectIfStillLost: false,
  });
});

test('enabled is true only for the boolean true, never for a truthy value', () => {
  assert.equal(readFallbackPolicy({ fallback: { enabled: 'yes' } }).enabled, false);
  assert.equal(readFallbackPolicy({ fallback: { enabled: 1 } }).enabled, false);
  assert.equal(readFallbackPolicy({ fallback: { enabled: true } }).enabled, true);
});

test('mustSurviveIds keeps policy order, drops other kinds, and de-duplicates', () => {
  const ids = mustSurviveIds({
    properties: [
      { id: 'survive.b', kind: 'must-survive' },
      { id: 'configured.ndebug', kind: 'must-be-configured' },
      { id: 'survive.a', kind: 'must-survive' },
      { id: 'survive.b', kind: 'must-survive' },
      { kind: 'must-survive' },
    ],
  });
  assert.deepEqual(ids, ['survive.b', 'survive.a']);
});

// ---------------------------------------------------------------------------
// The observer's answer, checked rather than trusted
// ---------------------------------------------------------------------------

const GOOD_RECORD = {
  observationVersion: OBSERVATION_VERSION,
  properties: [{
    id: 'survive.authorization-check',
    kind: 'must-survive',
    control: { unit: 'vg_control_sum', state: 'PRESENT' },
    historyComplete: true,
    finalState: 'LOST',
  }],
};

test('a well-formed observation parses to exactly the fields the driver reads', () => {
  const r = parseObservation(JSON.stringify(GOOD_RECORD));
  assert.equal(r.ok, true);
  assert.deepEqual(r.byId.get('survive.authorization-check'), {
    id: 'survive.authorization-check',
    kind: 'must-survive',
    finalState: 'LOST',
    historyComplete: true,
    controlState: 'PRESENT',
    controlUnit: 'vg_control_sum',
  });
});

test('a wrong observationVersion is refused rather than read anyway', () => {
  const r = parseObservation(JSON.stringify({ ...GOOD_RECORD, observationVersion: 'observation-v1' }));
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'bad-version');
});

test('a state outside the declared six is refused by name', () => {
  const bad = structuredClone(GOOD_RECORD);
  bad.properties[0].finalState = 'PROBABLY_FINE';
  const r = parseObservation(JSON.stringify(bad));
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'unknown-state');
  assert.match(r.detail, /PROBABLY_FINE/);
});

test('an entry with no control is refused — a reading with no control is not a reading', () => {
  const bad = structuredClone(GOOD_RECORD);
  delete bad.properties[0].control;
  assert.deepEqual(
    (({ ok, reason }) => ({ ok, reason }))(parseObservation(JSON.stringify(bad))),
    { ok: false, reason: 'bad-control' },
  );
});

test('output that is not JSON is not an empty observation', () => {
  assert.equal(parseObservation('clang: error: no such file\n').reason, 'not-json');
});

test('two entries for one property are refused, whichever comes last', () => {
  const [gone] = GOOD_RECORD.properties;
  const kept = { ...gone, finalState: 'PRESENT', scope: { functions: ['handle_read'] } };
  for (const properties of [[gone, kept], [kept, gone], [kept, kept]]) {
    const r = parseObservation(JSON.stringify({ ...GOOD_RECORD, properties }));
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'bad-entry');
    assert.equal(r.detail, 'survive.authorization-check has more than one properties[] entry');
  }
  const two = parseObservation(JSON.stringify({ ...GOOD_RECORD, properties: [gone, { ...kept, id: 'survive.audit-event' }] }));
  assert.equal(two.byId.size, 2);
});

test('usable() requires both a complete history and a surviving control', () => {
  const base = { finalState: 'PRESENT', historyComplete: true, controlState: PRESERVED_STATE };
  assert.equal(usable(base), true);
  assert.equal(usable({ ...base, historyComplete: false }), false);
  assert.equal(usable({ ...base, controlState: 'LOST' }), false);
  assert.equal(usable(undefined), false);
});

// ---------------------------------------------------------------------------
// The decisions taken before anything is spawned
// ---------------------------------------------------------------------------

test('enabled:false does nothing, says so, and adds no finding', () => {
  const r = evaluateFallback(ctx(['-c', 'guard.c', '-O2'], { ...BASE_POLICY, fallback: { enabled: false, profile: '-O0' } }));
  assert.deepEqual(r.findings, []);
  assert.equal(r.complete, true);
  assert.equal(r.record.status, 'disabled');
  assert.equal(r.record.verdict, 'disabled');
  assert.deepEqual(r.record.properties, []);
  assert.equal(r.record.candidate, null);
  assert.equal(r.record.observer.supplied, false);
});

test('a blocked build is not given a second opinion, and that is not incompleteness', () => {
  const r = evaluateFallback(ctx(
    ['-c', 'guard.c', '-O2'],
    { ...BASE_POLICY, fallback: { enabled: true, profile: '-O0' } },
    { blocked: 'toolchain-or-policy-integrity' },
  ));
  assert.deepEqual(r.findings, []);
  assert.equal(r.complete, true);
  assert.equal(r.record.status, 'not-attempted');
  assert.equal(r.record.reason, 'toolchain-or-policy-integrity');
});

// `high` is a policy that cannot be applied. `low` is a line this step cannot
// recompile: it is told to the caller after the build, like a reading not made.
const REFUSALS = [
  {
    name: 'no profile',
    reason: 'no-profile',
    argv: ['-c', 'guard.c', '-O2'],
    policy: { ...BASE_POLICY, fallback: { enabled: true } },
  },
  {
    name: 'a profile the policy has never evaluated',
    reason: 'profile-not-in-evaluated-opt-levels',
    argv: ['-c', 'guard.c', '-O2'],
    policy: { ...BASE_POLICY, flags: { optLevels: ['-O2'] }, fallback: { enabled: true, profile: '-O0' } },
  },
  {
    name: 'no must-survive property to rescue',
    reason: 'no-must-survive-property',
    argv: ['-c', 'guard.c', '-O2'],
    policy: { policyVersion: 'policy-v0', failOn: 'high', properties: [], fallback: { enabled: true, profile: '-O0' } },
  },
  {
    name: 'no observer',
    reason: 'no-observer',
    argv: ['-c', 'guard.c', '-O2'],
    policy: { ...BASE_POLICY, fallback: { enabled: true, profile: '-O0' } },
  },
  {
    name: 'more than one translation unit',
    reason: 'multi-source-invocation',
    argv: ['-c', 'guard.c', 'hello.c', '-O2'],
    policy: { ...BASE_POLICY, fallback: { enabled: true, profile: '-O0' } },
    observer: 'anything',
    severity: 'low',
  },
  {
    name: 'no source at all',
    reason: 'no-source-to-recompile',
    argv: ['a.o', 'b.o', '-o', 'app'],
    policy: { ...BASE_POLICY, fallback: { enabled: true, profile: '-O0' } },
    observer: 'anything',
    severity: 'low',
  },
  {
    name: 'no source at all and a level to look up',
    reason: 'no-source-to-recompile',
    argv: ['a.o', 'b.o', '-o', 'app'],
    policy: { ...BASE_POLICY, fallback: { enabled: true, profile: 'auto', profileTable: 'no-such-table.json' } },
    observer: 'anything',
    severity: 'low',
  },
  {
    name: 'nowhere to put the work',
    reason: 'no-evidence-work-directory',
    argv: ['-c', 'guard.c', '-O2'],
    policy: { ...BASE_POLICY, fallback: { enabled: true, profile: '-O0' } },
    workDir: null,
  },
];

for (const c of REFUSALS) {
  test(`fallback refuses to run with ${c.name}, and refusing is incomplete rather than clean`, () => {
    const { argv, policy, name, reason, severity = 'high', ...extra } = c;
    const r = evaluateFallback(ctx(argv, policy, extra));
    assert.equal(r.record.status, 'unsupported');
    assert.equal(r.record.verdict, 'unsupported');
    assert.equal(r.record.reason, reason);
    assert.equal(r.complete, false, 'a fallback that could not run must not report a complete check');
    assert.equal(r.findings.length, 1);
    assert.equal(r.findings[0].id, 'VG-CFG-022');
    assert.equal(r.findings[0].severity, severity);
    assert.deepEqual(r.unobserved, severity === 'low' ? r.findings : [], 'what the caller acts on after the build');
  });
}

test('the refusals are ordered so that the first unmet precondition is the one reported', () => {
  // Every precondition unmet at once. The reported reason is the first in the
  // order the code checks them, not an arbitrary one — otherwise the message
  // sends the reader to fix a thing that was never the problem.
  const r = evaluateFallback(ctx(['-c', 'guard.c', 'hello.c'], {
    ...BASE_POLICY, flags: { optLevels: ['-O2'] }, fallback: { enabled: true },
  }, { workDir: null }));
  assert.equal(r.record.reason, 'no-profile');
});

test('every record this module produces names its granularity, and it is the translation unit', () => {
  assert.equal(GRANULARITY, 'translation-unit');
  for (const policy of [
    { ...BASE_POLICY, fallback: { enabled: false } },
    { ...BASE_POLICY, fallback: { enabled: true } },
    { ...BASE_POLICY, fallback: { enabled: true, profile: '-O0' } },
  ]) {
    const r = evaluateFallback(ctx(['-c', 'guard.c', '-O2'], policy));
    assert.equal(r.record.granularity, 'translation-unit');
  }
});

test('--vg-observer is the driver\'s own flag and never reaches the compiler', () => {
  const { own, compilerArgv } = splitDriverArgs(['-c', 'guard.c', '--vg-observer', '/o.mjs', '-O2']);
  assert.equal(own.observer, '/o.mjs');
  assert.deepEqual(compilerArgv, ['-c', 'guard.c', '-O2']);

  const joined = splitDriverArgs(['-c', 'guard.c', '--vg-observer=/o.mjs']);
  assert.equal(joined.own.observer, '/o.mjs');
  assert.deepEqual(joined.compilerArgv, ['-c', 'guard.c']);

  const missing = splitDriverArgs(['--vg-observer']);
  assert.deepEqual(missing.errors, ['--vg-observer requires a value']);
});

// ---------------------------------------------------------------------------
// A link of finished objects has no translation unit to rebuild
// ---------------------------------------------------------------------------

test('a link of native objects is not applicable: recorded, complete, and no finding', () => {
  const policy = { ...BASE_POLICY, fallback: { enabled: true, profile: '-O0' } };
  const r = evaluateFallback(ctx(['a.o', 'b.o', '-o', 'app'], policy, { linkKind: 'native-objects' }));
  assert.deepEqual(r.findings, [], 'an ordinary link must not be stopped by a check about compiling');
  assert.equal(r.complete, true);
  assert.equal(r.record.complete, true);
  assert.equal(r.record.status, 'not-applicable');
  assert.equal(r.record.verdict, 'not-applicable');
  assert.equal(r.record.reason, 'link-of-native-objects');
  assert.deepEqual(r.record.properties, []);
  assert.equal(r.record.candidate, null);
  assert.doesNotMatch(r.record.claim, /\b(holds?|preserved|PRESENT)\b/, 'nothing was observed, so nothing is claimed');
});

test('every other kind of link stays a check that could not be made', () => {
  const policy = { ...BASE_POLICY, fallback: { enabled: true, profile: '-O0' } };
  for (const linkKind of ['lto', 'unknown', null, undefined, 'native-object']) {
    const r = evaluateFallback(ctx(['a.o', 'b.o', '-o', 'app'], policy, { linkKind }));
    assert.equal(r.record.reason, 'no-source-to-recompile', String(linkKind));
    assert.equal(r.complete, false);
    assert.equal(r.findings.length, 1);
  }
});

test('native-objects excuses only a line that compiles nothing', () => {
  // `vgcc guard.c b.o -o app` links finished objects AND compiles a source.
  // The source is a translation unit this can rebuild, so it is not excused.
  const policy = { ...BASE_POLICY, fallback: { enabled: true, profile: '-O0' } };
  const r = evaluateFallback(ctx(['guard.c', 'b.o', '-O2', '-o', 'app'], policy, { linkKind: 'native-objects' }));
  assert.equal(r.record.reason, 'no-observer');
  assert.equal(r.complete, false);
});

// ---------------------------------------------------------------------------
// A line that generates no code has nothing a recompile could change
// ---------------------------------------------------------------------------

test('a line that generates no code is not applicable: recorded, complete, and no finding', () => {
  // A build system runs these next to the compile lines, with the same wrapper
  // and the same policy: dependency generation, configure checks, assembly.
  const policy = { ...BASE_POLICY, fallback: { enabled: true, profile: '-O0' } };
  for (const argv of [
    ['-E', 'guard.c'], ['-M', 'guard.c'], ['-MM', 'guard.c'], ['-fsyntax-only', 'guard.c'], ['-###', '-c', 'guard.c'],
    ['--analyze', 'guard.c'], ['-v'], ['--version'],
    ['-c', 'start.s'], ['-c', 'start.S', '-O2'], ['-c', '-x', 'assembler-with-cpp', 'start.c'], ['-c', 'a.s', 'b.s'],
    ['-O2', 'util.h'], ['-x', 'c-header', 'util.c'],
  ]) {
    const r = evaluateFallback(ctx(argv, policy));
    assert.deepEqual(r.findings, [], argv.join(' '));
    assert.equal(r.complete, true, argv.join(' '));
    assert.equal(r.record.status, 'not-applicable');
    assert.equal(r.record.verdict, 'not-applicable');
    assert.equal(r.record.reason, 'no-code-generated');
    assert.deepEqual(r.record.properties, []);
  }
});

test('a line with one source that is compiled is not excused by what else is on it', () => {
  const policy = { ...BASE_POLICY, fallback: { enabled: true, profile: '-O0' } };
  for (const argv of [['-c', 'start.s', 'guard.c'], ['-c', 'guard.c', '-MD'], ['-S', 'guard.c'], ['-c', 'guard.ll'], ['-c', '-x', 'c', 'start.s']]) {
    const r = evaluateFallback(ctx(argv, policy));
    assert.equal(r.complete, false, argv.join(' '));
    assert.equal(r.record.status, 'unsupported', argv.join(' '));
  }
});

test('the value of a flag is not a flag', () => {
  const why = (argv) => fallback.generatesNoCode(normalise(argv, { mode: 'c' }));
  for (const argv of [
    ['-c', 'a.c'], ['-S', 'a.c'], ['a.c', '-o', 'a'], ['a.c', 'b.o'], ['-c', '-MD', 'a.c'],
    // A link map, a linker option, a macro: none of them stops the compilation.
    ['guard.c', '-o', 'a', '-Xlinker', '-M'], ['guard.c', '-Xlinker', '--analyze'], ['-c', 'guard.c', '-Xclang', '-M'],
    ['-c', 'guard.c', '-Xassembler', '-MM'], ['-c', 'guard.c', '-Xanalyzer', '-M'], ['-c', 'guard.c', '-Xarch_x86_64', '-M'],
    ['-c', 'guard.c', '-MD', '-MF', '-M'], ['-c', 'guard.c', '-I', '-MM'], ['guard.c', '-T', '-M'], ['-c', '--', '-M', 'guard.c'],
  ]) assert.equal(why(argv), null, argv.join(' '));
  for (const argv of [
    ['-E', 'a.c'], ['-fsyntax-only', 'a.c'], ['-M', 'a.c'], ['-MM', 'a.c'], ['-###', '-c', 'a.c'], ['--analyze', 'a.c'], ['a.o', '-o', 'a'], ['--version'],
    ['-Xlinker', '-x', '-M', 'a.c'], ['-X', '-M', 'a.c'],
  ]) assert.equal(typeof why(argv), 'string', argv.join(' '));

  const policy = { ...BASE_POLICY, fallback: { enabled: true, profile: '-O0' } };
  assert.equal(evaluateFallback(ctx(['guard.c', '-O2', '-o', 'a', '-Xlinker', '-M'], policy)).record.reason, 'no-observer');
});

test('scope.files: a path, a directory, a glob, or a name in any directory', () => {
  const root = process.cwd();
  const is = (files, path) => fallback.inScopeFiles(files, path, root);
  for (const [files, path] of [
    [undefined, 'src/a.c'], [[], 'src/a.c'],
    [['src/a.c'], 'src/a.c'], [['./src/a.c'], 'src/a.c'], [[join(root, 'src', 'a.c')], 'src/a.c'], [['src//a.c'], 'src/a.c'], [['src/../src/a.c'], 'src/a.c'],
    [['a.c'], 'src/a.c'], [['a.c'], 'a.c'], [['../lib/a.c'], '../lib/a.c'],
    [['src/'], 'src/a.c'], [['src/'], 'src/deep/a.c'], [['src'], 'src/a.c'], [['src'], 'lib/src/a.c'], [['src/deep'], 'src/deep/x/a.c'],
    [['.'], 'src/a.c'], [['./'], 'a.c'], [[root], 'src/a.c'], [['src/*'], 'src/deep/a.c'],
    [['src/*.c'], 'src/a.c'], [['src/**/*.c'], 'src/x/a.c'], [['src/**/*.c'], 'src/a.c'], [['src/**'], 'src/x/y/a.c'], [['a?.c'], 'src/ab.c'],
    [['{a,b}.c'], 'src/b.c'], [['src/{a,x/*}.c'], 'src/x/b.c'], [['[ab].c'], 'src/b.c'], [['[!a].c'], 'src/b.c'],
    [['odd[1].c'], 'src/odd[1].c'], [['{x}.c'], '{x}.c'], [['[z-a].c'], 'src/q.c'],
    [['b.c', 'a.c'], 'src/a.c'],
  ]) assert.equal(is(files, path), true, `${files} ${path}`);
  for (const [files, path] of [
    [['src/*.c'], 'src/x/a.c'], [['aXc'], 'a.c'], [['a.c'], 'aXc'], [['b.c'], 'src/ab.c'], [['a.c'], 'src/a.cc'],
    [['src'], 'src2/a.c'], [['src/'], 'mysrc/a.c'], [['src/deep'], 'lib/src/deep/a.c'], [['{a,b}.c'], 'src/c.c'], [['[!a].c'], 'src/a.c'],
  ]) assert.equal(is(files, path), false, `${files} ${path}`);
});

// ---------------------------------------------------------------------------
// A wipe is judged on the machine code
//
// WIPE's IR state and its machine-code state come from two places: the observer
// (a plan file) and `wipeReader` (a stand-in for the reader run.mjs passes). A
// plan state that ends in `!` is one with an incomplete history. A level with no
// machine entry is one the reader answered nothing for.
// ---------------------------------------------------------------------------

const WIPE = 'survive.secure-wipe';
const GUARD = 'survive.authorization-check';

// `-MM` is answered from `includes.txt`, and the IR of a level is what the file named
// after it holds, below a first line that says which build it came from.
const FAKE_CC = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const argv = process.argv.slice(2);
if (argv.includes('-MM')) {
  if (!existsSync('includes.txt')) process.exit(1);
  appendFileSync('listed.log', JSON.stringify(argv) + '\\n');
  process.stdout.write('out.o: ' + readFileSync('includes.txt', 'utf8'));
  process.exit(0);
}
const level = argv.filter((a) => /^-O[0-3]$/.test(a)).pop() ?? '-O0';
const kind = argv.includes('-emit-llvm') ? 'ir' : 'object';
appendFileSync('builds.log', JSON.stringify(argv) + '\\n');
const ir = 'body' + level + '.ll';
writeFileSync(argv[argv.lastIndexOf('-o') + 1], kind + ' ' + (kind === 'ir' ? '' : argv[1]) + level + (kind === 'ir' && existsSync(ir) ? '\\n' + readFileSync(ir, 'utf8') : ''));
// A build that fails may still have written its output.
if ((process.env.VG_FAKE_FAILS ?? '').split(' ').includes(kind + level)) process.exit(1);
`;

const FAKE_OBSERVER = `
import { readFileSync } from 'node:fs';
const ir = readFileSync(process.argv[process.argv.indexOf('--ir') + 1], 'utf8');
if (!ir.startsWith('ir ')) process.exit(3);
const states = JSON.parse(readFileSync('plan.json', 'utf8'))[ir.split('\\n')[0].slice(3)];
process.stdout.write(JSON.stringify({
  observationVersion: 'observation-v0',
  properties: Object.entries(states).map(([id, s]) => ({
    id, kind: 'must-survive', finalState: s.replace('!', ''), historyComplete: !s.endsWith('!'),
    control: { unit: process.env.VG_FAKE_CONTROL ?? 'control', state: 'PRESENT' },
  })),
}));
`;

const HELD = {
  state: 'PRESENT',
  reason: null,
  controlHeld: true,
  observationBuilds: 1,
  units: [
    { function: 'handle_request', state: 'PRESENT', readAt: 'function', spans: [{ line: 7, state: 'PRESENT', reason: null, attributed: true }] },
    { function: 'wipe_kept', state: 'PRESENT', readAt: 'function', spans: [{ line: 9, state: 'PRESENT', reason: null, attributed: true }] },
  ],
};
const GONE = {
  state: 'LOST',
  reason: 'no store at the wipe',
  controlHeld: true,
  observationBuilds: 2,
  units: [
    { function: 'handle_request', state: 'LOST', readAt: 'function', spans: [{ line: 7, state: 'LOST', reason: 'no store at the wipe', attributed: true }] },
    { function: 'wipe_kept', state: 'PRESENT', readAt: 'function', spans: [{ line: 9, state: 'PRESENT', reason: null, attributed: true }] },
  ],
};
const UNREAD = { state: 'NOT_OBSERVED', reason: 'the build carried no line table', controlHeld: null, observationBuilds: 1, units: [] };

/**
 * Run the fallback on `guard.c`. `ir` maps a level to `{ id: state }`; `machine`
 * maps a level to a reading, or is null for a run that was given no reader.
 * `root` is the project of an earlier run, for a second unit of the same build,
 * and `dir` the directory inside it that the compiler is run in. `control` is
 * the function the observer names as its control, and `fails` the builds that
 * fail, as `ir-O0` or `object-O0`.
 */
function runWipe(t, {
  root: shared, dir = '.', ir, machine, argv = ['-c', 'guard.c', '-O2'], fallback: fb = { enabled: true, profile: '-O0' }, files = {}, reader,
  control = 'control', fails = [], scope = {}, also = [], normalised = argv,
}) {
  const root = shared ?? realpathSync(mkdtempSync(join(tmpdir(), 'vg-fb-wipe-')));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const cwd = join(root, dir);
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, 'fake-cc.mjs'), FAKE_CC);
  writeFileSync(join(cwd, 'fake-observer.mjs'), FAKE_OBSERVER);
  writeFileSync(join(cwd, 'plan.json'), JSON.stringify(ir));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(cwd, name), text);

  const shipping = argv.filter((a) => a.startsWith('-O')).pop();
  const reads = [];
  const wipeReader = reader ?? (machine === null ? null : {
    applies: (id) => id === WIPE,
    read: ({ extraFlags }) => {
      reads.push(extraFlags);
      return machine[extraFlags[0] ?? shipping];
    },
  });
  const r = evaluateFallback({
    policy: {
      policyVersion: 'policy-v0',
      failOn: 'high',
      properties: [
        ...Object.keys(Object.values(ir)[0]).map((id) => ({ id, kind: 'must-survive', ...(scope[id] ? { scope: scope[id] } : {}) })),
        ...also,
      ],
      fallback: fb,
    },
    normalised: normalise(normalised, { mode: 'c' }),
    compiler: process.execPath,
    compilerArgv: [join(cwd, 'fake-cc.mjs'), ...argv],
    cwd,
    root,
    workDir: join(root, 'work'),
    observer: 'fake-observer.mjs',
    env: { ...process.env, VG_FAKE_CONTROL: control, VG_FAKE_FAILS: fails.join(' ') },
    blocked: null,
    wipeReader,
  });
  const log = join(cwd, 'builds.log');
  const builds = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  // Every record goes through the two rules interfaces.md section 5 puts on it.
  assert.deepEqual(findAbsolutePaths(r.record), []);
  assert.deepEqual(findAbsolutePaths(r.findings), []);
  assert.deepEqual(Object.keys(r.record.counts), ['lost', 'notApplicable', 'preserved', 'requested', 'restored', 'stillLost', 'unusable']);
  return { ...r, root, reads, builds };
}

const ids = (r) => r.findings.map((f) => `${f.id}:${f.severity}`);

test('the ids read in the machine code are the ones the catalogue gives the wipe extractor', () => {
  const { catalogue } = loadCatalogue();
  const wipes = [...catalogue.byId.values()]
    .filter((e) => e.kind === 'must-survive' && e.extractor === 'ir.wipe-effect').map((e) => e.id);
  assert.deepEqual([...fallback.MACHINE_READ_IDS], wipes);
});

test('a wipe back in the IR at the fallback level and still missing from the machine code is still lost', (t) => {
  // clang-18 at -O1: the IR has the memset call and the backend deletes it.
  const r = runWipe(t, {
    ir: { '-O2': { [WIPE]: 'LOST' }, '-O1': { [WIPE]: 'PRESENT' } },
    machine: { '-O2': GONE, '-O1': GONE },
    fallback: { enabled: true, profile: '-O1' },
  });
  assert.equal(r.record.verdict, 'reject');
  assert.equal(r.record.reason, 'still-lost');
  assert.equal(r.record.candidate, null, 'an artefact without the wipe is not a candidate');
  assert.deepEqual(r.record.counts, { lost: 1, notApplicable: 0, preserved: 0, requested: 1, restored: 0, stillLost: 1, unusable: 0 });
  assert.equal(r.complete, true, 'both readings were made; the answer is no');
  assert.deepEqual(ids(r), ['VG-CFG-020:critical', 'VG-CFG-021:critical']);
  const gone = {
    controlHeld: true,
    notPresent: [{
      function: 'handle_request',
      readAt: 'function',
      spans: [{ attributed: true, line: 7, reason: 'no store at the wipe', state: 'LOST' }],
      state: 'LOST',
    }],
    reason: 'no store at the wipe',
    state: 'LOST',
  };
  assert.deepEqual(r.record.properties, [{
    after: 'PRESENT', before: 'LOST', id: WIPE, machine: { after: gone, before: gone }, verdict: 'still-lost',
  }]);
  assert.doesNotMatch(r.findings[0].detail, /the IR reading did not show it/, 'both readings showed this loss');
  assert.equal(r.builds.filter((b) => !b.includes('-emit-llvm')).length, 0, 'no candidate was even built');
});

test('a wipe in both readings at the fallback level is restored, and the candidate is the build that was read', (t) => {
  const r = runWipe(t, {
    ir: { '-O2': { [WIPE]: 'LOST' }, '-O0': { [WIPE]: 'PRESENT' } },
    machine: { '-O2': GONE, '-O0': HELD },
  });
  assert.equal(r.record.verdict, 'restored');
  assert.equal(r.complete, true);
  assert.deepEqual(r.record.counts, { lost: 1, notApplicable: 0, preserved: 0, requested: 1, restored: 1, stillLost: 0, unusable: 0 });
  // The finding is about the build the command line asks for, and that one lost it.
  assert.deepEqual(ids(r), ['VG-CFG-020:critical']);
  assert.ok(r.record.claim.endsWith(`the candidate is recorded (${r.record.candidate.path}), and the build this command line asks for does not have it`), r.record.claim);
  assert.deepEqual(r.record.properties, [{
    after: 'PRESENT',
    before: 'LOST',
    id: WIPE,
    machine: {
      after: { controlHeld: true, notPresent: [], reason: null, state: 'PRESENT' },
      before: r.record.properties[0].machine.before,
    },
    verdict: 'restored',
  }]);
  assert.equal(r.record.candidate.profile, '-O0');

  // The reader was asked about the caller's line plus exactly these flags, and
  // the candidate was compiled from the caller's line plus the same ones.
  assert.deepEqual(r.reads, [[], ['-O0']]);
  const candidate = r.builds.at(-1);
  const own = [join(dirname(join(r.root, r.record.candidate.path)), 'candidate.d'), join(r.root, r.record.candidate.path)];
  assert.deepEqual(candidate.map((a) => own.includes(a) ? basename(a) : a),
    ['-c', 'guard.c', '-O2', ...r.reads[1], '-w', '-MF', 'candidate.d', '-o', 'candidate.out']);
});

test('the builds of this step write none of the caller\'s files, and take their flags after a `--`', (t) => {
  const lost = { ir: { '-O2': { [WIPE]: 'LOST' }, '-O0': { [WIPE]: 'PRESENT' } }, machine: { '-O2': GONE, '-O0': HELD } };
  const deps = runWipe(t, { ...lost, argv: ['-c', 'guard.c', '-O2', '-MMD', '-MF', 'guard.d', '-save-temps'] });
  assert.equal(deps.record.verdict, 'restored');
  const [before, after, candidate] = deps.builds;
  for (const argv of [before, after]) assert.ok(!argv.some((a) => /^-M|guard\.d|save-temps/.test(a)), argv.join(' '));
  // The dependency file names the output, so make has to find the shipped build's.
  assert.match(candidate[candidate.lastIndexOf('-MF') + 1], /candidate\.d$/);
  assert.equal(candidate.filter((a) => /save-temps/.test(a)).at(-1), '-save-temps=obj');

  const dashed = runWipe(t, { ...lost, argv: ['-c', '-O2', '--', 'guard.c'], files: { 'guard.c': '' } });
  assert.equal(dashed.record.verdict, 'restored');
  assert.equal(dashed.builds.length, 3);
  for (const argv of dashed.builds) assert.ok(!argv.some((a) => /^--$|save-temps/.test(a)) && argv.includes('guard.c'), argv.join(' '));

  // The same `--` in a response file, before a name that would read as a flag.
  const listed = runWipe(t, { ...lost, argv: ['-c', '-O2', '-Xassembler', '--', '@rest.rsp'], files: { 'rest.rsp': '-- -guard.c' }, normalised: ['-c', '-O2', '-Xassembler', '--', '--', '-guard.c'] });
  assert.equal(listed.record.verdict, 'restored');
  assert.deepEqual(listed.builds[2].slice(0, 6), ['-c', '-O2', '-Xassembler', '--', './-guard.c', '-O0']);
});

test('no build this step adds can fail on a warning the caller made an error', (t) => {
  // `-lm` on a line that no longer links, `_FORTIFY_SOURCE` at -O0: with -Werror
  // either one stops a build that the caller's own line passes.
  const r = runWipe(t, {
    ir: { '-O2': { [WIPE]: 'LOST' }, '-O0': { [WIPE]: 'PRESENT' } },
    machine: { '-O2': GONE, '-O0': HELD },
    argv: ['-c', 'guard.c', '-O2', '-Werror', '-lm'],
  });
  assert.equal(r.builds.length, 3, 'before, after and candidate');
  for (const argv of r.builds) assert.ok(argv.includes('-w'), argv.join(' '));
});

test('two units of one build share no file, and each record keeps the candidate it names', (t) => {
  // One evidence directory for every driver process `make -j` starts. The names
  // in it were fixed, so a unit could be judged on its neighbour's IR, and every
  // candidate replaced the one before it.
  const lost = {
    ir: { '-O2': { [WIPE]: 'LOST' }, '-O0': { [WIPE]: 'PRESENT' } },
    machine: { '-O2': GONE, '-O0': HELD },
  };
  const a = runWipe(t, { ...lost, argv: ['-c', 'a.c', '-O2'] });
  const b = runWipe(t, { ...lost, argv: ['-c', 'b.c', '-O2'], root: a.root });
  const again = runWipe(t, { ...lost, argv: ['-c', 'a.c', '-O2'], root: a.root });

  const written = again.builds.map((argv) => argv.at(-1));
  assert.equal(written.length, 9, 'before, after and candidate, three times');
  // Eight and not nine: only the candidate of the repeated line goes where it
  // went before, and it has to, or the two records would name two paths.
  assert.equal(new Set(written).size, 8, 'no unit writes where another one did');

  for (const { record } of [a, b]) {
    const bytes = readFileSync(join(a.root, record.candidate.path));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), record.candidate.sha256);
    assert.equal(bytes.length, record.candidate.bytes);
  }
  assert.notEqual(a.record.candidate.path, b.record.candidate.path);
  assert.deepEqual(again.record, a.record, 'and the same run twice is the same record');
  assert.deepEqual(readdirSync(join(a.root, 'work')).sort(),
    [a, b].map(({ record }) => basename(dirname(record.candidate.path))).sort(), 'the observations are not left behind');

  // `make -C lib` and `make -C app`, each with an a.c of its own.
  const inLib = runWipe(t, { ...lost, argv: ['-c', 'a.c', '-O2'], root: a.root, dir: 'lib' });
  assert.notEqual(inLib.record.candidate.path, a.record.candidate.path);
});

test('a wipe the IR kept and the machine code lost is a loss at the shipping level', (t) => {
  const r = runWipe(t, {
    argv: ['-c', 'guard.c', '-O1'],
    ir: { '-O1': { [WIPE]: 'PRESENT' }, '-O0': { [WIPE]: 'PRESENT' } },
    machine: { '-O1': GONE, '-O0': HELD },
  });
  assert.equal(r.record.verdict, 'restored', 'the old code answered no-loss here');
  assert.deepEqual(r.record.counts, { lost: 1, notApplicable: 0, preserved: 0, requested: 1, restored: 1, stillLost: 0, unusable: 0 });
  const [row] = r.record.properties;
  assert.equal(row.before, 'PRESENT', 'before stays the IR reading');
  assert.equal(row.machine.before.state, 'LOST');
  assert.equal(row.machine.after.state, 'PRESENT');
  assert.match(r.findings[0].detail, /lost in the machine code/);
  assert.deepEqual(r.reads, [[], ['-O0']]);
});

test('a wipe present in both readings at the shipping level needs no rescue', (t) => {
  const r = runWipe(t, {
    argv: ['-c', 'guard.c', '-O0'],
    ir: { '-O0': { [WIPE]: 'PRESENT' } },
    machine: { '-O0': HELD },
  });
  assert.equal(r.record.verdict, 'no-loss');
  assert.equal(r.complete, true);
  assert.deepEqual(r.findings, []);
  assert.equal(r.record.properties[0].verdict, 'preserved');
  assert.equal(r.record.properties[0].machine.before.state, 'PRESENT');
  // The state is the answer. The list says where, and nothing here needs that.
  const bare = runWipe(t, { ir: { '-O2': { [WIPE]: 'PRESENT' } }, machine: { '-O2': { ...HELD, units: [] } } });
  assert.equal(bare.record.verdict, 'no-loss');
});

const UNCONFIRMING = [
  ['not observed', UNREAD],
  ['a PRESENT with a failed control', { ...HELD, controlHeld: false }],
  ['a PRESENT with no control', { ...HELD, controlHeld: null }],
  ['a LOST with a failed control', { ...GONE, controlHeld: false }],
  ['a word outside the contract', { ...HELD, state: 'KEPT' }],
  ['nothing', undefined],
];

for (const [name, reading] of UNCONFIRMING) {
  // The record holds the six words of interfaces.md section 3 and no others.
  const recorded = PROPERTY_STATES.includes(reading?.state) ? reading.state : 'NOT_OBSERVED';
  test(`a machine reading of ${name} neither keeps nor restores a wipe, and the check is incomplete`, (t) => {
    const kept = runWipe(t, {
      argv: ['-c', 'guard.c', '-O1'],
      ir: { '-O1': { [WIPE]: 'PRESENT' } },
      machine: { '-O1': reading },
    });
    assert.equal(kept.record.verdict, 'unusable');
    assert.equal(kept.record.reason, 'unusable-observation');
    assert.equal(kept.complete, false);
    assert.equal(kept.record.complete, false);
    assert.deepEqual(kept.record.counts, { lost: 0, notApplicable: 0, preserved: 0, requested: 1, restored: 0, stillLost: 0, unusable: 1 });
    assert.deepEqual(ids(kept), ['VG-CFG-022:low'], 'it says nothing about the program, so it does not refuse it');
    assert.match(kept.findings[0].detail, /machine-code reading was/);
    assert.equal(kept.record.properties[0].machine.before.state, recorded);

    const back = runWipe(t, {
      ir: { '-O2': { [WIPE]: 'LOST' }, '-O0': { [WIPE]: 'PRESENT' } },
      machine: { '-O2': GONE, '-O0': reading },
    });
    assert.equal(back.record.verdict, 'reject');
    assert.equal(back.record.reason, 'machine-code-did-not-confirm');
    assert.equal(back.record.properties[0].verdict, 'still-lost');
    assert.equal(back.record.properties[0].machine.after.state, recorded);
    assert.equal(back.record.candidate, null);
    assert.equal(back.complete, false);
    // The loss was measured and stays critical. What is missing is the reading
    // that would say the recompile helped, so it is 022 and not 021.
    assert.deepEqual(ids(back), ['VG-CFG-020:critical', 'VG-CFG-022:high']);
  });
}

test('a reader that throws is a reading that was not made, and its path stays out of the record', (t) => {
  const r = runWipe(t, {
    ir: { '-O2': { [WIPE]: 'LOST' }, '-O0': { [WIPE]: 'PRESENT' } },
    reader: {
      applies: () => true,
      read: ({ extraFlags }) => {
        if (extraFlags.length === 0) return GONE;
        throw new Error('ENOENT: no such file, open \'/opt/vg/objdump\'');
      },
    },
  });
  assert.equal(r.record.reason, 'machine-code-did-not-confirm');
  assert.equal(r.record.properties[0].machine.after.state, 'NOT_OBSERVED');
  assert.match(r.record.properties[0].machine.after.reason, /<path>/);
  assert.equal(r.complete, false);
});

test('with no reader a wipe is called neither kept nor lost from the IR alone', (t) => {
  // An eight-byte clear that became a store leaves an observer's count exactly as
  // a deleted one does, so a LOST in the IR is no reason to refuse the build.
  for (const reader of [undefined, { applies: () => false, read: () => assert.fail('asked about an id it does not apply to') }]) {
    for (const state of ['LOST', 'PRESENT']) {
      const r = runWipe(t, { ir: { '-O2': { [WIPE]: state } }, machine: null, reader });
      assert.equal(r.record.verdict, 'unusable');
      assert.equal(r.record.reason, 'unusable-observation');
      assert.equal(r.record.candidate, null);
      assert.equal(r.complete, false);
      assert.deepEqual(ids(r), ['VG-CFG-022:low']);
      assert.match(r.findings[0].detail, new RegExp(`the observer read ${state} in the IR and no machine-code reader was passed`));
      // The machine was not asked, so the row has no key saying it was.
      assert.deepEqual(r.record.properties, [{ after: null, before: state, id: WIPE, verdict: 'unusable' }]);
      assert.equal(r.builds.length, 1, 'nothing was recompiled');
    }
  }
});

// ---------------------------------------------------------------------------
// Two readings of a wipe, and what they come to
//
// A reading of the machine code lists the wipes of the whole file, and the
// observer is asked either about the whole file or about one function. In the
// second case its control is a function of the same file, which is how it is
// recognised, and that function's wipe is not an answer to the question.
// ---------------------------------------------------------------------------

const unit = (name, state) => ({
  function: name,
  state,
  readAt: 'function',
  spans: [{ line: 3, state, reason: state === 'PRESENT' ? null : 'an initialisation', attributed: false }],
});
const MACHINE = {
  'a wipe besides the control': { ...HELD, units: [unit('sess_rotate', 'PRESENT'), unit('wipe_kept', 'PRESENT')] },
  'the control and an initialisation': { ...HELD, units: [unit('wipe_kept', 'PRESENT'), unit('parse', 'NOT_APPLICABLE')] },
  'the control alone': { ...HELD, units: [unit('wipe_kept', 'PRESENT')] },
  'an initialisation': { ...HELD, state: 'NOT_APPLICABLE', controlHeld: null, units: [unit('parse', 'NOT_APPLICABLE')] },
  'no zero write': { ...HELD, state: 'ABSENT', controlHeld: null, units: [] },
  'a deleted wipe': GONE,
  'nothing readable': UNREAD,
};
// Rows: the machine reading. Columns: what the observer says, as in the plan.
const SETTLED = {
  // An observer that counts over the file. Its control is not one of the file's.
  control: {
    'a wipe besides the control': { PRESENT: 'preserved', LOST: 'unusable', ABSENT: 'preserved', REINTRODUCED: 'preserved', NOT_OBSERVED: 'preserved', 'LOST!': 'preserved' },
    'an initialisation': { PRESENT: 'not-applicable', LOST: 'unusable', ABSENT: 'not-applicable', REINTRODUCED: 'not-applicable', NOT_OBSERVED: 'not-applicable', 'LOST!': 'not-applicable' },
    'no zero write': { PRESENT: 'unusable', LOST: 'unusable', ABSENT: 'not-applicable', NOT_APPLICABLE: 'not-applicable', REINTRODUCED: 'unusable', NOT_OBSERVED: 'not-applicable', 'LOST!': 'not-applicable' },
    'a deleted wipe': { PRESENT: 'lost', LOST: 'lost', ABSENT: 'lost', REINTRODUCED: 'lost', NOT_OBSERVED: 'lost', 'LOST!': 'lost' },
    'nothing readable': { PRESENT: 'unusable', LOST: 'unusable', ABSENT: 'unusable', REINTRODUCED: 'unusable', NOT_OBSERVED: 'unusable', 'LOST!': 'unusable' },
  },
  // An observer that was pointed at one function of the file.
  wipe_kept: {
    'a wipe besides the control': { PRESENT: 'preserved', LOST: 'unusable', ABSENT: 'unusable', REINTRODUCED: 'unusable', NOT_OBSERVED: 'unusable', 'LOST!': 'unusable' },
    'the control and an initialisation': { PRESENT: 'unusable', LOST: 'unusable', ABSENT: 'unusable', NOT_APPLICABLE: 'unusable', 'LOST!': 'unusable' },
    'the control alone': { PRESENT: 'unusable', LOST: 'unusable', ABSENT: 'unusable', NOT_APPLICABLE: 'unusable', 'LOST!': 'unusable' },
    'a deleted wipe': { PRESENT: 'lost', LOST: 'lost', ABSENT: 'lost', 'LOST!': 'lost' },
  },
};

for (const [control, readings] of Object.entries(SETTLED)) {
  for (const [name, expected] of Object.entries(readings)) {
    test(`an observer that ${control === 'control' ? 'counts over the file' : 'was pointed at one function'}, and ${name} in the machine code`, (t) => {
      for (const [state, verdict] of Object.entries(expected)) {
        const r = runWipe(t, {
          control, ir: { '-O2': { [WIPE]: state }, '-O0': { [WIPE]: 'LOST' } }, machine: { '-O2': MACHINE[name], '-O0': GONE },
        });
        const [row] = r.record.properties;
        assert.equal(row.verdict, verdict === 'lost' ? 'still-lost' : verdict, state);
        // Only what was read as lost may refuse the build, and only a reading
        // that answered the question may leave it without a word.
        const severities = r.findings.map((f) => f.severity);
        if (verdict === 'lost') assert.deepEqual(ids(r), ['VG-CFG-020:critical', 'VG-CFG-021:critical'], state);
        else assert.deepEqual(severities, verdict === 'unusable' ? ['low'] : [], state);
        assert.equal(r.complete, verdict !== 'unusable', state);
        assert.equal(r.record.complete, r.complete, state);
      }
    });
  }
}

test('a contradiction says what each reading found, in the row and in the finding', (t) => {
  const r = runWipe(t, { control: 'wipe_kept', ir: { '-O2': { [WIPE]: 'LOST' } }, machine: { '-O2': MACHINE['a wipe besides the control'] } });
  const said = /read LOST in the IR of the one function it was pointed at and .* found a wipe in sess_rotate besides the observer's control; the two may be about different statements/;
  assert.match(r.record.properties[0].note, said);
  assert.match(r.findings[0].detail, said);
  assert.match(r.findings[0].detail, /not a reading that the wipe was kept, and not one that it was lost/);
  assert.equal(r.builds.length, 1, 'nothing was recompiled');
  assert.equal(r.record.properties[0].before, 'LOST', 'both answers stay in the row');
  assert.equal(r.record.properties[0].machine.before.state, 'PRESENT');

  // Two readings that agree leave nothing to explain.
  const agreed = runWipe(t, { ir: { '-O2': { [WIPE]: 'PRESENT' } }, machine: { '-O2': MACHINE['a wipe besides the control'] } });
  assert.equal('note' in agreed.record.properties[0], false);
});

test('the control of a C++ observer is found under its mangled name, and nothing else is', (t) => {
  const pointed = (control) => runWipe(t, { control, ir: { '-O2': { [WIPE]: 'ABSENT' } }, machine: { '-O2': MACHINE['the control alone'] } }).record.verdict;
  assert.equal(pointed('_Z9wipe_keptPKc'), 'unusable');
  assert.equal(pointed('_ZN2vg9wipe_keptEPKc'), 'unusable');
  for (const other of ['_Z19wipe_kept_elsewherePKc', '_Z9wipe_leftPKc', 'wipe_kept_too', 'f_9wipe_kept']) assert.equal(pointed(other), 'no-loss', other);
});

test('a machine reading without its control says nothing, also beside a loss in the IR', (t) => {
  for (const reading of [HELD, GONE]) {
    for (const controlHeld of [false, null]) {
      const bare = runWipe(t, { ir: { '-O2': { [WIPE]: 'LOST' } }, machine: { '-O2': { ...reading, controlHeld } } });
      assert.deepEqual(ids(bare), ['VG-CFG-022:low'], `${reading.state} ${controlHeld}`);
      assert.equal('note' in bare.record.properties[0], false);
    }
  }
});

test('a wipe the recompile has in the machine code is not restored while the observer still reads it lost', (t) => {
  // The one the machine code has may be another one.
  const r = runWipe(t, {
    ir: { '-O2': { [WIPE]: 'LOST' }, '-O1': { [WIPE]: 'LOST' } },
    machine: { '-O2': GONE, '-O1': HELD },
    fallback: { enabled: true, profile: '-O1' },
  });
  assert.equal(r.record.verdict, 'reject');
  assert.equal(r.record.candidate, null);
  assert.equal(r.complete, false);
  assert.deepEqual(ids(r), ['VG-CFG-020:critical', 'VG-CFG-022:high']);
  assert.match(r.findings[1].detail, /read LOST in the IR and the machine-code reader found a wipe/);
  assert.match(r.record.properties[0].note, /^after the recompile, /);
});

test('a build that left no IR does not keep the machine code from answering', (t) => {
  const asked = (machine, extra = {}) => runWipe(t, { ir: { '-O2': { [WIPE]: 'PRESENT' } }, machine: { '-O2': machine }, fails: ['ir-O2'], ...extra });
  const kept = asked(HELD);
  assert.equal(kept.record.verdict, 'no-loss');
  assert.deepEqual(kept.findings, []);

  const gone = asked(GONE, { machine: { '-O2': GONE, '-O0': HELD }, fails: ['ir-O2', 'ir-O0'] });
  assert.equal(gone.record.verdict, 'restored');
  assert.deepEqual(ids(gone), ['VG-CFG-020:critical']);

  // A guard has no second reading, and what stopped the build is in the finding.
  const guard = asked(HELD, { ir: { '-O2': { [WIPE]: 'PRESENT', [GUARD]: 'PRESENT' } } });
  assert.equal(guard.complete, false);
  assert.deepEqual(guard.record.properties.map((p) => p.verdict), ['preserved', 'unusable']);
  assert.deepEqual(ids(guard), ['VG-CFG-022:low']);
  assert.match(guard.findings[0].detail, /observation-build-failed/);

  // With no reader, or no wipe asked about, nothing was read. The source may
  // simply not compile: that is for clang to say, so this does not refuse it.
  for (const r of [asked(HELD, { machine: null }), asked(HELD, { ir: { '-O2': { [GUARD]: 'PRESENT' } } })]) {
    assert.equal(r.record.reason, 'observation-build-failed');
    assert.equal(r.complete, false);
    assert.deepEqual(ids(r), ['VG-CFG-022:low']);
  }

  // An observer that had the IR and gave no answer is broken, and what it was
  // asked stays open whatever the machine code has.
  const failed = asked(HELD, { ir: { '-O1': { [WIPE]: 'PRESENT' } }, fails: [] });
  assert.equal(failed.record.reason, 'observer-failed');
  assert.equal(failed.complete, false);
  assert.deepEqual(ids(failed), ['VG-CFG-022:low']);
});

test('standard input is not read by this step, and nothing is claimed about it', (t) => {
  const r = runWipe(t, { argv: ['-c', '-O2', '-x', 'c', '-'], ir: { '-O2': { [GUARD]: 'LOST' } }, machine: { '-O2': UNREAD } });
  assert.equal(r.record.reason, 'source-is-standard-input');
  assert.equal(r.complete, false);
  assert.deepEqual(ids(r), ['VG-CFG-022:low']);
  assert.deepEqual(r.builds, [], 'an observation build would have read an empty file');
});

test('a property whose scope.files names neither this source nor a file it includes is not asked about', (t) => {
  const asked = (files, extra = {}) => runWipe(t, {
    ir: { '-O2': { [GUARD]: 'LOST', [WIPE]: 'PRESENT' }, '-O0': { [GUARD]: 'LOST', [WIPE]: 'PRESENT' } },
    machine: { '-O2': HELD, '-O0': HELD },
    scope: { [GUARD]: { files } },
    files: { 'includes.txt': 'guard.c parts/auth.c \\\n  include/a\\ b/creds.h ../common/x\\#y$$z.h\n' },
    dir: 'src',
    ...extra,
  });
  const out = asked(['auth.h', 'other/']);
  assert.equal(out.record.verdict, 'no-loss');
  assert.deepEqual(out.findings, []);
  assert.deepEqual(out.record.properties[0], {
    after: null, before: null, id: GUARD, note: 'scope.files does not name this source or a file it includes', verdict: 'not-applicable',
  });
  const listed = readFileSync(join(out.root, 'src', 'listed.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(listed, [['-c', 'guard.c', '-O2', '-MM', '-w', '-o', '-']], 'asked once, and it writes no file');

  // A wipe or a guard in a header is compiled here and nowhere else.
  for (const files of [['creds.h'], ['src/include/a b/creds.h'], ['src/parts/'], ['auth.c'], ['x#y$z.h'], ['common/x#y$z.h'], ['src'], ['nothing.c', 'src/{lib,parts}/*.c']]) {
    const r = asked(files);
    assert.equal(r.record.verdict, 'reject', files.join(' '));
    assert.equal(r.record.properties[0].verdict, 'still-lost', files.join(' '));
  }
  // A list clang did not give says nothing, and nothing is not "out of scope".
  assert.equal(asked(['other.c'], { files: {} }).record.verdict, 'reject');
  // Clang is not asked about a source that an entry names.
  assert.equal(existsSync(join(asked(['guard.c']).root, 'src', 'listed.log')), false);

  // With no property left to ask about, nothing is built at all.
  const none = asked(['other.c'], { scope: { [GUARD]: { files: ['other.c'] }, [WIPE]: { files: ['lib/'] } } });
  assert.deepEqual([none.record.status, none.record.reason, none.complete], ['not-applicable', 'not-in-scope', true]);
  assert.deepEqual([none.findings, none.builds], [[], []]);
  // One entry of the same id that names the file is enough to ask about it.
  const second = (files) => asked(['other.c'], { also: [{ id: GUARD, kind: 'must-survive', scope: { files } }] }).record;
  assert.deepEqual([second(['guard.c']).verdict, second(['guard.c']).counts.requested], ['reject', 2]);
  assert.equal(second(['third.c']).verdict, 'no-loss');
  const source = { compiler: NOWHERE, compilerArgv: ['-c', 'guard.c'], cwd: process.cwd(), root: process.cwd() };
  assert.equal(fallback.sourceInScope(['guard.c'], 'guard.c', source), true);
  assert.equal(fallback.sourceInScope(['other.c'], '-', source), false, 'standard input is no file, and is not read to find out');
  assert.equal(fallback.sourceInScope(undefined, '-', source), true);
});

test('a file with nothing to lose is not reported as one that kept something', (t) => {
  const r = runWipe(t, { ir: { '-O2': { [WIPE]: 'PRESENT' } }, machine: { '-O2': MACHINE['an initialisation'] } });
  assert.equal(r.record.status, 'observed');
  assert.equal(r.record.verdict, 'not-applicable');
  assert.equal(r.record.reason, 'nothing-to-lose');
  assert.deepEqual(r.record.counts, { lost: 0, notApplicable: 1, preserved: 0, requested: 1, restored: 0, stillLost: 0, unusable: 0 });
  assert.equal(r.record.properties[0].machine.before.state, 'NOT_APPLICABLE');
  assert.match(r.record.properties[0].note, /read PRESENT in the IR and .* found only zero writes that are no wipe$/);
  assert.match(r.record.claim, /nothing was observed to be kept/);
  assert.doesNotMatch(r.record.claim, /PRESENT/);
  assert.equal(r.record.candidate, null);

  // Next to a guard that was kept it is counted apart.
  const both = runWipe(t, { ir: { '-O2': { [GUARD]: 'PRESENT', [WIPE]: 'ABSENT' } }, machine: { '-O2': MACHINE['no zero write'] } });
  assert.equal(both.record.verdict, 'no-loss');
  assert.equal(both.complete, true);
  assert.match(both.record.claim, /^1 of 2 declared must-survive properties were observed PRESENT at -O2 and 1 had nothing in guard\.c that either reading knows as something to lose/);
  assert.deepEqual(both.record.properties.map((p) => p.verdict), ['preserved', 'not-applicable']);
});

test('a file with none of the functions the policy names is not asked about, whatever the observer counted in it', (t) => {
  const none = { ...HELD, state: 'NOT_APPLICABLE', reason: 'scope.functions names nothing defined in this file; it has 1 zero write, not examined', controlHeld: null, units: [] };
  for (const state of ['LOST', 'PRESENT', 'ABSENT', 'NOT_OBSERVED', 'LOST!']) {
    for (const control of ['control', 'wipe_kept']) {
      const r = runWipe(t, { ir: { '-O2': { [WIPE]: state } }, machine: { '-O2': none }, control });
      assert.deepEqual([r.record.verdict, r.complete, r.findings], ['not-applicable', true, []], state);
      assert.equal(r.record.properties[0].machine.before.reason, none.reason, 'and the record says why');
    }
  }
  // It is the shipping build that has nothing to lose. A recompile without the
  // functions is not one that has their wipes.
  const back = runWipe(t, { ir: { '-O2': { [WIPE]: 'LOST' }, '-O0': { [WIPE]: 'PRESENT' } }, machine: { '-O2': GONE, '-O0': none } });
  assert.equal(back.record.reason, 'machine-code-did-not-confirm');
});

for (const name of ['an initialisation', 'no zero write', 'the control alone']) {
  test(`a recompile with ${name} in the machine code is not a restoration`, (t) => {
    const r = runWipe(t, {
      control: 'wipe_kept', ir: { '-O2': { [WIPE]: 'LOST' }, '-O0': { [WIPE]: 'PRESENT' } }, machine: { '-O2': GONE, '-O0': MACHINE[name] },
    });
    assert.equal(r.record.verdict, 'reject');
    assert.equal(r.record.reason, 'machine-code-did-not-confirm');
    assert.equal(r.record.candidate, null);
    assert.equal(r.complete, false);
    assert.deepEqual(ids(r), ['VG-CFG-020:critical', 'VG-CFG-022:high']);
    assert.equal(r.record.properties[0].verdict, 'still-lost');
  });
}

test('a file with no wipe is still named beside a guard that could not be read', (t) => {
  const r = runWipe(t, { ir: { '-O2': { [GUARD]: 'PRESENT!', [WIPE]: 'ABSENT' } }, machine: { '-O2': MACHINE['no zero write'] } });
  assert.equal(r.record.verdict, 'unusable');
  assert.equal(r.complete, false);
  assert.deepEqual(r.record.counts, { lost: 0, notApplicable: 1, preserved: 0, requested: 2, restored: 0, stillLost: 0, unusable: 1 });
  assert.match(r.record.claim, /^0 of 2 .* 1 could not be read, 1 had nothing in guard\.c that either reading knows as something to lose; nothing was recompiled$/);
});

test('a guard the observer did not observe is not a guard that was lost', (t) => {
  const r = runWipe(t, { ir: { '-O2': { [GUARD]: 'NOT_OBSERVED' } }, machine: null });
  assert.equal(r.record.verdict, 'unusable');
  assert.equal(r.complete, false);
  assert.deepEqual(ids(r), ['VG-CFG-022:low']);
});

// ---------------------------------------------------------------------------
// A candidate has to have what the build it stands in for has
// ---------------------------------------------------------------------------

test('a recompile that loses another property gives no candidate', (t) => {
  // The guard comes back at -O1 and the wipe, still there at -O2, goes.
  const at = (level) => ({ enabled: true, profile: level });
  const guardBack = { '-O2': { [GUARD]: 'LOST', [WIPE]: 'PRESENT' }, '-O1': { [GUARD]: 'PRESENT', [WIPE]: 'PRESENT' } };
  const r = runWipe(t, { ir: guardBack, machine: { '-O2': HELD, '-O1': GONE }, fallback: at('-O1') });
  assert.equal(r.record.verdict, 'reject');
  assert.equal(r.record.reason, 'fallback-loses-another-property');
  assert.equal(r.record.candidate, null);
  assert.equal(r.complete, true, 'every reading was made');
  assert.deepEqual(ids(r), ['VG-CFG-020:critical', 'VG-CFG-021:critical']);
  assert.match(r.findings[0].detail, /survive\.authorization-check was observed .* brings it back and loses survive\.secure-wipe/);
  assert.match(r.findings[1].detail, /^survive\.secure-wipe is not PRESENT after recompiling guard\.c at -O1/);
  assert.match(r.record.claim, /loses survive\.secure-wipe.*rejected$/);
  assert.deepEqual(r.record.properties.map((p) => [p.id, p.verdict, p.before, p.after]), [
    [GUARD, 'restored', 'LOST', 'PRESENT'], [WIPE, 'preserved', 'PRESENT', 'PRESENT'],
  ]);
  assert.equal(r.record.properties[1].machine.after.state, 'LOST');
  assert.equal(r.builds.filter((b) => !b.includes('-emit-llvm')).length, 0, 'no candidate was even built');

  // The other way round, with the guard as the one that goes.
  const wipeBack = runWipe(t, {
    ir: { '-O2': { [GUARD]: 'PRESENT', [WIPE]: 'LOST' }, '-O0': { [GUARD]: 'LOST', [WIPE]: 'PRESENT' } }, machine: { '-O2': GONE, '-O0': HELD },
  });
  assert.equal(wipeBack.record.reason, 'fallback-loses-another-property');
  assert.equal(wipeBack.record.candidate, null);
  const lenient = runWipe(t, { ir: guardBack, machine: { '-O2': HELD, '-O1': GONE }, fallback: { ...at('-O1'), rejectIfStillLost: false } });
  assert.deepEqual(ids(lenient), ['VG-CFG-020:critical', 'VG-CFG-021:high']);

  // A third property nobody could read leaves the check unfinished all the same.
  const ir = Object.fromEntries(Object.entries(guardBack).map(([opt, states]) => [opt, { ...states, 'survive.bounds-check': 'PRESENT!' }]));
  const unread = runWipe(t, { ir, machine: { '-O2': HELD, '-O1': GONE }, fallback: at('-O1') });
  assert.equal(unread.record.reason, 'fallback-loses-another-property');
  assert.equal(unread.complete, false);
  assert.equal(unread.record.complete, false);
});

test('a property the recompile was not confirmed to keep gives no candidate either', (t) => {
  const ir = { '-O2': { [GUARD]: 'LOST', [WIPE]: 'PRESENT' }, '-O0': { [GUARD]: 'PRESENT', [WIPE]: 'PRESENT' } };
  const r = runWipe(t, { ir, machine: { '-O2': HELD, '-O0': UNREAD } });
  assert.equal(r.record.verdict, 'reject');
  assert.equal(r.record.reason, 'machine-code-did-not-confirm');
  assert.equal(r.record.candidate, null);
  assert.equal(r.complete, false);
  assert.equal(r.record.complete, false);
  assert.deepEqual(ids(r), ['VG-CFG-020:critical', 'VG-CFG-022:high']);

  // What this build did not have either is not something the recompile gave up.
  for (const machine of [{ '-O2': UNREAD, '-O0': UNREAD }, { '-O2': MACHINE['an initialisation'], '-O0': MACHINE['an initialisation'] }]) {
    const other = runWipe(t, { ir, machine });
    assert.equal(other.record.verdict, 'restored');
    assert.equal(other.record.candidate.profile, '-O0');
  }
  // Unless the recompile was read to lose it: that nobody could read it in this
  // build does not make it a candidate.
  const worse = runWipe(t, { ir, machine: { '-O2': UNREAD, '-O0': GONE } });
  assert.equal(worse.record.verdict, 'reject');
  assert.equal(worse.record.reason, 'fallback-loses-another-property');
  assert.equal(worse.record.candidate, null);
  assert.equal(worse.complete, false);
  assert.deepEqual(ids(worse), ['VG-CFG-022:low', 'VG-CFG-020:critical', 'VG-CFG-021:critical']);

  // And unless the policy does not ask about it here.
  const elsewhere = runWipe(t, { ir, machine: { '-O2': HELD, '-O0': GONE }, scope: { [WIPE]: { files: ['other.c'] } }, files: { 'includes.txt': 'guard.c' } });
  assert.equal(elsewhere.record.verdict, 'restored');
  assert.deepEqual(elsewhere.reads, []);

  const kept = runWipe(t, { ir, machine: { '-O2': HELD, '-O0': HELD } });
  assert.equal(kept.record.verdict, 'restored');
  assert.equal(kept.record.properties[1].machine.after.state, 'PRESENT', 'and the record shows it was read');
});

test('a restoration without an artefact says so and is not complete', (t) => {
  // The failed build leaves a file behind, and that file is not a candidate.
  const r = runWipe(t, {
    ir: { '-O2': { [GUARD]: 'LOST' }, '-O0': { [GUARD]: 'PRESENT' } }, machine: null, fails: ['object-O0'],
  });
  assert.equal(r.record.verdict, 'restored');
  assert.equal(r.record.candidate, null);
  assert.equal(r.complete, false);
  assert.equal(r.record.complete, false);
  assert.deepEqual(ids(r), ['VG-CFG-020:critical', 'VG-CFG-022:high']);
  assert.match(r.record.claim, /the candidate artefact could not be built, so none is recorded, and the build this command line asks for does not have it$/);
  assert.doesNotMatch(r.record.claim, /the candidate is recorded/);
});

test('a guard the recompile could not be read for was not restored', (t) => {
  // The machine code has nothing to say about a guard, so the finding is the one
  // for a rescue that did not work and not the one for a wipe left unconfirmed.
  const r = runWipe(t, { ir: { '-O2': { [GUARD]: 'LOST' }, '-O0': { [GUARD]: 'PRESENT!' } }, machine: { '-O0': HELD } });
  assert.equal(r.record.verdict, 'reject');
  assert.equal(r.record.reason, 'still-lost');
  assert.deepEqual(ids(r), ['VG-CFG-020:critical', 'VG-CFG-021:critical']);
  assert.deepEqual(r.reads, [], 'the reader is not asked about a guard');
});

test('an answer that a unit it lists takes back is no answer', (t) => {
  const lostUnit = GONE.units[0];
  const unreadUnit = { ...lostUnit, state: 'NOT_OBSERVED' };
  for (const state of ['PRESENT', 'NOT_APPLICABLE', 'ABSENT']) {
    for (const bad of [lostUnit, unreadUnit]) {
      const answer = { ...HELD, state, units: [GONE.units[1], bad] };
      const kept = runWipe(t, { ir: { '-O2': { [WIPE]: 'PRESENT' } }, machine: { '-O2': answer } });
      assert.equal(kept.record.verdict, 'unusable', `${state} over ${bad.state}`);
      assert.equal(kept.complete, false);
      const { before } = kept.record.properties[0].machine;
      assert.equal(before.state, 'NOT_OBSERVED');
      assert.equal(before.reason, `the reader answered ${state} and lists handle_request as ${bad.state}, so its answer contradicts itself`);
      assert.equal(before.notPresent[0].state, bad.state, 'the unit that takes it back stays in the record');

      const back = runWipe(t, {
        ir: { '-O2': { [WIPE]: 'LOST' }, '-O0': { [WIPE]: 'PRESENT' } },
        machine: { '-O2': GONE, '-O0': answer },
      });
      assert.notEqual(back.record.verdict, 'restored');
      assert.equal(back.record.candidate, null);
    }
  }
  // A unit with nothing to ask about does not take a PRESENT back.
  const mixed = { ...HELD, units: [GONE.units[1], { ...lostUnit, state: 'NOT_APPLICABLE', spans: [] }] };
  assert.equal(runWipe(t, { ir: { '-O2': { [WIPE]: 'PRESENT' } }, machine: { '-O2': mixed } }).record.verdict, 'no-loss');
});

// ---------------------------------------------------------------------------
// Each wipe of the file is judged by itself
//
// A reader lists every statement: the function whose machine code it is in, its line,
// and the functions it was inlined from. What is written here as
// `['login', 7, 'LOST', 'scrub']` is line 7, lost in `login`, written in `scrub`.
// ---------------------------------------------------------------------------

const listing = (...statements) => {
  const by = new Map();
  for (const [name, line, state, ...from] of statements) {
    if (!by.has(name)) by.set(name, []);
    by.get(name).push({ line, state, reason: null, attributed: true, from });
  }
  const worst = (states) => ['LOST', 'NOT_OBSERVED', 'PRESENT', 'NOT_APPLICABLE'].find((s) => states.includes(s));
  const units = [...by].map(([name, spans]) => ({ function: name, state: worst(spans.map((sp) => sp.state)), readAt: 'function', spans }));
  return { state: worst(units.map((u) => u.state)), reason: null, controlHeld: true, observationBuilds: 2, units };
};
const body = (name, ...calls) => `define dso_local void @${name}(ptr noundef %0) #0 {\n  %2 = alloca ptr, align 8\n${calls.map((c) => `  call void @${c}(ptr noundef %2)\n`).join('')}  ret void\n}\n\n`;
const lostAt = (t, before, after, { ir = '', ...extra } = {}) => runWipe(t, {
  ir: { '-O2': { [WIPE]: 'LOST' }, '-O0': { [WIPE]: 'PRESENT' } },
  machine: { '-O2': listing(...before), '-O0': listing(...after) },
  files: { 'body-O0.ll': ir },
  ...extra,
});
const refused = (r, missing) => {
  assert.equal(r.record.verdict, 'reject');
  assert.equal(r.record.reason, 'machine-code-did-not-confirm');
  assert.equal(r.record.properties[0].verdict, 'still-lost');
  assert.equal(r.record.candidate, null);
  assert.equal(r.complete, false);
  assert.deepEqual(ids(r), ['VG-CFG-020:critical', 'VG-CFG-022:high']);
  assert.match(r.findings[1].detail, new RegExp(`the machine-code reader did not find ${missing}`));
  assert.match(r.record.properties[0].note, /^after the recompile, of the wipes this build was read to have or to have lost, /);
};

test('a wipe that is gone is not restored by one somewhere else in the file', (t) => {
  // `login` calls a C99 inline helper: at -O2 its body is inlined and the wipe
  // deleted, at -O0 the call goes to another file. `session_end` has a wipe of its own.
  const before = [['login', 14, 'LOST', 'scrub'], ['session_end', 21, 'PRESENT']];
  refused(lostAt(t, before, [['session_end', 21, 'PRESENT']], { ir: body('login', 'scrub') + body('session_end', 'llvm.memset.p0.i64') }),
    'line 14 in login \\(inlined from scrub\\)\\.');

  // A macro that expands to nothing without optimisation leaves nothing to list.
  refused(lostAt(t, [['login', 14, 'LOST'], ['session_end', 21, 'PRESENT']], [['session_end', 21, 'PRESENT']]), 'line 14 in login\\.');
  // A statement that is listed and set aside is not one that is there.
  refused(lostAt(t, [['login', 14, 'LOST'], ['session_end', 21, 'PRESENT']], [['login', 14, 'NOT_APPLICABLE'], ['session_end', 21, 'PRESENT']]), 'line 14 in login\\.');
  // Neither is another statement of the same function.
  refused(lostAt(t, [['login', 14, 'LOST'], ['login', 16, 'LOST']], [['login', 16, 'PRESENT']]), 'line 14 in login\\.');

  // A long list is cut, and says so.
  const many = [1, 2, 3, 4, 5, 6].map((line) => ['login', line, 'LOST']);
  refused(lostAt(t, many, [['session_end', 21, 'PRESENT']]), 'line 1 in login; line 2 in login; line 3 in login; line 4 in login; and 2 more\\.');
});

test('a wipe this build has and the recompile does not gives no candidate', (t) => {
  // Under one property: one statement comes back and another one goes.
  refused(lostAt(t, [['login', 14, 'LOST'], ['rotate', 30, 'PRESENT']], [['login', 14, 'PRESENT']]), 'line 30 in rotate\\.');

  // Beside a guard that comes back.
  const ir = { '-O2': { [WIPE]: 'PRESENT', [GUARD]: 'LOST' }, '-O0': { [WIPE]: 'PRESENT', [GUARD]: 'PRESENT' } };
  const kept = (after) => runWipe(t, { ir, machine: { '-O2': listing(['login', 14, 'PRESENT'], ['rotate', 30, 'PRESENT']), '-O0': listing(...after) } });
  const r = kept([['rotate', 30, 'PRESENT']]);
  assert.equal(r.record.reason, 'machine-code-did-not-confirm');
  assert.equal(r.record.candidate, null);
  assert.deepEqual(ids(r), ['VG-CFG-020:critical', 'VG-CFG-022:high']);
  assert.match(r.findings[1].title, /not confirmed to keep/);
  assert.match(r.findings[1].detail, /did not find line 14 in login\./);
  assert.equal(kept([['rotate', 30, 'PRESENT'], ['login', 14, 'PRESENT']]).record.verdict, 'restored');
});

test('a wipe inlined here and in the helper\'s own body in the recompile is the same one, when the code still leads there', (t) => {
  const before = [['login', 3, 'LOST', 'scrub'], ['session_end', 3, 'PRESENT', 'scrub']];
  const after = [['scrub', 3, 'PRESENT']];
  const verdict = (ir, b = before, a = after) => lostAt(t, b, a, { ir }).record.verdict;
  assert.equal(verdict(body('login', 'scrub') + body('session_end', 'scrub') + body('scrub', 'llvm.memset.p0.i64')), 'restored');
  // `login` only calls it when the length is known, which it is not at -O0.
  refused(lostAt(t, before, after, { ir: body('login', 'scrub_slow') + body('session_end', 'scrub') + body('scrub') }), 'line 3 in login \\(inlined from scrub\\)\\.');
  // A call to something this file does not define does not lead to what it does.
  assert.equal(verdict(body('login', 'scrub_elsewhere') + body('session_end', 'scrub') + body('scrub')), 'reject');

  // Through another function, and through a pointer in a table.
  const nested = body('login', 'finish') + body('finish', 'scrub') + body('session_end', 'scrub') + body('scrub');
  assert.equal(verdict(nested), 'restored');
  // Inlined twice over: the statement is written in the first of the two.
  assert.equal(verdict(nested, [['login', 3, 'LOST', 'scrub', 'finish'], ['session_end', 3, 'PRESENT', 'scrub']]), 'restored');
  const table = '@ops = internal constant [2 x ptr] [ptr @scrub, ptr null], align 16\n@other = internal global i32 0\n';
  assert.equal(verdict(table + body('login').replace('  ret', '  %3 = load ptr, ptr @ops, align 16\n  call void %3(ptr %2)\n  ret') + body('session_end', 'scrub') + body('scrub')), 'restored');
  assert.equal(verdict(table + body('login').replace('  ret', '  %3 = load i32, ptr @other\n  ret') + body('session_end', 'scrub') + body('scrub')), 'reject');

  // With no IR of the recompile, only the same function answers for it.
  assert.equal(lostAt(t, before, after, { fails: ['ir-O0'] }).record.verdict, 'reject');
  assert.equal(lostAt(t, before, before.map(([f, line, , from]) => [f, line, 'PRESENT', from]), { fails: ['ir-O0'] }).record.verdict, 'restored');
});

test('a wipe in a header is listed at the call where it is inlined and at its own line where it is not', (t) => {
  const ir = body('login', 'scrub') + body('scrub');
  assert.equal(lostAt(t, [['login', 14, 'LOST', 'scrub'], ['login', 18, 'LOST', 'scrub']], [['scrub', 2, 'PRESENT']], { ir }).record.verdict, 'restored');
  // A copy that was also kept out of line does not make line 14 a line of `scrub`.
  assert.equal(lostAt(t, [['login', 14, 'LOST', 'scrub'], ['scrub', 2, 'PRESENT']], [['scrub', 2, 'PRESENT']], { ir }).record.verdict, 'restored');
  // Here 5 and 6 are lines of `scrub` itself, and only one of them came back.
  refused(lostAt(t, [['login', 5, 'LOST', 'scrub'], ['login', 6, 'LOST', 'scrub']], [['scrub', 6, 'PRESENT']], { ir }), 'line 5 in login \\(inlined from scrub\\)\\.');
  // Between two inlined copies the line is the call's, so another call is another wipe.
  refused(lostAt(t, [['login', 14, 'LOST', 'scrub']], [['login', 18, 'PRESENT', 'scrub']], { ir }), 'line 14 in login');
  // And one written in another function never answers.
  refused(lostAt(t, [['login', 14, 'LOST', 'scrub']], [['login', 2, 'PRESENT']], { ir }), 'line 14 in login');
});

test('the functions a reader names are found among the symbols of the IR', (t) => {
  const verdict = (from, to, ir) => lostAt(t, [[from, 14, 'LOST', to]], [[to, 2, 'PRESENT']], { ir }).record.verdict;
  assert.equal(verdict('login', '~Secret', body('_Z5loginPKc', '_ZN6SecretD1Ev') + body('_ZN6SecretD1Ev', '_ZN6SecretD2Ev') + body('_ZN6SecretD2Ev')), 'restored');
  assert.equal(verdict('login', '~Secret', body('_Z5loginPKc', '_ZN5TokenD2Ev') + body('_ZN5TokenD2Ev') + body('_ZN6SecretD2Ev')), 'reject');
  assert.equal(verdict('login', 'operator()', body('_Z5loginPKc', '_ZZ5loginPKcENK3$_0clEv') + body('"_ZZ5loginPKcENK3$_0clEv"')), 'restored');
  assert.equal(verdict('login', 'operator()', body('login', 'scrub') + body('scrub')), 'reject', 'and a C function is no operator');
  assert.equal(verdict('login', 'scrub', body('login', '"scrub.__uniq.12"') + body('"scrub.__uniq.12"')), 'restored');
  assert.equal(verdict('login', 'scrub', body('login', 'scrub2') + body('scrub2') + body('scrub')), 'reject');
  // Two overloads, of which `login` calls the one another file defines.
  assert.equal(verdict('login', 'scrub', `declare void @_Z5scrubi(i32)\n${body('_Z5scrubPc')}${body('_Z5loginPKc', '_Z5scrubi')}`), 'reject');
  // Metadata after the last body belongs to no function.
  assert.equal(verdict('login', 'scrub', `${body('scrub')}${body('login')}!0 = !{ptr @scrub}\n`), 'reject');
  // A name behind an assembler label, and one with characters that need quotes.
  assert.equal(verdict('login', '_scrub', body('login', '"\\01_scrub"') + body('"\\01_scrub"')), 'restored');
});

test('a reading that names no statement cannot show that one came back', (t) => {
  const bare = { ...GONE, units: [{ ...GONE.units[0], spans: [] }] };
  const r = runWipe(t, { ir: { '-O2': { [WIPE]: 'LOST' }, '-O0': { [WIPE]: 'PRESENT' } }, machine: { '-O2': bare, '-O0': HELD } });
  refused(r, 'any of them, because the reading of this build names none');
});

test('a unit that lists a lost statement is not PRESENT whatever it says of itself', (t) => {
  const answer = listing(['login', 14, 'PRESENT'], ['rotate', 30, 'PRESENT']);
  answer.units[1].spans.push({ line: 31, state: 'LOST', reason: null, attributed: true, from: [] });
  const r = runWipe(t, { ir: { '-O2': { [WIPE]: 'PRESENT' } }, machine: { '-O2': answer } });
  assert.equal(r.record.verdict, 'unusable');
  assert.match(r.record.properties[0].machine.before.reason, /answered PRESENT and lists rotate as LOST, so its answer contradicts itself/);
});

test('a wipe that was not confirmed and a property that could not be read are two findings with their own counts', (t) => {
  const r = runWipe(t, {
    ir: { '-O2': { [WIPE]: 'PRESENT', 'survive.bounds-check': 'PRESENT!', [GUARD]: 'PRESENT' } },
    machine: { '-O2': UNREAD },
  });
  assert.deepEqual(ids(r), ['VG-CFG-022:low', 'VG-CFG-022:low']);
  const [wipe, unreadable] = r.findings;
  assert.match(wipe.title, /not confirmed in the machine code/);
  assert.match(wipe.detail, /^At -O2, survive\.secure-wipe: /);
  assert.match(wipe.detail, /the build carried no line table/);
  assert.match(unreadable.title, /no usable state/);
  assert.match(unreadable.detail, /^1 of 3 declared must-survive properties came back /);
  assert.deepEqual(r.record.counts, { lost: 0, notApplicable: 0, preserved: 1, requested: 3, restored: 0, stillLost: 0, unusable: 2 });
  assert.match(r.record.claim, /^1 of 3 .* 2 could not be read/);

  // Two readings that were made and disagree are not a reading that failed.
  const apart = runWipe(t, { ir: { '-O2': { [WIPE]: 'LOST', [GUARD]: 'PRESENT!' } }, machine: { '-O2': HELD } });
  assert.deepEqual(apart.findings.map((f) => f.title), [
    'The two readings of a wipe the policy declares must survive do not answer the same thing', unreadable.title,
  ]);
  assert.match(apart.findings[0].detail, /^At -O2, survive\.secure-wipe: the observer read LOST in the IR and the machine-code reader found a wipe in handle_request, wipe_kept; /);
  assert.match(apart.findings[1].detail, /^1 of 2 declared must-survive properties came back /);
  assert.match(apart.record.claim, /^0 of 2 .* 1 had two readings that do not answer the same thing, 1 could not be read; nothing was recompiled$/);
  assert.doesNotMatch(JSON.stringify([apart.findings[0], runWipe(t, { ir: { '-O2': { [WIPE]: 'LOST' } }, machine: { '-O2': HELD } }).record.claim]), /could not be read|not confirmed in/);

  // One of them alone does not bring the other's finding with it.
  const alone = runWipe(t, { ir: { '-O2': { 'survive.bounds-check': 'PRESENT!' } }, machine: null });
  assert.deepEqual(alone.findings.map((f) => f.title), [unreadable.title]);
});

test('what the record keeps of a reading is what the reader said, and only integers', (t) => {
  const span = (over) => ({ line: 7, state: 'LOST', reason: 'gone', attributed: true, ...over });
  const spans = [
    span({ attributed: false }), span({ attributed: 'yes' }), span({ line: 7.5 }), span({ line: '7' }), span({ line: undefined }),
  ];
  const r = runWipe(t, {
    ir: { '-O2': { [WIPE]: 'PRESENT' }, '-O0': { [WIPE]: 'PRESENT' } },
    machine: { '-O2': { ...GONE, units: [{ ...GONE.units[0], spans }] }, '-O0': HELD },
  });
  assert.deepEqual(
    r.record.properties[0].machine.before.notPresent[0].spans.map((sp) => [sp.line, sp.attributed]),
    [[7, false], [7, false], [null, true], [null, true], [null, true]],
  );
});

test('only a reader that answers true applies to an id', (t) => {
  const reader = { applies: () => 'yes', read: () => assert.fail('asked although applies() did not answer true') };
  const r = runWipe(t, { ir: { '-O2': { [WIPE]: 'PRESENT' } }, reader });
  assert.equal(r.record.verdict, 'unusable');
  assert.match(r.findings[0].detail, /no machine-code reader was passed/);
});

test('a guard the IR never had is a loss, and no finding blames the machine code for it', (t) => {
  const r = runWipe(t, { ir: { '-O2': { [GUARD]: 'ABSENT' }, '-O0': { [GUARD]: 'PRESENT' } }, machine: null });
  assert.equal(r.record.verdict, 'restored');
  assert.doesNotMatch(r.findings[0].detail, /machine code/);
});

test('a machine-code loss stands on its own when the IR history is incomplete', (t) => {
  const r = runWipe(t, {
    ir: { '-O2': { [WIPE]: 'PRESENT!' }, '-O0': { [WIPE]: 'PRESENT' } },
    machine: { '-O2': GONE, '-O0': HELD },
  });
  assert.equal(r.record.counts.lost, 1);
  assert.equal(r.record.counts.unusable, 0);
  assert.equal(r.record.verdict, 'restored');
});

test('a file with no guard in it has not lost one', (t) => {
  const none = runWipe(t, { ir: { '-O2': { [GUARD]: 'NOT_APPLICABLE' } }, machine: null });
  assert.deepEqual([none.record.verdict, none.record.reason, none.complete], ['not-applicable', 'nothing-to-lose', true]);
  assert.deepEqual(none.findings, []);
  assert.equal(none.builds.length, 1, 'nothing was recompiled');
  // Of an unfinished reading it is no answer.
  assert.equal(runWipe(t, { ir: { '-O2': { [GUARD]: 'NOT_APPLICABLE!' } }, machine: null }).record.verdict, 'unusable');

  // It does not say that a guard came back, or that the recompile kept one.
  const back = runWipe(t, { ir: { '-O2': { [GUARD]: 'LOST' }, '-O0': { [GUARD]: 'NOT_APPLICABLE' } }, machine: null });
  assert.equal(back.record.reason, 'still-lost');
  assert.deepEqual(ids(back), ['VG-CFG-020:critical', 'VG-CFG-021:critical']);
  const other = 'survive.bounds-check';
  const kept = runWipe(t, { ir: { '-O2': { [GUARD]: 'LOST', [other]: 'PRESENT' }, '-O0': { [GUARD]: 'PRESENT', [other]: 'NOT_APPLICABLE' } }, machine: null });
  assert.equal(kept.record.verdict, 'reject');
  assert.equal(kept.record.candidate, null);
});

test('a guard is still settled by the IR, with a reader present or not', (t) => {
  for (const machine of [null, {}]) {
    const r = runWipe(t, { ir: { '-O2': { [GUARD]: 'LOST' }, '-O0': { [GUARD]: 'PRESENT' } }, machine });
    assert.equal(r.record.verdict, 'restored');
    assert.equal(r.complete, true);
    assert.deepEqual(r.reads, []);
    assert.deepEqual(r.record.properties, [{ after: 'PRESENT', before: 'LOST', id: GUARD, verdict: 'restored' }]);
  }
});

test('a guard that came back does not carry a wipe that did not', (t) => {
  const both = (machine) => runWipe(t, {
    ir: { '-O2': { [GUARD]: 'LOST', [WIPE]: 'LOST' }, '-O0': { [GUARD]: 'PRESENT', [WIPE]: 'PRESENT' } },
    machine: { '-O2': GONE, '-O0': machine },
  });
  for (const [machine, reason, expected] of [
    [GONE, 'still-lost', ['VG-CFG-020:critical', 'VG-CFG-021:critical', 'VG-CFG-020:critical']],
    [UNREAD, 'machine-code-did-not-confirm', ['VG-CFG-020:critical', 'VG-CFG-022:high', 'VG-CFG-020:critical']],
  ]) {
    const r = both(machine);
    assert.equal(r.record.reason, reason);
    assert.equal(r.record.candidate, null);
    assert.deepEqual(r.record.counts, { lost: 2, notApplicable: 0, preserved: 0, requested: 2, restored: 1, stillLost: 1, unusable: 0 });
    assert.deepEqual(ids(r), expected);
    assert.deepEqual(r.record.properties.map((p) => [p.id, p.verdict]), [[GUARD, 'restored'], [WIPE, 'still-lost']]);
  }
  assert.equal(both(HELD).record.verdict, 'restored');
});

test('a rejection next to an unreadable property says it is incomplete in the record too', (t) => {
  const r = runWipe(t, {
    ir: { '-O2': { [GUARD]: 'LOST', 'survive.bounds-check': 'PRESENT!' }, '-O0': { [GUARD]: 'LOST', 'survive.bounds-check': 'PRESENT' } },
    machine: null,
  });
  assert.equal(r.record.verdict, 'reject');
  assert.equal(r.complete, false);
  assert.equal(r.record.complete, false, 'the record said complete here while the run said it was not');
});

test('one machine reading per level answers for every id that needs one', (t) => {
  const reads = [];
  const r = runWipe(t, {
    argv: ['-c', 'guard.c', '-O1'],
    ir: {
      '-O1': { 'survive.other-wipe': 'PRESENT', [WIPE]: 'PRESENT' },
      '-O0': { 'survive.other-wipe': 'PRESENT', [WIPE]: 'PRESENT' },
    },
    reader: {
      applies: () => true,
      read: ({ extraFlags }) => { reads.push(extraFlags); return extraFlags.length === 0 ? GONE : HELD; },
    },
  });
  assert.equal(r.record.verdict, 'restored');
  assert.deepEqual(r.record.counts, { lost: 2, notApplicable: 0, preserved: 0, requested: 2, restored: 2, stillLost: 0, unusable: 0 });
  assert.deepEqual(reads, [[], ['-O0']], 'each reading is a set of builds, so it is made once');
});

test('no absolute path a reader puts in its answer reaches the record or a finding', (t) => {
  const quoted = [
    // [what the reader says, what is recorded]
    ['cannot open /home/u/x.o', 'cannot open <path>'],
    ['/home/u/x.o', '<path>'],
    ['cannot open `/home/u/x.o', 'cannot open `<path>'],
    ["cannot open '/home/u/x.o'", "cannot open '<path>'"],
    ['see </home/u/x.o>', 'see <<path>'],
    ['>/home/u/x.o', '><path>'],
    ['a;/home/u/x.o', 'a;<path>'],
    ['x|/home/u/x', 'x|<path>'],
    ['{/home/u/x}', '{<path>'],
    ['@/home/u/args.rsp', '@<path>'],
    ['at \u2014/home/u/x', 'at \u2014<path>'],
    ['with -I/home/u/inc', 'with -I<path>'],
    ['-isystem/home/u/inc', '-isystem<path>'],
    ['--sysroot=/home/u/root', '--sysroot=<path>'],
    ['-Wl,-rpath,/home/u/lib', '-Wl,-rpath,<path>'],
    ['open C:\\Users\\u\\x', 'open <path>'],
    ['open C:/Users/u/x', 'open <path>'],
    ['open \\\\srv\\u\\x', 'open <path>'],
    // A relative path is not one, and is what makes the reason worth reading.
    ['in src/u/x.c line 3', 'in src/u/x.c line 3'],
    ['in ./u/x.c and ../u/y.c', 'in ./u/x.c and ../u/y.c'],
    ['include/c++/13/u', 'include/c++/13/u'],
    ['read/write', 'read/write'],
  ];
  const r = runWipe(t, {
    ir: { '-O2': { [WIPE]: 'LOST' }, '-O0': { [WIPE]: 'PRESENT' } },
    machine: {
      '-O2': GONE,
      '-O0': {
        ...UNREAD,
        reason: quoted[0][0],
        units: [{
          function: 'handle_request', state: 'NOT_OBSERVED', readAt: 'function',
          spans: quoted.map(([reason], line) => ({ line, state: 'NOT_OBSERVED', reason, attributed: false })),
        }, {
          // Every field of a unit is the reader's own text, not only the reasons.
          function: 'operator/ in /home/u/x.cc', state: '/home/u/state', readAt: '/home/u/x.cc',
          spans: [{ line: 1, state: '/home/u/state', reason: null, attributed: false }],
        }],
      },
    },
  });
  const { after } = r.record.properties[0].machine;
  assert.equal(after.reason, quoted[0][1]);
  assert.deepEqual(after.notPresent[0].spans.map((sp) => sp.reason), quoted.map(([, recorded]) => recorded));
  assert.deepEqual(after.notPresent[1], {
    function: 'operator/ in <path>',
    readAt: '<path>',
    spans: [{ attributed: false, line: 1, reason: null, state: '<path>' }],
    state: '<path>',
  });
  assert.equal(/[\\/]home[\\/]|Users|srv/.test(JSON.stringify([r.record, r.findings])), false);
});

test('a table that still sends the wipe to -O1 cannot make a passing build', (t) => {
  // A table derived before the generator read machine code says -O1. The level a
  // table names is a level to try, and this is where the try is judged.
  const envelope = '{"cells":[]}\n';
  const config = { cc: 'clang-18', freestanding: false, lto: 'none', ndebug: false, opt: '-O2', target: 'host' };
  const table = {
    schemaVersion: 'vibeguard.fallback-table/1',
    source: { cells: 0, path: 'envelope.json', schemaVersion: null, sha256: createHash('sha256').update(envelope).digest('hex') },
    rows: [{
      propertyId: WIPE, from: config, lostSubjects: ['erasure'], resolution: 'fallback', to: { ...config, opt: '-O1' }, profile: '-O1', rejected: [],
      evidence: [{ controlHeld: true, measurement: 'OK', state: 'PRESENT', subject: 'erasure' }],
    }],
  };
  const r = runWipe(t, {
    ir: { '-O2': { [WIPE]: 'LOST' }, '-O1': { [WIPE]: 'PRESENT' } },
    machine: { '-O2': GONE, '-O1': GONE },
    fallback: { enabled: true, profile: 'auto', profileTable: 'table.json' },
    files: { 'table.json': JSON.stringify(table), 'envelope.json': envelope },
  });
  assert.equal(r.record.profile, '-O1');
  assert.equal(r.record.verdict, 'reject');
  assert.equal(r.record.candidate, null);
});

test('observe is exported with the command builder it needs', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vg-fb-observe-')));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  writeFileSync(join(root, 'fake-cc.mjs'), FAKE_CC);
  writeFileSync(join(root, 'fake-observer.mjs'), FAKE_OBSERVER);
  writeFileSync(join(root, 'plan.json'), JSON.stringify({ '-O2': { [WIPE]: 'LOST' } }));
  const r = fallback.observe({
    compiler: process.execPath,
    compilerArgv: [join(root, 'fake-cc.mjs'), '-c', 'guard.c', '-O2'],
    cwd: root,
    env: process.env,
    workDir: join(root, 'work'),
    label: 'before',
    extraFlags: fallback.IR_FLAGS,
    observerPath: fallback.observerCommand(join(root, 'fake-observer.mjs')),
    observerArgv: [],
    unit: 'guard.c',
    profile: '-O2',
  });
  assert.equal(r.ok, true, r.detail);
  assert.equal(r.byId.get(WIPE).finalState, 'LOST');
});

// ---------------------------------------------------------------------------
// The fixture observer's counting rule, so that the live tests below rest on
// something that has itself been checked
// ---------------------------------------------------------------------------

test('the fixture observer counts call sites, not the declaration that outlives them', () => {
  const ir = [
    'declare i32 @vg_authorize(i32)',
    'define i32 @open_vault(i32 %0) {',
    '  %2 = call i32 @vg_authorize(i32 %0)',
    '  ret i32 %2',
    '}',
  ].join('\n');
  assert.deepEqual(countCallSites(ir, 'vg_authorize'), { sites: 1, declares: 1 });

  // The shape that defeats a symbol grep: the call is gone, the declaration is
  // not. A naive oracle reports 1 here and blames whatever finally sweeps it.
  const swept = ['declare i32 @vg_authorize(i32)', 'define i32 @open_vault(i32 %0) {', '  ret i32 0', '}'].join('\n');
  assert.deepEqual(countCallSites(swept, 'vg_authorize'), { sites: 0, declares: 1 });
});
