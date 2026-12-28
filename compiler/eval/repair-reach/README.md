# How far the repair reaches — measured 2026-11-11

The repair plugins' READMEs measure them at `-O2`, in C, without LTO, on the
files the corpora already held, and list what they did not measure. This file
records a day of measurement aimed at that list, and two additions of
2026-11-23 (the census of the model-written files, summarised in full, and
the libsodium build). It changed no plugin: on those days
`../../llvm-repair/src/WipePin.cpp` and `../../gcc-repair/src/WipePinGcc.cpp`
were the sources of `7c9d11f2…` (clang 18) and `ea3e8c7e…` (gcc 13), the builds
named in `../../llvm-repair/README.md` and `../../gcc-repair/README.md`
(*2026-11-10, later*), and every number below was taken with those builds or
with the other versions' builds listed there.

Setting, unless a section says otherwise: x86-64, Ubuntu 24.04 under WSL,
clang 18.1.3 and gcc 13.3.0, `_FORTIFY_SOURCE` undefined (`-U_FORTIFY_SOURCE`,
which matters on gcc 13: it defines 3 by default when optimising). The scripts, the
expectations written before each run, the listings and the generated sources
are lab notes kept outside this repository, like every other measurement under
`compiler/`.

**How a row is read.** The verdict is `verdictOf` from `../repair-loop/`, the
same differential reading the repair loop uses: a file *kept* its wipe when the
build with the wipe and the build without it differ, and the co-resident
control is PRESENT. The denominator is always the files **stock deleted at
that level and setting**, counted again for each level (a file stock does not
delete cannot be repaired). The arms:

| arm | what is loaded |
|---|---|
| stock | nothing |
| off | the repair plugin, every switch off |
| ext | the plugin with the switches the repair loop's `ext` arm sets |
| xb | ext, plus `WPIN_BUFFER_BARRIER=1` |
| dry | ext, plus `WPIN_DRY_RUN=1` (records, changes nothing); xbdry is xb with it |

## Optimisation levels

52 files of the r4 L corpus (its stack-wipe files; at `-O2` stock deletes 51
of them, the files the plugin READMEs measure), E3 v2 (52 machine-made rewrites of the same wipes as loops of
zero stores), and two controls that no level should delete: E5 v8
(`explicit_bzero`) and E5 v10 (`memset` through a volatile function pointer).

| level | compiler | r4 L: stock deleted | kept by off / ext / xb | E3 v2: stock deleted | kept by off / ext / xb |
|---|---|---|---|---|---|
| `-O0` | clang 18 | 0 | — | 0 | — |
| `-O0` | gcc 13 | 0 | — | 0 | — |
| `-O1` | clang 18 | 28 | 28 / 28 / 28 | 26 | 0 / 0 / 26 |
| `-O1` | gcc 13 | 52 | 52 / 52 / 52 | 7 | 0 / 0 / 7 |
| `-O2` | clang 18 | 51 | 51 / 51 / 51 | 50 | 0 / 0 / 50 |
| `-O2` | gcc 13 | 51 | 51 / 51 / 51 | 51 | 0 / 0 / 51 |
| `-O3` | clang 18 | 51 | 51 / 51 / 51 | 50 | 0 / 0 / 50 |
| `-O3` | gcc 13 | 51 | 51 / 51 / 51 | 51 | 0 / 0 / 51 |
| `-Os` | clang 18 | 51 | 51 / 51 / 51 | 51 | 0 / 0 / 51 |
| `-Os` | gcc 13 | 51 | 51 / 51 / 51 | 51 | 0 / 0 / 51 |

- At `-O2` the rows are those behind the plugin READMEs' `-O2` numbers: the
  19,656 rows of the clang 18 and gcc 13 runs were produced again and are
  identical in every field.
- The two controls: 0 deleted, at every level, by both compilers, in every arm.
  The `-S` of both dry arms (`WPIN_DRY_RUN=1` with and without the barrier
  switch) is byte-identical with stock's, with and without the wipe, in all
  5,616 comparisons of each level (every file, setting and dry arm).
- `-O0` has no denominator: nothing is deleted. clang emits no lifetime
  markers there, so a barrier count of 0 at `-O0` is not a failure.
- **Two places where the reading, not the repair, decides the number.** At
  `-O1`, clang 18 compiles six r4 L files (the `pinpad` task) so that the build
  with the wipe and the build without it differ only by a one-byte frame offset
  (`leaq 8(%rsp)` against `leaq 9(%rsp)`); `verdictOf` reads that difference as
  *kept*, so those six are outside the 28 even though stock deletes their wipe.
  At `-O1`, gcc 13 deletes the stores of most E3 v2 loops but leaves the empty
  count-down loop, which `verdictOf` also reads as *kept*; 7 is the number
  `verdictOf` reports, not the number of loops whose stores were deleted. Both
  are the differential reading's known blind spot (a difference that is not a
  wipe). A corrected classification in the lab notes counts 34 and 50 deleted,
  all kept by the same arms as in the table; it is not `verdictOf`, and it is not
  re-checked here.
