// A requested must-survive property is observed, not only looked up.
//
// Run as a subprocess against a real clang-18, because the defect this covers
// was an exit code: a policy requiring survive.secure-wipe, a memset the
// optimiser deletes at -O2, and exit 0 with no finding.
//
// Each refusal has its opposite beside it: the same source at -O0, and the same
// source with a wipe the compiler has to keep.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  CC_BIN, CLANGXX, CXX_BIN, OBSERVER_FIXTURE, evidenceRecords, liveBuildSkipReason, makeFixture, runClang, runDriver,
  sha256File,
} from './helpers.mjs';

const skip = liveBuildSkipReason();
const WIPE = 'survive.secure-wipe';
const GUARD = 'survive.authorization-check';
const LEVELS = { required: [], forbidden: ['-fno-stack-protector'], optLevels: ['-O0', '-O1', '-O2'] };

/** `body` in a function whose local `key` something else has used. */
const unit = (body, { name = 'f', buffer = 'key' } = {}) => `#include <string.h>
extern void use(unsigned char *);
int ${name}(void) {
  unsigned char ${buffer}[32];
  use(${buffer});
${body}
  return 1;
}
`;
const DELETED = unit('  memset(key, 0, 32);');

function project(label, source, { properties = [{ id: WIPE, kind: 'must-survive' }], name = 'secret.c', ...policy } = {}) {
  const fx = makeFixture(label, { failOn: 'high', flags: LEVELS, ...(properties ? { properties } : {}), ...policy });
  writeFileSync(join(fx.src, name), source, 'utf8');
  return fx;
}

function recordOf(fx) {
  const recs = evidenceRecords(fx.evidence);
  assert.equal(recs.length, 1, `expected one record, got ${recs.length}`);
  return recs[0].record;
}
const ids = (record) => record.findings.map((f) => f.id);
const row = (record, id = WIPE) => record.checks.propertyObservation.properties.find((p) => p.id === id);
const compile = (fx, args, opts = {}) => runDriver(args, { cwd: fx.src, ...opts });

/** What plain clang leaves behind for the same command line. */
function plain(fx, args, out = 'out.o', bin) {
  const mine = existsSync(join(fx.src, out)) ? sha256File(join(fx.src, out)) : null;
  rmSync(join(fx.src, out), { force: true });
  assert.equal(runClang(args, { cwd: fx.src, ...(bin ? { bin } : {}) }).status, 0);
  return { mine, theirs: sha256File(join(fx.src, out)) };
}

// ---------------------------------------------------------------------------
// survive.secure-wipe
// ---------------------------------------------------------------------------

test('a required wipe the optimiser deletes is exit 2, and nothing is shipped', { skip }, (t) => {
  for (const level of ['-O1', '-O2']) {
    const fx = project('po-lost', DELETED);
    t.after(fx.cleanup);
    const r = compile(fx, ['-c', 'secret.c', level, '-o', 'out.o']);
    assert.equal(r.status, 2, `${level}: ${r.stderr}`);
    assert.equal(existsSync(join(fx.src, 'out.o')), false);

    const record = recordOf(fx);
    assert.deepEqual(ids(record), ['VG-CFG-020']);
    const [finding] = record.findings;
    assert.equal(finding.severity, 'critical');
    assert.deepEqual(finding.where, { kind: 'source', pass: null, path: 'secret.c', unit: 'f' });
    assert.match(finding.detail, /line 6/);

    const p = row(record);
    assert.equal(p.state, 'LOST');
    assert.equal(p.satisfied, false);
    assert.equal(p.readAt, 'function');
    assert.equal(record.checks.propertyObservation.complete, true);
    assert.equal(record.exitReason, 'findings-at-threshold');
    // The look-up is still in the record, and says what it is not.
    assert.equal(record.checks.properties.verdict, 'all-requested-reachable');
    assert.match(record.checks.properties.claim, /not an observation/);
  }
});

test('the same source at -O0 keeps the wipe: exit 0, and the object is plain clang\'s', { skip }, (t) => {
  const fx = project('po-present', DELETED);
  t.after(fx.cleanup);
  const args = ['-c', 'secret.c', '-O0', '-o', 'out.o'];
  const r = compile(fx, args);
  assert.equal(r.status, 0, r.stderr);
  const record = recordOf(fx);
  assert.deepEqual(record.findings, []);
  assert.equal(row(record).state, 'PRESENT');
  assert.equal(row(record).satisfied, true);
  const { mine, theirs } = plain(fx, args);
  assert.equal(mine, theirs);
});

