// The verdict and the origin: two questions, tested separately.
//
// The verdict -- is this element accounted for -- is a comparison with what the
// compiler emits for the same source, and no rule about names takes part in it.
// The origin -- which of the six put it here -- is read off the name afterwards.
// Getting the first wrong hides an injection or accuses the compiler; getting the
// second wrong mislabels something that is accounted for.
//
// Every case in the first half exists in both directions: the same element, once
// with the compiler emitting it and once without.

import assert from 'node:assert/strict';
import test from 'node:test';

import { classifyOrigin, emptyContext, ORIGINS, summariseVerdicts } from '../lib/origins.mjs';
import { irSet, measured } from './helpers.mjs';

function sym(name, over = {}) {
  return {
    kind: 'symbol', name, defined: true, where: '.text',
    detail: { type: 'Function', binding: 'Global', size: 16 }, ...over,
  };
}

function call(name, callers) {
  return {
    kind: 'extcall', name, defined: false, where: '.text',
    detail: { callers: callers.map(([fn, sites]) => ({ names: fn ? [fn] : [], section: '.text', sites })) },
  };
}

function slot(name, nth = 1, where = '.init_array') {
  return { kind: 'initialiser', name, defined: true, where, detail: { nth } };
}

/** Classified by a run in which the compiler emits this very element. */
const emitted = (element, over = {}) => classifyOrigin(element, measured([element], over));
/** Classified by a run in which the compiler emits something, and not this. */
const injected = (element, over = {}) => classifyOrigin(element, measured([sym('app_main')], over));

const TOOLCHAIN_NAMES = {
  'a virtual table': '_ZTV13pc04_Silencer',
  'a VTT': '_ZTTN12_GLOBAL__N_16SquareE',
  'a construction virtual table': '_ZTCN12_GLOBAL__N_16SquareE0_NS_5SizedE',
  'a typeinfo object': '_ZTIN12_GLOBAL__N_15ShapeE',
  'a typeinfo name': '_ZTSN12_GLOBAL__N_15ShapeE',
  'a virtual thunk': '_ZTv0_n32_NK12_GLOBAL__N_15Sized4areaEv',
  'a non-virtual thunk': '_ZThn8_N3Foo3barEv',
  'a guard variable': '_ZGVZL5tableB5cxx11vE5value',
  'a dynamic initialiser': '__cxx_global_var_init.1',
  'a static-initialisation entry': '_GLOBAL__sub_I_app.cpp',
  'a C runtime helper': 'frame_dummy',
  'an unwind table': 'GCC_except_table12',
  'a personality reference': 'DW.ref.__gxx_personality_v0',
  'a sanitizer constructor': 'asan.module_ctor',
  'a sanitizer runtime entry point': '__asan_evil',
  'a retpoline thunk': '__x86_indirect_thunk_rax',
  'an outlined fragment': 'OUTLINED_FUNCTION_0',
  'an assembler temporary': '.LCPI8_0',
  'a template instantiation': '_ZN3app11AccumulatorIiE3addERKi',
  'a lambda': '_ZZ19intro_negative_mainENK3$_0clEPKc',
  'a member of std': '_ZNSt6vectorIiSaIiEED2Ev',
  'an ABI runtime function': '__cxa_throw',
  'a linker symbol': '_init',
  'a libcall': 'memcpy',
  'a compiler-rt helper': '__udivti3',
};

for (const [what, name] of Object.entries(TOOLCHAIN_NAMES)) {
  test(`a definition named like ${what} is explained by being emitted, never by the name`, () => {
    assert.equal(emitted(sym(name)).verdict, 'Explained', name);
    const r = injected(sym(name));
    assert.equal(r.verdict, 'Unexplained', `${name}: ${r.rule}`);
    assert.equal(r.origin, null);
  });
}

test('an unexplained name with a toolchain shape is reported as an imitation of it', () => {
  const r = injected(sym('_ZTV13pc04_Silencer'));
  assert.equal(r.rule, 'R7.shape-without-definition');
  assert.match(r.reason, /virtual table/);
  assert.match(r.reason, /no permitted origin/);
});

test('a name the source declares does not explain an injected definition of it', () => {
  // `extern` in the source puts the name into the front end's output, and
  // nothing into the object.
  const r = injected(sym('_ZTV6Remote'), { frontEnd: irSet(['app_main'], ['_ZTV6Remote']) });
  assert.equal(r.verdict, 'Unexplained');
  assert.equal(r.rule, 'R7.declared-not-defined');
});

