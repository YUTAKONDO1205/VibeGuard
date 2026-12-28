// The driver's side of a link that has no pass pipeline: what the record says,
// what stderr says when the check is incomplete, and what the fallback does.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { findAbsolutePaths as refusedByEvidence } from '../../evidence/paths.mjs';
import { expandResponseFiles, normalise } from '../lib/cmdline.mjs';
import { evaluateFallback } from '../lib/fallback.mjs';
import { classifyLink } from '../lib/link-inputs.mjs';
import { findAbsolutePaths, relativiseToken } from '../lib/paths.mjs';
import { CC_BIN, evidenceRecords, liveBuildSkipReason, makeFixture, runClang, runDriver, whichOrNull } from './helpers.mjs';

const skip = liveBuildSkipReason();
const FALLBACK = {
  fallback: { enabled: true, profile: '-O0' },
  properties: [{ id: 'authorize-before-open', kind: 'must-survive' }],
};

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'vg-na-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the record says why there was no pipeline, and only then', { skip }, (t) => {
  const fx = makeFixture('na-record');
  t.after(fx.cleanup);
  assert.equal(runDriver(['-c', 'hello.c', '-O2', '-o', 'h.o'], { cwd: fx.src }).status, 0);
  const compiled = evidenceRecords(fx.evidence);
  assert.equal(compiled.length, 1);
  assert.equal('pipelineNotApplicable' in compiled[0].record.checks.pluginIntegrity, false);

  const r = runDriver(['h.o', '-o', 'app'], { cwd: fx.src });
  assert.equal(r.status, 0, r.stderr);
  const link = evidenceRecords(fx.evidence).find((x) => x.record.invocation.action === 'link').record;
  assert.match(link.checks.pluginIntegrity.pipelineNotApplicable, /native code/);
  assert.equal(link.checks.pluginIntegrity.pipelineAvailable, false);
  assert.equal(link.checks.pluginIntegrity.complete, true);
});

test('exit 3 names the check that was incomplete', { skip }, (t) => {
  const fx = makeFixture('na-stderr');
  t.after(fx.cleanup);
  assert.equal(runClang(['-c', 'hello.c', '-O2', '-flto', '-o', 'h.o'], { cwd: fx.src }).status, 0);
  const r = runDriver(['-flto', 'h.o', '-o', 'app'], { cwd: fx.src });
  if (r.status === 1) { t.diagnostic('this host cannot link LTO with its default linker'); return; }
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /plugin check incomplete: .*link-time optimisation/);
});

test('fallback does not apply to a link of native objects, and still refuses bitcode', (t) => {
  const dir = scratch(t);
  writeFileSync(join(dir, 'a.o'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0]));
  writeFileSync(join(dir, 'b.o'), Buffer.from([0x42, 0x43, 0xc0, 0xde, 0, 0, 0, 0]));
  const ask = (argv) => evaluateFallback({
    policy: { policyVersion: 'policy-v0', failOn: 'high', ...FALLBACK },
    normalised: normalise(argv), compilerArgv: argv, compiler: 'no-such-compiler', cwd: dir, root: dir, workDir: dir, observer: 'anything',
    linkKind: classifyLink({ argv, cwd: dir }).kind,
  });
  const native = ask(['a.o', '-o', 'app']);
  assert.equal(native.record.status, 'not-applicable');
  assert.equal(native.complete, true);
  assert.deepEqual(native.findings, []);
  const lto = ask(['a.o', 'b.o', '-o', 'app']);
  assert.equal(lto.record.reason, 'no-source-to-recompile');
  assert.equal(lto.complete, false);
  assert.deepEqual(lto.findings.map((f) => f.id), ['VG-CFG-022']);
});

test('the fallback does not compile a line whose plugin loads could not be read', { skip }, (t) => {
  // clang rejects `-o` with no value and names no command for the line. The
  // observer is never opened: any file does.
  const fx = makeFixture('na-unread', {
    fallback: { enabled: true, profile: '-O0' },
    properties: [{ id: 'survive.authorization-check', kind: 'must-survive' }],
  });
  t.after(fx.cleanup);
  const reason = () => evidenceRecords(fx.evidence).at(-1).record.checks.fallback.reason;
  assert.equal(runDriver(['--vg-observer=hello.c', '-O2', '-c', 'hello.c', '-o'], { cwd: fx.src }).status, 1);
  assert.equal(reason(), 'plugin-loads-unreadable');
  rmSync(fx.evidence, { recursive: true, force: true });
  runDriver(['--vg-observer=hello.c', '-O2', '-c', 'hello.c', '-o', 'h.o'], { cwd: fx.src });
  assert.notEqual(reason(), 'plugin-loads-unreadable', 'control');
});

