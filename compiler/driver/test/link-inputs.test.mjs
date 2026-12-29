// A link of native objects has no pass pipeline, and a link of bitcode has one
// that nobody read. These tests are about telling the two apart.
//
// The first half writes the bytes itself, so it runs without a toolchain and on
// Windows. Every file there is named to mislead: the classifier must answer from
// the content. The second half drives the real compiler through the driver, for
// the exit codes a build system sees.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { expandResponseFiles, normalise, tokenizeResponseFile } from '../lib/cmdline.mjs';
import { classifyLink, compilerBoundTokens, linkerBoundTokens, programKind } from '../lib/link-inputs.mjs';
import { checkPlugins } from '../plugin-integrity/integrity.mjs';
import {
  CC_BIN, CLANG, CXX_BIN, evidenceRecords, liveBuildSkipReason, makeFixture, runClang, runDriver, whichOrNull,
} from './helpers.mjs';

const ELF = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]), Buffer.alloc(56)]);
const BITCODE = Buffer.concat([Buffer.from([0x42, 0x43, 0xc0, 0xde]), Buffer.alloc(60)]);
const WRAPPED = Buffer.concat([Buffer.from([0xde, 0xc0, 0x17, 0x0b]), Buffer.alloc(60)]);

const header = (name, size) => Buffer.from(
  `${name.padEnd(16)}${'0'.padEnd(12)}${'0'.padEnd(6)}${'0'.padEnd(6)}${'644'.padEnd(8)}${String(size).padEnd(10)}\`\n`, 'latin1');
const pad = (b) => (b.length % 2 ? Buffer.concat([b, Buffer.from('\n')]) : b);
/** An archive as BSD ar or a careless tool writes it: the names stand in the headers. */
const plainArchive = (...members) => Buffer.concat([Buffer.from('!<arch>\n', 'latin1'),
  ...members.flatMap(([name, data]) => [header(name, data.length), pad(data)])]);

/**
 * A relocatable ELF object whose only section asks lld for `libs`, as
 * `#pragma comment(lib, ...)` does. `counted: false` leaves the number of sections
 * out of the header, as it is when there are too many of them for it.
 */
function objectAskingFor(libs, { wide = true, little = true, counted = true } = {}) {
  const names = Buffer.from(libs.map((l) => `${l}\0`).join(''), 'latin1');
  const [head, entry] = wide ? [64, 64] : [52, 40];
  const put = (b, value, at, bytes) => { if (little) b.writeUIntLE(value, at, bytes); else b.writeUIntBE(value, at + (bytes === 6 ? 2 : 0), bytes); };
  // A word is written in six of its eight bytes, which is all that writeUInt takes.
  const word = (b, value, at64, at32) => put(b, value, wide ? at64 : at32, wide ? 6 : 4);
  const h = Buffer.alloc(head);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, wide ? 2 : 1, little ? 1 : 2, 1, 0]).copy(h);
  put(h, 1, 16, 2);
  word(h, head, 40, 32);
  put(h, entry, wide ? 58 : 46, 2);
  put(h, counted ? 2 : 0, wide ? 60 : 48, 2);
  const first = Buffer.alloc(entry);
  if (!counted) word(first, 2, 32, 20);
  const section = Buffer.alloc(entry);
  put(section, 0x6fff4c04, 4, 4);
  word(section, head + 2 * entry, 24, 16);
  word(section, names.length, 32, 20);
  return Buffer.concat([h, first, section, names]);
}

const u16 = (...n) => { const b = Buffer.alloc(2 * n.length); n.forEach((x, i) => b.writeUInt16LE(x, 2 * i)); return b; };
const u32 = (...n) => { const b = Buffer.alloc(4 * n.length); n.forEach((x, i) => b.writeUInt32LE(x, 4 * i)); return b; };

/** A COFF object for `machine` with one section, `.drectve`, that holds `options`. */
function coffObject(options = '', { machine = 0x8664, wide = false, optional = 0 } = {}) {
  const text = Buffer.from(options, 'latin1');
  const head = wide
    ? Buffer.concat([u16(0, 0xffff, 2, machine), u32(0), Buffer.from('c7a1bad1eebaa94baf20faf66aa4dcb8', 'hex'), u32(0, 0, 0, 0, 1, 0, 0)])
    : Buffer.concat([u16(machine, 1), u32(0, 0, 0), u16(optional, 0), Buffer.alloc(optional)]);
  const section = Buffer.concat([Buffer.from('.drectve'), u32(0, 0, text.length, head.length + 40, 0, 0, 0, 0)]);
  return Buffer.concat([head, section, text]);
}

/** A Mach-O file with one load command for each list of linker options. */
function machObject(options = [], { wide = true, type = 1 } = {}) {
  const commands = options.map((list) => {
    const text = Buffer.from(list.map((o) => `${o}\0`).join(''), 'latin1');
    const padded = Buffer.concat([text, Buffer.alloc((8 - ((12 + text.length) % 8)) % 8)]);
    return Buffer.concat([u32(0x2d, 12 + padded.length, list.length), padded]);
  });
  // Another command in front, so that the second one is only found by its length.
  const all = Buffer.concat([u32(0x32, 24, 1, 0, 0, 0), ...commands]);
  return Buffer.concat([u32(wide ? 0xfeedfacf : 0xfeedface, 0x01000007, 3, type, 1 + commands.length, all.length, 0), wide ? u32(0) : u32(), all]);
}

/** One file that holds each of `slices`, as lipo writes it. */
function fatFile(...slices) {
  const be = (...n) => u32(...n).swap32();
  let at = 8 + 20 * slices.length;
  const table = slices.map((data) => { const entry = be(0x01000007, 3, at, data.length, 0); at += data.length; return entry; });
  return Buffer.concat([be(0xcafebabe, slices.length), ...table, ...slices]);
}
const WASM = Buffer.concat([Buffer.from('\0asm'), u32(1)]);
const DLL = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(58), u32(64), Buffer.from('PE\0\0')]);
const IMPORT = Buffer.concat([u16(0, 0xffff, 0, 0x8664), Buffer.alloc(12), Buffer.from('f\0f.dll\0')]);

/** A GNU archive with a symbol table and a name table in front, as ar writes it. */
function archive(members, { thin = false } = {}) {
  const names = members.map((m) => `${m.name}/\n`).join('');
  const at = members.map((m, i) => members.slice(0, i).reduce((n, x) => n + x.name.length + 2, 0));
  const table = Buffer.from(names, 'latin1');
  const out = [Buffer.from(thin ? '!<thin>\n' : '!<arch>\n', 'latin1')];
  out.push(header('/', 4), Buffer.alloc(4));
  out.push(header('//', table.length), pad(table));
  members.forEach((m, i) => {
    out.push(header(`/${at[i]}`, m.data.length));
    if (!thin) out.push(pad(m.data));
  });
  return Buffer.concat(out);
}

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'vg-link-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return {
    dir,
    put: (name, data) => { writeFileSync(join(dir, name), data); return name; },
    kind: (...argv) => classifyLink({ argv, cwd: dir }).kind,
    full: (...argv) => classifyLink({ argv, cwd: dir }),
    // What the caller sees once it has read the commands from the compiler.
    by: (linker, ...argv) => classifyLink({ argv, cwd: dir, linkCommands: [[linker, ...argv]] }).kind,
    byFull: (linker, ...argv) => classifyLink({ argv, cwd: dir, linkCommands: [[linker, ...argv]] }),
  };
}

// ── Content, not names ─────────────────────────────────────────────────────

test('two native objects and an output are a link of native objects', (t) => {
  const s = scratch(t);
  s.put('a.o', ELF); s.put('b.o', ELF);
  const r = s.full('a.o', 'b.o', '-o', 'app');
  assert.equal(r.kind, 'native-objects', r.reason);
  assert.deepEqual(r.uninspected, []);
  assert.ok(!r.reason.includes(s.dir), 'a reason reaches the record and may hold no absolute path');
});

test('bitcode is lto whatever it is called, and both magics count', (t) => {
  const s = scratch(t);
  s.put('a.o', ELF); s.put('looks-native.o', BITCODE); s.put('wrapped.o', WRAPPED);
  assert.equal(s.kind('a.o', 'looks-native.o', '-o', 'app'), 'lto');
  assert.equal(s.kind('a.o', 'wrapped.o', '-o', 'app'), 'lto');
  // The control for the pair above: the same line without the bitcode.
  assert.equal(s.kind('a.o', '-o', 'app'), 'native-objects');
});

test('a native object with an unusual name is still native', (t) => {
  const s = scratch(t);
  s.put('payload', ELF); s.put('mod.ko', ELF);
  assert.equal(s.kind('payload', 'mod.ko', '-o', 'app'), 'native-objects');
});

test('every member of an archive is read', (t) => {
  const s = scratch(t);
  s.put('a.o', ELF);
  s.put('good.a', archive([{ name: 'one-with-a-long-name.o', data: ELF }, { name: 'two.o', data: ELF }]));
  // The bitcode is last, so reading only the first member would miss it.
  s.put('mixed.a', archive([{ name: 'one.o', data: ELF }, { name: 'two.o', data: BITCODE }]));
  s.put('odd.a', archive([{ name: 'one.o', data: ELF }, { name: 'notes.txt', data: Buffer.from('hello world!') }]));
  assert.equal(s.kind('a.o', 'good.a'), 'native-objects');
  assert.equal(s.kind('a.o', 'mixed.a'), 'lto');
  assert.match(s.full('a.o', 'mixed.a').reason, /mixed\.a.*two\.o/);
  assert.equal(s.kind('a.o', 'odd.a'), 'unknown');
  // Whatever cannot be read stands in front of the bitcode, and lld links both.
  const notes = { name: 'README', data: Buffer.from('hello world!') };
  s.put('behind.a', archive([notes, { name: 'two.o', data: BITCODE }]));
  s.put('t.a', archive([{ name: 'gone.o', data: ELF }, { name: 'two.o', data: ELF }], { thin: true })); s.put('two.o', BITCODE);
  for (const f of ['behind.a', 't.a']) assert.equal(s.kind('a.o', f), 'lto', f);
  s.put('cut.a', Buffer.concat([archive([notes, { name: 'two.o', data: ELF }]), Buffer.from('no header')]));
  assert.equal(s.kind('a.o', 'cut.a'), 'unknown');
});

