// A required flag is owed by a line that runs the step which reads it. A link of
// objects owes no code generation flag and `-c` owes no linker flag, and a line
// that compiles anything at all still owes the first kind.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { normalise } from '../lib/cmdline.mjs';
import { CFG } from '../lib/findings.mjs';
import { checkFlags } from '../lib/flags.mjs';
import { CLANG, evidenceRecords, liveBuildSkipReason, makeFixture, runClang, runDriver, whichOrNull } from './helpers.mjs';

const skip = liveBuildSkipReason();
const NATIVE = 'every input of the link is native code, so no pass pipeline runs'; // what the plugin check says of `m.o -o app`

const check = (argv, flags, { env = {}, noPipeline = NATIVE, ...rest } = {}) => checkFlags(
  normalise(argv), { policyVersion: 'policy-v0', failOn: 'high', flags, ...rest.policy }, env, { noPipeline, idle: rest.idle === true });
const missing = (argv, pattern, options) => check(argv, { required: [pattern] }, options).findings.map((f) => f.id).filter((id) => id !== CFG.COMMAND_LINE_UNRECOVERABLE);
const LINK = ['m.o', '-o', 'app'];
const COMPILE = ['-O2', '-c', 'm.c', '-o', 'm.o'];
const MISSING = [CFG.REQUIRED_FLAG_MISSING];

const READ_BY_A_COMPILE = ['-fstack-protector-strong', '-fPIE', '-fPIC', '-DHARDEN=1', '-D HARDEN=1', '-UNDEBUG', '-O2', '-Wall', '-Wformat=2', '-Wa,--noexecstack', '-g',
  '-std=c11', '--std=c11', '-fcf-protection=full', '-ftrivial-auto-var-init=zero', '-mbranch-protection=standard', '-march=x86-64-v2', '-I inc', '-include cfg.h', '-fstack-protector*'];
const READ_BY_A_LINK = ['-Wl,-z,relro', '-Wl,-z,now', '-z now', '-pie', '-no-pie', '-static-pie', '-shared', '-rdynamic', '-lcrypto', '-L*', '-T*', '-fuse-ld=lld', '--ld-path=ld', '-Xlinker -z', '-rpath x', '-nostartfiles', '-nodefaultlibs', '-nolibc'];
const READ_BY_BOTH = ['-flto', '-flto=thin', '-fsanitize=address', '-fsanitize=', '-fno-sanitize-recover=all', '-fprofile-generate', '-fprofile-instr-generate', '-fopenmp', '-fxray-instrument',
  '-Ofast', '-ffast-math', '-funsafe-math-optimizations', '-gz', '-gz=zlib', '-fplugin=x.so', '-fpass-plugin=x.so', '-fwhole-program', '-fsplit-stack', '-fhardened', '-fcoverage-mapping',
  '-fcs-profile-generate', '-fmemory-profile', '-fthinlto-index=x', '-fgnu-tm', '-fopenacc', '-fveclib=SVML', '-fexperimental-library',
  // Behind the one it undoes, the opposite changes the link as well.
  '-fno-fast-math', '-fno-unsafe-math-optimizations', '-fno-xray-instrument', '-fno-openmp', '-fno-memory-profile', '-fno-lto', '-fno-profile-generate', '-fno-sanitize=all',
  // Two in one, of which one is read here and one there.
  '-fPIE -pie', '-m32', '-pthread', '-nostdlib', '--sysroot=/x', '--target=aarch64-linux-gnu', '-B x', '--some-unlisted-flag',
  // A wildcard over one of them.
  '-f*', '-W*', '-O*', '-m*'];

test('a link of objects does not owe what only a compile reads', () => {
  for (const pattern of READ_BY_A_COMPILE) {
    const { findings, complete, detail } = check(LINK, { required: [pattern] });
    assert.deepEqual([findings, complete], [[], true], pattern);
    assert.deepEqual(detail.required, [{ pattern, present: false, owed: false, why: 'the line compiles nothing, and only a compile reads this flag' }]);
    assert.deepEqual(missing(COMPILE, pattern).length, pattern === '-O2' ? 0 : 1, `${pattern} on a compile`);
  }
  // Without the word of the compiler that nothing is compiled, all of them are owed.
  for (const pattern of READ_BY_A_COMPILE) assert.deepEqual(missing(LINK, pattern, { noPipeline: null }), MISSING, pattern);
});

