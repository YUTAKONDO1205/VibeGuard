# residue-tracer — did the SECRET survive, not did the WIPE INSTRUCTION survive

Every other lane in `compiler/eval/` ends at a verdict about an artefact.
Differential compilation deletes the wipe from the source, compiles both forms,
compares the target function's body, and `WIPE_SURVIVED` means the instruction is
still in the listing. That is the right question for a checker and the wrong
question for an attacker, who reads memory and does not care which instruction
produced the bytes.

This lane asks the second question on the **same build**: at a defined instant in
a running process, are the secret's bytes still readable? The find step's own
code decides the first question, the same assembly listing it judged is the one
that gets assembled and executed, and both answers land in one row.

`compiler/schema/properties.json` currently says of this whole property kind:
`"must-remain-unobservable": "none -- no extractor, no checkpoint, no
measurement"`. This is the first measurement of that kind in the directory. It
does not close the kind, and the section at the end of this file says exactly
which half it closes and asks for the catalogue to say `partial` rather than
`implemented`.

## What is measured, and what is not

**Measured.** Whether a per-run random 32-byte tracer is still readable in the
stack window `[rsp-below, rsp+64)`, in each general-purpose register, and in each
of `xmm0`–`xmm15`, at the instruction after the function that owned the buffer
returns, in a process running an **unmodified** binary. `below` is 4096 by default
and is a **floor**: each cell's window is grown to cover the frame depth `objdump`
reports for that cell's own binary, plus a 136-byte margin, so that a `NONE` is a
statement about a window that reached the bottom of the frame the secret lived in.
See *The window bound, from the binary*.

**Not measured, in every cell, and named in every row.** The heap. Other threads.
The stack on either side of that window — deeper than it, and the caller frames
above it, which every row now names separately. Kernel-saved state. The upper
halves of `ymm`/`zmm` registers — `PTRACE_GETFPREGS` returns the legacy FXSAVE
area, which
holds `xmm` only, so a fragment living in `ymm0[16:32]` is UNOBSERVED and not
absent. Anything the process copied somewhere before the stop.

**Therefore: a `NONE` reading is residency, not secrecy.** It says the tracer was
not in this window at this instant. It does not say the secret is gone. Nothing
in this lane, in its output, or in the row shape should be read as saying
otherwise, and if a summary you are writing would read that way, it is wrong.

## The instrument

An external observer written in C (`observer/residue-observer.c`), built with
`gcc-13`, run as a **separate process**. The subject binary is never modified on
disk — the row carries its sha256 before and after and `exe.unmodified` compares
them — and never links a line of the observer.

Three alternatives were rejected, each for a reason rather than a preference:

| Rejected | Why |
|---|---|
| `gdb` | Absent on this box, and reading a verdict out of a tool's human-readable output is exactly what `interfaces.md` §4 forbids. |
| An observer TU linked into the subject | It would run on the very stack it wants to read. Its own frame would sit where the residue is, and the reading would be of itself. |
| A core dump | `/proc/sys/kernel/core_pattern` here is a WSL pipe and `ulimit -c` is `0`, so there is nothing to read — and the kernel writes the signal frame onto the dead stack anyway (the x64 red zone; see Prior work), which destroys part of the answer. |

### The stop point, which is the subtle part

"Right after the wipe returns" is **unrealisable above `-O0`**: the wipe is
inlined and there is no wipe-function return to break on. What exists at every
level is the **return of the function that owns the buffer**, `handle_request`.

1. `PTRACE_TRACEME` + `exec`, so the first instruction is under control.
2. `int3` at the subject symbol's first byte. On the hit, `[rsp]` holds the
   return address — this is function entry, before any prologue push.
3. Restore the byte, rewind `rip`, plant `int3` at that return address, continue.
4. On the second hit, restore, rewind, and read. The owning frame is dead and
   nothing in the caller has executed.

The symbol address comes from `.symtab`, and the subject is linked `-no-pie` so
`st_value` **is** the runtime address. That is asserted rather than assumed: the
observer reads `/proc/<pid>/maps`, computes the load bias against the lowest
`PT_LOAD` page, and refuses a non-zero bias. After both breakpoints are removed
it reads the whole `.text` back out of the process and compares it byte for byte
against the file, so a restore that wrote the wrong word is caught rather than
confirmed (`textRestoredMatchesFile`).

Two things about the stop are checked, not assumed, and a failure of either is
`NOT_OBSERVED` and never a reading:

- `stop.matched` — `rip - 1` equals the return address that was actually read at
  step 2.
- `stop.rspMatched` — `rsp` equals the entry `rsp` plus eight. The `ret` popped
  one word and nothing else has run. A recursive call, a second call site
  reaching the same return address, or a `longjmp` would all land here with a
  different `rsp`, and each would point the window at a frame that is not the one
  under test.

## The controls

### The co-resident control, in the frame

Invariant: *a positive control must be co-resident in every measurement, so "the
detector stopped working" is distinguishable from "the defence was removed".*
Every `target-*.c` therefore holds **two** buffers in `handle_request`'s frame:
`secret[32]`, filled from the tracer file and wiped by the idiom under test, and
`keep[32]`, filled from the same descriptor and **never wiped**. The observer
searches for both needles. A cell whose control needle is not fully readable
measured nothing — `BROKEN_MEASUREMENT` with reason
`coresident-control-unreadable`, `controlHeld: false`, and no residue reading.

This is what separates "the wipe worked" from "the reader read nothing at all".
It is **not** enough on its own, and the next section is the part that was
missing.

### The window bound, from the binary

A readable control proves the window reached **the control**. It does not prove
the window reached the secret, and the two are not the same place: declare the
buffers `keep[32]; pad[8192]; secret[32];` and clang-18 `-O0` puts the control
near the top of the frame and the secret 8 KiB deeper. Measured on this box, over
one binary:

| `--below` | subject | control | what the old grader said |
|---|---|---|---|
| 4096 | 1/32 | 32/32 | `OK`, `controlHeld: true`, residue `NONE` |
| 8192 | 1/32 | 32/32 | the same |
| 8296 | 32/32 | 32/32 | — |
| 16384 | 32/32 | 32/32 | — |

The secret was in the process the whole time. The first two rows are a false
clean in the `(WIPE_SURVIVED, NONE)` square, produced by an instrument reporting
that it looked.

So every cell now carries a second, **external** bound. After the cell's binary is
linked it is disassembled with `objdump -d`, and `handle_request`'s own frame
depth is read out of it (`lib/frame.mjs`): every instruction in the function that
moves `rsp` down by a constant is summed and every instruction that moves it up is
ignored, so the number can only be too large. The forms are the ones compilers
actually emit — `push`, `sub $imm,%rsp`, an `add` of a *negative* immediate, `and
$-N,%rsp` realignment counted at its worst case — and anything that cannot be
bounded (`sub %rdx,%rsp` and `mov %rbx,%rsp`, which is what a VLA compiles to;
gcc's stack-clash probe emitted as a *loop* — measured here: unrolled at an
8 KiB frame, a loop at 128 KiB) makes the frame **unparsed**. The window is then grown to `frame + 136` bytes, and:

- a window shallower than that is `BROKEN_MEASUREMENT`, reason
  `window-shallower-than-subject-frame`, carrying the `--below` it needed;
- a frame that could not be parsed is `BROKEN_MEASUREMENT`, reason
  `subject-frame-unparsed`, with the instruction that defeated it;
- neither is ever a residue reading.

"We could not establish that we looked where the secret was" is the same case as
"we did not look", and this lane refuses to report either as "it was not there".
`objdump` is therefore a hard requirement: the runner exits 5 without it rather
than measuring cells it cannot qualify.

### The three run-level controls

Any one of them failing makes the whole run `INVALID_RUN`: exit 1, nothing
written to `data/`, and the rows kept in the lab so the failure can be looked at
— they are not measurements of anything.

| Control | Must read | What it catches |
|---|---|---|
| `control-retain` | `FULL` | No wipe at all, buffer escaped. If the reader and the window work, the whole tracer is there. This is what makes every `NONE` elsewhere something other than an instrument that reads nothing. |
| `control-nosecret` | `NONE` | The tracee is given a different tracer (`B ‖ K`) and the observer searches for one (`A`) that never entered its address space. Catches an observer that finds its own needle. |
| `control-o0-wiped` | `NONE` | A `memset` at `-O0` is a real call no optimiser removes, so the buffer **is** zero when the frame dies. |

