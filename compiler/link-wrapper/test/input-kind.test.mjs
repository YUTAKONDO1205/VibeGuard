// What a file that a linker read is, from its bytes.
//
// The texts called scripts here were each given as an input file to LLD 18.1.3, GNU
// ld 2.42 and gold, and at least one of them took it. The texts under `list` were
// refused by all three.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { MAX_TEXT_BYTES, contentKind, textKind } from '../lib/input-kind.mjs';
import { scratch } from './helpers.mjs';

const each = (kind, texts) => { for (const t of texts) assert.equal(textKind(t), kind, JSON.stringify(t)); };

test('a script is known by its statements, whichever they are', () => {
  each('script', [
    'SECTIONS { /DISCARD/ : { *guard.o(.init_array .init_array.*) } } INSERT AFTER .rodata;',
    'SECTIONS{.a:{*(.a)}}INSERT AFTER .b;',
    'OVERWRITE_SECTIONS { .junk : { *guard.o(.init_array) } }', 'OVERWRITE_SECTIONS { .junk : { *guard.o(.init_array) } };',
    'vgx = 1;', '"vgx" = 1;', 'vgx = 1,', '. = 0x1000;', 'vgx = MAX(1, 2);',
    ...['+=', '-=', '*=', '/=', '^=', '&=', '|=', '<<=', '>>='].map((op) => `vgx ${op} 1;`),
    'PROVIDE(vgx = 1);', 'EXTERN(puts)', 'ENTRY(main)', 'ASSERT(1, "x")', 'OPTION("--plugin=p.so")',
    'MEMORY { r (rx) : ORIGIN = 0, LENGTH = 1M }', 'PHDRS { text PT_LOAD; }', 'VERSION { V1 { global: main; }; }',
    'INCLUDE more.ld', 'INCLUDE "more.ld";', 'INSERT AFTER .text;', 'FORCE_COMMON_ALLOCATION',
    'STARTUP(main.o)', 'OUTPUT(other)', 'NOCROSSREFS(.a .b)',
    // LLD takes the first `(` for a name here, and the script behind it is read.
    'SEARCH_DIR ( ( ) SECTIONS { /DISCARD/ : { *(.a) } } INSERT AFTER .b; SEARCH_DIR ( ) )',
    'OUTPUT_ARCH ( ( ) SECTIONS { /DISCARD/ : { *(.a) } } INSERT AFTER .b; OUTPUT ( ) )',
    'INPUT ( AS_NEEDED ( AS_NEEDED ( ) ) vgx = 1; SEARCH_DIR ( ) )',
    // A stub that does one thing more is no stub.
    'GROUP ( libc.so.6 ) vgx = 1;', 'OUTPUT_FORMAT(elf64-x86-64) SECTIONS { }',
    // A comment mark in a string opens nothing, and LLD takes a NUL in a comment.
    'EXTERN("/*") vgx = 1; EXTERN("*/")', '/* \0 */ vgx = 1;',
    // Names that every JavaScript object has.
    'EXTERN(constructor)', 'toString = 1;',
  ]);
});

test('a library that is a text and says only where the library is, is a stub', () => {
  each('stub', [
    // libc.so, libm.so and libgcc_s.so of Ubuntu 24.04, and the shape of libncurses.so.
    '/* GNU ld script\n   Use the shared library, but some functions are only in\n   the static library, so try that secondarily.  */\nOUTPUT_FORMAT(elf64-x86-64)\nGROUP ( /lib/x86_64-linux-gnu/libc.so.6 /usr/lib/x86_64-linux-gnu/libc_nonshared.a  AS_NEEDED ( /lib64/ld-linux-x86-64.so.2 ) )\n',
    '/* GNU ld script\n*/\nOUTPUT_FORMAT(elf64-x86-64)\nGROUP ( /lib/x86_64-linux-gnu/libm.so.6  AS_NEEDED ( /lib/x86_64-linux-gnu/libmvec.so.1 ) )\n',
    '/* GNU ld script\n   Use the shared library, but some functions are only in\n   the static library.  */\nGROUP ( libgcc_s.so.1 -lgcc )\n',
    'INPUT(libncurses.so.6 -ltinfo)\n',
    'SEARCH_DIR(.) TARGET(elf64-x86-64) OUTPUT_ARCH(i386:x86-64) INPUT(-lm);',
  ]);
});

