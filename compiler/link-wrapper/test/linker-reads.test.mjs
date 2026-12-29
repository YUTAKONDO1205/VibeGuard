// The files a link read, as the linker lists them or as the printed command names
// them, and how they are joined with the command line. No toolchain: the lists are
// what LLD 18.1.3, GNU ld 2.42 and gold wrote, shortened to a few entries.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { parseLinkCommand } from '../lib/cmdline.mjs';
import { callersDependencyFile, parseDependencyList, parsePrintedCommands, readLinkerReads } from '../lib/linker-reads.mjs';
import { joinScripts } from '../lib/scripts.mjs';
import { buildObservation } from '../lib/observe.mjs';
import { readLinkPolicy } from '../lib/policy-link.mjs';
import { verdict } from '../lib/verdict.mjs';
import { EXIT_FINDINGS, EXIT_INCOMPLETE, EXIT_OK } from '../lib/exit.mjs';
import { LINK } from '../lib/findings.mjs';
import { NEG_ARGV, SCR_ARGV, WRAPPER_PROVENANCE, LINK_ROOT, approvingPolicy, elfHeader, fixture, scratch } from './helpers.mjs';

// ── the list ────────────────────────────────────────────────────────────────

const LLD = 'app: \\\n main.o \\\n d\\ ir/a\\ b.txt \\\n a\\#b.txt \\\n a$$b.txt\n\nmain.o:\n\nd\\ ir/a\\ b.txt:\n\na\\#b.txt:\n\na$$b.txt:\n';
const BFD = 'my app: \\\n  main.o \\\n  libm.so \\\n  libm.so \\\n  d ir/a b.txt \\\n  tr \n\nmain.o:\n\nlibm.so:\n\nlibm.so:\n\nd ir/a b.txt:\n\ntr :\n';

test('the lists of the three linkers are read, one name to a line', () => {
  assert.deepEqual(parseDependencyList(LLD), ['main.o', 'd\\ ir/a\\ b.txt', 'a\\#b.txt', 'a$$b.txt']);
  // GNU ld repeats a library for every pass over it, and escapes nothing. So does gold.
  assert.deepEqual(parseDependencyList(BFD), ['main.o', 'libm.so', 'd ir/a b.txt', 'tr ']);
  assert.deepEqual(parseDependencyList('app:\n'), []);
});

test('a list that does not hold together is not read as a shorter one', () => {
  for (const [what, text] of Object.entries({
    'nothing at all': '',
    'cut short in the list': LLD.slice(0, 40),
    'cut short in the targets': LLD.slice(0, -12),
    // As both linkers write a file called "n<newline>l.txt".
    'a newline in a name': 'app: \\\n  main.o \\\n  n\nl.txt\n\nmain.o:\n\nn\nl.txt:\n',
    'a name that looks like two entries': 'app: \\\n  a \\\n  b\n\na \\\n  b:\n',
    'every name on one line': 'app: main.o guard.o\n',
  })) assert.equal(parseDependencyList(text), null, what);
});

test('an escaped name leads to the file it means', () => {
  const root = scratch('names');
  for (const name of ['sp ace.txt', 'ha#sh.txt', 'dol$lar.txt']) writeFileSync(join(root, name), 'vgx = 1;');
  const read = (listText) => readLinkerReads({ argv: ['ld.lld', 'main.o'], direct: true, root, listText }).files.map((f) => [f.raw, f.kind]);
  assert.deepEqual(read('app: \\\n sp\\ ace.txt \\\n ha\\#sh.txt \\\n dol$$lar.txt \\\n gone.txt\n'),
    [['sp ace.txt', 'script'], ['ha#sh.txt', 'script'], ['dol$lar.txt', 'script'], ['gone.txt', 'missing']]);
  assert.deepEqual(read('app: \\\n  sp ace.txt \\\n  dol$lar.txt\n'), [['sp ace.txt', 'script'], ['dol$lar.txt', 'script']]);
  // GNU ld means the name as it stands, so where both files are there, both are read.
  writeFileSync(join(root, 'dol$$lar.txt'), 'GROUP ( -lm )');
  assert.deepEqual(read('app: \\\n  dol$$lar.txt\n'), [['dol$lar.txt', 'script'], ['dol$$lar.txt', 'stub']]);
});

test('a name that is not UTF-8 is not looked up, because it could lead to another file', () => {
  const root = scratch('garbled');
  writeFileSync(join(root, 'n\uFFFD.txt'), '\x7fELF');
  assert.deepEqual(readLinkerReads({ argv: ['ld.lld', 'main.o'], direct: true, root, listText: 'app: \\\n n\uFFFD.txt\n' }).files, [{ raw: 'n\uFFFD.txt', kind: 'garbled' }]);
});

