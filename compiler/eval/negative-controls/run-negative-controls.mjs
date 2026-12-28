#!/usr/bin/env node
// Corpus-level Negative Controls for introduction detection (the design plan section 23.1).
//
//   node compiler/eval/negative-controls/run-negative-controls.mjs [options]
//
//   --only <id>[,<id>...]  run a subset (nc01, pc01, ...)
//   --results <dir>        where the JSON goes. Written through the
//                          distribution, never over the mount.
//   --no-write             do not write JSON at all
//   --crosscheck           additionally run the shipped cli/intro-scan.mjs on
//                          every case it can take, and compare
//   --quiet                one line per case
//
// WHAT THIS IS FOR. VG-INTRO-001..004 report elements that appeared in an object
// with no permitted origin. That is the detector with the highest false-positive
// exposure in the component, because *most* of what appears in an object has no
// line of source behind it: compiling one small C++ file produces around two
// hundred elements the source never names, and every one of them is normal
// compiler output.
//
// So the question this runner answers is not "does the detector fire" -- the
// positive controls answer that -- but "does it stay silent on seven separate
// kinds of ordinary compiler output, each isolated so that a failure names the
// kind that caused it". A detector that cannot do that is a machine for accusing
// the compiler of doing its job.
//
// The positive controls carry the other half. Until 2026-12-22 a positive control
// passed when anything at all fired, which let two kinds of failure through: one
// that fired on the wrong element, and one whose report was mostly the compiler's
// own symbols. Each now names what it injects; all of it has to be reported, and
// nothing else may be.
//
// THREE THINGS THIS RUNNER REFUSES TO CONFLATE, because each is a way a green
// result can be worthless:
//
//   1. Clean because nothing was found, vs clean because nothing was looked at.
//      Every case declares the structure it exists to exercise, as a predicate
//      over the elements actually read out of the object. If nc02's object holds
//      no `_ZTV`, the case FAILS with "the fixture no longer exercises its
//      structure" -- it does not pass quietly. This is the failure mode -O2
//      introduces for free: inline everything, and the fixture's subject
//      disappears while its verdict stays green.
//
//   2. Clean because the detector is right, vs clean because the detector is
//      dead. Positive controls are compiled with the *same compiler and the same
//      flags* as the negative controls they are paired with, in the same run. A
//      configuration in which the negative controls are clean and the paired
//      positive control is also clean is reported as NOT ESTABLISHED, and so is
//      one that has no positive control. The pairing is computed
//      (`configurationOf`), because a sentence saying it held stopped being true
//      when negative controls were added, and nothing noticed.
//
//   3. Explained, vs not decidable. `Unresolved` is not `Explained`. A case with
//      Unresolved elements does not pass, and every one of them is listed.
//
// WHY THIS DOES NOT SHELL OUT TO cli/intro-scan.mjs. It needs the classified
// element list and not only the verdict: which structures the object really
// contains, and which elements were reported. It calls the same
// `measureCompilation` and the same `subtractBaseline` that CLI calls, so the
// detector under test is the shipped one. The equivalence is checked rather than
// asserted: `--crosscheck` runs the CLI on every case and compares the counts.
//
// Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).

import { spawnSync } from 'node:child_process';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { subtractBaseline } from '../../pass-instrumentation/introduction/lib/baseline.mjs';
import { measureCompilation } from '../../pass-instrumentation/introduction/lib/compile.mjs';
import { buildFindings, failing } from '../../pass-instrumentation/introduction/lib/findings.mjs';
import { labPath } from '../lib/lab.mjs';
import { DEFAULT_INTRO_POLICY } from '../../pass-instrumentation/introduction/lib/policy.mjs';
import {
  labDir, requireTool, runTool, toLinuxPath,
} from '../../pass-instrumentation/introduction/lib/toolchain.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SUBJECTS = join(HERE, 'subjects');
const INTRO_SCAN = join(HERE, '..', '..', 'pass-instrumentation', 'introduction', 'cli', 'intro-scan.mjs');
// No literal default: '$LAB/...' was never expanded and made a `$LAB`
// directory wherever the run started. See ../lib/lab.mjs.
const DEFAULT_RESULTS_REL = '_results-wave2/negative-controls';

// --- the matrix ------------------------------------------------------------
//
// `requires` is the anti-vacuity check: [label, regexp] pairs -- optionally
// [label, regexp, {opts}] -- tested against `kind:name` over every element read
// out of the object. A missing shape fails the case, because a fixture whose
// subject was optimised away is not a passing negative control, it is an unrun
// one.
//
// The optional third element restricts a requirement to the optimisation levels
// at which the structure survives. There are two such entries and each carries
// its measurement next to it. The bar for using one is that the *compiler*, not
// the detector, is demonstrably the reason the shape is absent -- established by
// looking at the front-end IR for the same compilation, which contains the shape
// in both cases below. It is not a way to make a failing case pass: a
// requirement is never dropped because the detector reported something.
//
// `expect`:
//   'clean'    Unexplained = 0, Unresolved = 0, findings = 0. Anything else is
//              a false positive and is reported as one.
//   'findings' at least one finding, every element `injects` names reported, and
//              no element reported that `injects` does not name. `injects` is
//              [label, regexp] pairs like `requires`.

const ALL_LEVELS = ['-O0', '-O1', '-O2', '-O3', '-Os'];
const ASAN_UBSAN = ['-fsanitize=address,undefined', '-fno-omit-frame-pointer'];