test('a definition the optimiser discarded does not explain one in the object', () => {
  const r = injected(sym('_ZN3app9discardedEi'), {
    frontEnd: irSet(['app_main', '_ZN3app9discardedEi']), pipeline: irSet(['app_main']),
  });
  assert.equal(r.verdict, 'Unexplained');
  assert.equal(r.rule, 'R7.discarded-definition');
});

test('the same name with another type, or in another section, is not the same symbol', () => {
  const vtable = sym('_ZTV3Foo', { where: '.data.rel.ro', detail: { type: 'Object' } });
  const c = measured([vtable]);
  assert.equal(classifyOrigin(vtable, c).verdict, 'Explained');
  for (const other of [
    sym('_ZTV3Foo', { where: '.data.rel.ro', detail: { type: 'Function' } }),
    sym('_ZTV3Foo', { where: '.text.x', detail: { type: 'Object' } }),
  ]) {
    const r = classifyOrigin(other, c);
    assert.equal(r.verdict, 'Unexplained');
    assert.equal(r.rule, 'R7.kind-mismatch');
  }
});

test('the same symbol with another binding or visibility is not the same symbol', () => {
  // `.globl secret_key` on a static, or `.hidden` on an exported function.
  const secret = sym('secret_key', { detail: { type: 'Object', binding: 'Local', visibility: 'STV_DEFAULT' } });
  const c = measured([secret]);
  assert.equal(classifyOrigin(secret, c).verdict, 'Explained');
  for (const change of [{ binding: 'Global' }, { visibility: 'STV_HIDDEN' }]) {
    const r = classifyOrigin({ ...secret, detail: { ...secret.detail, ...change } }, c);
    assert.equal(r.rule, 'R7.kind-mismatch', JSON.stringify(change));
  }
});

// --- calls -------------------------------------------------------------------

test('a call is accounted for per function, not per object', () => {
  // `honest` calls calloc and the compiler agrees. `touched` calls it too, and
  // the compiler knows nothing about that one.
  const c = measured([call('calloc', [['honest', 1]])]);
  assert.equal(classifyOrigin(call('calloc', [['honest', 1]]), c).verdict, 'Explained');
  const r = classifyOrigin(call('calloc', [['honest', 1], ['touched', 1]]), c);
  assert.equal(r.verdict, 'Unexplained');
  assert.match(r.reason, /touched/);
});

test('a runtime routine is not excused either: the compiler has to make the call', () => {
  for (const name of ['memcpy', '__cxa_throw', 'abort', '__asan_report_load8', '__udivti3']) {
    assert.equal(emitted(call(name, [['f', 2]])).verdict, 'Explained', name);
    assert.equal(injected(call(name, [['f', 2]])).verdict, 'Unexplained', name);
  }
});

test('a call from code with no symbol is not matched with anything', () => {
  const r = classifyOrigin(call('calloc', [[null, 1]]), measured([call('calloc', [['f', 1]])]));
  assert.equal(r.verdict, 'Unexplained');
  assert.match(r.reason, /unnamed code/);
});

test('a function with two names has made each of its calls once', () => {
  // The twin files one call under both names. Adding the two up would let the object
  // make a second one unnoticed.
  const aliased = (sites) => ({
    kind: 'extcall', name: 'calloc', where: '.text',
    detail: { callers: [{ names: ['g', 'g_alias'], section: '.text', sites }] },
  });
  const c = measured([aliased(1)]);
  assert.equal(classifyOrigin(aliased(1), c).verdict, 'Explained');
  assert.equal(classifyOrigin(aliased(2), c).verdict, 'Unresolved');
});

test('more calls than the compiler makes is Unresolved: neither accused nor excused', () => {
  const r = classifyOrigin(call('calloc', [['f', 3]]), measured([call('calloc', [['f', 1]])]));
  assert.equal(r.verdict, 'Unresolved');
  assert.equal(r.rule, 'R0.more-than-compiled');
});

test('fewer calls than the compiler makes is not an introduction', () => {
  assert.equal(classifyOrigin(call('g', [['f', 1]]), measured([call('g', [['f', 3]])])).verdict, 'Explained');
});

// --- initialisers ------------------------------------------------------------

test('a slot for a function the compiler emits is still an introduction', () => {
  // The function is legitimate; running it before main is what was added.
  const c = measured([sym('disable_guard')], { frontEnd: irSet(['disable_guard']) });
  assert.equal(classifyOrigin(sym('disable_guard'), c).verdict, 'Explained');
  const r = classifyOrigin(slot('disable_guard'), c);
  assert.equal(r.verdict, 'Unexplained');
  assert.equal(r.rule, 'R7.initialiser-not-compiled');
});

