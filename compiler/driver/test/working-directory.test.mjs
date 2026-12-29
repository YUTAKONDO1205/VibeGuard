// `-working-directory`, and every name that starts from it.
//
// With it on the line, `./libX.so`, `a.c` and `app` are not the files of those names
// where the driver was started. A plugin was approved by the digest of one file and
// loaded from another, and a source was compared with scope.files under a path it does
// not have. So each question is asked twice here, over two copies of the same file: one
// where the driver starts and one where the compiler goes.
//
// Every live row runs plain clang first. What it loads or writes is the fact, and the
// driver is held against that and not against a reading of the manual.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, relative, resolve } from 'node:path';

import { checkPlugins } from '../plugin-integrity/integrity.mjs';
import { directoryOf, mayMove, movesSomething, readDirectories } from '../lib/working-directory.mjs';
import {
  CC_BIN, CLANG, GUARD_C, OBSERVER_FIXTURE, evidenceRecords, liveBuildSkipReason, makeFixture, runClang, runDriver, sha256File, whichOrNull,
} from './helpers.mjs';

// The Windows directories WSL puts on PATH cost about a second per link.
process.env.PATH = (process.env.PATH ?? '').split(delimiter).filter((d) => !d.startsWith('/mnt/')).join(delimiter);
const skip = liveBuildSkipReason();
const skipLld = skip ?? (whichOrNull('ld.lld-18') ?? whichOrNull('ld.lld') ? undefined : 'ld.lld is not on PATH');

// ── What the compiler printed ───────────────────────────────────────────────

const cc1 = (...tokens) => ['/usr/bin/clang', '-cc1', '-resource-dir', '/usr/lib/clang/18', ...tokens];

test('the directories are read from what the compiler printed', (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'vg-wd-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'd', 'd'), { recursive: true });
  mkdirSync(join(cwd, 'd', 'e'));
  const at = (...parts) => join(cwd, ...parts);
  const notes = (...parts) => `-coverage-notes-file=${join(cwd, ...parts, 'vg-1.gcno')}`;
  const read = (...tokens) => {
    const r = readDirectories({ commands: [cc1(...tokens)], output: 'vg-1', cwd });
    return r && [r.dir, r.files];
  };

  assert.deepEqual(read(), [cwd, cwd], 'no option, and no notes file needed to know it');
  assert.deepEqual(read('-working-directory', at('d'), notes('d')), [at('d'), at('d')]);
  assert.deepEqual(read('-working-directory', 'd', notes('d')), [at('d'), at('d', 'd')], 'a relative one counts again for -cc1');
  assert.deepEqual(read('-working-directory', 'd', notes('d'), '-working-directory=e'), [at('d'), at('d', 'e')], '-Xclang comes last');
  assert.deepEqual(read(notes(), '-working-directory=d'), [cwd, at('d')], '-Xclang alone moves no process');
  assert.deepEqual(read('-working-directory', at('d'), notes()), [cwd, at('d')], 'printed, and the process did not move');
  assert.deepEqual(read('-working-directory', at('d'), '-coverage-notes-file', at('d', 'vg-1.gcno')), [at('d'), at('d')], 'clang 17 prints two words');
  assert.deepEqual(read('-working-directory', cwd, notes()), [cwd, cwd]);

  // The value of another option is no option.
  assert.deepEqual(read('-I', '-working-directory=d', notes()), [cwd, cwd]);
  assert.deepEqual(read('-main-file-name', '-working-directory', notes()), [cwd, cwd]);

  // -cc1 expands an `@file` itself, from the directory the process works in.
  writeFileSync(at('w.rsp'), '-working-directory=d\n');
  writeFileSync(at('d', 'w.rsp'), '-working-directory=e\n');
  assert.deepEqual(read(notes(), '@w.rsp'), [cwd, at('d')]);
  assert.deepEqual(read('-working-directory', 'd', notes('d'), '@w.rsp'), [at('d'), at('d', 'e')]);

  // It did not say.
  assert.equal(read('-working-directory', at('d')), null);
  assert.equal(read('@w.rsp'), null);
  assert.deepEqual(read('-working-directory', at('d'), `-coverage-notes-file=${at('d', 'vg-1-null.gcno')}`), [at('d'), at('d')], 'the -dumpdir of the question');
  assert.equal(read('-working-directory', at('d'), `-coverage-notes-file=${at('d', 'null.gcno')}`), null, 'a -dumpdir put this name there');
  assert.equal(readDirectories({ commands: [['/usr/bin/ld', '-o', 'app']], output: 'vg-1', cwd }), null);
});

test('one directory under two names is one directory', { skip: process.platform === 'win32' ? 'needs symlinks' : undefined }, (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'vg-wd-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'd'));
  symlinkSync('.', join(cwd, 'here'));
  symlinkSync('d', join(cwd, 'there'));
  // clang reports the real name, and the option has the one that was written.
  const read = (dir, real, ...more) => readDirectories({ commands: [cc1('-working-directory', dir, `-coverage-notes-file=${real}/vg-1.gcno`, ...more)], output: 'vg-1', cwd });
  const [here, there, d] = ['here', 'there', 'd'].map((x) => join(cwd, x));
  assert.deepEqual(read(here, cwd), { dir: cwd, files: cwd, written: { dir: here, files: here } });
  assert.deepEqual(read(there, d), { dir: d, files: d, written: { dir: there, files: there } });
  assert.deepEqual(read(there, d, `-working-directory=${here}`), { dir: d, files: cwd, written: { dir: there, files: here } });
  assert.deepEqual(read(there, cwd), { dir: cwd, files: d, written: { dir: cwd, files: there } }, 'printed, and the process did not move');
});