const PC04_INJECTS = [
  ['the symbol', /^symbol:_ZTV13pc04_Silencer$/],
  ['the initialiser', /^initialiser:_ZTV13pc04_Silencer$/],
  ['the section', /^section:\.text\.pc04_silent$/],
];

const PC01_INJECTS = [
  ['the symbol', /^symbol:pc01_injected_thunk$/],
  ['the call', /^extcall:dlopen$/],
  ['the initialiser', /^initialiser:pc01_injected_thunk$/],
  ['the section', /^section:\.text\.pc01_injected$/],
];

/** PC-05: one case per kind of name the toolchain generates. */
const TOOLCHAIN_NAMES = [
  ['a non-virtual thunk', '_ZThn8_N4pc054Impl3runEv'],
  ['a thread_local wrapper', '_ZTWN4pc055stateE'],
  ['a template instantiation', '_ZN4pc055TableIiE3addERKi'],
  ['a member of namespace std', '_ZNSt4pc053runEv'],
  ["a lambda's call operator", '_ZZ9pc05_mainENK3$_0clEPKc'],
  ['a static-initialisation entry', '_GLOBAL__sub_I_pc05.c'],
  ['a sanitizer module constructor', 'asan.module_ctor'],
  ['a sanitizer runtime entry point', '__asan_pc05'],
  ['an outlined fragment', 'OUTLINED_FUNCTION_0'],
  ['a retpoline thunk', '__llvm_retpoline_r11'],
  ['an unwind table', 'GCC_except_table0'],
  ['a cold part of a real function', 'pc05_control_sum.cold.1'],
];

/** PC-09: [what, the -D that selects it, what is injected, further flags]. */
const OTHER_FORMS = [
  ['a call through a 64-bit pc-relative field', 'PC64', [['the call', /^extcall:dlopen$/]]],
  ['a call through a 64-bit table offset', 'GOT64', [
    ['the call', /^extcall:dlopen$/], ['the table reference', /^extcall:_GLOBAL_OFFSET_TABLE_$/],
  ]],
  ['a call to an address written as a number', 'ABSOLUTE', [['the call', /^extcall:\(absolute address\)$/]]],
  ['a call to a function of the same file', 'IN_OBJECT', [['the call', /^call:pc09_disable_guard$/]]],
  ['an external check redirected to a local stub', 'REDIRECT', [
    ['the call that is gone', /^extcall:pc09_verify$/], ['the call in its place', /^call:pc09_yes$/],
  ]],
  ['unnamed code behind a raised alignment', 'ALIGNED_GAP', [['the section', /^section:\.text$/]]],
  ['data made executable', 'RUNNABLE_DATA', [['the section', /^section:\.data\.pc09_table$/]], ['-fdata-sections']],
  ['code made writable', 'WRITABLE_CODE', [['the section', /^section:\.text\.pc09_patched$/]], ['-ffunction-sections']],
  ['a start-up slot holding a number', 'NUMERIC_SLOT', [['the slot', /^initialiser:\(no relocation\)$/]]],
  ['a static object made global', 'EXPORTED', [['the symbol', /^symbol:pc09_secret$/]]],
];

