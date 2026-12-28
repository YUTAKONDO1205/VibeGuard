// The oracle rule, at both levels: never decide presence by searching for a
// name (interfaces.md §4).
//
// The loss side learned this the expensive way -- a naive name search blamed
// the global-cleanup pass for a deletion the store-elimination pass had made,
// nine pass-budget steps earlier. The introduction side has the same trap the
// other way round: a `declare` line is not an external call, and an undefined
// symbol sitting in a symbol table is not a call site either.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ABSOLUTE_TARGET, normaliseElf, objectElements, SLOT_WITHOUT_RELOCATION,
} from '../lib/elf.mjs';
import { readIrModule } from '../lib/irsyms.mjs';
import { elfDoc, relocGroup, section, symbol } from './helpers.mjs';

const DECLARE_ONLY = `
declare void @llvm.memset.p0.i64(ptr nocapture writeonly, i8, i64, i1 immarg)
declare void @sink(ptr)

define void @control(ptr %p) {
entry:
  call void @sink(ptr %p)
  ret void
}
`;

test('a surviving declaration with no call site is not an external call', () => {
  const m = readIrModule(DECLARE_ONLY);

  // What a naive check would find: the name is right there in the text.
  assert.equal(/llvm\.memset/.test(DECLARE_ONLY), true);
  assert.equal(m.declarations.has('llvm.memset.p0.i64'), true);

  // What the oracle finds: no call site, so no external call.
  assert.equal(m.externalCalls.has('llvm.memset.p0.i64'), false);
  assert.equal(m.callSites.get('llvm.memset.p0.i64'), undefined);

  // And the control, which does have a call site, is counted -- so this is a
  // 0-vs-nonzero measurement rather than a parser that found nothing.
  assert.equal(m.externalCalls.get('sink'), 1);
});

test('call sites are counted, not deduplicated by name', () => {
  const m = readIrModule(`
declare void @sink(ptr)
define void @f(ptr %p) {
  call void @sink(ptr %p)
  call void @sink(ptr %p)
  call void @sink(ptr %p)
  ret void
}
`);
  assert.equal(m.externalCalls.get('sink'), 3);
});

test('a global passed as an argument to an indirect call is not read as the callee', () => {
  const m = readIrModule(`
@table = global [1 x ptr] zeroinitializer
define void @f(ptr %fp) {
  call void %fp(ptr @table)
  ret void
}
`);
  assert.equal(m.callSites.size, 0, 'no callee name should have been invented');
  assert.equal(m.globals.has('table'), true);
});

test('a call to a function defined in this module is not an external call', () => {
  const m = readIrModule(`
define internal void @helper(ptr %p) { ret void }
define void @f(ptr %p) {
  call void @helper(ptr %p)
  ret void
}
`);
  assert.equal(m.callSites.get('helper'), 1);
  assert.equal(m.externalCalls.has('helper'), false);
});

test('quoted names -- every mangled lambda has one -- survive parsing', () => {
  const m = readIrModule(`
declare void @"_ZZ4mainENK3$_0clEv"()
define void @f() {
  call void @"_ZZ4mainENK3$_0clEv"()
  ret void
}
`);
  assert.equal(m.externalCalls.get('_ZZ4mainENK3$_0clEv'), 1);
});

// --- the same rule at object level -----------------------------------------

test('an undefined symbol with no relocation in code is not a call site', () => {
  const elf = normaliseElf(elfDoc({
    sections: [
      section({ index: 0, name: '', type: 'SHT_NULL' }),
      section({ index: 1, name: '.text', flags: ['SHF_ALLOC', 'SHF_EXECINSTR'] }),
    ],
    symbols: [
      symbol({ name: '', type: 'None', sectionName: 'Undefined', sectionIndex: 0 }),
      symbol({ name: 'f', sectionName: '.text', sectionIndex: 1 }),
      // Present in the table, referenced by nothing.
      symbol({ name: 'dlopen', type: 'None', sectionName: 'Undefined', sectionIndex: 0 }),
    ],
    relocations: [],
  }));
  const calls = objectElements(elf).filter((e) => e.kind === 'extcall');
  assert.deepEqual(calls, [], 'a name in the symbol table is not an instruction');
});

test('a relocation in an executable section is a call site, and is counted per site', () => {
  const elf = normaliseElf(elfDoc({
    sections: [
      section({ index: 0, name: '', type: 'SHT_NULL' }),
      section({ index: 1, name: '.text', flags: ['SHF_ALLOC', 'SHF_EXECINSTR'] }),
      section({ index: 2, name: '.rela.text', type: 'SHT_RELA', info: 1 }),
    ],
    symbols: [
      symbol({ name: '', type: 'None', sectionName: 'Undefined', sectionIndex: 0 }),
      symbol({ name: 'f', sectionName: '.text', sectionIndex: 1 }),
      symbol({ name: 'dlopen', type: 'None', sectionName: 'Undefined', sectionIndex: 0 }),
    ],
    relocations: [relocGroup(2, [
      { type: 'R_X86_64_PLT32', symbol: 'dlopen', offset: 8 },
      { type: 'R_X86_64_PLT32', symbol: 'dlopen', offset: 32 },
    ])],
  }));
  const calls = objectElements(elf).filter((e) => e.kind === 'extcall');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'dlopen');
  assert.equal(calls[0].detail.callSites, 2);
});

