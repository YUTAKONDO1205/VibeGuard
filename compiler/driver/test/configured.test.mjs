// The invocation half of stack protection, sanitizers, LTO, linker and target:
// ../lib/configured.mjs, and the order-aware checks ../lib/flags.mjs builds on
// it.
//
// Two kinds of case. The pure ones read a normalised command line and need no
// toolchain. The LIVE ones compile the same line with clang-18 and look at the
// object, so that "the reader says the last token wins" is checked against
// what the compiler did rather than against this file's own belief. They skip
// off Linux or without clang-18, through the same liveBuildSkipReason() the
// rest of this suite uses -- and the first case below fails if they skipped
// where they should have run.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { normalise } from '../lib/cmdline.mjs';
import { checkFlags } from '../lib/flags.mjs';
import { CFG } from '../lib/findings.mjs';
import {
  readConfigured, flagStream, readStackProtector, readSanitizers, readLto, readLinker,
  canonicalLinker, recordable, sanitizerPatternNames,
} from '../lib/configured.mjs';
import { findAbsolutePaths } from '../lib/paths.mjs';
import { CLANG, liveBuildSkipReason, makeScratch } from './helpers.mjs';

const base = { policyVersion: 'policy-v0', failOn: 'high' };
const read = (argv, env = {}) => readConfigured(normalise(argv), env);
const flagsOf = (argv, flags, env = {}, extra = {}) => checkFlags(normalise(argv), { ...base, flags, ...extra }, env);

// ── stack protector ─────────────────────────────────────────────────────────

test('stack protector: the last family token decides, and the overridden ones are recorded', () => {
  const r = read(['a.c', '-fstack-protector-strong', '-fno-stack-protector']).stackProtector;
  assert.equal(r.effective, 'off');
  assert.equal(r.decidedBy.token, '-fno-stack-protector');
  assert.deepEqual(r.overridden, ['-fstack-protector-strong']);
  assert.equal(read(['a.c', '-fno-stack-protector', '-fstack-protector-strong']).stackProtector.effective, 'strong');
  assert.equal(read(['a.c', '-fstack-protector-all', '-fstack-protector']).stackProtector.effective, 'basic');
  assert.equal(read(['a.c', '-fstack-protector-strong', '-fstack-protector-explicit']).stackProtector.effective, 'explicit');
});

test('stack protector: no family token is unstated (null), not off', () => {
  const r = read(['a.c', '-O2']).stackProtector;
  assert.equal(r.effective, null);
  assert.equal(r.stated, false);
});

test('stack protector: a value of a separate-value flag is not a flag', () => {
  const r = read(['a.c', '-o', '-fno-stack-protector', '-fstack-protector-strong']).stackProtector;
  assert.equal(r.effective, 'strong');
  assert.deepEqual(r.mentions, ['-fstack-protector-strong']);
});

test('stack protector: -Xclang -stack-protector makes the reading opaque', () => {
  const r = read(['a.c', '-fno-stack-protector', '-Xclang', '-stack-protector', '-Xclang', '2']).stackProtector;
  assert.equal(r.effective, null);
  assert.match(r.opaque, /-Xclang -stack-protector/);
});

test('stack protector: the joined form of -Xclang and one from the environment count the same', () => {
  // Measured, clang-18: `-Xclang=-stack-protector -Xclang=0` switches the guard off.
  assert.match(read(['a.c', '-fstack-protector-strong', '-Xclang=-stack-protector', '-Xclang=0']).stackProtector.opaque, /-Xclang -stack-protector/);
  assert.ok(read(['a.c', '-fstack-protector-strong'], { CCC_OVERRIDE_OPTIONS: '+-Xclang +-stack-protector +-Xclang +0' }).stackProtector.opaque);
  assert.match(read(['a.c', '-Xclang=-fsanitize=address']).sanitizers.opaque, /-Xclang -fsanitize=address/);
  assert.equal(read(['a.c', '-fstack-protector-strong', '-Xclang=-disable-O0-optnone', '-o', '-Xclang']).stackProtector.effective, 'strong');
});

