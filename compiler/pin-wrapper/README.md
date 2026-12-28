# compiler/pin-wrapper — `vgpin-cc` and `vgpin-confirm`

**This wrapper changes the compile on purpose.** It puts a repair plugin
(`WipePin`, `../llvm-repair/`, for clang; `WipePinGcc`, `../gcc-repair/`, for
gcc) into every compile it runs, and it is meant to sit where a build names its
compiler: `CC=vgpin-clang-18 make`. Nobody who calls it — a person, a code
generator, `make` — needs to know the plugin's name, its environment variables,
or which functions hold a wipe.

On its own `vgpin-cc` is an interlock and reads no object. The plugins fail
open: without
`WPIN_OUT` or a target they print `refusing to install`, exit 0 and leave the
stock code (`../llvm-repair/README.md`, *The silent failures*). The wrapper
makes that impossible to miss: it pins the plugin by sha256 and by the compiler
major version it was built for, configures it itself, reads the record the
plugin writes, and withholds the output when the record does not show the
repair installed. What the record says is still the plugin's account of what it
did to the IR — never whether the wipe reached the object file. `vgpin-confirm`,
beside it, decides that for one compile of any project by building the unit
again with one repaired wipe taken out and comparing the two objects (*Confirming
in the object*). The wrapper runs it when `VG_PIN_CONFIRM=1`, and not otherwise.

Python 3 standard library only, two files, no network. Written from a
prototype, `vgpin_cc.py`, kept with lab notes outside this repository, with the
pin moved out of the code into a file and the command-line rules re-decided by
measurement (below).

**What exit status 0 means.** Every wipe in a form the plugin *reads* was repaired,
or needed nothing. It does not mean that the file has no wipe in another form: the
plugin does not count those, so this wrapper cannot say anything about them. Each
plugin's README lists the forms that were found (*Not counted* in
`../llvm-repair/README.md`), and `vgpin-confirm` does not see one of them either: it
reads from the object whether each wipe the record lists as repaired is there.

## What it does, in order

1. **Classify the command line.** Response files (`@file`) are expanded for
   this step only, with the tokenizer rules of `../driver/lib/cmdline.mjs`; the
   compiler always gets the caller's arguments as written. A response file that
   cannot be read, includes itself, or nests deeper than 16 is exit 5.
2. **Pass through or refuse** the shapes in *Command lines* below, before
   anything else is read.
3. **The pin.** Read the pins file named by `VGPIN_PINS`. Run
   `<compiler> --version` and read the family and major version from it. Pick
   the pin with that family and major; if there is none, stop (exit 4). Hash
   the plugin and compare with the pin's sha256; a difference is exit 4. The
   compiler has not compiled anything at this point.
4. **Compile** with the plugin flag (`-fpass-plugin=` / `-fplugin=`) in front of
   the caller's arguments, `WPIN_OUT` pointing into a fresh temporary
   directory, `WPIN_SCOPE=module` (every function of the unit: no function
   names are passed), and the pin's own switches. Every `WPIN_*` variable from
   the caller's environment is removed first, on every path, passed-through
   ones included. stdout and stderr are inherited, so the compiler's and the
   plugin's lines arrive unchanged.
5. **Read the record** (*The record* below). If the compiler failed, its exit
   code is returned and nothing is read.
6. **Confirm**, with `VG_PIN_CONFIRM=1` and no problem so far: run
   `vgpin-confirm` on the object and the record. Anything but its exit 0 is a
   problem.
7. **Decide.** No problem: exit 0. A problem: print each one with a `vgpin:`
   prefix and, under `VG_PIN_MODE=strict` (the default), rename the output to
   `<output>.vgpin-rejected` and exit 3; under `warn`, keep the output and
   exit 0.

## Installing and calling

The tracked file's executable bit is not relied on (a checkout on some
machines does not keep it; the shims in `../driver/cli/` are tracked as
executable since 2026-12-22 and run from a checkout that does), so install
a copy:

```sh
install -m 755 compiler/pin-wrapper/vgpin-cc compiler/pin-wrapper/vgpin-confirm ~/bin/
ln -s vgpin-cc ~/bin/vgpin-clang-18          # the name after vgpin- is the compiler
ln -s vgpin-cc ~/bin/vgpin-gcc-13
VGPIN_PINS=~/vgpin/pins.json CC=~/bin/vgpin-clang-18 make
```

The compiler is `VG_PIN_CC` if set, otherwise the part of the program name
after `vgpin-` (so `vgpin-cc` itself runs `cc`). A compiler that resolves to the
wrapper is exit 4. The two files find each other by being in one directory.

| variable | |
|---|---|
| `VGPIN_PINS` | path of the pins file. Required for a compile; not read for a passed-through line |
| `VG_PIN_MODE` | `strict` (default) or `warn`. Anything else is exit 4 |
| `VG_PIN_CC` | the compiler to run, instead of the name after `vgpin-` |
| `VG_PIN_REQUIRE_REPAIR` | `1`: a unit in which nothing was repaired is a problem (default `0`, below) |
| `VG_PIN_RECORD_DIR` | copy each record there as `<basename of the output>.wipe-pin.json`. The files an earlier compile left there for that output are removed before the compiler runs, so what is there afterwards is about this compile |
| `VG_PIN_VERBOSE` | `1`: one line per compile saying what the record held |
| `VG_PIN_CONFIRM` | `1`: also decide in the object file whether each repaired wipe is there (default `0`; *Confirming in the object*). The report goes to `VG_PIN_RECORD_DIR` as `<basename of the output>.wipe-confirm.json`. A pin without the knockout plugin is then exit 4 |
| `VG_PIN_OBJDUMP` | the `objdump` `vgpin-confirm` reads with, instead of the one on `PATH` |

The four switches are `0` or `1` and nothing else (exit 4 otherwise): a
misspelt value read as off would turn a check off without anyone deciding it,
the same rule the plugins apply to `WPIN_DRY_RUN`.

## The pins file

`pins.example.json` is the shape. As it stands it is refused (exit 4): its
sha256 values are placeholders.