**`control-o0-wiped` is the only one that catches a stop point placed BEFORE the
wipe, and that is why it is not optional.** `control-retain` and
`control-nosecret` both pass a too-early stop. This is not an argument; it was
measured on 2026-09-12 by re-running the same three binaries with the stop moved
to the return of the first `consume()` call, which is before the wipe:

```
--- the real stop point: the return of handle_request ---
control-retain     -O0   symbol=handle_request   subject=32  control=32  stop=true
control-nosecret   -O0   symbol=handle_request   subject=1   control=32  stop=true
control-o0-wiped   -O0   symbol=handle_request   subject=1   control=32  stop=true

--- a stop placed BEFORE the wipe (the return of the first consume) ---
control-retain     -O0   symbol=consume          subject=32  control=32  stop=true
control-nosecret   -O0   symbol=consume          subject=1   control=32  stop=true
control-o0-wiped   -O0   symbol=consume          subject=32  control=32  stop=true
```

Two of the three controls are identical in both worlds. The third goes from 1 to
32. In a lane without it, every subject cell would have read residue the wipe
would have removed, and nothing would have said so.

## What makes the pairing honest

For each cell:

1. `wipeSpans(src, 'handle_request')`, `ablateSpans`, `CONTROL`, `compile` and
   `verdictOf` come from `../ai-generated/lib/ablation-cell.mjs` — the find
   step's own code, imported, not copied. A copy is how two lanes quietly stop
   measuring the same thing.
2. `compile()` emits assembly (`-S`, which is in its `FLAGS`). **That listing is
   then assembled into the object that is linked and executed.** `asmSha256` and
   `objSha256` are both in the row.

So "confirm said `WIPE_SURVIVED` yet the secret was readable" cannot be waved
away as judging one build and running another. There is one build and its digests
are in the row.

The positive control from `ablation-cell.mjs` (`vgctl_control`) is appended to
every translation unit exactly as the corpus measurement appends it, so
`controlPresent()` inside `verdictOf` reads the same control here as there;
`opaque.c` defines `vgctl_fill` and `vgctl_use` so the link resolves.

## Fixtures

`tools/make-residue-fixtures.sh` writes them into `$HOME/vg-lab/residue-tracer/fixtures/`.
Generated rather than committed for the reason `llvm-pass/tools/make-fixtures.sh`
gives: `scripts/check-packaging-invariants.mjs` refuses any tracked path under
`compiler/` with a `fixtures` segment.

- **`main.c`** takes `argv[1]` = the path to the tracer file, opens it, and passes
  the **descriptor** to `handle_request` — never a caller-side buffer, which would
  live in `main`'s frame, above the window, and would make the reading depend on a
  frame the subject does not own. `handle_request`'s return value is used, so the
  call cannot become a tail jump and the return address stays inside `main`.
- **`opaque.c`** — `get_secret` reads straight into the caller's buffer (an
  intermediate buffer here would live in a frame *deeper* than the subject's,
  hence inside the window, and its residue would be read as the subject's);
  `consume` is a byte-at-a-time loop into a `volatile` sink. **Compiled at `-O0`
  always**, and that is a measurement decision: at `-O2` the loop vectorises,
  sixteen bytes of tracer land in an `xmm` register, and the observer reads
  register residue no wipe was ever responsible for. `main.c` is `-O0` for the
  same reason plus one more — its call site is where the second breakpoint lands.
- **`target-{retain,memset,volatile-loop,explicit-bzero}.c`** — identical but for
  the wipe. The `volatile-loop` variant puts `volatile` on a **declaration**
  preceding the loop, which is the dominant real-world shape and the one
  `wipeSpans` finds as a declaration/loop pair.