test('the objects of every linker clang starts are machine code by their headers', (t) => {
  const s = scratch(t);
  for (const machine of [0x14c, 0x1c4, 0x8664, 0xaa64, 0xa641, 0xa64e]) {
    for (const wide of [false, true]) s.put(`coff-${machine}-${wide}.o`, coffObject('', { machine, wide }));
  }
  s.put('import.o', IMPORT); s.put('x.dll', DLL); s.put('x.wasm', WASM);
  s.put('macho.o', machObject()); s.put('macho32.o', machObject([], { wide: false })); s.put('dylib.o', machObject([], { type: 6 }));
  s.put('fat.o', fatFile(machObject(), archive([{ name: 'm.o', data: machObject() }])));
  const files = readdirSync(s.dir);
  assert.equal(files.length, 19);
  for (const f of files) {
    assert.equal(s.kind(f), 'native-objects', f);
    s.put('x.a', archive([{ name: 'm.o', data: readFileSync(join(s.dir, f)) }]));
    assert.equal(s.kind('x.a'), f === 'fat.o' ? 'unknown' : 'native-objects', `${f} in an archive`);
  }
  // The same bytes with something missing, or with something else behind the magic.
  const coff = coffObject('');
  const short = fatFile(machObject());
  short.writeUInt32BE(40, 20);
  for (const [name, bytes] of Object.entries({
    'a COFF header alone': coff.subarray(0, 20),
    'a COFF header cut short': coff.subarray(0, 10),
    'an unknown machine': coffObject('', { machine: 0x8663 }),
    'a wide header of another kind': Buffer.concat([coffObject('', { wide: true }).subarray(0, 12), Buffer.alloc(100)]),
    'an import for an unknown machine': Buffer.concat([u16(0, 0xffff, 0, 1), IMPORT.subarray(8)]),
    'MZ and no PE': Buffer.concat([DLL.subarray(0, 64), Buffer.from('NE\0\0')]),
    'WebAssembly of another version': Buffer.concat([Buffer.from('\0asm'), u32(2)]),
    'a Mach-O cut short': machObject([['-lm']]).subarray(0, 60),
    'a Mach-O whose command has no length': Buffer.concat([machObject().subarray(0, 32), u32(0x32, 0, 0, 0, 0, 0)]),
    'a Mach-O whose command is too long': Buffer.concat([machObject().subarray(0, 32), u32(0x32, 32, 1, 0, 0, 0)]),
    'a big-endian Mach-O': Buffer.from('feedfacf0000000000000000', 'hex'),
    'a Java class': Buffer.concat([Buffer.from('cafebabe00000034', 'hex'), Buffer.alloc(2000, 7)]),
    'a fat file with nothing in it': Buffer.from('cafebabe00000000', 'hex'),
    'a fat file whose slice is cut short': short,
    'a fat file whose slice is outside': fatFile(machObject()).subarray(0, 60),
    'a fat file with something else in it': fatFile(machObject(), Buffer.from('hello world, this is text')),
    'a fat file in a fat file': fatFile(fatFile(machObject())),
  })) {
    s.put('x.o', bytes);
    assert.equal(s.kind('x.o'), 'unknown', name);
  }
  for (const [name, bytes] of Object.entries({
    'bitcode in a fat file': fatFile(machObject(), BITCODE),
    'an archive of bitcode in a fat file': fatFile(machObject(), archive([{ name: 'm.o', data: ELF }, { name: 'n.o', data: BITCODE }])),
  })) {
    s.put('x.o', bytes);
    assert.equal(s.kind('x.o'), 'lto', name);
  }
});

test('an odd-sized member does not shift the ones after it', (t) => {
  const s = scratch(t);
  s.put('odd.a', archive([{ name: 'one.o', data: Buffer.concat([ELF, Buffer.from([1])]) }, { name: 'two.o', data: BITCODE }]));
  assert.equal(s.kind('odd.a'), 'lto');
});

test('BSD long names sit in front of the member and are skipped', (t) => {
  const s = scratch(t);
  const name = Buffer.from('a-rather-long-name.o', 'latin1');
  const bsd = (data) => Buffer.concat([Buffer.from('!<arch>\n'), header(`#1/${name.length}`, name.length + data.length), name, data]);
  s.put('n.a', bsd(ELF)); s.put('b.a', bsd(BITCODE));
  assert.equal(s.kind('n.a'), 'native-objects');
  assert.equal(s.kind('b.a'), 'lto');
});

test('a thin archive is read through the files it names, relative to itself', (t) => {
  const s = scratch(t);
  mkdirSync(join(s.dir, 'lib'));
  s.put('lib/n.o', ELF); s.put('lib/b.o', BITCODE);
  s.put('lib/native.a', archive([{ name: 'n.o', data: ELF }], { thin: true }));
  s.put('lib/bitcode.a', archive([{ name: 'n.o', data: ELF }, { name: 'b.o', data: BITCODE }], { thin: true }));
  s.put('lib/gone.a', archive([{ name: 'missing.o', data: ELF }], { thin: true }));
  assert.equal(s.kind('lib/native.a'), 'native-objects');
  assert.equal(s.kind('lib/bitcode.a'), 'lto');
  assert.equal(s.kind('lib/gone.a'), 'unknown');
  // The tables stand in front. Behind a member, `/` is not one to step over.
  s.put('lib/late.a', Buffer.concat([archive([{ name: 'n.o', data: ELF }], { thin: true }), header('/', 8), Buffer.alloc(8)]));
  assert.equal(s.kind('lib/late.a'), 'unknown');
});

test('an archive that is cut short is unknown', (t) => {
  const s = scratch(t);
  const whole = archive([{ name: 'one.o', data: ELF }, { name: 'two.o', data: ELF }]);
  s.put('cut.a', whole.subarray(0, whole.length - 20));
  s.put('junk.a', Buffer.concat([whole, Buffer.from('trailing bytes that are no header at all, sixty of them or more')]));
  assert.equal(s.kind('cut.a'), 'unknown');
  assert.equal(s.kind('junk.a'), 'unknown');
});

test('a linker script is read for the files it pulls in', (t) => {
  const s = scratch(t);
  mkdirSync(join(s.dir, 'lib'));
  s.put('a.o', ELF); s.put('lib/n.o', ELF); s.put('lib/b.o', BITCODE);
  s.put('lib/libnative.so', '/* GNU ld script */\nOUTPUT_FORMAT(elf64-x86-64)\nGROUP ( n.o AS_NEEDED ( n.o ) )\n');
  s.put('lib/libbit.so', 'INPUT(n.o, "b.o")\n');
  s.put('lib/libgone.so', 'INPUT ( nowhere.o )\n');
  s.put('layout.ld', 'SECTIONS { .text : { *(.text) } }\n');
  assert.equal(s.kind('a.o', 'lib/libnative.so'), 'native-objects');
  assert.equal(s.kind('a.o', '-Llib', '-lnative'), 'native-objects');
  assert.equal(s.kind('a.o', '-Llib', '-lbit'), 'lto');
  assert.equal(s.kind('a.o', 'lib/libgone.so'), 'unknown');
  assert.equal(s.kind('a.o', '-T', 'layout.ld'), 'native-objects');
  assert.equal(s.kind('a.o', '-Wl,-T,lib/libbit.so'), 'lto');
});

test('text that names no file adds nothing, and what is neither text nor code is unknown', (t) => {
  const s = scratch(t);
  s.put('a.o', ELF);
  // The linkers read text as a script: they take the first two and fail on the
  // rest. None of the four can bring a pass pipeline in.
  s.put('sym.ld', 'zed = 0x1234;\nPROVIDE(input = zed);\n'); s.put('empty.o', '');
  s.put('notes.o', 'just some words\n'); s.put('ir.o', 'define i32 @main() { ret i32 0 }\n');
  for (const f of ['sym.ld', 'empty.o', 'notes.o', 'ir.o']) assert.equal(s.kind('a.o', f), 'native-objects', f);
  s.put('coff.o', Buffer.from([0x64, 0x86, 1, 0, 0, 0, 0, 0, 9, 9]));
  for (const f of ['coff.o', 'not-there.o']) assert.equal(s.kind('a.o', f), 'unknown', f);
});

test('a script is read by the linker\'s own rules for strings and comments', (t) => {
  const s = scratch(t);
  s.put('a.o', ELF); s.put('n.o', ELF); s.put('b.o', BITCODE);
  mkdirSync(join(s.dir, 'odd'));
  const script = (text) => { s.put('x.ld', text); return s.kind('a.o', 'x.ld'); };
  // A comment mark in a string is not a comment, and a quote in a comment is not a string.
  assert.equal(script('x = "/*"; INPUT(b.o) y = "*/";\n'), 'lto');
  assert.equal(script('/* " */ INPUT(b.o) /* " */\n'), 'lto');
  assert.equal(script('# "\nINPUT(b.o)\n# "\n'), 'lto');
  assert.equal(script('INCLUDE inner.ld\n'), 'unknown');
  s.put('inner.ld', 'GROUP(AS_NEEDED("b.o"))\n');
  assert.equal(script('INCLUDE inner.ld\n'), 'lto');
  assert.equal(script('INCLUDE "inner.ld"\n'), 'lto');
  assert.equal(script('STARTUP(b.o)\n'), 'lto');
  // The controls: what is commented out is not pulled in, and neither is a word.
  assert.equal(script('/* INPUT(b.o) */ INPUT(n.o)\n'), 'native-objects');
  assert.equal(script('# INPUT(b.o)\nINPUT(n.o)\n'), 'native-objects');
  assert.equal(script('INPUT_SECTION_FLAGS = 1; x = "b.o";\n'), 'native-objects');
  for (const open of ['INPUT(n.o) /* ', 'INPUT(n.o) "', 'INPUT(n.o']) assert.equal(script(`${open}\n`), 'unknown', open);
});

test('SEARCH_DIR and the sysroot move the lookups', (t) => {
  const s = scratch(t);
  for (const d of ['far', 'root', 'root/lib']) mkdirSync(join(s.dir, d));
  s.put('a.o', ELF);
  s.put('far/libh.a', archive([{ name: 'h.o', data: BITCODE }]));
  s.put('dirs.ld', 'SEARCH_DIR(far)\n');
  assert.equal(s.kind('a.o', 'dirs.ld', '-lh'), 'lto');
  assert.equal(s.kind('a.o', '-lh', '-T', 'dirs.ld'), 'lto');

  // In a script, a leading `=` and an absolute path under --sysroot are both the sysroot's.
  s.put('root/lib/libr.a', archive([{ name: 'r.o', data: BITCODE }]));
  s.put('root/lib/n.o', ELF);
  assert.equal(s.kind('--sysroot=root', 'a.o', '-L=/lib', '-lr'), 'lto');
  assert.equal(s.kind('--sysroot', 'root', 'a.o', '-Wl,-L=/lib', '-lr'), 'lto');
  assert.equal(s.kind('-Wl,--sysroot,root', 'a.o', '-Wl,-L=/lib', '-lr'), 'lto');
  assert.equal(s.by('ld.lld', '--sysroot', 'root', 'a.o', '-L=/lib', '-lr'), 'lto');
  // The value of another option, or the sysroot: the libraries are looked up in one of the two.
  mkdirSync(join(s.dir, 'lib')); s.put('lib/libr.a', archive([{ name: 'r.o', data: ELF }]));
  assert.equal(s.kind('a.o', '-L=/lib', '-lr'), 'native-objects');
  for (const o of ['--sysroot=root', '--sysroot,root']) assert.equal(s.kind(`-Wl,-soname,${o}`, 'a.o', '-Llib', '-lr'), 'unknown', o);
  s.put('dirs.ld', 'SEARCH_DIR("=/lib")\n');
  assert.equal(s.kind('--sysroot=root', 'a.o', 'dirs.ld', '-lr'), 'lto');
  for (const name of ['/lib/libr.a', '=/lib/libr.a', '$SYSROOT/lib/libr.a']) {
    s.put('root/lib/libs.so', `GROUP ( ${name} )\n`);
    assert.equal(s.kind('--sysroot=root', 'a.o', '-Lroot/lib', '-ls'), 'lto', name);
    s.put('root/lib/libs.so', `GROUP ( ${name.replace('libr.a', 'n.o')} )\n`);
    assert.equal(s.kind('--sysroot=root', 'a.o', '-Lroot/lib', '-ls'), 'native-objects', name);
  }
});

test('-T is looked up in the -L directories too, and an address is no script', (t) => {
  const s = scratch(t);
  mkdirSync(join(s.dir, 'ld'));
  s.put('a.o', ELF); s.put('b.o', BITCODE); s.put('ld/z.ld', 'INPUT(b.o)\n'); s.put('ld/y.ld', 'zed = 1;\n');
  assert.equal(s.kind('a.o', '-Lld', '-T', 'z.ld'), 'lto');
  assert.equal(s.kind('a.o', '-Lld', '-Wl,-dT,z.ld'), 'lto');
  assert.equal(s.kind('a.o', '-Lld', '-Ty.ld'), 'native-objects');
  assert.equal(s.kind('a.o', '-T', 'z.ld'), 'unknown', 'a script that is nowhere');
  assert.equal(s.kind('a.o', '-Wl,-Ttext=0x1000,-Tdata,0x2000'), 'native-objects');
  for (const o of ['-dT,ld/z.ld', '--script,ld/z.ld', '--script=ld/z.ld', '--default-script=ld/z.ld', '---script=ld/z.ld']) {
    assert.equal(s.kind('a.o', `-Wl,${o}`), 'lto', o);
  }
  assert.equal(s.kind('a.o', '-T', '/dev/null'), 'native-objects', 'an empty script');
});

