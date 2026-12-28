// Every way this suite knows to make clang-18, or the linker it starts, execute
// a shared object, through the driver as a process.
//
// The plugin writes a marker file from its constructor, so "was it executed" is
// read from the file system and not from what a tool printed. Each spelling is
// run three times over the same one-step build:
//
//   plain clang                      the marker appears, or the row proves nothing
//   the driver, plugin not listed    exit 2, no marker, no output file
//   the driver, plugin listed        exit 0, marker, output file
//
// A GNU linker plugin has no list, so its third run is refused as well.
//
// The rows run a few at a time: there are more than two hundred links here.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';

import { checkPlugins } from '../plugin-integrity/integrity.mjs';
import {
  CC_BIN, CLANG, evidenceRecords, liveBuildSkipReason, makeFixture, runClang, sha256File, whichOrNull,
} from './helpers.mjs';

// clang looks for a target-prefixed linker in every PATH directory before it
// settles on `ld`. Under WSL the Windows directories are on PATH, and those
// lookups alone cost about a second per link.
process.env.PATH = (process.env.PATH ?? '').split(delimiter).filter((d) => !d.startsWith('/mnt/')).join(delimiter);

const HAVE = {
  lld: whichOrNull('ld.lld-18') ?? whichOrNull('ld.lld'),
  bfd: whichOrNull('ld.bfd'),
  gold: whichOrNull('ld.gold'),
};
const skip = liveBuildSkipReason();
const needs = (linker) => skip ?? (HAVE[linker] ? undefined : `ld.${linker} is not on PATH`);

test('nothing here was skipped, when the run says it must not be', () => {
  // A runner sets this so that a missing linker is a failure and not a green
  // tick over a suite that looked at half of the spellings.
  if (!process.env.VG_LINKER_PLUGINS_NO_SKIP) return;
  assert.equal(skip, undefined);
  for (const [name, path] of Object.entries(HAVE)) assert.ok(path, `ld.${name} is not on PATH`);
});

// Loadable by all four mechanisms: a pass plugin (the struct is what
// llvm/Passes/PassPlugin.h declares for clang 18), a -load library, a clang
// plugin that registers no action, and a GNU linker plugin that claims nothing.
const PLUGIN_C = `#include <stdio.h>
#include <stdlib.h>
__attribute__((constructor)) static void ran(void) {
  const char *m = getenv("VG_TEST_MARKER");
  FILE *f = m ? fopen(m, "a") : 0;
  if (f) { fputs("ran\\n", f); fclose(f); }
}
static void registers_nothing(void *builder) { (void)builder; }
struct info { unsigned api; const char *name; const char *version; void (*callback)(void *); };
struct info llvmGetPassPluginInfo(void) {
  struct info i = { 1, "marker", "0", registers_nothing };
  return i;
}
int onload(void *table) { (void)table; return 0; }
`;

function setup(t, label, overrides = {}) {
  const fx = makeFixture(label);
  t.after(fx.cleanup);
  const dir = fx.src;
  writeFileSync(join(dir, 'a.c'), 'int main(void) { return 0; }\n');
  writeFileSync(join(dir, 'plugin.c'), PLUGIN_C);
  mkdirSync(join(dir, 'plug'));
  // Relative, with a directory in it: the loader opens it from the working
  // directory, and the driver can write the line into its record.
  const plugin = 'plug/libMarker.so';
  const built = runClang(['-shared', '-fPIC', '-O1', 'plugin.c', '-o', plugin], { cwd: dir });
  assert.equal(built.status, 0, built.stderr);

  const entry = { name: 'libMarker.so', sha256: sha256File(join(dir, plugin)) };
  const base = {
    policyVersion: 'policy-v0',
    failOn: 'high',
    verification: { failOnIncomplete: true },
    flags: { required: [], forbidden: [], optLevels: ['-O2'] },
    evidence: { out: '../evidence', sourceDateEpoch: 1700000000 },
    ...overrides,
  };
  const policy = (name, pass, frontend) => writeFileSync(join(dir, name), JSON.stringify({
    ...base,
    toolchain: { pin: 'toolchain.pin.json', requireDigestMatch: true, allowedPassPlugins: pass, allowedFrontendPlugins: frontend },
  }));
  policy('none.json', [], []);
  policy('listed.json', [entry], [entry]);

  const marker = join(dir, 'MARK');
  // For MinGW, clang puts .exe behind the name the line gives.
  const outputs = [join(dir, 'app'), join(dir, 'app.exe')];
  const once = (file, argv, env) => new Promise((done) => {
    for (const f of [marker, ...outputs]) rmSync(f, { force: true });
    execFile(file, argv, { cwd: dir, env: { ...process.env, VG_TEST_MARKER: marker, ...env } }, (err, stdout, stderr) => done({
      status: err ? err.code : 0, stderr, ran: existsSync(marker), built: outputs.some(existsSync),
    }));
  });
  return {
    dir, evidence: fx.evidence, plugin,
    clang: (argv, env = {}) => once(CLANG, argv, env),
    driver: (policyName, argv, env = {}) => once(process.execPath, [CC_BIN, `--policy=${policyName}`, ...argv], env),
  };
}