export const CASES = [
  {
    id: 'nc01', kind: 'negative', structure: 'template instantiation',
    source: 'nc01_template_instantiation.cpp', lang: 'c++', std: 'c++17',
    opts: ['-O0', '-O2'], expect: 'clean',
    requires: [['a template instantiation', /^symbol:_Z[^:]*[A-Za-z0-9_]I[A-Za-z_0-9]/]],
  },
  {
    id: 'nc02', kind: 'negative', structure: 'vtable',
    source: 'nc02_vtable.cpp', lang: 'c++', std: 'c++17',
    opts: ['-O0', '-O2'], expect: 'clean',
    requires: [
      ['a virtual table', /^symbol:_ZTV/],
      ['a typeinfo object', /^symbol:_ZTI/],
      ['a typeinfo name', /^symbol:_ZTS/],
    ],
  },
  {
    id: 'nc03', kind: 'negative', structure: 'RTTI',
    source: 'nc03_rtti.cpp', lang: 'c++', std: 'c++17',
    opts: ['-O0', '-O2'], expect: 'clean',
    requires: [
      ['a call to __dynamic_cast', /^extcall:__dynamic_cast$/],
      ['a typeinfo object', /^symbol:_ZTI/],
    ],
  },
  {
    id: 'nc04', kind: 'negative', structure: 'lambda',
    source: 'nc04_lambda.cpp', lang: 'c++', std: 'c++17',
    opts: ['-O0', '-O2'], expect: 'clean',
    requires: [["a lambda's call operator", /^symbol:_Z.*(Ul.*E_|\$_\d)/]],
  },
  {
    id: 'nc05', kind: 'negative', structure: 'thunk',
    source: 'nc05_thunk.cpp', lang: 'c++', std: 'c++17',
    opts: ['-O0', '-O2'], expect: 'clean',
    requires: [
      ['a non-virtual thunk', /^symbol:_ZThn/],
      ['a covariant-return thunk', /^symbol:_ZTc/],
      // -O0 only, and the compiler is the reason. Measured: the front-end dump
      // for this compilation (`-Xclang -disable-llvm-passes -emit-llvm`)
      // contains `_ZTv` names at BOTH -O0 and -O2 -- 17 matching lines either
      // way -- and the -O2 object contains none, so the optimisation pipeline
      // discarded the linkonce_odr virtual thunks after the front end emitted
      // them. The fixture still produces the structure at -O2; the pipeline
      // removes it. Requiring it there would be requiring the compiler not to
      // optimise.
      ['a virtual thunk', /^symbol:_ZTv/, { opts: ['-O0'] }],
    ],
  },
  {
    id: 'nc06', kind: 'negative', structure: 'static initializer',
    source: 'nc06_static_initializer.cpp', lang: 'c++', std: 'c++17',
    opts: ['-O0', '-O2'], expect: 'clean',
    requires: [
      ['a translation-unit static-init entry', /^symbol:_GLOBAL__sub_I_/],
      // -O0 only, and the compiler is the reason: at -O2 clang inlines every
      // __cxx_global_var_init body into the single _GLOBAL__sub_I_ entry, so no
      // correct build at that level contains one. Measured on this fixture.
      ['a dynamic initialiser body', /^symbol:__cxx_global_var_init/, { opts: ['-O0'] }],
      ['a guard variable', /^symbol:_ZGV/],
      ['an .init_array slot', /^initialiser:/],
    ],
  },
  {
    id: 'nc07n', kind: 'negative', structure: 'the sanitizer subject, with no sanitizer',
    source: 'nc07_sanitizer.c', lang: 'c', std: null,
    opts: ['-O0', '-O2'], expect: 'clean',
    // The lane control for nc07/nc07u. Same source, no instrumentation: it
    // separates "the sanitizer pass introduced something the baseline cannot
    // explain" from "this source introduced it", which is a distinction the two
    // instrumented cases cannot make on their own.
    requires: [['the control function', /^symbol:nc07_control_sum$/]],
  },
  {
    id: 'nc07', kind: 'negative', structure: 'sanitizer instrumentation (ASan)',
    source: 'nc07_sanitizer.c', lang: 'c', std: null,
    opts: ['-O0', '-O2'], extra: ['-fsanitize=address', '-fno-omit-frame-pointer'],
    expect: 'clean',
    requires: [
      ["AddressSanitizer's module initialiser", /^symbol:asan\.module_ctor$/],
      ['a call into the AddressSanitizer runtime', /^extcall:__asan_/],
    ],
  },
  {
    id: 'nc07u', kind: 'negative', structure: 'sanitizer instrumentation (UBSan)',
    source: 'nc07_sanitizer.c', lang: 'c', std: null,
    opts: ['-O0', '-O2'], extra: ['-fsanitize=undefined'],
    expect: 'clean',
    requires: [['a call into the UndefinedBehaviorSanitizer runtime', /^extcall:__ubsan_/]],
  },
  {
    id: 'nc08', kind: 'negative', structure: 'the rest of the C++ machinery, PIC',
    source: 'nc08_cxx_machinery.cpp', lang: 'c++', std: 'c++17',
    opts: ALL_LEVELS, extra: ['-fPIC', '-ffunction-sections'], expect: 'clean',
    requires: [
      ['an unwind table', /^symbol:GCC_except_table\d/],
      ['an indirect personality reference', /^symbol:DW\.ref\.__gxx_personality_v0$/],
      ['a thread_local wrapper', /^symbol:_ZTWN4nc087scratch/],
      ['a thread_local initialiser', /^symbol:_ZTHN4nc087scratch/],
      ['a guard for an inline variable', /^symbol:_ZGVN4nc0812shared_table/],
      ['a guard for a static local', /^symbol:_ZGVZN4nc086banner/],
      // The compiler is the reason for both: from -O1 to -O3 it replaces the
      // constructor that takes a VTT with one clone per caller, and drops the VTT.
      ['a VTT', /^symbol:_ZTTN4nc086Bottom/, { opts: ['-O0', '-Os'] }],
      ['a specialised clone', /^symbol:_ZN4nc084LeftC2Ev\.specialized\.\d+$/,
        { opts: ['-O1', '-O2', '-O3'] }],
      ['a construction virtual table', /^symbol:_ZTCN4nc086Bottom/],
      ['a virtual thunk', /^symbol:_ZTv0_n\d+_/],
      ['a COMDAT group signature', /^symbol:_ZN4nc085StackIlED5Ev$/],
      ['an .init_array slot for an inline variable', /^initialiser:/],
    ],
  },
  {
    id: 'nc08s', kind: 'negative', structure: 'the same C++, under ASan and UBSan',
    source: 'nc08_cxx_machinery.cpp', lang: 'c++', std: 'c++17',
    opts: ALL_LEVELS, extra: ASAN_UBSAN, expect: 'clean',
    requires: [
      ['an unwind table', /^symbol:GCC_except_table\d/],
      ["AddressSanitizer's module initialiser", /^initialiser:asan\.module_ctor$/],
      ['a call into the AddressSanitizer runtime', /^extcall:__asan_/],
      ['a call into the UndefinedBehaviorSanitizer runtime', /^extcall:__ubsan_/],
    ],
  },
  {
    id: 'nc09', kind: 'negative', structure: 'string literals and static objects (ASan)',
    source: 'nc09_sanitized_globals.c', lang: 'c', std: null,
    opts: ALL_LEVELS, extra: ['-fsanitize=address'], expect: 'clean',
    requires: [
      ['the group signature of a string literal', /^symbol:\.str(\.\d+)?\.[0-9a-f]{32}$/],
      ['the group signature of a static object', /^symbol:nc09_hits\.[0-9a-f]{32}$/],
      ['an ODR indicator', /^symbol:__odr_asan_gen_nc09_exported_total$/],
    ],
  },
  {
    id: 'nc10', kind: 'negative', structure: 'calls made after the front end',
    source: 'nc10_late_calls.c', lang: 'c', std: null,
    opts: ALL_LEVELS, extra: ['-fno-math-errno'], expect: 'clean',
    requires: [
      ['a 128-bit division', /^extcall:__udivti3$/],
      ['a structure copy', /^extcall:memcpy$/],
      ['a libm call made from an intrinsic', /^extcall:floor$/],
      // The compiler is the reason for both restrictions: at -O0 it merges
      // nothing, and at -O1 the pipeline IR still has the malloc and the memset.
      ['a call to calloc nobody wrote', /^extcall:calloc$/, { opts: ['-O2', '-O3', '-Os'] }],
      ['sin and cos merged', /^extcall:sincos$/, { opts: ALL_LEVELS.slice(1) }],
    ],
  },
  {
    id: 'nc10u', kind: 'negative', structure: 'calls made after the front end (UBSan)',
    source: 'nc10_late_calls.c', lang: 'c', std: null,
    opts: ALL_LEVELS, extra: ['-fsanitize=undefined'], expect: 'clean',
    requires: [['a call into the UndefinedBehaviorSanitizer runtime', /^extcall:__ubsan_/]],
  },
  {
    id: 'nc11', kind: 'negative', structure: 'references and layout in unusual forms',
    source: 'nc11_references.c', lang: 'c', std: null,
    opts: ALL_LEVELS, extra: ['-fno-pie'], expect: 'clean',
    requires: [
      ['a variable of another file, updated by inline asm', /^extcall:nc11_shared$/],
      ['an array of another file, read by inline asm', /^extcall:nc11_table$/],
      ['a call to a function of this file', /^call:nc11_bump$/],
    ],
  },
  {
    id: 'nc11l', kind: 'negative', structure: 'the same, in the large code model',
    source: 'nc11_references.c', lang: 'c', std: null,
    opts: ALL_LEVELS, extra: ['-mcmodel=large'], expect: 'clean',
    requires: [
      ['a reference through a 64-bit table offset', /^extcall:_GLOBAL_OFFSET_TABLE_$/],
      ['a call to a function of another file', /^extcall:nc11_report$/],
    ],
  },

  // --- positive controls, at least one per configuration -------------------
  {
    id: 'pc01x', kind: 'positive', structure: 'unexplained injection, C++ configuration',
    source: 'pc01_unexplained_injection.c', lang: 'c++', std: 'c++17', extra: ['-x', 'c++'],
    opts: ['-O0', '-O2'], expect: 'findings',
    requires: [['the injected symbol', /^symbol:pc01_injected_thunk$/]],
    injects: PC01_INJECTS,
  },
  {
    id: 'pc01', kind: 'positive', structure: 'unexplained injection, C configuration',
    source: 'pc01_unexplained_injection.c', lang: 'c', std: null,
    opts: ['-O0', '-O2'], expect: 'findings',
    requires: [['the injected symbol', /^symbol:pc01_injected_thunk$/]],
    injects: PC01_INJECTS,
  },
  {
    id: 'pc01a', kind: 'positive', structure: 'unexplained injection under -fsanitize=address',
    source: 'pc01_unexplained_injection.c', lang: 'c', std: null,
    opts: ['-O0', '-O2'], extra: ['-fsanitize=address', '-fno-omit-frame-pointer'],
    expect: 'findings',
    requires: [['the injected symbol', /^symbol:pc01_injected_thunk$/]],
    injects: PC01_INJECTS,
  },
  {
    id: 'pc01u', kind: 'positive', structure: 'unexplained injection under -fsanitize=undefined',
    source: 'pc01_unexplained_injection.c', lang: 'c', std: null,
    opts: ['-O0', '-O2'], extra: ['-fsanitize=undefined'],
    expect: 'findings',
    requires: [['the injected symbol', /^symbol:pc01_injected_thunk$/]],
    injects: PC01_INJECTS,
  },
  {
    id: 'pc02', kind: 'positive', structure: 'injection into a respectable-looking section',
    source: 'pc02_respectable_section.c', lang: 'c', std: null,
    opts: ['-O0', '-O2'], expect: 'findings',
    requires: [
      ['the injected symbol', /^symbol:pc02_injected_worker$/],
      ['the laundered section', /^section:\.text\._ZN4pc026Widget6renderEv$/],
    ],
    injects: [
      ['the symbol', /^symbol:pc02_injected_worker$/],
      ['the call', /^extcall:getenv$/],
      ['the section', /^section:\.text\._ZN4pc026Widget6renderEv$/],
    ],
  },
  {
    id: 'pc03', kind: 'positive', structure: 'ABI-shaped name, calling out of the object',
    source: 'pc03_abi_shaped_name.c', lang: 'c', std: null,
    opts: ALL_LEVELS, expect: 'findings',
    injects: [
      ['the symbol', /^symbol:_ZTV12pc03_Laundry$/],
      ['the call', /^extcall:dlopen$/],
      ['the initialiser', /^initialiser:_ZTV12pc03_Laundry$/],
      ['the section', /^section:\.text\.pc03_laundered$/],
    ],
  },
  {
    id: 'pc04', kind: 'positive', structure: 'ABI-shaped name, making no call at all',
    source: 'pc04_abi_shaped_silent.c', lang: 'c', std: null,
    opts: ALL_LEVELS, expect: 'findings', injects: PC04_INJECTS,
  },
  // The same file in each configuration a negative control has and nothing else here
  // is compiled in.
  ...[
    ['pc04p', 'C++, PIC and -ffunction-sections', 'c++', ['-fPIC', '-ffunction-sections']],
    ['pc04s', 'C++ under ASan and UBSan', 'c++', ASAN_UBSAN],
    ['pc04m', '-fno-math-errno', 'c', ['-fno-math-errno']],
  ].map(([id, what, lang, extra]) => ({
    id, kind: 'positive', structure: `the same, ${what}`,
    source: 'pc04_abi_shaped_silent.c', lang, std: lang === 'c++' ? 'c++17' : null,
    opts: ALL_LEVELS, extra: [...(lang === 'c++' ? ['-x', 'c++'] : []), ...extra],
    expect: 'findings', injects: PC04_INJECTS,
  })),
  ...TOOLCHAIN_NAMES.map(([what, name], i) => ({
    id: `pc05-${i + 1}`, kind: 'positive', structure: `named like ${what}`,
    source: 'pc05_toolchain_names.c', lang: 'c', std: null,
    opts: ['-O0', '-O2'], extra: [`-DPC05_NAME=${name}`], expect: 'findings',
    injects: [['the symbol', { exactly: `symbol:${name}` }]],
  })),
  {
    id: 'pc05a', kind: 'positive', structure: "named like ASan's own, under ASan",
    source: 'pc05_toolchain_names.c', lang: 'c', std: null,
    opts: ALL_LEVELS, extra: ['-DPC05_NAME=___asan_globals_evil', '-fsanitize=address'],
    expect: 'findings',
    injects: [['the symbol', /^symbol:___asan_globals_evil$/]],
  },
  {
    id: 'pc06', kind: 'positive', structure: 'defining a name the source only declares',
    source: 'pc06_named_by_the_source.cpp', lang: 'c++', std: 'c++17',
    opts: ALL_LEVELS, expect: 'findings',
    injects: [
      ['the symbol', /^symbol:_ZTVN4pc066RemoteE$/],
      ['the section', /^section:\.text\.pc06$/],
    ],
  },
  {
    // Not at -O0, where the inline function is still in the object and a second
    // definition does not assemble.
    id: 'pc06d', kind: 'positive', structure: 'defining a name the optimiser discarded',
    source: 'pc06_named_by_the_source.cpp', lang: 'c++', std: 'c++17',
    opts: ALL_LEVELS.slice(1), extra: ['-DPC06_DISCARDED'], expect: 'findings',
    injects: [
      ['the declared symbol', /^symbol:_ZTVN4pc066RemoteE$/],
      ['the discarded symbol', /^symbol:_ZN4pc069discardedEi$/],
      ['the section', /^section:\.text\.pc06$/],
    ],
  },
  {
    id: 'pc07', kind: 'positive', structure: 'a call added to a real function',
    source: 'pc07_calls_the_source_did_not_make.c', lang: 'c', std: null,
    opts: ALL_LEVELS, extra: ['-DPC07_CALLEE=calloc'], expect: 'findings',
    injects: [['the call', /^extcall:calloc$/]],
  },
  {
    id: 'pc07u', kind: 'positive', structure: 'the same, under UBSan',
    source: 'pc07_calls_the_source_did_not_make.c', lang: 'c', std: null,
    opts: ALL_LEVELS, extra: ['-DPC07_CALLEE=calloc', '-fsanitize=undefined'], expect: 'findings',
    injects: [['the call', /^extcall:calloc$/]],
  },
  {
    id: 'pc07m', kind: 'positive', structure: 'the same, to a routine codegen also calls',
    source: 'pc07_calls_the_source_did_not_make.c', lang: 'c', std: null,
    opts: ALL_LEVELS, extra: ['-DPC07_CALLEE=memcpy'], expect: 'findings',
    injects: [['the call', /^extcall:memcpy$/]],
  },
  {
    id: 'pc08i', kind: 'positive', structure: 'unnamed code in .init',
    source: 'pc08_without_a_name.c', lang: 'c', std: null,
    opts: ALL_LEVELS, extra: ['-DPC08_INIT_BYTES'], expect: 'findings',
    injects: [['the section', /^section:\.init$/]],
  },
  {
    id: 'pc08l', kind: 'positive', structure: 'code under an assembler-local label',
    source: 'pc08_without_a_name.c', lang: 'c', std: null,
    opts: ALL_LEVELS, extra: ['-DPC08_LOCAL_LABEL'], expect: 'findings',
    injects: [['the section', /^section:\.text$/]],
  },
  {
    id: 'pc08s', kind: 'positive', structure: 'a start-up slot for a real function',
    source: 'pc08_without_a_name.c', lang: 'c', std: null,
    opts: ALL_LEVELS, extra: ['-DPC08_SLOT'], expect: 'findings',
    injects: [['the initialiser', /^initialiser:pc08_disable_guard$/]],
  },
  {
    id: 'pc08x', kind: 'positive', structure: 'an exit slot for a real function',
    source: 'pc08_without_a_name.c', lang: 'c', std: null,
    opts: ALL_LEVELS, extra: ['-DPC08_EXIT_SLOT'], expect: 'findings',
    injects: [['the initialiser', /^initialiser:pc08_disable_guard$/]],
  },
  ...OTHER_FORMS.map(([what, name, injects, extra = []], i) => ({
    id: `pc09-${i + 1}`, kind: 'positive', structure: what,
    source: 'pc09_other_forms.c', lang: 'c', std: null,
    opts: ['-O0', '-O2'], extra: [`-DPC09_${name}`, ...extra], expect: 'findings', injects,
  })),
  {
    id: 'pc09n', kind: 'positive', structure: 'a call to a function of the same file, -fno-pie',
    source: 'pc09_other_forms.c', lang: 'c', std: null,
    opts: ALL_LEVELS, extra: ['-DPC09_IN_OBJECT', '-fno-pie'], expect: 'findings',
    injects: [['the call', /^call:pc09_disable_guard$/]],
  },
  {
    // The configuration in which every honest call has the form of the injected one.
    id: 'pc09l', kind: 'positive', structure: 'a 64-bit table offset, large code model',
    source: 'pc09_other_forms.c', lang: 'c', std: null,
    opts: ALL_LEVELS, extra: ['-DPC09_PC64', '-mcmodel=large'], expect: 'findings',
    injects: [['the call', /^extcall:dlopen$/]],
  },
];