const posix = process.platform === 'win32' ? 'POSIX paths' : undefined;

test('a path inside a -Wl, list is rewritten like any other', { skip: posix }, () => {
  assert.match(relativiseToken('-Wl,-rpath,/usr/local/lib', '/work'), /^-Wl,-rpath,<outside:[0-9a-f]{12}>$/);
  assert.equal(relativiseToken('-Wl,--version-script=/work/x.map', '/work'), '-Wl,--version-script=x.map');
  assert.equal(relativiseToken('-Wl,-mllvm=-load=/work/p.so,-z,now', '/work'), '-Wl,-mllvm=-load=p.so,-z,now');
  assert.equal(relativiseToken('@/work/x.rsp', '/work'), '@x.rsp');
  // The spellings that carry a path behind an @ or a colon.
  assert.equal(relativiseToken('-mllvm=@/work/x.rsp', '/work'), '-mllvm=@x.rsp');
  assert.equal(relativiseToken('-Wl,-mllvm:-load=/work/p.so', '/work'), '-Wl,-mllvm:-load=p.so');
  assert.match(relativiseToken('-Wl,/mllvm:-load=/opt/p.so', '/work'), /^(?!.*opt)/);
});

test('every absolute path in a token is rewritten, wherever it stands', { skip: posix }, () => {
  // O is a path outside the root. The two gates over a record see no other.
  const seen = (token) => {
    const out = relativiseToken(token, '/work/b');
    assert.deepEqual([findAbsolutePaths(out), refusedByEvidence(out)], [[], []], `${token} -> ${out}`);
    return out.replace(/<outside:[0-9a-f]{12}>/g, 'O');
  };
  for (const [token, expected] of [
    ['-DLOCALEDIR="/usr/share/locale"', '-DLOCALEDIR="O"'],
    ["-DLOCALEDIR='/usr/share/locale'", "-DLOCALEDIR='O'"],
    ['-DDIRS="/usr/share:/work/b/share"', '-DDIRS="O:share"'],
    ['-DCMD="/usr/bin/cc -I/usr/include"', '-DCMD="O -IO"'],
    ['-Wl,-rpath,/work/b/lib1:/work/b/lib2:', '-Wl,-rpath,lib1:lib2:'],
    ['-Wl,-rpath,$ORIGIN/../lib:/usr/lib/a', '-Wl,-rpath,$ORIGIN/../lib:O'],
    ['-ffile-prefix-map=/work/b=.', '-ffile-prefix-map=.=.'],
    ['-ffile-prefix-map=/work/b/src=/usr/src/p', '-ffile-prefix-map=src=O'],
    ['-I/work/b', '-I.'], ['-isystem/usr/include', '-isystemO'], ['-fplugin-arg-x-/home/u/x', '-fplugin-arg-x-O'],
    ['-DURL="file:///home/u/x"', '-DURL="file://O"'], ['-DU=file:///work/b/home', '-DU=file://./home'],
    ['-DHOME="~/x"', '-DHOME="O"'], ['-DWIN="C:\\x\\y"', '-DWIN="O"'], ['-DA=//usr/x', '-DA=O'],
    ['-DSH="#!/bin/sh"', '-DSH="#!O"'],
    // A name may hold what separates paths, and no part of it may stay behind.
    ['/srv/two words/x.c', 'O'], ["/srv/it's/x.c", 'O'], ['/work/b/my dir/a.c', 'my dir/a.c'],
    // The controls: nothing here is an absolute path, or it is no path at all.
    ...['-Iinc/sub', '-Lbuild/lib', '-oout/x.o', '-isystemvendor/include', '-DURL="https://example.org/home"', '-DSEP="/"', '-DR="a / b"',
      '-DN=1', '--sysroot=/', '${ORIGIN}/../lib', 'src/a.c'].map((x) => [x, x]),
  ]) assert.equal(seen(token), expected, token);
});

test('no rewritten token is one that a gate refuses', { skip: posix }, () => {
  // Every string of up to four of these pieces, so that no pair of rules leaves a gap.
  const pieces = ['/', 'a', ':', '"', "'", '-I', '-a', '=', ' ', '~', 'C', ',', '\\', '/home', 'file:', '}', '/w', '-Wl,'];
  const bad = [];
  const extend = (s, left) => {
    const out = relativiseToken(s, '/w');
    if (findAbsolutePaths(out).length + refusedByEvidence(out).length > 0) bad.push(`${s} -> ${out}`);
    if (left > 0) for (const p of pieces) extend(s + p, left - 1);
  };
  extend('', 4);
  assert.deepEqual(bad.slice(0, 5), []);
});