test('what cannot be followed to its end is unknown', (t) => {
  const s = scratch(t);
  s.put('a.o', ELF); s.put('b.o', BITCODE);
  // Each script names the next one, and the last the bitcode.
  for (let i = 1; i <= 10; i += 1) s.put(`n${i}.ld`, i < 10 ? `INPUT(n${i + 1}.ld)\n` : 'INPUT(b.o)\n');
  assert.equal(s.kind('a.o', 'n4.ld'), 'lto', 'control');
  assert.equal(s.kind('a.o', 'n1.ld'), 'unknown');
  s.put('n10.ld', 'INPUT(a.o)\n');
  assert.equal(s.kind('a.o', 'n1.ld'), 'unknown', 'and it says so when there is nothing to find');
  // Text of 17 MB is not read, and it can name an input like any other.
  s.put('big.ld', `INPUT(b.o)\n${' '.repeat(17 << 20)}`);
  assert.equal(s.kind('a.o', 'big.ld'), 'unknown');
  if (process.platform !== 'win32') {
    // There, and not to be looked at: a name that leads back to itself.
    symlinkSync('loop', join(s.dir, 'loop'));
    assert.equal(s.kind('a.o', '-Wl,-some-option-of-next-year,loop'), 'unknown');
  }
});

test('gold takes options from the script of a -T, and from no other', (t) => {
  const s = scratch(t);
  const P = '--plugin=d/p.so';
  for (const d of ['sub', 'lib']) mkdirSync(join(s.dir, d));
  s.put('a.o', ELF); s.put('b.o', BITCODE);
  const options = (text, ...line) => { s.put('o.ld', text); return s.full('a.o', ...(line.length > 0 ? line : ['-T', 'o.ld'])).options; };
  // Each of the first five was measured to run the plugin with gold 2.42.
  assert.deepEqual(options(`OPTION("${P}")\n`), [P]);
  assert.deepEqual(options(`OPTION /* a */ ( "${P}" )\n`), [P]);
  assert.deepEqual(options(`SECTIONS { }\nx = 1;OPTION("${P}")\n`), [P]);
  s.put('lib/i.ld', `OPTION("${P}")`);
  assert.deepEqual(options('INCLUDE i.ld\n', '-Llib', '-T', 'o.ld'), [P]);
  assert.deepEqual(options('OPTION("--script=lib/i.ld")\n'), ['--script=lib/i.ld', P]);
  assert.deepEqual(options('a:OPTION("-lm")\n'), ['-lm']);
  for (const o of ['-Wl,-T,o.ld', '-To.ld', '-Wl,--script=o.ld', '-Wl,---script=o.ld']) assert.deepEqual(options(`OPTION("${P}")`, o), [P], o);
  // gcc hands its -Wl on, so a load in such a script can still be refused.
  assert.deepEqual(s.byFull('gcc', 'a.o', '-Wl,-T,o.ld').options, [P]);
  // An input is one wherever it is named, and with no plugin gold compiles none.
  assert.equal(s.full('a.o', '-T', 'o.ld').kind, 'unknown', 'the plugin may claim the inputs');
  s.put('o.ld', 'OPTION("b.o")\n');
  assert.equal(s.kind('a.o', '-T', 'o.ld'), 'lto');
  // The controls: gold ignores the word in a comment and in a script that is an input.
  assert.deepEqual(options(`# OPTION("${P}")\n/* OPTION("${P}") */\n`), []);
  assert.deepEqual(options(`INPUT(a.o) OPTION("${P}")\n`, 'o.ld'), []);
  assert.deepEqual(options(`OPTION("${P}")\n`, 'o.ld', '-To.ld'), [P], 'the same file, as both');
  assert.deepEqual(options('INPUT(lib/i.ld)\n'), []);

  // A script that is there and is not read may hold anything.
  const unread = (...line) => s.full('a.o', ...line).unread;
  assert.deepEqual(unread('-T', 'o.ld'), []);
  assert.deepEqual(unread('-T', 'gone.ld'), [], 'gold does not find it either');
  s.put('open.ld', `OPTION("${P}") /* `); s.put('zero.ld', `OPTION("${P}")\0`); s.put('big.ld', `${' '.repeat(17 << 20)}OPTION("${P}")`);
  for (const f of ['open.ld', 'zero.ld', 'big.ld', 'sub']) {
    assert.deepEqual(unread('-T', f), [f]);
    if (f !== 'sub') assert.deepEqual(unread(f), [], `${f} as an input`);
  }
  for (let i = 1; i <= 10; i += 1) s.put(`n${i}.ld`, i < 10 ? `INCLUDE n${i + 1}.ld\n` : `OPTION("${P}")`);
  assert.deepEqual(unread('-T', 'n1.ld'), ['n10.ld']);
  if (process.platform !== 'win32') {
    execFileSync('mkfifo', [join(s.dir, 'pipe.ld')]);
    assert.deepEqual(unread('-T', 'pipe.ld'), ['pipe.ld']);
    s.put('o.ld', 'INCLUDE pipe.ld\n');
    assert.deepEqual(unread('-T', 'o.ld'), ['pipe.ld']);
  }
});

test('an archive table is known by its exact name, in front of the members', (t) => {
  const s = scratch(t);
  s.put('a.o', ELF);
  const kind = (...members) => { s.put('x.a', plainArchive(...members)); return s.kind('a.o', 'x.a'); };
  assert.equal(kind(['__.SYMDEF', Buffer.alloc(8)], ['n.o/', ELF]), 'native-objects');
  assert.equal(kind(['__.SYMDEF SORTED', Buffer.alloc(8)], ['n.o/', ELF]), 'native-objects');
  assert.equal(kind(['/', Buffer.alloc(8)], ['/', Buffer.alloc(8)], ['//', Buffer.alloc(8)], ['/<XFGHASHMAP>/', Buffer.alloc(8)], ['n.o/', ELF]), 'native-objects');
  assert.equal(kind(['/SYM64/', Buffer.alloc(8)], ['n.o/', ELF]), 'native-objects');
  assert.equal(kind(['__.SYMDEFx.o/', BITCODE], ['n.o/', ELF]), 'lto');
  assert.equal(kind(['__.SYMDEFx.o/', Buffer.alloc(8)], ['n.o/', ELF]), 'unknown', 'a member, and not a table to step over');
  assert.equal(kind(['__.SYMDEF', BITCODE], ['n.o/', ELF]), 'lto', 'a table does not begin as bitcode');
  // Behind the first member, the name of a table is a name like any other.
  for (const name of ['/', '__.SYMDEF', '/SYM64/']) {
    assert.equal(kind(['n.o/', ELF], [name, BITCODE]), 'lto', name);
    assert.equal(kind(['n.o/', ELF], [name, Buffer.alloc(8)]), 'unknown', name);
  }
});

test('a name whose bytes are no text names no file here', (t) => {
  const s = scratch(t);
  s.put('a.o', ELF);
  // The byte 0xff, and the character it is read as. A file under the second name
  // is not the one the linker opens.
  s.put('n\ufffd.o', ELF);
  const thin = archive([{ name: 'n?.o', data: ELF }], { thin: true });
  s.put('t.a', Buffer.from(thin.map((b) => (b === 0x3f ? 0xff : b))));
  s.put('x.ld', Buffer.from('INPUT(n\xff.o)\n', 'latin1'));
  for (const f of ['t.a', 'x.ld']) assert.equal(s.kind('a.o', f), 'unknown', f);
});

test('names in a table or a script may hold more than ASCII', (t) => {
  const s = scratch(t);
  s.put('a.o', ELF); s.put('\u00e9.o', BITCODE); s.put('in.ld', 'INPUT("\u00e9.o")\n');
  const table = Buffer.from('\u00e9.o/\n', 'utf8');
  s.put('t.a', Buffer.concat([Buffer.from('!<thin>\n'), header('//', table.length), pad(table), header('/0', BITCODE.length)]));
  assert.equal(s.kind('a.o', 't.a'), 'lto');
  assert.equal(s.kind('a.o', 'in.ld'), 'lto');
});

test('a path through a symlink is the file the system opens', { skip: process.platform === 'win32' ? 'Windows takes `..` out of the text itself' : undefined }, (t) => {
  const s = scratch(t);
  for (const d of ['far', 'far/sub', 'far/lib', 'lib']) mkdirSync(join(s.dir, d));
  symlinkSync('far/sub', join(s.dir, 'link'));
  s.put('a.o', ELF);
  // link/../lib is far/lib. Taking `link/..` out of the text leaves lib.
  s.put('lib/x.o', ELF); s.put('far/lib/x.o', BITCODE);
  s.put('lib/libh.a', archive([{ name: 'x.o', data: ELF }])); s.put('far/lib/libh.a', archive([{ name: 'x.o', data: BITCODE }]));
  s.put('lib/r', 'a.o'); s.put('far/lib/r', 'far/lib/x.o');
  s.put('in.ld', 'INPUT(link/../lib/x.o)\n'); s.put('dirs.ld', 'SEARCH_DIR(link/../lib)\n');
  s.put('t.a', archive([{ name: 'link/../lib/x.o', data: ELF }], { thin: true }));
  for (const line of [['link/../lib/x.o'], ['-Llink/../lib', '-lh'], ['in.ld'], ['dirs.ld', '-lh'], ['t.a'], ['@link/../lib/r'], ['--sysroot=link/..', '-L=/lib', '-lh']]) {
    assert.equal(s.kind('a.o', ...line), 'lto', line.join(' '));
  }
  assert.equal(s.kind('a.o', 'lib/x.o', '-Llib', '-lh', '@lib/r'), 'native-objects', 'control');
});

test('a pipe is not opened, because the linker needs what is in it', { skip: process.platform === 'win32' ? 'there is no mkfifo here' : undefined }, (t) => {
  const s = scratch(t);
  s.put('a.o', ELF);
  execFileSync('mkfifo', [join(s.dir, 'pipe.o')]);
  assert.equal(s.kind('a.o', 'pipe.o'), 'unknown');
  assert.equal(expandResponseFiles(['@pipe.o'], { cwd: s.dir }).notes.length, 1);
});

// ── Libraries ──────────────────────────────────────────────────────────────