test('stack protector: CCC_OVERRIDE_OPTIONS is read in its place -- ^ before argv, + after', () => {
  assert.equal(read(['a.c', '-fstack-protector-strong'], { CCC_OVERRIDE_OPTIONS: '+-fno-stack-protector' }).stackProtector.effective, 'off');
  assert.equal(read(['a.c', '-fstack-protector-strong'], { CCC_OVERRIDE_OPTIONS: '^-fno-stack-protector' }).stackProtector.effective, 'strong');
  assert.ok(read(['a.c', '-fstack-protector-strong'], { CCC_OVERRIDE_OPTIONS: 's/-fstack/-fno-stack/' }).stackProtector.opaque);
});

test('required -fstack-protector-strong, overridden by a later -fno-stack-protector -> VG-CFG-004, and the detail says why', () => {
  const { findings, detail, complete } = flagsOf(['a.c', '-fstack-protector-strong', '-fno-stack-protector'], { required: ['-fstack-protector-strong'] });
  assert.equal(complete, true);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].id, CFG.REQUIRED_FLAG_MISSING);
  assert.match(findings[0].detail, /a later `-fno-stack-protector` replaces it/);
  assert.deepEqual(detail.required, [{ pattern: '-fstack-protector-strong', present: false }]);
  assert.equal(detail.configured.decisions[0].effective, '-fno-stack-protector');
});

test('required -fstack-protector-strong, then re-enabled -> no finding', () => {
  const { findings } = flagsOf(['a.c', '-fstack-protector-strong', '-fno-stack-protector', '-fstack-protector-strong'], { required: ['-fstack-protector-strong'] });
  assert.equal(findings.length, 0);
});

test('required -fstack-protector* is satisfied by the last family token only', () => {
  assert.equal(flagsOf(['a.c', '-fstack-protector-all'], { required: ['-fstack-protector*'] }).findings.length, 0);
  assert.equal(flagsOf(['a.c', '-fstack-protector-all', '-fno-stack-protector'], { required: ['-fstack-protector*'] }).findings.length, 1);
});

test('required stack protector with an opaque line -> no finding, complete=false, present=null', () => {
  const { findings, complete, detail } = flagsOf(['a.c', '-fstack-protector-strong', '-Xclang', '-stack-protector', '-Xclang', '0'], { required: ['-fstack-protector-strong'] });
  assert.equal(findings.length, 0);
  assert.equal(complete, false);
  assert.deepEqual(detail.required, [{ pattern: '-fstack-protector-strong', present: null }]);
  assert.equal(detail.configured.undecided.length, 1);
});

test('forbidden -fno-stack-protector keeps presence semantics, and records the effective token beside it', () => {
  const { findings, detail } = flagsOf(['a.c', '-fno-stack-protector', '-fstack-protector-strong'], { forbidden: ['-fno-stack-protector'] });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].id, CFG.FORBIDDEN_FLAG);
  assert.equal(detail.configured.decisions[0].effective, '-fstack-protector-strong');
});

// ── sanitizers ──────────────────────────────────────────────────────────────

test('sanitizers: comma lists, -fno-sanitize= removes, -fno-sanitize=all empties', () => {
  assert.deepEqual(read(['a.c', '-fsanitize=address,undefined']).sanitizers.effective, ['address', 'undefined']);
  assert.deepEqual(read(['a.c', '-fsanitize=address,undefined', '-fno-sanitize=undefined']).sanitizers.effective, ['address']);
  assert.deepEqual(read(['a.c', '-fsanitize=address,undefined', '-fno-sanitize=all']).sanitizers.effective, []);
  assert.deepEqual(read(['a.c', '-fno-sanitize=address', '-fsanitize=address']).sanitizers.effective, ['address']);
  const sub = read(['a.c', '-fsanitize=undefined', '-fno-sanitize=signed-integer-overflow']).sanitizers;
  assert.deepEqual(sub.effective, ['undefined']);
  assert.deepEqual(sub.exclusions, ['signed-integer-overflow']);
});