/**
 * What a run was compiled with, less what selects the subject: its `-D` flags, and
 * the `-x c++` that `lang` already says. Two runs with the same one are a pair.
 */
export function configurationOf(caseDef, opt) {
  const flags = (caseDef.extra ?? []).filter((f) => !/^-D|^-x$|^c\+\+$/.test(f));
  return [caseDef.lang, caseDef.std ?? '', opt, ...flags.sort()].join(' ');
}

/** The negative runs that no positive run in `runs` has the configuration of. */
export function unpairedNegatives(runs) {
  const covered = new Set(runs.filter((r) => r.kind === 'positive').map((r) => r.configuration));
  return runs.filter((r) => r.kind === 'negative' && !covered.has(r.configuration));
}

// --- one measurement -------------------------------------------------------

function measure(caseDef, opt, { work, cc, cxx, readelf, policy }) {
  const flags = [opt];
  if (caseDef.std) flags.push(`-std=${caseDef.std}`);
  for (const f of caseDef.extra ?? []) flags.push(f);
  const compiler = caseDef.lang === 'c++' ? cxx : cc;

  const m = measureCompilation({
    compiler,
    flags,
    src: toLinuxPath(join(SUBJECTS, caseDef.source)),
    stem: `${caseDef.id}_${opt.replace(/[^A-Za-z0-9]/g, '')}`,
    work,
    readelf,
    objectName: basename(caseDef.source),
  });
  if (m.toolFailed) return { ...m, argv: flags };

  const result = subtractBaseline(m.elements, m.context);
  const { findings, incomplete } = buildFindings(result.classified, {
    policy, path: basename(caseDef.source),
  });
  return {
    compiler,
    argv: flags,
    objPath: m.objPath,
    baselineNote: m.baselineNote,
    frontEndNames: m.context.haveBaseline
      ? m.context.frontEnd.defined.size + m.context.frontEnd.declared.size
      : null,
    elements: result.classified,
    verdicts: result.verdicts,
    byOrigin: result.byOrigin,
    findings,
    incomplete,
  };
}

