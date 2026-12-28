// Lines that run no pass pipeline: an assembly file, `-E`, `-M`, a precompiled
// header, `--version`. A build meets every one of them, so none may stop it, and
// none of them may carry a line that does run one across to "clean".

import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { normalise } from '../lib/cmdline.mjs';
import { isLinkCommand, nothingRuns, runsPipeline, splitSources } from '../lib/effective-jobs.mjs';
import { evaluateFallback } from '../lib/fallback.mjs';
import { evidenceRecords, liveBuildSkipReason, makeFixture, runClang, runDriver } from './helpers.mjs';

const skip = liveBuildSkipReason();
const cc1 = (name, ...actions) => ['clang', '-cc1', '-triple', 'x', ...actions, ...(name === null ? [] : ['-main-file-name', name]), name ?? 'x'];
const as = (name) => ['clang', '-cc1as', '-filetype', 'obj', '-main-file-name', name, '-o', 'x.o', name];
const LD = ['/usr/bin/ld', '-o', 'app', 'a.o'];

test('a command runs no pipeline only when every action on it ends before IR', () => {
  for (const [actions, want] of [
    [['-E'], false], [['-Eonly'], false], [['-fsyntax-only'], false], [['-emit-pch'], false], [['-analyze'], false],
    [['-emit-interface-stubs'], false], [['-E', '-dM'], false],
    [['-emit-obj'], true], [['-S'], true], [['-emit-llvm'], true], [['-emit-llvm-bc'], true],
    [['-emit-header-unit'], false], [['-emit-module'], false], [['-emit-module-interface'], false], [['-emit-pch', '-fmodule-format=obj'], true],
    // `-Xclang` puts a second action on the command, and cc1 obeys one of them.
    [['-fsyntax-only', '-emit-obj'], true], [['-emit-obj', '-fsyntax-only'], true],
    // An action this file does not know, and none at all.
    [['-emit-something-new'], true], [[], true],
  ]) assert.equal(runsPipeline(cc1('a.c', ...actions)), want, actions.join(' '));
  assert.equal(runsPipeline(as('s.s')), false);
  assert.equal(runsPipeline(LD), false);
  assert.equal(isLinkCommand(LD), true);
  for (const other of [as('s.s'), cc1('a.c', '-emit-obj'), ['/usr/bin/as', '-o', 'a.o', 'a.s'], ['/usr/bin/aarch64-linux-gnu-as', 'a.s']]) {
    assert.equal(isLinkCommand(other), false, other[0]);
  }
});

test('each source is matched to the commands the compiler reports for it', () => {
  const split = (sources, ...commands) => splitSources(sources, commands);
  assert.deepEqual(split(['d/a.c', 's.S'], cc1('a.c', '-emit-obj'), cc1('s.S', '-E'), as('s.S'), LD),
    { optimised: ['d/a.c'], notOptimised: ['s.S'], unnamed: [] });
  // -save-temps: the later commands name a.i and a.bc, and keep the main name.
  assert.deepEqual(split(['a.c'], cc1('a.c', '-E'), cc1('a.c', '-emit-llvm-bc'), cc1('a.c', '-S'), as('a.c')).optimised, ['a.c']);
  // One basename in two directories: one of them runs a pipeline, so both do.
  assert.deepEqual(split(['x/a.c', 'y/a.c'], cc1('a.c', '-emit-obj'), cc1('a.c', '-E')).optimised, ['x/a.c', 'y/a.c']);
  assert.deepEqual(split(['a.c'], cc1('a.c', '-emit-obj'), cc1('b.c', '-emit-obj')).unnamed, ['b.c']);
  assert.deepEqual(split(['a.c'], cc1(null, '-emit-obj')), { optimised: ['a.c'], notOptimised: [], unnamed: [] });
});

test('a line that prints no command is idle only when it says why', () => {
  const idle = (...argv) => nothingRuns({ argv, commands: [] });
  for (const flag of ['--version', '--help', '-dumpmachine', '-dumpversion', '-print-prog-name=ld', '--print-file-name=x', '-print-search-dirs', '-v']) {
    assert.match(idle(flag) ?? '', /compiles and links nothing/, flag);
  }
  assert.match(nothingRuns({ argv: ['-c', 'a.c', '-###'], commands: [cc1('a.c', '-emit-obj')] }), /only prints/);
  for (const flag of ['-o', '-Xlinker', '-Xarch_host', '--param']) assert.equal(nothingRuns({ argv: ['a.o', flag, '-###'], commands: [LD] }), null, flag);
  // Nothing printed and no reason on the line: the compiler did not answer.
  assert.equal(idle('-c', 'a.c'), null);
  assert.equal(idle('-v', '-c', 'a.c'), null);
  assert.equal(idle('-v', 'a.o'), null);
  assert.equal(idle(), null);
  assert.equal(nothingRuns({ argv: ['--version', '-c', 'a.c'], commands: [cc1('a.c', '-emit-obj')] }), null, 'the commands outrank the option');
});

