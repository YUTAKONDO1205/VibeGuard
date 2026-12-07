// Tests for lib/symbols.mjs (elf.symbol-table) over SYNTHETIC files.
//
//   node --test compiler/elf-verifier/test/symbols.test.mjs
//
// Every file here is assembled byte by byte by ./synth-elf64.mjs plus the
// symbol-table and relocation helpers below, so a pass proves the reader
// decides from the fields it says it reads -- st_shndx, st_info, the
// containing function's [st_value, st_value + st_size), the relocation's
// symbol index -- and nothing about what a toolchain emits. What clang-18 and
// gcc-13 emit is in ./scan-matrix.test.mjs. These cases exist so the branches
// are exercised where no compiler is installed, and for the ones a toolchain
// will not produce on demand: a symbol table or relocation section that runs
// past the end of the file, and an SHT_REL section. Each must come out as
// something other than CLEAN.
//
// No toolchain is needed and nothing is skipped.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readElf, ET, SHT, SHF, STB, STT, STV } from '../lib/elf.mjs';
import {
  scanDefinedSymbols, scanSymbolReferences, exitCodeForSymbols, SYMBOL_VERDICT,
} from '../lib/symbols.mjs';
import { buildElf64 } from './synth-elf64.mjs';

let TMP;
before(() => { TMP = mkdtempSync(join(tmpdir(), 'vg-symbols-')); });
after(() => { if (TMP) rmSync(TMP, { recursive: true, force: true }); });

const SHENT = 64;
const R_X86_64_PLT32 = 4;
const R_X86_64_JUMP_SLOT = 7;

/** `.strtab` bytes and each name's offset in it. */
function strtab(names) {
  const offsets = new Map();
  let acc = 1;
  const parts = [Buffer.from('\0')];
  for (const n of names) {
    offsets.set(n, acc);
    parts.push(Buffer.from(`${n}\0`, 'latin1'));
    acc += n.length + 1;
  }
  return { data: Buffer.concat(parts), offsets };
}

/** Elf64_Sym entries after the null entry. `sym = { name, bind, type, shndx, value, size, vis }`. */
function symtabData(syms, offsets) {
  const out = Buffer.alloc((syms.length + 1) * 24);
  syms.forEach((s, i) => {
    const o = (i + 1) * 24;
    out.writeUInt32LE(offsets.get(s.name), o);
    out[o + 4] = ((s.bind ?? STB.GLOBAL) << 4) | (s.type ?? STT.FUNC);
    out[o + 5] = s.vis ?? STV.DEFAULT;
    out.writeUInt16LE(s.shndx ?? 0, o + 6);
    out.writeBigUInt64LE(BigInt(s.value ?? 0), o + 8);
    out.writeBigUInt64LE(BigInt(s.size ?? 0), o + 16);
  });
  return out;
}

/** Elf64_Rela entries. `rel = { offset, sym (1-based index into the table), type }`. */
function relaData(rels) {
  const out = Buffer.alloc(rels.length * 24);
  rels.forEach((r, i) => {
    out.writeBigUInt64LE(BigInt(r.offset), i * 24);
    out.writeBigUInt64LE((BigInt(r.sym) << 32n) | BigInt(r.type), i * 24 + 8);
    out.writeBigInt64LE(-4n, i * 24 + 16);
  });
  return out;
}

/** Overwrite one section header field after the build. `field` is the byte offset inside Elf64_Shdr. */
function patchShdr(buf, index, field, value, width = 8) {
  const shoff = Number(buf.readBigUInt64LE(40));
  const o = shoff + index * SHENT + field;
  if (width === 8) buf.writeBigUInt64LE(BigInt(value), o);
  else buf.writeUInt32LE(value, o);
}
const SH_INFO = 44;
const SH_SIZE = 32;

let n = 0;
function write(buf) {
  const p = join(TMP, `sym-${n++}`);
  writeFileSync(p, buf);
  const elf = readElf(p);
  assert.ok(elf.supported, elf.reason);
  return elf;
}

/**
 * A relocatable object: .text (index 1), .strtab (2), .symtab (3) and,
 * when `rels` is given, .rela.text (4) applying to .text.
 */