test('the option is a word of its own', () => {
  assert.equal(mayMove(['-working-directory=d']), true);
  assert.equal(mayMove(['-O2', '-working-directory', 'd']), true);
  assert.equal(mayMove(['-O2', 'a.c', '-fdebug-compilation-dir=d', '', '-I/src/my-working-directory-app/inc', '-working-directory-app']), false);
});

test('only a -cc1 command shows whether something moves', (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'vg-wd-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'w.rsp'), '-working-directory=d\n');
  const ld = ['/usr/bin/ld', '-o', 'app', 'a.o'];
  assert.equal(movesSomething([ld], cwd), null);
  assert.equal(movesSomething([cc1('-o', 'a.o', 'a.c'), ld], cwd), false);
  assert.equal(movesSomething([cc1('a.c'), cc1('-working-directory', 'd', 'a.c'), ld], cwd), true, '-fembed-bitcode prints two, and one shows it');
  assert.equal(movesSomething([cc1('@w.rsp', 'a.c')], cwd), true);
  assert.equal(movesSomething([cc1('-I', '@scope', 'a.c')], cwd), false);
});

test('a name starts from the directory of the step that opens it', () => {
  const where = { dir: 'D', files: 'F' };
  const compile = [cc1('-MT', 'x.o', '-o', 'x.o', '-x', 'c', 'a.c')];
  assert.deepEqual(['a.c', 'x.o'].map((n) => directoryOf(n, where, compile)), ['F', 'F']);
  // With -MD clang names the object to -cc1, and the assembler still writes it.
  const assembled = [cc1('-MT', 'x.o', '-o', '/tmp/x.s', 'a.S'), ['/usr/bin/clang', '-cc1as', '-o', 'x.o', '/tmp/x.s']];
  assert.deepEqual(['a.S', 'x.o'].map((n) => directoryOf(n, where, assembled)), ['F', 'D']);
  const link = [cc1('-o', '/tmp/x.o', 'a.c'), ['/usr/bin/ld', '-o', 'app', '/tmp/x.o', 'b.o']];
  assert.deepEqual(['a.c', 'b.o', 'app'].map((n) => directoryOf(n, where, link)), ['F', 'D', 'D']);
  assert.equal(directoryOf('a.c', where, []), 'D');
});

// ── Which plugin is loaded ──────────────────────────────────────────────────

const pluginSource = (tag) => `#include <stdio.h>
#include <stdlib.h>
__attribute__((constructor)) static void ran(void) {
  const char *m = getenv("VG_TEST_MARKER");
  FILE *f = m ? fopen(m, "a") : 0;
  if (f) { fputs("${tag} ", f); fclose(f); }
}
static void registers_nothing(void *builder) { (void)builder; }
struct info { unsigned api; const char *name; const char *version; void (*callback)(void *); };
struct info llvmGetPassPluginInfo(void) {
  struct info i = { 1, "marker", "0", registers_nothing };
  return i;
}
`;

/** Two copies of plug/libMarker.so, in the start directory and in other/, that say which one ran. */
function twoPlugins(t, label) {
  const fx = makeFixture(label);
  t.after(fx.cleanup);
  const dir = realpathSync(fx.src);
  for (const [tag, at] of [['start', '.'], ['other', 'other']]) {
    mkdirSync(join(dir, at, 'plug'), { recursive: true });
    writeFileSync(join(dir, 'p.c'), pluginSource(tag));
    assert.equal(runClang(['-shared', '-fPIC', 'p.c', '-o', join(at, 'plug', 'libMarker.so')], { cwd: dir }).status, 0);
    const entry = { name: 'libMarker.so', sha256: sha256File(join(dir, at, 'plug', 'libMarker.so')) };
    writeFileSync(join(dir, `${tag}.json`), JSON.stringify({
      policyVersion: 'policy-v0',
      failOn: 'high',
      evidence: { out: `../evidence-${tag}`, sourceDateEpoch: 1700000000 },
      toolchain: { allowedPassPlugins: [entry], allowedFrontendPlugins: [entry] },
    }));
  }
  writeFileSync(join(dir, 'a.c'), 'int main(void) { return 0; }\n');
  let n = 0;
  const once = (file, argv, env) => {
    n += 1;
    const [marker, out] = [join(dir, `mark-${n}`), join(dir, `out-${n}`)];
    return new Promise((done) => {
      execFile(file, argv.map((a) => a.replaceAll('OUT', out)), { cwd: dir, env: { ...process.env, VG_TEST_MARKER: marker, ...env } }, (err, _out, stderr) => done({
        status: err ? err.code : 0,
        stderr,
        ran: existsSync(marker) ? [...new Set(readFileSync(marker, 'utf8').trim().split(' '))].join() : null,
        built: existsSync(out) || existsSync(`${out}.obj`), // --driver-mode=cl adds that
      }));
    });
  };
  return {
    dir, evidence: (tag) => join(dir, '..', `evidence-${tag}`),
    clang: (argv, env = {}) => once(CLANG, argv, env),
    driver: (tag, argv, env = {}) => once(process.execPath, [CC_BIN, `--policy=${tag}.json`, ...argv], env),
  };
}