test('a file that changed after the list was written is not judged by what it holds now', () => {
  const root = scratch('changed');
  for (const [name, text] of [['stub.so', 'GROUP ( -lm )'], ['x.txt', 'vgx = 1;']]) writeFileSync(join(root, name), text);
  const { dev } = statSync(join(root, 'stub.so'));
  const kinds = (listStat) => readLinkerReads({ argv: ['ld.lld'], direct: true, root, listText: 'app: \\\n stub.so \\\n x.txt\n', listStat }).files.map((f) => f.kind);
  assert.deepEqual(kinds({ dev, mtimeMs: Date.now() + 60_000 }), ['stub', 'script']);
  // A linker script stays one, whatever it was before.
  assert.deepEqual(kinds({ dev, mtimeMs: 0 }), ['changed', 'script']);
  // Times of two filesystems say nothing about each other.
  assert.deepEqual(kinds({ dev: dev + 1, mtimeMs: 0 }), ['stub', 'script']);
});

test('a text that was linked in as data is told from one that was read as a script as well', () => {
  const root = scratch('data');
  for (const [name, text] of [['main.o', '\x7fELF'], ['a.js', 'module.exports = { a: 1 };'], ['b.json', '{"a": 1}']]) writeFileSync(join(root, name), text);
  const as = (args, traced = ['main.o', './a.js', 'b.json']) => readLinkerReads({
    argv: ['ld.lld-18', 'main.o', ...args, '-o', 'app'], direct: true, root, listText: 'app: \\\n main.o \\\n a.js \\\n b.json\n', traced,
  }).files.map((f) => f.as);
  const data = ['--format=binary', 'a.js', 'b.json', '--format=default'];
  assert.deepEqual(as(data), [undefined, 'data', 'data']);
  assert.deepEqual(as([...data, 'a.js']), [undefined, undefined, 'data']);
  // Something on the line can bring in more than could be followed.
  assert.deepEqual(as([...data, '--remap-inputs=x.o=a.js']), [undefined, 'unclear', 'unclear']);
  // What the trace does not have as an input was not linked in as data.
  assert.deepEqual(as(data, ['main.o']), [undefined, undefined, undefined]);
});

// ── the caller's own list ───────────────────────────────────────────────────

test('the dependency file the caller asked for is known in every spelling, the last one first', () => {
  const root = scratch('caller');
  writeFileSync(join(root, 'a.rsp'), '-Wl,--dependency-file=r.d\n');
  writeFileSync(join(root, 'l.rsp'), '--dependency-file=l.d\n');
  for (const [args, want] of [
    [[], null],
    [['-MF', 'x.d', '-MD'], null],
    [['-Wl,--dependency-file=x.d'], 'x.d'],
    [['-Wl,--dependency-file,x.d'], 'x.d'],
    [['-Xlinker', '--dependency-file', '-Xlinker', 'x.d'], 'x.d'],
    [['--for-linker=--dependency-file=x.d'], 'x.d'],
    [['-Wl,--dependency-file=1.d', '-Wl,--dependency-file=2.d'], '2.d'],
    [['@a.rsp'], 'r.d'],
    [['-Wl,@l.rsp'], 'l.d'],
    [['-Wl,--dependency-file=-'], null],
    [['-Wl,--dependency-file='], null],
  ]) assert.equal(callersDependencyFile(['clang-18', 'main.o', ...args], root), want, args.join(' '));
  assert.equal(callersDependencyFile(['ld.lld-18', 'main.o', '--dependency-file', 'x.d'], root), 'x.d');
  // One that only a configuration file has is in the command the driver prints.
  writeFileSync(join(root, 'driver.mjs'), `console.error(' "/usr/bin/ld.lld" "-o" "app" "main.o" "--dependency-file=c.d"');\n`);
  for (const added of ['--config=x.cfg', '-specs=x.specs']) assert.equal(callersDependencyFile([process.execPath, 'driver.mjs', added], root), 'c.d', added);
});

// ── the printed command, for a linker that writes no list ───────────────────

test('the commands of -### are read as clang and as gcc print them', () => {
  assert.deepEqual(parsePrintedCommands('Ubuntu clang version 18.1.3\nInstalledDir: /usr/bin\n "/usr/bin/ld.lld" "-o" "a b" "x\\"y\\$z" "main.o"\n'),
    [['/usr/bin/ld.lld', '-o', 'a b', 'x"y$z', 'main.o']]);
  assert.deepEqual(parsePrintedCommands("COLLECT_GCC=gcc-13\nCOLLECT_GCC_OPTIONS='-o' 'x'\n /usr/libexec/collect2 -z now \"-fuse-ld=lld\" \"d ir/a\\$b\" \"\" -lgcc\n"),
    [['/usr/libexec/collect2', '-z', 'now', '-fuse-ld=lld', 'd ir/a$b', '', '-lgcc']]);
});