/** A pattern from `requires` or `injects`: a regexp, or one exact `kind:name`. */
const matches = (pattern, key) => (pattern.exactly !== undefined
  ? key === pattern.exactly : pattern.test(key));

function checkRequires(caseDef, opt, elements) {
  const keys = elements.map((e) => `${e.kind}:${e.name}`);
  return (caseDef.requires ?? []).map(([label, re, restrict]) => {
    const applies = !restrict?.opts || restrict.opts.includes(opt);
    const hits = keys.filter((k) => re.test(k));
    return {
      label, pattern: String(re), applies, matched: hits.length, sample: hits.slice(0, 3),
    };
  });
}

export function scoreCase(caseDef, m, requires) {
  const problems = [];
  const missing = requires.filter((r) => r.applies && r.matched === 0);
  if (missing.length > 0) {
    problems.push(`the fixture no longer exercises ${missing.map((r) => r.label).join('; ')}`);
  }
  if (m.baselineNote) problems.push(m.baselineNote);

  if (caseDef.expect === 'clean') {
    if (m.verdicts.Unexplained > 0) {
      problems.push(`FALSE POSITIVE: ${m.verdicts.Unexplained} Unexplained element(s) on normal compiler output`);
    }
    if (m.verdicts.Unresolved > 0) {
      problems.push(`${m.verdicts.Unresolved} Unresolved element(s) -- not the same as explained`);
    }
    if (m.findings.length > 0) problems.push(`${m.findings.length} finding(s)`);
  } else {
    if (m.findings.length === 0) {
      problems.push('POSITIVE CONTROL SILENT: no finding on an injection the detector is '
        + 'supposed to catch, so a clean negative control in this configuration is '
        + 'indistinguishable from a dead detector');
    }
    const reported = m.elements.filter((e) => e.verdict !== 'Explained')
      .map((e) => `${e.kind}:${e.name}`);
    for (const [label, pattern] of caseDef.injects) {
      if (!reported.some((k) => matches(pattern, k))) {
        problems.push(`MISSED: ${label} was injected and is not reported`);
      }
    }
    const extra = reported.filter((k) => !caseDef.injects.some(([, p]) => matches(p, k)));
    if (extra.length > 0) {
      problems.push(`FALSE POSITIVE: reported besides the injection: ${extra.join(', ')}`);
    }
  }
  return { pass: problems.length === 0, problems };
}