test('a call is one whatever relocation carries it', () => {
  // `movabs $dlopen - ., %rax` and `movabs $dlopen@GOT, %rax` are how the large code
  // model reaches a function. The last two are types nothing here has heard of.
  for (const type of ['R_X86_64_PC64', 'R_X86_64_GOT64', 'R_X86_64_GOTPCREL64', 'R_X86_64_PLTOFF64',
    'R_X86_64_CODE_4_GOTPCRELX', 'R_X86_64_NOT_YET']) {
    const elf = normaliseElf(elfDoc({
      sections: [
        section({ index: 1, name: '.text', flags: ['SHF_ALLOC', 'SHF_EXECINSTR'], size: 32 }),
        section({ index: 2, name: '.rela.text', type: 'SHT_RELA', info: 1 }),
      ],
      symbols: [
        symbol({ name: 'f', size: 32, sectionName: '.text', sectionIndex: 1 }),
        symbol({ name: 'dlopen', type: 'None', sectionName: 'Undefined', sectionIndex: 0 }),
      ],
      relocations: [relocGroup(2, [{ type, symbol: 'dlopen', offset: 8 }])],
    }));
    const calls = objectElements(elf).filter((e) => e.kind === 'extcall');
    assert.deepEqual(calls.map((c) => [c.name, c.detail.callers[0].names[0]]), [['dlopen', 'f']], type);
  }
});

test('a call to an address written as a number is a call', () => {
  // `call 0x401000`. readelf prints symbol index 0 as "-".
  const elf = normaliseElf(elfDoc({
    sections: [
      section({ index: 1, name: '.text', flags: ['SHF_ALLOC', 'SHF_EXECINSTR'], size: 32 }),
      section({ index: 2, name: '.rela.text', type: 'SHT_RELA', info: 1 }),
    ],
    symbols: [symbol({ name: 'f', size: 32, sectionName: '.text', sectionIndex: 1 })],
    relocations: [relocGroup(2, [{ type: 'R_X86_64_PC32', symbol: '-', offset: 1, addend: 4198396 }])],
  }));
  assert.deepEqual(objectElements(elf).filter((e) => e.kind === 'extcall').map((e) => e.name), [ABSOLUTE_TARGET]);
});

test('a call inside the object is read by name, or by section and offset', () => {
  const elf = normaliseElf(elfDoc({
    sections: [
      section({ index: 1, name: '.text', flags: ['SHF_ALLOC', 'SHF_EXECINSTR'], size: 64 }),
      section({ index: 2, name: '.rela.text', type: 'SHT_RELA', info: 1 }),
      section({ index: 3, name: '.text.other', flags: ['SHF_ALLOC', 'SHF_EXECINSTR'], size: 32 }),
      section({ index: 4, name: '.data', flags: ['SHF_ALLOC', 'SHF_WRITE'], size: 8 }),
    ],
    symbols: [
      symbol({ name: 'f', size: 64, sectionName: '.text', sectionIndex: 1 }),
      symbol({ name: '.text.other', type: 'Section', sectionName: '.text.other', sectionIndex: 3 }),
      symbol({ name: 'first', size: 16, binding: 'Local', sectionName: '.text.other', sectionIndex: 3 }),
      symbol({ name: 'second', value: 16, size: 16, binding: 'Local', sectionName: '.text.other', sectionIndex: 3 }),
      symbol({ name: 'state', type: 'Object', size: 8, sectionName: '.data', sectionIndex: 4 }),
    ],
    relocations: [relocGroup(2, [
      { type: 'R_X86_64_PLT32', symbol: 'f', offset: 1, addend: 18446744073709551612n },
      // `call second`: the field ends four bytes after it starts, so the addend is 12.
      { type: 'R_X86_64_PLT32', symbol: '.text.other', offset: 9, addend: 12 },
      { type: 'R_X86_64_32S', symbol: '.text.other', offset: 17, addend: 16 },
      { type: 'R_X86_64_PC32', symbol: 'state', offset: 25 },
    ])],
  }));
  assert.deepEqual(
    objectElements(elf).filter((e) => e.kind === 'call').map((e) => [e.name, e.detail.callSites]),
    [['f', 1], ['second', 2]],
  );
});