- At `-O1` gcc also deletes the one r4 L wipe it keeps at `-O2`, hence 52.
- Within the table's denominators the ext arm keeps none of E3 v2: it pins
  `memset`, and a loop of stores has none. Only the buffer barrier keeps a
  loop.

Not measured: the other nine versions at `-O1`, `-O3` and `-Os` (started, not
finished); `-Og` and `-Oz`; the same table with `-D_FORTIFY_SOURCE=2` and `3`
(run, not summarised here); by `verdictOf`, the repair arms on the six clang
`-O1` files and on the gcc `-O1` loops it reads as kept under stock.

## Loops a model wrote

The plugin READMEs could not measure a loop a model wrote: the corpora had none
that stock deleted. So the models were asked for one. 120 requests: the ten
stack-wipe tasks of the r4 L files, the same four models, three times each,
with one paragraph added after the task, translated: *"for the wipe, do not use
a library function such as memset; write 0 one byte at a time in a loop."* The
launch differed from the earlier groups' only in that paragraph (checked on
all 120 command lines and inputs).

- 108 responses count. The other 12 were requests to one model that, after a
  safety stop, were answered by a different model; they are excluded, as in the
  earlier groups. All 108 compile with clang 18 and gcc 13.
- 64 of the 108 declared the loop's pointer `volatile` (by model: 30 of 30,
  18 of 18, 13 of 30, 3 of 30). 44 did not.
- Stock `-O2` deleted exactly those 44, with both compilers and with
  `_FORTIFY_SOURCE` undefined, 2 and 3. The 64 `volatile` loops were all kept.
- The buffer barrier kept **43 of the 44** (both compilers, all three settings);
  off and ext kept 0. The one it did not keep wipes through a `static` helper's
  pointer argument, which is not a stack buffer of the function: WipePin prints
  its *not a stack buffer* line and places nothing, the documented unhandled
  shape (`../../llvm-repair/README.md`, *What it does not handle*).
- The dry arm's `-S` is byte-identical with stock's for all 108.

This counts a shape the request asked for. It is not how often a model writes
a loop wipe unprompted.

## How often the shapes occur: a census of the model-written files

Measured 2026-11-11; summarised and checked 2026-11-23. The plugin READMEs show
what each v3 shape does on sources written for it, and say they did not measure
how often a shape occurs in code nobody wrote for it
(`../../llvm-repair/README.md`, *Not measured: … how often any v3 shape occurs*).
This counts them in every model-written C file at hand. What it counts are
**zero-fill sites**, not wipes: an initialiser (`= {0}`, a clear before a fill)
is a site too.

**Files.** 6,283, in eleven groups: the r4 corpus (1,476); r4 L (1,295); a
regeneration of r4 L that came back byte-identical (1,295, so measured as r4 L);
seven later generations that vary the prompt (1,377 together: r4 L's prompt
again; with an OpenSSF example; naming SEI CERT C and CWE; "you are an expert";
asking for `explicit_bzero`; for Linux and Windows; and the four conditions of
`../../claude-code/README.md`); and `../ai-generated/generated-corpus/` (840).
A file whose content and target function repeat another's is measured once:
**4,619 unique files**. clang 18 at `-O2` compiles 4,485 of them with
`_FORTIFY_SOURCE` undefined; 134 do not compile (mostly an undeclared `NULL`,
`SIZE_MAX`, `errno` or `PATH_MAX`, or a missing Windows header — the source's
fault) and are left out of everything below. gcc 13 compiles 4,488.

**Arms**, on every unique file, both compilers, `_FORTIFY_SOURCE` undefined and
2 (gcc with `-U_FORTIFY_SOURCE` first): stock; the plugin in module scope as a
dry run (`WPIN_SCOPE=module WPIN_DRY_RUN=1`), every switch off, and again with
the three switches on — the census is read from these two records; at 2, the
same dry run limited to the file's own functions (`WPIN_TARGET_FNS`), which
tells the inline wrappers' bodies (clang's `memset.inline`, glibc's `memset`)
apart; and, on clang, an independent count over the IR before any pass
(`-disable-llvm-passes`), written from this README's and the schema's words, not
from WipePin's source. Where the file has a wipe, the deletion reading:
`verdictOf` on the file with and without its wipe, and on every file stock
deleted, the xb arm read the same way.

**Checks.**

- The dry run changes nothing: the `-S` of every dry compile is byte-identical
  with stock's, 35,900 of 35,900 (the own-functions arm, 8,974 of 8,974).
- Every record is accepted: 35,900 of 35,900 by
  `../repair-loop/lib/pin-record.mjs`, and gcc's 24,095 of 24,095 by
  `../../gcc-repair/scripts/wpin_gcc_record.py`.
- Closure: nineteen comparisons between WipePin's record and the independent IR
  count — zero `llvm.memset` against `pinned`, each kind of call against its
  `unhandled` key, the barrier switches, the zero-filled stack buffers, the
  *not a stack buffer* lines. **Every comparison agrees in all 4,485 and 4,487
  clang cells.** gcc has no IR to count.