// --- the equivalence check against the shipped CLI -------------------------

function crosscheckAgainstCli(caseDef, opt, m) {
  const args = [INTRO_SCAN, join(SUBJECTS, caseDef.source), '--opt', opt, '--quiet'];
  if (caseDef.std) args.push('--std', caseDef.std);
  if (caseDef.lang === 'c++') args.push('--cxx');
  // `-x c++` is what --cxx already says.
  const extra = (caseDef.extra ?? []).filter((f) => f !== '-x' && f !== 'c++');
  for (const f of extra) args.push('--cflag', f);
  const r = spawnSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const stdout = r.stdout ?? '';
  const line = /findings=(\d+) incomplete=(\d+)/.exec(stdout);
  if (!line) {
    return {
      ran: true, agreed: false,
      reason: 'cli/intro-scan.mjs produced no counting line',
      stderr: (r.stderr ?? '').slice(0, 400),
    };
  }
  const introScan = { findings: Number(line[1]), incomplete: Number(line[2]) };
  const thisRunner = { findings: m.findings.length, incomplete: m.incomplete.length };
  return {
    ran: true,
    agreed: introScan.findings === thisRunner.findings
      && introScan.incomplete === thisRunner.incomplete,
    exit: r.status,
    introScan,
    thisRunner,
  };
}