test('-l is looked up in the -L directories, and listed when it is in none', (t) => {
  const s = scratch(t);
  mkdirSync(join(s.dir, 'x')); mkdirSync(join(s.dir, 'y'));
  s.put('a.o', ELF);
  s.put('y/libfoo.a', archive([{ name: 'f.o', data: BITCODE }]));
  s.put('y/libbar.so', ELF);
  s.put('y/libbar.a', archive([{ name: 'f.o', data: BITCODE }]));

  const r = s.full('a.o', '-lm', '-lpthread', '-o', 'app');
  assert.equal(r.kind, 'native-objects');
  assert.deepEqual(r.uninspected, ['m', 'pthread']);
  assert.match(r.reason, /-lm, -lpthread/);

  for (const o of ['--library=foo', '--library,foo', '---library=foo']) assert.equal(s.kind('a.o', '-Ly', `-Wl,${o}`), 'lto', o);

  // -L applies to every -l on the line, wherever it stands.
  assert.equal(s.kind('a.o', '-lfoo', '-Lx', '-L', 'y'), 'lto');
  assert.equal(s.kind('a.o', '-Ly', '-l:libfoo.a'), 'lto');
  // The shared object wins, unless static linking is on where the -l stands.
  assert.equal(s.kind('a.o', '-Ly', '-lbar'), 'native-objects');
  assert.equal(s.kind('a.o', '-Ly', '-static', '-lbar'), 'lto');
  assert.equal(s.kind('a.o', '-Ly', '-Wl,-Bstatic', '-lbar', '-Wl,-Bdynamic'), 'lto');
  assert.equal(s.kind('a.o', '-Ly', '-Wl,-Bstatic', '-Wl,-Bdynamic', '-lbar'), 'native-objects');

  // --pop-state brings back what --push-state saw, in either direction.
  const state = (...o) => s.kind('a.o', '-Ly', `-Wl,${o.join(',')}`, '-lbar');
  assert.equal(state('-Bstatic', '--push-state', '-Bdynamic', '--pop-state'), 'lto');
  assert.equal(state('--push-state', '-Bstatic', '--pop-state'), 'native-objects');
  assert.equal(state('--push-state', '-Bstatic', '--push-state', '-Bdynamic', '--pop-state'), 'lto');
  // A state that may be the value of another option leaves both files possible.
  assert.equal(state('-Bstatic', '-soname', '-Bdynamic'), 'lto');
  assert.equal(state('--push-state', '-Bstatic', '-soname', '--pop-state'), 'lto');
  assert.equal(state('--pop-state'), 'lto', 'nothing was pushed');
  // So does a -L: the first directory with a match may not be searched at all.
  s.put('x/libbar.so', ELF); mkdirSync(join(s.dir, 'z')); s.put('z/libbar.a', archive([{ name: 'f.o', data: BITCODE }]));
  assert.equal(s.kind('a.o', '-Wl,-soname,-Lx', '-Lz', '-lbar'), 'lto');
  assert.equal(s.kind('a.o', '-Lx', '-Lz', '-lbar'), 'native-objects', 'control');

  // -N and -n turn shared libraries off as well, and -Bdynamic turns them on again.
  for (const o of ['-N', '-n', '--omagic', '--nmagic']) {
    assert.equal(state(o), 'lto', o);
    assert.equal(state(o, '-Bdynamic'), 'native-objects', o);
  }

  // An -l inside a script follows the state the linker is in there.
  s.put('l.ld', 'INPUT(-lbar)\n');
  assert.equal(s.kind('a.o', '-Ly', 'l.ld'), 'native-objects');
  assert.equal(s.kind('a.o', '-Ly', '-static', 'l.ld'), 'lto');
  assert.equal(s.kind('a.o', '-Ly', 'l.ld', '-static', 'l.ld'), 'lto', 'the same script, read in each state');
});

test('a library nobody found is listed for GNU ld and unknown for lld', (t) => {
  const s = scratch(t);
  s.put('a.o', ELF);
  // lld searches the directories on its line and no other. GNU ld has some of its
  // own, and it compiles no bitcode.
  assert.equal(s.by('ld.lld', 'a.o', '-lnowhere'), 'unknown');
  assert.equal(s.by('ld.bfd', 'a.o', '-lnowhere'), 'native-objects');
  assert.equal(s.by('x86_64-linux-gnu-ld.gold', 'a.o', '-lnowhere'), 'native-objects');
  // `ld` is a link to any of them, and a program that is no linker by its name is not vouched for.
  assert.equal(s.by('ld', 'a.o', '-lnowhere'), 'unknown');
  if (process.platform !== 'win32') {
    s.put('x-ld.bfd', ''); symlinkSync('x-ld.bfd', join(s.dir, 'ld'));
    assert.equal(s.by(join(s.dir, 'ld'), 'a.o', '-lnowhere'), 'native-objects', 'the one it leads to');
  }
  assert.equal(s.by('ld', 'a.o'), 'native-objects');
  for (const cc of ['gcc', 'clang-linker-wrapper']) {
    const r = s.byFull(cc, 'a.o');
    assert.equal(r.kind, 'unknown', cc);
    assert.deepEqual(r.strangers, [cc]);
  }
});

test('a program is known by its name, and a file called ld by what it says of itself', (t) => {
  const s = scratch(t);
  for (const [kind, names] of Object.entries({
    tool: ['as', 'x86_64-linux-gnu-as', 'llvm-ar', 'ar-18', 'libtool', 'llvm-objcopy-18', 'dsymutil', 'lipo', 'ptxas', 'clang-offload-bundler', 'as.exe'],
    gnu: ['ld.bfd', 'aarch64-linux-gnu-ld.gold'],
    linker: ['ld.lld', 'ld.lld-18', 'lld', 'wasm-ld', 'ld64.lld', 'ld64.lld-18', 'lld-link', 'link.exe', 'link', 'mold', 'ld.mold', 'avr-ld', 'ld'],
    null: ['gcc', 'x86_64-elf-gcc-13', 'clang-linker-wrapper', 'llvm-link', 'opt', 'collect2', 'nvlink', 'alias', 'world'],
  })) for (const name of names) assert.equal(String(programKind(`/opt/none/${name}`)), kind, name);
  // A toolchain built from source installs its linker as a file with this name.
  for (const [kind, text] of [['gnu', 'GNU ld %s\n'], ['gnu', 'GNU ld version %s'], ['gnu', 'GNU gold (%s) %s'], ['linker', 'LLD 18 (compatible with GNU linkers)'], ['linker', '#!/bin/sh\nexec ld.lld "$@"\n']]) {
    for (const name of ['ld', 'x86_64-elf-ld']) {
      s.put(name, `\x7fELF\0${text}\0`);
      assert.equal(programKind(join(s.dir, name)), kind, `${name}: ${text}`);
    }
  }
  s.put('a.o', ELF);
  assert.equal(s.by(join(s.dir, 'ld'), 'a.o', '-lnowhere'), 'unknown');
  s.put('ld', 'GNU ld %s');
  assert.equal(s.by(join(s.dir, 'ld'), 'a.o', '-lnowhere'), 'native-objects');
});

test('a library an object asks for is an input under lld', (t) => {
  const s = scratch(t);
  mkdirSync(join(s.dir, 'y'));
  s.put('y/libm.so', ELF);
  const files = ['ask.a'];
  s.put('ask.a', archive([{ name: 'ask.o', data: objectAskingFor(['m', 'dep']) }]));
  // Each width and byte order of ELF, with the section count in either place, and
  // each way lld finds what is asked for: as -l does, by file name, and by path.
  for (const wide of [true, false]) for (const little of [true, false]) for (const counted of [true, false]) {
    const f = `ask-${wide ? 64 : 32}-${little ? 'le' : 'be'}-${counted ? 'header' : 'section'}.o`;
    files.push(f); s.put(f, objectAskingFor(['m', 'dep'], { wide, little, counted }));
  }
  for (const name of ['libdep.a', 'y/libdep.a']) { const f = `by-${name.length}.o`; files.push(f); s.put(f, objectAskingFor(['m', name])); }
  for (const f of files) {
    s.put('y/libdep.a', archive([{ name: 'd.o', data: BITCODE }]));
    assert.equal(s.by('ld.lld', f, '-Ly'), 'lto', f);
    assert.equal(s.by('ld.bfd', f, '-Ly'), 'native-objects', `${f}: GNU ld does not read that section`);
    s.put('y/libdep.a', archive([{ name: 'd.o', data: ELF }]));
    assert.equal(s.by('ld.lld', f, '-Ly'), 'native-objects', f);
    assert.equal(s.by('ld.lld', f), 'unknown', `${f}: -lm is in none of the directories`);
  }
});

// How each lld that is not the ELF one is started, as `clang -###` prints it.
const FLAVOURS = {
  mingw: ['ld.lld', '-m', 'i386pep', '-Bdynamic', '-o', 'a.exe'],
  msvc: ['lld-link', '-out:a.exe', '-nologo'],
  darwin: ['ld64.lld', '-demangle', '-dynamic', '-arch', 'x86_64', '-platform_version', 'macos', '11.0.0', '11.0.0', '-syslibroot', 'root', '-mllvm', '-enable-linkonceodr-outlining', '-o', 'a.out'],
};

test('a library is found under each name its linker tries', (t) => {
  const s = scratch(t);
  for (const d of ['d', 'e', 'root/usr/lib', 'root/usr/local/lib', 'root/abs', 'root/System/Library/Frameworks/K.framework', 'f/K.framework']) mkdirSync(join(s.dir, d), { recursive: true });
  s.put('c.o', coffObject()); s.put('o.o', machObject()); s.put('w.o', WASM);
  const lib = (data) => archive([{ name: 'h.o', data }]);
  const row = (flavour, object, options, files, command = FLAVOURS[flavour]) => {
    for (const file of files) for (const o of options) {
      const of = (data, line = o) => { s.put(file, data); try { return s.by(...command, object, ...line); } finally { rmSync(join(s.dir, file)); } };
      const label = `${flavour} ${o.join(' ')}: ${file}`;
      assert.equal(of(lib(BITCODE)), 'lto', label);
      assert.equal(of(lib(ELF)), 'native-objects', label);
    }
    for (const o of options) assert.equal(s.by(...command, object, ...o), 'unknown', `${flavour} ${o.join(' ')}: nowhere`);
  };
  row('mingw', 'c.o', [['-Ld', '-lh'], ['-Ld', '-Bstatic', '-lh'], ['-Le', '-Ld', '--library=h']], ['d/libh.dll.a', 'd/h.dll.a', 'd/libh.a', 'd/h.lib', 'd/libh.dll', 'd/h.dll']);
  row('mingw', 'c.o', [['-Ld', '-l:x.lib'], ['-Xlink=-libpath:d', '--Xlink=/defaultlib:x.lib']], ['d/x.lib']);
  row('mingw', 'c.o', [['-Xlink=-wholearchive:e/x.lib'], ['-Xlink=e/x.lib']], ['e/x.lib']);
  row('msvc', 'c.o', [['-libpath:d', '-defaultlib:h'], ['/LIBPATH:d', '/DefaultLib:h.lib'], ['-?libpath:d', '-wholearchive:h.lib'], ['-libpath:d', 'h.lib']], ['d/h.lib', 'h.lib']);
  row('darwin', 'o.o', [['-Ld', '-lh'], ['-L', 'd', '-needed-lh'], ['-Ld', '-weak-lh'], ['-Ld', '-hidden-lh'], ['-Ld', '-reexport-lh']], ['d/libh.tbd', 'd/libh.dylib', 'd/libh.a']);
  row('darwin', 'o.o', [['-lh'], ['-L/abs', '-lh']], ['root/usr/lib/libh.a', 'root/usr/local/lib/libh.tbd']);
  row('darwin', 'o.o', [['-L/abs', '-lh']], ['root/abs/libh.a']);
  row('darwin', 'o.o', [['-framework', 'K'], ['-needed_framework', 'K'], ['-weak_framework', 'K,_debug']], ['root/System/Library/Frameworks/K.framework/K', 'root/System/Library/Frameworks/K.framework/K.tbd']);
  row('darwin', 'o.o', [['-Ff', '-framework', 'K'], ['-F', 'f', '-framework', 'K']], ['f/K.framework/K']);
  row('darwin', 'o.o', [['-Ff', '-framework', 'K,_debug']], ['f/K.framework/K_debug.tbd']);
  row('elf', 'w.o', [['-Ld', '-lh']], ['d/libh.so', 'd/libh.a'], ['wasm-ld', '-m', 'wasm32', '-o', 'a.wasm']);

  // The same through the environment of a developer prompt.
  s.put('d/h.lib', lib(BITCODE));
  const asked = (LIB) => classifyLink({ argv: [], cwd: s.dir, env: { LIB }, linkCommands: [[...FLAVOURS.msvc, 'c.o', '-defaultlib:h']] }).kind;
  assert.deepEqual([asked('e;d'), asked('e')], ['lto', 'unknown']);
});