test('a wipe the compiler has to keep passes at -O2', { skip }, (t) => {
  const kept = {
    'explicit_bzero after it': '  memset(key, 0, 32);\n  explicit_bzero(key, 32);',
    'a barrier after it': '  memset(key, 0, 32);\n  __asm__ __volatile__("" : : "r"(key) : "memory");',
    'a volatile loop after it': '  memset(key, 0, 32);\n  volatile unsigned char *p = key;\n  for (int i = 0; i < 32; i++) p[i] = 0;',
  };
  for (const [name, body] of Object.entries(kept)) {
    const fx = project('po-kept', unit(body));
    t.after(fx.cleanup);
    const args = ['-c', 'secret.c', '-O2', '-o', 'out.o'];
    const r = compile(fx, args);
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    assert.equal(row(recordOf(fx)).state, 'PRESENT', name);
    const { mine, theirs } = plain(fx, args);
    assert.equal(mine, theirs, name);
  }
});

test('a deleted zero write to something not known to be secret is exit 3 until the policy names the function', { skip }, (t) => {
  const source = unit('  memset(scratch, 0, 32);', { buffer: 'scratch' });
  const fx = project('po-unattributed', source);
  t.after(fx.cleanup);
  const r = compile(fx, ['-c', 'secret.c', '-O2', '-o', 'out.o']);
  assert.equal(r.status, 3, r.stderr);
  assert.equal(existsSync(join(fx.src, 'out.o')), true, 'incomplete is said after the build, not instead of it');
  const record = recordOf(fx);
  assert.deepEqual(record.findings.map((f) => [f.id, f.severity]), [['VG-CFG-024', 'low']]);
  assert.match(record.findings[0].detail, /survive\.secure-wipe.*secret\.c.*scope\.functions/s);
  assert.equal(record.exitReason, 'checks-incomplete');
  assert.equal(row(record).state, 'NOT_OBSERVED');

  const named = project('po-named', source, { properties: [{ id: WIPE, kind: 'must-survive', scope: { functions: ['f'] } }] });
  t.after(named.cleanup);
  assert.equal(compile(named, ['-c', 'secret.c', '-O2', '-o', 'out.o']).status, 2);
  assert.equal(row(recordOf(named)).state, 'LOST');
});

test('a file with no clearing statement is ABSENT after one build, and is not a pass or an incompleteness', { skip }, (t) => {
  const fx = project('po-absent', unit('  use(key);'));
  t.after(fx.cleanup);
  const r = compile(fx, ['-c', 'secret.c', '-O2', '-o', 'out.o', '--vg-verbose']);
  assert.equal(r.status, 0, r.stderr);
  // What ABSENT means is in the record, and with --vg-verbose on stderr.
  assert.match(r.stderr, /No zero write of a form that is looked for was generated for secret\.c/);
  const p = row(recordOf(fx));
  assert.match(p.reason, /the compiler generated no zero write of a form that is looked for in this file/);
  assert.equal(p.state, 'ABSENT');
  assert.equal(p.satisfied, false);
  assert.equal(p.sources[0].observationBuilds, 1);
});

test('scope decides what is examined and what has to be there', { skip }, (t) => {
  const run = (scope, source = DELETED) => {
    const fx = project('po-scope', source, { properties: [{ id: WIPE, kind: 'must-survive', scope }] });
    t.after(fx.cleanup);
    const r = compile(fx, ['-c', 'secret.c', '-O2', '-o', 'out.o']);
    return [r.status, row(recordOf(fx)).state];
  };
  assert.deepEqual(run({ functions: ['elsewhere'] }), [0, 'NOT_APPLICABLE']);
  assert.deepEqual(run({ files: ['other/*.c'] }), [0, 'NOT_APPLICABLE']);
  assert.deepEqual(run({ files: ['*.c'] }), [2, 'LOST']);
  assert.deepEqual(run({ functions: ['f'] }, unit('  use(key);')), [3, 'NOT_OBSERVED']);
  const two = `${DELETED}void kept(void) { unsigned char key[32]; use(key); memset(key, 0, 32); __asm__ volatile("" : : "r"(key) : "memory"); }\n`;
  assert.deepEqual([run({ functions: ['kept'] }, two), run({ functions: ['f'] }, two), run({}, two)], [[0, 'PRESENT'], [2, 'LOST'], [2, 'LOST']]);
});