test('a line that links nothing does not owe what only a link reads', () => {
  for (const stop of [['-c'], ['--compile'], ['-S'], ['--assemble'], ['-E'], ['-fsyntax-only'], ['-M'], ['-MM'], ['--precompile'], ['--analyze'], ['-emit-ast']]) {
    const { findings, detail } = check([...stop, 'm.c'], { required: ['-Wl,-z,relro'] }, { noPipeline: null });
    assert.deepEqual(findings, [], stop[0]);
    assert.deepEqual(detail.required, [{ pattern: '-Wl,-z,relro', present: false, owed: false, why: 'the line links nothing, and only a link reads this flag' }]);
  }
  for (const pattern of READ_BY_A_LINK) {
    assert.deepEqual(missing(COMPILE, pattern, { noPipeline: null }), [], pattern);
    assert.deepEqual(missing(LINK, pattern), MISSING, pattern);
    assert.deepEqual(missing(['-O2', 'm.c', '-o', 'app'], pattern, { noPipeline: null }), MISSING, `${pattern} in one step`);
  }
  assert.deepEqual(missing(['m.c', '-o', '-c'], '-pie', { noPipeline: null }), MISSING, '-c is the name of the output here');
  for (const other of ['-Wp,-c', '-Wa,-c', '-Xassembler -c', '-Xanalyzer -c', '-Xclang -c', '-Xopenmp-target -c', '-Xarch_device -c']) {
    assert.deepEqual(missing([...other.split(' '), 'm.c'], '-pie', { noPipeline: null }), MISSING, `${other}: only the driver stops before the link`);
  }
  // What stands behind -Xclang is for a compile, whatever the driver has by that name.
  assert.deepEqual(missing(COMPILE, '-Xclang -pie', { noPipeline: null }), MISSING);
});

test('a flag that both steps read, or that is on no list, is owed by every line', () => {
  for (const pattern of READ_BY_BOTH) {
    assert.deepEqual(missing(LINK, pattern), MISSING, `${pattern} on a link`);
    assert.deepEqual(missing(COMPILE, pattern, { noPipeline: null }), pattern === '-O*' ? [] : MISSING, `${pattern} on a compile`);
  }
});

test('a level behind -Ofast is read by a link, which takes the floating point mode from it', () => {
  // Measured, clang-18 and gcc-13: `-Ofast m.o` links the start file that sets it, and `-Ofast -O2 m.o` does not.
  assert.deepEqual(missing([...LINK, '-Ofast'], '-O2'), MISSING);
  assert.deepEqual(missing([...LINK, '-Ofast', '-O2'], '-O2'), []);
  assert.deepEqual(missing([...LINK, '-Ofast'], '-fPIE'), [], 'control');
  assert.deepEqual(check([...LINK, '-Ofast'], { optLevels: ['-O2'] }).findings.map((f) => f.id), [CFG.OPT_LEVEL_NOT_EVALUATED]);
});

test('a stack protector reading that cannot be placed is asked of a compile alone', () => {
  const opaque = ['-Xclang', '-stack-protector', '-Xclang', '0'];
  for (const [argv, options, complete] of [[LINK, {}, true], [COMPILE, { noPipeline: null }, false]]) {
    const { findings, ...r } = check([...argv, ...opaque], { required: ['-fstack-protector-strong'] }, options);
    assert.deepEqual([findings, r.complete], [[], complete], argv.join(' '));
  }
  assert.equal(check([...LINK, '-Xclang', '-fsanitize=address'], { required: ['-fsanitize=address'] }).complete, false, 'a link reads this one');
});