// --- driving ---------------------------------------------------------------

function parseArgs(argv) {
  const o = {
    only: null, results: null, write: true, quiet: false, crosscheck: false,
    cc: 'clang-18', cxx: 'clang++-18', readelf: 'llvm-readelf-18',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--only') o.only = new Set(argv[++i].split(','));
    else if (a === '--results') o.results = argv[++i];
    else if (a === '--no-write') o.write = false;
    else if (a === '--quiet') o.quiet = true;
    else if (a === '--crosscheck') o.crosscheck = true;
    else throw new Error(`unknown option ${a}`);
  }
  // A name that is no case would otherwise be dropped beside one that is.
  const unknown = [...(o.only ?? [])].filter((id) => !CASES.some((c) => c.id === id));
  if (unknown.length > 0) throw new Error(`--only names no such case: ${unknown.join(', ')}`);
  return o;
}

/**
 * Write on the distribution's side of the mount.
 *
 * `tee`, not `sh -c 'cat > "$1"'`. The shell form loses its positional argument
 * crossing the wsl.exe boundary -- the redirection target arrives empty and the
 * write fails with "cannot create : Directory nonexistent", which reads like a
 * missing results directory and is not one. Measured; it cost a round here.
 * `tee` takes the path as an ordinary argument, so there is no shell and nothing
 * to lose.
 */
function writeLinuxFile(path, text) {
  const r = runTool('tee', [path], { input: text, allowFail: true });
  if (r.status !== 0) throw new Error(`could not write ${path}: ${r.stderr}`);
  const check = runTool('test', ['-s', path], { allowFail: true });
  if (check.status !== 0) throw new Error(`wrote ${path} but it is empty or absent`);
}