const LLD = ['-flto', '-fuse-ld=lld'];
// The Windows targets: lld-link, and ld.lld, which hands a MinGW line over to it.
const MSVC = ['--target=x86_64-pc-windows-msvc', '-flto', '-fuse-ld=lld', '-nostdlib', '-Wl,-entry:start', '-Wl,-subsystem:console'];
const MINGW = ['--target=x86_64-w64-mingw32', '-flto', '-fuse-ld=lld', '-nostdlib', '-Wl,-e,start'];
const WASM = ['--target=wasm32', '-flto', '-nostdlib', '-Wl,--no-entry,--export=start'];
// Not `main`, which for MinGW calls a function of its runtime library.
const START_C = { 'a.c': 'int start(void) { return 0; }\n' };
const utf16 = (text) => Buffer.from(`\ufeff${text}`, 'utf16le');

// [name, linker needed, (plugin) => {argv, env, files, listed}, slot]
// `listed` is the exit code of the third run where it is not 0.
const LOADS = [
  ...[
    (p) => [`-Wl,--load-pass-plugin=${p}`],
    (p) => [`-Wl,--load-pass-plugin,${p}`],
    (p) => ['-Xlinker', `--load-pass-plugin=${p}`],
    (p) => ['-Xlinker', '--load-pass-plugin', '-Xlinker', p],
    (p) => [`-Wl,-mllvm,-load=${p}`],
    (p) => [`-Wl,-mllvm=-load=${p}`],
    (p) => [`-Wl,-mllvm,--load=${p}`],
    (p) => [`-Wl,--mllvm,-load=${p}`],
    (p) => [`-Wl,-plugin-opt=-load=${p}`],
    (p) => [`-Wl,--plugin-opt=-load=${p}`],
    (p) => [`-Wl,-plugin-opt,-load=${p}`],
  ].map((f) => [f('P').join(' '), 'lld', (p) => ({ argv: [...LLD, ...f(p)] }), 'pass']),
  ['-Wl,@file', 'lld', (p) => ({ argv: [...LLD, '-Wl,@l.rsp'], files: { 'l.rsp': `--load-pass-plugin=${p}\n` } }), 'pass'],
  ['-Wl,@file naming a second @file', 'lld', (p) => ({
    argv: [...LLD, '-Wl,@l.rsp'], files: { 'l.rsp': '@m.rsp\n', 'm.rsp': `-mllvm '-load=${p}'\n` },
  }), 'pass'],
  ['@file', 'lld', (p) => ({ argv: [...LLD, '@d.rsp'], files: { 'd.rsp': `-Wl,--load-pass-plugin=${p}\n` } }), 'pass'],
  ['--config=FILE with a linker flag', 'lld', (p) => ({
    argv: [...LLD, '--config=./c.cfg'], files: { 'c.cfg': `-Wl,--load-pass-plugin=${p}\n` },
  }), 'pass'],
  ['--config=FILE with -fpass-plugin=', 'bfd', (p) => ({
    argv: ['--config=./c.cfg'], files: { 'c.cfg': `-fpass-plugin=${p}\n` },
  }), 'pass'],
  ['--config-user-dir=DIR with a default config file', 'bfd', (p) => ({
    argv: ['--config-user-dir=.'], files: { 'clang.cfg': `-fpass-plugin=${p}\n` },
  }), 'pass'],
  ['CCC_OVERRIDE_OPTIONS', 'lld', (p) => ({ argv: LLD, env: { CCC_OVERRIDE_OPTIONS: `+-Wl,--load-pass-plugin=${p}` } }), 'pass'],
  ['CCC_OVERRIDE_OPTIONS, silenced with #', 'bfd', (p) => ({
    argv: [], env: { CCC_OVERRIDE_OPTIONS: `#+-fpass-plugin=${p}` },
  }), 'pass'],
  ['CCC_OVERRIDE_OPTIONS, back to front', 'bfd', (p) => ({
    argv: [], env: { CCC_OVERRIDE_OPTIONS: `^${p} ^-Xclang ^-load ^-Xclang` },
  }), 'frontend'],
  // A rewrite is replayed by clang and by nothing here, so the load is found in
  // the effective command and the check stays incomplete.
  ['CCC_OVERRIDE_OPTIONS, by rewriting an argument', 'bfd', (p) => ({
    argv: ['-DREWRITE_ME'], env: { CCC_OVERRIDE_OPTIONS: `s/-DREWRITE_ME/-fpass-plugin=${p}/` }, listed: 3,
  }), 'pass'],
  // Edits that take -### away, from the reading that has to run nothing.
  ...['x-###', 'X-###', 's/-###/-O1/', '# x-###'].map((edit) => [
    `-fpass-plugin=, with CCC_OVERRIDE_OPTIONS='${edit}'`, 'bfd', (p) => ({
      argv: [`-fpass-plugin=${p}`], env: { CCC_OVERRIDE_OPTIONS: edit }, listed: 3,
    }), 'pass']),
  // A value to one reader and an option to another. Each linker takes the token
  // after -soname, whatever it is.
  ['-Wl,-soname,-mllvm,--load-pass-plugin=P', 'lld', (p) => ({ argv: [...LLD, `-Wl,-soname,-mllvm,--load-pass-plugin=${p}`] }), 'pass'],
  ['-Wl,-soname,-mllvm,-mllvm,-load=P', 'lld', (p) => ({ argv: [...LLD, `-Wl,-soname,-mllvm,-mllvm,-load=${p}`] }), 'pass'],
  ...['bfd', 'gold'].map((ld) => [`-Wl,-soname,-plugin-opt,-plugin=P (${ld})`, ld, (p) => ({
    argv: [`-fuse-ld=${ld}`, `-Wl,-soname,-plugin-opt,-plugin=${p}`],
  }), 'linker']),
  ['-Xclang -main-file-name -Xclang -mllvm -Xclang -load -Xclang P', 'bfd', (p) => ({
    argv: ['-main-file-name', '-mllvm', '-load', p].flatMap((x) => ['-Xclang', x]),
  }), 'frontend'],
  // @file, wherever a tool reads one.
  ['-Wl,@file with an empty token', 'lld', (p) => ({ argv: [...LLD, '-Wl,@l.rsp'], files: { 'l.rsp': `-mllvm "" -load=${p}\n` } }), 'pass'],
  ['-Wl,@file in UTF-16', 'lld', (p) => ({ argv: [...LLD, '-Wl,@l.rsp'], files: { 'l.rsp': utf16(`--load-pass-plugin=${p}`) } }), 'pass'],
  ['@file in UTF-16', 'bfd', (p) => ({ argv: ['@d.rsp'], files: { 'd.rsp': utf16(`-fpass-plugin=${p}`) } }), 'pass'],
  ['-Wl,-mllvm=@file', 'lld', (p) => ({ argv: [...LLD, '-Wl,-mllvm=@l.rsp'], files: { 'l.rsp': `-load=${p}\n` } }), 'pass'],
  ['-Wl,-mllvm=@file with -load P', 'lld', (p) => ({ argv: [...LLD, '-Wl,-mllvm=@l.rsp'], files: { 'l.rsp': `-load ${p}\n` } }), 'pass'],
  ['-Wl,-plugin-opt,@file', 'lld', (p) => ({ argv: [...LLD, '-Wl,-plugin-opt,@l.rsp'], files: { 'l.rsp': `-load=${p}\n` } }), 'pass'],
  // Which of the two quotings the file is read with is not replayed.
  ['-Wl,--rsp-quoting=windows,@file', 'lld', (p) => ({
    argv: [...LLD, '-Wl,--rsp-quoting=windows,@l.rsp'], files: { 'l.rsp': `--load-pass-plugin=${p}\n` }, listed: 3,
  }), 'pass'],
  ['-Wp,@file', 'bfd', (p) => ({ argv: ['-Wp,@c.rsp'], files: { 'c.rsp': `-load ${p}\n` } }), 'frontend'],
  ['-mllvm=@file', 'bfd', (p) => ({ argv: ['-mllvm=@c.rsp'], files: { 'c.rsp': `-inline-threshold=100 -load ${p}\n` } }), 'frontend'],
  ['--config=FILE with -mllvm=@file', 'bfd', (p) => ({
    argv: ['--config=./c.cfg'], files: { 'c.cfg': '-mllvm=@c.rsp\n', 'c.rsp': `-inline-threshold=100 -load ${p}\n` },
  }), 'frontend'],
  ['-Xclang=-load -Xclang=P', 'bfd', (p) => ({ argv: ['-Xclang=-load', `-Xclang=${p}`] }), 'frontend'],
  ['-Xpreprocessor -load -Xpreprocessor P', 'bfd', (p) => ({ argv: ['-Xpreprocessor', '-load', '-Xpreprocessor', p] }), 'frontend'],
  // lld-link, by itself and behind ld.lld.
  ...['-mllvm:', '/mllvm:', '-MLLVM:', '-?mllvm:'].map((o) => [`-Wl,${o}-load=P (lld-link)`, 'lld', (p) => ({ argv: [...MSVC, `-Wl,${o}-load=${p}`], files: START_C }), 'pass']),
  ['-Wl,@file (lld-link)', 'lld', (p) => ({ argv: [...MSVC, '-Wl,@l.rsp'], files: { ...START_C, 'l.rsp': `-mllvm:-load=${p}\n` }, listed: 3 }), 'pass'],
  ['-Wl,-mllvm,-load=P (MinGW)', 'lld', (p) => ({ argv: [...MINGW, `-Wl,-mllvm,-load=${p}`], files: START_C }), 'pass'],
  ['-Wl,-Xlink=-mllvm:-load=P (MinGW)', 'lld', (p) => ({ argv: [...MINGW, `-Wl,-Xlink=-mllvm:-load=${p}`], files: START_C }), 'pass'],
  ['-Wl,-Xlink=@file (MinGW)', 'lld', (p) => ({ argv: [...MINGW, '-Wl,-Xlink=@l.rsp'], files: { ...START_C, 'l.rsp': `-mllvm:-load=${p}\n` }, listed: 3 }), 'pass'],
  // The values of every -mllvm are one command line, in all of lld but its ELF and Mach-O halves.
  ...[
    (p) => [`-Wl,-mllvm,-load,-mllvm,${p}`],
    (p) => [`-Wl,-mllvm=-load,-mllvm=${p}`],
    (p) => ['-Wl,-mllvm,-load', '-Wl,-O2', `-Wl,-mllvm,${p}`],
    (p) => [`-Wl,-mllvm=@l.rsp,-mllvm=${p}`],
  ].map((f) => [`${f('P').join(' ')} (wasm)`, 'lld', (p) => ({ argv: [...WASM, ...f(p)], files: { ...START_C, 'l.rsp': '-load\n' } }), 'pass']),
  ['-Wl,-mllvm:-load,-mllvm:P (lld-link)', 'lld', (p) => ({ argv: [...MSVC, `-Wl,-mllvm:-load,-mllvm:${p}`], files: START_C }), 'pass'],
  ['-Wl,-mllvm,-load,-mllvm,P (MinGW)', 'lld', (p) => ({ argv: [...MINGW, `-Wl,-mllvm,-load,-mllvm,${p}`], files: START_C }), 'pass'],
  ['--ld-path=', 'lld', (p) => ({ argv: ['-flto', `--ld-path=${HAVE.lld}`, `-Wl,--load-pass-plugin=${p}`] }), 'pass'],
  ['-flto=thin', 'lld', (p) => ({ argv: ['-flto=thin', '-fuse-ld=lld', `-Wl,--load-pass-plugin=${p}`] }), 'pass'],
  ['-fpass-plugin=', 'bfd', (p) => ({ argv: [`-fpass-plugin=${p}`] }), 'pass'],
  ['-fplugin=', 'bfd', (p) => ({ argv: [`-fplugin=${p}`] }), 'frontend'],
  ...['bfd', 'gold'].flatMap((ld) => [
    (p) => [`-Wl,-plugin,${p}`],
    (p) => [`-Wl,--plugin,${p}`],
    (p) => [`-Wl,-plugin=${p}`],
    (p) => ['-Wl,-plugin', p],
  ].map((f) => [`${f('P').join(' ')} (${ld})`, ld, (p) => ({ argv: [`-fuse-ld=${ld}`, ...f(p)] }), 'linker'])),
  ['-Wl,-plugin,P (the default linker)', 'bfd', (p) => ({ argv: [`-Wl,-plugin,${p}`] }), 'linker'],
  // gold takes a long option behind any number of dashes, and options from a script.
  ...[
    (p) => [`-Wl,---plugin=${p}`],
    (p) => [`-Wl,---plugin,${p}`],
  ].map((f) => [`${f('P').join(' ')} (gold)`, 'gold', (p) => ({ argv: ['-fuse-ld=gold', ...f(p)] }), 'linker']),
  ...[
    ['OPTION', (p) => ({ 'o.ld': `OPTION("--plugin=${p}")\n` })],
    ['OPTION behind a comment', (p) => ({ 'o.ld': `/* " */ OPTION /* ( */ ( "---plugin=${p}" )\n` })],
    ['OPTION of an included script', (p) => ({ 'o.ld': 'INCLUDE i.ld\n', 'i.ld': `OPTION("--plugin=${p}")\n` })],
    ['OPTION that names a second script', (p) => ({ 'o.ld': 'OPTION("--script=i.ld")\n', 'i.ld': `OPTION("--plugin=${p}")\n` })],
  ].map(([name, files]) => [`-T script with an ${name} (gold)`, 'gold', (p) => ({ argv: ['-fuse-ld=gold', '-T', 'o.ld'], files: files(p) }), 'linker']),
  // gcc links for this target, and clang hands it the driver's spellings. Only the
  // printed command shows what a config file adds to them.
  ...(process.arch === 'x64' && whichOrNull('gcc') ? [(p) => `-Wl,-plugin,${p}\n`, (p) => `-Xlinker -plugin -Xlinker ${p}\n`] : []).map((f) => [
    `--config=FILE with ${f('P').trim()} (gcc)`, 'bfd', (p) => ({ argv: ['--target=x86_64-elf', '-nostdlib', '--config=./c.cfg'], files: { 'c.cfg': f(p) } }), 'linker']),
];