test('the fallback leaves a line alone that has no optimised code', () => {
  const ask = (argv, noOptimiser) => evaluateFallback({
    policy: {
      policyVersion: 'policy-v0', failOn: 'high', fallback: { enabled: true, profile: '-O0' }, properties: [{ id: 'survive.secure-wipe', kind: 'must-survive' }],
    },
    normalised: normalise(argv), compilerArgv: argv, compiler: 'no-such-compiler', cwd: '.', root: '.', workDir: '.', observer: null, noOptimiser,
  });
  const idle = ask(['--version', '-c', 'a.c'], 'no command runs the optimiser');
  assert.deepEqual([idle.record.status, idle.record.reason, idle.complete, idle.findings], ['not-applicable', 'no-optimiser-runs', true, []]);
  assert.match(idle.record.claim, /no command runs the optimiser/);
  assert.equal(ask(['-c', 'a.c'], null).complete, false, 'control');
});

const FILES = {
  's.s': '.globl s\ns: ret\n.section .note.GNU-stack,"",@progbits\n',
  't.S': '#define X t\n.globl X\nX: ret\n.section .note.GNU-stack,"",@progbits\n',
  'h.h': 'int f(void);\n',
  'part.inc': 'int part(void) { return 1; }\n',
};

test('a build can use every kind of line that runs no optimiser', { skip }, (t) => {
  const fx = makeFixture('no-opt', { properties: [{ id: 'survive.secure-wipe', kind: 'must-survive' }] });
  t.after(fx.cleanup);
  for (const [name, text] of Object.entries(FILES)) writeFileSync(join(fx.src, name), text);
  for (const [line, notApplicable] of [
    ['--version', true], ['-dumpmachine', true], ['-print-prog-name=ld', true], ['-v', true],
    ['-c s.s', true], ['-c t.S', true], ['-E t.S', true], ['-E hello.c', true], ['-M hello.c', true], ['-MM hello.c', true],
    ['-fsyntax-only hello.c', true], ['-x c-header h.h -o h.pch', true], ['-c hello.c -###', true],
    ['-c hello.c s.s', false], ['hello.c s.s -o app', false], ['-x c -c part.inc -o p.o', false],
  ]) {
    rmSync(fx.evidence, { recursive: true, force: true });
    const argv = line.split(' ');
    const plain = runClang(argv, { cwd: fx.src });
    const r = runDriver(argv, { cwd: fx.src });
    assert.equal(plain.status, 0, `${line}: ${plain.stderr}`);
    assert.equal(r.status, 0, `${line}: ${r.stderr}`);
    const { record } = evidenceRecords(fx.evidence).at(-1);
    assert.equal(record.checks.pluginIntegrity.complete, true, line);
    assert.equal('pipelineNotApplicable' in record.checks.pluginIntegrity, notApplicable, line);
  }
});

test('running no optimiser does not excuse a plugin, a source from a config file, or bitcode beside assembly', { skip }, (t) => {
  const fx = makeFixture('no-opt-neg');
  t.after(fx.cleanup);
  for (const [name, text] of Object.entries(FILES)) writeFileSync(join(fx.src, name), text);
  writeFileSync(join(fx.src, 'p.so'), 'not a plugin');
  for (const line of ['--version -fpass-plugin=./p.so', '-c s.s -fplugin=./p.so', '-E hello.c -fplugin=./p.so']) {
    assert.equal(runDriver(line.split(' '), { cwd: fx.src }).status, 2, line);
  }
  writeFileSync(join(fx.src, 'more.c'), 'int more;\n');
  writeFileSync(join(fx.src, 'more.cfg'), 'more.c\n');
  const added = runDriver(['--config=./more.cfg', '-c', 'hello.c'], { cwd: fx.src });
  assert.equal(added.status, 3, added.stderr);
  assert.match(added.stderr, /does not show: more\.c/);
  assert.equal(runClang(['-flto', '-x', 'c', '-c', 'part.inc', '-o', 'bit.o'], { cwd: fx.src }).status, 0);
  // Exit 1 where this host has no linker for bitcode; never 0.
  const lto = runDriver(['s.s', 'bit.o', '-fuse-ld=lld', '-shared', '-o', 'x.so'], { cwd: fx.src });
  assert.ok(lto.status === 3 || lto.status === 1, `exit ${lto.status}: ${lto.stderr}`);
});