test('sanitizers: -fsanitize-trap= and -fsanitize-recover= are not -fsanitize=', () => {
  assert.deepEqual(read(['a.c', '-fsanitize-trap=undefined', '-fsanitize-recover=address']).sanitizers.effective, []);
});

test('sanitizers: -Xclang -fsanitize= makes the reading opaque', () => {
  assert.match(read(['a.c', '-Xclang', '-fsanitize=address']).sanitizers.opaque, /-Xclang -fsanitize=address/);
});

test('required -fsanitize=address is satisfied inside a list, and not after -fno-sanitize=address', () => {
  assert.equal(flagsOf(['a.c', '-fsanitize=address,undefined'], { required: ['-fsanitize=address'] }).findings.length, 0);
  const { findings } = flagsOf(['a.c', '-fsanitize=address', '-fno-sanitize=address'], { required: ['-fsanitize=address'] });
  assert.equal(findings.length, 1);
  assert.match(findings[0].detail, /address was enabled by `-fsanitize=address` and removed by a later -fno-sanitize=/);
});

test('required -fsanitize=address,undefined needs both', () => {
  const { findings, detail } = flagsOf(['a.c', '-fsanitize=address'], { required: ['-fsanitize=address,undefined'] });
  assert.equal(findings.length, 1);
  assert.deepEqual(detail.configured.decisions[0].missing, ['undefined']);
});

test('forbidden -fsanitize=undefined now matches inside a comma list (the exact-token rule missed it)', () => {
  const { findings } = flagsOf(['a.c', '-fsanitize=address,undefined'], { forbidden: ['-fsanitize=undefined'] });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].id, CFG.FORBIDDEN_FLAG);
  assert.match(findings[0].detail, /-fsanitize=address,undefined/);
  assert.equal(flagsOf(['a.c', '-fsanitize=address'], { forbidden: ['-fsanitize=undefined'] }).findings.length, 0);
});

test('forbidden -fsanitize=address through -Xclang is still found, and says so', () => {
  const { findings } = flagsOf(['a.c', '-Xclang', '-fsanitize=address'], { forbidden: ['-fsanitize=address'] });
  assert.equal(findings.length, 1);
  assert.match(findings[0].detail, /-Xclang/);
});

test('the `-fsanitize=` prefix pattern keeps its old meaning, any sanitizer', () => {
  assert.equal(sanitizerPatternNames('-fsanitize='), null);
  assert.equal(flagsOf(['a.c', '-fsanitize=thread'], { forbidden: ['-fsanitize='] }).findings.length, 1);
});

// ── LTO, linker, target ─────────────────────────────────────────────────────

test('LTO: last of -flto / -flto=<mode> / -fno-lto; no token is off and unstated', () => {
  const lto = (argv) => read(['a.c', ...argv]).lto;
  assert.equal(lto([]).effective, 'off');
  assert.equal(lto([]).stated, false);
  assert.equal(lto(['-flto']).effective, 'full');
  assert.equal(lto(['-flto=thin']).effective, 'thin');
  assert.equal(lto(['-flto=thin', '-flto']).effective, 'full');
  assert.equal(lto(['-flto', '-flto=thin']).effective, 'thin');
  assert.equal(lto(['-flto', '-fno-lto']).effective, 'off');
  assert.equal(lto(['-flto=auto']).effective, 'full');
  assert.equal(lto(['-flto=4']).effective, 'gcc-jobs');
  assert.equal(lto(['-flto', '-flto-jobs=4']).effective, 'full');
  assert.ok(lto(['-flto=bogus']).opaque);
});