test('every spelling that loads a plugin is refused before it runs, or authorised by digest', { concurrency: 4 }, async (t) => {
  await Promise.all(LOADS.map(([name, linker, make, slot]) => t.test(`load by ${name}`, { skip: needs(linker) }, async (t) => {
    const s = setup(t, 'plg-load');
    const { argv: extra, env = {}, files = {}, listed: listedStatus = 0 } = make(s.plugin);
    for (const [f, text] of Object.entries(files)) writeFileSync(join(s.dir, f), text);
    const argv = ['-O2', 'a.c', '-o', 'app', ...extra];
    const read = (r) => ({ status: r.status, ran: r.ran, built: r.built });
    const REFUSED = { status: 2, ran: false, built: false };

    const plain = await s.clang(argv, env);
    assert.equal(plain.ran, true, `plain clang did not execute the plugin, so this row proves nothing: ${plain.stderr}`);

    const refused = await s.driver('none.json', argv, env);
    assert.deepEqual(read(refused), REFUSED, refused.stderr);
    const { record } = evidenceRecords(s.evidence)[0];
    const loads = record.findings.filter((f) => f.id.startsWith('VG-PLG-00') && f.id !== 'VG-PLG-004');
    assert.deepEqual(loads.map((f) => f.id), ['VG-PLG-002'], 'one load, one finding');
    assert.match(loads[0].detail, /libMarker\.so/);

    const listed = await s.driver('listed.json', argv, env);
    assert.deepEqual(read(listed), slot === 'linker' ? REFUSED : { status: listedStatus, ran: true, built: true }, listed.stderr);
  })));
});