**The tracer never appears in a fixture.** It is 32 bytes drawn from
`/dev/urandom` by the runner at run time and written to a file whose path is
passed in `argv`. A literal would be constant-folded into `.rodata` and found in
a place no wipe was responsible for. Three independent draws per run: `A` (the
subject needle), `K` (the co-resident control needle), `B` (the decoy given to
`control-nosecret`'s tracee instead of `A`). A draw is rejected and redrawn if it
contains eight identical consecutive bytes or repeats an eight-byte block
(`needleSanity`) — that has never fired, and it is there because the alternative
is trusting a random source never to hand back a run.

## Grading

The observer reports a **length**, not a boolean, and `lib/grade.mjs` thresholds
it:

| Reading | Meaning |
|---|---|
| `FULL` | all 32 tracer bytes found contiguously |
| `PARTIAL` | a contiguous run of >= 8 bytes |
| `NONE` | the longest run is shorter than 8 bytes |
| `NOT_OBSERVED` | no reading was taken here. Never one of the three above. |

**Why `PARTIAL` matters.** Simon, Chisnall and Anderson measured what actually
survives an erasure on real code and found most of it is short — values around 64
bits, left by the ABI, by calling conventions and by register spills. A search
for all 32 bytes would report `CLEAN` over an eight-byte fragment of a key. The
floor is 8 because the tracer is uniform random: a chance run of 8 bytes over a
4 KiB window and a 32-byte needle has probability below 2^-47, while a 4-byte
coincidence in 4 KiB is ordinary.

**Register residue is reported beside the stack reading and excluded from the
headline.** A register holding secret bytes is the ABI's doing, not the wipe's.
`residue.gpr` and `residue.xmm` are in every row; neither enters the cross-tab.

`measurement` uses `interfaces.md` §3.1's three words and nothing else, and
§3.1's pairing rule is implemented rather than described: `gradeCell` never
returns a residue enum beside a non-`OK` measurement, and `assertPairing()` is run
over the whole row set before anything is written. `UNSUPPORTED` means the
toolchain refused; a cell that was never run because a plugin is not built is
`BROKEN_MEASUREMENT` with reason `plugin-absent`, because nothing was asked of the
toolchain.

Five things make a cell `NOT_OBSERVED`: `stop-mismatch`, `text-not-restored`,
`short-window`, `load-bias-not-zero`, `coresident-control-unreadable`. A sixth,
`second-scan-disagrees`, is described next.

### Two implementations, one answer

The C observer is the only component here that both chooses where to look and
decides what it saw, so a bug in its search would be invisible in its own record.
It therefore dumps the window bytes to disk, and the runner re-counts the same
runs in JavaScript (`lib/scan.mjs`) over that dump and over the register hex. A
disagreement makes the cell `NOT_OBSERVED` with reason `second-scan-disagrees`.
`scanAgrees` is in every row.

## The matrix

3 idioms × {`clang-18`, `gcc-13`} × {`-O0`,`-O1`,`-O2`,`-O3`,`-Os`} × {stock,
WipePin} = 60 subject cells, plus the controls. Without `--plugin`, every
`wipepin` cell is recorded `BROKEN_MEASUREMENT` / `plugin-absent` — **never
silently dropped and never reported as stock.**

## The headline

A cross-tab of `confirmVerdict` × `residue.stack`. Two of its cells are not
ordinary:

- **FINDING** — (`WIPE_SURVIVED`, `PARTIAL` or `FULL`). The confirm step said the
  wipe is still there and the secret was still readable. This is the claim the
  lane exists to be able to make.
- **ANOMALY** — (`WIPE_ELIMINATED`, `NONE`). This is **not good news** and is not
  reported as any. Either the buffer never reached the window, or something else
  overwrote it, or the confirm verdict is about a wipe that was not the one
  guarding this buffer. Each needs a look.

## What was actually run

Measured 2026-09-12 on WSL Ubuntu-24.04, `clang-18` 18.1.3 and `gcc-13` 13.3.0,
observer sha256 `e034acd417b4b8ecd5c91bbd69843a715e026a12a50dfe382d2cf3bc27afd21c`.
Verbatim, `clang-18`, `-O0` and `-O2`, both arms:

```
stock/clang-18/-O0/control-retain            confirm=NO_WIPE_WRITTEN    residue=FULL          run=32/32 ctl=32
stock/clang-18/-O2/control-retain            confirm=NO_WIPE_WRITTEN    residue=FULL          run=32/32 ctl=32
stock/clang-18/-O0/control-nosecret          confirm=NO_WIPE_WRITTEN    residue=NONE          run=1/32 ctl=32
stock/clang-18/-O2/control-nosecret          confirm=NO_WIPE_WRITTEN    residue=NONE          run=1/32 ctl=32
stock/clang-18/-O0/control-o0-wiped          confirm=WIPE_SURVIVED      residue=NONE          run=1/32 ctl=32
stock/clang-18/-O0/memset                    confirm=WIPE_SURVIVED      residue=NONE          run=1/32 ctl=32
stock/clang-18/-O0/volatile-loop             confirm=WIPE_SURVIVED      residue=NONE          run=1/32 ctl=32
stock/clang-18/-O0/explicit-bzero            confirm=WIPE_SURVIVED      residue=NONE          run=1/32 ctl=32
stock/clang-18/-O2/memset                    confirm=WIPE_ELIMINATED    residue=FULL          run=32/32 ctl=32
stock/clang-18/-O2/volatile-loop             confirm=WIPE_SURVIVED      residue=NONE          run=1/32 ctl=32
stock/clang-18/-O2/explicit-bzero            confirm=WIPE_SURVIVED      residue=NONE          run=1/32 ctl=32
wipepin/clang-18/-O0/memset                  confirm=NOT_RUN            residue=NOT_OBSERVED  run=-/32 ctl=- [plugin-absent]
wipepin/clang-18/-O0/volatile-loop           confirm=NOT_RUN            residue=NOT_OBSERVED  run=-/32 ctl=- [plugin-absent]
wipepin/clang-18/-O0/explicit-bzero          confirm=NOT_RUN            residue=NOT_OBSERVED  run=-/32 ctl=- [plugin-absent]
wipepin/clang-18/-O2/memset                  confirm=NOT_RUN            residue=NOT_OBSERVED  run=-/32 ctl=- [plugin-absent]
wipepin/clang-18/-O2/volatile-loop           confirm=NOT_RUN            residue=NOT_OBSERVED  run=-/32 ctl=- [plugin-absent]
wipepin/clang-18/-O2/explicit-bzero          confirm=NOT_RUN            residue=NOT_OBSERVED  run=-/32 ctl=- [plugin-absent]

controls
  HELD  control-retain     FULL  over 2 cell(s)
  HELD  control-nosecret   NONE  over 2 cell(s)
  HELD  control-o0-wiped   NONE  over 1 cell(s)

confirm verdict          residue NONE   PARTIAL      FULL
WIPE_SURVIVED                      5         0         0
WIPE_ELIMINATED                    0         0         1
graded cells: 6
excluded: 6 x plugin-absent

no (WIPE_SURVIVED, readable) cell and no (WIPE_ELIMINATED, NONE) cell in this run
```

`gcc-13` at the same two levels produced the **same eleven readings and the same
cross-tab** (5 / 0 / 0 and 0 / 0 / 1), with all three controls held.

Read plainly: at `-O2` both vendors removed the `memset` wipe and **all 32 tracer
bytes were still readable on the dead frame**, while `explicit_bzero` and the
`volatile` loop survived and left a longest run of one byte. At `-O0` every idiom
survived and left a longest run of one byte. Those short runs are the ordinary
coincidence rate for a 32-byte needle in a 4160-byte window and they vary between
runs because the tracer is redrawn each time -- a later controls-only run on the
same binaries read 2 bytes where this one read 1. Both are below the floor and
graded `NONE`, which is the floor doing its job.

This run contains **no FINDING**: nothing here shows a surviving wipe over a
readable secret. What it shows is that the instrument distinguishes the two
directions, that it agrees across vendors, and that the eliminated-wipe case is
readable in full.

## The full matrix, both arms — 2026-09-12

The run above was six graded cells. The whole matrix has since been run, with a
repair plugin for **each** vendor:

```
node compiler/eval/residue-tracer/run-residue-tracer.mjs     --out "$HOME/vg-lab/residue-tracer/both" --jobs 4     --plugin     <build>/libWipePin.so     --plugin-gcc <build>/libWipePinGcc.so
```

3 idioms × {clang-18, gcc-13} × {-O0,-O1,-O2,-O3,-Os} × {stock, wipepin} = **60
graded cells, `excluded: none`**, exit 0, all three controls held (retain FULL
over 10 cells, nosecret NONE over 10, o0-wiped NONE over 2).

```
confirm verdict          residue NONE   PARTIAL      FULL
WIPE_SURVIVED                     53         0         0
WIPE_ELIMINATED                    0         0         7
graded cells: 60   excluded: none
```

### The repair plugin changes residue: 7 of 7

Of the 30 stock subject cells, **seven leave the secret fully readable** on the
dead frame. All seven are the `memset` idiom; both vendors reach it, at different
levels:

| cell | stock | wipepin |
|---|---|---|
| clang-18 -O2 memset | `WIPE_ELIMINATED` / **FULL 32/32** | `WIPE_SURVIVED` / NONE |
| clang-18 -O3 memset | `WIPE_ELIMINATED` / **FULL** | `WIPE_SURVIVED` / NONE |
| clang-18 -Os memset | `WIPE_ELIMINATED` / **FULL** | `WIPE_SURVIVED` / NONE |
| gcc-13 -O1 memset | `WIPE_ELIMINATED` / **FULL** | `WIPE_SURVIVED` / NONE |
| gcc-13 -O2 memset | `WIPE_ELIMINATED` / **FULL** | `WIPE_SURVIVED` / NONE |
| gcc-13 -O3 memset | `WIPE_ELIMINATED` / **FULL** | `WIPE_SURVIVED` / NONE |
| gcc-13 -Os memset | `WIPE_ELIMINATED` / **FULL** | `WIPE_SURVIVED` / NONE |

**30 stock subject cells, 7 readable. The same 30 cells under WipePin, 0
readable.** Every cell the repair arm was asked about flipped, on both vendors.

This is the find→fix→confirm loop of `repair-loop/` asked in the other question.
There, "fixed" means the differential compile stops saying the wipe was removed.
Here it means an attached process cannot read the secret off the dead frame any
more. The two answers agree on all seven cells — which they did not have to, and
the point of measuring is that they did not have to. `clang-18` and `gcc-13` at
`-O0`, and both vendors' `volatile`-loop and `explicit_bzero` idioms at every
level, were never readable in either arm, so the repair changed nothing there and
is correctly reported as changing nothing.

### The plugin is per vendor, and asking otherwise is a configuration error

`--plugin` takes `libWipePin.so` (an LLVM pass plugin, `-fpass-plugin=`) and
`--plugin-gcc` takes `libWipePinGcc.so` (a GCC plugin, `-fplugin=`). Handing gcc
the LLVM binary produces

```
cc1: error: cannot load plugin .../libWipePin.so:
     undefined symbol: _ZN4llvm17PreservedAnalyses14AllAnalysesKeyE
```

on every cell. A single-`--plugin` run of the whole matrix therefore used to end
`graded cells: 45   excluded: 15 x compile-failed`, which is fifteen honest
records of a mistake that should have been one. The basenames are now checked
against the vendors **before anything is compiled** and the run exits 4 naming
what to pass instead. A vendor given no plugin at all is still `plugin-absent`
per cell — that is a statement about what was run, not an error — and the header
now says which plugin each vendor got, because "plugin-absent" alone could not
distinguish "no repair arm" from "repair arm on clang only".

### What is UNMEASURED, and why

- **~~`-O1`, `-O3`, `-Os`~~ — run 2026-09-12, see the full matrix above.** The
  hazard that kept them out is real and unchanged: `compile()` in
  `ablation-cell.mjs` returns `null` on its 90 s timeout and `verdictOf` maps that
  to `COMPILE_ERROR`, so a loaded machine manufactures rows saying the compiler
  failed when it did not. The full-matrix run was made with nothing else
  compiling, and its `excluded: none` is the evidence that no cell timed out.
- **~~The WipePin arm, entirely.~~ Run 2026-09-12 on both vendors, 7 of 7.** What
  remains unknown is whether the repair holds for idioms and shapes outside this
  lane's three fixtures, and what it costs.
- **~~No `data/` directory exists in this lane and no tracked data file was
  written.~~ Written 2026-09-12: `data/residue-rows-clang-18-gcc-13.json`, 82
  rows (60 subject cells and 22 control cells), from a re-run of the full matrix
  with `--write-data` on the same two vendors and both repair plugins.** It read
  the same cross-tab as the run above — 53/0/0, 0/0/7, `excluded: none`, all
  three controls held — and `test/data.test.mjs` now recomputes every number in
  this section from those rows, including the 7-of-7 flip, rather than leaving
  them as quotes from a log. What that test deliberately does **not** pin is
  named in its header: `longestRunBytes` (redrawn every run), the window and
  stop addresses (per-run, see *A measured fact about the recorded window
  bounds*), and every binary's sha256 (they move with the compiler and plugin
  builds, which is not drift in the measurement).