function object({ syms, rels = null, symtabName = '.symtab', extra = [], patch = null }) {
  const { data: str, offsets } = strtab(syms.map((s) => s.name));
  const sections = [
    { name: '.text', type: SHT.PROGBITS, flags: SHF.ALLOC | SHF.EXECINSTR, data: Buffer.alloc(0x100, 0x90) },
    { name: '.strtab', type: SHT.STRTAB, data: str },
    { name: symtabName, type: symtabName === '.symtab' ? SHT.SYMTAB : SHT.PROGBITS, data: symtabData(syms, offsets), entsize: 24, link: 2 },
  ];
  if (rels) sections.push({ name: '.rela.text', type: SHT.RELA, flags: SHF.INFO_LINK, data: relaData(rels), entsize: 24, link: 3 });
  sections.push(...extra);
  const buf = buildElf64({ type: ET.REL, sections });
  if (rels) patchShdr(buf, 4, SH_INFO, 1, 4);
  if (patch) patch(buf);
  return write(buf);
}

// Two functions in .text, each calling one undefined symbol.
//   vg_subject   [0x00, 0x40)  calls system   (relocation at 0x10)
//   vg_ctrl      [0x40, 0x80)  calls getenv   (relocation at 0x50)
const CALLS = [
  { name: 'vg_subject', bind: STB.LOCAL, shndx: 1, value: 0x00, size: 0x40 },
  { name: 'vg_ctrl', shndx: 1, value: 0x40, size: 0x40 },
  { name: 'system', type: STT.NOTYPE },
  { name: 'getenv', type: STT.NOTYPE },
];
const CALL_RELS = [
  { offset: 0x10, sym: 3, type: R_X86_64_PLT32 },
  { offset: 0x50, sym: 4, type: R_X86_64_PLT32 },
];

// Defined endpoints: one static, one external, one hidden.
const ENDPOINTS = [
  { name: 'vg_debug_shell', bind: STB.LOCAL, shndx: 1, value: 0x00, size: 0x10 },
  { name: 'vg_control_endpoint', shndx: 1, value: 0x10, size: 0x10 },
  { name: 'vg_hidden_endpoint', shndx: 1, value: 0x20, size: 0x10, vis: STV.HIDDEN },
  { name: 'vg_debug_dump_state.part.0', bind: STB.LOCAL, shndx: 1, value: 0x30, size: 0x10 },
  { name: 'vg_data_not_a_function', type: STT.OBJECT, shndx: 1, value: 0x40, size: 0x10 },
];

/** A dynamic image with .text (1), .dynstr (2) and .dynsym (3), and no .symtab. */
function strippedDynamic(syms) {
  const { data: str, offsets } = strtab(syms.map((s) => s.name));
  return write(buildElf64({
    type: ET.DYN,
    sections: [
      { name: '.text', type: SHT.PROGBITS, flags: SHF.ALLOC | SHF.EXECINSTR, data: Buffer.alloc(0x40, 0x90) },
      { name: '.dynstr', type: SHT.STRTAB, flags: SHF.ALLOC, data: str },
      { name: '.dynsym', type: SHT.DYNSYM, flags: SHF.ALLOC, data: symtabData(syms, offsets), entsize: 24, link: 2 },
    ],
  }));
}