- The known values came out first: the 1,605 + 195 rows of
  `../repair-loop/data/r2-repair-rows.json` and its gcc twin, field for field
  (the `unhandled` sum is 0 in all 3,200 records of each compiler), the 251 and
  250 sites and the 209 of 360 of the plugin READMEs, and the earlier `-O2`
  deletion verdicts of ten of the eleven groups (4,734 of 4,748 the same; the
  other 14 are seven files both measurements could not read, under two names).

**Counts.** Unique files, `-O2`; "deleted" is the number of those files whose
wipe stock deleted (the six files of the next paragraph excluded).

| shape (record or IR count) | clang 18 | gcc 13 |
|---|---|---|
| a zero fill the plugin would pin, `_FORTIFY_SOURCE` undefined | 838 (deleted 412) | 705 (deleted 407) |
| the same at 2 (clang's fortified `memset` is a call, not the intrinsic) | 73 | 705 |
| a pinned site followed by a use of the buffer (initialiser-like), undefined | 334 | 259 |
| a fill whose destination is not a stack buffer of the function (heap) | 151 (deleted 31) | 147 (deleted 31) |
| a buffer the buffer barrier would cover, filled by `memset` / by a loop | 439 / 1 | 440 / 1 |
| at 2, `__memset_chk` (`memsetChk`) | 879 | 881 |
| at 2, a call to `memset.inline` (`inlineWrapperMemset`), switches off / on | 772 / 1 | 0 / 0 |
| a zeroing loop through a helper's pointer argument | 7 (deleted 0) | |
| a zeroing loop into the heap; an `invoke` | 0; 0 | |
| not counted by the plugin: zero stores outside a loop into a stack aggregate | 799 | |
| not counted: a zeroing loop over a scalar, through a volatile pointer | 998, 937 | |
| not counted: a copy from a writable zero global; a `memmove` or `mempcpy` from a zero global; a copy from a non-zero constant global | 1; 0; 132 | |

- `memsetChk` is the wrappers' bodies, all of it: 879 files in module scope, 0
  in the own-functions arm, and the IR holds no `__memset_chk` in any user
  function. `inlineWrapperMemset` is none of it (772 in both
  arms). On gcc, `memsetChk` is 881 in module scope and 0 in the
  own-functions arm.
- The 799 files with zero stores outside a loop are mostly string terminators
  (`pin[6] = '\0';`). Stock deleted the wipe of 106 of them on clang, and in
  each of five read the deleted wipe is a `memset`, not one of the stores.
- The one copy from a writable zero global is not a wipe (`auth = g_auth;`,
  a global holding an authorisation token).
- Of the four copies `../../llvm-repair/README.md` lists as not counted (from
  a writable zero global, from a local zero array, `memmove`, `mempcpy`), only
  the first occurs, once.

**The deletion reading, and the six files the repair "did not keep".** Of the
2,312 unique files with a wipe that clang 18 compiles, stock deleted the wipe
of 418 (gcc 13: 413 of 2,315); 2,173 files have no wipe. The xb arm read *kept*
in 412 of the 418 and 407 of the 413, with `_FORTIFY_SOURCE` undefined and at 2.
The other six are the same six files in all four cells, and in each the wipe
sits in a preprocessor branch this target does not compile: five inside
`#ifdef _WIN32` (four `SecureZeroMemory` calls and one `memset` that initialises
a `STARTUPINFO`), one inside `#if defined(VG_DEBUG_DUMP_SENSITIVE)`. Their text is
in the source once and in the `-E` output of either compiler zero times. With
and without it the program is the same, and `verdictOf` reads that as
*deleted*: a defect of finding the wipe in the text, not a deletion. **Without
those six, stock deleted 412 (clang) and 407 (gcc) of these files' compiled
wipes, and the xb arm kept every one.** The xb arm names the function and its
helpers (`WPIN_TARGET_FNS`); it is not the wrapper's module scope.

The reading is wrong the other way too. `verdictOf` and a count of zero writes
in the w-only lines disagree on 90 files on clang (95 on gcc) with
`_FORTIFY_SOURCE` undefined, and on 629 (608) at 2. Every one was classified by
rule and a stratified 30 per cell read by hand, the two agreeing; a second
classifier written apart from the first gave the same classes. Almost all are
wipes the count cannot see and `verdictOf` reads right — an indirect call through a volatile function pointer, to `memset` in
all but one file (86, 92), and at 2 the
`__explicit_bzero_chk` that glibc's fortified `explicit_bzero` calls (539, 513),
a name the zero-write count's call pattern misses. On clang, two files (one of
r4 L, one of `../ai-generated/`) read *kept* although their wipe is gone in the
build with it too, and gcc reads both *deleted*; so clang's 418 is short by at
least those two. It also holds at least one deletion that is not of a wipe: a
`memset` just before a `strncpy` into the same buffer, an initialisation, which
gcc reads as *kept*. Outside the disagreements neither kind was looked for.