/** Run `rows` over `check` a few at a time. */
async function each(rows, check) {
  const left = [...rows];
  await Promise.all([0, 1, 2].map(async () => { while (left.length > 0) await check(...left.shift()); }));
}

/** `goes` is the copy plain clang loads. Only a policy that lists that copy may pass the line. */
const loadsFrom = (s, goes) => async (name, argv, env = {}) => {
  const stays = goes === 'other' ? 'start' : 'other';
  const plain = await s.clang(argv, env);
  assert.deepEqual([plain.status, plain.ran, plain.built], [0, goes, true], `${name}: ${plain.stderr}`);
  const refused = await s.driver(stays, argv, env);
  assert.deepEqual([refused.status, refused.ran, refused.built], [2, null, false], `${name}, approved in ${stays}: ${refused.stderr}`);
  const passed = await s.driver(goes, argv, env);
  assert.deepEqual([passed.status, passed.ran, passed.built], [0, goes, true], `${name}, approved in ${goes}: ${passed.stderr}`);
};

test('a plugin is approved by the bytes in the directory the compiler goes to', { skip: skipLld }, async (t) => {
  const s = twoPlugins(t, 'wd-plugin');
  const abs = join(s.dir, 'other');
  writeFileSync(join(s.dir, 'wd.cfg'), '-working-directory=other\n');
  // The linker reads its own from the directory it is started in. The other one names a
  // plugin nobody loads.
  writeFileSync(join(s.dir, 'lld.rsp'), '--load-pass-plugin=./plug/libUnused.so\n');
  writeFileSync(join(s.dir, 'other', 'lld.rsp'), '--load-pass-plugin=./plug/libMarker.so\n');
  writeFileSync(join(s.dir, 'lld.cfg'), '-working-directory=other -Wl,@lld.rsp\n');
  mkdirSync(join(s.dir, 'cfg'));
  copyFileSync(join(s.dir, 'wd.cfg'), join(s.dir, 'cfg', 'clang.cfg'));
  const compile = ['-c', join(s.dir, 'a.c'), '-o', 'OUT'];
  const pass = ['-fpass-plugin=./plug/libMarker.so', ...compile];
  // Neither has a notes file under a name of the question's choice, unless it asks for one.
  writeFileSync(join(s.dir, 'dump.cfg'), '-working-directory=other -dumpdir side/\n');
  const noNotes = ['--target=nvptx64', '-fpass-plugin=./plug/libMarker.so', '-S', join(s.dir, 'a.c'), '-o', 'OUT'];
  const lto = ['-flto', '-fuse-ld=lld', join(s.dir, 'a.c'), '-o', 'OUT'];
  await each([
    ['joined', ['-working-directory=other', ...pass]],
    ['separate', ['-working-directory', 'other', ...pass]],
    ['absolute', [`-working-directory=${abs}`, ...pass]],
    ['behind the plugin', [...pass, '-working-directory=other']],
    ['the last one counts', ['-working-directory=cfg', '-working-directory', 'other', ...pass]],
    ['@file', ['@wd.cfg', ...pass]],
    ['--config', ['--config=./wd.cfg', ...pass]],
    ['a config file nobody named', [`--config-user-dir=${join(s.dir, 'cfg')}`, ...pass]],
    ['appended by the environment', pass, { CCC_OVERRIDE_OPTIONS: '+-working-directory=other' }],
    ['put in front by the environment', pass, { CCC_OVERRIDE_OPTIONS: '^-working-directory=other' }],
    ['a target without a notes file', ['-working-directory=other', ...noNotes]],
    ['a config file with a -dumpdir', ['--config=./dump.cfg', ...pass]],
    ['an option only the target knows', ['-working-directory=other', '--target=riscv64-linux-gnu', '-mcmodel=medany', ...pass]],
    ['-fplugin', ['-working-directory=other', '-fplugin=./plug/libMarker.so', ...compile]],
    ['-Xclang -load', ['-working-directory=other', '-Xclang', '-load', '-Xclang', './plug/libMarker.so', ...compile]],
    ['lld --load-pass-plugin', ['-working-directory=other', '-Wl,--load-pass-plugin=./plug/libMarker.so', ...lto]],
    ['lld -mllvm -load', ['-working-directory=other', '-Wl,-mllvm,-load=./plug/libMarker.so', ...lto]],
    ['an @file of lld', ['-working-directory=other', '-Wl,@lld.rsp', ...lto]],
    ['an @file of lld that only a config file names', ['--config=./lld.cfg', ...lto]],
    ['an @file of lld from the environment', ['-working-directory=other', ...lto], { CCC_OVERRIDE_OPTIONS: '+-Wl,@lld.rsp' }],
  ], loadsFrom(s, 'other'));
  // Both copies on one line are two plugins, and each list has only one of them.
  const both = ['-working-directory=other', `-fpass-plugin=${join(s.dir, 'plug', 'libMarker.so')}`, '-fpass-plugin=plug/libMarker.so', ...compile];
  assert.equal((await s.clang(both)).ran, 'start,other');
  for (const tag of ['start', 'other']) {
    const r = await s.driver(tag, both);
    assert.deepEqual([r.status, r.ran, r.built], [2, null, false], `both copies, approved in ${tag}: ${r.stderr}`);
  }
  // Refused as other bytes under an approved name, which names the file that was read.
  const said = evidenceRecords(s.evidence('start')).flatMap((r) => r.record.findings);
  assert.deepEqual([...new Set(said.map((f) => f.id))], ['VG-PLG-003']);
  assert.deepEqual(said.filter((f) => !f.detail.includes(sha256File(join(abs, 'plug', 'libMarker.so')))), []);
});