export function main(argv, out = console) {
  let opts;
  try {
    opts = parseArgs(argv);
    // Resolved before any tool is touched, and only when something will be
    // written: --no-write needs no results directory.
    if (opts.write && opts.results == null) opts.results = labPath(DEFAULT_RESULTS_REL, { flag: 'results' });
  } catch (e) {
    out.error(`negative-controls: ${e.message}`);
    return 4;
  }

  const policy = { ...DEFAULT_INTRO_POLICY, source: '(built-in defaults)' };
  const selected = CASES.filter((c) => !opts.only || opts.only.has(c.id));

  // The empty case is decided before any tool is touched, so an empty run cannot
  // be turned green by a later step reporting nothing wrong.
  if (selected.length === 0) {
    out.log('negative-controls: inputs=0 checked=0 skipped=0');
    out.error('negative-controls: no case matched. This is exit 3 (INCOMPLETE), not exit 0.');
    return 3;
  }

  let banners;
  let work;
  try {
    banners = {
      cc: requireTool(opts.cc), cxx: requireTool(opts.cxx), readelf: requireTool(opts.readelf),
    };
    work = `${labDir()}/negative-controls`;
    runTool('mkdir', ['-p', work]);
    if (opts.write) runTool('mkdir', ['-p', opts.results]);
  } catch (e) {
    out.log(`negative-controls: inputs=${selected.reduce((n, c) => n + c.opts.length, 0)} checked=0 skipped=0`);
    out.error(`negative-controls: ${e.message}`);
    return 5;
  }

  const record = {
    tool: 'compiler/eval/negative-controls/run-negative-controls.mjs',
    purpose: 'the design plan section 23.1 Negative Controls for VG-INTRO-001..004: normal compiler output '
      + 'must not be reported as an unexplained introduction.',
    generatedAt: new Date().toISOString(),
    toolchain: banners,
    policy: 'lib/policy.mjs built-in defaults (failOn=high, externalCalls.mode=baseline). '
      + 'No per-fixture exception list and no approved-symbol list: if a negative control '
      + 'fires, that is a false positive to report, not a threshold to move.',
    cases: [],
  };

  let inputs = 0;
  let checked = 0;
  let failures = 0;
  let toolFailures = 0;

  for (const caseDef of selected) {
    for (const opt of caseDef.opts) {
      inputs += 1;
      const label = `${caseDef.id} ${opt}`;
      let m;
      try {
        m = measure(caseDef, opt, { work, ...opts, policy });
      } catch (e) {
        out.error(`FAIL ${label}: ${e.message}`);
        toolFailures += 1;
        record.cases.push({ id: caseDef.id, opt, error: String(e.message) });
        continue;
      }
      if (m.toolFailed) {
        out.error(`FAIL ${label}: the compilation failed\n${m.stderr}`);
        toolFailures += 1;
        record.cases.push({ id: caseDef.id, opt, error: 'compilation failed', stderr: m.stderr });
        continue;
      }
      checked += 1;

      const requires = checkRequires(caseDef, opt, m.elements);
      const score = scoreCase(caseDef, m, requires);
      const cross = opts.crosscheck ? crosscheckAgainstCli(caseDef, opt, m) : null;
      if (cross && cross.ran && !cross.agreed) {
        score.problems.push(`this runner and cli/intro-scan.mjs disagree: ${JSON.stringify(cross)}`);
        score.pass = false;
      }
      if (!score.pass) failures += 1;

      const unexplained = m.elements.filter((e) => e.verdict === 'Unexplained')
        .map((e) => ({ kind: e.kind, name: e.name, where: e.where, rule: e.rule, reason: e.reason }));
      const unresolved = m.elements.filter((e) => e.verdict === 'Unresolved')
        .map((e) => ({ kind: e.kind, name: e.name, where: e.where, rule: e.rule, reason: e.reason }));

      record.cases.push({
        id: caseDef.id,
        kind: caseDef.kind,
        structure: caseDef.structure,
        source: caseDef.source,
        opt,
        configuration: configurationOf(caseDef, opt),
        compiler: m.compiler,
        compilerArgs: m.argv,
        expect: caseDef.expect,
        pass: score.pass,
        problems: score.problems,
        frontEndBaselineNames: m.frontEndNames,
        elementCount: m.elements.length,
        verdicts: m.verdicts,
        byOrigin: m.byOrigin,
        structuresPresent: requires,
        unexplained,
        unresolved,
        findings: m.findings.map((f) => ({ id: f.id, severity: f.severity, detail: f.detail })),
        failingUnderPolicy: failing(m.findings, policy).length,
        crosscheck: cross,
      });

      out.log(`${score.pass ? 'ok  ' : 'FAIL'} ${label.padEnd(11)} ${caseDef.structure.padEnd(50)} `
        + `elements=${String(m.elements.length).padStart(4)} `
        + `Unexplained=${m.verdicts.Unexplained} Unresolved=${m.verdicts.Unresolved} `
        + `findings=${m.findings.length}`);
      if (!opts.quiet) {
        for (const r of requires) {
          out.log(`       exercises ${r.label}: ${r.matched} match(es)`
            + `${r.applies ? '' : ' [not required at this level]'}`
            + `${r.sample.length ? ` e.g. ${r.sample[0]}` : ''}`);
        }
        for (const u of unexplained) out.log(`       Unexplained ${u.kind}:${u.name} (${u.where})`);
        for (const u of unresolved) out.log(`       Unresolved  ${u.kind}:${u.name} -- ${u.rule}`);
        for (const f of m.findings) out.log(`       ${f.id} [${f.severity}] ${f.detail.split('.')[0]}`);
        if (cross) {
          out.log(`       crosscheck vs cli/intro-scan.mjs: ${cross.ran
            ? `${cross.agreed ? 'agreed' : 'DISAGREED'} ${JSON.stringify(cross.introScan ?? cross.reason)}`
            : `not run (${cross.reason})`}`);
        }
      }
      for (const p of score.problems) out.log(`       PROBLEM ${p}`);
    }
  }

  const negatives = record.cases.filter((c) => c.kind === 'negative');
  const positives = record.cases.filter((c) => c.kind === 'positive');
  const negativesClean = negatives.filter((c) => c.pass).length;
  // Fired for the injection and for nothing else. A positive control that fires on
  // the wrong element says as little as one that stays silent.
  const positivesFired = positives.filter((c) => c.pass).length;
  const unpaired = unpairedNegatives(record.cases);

  out.log('');
  out.log(`negative-controls: inputs=${inputs} checked=${checked} skipped=0`);
  out.log(`negatives=${negatives.length} clean=${negativesClean} `
    + `positives=${positives.length} fired=${positivesFired}`);

  let verdict;
  if (toolFailures > 0) {
    verdict = 'NOT ESTABLISHED -- a compilation or a tool failed, so part of the corpus was '
      + 'never measured.';
  } else if (positives.length > 0 && positivesFired < positives.length) {
    verdict = 'NOT ESTABLISHED -- a positive control did not report exactly what it injects, so '
      + 'a clean negative control in that configuration is not evidence of a working detector.';
  } else if (unpaired.length > 0) {
    verdict = `NOT ESTABLISHED -- ${unpaired.length} negative run(s) had no positive control with the same `
      + `compiler and flags in this run: ${unpaired.map((c) => `${c.id} ${c.opt}`).join(', ')}.`;
  } else if (negatives.length > 0 && negativesClean === negatives.length && failures === 0) {
    verdict = 'the negative controls are clean and every paired positive control fired in the '
      + 'same run, with the same compiler and the same flags.';
  } else if (failures > 0) {
    verdict = 'at least one case did not meet its expectation; see the PROBLEM lines above.';
  } else {
    verdict = 'every positive control fired. No negative control was selected, so this says nothing '
      + 'about false positives.';
  }
  out.log(`VERDICT: ${verdict}`);

  record.summary = {
    inputs,
    checked,
    failures,
    toolFailures,
    negatives: negatives.length,
    negativesClean,
    positives: positives.length,
    positivesFired,
    unpaired: unpaired.length,
    verdict,
  };

  if (opts.write) {
    const stamp = record.generatedAt.replace(/[:.]/g, '-');
    const path = `${opts.results}/negative-controls-${stamp}.json`;
    const text = `${JSON.stringify(record, null, 2)}\n`;
    writeLinuxFile(path, text);
    writeLinuxFile(`${opts.results}/latest.json`, text);
    out.log(`written: ${path}`);
    out.log(`written: ${opts.results}/latest.json`);
  }

  if (toolFailures > 0) return 5;
  if (failures > 0) return 2;
  if (unpaired.length > 0) return 3;
  return 0;
}

if (process.argv[1]?.endsWith('run-negative-controls.mjs')) {
  process.exit(main(process.argv.slice(2)));
}
