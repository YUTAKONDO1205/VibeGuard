// Linker scripts against real links: every way one can reach the linker, and the
// ordinary links that have to stay at exit 0. A real clang, LLD and GNU ld, and the
// wrapper's own CLI.
//
// SKIP IS NOT PASS, as in live-link.test.mjs: with no clang, or a clang that cannot
// link through both lld and bfd, every case FAILS unless VG_LINK_ALLOW_SKIP is set,
// and each skipped case is then listed by name. VG_LINK_SCRATCH moves the build off
// the system temporary directory.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, constants, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { EXIT_OK, EXIT_TOOL_FAILED, EXIT_FINDINGS, EXIT_INCOMPLETE, EXIT_INTEGRITY } from '../lib/exit.mjs';
import { CLI } from './helpers.mjs';

const ALLOW_SKIP_VAR = 'VG_LINK_ALLOW_SKIP';
const allowSkip = Boolean(process.env[ALLOW_SKIP_VAR]);
const SCRATCH = process.env.VG_LINK_SCRATCH ?? tmpdir();
mkdirSync(SCRATCH, { recursive: true });
const made = [];
const newDir = (prefix) => { made.push(mkdtempSync(prefix)); return made.at(-1); };
after(() => { if (process.env.VG_LINK_SCRATCH === undefined) for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

// ── the toolchain ───────────────────────────────────────────────────────────

const CC = ['clang-18', 'clang'].find((cc) => spawnSync(cc, ['--version']).status === 0) ?? null;
function linksWith(ld) {
  if (!CC) return false;
  const out = join(newDir(join(SCRATCH, `probe-${ld}-`)), 'p.bin');
  return spawnSync(CC, [`-fuse-ld=${ld}`, '-xc', '-', '-o', out], { input: 'int main(void){return 0;}' }).status === 0;
}
const MISSING = [...(CC ? [] : ['clang']), ...['lld', 'bfd'].filter((ld) => !linksWith(ld))];
const skippedByName = [];

function live(name, body) {
  test(name, (t) => {
    if (MISSING.length === 0) { body(); return; }
    assert.ok(allowSkip, `${name}: needs clang with -fuse-ld=lld and -fuse-ld=bfd, and is missing ${MISSING.join(', ')}. `
      + `This case FAILS rather than skipping; set ${ALLOW_SKIP_VAR}=1 to authorise the skip.`);
    skippedByName.push(name);
    console.log(`SKIPPED (authorised by ${ALLOW_SKIP_VAR})  ${name}`);
    t.skip(`toolchain incomplete: ${MISSING.join(', ')}`);
  });
}

// ── the lab, built once and copied for each case ────────────────────────────

// Drops the constructor of guard.o. The link says nothing and the program loses it.
const DROP = 'SECTIONS { /DISCARD/ : { *guard.o(.init_array .init_array.*) } } INSERT AFTER .rodata;\n';
const MOVE = 'OVERWRITE_SECTIONS { .junk : { *guard.o(.init_array .init_array.*) } };\n';
const ONLY_LIBM = 'GROUP ( -lm )\n';

const FILES = {
  'main.c': '#include <math.h>\nextern int guard(int);\nint main(int c, char **v) { (void)v; return guard(c) + (int)sin(c); }\n',
  'guard.c': 'static volatile int on;\n__attribute__((constructor)) static void arm(void) { on = 1; }\nint guard(int x) { return x + on; }\n',
  'drop.txt': DROP, drop: DROP, 'noext.o': DROP, text: DROP, 'sp ace.txt': DROP, 'ro#da$ta.txt': DROP, 'back\\slash.txt': DROP,
  'lib/found.ld': DROP, 'lib/libdirect.so': DROP,
  'lib/libpull.so': 'GROUP ( ./drop.txt )\n',
  'lib/libsym.so': 'GROUP ( ./sym.txt )\n',
  'lib/libstub.so': '/* only says where it is */\nOUTPUT_FORMAT(elf64-x86-64)\nGROUP ( AS_NEEDED ( -lm ) )\n',
  // To LLD, `(` is the directory here, and the script behind it is read.
  'lib/libtrick.so': `SEARCH_DIR ( ( ) ${DROP} SEARCH_DIR ( ) )\n`, 'move.txt': MOVE,
  // LLD lists each of these under the name of a harmless file beside it.
  'back/slash.txt': ONLY_LIBM, 'here/x.txt': ONLY_LIBM, 'other/x.txt': DROP, 'here/x #$.txt': ONLY_LIBM, 'other/x #$.txt': DROP,
  'here/lib/libreal.so': ONLY_LIBM, 'other/lib/libreal.so': DROP,
  'lib/libaway.so': 'GROUP ( ./here/lnk/../x.txt )\n',
  'inc.txt': 'INCLUDE drop.txt\n',
  'sym.txt': 'vgx = 1;\n', 'ext.txt': 'EXTERN(main)\n',
  'c.cfg': '-Wl,-T,drop.txt\n', 'a.rsp': '-Wl,-T,drop.txt\n', 'own.cfg': '-Wl,--dependency-file=own.d\n',
  'versions.map': '{ global: *; };\n', 'dynamic.txt': '{ main; };\n', 'names.txt': 'main\n', 'remap.txt': 'nothere.o=guard.o\n',
  'demangled.txt': 'std::foo(int, char)\nmain\n',
  'data.json': '{"a": 1, "b": [1, 2]}\n', 'exports.js': 'module.exports = { a: 1 };\n', 'size.conf': 'width = 80;\nheight = 24;\n',
  // A linker from before the option, and a driver in front of one that says nothing.
  'old/ld.lld': '#!/bin/sh\nfor a in "$@"; do case "$a" in --dependency-file*) echo "ld.lld: error: unknown argument \'$a\'" >&2; exit 1;; esac; done\nexec REAL_LLD "$@"\n',
  'mute.sh': '#!/bin/sh\nfor a in "$@"; do shift; case "$a" in -Wl,--dependency-file*) ;; "-###") exit 1;; *) set -- "$@" "$a";; esac; done\nexec CLANG "$@"\n',
  // One that has begun its list when it fails, and links without the option.
  'half.sh': `#!/bin/sh\nfor a in "$@"; do case "$a" in -Wl,--dependency-file=*) printf 'app: \\\\\\n main.o\\n' > "\${a#*=}"; exit 1;; esac; done\nexec CLANG "$@"\n`,
  // Drivers that do something to a file once the link is done.
  'late-rm.sh': '#!/bin/sh\nCLANG "$@" && sleep 0.1 && rm -f drop.txt\n',
  'late-swap.sh': '#!/bin/sh\nCLANG "$@" && sleep 0.1 && echo "GROUP ( -lm )" > drop.txt\n',
  'late-link.sh': '#!/bin/sh\nCLANG "$@" && sleep 0.1 && ln -sf here/x.txt set.txt\n',
  'late-touch.sh': '#!/bin/sh\nCLANG "$@" && sleep 0.1 && touch main.o\n',
};

const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const printed = (what) => spawnSync(CC, [`-print-prog-name=${what}`], { encoding: 'utf8' }).stdout.trim();

let base = null;
function lab() {
  if (base === null) {
    base = newDir(join(SCRATCH, 'live-scripts-'));
    const lld = printed('ld.lld');
    mkdirSync(join(base, 'other', 'deep'), { recursive: true });
    mkdirSync(join(base, 'here'));
    symlinkSync('../other/deep', join(base, 'here', 'lnk'));
    symlinkSync('drop.txt', join(base, 'set.txt'));
    for (const [name, text] of Object.entries(FILES)) {
      mkdirSync(dirname(join(base, name)), { recursive: true });
      writeFileSync(join(base, name), text.replace('REAL_LLD', lld).replace('CLANG', CC));
      if (text.startsWith('#!')) chmodSync(join(base, name), 0o755);
    }
    const r = spawnSync(CC, ['-O2', '-c', 'main.c', 'guard.c'], { cwd: base, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }
  const dir = newDir(`${base}-`);
  cpSync(base, dir, { recursive: true, verbatimSymlinks: true });
  return dir;
}

const LINK = ['-fuse-ld=lld', 'main.o', 'guard.o', '-lm', '-o', 'app'];

/** One link through the CLI. */
function wrapped(command, { dir = lab(), forbid = true, env = {} } = {}) {
  writeFileSync(join(dir, 'policy.json'), JSON.stringify({
    policyVersion: 'policy-v0', failOn: 'high',
    link: { allowedObjects: ['**'], allowedLibraries: ['**'], allowedLinkers: ['lld', 'bfd'], forbidLinkerScripts: forbid },
  }));
  const r = spawnSync(process.execPath, [CLI, 'link', '--policy', 'policy.json', '--root', dir, '--record', 'record.json', '--', ...command],
    { cwd: dir, encoding: 'utf8', env: { ...process.env, ...env } });
  let record = null;
  try { record = JSON.parse(readFileSync(join(dir, 'record.json'), 'utf8')); } catch { /* no link, no record */ }
  return {
    dir, record, exit: r.status, out: `${r.stdout}\n${r.stderr}`,
    found: (record?.verdict.findings ?? []).filter((f) => f.id === 'VG-LINK-004').map((f) => f.where.path),
    open: (record?.verdict.incomplete ?? []).map((i) => i.what),
  };
}

// ── found ───────────────────────────────────────────────────────────────────

const ROUTES = [
  // [the script the finding names, what is added to the link, environment]
  ['drop.txt', ['-T', 'drop.txt']],
  ['drop.txt', ['-Tdrop.txt']],
  ['drop.txt', ['-Wl,-T', '-Wl,drop.txt']],
  ['drop.txt', ['-Xlinker', '--script=drop.txt']],
  ['drop.txt', ['--for-linker=--script=drop.txt']],
  ['lib/found.ld', ['-Llib', '-T', 'found.ld']],
  ['text', ['-Ttext']], // clang hands the linker "-T text"
  ['drop.txt', ['drop.txt']],
  ['drop', ['./drop']],
  ['noext.o', ['noext.o']],
  ['sp ace.txt', ['sp ace.txt']],
  ['ro#da$ta.txt', ['ro#da$ta.txt']],
  ['sym.txt', ['sym.txt']],
  ['ext.txt', ['ext.txt']],
  ['lib/libdirect.so', ['-Llib', '-ldirect']],
  ['lib/libdirect.so', ['-ldirect'], { LIBRARY_PATH: 'lib' }],
  ['drop.txt', ['-Llib', '-lpull']],
  ['drop.txt', ['--config=./c.cfg']],
  ['move.txt', ['move.txt']],
  ['lib/libtrick.so', ['-Llib', '-ltrick']],
  // The same file as data, and as a script.
  ['drop.txt', ['-Wl,--format=binary', 'drop.txt', '-Wl,--format=default', 'drop.txt']],
  ['back/slash.txt', ['back\\slash.txt']],
  ['other/x.txt', ['here/lnk/../x.txt']],
  ['other/x #$.txt', ['here/lnk/../x #$.txt']],
  ['other/x.txt', ['-Llib', '-laway']],
  ['other/lib/libreal.so', ['-Lhere/lnk/../lib', '-lreal']],
  ['other/lib/libreal.so', ['-lreal'], { LIBRARY_PATH: 'here/lnk/../lib' }],
];

live('a linker script is one VG-LINK-004 whichever way it reached LLD', () => {
  const plain = wrapped([CC, ...LINK]);
  assert.equal(plain.exit, EXIT_OK, plain.out);
  for (const [script, added, env] of ROUTES) {
    const r = wrapped([CC, ...LINK, ...added], { env });
    assert.deepEqual([r.exit, r.found], [EXIT_FINDINGS, [script]], `${added.join(' ')}\n${r.out}`);
    if (FILES[script].includes('init_array')) assert.notEqual(sha(join(r.dir, 'app')), sha(join(plain.dir, 'app')), `${added.join(' ')}: the script changed nothing, so the case tests nothing`);
  }
});

live('a script that reads another is reported with the one it reads', () => {
  const r = wrapped([CC, ...LINK, 'inc.txt']);
  assert.deepEqual([r.exit, r.found.sort()], [EXIT_FINDINGS, ['drop.txt', 'inc.txt']], r.out);
});

live('a script in a response file is found, and the line is still said not to be observed', () => {
  const r = wrapped([CC, ...LINK, '@a.rsp']);
  assert.deepEqual([r.exit, r.found], [EXIT_FINDINGS, ['drop.txt']], r.out);
  assert.ok(r.record.verdict.findings.some((f) => f.id === 'VG-LINK-011'), r.out);
});

live('a script whose name is not UTF-8 is exit 3, whatever file has the name that is shown', () => {
  const dir = lab();
  writeFileSync(join(dir, 'lib/libff.so'), 'INPUT("./n\xff.txt")\n', 'latin1');
  writeFileSync(Buffer.from(`${dir}/n\xff.txt`, 'latin1'), DROP);
  cpSync(join(dir, 'main.o'), join(dir, 'n\uFFFD.txt'));
  const r = wrapped([CC, ...LINK, '-Llib', '-lff'], { dir });
  assert.deepEqual([r.exit, r.open], [EXIT_INCOMPLETE, ['linker-script:n\uFFFD.txt']], r.out);
});

live('GNU ld is asked in the same way', () => {
  const bfd = [CC, '-fuse-ld=bfd', 'main.o', 'guard.o', '-lm', '-o', 'app'];
  // It takes no SECTIONS from a script that is not given with -T.
  for (const [script, added] of [['sym.txt', ['-Llib', '-lsym']], ['drop.txt', ['-T', 'drop.txt']]]) {
    const r = wrapped([...bfd, ...added]);
    assert.deepEqual([r.exit, r.found], [EXIT_FINDINGS, [script]], r.out);
  }
  // Exit 3 for the map alone, which is not read for GNU ld.
  const plain = wrapped(bfd);
  assert.deepEqual([plain.exit, plain.found, plain.open.filter((w) => w.startsWith('linker-script'))], [EXIT_INCOMPLETE, [], []], plain.out);
  const data = wrapped([...bfd, '-Wl,-b,binary', 'exports.js', '-Wl,-b,elf64-x86-64']);
  assert.deepEqual([data.exit, data.found, data.open.filter((w) => w.startsWith('linker-script'))], [EXIT_INCOMPLETE, [], []], data.out);
});

live('a map that is named through -Xlinker is refused before the linker runs', () => {
  const r = wrapped([CC, ...LINK, '-Xlinker', '-Map=x.map']);
  assert.equal(r.exit, EXIT_INTEGRITY, r.out);
  assert.deepEqual([existsSync(join(r.dir, 'app')), existsSync(join(r.dir, 'x.map'))], [false, false]);
});

// ── left alone ──────────────────────────────────────────────────────────────

live('ordinary links stay at exit 0, whatever texts the linker reads', () => {
  for (const command of [
    [CC, ...LINK], // libm.so and libc.so may be texts themselves
    [CC, '-fuse-ld=lld', 'main.c', 'guard.c', '-lm', '-o', 'app'],
    [CC, ...LINK, '-Llib', '-lstub'],
    [CC, ...LINK, 'lib/libstub.so'],
    [CC, ...LINK, '-Wl,--version-script=versions.map'],
    [CC, ...LINK, '-Wl,--dynamic-list=dynamic.txt'],
    [CC, ...LINK, '-Wl,--retain-symbols-file=names.txt'],
    [CC, ...LINK, '-Wl,--symbol-ordering-file=names.txt'],
    [CC, ...LINK, '-Wl,--symbol-ordering-file=demangled.txt', '-Wl,--no-warn-symbol-ordering'],
    [CC, ...LINK, '-Wl,--remap-inputs-file=remap.txt'],
    // Data that reads as a linker script from beginning to end, and data that does not.
    [CC, ...LINK, '-Wl,--format=binary', 'exports.js', 'size.conf', 'data.json', '-Wl,--format=default'],
    // Names that LLD lists in another form, and that lead to no other file.
    [CC, '-fuse-ld=lld', 'here/../main.o', './/guard.o', '-Lhere/../lib', '-lstub', '-lm', '-Wl,-rpath,$ORIGIN/../lib', '-o', 'app'],
    [CC, ...LINK, '-no-pie', '-Wl,-Ttext=0x401000'],
  ]) {
    const r = wrapped(command);
    assert.deepEqual([r.exit, r.found, r.open], [EXIT_OK, [], []], `${command.join(' ')}\n${r.out}`);
    assert.equal(r.record.observation.provenance.linkerReads.from, 'dependency-file');
    assert.equal('scripts' in r.record.observation.command && r.record.observation.command.scripts.length > 0, false);
  }
});

live('the output is what the same command links without the wrapper', () => {
  for (const added of [[], ['drop.txt']]) {
    const r = wrapped([CC, ...LINK, ...added], { forbid: false });
    const dir = lab();
    assert.equal(spawnSync(CC, [...LINK, ...added], { cwd: dir }).status, 0);
    assert.equal(sha(join(r.dir, 'app')), sha(join(dir, 'app')), added.join(' '));
  }
});

live('a caller who asks for a --dependency-file gets it, and hides nothing with it', () => {
  const asks = [CC, ...LINK, '-Llib', '-lpull', '-Wl,--dependency-file=own.d'];
  const r = wrapped(asks);
  assert.deepEqual([r.exit, r.found], [EXIT_FINDINGS, ['drop.txt']], r.out);
  const dir = lab();
  assert.equal(spawnSync(CC, asks.slice(1), { cwd: dir }).status, 0);
  assert.equal(readFileSync(join(r.dir, 'own.d'), 'utf8'), readFileSync(join(dir, 'own.d'), 'utf8'));
});

live('a list that only a configuration file asks for is written as well', () => {
  const asks = [...LINK, '--config=./own.cfg'];
  const r = wrapped([CC, ...asks]);
  assert.deepEqual([r.exit, r.found, r.open], [EXIT_OK, [], []], r.out);
  const dir = lab();
  assert.equal(spawnSync(CC, asks, { cwd: dir }).status, 0);
  assert.equal(readFileSync(join(r.dir, 'own.d'), 'utf8'), readFileSync(join(dir, 'own.d'), 'utf8'));
});

live('the caller\'s list is written into what is there, and nothing is put in its place', () => {
  const asks = (name) => [CC, ...LINK, `-Wl,--dependency-file=${name}`];
  // A pipe stands for whatever is no plain file. For /dev/null a copy would remove it.
  const dir = lab();
  const pipe = join(dir, 'pipe.d');
  assert.equal(spawnSync('mkfifo', [pipe]).status, 0);
  const fd = openSync(pipe, constants.O_RDONLY | constants.O_NONBLOCK);
  const piped = wrapped(asks('pipe.d'), { dir });
  assert.equal(piped.exit, EXIT_OK, piped.out);
  assert.match(readFileSync(fd, 'utf8'), /^app: /);
  closeSync(fd);
  assert.ok(lstatSync(pipe).isFIFO());

  const plain = lab();
  symlinkSync('real.d', join(plain, 'link.d'));
  writeFileSync(join(plain, 'real.d'), 'old', { mode: 0o600 });
  assert.equal(wrapped(asks('link.d'), { dir: plain }).exit, EXIT_OK);
  assert.ok(lstatSync(join(plain, 'link.d')).isSymbolicLink());
  assert.equal(lstatSync(join(plain, 'real.d')).mode & 0o777, 0o600);
  assert.match(readFileSync(join(plain, 'real.d'), 'utf8'), /^app: /);

  const none = wrapped(asks(''));
  assert.equal(none.exit, EXIT_OK, none.out);
  const nowhere = wrapped(asks('nodir/x.d'));
  assert.equal(nowhere.exit, EXIT_TOOL_FAILED, nowhere.out);
  assert.match(nowhere.out, /could not be written \(ENOENT\)/);
});

live('a link that fails is exit 1 and says why once', () => {
  const r = wrapped([CC, '-fuse-ld=lld', 'main.o', '-lm', '-o', 'app']);
  assert.equal(r.exit, EXIT_TOOL_FAILED, r.out);
  assert.equal(r.out.split('undefined symbol: guard').length - 1, 1, r.out);
});

// ── the list is not there, or not enough ────────────────────────────────────

live('a linker without the option links as before, and the printed command is followed instead', () => {
  const old = [CC, '-Bold', ...LINK];
  const plain = wrapped(old);
  assert.deepEqual([plain.exit, plain.found, plain.open], [EXIT_OK, [], []], plain.out);
  assert.equal(plain.out.includes('unknown argument'), false, plain.out);
  assert.equal(plain.record.observation.provenance.linkerReads.from, 'printed-command');
  assert.match(plain.out, /linker scripts looked for in the link command the driver prints: the linker wrote no --dependency-file/);
  const source = wrapped([CC, '-Bold', '-fuse-ld=lld', 'main.c', 'guard.c', '-lm', '-o', 'app']);
  assert.deepEqual([source.exit, source.found, source.open], [EXIT_OK, [], []], source.out);
  for (const [script, added] of [['drop.txt', ['drop.txt']], ['drop.txt', ['-Llib', '-lpull']], ['drop.txt', ['--config=./c.cfg']], ['text', ['-Ttext']]]) {
    const r = wrapped([...old, ...added]);
    assert.deepEqual([r.exit, r.found], [EXIT_FINDINGS, [script]], `${added.join(' ')}\n${r.out}`);
  }
});

live('a list that a failed run left behind is not read', () => {
  const r = wrapped(['./half.sh', ...LINK, '-Llib', '-lpull']);
  assert.deepEqual([r.exit, r.found], [EXIT_FINDINGS, ['drop.txt']], r.out);
  assert.equal(r.record.observation.provenance.linkerReads.from, 'printed-command');
});

live('with neither a list nor a printed command it is exit 3, and only where scripts are forbidden', () => {
  const r = wrapped(['./mute.sh', ...LINK]);
  assert.match(r.out, /linker scripts looked for on the command line only/);
  assert.deepEqual([r.exit, r.open], [EXIT_INCOMPLETE, ['linker-script:files the linker read']], r.out);
  const allowed = wrapped(['./mute.sh', ...LINK], { forbid: false });
  assert.equal(allowed.exit, EXIT_OK, allowed.out);
  assert.equal(allowed.record.observation.provenance.linkerReads.from, 'nothing');
});

live('a script that is gone or replaced after the link is exit 3, and an object the linker traced is not', () => {
  for (const [driver, why] of [['./late-rm.sh', /no longer there/], ['./late-swap.sh', /changed after the linker read it/]]) {
    const r = wrapped([driver, ...LINK, '-Llib', '-lpull']);
    assert.deepEqual([r.exit, r.open], [EXIT_INCOMPLETE, ['linker-script:drop.txt']], r.out);
    assert.match(r.record.verdict.incomplete[0].why, why);
    assert.equal(wrapped([driver, ...LINK, '-Llib', '-lpull'], { forbid: false }).exit, EXIT_OK);
  }
  const set = wrapped(['./late-link.sh', ...LINK, 'set.txt']);
  assert.deepEqual([set.exit, set.open], [EXIT_INCOMPLETE, ['linker-script:set.txt']], set.out);
  const touched = wrapped(['./late-touch.sh', ...LINK]);
  assert.deepEqual([touched.exit, touched.open], [EXIT_OK, []], touched.out);
});

live('where names may be rewritten and the driver prints no command, it is exit 3', () => {
  const mute = lab();
  writeFileSync(join(mute, 'nohash.sh'), `#!/bin/sh\nfor a in "$@"; do [ "$a" = "-###" ] && exit 1; done\nexec ${CC} "$@"\n`, { mode: 0o755 });
  const r = wrapped(['./nohash.sh', ...LINK, 'back\\slash.txt'], { dir: mute });
  assert.equal(r.exit, EXIT_INCOMPLETE, r.out);
  assert.match(r.out, /whether the linker opened each file under the name it lists could not be checked/);
  const plain = wrapped(['./nohash.sh', ...LINK, '-Wl,-rpath,$ORIGIN/../lib'], { dir: mute });
  assert.deepEqual([plain.exit, plain.open], [EXIT_OK, []], plain.out);
});

live('a policy that permits scripts records each one with its digest and is exit 0', () => {
  const r = wrapped([CC, ...LINK, '-T', 'drop.txt', 'sym.txt'], { forbid: false });
  assert.equal(r.exit, EXIT_OK, r.out);
  const digest = (name) => sha(join(r.dir, name));
  assert.deepEqual(r.record.observation.command.scripts, [
    { ref: 'drop.txt', base: 'drop.txt', seenBy: ['command-line', 'dependency-file'], namedBy: '-T', sha256: digest('drop.txt') },
    { ref: 'sym.txt', base: 'sym.txt', seenBy: ['dependency-file'], sha256: digest('sym.txt') },
  ]);
});

test('the live-scripts skip roster is reported, so a green tick cannot hide an empty run', () => {
  if (MISSING.length === 0) {
    assert.deepEqual(skippedByName, []);
    console.log(`live-scripts ran against ${CC} with lld and bfd`);
    return;
  }
  assert.ok(allowSkip, `toolchain incomplete and ${ALLOW_SKIP_VAR} unset: the cases above have already failed`);
  console.log(`live-scripts SKIPPED, authorised by ${ALLOW_SKIP_VAR}. Cases not run (${skippedByName.length}):`);
  for (const name of skippedByName) console.log(`  - ${name}`);
  assert.ok(skippedByName.length > 0, 'the skip roster is empty, which means the roster is not being filled');
});