test('a second slot for a registered initialiser is reported, and the first is not', () => {
  const c = measured([slot('boot')]);
  assert.equal(classifyOrigin(slot('boot', 1), c).verdict, 'Explained');
  assert.equal(classifyOrigin(slot('boot', 2), c).verdict, 'Unexplained');
  assert.equal(classifyOrigin(slot('boot', 1, '.init_array.00101'), c).verdict, 'Unexplained');
});

// --- no measurement ----------------------------------------------------------

test('no baseline means Unresolved, never Explained and never Unexplained', () => {
  // This is the difference between exit 3 and exit 0. It holds for names of every
  // shape: with nothing measured, `_ZTV3Foo` is a spelling.
  for (const el of [sym('app_main'), sym('_ZTV3Foo'), call('__cxa_throw', [['f', 1]]), slot('boot')]) {
    const r = classifyOrigin(el, emptyContext());
    assert.equal(r.verdict, 'Unresolved', el.name);
    assert.equal(r.rule, 'R0.no-baseline');
  }
});

// --- origins of what is accounted for ----------------------------------------

test('every origin the rules can produce is one of the six', () => {
  for (const n of Object.values(TOOLCHAIN_NAMES)) {
    assert.ok(ORIGINS.includes(emitted(sym(n)).origin), n);
  }
});

test('R1: symbols the link editor defines itself', () => {
  for (const n of ['_init', '_fini', '__bss_start', '_edata', '__init_array_start']) {
    assert.equal(emitted(call(n, [['f', 1]])).origin, 'linker-generated', n);
  }
});