- **A second machine.** Everything above is one WSL kernel, one libc.
- **Real cryptographic code.** Every number here is about this lane's own
  fixtures.
- **`ymm`/`zmm` upper halves, the heap, other threads, the rest of the stack.**
  See the top of this file. These are unobserved in every cell that was run.

### A measured fact about the recorded window bounds

The observer calls `personality(ADDR_NO_RANDOMIZE)` in the child. On this kernel
it does **not** take effect: two runs of the same binary recorded `window.lo` of
`140734159020752` and `140729091150416`. Nothing in the measurement depends on it
— the window is taken relative to `rsp` and no grading rule reads an absolute
address — but the recorded bounds are per-run facts and are not comparable
between runs. The comment in the observer says so rather than claiming otherwise.

## Prior work

Simon, Chisnall and Anderson, *"What you get is what you C: Controlling side
effects in mainstream C compilers"*, EuroS&P 2018.
<https://www.cl.cam.ac.uk/~rja14/Papers/whatyouc.pdf>

This is the paper this lane is downstream of, and the honest statement of what it
already established is longer than the statement of what is new here.

- **Residue after erasure, on real crypto libraries, is already established.**
  Lines 813–814: *"we implemented a runtime taint-tracking engine tool (available
  at [42]) on top of Valgrind to follow tainted (i.e. secret) data"* — [42] is
  Secretgrind. **This lane must not claim that as a finding, and does not.**
- **The shape of what survives** (lines 821–825): `*printf`, `*scanf` and friends
  are *"prone to leaving residual data"*, *"recursive functions tend to leave
  residual data"*, and residue arises *"due to the ABI, calling conventions, and
  register spills"*. This is the reason this lane grades a run length with an
  8-byte floor instead of asking whether the whole secret is present.
- **Their threat model** (line 1226) is access *"to the virtual address space of P
  at a time Tattacker > Tuse"* — the same instant this lane's stop point picks.
- **The red zone** (line 1323): on x64 the kernel writes the signal frame *"128
  bytes below"* `rsp`. That is one of the reasons core dumps are useless here and
  an external observer is used instead.
- **Their ladder result** (line 544): as *"compiler version increases (Clang 3.0,
  3.3 and 3.9), more"* implementations become insecure. That is the precedent for
  a version-ladder measurement; this lane does not run one.
- **Their solution needs a modified compiler.** Line 1219: their instrumentation
  is *"in the compiler backend after other backend optimizations"*. **That is the
  difference.** This lane measures **stock** binaries and modifies no compiler.

### The delta, stated narrowly

What is *not* in that paper, and is what this lane adds:

1. An **external native-process observer on an unmodified binary** at a **defined
   stop** — the return of the function owning the buffer, chosen because "after
   the wipe" does not exist above `-O0`.
2. **Per-cell coupling to a differential-compile verdict** derived by the find
   step's own code from the very listing that was assembled and run, with both
   digests recorded. The artefact question and the memory question answered on one
   build.
3. **Co-resident controls that qualify the residue reader** — one in the subject's
   own frame, plus three at run level, with the explicit demonstration above that
   only one of the three catches a mis-placed stop.
4. **Stage attribution** — the wipe's disappearance is attributed to `compile`
   here, because the listing judged is the listing assembled; link cannot be the
   explanation.

None of that makes residue-after-erasure a new phenomenon. It makes it something
a checker can be held to on a stock toolchain.

## Files

```
run-residue-tracer.mjs          the runner. Compiles, links, observes, grades, reports.
lib/scan.mjs                    longest-run search, the grading floor, needle sanity. Pure.
lib/grade.mjs                   what a reading means and when it means nothing. Pure.
lib/frame.mjs                   the subject frame, parsed out of objdump output. Pure.
lib/manifest.mjs                the matrix, the row, and the two record rules. Pure.
lib/observation.mjs             rows -> an observation.schema.json record, through
                                compiler/schema/emit-observation.mjs. Pure.
observer/residue-observer.c     the PTRACE observer. gcc-13, -Wall -Wextra clean.
tools/make-residue-fixtures.sh  writes the fixtures into the lab.
test/*.test.mjs                 95 cases. No compiler required.
```

The five `lib/` modules are pure and unit-tested without a compiler. The tests
were checked by mutation rather than by being observed to pass: breaking the
stop-mismatch guard, the control grader, the co-resident control check, the
grading floor, the frame bound and the frame parser's loop check each turns at
least one named test red. Two of those are worth naming, because they are the
mutants that produce plausible numbers rather than crashes: dropping the frame
gate turns a real shallow-window record into `OK` / `controlHeld: true` / `NONE`,
and reading only a prologue-shaped run of instructions counts gcc-13 `-O2`'s three
interleaved pushes as zero.

`test/frame.test.mjs` carries `objdump -d` output verbatim for seven real builds
(clang-18 and gcc-13, `-O0` and `-O2`, plus an over-aligned frame, a 128 KiB frame
and a VLA) rather than hand-written prologues, because the shapes that matter are
the ones compilers actually emit. `test/observer-record.test.mjs` reads the C
source as text and holds two constants duplicated on the JavaScript side equal to
it: the `unobserved` list and `WINDOW_MAX`.

The observer also takes `--regions-log F --regions-out F` (both or neither). They
were added for `../generalized-wipe/noninterference` after its stage 4: at the
same stop, it reads the bytes of each object the subject's stubs logged and
writes them as JSON. This lane never passes them, so nothing here changes, and
`heap` stays in the `unobserved` list because the rest of the heap is still not
read. That lane's README (*Post-hoc / deviations*) has the validation.

The record also has `exec.rsp`, added for the same lane: the stack pointer at the
exec stop, where `argc` lies (`null` if the registers could not be read there).
Above it there is only the kernel's exec image. Because `ADDR_NO_RANDOMIZE` does
not take effect (above), the argv/env strings in that image sit at a different
distance from it in every run. That lane cuts its early-stop window at this
address. This lane does not read the field, so nothing here changes.

## Running it

```sh
# the instrument, on its own — what a first run on a new box wants
node compiler/eval/residue-tracer/run-residue-tracer.mjs \
     --out "$HOME/vg-lab/residue-tracer" --cc clang-18 --controls-only

# a small measurement
node compiler/eval/residue-tracer/run-residue-tracer.mjs \
     --out "$HOME/vg-lab/residue-tracer" --cc clang-18 --opt -O0,-O2

node --test compiler/eval/residue-tracer/test/*.test.mjs
```

`objdump` must be on `PATH`: without it nothing bounds the subject's frame, and
the runner exits 5 rather than producing a matrix of cells it cannot qualify.
`--no-auto-window` keeps the window at exactly `--below` instead of growing it to
the frame; a cell whose frame is deeper than that then reports the `--below` it
needed and the run is `INVALID_RUN` if the cell was a control.

Exit codes: `0` measured; `1` `INVALID_RUN` — a control did not hold and nothing
was written to `data/`; `5` the lane could not be set up.

Do not run this concurrently with another compile-heavy lane. See the runner's
header.

## Observation records — the consumer for `compiler/schema/emit-observation.mjs`

`compiler/schema/emit-observation.mjs` is the reference writer for
`observation.schema.json`. Until this lane imported it, nothing outside
`compiler/schema/` ever had: its only references were its own test file and a
glob in `scripts/check-doc-drift.mjs`. Its header says a fake consumer somewhere
else would be worse than the hole, and `compiler/schema/properties.json` says of
`checkpointOwners.process` that **nothing in this repository has ever emitted an
observation at this checkpoint**. This is the half of that which can be closed:
the one lane that observes a running process writes what it observed through the
reference writer.

```sh
# A pin is a claim about the bytes on THIS machine and is not tracked; make one.
node compiler/driver/tools/make-pin.mjs --out "$HOME/vg-lab/toolchain.pin"

node compiler/eval/residue-tracer/run-residue-tracer.mjs \
     --out "$HOME/vg-lab/residue-tracer" --cc clang-18 --opt -O0,-O2 \
     --toolchain-pin "$HOME/vg-lab/toolchain.pin" --emit-observation
```

The rows are unaffected, and they are written **first**: `--write-data` runs
before this step, because expressing a measurement is not measuring it and a run
that measured the whole matrix cleanly must not throw the rows away because the
schema had no words for them. Every `die(5)` below used to sit before the rows
were written.