test('a listed name with other bytes is refused before it runs', { skip: needs('lld') }, async (t) => {
  const s = setup(t, 'plg-swap');
  const r = runClang(['-shared', '-fPIC', '-O1', '-DOTHER', '-g', 'plugin.c', '-o', s.plugin], { cwd: s.dir });
  assert.equal(r.status, 0, r.stderr);
  const got = await s.driver('listed.json', ['-O2', 'a.c', '-o', 'app', ...LLD, `-Wl,--load-pass-plugin=${s.plugin}`]);
  assert.deepEqual([got.status, got.ran, got.built], [2, false, false], got.stderr);
  assert.deepEqual(evidenceRecords(s.evidence)[0].record.findings.map((f) => f.id), ['VG-PLG-003']);
});

test('requested and not executed is still refused', { skip: needs('lld') }, async (t) => {
  // lld runs no pass plugin when no input is bitcode, and ignores -plugin. The
  // request is on the line, and one flag decides whether it is answered.
  const s = setup(t, 'plg-quiet');
  assert.equal(runClang(['-O2', '-c', 'a.c', '-o', 'a.o'], { cwd: s.dir }).status, 0);
  for (const flag of [`-Wl,--load-pass-plugin=${s.plugin}`, `-Wl,-plugin,${s.plugin}`]) {
    const argv = ['-fuse-ld=lld', 'a.o', '-o', 'app', flag];
    assert.equal((await s.clang(argv)).ran, false, flag);
    assert.equal((await s.driver('none.json', argv)).status, 2, flag);
  }
});