test('linker: last -fuse-ld=, --ld-path= beats it either way, -Wl,-fuse-ld= is opaque', () => {
  const l = (argv) => read(['a.o', ...argv]).linker;
  assert.equal(l([]).linker, null);
  assert.equal(l(['-fuse-ld=gold', '-fuse-ld=lld']).linker, 'lld');
  assert.equal(l(['-fuse-ld=lld', '-fuse-ld=gold']).linker, 'gold');
  assert.equal(l(['--ld-path=/usr/bin/ld.lld', '-fuse-ld=gold']).linker, 'lld');
  assert.equal(l(['-fuse-ld=gold', '-Wl,-fuse-ld=lld']).linker, null);
  assert.match(l(['-fuse-ld=gold', '-Wl,-fuse-ld=lld']).opaque, /gcc obeys/);
  assert.deepEqual(['ld.lld-18', 'lld', '/usr/bin/ld.gold', 'bfd', 'ld'].map(canonicalLinker), ['lld', 'lld', 'gold', 'bfd', 'bfd']);
});

test('target: from cmdline.mjs, last one wins; -m32 makes it opaque', () => {
  assert.equal(read(['a.c', '--target=aarch64-linux-gnu', '-target', 'x86_64-linux-gnu']).target.triple, 'x86_64-linux-gnu');
  assert.equal(read(['a.c', '-m32']).target.triple, null);
});

test('policy.link.allowedLinkers on a link line: not allowed -> VG-CFG-023', () => {
  const { findings, detail, complete } = flagsOf(['a.o', '-fuse-ld=gold'], {}, {}, { link: { allowedLinkers: ['lld'] } });
  assert.equal(complete, true);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].id, CFG.LINKER_NOT_ALLOWED);
  assert.equal(detail.configured.linker.permitted, false);
});

test('...allowed -> nothing; spelled as a path or with a version -> still allowed', () => {
  assert.equal(flagsOf(['a.o', '-fuse-ld=lld'], {}, {}, { link: { allowedLinkers: ['ld.lld'] } }).findings.length, 0);
  assert.equal(flagsOf(['a.o', '--ld-path=/usr/bin/ld.lld-18'], {}, {}, { link: { allowedLinkers: ['lld'] } }).findings.length, 0);
});

test('...no linker named -> incomplete, never a pass', () => {
  const { findings, complete, detail } = flagsOf(['a.o'], {}, {}, { link: { allowedLinkers: ['lld'] } });
  assert.equal(findings.length, 0);
  assert.equal(complete, false);
  assert.match(detail.configured.undecided[0], /names no linker/);
});

test('...a compile-only line is not asked about the linker', () => {
  const { complete, detail } = flagsOf(['-c', 'a.c'], {}, {}, { link: { allowedLinkers: ['lld'] } });
  assert.equal(complete, true);
  assert.equal(detail.configured, undefined);
});

test('a policy that asks none of these questions produces the detail it produced before', () => {
  const { detail } = flagsOf(['a.c', '-O2', '-fsanitize=address'], { required: ['-O2'], forbidden: ['-load'], optLevels: ['-O2'] });
  assert.deepEqual(Object.keys(detail), ['required', 'forbidden', 'optLevel', 'environmentOverride']);
});

test('the recorded readings carry no absolute path, even from --ld-path=', () => {
  const r = recordable(read(['a.o', '--ld-path=/usr/bin/ld.lld']));
  assert.deepEqual(findAbsolutePaths(r), []);
  assert.equal(r.linker.named, 'ld.lld');
  assert.equal(r.linker.pathElided, true);
  const w = recordable(read(['a.o', '--ld-path=C:\\llvm\\bin\\ld.lld.exe']));
  assert.deepEqual(findAbsolutePaths(w), []);
  const { detail } = flagsOf(['a.o', '--ld-path=/usr/bin/ld.lld'], {}, {}, { link: { allowedLinkers: ['lld'] } });
  assert.deepEqual(findAbsolutePaths(detail), []);
});

test('flagStream drops separate-value operands and collects -Xclang payloads apart', () => {
  const s = flagStream(normalise(['a.c', '-o', 'x', '-Xclang', '-fsanitize=address', '-fstack-protector']));
  assert.deepEqual(s.stream.map((x) => x.tok), ['-fstack-protector']);
  assert.deepEqual(s.cc1, ['-fsanitize=address']);
  assert.equal(readStackProtector(s).effective, 'basic');
  assert.ok(readSanitizers(s).opaque);
  assert.equal(readLto(s).effective, 'off');
  assert.equal(readLinker(s).linker, null);
});