describe('defined', () => {
  test('a defined function is a hit, an absent one is clean, and the control must be there', () => {
    const elf = object({ syms: ENDPOINTS });
    const hit = scanDefinedSymbols(elf, { forbid: ['vg_debug_shell'], expect: ['vg_control_endpoint'] });
    assert.equal(hit.verdict, SYMBOL_VERDICT.HITS);
    assert.equal(exitCodeForSymbols(hit), 2);
    const clean = scanDefinedSymbols(elf, { forbid: ['vg_debug_absent'], expect: ['vg_control_endpoint'] });
    assert.equal(clean.verdict, SYMBOL_VERDICT.CLEAN);
    assert.equal(exitCodeForSymbols(clean), 0);
  });

  test('a clone of the name is the function; a data object of the name is not', () => {
    const elf = object({ syms: ENDPOINTS });
    assert.equal(scanDefinedSymbols(elf, { forbid: ['vg_debug_dump_state'], expect: ['vg_control_endpoint'] }).verdict, SYMBOL_VERDICT.HITS);
    assert.equal(scanDefinedSymbols(elf, { forbid: ['vg_data_not_a_function'], expect: ['vg_control_endpoint'] }).verdict, SYMBOL_VERDICT.CLEAN);
  });

  test('a control that is not defined -> BROKEN, exit 3, and the hit is not reported', () => {
    const elf = object({ syms: ENDPOINTS });
    const r = scanDefinedSymbols(elf, { forbid: ['vg_debug_shell'], expect: ['vg_control_absent'] });
    assert.equal(r.verdict, SYMBOL_VERDICT.BROKEN);
    assert.equal(exitCodeForSymbols(r), 3);
    assert.deepEqual(r.hits, []);
  });

  test('no control at all -> BROKEN; `expect` left out -> refused', () => {
    const elf = object({ syms: ENDPOINTS });
    assert.equal(scanDefinedSymbols(elf, { forbid: ['vg_debug_absent'], expect: [] }).verdict, SYMBOL_VERDICT.BROKEN);
    assert.throws(() => scanDefinedSymbols(elf, { forbid: ['vg_debug_absent'] }), TypeError);
  });

  test('exported-only in an object: a static and a hidden function are not exported', () => {
    const elf = object({ syms: ENDPOINTS });
    const opts = { expect: ['vg_control_endpoint'], exportedOnly: true };
    assert.equal(scanDefinedSymbols(elf, { ...opts, forbid: ['vg_debug_shell'] }).verdict, SYMBOL_VERDICT.CLEAN);
    assert.equal(scanDefinedSymbols(elf, { ...opts, forbid: ['vg_hidden_endpoint'] }).verdict, SYMBOL_VERDICT.CLEAN);
    assert.equal(scanDefinedSymbols(elf, { ...opts, forbid: ['vg_control_endpoint'] }).verdict, SYMBOL_VERDICT.HITS);
  });

  test('no .symtab -> BROKEN, not clean: a stripped file has lost the local names', () => {
    const elf = object({ syms: ENDPOINTS, symtabName: '.not_a_symtab' });
    const r = scanDefinedSymbols(elf, { forbid: ['vg_debug_absent'], expect: ['vg_control_endpoint'] });
    assert.equal(r.verdict, SYMBOL_VERDICT.BROKEN);
    assert.match(r.brokenReasons.join(' '), /has no \.symtab/);
  });

  test('a stripped image whose control IS exported: the full question is BROKEN, the exported-only one answers', () => {
    // The case the no-.symtab rule exists for. The control is in .dynsym, so a
    // reader that only checked its control would be satisfied, and the static
    // endpoint -- whose name strip removed -- would read as not defined.
    const elf = strippedDynamic([{ name: 'vg_control_endpoint', shndx: 1, value: 0x10, size: 0x10 }]);
    const full = scanDefinedSymbols(elf, { forbid: ['vg_debug_shell'], expect: ['vg_control_endpoint'] });
    assert.equal(full.verdict, SYMBOL_VERDICT.BROKEN);
    assert.match(full.brokenReasons.join(' '), /has no \.symtab/);
    assert.equal(full.controls[0].found, true, 'the control was found: BROKEN here comes from the missing .symtab alone');
    const exported = scanDefinedSymbols(elf, { forbid: ['vg_debug_shell'], expect: ['vg_control_endpoint'], exportedOnly: true });
    assert.equal(exported.verdict, SYMBOL_VERDICT.CLEAN);
  });

  test('a .symtab that runs past the end of the file -> BROKEN, not clean', () => {
    // The forbidden name sits in the entries that are not in the file.
    const elf = object({
      syms: ENDPOINTS,
      patch: (buf) => patchShdr(buf, 3, SH_SIZE, 24 * 4096),
    });
    const r = scanDefinedSymbols(elf, { forbid: ['vg_debug_absent'], expect: ['vg_control_endpoint'] });
    assert.equal(r.verdict, SYMBOL_VERDICT.BROKEN, JSON.stringify(r.brokenReasons));
    assert.match(r.brokenReasons.join(' '), /past the end of the file/);
  });
});