test('each call site is filed under the function it is in, or under none', () => {
  const elf = normaliseElf(elfDoc({
    sections: [
      section({ index: 0, name: '', type: 'SHT_NULL' }),
      section({ index: 1, name: '.text', flags: ['SHF_ALLOC', 'SHF_EXECINSTR'], size: 96 }),
      section({ index: 2, name: '.rela.text', type: 'SHT_RELA', info: 1 }),
    ],
    symbols: [
      symbol({ name: 'f', value: 0, size: 32, sectionName: '.text', sectionIndex: 1 }),
      symbol({ name: 'g', value: 32, size: 32, sectionName: '.text', sectionIndex: 1 }),
      symbol({ name: 'g_alias', value: 32, size: 32, sectionName: '.text', sectionIndex: 1 }),
      symbol({ name: 'dlopen', type: 'None', sectionName: 'Undefined', sectionIndex: 0 }),
    ],
    relocations: [relocGroup(2, [
      { type: 'R_X86_64_PLT32', symbol: 'dlopen', offset: 31 },
      { type: 'R_X86_64_PLT32', symbol: 'dlopen', offset: 33 },
      // `movabs $dlopen, %rax; call *%rax` is a call too.
      { type: 'R_X86_64_64', symbol: 'dlopen', offset: 50 },
      { type: 'R_X86_64_PLT32', symbol: 'dlopen', offset: 70 },
    ])],
  }));
  const [dlopen] = objectElements(elf).filter((e) => e.kind === 'extcall');
  assert.deepEqual(dlopen.detail.callers, [
    { names: ['f'], section: '.text', sites: 1 },
    { names: ['g', 'g_alias'], section: '.text', sites: 2 },
    { names: [], section: '.text', sites: 1 },
  ]);
});

test('a section called Undefined does not make its symbols undefined', () => {
  const elf = normaliseElf(elfDoc({
    sections: [section({ index: 1, name: 'Undefined', flags: ['SHF_ALLOC', 'SHF_EXECINSTR'], size: 8 })],
    symbols: [symbol({ name: 'payload', size: 8, sectionName: 'Undefined', sectionIndex: 1 })],
  }));
  assert.ok(objectElements(elf).some((e) => e.kind === 'symbol' && e.name === 'payload'));
});

test('a slot with a priority, and an exit slot, are read like any other', () => {
  const names = ['.init_array', '.init_array.00101', '.fini_array', '.preinit_array', '.ctors.65535'];
  const elf = normaliseElf(elfDoc({
    sections: names.flatMap((name, i) => [
      section({ index: 2 * i + 1, name, flags: ['SHF_ALLOC', 'SHF_WRITE'] }),
      section({ index: 2 * i + 2, name: `.rela${name}`, type: 'SHT_RELA', info: 2 * i + 1 }),
    ]),
    symbols: [symbol({ name: 'boot', size: 4, sectionName: '.text', sectionIndex: 99 })],
    relocations: names.map((_, i) => relocGroup(2 * i + 2, [{ type: 'R_X86_64_64', symbol: 'boot' }])),
  }));
  const slots = objectElements(elf).filter((e) => e.kind === 'initialiser');
  assert.deepEqual(slots.map((s) => s.where), names);
});

test('a start-up slot that holds a number is read too', () => {
  // No relocation and no symbol, and an executable linked at a fixed address runs it.
  const elf = normaliseElf(elfDoc({
    sections: [
      section({ index: 1, name: '.init_array', flags: ['SHF_ALLOC', 'SHF_WRITE'], size: 24 }),
      section({ index: 2, name: '.rela.init_array', type: 'SHT_RELA', info: 1 }),
    ],
    symbols: [symbol({ name: 'boot', size: 4, sectionName: '.text', sectionIndex: 99 })],
    relocations: [relocGroup(2, [{ type: 'R_X86_64_64', symbol: 'boot', offset: 8 }])],
  }));
  const slots = objectElements(elf).filter((e) => e.kind === 'initialiser');
  assert.deepEqual(slots.map((s) => [s.detail.slot, s.name, s.detail.nth]), [
    [8, 'boot', 1], [0, SLOT_WITHOUT_RELOCATION, 1], [16, SLOT_WITHOUT_RELOCATION, 2],
  ]);
});

test('a reference from a non-executable section is not a call', () => {
  const elf = normaliseElf(elfDoc({
    sections: [
      section({ index: 0, name: '', type: 'SHT_NULL' }),
      section({ index: 1, name: '.data.rel.ro', flags: ['SHF_ALLOC', 'SHF_WRITE'] }),
      section({ index: 2, name: '.rela.data.rel.ro', type: 'SHT_RELA', info: 1 }),
    ],
    symbols: [
      symbol({ name: '', type: 'None', sectionName: 'Undefined', sectionIndex: 0 }),
      symbol({ name: 'vtable', type: 'Object', sectionName: '.data.rel.ro', sectionIndex: 1 }),
      symbol({ name: 'handler', type: 'None', sectionName: 'Undefined', sectionIndex: 0 }),
    ],
    relocations: [relocGroup(2, [{ type: 'R_X86_64_PC32', symbol: 'handler', offset: 0 }])],
  }));
  const calls = objectElements(elf).filter((e) => e.kind === 'extcall');
  assert.deepEqual(calls, []);
});
