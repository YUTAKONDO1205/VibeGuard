// What the name of a compiler-generated C++ entity explains, and what it does not.
//
//   node --test compiler/elf-verifier/test/generated-names.test.mjs
//
// The image is a plain object with the fields the classifier reads, so nothing
// here says what a compiler emits. The names and the symbol types were read off
// clang-18 output first (2026-12-24, x86-64, -O0).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { SHF, SHN, STB, STT } from '../lib/elf.mjs';
import { classifyArtifact } from '../lib/origins.mjs';

const TEXT = 1;
const RODATA = 2;
const sections = [
  { index: 0, name: '', sh_flags: 0, sh_type: 0, sh_size: 0 },
  { index: TEXT, name: '.text', sh_flags: SHF.ALLOC | SHF.EXECINSTR, sh_type: 1, sh_size: 64 },
  { index: RODATA, name: '.data.rel.ro', sh_flags: SHF.ALLOC | SHF.WRITE, sh_type: 1, sh_size: 64 },
];

function verdictOf(name, type, shndx, basenames = ['unit.cc']) {
  const symbol = { name, type, bind: STB.GLOBAL, st_shndx: shndx, st_value: 0n, st_size: 8n };
  const { items } = classifyArtifact({
    elf: { sections, symtab: [symbol], dynsym: [], dynamic: [], relocations: [], initArrays: [] },
    baseline: { defined: [], undefined: [], sections: [], initArrays: [] },
    baselineState: 'matched',
    source: { available: true, identifiers: new Set(['Shape', 'main', 'c']), sourceBasenames: new Set(basenames) },
    libs: { available: true, resolve: () => null, symbols: new Map(), needed: [], resolved: [], missing: [] },
    flags: [],
  });
  const item = items.find((i) => i.kind === 'defined-symbol' && i.name === name);
  assert.ok(item, `${name} was not classified`);
  return item.verdict;
}

const DATA = ['_ZTV5Shape', '_ZTT5Shape', '_ZTI5Shape', '_ZTS5Shape', '_ZTC5Shape0_5Shape', '_ZGVZ4mainE1c'];

test('the name of generated data explains data', () => {
  for (const name of DATA) assert.equal(verdictOf(name, STT.OBJECT, RODATA), 'Explained', name);
});

test('and does not explain a function, or anything in an executable section', () => {
  for (const name of DATA) {
    assert.equal(verdictOf(name, STT.FUNC, TEXT), 'Unexplained', `${name}, a function`);
    assert.equal(verdictOf(name, STT.FUNC, RODATA), 'Unexplained', `${name}, a function outside .text`);
    assert.equal(verdictOf(name, STT.NOTYPE, TEXT), 'Unexplained', `${name}, untyped code`);
    assert.equal(verdictOf(name, STT.OBJECT, TEXT), 'Unexplained', `${name}, called an object`);
  }
});

test('a function of the source, and a thunk, are still explained', () => {
  assert.equal(verdictOf('_ZN5ShapeD2Ev', STT.FUNC, TEXT), 'Explained');
  assert.equal(verdictOf('_ZThn8_N5ShapeD1Ev', STT.FUNC, TEXT), 'Explained');
});

test('a static initialiser is tied to its file by the name clang makes of it', () => {
  assert.equal(verdictOf('_GLOBAL__sub_I_unit.cc', STT.FUNC, TEXT), 'Explained');
  assert.equal(verdictOf('_GLOBAL__sub_I_my_unit_2_.cc', STT.FUNC, TEXT, ['my-unit(2).cc']), 'Explained');
  assert.equal(verdictOf('_GLOBAL__sub_I_other.cc', STT.FUNC, TEXT, ['my-unit(2).cc']), 'Unexplained');
});

test('an absolute symbol has no section, and is not taken for code', () => {
  assert.equal(verdictOf('_ZTV5Shape', STT.OBJECT, SHN.ABS), 'Explained');
});