test('a source that does not compile is still exit 1, whatever the policy fails on', { skip }, (t) => {
  for (const failOn of ['critical', 'low']) {
    const fx = project('po-broken', `${DELETED}int broken( {\n`, { failOn });
    t.after(fx.cleanup);
    const r = compile(fx, ['-c', 'secret.c', '-O2', '-o', 'out.o']);
    assert.equal(r.status, 1, `failOn ${failOn}: ${r.stderr}`);
    assert.match(r.stderr, /error:/);
    assert.equal(row(recordOf(fx)).state, 'NOT_OBSERVED');
  }
});

test('a policy that tolerates incomplete checks still gets the finding, and its own failOn decides', { skip }, (t) => {
  const source = unit('  memset(scratch, 0, 32);', { buffer: 'scratch' });
  for (const [failOn, status] of [['high', 0], ['low', 2]]) {
    const fx = project('po-tolerant', source, { failOn, verification: { failOnIncomplete: false } });
    t.after(fx.cleanup);
    const r = compile(fx, ['-c', 'secret.c', '-O2', '-o', 'out.o']);
    assert.equal(r.status, status, `failOn ${failOn}: ${r.stderr}`);
    assert.deepEqual(ids(recordOf(fx)), ['VG-CFG-024']);
    assert.equal(existsSync(join(fx.src, 'out.o')), true);
  }
});

test('code generation at link time is exit 3: there is no machine code to read yet', { skip }, (t) => {
  const fx = project('po-lto', DELETED);
  t.after(fx.cleanup);
  const r = compile(fx, ['-c', 'secret.c', '-O2', '-flto', '-o', 'out.o']);
  assert.equal(r.status, 3, r.stderr);
  assert.match(row(recordOf(fx)).reason, /link/);
});

test('C++: the lost wipe is found under a mangled name', { skip }, (t) => {
  const source = `#include <cstring>
extern void use(unsigned char *);
namespace store {
void Vault_open() {
  unsigned char key[32];
  use(key);
  std::memset(key, 0, sizeof key);
}
}
`;
  const fx = project('po-cxx', source, { name: 'secret.cpp' });
  t.after(fx.cleanup);
  const at = (level) => compile(fx, ['-c', 'secret.cpp', level, '-o', 'out.o'], { bin: CXX_BIN }).status;
  assert.equal(at('-O2'), 2);
  assert.equal(row(recordOf(fx)).readAt, 'function');
  assert.equal(at('-O0'), 0);
  const { mine, theirs } = plain(fx, ['-c', 'secret.cpp', '-O0', '-o', 'out.o'], 'out.o', CLANGXX);
  assert.equal(mine, theirs);
});

// ---------------------------------------------------------------------------
// What the observation must not touch
// ---------------------------------------------------------------------------

test('the caller\'s source, dependency file and saved temporaries are the shipped build\'s, and no scratch is left', { skip }, (t) => {
  const source = unit('  explicit_bzero(key, 32);');
  // Two command lines, not one: with -Werror and -save-temps together the plugin
  // check cannot take its own reading, and that is exit 3 for its own reason.
  for (const extra of [['-MD', '-MF', 'deps.d', '-g', '-Wall', '-Wextra', '-Werror'], ['-MMD', '-save-temps']]) {
    const fx = project('po-hands-off', source);
    t.after(fx.cleanup);
    const before = statSync(join(fx.src, 'secret.c'));
    const args = ['-c', 'secret.c', '-O2', ...extra, '-o', 'out.o'];
    const r = compile(fx, args);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(row(recordOf(fx)).state, 'PRESENT');

    assert.equal(readFileSync(join(fx.src, 'secret.c'), 'utf8'), source);
    assert.equal(statSync(join(fx.src, 'secret.c')).mtimeMs, before.mtimeMs);
    const left = readdirSync(fx.src).sort();
    const depFile = left.find((f) => f.endsWith('.d'));
    const deps = readFileSync(join(fx.src, depFile), 'utf8');
    const { mine, theirs } = plain(fx, args);
    assert.equal(mine, theirs);
    assert.deepEqual(left, readdirSync(fx.src).sort(), 'the same files as plain clang leaves');
    assert.equal(deps, readFileSync(join(fx.src, depFile), 'utf8'));

    const work = join(fx.evidence, 'work', 'property-observation');
    assert.deepEqual(existsSync(work) ? readdirSync(work) : [], []);
  }
});

test('a source named by absolute path is read, and no absolute path reaches the record', { skip }, async (t) => {
  const fx = project('po-absolute', DELETED);
  t.after(fx.cleanup);
  const r = compile(fx, ['-c', join(fx.src, 'secret.c'), '-O2', '-o', 'out.o']);
  assert.equal(r.status, 2, r.stderr);
  const record = recordOf(fx);
  assert.equal(record.findings[0].where.path, 'secret.c');
  const { findAbsolutePaths } = await import('../../evidence/paths.mjs');
  assert.deepEqual(findAbsolutePaths(record, { mode: 'strict' }), []);
});

