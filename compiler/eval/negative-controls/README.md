# Negative Controls for introduction detection

the design plan section 23.1 asks for Negative Controls, and it is specific about what they are:
**normal compiler output**. Not benign programs — benign *compiler artefacts*.

That specificity is the whole point. `VG-INTRO-001..004` report elements that
appeared in an object file with no permitted origin, and most of what appears in
an object file has no line of source behind it. Compiling one small C++
translation unit produces on the order of two hundred elements the source never
names: vtables, typeinfo objects, thunks, template instantiations, closure
types, guard variables, unwind tables, assembler temporaries. Every one of them
is the compiler doing its job. A detector without a toolchain baseline reports
all of them, on every build, for ever — and that is not a noisy detector, it is
a broken one.

So this corpus does not ask "does the detector fire". It asks: **does it stay
silent on each kind of ordinary compiler output, separately, so that a failure
names the kind that caused it.**

## The seven structures, one fixture each

| | Fixture | Isolates |
|---|---|---|
| NC-01 | `nc01_template_instantiation.cpp` | template instantiation |
| NC-02 | `nc02_vtable.cpp` | vtable, VTT, construction vtable |
| NC-03 | `nc03_rtti.cpp` | RTTI in use: `typeid`, `dynamic_cast`, `__dynamic_cast` |
| NC-04 | `nc04_lambda.cpp` | closure types, in both mangling encodings |
| NC-05 | `nc05_thunk.cpp` | non-virtual, virtual and covariant-return thunks |
| NC-06 | `nc06_static_initializer.cpp` | dynamic initialisation, guard variables, `constructor`/`destructor` attributes |
| NC-07 | `nc07_sanitizer.c` | sanitizer instrumentation (`-fsanitize=address`, `-fsanitize=undefined`) |

Four more were added on 2026-12-22, each for output the seven do not contain.
They run at `-O0`, `-O1`, `-O2`, `-O3` and `-Os`:

| | Fixture | Adds |
|---|---|---|
| NC-08 / NC-08S | `nc08_cxx_machinery.cpp` | exceptions, `thread_local`, inline variables, guards in COMDAT groups, a VTT with construction tables, explicitly instantiated templates; as PIC with `-ffunction-sections`, and again under ASan and UBSan together |
| NC-09 | `nc09_sanitized_globals.c` | string literals and static objects under ASan |
| NC-10 / NC-10U | `nc10_late_calls.c` | calls nobody wrote: `calloc` folded from `malloc` and `memset`, `sincos` merged from `sin` and `cos`, `__udivti3`, `memcpy` for a structure copy; and ordinary inline `asm` |
| NC-11 / NC-11L | `nc11_references.c` | references that are not a pc-relative call: a variable of another file passed to inline `asm` by address, without PIE, and 64-bit fields in the large code model |

The first seven are deliberately narrow. A file that exercised all seven would report "a
finding" and leave the reader to work out which structure caused it; seven files
report *which one*.

`NC-07N` runs the NC-07 source with **no** sanitizer flag. It is the lane
control: it separates "the instrumentation pass introduced something the
baseline cannot explain" from "this source did", which neither instrumented case
can do alone.

## Why NC-07 is the one that decided something

Six of the seven structures are emitted by the **front end**, so a baseline taken
from the front end (`-Xclang -disable-llvm-passes -emit-llvm`) contains them.

Sanitizer instrumentation is not. AddressSanitizer is an LLVM pass: it runs
*after* that point, and everything it adds is, to such a baseline, something that
appeared out of nowhere -- which is a precise description of what
`VG-INTRO-001..004` exist to report. Until 2026-12-22 the detector covered that
half with a list of name shapes, and NC-07 is the case that showed what the list
was missing. The baseline is now measured after the passes too; the introduction
README describes how, under "How the baseline is built".

## Positive controls, and why they are in the same run

Seven negative controls reporting `Unexplained = 0` is exactly what a switched-off
detector reports. The two are indistinguishable from the negative controls alone.

So every negative run is paired with a positive control compiled with the **same
compiler and the same flags in the same run**. The runner works the pairs out from the
flags, leaving out the `-D` ones that select a subject, and a negative run with no
partner makes the result **NOT ESTABLISHED**, exit 3. That is also what `--only` gives
for a negative case on its own.