| key | |
|---|---|
| `schemaVersion` | `"vgpin-pins-v1"` |
| `pins[]` | one entry per plugin: `family` (`clang` or `gcc`), `compilerMajor` (positive integer: the major version of the compiler the plugin was built for), `plugin` (path; a relative one is read against the pins file's directory), `sha256` (64 lowercase hex digits), optional `knockoutPlugin` and `knockoutSha256` (both or neither: the library `VG_PIN_CONFIRM=1` needs, built from the same source as `plugin`), optional `env`, optional `comment` |
| `pins[].env` | plugin switches to set, `WPIN_*` names only, values `"0"` or `"1"`. `WPIN_OUT`, `WPIN_SCOPE`, `WPIN_TARGET_FNS`, `WPIN_DRY_RUN` and `WPIN_KNOCKOUT` belong to the wrapper and are refused here |
| `unhandledIgnore` | `unhandled` counters that do not stop a compile, and `variableFill` and `zeroAssign` for the ones in `barrierCalls` and `zeroCopy` (below). Default `["memsetChk", "nonZeroFill"]` |
| `comment` | free text |

Every key is checked and an unknown one is refused, as is a second pin for the
same family and major. Several majors of one family can be pinned side by side;
the one matching `--version` is used.

**Why `memsetChk` is ignored by default.** In module scope it also counts the
`__memset_chk` inside the fortifying wrapper's own body (clang's
`memset.inline`, gcc's `memset` wrapper), so it is non-zero in compiles whose
wipe survived: measured, gcc-13 at its default `_FORTIFY_SOURCE=3` and at `=2`,
`memsetChk` ≥ 1 in 51/51 records of files whose wipe survived (*Measured*). Had
it stopped the compile, every one of those would have been refused. The cost is
named under *What it does not do*.

**Why `nonZeroFill` is ignored by default.** A constant fill that is not zero is
not a wipe. Since 2026-12-22 WipePin counts it there for a memset that is a call
as well as for the intrinsic; until then `memset(p, 0xff, n)` under clang's
`_FORTIFY_SOURCE` was counted in `inlineWrapperMemset`, and strict stopped a file
with nothing to repair (26 of the 33 files libsodium stopped on with
every switch on, `../eval/repair-reach/README.md`). A fill that is **not a
constant** may be a wipe, and one that a plugin leaves alone is in `nonZeroFill`
or `memsetChk` too when its form is counted there: `__builtin_memset(p, c, n)`
and libstdc++'s `std::array::fill` with the switches off, on clang an invoke of
`__memset_chk` with them on. `barrierCalls.variableFill.leftAlone` counts those
(WipePin since 2026-12-22, WipePinGcc since 2026-12-23),
and it stops strict under the name `variableFill`, whatever the two above say. A
pin whose project fills buffers with a parameter and wipes nothing that way may
put `variableFill` in `unhandledIgnore`. libstdc++'s own `fill` templates hold such
fills, so C++ files stop on them often (`../gcc-repair/README.md`, *A fill that is
not a constant*). With `WPIN_BARRIER_CALLS=1` only what no
barrier can follow or keep is left: an invoke, a `musttail` memset, one that leads
back to its own function or stands in a function that the unit's own `memset` calls,
an `undef` fill, and on gcc a call that is not the compiler's builtin
(`-fno-builtin`). A record of a plugin built before
those dates has no such key, and this wrapper cannot tell it from one with
nothing to count: build plugin and wrapper from one tree.

**`zeroAssign`** (both plugins, since 2026-12-23). `k = (struct T){0};` is a wipe
that is no memset and names no zero constant, and it can as well be the first
value of `k`, so `unhandled` has no counter for it. With `WPIN_ZERO_COPY=1` they
are repaired, but for the few no barrier may follow (schema §14.4). Of those left
alone, `zeroCopy.zeroAssign.leftAlone` counts the ones that nothing uses the object
after, and strict stops on it; `mayInitialise` counts the rest and never stops. **So a wipe of that form through a pointer or of a heap
object passes strict with the switch off** (exit 0; the plugin's stderr line
counts it). Turn the switch on where that matters. The other way round, strict
stops with the switch off on an object whose address a called function kept and
reads later, which is no wipe (`../llvm-repair/README.md`, *What it does not
handle*).

## Command lines

Measured on clang-18.1.3 and gcc-13.3.0 with both plugins loaded directly
(not through the wrapper), 2026-11-05:

| shape | decision | why |
|---|---|---|
| `--version`, `-dumpversion`, `-dumpmachine`, `-###`, `--help` | pass through | with a source and `-c -o` beside them, neither compiler wrote an object (5 flags × 2 compilers) |
| `-E`, `-M`, `-MM`, `-fsyntax-only` | pass through | no code generation; with either plugin loaded, none of the four wrote a record (nor did `-c` of a `.S`) |
| no C/C++ source: a link, an assembly (`.s`, `.S`), headers, nothing | pass through | nothing for the plugin; an LTO link gets neither the plugin nor `WPIN_OUT` — an LTO link that loads WipePin removes the file at `WPIN_OUT` (`../llvm-repair/README.md`, *The link-time line*) |
| `-v` with a source | compile with the plugin | it compiles: both compilers wrote the object. (The prototype passed `-v` through, which compiled without the plugin.) |
| one source (`.c`, `.i`, C++, Objective-C, `.ll`/`.bc`, or anything after `-x <lang>`), incl. `-MD`/`-MF` beside it | compile with the plugin | |
| standard input (`-x c -`) | one source | both compilers name the output `-.o` / `-.s`; the record's `module` is `-` (clang) or `<stdin>` (gcc) |
| `-flto -c` | compile with the plugin | both plugins write a valid record at the compile step (`../llvm-repair/README.md`, `../gcc-repair/README.md`) |
| `-flto` compile **and link** on one line, clang | compile with the plugin | clang 18.1.3 does not pass `-fpass-plugin=` to the link (`-###`), and the record survived with the default linker and lld, `-flto` and `-flto=thin` (4/4) |
| `-flto` compile **and link** on one line, gcc | **exit 5**, compiler not run | gcc loads the plugin into `lto1` too, which refuses twice and removes the record (`-flto`, `-flto=auto`: no record) |
| two or more inputs to compile (sources, or a source with an assembly or header input) | **exit 5**, compiler not run | each process deletes `WPIN_OUT` when it loads the plugin and writes at the end, so only the last unit's record is left (both repair READMEs, *The silent failures*). An assembly input counts: on gcc-13 the `.S` step removed a file at `WPIN_OUT`, and `-c t.c a.S` left no record; clang-18 kept `t.c`'s. One rule for both |
| `-o -` on a compile | **exit 5**, compiler not run | an output already on a pipe cannot be withheld |
| a response file it cannot read | **exit 5** | the line could not be classified |

`warn` does not change any exit 5 or exit 4: those are decided before the
compiler runs.

## The record

It accepts **`wipe-pin-v3` only** (`../schema/wipe-pin.md` §14), the rule
§14.10 gives every reader. Decided on 2026-11-09, when the v3 writers landed in
both plugins: until then the wrapper also took `wipe-pin-v2`, so that the
plugins built from `22e7222` could be pinned. A v2 record carries no `host`
block, so on it the version check would rest on `toolchain.<compiler>` alone,
and reading two versions is the tolerance §14.10 rules out. The cost: a plugin
built from `22e7222` or earlier is refused on every compile (exit 3, *the
record is 'wipe-pin-v2', not one of wipe-pin-v3*); build the plugins from this
tree. Within v3 it reads loosely on purpose and looks only at the fields its
decision needs. It is **not** a schema reader — it does not re-derive `evidenceDigest`
or apply §11/§14.9; `../eval/repair-loop/lib/pin-record.mjs` and
`../gcc-repair/scripts/wpin_gcc_record.py` do. A field it needs that is missing
or of the wrong type is a problem, never a pass. The problems:

- no record (the plugin refused to install — its line is printed above — or
  its pass never ran, or the record could not be written; schema §12: a refusal
  writes no record), or a record that is not JSON;
- a `schemaVersion` other than `wipe-pin-v3`, a `component` other than the
  family's, `scope` other than `module`, `dryRun` not `false`;
- `toolchain.<family>` (the version the plugin was built against) whose major
  is not the compiler's; no `host` object, or a `host.identMajor` or
  `host.builtMajor` that is not the compiler's major. `host.checked: false` (a
  module with no `llvm.ident`) is **not** a problem (schema §14.7);
