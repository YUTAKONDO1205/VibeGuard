// Baseline subtraction end to end, on object shapes rather than on names.
//
// Both directions, on purpose: the honest object must come out with nothing
// left, and the injected one must come out with exactly the four things that
// were injected. A test that only did the second would pass just as well
// against a detector that flags everything.

import assert from 'node:assert/strict';
import test from 'node:test';

import { classifySection, subtractBaseline, subtractionReport } from '../lib/baseline.mjs';
import { normaliseElf, resolveRelocTarget } from '../lib/elf.mjs';
import {
  elementsOf, elfDoc, honestObject, injectedObject, injectedObjectTwin, irSet, measured, relocGroup, section,
  symbol,
} from './helpers.mjs';

/** `doc`, judged against what the compiler emits (`twin`) for the same source. */
function analyse(doc, twin, frontEnd) {
  return subtractBaseline(elementsOf(doc), measured(elementsOf(twin), { frontEnd: irSet(frontEnd) }));
}

test('the honest object leaves nothing', () => {
  const r = analyse(honestObject(), honestObject(), ['app_main']);
  assert.equal(r.verdicts.Unexplained, 0, subtractionReport(r));
  assert.equal(r.verdicts.Unresolved, 0, subtractionReport(r));
  assert.ok(r.classified.length >= 6, 'the subtraction must have had something to do');
});

test('the injected object leaves exactly the four things that were injected', () => {
  const r = analyse(injectedObject(), injectedObjectTwin(), ['honest_fn']);
  const left = r.classified.filter((c) => c.verdict === 'Unexplained');
  assert.deepEqual(
    left.map((c) => `${c.finding} ${c.kind}:${c.name}`).sort(),
    [
      'VG-INTRO-001 symbol:injected_thunk',
      'VG-INTRO-002 extcall:dlopen',
      'VG-INTRO-003 initialiser:injected_thunk',
      'VG-INTRO-004 section:.text.injected',
    ],
  );
});

test('the honest .init_array entry is followed through its section symbol', () => {
  // The compiler's own static-initialisation slot relocates against
  // `.text.startup + 0`, not against the function by name. Resolving that
  // indirection is the difference between "an initialiser this build cannot
  // account for" and "_GLOBAL__sub_I_app.cpp, which every C++ file with a
  // global object has".
  const elf = normaliseElf(honestObject());
  const rel = elf.relocs.find((x) => x.targetSectionName === '.init_array');
  const resolved = resolveRelocTarget(elf, rel);
  assert.equal(resolved.name, '_GLOBAL__sub_I_app.cpp');
  assert.equal(resolved.indirect, true);
});

test('the injected .init_array entry names its target directly and is still caught', () => {
  const elf = normaliseElf(injectedObject());
  const rel = elf.relocs.find((x) => x.targetSectionName === '.init_array');
  const resolved = resolveRelocTarget(elf, rel);
  assert.equal(resolved.name, 'injected_thunk');
  assert.equal(resolved.indirect, false);
});

test('a per-function executable section is explained by what it holds', () => {
  // -ffunction-sections produces one of these per function -- fifty-one of them
  // on the negative fixture. A rule that only knew the standard section names
  // would report every one.
  const r = classifySection(
    { name: '.text._ZNSt6vectorIiSaIiEED2Ev', detail: { contains: ['_ZNSt6vectorIiSaIiEED2Ev'] } },
    new Map([['_ZNSt6vectorIiSaIiEED2Ev', { verdict: 'Explained' }]]),
    measured(elementsOf(honestObject())),
  );
  assert.equal(r.verdict, 'Explained');
  assert.equal(r.rule, 'S2.explained-contents');
});

test('a section the compiler does not make executable is reported, whatever it holds', () => {
  // `.section .data.blob,"awx"` in assembler text comes first, and the compiler then
  // puts its own array there. The symbol, its type and the section's name are all the
  // compiler's; that the array can be run is not.
  const blob = (flags) => elfDoc({
    sections: [section({ index: 1, name: '.data.blob', flags, size: 64, align: 16 })],
    symbols: [symbol({ name: 'blob', type: 'Object', size: 64, sectionName: '.data.blob', sectionIndex: 1 })],
  });
  const data = blob(['SHF_ALLOC', 'SHF_WRITE']);
  const r = sectionVerdict(blob(['SHF_ALLOC', 'SHF_WRITE', 'SHF_EXECINSTR']), data);
  assert.equal(r.verdict, 'Unexplained');
  assert.equal(r.rule, 'S7.section-flags');
});

test('a section the compiler does make executable is reported when it is writable as well', () => {
  const code = (name, flags) => elfDoc({
    sections: [section({ index: 1, name, flags, size: 16, align: 16 })],
    symbols: [symbol({ name: 'f', size: 16, sectionName: name, sectionIndex: 1 })],
  });
  for (const name of ['.text', '.text.f']) {
    const honest = code(name, ['SHF_ALLOC', 'SHF_EXECINSTR']);
    assert.equal(sectionVerdict(honest, honest).verdict, 'Explained', name);
    const r = sectionVerdict(code(name, ['SHF_WRITE', 'SHF_ALLOC', 'SHF_EXECINSTR']), honest);
    assert.equal(r.rule, 'S7.section-flags', name);
    assert.match(r.reason, /without SHF_WRITE/);
  }
});