test('what stands on the line of such a linker is no file by accident', (t) => {
  const s = scratch(t);
  mkdirSync(join(s.dir, 'l'));
  s.put('c.o', coffObject()); s.put('o.o', machObject()); s.put('b.o', BITCODE); s.put('list', 'b.o\n');
  const at = (flavour, ...line) => s.by(...FLAVOURS[flavour], ...line);
  assert.equal(at('msvc', 'c.o', '-largeaddressaware', '-guard:cf', '-entry:start', '/subsystem:console', '-implib:a.lib', '-wholearchive'), 'native-objects');
  assert.equal(at('msvc', 'c', '-libpath:l'), 'unknown');
  s.put('c.obj', coffObject());
  assert.equal(at('msvc', 'c', '-libpath:l'), 'native-objects', 'lld-link adds the suffix');
  assert.equal(at('msvc', '/nologo'), 'unknown', 'an option is no input');
  if (process.platform !== 'win32') for (const [f, kind] of [['c.o', 'native-objects'], ['b.o', 'lto']]) assert.equal(at('msvc', join(s.dir, f)), kind, 'a path that starts like an option');
  assert.equal(at('msvc', 'c.o', '-vfsoverlay:l'), 'unknown');
  assert.equal(at('mingw', 'c.o', '-Xlink=/vfsoverlay:l', '-e', 'start', '--image-base', '0x1'), 'unknown');
  // Options that take three values, and those that take a file and are no `-l`.
  assert.equal(at('darwin', 'o.o', '-sectcreate', '__TEXT', '__info', 'Info.plist', '-lto_library', '/none/libLTO.dylib', '-rpath', '@loader_path/l', '-mllvm', '-loop-x', '-dead_strip'), 'native-objects');
  // clang writes the last two on every such link, and they name no library.
  assert.equal(at('darwin', 'o.o', '-dynamic', '-mllvm', '-enable-linkonceodr-outlining'), 'native-objects');
  for (const o of ['-force_load', '-load_hidden', '-needed_library', '-weak_library', '-reexport_library', '-lazy_library']) assert.equal(at('darwin', 'o.o', o, 'b.o'), 'lto', o);
  assert.equal(at('darwin', 'o.o', '-filelist', 'list'), 'unknown');
  assert.equal(at('darwin', 'gone.o'), 'unknown');
  assert.equal(at('darwin', 'o.o', '-dead_strip', '-lgone'), 'unknown', 'and so is a library behind any option');
});

test('a library an object of another format asks for is an input as well', (t) => {
  const s = scratch(t);
  for (const d of ['d', 'root/usr/lib', 'f/K.framework']) mkdirSync(join(s.dir, d), { recursive: true });
  const ask = (name, data) => { s.put(name, data); return name; };
  const coff = ['/DEFAULTLIB:h', '-defaultlib:"h.lib"', '/merge:a=b /DefaultLib:"d/h.lib" /include:x', '-?DEFAULTLIB:h']
    .flatMap((o, i) => [ask(`c${i}.o`, coffObject(o)), ask(`p${i}.o`, coffObject(o, { optional: 8 })), ask(`w${i}.o`, coffObject(` ${o} `, { wide: true })), ask(`c${i}.a`, archive([{ name: 'c.o', data: coffObject(o) }]))]);
  const mach = [[['-lh']], [['-framework', 'K']], [['-lz'], ['-lh']]]
    .flatMap((o, i) => [ask(`m${i}.o`, machObject(o)), ask(`n${i}.o`, machObject(o, { wide: false })), ask(`f${i}.o`, fatFile(machObject(), machObject(o)))]);
  s.put('d/libz.a', archive([]));
  for (const [files, places, line] of [
    [coff, ['d/h.lib'], [...FLAVOURS.msvc, '-libpath:d']],
    [coff, ['d/h.lib'], [...FLAVOURS.mingw, '-Ld']],
    [mach, ['d/libh.a', 'f/K.framework/K'], [...FLAVOURS.darwin, '-Ld', '-Ff']],
  ]) {
    for (const f of files) {
      assert.equal(s.by(...line, f), 'unknown', `${line[0]} ${f}: nowhere`);
      for (const [data, kind] of [[BITCODE, 'lto'], [ELF, 'native-objects']]) {
        for (const p of places) s.put(p, archive([{ name: 'h.o', data }]));
        assert.equal(s.by(...line, f), kind, `${line[0]} ${f}`);
      }
      for (const p of places) rmSync(join(s.dir, p));
    }
  }
  // GNU ld takes a COFF object too, and does not read that. A library has been linked already.
  assert.equal(s.by('ld.bfd', '-m', 'i386pep', 'c0.o'), 'native-objects');
  s.put('m.dylib', machObject([['-lh']], { type: 6 }));
  assert.equal(s.by(...FLAVOURS.darwin, 'm.dylib'), 'native-objects');
});

// ── What is not a link of objects ──────────────────────────────────────────

test('a line that compiles, or names no input, is unknown', (t) => {
  const s = scratch(t);
  s.put('a.o', ELF); s.put('a.c', 'int a;\n');
  for (const argv of [['-c'], ['-c', 'a.o'], ['-S', 'a.o'], ['-E', 'a.o'], ['-M', 'a.o'], ['-MM', 'a.o'], ['--precompile', 'a.o'],
    ['--analyze', 'a.o'], ['-emit-ast', 'a.o'], ['-o', 'app'], ['-lm'],
    ['a.c', 'a.o', '-o', 'app'], ['-x', 'c', 'a.o'], ['--version']]) {
    assert.equal(s.kind(...argv), 'unknown', argv.join(' '));
  }
});

test('an -flto request is lto for native inputs too, and the last word wins', (t) => {
  const s = scratch(t);
  s.put('a.o', ELF); s.put('a.c', 'int a;\n');
  assert.equal(s.kind('-flto', 'a.o'), 'lto');
  assert.equal(s.kind('-flto=thin', 'a.o'), 'lto');
  assert.equal(s.kind('-flto', 'a.c', '-o', 'app'), 'lto', 'one step: the linker runs a pipeline as well');
  assert.equal(s.kind('-flto', '-fno-lto', 'a.o'), 'native-objects');
  assert.equal(s.kind('-fno-lto', '-flto', 'a.o'), 'lto');
  assert.equal(s.kind('-c', '-flto', 'a.c'), 'unknown', 'nothing is linked');
});

test('inputs handed over by -Wl, and -Xlinker are inputs', (t) => {
  const s = scratch(t);
  s.put('a.o', ELF); s.put('b.o', BITCODE);
  s.put('b.a', archive([{ name: 'b.o', data: BITCODE }]));
  assert.equal(s.kind('a.o', '-Wl,b.o'), 'lto');
  assert.equal(s.kind('a.o', '-Xlinker', 'b.o'), 'lto');
  assert.equal(s.kind('a.o', '-Wl,--whole-archive,b.a,--no-whole-archive'), 'lto');
  // A value is not an input.
  assert.equal(s.kind('a.o', '-Wl,-rpath,/nowhere', '-Wl,-soname,b.so', '-Wl,-z,now', '-Xlinker', '-Map', '-Xlinker', 'app.map'), 'native-objects');
});

test('a linker plugin, an MRI script and fat LTO objects are not vouched for', (t) => {
  const s = scratch(t);
  s.put('a.o', ELF);
  assert.equal(s.kind('a.o', '-Wl,-plugin,x.so'), 'unknown');
  assert.equal(s.kind('a.o', '-Wl,--plugin=x.so'), 'unknown');
  assert.equal(s.kind('a.o', '-Wl,---plugin=x.so'), 'unknown');
  assert.equal(s.kind('a.o', '-Wl,-c,script.mri'), 'unknown');
  assert.equal(s.kind('a.o', '-Wl,--fat-lto-objects'), 'lto');
});

test('an option that swaps the inputs is not vouched for', (t) => {
  const s = scratch(t);
  s.put('a.o', ELF);
  for (const o of ['--remap-inputs=a.o=b.o', '--remap-inputs,a.o=b.o', '--remap-inputs-file=f', '--remap-inputs-file,f', '--chroot=d', '--chroot,d']) {
    assert.equal(s.kind('a.o', `-Wl,${o}`), 'unknown', o);
  }
});

test('a token that one linker takes for a value and another for an input is read', (t) => {
  const s = scratch(t);
  mkdirSync(join(s.dir, 'so'));
  s.put('a.o', ELF); s.put('b.o', BITCODE); s.put('n.o', ELF); s.put('so/libbar.so', ELF);
  // lld reads -oformat as `-o format`, and links what comes next.
  for (const o of ['-oformat', '-output', '-export-dynamic-symbol', '-some-option-of-next-year']) {
    assert.equal(s.kind('a.o', `-Wl,${o},b.o`), 'lto', o);
    assert.equal(s.kind('a.o', `-Wl,${o},n.o`), 'native-objects', o);
    // A value names nothing on disk, or a directory, or is no name at all.
    for (const value of ['elf64-x86-64', 'so', 'a.o/x', 'x'.repeat(5000)]) {
      assert.equal(s.kind('a.o', `-Wl,${o},${value}`), 'native-objects', `${o} ${value.slice(0, 20)}`);
    }
  }
  // What a build wrote last time is no input of this one.
  s.put('app', Buffer.from([1, 0, 2, 0])); s.put('app.map', Buffer.from([1, 0, 2, 0]));
  assert.equal(s.kind('a.o', '-o', 'app', '-Wl,-Map,app.map', '-Wl,--dependency-file,app.map'), 'native-objects');
  assert.equal(s.by('ld.lld', '-o', 'app', '-Map', 'app.map', 'a.o'), 'native-objects');
  // Unless the option is itself the value of the one before it.
  assert.equal(s.kind('a.o', '-Wl,-soname,-Map,b.o'), 'lto');
});

test('an input declared as binary is data', (t) => {
  const s = scratch(t);
  s.put('a.o', ELF); s.put('b.o', BITCODE); s.put('logo.png', Buffer.from([0x89, 0x50, 0, 1]));
  for (const on of ['-b,binary', '--format=binary', '--format,binary']) {
    for (const f of ['logo.png', 'b.o']) assert.equal(s.kind('a.o', `-Wl,${on},${f},-b,default`), 'native-objects', `${on} ${f}`);
    assert.equal(s.kind('a.o', `-Wl,${on},logo.png,-b,default,b.o`), 'lto', on);
    assert.equal(s.kind('a.o', `-Wl,${on},logo.png,--format=elf`, 'b.o'), 'lto', on);
  }
  assert.equal(s.kind('a.o', 'logo.png'), 'unknown');
  // `binary` behind an option that takes a value of its own declares nothing.
  assert.equal(s.kind('a.o', '-Wl,-soname,--format=binary,b.o'), 'lto');
  assert.equal(s.kind('a.o', '-Wl,-soname,-b,binary,b.o'), 'lto');
});

test('response files are expanded for the driver and for the linker', (t) => {
  const s = scratch(t);
  s.put('a.o', ELF); s.put('b.o', BITCODE);
  s.put('objs', 'a.o b.o'); s.put('native', 'a.o'); s.put('outer', '@objs');
  assert.equal(s.kind('@native', '-o', 'app'), 'native-objects');
  assert.equal(s.kind('@objs', '-o', 'app'), 'lto');
  assert.equal(s.kind('a.o', '-Wl,@outer'), 'lto');
  assert.equal(s.kind('a.o', '@gone'), 'unknown');
  assert.equal(s.kind('a.o', '-Wl,@gone'), 'unknown');
  // As the value of an option it names no input, unless it can be read as a file.
  const printed = (name) => classifyLink({ argv: ['a.o'], cwd: s.dir, linkCommands: [['ld.lld', 'a.o', '-rpath', name]] }).kind;
  mkdirSync(join(s.dir, 'd'));
  assert.deepEqual(['@gone', '@d', '@objs'].map(printed), ['native-objects', 'unknown', 'lto']);
  // lld drops an empty token of such a file, and GNU ld fails on one.
  s.put('empty', 'a.o ""');
  assert.equal(s.kind('-Wl,@empty'), 'native-objects');
});