- an eligible site left unrepaired: `wouldPinCount` > `pinnedCount`,
  `barrierCalls.wouldBarrierCount` > `barrierCount`,
  `zeroCopy.wouldRepairCount` > `repairedCount`;
- a pin that turns a switch on (`WPIN_BARRIER_CALLS`, `WPIN_ZERO_COPY`,
  `WPIN_BUFFER_BARRIER`) and a record without its block (`barrierCalls`,
  `zeroCopy`, `bufferBarriers`) — a writer that does not know the switch
  ignores the variable — or whose block says `enabled: false`;
- any `unhandled` counter above 0 that is not in `unhandledIgnore`, including
  one this wrapper has never heard of (v3's `bzeroCall`, `inlineWrapperBzero`,
  `zeroGlobalCopy`, `zeroGlobalCopyCall` among them), and
  `barrierCalls.variableFill.leftAlone` above 0 unless `variableFill` is in
  `unhandledIgnore`; a `variableFill` without its two counts;
- `zeroCopy.zeroAssign.leftAlone` above 0 unless `zeroAssign` is in
  `unhandledIgnore`; a `zeroAssign` without its three counts;
- with `VG_PIN_REQUIRE_REPAIR=1`, nothing repaired: `pinnedCount` +
  `barrierCalls.barrierCount` + `zeroCopy.repairedCount` +
  `bufferBarriers.count` is 0, where `barrierCalls.variableFill.inSites` of the
  barriers do not count (schema §14.8): a unit whose only barrier is after
  `memset(out, c, n)` has not had its wipe repaired.

**Nothing to pin is not a problem by default.** A unit with no zero-fill
memset and nothing counted in `unhandled` — most files of a real project —
passes: the plugin prints its `nothing to pin` line and the wrapper exit 0. The
wrapper cannot write a wipe the source does not have, and refusing every such
file would make it unusable as `CC`. For a unit known to hold a wipe,
`VG_PIN_REQUIRE_REPAIR=1` turns "nothing repaired" into exit 3.

**Why rename rather than delete.** Strict must never leave an unverified output
at the path the build expects: `make` treats an existing target as up to date
on the next run. Renaming to `<output>.vgpin-rejected` clears the path (the next
`make` rebuilds), keeps the bytes for inspection, and the suffix keeps the file
out of `*.o`-style globs. If the rename fails the output is removed, and if that
fails too the wrapper says so and still exits 3. Only a regular file or a
symlink (the link itself) is moved: `-o /dev/null` is a configure-script idiom,
and a wrapper running as root must not move a device node (measured below).
Intermediate files (`-save-temps`, a `.d` from `-MD`) are left alone.

## Confirming in the object: `vgpin-confirm`

```sh
VG_PIN_CONFIRM=1 VGPIN_PINS=~/vgpin/pins.json CC=~/bin/vgpin-clang-18 make          # in a build
VGPIN_PINS=~/vgpin/pins.json vgpin-confirm --verbose --report t.json -- clang-18 -O2 -c t.c   # one unit
```

The second form needs no wrapper around it. It makes its own object in a
temporary directory, or judges the build's when `--object` and `--record` name
that object and the record the plugin wrote for it. `--jobs N` is how many
compiles run at a time (default 1).

**The question it asks.** What of this object is there because of this one wipe?
The record lists every repair of the unit. For each, the unit is compiled again
with the *knockout build* of the same plugin (`libWipeKnockout.so`,
`libWipeKnockoutGcc.so`), which makes the same repairs in the same order and then
takes the write of that one out of the program, and only the write: the barrier
stays, so the buffer is in memory as before. For a buffer barrier (schema §14.6)
the writes are the zero fills of the buffer it protects. What the repaired
object writes and the other does not is that wipe. No name, source line or
pattern of a project is looked at, so it works on any source the plugin does.

The knockout build is a library of its own, and the repair plugin contains none
of it: a repair plugin that deletes a wipe when an environment variable says so
would be a way to attack a build. Its record has `schemaVersion`
`wipe-knockout-v1` and `component` `WipeKnockout` or `WipeKnockoutGcc`, which
this wrapper and `../eval/repair-loop/lib/pin-record.mjs` refuse, and it refuses
to install unless `WPIN_KNOCKOUT` says what to do.

**Every copy of it.** A wipe in a helper is one entry of the record, and is in every
function the helper was inlined into. Which those are only the compiler knows, so one
more compile (`WPIN_KNOCKOUT=where`) takes nothing out and puts a `nop` behind the
write of every repair, or where the loop is entered when the write is in one, with
its address and the length to be cleared there in a section of its own
(`../schema/wipe-pin.md` §14.12). Each function of the object that has such a mark is
then asked for its own zeros, and each call that leads to one has to be in the
object as often as in the marked unit; where the compiler has made one of several, each
way out that had one of them has to have it. The marked code is not the repaired code, and
nothing else is read from it.

**In order.** Nothing about a wipe is decided until the first four hold:

1. The record has a repair to confirm. One with none, or with nothing but fills
   that are not a constant, is exit 0 and nothing more is compiled.
2. The knockout build with nothing taken out gives the same list of repairs, and
   the same machine code. That is one compile for two questions: is the compile
   reproducible, and are the two libraries twins.
3. With the marks it gives the same list of repairs and the same functions. The marks
   can keep a static function from being inlined; one that only the marked unit has
   counts as part of its callers.
4. A control unit of two functions, compiled with the unit's own options, has a mark
   of 32 bytes and one of a length that is not a constant, and both of its wipes read
   as *confirmed*. The plugin keeps both, so if either is not seen, it is the reader
   that does not see.
5. For each repair, the knockout record says it took out exactly that one, by the
   function, the line and the length of the write it removed.
6. The two objects are compared function by function, and the code only one of them
   has is read with `objdump -d`.