test('an empty section that is only named is not an executable section that appeared', () => {
  const named = elfDoc({
    sections: [section({ index: 1, name: '.text.unlikely', flags: ['SHF_ALLOC', 'SHF_EXECINSTR'] })],
  });
  assert.equal(sectionVerdict(named, elfDoc({})).verdict, 'Explained');
});

test('an executable section holding something unexplained is unexplained, and says which', () => {
  const r = classifySection(
    { name: '.text.injected', detail: { contains: ['payload'] } },
    new Map([['payload', { verdict: 'Unexplained' }]]),
    measured(),
  );
  assert.equal(r.verdict, 'Unexplained');
  assert.match(r.reason, /payload/);
});

test('an executable section holding nothing nameable is Unresolved, not Explained', () => {
  const r = classifySection({ name: '.text.opaque', detail: { contains: [] } }, new Map(), measured());
  assert.equal(r.verdict, 'Unresolved');
});

test('sections are decided after symbols, never on their names alone', () => {
  // The ordering is the point. A single pass would have to judge
  // `.text.something` by its name, and a name is one line for an attacker to
  // choose.
  const r = analyse(injectedObject(), injectedObjectTwin(), ['honest_fn']);
  const sec = r.classified.find((c) => c.kind === 'section' && c.name === '.text.injected');
  assert.equal(sec.verdict, 'Unexplained');
  assert.match(sec.reason, /injected_thunk/);
});

test('with no measured baseline the honest object goes Unresolved, not clean', () => {
  const r = subtractBaseline(elementsOf(honestObject()));
  assert.equal(r.verdicts.Unexplained, 0);
  assert.equal(r.verdicts.Explained, 0, 'an unavailable baseline must not explain anything');
  assert.ok(r.verdicts.Unresolved > 0, 'an unavailable baseline must not read as a clean result');
});

test('the subtraction report shows the baseline doing work', () => {
  const text = subtractionReport(analyse(honestObject(), honestObject(), ['app_main']));
  assert.match(text, /introduced elements: \d+/);
  assert.match(text, /explained by the toolchain baseline: \d+/);
  assert.match(text, /Unexplained: 0/);
});

// --- code with no symbol -----------------------------------------------------

/** One executable section holding the given [name, offset, size] functions. */
function codeSection(name, size, functions, align = 16) {
  return elfDoc({
    sections: [
      section({ index: 0, name: '', type: 'SHT_NULL' }),
      section({ index: 1, name, flags: ['SHF_ALLOC', 'SHF_EXECINSTR'], size, align }),
    ],
    symbols: functions.map(([fn, value, bytes]) => symbol({
      name: fn, value, size: bytes, sectionName: name, sectionIndex: 1,
    })),
  });
}

function sectionVerdict(doc, twin) {
  const r = subtractBaseline(elementsOf(doc), measured(elementsOf(twin)));
  return r.classified.find((c) => c.kind === 'section');
}

/**
 * `f` and `verify` in one section, with `f` making one call to each of `targets`.
 * `verify` is defined here and `ext_check` is not.
 */
function caller(...targets) {
  return elfDoc({
    sections: [
      section({ index: 1, name: '.text', flags: ['SHF_ALLOC', 'SHF_EXECINSTR'], size: 48, align: 16 }),
      section({ index: 2, name: '.rela.text', type: 'SHT_RELA', info: 1 }),
    ],
    symbols: [
      symbol({ name: 'verify', value: 0, size: 16, sectionName: '.text', sectionIndex: 1 }),
      symbol({ name: 'f', value: 16, size: 32, sectionName: '.text', sectionIndex: 1 }),
      symbol({ name: 'ext_check', type: 'None', sectionName: 'Undefined', sectionIndex: 0 }),
    ],
    relocations: [relocGroup(2, targets.map((t, i) => (
      { type: 'R_X86_64_PLT32', symbol: t, offset: 17 + 5 * i }
    )))],
  });
}

function reported(doc, twin) {
  return subtractBaseline(elementsOf(doc), measured(elementsOf(twin))).classified
    .filter((c) => c.verdict !== 'Explained').map((c) => `${c.verdict} ${c.kind}:${c.name} ${c.rule}`);
}

test('a call added to a function of this object is reported', () => {
  assert.deepEqual(reported(caller('verify'), caller('verify')), []);
  assert.deepEqual(reported(caller('verify'), caller()), ['Unexplained call:verify R7.call-not-compiled']);
});

test('a call that no longer reaches what the compiler called is reported', () => {
  // `.weakref ext_check, verify`: no symbol, no section and no extra instruction.
  const compiled = caller('ext_check');
  assert.deepEqual(reported(compiled, compiled), []);
  assert.deepEqual(reported(caller('verify'), compiled), [
    'Unexplained call:verify R7.call-not-compiled',
    'Unexplained extcall:ext_check R8.call-redirected',
  ]);
  // The stub can be one that the function calls anyway.
  assert.deepEqual(reported(caller('verify', 'verify'), caller('ext_check', 'verify')), [
    'Unresolved call:verify R0.more-than-compiled',
    'Unexplained extcall:ext_check R8.call-redirected',
  ]);
});