test('the linker commands, when given, replace the inputs seen in argv', (t) => {
  const s = scratch(t);
  s.put('a.o', ELF); s.put('added.o', BITCODE);
  const argv = ['a.o', '-o', 'app'];
  assert.equal(classifyLink({ argv, cwd: s.dir }).kind, 'native-objects');
  // A config file added an object: argv is unchanged and the link is not.
  assert.equal(classifyLink({ argv, cwd: s.dir, linkCommands: [['ld', '-o', 'app', 'a.o', 'added.o']] }).kind, 'lto');
  // What a compile step of the same line has still to write is taken from the caller.
  const linkCommands = [['ld', '-o', 'app', '/tmp/a-123.o']];
  assert.equal(classifyLink({ argv: ['a.c'], cwd: s.dir, linkCommands }).kind, 'unknown');
  const compiled = new Set(['/tmp/a-123.o']);
  const pending = classifyLink({ argv: ['a.c'], cwd: s.dir, linkCommands, compiled });
  assert.deepEqual([pending.kind, pending.pending], ['native-objects', 1]);
  assert.equal(classifyLink({ argv: ['a.c'], cwd: s.dir, linkCommands: [['ld.bfd', '/tmp/a-123.o']], compiled }).pending, 0, 'GNU ld takes nothing from its content');
  // Unless the caller has compiled it to the side.
  for (const [f, kind] of [['a.o', 'native-objects'], ['added.o', 'lto']]) {
    assert.equal(classifyLink({ argv: ['a.c'], cwd: s.dir, linkCommands, compiled, produced: [join(s.dir, f)] }).kind, kind, f);
  }
});

test('the commands of a line say whether it links', (t) => {
  const s = scratch(t);
  s.put('a.o', ELF); s.put('b.o', BITCODE);
  const of = (argv, ...linkCommands) => classifyLink({ argv, cwd: s.dir, linkCommands });
  // `-c` behind an option that takes a value is that value, and the line links.
  assert.deepEqual([of(['a.o', '--param', '-c'], ['ld', 'a.o'])].map((r) => [r.links, r.kind]), [[true, 'native-objects']]);
  assert.deepEqual([of(['-c', 'x.S'], ['/usr/bin/as', '-o', 'x.o', '/tmp/x.s'])].map((r) => [r.links, r.kind]), [[false, 'unknown']]);
  assert.equal(of(['--emit-static-lib', 'b.o'], ['llvm-ar', 'rcsD', 'app', 'b.o']).links, false);
  // An assembler in front of a linker is none, and gcc beside one is not known.
  assert.equal(of(['x.S', 'a.o'], ['as', '-o', '/tmp/x.o', '/tmp/x.s'], ['ld', 'a.o']).kind, 'native-objects');
  assert.equal(of(['a.o'], ['ld', 'a.o'], ['gcc', 'a.o']).kind, 'unknown');
  // Each command is read by itself: one with bitcode, or with no input, decides.
  assert.equal(of(['a.o'], ['ld.lld', 'a.o'], ['ld.lld', 'b.o']).kind, 'lto');
  assert.equal(of(['a.o'], ['ld.lld', 'a.o'], ['ld.lld', '-o', 'x']).kind, 'unknown');
});

// ── The two shared readings ────────────────────────────────────────────────

test('a backslash escapes inside both kinds of quote', () => {
  assert.deepEqual(tokenizeResponseFile("a 'b c' \"d\\\"e\" f\\ g 'h\\.i'\n"), ['a', 'b c', 'd"e', 'f g', 'h.i']);
});

test('a nested response file is found from the working directory', (t) => {
  const s = scratch(t);
  mkdirSync(join(s.dir, 'sub'));
  s.put('sub/outer', '@inner'); s.put('inner', '-from-cwd'); s.put('sub/inner', '-from-sub');
  const expand = (...argv) => expandResponseFiles(argv, { cwd: s.dir });
  assert.deepEqual(expand('@sub/outer').argv, ['-from-cwd']);
  const gone = expand('-O1', '@gone');
  assert.deepEqual(gone.argv, ['-O1', '@gone']);
  assert.deepEqual(gone.notes.map((n) => n.file), ['@gone']);
  s.put('loop', '@loop');
  assert.deepEqual(expand('@loop').notes.map((n) => n.file), ['@loop']);
});

test('a response file is decoded as the tools decode it, or said to be unreadable', (t) => {
  const s = scratch(t);
  const expand = (...argv) => expandResponseFiles(argv, { cwd: s.dir });
  const text = '-load p\u00e9.so';
  const le = Buffer.from(`\ufeff${text}`, 'utf16le');
  s.put('le', le); s.put('be', Buffer.from(le).swap16()); s.put('bom', `\ufeff${text}`);
  for (const f of ['le', 'be', 'bom']) {
    const { argv, notes } = expand(`@${f}`);
    assert.deepEqual([argv, notes], [['-load', 'p\u00e9.so'], []], f);
  }

  // A NUL ends the text for one tool and not for another.
  s.put('nul', Buffer.from('-O2\0-load')); mkdirSync(join(s.dir, 'dir'));
  // So does a form feed or a vertical tab end an argument, and a byte that is no
  // text becomes another character here.
  s.put('ff', '-O2\f-load'); s.put('vt', '-O2\v-load');
  s.put('latin1', Buffer.from('p\xe9.so', 'latin1')); s.put('half', Buffer.from([0xff, 0xfe, 0x00, 0xd8])); s.put('odd', Buffer.concat([le, Buffer.from('x')]));
  for (const f of ['nul', 'dir', 'gone', 'ff', 'vt', 'latin1', 'half', 'odd']) assert.equal(expand(`@${f}`).notes.length, 1, f);

  // Files that name each other without end, and one with too much in it.
  for (let i = 0; i < 18; i += 1) s.put(`d${i}`, i < 17 ? `@d${i + 1}` : '-last');
  assert.deepEqual(expand('@d3').argv, ['-last'], 'control');
  assert.deepEqual(expand('@d0').notes.map((n) => n.kind), ['too-deep']);
  s.put('many', '-a\n'.repeat(200001)); s.put('enough', '-a\n'.repeat(200000));
  assert.deepEqual(expand('@many').notes.map((n) => n.kind), ['too-large']);
  assert.equal(expand('@enough').notes.length, 0, 'control');

  // A run path of the Darwin loader is no file, and every tool leaves it as it is.
  assert.deepEqual(expand('-rpath', '@loader_path/../lib', '@executable_path/x', '@rpath/y').notes, []);
  assert.deepEqual(expand('@loader_path/../lib').argv, ['@loader_path/../lib']);
  // Nor does a directory that `..` would lead to make it one.
  if (process.platform !== 'win32') { mkdirSync(join(s.dir, 'lib')); assert.deepEqual(expand('@loader_path/../lib').notes, []); }
  mkdirSync(join(s.dir, 'rpath')); s.put('rpath/y', '-from-file');
  assert.deepEqual(expand('@rpath/y').argv, ['-from-file'], 'unless there is one');
  assert.equal(expand('@rpath').notes.length, 1, 'a directory is there, and cannot be read');
});

test('the linker\'s tokens keep the order of the driver line', () => {
  assert.deepEqual(
    linkerBoundTokens(['-O2', '-Wl,-plugin', 'p.so', '-o', 'app', '-Xlinker', '-z', '-Wl,now', '-lm']).map((x) => x.text),
    ['-plugin', 'p.so', '-z', 'now', '-lm'],
  );
});

test('no flag hides what is handed on behind it', () => {
  const texts = (items) => items.map((x) => x.text);
  // -MF, -o and -Xlinker each want a value here, and the next token is a carrier.
  assert.deepEqual(texts(linkerBoundTokens(['-MF', '-Wl,-plugin,p.so', '-o', '-Xlinker', '-x', '-Xlinker', '-Wl,-y'])), ['-plugin', 'p.so', '-x', '-y']);
  assert.deepEqual(texts(linkerBoundTokens(['--', 'a.o', '-Wl,b.o', '-lm'])), ['a.o', 'b.o', '-lm']);
  assert.deepEqual(
    compilerBoundTokens(['-o', '-Xclang', '-load', '-Xclang=p.so', '-Xpreprocessor', '-x', '-Wp,-y,-z', '-Xanalyzer', '-w', 'a.c']).map((x) => `${x.via}${x.text}`),
    ['-o', '-Xclang -load', '-Xclang=p.so', '-Xpreprocessor -x', '-Wp,-y', '-Wp,-z', '-Xanalyzer -w', 'a.c'],
  );
});

// ── What the plugin check does with the answer ─────────────────────────────

async function pluginCheck(cwd, argv, toolchain = {}) {
  const before = process.cwd();
  process.chdir(cwd);
  try {
    return await checkPlugins({ policy: { failOn: 'high', toolchain }, argv: ['no-such-compiler', ...argv], env: {} });
  } finally {
    process.chdir(before);
  }
}

test('a link of native objects has no pipeline to have missed', async (t) => {
  const s = scratch(t);
  s.put('a.o', ELF); s.put('b.o', ELF); s.put('bc.o', BITCODE);

  const r = await pluginCheck(s.dir, ['a.o', 'b.o', '-o', 'app'], { allowedPassPipeline: ['annotation2metadata'] });
  assert.equal(r.complete, true, r.reasons.join('; '));
  assert.deepEqual(r.findings, [], 'a pipeline that does not exist does not differ from the allowed one');
  assert.equal(r.pipeline.available, false);
  assert.equal(r.pipeline.applicable, false);
  assert.match(r.pipeline.reason, /native code/);

  // One bitcode object among them, and the check is incomplete again.
  const lto = await pluginCheck(s.dir, ['a.o', 'bc.o', '-o', 'app'], { allowedPassPipeline: ['annotation2metadata'] });
  assert.equal(lto.complete, false);
  assert.equal(lto.pipeline.applicable, true);
  assert.deepEqual(lto.findings.map((f) => f.id), ['VG-PLG-004']);
  assert.match(lto.reasons.join(), /bc\.o is LLVM bitcode/);
});

// ── Through the driver, with the real toolchain ────────────────────────────

// Under WSL the Windows directories are on PATH, and clang looks for a
// target-prefixed linker in each of them: about a second per link.
process.env.PATH = (process.env.PATH ?? '').split(delimiter).filter((d) => !d.startsWith('/mnt/')).join(delimiter);

const skip = liveBuildSkipReason();
const MAIN = 'int other(int); int main(void) { return other(1) - 1; }\n';
const OTHER = 'int other(int x) { return x; }\n';

function project(t, label, policy = {}) {
  const fx = makeFixture(label, policy);
  t.after(fx.cleanup);
  writeFileSync(join(fx.src, 'm.c'), MAIN);
  writeFileSync(join(fx.src, 'n.c'), OTHER);
  const plain = (...argv) => { const r = runClang(argv, { cwd: fx.src }); assert.equal(r.status, 0, r.stderr); };
  plain('-O2', '-c', 'm.c', '-o', 'm.o');
  plain('-O2', '-c', 'n.c', '-o', 'n.o');
  plain('-O2', '-fPIC', '-c', 'n.c', '-o', 'pic.o');
  plain('-O2', '-flto', '-c', 'n.c', '-o', 'renamed.o');
  return { ...fx, plain, cc: (...argv) => runDriver(argv, { cwd: fx.src }) };
}

test('ordinary link steps exit 0 and write what plain clang writes', { skip }, (t) => {
  const p = project(t, 'link-ordinary');
  execFileSync('ar', ['rcs', 'libn.a', 'n.o'], { cwd: p.src });
  execFileSync('ar', ['rcsT', 'libthin.a', 'n.o'], { cwd: p.src });
  const lines = [
    ['m.o', 'n.o'],
    ['m.o', 'libn.a'],
    ['m.o', 'libthin.a'],
    ['m.o', '-L.', '-ln'],
    ['m.o', 'n.o', '-lm'],
    ['m.o', 'n.o', '-static'],
    ['-shared', 'pic.o'],
    ['-r', 'm.o', 'n.o'],
    ['m.o', 'n.o', '-fuse-ld=bfd'],
    ...(whichOrNull('ld.gold') ? [['m.o', 'n.o', '-fuse-ld=gold']] : []),
    ...(whichOrNull('ld.lld-18') || whichOrNull('ld.lld') ? [['m.o', 'n.o', '-fuse-ld=lld']] : []),
  ];
  for (const line of lines) {
    const r = p.cc(...line, '-o', 'out');
    assert.equal(r.status, 0, `${line.join(' ')}: ${r.stderr}`);
    const got = readFileSync(join(p.src, 'out'));
    rmSync(join(p.src, 'out'));
    p.plain(...line, '-o', 'out');
    assert.ok(got.equals(readFileSync(join(p.src, 'out'))), `${line.join(' ')}: the bytes differ from plain clang's`);
    rmSync(join(p.src, 'out'));
  }
  for (const { record } of evidenceRecords(p.evidence)) {
    assert.equal(record.checks.pluginIntegrity.complete, true);
    assert.equal(record.checks.pluginIntegrity.pipelineAvailable, false, 'no pipeline is claimed to have been read');
  }
});

