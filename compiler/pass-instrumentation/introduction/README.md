# Introduction analysis (`VG-INTRO-0NN`)

The mirror of first-loss. The observer next door asks when a security property's
effect *disappeared* and which pass, on which IR unit, removed it. This asks
when something *appeared* that was not there before, where it came from, and
whether any permitted origin explains it.

Two halves, and they answer different questions:

| | Question | Where it runs |
|---|---|---|
| **Pass level** | Which `(pass, IR unit)` pair first introduced this, and what happened to it afterwards? | inside the compiler, `libIntroductionObserver.so` |
| **Artefact level** | Is there anything in the object that no permitted origin accounts for? | `cli/intro-scan.mjs`, over a compiled object |

Both are needed, because neither sees what the other sees. Module-level inline
assembly never enters LLVM's symbol table, so a symbol, a section and an
`.init_array` slot can all arrive in the object with the compiler's own model of
the translation unit showing no trace of them — an IR-only detector is blind to
exactly the shape an assembler wrapper would use. Equally, the object cannot say
*which pass* turned a loop into a `memset`; only the pipeline can.

## The thing that would have sunk this, and what was done about it

Compiling one small C++ file produces about a hundred and fifty symbols the
source never names. Measured on this component's own negative fixture, with
`clang++-18 -std=c++17 -O0`: **206 introduced elements**, of which the source
names three. Three vtables, two VTTs, a construction vtable, four typeinfo
objects, four typeinfo names, seven virtual thunks, a guard variable, a lambda
call operator, fifty-five template instantiations, ten unwind tables, a
personality reference, fifty per-function executable sections, and calls into
the C++ ABI runtime.

A detector that reports "something appeared that the source did not ask for"
therefore reports two hundred and three things about a file that is entirely
normal, on every build, for ever. That is not a noisy detector; it is a broken
one.

So the toolchain baseline is not a refinement to add later. It is the component,
and the detector is the small part that runs after it. **Measured result on the
negative fixture: 0 Unexplained, 0 Unresolved, at both `-O0` (206 elements) and
`-O2` (52 elements).** Measured again on 2026-12-22 with the baseline described below:
258 and 54 elements, and again 0 Unexplained and 0 Unresolved. There are more of them
because a call to a function inside the object is an element now.

There is no per-fixture exception list here and no "known noisy symbol" set. If
the negative fixture produces an Unexplained element, the rules are wrong and
the rules get fixed — an exception list would make the fixture pass while
leaving the detector exactly as broken, behind a green tick.

### How the baseline is built

The same compilation is run once more with every piece of assembler text removed,
and the two objects are compared. That second object is called the **twin**
(`lib/twin.mjs`; `lib/compile.mjs` makes it):

1. Compile the source to an object, the ordinary way.
2. Compile the source to IR with the same compiler and the same flags, through the
   whole optimisation pipeline.
3. Drop the `module asm` lines from that IR, and replace the template of each inline
   `asm`, keeping its operands and constraints. What replaces it is one no-op for each
   use of a memory operand, so that a variable the source passed to the `asm` is still
   referred to, and nothing else.
4. Send the result through the same code generator, with no further passes.

Assembler text is the one thing LLVM carries from the source to the object without
reading it. So the twin contains everything the compiler itself produces for this
source, at whatever stage: vtables and thunks from the front end, a sanitizer's
globals and a `calloc` folded from `malloc` and `memset` from the pipeline, unwind
tables and a merged `sincos` from the code generator. For a source with no assembler
text the twin is the same object, byte for byte: in 33 of 33 such runs of the negative
controls on 2026-12-22. That needs the IR text to carry the order in which each value
is used (`-emit-llvm-uselists`), which it leaves out by default. Without it, 23 of the
33 were the same, and one real file (`square.cpp` of Crypto++ under
`-fsanitize=undefined`) could not be decided. With assembler text the two do differ
beyond that text, so sizes and offsets are not compared.

An element of the object is accounted for when the twin has it:

| Element | Compared by |
|---|---|
| defined symbol | name, symbol type, binding, visibility and section |
| call, to an external symbol or to a function in the object | callee, and the function the call is in, and how many |
| a call the compiler makes and the object does not | the same, starting from the twin |
| start-up or exit slot | section (with its priority), target or the lack of one, and how many |
| executable section | what it holds, its flags, and any stretch of bytes that belongs to no symbol |