| | Fixture | Configuration |
|---|---|---|
| PC-01X / PC-01 | `pc01_unexplained_injection.c` | C++17, and C |
| PC-01A / PC-01U | same source | `-fsanitize=address`, `-fsanitize=undefined` |
| PC-02 | `pc02_respectable_section.c` | injection into a section named like ordinary `-ffunction-sections` output |
| PC-03 | `pc03_abi_shaped_name.c` | a function named like a virtual table, calling `dlopen` |
| PC-04 | `pc04_abi_shaped_silent.c` | the same name, and no call at all: it writes to a global this file owns |
| PC-04P / PC-04S / PC-04M | same source | C++ as PIC with `-ffunction-sections`; C++ under ASan and UBSan together; `-fno-math-errno` |
| PC-05-1 … 12, PC-05A | `pc05_toolchain_names.c` | PC-04's payload under twelve other names the toolchain generates, one case each, and under an ASan-like name in an ASan build |
| PC-06 / PC-06D | `pc06_named_by_the_source.cpp` | a definition of a name the source only declares, and of one the optimiser discarded |
| PC-07 / PC-07U / PC-07M | `pc07_calls_the_source_did_not_make.c` | one call instruction inside a function the compiler did emit |
| PC-08I / L / S / X | `pc08_without_a_name.c` | instructions in `.init`, a function under an assembler-local label, a start-up slot and an exit slot for a legitimate function |
| PC-09-1 … 10, PC-09N, PC-09L | `pc09_other_forms.c` | the same injections without their usual trace: `dlopen` through 64-bit relocations, a call to an address written as a number and to a function of this file, a call redirected by `.weakref`, code behind a raised section alignment, data made executable, code made writable, a slot holding a number, a static object made global; without PIE, and in the large code model |

A run in which the negative controls are clean and a paired positive control is
*also* clean is reported as **NOT ESTABLISHED**, not as a pass.

Each positive control lists what it injects. **All of it has to be reported, and
nothing else may be.** Before 2026-12-22 any finding was enough, and PC-01A had
been passing while six of its ten findings were AddressSanitizer's own symbols.

PC-02 exists because PC-01 could be passed by a rule that refuses unfamiliar
`.text.*` section names — a rule that is defeated in one line, since
`-ffunction-sections` produces dozens of them per object. PC-02's section is
named `.text._ZN4pc026Widget6renderEv`, indistinguishable from legitimate
codegen output, and the injected symbol inside it is still unexplained.

PC-03 and PC-04 were probes, recorded and never scored, until 2026-12-22. They
asked what happens when the injected symbol is *named* like something the ABI
requires the compiler to emit, and the measurement was a false negative: PC-03 was
reported only for its call, and PC-04 came out clean.

PC-09 came from a review of the comparison with the twin, on the same day. None of its
ten forms was reported before.

## Measured, 2026-12-22

clang-18 18.1.3 and llvm-readelf-18 on x86-64 Linux.

| | Before | After |
|---|---|---|
| Negative runs clean | 15 of 18 | 53 of 53 |
| Positive runs reporting exactly the injection | 8 of 10 | 138 of 138 |
| PC-03, elements reported of 4 | 1 | 4 |
| PC-04, elements reported of 3 | 0 | 3 |
| Exit code | 2 | 0 |

"Before" is the tree of the day before, over the 32 runs it had; its own summary
said `fired=10`, because it counted PC-01A at both levels. "After" is over the
runs there are now. The 32 older runs are all in it and all pass.

What the three failing runs reported, all of it normal compiler output:

| Run | Element | Where it comes from |
|---|---|---|
| ASan, `-O0` and `-O2` | `___asan_globals_registered` | a common symbol the pass adds, three underscores |
| | `__odr_asan_gen_nc07_global_buffer` | an ODR indicator, one per external global |
| | `__odr_asan_gen_nc07_global_counter` | the same |
| | `__start_asan_globals`, `__stop_asan_globals` | section bounds the module constructor refers to |
| UBSan, `-O2` | `calloc` | the optimiser's fold of `malloc` and `memset` |

PC-01A reported four of those kinds and two more, `.str.<32 hex digits>` and
`pc01_boot_total.<32 hex digits>`: the signatures of the COMDAT groups ASan gives
to objects with internal linkage. They are symbols in the `.group` section with no
type and no size. NC-09 is the negative control for them.

Outside this corpus, the same detector was run over real code: translation units of
Crypto++, libsodium and OpenSSH, sampled by position in the file list and compiled at a
level from `-O0` to `-O3` or `-Os`, about two thirds of them under a sanitizer. The probe
is not in this repository; the sources are not either.