test('a spelling the tools reject is their error, not a finding', { skip: needs('lld') }, async (t) => {
  const s = setup(t, 'plg-reject');
  for (const extra of [
    [...LLD, `-Wl,-load-pass-plugin=${s.plugin}`],
    ['-mllvm', `-load=${s.plugin}`],
  ]) {
    const argv = ['-O2', 'a.c', '-o', 'app', ...extra];
    const plain = await s.clang(argv);
    assert.deepEqual([plain.status !== 0, plain.ran], [true, false], extra.join(' '));
    const got = await s.driver('none.json', argv);
    assert.deepEqual([got.status, got.ran, got.built], [1, false, false], `${extra.join(' ')}: ${got.stderr}`);
  }
});

test('a plugin the printed command does not show is not silence', { skip: needs('lld') }, async (t) => {
  // gcc links for this target and reads the specs; the offload wrapper starts a
  // linker for the device. The plugin runs in both, and only the program that
  // starts it knows of it beforehand.
  const s = setup(t, 'plg-unseen');
  writeFileSync(join(s.dir, 'l.specs'), `*link:\n+ -plugin ${s.plugin}\n\n`);
  writeFileSync(join(s.dir, 'k.hip'), '__attribute__((device)) int q = 1; int main() { return 0; }\n');
  writeFileSync(join(s.dir, 'o.cfg'), `-Xoffload-linker-amdgcn-amd-amdhsa -Wl,-mllvm,-load=${s.plugin}\n`);
  const HIP = ['-x', 'hip', 'k.hip', '--offload-arch=gfx900', '--offload-new-driver', '-fgpu-rdc', '-nogpulib', '-nogpuinc', '-no-hip-rt',
    '-Wl,--unresolved-symbols=ignore-all'];
  const lines = [['clang-linker-wrapper', [...HIP, '--config=./o.cfg']]];
  // The gcc of another machine takes neither this target's flags nor this plugin.
  // `-c` is the value of the option in front of it, and the line links.
  if (process.arch === 'x64' && whichOrNull('gcc')) {
    for (const c of [[], ['--param', '-c'], ['-dumpdir', '-c']]) lines.push(['gcc', ['--target=x86_64-elf', 'a.c', '-nostdlib', '-specs=l.specs', ...c]]);
  }
  for (const [program, line] of lines) {
    const argv = ['-O2', ...line, '-o', 'app'];
    const plain = await s.clang(argv);
    assert.equal(plain.ran, true, `${program}: ${plain.stderr}`);
    const got = await s.driver('none.json', argv);
    assert.equal(got.status, 3, got.stderr);
    assert.match(got.stderr, new RegExp(`${program}\\S* is not a linker known here`));
  }
  // Without -fgpu-rdc the device is linked by an lld that is printed, in front of the wrapper.
  const both = await s.driver('none.json', ['-O2', ...HIP.filter((x) => x !== '-fgpu-rdc'), '-o', 'app']);
  assert.equal(both.status, 3, both.stderr);
  assert.match(both.stderr, /clang-linker-wrapper\S* is not a linker known here/);
});