| verdict | | blocks |
|---|---|---|
| `confirmed` | in every function that has a copy of it, the object writes more zeros with the wipe than without it: at least its length there where that is a constant, any otherwise | |
| `writes-nothing` | the wipe's length is the constant 0 | |
| `variable-fill` | the fill is not a constant (`memset(p, c, n)`), so it may be no wipe. Never `confirmed` | |
| `no-place` | it has a mark in no function, and the object is the same without it: nothing calls the function it is in, or no way leads to it | |
| `not-everywhere` | one of those functions has fewer zeros than its marks ask for, or a way out with fewer. The line names it | yes |
| `call-gone` | a call that leads to the wipe is not in the object: the compiler took the function called for one without an effect. The line names caller and callee | yes |
| `no-trace-in-object` | it has a mark, and the object is the same without it: the write is not in it. The compiler removed it after the repair | yes |
| `no-zero-write` | the object differs without it, and writes no fewer zeros | yes |
| `too-few` | it writes more zeros with it, but fewer than the wipe's length | yes |
| `size-unread` | the same, and how many was not read (a loop, a `memset` whose size is computed) | yes |
| `unclear` | without it zeros appear elsewhere, so the objects differ in more than the wipe; or they differ, and it has a mark in no function | yes |
| `undecided` | the knockout was not made, a write of it could not be marked, or an object could not be read | yes |

**What counts as writing zeros.** A store of the constant 0, or of a register
that is zero there on every path; `rep stos` with zero; a call of `memset`,
`__memset_chk` or `bzero` with a zero fill, of `calloc` (gcc makes one of a
`malloc` and the `memset` after it), and of the copying functions from a constant
that is all zero; each with its length where the reader can follow it. The rest of
the code is not modelled, so a count is a lower bound, and an unknown one is never
taken for a large one. The objects are read twice, and either reading may confirm:
once without, and once with, the registers that an `if` has just found to be 0. gcc
`-Os` clears a buffer with one, and any compiler may put one aside on the stack,
where it would hide the zeros of the wipe.

**Shared code.** clang keeps one copy of a wipe that stands before each of three
returns and sends all three there. With one of the three taken out the copy is
still in the object, and counting zeros over the function finds nothing missing. So
the reader also asks, for the function's entry and after each of its calls, how many
zero bytes *every* way from there to a return writes at least. A repair whose
absence lowers that by the wipe's length is `confirmed`, and the report says
`shared code`. Where the reader cannot follow a jump it takes 0 for the repaired
object and does not use the way in the other, so that not knowing never confirms.
The same reading finds the reverse: a compiler that peels a loop has the wipe in it
twice, and may keep one for both. A way out on which the object writes less than the
marks ask for on every such way is `not-everywhere`, whatever the function writes as a
whole.