// ── LIVE: the readings against what clang-18 compiles ───────────────────────

const skip = liveBuildSkipReason();

test('the live tests in this file are actually running', () => {
  const reason = liveBuildSkipReason();
  if (process.platform === 'linux' && CLANG) assert.ok(Object.is(reason, undefined), JSON.stringify(reason));
  else assert.equal(typeof reason, 'string');
});

const CONTROL_C = `#include <stdio.h>
__attribute__((noinline)) int vg_ctl(const char *in) {
  char buf[64]; unsigned i = 0;
  for (; i + 1 < sizeof buf && in[i]; i++) buf[i] = in[i];
  buf[i] = 0; puts(buf); return buf[0];
}
int vg_san(int *p, int a, int b) { return p[a] + (a + b); }
`;

function compile(dir, argv) {
  const out = join(dir, 'o.o');
  rmSync(out, { force: true });
  const r = spawnSync(CLANG, [...argv, '-c', join(dir, 'c.c'), '-o', out], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const nm = spawnSync('nm', ['-u', out], { encoding: 'utf8' });
  assert.equal(nm.status, 0, nm.stderr);
  return nm.stdout;
}

const SP_LINES = [
  ['-O2', '-fstack-protector-strong'],
  ['-O2', '-fstack-protector-strong', '-fno-stack-protector'],
  ['-O2', '-fno-stack-protector', '-fstack-protector-strong'],
  ['-O2', '-fstack-protector-all', '-fstack-protector'],
  ['-O2', '-fstack-protector', '-fno-stack-protector', '-fstack-protector-all'],
  ['-O2'],
];

test('LIVE: for each line, the reader\'s effective stack-protector mode agrees with the object', { skip }, (t) => {
  const dir = makeScratch('configured-sp');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'c.c'), CONTROL_C);
  for (const line of SP_LINES) {
    const guarded = /\b__stack_chk_fail\b/.test(compile(dir, line));
    const eff = read(['c.c', ...line]).stackProtector.effective;
    // clang-18 with no flag does not protect (measured), so null reads as unguarded here.
    const expectGuard = eff === 'basic' || eff === 'strong' || eff === 'all';
    assert.equal(guarded, expectGuard, `${line.join(' ')}: reader says ${eff}, object guarded=${guarded}`);
  }
});

const SAN_LINES = [
  ['-O1', '-fsanitize=address'],
  ['-O1', '-fsanitize=address', '-fno-sanitize=address'],
  ['-O1', '-fsanitize=address,undefined', '-fno-sanitize=undefined'],
  ['-O1', '-fsanitize=address,undefined', '-fno-sanitize=all'],
  ['-O1', '-fno-sanitize=address', '-fsanitize=address', '-fsanitize=undefined'],
  ['-O1'],
];

test('LIVE: for each line, the reader\'s sanitizer set agrees with the object\'s references', { skip }, (t) => {
  const dir = makeScratch('configured-san');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'c.c'), CONTROL_C);
  for (const line of SAN_LINES) {
    const u = compile(dir, line);
    const seen = [];
    if (/\b__asan_/.test(u)) seen.push('address');
    if (/\b__ubsan_handle_/.test(u)) seen.push('undefined');
    const eff = read(['c.c', ...line]).sanitizers.effective;
    assert.deepEqual(seen, eff, `${line.join(' ')}`);
  }
});

test('LIVE: the negative -- a line the reader calls opaque does change the object', { skip }, (t) => {
  // If -Xclang -stack-protector did nothing, calling it opaque would cost a
  // missed decision for no reason. It does something: it re-enables the guard
  // after -fno-stack-protector.
  const dir = makeScratch('configured-opaque');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'c.c'), CONTROL_C);
  const line = ['-O2', '-fno-stack-protector', '-Xclang', '-stack-protector', '-Xclang', '2'];
  assert.match(compile(dir, line), /\b__stack_chk_fail\b/);
  assert.ok(read(['c.c', ...line]).stackProtector.opaque);
});