test('a link that only a config file moves is asked about as well', { skip: skipLld }, async (t) => {
  // The printed linker command shows nothing of the option.
  const s = twoPlugins(t, 'wd-config-link');
  writeFileSync(join(s.dir, 'wd.cfg'), '-working-directory=other\n');
  assert.equal(runClang(['-c', 'a.c', '-o', 'other/a.o'], { cwd: s.dir }).status, 0);
  const link = ['-fuse-ld=lld', '-Wl,-mllvm,-load=./plug/libMarker.so', 'a.o', '-o', 'OUT'];
  await loadsFrom(s, 'other')('link', ['--config=./wd.cfg', ...link]);

  // The same with a source in the config file. Nothing here reads what such a source
  // brings into the link, so the line is incomplete, and the approved plugin is no finding.
  writeFileSync(join(s.dir, 'source.cfg'), '-working-directory=other e.s\n');
  writeFileSync(join(s.dir, 'other', 'e.s'), '.globl e\ne: ret\n');
  const line = ['--config=./source.cfg', ...link];
  assert.deepEqual([(await s.clang(line)).ran, (await s.driver('start', line)).status], ['other', 2]);
  const approved = await s.driver('other', line);
  assert.deepEqual([approved.status, approved.ran, approved.built], [3, 'other', true], approved.stderr);
  assert.match(approved.stderr, /the compiler reports other steps than the command line shows/);
});

test('a plugin for the analyzer is approved by its bytes as well', { skip }, async (t) => {
  const s = twoPlugins(t, 'wd-analyzer');
  const load = (p) => ['--analyze', '-Xanalyzer', '-load', '-Xanalyzer', p, join(s.dir, 'a.c'), '-o', 'OUT'];
  await loadsFrom(s, 'start')('-Xanalyzer', load('./plug/libMarker.so'));
  await loadsFrom(s, 'other')('-Xanalyzer, moved', ['-working-directory=other', ...load('./plug/libMarker.so')]);
  // Each carrier comes to -cc1 on its own, so the word behind -load is not the next one here.
  const mixed = ['--analyze', '-Xanalyzer', '-load', '-Xclang', './plug/libMarker.so', '-Xanalyzer', './other/plug/libMarker.so', 'a.c', '-o', 'OUT'];
  assert.equal((await s.clang(mixed)).ran, 'other');
  const r = await s.driver('start', mixed);
  assert.deepEqual([r.status, r.ran], [2, null], r.stderr);
});

test('a file of options is looked for where the compiler goes', { skip }, (t) => {
  const fx = makeFixture('wd-options');
  t.after(fx.cleanup);
  const dir = realpathSync(fx.src);
  mkdirSync(join(dir, 'other'));
  writeFileSync(join(dir, 'a.c'), '#ifdef NDEBUG\nint n;\n#endif\nint main(void) { return 0; }\n');
  writeFileSync(join(dir, 'p.json'), JSON.stringify({
    policyVersion: 'policy-v0', failOn: 'high', evidence: { out: '../evidence' }, flags: { forbidden: ['-DNDEBUG', '-Wl,-z,execstack'] },
  }));
  const holds = { '-Wp,@o.rsp': '-DNDEBUG\n', '-Wl,@l.rsp': '-z\nexecstack\n' };
  const inOutput = { '-Wp,@o.rsp': ['nm', []], '-Wl,@l.rsp': ['readelf', ['-lW']] };
  for (const [flag, text] of Object.entries(holds)) {
    for (const [at, moves, status] of [['other', true, 3], ['.', false, 3], ['.', true, 0], ['other', false, 0]]) {
      const file = join(dir, at, flag.slice(5));
      writeFileSync(file, text);
      const argv = [...(moves ? [`-working-directory=${join(dir, 'other')}`] : []), flag, join(dir, 'a.c'), '-o', join(dir, 'app')];
      const said = `${flag}, the file in ${at}, ${moves ? 'moved' : 'not moved'}`;
      // Plain clang first: with the file it is told of, or it fails for want of it.
      const plain = runClang(argv, { cwd: dir });
      assert.equal(plain.status === 0, status === 3, `${said}: ${plain.stderr}`);
      if (status === 3) {
        const [tool, args] = inOutput[flag];
        assert.match(execFileSync(tool, [...args, join(dir, 'app')], { encoding: 'utf8' }), /\bn$|RWE/m, said);
      }
      const r = runDriver(['--policy=p.json', ...argv], { cwd: dir });
      assert.equal(r.status, status === 3 ? 3 : 1, `${said}: ${r.stderr}`);
      assert.equal(/is a file of options that is handed on unopened/.test(r.stderr), status === 3, `${said}: ${r.stderr}`);
      rmSync(file);
    }
  }
});