describe('referenced, object', () => {
  test('a relocation against an undefined symbol is a reference; the control is another one', () => {
    const elf = object({ syms: CALLS, rels: CALL_RELS });
    const r = scanSymbolReferences(elf, { forbid: ['system'], expect: ['getenv'] });
    assert.equal(r.verdict, SYMBOL_VERDICT.HITS);
    assert.deepEqual(r.hits[0].references.map((x) => x.function), ['vg_subject']);
    assert.equal(scanSymbolReferences(elf, { forbid: ['strcpy'], expect: ['getenv'] }).verdict, SYMBOL_VERDICT.CLEAN);
  });

  test('--within counts inside that function only, and the control can be scoped the same way', () => {
    const elf = object({ syms: CALLS, rels: CALL_RELS });
    assert.equal(scanSymbolReferences(elf, { forbid: ['system'], within: 'vg_ctrl', expect: ['vg_ctrl::getenv'] }).verdict, SYMBOL_VERDICT.CLEAN);
    assert.equal(scanSymbolReferences(elf, { forbid: ['system'], within: 'vg_subject', expect: ['vg_ctrl::getenv'] }).verdict, SYMBOL_VERDICT.HITS);
    // The scoped control is not satisfied by the same symbol in another function.
    assert.equal(scanSymbolReferences(elf, { forbid: ['system'], expect: ['vg_subject::getenv'] }).verdict, SYMBOL_VERDICT.BROKEN);
  });

  test('--within a function that is not defined -> NOT_OBSERVED, never CLEAN', () => {
    const elf = object({ syms: CALLS, rels: CALL_RELS });
    const r = scanSymbolReferences(elf, { forbid: ['system'], within: 'vg_inlined_away', expect: ['getenv'] });
    assert.equal(r.verdict, SYMBOL_VERDICT.NOT_OBSERVED);
    assert.equal(exitCodeForSymbols(r), 3);
  });

  test('an undefined symbol with no relocation still counts as asked for', () => {
    const elf = object({ syms: CALLS, rels: [CALL_RELS[1]] });
    const r = scanSymbolReferences(elf, { forbid: ['system'], expect: ['getenv'] });
    assert.equal(r.verdict, SYMBOL_VERDICT.HITS);
    assert.equal(r.hits[0].undefinedWithoutRelocation, true);
  });

  test('a relocation section that runs past the end of the file -> NOT_OBSERVED, not clean', () => {
    // The forbidden symbol has no undefined entry of its own here, so the only
    // evidence of it would be in the relocations that are not in the file.
    const syms = CALLS.filter((s) => s.name !== 'system');
    const elf = object({
      syms,
      rels: [{ offset: 0x50, sym: 3, type: R_X86_64_PLT32 }],
      patch: (buf) => patchShdr(buf, 4, SH_SIZE, 24 * 4096),
    });
    const r = scanSymbolReferences(elf, { forbid: ['system'], expect: ['getenv'] });
    assert.equal(r.verdict, SYMBOL_VERDICT.NOT_OBSERVED, JSON.stringify(r.notObserved));
    assert.match(r.notObserved.map((x) => x.why).join(' '), /past the end of the file/);
  });

  test('an SHT_REL section is not read, and says so -> NOT_OBSERVED', () => {
    const elf = object({
      syms: CALLS, rels: CALL_RELS,
      extra: [{ name: '.rel.data', type: SHT.REL, data: Buffer.alloc(16), entsize: 16, link: 3 }],
    });
    const r = scanSymbolReferences(elf, { forbid: ['strcpy'], expect: ['getenv'] });
    assert.equal(r.verdict, SYMBOL_VERDICT.NOT_OBSERVED);
  });

  test('an object with no .symtab -> BROKEN', () => {
    const elf = object({ syms: CALLS, symtabName: '.not_a_symtab' });
    const r = scanSymbolReferences(elf, { forbid: ['system'], expect: ['getenv'] });
    assert.equal(r.verdict, SYMBOL_VERDICT.BROKEN);
    assert.match(r.brokenReasons.join(' '), /no \.symtab/);
  });
});

