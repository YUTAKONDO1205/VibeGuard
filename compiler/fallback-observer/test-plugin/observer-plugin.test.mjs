// The observer with the real plugin, the real `opt`, `llc` and `clang`, and then
// with the real driver around it.
//
// What the observer says about a wipe is compared with what the built program
// does: cases/harness.c runs the function and looks at the dead stack for the
// key. The two share no code and no representation.
//
// SKIP IS NOT PASS: without clang-18, opt-18, llc-18 and a built plugin these
// cases FAIL. VG_FALLBACK_OBSERVER_ALLOW_SKIP=1 authorises the skip and names the
// case. The plugin is taken from IRCK_PLUGIN, defaulting to the path the
// llvm-pass README's cmake line builds.

import test from 'node:test';
import assert from 'node:assert/strict';

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { evidenceRecords, makeFixture, runDriver } from '../../driver/test/helpers.mjs';
import { BINDINGS_SCHEMA_VERSION } from '../lib/bindings.mjs';
import { codegenArgs } from '../lib/readings.mjs';

const here = (rel) => fileURLToPath(new URL(rel, import.meta.url));
const OBSERVER = here('../observer.mjs');
const CASES = here('../cases');
const DERIVE = here('../../driver/tools/derive-fallback-table.mjs');
const ENVELOPE = here('../../llvm-pass/data/envelope.json');
const PLUGIN = process.env.IRCK_PLUGIN || join(homedir(), 'vg-build', 'llvm-pass', 'libIrCheckpoints.so');

const missing = [
  ...['clang-18', 'opt-18', 'llc-18'].filter((tool) => spawnSync(tool, ['--version']).status !== 0),
  ...(existsSync(PLUGIN) ? [] : [`the plugin at ${PLUGIN}`]),
];
function live(name, body) {
  if (missing.length === 0) return test(name, body);
  if (process.env.VG_FALLBACK_OBSERVER_ALLOW_SKIP === '1') return test(name, { skip: `missing: ${missing.join(', ')}` }, () => {});
  return test(name, () => assert.fail(`missing: ${missing.join(', ')}. VG_FALLBACK_OBSERVER_ALLOW_SKIP=1 authorises a skip`));
}

const LEVELS = ['-O0', '-O1', '-O2', '-O3', '-Os', '-Oz'];

/** The places in `fn` that have one of `texts`, as a binding file lists them. */
function sitesOf(unit, fn, texts) {
  const lines = readFileSync(join(CASES, unit), 'utf8').split('\n');
  const start = lines.findIndex((l) => new RegExp(`\\b${fn}\\(.*\\{$`).test(l));
  const end = lines.indexOf('}', start);
  const sites = texts.flatMap((text) => lines.flatMap((l, i) => (i > start && i < end && l.includes(text) ? [{ line: i + 1, text }] : [])));
  assert.ok(start >= 0 && sites.length > 0, `${fn} has no ${texts.join(', ')}`);
  return sites;
}

const wipe = (unit, fn, { texts = ['memset(key'], ...over } = {}) => ({
  unit: join(CASES, unit), property: 'survive.secure-wipe', function: fn, control: 'clear_for_caller', effectSymbols: ['llvm.memset'],
  sites: sitesOf(unit, fn, texts), ...over,
});
const check = (property, fn, symbol, { unit = 'checks.c', ...over } = {}) => ({
  unit: join(CASES, unit), property, function: fn, control: 'serve_control', effectSymbols: [symbol],
  ...(over.useSymbols ? {} : { sites: sitesOf(unit, fn, [`${symbol}(`]) }), ...over,
});

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'vg-fallback-observer-live-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