test('invocations running side by side do not read each other\'s copies', { skip }, async (t) => {
  const fx = project('po-parallel', DELETED);
  t.after(fx.cleanup);
  const files = Array.from({ length: 6 }, (_, i) => `u${i}.c`);
  files.forEach((f, i) => writeFileSync(join(fx.src, f), i % 2 ? DELETED : unit('  explicit_bzero(key, 32);'), 'utf8'));
  const status = await Promise.all(files.map((f) => new Promise((done) => {
    spawn(process.execPath, [CC_BIN, '-c', f, '-O2', '-o', `${f}.o`], { cwd: fx.src, stdio: 'ignore' }).on('close', done);
  })));
  assert.deepEqual(status, [0, 2, 0, 2, 0, 2]);
});

test('two identical runs write one record', { skip }, (t) => {
  const fx = project('po-determinism', DELETED);
  t.after(fx.cleanup);
  for (let i = 0; i < 2; i += 1) assert.equal(compile(fx, ['-c', 'secret.c', '-O2', '-o', 'out.o']).status, 2);
  assert.equal(evidenceRecords(fx.evidence).length, 1);
});

// ---------------------------------------------------------------------------
// Every other must-survive property: through --vg-observer
// ---------------------------------------------------------------------------

test('a must-survive property with no reader here is exit 3, and with an observer it is decided', { skip }, (t) => {
  const run = (level, args = [], env = {}) => {
    const fx = project('po-guard', DELETED, { properties: [{ id: GUARD, kind: 'must-survive' }] });
    t.after(fx.cleanup);
    const r = compile(fx, ['-c', 'guard.c', level, '-o', 'out.o', ...args], { env: { VG_TEST_OBSERVER_PROPERTY: GUARD, ...env } });
    const record = recordOf(fx);
    return { status: r.status, found: ids(record), state: row(record, GUARD).state, satisfied: row(record, GUARD).satisfied };
  };
  const observer = ['--vg-observer', OBSERVER_FIXTURE];
  assert.deepEqual(run('-O2'), { status: 3, found: ['VG-CFG-024'], state: 'NOT_OBSERVED', satisfied: false });
  assert.deepEqual(run('-O2', observer), { status: 2, found: ['VG-CFG-020'], state: 'LOST', satisfied: false });
  assert.deepEqual(run('-O0', observer), { status: 0, found: [], state: 'PRESENT', satisfied: true });
  assert.deepEqual(run('-O0', observer, { VG_TEST_OBSERVER_MODE: 'control-broken' }),
    { status: 3, found: ['VG-CFG-024'], state: 'NOT_OBSERVED', satisfied: false });
});

// ---------------------------------------------------------------------------
// Requested, and not this step's to read
// ---------------------------------------------------------------------------