test('a text that no linker takes for a script is a list', () => {
  each('list', [
    '{ global: *; };', 'V1 { global: a; local: *; };\nV2 { global: b; } V1;\n', '{ extern "C++" { "f(int)"; ns::*; }; };', '{ main; };',
    '{ global: extern "C++" { f*; "g(int)"; }; local: *; };',
    'main\nguard\n', 'main guard 10\n', 'old.o=new.o\n*.x=y.o\n', 'vgx = 1\n',
    // Demangled names in an ordering file, a program, a style sheet.
    'std::foo(int, char)\nmain\n', 'function f() { return 1; }', 'body { color: red; }',
  ]);
});

test('what does nothing is empty, and what cannot be told apart is said to be unknown', () => {
  each('empty', ['', '\n', ';;', '/* only a comment */', '# only a comment\n']);
  each('unknown', ['<p>a;b</p>', '{"a": 1, "b": [1,2]}', 'GROUP ( a ) /* SECTIONS {', 'GROUP ( a', 'SECTIONS {', 'vgx = (1;',
    // Not in the form of a symbol list, so it may be a command that is not known here.
    'V1 { .junk : { *(.a) } };', 'V1 { a: { b; }; };', '{ a(b); };',
    // LLD 18 fails on it, and only because it splits no word at the `=`.
    'vgx=1;']);
  each('partial', ['module.exports = f; function g() { return 1; }', 'ENTRY(main) \xff(']);
});

test('the bytes decide and the name does not', () => {
  const dir = scratch('kind');
  const kind = (name, bytes) => { writeFileSync(join(dir, name), bytes, 'latin1'); return contentKind(join(dir, name)); };
  assert.deepEqual(kind('elf.ld', '\x7fELF\x02\x01\x01\x00'), { kind: 'object' });
  assert.deepEqual(kind('ar.ld', '!<arch>\n'), { kind: 'object' });
  assert.deepEqual(kind('thin.ld', '!<thin>\nSECTIONS { }'), { kind: 'object' });
  assert.deepEqual(kind('bc.txt', 'BC\xc0\xde1234'), { kind: 'object' });
  assert.deepEqual(kind('wrapped.txt', '\xde\xc0\x17\x0b1234'), { kind: 'object' });
  const script = kind('main.o', 'vgx = 1;');
  assert.equal(script.kind, 'script');
  assert.match(script.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(kind('libm.so', 'GROUP ( -lm )'), { kind: 'stub' });
  // One byte too long to be read as text, whatever it says.
  writeFileSync(join(dir, 'long.txt'), 'main\n');
  truncateSync(join(dir, 'long.txt'), MAX_TEXT_BYTES + 1);
  assert.deepEqual(contentKind(join(dir, 'long.txt')), { kind: 'unknown', error: 'too large to be read as text' });
  mkdirSync(join(dir, 'd'));
  assert.equal(contentKind(join(dir, 'd')).kind, 'unreadable');
  assert.deepEqual(contentKind(join(dir, 'gone')), { kind: 'missing', error: 'ENOENT' });
});

test('a stub says when it names a file in a way LLD does not keep', () => {
  const dir = scratch('rewritten');
  const is = (name) => { writeFileSync(join(dir, 'x.so'), `GROUP ( ${name} )`); return contentKind(join(dir, 'x.so')).rewritten === true; };
  for (const name of ['a\\b.txt', 'lnk/../x.txt', '../lnk/../x.txt', 'lnk//./../x.txt', '.../../x.txt', 'v1./../x.txt', '-Llnk/..']) assert.equal(is(name), true, name);
  for (const name of ['/lib/x86_64-linux-gnu/libc.so.6', './x.txt', '../x.txt', '../../x.txt', './../x.txt', 'a/..b', 'a..b/x.txt']) assert.equal(is(name), false, name);
});