test('a response file that is no plain text is not matched against a decoy', { skip: needs('lld') }, async (t) => {
  // lld takes the bytes of the file for the path. Read as text, each of the two
  // names another file, and the policy lists that one.
  const s = setup(t, 'plg-decoy');
  mkdirSync(join(s.dir, 'd'));
  assert.equal(runClang(['-shared', '-fPIC', 'a.c', '-o', 'd/libMarker.so'], { cwd: s.dir }).status, 0);
  const policy = JSON.parse(readFileSync(join(s.dir, 'listed.json'), 'utf8'));
  policy.toolchain.allowedPassPlugins[0].sha256 = sha256File(join(s.dir, 'd/libMarker.so'));
  writeFileSync(join(s.dir, 'decoy.json'), JSON.stringify(policy));
  const byte = (text, b) => Buffer.from(Buffer.from(text).map((c) => (c === 0x3f ? b : c)));
  const rows = [['a form feed', byte('d/libMarker.so?x', 0x0c)], ['a byte that is no UTF-8', byte('d?/libMarker.so', 0xff)]];
  mkdirSync(byte(`${s.dir}/d?`, 0xff)); mkdirSync(join(s.dir, 'd\ufffd'));
  copyFileSync(join(s.dir, 'd/libMarker.so'), join(s.dir, 'd\ufffd', 'libMarker.so'));
  for (const [name, path] of rows) {
    copyFileSync(join(s.dir, s.plugin), Buffer.concat([Buffer.from(`${s.dir}/`), path]));
    writeFileSync(join(s.dir, 'l.rsp'), Buffer.concat([Buffer.from('--load-pass-plugin='), path]));
    const argv = ['-O2', 'a.c', '-o', 'app', ...LLD, '-Wl,@l.rsp'];
    assert.equal((await s.clang(argv)).ran, true, name);
    const got = await s.driver('decoy.json', argv);
    assert.equal(got.status, 3, `${name}: ${got.stderr}`);
    assert.match(got.stderr, /@l\.rsp could not be read/, name);
  }
});