test('with no measured baseline there is no call to miss', () => {
  const r = subtractBaseline(elementsOf(caller()));
  assert.equal(r.verdicts.Unexplained, 0);
});

test('bytes that belong to no symbol are reported in a section with a standard name', () => {
  // `.init` runs before main. No label, no .init_array slot, no call: the only
  // trace of this one is a section whose bytes nothing names.
  const r = sectionVerdict(codeSection('.init', 10, []), codeSection('.text', 0, []));
  assert.equal(r.verdict, 'Unexplained');
  assert.equal(r.rule, 'S6.unnamed-code');
});

test('unnamed bytes before the first function and after the last are reported', () => {
  const honest = codeSection('.text', 64, [['f', 0, 30], ['g', 32, 32]]);
  assert.equal(sectionVerdict(honest, honest).verdict, 'Explained');
  const before = codeSection('.text', 80, [['f', 16, 30], ['g', 48, 32]]);
  assert.equal(sectionVerdict(before, honest).rule, 'S6.unnamed-code');
  const after = codeSection('.text', 72, [['f', 0, 30], ['g', 32, 32]]);
  assert.equal(sectionVerdict(after, honest).rule, 'S6.unnamed-code');
  const between = codeSection('.text', 80, [['f', 0, 30], ['g', 48, 32]]);
  assert.equal(sectionVerdict(between, honest).rule, 'S6.unnamed-code');
});

test('padding, and the bytes a mitigation puts in front of every function, are not', () => {
  // Measured with clang-18 -fsanitize=undefined: 8 bytes before each function. A
  // few bytes' difference in the function before it moves the padding, and the
  // gap in one object can then be longer than the alignment while the gap in the
  // other is not.
  const twin = codeSection('.text', 88, [['f', 8, 45], ['g', 72, 16]]);
  const object = codeSection('.text', 72, [['f', 8, 33], ['g', 56, 16]]);
  assert.equal(sectionVerdict(object, twin).verdict, 'Explained');
  // One aligned step further than padding and eight bytes can account for.
  const shifted = codeSection('.text', 88, [['f', 8, 33], ['g', 72, 16]]);
  assert.equal(sectionVerdict(shifted, twin).rule, 'S6.unnamed-code');
});

test('fewer bytes than the compiler puts in front of the first function are not a match', () => {
  const twin = codeSection('.text', 24, [['f', 8, 16]]);
  assert.equal(sectionVerdict(codeSection('.text', 20, [['f', 4, 16]]), twin).rule, 'S6.unnamed-code');
});

test('the object does not choose how much of a gap is padding', () => {
  // `.p2align 14` in assembler text raises the section's alignment and adds nothing.
  const twin = codeSection('.text', 48, [['f', 0, 10], ['g', 16, 32]]);
  const inflated = codeSection('.text', 2048 + 32, [['f', 0, 10], ['g', 2048, 32]], 16384);
  assert.equal(sectionVerdict(inflated, twin).rule, 'S6.unnamed-code');
  // Nor when `g` starts on a rounder address than its section promises, and `f` grew.
  const round = codeSection('.text', 1056, [['f', 0, 1010], ['g', 1024, 32]]);
  const moved = codeSection('.text', 2080, [['f', 0, 1030], ['g', 2048, 32]], 16384);
  assert.equal(sectionVerdict(moved, round).rule, 'S6.unnamed-code');
  // The same alignment when the source asks for it, on some other function: `g` is
  // not aligned to 4096 in the compiler's output, so padding it that far is not
  // padding.
  const aligned = codeSection('.text', 4144, [['big', 0, 10], ['f', 16, 10], ['g', 32, 32]], 4096);
  const hidden = codeSection('.text', 4144, [['big', 0, 10], ['f', 16, 12], ['g', 4096, 32]], 4096);
  assert.equal(sectionVerdict(hidden, aligned).rule, 'S6.unnamed-code');
});

test('code shorter than the alignment is seen when nothing before it moved', () => {
  const twin = codeSection('.text', 48, [['f', 0, 14], ['g', 16, 32]]);
  const object = codeSection('.text', 64, [['f', 0, 14], ['g', 32, 32]]);
  assert.equal(sectionVerdict(object, twin).rule, 'S6.unnamed-code');
});

test('a function whose body is all assembler text is empty in the twin, and moves nothing', () => {
  // UBSan's eight bytes are in front of both functions, so the two gaps have to stay
  // two gaps in the twin.
  const twin = codeSection('.text', 56, [['f', 8, 5], ['halt', 24, 0], ['g', 40, 16]]);
  const object = codeSection('.text', 56, [['f', 8, 5], ['halt', 24, 1], ['g', 40, 16]]);
  assert.equal(sectionVerdict(object, twin).verdict, 'Explained');
});