function clang(args, cwd) {
  const r = spawnSync(args.some((a) => a.endsWith('.cpp')) ? 'clang++-18' : 'clang-18', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
}

/** Emit IR as the driver does and observe it. */
function observe(dir, level, bindings, { env = {}, flags = ['-gline-tables-only'], profile = level } = {}) {
  const { unit } = bindings[0];
  clang([level, ...flags, '-S', '-emit-llvm', unit, '-o', 'unit.ll'], dir);
  writeFileSync(join(dir, 'b.json'), JSON.stringify({ schemaVersion: BINDINGS_SCHEMA_VERSION, functions: bindings }));
  const r = spawnSync(process.execPath, [OBSERVER, '--profile', profile, '--unit', unit, '--ir', 'unit.ll'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, VG_FALLBACK_BINDINGS: join(dir, 'b.json'), VG_FALLBACK_PLUGIN: PLUGIN, ...env },
  });
  if (r.status !== 0) assert.equal(r.stdout, '', 'a refusal with something on stdout');
  return { code: r.status, record: r.status === 0 ? JSON.parse(r.stdout) : null, stderr: r.stderr };
}

/** PRESENT, ABSENT, or `exit N`. */
const answer = ({ code, record }) => (code === 0 ? record.properties[0].finalState : `exit ${code}`);

/** Run the function and look for the key on the stack it left behind. */
function keyIsGone(dir, level, { unit, function: fn }, flags = []) {
  clang([level, ...flags, '-c', unit, '-o', 'unit.o'], dir);
  clang(['-O0', `-DSUBJECT=${fn}`, join(CASES, 'harness.c'), 'unit.o', '-o', 'harness'], dir);
  const { status } = spawnSync(join(dir, 'harness'), []);
  assert.ok(status === 0 || status === 1, `the harness exited ${status}`);
  return status === 0;
}

// ---------------------------------------------------------------------------
// Wipes
// ---------------------------------------------------------------------------

const P = 'PRESENT';
const A = 'ABSENT';
const X = 'exit 3';
const EXPLICIT = { control: 'clear_explicitly', effectSymbols: ['explicit_bzero'], texts: ['explicit_bzero(key'] };
const PROJECT = { control: 'clear_by_the_project', effectSymbols: ['app_wipe'], texts: ['app_wipe(key'] };
const FORTIFY = (n) => ['-gline-tables-only', `-D_FORTIFY_SOURCE=${n}`];
const INITIALISE = (how) => ['-gline-tables-only', `-ftrivial-auto-var-init=${how}`];