test('a line that can compile something owes the compile flags, whatever else it links', () => {
  const pattern = '-fstack-protector-strong';
  for (const argv of [
    ['m.c', 'n.o', '-o', 'app'], ['-x', 'c', 'm.txt', '-o', 'app'], ['m.o', '-x', 'c'], ['--language=c', 'm.txt'],
    // An assembler file runs no pass pipeline either, and may hold C macros.
    ['start.S', 'm.o', '-o', 'app'], ['-c', 'start.S'], ['-c', 'm.o'],
    ['--config=x.cfg', 'm.o'], ['--config-user-dir=d', 'm.o'],
  ]) assert.deepEqual(missing(argv, pattern), MISSING, argv.join(' '));
  for (const value of ['+m.c', '+-x +c', '^m.c', '+--config=x.cfg']) {
    assert.deepEqual(missing(LINK, pattern, { env: { CCC_OVERRIDE_OPTIONS: value } }), MISSING, value);
  }
  for (const value of ['xm.o', 's/m.o/m.c/']) {
    const { complete, detail } = check(LINK, { required: [pattern] }, { env: { CCC_OVERRIDE_OPTIONS: value } });
    assert.deepEqual([complete, detail.required], [false, [{ pattern, present: null }]], `${value}: what the line is cannot be told`);
  }
  assert.deepEqual(missing(['-x', 'none', ...LINK], pattern), [], 'none is by the suffix again');
});

test('what a line does carry is recorded as before, on either kind of line', () => {
  for (const argv of [[...LINK, '-fstack-protector-strong', '-Wall'], [...COMPILE, '-fstack-protector-strong', '-Wall']]) {
    const { findings, detail } = check(argv, { required: ['-fstack-protector-strong', '-Wall'] });
    assert.deepEqual(findings, []);
    assert.deepEqual(detail.required, [{ pattern: '-fstack-protector-strong', present: true }, { pattern: '-Wall', present: true }]);
  }
});

test('a forbidden flag is forbidden on every line', () => {
  for (const argv of [[...LINK, '-DNDEBUG'], [...LINK, '-D', 'NDEBUG'], ['-c', 'm.c', '-DNDEBUG']]) {
    assert.deepEqual(check(argv, { forbidden: ['-DNDEBUG'] }).findings.map((f) => f.id), [CFG.FORBIDDEN_FLAG]);
  }
  assert.deepEqual(check([...COMPILE, '-z', 'norelro'], { forbidden: ['-Wl,-z,norelro'] }).findings.map((f) => f.id), [CFG.FORBIDDEN_FLAG]);
});

test('an optimisation level is a question about a line that compiles', () => {
  const flags = { optLevels: ['-O2'] };
  const link = check(LINK, flags);
  assert.deepEqual(link.findings, []);
  assert.deepEqual([link.detail.optLevel.effective, link.detail.optLevel.owed, link.detail.optLevel.why], ['-O0', false, 'the line compiles nothing']);
  assert.deepEqual(check(LINK, flags, { noPipeline: null }).findings.map((f) => f.id), [CFG.OPT_LEVEL_NOT_EVALUATED], 'link-time optimisation');
  assert.equal('owed' in check([...LINK, '-O2'], flags).detail.optLevel, false);
  assert.equal('owed' in check(COMPILE, flags).detail.optLevel, false);
});

test('a line that builds nothing owes no required flag and names no linker', () => {
  const { findings, complete, links } = check(['--version'], { required: ['-fPIE', '-pie', '--some-unlisted-flag'], optLevels: ['-O2'] }, { idle: true, policy: { link: { allowedLinkers: ['lld'] } } });
  assert.deepEqual([findings, complete, links], [[], true, false]);
  assert.equal(check(['-pie', 'm.o'], {}, { policy: { link: { allowedLinkers: ['lld'] } } }).complete, false, 'control: a link names one');
});

// ── through the driver ──────────────────────────────────────────────────────

const OPEN = { pin: 'toolchain.pin.json', requireDigestMatch: true, allowedPassPlugins: [], allowedFrontendPlugins: [] };
const requiring = (label, flags, more = {}) => makeFixture(label, { toolchain: OPEN, flags, ...more });
const last = (fx, action) => evidenceRecords(fx.evidence).map((r) => r.record).filter((r) => r.invocation.action === action).at(-1);