test('without a list, the command of the linker itself is followed: inputs, -l, and what a script names', () => {
  const root = scratch('printed');
  mkdirSync(join(root, 'lib'));
  const put = (name, text) => writeFileSync(join(root, name), text, 'latin1');
  put('main.o', '\x7fELF'); put('data.bin', 'SECTIONS { }'); put('t.txt', 'GROUP ( -lm )');
  put('lib/libfoo.so', 'GROUP ( ./pulled.txt )'); put('pulled.txt', 'vgx = 1;');
  const read = (...args) => {
    const r = readLinkerReads({ argv: ['ld.lld-18', ...args], direct: true, root, listText: null });
    return { ...r, files: r.files.map((f) => [f.raw.slice(root.length + 1).replace(/^\.\//, '').replace(/^lib\/\.\//, 'lib/'), f.kind, ...(f.asScript ? ['asScript'] : [])]) };
  };
  const linked = read('main.o', '-L', 'lib', '-lfoo', '-o', 'app');
  assert.equal(linked.from, 'printed-command');
  assert.match(linked.why, /wrote no --dependency-file/);
  assert.deepEqual(linked.open, []);
  assert.deepEqual(linked.files.filter(([, kind]) => kind !== 'missing'), [['main.o', 'object'], ['lib/libfoo.so', 'stub'], ['pulled.txt', 'script']]);
  // Named by -T, it is a script even if it is only a stub. Data is not an input to judge.
  assert.deepEqual(read('main.o', '-T', 't.txt', '--format=binary', 'data.bin').files, [['main.o', 'object'], ['t.txt', 'stub', 'asScript']]);
  assert.deepEqual(read('main.o', '-lnowhere').open, ['the library -lnowhere is in none of the directories of the command']);
  assert.match(read('main.o', '--remap-inputs=a.o=b.txt').open[0], /replaces the files/);
});

test('what the printed command leads to and could not be followed is said', () => {
  const root = scratch('lost');
  const put = (name, text) => writeFileSync(join(root, name), text, 'latin1');
  put('main.o', '\x7fELF');
  for (let i = 1; i < 12; i += 1) put(`n${i}.txt`, `GROUP ( ./n${i + 1}.txt )`);
  put('n12.txt', 'vgx = 1;'); put('x.txt', 'vgx = 1;');
  put('nul.so', '/* \0 */ GROUP ( ./x.txt )'); put('gone.so', 'GROUP ( ./nothere.txt )'); put('ff.so', 'INPUT("./n\xff.txt")');
  const openOf = (...args) => readLinkerReads({ argv: ['ld.lld-18', 'main.o', ...args], direct: true, root, listText: null }).open;
  assert.deepEqual(openOf('n4.txt'), []);
  assert.match(openOf('n1.txt').join(), /nested too deeply/);
  assert.match(openOf('nul.so').join(), /nul\.so is not an object file/);
  assert.match(openOf('gone.so').join(), /gone\.so names nothere\.txt, which was not found/);
  assert.match(openOf('ff.so').join(), /ff\.so names .*, which was not found/);
});

test('the driver is asked for its command, and the LTO plugin gcc adds to every link leaves nothing open', () => {
  const root = scratch('driver');
  const put = (name, text) => writeFileSync(join(root, name), text, 'latin1');
  put('main.o', '\x7fELF'); put('x.txt', 'vgx = 1;');
  // As gcc 13.3 prints a link, with one input that only a specs file knows.
  put('driver.mjs', `if (process.argv.at(-1) !== '-###') process.exit(1);
console.error("COLLECT_GCC=gcc-13\\n /usr/libexec/collect2 -plugin /usr/libexec/liblto_plugin.so \\"-plugin-opt=/usr/libexec/lto-wrapper\\" -plugin-opt=-pass-through=-lc -m elf_x86_64 -o app main.o -T x.txt");\n`);
  const r = readLinkerReads({ argv: [process.execPath, 'driver.mjs', 'main.o'], direct: false, root, listText: null });
  assert.deepEqual([r.from, r.open], ['printed-command', []]);
  assert.deepEqual(r.files.map((f) => [f.kind, f.asScript === true]).sort(), [['object', false], ['script', true]]);
  assert.equal(readLinkerReads({ argv: [process.execPath, 'gone.mjs'], direct: false, root, listText: null }).from, 'nothing');
  // Two links, and no way to tell which of them this one is about.
  put('two.mjs', `console.error(' "/usr/bin/ld.lld" "main.o"\\n "/usr/bin/ld.lld" "x.txt"');\n`);
  assert.equal(readLinkerReads({ argv: [process.execPath, 'two.mjs'], direct: false, root, listText: null }).from, 'nothing');
});

// ── the two readings together ───────────────────────────────────────────────

const join2 = (args, files, { inputs = [], from = 'dependency-file', open = [] } = {}) => joinScripts({
  named: parseLinkCommand(['clang-18', ...args]).scripts, reads: { from, files, open }, inputs, root: LINK_ROOT,
});
const file = (raw, kind, more = {}) => ({ raw, kind, ...more });

test('one script seen on the line and in the list is one script', () => {
  assert.deepEqual(join2(['-T', './x.txt', 'main.o'], [file('main.o', 'object'), file('x.txt', 'script', { sha256: 'd' })]).scripts,
    [{ ref: 'x.txt', base: 'x.txt', seenBy: ['command-line', 'dependency-file'], namedBy: '-T', sha256: 'd' }]);
  // Found in an -L directory, so the list has another path for it.
  assert.deepEqual(join2(['-Llib', '-T', 'x.ld'], [file('lib/x.ld', 'script')]).scripts.map((s) => [s.ref, s.seenBy.length]), [['lib/x.ld', 2]]);
  assert.deepEqual(join2(['-T', 'x', '-Wl,-T,x'], [file('x', 'script')]).scripts.length, 1);
  // A name that only ends in the same letters is another file.
  assert.deepEqual(join2(['-T', 'x.ld'], [file('lib/max.ld', 'stub')]).scripts, [{ ref: 'x.ld', base: 'x.ld', seenBy: ['command-line'], namedBy: '-T' }]);
});

test('a script that only the list has is a script, and one that only the line has stays one', () => {
  assert.deepEqual(join2(['main.o'], [file('main.o', 'object'), file('y.txt', 'script')]).scripts, [{ ref: 'y.txt', base: 'y.txt', seenBy: ['dependency-file'] }]);
  assert.deepEqual(join2(['-T', 'x'], []).scripts, [{ ref: 'x', base: 'x', seenBy: ['command-line'], namedBy: '-T' }]);
});

test('-T names a script even when the file is only a stub; the suffix of an input does not', () => {
  assert.equal(join2(['-T', 'x.ld'], [file('x.ld', 'stub')]).scripts.length, 1);
  // The same where only the printed command has the -T.
  assert.deepEqual(join2(['main.o'], [file('x.ld', 'stub', { asScript: true })], { from: 'printed-command' }).scripts.map((s) => s.ref), ['x.ld']);
  for (const kind of ['stub', 'object', 'list', 'empty']) assert.deepEqual(join2(['x.ld'], [file('x.ld', kind)]).scripts, [], kind);
  assert.equal(join2(['x.ld'], [file('x.ld', 'script')]).scripts.length, 1);
});

test('what could not be judged is said, unless it is gone and the trace of LLD has it as an input', () => {
  for (const [kind, excused] of [['missing', true], ['unreadable', true], ['changed', true], ['partial', false], ['unknown', false], ['garbled', false]]) {
    const r = join2(['main.o'], [file('tmp/t', kind)]);
    assert.deepEqual([r.scripts, r.unread.map((u) => u.what)], [[], ['tmp/t']], kind);
    assert.deepEqual(join2(['main.o'], [file('tmp/t', kind)], { inputs: ['./tmp/t'] }).unread.length, excused ? 0 : 1, kind);
  }
  assert.deepEqual(join2([], [], { open: ['no command'] }).unread, [{ what: 'files the linker read', why: 'no command' }]);
});

test('data is no script whatever it holds, and what may have been both is said to be open', () => {
  for (const kind of ['script', 'partial', 'unknown']) {
    assert.deepEqual(join2(['x.ld'], [file('x.ld', kind, { as: 'data' })]), { scripts: [], unread: [] }, kind);
    const r = join2([], [file('x', kind, { as: 'unclear' })]);
    assert.deepEqual([r.scripts, r.unread.map((u) => u.what)], [[], ['x']], kind);
    assert.match(r.unread[0].why, /as data, and whether it read it as a linker script as well/);
  }
  assert.equal(join2([], [file('x', 'script')], { inputs: ['x'] }).scripts.length, 1);
});

test('of two files that have one path in the record, the script is kept', () => {
  const both = [file('a/b', 'stub'), file('a\\b', 'script')];
  for (const files of [both, both.slice().reverse()]) assert.deepEqual(join2([], files).scripts.map((s) => s.ref), ['a/b']);
  assert.equal(join2([], [file('a/b', 'unknown'), file('a\\b', 'stub')]).unread.length, 1);
});

// ── the verdict ─────────────────────────────────────────────────────────────

function judge(stem, argv, linkerReads, extra = {}) {
  const observation = buildObservation({
    linkRoot: LINK_ROOT, argv, mapText: fixture(`${stem}.map.txt`), mapProvenance: WRAPPER_PROVENANCE, traceText: fixture(`${stem}.trace`),
    artifactPath: `${LINK_ROOT}/${stem}.bin`, artifactBytes: elfHeader('neg.elfhdr.hex'), linkerReads,
  });
  return { observation, ...verdict({ observation, policyResult: readLinkPolicy(approvingPolicy(extra)) }) };
}
const reads = (files, more = {}) => ({ from: 'dependency-file', files, open: [], ...more });

test('a script from the list is VG-LINK-004 and the finding says how it came in', () => {
  const v = judge('neg', NEG_ARGV, reads([file('main.o', 'object'), file('lib/libfoo.so', 'stub'), file('drop.txt', 'script')]));
  assert.equal(v.exitCode, EXIT_FINDINGS);
  assert.deepEqual(v.findings.map((f) => [f.id, f.where.path]), [[LINK.LINKER_SCRIPT_USED, 'drop.txt']]);
  assert.match(v.findings[0].detail, /the linker lists it .* no option of the command line names it/);
  const named = judge('neg', [...NEG_ARGV, '-Xlinker', '--script=drop.txt'], reads([file('drop.txt', 'script')]));
  assert.match(named.findings.map((f) => f.detail).join('\n'), /"drop\.txt" \(named by -Xlinker --script\)/);
});

test('a file that could not be judged is exit 3 where scripts are forbidden and nothing where they are not', () => {
  const list = reads([file('main.o', 'object'), file('tmp/gone.txt', 'missing', { error: 'ENOENT' })]);
  const v = judge('neg', NEG_ARGV, list);
  assert.equal(v.exitCode, EXIT_INCOMPLETE);
  assert.deepEqual(v.incomplete.map((i) => i.what), ['linker-script:tmp/gone.txt']);
  const allowed = judge('neg', NEG_ARGV, list, { forbidLinkerScripts: false });
  assert.equal(allowed.exitCode, EXIT_OK);
  assert.deepEqual(allowed.observation.command.scriptsUnread.map((u) => u.what), ['tmp/gone.txt']);
});

test('only the trace of LLD excuses a file: GNU ld traces the scripts it was given as an input too', () => {
  const unread = (stem) => (buildObservation({
    linkRoot: LINK_ROOT, argv: NEG_ARGV, mapText: fixture(`${stem}.map.txt`), mapProvenance: WRAPPER_PROVENANCE,
    traceText: `${fixture(`${stem}.trace`)}gone.txt\n`, linkerReads: reads([file('gone.txt', 'missing')]),
  }).command.scriptsUnread ?? []).map((u) => u.what);
  assert.deepEqual([unread('neg'), unread('org-crypto-bfd')], [[], ['gone.txt']]);
});

test('a policy that permits scripts gets each of them in the record', () => {
  const v = judge('neg', NEG_ARGV, reads([file('drop.txt', 'script', { sha256: 'd' })]), { forbidLinkerScripts: false });
  assert.equal(v.exitCode, EXIT_OK);
  assert.deepEqual(v.decisions.filter((d) => d.kind === 'linker-script').map((d) => [d.ref, d.allowed]), [['drop.txt', true]]);
  assert.deepEqual(v.observation.command.scripts, [{ ref: 'drop.txt', base: 'drop.txt', seenBy: ['dependency-file'], sha256: 'd' }]);
});

test('the record says how the scripts were looked for, and only when the linker was asked', () => {
  const asked = judge('neg', NEG_ARGV, reads([file('main.o', 'object')])).observation;
  assert.deepEqual(asked.provenance.linkerReads, { from: 'dependency-file', files: 1 });
  assert.equal('scriptsUnread' in asked.command, false);
  const other = judge('neg', NEG_ARGV, reads([], { from: 'printed-command', why: 'no list' })).observation;
  assert.deepEqual(other.provenance.linkerReads, { from: 'printed-command', why: 'no list', files: 0 });
  const plain = judge('scr', SCR_ARGV, null).observation;
  assert.equal('linkerReads' in plain.provenance, false);
  assert.deepEqual(plain.command.scripts, [{ ref: 'extra.ld', base: 'extra.ld' }]);
});