test('a C++ link step exits 0', { skip }, (t) => {
  const p = project(t, 'link-cxx');
  writeFileSync(join(p.src, 'x.cpp'), '#include <string>\nint main() { return std::string("a").size() == 1 ? 0 : 1; }\n');
  const c = runDriver(['-O2', '-c', 'x.cpp', '-o', 'x.o'], { cwd: p.src, bin: CXX_BIN });
  assert.equal(c.status, 0, c.stderr);
  const l = runDriver(['x.o', '-o', 'x'], { cwd: p.src, bin: CXX_BIN });
  assert.equal(l.status, 0, l.stderr);
});

test('make, with several files and an archive, runs to the end', { skip: skip ?? (whichOrNull('make') ? undefined : 'make is not on PATH') }, (t) => {
  const p = project(t, 'link-make');
  rmSync(join(p.src, 'm.o')); rmSync(join(p.src, 'n.o'));
  writeFileSync(join(p.src, 'Makefile'), [
    'CFLAGS = -O2 -MMD',
    'app: m.o libn.a', '\t$(CC) m.o -L. -ln -lm -o $@',
    'libn.a: n.o', '\tar rcs $@ $^',
    '%.o: %.c', '\t$(CC) $(CFLAGS) -c $< -o $@',
    '',
  ].join('\n'));
  const cc = `${process.execPath} ${CC_BIN}`;
  // -MMD names its file after the output, and once that was /dev/null. A file
  // that is there already must not have been written again either.
  const stray = () => { try { return statSync('/dev/null.d').mtimeMs; } catch { return null; } };
  const before = stray();
  execFileSync('make', [`CC=${cc}`], { cwd: p.src, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.ok(existsSync(join(p.src, 'app')));
  assert.match(readFileSync(join(p.src, 'm.d'), 'utf8'), /^m\.o: m\.c/);
  assert.equal(stray(), before);
});

test('the shadow compile leaves nothing behind, whatever the line asks it to write', { skip }, async (t) => {
  // No build follows here, so a file that appears is the check's own.
  const p = project(t, 'link-side-files');
  const tmp = join(p.dir, 'tmp'); mkdirSync(tmp);
  const [cwd, tmpdirBefore] = [process.cwd(), process.env.TMPDIR];
  t.after(() => {
    process.chdir(cwd);
    if (tmpdirBefore === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = tmpdirBefore;
  });
  process.chdir(p.src);
  process.env.TMPDIR = tmp;
  const sideFiles = () => readdirSync('/dev').filter((f) => f.startsWith('null.')).map((f) => [f, statSync(`/dev/${f}`).mtimeMs]);
  const [here, dev] = [readdirSync(p.src), sideFiles()];
  for (const flags of [
    ['-gsplit-dwarf', '-g'], ['-fsave-optimization-record'], ['-foptimization-record-file=r.yaml'], ['-ftime-trace'],
    ['-ftime-trace=t.json'], ['-save-temps'], ['-save-temps=obj'], ['--save-temps=cwd'], ['-fstack-usage'], ['-MMD', '-MP'],
    ['-MD', '-MF', 'x.d'], ['-MMD', '-MFx.d'], ['-Wp,-MMD,x.d'], ['-MJ', 'j.json'], ['-MJj.json'], ['--coverage'], ['-save-stats'],
    ['--serialize-diagnostics', 'd.dia'], ['-dumpdir', 'pre-', '-gsplit-dwarf', '-g'], ['-ox.o'], ['--output=x.o'], ['--output', 'x.o'],
    ['-gen-cdb-fragment-path', '.'], ['-fproc-stat-report=s.csv'],
    ['-Wall', '-Werror', '-lm'],
  ]) {
    const r = await checkPlugins({ policy: { failOn: 'high' }, argv: [CLANG, '-O2', 'n.c', ...flags], env: process.env });
    assert.equal(r.pipeline.available, true, `${flags.join(' ')}: ${r.pipeline.reason}`);
    assert.equal(r.complete, true, `${flags.join(' ')}: ${r.reasons.join('; ')}`);
    assert.deepEqual(readdirSync(p.src), here, flags.join(' '));
    assert.deepEqual(readdirSync(tmp), [], flags.join(' '));
  }
  assert.deepEqual(sideFiles(), dev);

  // `--` ends the options, for the shadow compile's own as well.
  const dashes = await checkPlugins({ policy: { failOn: 'high' }, argv: [CLANG, '-O2', '-c', '--', 'n.c'], env: process.env });
  assert.equal(dashes.complete, true, dashes.reasons.join('; '));

  // With nowhere private to write, it is not run, and that is not agreement.
  process.env.TMPDIR = join(p.dir, 'absent');
  const nowhere = await checkPlugins({ policy: { failOn: 'high' }, argv: [CLANG, '-O2', '-c', 'n.c'], env: process.env });
  assert.equal(nowhere.complete, false);
  assert.match(nowhere.reasons.join(), /no private directory to write to \(ENOENT\)/);
});

test('a file is a source by the suffixes clang compiles', { skip }, (t) => {
  const p = project(t, 'link-suffixes');
  const compiles = (name) => {
    writeFileSync(join(p.src, name), '\n');
    return / "-cc1(?:as)?" /.test(runClang(['-###', '-c', name], { cwd: p.src }).stderr);
  };
  for (const suffix of ['c', 'i', 'ii', 'm', 'mi', 'mii', 'mm', 'M', 'cc', 'CC', 'cp', 'cpp', 'CPP', 'c++', 'C++', 'cxx', 'CXX', 'C',
    'cu', 'cui', 'hip', 'hipi', 'cl', 'clcpp', 'hlsl', 'cppm', 'ccm', 'cxxm', 'c++m', 'iim', 'iih', 'pcm', 's', 'S', 'asm', 'll', 'bc', 'ast', 'h', 'H', 'hh', 'hpp', 'hxx',
    'o', 'a', 'so', 'lib', 'txt']) {
    const name = `x.${suffix}`;
    assert.deepEqual(normalise(['-c', name]).sources, compiles(name) ? [name] : [], name);
  }
});

test('a line that compiles nothing to code has no pipeline to have missed', { skip }, (t) => {
  const p = project(t, 'link-no-passes');
  writeFileSync(join(p.src, 'q.S'), '.globl q\nq: ret\n');
  writeFileSync(join(p.src, 'h.h'), 'int h(void);\n');
  writeFileSync(join(p.src, 'noext'), OTHER);
  const M = ['--driver-mode=g++', '-std=c++20'];
  for (const f of ['M.cppm', 'M.ccm']) writeFileSync(join(p.src, f), 'export module M; export int f() { return 1; }\n');
  p.plain(...M, '--precompile', 'M.cppm', '-o', 'M.pcm');
  for (const [line, applicable] of [
    [['--analyze', 'n.c'], false], [['--analyze', '-c', 'n.c'], false],
    [[...M, '--precompile', 'M.cppm', '-o', 'M2.pcm'], false], [[...M, '--precompile', 'M.ccm', '-o', 'M2.pcm'], false],
    [[...M, '-fmodule-header', '-xc++-header', 'h.h', '-o', 'h2.pcm'], false],
    [[...M, '-c', 'M.cppm', '-o', 'x.o'], true], [[...M, '-c', 'M.pcm', '-o', 'x.o'], true], [[...M, '-c', 'M.ccm', '-fmodule-output', '-o', 'x.o'], true],
    [['-E', 'n.c', '-o', 'n.i'], false], [['-fsyntax-only', 'n.c'], false], [['-M', 'n.c'], false], [['-c', 'q.S', '-o', 'q.o'], false],
    [['m.o', 'n.o', 'q.S', '-o', 'app'], false], [['-x', 'c-header', 'h.h', '-o', 'h.pch'], false],
    // With the assembler of another project, and with an archiver at the end.
    ...(whichOrNull('as') ? [[['-fno-integrated-as', '-c', 'q.S', '-o', 'q.o'], false], [['-fno-integrated-as', 'm.o', 'n.o', 'q.S', '-o', 'app'], false],
      [['-fno-integrated-as', '-c', 'n.c', '-o', 'x.o'], true]] : []),
    [['--emit-static-lib', 'n.o', '-o', 'libs.a'], false],
    // The controls: what does run passes is read, with or without a suffix to go by,
    // and with the name of a directory that looks like a response file.
    [['-I@scope', '-c', 'n.c', '-o', 'x.o'], true],
    [['-c', 'n.c', '-o', 'x.o'], true], [['-S', 'n.c', '-o', 'x.s'], true], [['-x', 'c', '-c', 'noext', '-o', 'x.o'], true],
    [['-E', '-Xclang', '-emit-obj', 'n.c', '-o', 'x.o'], true], [['n.c', 'q.S', 'm.o', '-o', 'app'], true],
  ]) {
    const r = p.cc('-O2', ...line);
    assert.equal(r.status, 0, `${line.join(' ')}: ${r.stderr}`);
    const { record } = evidenceRecords(p.evidence).pop();
    assert.equal(record.checks.pluginIntegrity.pipelineAvailable, applicable, line.join(' '));
    rmSync(p.evidence, { recursive: true, force: true });
  }
});

test('bitcode that reaches lld without standing on the line is exit 3', {
  skip: skip ?? (whichOrNull('ld.lld-18') || whichOrNull('ld.lld') ? undefined : 'ld.lld is absent'),
}, (t) => {
  const p = project(t, 'link-roundabout');
  const at = (f) => join(p.src, f);
  mkdirSync(at('l'));
  writeFileSync(at('ask.c'), `#pragma comment(lib, "dep")\n${MAIN}`);
  p.plain('-O2', '-c', 'ask.c', '-o', 'ask.o');
  writeFileSync(at('dirs.ld'), 'SEARCH_DIR(l)\n');
  writeFileSync(at('quoted.ld'), 'SECTIONS { "/*" : { *(nothing) } }\nINPUT(in.o)\nSECTIONS { "*/" : { *(nothing) } }\n');
  writeFileSync(at('outer.ld'), 'INCLUDE inner.ld\n');
  writeFileSync(at('inner.ld'), 'INPUT(in.o)\n');
  const ar = (out, ...objs) => { rmSync(at(out), { force: true }); execFileSync('ar', ['rc', out, ...objs], { cwd: p.src }); };
  const lines = {
    'SEARCH_DIR': ['m.o', 'dirs.ld', '-ldep'],
    '#pragma comment(lib)': ['ask.o', '-Ll'],
    'a member called __.SYMDEFx.o': ['m.o', 'sym.a'],
    '--pop-state back to static': ['m.o', '-Ll', '-Wl,-Bstatic,--push-state,-Bdynamic,--pop-state', '-lboth', '-Wl,-Bdynamic'],
    'a comment mark in a string': ['m.o', 'quoted.ld'],
    INCLUDE: ['m.o', 'outer.ld'],
    'a value to GNU ld and an input to lld': ['m.o', '-Wl,-export-dynamic-symbol,in.o'],
    '-N in front of -l': ['m.o', '-Ll', '-Wl,-N', '-lboth', '-Wl,-Bdynamic'],
    '--sysroot in two tokens': ['m.o', '-Wl,--sysroot,l', '-Wl,-L=/', '-ldep'],
  };
  for (const [object, status] of [['renamed.o', 3], ['n.o', 0]]) {
    writeFileSync(at('in.o'), readFileSync(at(object)));
    writeFileSync(at('__.SYMDEFx.o'), readFileSync(at(object)));
    ar('l/libdep.a', 'in.o'); ar('l/libboth.a', 'in.o'); ar('sym.a', '__.SYMDEFx.o');
    p.plain('-shared', 'pic.o', '-o', 'l/libboth.so');
    for (const [label, line] of Object.entries(lines)) {
      const argv = ['-fuse-ld=lld', ...line, '-o', 'app'];
      // It links, so `other` came from the file in question.
      p.plain(...argv);
      const r = p.cc(...argv);
      assert.equal(r.status, status, `${label}, ${object}: ${r.stderr}`);
    }
    // The other way round, the shared library is chosen and the archive is not read.
    const dynamic = p.cc('-fuse-ld=lld', 'm.o', '-Ll', '-Wl,--push-state,-Bstatic,--pop-state', '-lboth', '-o', 'app');
    assert.equal(dynamic.status, 0, dynamic.stderr);
  }
  const remapped = ['-fuse-ld=lld', 'm.o', 'pic.o', '-Wl,--remap-inputs=pic.o=renamed.o', '-o', 'app'];
  p.plain(...remapped);
  assert.equal(p.cc(...remapped).status, 3);
});

const skipLld = skip ?? (whichOrNull('ld.lld-18') || whichOrNull('ld.lld') ? undefined : 'ld.lld is absent');

test('an object of the line itself is read before the link is called native', { skip: skipLld }, async (t) => {
  const p = project(t, 'link-own-objects');
  const at = (f) => join(p.src, f);
  mkdirSync(at('l'));
  writeFileSync(at('ask.c'), `#pragma comment(lib, "dep")\n${MAIN}`);
  p.plain('-O2', '-S', 'ask.c', '-o', 'ask.s');
  const dep = (object) => { rmSync(at('l/libdep.a'), { force: true }); execFileSync('ar', ['rc', 'l/libdep.a', object], { cwd: p.src }); };
  const before = process.cwd();
  process.chdir(p.src);
  t.after(() => process.chdir(before));
  const passes = (await checkPlugins({ policy: { failOn: 'high' }, argv: [CLANG, '-O2', '-c', 'm.c'], env: process.env })).pipeline.passes;
  const check = (toolchain, ...argv) => checkPlugins({ policy: { failOn: 'high', toolchain }, argv: [CLANG, '-O2', '-fuse-ld=lld', ...argv, '-o', 'app'], env: process.env });
  const asked = (...argv) => check({ allowedPassPipeline: [...new Set(passes)] }, ...argv);
  for (const [object, complete] of [['renamed.o', false], ['n.o', true]]) {
    dep(object);
    p.plain('-O2', '-fuse-ld=lld', 'ask.s', '-Ll', '-o', 'app');
    // An assembled object asks for a library like any other.
    const assembled = await check({}, 'ask.s', '-Ll');
    assert.equal(assembled.complete, complete, assembled.reasons.join('; '));
    if (!complete) assert.match(assembled.reasons.join(), /in ask\.s\.o, l\/libdep\.a has the member renamed\.o/);
    // The policy that names the passes is not answered for half of them.
    for (const line of [['ask.c', '-Ll'], ['m.c', 'l/libdep.a']]) {
      const r = await asked(...line);
      assert.deepEqual(r.findings, []);
      assert.equal(r.complete, complete, `${line.join(' ')}: ${r.reasons.join('; ')}`);
    }
  }
  assert.equal((await check({}, 'ask.c', '-Ll')).complete, true, 'and is not waited for where no policy asks');
  const bitcode = await asked('-Xclang', '-emit-llvm-bc', 'm.c', 'n.o');
  assert.match(bitcode.reasons.join(), /the pipeline the linker runs was not captured: m\.c\.o is LLVM bitcode/);
  const remapped = await asked('m.c', 'n.o', '-Wl,--remap-inputs=n.o=renamed.o');
  assert.match(remapped.reasons.join(), /the pipeline the linker may run was not captured/);
  // What cannot be compiled twice is not guessed at.
  const piped = await check({}, '-x', 'assembler', '-', '-x', 'none', 'n.o');
  assert.match(piped.reasons.join(), /were not read: a source is not a regular file/);
  writeFileSync(at('bad.s'), 'no such instruction\n');
  assert.match((await check({}, 'bad.s')).reasons.join(), /compiling bad\.s to the side ended with exit 1/);
  writeFileSync(at('more.cfg'), 'ask.s\n');
  assert.match((await check({}, '--config=./more.cfg', 'n.o')).reasons.join(), /were not read: the compiler reports other steps/);
  assert.deepEqual(readdirSync(tmpdir()).filter((f) => f.startsWith('vg-shadow-')).filter((f) => existsSync(join(tmpdir(), f, '0'))), []);
});

test('a linker that was copied to the name ld is still known for what it is', { skip }, (t) => {
  const s = scratch(t);
  for (const [name, kind] of [['ld.bfd', 'gnu'], ['ld.gold', 'gnu'], ['ld.lld', 'linker'], ['ld.lld-18', 'linker']]) {
    const found = whichOrNull(name);
    if (!found) { t.diagnostic(`${name} is not on PATH`); continue; }
    copyFileSync(found, join(s.dir, 'ld'));
    assert.equal(programKind(join(s.dir, 'ld')), kind, name);
  }
});

test('a link for another target is read in the terms of its own linker', { skip: skipLld }, (t) => {
  const p = project(t, 'link-targets');
  const at = (f) => join(p.src, f);
  const NONE = ['-fuse-ld=lld', '-nostdlib'];
  // GNU ar writes no index for Mach-O objects, and ld64.lld wants one.
  const llvmAr = whichOrNull('llvm-ar-18') || whichOrNull('llvm-ar');
  const TARGETS = {
    wasm32: { link: ['-nostdlib', '-Wl,--no-entry,--export=start'], lib: 'libh.a', by: [['-Ll', '-lh']] },
    'x86_64-w64-mingw32': { link: [...NONE, '-Wl,-e,start'], lib: 'h.lib', by: [['-Ll', '-lh'], ['-Wl,-Xlink=-libpath:l,-Xlink=-defaultlib:h']], ask: '#pragma comment(lib, "h")', askLine: ['-Ll'] },
    'x86_64-pc-windows-msvc': { link: [...NONE, '-Wl,-entry:start,-subsystem:console'], lib: 'h.lib', by: [['-Wl,-libpath:l,-defaultlib:h'], ['-Wl,/LIBPATH:l,h.lib']], ask: '#pragma comment(lib, "h")', askLine: ['-Wl,-libpath:l'] },
    'x86_64-apple-macos11': { link: [...NONE, '-dynamiclib'], lib: 'libh.a', by: [['-Ll', '-lh'], ['-Ll', '-Wl,-needed-lh'], ['-FF', '-framework', 'K'], ['-Wl,-force_load,l/libh.a']] },
  };
  const START = 'int other(int); int start(void) { return other(1); }\n';
  for (const [target, { link, lib, by, ask, askLine }] of Object.entries(TARGETS)) {
    if (target.includes('apple') && !llvmAr) { t.diagnostic(`llvm-ar is absent: ${target} was not run`); continue; }
    const T = [`--target=${target}`, '-O2'];
    for (const d of ['l', 'F']) rmSync(at(d), { recursive: true, force: true });
    mkdirSync(at('l')); mkdirSync(at('F/K.framework'), { recursive: true });
    writeFileSync(at('s.c'), START); writeFileSync(at('s-ask.c'), `${ask ?? ''}\n${START}`);
    p.plain(...T, '-c', 's.c', '-o', 's.o'); p.plain(...T, '-c', 's-ask.c', '-o', 's-ask.o');
    p.plain(...T, '-c', 'n.c', '-o', 'native.o'); p.plain(...T, '-flto', '-c', 'n.c', '-o', 'bit.o');
    const run = (status, ...line) => {
      const argv = [...T, ...link, ...line, '-o', 'app'];
      const plain = runClang(argv, { cwd: p.src });
      assert.equal(plain.status, 0, `${argv.join(' ')}: ${plain.stderr}`);
      const r = p.cc(...argv);
      assert.equal(r.status, status, `${argv.join(' ')}: ${r.stderr}`);
    };
    run(0, 's.o', 'native.o');
    run(3, 's.o', 'bit.o');
    for (const [object, status] of [['native.o', 0], ['bit.o', 3]]) {
      for (const f of [`l/${lib}`, 'F/K.framework/K']) { rmSync(at(f), { force: true }); execFileSync(llvmAr || 'ar', ['rcs', f, object], { cwd: p.src }); }
      for (const line of by) run(status, 's.o', ...line);
      if (ask && target.endsWith('msvc')) run(status, 's-ask.o', ...askLine);
    }
  }
});

test('a link that embeds a file, or assigns symbols in a script, exits 0', { skip }, (t) => {
  const p = project(t, 'link-embed');
  writeFileSync(join(p.src, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));
  writeFileSync(join(p.src, 'sym.ld'), 'zed = 0x1234;\n');
  const linkers = ['bfd', whichOrNull('ld.lld-18') || whichOrNull('ld.lld') ? 'lld' : null].filter(Boolean);
  for (const ld of linkers) {
    for (const line of [['-Wl,-b,binary,logo.png,-b,default'], ['-Wl,--format=binary,logo.png,--format=default'], ['sym.ld'],
      ['-Wl,-rpath,@loader_path/../lib']]) {
      const r = p.cc(`-fuse-ld=${ld}`, 'm.o', 'n.o', ...line, '-o', 'app');
      assert.equal(r.status, 0, `${ld} ${line.join(' ')}: ${r.stderr}`);
    }
  }
});

test('bitcode in a link step is still exit 3, renamed or archived', { skip }, (t) => {
  const p = project(t, 'link-bitcode');
  execFileSync('ar', ['rc', 'libbc.a', 'renamed.o'], { cwd: p.src });
  const lld = whichOrNull('ld.lld-18') || whichOrNull('ld.lld');
  // Without lld the link itself may fail, which is exit 1 and says nothing here.
  if (!lld) { t.diagnostic('ld.lld is absent: the bitcode link was not run'); return; }
  for (const line of [['m.o', 'renamed.o'], ['m.o', 'libbc.a'], ['m.o', '-L.', '-lbc'], ['-flto', 'm.o', 'n.o']]) {
    const r = p.cc('-fuse-ld=lld', ...line, '-o', 'app');
    assert.equal(r.status, 3, `${line.join(' ')}: ${r.stderr}`);
  }
});

test('-c with no source is not turned into a clean link', { skip }, (t) => {
  const p = project(t, 'link-c-only');
  const r = p.cc('-c', 'm.o', '-o', 'x.o');
  assert.notEqual(r.status, 0);
});

test('one-step -flto is complete until the policy asks about the pipeline', { skip }, async (t) => {
  const p = project(t, 'link-onestep');
  const argv = [CLANG, '-O2', '-flto', 'm.c', 'n.c', '-o', 'app'];
  const before = process.cwd();
  process.chdir(p.src);
  t.after(() => process.chdir(before));

  const plain = await checkPlugins({ policy: { failOn: 'high' }, argv, env: process.env });
  assert.equal(plain.pipeline.available, true, plain.pipeline.reason);
  assert.equal(plain.complete, true, plain.reasons.join('; '));

  const allowed = [...new Set(plain.pipeline.units.flatMap((u) => u.passes))];
  const asked = await checkPlugins({ policy: { failOn: 'high', toolchain: { allowedPassPipeline: allowed } }, argv, env: process.env });
  assert.deepEqual(asked.findings, [], 'the compile-time half agrees');
  assert.equal(asked.complete, false);
  assert.match(asked.reasons.join(), /the pipeline the linker runs was not captured/);

  // The control: the same question about a build with no link-time pipeline.
  const native = argv.filter((a) => a !== '-flto');
  const n = await checkPlugins({ policy: { failOn: 'high' }, argv: native, env: process.env });
  const nAllowed = [...new Set(n.pipeline.units.flatMap((u) => u.passes))];
  const nAsked = await checkPlugins({ policy: { failOn: 'high', toolchain: { allowedPassPipeline: nAllowed } }, argv: native, env: process.env });
  assert.equal(nAsked.complete, true, nAsked.reasons.join('; '));
});