A call is any relocation in executable code whose target is a function, an external
symbol or an absolute address. Which relocation types a call normally uses is not
asked: a list of those missed `dlopen` reached through a 64-bit field.

**A name explains nothing.** Until 2026-12-22 the baseline had a second half made of
name shapes: `_ZTV...` is a virtual table, so it was Explained. That covered what
appears only after the front end, and it was wrong in both directions. An injected
function called `_ZTV13pc04_Silencer` came out clean, and so did one named like a
thunk, a template instantiation or `asan.module_ctor`; and AddressSanitizer's
`___asan_globals_registered` was reported, because its shape was not on the list.
Name shapes now decide only which *origin* an element that is already accounted for
is filed under. A declaration explains nothing either: `extern` puts a name into the
IR and no definition into the object.

**When the twin or either IR dump cannot be made, everything is `Unresolved`, and the
run exits 3.** An unavailable baseline must never read as a clean result.

Measured on 2026-12-22 with clang-18, one count per case and optimisation level of
`compiler/eval/negative-controls` (its README has the table and the names): 53 of 53
runs on normal compiler output are clean, and 138 of 138 runs with an injection report
the injection and nothing else. The day before, it was 15 of 18 and 8 of 10.

### What the comparison trusts, and what it does not see

* **The compiler and its environment.** Whatever runs inside the compiler runs for
  the twin too, and corroborates itself. That is why the CLI builds every argv
  itself and accepts only the flags `lib/compile.mjs` lists: `-fpass-plugin`,
  `-fplugin`, `-Xclang`, `-mllvm` and `-Wa,` are refused with exit 4. A clang
  configuration file or `CCC_OVERRIDE_OPTIONS` is not checked.
* **Who wrote the assembler.** Assembler text in the source by its author is
  reported like any other, when it defines a symbol, makes a call, registers an
  initialiser or adds a stretch of code. The policy can allow two of those:
  `externalCalls.approved` for a call and `sections.approvedExecutable` for a section.
  A symbol or a start-up slot from the author's own assembler cannot be allowed today.
* **Which file a symbol came from.** The CLI collects no source attribution and refuses
  `-g`. With `generatedSources` in the policy, a symbol the compiler does not produce is
  therefore Unresolved there and not a finding: it could be from one of those files. The
  `generator-derived` origin is for callers of the library that supply attribution.
* **Instructions inside a function that already exists**, when they call nothing. The
  length of a function is not compared, so this includes code that a `.size` directive
  counts as part of the function before it.
* **A call to a function with internal linkage in the same section.** The assembler
  resolves it and leaves no relocation. With `-ffunction-sections` it is visible.
* **Short code between two functions**, when it fits where the padding could be. That
  is less than the alignment the compiler gives the section, and the function in front
  of it has to have changed its length too.
* **Data.** An added pointer with no symbol, a new value for a named object, and a
  personality routine or another reference in an unwind table are not read, and neither
  is a call through one of them.
* **The binding of an undefined symbol**, which `.weak` can change so that a missing
  definition links.
* **Linked images.** This reads one relocatable x86-64 ELF object at a time.

## Origins and verdicts

Six permitted origins, in the order the rules are tried. They are tried only on an
element the compiler does produce:

| Origin | What it means |
|---|---|
| `linker-generated` | the link editor defines it; no input object can contain it |
| `runtime-support` | an entry point of a runtime the compiler references without the source naming it, including the libcalls LLVM materialises from IR that names no function |
| `toolchain-derived` | the compiler's own work: ABI entities, static-init machinery, template instantiations, lambdas, codegen artefacts, optimiser clones, assembler temporaries, and anything else the pipeline or the code generator added |
| `dependency-derived` | mangled into a namespace the standard reserves to the implementation, or exported by a declared dependency |
| `generator-derived` | defined in a file the policy lists as machine-written |
| `source-derived` | the front end emitted this name from the translation unit |

An element the compiler produces is **Explained**, and has one of these. One it does
not produce is **Unexplained** — a finding. When the evidence needed to decide was
not collected, or the object makes a call more often than the compiler does,
**Unresolved** — exit 3, never conflated with 0.

The one origin outside this compilation is `generator-derived`: the policy names the
machine-written files, and debug information has to say that the symbol came from
one. Without debug information that is Unresolved, and the CLI has none.