test('a property another component reads is listed as deferred, on stderr and in the record, and never as held', { skip }, (t) => {
  const fx = project('po-deferred', DELETED, { properties: [{ id: 'notappear.internal-url', kind: 'must-not-appear' }] });
  t.after(fx.cleanup);
  const r = compile(fx, ['-c', 'secret.c', '-O2', '-o', 'out.o']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /not observed.*notappear\.internal-url/, 'said without --vg-verbose');
  const po = recordOf(fx).checks.propertyObservation;
  assert.equal(po.deferred.length, 1);
  assert.equal(po.deferred[0].id, 'notappear.internal-url');
  assert.ok(po.deferred[0].readBy.some((x) => x.path === 'compiler/elf-verifier'));
  assert.deepEqual(po.properties, []);
  assert.doesNotMatch(JSON.stringify(po), /\bheld\b|\bsatisfied":true/);
});

test('an invocation that generates no code owes no reading', { skip }, (t) => {
  const fx = project('po-no-code', DELETED);
  t.after(fx.cleanup);
  writeFileSync(join(fx.src, 'main.c'), 'int main(void) { return 0; }\n', 'utf8');
  assert.equal(runClang(['-c', 'main.c', '-o', 'main.o'], { cwd: fx.src }).status, 0);
  // The exit code is the one the same line gets from a policy with no
  // properties: these lines run no pipeline, which the plugin check reports as
  // incomplete, and this step adds nothing to that.
  const none = project('po-no-code-none', DELETED, { properties: null });
  t.after(none.cleanup);
  writeFileSync(join(none.src, 'main.o'), readFileSync(join(fx.src, 'main.o')));
  for (const args of [['-E', 'secret.c'], ['-fsyntax-only', 'secret.c'], ['-M', 'secret.c'], ['main.o', '-o', 'prog']]) {
    rmSync(fx.evidence, { recursive: true, force: true });
    const r = compile(fx, args);
    assert.equal(r.status, compile(none, args).status, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, /not observed.*survive\.secure-wipe/, args.join(' '));
    const po = recordOf(fx).checks.propertyObservation;
    assert.deepEqual(po.deferred.map((d) => d.id), [WIPE], args.join(' '));
    assert.equal(po.complete, true);
    assert.deepEqual(recordOf(fx).findings, []);
  }
});

test('a build already refused is not observed, and the record says so', { skip }, (t) => {
  const fx = project('po-refused', DELETED);
  t.after(fx.cleanup);
  const r = compile(fx, ['-c', 'secret.c', '-O2', '-fno-stack-protector', '-o', 'out.o']);
  assert.equal(r.status, 2, r.stderr);
  const record = recordOf(fx);
  assert.equal(record.checks.propertyObservation.attempted, false);
  assert.equal(record.checks.propertyObservation.reason, 'findings-at-threshold');
  assert.equal(ids(record).includes('VG-CFG-020'), false);
});

test('a policy with no properties keeps its record: no new key', { skip }, (t) => {
  for (const properties of [null, []]) {
    const fx = project('po-none', DELETED, { properties });
    t.after(fx.cleanup);
    assert.equal(compile(fx, ['-c', 'secret.c', '-O2', '-o', 'out.o']).status, 0);
    assert.equal(Object.hasOwn(recordOf(fx).checks, 'propertyObservation'), false);
  }
});

// ---------------------------------------------------------------------------
// With policy.fallback
// ---------------------------------------------------------------------------

test('with a fallback that could not run, the lost property is still one VG-CFG-020 and still exit 2', { skip }, (t) => {
  // -O0 is not in the evaluated levels, so the fallback refuses the profile.
  const fx = project('po-fallback-refused', DELETED, {
    properties: [{ id: GUARD, kind: 'must-survive' }],
    flags: { ...LEVELS, optLevels: ['-O2'] },
    fallback: { enabled: true, profile: '-O0' },
  });
  t.after(fx.cleanup);
  const r = compile(fx, ['-c', 'guard.c', '-O2', '-o', 'out.o', '--vg-observer', OBSERVER_FIXTURE], {
    env: { VG_TEST_OBSERVER_PROPERTY: GUARD },
  });
  assert.equal(r.status, 2, r.stderr);
  const record = recordOf(fx);
  assert.equal(record.checks.fallback.reason, 'profile-not-in-evaluated-opt-levels', 'this step\'s finding did not stop the fallback from being asked');
  assert.equal(ids(record).filter((x) => x === 'VG-CFG-020').length, 1);
});

test('a fallback that decided the property is the one that reports it', { skip }, (t) => {
  const run = (profile) => {
    const fx = project('po-fallback', DELETED, {
      failOn: 'critical',
      properties: [{ id: GUARD, kind: 'must-survive' }],
      fallback: { enabled: true, profile },
    });
    t.after(fx.cleanup);
    const r = compile(fx, ['-c', 'guard.c', '-O2', '-o', 'out.o', '--vg-observer', OBSERVER_FIXTURE], {
      env: { VG_TEST_OBSERVER_PROPERTY: GUARD },
    });
    const record = recordOf(fx);
    // Both steps raise it at `critical`. Only the fallback can say what a recompile came to.
    const said = record.findings.filter((f) => f.id === 'VG-CFG-020')
      .map((f) => [f.severity, /recompiling .+? at (-O\d) (restores|did not bring)/.exec(f.detail)?.slice(1).join(' ')]);
    return [r.status, said, row(record, GUARD).state];
  };
  assert.deepEqual(run('-O0'), [2, [['critical', '-O0 restores']], 'LOST'], 'restored, and this build still does not have it');
  assert.deepEqual(run('-O1'), [2, [['critical', '-O1 did not bring']], 'LOST'], 'still lost');
});

test('a lost wipe under an enabled fallback is one VG-CFG-020, whoever decides it', { skip }, (t) => {
  const fx = project('po-fallback-wipe', DELETED, { fallback: { enabled: true, profile: '-O0' } });
  t.after(fx.cleanup);
  const r = compile(fx, ['-c', 'secret.c', '-O2', '-o', 'out.o']);
  assert.equal(r.status, 2, r.stderr);
  assert.equal(ids(recordOf(fx)).filter((x) => x === 'VG-CFG-020').length, 1);
});