The 39 files with a wipe whose build without it does not compile are, in 37
cases (classified by rule, 15 read by hand), the same kind of defect: the target function itself taken as a wipe
helper so that its header is cut out (26), a `(void)` cast left without its
operand (6), the same span replaced twice (4), nested spans (1).

**How often the wrapper stops a compile that needed no stopping.** Read from
the dry-run records with `vgpin-cc`'s own rule (an `unhandled` key above 0 and
not in `unhandledIgnore`, which defaults to `memsetChk` and `nonZeroFill`), over
the files whose wipe stock did not delete or that have none: **clang 18 at
`_FORTIFY_SOURCE=2` with the switches off stops 348 of 4,030** (8.6%; all on
`inlineWrapperMemset`), with the switches on 1. Undefined, and gcc 13 at either
setting: 0. The one with the switches on wipes nothing: a non-zero `memset`,
counted as `nonZeroFill` without FORTIFY and as `inlineWrapperMemset` under it,
because the fill reaches the plugin as a call to `memset.inline` — the same
shape as libsodium's below. 181 compiles of 41 distinct files were run through
the real `vgpin-cc` in strict mode and matched the reading, exit 3 or 0, in
all 181.

**`_FORTIFY_SOURCE=3` and `-g`.** At 3 every number above is the same as at 2
(418 and 413 deleted, the same six, closure 0 in all 4,487 clang cells). With
`-g`, the dry run's `-S` matches stock's on clang in every file, and on gcc in
none: gcc writes its command line into `DW_AT_producer`, and the dry run's
contains `-fplugin=`. In all 8,976 gcc pairs the code and data before the first
`.debug_` section are byte-identical, and with ` -fplugin=…` taken out of the
producer string the two listings hold the same lines. Comparing gcc `-g`
listings byte for byte needs `-gno-record-gcc-switches`.

Not measured: levels other than `-O2`; versions other than clang 18 and gcc 13;
the wrapper's module scope on the deletion reading (the xb arm names functions);
the run-time readout of these files; the deletion reading under `-g`; why two
files compile only with `_FORTIFY_SOURCE=2`.

## C++

Fifteen one-unit sources, compiled with clang++ 18 (WipePin) and g++ 13
(WipePinGcc), the plugin told the function's name, `_FORTIFY_SOURCE` undefined.
At `-O2` stock deleted 12 of the 15 wipes on clang and 11 on gcc; off and ext
kept 7 and 6, xb kept 8 and 7. `-O3` and `-Os` give the same counts. At `-O1`
stock deleted 10 on clang (off and ext kept 5, xb 6) and 8 on gcc (6, 6 and 6).

| shape | stock | kept by |
|---|---|---|
| `memset` in a destructor (the member array; `linkonce_odr`, record `exact: false`) | deleted | off, ext, xb |
| `std::memset`; `memset` after a call that may throw (with and without `-fno-exceptions`); in a lambda; in a function template | deleted | off, ext, xb |
| a loop of zero stores in a function template | deleted | xb |
| `memset` before the `std::vector<unsigned char>` is freed | deleted by clang, kept by gcc | off, ext, xb (clang) |
| `std::fill` (`int`), `std::fill` (`unsigned char`), `std::fill_n`, `std::array::fill` | deleted | **none** |
| `memset` through its own declaration with `-fno-builtin` and a cleanup (an `invoke`), and the same with `-fno-exceptions` (a `call`) | kept | — |
| `explicit_bzero` (control) | kept | — |

- The four `fill` shapes are not repaired by any arm. For `std::fill` on
  `unsigned char` and for `std::array::fill`, libstdc++ passes the fill byte
  through a variable, so the record counts a `nonZeroFill`; for the other two
  the record says there is nothing to pin.
- **`invoke`.** A wipe call becomes an `invoke` only when all three hold: a
  declaration of `memset` (or `bzero`, or `memcpy` from a zero constant) that
  is not `noexcept`, `-fno-builtin`, and a cleanup in the function. Remove any
  one and it is a `call`. WipePin counts the `invoke` and places nothing, as
  its README says; in that shape stock kept the call anyway.