test('ordinary lines that name absolute paths have a record and exit 0', { skip }, (t) => {
  const fx = makeFixture('na-paths');
  t.after(fx.cleanup);
  for (const extra of [
    ['-Wl,-rpath,/usr/local/lib'],
    [`-Wl,-rpath,${fx.src}/lib1:${fx.src}/lib2:/opt/x/lib`],
    ['-Wl,-rpath,$ORIGIN/../lib:/usr/lib/a'],
    ['-DLOCALEDIR="/usr/share/locale"'],
    [`-DDATADIR="${fx.src}/share"`, `-ffile-prefix-map=${fx.src}=.`],
  ]) {
    const r = runDriver(['hello.c', '-O2', '-o', 'app', ...extra], { cwd: fx.src });
    assert.equal(r.status, 0, `${extra.join(' ')}: ${r.stderr}`);
    const records = evidenceRecords(fx.evidence);
    assert.equal(records.length, 1);
    assert.ok(!JSON.stringify(records[0].record).includes(fx.src), extra.join(' '));
    rmSync(fx.evidence, { recursive: true, force: true });
  }
});

test('a CMake project with shared libraries in two directories builds', {
  skip: skip ?? (['cmake', 'make'].every(whichOrNull) ? undefined : 'cmake or make is not on PATH'),
}, (t) => {
  // It links with -rpath,DIR1:DIR2, both absolute, and passes a directory as a string.
  // CMake's own probes carry no -O level, so the policy asks for none.
  const fx = makeFixture('na-cmake', { flags: undefined });
  t.after(fx.cleanup);
  const at = (...p) => join(fx.src, ...p);
  for (const [dir, name] of [['one', 'one'], ['two', 'two']]) {
    mkdirSync(at(dir));
    writeFileSync(at(dir, 'CMakeLists.txt'), `add_library(${name} SHARED ${name}.c)\n`);
    writeFileSync(at(dir, `${name}.c`), `int ${name}(void) { return 1; }\n`);
  }
  writeFileSync(at('main.c'), 'int one(void); int two(void);\nint main(void) { return one() + two() + (DATADIR[0] == \'/\') - 3; }\n');
  writeFileSync(at('CMakeLists.txt'), [
    'cmake_minimum_required(VERSION 3.16)', 'project(p C)', 'add_subdirectory(one)', 'add_subdirectory(two)', 'add_executable(app main.c)',
    'target_compile_definitions(app PRIVATE DATADIR="${CMAKE_INSTALL_PREFIX}/share/p")', 'target_link_libraries(app one two)', '',
  ].join('\n'));
  // The working directory changes from one step to the next, and the policy does not.
  const cc = at('cc');
  writeFileSync(cc, `#!/bin/sh\n'${process.execPath}' '${CC_BIN}' --policy='${at('.vgpolicy.json')}' "$@"\ns=$?\necho "$s $*" >> '${at('log')}'\nexit $s\n`);
  chmodSync(cc, 0o755);
  const run = (...args) => execFileSync('cmake', args, { cwd: fx.src, stdio: ['ignore', 'pipe', 'pipe'] });
  run('-S', '.', '-B', 'b', '-G', 'Unix Makefiles', `-DCMAKE_C_COMPILER=${cc}`, '-DCMAKE_BUILD_TYPE=Release', '-DCMAKE_C_FLAGS_RELEASE=-O2');
  rmSync(at('log'));
  run('--build', 'b');
  const log = readFileSync(at('log'), 'utf8').trim().split('\n');
  assert.match(log.join('\n'), /-rpath,\/\S+:\/\S+/);
  assert.deepEqual(log.filter((line) => !line.startsWith('0 ')), []);
  execFileSync(at('b', 'app'));
});

test('a nested response file is read from the working directory, as clang reads it', (t) => {
  const dir = scratch(t);
  mkdirSync(join(dir, 'sub'));
  writeFileSync(join(dir, 'sub', 'outer'), '@inner');
  writeFileSync(join(dir, 'inner'), '-fno-stack-protector');
  writeFileSync(join(dir, 'sub', 'inner'), '-O2');
  assert.deepEqual(expandResponseFiles(['@sub/outer'], { cwd: dir }).argv, ['-fno-stack-protector']);
});