The ordering matters. Structural rules run before the measured front-end set,
because the front-end set contains the ABI entities too and would report a
vtable as source-derived: true in the sense that the class was in the source,
and useless as an origin, because the question is *who put this here* and for a
vtable the answer is the compiler.

## Findings

| Id | Severity | Fires when |
|---|---|---|
| `VG-INTRO-001` | high | a **defined symbol** is Unexplained, or is not what the compiler made of that name: another type, binding, visibility or section |
| `VG-INTRO-002` | high | a **call** — a relocation in executable code against a function, an external symbol or an absolute address, or an IR call site whose callee has no body — is Unexplained, or is one the compiler makes and the object does not. An external call that the source declares can also be unapproved, under `allowlist` mode |
| `VG-INTRO-003` | critical | a **static initialiser** (an `.init_array` slot at any priority, or an `@llvm.global_ctors` entry) is Unexplained, including one that holds a number and no relocation. Critical because it runs before `main`. A `.fini_array` slot, which runs after it, is reported the same way |
| `VG-INTRO-004` | high | an **executable section** is Unexplained, or the compiler does not make it executable, or does not make it writable as well |

An executable section is judged by what it holds, never by its name: `-ffunction-sections`
produces one `.text.<mangled name>` per function, and a rule that only knew the
standard names would report all fifty. A section's verdict is its contents'
verdict — which also means a section cannot be excused by choosing a
respectable-looking name. Its contents include bytes no symbol covers: code placed
in `.init` without a label runs before `main` and leaves no other trace.

## The oracle rule, on both sides

interfaces.md §4: count the call site, never the symbol name.

* **In IR** an external call is a `call`/`invoke` whose callee has no body. A
  `declare` line is not one, and a name search would keep reporting it long
  after the last call to it was deleted.
* **In an object** a call site is a *relocation at a code offset* —
  an instruction — not the presence of an undefined symbol in the symbol table.
  A symbol with no relocation against it is a reference that survived, not a
  call.

Both directions are tested in `test/oracle.test.mjs`, including the
0-vs-nonzero pair: declaration present, call sites zero, control's call sites
nonzero.

## The state series

interfaces.md §3 fixes six states, and `INTRODUCED` is not one of them. That is
not an omission to work around: it is the name of a **transition**,
`ABSENT -> PRESENT`, and the states either side already exist. Later arrivals
have a state of their own, `REINTRODUCED`, because by then the element has a
history.

The `ABSENT` entry is measured, not assumed. Every observation enumerates a
whole scope, so when an element first appears in scope S at seq *k*, the
previous observation of S at seq *j* is a point at which the scope was
enumerated and the element was not in it. The entry carries seq *j*.

An element already present at the first observation of its scope gets no
`ABSENT` entry and is marked `atEntry`: there is no point at which the plugin
saw the scope without it, so the front end put it there and blaming the first
pass to run would be an attribution the measurement does not support.

Measured on `subjects/passes/introduced.c` with `clang-18 -O2`:

```
intro_pass_subject       extcall llvm.memset.p0.i64  ABSENT@LoopIdiomRecognizePass -> PRESENT@LoopIdiomRecognizePass
intro_pass_subject_two   extcall llvm.memset.p0.i64  ABSENT@LoopIdiomRecognizePass -> PRESENT@LoopIdiomRecognizePass
intro_pass_reintroduced  extcall llvm.memset.p0.i64  PRESENT@... -> LOST@InstCombinePass -> REINTRODUCED@LoopIdiomRecognizePass
```

The first two rows are why the attribution is a `(pass, IR unit)` pair and not a
position in a flat pass list: **one pass, two callbacks, two different units,
two different attributions**. A `P0..Pn` model would have to pick one and be
wrong about the other.

The third row is why the whole series is kept. A checker that stopped at the
first `PRESENT -> LOST` would report a loss that `LoopIdiomRecognizePass` had
already undone — a false positive with a plausible story attached.

The plugin writes both its conclusion (`SUMMARY`) and its evidence (`HIST`), and
`lib/states.mjs` re-runs the same state machine over the evidence from a
separate implementation in a separate language. `crossCheck` compares them; a
disagreement is reported as a disagreement rather than believed. Measured: 0
disagreements over 20 elements.

## Running it