test('R2: runtime entry points, by family', () => {
  const cases = [
    ['__cxa_throw', 'Itanium C++ ABI runtime'],
    ['_Unwind_Resume', 'the unwinder'],
    ['__gxx_personality_v0', 'the C++ personality routine'],
    ['__asan_report_load8', 'AddressSanitizer runtime'],
    ['__stack_chk_fail', 'the stack-protector runtime'],
    ['llvm.memcpy.p0.p0.i64', 'an LLVM intrinsic'],
  ];
  for (const [n, what] of cases) {
    const r = emitted(call(n, [['f', 1]]));
    assert.equal(r.origin, 'runtime-support', n);
    assert.match(r.reason, new RegExp(what.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
});

test('R2: the libcalls LLVM materialises from IR that names no function', () => {
  // These have no source line to attribute them to: the IR said `llvm.memmove`
  // or `%a = udiv i128`, and the back end turned that into a call.
  for (const n of ['memcpy', 'memmove', 'memset', 'strlen', '__udivti3', '__atomic_load_8']) {
    assert.equal(emitted(call(n, [['f', 1]])).origin, 'runtime-support', n);
  }
});

test('R3: a C++ ABI entity is the compiler\'s, although the front-end dump has it too', () => {
  const cases = [
    ['_ZTVN12_GLOBAL__N_16SquareE', 'virtual table'],
    ['_ZTTN12_GLOBAL__N_16SquareE', 'virtual-table table'],
    ['_ZTCN12_GLOBAL__N_16SquareE0_NS_5SizedE', 'construction virtual table'],
    ['_ZTIN12_GLOBAL__N_15ShapeE', 'typeinfo object'],
    ['_ZTSN12_GLOBAL__N_15ShapeE', 'typeinfo name'],
    ['_ZTv0_n32_NK12_GLOBAL__N_15Sized4areaEv', 'virtual thunk'],
    ['_ZThn8_N3Foo3barEv', 'non-virtual thunk'],
    ['_ZGVZL5tableB5cxx11vE5value', 'guard variable'],
  ];
  for (const [n, what] of cases) {
    const r = emitted(sym(n), { frontEnd: irSet([n]) });
    assert.equal(r.origin, 'toolchain-derived', n);
    assert.match(r.reason, new RegExp(what));
  }
});

test('R3: static initialisation, codegen artefacts, templates and lambdas', () => {
  for (const n of ['__cxx_global_var_init', '_GLOBAL__sub_I_app.cpp', 'frame_dummy',
    'GCC_except_table12', 'DW.ref.__gxx_personality_v0', 'asan.module_ctor', '__x86_indirect_thunk_rax',
    '_ZN3app11AccumulatorIiE3addERKi', '_ZZ19intro_negative_mainENK3$_0clEPKc']) {
    assert.equal(emitted(sym(n)).origin, 'toolchain-derived', n);
  }
});

test('R3: a private label is reported as the private label it is, not as a clone', () => {
  // `.L.str.3` in the object is `.str.3` in the IR. Before this rule existed the
  // clone rule caught it and the run said ".L.str.3 is a clone the optimiser
  // made of .L.str" -- a true-looking sentence about something that never
  // happened. Measured on the negative fixture at -O0: six elements.
  const r = emitted(sym('.L.str.3'), { frontEnd: irSet(['.str', '.str.3']) });
  assert.equal(r.origin, 'toolchain-derived');
  assert.equal(r.rule, 'R3.private-label');
  assert.match(r.reason, /private-label prefix/);
});

test('R3: an assembler temporary with nothing behind it', () => {
  const r = emitted(sym('.LCPI8_0'));
  assert.equal(r.rule, 'R3.assembler-temporary');
  assert.equal(r.origin, 'toolchain-derived');
});

test('R3: an optimiser clone of a front-end function', () => {
  const r = emitted(sym('handle_request.cold.1'), { frontEnd: irSet(['handle_request']) });
  assert.equal(r.rule, 'R3.optimiser-clone');
  assert.match(r.reason, /clone the optimiser made of handle_request/);
});

test('R3: what the pipeline added and what the code generator added are told apart', () => {
  const late = sym('___asan_globals_registered', { where: 'Common', detail: { type: 'Object' } });
  assert.equal(emitted(late, { pipeline: irSet([late.name]) }).rule, 'R3.pipeline');
  assert.equal(emitted(call('sincos', [['f', 1]])).rule, 'R3.code-generator');
});

test('R4: namespaces the standard reserves, and a declared dependency\'s exports', () => {
  for (const n of ['_ZNSt6vectorIiSaIiEED2Ev', '_ZSt19__throw_logic_errorPKc', '_ZN9__gnu_cxx5stuffEv']) {
    assert.equal(emitted(call(n, [['f', 1]])).origin, 'dependency-derived', n);
  }
  const deps = { dependencyExports: new Map([['zlib_inflate', 'zlib']]), haveDependencyExports: true };
  const r = emitted(call('zlib_inflate', [['f', 1]]), deps);
  assert.equal(r.origin, 'dependency-derived');
  assert.match(r.reason, /zlib/);
  // Declaring a dependency says who provides the function. It does not say that
  // this object calls it.
  assert.equal(injected(call('zlib_inflate', [['f', 1]]), deps).verdict, 'Unexplained');
});

test('R5: a generated source, when debug information said where it came from', () => {
  const c = {
    generatedSourceGlobs: ['**/*.pb.cc'],
    haveSourceAttribution: true,
    sourceFileOf: (n) => (n === 'generated_thing' ? 'proto/msg.pb.cc' : null),
  };
  assert.equal(emitted(sym('generated_thing'), c).origin, 'generator-derived');
  assert.equal(injected(sym('generated_thing'), c).origin, 'generator-derived');
  assert.equal(injected(sym('something_else'), c).verdict, 'Unexplained');
});

test('R5: a policy that declares generated sources with no way to tell is Unresolved, not Explained', () => {
  const c = { generatedSourceGlobs: ['**/*.pb.cc'], haveSourceAttribution: false };
  const r = injected(sym('mystery'), c);
  assert.equal(r.verdict, 'Unresolved');
  assert.equal(r.origin, null);
  assert.match(r.reason, /could not be decided/);
  // A generated file defines symbols. It does not put a call into a function or a
  // slot into an array.
  assert.equal(injected(call('dlopen', [['f', 1]]), c).verdict, 'Unexplained');
  assert.equal(injected(slot('boot'), c).verdict, 'Unexplained');
});

test('R6: the measured front-end set', () => {
  const c = { frontEnd: irSet(['app_main', 'app_table'], ['puts']) };
  assert.equal(emitted(sym('app_main'), c).origin, 'source-derived');
  assert.equal(emitted(sym('app_table'), c).origin, 'source-derived');
  assert.equal(emitted(call('puts', [['app_main', 1]]), c).origin, 'source-derived');
});

test('R7: a name that fits nothing is Unexplained', () => {
  const r = injected(sym('intro_injected_thunk'));
  assert.equal(r.verdict, 'Unexplained');
  assert.equal(r.rule, 'R7.none');
  assert.equal(r.origin, null);
  assert.match(r.reason, /no permitted origin/);
});

test('summariseVerdicts counts both axes', () => {
  const rows = [
    { verdict: 'Explained', origin: 'toolchain-derived' },
    { verdict: 'Explained', origin: 'source-derived' },
    { verdict: 'Unexplained', origin: null },
    { verdict: 'Unresolved', origin: null },
  ];
  const s = summariseVerdicts(rows);
  assert.deepEqual(s.verdicts, { Explained: 2, Unexplained: 1, Unresolved: 1 });
  assert.equal(s.byOrigin['toolchain-derived'], 1);
  assert.equal(s.byOrigin['source-derived'], 1);
});