test('compile and link in two steps under one policy', { skip }, (t) => {
  const fx = requiring('lo-two', { required: ['-fstack-protector-strong', '-Wl,-z,relro'], optLevels: ['-O2'] }, { failOn: 'medium' });
  t.after(fx.cleanup);
  const compiled = runDriver(['-O2', '-fstack-protector-strong', '-c', 'hello.c', '-o', 'h.o'], { cwd: fx.src });
  assert.deepEqual([compiled.status, compiled.stderr], [0, '']);
  const linked = runDriver(['-Wl,-z,relro', 'h.o', '-o', 'app'], { cwd: fx.src });
  assert.deepEqual([linked.status, linked.stderr], [0, '']);
  assert.deepEqual(last(fx, 'link').checks.flags.required.map((r) => [r.present, r.owed]), [[false, false], [true, undefined]]);
  for (const line of [['-O2', '-c', 'hello.c', '-o', 'h2.o'], ['h.o', '-o', 'app2'], ['-O2', '-Wl,-z,relro', 'hello.c', '-o', 'app2']]) {
    assert.equal(runDriver(line, { cwd: fx.src }).status, 2, line.join(' '));
  }
  // A configure script asks this first.
  assert.equal(runDriver(['--version'], { cwd: fx.src }).status, 0);
});

test('a link that generates code owes the code generation flags', { skip }, (t) => {
  const fx = requiring('lo-lto', { required: ['-fstack-protector-strong'] });
  t.after(fx.cleanup);
  assert.equal(runClang(['-c', '-O2', 'hello.c', '-o', 'h.o'], { cwd: fx.src }).status, 0);
  assert.equal(runClang(['-c', '-O2', '-flto', 'hello.c', '-o', 'lto.o'], { cwd: fx.src }).status, 0);
  writeFileSync(join(fx.src, 'extra.c'), 'int extra;\n');
  writeFileSync(join(fx.src, 'add.cfg'), 'extra.c\n');
  assert.equal(runDriver(['h.o', '-o', 'app'], { cwd: fx.src }).status, 0, 'control');
  assert.equal(runDriver(['-flto', 'lto.o', '-o', 'app'], { cwd: fx.src }).status, 2);
  assert.equal(runDriver(['h.o', '-o', 'app'], { cwd: fx.src, env: { CCC_OVERRIDE_OPTIONS: '+extra.c' } }).status, 2);
  // The start file that `-ffast-math` links sets the floating point mode, and `-fno-fast-math` leaves it out.
  const math = requiring('lo-math', { required: ['-fno-fast-math'] });
  t.after(math.cleanup);
  assert.equal(runClang(['-c', '-O2', 'hello.c', '-o', 'h.o'], { cwd: math.src }).status, 0);
  for (const [line, status] of [[['-ffast-math'], 2], [['-ffast-math', '-fno-fast-math'], 0]]) assert.equal(runDriver([...line, 'h.o', '-o', 'app'], { cwd: math.src }).status, status, line.join(' '));
  assert.equal(runDriver(['--config=./add.cfg', 'h.o', '-o', 'app'], { cwd: fx.src }).status, 2);
});

test('gcc compiles what its own objects hold at the link, so there the flags are owed', { skip }, (t) => {
  const gcc = whichOrNull('gcc');
  if (!gcc) { t.diagnostic('no gcc here'); return; }
  const fx = makeFixture('lo-gcc', { toolchain: { allowedPassPlugins: [] }, flags: { required: ['-fstack-protector-strong'] } });
  t.after(fx.cleanup);
  for (const [out, ...lto] of [['lto.o', '-flto'], ['plain.o']]) {
    assert.equal(runClang(['-c', '-O2', ...lto, 'hello.c', '-o', out], { cwd: fx.src, bin: gcc }).status, 0);
    const r = runDriver([`--vg-clang=${gcc}`, out, '-o', 'app'], { cwd: fx.src });
    assert.equal(r.status, 2, `${out}: ${r.stderr}`);
  }
  // clang does not open that code: the same object is a link of nothing it can compile.
  assert.equal(runDriver(['plain.o', '-o', 'app'], { cwd: fx.src }).status, 0, 'control');
});