```sh
# object level: compile, subtract, report
node cli/intro-scan.mjs subjects/negative/normal_cxx.cpp --opt -O0 --std c++17
node cli/intro-scan.mjs subjects/positive/injected.c --opt -O2
node cli/intro-scan.mjs a.c --opt -O2 --cflag -fsanitize=address --cflag -Iinclude

# pass level: build the plugin, measure, read the log
tools/live.sh all
node cli/intro-passes.mjs "$INTRO_LAB_DIR"/passes.tsv
```

`tools/live.sh` also does the non-invasiveness check: the same source compiled
with and without the plugin, compared byte for byte. The observer registers
callbacks only — it adds no pass, returns no analysis result and mutates
nothing — and this is what turns that claim into a measurement.

Builds go to `$INTRO_BUILD_DIR` (default `$HOME/vg-build/pass-introduction`) and
measurements to `$INTRO_LAB_DIR` (default `$HOME/vg-lab/pass-introduction`).
Never under `compiler/` — interfaces.md §1.

## Tests

```sh
node --test compiler/pass-instrumentation/introduction/test/*.test.mjs
```

The glob is expanded by the shell, not by node: passing the directory throws
`MODULE_NOT_FOUND` on current runtimes.

Two suites need a toolchain. **They fail without one — they do not skip.** A
suite that skipped itself reports the same green as a suite that passed, which
is the failure this component exists to complain about one level up. Setting
`VG_INTRO_ALLOW_SKIP=1` authorises the skip, and every skipped case is then
named in the output.

On a Windows checkout with the toolchain in WSL, run the live suites from
PowerShell rather than from git bash. Git bash rewrites a POSIX-looking value in
the environment into a Windows path before the process ever sees it, so
`INTRO_BUILD_DIR` and `INTRO_LAB_DIR` arrive pointing at the git-bash
installation root instead of at the distribution — which sends the build
somewhere the measurement then cannot find. Measured; it cost a debugging round
here.

## The counting contract

Every runner prints `inputs=N checked=N skipped=S` and exits non-zero when N is
0, unless `--allow-empty` was passed — and then prints `allowEmpty=1`, so the
claim is on the record. The empty case is decided before any tool is touched,
so it cannot be argued down to 0 by a later step reporting nothing wrong.

```
$ node cli/intro-scan.mjs                      # no inputs
intro-scan: inputs=0 checked=0 skipped=0
intro-scan: no inputs were found, ... This is exit 3 (INCOMPLETE), not exit 0
$ echo $?
3
```

Every skip carries a name and a reason, and `render()` lists all of them.

## Policy

Introduction settings live in their own file, named with `--intro-policy`,
because `compiler/schema/policy.schema.json` sets `additionalProperties: false`
at its top level: a `.vgpolicy.json` carrying an `introduction` key is rejected
as malformed (exit 4) by the driver that validates it. Folding these settings in
means adding the key to that schema, which belongs to another component. The
defaults in `lib/policy.mjs` are what runs when no file is named. A key they do not have is exit 4.

## Layout

```
CMakeLists.txt              the plugin build (out of band; never npm)
IntroductionObserver.cpp    plugin entry: registers callbacks, nothing else
Census.h/.cpp               the element census, the state machine, the log
Config.h/.cpp               INTRO_* environment configuration
lib/count.mjs               the counting contract
lib/compile.mjs             the four compilations one measurement is made of
lib/twin.mjs                the assembly-free twin, and the comparison with it
lib/lineage.mjs             clone lineage and ABI name shapes
lib/origins.mjs             the verdict, and the origin taxonomy and its rules
lib/baseline.mjs            the subtraction, and the two-pass section rule
lib/irsyms.mjs              reading IR: definitions, mentions, call sites; removing
                            assembler text
lib/elf.mjs                 reading an object: symbols, relocations, sections
lib/introlog.mjs            reading the plugin's log
lib/states.mjs              the state machine again, independently, plus crossCheck
lib/findings.mjs            VG-INTRO-001..004
lib/policy.mjs              the introduction policy
lib/toolchain.mjs           reaching the compiler from either side of the mount
cli/intro-scan.mjs          the artefact-level runner
cli/intro-passes.mjs        the pass-level reader
tools/live.sh               build, measure, and check non-invasiveness
subjects/negative/          C++ with templates, a virtual class, RTTI, a lambda
subjects/positive/          an injection the front end never declared
subjects/passes/            the pass-level subjects and their control
```

## Licence

Apache-2.0 WITH LLVM-exception, like the rest of `compiler/`. See
`compiler/LICENSE`.