test('a line clang rejects is not repaired into one that runs the plugin', { skip }, async (t) => {
  // clang prints no command for a `-o` with no value. The shadow compile drops
  // `-o`, and the config file still names the plugin.
  const s = setup(t, 'plg-dangling');
  writeFileSync(join(s.dir, 'c.cfg'), `-fpass-plugin=${s.plugin}\n`);
  assert.equal((await s.clang(['--config=./c.cfg', '-O2', '-c', 'a.c', '-o', 'a.o'])).ran, true, 'control');
  const argv = ['--config=./c.cfg', '-O2', '-c', 'a.c', '-o'];
  assert.equal((await s.clang(argv)).ran, false);
  const got = await s.driver('none.json', argv);
  assert.deepEqual([got.status, got.ran], [1, false], got.stderr);
});

test('a plugin named in the environment of a Windows linker makes the check incomplete', { skip: needs('lld') }, async (t) => {
  // Nothing on the line and nothing in -### shows it, so it is not found. It is
  // not called clean either.
  const s = setup(t, 'plg-link-env');
  writeFileSync(join(s.dir, 'a.c'), 'int start(void) { return 0; }\n');
  for (const base of [MSVC, MINGW]) {
    const argv = ['-O2', 'a.c', '-o', 'app', ...base];
    for (const name of ['LINK', '_LINK_']) {
      const env = { [name]: `-mllvm:-load=${s.plugin}` };
      assert.equal((await s.clang(argv, env)).ran, true, name);
      const got = await s.driver('none.json', argv, env);
      assert.equal(got.status, 3, got.stderr);
      assert.match(got.stderr, /LINK, _LINK_/);
    }
    assert.equal((await s.driver('none.json', argv)).status, 0, 'control');
  }
});

test('an empty plugin path loads nothing and is refused by that name', { skip: needs('bfd') }, async (t) => {
  const s = setup(t, 'plg-empty');
  const argv = ['-O2', 'a.c', '-o', 'app', '-fplugin='];
  assert.equal((await s.clang(argv)).status, 0);
  const got = await s.driver('none.json', argv);
  assert.equal(got.status, 2);
  const [f] = evidenceRecords(s.evidence)[0].record.findings;
  assert.equal(f.id, 'VG-PLG-001');
  assert.match(f.detail, /empty path/);
});

test('a missing linker response file is not silence', { skip: needs('lld') }, async (t) => {
  const s = setup(t, 'plg-missing');
  const got = await s.driver('none.json', ['-O2', 'a.c', '-o', 'app', '-Wl,@gone.rsp']);
  assert.notEqual(got.status, 0);
  assert.equal(evidenceRecords(s.evidence)[0].record.checks.pluginIntegrity.complete, false);
});

test('the plugin named by a bare word is the loader\'s choice, so it is refused', { skip: needs('bfd') }, async (t) => {
  const s = setup(t, 'plg-bare');
  mkdirSync(join(s.dir, 'elsewhere'));
  copyFileSync(join(s.dir, s.plugin), join(s.dir, 'elsewhere', 'libMarker.so'));
  // The working directory holds a decoy the policy would authorise.
  copyFileSync(join(s.dir, s.plugin), join(s.dir, 'libMarker.so'));
  const env = { LD_LIBRARY_PATH: join(s.dir, 'elsewhere') };
  const argv = ['-O2', 'a.c', '-o', 'app', '-fpass-plugin=libMarker.so'];
  assert.equal((await s.clang(argv, env)).ran, true);
  const got = await s.driver('listed.json', argv, env);
  assert.deepEqual([got.status, got.ran, got.built], [2, false, false], got.stderr);
});