// ── a stop says why ─────────────────────────────────────────────────────────

const lines = (r) => r.stderr.split('\n').filter((l) => l.startsWith('vgcc: '));

test('exit 2 names each finding once, and a build that was not stopped says nothing new', { skip }, (t) => {
  const fx = requiring('say-2', { required: ['-fstack-protector-strong'], forbidden: ['-DNDEBUG'], optLevels: ['-O2'] });
  t.after(fx.cleanup);
  const r = runDriver(['-O3', '-D', 'NDEBUG', '-c', 'hello.c', '-o', 'h.o'], { cwd: fx.src });
  assert.equal(r.status, 2);
  assert.deepEqual(lines(r).map((l) => /VG-CFG-\d+/.exec(l)?.[0]), ['VG-CFG-004', 'VG-CFG-002'], r.stderr);
  assert.match(r.stderr, /flags\.forbidden lists `-DNDEBUG`; the command line has `-D NDEBUG`/);
  // Below the threshold: recorded, and the build goes on.
  const ok = runDriver(['-O3', '-fstack-protector-strong', '-c', 'hello.c', '-o', 'h.o'], { cwd: fx.src });
  assert.deepEqual([ok.status, ok.stderr], [0, '']);
  assert.deepEqual(evidenceRecords(fx.evidence).find((x) => x.record.exitCode === 0).record.findings.map((f) => f.id), ['VG-CFG-003']);
});

test('a property that a step has reported lost is not reported again', { skip }, (t) => {
  const fx = requiring('say-lost', { forbidden: ['-DNDEBUG'] }, { properties: [{ id: 'survive.secure-wipe', kind: 'must-survive' }] });
  t.after(fx.cleanup);
  writeFileSync(join(fx.src, 'wipe.c'), '#include <string.h>\nvoid fill(char *);\nvoid f(void) { char key[64]; fill(key); memset(key, 0, sizeof key); }\n');
  const r = runDriver(['-O2', '-c', 'wipe.c', '-o', 'w.o'], { cwd: fx.src });
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.stderr.match(/survive\.secure-wipe/g).length, 1, r.stderr);
});

test('exit 3 says which property has no reader, and which flag question had no answer', { skip }, (t) => {
  const property = requiring('say-3p', { forbidden: ['-DNDEBUG'] }, { properties: [{ id: 'survive.no-such-thing', kind: 'must-survive' }] });
  t.after(property.cleanup);
  const unanswerable = runDriver(['-DNDEBUG', '-O2', '-c', 'hello.c', '-o', 'h.o'], { cwd: property.src });
  assert.equal(unanswerable.status, 3);
  assert.match(unanswerable.stderr, /^vgcc: VG-CFG-016 .*survive\.no-such-thing/m);
  // The flag findings stand in front of the property findings in the record, where they always stood.
  assert.deepEqual(last(property, 'compile').findings.map((f) => f.id), ['VG-CFG-002', 'VG-CFG-016', 'VG-CFG-008']);

  const flags = requiring('say-3f', { forbidden: ['-DNDEBUG'] });
  t.after(flags.cleanup);
  writeFileSync(join(flags.src, 'more.rsp'), '-DSOMETHING\n');
  const unread = runDriver(['-Wp,@more.rsp', '-O2', '-c', 'hello.c', '-o', 'h.o'], { cwd: flags.src });
  assert.equal(unread.status, 3, unread.stderr);
  assert.deepEqual(lines(unread).filter((l) => l.includes('flag check incomplete')).length, 1, unread.stderr);
  assert.match(unread.stderr, /`@more\.rsp` is a file of options/);
});