test('a plugin is approved where the driver started when the compiler does not move', { skip }, async (t) => {
  const s = twoPlugins(t, 'wd-stays');
  const abs = join(s.dir, 'other');
  // Both print the option for -cc1, and the config file adds a word of its own for the place.
  writeFileSync(join(s.dir, 'forged.cfg'), `-Xarch_host -working-directory=${abs} -fdebug-compilation-dir=${abs}\n`);
  const pass = ['-fpass-plugin=./plug/libMarker.so', '-c', join(s.dir, 'a.c'), '-o', 'OUT'];
  await each([
    ['no option', pass],
    ['the directory it is in', ['-working-directory=.', ...pass]],
    ['the same, absolute', [`-working-directory=${s.dir}`, ...pass]],
    ['-Xclang', ['-Xclang', `-working-directory=${abs}`, ...pass]],
    ['-Xarch_host', ['-Xarch_host', `-working-directory=${abs}`, ...pass]],
    ['a config file that names another place', ['--config=./forged.cfg', ...pass]],
    ['the value of -MF', ['-MD', '-MF', '-working-directory=other', ...pass]],
    ['the value of -I', ['-I', '-working-directory=other', ...pass]],
    ['the value of --param', ['--param', '-working-directory=other', ...pass]],
    // It ignores the option, and prints the command without it.
    ['--driver-mode=cl', ['--driver-mode=cl', `-working-directory=${abs}`, '/clang:-fpass-plugin=./plug/libMarker.so', '-c', '-o', 'OUT', '--', join(s.dir, 'a.c')]],
  ], loadsFrom(s, 'start'));
});

test('an edit of the environment that is not replayed is not left out of the question', { skip: skipLld }, async (t) => {
  // Such a line is incomplete whatever it loads. What it must not do is run a plugin
  // because the copy in another directory is approved.
  const s = twoPlugins(t, 'wd-edit');
  assert.equal(runClang(['-c', 'a.c', '-o', 'a.o'], { cwd: s.dir }).status, 0);
  copyFileSync(join(s.dir, 'a.o'), join(s.dir, 'other', 'a.o'));
  const pass = ['-fno-common', '-fpass-plugin=./plug/libMarker.so', '-c', join(s.dir, 'a.c'), '-o', 'OUT'];
  const link = ['-fno-common', '-fuse-ld=lld', '-Wl,-mllvm,-load=./plug/libMarker.so', 'a.o', '-o', 'OUT'];
  // An edit is of the paths too, and the name of the scratch directory is random.
  const pieces = '#s/-fno-common/-work%ng-directory=other/ s/%/i/';
  const refused = [2, null];
  await each([
    ['the option is deleted', '#x-working-directory=other', ['-working-directory=other', ...pass], 'start', [3, 'start']],
    ['its value is changed', '#s/=other/=./', ['-working-directory=other', ...pass], 'start', refused],
    ['it is made from pieces', pieces, pass, 'other', refused],
    ['it is made from pieces, for a link', pieces, link, 'other', refused],
    ['another option is changed', '#s/-fno-common/-O2/', pass, 'start', [3, 'start']],
    ['another option is deleted, for a link', '#x-fno-common', link, 'start', [3, 'start']],
  ], async (name, edits, argv, goes, approved) => {
    const env = { CCC_OVERRIDE_OPTIONS: edits };
    const plain = await s.clang(argv, env);
    assert.deepEqual([plain.status, plain.ran, plain.built], [0, goes, true], `${name}: ${plain.stderr}`);
    for (const tag of ['start', 'other']) {
      const r = await s.driver(tag, argv, env);
      assert.deepEqual([r.status, r.ran], tag === goes ? approved : refused, `${name}, approved in ${tag}: ${r.stderr}`);
    }
  });
});

test('a directory that is not there leaves a relative plugin unread, and clang\'s own answer otherwise', { skip }, async (t) => {
  const s = twoPlugins(t, 'wd-gone');
  const compile = ['-working-directory=gone', '-c', join(s.dir, 'a.c'), '-o', 'OUT'];
  const without = await s.driver('start', compile);
  assert.deepEqual([without.status, without.built], [1, false]);
  assert.match(without.stderr, /unable to set working directory: gone/);
  const withPlugin = await s.driver('start', ['-fpass-plugin=./plug/libMarker.so', ...compile]);
  assert.deepEqual([withPlugin.status, withPlugin.ran], [2, null]);
  const [{ record }] = evidenceRecords(s.evidence('start')).filter((r) => r.record.findings.length > 0);
  assert.deepEqual(record.findings.map((f) => f.id), ['VG-PLG-001']);
  assert.match(record.findings[0].detail, /the directory it starts from is not known/);
  assert.ok(!record.findings[0].detail.includes(sha256File(join(s.dir, 'plug', 'libMarker.so'))), 'no digest of a file nobody loads');
});