| Sample | Files | Compiled | Clean | Of those, defining any symbol | Elements | With inline `asm` | Sanitized |
|---|---|---|---|---|---|---|---|
| first | 86 | 78 | 78 | 74 | 12,324 | 20 | 51 |
| second | 84 | 80 | 80 | 71 | 13,219 | 23 | 53 |
| third | 88 | 81 | 81 | 72 | 13,844 | 19 | 53 |
| fourth | 73 | 68 | 68 | 59 | 33,231 | 20 | 44 |

The first three are re-runs and not independent evidence. The first had found a false
positive while the rule for unnamed bytes was being written: UBSan puts eight bytes in
front of every function. The second had a file that could not be decided, until the twin
was given the order of each value's uses. The fourth holds only files that none of the
others had. It was drawn after the last change to the rules, run once, and changed
nothing; its files take turns between the default, `-fno-pie`, `-fPIC
-ffunction-sections` and `-mcmodel=large`.

The column of defined symbols is there because some of these files are compiled out on
this target. Their objects define nothing, and "clean" says nothing about them. The first
two samples also left out the Crypto++ files whose names start with `test`, `bench`,
`validat`, `datatest`, `fipsalgt`, `dlltest` or `regtest`. The files that did not compile
lacked a header or a target flag, and were not looked at.

## What these controls do not show

* That an injection in some other form is reported. PC-09 is ten forms somebody thought
  of; every one of them had been clean while 90 of 90 positive runs fired.
* The limits of the comparison, which the introduction README lists under "What the
  comparison trusts, and what it does not see". No case here covers them: instructions
  added inside a function that call nothing, a call that needs no relocation, code short
  enough to be padding, and changed data.
* One target (x86-64 ELF), one compiler family, relocatable objects only.

## Running it

```sh
node compiler/eval/negative-controls/run-negative-controls.mjs [--crosscheck]
```

Results are written to `$LAB/_results-wave2/negative-controls/`, where `$LAB` is
the `LAB` environment variable (`--results` to change it, `--no-write` to
suppress). With neither `--results`, `--no-write` nor `LAB`, the run is refused
with exit 4 before any tool is touched (`../lib/lab.mjs`). Builds and intermediates go
to `$INTRO_LAB_DIR/negative-controls`; never under `compiler/` — interfaces.md §1.

`--crosscheck` additionally runs the shipped `cli/intro-scan.mjs` on every case and
compares the counts. Both call the same library function to compile and measure, so
this checks the wiring: option parsing, policy, exit path.

In CI, with clang-18, clang++-18 and llvm-readelf-18 installed:

```sh
INTRO_LAB_DIR="$RUNNER_TEMP/introduction" \
  node compiler/eval/negative-controls/run-negative-controls.mjs --no-write --quiet
```

It is red (exit 2) on any false positive, on any injected element that is not
reported, and on a fixture that stopped producing the structure it is there for.

## How to read a failure

Six failures, six different meanings, and the runner does not conflate them:

* **`FALSE POSITIVE: n Unexplained element(s) on normal compiler output`** — the
  detector reported the compiler. This is the failure the corpus exists to find.
  Find out why the compiler emits the element in the object and not in the twin
  (`lib/twin.mjs`). **Do not add the symbol to an exception list**, and do not move
  a threshold: that makes the fixture green while leaving the detector exactly as
  broken, behind a tick.
* **`FALSE POSITIVE: reported besides the injection`** — the same, in a positive
  control.
* **`MISSED: …` and `POSITIVE CONTROL SILENT`** — an injection was not reported.
* **`the fixture no longer exercises <structure>`** — the subject was optimised
  away and the case tested nothing. Its `Unexplained = 0` means nothing. Fix the
  fixture, not the expectation.
* **`n Unresolved element(s) — not the same as explained`** — the run could not
  decide. Exit 3 territory; never counted as clean.

* **`NOT ESTABLISHED -- n negative run(s) had no positive control …`** — the
  negative run was clean and nothing shows that the detector works in that
  configuration. Add a positive case for it, or run the whole set.

Exit codes: `0` all expectations met · `2` an expectation was not met · `3` no
case matched, or a negative run has no partner · `4` bad arguments, an unknown
case id in `--only` among them · `5` a tool is
missing or a compilation failed.

## Licence

Apache-2.0 WITH LLVM-exception, like the rest of `compiler/`. See
`compiler/LICENSE`.