test('a path the loader rewrites is the loader\'s choice as well', { skip: needs('bfd') }, async (t) => {
  // It puts lib/<arch> or lib64 for $LIB. The file under the name as written is a
  // decoy with other bytes, and the policy lists those.
  const s = setup(t, 'plg-dollar');
  for (const d of ['$LIB', 'lib64', 'lib', `lib/${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-linux-gnu`]) {
    mkdirSync(join(s.dir, d), { recursive: true });
    copyFileSync(join(s.dir, s.plugin), join(s.dir, d, 'libMarker.so'));
  }
  assert.equal(runClang(['-shared', '-fPIC', 'a.c', '-o', '$LIB/libMarker.so'], { cwd: s.dir }).status, 0);
  const policy = JSON.parse(readFileSync(join(s.dir, 'listed.json'), 'utf8'));
  policy.toolchain.allowedPassPlugins[0].sha256 = sha256File(join(s.dir, '$LIB', 'libMarker.so'));
  writeFileSync(join(s.dir, 'decoy.json'), JSON.stringify(policy));
  const argv = ['-O2', 'a.c', '-o', 'app', '-fpass-plugin=./$LIB/libMarker.so'];
  assert.equal((await s.clang(argv)).ran, true);
  const got = await s.driver('decoy.json', argv);
  assert.deepEqual([got.status, got.ran, got.built], [2, false, false], got.stderr);
});

for (const ld of ['bfd', 'gold']) {
  test(`-flto with ${ld} loads clang's own LLVMgold.so, and that is no finding`, { skip: needs(ld) }, async (t) => {
    const s = setup(t, 'plg-own');
    const argv = ['-O2', '-flto', `-fuse-ld=${ld}`, 'a.c', '-o', 'app'];
    const plain = await s.clang(argv);
    if (plain.status !== 0) { t.diagnostic(`plain clang cannot do this here: ${plain.stderr.split('\n')[0]}`); return; }
    const got = await s.driver('none.json', argv);
    assert.deepEqual([got.status, got.built], [0, true], got.stderr);
  });
}

test('-### itself executes no plugin', { skip: needs('lld') }, async (t) => {
  // The effective reading runs before the decision, so this is what the whole
  // check rests on.
  const s = setup(t, 'plg-hash');
  const p = s.plugin;
  const r = await s.clang(['-###', '-O2', 'a.c', '-o', 'app', ...LLD, `-fpass-plugin=${p}`, `-fplugin=${p}`,
    '-Xclang', '-load', '-Xclang', p, `-Wl,--load-pass-plugin=${p}`, `-Wl,-mllvm,-load=${p}`, `-Wl,-plugin,${p}`]);
  assert.deepEqual([r.status, r.ran, r.built], [0, false, false], r.stderr);
  assert.match(r.stderr, /"--load-pass-plugin=/);
});

test('no edit of the environment turns that reading into a build', { skip }, async (t) => {
  const s = setup(t, 'plg-dry');
  const marker = join(s.dir, 'MARK');
  const argv = ['-O2', 'a.c', '-o', 'app', `-fpass-plugin=${s.plugin}`];
  const before = process.cwd();
  process.chdir(s.dir);
  t.after(() => process.chdir(before));
  // The controls: a plain -### is a build under the first edit, and one put back
  // at the end is the value of the option before it.
  assert.equal((await s.clang(['-###', ...argv], { CCC_OVERRIDE_OPTIONS: 'x-###' })).ran, true);
  assert.equal((await s.clang(['-###', ...argv], { CCC_OVERRIDE_OPTIONS: 'x-### +-o +-###' })).ran, true);
  rmSync(marker); rmSync('app', { force: true }); rmSync('-###', { force: true });
  for (const edit of ['', 'x-###', 'X-###', 'x-### +-o', 'x-### +-MF', 'x-### +-Xclang', 'x-### +--', 's/-###/-O1/', '# x-### s/^-O2/-###/', 'O0 x-###']) {
    const r = await checkPlugins({
      policy: { failOn: 'high' }, argv: [CLANG, ...argv], env: { ...process.env, VG_TEST_MARKER: marker, CCC_OVERRIDE_OPTIONS: edit },
    });
    assert.deepEqual([existsSync(marker), existsSync('app')], [false, false], edit);
    assert.deepEqual(r.findings.map((f) => f.id), ['VG-PLG-002'], edit);
    // Only where the edit leaves a line clang accepts.
    if (!edit.includes('+')) assert.equal(r.effective.available, true, `${edit}: ${r.effective.reason}`);
  }
});