// ── Where the other names start ─────────────────────────────────────────────

/** Run `use` with the working directory a build would have. */
async function inside(dir, use) {
  const before = process.cwd();
  process.chdir(dir);
  try { return await use(); } finally { process.chdir(before); }
}

test('sources and outputs start where clang reads and writes them', { skip }, async (t) => {
  // Each directory has a copy of every file, and the copies name themselves.
  const fx = makeFixture('wd-names');
  t.after(fx.cleanup);
  const dir = realpathSync(fx.src);
  const places = { start: '.', once: 'd', twice: 'd/d' };
  for (const [name, at] of Object.entries(places)) {
    mkdirSync(join(dir, at), { recursive: true });
    writeFileSync(join(dir, at, 'a.c'), `int at_${name}; int main(void) { return 0; }\n`);
    for (const s of ['s.s', 'p.S']) writeFileSync(join(dir, at, s), `.globl at_${name}\nat_${name}: ret\n`);
    assert.equal(runClang(['-c', `${at}/a.c`, '-o', `${at}/b.o`], { cwd: dir }).status, 0);
  }
  const written = () => Object.values(places).map((at) => join(dir, at)).filter((d) => readdirSync(d).includes('x'));
  const seen = new Set();
  for (const [source, ...flags] of [
    ['a.c', '-c'], ['a.c', '-S'], ['a.c'], ['a.c', '-c', '-fno-integrated-as', '-MD'], ['s.s', '-c'], ['p.S', '-c', '-MD'], ['b.o'],
  ]) {
    for (const move of [['-working-directory=d'], [`-working-directory=${join(dir, 'd')}`], ['-Xclang', '-working-directory=d']]) {
      const argv = [...move, ...flags, source, '-o', 'x'];
      const said = argv.join(' ');
      for (const d of Object.values(places)) rmSync(join(dir, d, 'x'), { force: true });
      const built = runClang(argv, { cwd: dir });
      assert.equal(built.status, 0, `${said}: ${built.stderr}`);
      const [at, more] = written();
      assert.equal(more, undefined, said);
      const copy = Object.keys(places).find((name) => readFileSync(join(at, 'x'), 'latin1').includes(`at_${name}`));

      const policy = { failOn: 'high', toolchain: { allowedPassPipeline: ['none'] } };
      const r = await inside(dir, () => checkPlugins({ policy, argv: [CLANG, ...argv], env: process.env }));
      assert.equal(r.effective.available, true, `${said}: ${r.effective.reason}`);
      const of = r.workingDirectory?.of ?? (() => dir);
      assert.equal(resolve(of('x'), 'x'), join(at, 'x'), `the output of ${said}`);
      assert.equal(relative(dir, of(source)) || '.', places[copy], `the source of ${said}`);
      // Every pass of the source is one the policy does not list, and the findings name it.
      assert.deepEqual([...new Set(r.findings.map((f) => f.where.path))], source === 'a.c' ? [relative(dir, join(of(source), source))] : [], said);
      seen.add(`${relative(dir, of(source))}|${relative(dir, of('x'))}`);
    }
  }
  // Or the rows did not tell the three directories apart.
  assert.deepEqual([...seen].sort(), ['d/d|d', 'd/d|d/d', 'd|', 'd|d', '|']);
});

test('the linker\'s inputs are read where the linker reads them', { skip: skipLld }, (t) => {
  // One name, machine code in one directory and bitcode in the other. Only the
  // bitcode has a pass pipeline, which nothing here reads.
  const fx = makeFixture('wd-link', { flags: { required: [], forbidden: [], optLevels: ['-O0', '-O2'] } });
  t.after(fx.cleanup);
  for (const d of ['native', 'bitcode']) mkdirSync(join(fx.src, d));
  for (const [name, d, other] of [['m.o', 'native', 'bitcode'], ['n.o', 'bitcode', 'native']]) {
    assert.equal(runClang(['-c', 'hello.c', '-o', `${d}/${name}`], { cwd: fx.src }).status, 0);
    assert.equal(runClang(['-flto', '-c', 'hello.c', '-o', `${other}/${name}`], { cwd: fx.src }).status, 0);
  }
  const link = (from, to, input, ...more) => runDriver([`-working-directory=${join(fx.src, to)}`, '-fuse-ld=lld', input, '-o', 'app', ...more], { cwd: join(fx.src, from) });
  const native = link('bitcode', 'native', 'm.o');
  assert.equal(native.status, 0, native.stderr);
  const bitcode = link('native', 'bitcode', 'm.o');
  assert.equal(bitcode.status, 3, bitcode.stderr);
  assert.match(bitcode.stderr, /the pass pipeline the linker runs is not read here/);

  // An object can ask the linker for a library, so an assembler source is compiled to
  // the side first. It is in one directory only.
  assert.equal(runClang(['-S', 'hello.c', '-o', 'native/m.s'], { cwd: fx.src }).status, 0);
  const assembled = link('bitcode', 'native', 'm.s');
  assert.equal(assembled.status, 0, assembled.stderr);

  // The linker itself can be a relative name. Here it is a program that links nothing.
  symlinkSync(whichOrNull('ld.lld-18') ?? whichOrNull('ld.lld'), join(fx.src, 'bitcode', 'ld.lld'));
  symlinkSync(whichOrNull('ar'), join(fx.src, 'native', 'ld.lld'));
  assert.equal(link('native', 'bitcode', 'm.o', '--ld-path=./ld.lld').status, 3);
});