describe('referenced, linked', () => {
  // A dynamic image: .dynstr (1), .dynsym (2), .rela.plt (3).
  function dynImage({ withDynsym = true, imports = ['system', 'getenv'], type = ET.DYN } = {}) {
    const syms = imports.map((name) => ({ name, type: STT.FUNC }));
    const { data: str, offsets } = strtab(syms.map((s) => s.name));
    const sections = withDynsym ? [
      { name: '.dynstr', type: SHT.STRTAB, flags: SHF.ALLOC, data: str },
      { name: '.dynsym', type: SHT.DYNSYM, flags: SHF.ALLOC, data: symtabData(syms, offsets), entsize: 24, link: 1 },
      { name: '.rela.plt', type: SHT.RELA, flags: SHF.ALLOC, data: relaData(syms.map((_, i) => ({ offset: 0x4000 + i * 8, sym: i + 1, type: R_X86_64_JUMP_SLOT }))), entsize: 24, link: 2 },
    ] : [
      { name: '.text', type: SHT.PROGBITS, flags: SHF.ALLOC | SHF.EXECINSTR, data: Buffer.alloc(16, 0x90) },
    ];
    return write(buildElf64({ type, sections }));
  }

  test('an import in .dynsym is a reference, with its JUMP_SLOT recorded', () => {
    const r = scanSymbolReferences(dynImage(), { forbid: ['system'], expect: ['getenv'] });
    assert.equal(r.verdict, SYMBOL_VERDICT.HITS);
    assert.equal(r.granularity, 'image');
    assert.deepEqual(r.hits[0].relocations.map((x) => x.r_type), ['R_X86_64_JUMP_SLOT']);
    assert.equal(scanSymbolReferences(dynImage({ imports: ['getenv'] }), { forbid: ['system'], expect: ['getenv'] }).verdict, SYMBOL_VERDICT.CLEAN);
  });

  test('a forbidden symbol the image DEFINES is reached without an import -> NOT_OBSERVED, not clean', () => {
    // A call to it binds inside the image and leaves nothing in .dynsym to count.
    const elf = strippedDynamic([
      { name: 'system', shndx: 1, value: 0x00, size: 0x10 },
      { name: 'getenv', type: STT.FUNC },
    ]);
    const r = scanSymbolReferences(elf, { forbid: ['system'], expect: ['getenv'] });
    assert.equal(r.verdict, SYMBOL_VERDICT.NOT_OBSERVED);
    assert.match(r.notObserved.map((x) => x.why).join(' '), /defined inside this image/);
    assert.equal(r.controls[0].found, true);
  });

  test('a .dynsym that runs past the end of the file -> NOT_OBSERVED, not clean', () => {
    const syms = [{ name: 'getenv', type: STT.FUNC }];
    const { data: str, offsets } = strtab(syms.map((s) => s.name));
    const buf = buildElf64({
      type: ET.DYN,
      sections: [
        { name: '.dynstr', type: SHT.STRTAB, flags: SHF.ALLOC, data: str },
        { name: '.dynsym', type: SHT.DYNSYM, flags: SHF.ALLOC, data: symtabData(syms, offsets), entsize: 24, link: 1 },
      ],
    });
    patchShdr(buf, 2, SH_SIZE, 24 * 4096);
    const r = scanSymbolReferences(write(buf), { forbid: ['system'], expect: ['getenv'] });
    assert.equal(r.verdict, SYMBOL_VERDICT.NOT_OBSERVED, JSON.stringify(r.notObserved));
  });

  test('function scoping at linked is refused, not ignored', () => {
    assert.throws(() => scanSymbolReferences(dynImage(), { forbid: ['system'], within: 'vg_subject', expect: ['getenv'] }), TypeError);
    assert.throws(() => scanSymbolReferences(dynImage(), { forbid: ['system'], expect: ['main::getenv'] }), TypeError);
  });

  test('a static image has no import table -> NOT_OBSERVED, exit 3; with no control at all, BROKEN', () => {
    const img = dynImage({ withDynsym: false, type: ET.EXEC });
    const r = scanSymbolReferences(img, { forbid: ['system'], expect: ['getenv'] });
    assert.equal(r.verdict, SYMBOL_VERDICT.NOT_OBSERVED);
    assert.equal(exitCodeForSymbols(r), 3);
    assert.match(r.notObserved.map((x) => x.why).join(' '), /statically linked/);
    assert.equal(scanSymbolReferences(img, { forbid: ['system'], expect: [] }).verdict, SYMBOL_VERDICT.BROKEN);
  });
});