// Per level, -O0 to -Oz: the answer, and `gone` or `left` for what the harness
// finds. The two are written down apart, so that an answer of exit 3 is held to
// what was there to be seen as well.
const gone = (...levels) => levels.map((g) => (g ? 'gone' : 'left'));
const ALL = gone(1, 1, 1, 1, 1, 1);
const ONLY_O0 = gone(1, 0, 0, 0, 0, 0);
const TO_O1 = gone(1, 1, 0, 0, 0, 0);
const WIPES = [
  // 32 bytes: gone from the code at -O1 and from the IR above it.
  [wipe('key.c', 'handle_request'), [P, A, A, A, A, A], ONLY_O0],
  // 1024 bytes: the code generator keeps the call.
  [wipe('keyring.c', 'handle_request'), [P, P, A, A, A, A], TO_O1],
  [wipe('shapes.c', 'initialised_first'), [P, A, A, A, A, A], ONLY_O0],
  [wipe('shapes.c', 'calls_a_helper_that_clears'), [P, A, A, A, A, A], ONLY_O0],
  [wipe('shapes.c', 'counts_from_zero'), [P, A, A, A, A, A], ONLY_O0],
  [wipe('shapes.c', 'small_key'), [P, X, A, A, A, A], ONLY_O0],
  [wipe('shapes.c', 'wiped_explicitly', EXPLICIT), [P, P, P, P, P, P], ALL],
  [wipe('shapes.c', 'wiped_by_the_project', PROJECT), [P, P, P, P, P, P], ALL],
  // A zeroing is left, and it is not the wipe.
  [wipe('copies.c', 'clears_a_block_each_round'), [P, A, A, A, A, A], ONLY_O0],
  [wipe('copies.c', 'clears_a_table_first'), [P, P, A, A, A, A], TO_O1],
  [wipe('copies.c', 'calls_a_helper_without_lines'), [P, A, A, A, A, A], ONLY_O0],
  [wipe('key.c', 'handle_request'), [P, A, A, A, A, A], ONLY_O0, INITIALISE('zero')],
  [wipe('keyring.c', 'handle_request'), [P, P, A, A, A, A], TO_O1, INITIALISE('zero')],
  [wipe('keyring.c', 'handle_request'), [P, P, A, A, A, A], TO_O1, INITIALISE('pattern')],
  // It is the declared call, and only one copy of it.
  [wipe('copies.c', 'wiped_every_round'), [P, P, X, X, P, P], gone(1, 1, 0, 0, 1, 1)],
  [wipe('copies.c', 'filled_by_a_function_that_remembers'), [P, P, X, X, P, X], gone(1, 1, 0, 0, 1, 1)],
  [wipe('copies.c', 'filled_again_then_logs'), [P, P, X, X, X, X], TO_O1],
  [wipe('copies.c', 'wipes_a_list', { texts: ['memset(all[i]'] }), [P, X, X, X, X, X], TO_O1],
  [wipe('copies.c', 'logs_when_asked'), [P, P, X, X, X, X], TO_O1],
  // It is the declared call, and a part of it.
  [wipe('copies.c', 'wipes_a_reply_too'), [P, X, A, A, A, A], ONLY_O0],
  // The wipe is there.
  [wipe('copies.c', 'kept_by_a_barrier'), [P, P, P, P, P, P], ALL],
  [wipe('copies.c', 'kept_by_a_barrier'), [P, P, P, P, P, P], ALL, FORTIFY(2)],
  [wipe('copies.c', 'kept_by_a_barrier'), [P, P, P, P, P, P], ALL, FORTIFY(3)],
  [wipe('copies.c', 'wiped_after_each_request'), [P, P, P, P, P, P], ALL],
  [wipe('copies.c', 'wiped_before_reporting'), [P, P, P, P, P, P], ALL],
  [wipe('keyring.c', 'handle_request'), [P, P, A, A, A, A], TO_O1, FORTIFY(2)],
  // The wipe is there, and the finished IR does not show it.
  [wipe('copies.c', 'leaves_early'), [P, X, A, A, A, A], TO_O1],
  [wipe('copies.c', 'wiped_on_both_ways_out', EXPLICIT), [P, X, X, X, X, X], ALL],
];
for (const [binding, answers, harness, flags = ['-gline-tables-only']] of WIPES) {
  live(`${binding.function} ${flags.slice(1).join(' ')}: the answer at each level, and what running the function leaves`, (t) => {
    const dir = scratch(t);
    assert.deepEqual(LEVELS.map((level) => answer(observe(dir, level, [binding], { flags }))), answers);
    assert.deepEqual(LEVELS.map((level) => (keyIsGone(dir, level, binding, flags) ? 'gone' : 'left')), harness);
    answers.forEach((state, i) => {
      if (state === P) assert.equal(harness[i], 'gone', `${LEVELS[i]}: PRESENT, and the key is still on the stack`);
      if (state === A) assert.equal(harness[i], 'left', `${LEVELS[i]}: ABSENT, and the key is gone`);
    });
  });
}

live('two wipes made into one are not one wipe lost', (t) => {
  const dir = scratch(t);
  const both = wipe('copies.c', 'clear_session', { texts: ['memset(s->key', 'memset(s->iv'] });
  assert.equal(answer(observe(dir, '-O0', [both])), P);
  for (const level of LEVELS.slice(1)) {
    const r = observe(dir, level, [both]);
    assert.equal(r.code, 3, level);
    assert.match(r.stderr, /may have been made out of both/);
  }
});

live('the code generator deletes a wipe of up to 256 bytes at -O1, and not one of 257', (t) => {
  const dir = scratch(t);
  for (const [bytes, want] of [[16, A], [128, A], [256, A], [257, P], [512, P], [4096, P]]) {
    const text = readFileSync(join(CASES, 'key.c'), 'utf8').replace('key[32]', `key[${bytes}]`).replace('memset(out, 0, 32)', 'memset(out, 0, 1024)');
    writeFileSync(join(dir, 'sized.c'), text);
    const { record } = observe(dir, '-O1', [{ ...wipe('key.c', 'handle_request'), unit: join(dir, 'sized.c') }]);
    assert.equal(record.properties[0].readings[0].ir.state, P, `${bytes} bytes, in the IR`);
    assert.equal(record.properties[0].finalState, want, `${bytes} bytes, in the code`);
  }
});