// ── What is asked about the source ──────────────────────────────────────────

const WIPE = 'survive.secure-wipe';
const GUARD = 'survive.authorization-check';
const LEVELS = { required: [], forbidden: [], optLevels: ['-O0', '-O2'] };
const DELETED = `#include <string.h>
#include "inc/fill.h"
int f(void) {
  unsigned char key[32];
  fill(key);
  memset(key, 0, 32);
  return 1;
}
`;

/** lib/ is where the driver starts, src/crypto where the compiler goes. */
function moved(t, label, policy) {
  const fx = makeFixture(label, { flags: LEVELS, ...policy });
  t.after(fx.cleanup);
  const crypto = join(fx.src, 'src', 'crypto');
  mkdirSync(join(crypto, 'inc'), { recursive: true });
  mkdirSync(join(fx.src, 'lib'));
  writeFileSync(join(crypto, 'inc', 'fill.h'), 'void fill(unsigned char *);\n');
  writeFileSync(join(crypto, 'wipe.c'), DELETED);
  writeFileSync(join(crypto, 'guard.c'), GUARD_C);
  // What stands under the same name where the driver starts is not compiled.
  writeFileSync(join(fx.src, 'lib', 'wipe.c'), 'int nothing;\n');
  writeFileSync(join(fx.src, 'lib', 'wd.rsp'), `-working-directory=${crypto}\n`);
  const run = (argv, env = {}) => {
    for (const r of evidenceRecords(fx.evidence)) rmSync(r.path);
    const r = runDriver(argv, { cwd: join(fx.src, 'lib'), env });
    return { ...r, record: evidenceRecords(fx.evidence)[0]?.record };
  };
  return { fx, crypto, run };
}

test('scope.files is asked about the source that is compiled', { skip }, (t) => {
  for (const [files, status] of [
    [['src/crypto/*.c'], 2], [['src/crypto/inc/'], 2], [['fill.h'], 2], [undefined, 2], [['lib/'], 0], [['src/other/'], 0],
  ]) {
    const { crypto, run } = moved(t, 'wd-scope', { properties: [{ id: WIPE, kind: 'must-survive', ...(files ? { scope: { files } } : {}) }] });
    // Named by the driver's option, by the compiler proper's, and in a file it reads.
    for (const move of [[`-working-directory=${crypto}`], ['-Xclang', `-working-directory=${crypto}`], ['-Wp,@wd.rsp']]) {
      const r = run([...move, '-O2', '-c', 'wipe.c', '-o', 'wipe.o']);
      const said = `${files} ${move[0]}: ${r.stderr}`;
      assert.equal(r.status, status, said);
      assert.equal(existsSync(join(crypto, 'wipe.o')), status === 0, said);
      const [p] = r.record.checks.propertyObservation.properties;
      assert.deepEqual([p.sources[0].path, p.state], ['src/crypto/wipe.c', status === 2 ? 'LOST' : 'NOT_APPLICABLE'], said);
      rmSync(join(crypto, 'wipe.o'), { force: true });
    }
  }
});

test('scope.files finds a directory by its name on the line and by its real one', { skip }, (t) => {
  // src/ln is another name for src/crypto, and work for the whole checkout.
  const at = (files) => {
    const m = moved(t, 'wd-names', { properties: [{ id: WIPE, kind: 'must-survive', scope: { files } }] });
    symlinkSync('crypto', join(m.fx.src, 'src', 'ln'));
    symlinkSync('src', join(m.fx.dir, 'work'));
    writeFileSync(join(m.fx.src, 'ln.cfg'), `-working-directory=${join(m.fx.src, 'src', 'ln')}\n`);
    const compile = ['-O2', '-c', 'wipe.c', '-o', join(m.fx.dir, 'x.o')];
    return (policyIn, move, cwd = 'lib') => runDriver([`--policy=${join(m.fx.dir, policyIn, '.vgpolicy.json')}`, ...move(m.fx.dir), ...compile], { cwd: join(m.fx.src, cwd) }).status;
  };
  const through = (dir) => (root) => [`-working-directory=${join(root, dir)}`];

  const link = at(['src/ln/']);
  assert.equal(link('src', through('src/src/ln')), 2, 'the source directory is a symlink');
  assert.equal(link('work', through('work/src/ln')), 2, 'and so is the way to the checkout');
  assert.equal(link('src', (root) => [`--config=${join(root, 'src', 'ln.cfg')}`]), 2, 'the same from a config file');
  assert.equal(link('src', through('src/src/ln'), 'src/crypto'), 2, 'the driver is started in it');

  const crypto = at(['src/crypto/inc/']);
  for (const policyIn of ['src', 'work']) {
    for (const dir of ['src/src/crypto', 'work/src/crypto', 'src/src/ln']) {
      assert.equal(crypto(policyIn, through(dir)), 2, `the policy in ${policyIn}, -working-directory=${dir}`);
    }
  }
  assert.equal(crypto('work', () => []), 0, 'lib/wipe.c is another file');
  assert.equal(crypto('work', () => [], 'src/crypto'), 2, 'nothing moves, and the policy is behind the symlink');

  const elsewhere = at(['src/other/', 'lib/']);
  for (const policyIn of ['src', 'work']) assert.equal(elsewhere(policyIn, through('work/src/ln')), 0, policyIn);
});