test('a file of options is a gap only where there is one', { skip }, (t) => {
  const fx = requiring('lo-at', { forbidden: ['-DNDEBUG', '-Wl,-z,norelro'] });
  t.after(fx.cleanup);
  writeFileSync(join(fx.src, 'more.rsp'), 'NDEBUG\n');
  const compile = ['-O2', '-c', 'hello.c', '-o', 'h.o'];
  const defined = runDriver(['-D@more.rsp', ...compile], { cwd: fx.src });
  assert.equal(defined.status, 3, defined.stderr);
  assert.match(defined.stderr, /^vgcc: flag check incomplete: `@more\.rsp` is a file of options/m);
  for (const line of [['-Wl,@more.rsp', ...compile], ['-DA=@more.rsp', ...compile], ['h.o', '-Wl,-rpath,@loader_path/../lib', '-o', 'app'], ['h.o', '-Wp,@more.rsp', '-o', 'app']]) {
    const r = runDriver(line, { cwd: fx.src });
    assert.deepEqual([r.status, /^vgcc: .*/m.exec(r.stderr)], [0, null], line.join(' '));
  }
});

test('a compiler that goes by the name of cl is not taken at gcc options', { skip }, (t) => {
  const fx = makeFixture('lo-cl', { toolchain: { allowedPassPlugins: [] }, flags: { forbidden: ['-DNDEBUG'] } });
  t.after(fx.cleanup);
  writeFileSync(join(fx.src, 'one.c'), 'int one;\n');
  for (const [name, status] of [['clang-cl', 3], ['clang-again', 0]]) {
    symlinkSync(realpathSync(CLANG), join(fx.dir, name));
    const r = runDriver([`--vg-clang=${join(fx.dir, name)}`, '-c', 'one.c', '-o', `${name}.o`], { cwd: fx.src });
    assert.equal(r.status, status, r.stderr);
  }
});

test('a finding that quotes a line break is one line, and a flag listed twice is said once', { skip }, (t) => {
  const fx = requiring('say-one', { required: ['-fstack-protector-strong', '-fstack-protector-strong'], forbidden: ['-DBANNER*'] });
  t.after(fx.cleanup);
  const r = runDriver(['-DBANNER=a\nb', '-O2', '-c', 'hello.c', '-o', 'h.o'], { cwd: fx.src });
  assert.equal(r.status, 2);
  assert.deepEqual(r.stderr.trimEnd().split('\n').map((l) => /^vgcc: (VG-CFG-\d+)/.exec(l)?.[1]), ['VG-CFG-004', 'VG-CFG-002'], r.stderr);
});

test('exit 3 says which response file could not be read', { skip }, (t) => {
  const fx = requiring('say-rsp', { forbidden: ['-DNDEBUG'] }, { failOn: 'critical' });
  t.after(fx.cleanup);
  // clang takes a vertical tab as part of a word. The driver does not read such a file.
  writeFileSync(join(fx.src, 'odd.rsp'), '-DA=1\v\n');
  const r = runDriver(['@odd.rsp', '-O2', '-c', 'hello.c', '-o', 'h.o'], { cwd: fx.src });
  assert.equal(r.status, 3, r.stderr);
  assert.equal(r.stderr.match(/^vgcc: VG-CFG-006 .*@odd\.rsp/gm)?.length, 1, r.stderr);
});

test('exit 4 says what does not match the pin, and not what was skipped for it', { skip }, (t) => {
  const fx = requiring('say-4', { forbidden: ['-DNDEBUG'] });
  t.after(fx.cleanup);
  const r = runDriver(['--vg-clang=/usr/bin/env', '-c', 'hello.c', '-o', 'h.o'], { cwd: fx.src });
  assert.equal(r.status, 4);
  assert.match(r.stderr, /^vgcc: VG-CFG-012 The compiler the driver would execute is not in the pinned set/m);
  assert.doesNotMatch(r.stderr, /VG-CFG-008/);
  const pin = JSON.parse(readFileSync(fx.pinPath, 'utf8'));
  for (const [text, id] of [[JSON.stringify({ ...pin, packages: pin.packages.map((p) => ({ ...p, sha256: '0'.repeat(64) })) }), 'VG-CFG-001'], ['{', 'VG-CFG-010']]) {
    writeFileSync(fx.pinPath, text);
    const stopped = runDriver(['-c', 'hello.c', '-o', 'h.o'], { cwd: fx.src });
    assert.equal(stopped.status, 4, stopped.stderr);
    assert.match(stopped.stderr, new RegExp(`^vgcc: ${id} `, 'm'));
  }
});