**What it leaves alone.** The compiles of steps 2 to 5 get the caller's
arguments without `-o` and without every option that writes a file beside the
object (`-MD`, `-MF`, `-ftime-trace`, `-Wp,-MD,…`; `-save-temps` and
clang's `-fsave-optimization-record` are turned to the temporary directory), and without
`DEPENDENCIES_OUTPUT`. An option of that kind
passed on with `-Xclang`, `-Xpreprocessor` or `-Xassembler` is not taken apart, and
nothing is decided about the unit.

**What a confirmation does not say.**

- That the wipe runs. It says that its write is in the object because of this repair,
  in every function that has a copy of it.
- That a write whose length is not a constant clears all of it. `scrub(p, n)` is asked
  for its length in each caller in which `n` became a constant. Where it did not, and
  for a wipe that is still a loop, one zero write of unknown size is enough: a loop is
  not followed round by round.
- That no other copy of the secret is left, or that the source wipes the right
  thing.
- Anything about a wipe the plugin did not repair. It asks about the repairs in the
  record and nothing else. A wipe the plugin does not see has no entry (*What it does
  not do*), and neither has one it sees and leaves alone. Four that were found, all
  with exit 0:
  - a helper that clears its argument with a plain loop and is not inlined. clang may
    delete the calls of it, and nothing here names one;
  - a loop that clears a buffer byte by byte and is followed by another write to the
    buffer: the plugin prints `not barriered: every zero fill is followed by a later
    use`;
  - an array of variable length in a loop, cleared by a loop, on clang;
  - a wipe in a `catch` that throws again, on clang. For these two the plugin prints
    `not barriered: the buffer does not dominate a return its wipe reaches, or there is
    no place`. 42 and 64 bytes were left in one function each.
- Anything about a linked program. With `-flto` the object is bitcode, or carries it,
  and the machine code is made at link time: exit 3 with that reason. So are `-S`,
  a compile that links in the same command, `.ll` input, source from standard
  input, and an object that is not 64-bit x86-64.

**What stops a build that has every wipe it needs.** Taking a wipe out can change
more than the wipe, and a mark can change what is around it:

- Copies of one wipe on ways that merge and split again can be fewer in the object than
  in the marked unit without one of them being gone: `not-everywhere`.
- Without the wipe the compiler may write other zeros in the same function, which
  then count against it: `not-everywhere`, `unclear` or `no-zero-write`.
- A loop that clears only a part of its array is asked for the whole array when the
  compiler has made one write of a constant size of it: `not-everywhere`.
- In module scope the plugin also repairs a `memset` that is a buffer's first value,
  and that is asked about like any other. Where the record says the buffer is used
  afterwards (`followedByUse`), the line printed says it may be no wipe.
- With some options nothing is decided, because the control does not hold: with
  `-mcmodel=large` a call goes through a register, and with clang's address, memory,
  thread and hwaddress sanitizers a wipe is another code than the one read here.
  gcc's `-fsanitize=thread` leaves the wipes of `loops` (*Tests*) `not-everywhere`.

None of them is let through, because the object does not show the wipe the record
lists. How often each happened is under *Measured*.

**Cost.** For a unit with *n* repairs, *n* + 6 compiles more: one for step 2, one with
the marks, four for the control, one per repair. A unit with none costs none. Without
`--object` there is one more, for the object to judge.

## Exit codes

| exit | meaning | compiler run? | output |
|---|---|---|---|
| `0` | the record shows the repair installed and nothing left alone; or the line was passed through; or `warn` | yes | kept |
| the compiler's | it failed; a compiler killed by signal *n* is 128+*n*. The record is not read | yes | as the compiler left it |
| `3` | compiled, and the record does not show the repair (*The record*), or with `VG_PIN_CONFIRM=1` the object does not show every repaired wipe; strict | yes | renamed to `<output>.vgpin-rejected` |
| `4` | configuration: `VGPIN_PINS` unset or not a valid pins file, no pin for this family and major, a `--version` it cannot read, the plugin missing or with another sha256, a switch that is not `0`/`1`, the compiler not found; a file of an earlier compile in `VG_PIN_RECORD_DIR` that cannot be removed; with `VG_PIN_CONFIRM=1`, a pin without `knockoutPlugin`, that file missing or with another sha256, no `vgpin-confirm` beside the wrapper, no `objdump` | no (`--version` only) | none |
| `5` | a command line it does not verify (*Command lines*) | no | none |

A compiler can itself exit 3, 4 or 5 (gcc's internal compiler error is 4). The
wrapper's own refusals always print a `vgpin:` line; a compiler failure arrives
with the compiler's diagnostics and no `vgpin:` line.

`vgpin-confirm` alone: `0` when every repair is `confirmed` or does not block, or
there is none; `3` when one blocks, when nothing could be decided, or when the
record has a problem of its own; `4` for configuration, a command line that
compiles nothing or is one of the exit-5 shapes, and bad arguments.

## How it differs from the driver

`../driver/` (`vgcc`) is the opposite on purpose. Its shipping build gets the
caller's argv verbatim; anything it adds for itself runs as a separate
invocation; it never loads the repair plugin, and checks plugins only by
digest (`plugin-integrity`). It answers "is this build what the policy says".
`vgpin-cc` answers "was the repair plugin in this compile, and did it say it
repaired what it saw" — so it adds the plugin to the very compile whose output
the caller keeps. Neither is a substitute for the other, and neither runs the
other. They share one rule for one reason: the driver's `policy.fallback`
refuses an invocation with more than one source (`multi-source-invocation`)
because the translation unit is the granularity, and so does this wrapper.

## What it does not do

- **Decide whether a wipe survived**, unless `VG_PIN_CONFIRM=1`. Without it the
  wrapper reads a record and no object; with it, *What a confirmation does not say*
  above is what is left.
- **See what the plugin was not configured to see.** With a pin whose `env`
  leaves `WPIN_BUFFER_BARRIER` unset, a wipe written as stores (a zeroing loop)
  leaves "nothing to pin", which passes: on E3 v2 every loop wipe stock deleted
  passed silently (50 on clang-18, 51 on gcc-13; *Measured*, 2026-11-10). With
  `WPIN_BUFFER_BARRIER=1` in the pin's `env`, the plugin puts a barrier before
  the end of each such buffer's lifetime instead (`../schema/wipe-pin.md`
  §14.6), the record counts it in `bufferBarriers.count`, and the wrapper counts
  that as a repair: on the same files every one was kept (50/50, 51/51), in
  module scope, at `-O2`, on those machine-made rewrites only. Under clang's
  `_FORTIFY_SOURCE` that pin alone does not pass a unit that holds a fortified
  `memset` call: strict stops it on `inlineWrapperMemset` unless the pin also
  sets `WPIN_BARRIER_CALLS=1` (measured: r4 L 51/51 stopped, E3 v2 2). Either
  way, a wipe inside a helper in another unit, a call through a function
  pointer, a loop into memory that is not a stack buffer of the function, and
  with clang a copy of zeros in a function that is only given a pointer to them
  (`../llvm-repair/README.md`, *What it does not handle*) leave nothing for the
  plugin. It cannot add a wipe the source does not have.
- **Catch a `memsetChk` wipe by default.** Because `memsetChk` is ignored (see
  *The pins file*), a gcc `__builtin___memset_chk` whose size is not a constant
  — counted in `memsetChk` and not pinned by the plugins at `22e7222` — passes
  unrepaired unless the plugin is given `WPIN_BARRIER_CALLS=1` (v3, schema
  §14.4) or the pins file stops ignoring `memsetChk`. Not measured through the
  wrapper on that shape: the v3 run under *Measured* reads `memsetChk` ≥ 1 in
  every FORTIFY row with the switch on as well, and does not say which call
  each count is. On clang a zero fill through `__memset_chk` that gets no
  barrier passes the same way: with the switch off, or as an invoke or a
  `musttail` call with it on (measured with the switch on, 2026-12-22: an invoke
  of `__memset_chk(key, 0, 32, 32)`, exit 0, `memsetChk` 1).
- **Notice that a barrier costs something.** A barrier after a memset that covers
  a part of an object makes clang store the rest of the object, a secret among
  it, to the stack (`../llvm-repair/README.md`, *What it does*); the record and
  the exit status are the same as without that effect.
- **Work with the `22e7222` plugins.** They write `wipe-pin-v2`, which this
  wrapper refuses (*The record*).
- **Stop a hang or a crash from a mis-declared pin.** The `--version` check is
  only as good as `compilerMajor`. A pin that claims the wrong major is caught
  afterwards, when the plugin loads: with the v3 plugins built from this tree,
  WipePin's version handshake (schema §14.7) refused to install on clang-19 and
  on clang-17, wrote no record, and the wrapper withheld the output (exit 3;
  measured once each, below). With the `22e7222` plugin the same pins were
  caught by `toolchain.clang` on clang-19 and not at all on clang-17, where
  clang aborted in the plugin (exit 134, returned as is). A plugin that crashes
  before its pass runs is not caught, and there is no timeout.
- **Anything at link time**, C++ (treated as a source, not measured), targets
  other than x86-64 Linux, and builds that call the compiler without going
  through `CC`.
- **Cost.** `WPIN_SCOPE=module` also pins initialisers (`= {0}`); the buffer
  barrier, when the pin turns it on, is not placed on a buffer that is only
  initialised (`../schema/wipe-pin.md` §14.6). On size, two real builds
  (`../eval/repair-reach/README.md`, *A real build through the wrapper*):
  QuickJS's `qjs` `.text` 96 bytes larger with clang 18 and 96 smaller with
  gcc 13; `libsodium.a` 80 bytes larger with the switches off and 2,380 with
  them on with clang 18, 191 with gcc 13. Why was not read. On time, the same
  two builds (same README, *Build time and run time, measured 2026-12-11*):
  this wrapper adds 44.8 ms (clang 18) and 31.8 ms (gcc 13) of CPU per call
  in libsodium's `make`, most of it Python starting, against about 1 ms for the
  plugin. That
  is +34% and +24% on libsodium's `make`, and +5.1% and +3.1% on QuickJS's
  build. QuickJS's run time does not tell the result from stock at six pairs,
  and libsodium's could not be read with the planned measure.

## Tests

```sh
python3 compiler/pin-wrapper/test/test_vgpin_confirm.py # 114 tests: vgpin-confirm, alone and in the wrapper
python3 compiler/pin-wrapper/test/test_vgpin_parse.py   # 29 tests: tokenizer, classifier, version, pins, record, withhold
python3 compiler/pin-wrapper/test/test_vgpin_cc.py      # 77 tests: end to end against a fake compiler
```

Run as files (the directory name has a hyphen). No compiler or plugin is
needed: `test/vgpin_fakes.py` writes a fake `clang-18`/`gcc-13`/… into a
temporary directory, whose `--version` prints the real compilers' first lines,
and a "plugin" is a JSON file telling the fake compiler which record to write
(or to refuse). POSIX only; CI runs them on Linux. The record examples of
`../schema/wipe-pin.md` §14.11 are read as they are written there.

`test_vgpin_confirm.py` needs no compiler either: `test/confirm_fakes.py` has a
compiler for a language of a few lines that writes small x86-64 object files, a
knockout build of it that can be told to lie in each of the ways step 2 to 5 are
there for, and an `objdump` for the instructions it writes. Every verdict that blocks
has a test in which it is the only one and the object is withheld, and so has a lost
entry of each of the record's four lists. It says that the rules
above are applied as written, and not that real objects look like that. For that
there are the native cells, which need clang-18 and gcc-13 and both builds of each
plugin:

```sh
bash compiler/pin-wrapper/scripts/run-confirm-cells.sh --lab <dir> \
     --clang-plugins ~/vg-build/llvm-repair --gcc-plugins ~/vg-build/gcc-repair   # 0 / 2 / 3
```

They compile a handful of sources, most at `-O2` and some at other levels, against a table of
expected exit codes that is written in the script: 46 cells with clang-18 and as many with
gcc-13. Among them are wipes that a compiler has lost, each named by its function: `lost`
and three like it put a script in front of the real compiler that drops the zeros, or a
call, of one function.

Each of 90 deliberate breakages of `vgpin-confirm` and of the wrapper's part of it makes
at least one test of `test_vgpin_confirm.py` fail. Ten did not at first, and what they
break has tests of its own since. Each of seven broken knockout builds fails native
cells: they take out another write than the one they are asked for, or every write of
the function, or nothing, mark every write as one of the first entry, or do not say that
a fill is no constant (measured on copies outside this tree, 2026-12-24).

Before trusting the older two files, each of 12 deliberate breakages of the wrapper (the major
ignored when picking a pin, `inlineWrapperMemset` ignored, two sources allowed,
the caller's `WPIN_*` kept, withholding disabled, `-v` passed through, sha256 not
compared, `toolchain` not compared, the gcc LTO line allowed, `warn` ignored, no
record accepted, the switch check off) made at least one test fail (measured
once, on copies outside this tree).

## Measured

### Confirming in the object, 2026-12-24

WSL Ubuntu 24.04, clang 18.1.3, gcc 13.3.0, objdump 2.42, python3 3.12.3. Both
builds of each plugin from this tree: `libWipePin.so` `bede179d…`,
`libWipeKnockout.so` `57c42e61…`, `libWipePinGcc.so` `64363a3a…`,
`libWipeKnockoutGcc.so` `ada15e7f…`. Pins with all three switches on. The scripts
are lab notes kept outside this repository.

**Files of five projects.** 27 files, chosen because they clear secrets, compiled
with `-c` and the macros, include paths and optimisation level of the project's
build (`-O2`; libsodium `-O3`). None of them is a file of `../eval/oss`. A *repair* is one entry of a
record's lists.

| project | files | clang-18: repairs | confirmed | `no-place` | gcc-13: repairs | confirmed | `no-place` |
|---|---|---|---|---|---|---|---|
| NSS 3.127, `lib/freebl` | 14 | 84 | 84 | 0 | 77 | 77 | 0 |
| OpenVPN 2.6.22 | 6 | 43 | 43 | 0 | 21 | 21 | 0 |
| secp256k1, as in Bitcoin Core 29.4 | 1 | 57 | 54 | 2 | 42 | 41 | 1 |
| krb5 1.21.3, `lib/crypto/builtin` | 4 | 9 | 9 | 0 | 9 | 9 | 0 |
| libsodium 1.0.22 | 2 | 16 | 16 | 0 | 16 | 16 | 0 |
| together | 27 | 209 | 206 | 2 | 165 | 164 | 1 |

The control held in every file with a repair, and no file was left undecided. Strict stops
one of the 27 files on clang-18 and none on gcc-13. One libsodium file
has nothing to repair and is exit 0. 37 of the 374 repairs are in more than one function of
the object: `secp256k1_memclear`, one entry, is in 31 on clang-18. The four that were not
confirmed, read by hand with `objdump`:

| compiler | repair | verdict | what the object has |
|---|---|---|---|
| clang-18, gcc-13 | `secp256k1_hmac_sha256_initialize`, line 189 | `no-place` | nothing: the branch is for keys over 64 bytes, every caller in the file passes 32, and the branch is gone. `.text` is the same without the wipe |
| clang-18 | `secp256k1_scratch_alloc`, line 93 | `no-place` | not even the function: it is static, and nothing calls it |
| clang-18 | `secp256k1_memclear`, line 239 | `not-everywhere`, in `secp256k1_musig_partial_sign` | **the wipe is there**: 481 bytes, five times 96 and one more. Without it the function writes 16 zero bytes in another place, so the difference is 465. A false stop |

Three that were confirmed, read the same way, lose the wipe and nothing else that
writes zeros: OpenVPN `ntlm_phase_3` line 267 on gcc-13 (a `movb` and a `movl` of 0, five bytes),
krb5 `krb5int_cmac_checksum` line 167 on clang-18 (`xorps` and `movaps`, 16 bytes),
NSS `DH_Derive` line 213 on gcc-13 (a call of `memset`).

**With a project's hardening options.** 12 files of OpenSSH 10.5p1 on clang-18 with the options
its own build uses, `-ftrivial-auto-var-init=zero`, `-fzero-call-used-regs=used` and `-mretpoline` among
them: 76 of 76 repairs confirmed, in 8 files; the other 4 have none. On gcc-13, with the
same options but the one it does not know, the plugin repairs nothing in them, because
`-fno-builtin-memset` leaves it plain calls of a function; three of the files stop on that
(`libcallMemset`) with or without this check.

**What it found.** With the plugin as it was on the morning of 2026-12-24, three repairs in NSS
`aeskeywrap.c` and `blake2b.c` and in secp256k1's `musig_pubkey_agg` were not confirmed on
clang-18: LLVM had shortened a pinned `memset` that a `memcpy` to the same place
follows, and deleted the rest. The three are first values of 8, 128 and 248 bytes, and
no key was lost there. A small program written after them did lose one: a strict build of it
exited 0 with 40 to 48 of 64 bytes of a key left. The plugin keeps the whole of such a
`memset` since then (`../llvm-repair/README.md`, *2026-12-24*), and the three are confirmed above.

**Run and looked at.** 150 generated units of four functions, each buffer of which is
filled with a pattern, used, and wiped in one of twelve spellings on every way out,
at `-O1`, `-O2`, `-O3` and `-Os` on both compilers. Each function was then run on a stack of
its own and the stack searched for the pattern; *left* is four bytes of it in a row
or more. Of 1,200 compiles 1,160 left it without the plugin. With `VG_PIN_CONFIRM=1`:

| compiler | passed | of them, pattern left | stopped | of them, pattern left |
|---|---|---|---|---|
| clang-18 | 596 | 0 | 4 | 0 |
| gcc-13 | 597 | 0 | 3 | 0 |

The seven stops were needless. They are three repairs in three units: two `no-zero-write`,
of a copy of zeros, and one `size-unread`. A byte loop that another write to the buffer
follows is not among the spellings: the plugin does not repair it (*What a confirmation
does not say*).

Two gaps in clang's half of the plugin were found by running programs and not by this check,
which let them pass as it was then: at `-O1` LLVM shortened the `memset` of a helper in one of
the functions it was inlined into, and it deleted the calls of a helper that only clears its
argument. The plugin has closed both. With a build of it that has not, this check now stops
every object that kept the pattern:

| plugin without | units | compiles | passed | of them, pattern left | stopped | of them, pattern left |
|---|---|---|---|---|---|---|
| the repair of `-O1` | 150 | 600 | 532 | 0 | 68 | 25 |
| the repair of calls, helper `noinline` | 40 | 120 | 40 | 0 | 80 | 80 |
| the repair of calls, helper free | 40 | 120 | 120 | 0 | 0 | 0 |

In the last two rows a unit has one helper for all its wipes, a function that only clears
its argument; it is `noinline`, or free to be inlined, and then there was no call to
delete. The same 80 units with the plugins of this tree, on both compilers and at four
levels: no object that passed kept the pattern, all 320 of clang-18 passed, and 12 of 320
of gcc-13 were stopped without need.

**Lengths.** One wipe per function, 1 to 80 bytes, as `memset`, `memcpy`, `memmove`
and an assignment, at `-O0` to `-Os` on both compilers: all of 3,200 confirmed.

**Other versions.** Both builds of each plugin compile without a warning for LLVM 15, 16, 17, 19 and 20
and GCC 10, 11, 12 and 14, and the native cells hold with each: 46 cells, but 44 with
clang-15 and 42 with gcc-10 and gcc-11, which do not know an option of the others.

**Time.** Seconds for one file on this machine, one compile at a time and with other work
running: 0.1 to 14 for every file but one. secp256k1 is one file of 57 repairs on clang-18
and 42 on gcc-13, and took 272 and 70, two at a time.

### With the final `wipe-pin-v3` builds, 2026-11-10

WSL Ubuntu 24.04, the same compilers, python3 3.12.3, node v18.19.1. Plugins
built from this tree as it stood on the morning of 2026-11-10:
`libWipePin.so` (clang-18) `8f2bd520…`, `libWipePinGcc.so` (gcc-13)
`10fc7a00…`. The same runs with the builds of the current source (`7c9d11f2…`,
`ea3e8c7e…`, the builds that recorded the tracked repair-loop rows,
`../eval/repair-loop/data/r2-v3-rerecord.json`) gave the same table, the same
smoke result and the same refusal of a v2 record (lab notes).
The wrapper as it is now (v3 only), sha256 `6908066f…`. The scripts and data
are lab notes kept outside this repository. Four pins per compiler: *wrap*
(no `env`), *wrapBZ* (`WPIN_BARRIER_CALLS=1 WPIN_ZERO_COPY=1`), *wrapBB*
(`WPIN_BUFFER_BARRIER=1`) and *wrapAll* (all three). Two sets: the 51 r4 L
files of the runs below, and E3 v2 — the same corpus's 52 files with each wipe
rewritten by machine as a loop of zero stores, all 52 with one template (an
index loop over the buffer with a constant bound; no other form of loop wipe is in the
set) (50 of them deleted by stock
clang-18, 51 by stock gcc-13, in every setting). Readings, settings and
strict mode as below; where strict stopped a compile, the line was re-run
under `warn` to read the assembly, so a cell can be both kept and stopped.
Module scope throughout, as the wrapper always compiles.

r4 L (kept of the 51 stock deleted; stopped):

| compiler | `_FORTIFY_SOURCE` | stock | wrap | wrapBZ | wrapBB | wrapAll |
|---|---|---|---|---|---|---|
| clang-18 | none | 0/51 | 51/51 | 51/51 | 51/51 | 51/51 |
| clang-18 | `=2` | 0/51 | 0/51, stopped 51 | 51/51 | 51/51, stopped 51 | 51/51 |
| clang-18 | `=3` | 0/51 | 0/51, stopped 51 | 51/51 | 51/51, stopped 51 | 51/51 |
| gcc-13 | default (3), `-U`, `=2` | 0/51 | 51/51 | 51/51 | 51/51 | 51/51 |

E3 v2 (kept of those stock deleted; stopped; passed silently = exit 0 with
the wipe deleted):

| compiler | `_FORTIFY_SOURCE` | stock | wrap | wrapBZ | wrapBB | wrapAll |
|---|---|---|---|---|---|---|
| clang-18 | none | 0/50 | 0/50, silently 50 | 0/50, silently 50 | **50/50** | **50/50** |
| clang-18 | `=2` | 0/50 | 0/50, stopped 2, silently 48 | 0/50, silently 50 | **50/50**, stopped 2 | **50/50** |
| clang-18 | `=3` | 0/50 | 0/50, stopped 2, silently 48 | 0/50, silently 50 | **50/50**, stopped 2 | **50/50** |
| gcc-13 | default (3), `-U`, `=2` | 0/51 | 0/51, silently 51 | 0/51, silently 51 | **51/51** | **51/51** |

Every record the wrapper read was `wipe-pin-v3`, and no control was other than
`PRESENT`. The two readings disagreed only on 2 files of E3 v2 on clang-18, in
stock and in the arms without the buffer barrier; with it, in none. The r4 L
cells of *wrap* and *wrapBZ* are the same as the earlier runs' *wrap* and
*wrapB*, 18 of 18. A loop wipe passes silently unless the pin sets
`WPIN_BUFFER_BARRIER=1`, and with it every loop wipe stock deleted was kept.
Under clang's FORTIFY, a pin that sets only `WPIN_BUFFER_BARRIER=1` is still
stopped by strict wherever the unit holds a fortified `memset` call — every
r4 L file, and 2 of E3 v2 — because that call is counted in
`inlineWrapperMemset` until `WPIN_BARRIER_CALLS=1` repairs it; *wrapAll* was
stopped nowhere. `memsetChk` was ≥ 1 in 51/51 records of every FORTIFY row of
r4 L on both compilers, in every arm. The single cases below, repeated with
these builds: 36/36 as expected. A plugin built from `22e7222` (it writes
`wipe-pin-v2`), pinned and run: exit 3 on clang-18 and on gcc-13, the output
renamed, `the record is 'wipe-pin-v2', not one of wipe-pin-v3`.

All of it is `-O2`, module scope, two compilers and two sets of files, one of
them machine-made rewrites; no loop a model wrote was measured.

### With the first `wipe-pin-v3` builds, 2026-11-09

WSL Ubuntu 24.04, the same compilers, python3 3.12.3, node v18.19.1. Plugins
built from this tree before the fixes of 2026-11-09 evening (the barrier's
placement, initialisers left out, the third handshake check; superseded by the
builds above): `libWipePin.so` sha256 `b509c308…`, `libWipePinGcc.so`
`ce1f515a…`. The wrapper as it is now (v3 only), sha256 `6908066f…`. The run
below the next heading, repeated with these builds: the same 51 files, the same
two readings, the same three `_FORTIFY_SOURCE` settings per compiler, with the
arm *wrap* (a pin with no `env`) and the arm *wrapB* (a pin whose `env` sets
`WPIN_BARRIER_CALLS=1` and `WPIN_ZERO_COPY=1`).

| compiler | `_FORTIFY_SOURCE` | stock | wrap | stopped | wrapB | stopped | passed silently |
|---|---|---|---|---|---|---|---|
| clang-18 | none | 0/51 | **51/51** | 0 | **51/51** | 0 | 0 |
| clang-18 | `=2` | 0/51 | 0/51 | **51** | **51/51** | 0 | 0 |
| clang-18 | `=3` | 0/51 | 0/51 | **51** | **51/51** | 0 | 0 |
| gcc-13 | default (3) | 0/51 | **51/51** | 0 | **51/51** | 0 | 0 |
| gcc-13 | `-U` (none) | 0/51 | 51/51 | 0 | 51/51 | 0 | 0 |
| gcc-13 | `=2` | 0/51 | 51/51 | 0 | 51/51 | 0 | 0 |

Every record the wrapper read was `wipe-pin-v3` (306 per compiler), the two
readings disagreed in 0 rows, and no control was other than `PRESENT`. The
cells the earlier run has (the gcc-13 *wrapB* rows are new) are the same, 15 of
15. Under clang's FORTIFY, *wrap* stopped every compile and *wrapB* kept every
wipe: the v3 WipePin puts a barrier after the `memset.inline` call when the pin
turns `WPIN_BARRIER_CALLS` on. `memsetChk` was ≥ 1 in 51/51 records of every
FORTIFY row of both compilers, *wrapB* included, so in module scope the switch
does not clear that counter (the default `unhandledIgnore` is why those rows
pass; what the counter counts there is not established here). The single cases
(36/36 as expected) are the ones listed below, with one change: the clang-18
plugin pinned as `compilerMajor` 19 and as 17 was refused by WipePin's version
handshake in both (no record, exit 3), where the `22e7222` plugin ran on
clang-19 and aborted clang-17. Nothing here sets `WPIN_BUFFER_BARRIER`.

### With the `22e7222` plugins, 2026-11-05

2026-11-05, WSL Ubuntu 24.04, Ubuntu clang 18.1.3 (1ubuntu1), gcc-13 (Ubuntu
13.3.0-6ubuntu2~24.04.1) 13.3.0, python3 3.12.3, node v18.19.1. Plugins built
from `22e7222`: `libWipePin.so` sha256 `db3298cf…`, `libWipePinGcc.so`
`a023b047…`. Measured with the wrapper as it was then, which read
`wipe-pin-v2`; the wrapper as it is now refuses these plugins' records, so this
run cannot be repeated with it.

**The 51 files.** The r4 L files whose wipe `-O2` deleted (clang-18 51: 30 with
no extra instruction to the model; gcc-13 51: 29), the same set and the same
reading as the prototype's measurement: a wipe *survived* when the stock differential
verdict (`../eval/ai-generated/lib/ablation-cell.mjs`, `verdictOf`) says
`WIPE_SURVIVED` with its control `PRESENT`, **and** an independent read of the
assembly finds a zero-writing instruction only in the build with the wipe.
Through the wrapper under strict; where it stopped, the line was re-run under
`warn` to read the assembly. *Stopped* is exit 3; *passed silently* is exit 0
with the wipe not surviving.

| compiler | `_FORTIFY_SOURCE` as defined by the compiler | stock | wrapper | stopped | passed silently |
|---|---|---|---|---|---|
| clang-18 | none | 0/51 | **51/51** | 0 | 0 |
| clang-18 | `-D_FORTIFY_SOURCE=2` → 2 | 0/51 | 0/51 | **51** | **0** |
| clang-18 | `-D_FORTIFY_SOURCE=3` → 3 | 0/51 | 0/51 | **51** | **0** |
| gcc-13 | default → 3 | 0/51 | **51/51** | 0 | 0 |
| gcc-13 | `-U_FORTIFY_SOURCE` → none | 0/51 | 51/51 | 0 | 0 |
| gcc-13 | `-U… -D_FORTIFY_SOURCE=2` → 2 | 0/51 | 51/51 | 0 | 0 |

The two readings disagreed in 0 rows and no control was other than `PRESENT`.
Every cell equals the measurement of the prototype wrapper (15/15 cells,
including the arm below). Under clang's FORTIFY the stopped compiles were the
`inlineWrapperMemset` counter (the 22e7222 WipePin leaves a call to
`memset.inline` alone); `memsetChk` was ≥ 1 in 51/51 of them and in 51/51 of
gcc-13's default and `=2` rows, where the wipe survived.

With a pin whose `env` sets `WPIN_BARRIER_CALLS=1` on a prototype WipePin that
implements it (r5, sha256 `c865e64c…`, **not in this tree**), clang-18 kept
51/51 in all three configurations and stopped none. That is a reading of the
wrapper's `barrierCalls` handling on real records, not a measurement of the
plugin this tree will ship.

**Single cases** (one file of the same shape; 36/36 as expected):
`vgpin-clang-17` and `vgpin-clang-19` with only a clang-18 pin, and
`vgpin-gcc-12` with only a gcc-13 pin: exit 4, no output. A pins file that
declares the clang-18 plugin as `compilerMajor` 19, called as clang-19: the
plugin loaded, printed `nothing to pin`, clang exited 0, and the wrapper exited
3 on `toolchain.clang` 18.1.3. The same plugin declared as 17 and called as
clang-17: clang-17 aborted in the plugin (exit 134), returned as is. Two sources:
exit 5, no object. gcc `-flto` compile and link: exit 5; clang: exit 0 and a
linked program. `-v` with a source: the wipe kept. Standard input, a response
file, a link-only line, `--version` without `VGPIN_PINS`, `-fsyntax-only`: as
in the table above. A file with no wipe: exit 0, and exit 3 with
`VG_PIN_REQUIRE_REPAIR=1`. `-o /dev/null` under a FORTIFY refusal: exit 3 and
`/dev/null` still a character device.

**Not measured in this run:** a pin whose `env` sets `WPIN_BUFFER_BARRIER=1`
(what it does through the wrapper, in module scope, over the 51 files or the
loop rewrites; measured since, with the final builds, 2026-11-10 above);
the v3 plugins for compilers other than clang-18 and gcc-13 through the
wrapper; C++; any compiler other than those named; the cost of
`WPIN_SCOPE=module`; files whose wipe was not deleted (how often the wrapper
stops a compile that did not need stopping); a real project's build. The last
two were measured since, in `../eval/repair-reach/README.md`: the census reads
the stop rule over 4,619 model-written files (*How often the shapes occur*),
and QuickJS and libsodium were built through the wrapper (*A real build
through the wrapper*). The cost in time is still not measured.