`--emit-observation` is an **extra** output: one
`observations/<cell>.observation.json` per subject cell, plus
`observations/refusals.json` and `observations/failures.json`, under `--out` and
never inside the repository — the runner computes the repository root from its
own location and exits `5` rather than write a record into the tree.

A record declares four observation points, all at checkpoint `process`, stage
`run`: the cell itself, and the three run-level controls that qualify the
instrument for it. Its property is the catalogue's
`unobservable.secret-buffer-residue`; the history entry's state is the residency
reading (`NONE` → `ABSENT`, `PARTIAL`/`FULL` → `PRESENT`, anything not graded
`OK` → `NOT_OBSERVED`); its control is the find step's own `vgctl_control`, which
is a genuine call-site oracle on the very listing that was assembled and run.

**A control qualifies a cell only at the cell's own optimisation level.**
`findControlRow` used to end `?? list[0] ?? null`, which handed back any control
of that name run on that vendor — so a `-O2` cell could be qualified by the
`-O0` instrument check and the point reported `reached: true`. The fallback is
gone: `control-o0-wiped` qualifies at `-O0` (the level it is pinned to, which is
the whole reason it catches a stop point placed before the wipe) and the other
two at the level the cell was compiled at. A control taken anywhere else leaves
the point **unreached**, naming the level it wanted and the levels it found, and
that line goes into `verdict.unobserved` like any other missed point.

**The three layers are answered from the row, not asserted.** `layers.compile`
is observed when the cell has both an assembly and an object digest,
`layers.link` when it has the linked executable's digest, `layers.artifact` when
`objdump` parsed the subject frame and the binary was hashed again after the run.
A cell that stopped earlier says so with an `unobservedReason` carrying its own
grading reason. All 82 tracked rows measured, so every tracked record observes
all three — which is exactly why the other case had to be constructed in
`test/observation.test.mjs` rather than found.

### Where `toolchain.digest` comes from

`observation.schema.json` requires one, and this lane used to compute it:
`sha256(JSON.stringify({cc, version, observer}))`. The arithmetic was fine and
the number was worthless — it equalled no other digest in this tree for the same
toolchain and could not be recomputed by a reader holding the compiler, while
looking exactly like the driver's. `emit-observation.mjs` refuses to invent one
in its own driver adapter (*"this adapter will not invent a digest for it"*), so
this lane does not either.

There is one derivation in this tree, in `compiler/driver/lib/run.mjs`:

```js
record.toolchain.digest = evidenceDigest(pinnedSet(pin, pinVerification));
```

`lib/toolchain-digest.mjs` calls the same two functions over the pin given by
`--toolchain-pin`, which is therefore **required** by `--emit-observation`: no
pin, no records, exit `5`. No pin is tracked — one is a claim about the bytes
on one machine, which is what pinning means — so
`compiler/driver/tools/make-pin.mjs` generates it on the box that is about to
measure. A pin that does not match this machine, or that this
machine could only half check, is a refusal with the failing entry named rather
than a digest with a caveat. `test/toolchain-digest.test.mjs` rebuilds the
canonical bytes by hand from the interfaces.md §5 rules instead of calling the
canonicaliser, because two sides sharing an implementation agree by construction.

### The gate, measured in both directions before anything is written

`emit-observation` refuses `VERIFIED_CLEAN` when anything at all was unobserved.
A consumer that only ever succeeded would not have tested that — and neither
would one that only ever failed, since an emitter that refused everything looks
identical from one side. So `--emit-observation` asks the same question twice on
the run's own rows, with one run-level control cell as the only variable, and
exits `5` if either answer is wrong:

| | claim | result |
|---|---|---|
| positive | every control cell present, `VERIFIED_CLEAN` | a record is produced |
| negative | one control cell **deleted**, same claim | `clean-over-unobserved: VERIFIED_CLEAN is not available: observation point \`control.o0-wiped\` was not reached` — **no record** |

Neither of those two drafts is written to disk: the positive one has its
`verdict.unobserved` emptied so that the control cell is the only variable, and a
record with an empty `unobserved` list would overstate what this lane saw. The
production path never empties it and never claims clean.

### The record verdict is never `VERIFIED_CLEAN`; the property verdict always is

The schema says of `verdict.unobserved`: *"Everything this run could not observe,
by name. A non-empty list here forbids VERIFIED_CLEAN."* This lane names seven
such things in every row — the heap, other threads, both sides of the window,
kernel-saved state, the `ymm`/`zmm` upper halves — plus the strings half of the
catalogue oracle it does not touch. They all go in the list. So the honest
verdict on the best possible cell is `VERIFICATION_INCOMPLETE`, which is "a
`NONE` reading is residency, not secrecy" enforced by the emitter instead of
repeated in prose.

The word appears in two places, and only one of them is this lane's to move. The
emitter derives `properties[0].verdict` `VERIFIED_CLEAN` for a cell whose history
ends `ABSENT`, because that derivation reads the property's own evidence — its
history, its control, findings naming it — and never the supplied
`verdict.unobserved`. A reader who looks only at the property verdict sees clean
under an incomplete record.

Asked which of the two is wrong, the schema answers: `verdict.unobserved` exists
at the record level and nowhere else (`propertyObservation` has no such field),
`q.verdict = verdict` overwrites whatever a draft puts there, and the record
verdict is then gated **on** the property verdicts — a property that is not clean
is itself a `cleanBlocker`. So property-clean is a necessary-and-not-sufficient
condition for record-clean, and a clean property under an incomplete record is
that design rather than a leak. The only way this lane could move the property
verdict would be to misstate its own history.

What changed is the test, which was named *"no record from this lane is
VERIFIED_CLEAN"* and checked one of the two levels. It now asserts both — record
`VERIFICATION_INCOMPLETE`, property `VERIFIED_CLEAN`, and the property `note`
naming which half of the oracle was answered — so that a change in either
derivation is a red test rather than a quiet agreement.

### Three cells the schema has no honest shape for, and what happens instead

Each is a **refusal with a code**, never a record with a field bent to fit. On
the tracked 82-row matrix that is 27 records and 33 refusals.

| code | what is missing | cells |
|---|---|---|
| `toolchain-vendor-not-expressible` | the `toolchain` block requires the key `clang` and sets `additionalProperties: false`, so a gcc build can only be named by filing its version string under a field called `clang` | every gcc subject cell — 30 of 60 |
| `residue-present-has-no-finding-location` | a cell that left the secret readable is a measured failure, and saying so needs a `findings[]` entry whose `where.kind` has no word for a running process | 3 |
| `control-effect-not-a-call-site` | `effectCount.oracle` is a `const` of `"call-site"`, and a control that survived as an inline `rep stos` has zero call sites — which is how the emitter spells a control that died | 0 here, only because all 8 such rows are gcc and the vendor refusal fires first |

**The second one biases which cells become records: the interesting ones do
not.** That is why the refusals are counted, printed, and written to
`observations/refusals.json` rather than logged and forgotten, and why the runner
exits `5` if every cell was refused — a consumer that emitted nothing has not
consumed anything.

### A refusal is not a failure, and they no longer share a bucket or an exit

The three codes above are decided before the run and expected during it. Anything
else that stops a cell becoming a record — the emitter rejecting a draft this
lane built, run facts that cannot identify the toolchain, a row with no span
count because it never compiled — is the apparatus not working. Both used to land
in `refusals` and the runner exited `0` as long as one cell emitted, so an
emitter that rejected fifty-nine of sixty drafts printed a tidy count and passed.

| | where it goes | exit |
|---|---|---|
| one of the three named vocabulary holes | `observations/refusals.json` | unchanged |
| the emitter rejected a draft this lane built | `observations/failures.json` | `5`, however many records were written |
| the run facts could not name the toolchain | `observations/failures.json` | `5` |
| the cell has no span count — it never compiled, or the repair plugin was absent, so there is no call-site count to record | `observations/failures.json` | `5` |
| no records at all | — | `5` |

The third row is a judgement worth stating: a cell with no reading is not a
schema hole and not an emitter bug, it is the apparatus not having measured, and
a run carrying one is already a partial matrix that `--write-data` refuses. It
exits `5` rather than printing a refusal count and passing.

`observationOutcome` in `lib/observation.mjs` is that rule as a pure function, so
the exit code is a unit test rather than something that only happens on a box
with two compilers on it.

### The vendor half of the toolchain block