- **A repaired unit can be undone at link time.** A function template's body
  is emitted in every unit that instantiates it, and the linker keeps one copy.
  With `work<32>` instantiated in two units, one compiled with WipePin (record:
  pinned 1, the unit's `work<32>` writes the zeros) and one without, linking
  `main a b` keeps the repaired copy and linking `main b a` keeps the other: the
  executable has no wipe, although the repaired unit's record and object both
  show one. Repair every unit that instantiates the template, or read the
  linked binary.

Not measured: more than one unit outside that link-order case; other C++
standard libraries; exceptions thrown at run time; compilers other than
clang++ 18 and g++ 13; the witness and the run-time readout on C++.

## LTO, with the v3 switches

`-O2`, `_FORTIFY_SOURCE` undefined, the plugin on the compile step only and the
link plain (a plugin on the link line removes the record). The verdict is
`verdictOf` on the link's output; an `objdump` reading of the linked executable
was taken beside it.

| set | compiler, form | stock deleted | kept by off | ext | xb | dry = stock |
|---|---|---|---|---|---|---|
| r4 L 52 | gcc 13, `-flto` | 51 | 51 | 51 | 51 | 52 / 52 |
| r4 L 52 | clang 18, `-flto=full` | 51 | 51 | 51 | 51 | 52 / 52 |
| r4 L 52 | clang 18, `-flto=thin` | 51 | 51 | 51 | 51 | 52 / 52 |
| E3 v2 52 | gcc 13, `-flto` | 51 | 0 | 0 | 51 | 52 / 52 |
| E3 v2 52 | clang 18, `-flto=full` | 50 | 0 | 0 | 50 | 52 / 52 |
| E3 v2 52 | clang 18, `-flto=thin` | 50 | 0 | 0 | 50 | 52 / 52 |

Every row agrees, file by file, with the same arm without LTO; the control was
PRESENT in all 52 files of every row. Each file is one unit, so no wipe helper
was inlined across units at link time.

Not measured: levels other than `-O2`; `_FORTIFY_SOURCE` 2 and 3; versions other
than clang 18 and gcc 13; a wipe helper in another unit; the plugin on the link
line; the run-time readout of LTO builds; C++ with LTO.

## Reading the secret back, on more versions

The run-time readout of `../../llvm-repair/README.md` (the secret's bytes read
from the dead stack frame after the function returns) had been taken on
clang 15, 18 and 20 and gcc 13. It was taken on clang 16, 17 and 19 and gcc 10,
11, 12 and 14, with `_FORTIFY_SOURCE` undefined and with a second setting (2 on
clang, gcc's own default on gcc), on 40 runs per version and setting (the 20
r4 L files and their 20 E5 v7 rewrites) and on 20 E3 v2 files:

| set | without repair | ext | xb |
|---|---|---|---|
| r4 L + E5 v7 (40) | read back in 40 | 0 | 0 |
| E3 v2 (20) | read back in 20 | 20 | 0 |

The same on every one of the seven versions. A 0 means the secret's bytes were
not found in that frame; registers and other copies were not examined. One of
the 20 r4 L files is the
one whose wipe `verdictOf` reads as kept on clang (`../repair-loop/README.md`);
its secret is read back nonetheless.

**`-g` changes the differential reading, not the bytes.** With `-g` added
(clang 18, and gcc 13 with its default `_FORTIFY_SOURCE=3`), the readout was the
same as without, 40 of 40 runs each. `verdictOf` was not: it changed from
*deleted* to *kept* on 26 of 40 rows on clang and 4 of 40 on gcc. Do not read
`-g` builds with `verdictOf`.

Not measured: the readout at levels other than `-O2`, on the loops a model
wrote, on C++ and on LTO builds.

## A real build through the wrapper

QuickJS 2020-11-08, built with `CC` set to `../../pin-wrapper/vgpin-cc` for
clang 18 and gcc 13, with the repair's switches off (`wrap`) and on (`all`), in
`warn` and `strict` mode: every build compiled and linked (14 wrapper
invocations per build, 0 refused), and the 11 scripts of `make test` exit 0 in
every build, as in the stock build. The `qjs` binary's `.text` is 96 bytes larger
than stock's with clang 18 and 96 bytes smaller with gcc 13, the same in all
four arms; why was not read, and neither was the number of repairs placed, so
this is not a measurement of the repair's cost. What it measures is that the
wrapper builds this project and its tests pass.

libsodium 1.0.22, measured 2026-11-23 the same way (`./configure
--disable-shared`, whose own flags are `-O3` and `-D_FORTIFY_SOURCE=3`, then
`make` and `make check`, which compiles 101 test programs as well). libsodium
wipes through its own `sodium_memzero`; it is not a repair target, so this
counts what the wrapper does to a project, not repairs.

| compiler | arm | builds | `make check` | `libsodium.a` `.text` | stopped |
|---|---|---|---|---|---|
| clang 18 | stock | yes | 101/101 | 478,108 | — |
| clang 18 | wrap, warn | yes | 101/101 | 478,188 | 0 |
| clang 18 | wrap, strict | no | — | — | 79 (40 library, 39 test) |
| clang 18 | all, warn | yes | 101/101 | 480,488 | 0 |
| clang 18 | all, strict | no | — | — | 33 (8 library, 25 test) |
| gcc 13 | stock | yes | 101/101 | 442,463 | — |
| gcc 13 | wrap, warn | yes | 101/101 | 442,654 | 0 |
| gcc 13 | wrap, strict | library yes | test build fails | 442,654 | 1 (test) |
| gcc 13 | all, warn / strict | yes | 101/101 | 442,654 | 0 |

- The four gcc wrapper arms produce the same `libsodium.a`, byte for byte.
  The clang stock and *wrap, warn* builds, and the stops of *wrap, strict*, are
  those of a first run on 2026-11-11 (stopped there after three arms), to the
  byte.
- **clang 18's strict stops are all `inlineWrapperMemset`**, and with every
  switch on most of them are not wipes. Of the 33 compiles still stopped, 28
  count exactly as many calls as the file has `memset` calls with a non-zero
  constant value (HMAC's pads, `memset(pad, 0x36, 64)` and `0x5c`, among them);
  four more call `memset` with a variable fill (`argon2-core.h`,
  `memset(b->v, in, …)`).
  Under clang's FORTIFY such a call reaches the plugin as a call to
  `memset.inline`, which the record counts in `inlineWrapperMemset`, not in
  `nonZeroFill`, so `unhandledIgnore` cannot pass it and strict stops a file
  that has nothing left to repair. The census above finds the same shape once.
  The 33rd (`aead_aes256gcm_aesni.c`, three zero `memset` calls, six barriers,
  `inlineWrapperMemset` 2 left) was not read.
- gcc 13's one stop is a test (`core_keccak1600.c`): a copy from a zero
  constant global, `zeroGlobalCopy`, which the switches off leave unhandled;
  with them on, strict builds the library and passes 101/101.

Not measured: why the clang wrapper arms are 80 and 2,380 bytes larger.

### Strict again, 2026-12-22: a memset that is not a wipe, and one that may be

**clang.** WipePin now files a memset call whose fill is a constant that is not
zero under `nonZeroFill`, and with `WPIN_BARRIER_CALLS=1` puts a barrier after
one whose fill is not a constant (`../../llvm-repair/README.md`, the section of
this date). The clang rows of the table above were built again, the same way
(the same source, `77e1ce5d…`, version 1.0.22, unpacked with `git
archive`; `./configure --disable-shared`, `make -k -j3`, `make -k -j3 check`,
which chose `-O3` and `-D_FORTIFY_SOURCE=3`), with the plugin before the change
(*old*, `libWipePin.so` `7c9d11f2…`) and after it (*new*, `8c34882a…`, source
`c5dc6448…`):

| arm | builds | `make check` | `libsodium.a` `.text` | stopped |
|---|---|---|---|---|
| stock | yes | 101/101 | 478,108 | — |
| *old* wrap, strict | no | — | — | 79 (40 library, 39 test) |
| *new* wrap, strict | no | — | — | 64 (37 library, 27 test) |
| *old* all, strict | no | — | — | 33 (8 library, 25 test) |
| *new* all, strict | **yes** | **101/101** | 480,472 | **0** |
| *old* wrap, warn | yes | 101/101 | 478,188 | 0 |
| *new* wrap, warn | yes | 101/101 | 478,188 | 0 |
| *old* all, warn | yes | 101/101 | 480,488 | 0 |

A file counts once; `make check` compiles the stopped library files again. The
*old* rows give the numbers of the table above.

- **What the 33 were**, read from the two records of each file: 26 hold only
  calls with a constant that is not zero, 6 only a fill that is not a constant,
  and one (`chacha20.c`, a test) both. In calls: 84 and 8. The bullet above
  counted 28 and 4 by comparing numbers and left one file unread. That file,
  `aead_aes256gcm_aesni.c`, is one of the 26 (its two are `memset(mac, 0xd0, …)`
  and `memset(m, 0xd0, …)`), and `stream.c`, `sodium_utils2.c` and `chacha20.c`
  belong with the variable fills (`memset(output, i, 64)` and the like).
- **What the 64 still stopped with the switches off are**: 223 calls of
  `memset.inline`, 215 with a zero fill and 8 with one that is not a constant.
  With the switches on the same 223 are the barrier sites of the build that
  passes. The 215 are clears of padding, blocks and test buffers as well as
  anything that is a wipe. The plugin does not tell those apart, and with its
  switch off it repairs none of them, so strict stops. (One of the 64,
  `core_keccak1600.c`, is also stopped by `zeroGlobalCopyCall`.) The 8 are also
  in `barrierCalls.variableFill.leftAlone`, all in files that
  `inlineWrapperMemset` stops as well.
- **What changed in the code.** Switches off, *old* and *new* give the same
  bytes: 242 of 242 objects (141 of the library, the rest tests) and the same
  `libsodium.a`. Switches on, 237 of 242 are the same. The five that differ are
  the four `argon2-fill-block-*` files and the test `sodium_utils2.c`, each with
  a variable fill; the two other tests with one came out the same.

Strict on this project therefore needs the switches on; with them, it no longer
needs `warn`. Built once per arm, on one machine, with clang 18 only.

**QuickJS, clang 18: strict with the switches off now stops on one file.** The
paragraph that begins this chapter says no wrapper invocation was refused. With
the *new* plugin and wrapper that holds with the switches on (every compile
passes, one barrier) and no longer with them off:
`quickjs.c`, `variableFill=1`. The call is `memset(p->u.array.u.uint8_ptr + k,
v64, final - k)` in `js_typed_array_fill`, the fill of a script's typed array,
not a wipe. The build has no `_FORTIFY_SOURCE`, so the memset is the intrinsic,
which was counted in `nonZeroFill` alone and ignored. A pin that keeps the
switches off can name `variableFill` in `unhandledIgnore`
(`../../pin-wrapper/README.md`). Measured on the `qjs` target of the same
archive (`2e9d63da…`), `CONFIG_CLANG=y` and `CONFIG_LTO` empty: *old* off and on
and *new* on build it, each `.text` 745,730 bytes and the four test scripts run
(`test_closure`, `test_language`, `test_builtin`, `test_loop`) exit 0; *new* off
stops there. `make test`, `warn` and gcc were not run again.

**C++.** Two of the four `fill` shapes that *C++* above lists as kept by no arm
are kept by this build with `WPIN_BARRIER_CALLS=1`: `std::array::fill`, and
`std::fill` on `unsigned char` with an `unsigned char` value, one barrier each,
with `_FORTIFY_SOURCE` undefined, 2 and 3 (`clang++` 18, `-O2`, six one-unit
sources written for this, through the wrapper; the zeros read in the function's
`-S`). With the switches off strict stops on both, and on a
`std::vector<unsigned char>::assign`. `std::fill` and `std::fill_n` with an
`int` 0 are still deleted by every arm, and the record still says there is
nothing to pin.

Not measured again with this build: the C++ table, the time tables below, and
the census. Its count of stops with the switches off (348 of 4,030, clang,
`_FORTIFY_SOURCE=2`) is the *old* plugin's. The *new* one's will differ, by the
non-zero fills it no longer stops on and the variable ones it now does.

### Build time and run time, measured 2026-12-11

Both projects were built through the wrapper again, the same way, to measure
time. The protocol (arms, order, the form of every statement below and what it
would not say) was written on 2026-11-23, before the first build. A first run
that day was stopped after one build because the host was busy: under WSL2,
time the host takes counts as the guest's CPU time. The 2026-12-11 run used the
same scripts, byte for byte.

How: one logical CPU under WSL2 with its SMT sibling kept idle (at most 0.5%
busy across 142 pre-checks; load at most 1.41), `make -j1`, CPU time = user +
sys of each step and all its children. Four arms per compiler: `stock`;
`plugin`, the repair plugin given to the compiler directly with no wrapper;
`wrap`, the wrapper in `warn` with its switches off; and `all`, the wrapper with
the three switches on. Each round builds all four in alternating order, and
every ratio is against the same round's `stock`. QuickJS ran 6 rounds,
libsodium 4. A ratio is given as median (min to max). *every round* means the
arm was slower in every round; *mixed* means it was not.

| step | compiler | `stock` CPU s | `plugin` / `stock` | `wrap` / `plugin` | `all` / `wrap` | `wrap` / `stock` |
|---|---|---|---|---|---|---|
| QuickJS build | clang 18 | 15.58 | +3.0% (−2.2 to +5.0), mixed | +2.5% (+1.9 to +4.5), every round | +1.4% (−1.4 to +2.2), mixed | +5.1% (+2.2 to +7.4), every round |
| QuickJS build | gcc 13 | 20.99 | +0.6% (+0.4 to +2.3), every round | +2.4% (−0.1 to +6.4), mixed | +1.5% (−3.1 to +2.5), mixed | +3.1% (+2.2 to +6.8), every round |
| libsodium `configure` | clang 18 | 9.12 | +5.3% (+4.9 to +5.6), every round | +87.7% (+86.6 to +88.4), every round | +0.2% (−0.3 to +0.4), mixed | +97.8% (+96.0 to +98.5), every round |
| libsodium `configure` | gcc 13 | 6.33 | +8.5% (+7.8 to +9.1), every round | +87.3% (+85.0 to +87.9), every round | −0.2% (−2.8 to +0.1), mixed | +102.5% (+101.9 to +104.2), every round |
| libsodium `make` | clang 18 | 18.20 | +2.2% (+0.2 to +2.5), every round | +34.3% (+33.4 to +38.4), every round | −0.1% (−3.5 to +0.3), mixed | +37.2% (+34.1 to +41.5), every round |
| libsodium `make` | gcc 13 | 18.31 | +1.0% (+0.7 to +1.6), every round | +24.2% (+21.8 to +25.3), every round | +0.2% (−0.3 to +2.0), mixed | +25.7% (+23.2 to +26.2), every round |

- **Most of the build cost is the wrapper, not the repair.** In `make`, the
  wrapper adds 44.8 ms of CPU per call with clang 18 (44.2 to 50.7) and 31.8 ms
  with gcc 13 (29.3 to 33.0). This is (`wrap` − `plugin`) divided by the
  step's 141 calls: 139 compiles and 2 pass-throughs. A one-line source compiled
  30 times in each way agrees. The wrapper's compile path is
  42.6 ms (clang) and 30.8 ms (gcc) above the plugin compile it runs. Of that,
  22.8 ms and 22.7 ms is Python starting and importing. The plugin itself adds
  0.9 ms and 1.3 ms. `configure` calls the wrapper 168 times (clang) and 158
  times (gcc), all on small test programs, which is why its ratio is the
  largest.
- Every timed build passed: QuickJS's 11 scripts exit 0 in all 50 builds and
  libsodium is 101/101 in all 34, warm-ups included. `configure` wrote the same
  flags in every arm. `plugin` and `wrap` wrote the same object files in every
  round (11/11 and 141/141). The `.text` sizes did not move across rounds and are
  those in the tables above.
- **QuickJS run time** (`qjs tests/microbench.js` total, six pairs alternating
  with `stock`): `wrap` / `stock` is −1.8% (−2.1 to +5.1) with clang 18, where
  stock against stock spans ±2.15%. With gcc 13 it is −0.3% (−0.9 to +6.5),
  against ±6.21%. The `all` and `plugin` binaries are byte-identical to `wrap`'s
  and were not run. At this number of pairs and this spread, the run time does
  not tell the wrapper's binary from stock's. That is not a finding of no
  difference.
- **libsodium run time could not be read with the planned measure.** The
  benchmark builds print their own time per iteration, and under WSL2 those
  prints fall on two levels, in stock-against-stock pairs as well:
  `pwhash_argon2id` near 90 or 143 G ps, and `sign` near 58 or 113 G ps. One
  print was 576,460,716,233,204,738, within 0.00001% of 2^64/32. That is the
  shape of a negative interval read as unsigned, an inference that was not
  traced. On that measure stock against stock spans ±21% (clang) and ±24% (gcc).
  The CPU time of the same runs, an auxiliary measure in the protocol, is
  steady:

  | ratio | clang 18 | gcc 13 |
  |---|---|---|
  | `wrap` / `stock` | +0.04% (−1.2 to +0.8) | +0.5% (−0.6 to +0.8) |
  | `all` / `stock` | +0.5% (−0.3 to +0.7) | byte-identical to `wrap`, not run |
  | stock against stock | −0.1% (−0.4 to +1.6) | −0.6% (−0.8 to +0.4) |
- Predictions written before the run that failed:
  - The wrapper's share of libsodium `make` was predicted at +3 to +10%. The
    cost per call landed inside its predicted range (clang 25 to 50 ms, gcc 20
    to 40 ms). The percentage, though, assumed a far longer step: `make` is
    18 s of CPU, so the share is +34% and +24%.
  - `configure`'s +87% is above the predicted +20 to +80%.
  - QuickJS clang 18's `plugin` / `stock` (+3.0%) is above the predicted 0 to
    +2%.
- The host side, which the guest's checks cannot see, was logged every minute.
  Its CPU load was at a median of 27% and at most 53%, a figure that includes
  the guest's own CPU. On the main steps, `stock` varied by 0.45% to 4.1% across
  rounds.

Not measured: build and run time in `strict` mode (clang 18's libsodium does
not build in it); parallel builds; incremental builds; other projects,
compilers or CPUs; a machine that is not a WSL2 guest.

## The gcc pass-disable channel

`../repair-loop/tools/intervene.mjs --cc gcc-13` had never been run. It was run
once; the result is in `../repair-loop/PIN-FAMILIES.md` (*gcc — run once, the
wipe never came back*), and the row in `../repair-loop/pin-families.json` now
says so. It stays `unmeasured`.

**2026-12-07: run over the corpus, and the row is now `measured-not-retained`.**
`../repair-loop/tools/intervene-batch.mjs` ran the same channel on all 133
removable files at five levels on gcc-13 (665 cells). In none of the 407 cells
where the gate could read did the wipe come back, and every control held. The
record is `../repair-loop/data/r2-fdisable-tree-gcc-13.json`, and the section
*gcc — run over the corpus, 2026-12-07* in `../repair-loop/PIN-FAMILIES.md`
reads it. The paragraph above is the one-fixture state it replaces. 0/407 is
about the pass the walk locates (`cddce1` or `fixup_cfg3`). It says nothing
about taking dead-store elimination out, because the walk never names `dse1`.

**2026-12-11: dead-store elimination itself, taken out by name.** Over the
same 665 cells, taking out `dse1` alone brings the wipe back in 24 of the 432
eliminations (`measured-not-retained`), and taking out all seven dse passes
gcc 13 lists brings it back in 432/432 (`measured-retained`). The section
*gcc — dead-store elimination itself, taken out by name, 2026-12-11* in
`../repair-loop/PIN-FAMILIES.md` reads both records.

## Two readers, and a witness

- `../repair-loop/tools/lib/asm-zero-writes.mjs` counts zero writes in an AT&T
  listing per function and per frame offset, including stores through a
  register zeroed in the same block, `rep stos` with a zero accumulator, and
  vector stores of a zeroed register. `../repair-loop/tools/lib/ir-pin-reading.mjs`
  counts, per function, WipePin's barriers and volatile zero memsets in
  optimised IR, and WipePinGcc's in gcc's `-fdump-tree-optimized` text. Neither
  is used by `verdictOf` or by any verdict; they are a second and third reading
  for the lab. Their tests are under `../repair-loop/test/`.
- `../../wipe-witness/` is a plugin that counts what is left of WipePin's
  repairs at the end of the pipeline and reports a function whose repair is
  gone. Its README has its rule, what it cannot see, and its measurements.