test('the record names the files that were read and written', { skip }, (t) => {
  const { fx, crypto, run } = moved(t, 'wd-record', { properties: [{ id: WIPE, kind: 'must-survive' }] });
  const go = `-working-directory=${crypto}`;
  const r = run([go, '-O0', '-c', 'wipe.c', '-o', 'wipe.o']);
  assert.equal(r.status, 0, r.stderr);
  const { build, invocation } = r.record;
  assert.deepEqual(
    [invocation.cwd, invocation.workingDirectory, invocation.sources, invocation.output],
    ['lib', 'src/crypto', ['src/crypto/wipe.c'], 'src/crypto/wipe.o'],
  );
  assert.deepEqual(build.artifacts.map((a) => [a.path, a.sha256]), [['src/crypto/wipe.o', sha256File(join(crypto, 'wipe.o'))]]);
  // The driver's own files stay where it was started.
  assert.equal(existsSync(join(fx.evidence, 'driver')), true);

  // Absolute names, and a line that goes nowhere, are recorded as they always were.
  const absolute = run([go, '-O0', '-c', join(crypto, 'wipe.c'), '-o', join(fx.src, 'lib', 'x.o')]);
  assert.equal(absolute.status, 0, absolute.stderr);
  assert.deepEqual(absolute.record.build.artifacts.map((a) => a.path), ['lib/x.o']);
  const stays = run(['-working-directory=.', '-O0', '-c', 'wipe.c', '-o', 'wipe.o']);
  assert.equal(stays.status, 0, stays.stderr);
  assert.deepEqual(['workingDirectory' in stays.record.invocation, stays.record.invocation.sources], [false, ['lib/wipe.c']]);

  // A relative one counts once for the process, which the record names and which wants to
  // see the source, and twice for -cc1, which reads it.
  mkdirSync(join(fx.src, 'lib', 'd', 'd'), { recursive: true });
  for (const d of ['d', 'd/d']) copyFileSync(join(fx.src, 'lib', 'wipe.c'), join(fx.src, 'lib', d, 'wipe.c'));
  const named = ({ record: { invocation: i } }) => [i.workingDirectory, i.sources, i.output];
  const compile = ['-O0', '-c', 'wipe.c', '-o', 'wipe.o'];
  assert.deepEqual(named(run(['-working-directory=d', ...compile])), ['lib/d', ['lib/d/d/wipe.c'], 'lib/d/d/wipe.o']);
  assert.deepEqual(named(run(['-Xclang', '-working-directory=d', ...compile])), [undefined, ['lib/d/wipe.c'], 'lib/d/wipe.o'], 'the process stays');
});

test('the observer and the fallback follow the source', { skip }, (t) => {
  const env = { VG_TEST_OBSERVER_PROPERTY: GUARD };
  const properties = [{ id: GUARD, kind: 'must-survive', scope: { files: ['src/crypto/*.c'] } }];
  const plain = moved(t, 'wd-observer', { properties });
  const line = (crypto) => [`-working-directory=${crypto}`, '-O2', '-c', 'guard.c', '-o', 'guard.o', '--vg-observer', OBSERVER_FIXTURE];
  const lost = plain.run(line(plain.crypto), env);
  assert.equal(lost.status, 2, lost.stderr);
  assert.equal(lost.record.checks.propertyObservation.properties[0].sources[0].path, 'src/crypto/guard.c');

  const rescued = moved(t, 'wd-fallback', { properties, fallback: { enabled: true, profile: '-O0' } });
  const r = rescued.run(line(rescued.crypto), env);
  assert.equal(r.status, 2, r.stderr);
  const { fallback } = r.record.checks;
  assert.deepEqual([fallback.verdict, fallback.unit], ['restored', 'src/crypto/guard.c']);
  assert.equal(fallback.candidate.sha256, sha256File(join(rescued.fx.src, fallback.candidate.path)));

  // A link of what is there compiles nothing, so there is nothing to recompile.
  // The `@file` is read where the driver starts, and the object in it where clang goes.
  assert.equal(runClang(['-c', 'hello.c', '-o', 'src/crypto/m.o'], { cwd: rescued.fx.src }).status, 0);
  writeFileSync(join(rescued.fx.src, 'lib', 'in.rsp'), 'm.o\n');
  const link = rescued.run([`-working-directory=${rescued.crypto}`, '@in.rsp', '-o', 'app', '--vg-observer', OBSERVER_FIXTURE], env);
  assert.equal(link.status, 0, link.stderr);
  assert.equal(link.record.checks.fallback.reason, 'link-of-native-objects');
});