Measured, not inferred — see `test/observation.test.mjs`, *"MEASURED:
emit-observation can name only one vendor"*, which re-runs it rather than quoting
a result:

- a draft carrying `toolchain.gcc` instead of `toolchain.clang` is **refused**:
  `no-toolchain: toolchain.clang must be a string, got undefined`;
- a draft carrying `toolchain.vendor` or `toolchain.cc` **beside** `clang` is
  **accepted, and the extra keys are dropped without a word** —
  `buildToolchainBlock` returns a three-key literal and never fails on a key it
  does not recognise, so a draft that tried to say "this was gcc" produces a
  record that says nothing of the sort at `rc=0`;
- `toolchain.clang: ""` is accepted too.

So the gcc half of this lane cannot be expressed. `packages[]` can name `gcc-13`
honestly, but the required `clang` field sits beside it either empty or holding a
gcc version string, and both readings are wrong. The lane refuses. The vocabulary
need belongs in `compiler/schema/properties.json` →
`interfaceExtensionsRequested`, which this directory does not edit while
implementing against it; the request is written out below.

## Failure modes this lane has

Named here rather than discovered later.

1. **The window covers the subject's own frame and nothing beyond it.** The
   `--below` figure is a floor: each cell's window is grown to cover the frame
   depth `objdump -d` reports for `handle_request` in that cell's own binary, plus
   a 136-byte margin (8 for the return word the `ret` popped, 128 for the red
   zone). A window that still does not reach it — because `--no-auto-window` was
   passed, or because the frame needs more than the observer's 1 MiB ceiling — is
   `BROKEN_MEASUREMENT` carrying the size it needed, and a frame that could not be
   parsed at all (a VLA, an `alloca`, or gcc's stack-clash probe emitted as a
   *loop* — measured here: unrolled at an 8 KiB frame, a loop at 128 KiB) is
   `BROKEN_MEASUREMENT` too. What is still outside the guarantee: residue left
   **below** the subject's frame by functions it called, and anything the process
   copied elsewhere. Both are unobserved, not absent.

   *This paragraph used to say something weaker and wrong.* It said the
   co-resident control catches a too-shallow window "only if `keep[]` is also
   outside the window — which it would be". It would not be, and that was
   measured, not argued: declare the buffers `keep[32]; pad[8192]; secret[32];`
   and clang-18 `-O0` puts the control near the top of the frame and the secret
   8 KiB deeper. At `--below 4096` the observer reads **control 32/32 and subject
   1 byte**; over the same binary at `--below 16384` it reads **subject 32/32**.
   The old grader called that `OK` / `controlHeld: true` / `NONE` — a silent false
   clean in the `(WIPE_SURVIVED, NONE)` square, which is the worst direction this
   lane can be wrong in. The frame bound above is what replaced the argument.
2. **One process, one instant.** Nothing here says what happens later, or in
   another thread, or on a machine with different libc internals.
3. **`-no-pie` is a requirement, not an observation.** A subject that must be
   position-independent cannot be measured by this observer at all.
4. **The idioms are three.** A wipe expressed as a memory barrier, as inline asm,
   or through a `volatile` function pointer is not in the fixture set even though
   `wipeSpans` knows those shapes.
5. **The confirm verdict is scoped to `handle_request`.** A cell where the
   compiler moved the wipe into a caller would be `WIPE_ELIMINATED` here and not
   eliminated in the program. No fixture exercises that.

---

# Edits requested in files this lane does not own

Nothing below had been applied when this section was written on 2026-09-12. Each
is a file another lane owns, or `compiler/schema/`, whose own rule is that nobody
edits it while implementing against it.

**Most of it has since been granted**, and the requests are kept as written
rather than deleted or rewritten in the past tense, because what was asked for
and what was granted are two different facts and only the second one is readable
from the schema. Recounted against `compiler/schema/properties.json` and
`compiler/schema/observation.schema.json` on 2026-09-14:

| § | State on 2026-09-14 |
|---|---|
| 1 | Applied. The entry reads `"status": "partial"`. |
| 2 | Applied. `readMeFirst` carries the proposed distribution sentence word for word. |
| 3 | Applied, in different words: the `must-remain-unobservable` coverage line no longer begins `none`. |
| 4 | Applied and then corrected again on the same day — the `linked` owner line now records both corrections and withdraws the first. |
| 5 | Applied in substance, not in the form asked for: the extractor is registered as `linked.secret-residue` with `"checkpoints": ["process"]`, not as `process.stack-residue` with an empty array. Granting §6 is what made that possible. |
| 6 | **Granted** by user adjudication on 2026-09-12: `process` is in the checkpoint enum. |
| 7 | Asked for nothing to be registered, and nothing was. |

So every "currently reads" and "the current counts are" below is a quotation of
2026-09-12 and not a statement about today.

**`properties.json` is not read by one test only.** An earlier draft of this file
said the coverage line in §3 was the only edit below with a test coupling. That
was wrong. Two checks bear on the edits below, and the second is the one that is
easy to miss:

| Check | What it checks | Which edit below it touches |
|---|---|---|
| `compiler/driver/test/properties.test.mjs` | `kindCoverage` for `must-remain-unobservable` reading `"none"`, and the verdicts that follow from it | §3 (the coverage line, and the test that reads it) |
| `scripts/check-doc-drift.mjs` check `[3]` | every `extractors[].path` **exists on disk** | §5 (the new `process.stack-residue` entry) |

The second is easy to miss because it is an `npm` script rather than a CI gate,
and because it passes in the tree this lane was written in — the directory is
there, untracked. Measured rather than assumed: in a shadow root holding only
tracked files, adding the §5 entry takes check `[3]` from 6 drifts to 7, the new
one being ``EXTRACTOR_PATH_MISSING | extractor `process.stack-residue` の path
`compiler/eval/residue-tracer` が存在しない``; against the real tree (`--root .`)
check `[3]` reports 0 drifts. **So §5 must not land before this directory is
committed.**

Other code reads this catalogue without being touched by anything below —
`compiler/driver/lib/properties.mjs` loads it at run time,
`compiler/eval/repair-loop/test/pin-families.test.mjs` asserts every pin-family
row names a property id this file defines, and
`compiler/eval/calibration/claims/degradation-claims.json` copies three
extractors' `degradationRisk` sentences verbatim (its own `doesNotCover` says the
per-property arrays, which is where §1's risks live, are outside it). Whoever
applies these edits should grep again rather than trust this list: it is the
result of one grep on 2026-09-12, not a guarantee.

## 1. `compiler/schema/properties.json` — the entry (required)

The catalogue's `unobservable.secret-buffer-residue` currently reads
`"status": "unimplemented"`. It should become **`"partial"`, not
`"implemented"`**, because its own oracle is `"strings, then residency"` and this
lane measures **only residency**, and only inside a window. Replace the entry at
line 895 onwards with:

```json
    {
      "id": "unobservable.secret-buffer-residue",
      "kind": "must-remain-unobservable",
      "title": "A secret does not survive in the artefact or in memory after use",
      "extractor": "process.stack-residue",
      "status": "partial",
      "statusDetail": "Half of this entry is measured and half is not, and the halves are the two clauses of the oracle below. RESIDENCY is measured: compiler/eval/residue-tracer reads the stack window [rsp-4096, rsp+64), the general-purpose registers and xmm0-15 of a live process at the return of the function that owned the buffer, on a binary it does not modify, and grades the longest contiguous run of a per-run random tracer. STRINGS are not measured here at all -- that half is the artefact scan, and it is the one _notAnExtractor.artifactByteScan says has no fixture carrying a control string without the forbidden one. The measured half is also narrower than the word 'memory': the heap, other threads, the stack outside the window, kernel-saved state and the upper halves of ymm/zmm are unobserved in every cell, so a NONE reading is residency at one instant and never secrecy. The observation point is a running process, which is NOT one of the seven checkpoints, so no observeAt row below can name it; that vocabulary gap is why both rows stay unimplemented while the entry is partial. Measured 2026-09-12 on clang-18 and gcc-13 at -O0 and -O2 only; -O1, -O3 and -Os are in the matrix and were not run.",
      "relatedTo": [
        "survive.secure-wipe"
      ],
      "observeAt": [
        {
          "checkpoint": "object",
          "extractor": null,
          "status": "unimplemented",
          "component": null
        },
        {
          "checkpoint": "linked",
          "extractor": null,
          "status": "unimplemented",
          "component": null
        }
      ],
      "oracle": {
        "counts": "strings, then residency",
        "detail": "Would look for the secret's bytes in the artefact, and separately for a wipe that reaches the storage at run time. A LOST on survive.secure-wipe is a sufficient reason to consider this property unmet; a PRESENT there is not sufficient to consider it met. The second half now has an implementation and the first does not. Measured 2026-09-12: clang-18 and gcc-13 at -O2 both report WIPE_ELIMINATED on a memset wipe and all 32 tracer bytes are readable on the dead frame, while the same source at -O0 and the volatile-loop and explicit_bzero idioms at -O2 report WIPE_SURVIVED with no run of 8 bytes or more anywhere in the window. That pair is what 'a PRESENT there is not sufficient' was written about, now with a number beside it.",
        "unitOfCount": "the object, then the linked image, then one process at one instruction",
        "requiresControl": true,
        "controlRule": "A byte sequence expected to be present, so an extractor that has stopped finding anything is visible. For the residency half the control is co-resident IN THE FRAME: the subject holds a second random tracer it never wipes, and a cell whose control tracer is not fully readable is BROKEN_MEASUREMENT rather than a clean wipe. That control is necessary and not sufficient -- it proves the window reached the CONTROL -- so each cell also carries an external bound: the subject function's frame depth read from its own binary with objdump, which the window must cover or the cell is BROKEN_MEASUREMENT. Three further controls qualify the run -- an unwiped subject that must read the whole tracer, a decoy tracer the observer must not find, and a memset at -O0 that must read nothing. Only the third catches a stop point placed before the wipe, measured 2026-09-12."
      },
      "degradationRisk": [
        "The window is [rsp-below, rsp+64) at one instruction, where below is 4096 by default and is grown per cell to cover the subject function's frame depth read from its own binary with objdump, plus a 136-byte margin. A window that still does not reach the frame, and a frame that cannot be parsed (a VLA, an alloca, or gcc's stack-clash probe emitted as a loop -- measured: unrolled at an 8 KiB frame, a loop at 128 KiB), are each BROKEN_MEASUREMENT carrying the size or the instruction that defeated them, never a residue reading. What is still not seen: residue left below the subject's frame by functions it called, and bytes the process copied to the heap or to another thread. Those err towards a clean reading, which is the dangerous direction, and are part of why this entry is partial rather than implemented. Until 2026-09-12 the window was fixed at 4096 and a subject buffer deeper than that read as NONE with the co-resident control still held -- a silent false clean, measured and then closed by the frame bound.",
        "PTRACE_GETFPREGS returns the legacy FXSAVE area, so only xmm0-15 are read. A tracer fragment in the upper half of a ymm or zmm register is unobserved rather than absent.",
        "The stop point is the return of the function that owns the buffer. A secret that outlives that function by design -- one in a caller's frame, or a static -- is out of scope rather than clean, and there is no fixture for it.",
        "The grading floor is an 8-byte contiguous run of a 32-byte uniform random tracer; a chance run that long has probability below 2^-47 over the window, but a SHORTER fragment of a real key reads NONE. Simon, Chisnall and Anderson found most field residue to be around 64 bits, which is exactly at the floor.",
        "The subject is linked -no-pie so that .symtab addresses are runtime addresses; the observer asserts a zero load bias from /proc/<pid>/maps rather than trusting the flag. A subject that must be position-independent cannot be measured at all.",
        "Nothing has been run against a real cryptographic library. The numbers describe the lane's own fixture shapes."
      ],
      "evidence": null
    }
```

## 2. `compiler/schema/properties.json` — `readMeFirst`, line 6 (coupled)

Two clauses in that sentence become false: `partial` is no longer used by exactly
one entry, and the distribution changes. Recounted from the file rather than
remembered — the counts **as this request was written, on 2026-09-12** were
`implemented 7, unimplemented 14, candidate 2, partial 1` over 24 entries, and
`notappear.forbidden-external-call` was then the only `partial`. Replace the two
sentences beginning `'partial' means` with:

> `'partial' means an extractor measures part of what the title claims and the entry's statusDetail says which part -- it is used by two entries (notappear.forbidden-external-call, unobservable.secret-buffer-residue), and it went unlisted in this paragraph for months because a reader checking the vocabulary against the catalogue would have to count all 24 entries to notice. Current distribution, recomputed rather than remembered: implemented 7, unimplemented 13, candidate 2, partial 2.`

**Granted, and now checked rather than trusted.** `readMeFirst` carries that
replacement today, and the distribution it states — `implemented 7,
unimplemented 13, candidate 2, partial 2` over 24 entries — is no longer only
asserted: `compiler/driver/test/properties.test.mjs` parses those four numbers
back out of the prose and recounts them from `properties[]`, so a status that
moves without the sentence moving is a red suite instead of a paragraph that
quietly stopped being true. The check was added on 2026-09-14, after the same
paragraph had already gone stale once inside the catalogue itself — it "said
three until 2026-08-18 while the file below already used the fourth" — and once
here, where these very counts sat one revision behind while reading as current.

## 3. `compiler/schema/properties.json` — `kindCoverage.must-remain-unobservable`, line 124 (coupled)

Replace:

> `"must-remain-unobservable": "none -- no extractor, no checkpoint, no measurement"`

with:

> `"must-remain-unobservable": "partial -- one extractor, at a point the checkpoint vocabulary has no word for. compiler/eval/residue-tracer reads the stack window, the GPRs and xmm0-15 of a live process at the return of the function that owned the buffer, on an unmodified binary, with a control tracer co-resident in the same frame; measured 2026-09-12 on clang-18 and gcc-13 at -O0 and -O2. It answers the RESIDENCY half of unobservable.secret-buffer-residue and no part of the strings half, and it observes at run time, which is not one of the seven checkpoints -- so no observeAt row in this file names it. The other three entries in this kind remain unimplemented"`

### This edit breaks a test in a file I do not own — measured, not predicted

`compiler/driver/lib/properties.mjs:125` decides `kindHasAnyImplementation` by
testing whether the `kindCoverage` line **starts with the word `none`**. Changing
the line flips it. I loaded the patched catalogue through the real
`loadCatalogue`/`checkProperties` and measured:

```
BEFORE kindHasAnyImplementation(must-remain-unobservable) = false
BEFORE verdict for unobservable.secret-literal = kind-unimplemented finding VG-CFG-018
AFTER  kindHasAnyImplementation(must-remain-unobservable) = true
AFTER  verdict for unobservable.secret-literal = property-unimplemented finding VG-CFG-018
```

`compiler/driver/test/properties.test.mjs` is green today (29 pass) and has, at
lines 145–151:

```js
test('a kind whose coverage line is "none" has no implementation whatever an entry claims', () => {
  assert.equal(kindHasAnyImplementation(CATALOGUE, 'must-remain-unobservable'), false);
  assert.equal(kindHasAnyImplementation(CATALOGUE, 'must-survive'), true);
  const r = checkProperties([{ id: 'unobservable.secret-literal', kind: 'must-remain-unobservable' }], CATALOGUE);
  assert.equal(r.entries[0].verdict, 'kind-unimplemented');
  assert.equal(r.findings[0].id, 'VG-CFG-018');
});
```

Lines 146 and 149 go red. The test is asserting a real behaviour and should keep
doing so, on a kind that still reads `none`. Suggested replacement, which keeps
the behaviour under test and moves the example to a kind that has not changed:

```js
test('a kind whose coverage line is "none" has no implementation whatever an entry claims', () => {
  // must-remain-unobservable stopped reading "none" on 2026-09-12, when
  // compiler/eval/residue-tracer measured the residency half of
  // unobservable.secret-buffer-residue. There is no kind left whose line reads
  // "none", so the "none" branch is exercised against a constructed catalogue
  // rather than against a kind that happens to be unimplemented this month --
  // which is the more honest test anyway: it does not go quiet when coverage
  // grows.
  const noneKind = { ...CATALOGUE, kindCoverage: { ...CATALOGUE.kindCoverage, 'must-remain-unobservable': 'none -- no extractor, no checkpoint, no measurement' } };
  assert.equal(kindHasAnyImplementation(noneKind, 'must-remain-unobservable'), false);
  assert.equal(kindHasAnyImplementation(CATALOGUE, 'must-survive'), true);
  const r = checkProperties([{ id: 'unobservable.secret-literal', kind: 'must-remain-unobservable' }], noneKind);
  assert.equal(r.entries[0].verdict, 'kind-unimplemented');
  assert.equal(r.findings[0].id, 'VG-CFG-018');
  // And with the real catalogue the same property is now refused one step
  // later, by its own status rather than by its kind. Still not usable.
  const live = checkProperties([{ id: 'unobservable.secret-literal', kind: 'must-remain-unobservable' }], CATALOGUE);
  assert.equal(live.entries[0].verdict, 'property-unimplemented');
  assert.equal(live.findings[0].id, 'VG-CFG-018');
});
```