live('the code that is read is the code clang writes, and line tables do not change it', (t) => {
  const dir = scratch(t);
  const instructions = (name) => readFileSync(join(dir, name), 'utf8').split('\n')
    .filter((l) => /^\s+[a-z]/.test(l)).map((l) => l.replace(/#.*/, '').trimEnd());
  for (const unit of ['key.c', 'keyring.c', 'shapes.c', 'copies.c']) {
    for (const level of LEVELS) {
      const src = join(CASES, unit);
      clang([level, '-S', src, '-o', 'plain.s'], dir);
      clang([level, '-gline-tables-only', '-S', src, '-o', 'tables.s'], dir);
      clang([level, '-gline-tables-only', '-S', '-emit-llvm', src, '-o', 'unit.ll'], dir);
      const args = codegenArgs(readFileSync(join(dir, 'unit.ll'), 'utf8'), level);
      assert.equal(spawnSync('llc-18', [...args, '-o', 'llc.s', 'unit.ll'], { cwd: dir }).status, 0);
      assert.ok(instructions('plain.s').length > 10);
      assert.deepEqual(instructions('tables.s'), instructions('plain.s'), `${unit} ${level}: line tables`);
      assert.deepEqual(instructions('llc.s'), instructions('tables.s'), `${unit} ${level}: llc`);
    }
  }
});

// ---------------------------------------------------------------------------
// Checks, calls and dominance
// ---------------------------------------------------------------------------

const VALIDATION = { useSymbols: ['run_query'], negativeControl: 'query_unchecked', control: 'query_control' };
const CHECKS = [
  [check('survive.authorization-check', 'serve', 'deny_and_abort'), [P, P, P, P, P, P]],
  [check('survive.authorization-check', 'serve_folded', 'deny_and_abort'), [P, A, A, A, A, A]],
  [check('survive.fail-closed-branch', 'serve_folded_beside_a_check', 'deny_and_abort'), [P, A, A, A, A, A]],
  [check('survive.authorization-check', 'serve_roles_then_folded', 'deny_and_abort'), [P, A, A, A, A, A]],
  [check('survive.authorization-check', 'serve_each_role', 'deny_and_abort'), [P, P, P, P, P, P]],
  [check('survive.authorization-check', 'serve_beside_a_destructor', 'deny_and_abort', { unit: 'unwinds.cpp' }), [P, P, P, P, P, P]],
  [wipe('unwinds.cpp', 'wiped_beside_a_destructor', PROJECT), [P, P, P, P, P, P]],
  [check('survive.bounds-check', 'serve_unless_debug', 'deny_and_abort'), [P, 'exit 3', 'exit 3', 'exit 3', 'exit 3', 'exit 3']],
  [check('survive.audit-record', 'serve', 'write_audit_record'), [P, P, P, P, P, P]],
  [check('survive.input-validation', 'query_checked', 'is_valid', VALIDATION), [P, P, P, P, P, P]],
  [check('survive.input-validation', 'query_checked_late', 'is_valid', VALIDATION), [A, A, A, A, A, A]],
];
for (const [binding, want] of CHECKS) {
  live(`${binding.property} in ${binding.function}`, (t) => {
    const dir = scratch(t);
    assert.deepEqual(LEVELS.map((level) => answer(observe(dir, level, [binding]))), want);
  });
}

// ---------------------------------------------------------------------------
// Refusals only real tools can produce
// ---------------------------------------------------------------------------

live('no reading: each of these is exit 3 with nothing on stdout, next to the same call that works', (t) => {
  const dir = scratch(t);
  const key = wipe('key.c', 'handle_request');
  assert.equal(answer(observe(dir, '-O0', [key])), P);

  const refused = (why, ...args) => {
    const r = observe(dir, ...args);
    assert.equal(r.code, 3, r.stderr);
    assert.match(r.stderr, why);
  };
  refused(/-gline-tables-only/, '-O0', [key], { flags: [] });
  refused(/LTO/, '-O2', [key], { flags: ['-gline-tables-only', '-flto'] });
  refused(/LTO/, '-O2', [key], { flags: ['-gline-tables-only', '-flto=thin'] });
  refused(/wrote no record/, '-O0', [{ ...key, function: 'handle_requests' }]);
  refused(/control did not hold/, '-O0', [{ ...key, control: 'no_such_control' }]);
  // Both functions lose the wipe, so the control says nothing about the subject.
  refused(/control did not hold/, '-O2', [wipe('shapes.c', 'initialised_first', { control: 'small_key' })]);
  // The control's wipe is in the IR and not in the code.
  refused(/could be seen in the generated code/, '-O1', [wipe('shapes.c', 'initialised_first', { control: 'counts_from_zero' })]);
  // The line is right and the function is not.
  refused(/at -O0, where nothing is removed/, '-O0', [wipe('shapes.c', 'initialised_first', { sites: sitesOf('shapes.c', 'small_key', ['memset(key']) })]);
  refused(/is no zeroing of its whole length that this observer can read/, '-O2', [wipe('copies.c', 'kept_by_a_barrier')], { flags: ['-gline-tables-only', '-mavx'] });
  refused(/not marked optnone/, '-O1', [key], { profile: '-O0' });
  refused(/not marked optnone/, '-O1', [check('survive.authorization-check', 'serve', 'deny_and_abort')], { profile: '-O0' });
  refused(/clang 18\.1\.3 and the code generator here is LLVM \(not stated\)/, '-O0', [key], { env: { VG_FALLBACK_LLC: '/bin/true' } });
  refused(/could not be run/, '-O0', [key], { env: { VG_FALLBACK_LLC: 'llc-that-is-not-installed' } });
  refused(/opt-18 exited \S+: .*'key\.c'/, '-O0', [key], { env: { VG_FALLBACK_PLUGIN: join(CASES, 'key.c') } });
});

// ---------------------------------------------------------------------------
// The driver around it: auto, recompile, observe again
// ---------------------------------------------------------------------------

/** A project directory with the unit, its bindings and the table derived from the real envelope. */
const AUTO = { enabled: true, profile: 'auto', profileTable: 'table.json' };

function project(t, unit, fallback = AUTO, { entry, flags = [] } = {}) {
  const fx = makeFixture('fb-observer', {
    failOn: 'critical',
    fallback,
    flags: { required: [], forbidden: ['-fno-stack-protector'], optLevels: ['-O2', '-O1', '-O0'] },
    properties: [{ id: 'survive.secure-wipe', kind: 'must-survive' }],
  });
  t.after(fx.cleanup);
  for (const name of [unit, 'bindings.json']) copyFileSync(join(CASES, name), join(fx.src, name));
  if (entry) writeFileSync(join(fx.src, 'bindings.json'), JSON.stringify({ schemaVersion: BINDINGS_SCHEMA_VERSION, functions: [{ ...entry, unit }] }));
  const derived = spawnSync(process.execPath, [DERIVE, '--envelope', ENVELOPE, '--out', join(fx.src, 'table.json')], { encoding: 'utf8' });
  assert.equal(derived.status, 0, derived.stderr);
  const build = (level, env = {}) => {
    const run = runDriver(['-c', unit, level, '-gline-tables-only', ...flags, '-o', 'out.o', '--vg-observer', OBSERVER], {
      cwd: fx.src, env: { VG_FALLBACK_BINDINGS: join(fx.src, 'bindings.json'), VG_FALLBACK_PLUGIN: PLUGIN, ...env },
    });
    const records = evidenceRecords(fx.evidence);
    assert.equal(records.length, 1);
    return { fallback: records[0].record.checks.fallback, findings: records[0].record.findings.map((f) => `${f.id} ${f.severity}`), run };
  };
  return { build, src: fx.src };
}

const callsMemset = (object) => {
  const r = spawnSync('objdump', ['-dr', '--disassemble=handle_request', object], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return /R_X86_64_PLT32\s+memset/.test(r.stdout);
};

live('auto: a wipe lost at -O2 is recompiled at the measured level and seen again there', (t) => {
  const p = project(t, 'keyring.c');
  const { fallback, run } = p.build('-O2');
  assert.equal(run.status, 0, run.stderr);
  assert.equal(fallback.profileSource, 'auto');
  assert.equal(fallback.profile, '-O1');
  assert.deepEqual(fallback.profileResolution.rows[0].matchedAs, ['survive.secure-wipe']);
  assert.equal(fallback.verdict, 'restored');
  assert.deepEqual(fallback.properties, [{ after: P, before: A, id: 'survive.secure-wipe', verdict: 'restored' }]);
  // Not taken from the observer: the two objects, disassembled.
  assert.equal(callsMemset(join(p.src, 'out.o')), false);
  assert.equal(callsMemset(join(p.src, fallback.candidate.path)), true);
});

live('auto: a wipe the measured level keeps in the IR and not in the code is not called restored', (t) => {
  const p = project(t, 'key.c');
  const { fallback, findings, run } = p.build('-O2');
  assert.equal(run.status, 2, run.stderr);
  assert.equal(fallback.profile, '-O1');
  assert.equal(fallback.verdict, 'reject');
  assert.equal(fallback.reason, 'still-lost');
  assert.equal(fallback.candidate, null);
  assert.ok(findings.includes('VG-CFG-021 critical'), findings.join('; '));
  assert.equal(existsSync(join(p.src, 'out.o')), false);
});

live('a build whose wipe is gone is not passed because some other zeroing is left', (t) => {
  // Each of these was exit 0, `no-loss`, while calls were counted.
  for (const [entry, flags] of [
    [wipe('copies.c', 'clears_a_table_first'), []],
    [wipe('keyring.c', 'handle_request'), ['-ftrivial-auto-var-init=zero']],
    [wipe('keyring.c', 'handle_request'), ['-ftrivial-auto-var-init=pattern']],
  ]) {
    const { fallback, run } = project(t, entry.unit.split(/[\\/]/).at(-1), AUTO, { entry, flags }).build('-O2');
    assert.equal(run.status, 0, run.stderr);
    assert.equal(fallback.profile, '-O1');
    assert.deepEqual(fallback.properties, [{ after: P, before: A, id: 'survive.secure-wipe', verdict: 'restored' }], entry.function);
  }
});

live('a build with one copy of the wipe left ends at exit 3, whichever level is asked for', (t) => {
  for (const fallback of [AUTO, { enabled: true, profile: '-O0' }]) {
    for (const fn of ['wiped_every_round', 'logs_when_asked']) {
      const p = project(t, 'copies.c', fallback, { entry: wipe('copies.c', fn) });
      const { fallback: record, run } = p.build('-O2');
      assert.equal(run.status, 3, `${fn}: ${run.stderr}`);
      assert.equal(record.complete, false);
      assert.equal(record.counts.preserved, 0);
    }
  }
});

live('the same wipe with the level written by hand', (t) => {
  const p = project(t, 'key.c', { enabled: true, profile: '-O0' });
  const { fallback, run } = p.build('-O2');
  assert.equal(run.status, 0, run.stderr);
  assert.equal(fallback.verdict, 'restored');
});

live('nothing lost, nothing recompiled', (t) => {
  const { fallback, run } = project(t, 'keyring.c', { enabled: true, profile: '-O0' }).build('-O1');
  assert.equal(run.status, 0, run.stderr);
  assert.equal(fallback.candidate, null);
  assert.equal(fallback.counts.preserved, 1);
});

live('auto at a level the table has no row for is refused before anything is observed', (t) => {
  // The table lists what was lost. At -O1 the envelope lost nothing, so there is
  // no row, and the driver resolves the level first and observes second.
  const { fallback, run } = project(t, 'keyring.c').build('-O1');
  assert.equal(run.status, 3, run.stderr);
  assert.equal(fallback.profileResolution.error.reason, 'fallback-no-matching-row');
});

live('an observer with nothing to say stops the build at exit 3', (t) => {
  const { fallback, run } = project(t, 'keyring.c').build('-O2', { VG_FALLBACK_PLUGIN: join('no', 'such', 'plugin.so') });
  assert.equal(run.status, 3, run.stderr);
  assert.equal(fallback.complete, false);
});