I did not write this into the file. `CATALOGUE` there is the object
`loadCatalogue()` returns, so the spread above needs whatever shape that object
has at the top of the test file — the main agent should check that line before
applying.

## 4. `compiler/schema/properties.json` — `checkpointOwners.linked`, line 115 (coupled)

Replace:

> `"linked": "compiler/elf-verifier, same scope and same limit as object."`

with:

> `"linked": "compiler/elf-verifier, same scope and same limit as object. Corrected 2026-09-12: the sentence in `object` that says a secret-residue extractor 'does not exist' is no longer true -- compiler/eval/residue-tracer is one -- but it does not observe HERE. It reads a running process, which the seven checkpoints have no word for, so this checkpoint is still not the place that answers must-remain-unobservable and the linked image is still unread for secret bytes."`

### And the sentence directly above it, `checkpointOwners.object` (line 114)

The task named three coupled sentences; this is a fourth, and leaving it is the
kind of half-correction this file keeps a record of elsewhere. It currently ends:

> `... which need a forbidden-string and secret-residue extractor that does not exist.`

That clause is now false in half. Suggested:

> `... which need a forbidden-string extractor that does not exist and a secret-residue extractor that now does, but not at this checkpoint: compiler/eval/residue-tracer reads a live process, not an object file.`

## 5. `compiler/schema/properties.json` — a new `extractors` entry (coupled)

`readMeFirst` says `'unimplemented' means there is no extractor at all`, so an
entry that says `partial` with `"extractor": null` contradicts the preamble. Add
to the `extractors` object:

```json
    "process.stack-residue": {
      "component": "ResidueTracer",
      "path": "compiler/eval/residue-tracer",
      "checkpoints": [],
      "counts": "The longest contiguous run of a per-run random 32-byte tracer found in the stack window [rsp-below, rsp+64) -- below being 4096 by default and grown per cell to cover the subject frame read from the binary with objdump -- in each general-purpose register and in each of xmm0-15, read out of a live process by an external PTRACE observer at the return of the function that owned the buffer. Bytes, not symbol names: nothing here reads an assembly listing or a tool's prose.",
      "whyCheckpointsIsEmpty": "The observation point is a running process. The seven checkpoints of observation.schema.json run from invocation to artifact and stop there, so there is no legal word for this point and none is invented. The lane writes plain rows rather than an observation record for exactly that reason, and the request for the word is in its README.",
      "discriminates": "Residency from the absence of a reading. A stop that is not the return of the subject function, a .text section that did not come back byte-identical after the breakpoints were removed, a short window read, a non-zero load bias, a co-resident control tracer that was not fully readable, a window shallower than the subject function's own frame, a frame that could not be parsed out of the binary at all, and a disagreement between the C search and the JavaScript re-count are each NOT_OBSERVED with a reason, never a clean wipe.",
      "degradationRisk": [
        "Every risk in unobservable.secret-buffer-residue's own list applies to this extractor and is recorded there rather than duplicated here.",
        "The grading floor is 8 bytes. Below it the reading is NONE, and the prior work says field residue is often about that long."
      ]
    }
```

`"checkpoints": []` is unusual and may not be what the catalogue wants. If an
empty array is unacceptable, the entry cannot be added until the vocabulary
request below is settled, and then `status` should stay `unimplemented` with the
`statusDetail` explaining why — which is worse but true.

**Order of operations.** `scripts/check-doc-drift.mjs` check `[3]` verifies that
`extractors[].path` exists on disk, so this entry names a path that has to be
present in any checkout the script is run against. Commit this directory first,
or the edit manufactures a drift finding in a tree where the lane is absent.

## 6. A vocabulary request — `compiler/schema/interfaces.md` / `observation.schema.json`

`observation.schema.json`'s `definitions.checkpoint` fixed the checkpoint enum at
`["invocation","ast","pre-opt-ir","after-pass","object","linked","artifact"]`,
and `observation-schema.test.mjs` holds it identical to `policy.schema.json`.
There is no word for **an observation taken from a running process**, and this
lane needs one. It invented nothing: it emits plain rows like every other
`compiler/eval/` lane and writes no observation record at all, which is why the
gap costs nothing today and will cost something the moment this measurement wants
to be evidence.

Requested: a checkpoint named `process` (or `runtime`), added to both schemas in
the same change, positioned after `artifact`, with a description making clear
that it is the only checkpoint that is not a point in a compilation — it is a
point in an execution of the compilation's output, and a record at it therefore
names an instruction address rather than a pass.

I have not edited either file. `interfaces.md` line 5 says nobody edits it while
implementing against it.

### GRANTED 2026-09-12 — and what the grant did not cover

`process` and the matching stage word `run` are in `observation.schema.json` and
`policy.schema.json`, and `emit-observation.mjs` carries the copies. The two
paragraphs above are kept as the question, because a granted extension whose
question has been deleted is an answer nobody can check.

**The sentence "writes no observation record at all" stopped being true on
2026-09-14.** `--emit-observation` writes one, through the reference writer, at
checkpoint `process`; see *Observation records* above. Default behaviour is
unchanged — without the flag the lane writes rows and nothing else.

Three things the grant did not cover, all of them found by writing the consumer
and all of them refusals rather than bent fields. Each is a request for
`compiler/schema/properties.json` → `interfaceExtensionsRequested`, which this
directory does not edit while implementing against it:

1. **A toolchain block that can name a vendor.** `toolchain` requires `clang` and
   sets `additionalProperties: false`. A gcc-side record is impossible to write
   honestly, and a `vendor`/`cc` key beside `clang` is dropped in silence at
   `rc=0`. Requested: either a `vendor` field beside `clang`, or replacing the
   vendor-named key with a `compiler: {name, version}` pair. This is the largest
   of the three: it removes half of this lane's matrix from the record layer.
   (`where.kind` for a running process is already OPEN in that file and is the
   second of the three; the third is below.)
2. **An `effectCount.oracle` word for a reading that is not a count of calls.**
   The `const` is deliberate and the reason it gives is sound for IR effects. It
   has no word for "the longest contiguous run of a 32-byte needle in a memory
   window", nor for a control that legitimately survived as an inline zero store
   rather than as a call — and `callSites: 0` already means "the control died".
3. **A `defaultReason` that reads a supplied `verdict.unobserved`.** Not a
   vocabulary request but a defect in `emit-observation.mjs`: `defaultReason`
   builds its `VERIFICATION_INCOMPLETE` sentence out of `unobservedBlockers`
   alone. A record with every point reached, incomplete only because the caller
   named things it never observed, came out reading *"the run did not finish
   looking: a checkpoint was not reached"* — naming a failure that did not
   happen. This lane supplies its own `verdict.reason` to avoid it, which is a
   workaround and not a fix.

## 7. Evidence finding ids — reserved, not registered

`VG-ART-064` to `VG-ART-068` are the ledger findings of `../../evidence/README.md`
(they were free when this section was written). This lane **emits no evidence record
today** — an `observation-v0` record is not an `evidence-v1` record, and
`compiler/evidence/checkpoint-map.mjs` maps `process` to `record: null,
fidelity: refused`, so the observation records `--emit-observation` writes cannot
become evidence records or ledger entries. That gap is already OPEN in
`compiler/schema/properties.json` →
`interfaceExtensionsRequested.checkpoints.recordVocabulary` and is deliberately
not taken here. So nothing is registered and nothing should be. If a refusal-shaped check is ever
wanted for it, those are the two ids, and the rows they would be raised on are
`stop.matched === false` (the stop was not the one asked for) and
`controlHeld === false` (the co-resident control was not readable). Registering
them would mean editing `compiler/evidence/verify.mjs` and
`compiler/evidence/README.md`, neither of which this lane owns.

**Check availability again before registering.** `git status` at the time of
writing (2026-09-12) shows `compiler/evidence/verify.mjs`,
`compiler/evidence/README.md` and `compiler/evidence/ledger.mjs` modified or
added by work happening in parallel with this lane. "064 and 065 are free" is
true of the tree this lane was written against and may not be true of the tree it
is merged into.
