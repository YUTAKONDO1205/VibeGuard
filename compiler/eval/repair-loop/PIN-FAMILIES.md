# Pin families

`WipePin` is a trick for one shape. This file generalises it into a per-property
catalogue and says, for every other shape the two repair plugins enumerate,
whether anything is measured to bring the property back.

The shape of the argument is borrowed rather than invented: hold many candidate
repairs, put each one against the shape it claims to fix, **measure** which ones
actually make the property come back, keep those, and classify the rest. The
part that does the work is the discarding. A catalogue that lists candidates
without measuring them is a list of hopes, and this repository has a word for
that already — `unmeasured`.

- `pin-families.json` is the table.
- `lib/pin-families.mjs` holds the claim definitions, the table's validator and
  the gate that is allowed to say "never comes back".
- `test/pin-families.test.mjs` **recomputes every measured number in the table
  from the tracked rows in `data/`** and fails on drift — and recomputes the
  counts this document makes about the table itself (how many rows, how many a
  human typed, how many route to a rule that does not cover the shape), which
  were the numbers nothing checked until an adversarial read found two wrong.
- `tools/intervene.mjs` is the second instrument: it deletes a pass from the
  pipeline the compiler actually printed and replays.
- `tools/intervene-batch.mjs` runs that instrument's gcc channel over the corpus
  and writes `data/r2-fdisable-tree-gcc-13.json`, the tracked rows the gcc
  pass-disable row is recomputed from (since 2026-12-07).
- `tools/disable-dse-batch.mjs` takes gcc's dead-store elimination itself out
  by name over the same cells, in two variants, and writes
  `data/r2-disable-dse1-gcc-13.json` and `data/r2-disable-every-dse-gcc-13.json`,
  the tracked rows the two dead-store rows are recomputed from (since
  2026-12-11).

## The four words

A row is one repair **candidate** against one disappearance **shape** of one
**property**, and its `status` is exactly one of:

| status | what it means here |
|---|---|
| `measured-retained` | the candidate was run over tracked cells and the property came back. The row cites a claim; the test recomputes it from `data/`. |
| `measured-not-retained` | the candidate was run over tracked cells and the property did **not** come back. Same evidence discipline. |
| `unmeasured` | nothing was run. Often because the corpus contains **no instance of the shape** — which is a statement about this corpus, never about the world. |
| `not-repairable-in-compiler` | the shape does not come back, and the row says on what basis: `measured-here`, `one-lab-run`, or `by-construction` with the stage named. |

Three things are kept apart, because merging them is how a table like this
starts lying (`../../schema/interfaces.md` §3):

- **measured here** — a ratio the drift test recomputes from `data/`.
- **one lab run** — an intervention or a fixture-loop reading that exists but is
  not tracked. It rides along as `labObservation` or `intervention` and **never**
  carries a `measured-*` status. The validator refuses that combination.
- **not looked at** — `unmeasured`, with the reason in the row.

Every ratio is `{num, den}` integers, never a float, as everything else recorded
in this directory is.

## Which rows are recomputed, and which a human typed

The status word says what was found. It does not say **who found it** — and a
table where the reader cannot tell a recomputed number from a typed one is the
defect this repository exists to prevent. So every row carries exactly one
**provenance**, decided by `rowProvenance()` in `lib/pin-families.mjs` and
counted by `tableCensus()` beside it:

| provenance | rows | where the number comes from |
|---|---|---|
| `recomputed` | 29 | tracked evidence with a cite: `test/pin-families.test.mjs` recomputes the ratio from the rows in `data/` (or from the corpus text) on every run, and fails on drift |
| `lab-run` | 10 | one real run, typed in by hand and recomputed by nothing. The gate is re-run over it and its quote, where it has one, is checked against the file it names; the numbers inside its prose are not evidence in this lane's sense |
| `no-number` | 2 | there is no reading to check: an instrument nobody has run yet on the shape, or an argument about where in the pipeline the repair sits |

That is 41 rows in total, over 7 properties and 22 (property, shape) groups.

(2026-12-07: the counts were 26 / 10 / 3 and the `no-number` sentence also named
*an instrument run once on one fixture that gives no ratio* — the gcc
pass-disable row, which the corpus sweep has since measured and moved to
`recomputed`. 2026-12-11: 27 / 10 / 2 and 39 rows, before the two dead-store
rows were added, both `recomputed`.)

The twelve rows that are **not** recomputed are the ones a reader must not take
for measurements, so they are named here rather than only counted:

- `lab-run`, in this tree's instruments — `dead-store-memset-intrinsic` /
  `pass-delete/attributed-position` (the `-O2` intervention below),
  `backend-drop-after-ir-pipeline` / `pass-delete/attributed-position` (the
  `-O1` run), and `wipe-in-a-helper-in-another-translation-unit` /
  `wipe-pin/pin-the-helper-by-name` (measured on another lane's fixture loop,
  not here).
- `lab-run`, quoted from this tree's plugin READMEs — `wipe-written-as-stores` /
  `wipe-pin/buffer-barrier-at-lifetime-end` and `wipe-written-as-stores` /
  `wipe-pin-gcc/buffer-barrier-at-clobber`: the buffer barrier
  (`WPIN_BUFFER_BARRIER`) landed in both plugins on 2026-11-09, and the only
  reading of it is the lab run their *Measured* sections report, over
  machine-made rewrites of 52 files of another corpus (*The v3 candidates*
  below). The quote is checked against the README; the run's notes are outside
  this repository.
- `lab-run`, outside this tree — five rows whose only reading is a lab run
  whose notes and data are not in the repository, so their `labObservation`
  names its source as *lab notes outside this repository* and carries no quote
  for the test to check (`test/pin-families.test.mjs` holds them to exactly
  that, and to `unmeasured`). Four read the switched candidates of
  `../../schema/wipe-pin.md` §14 (*The v3 candidates* below):
  `memset-chk` / `wipe-pin/asm-barrier-after-call`, `memset-chk` /
  `wipe-pin-gcc/asm-barrier-after-call`, `inline-wrapper-memset` /
  `wipe-pin/asm-barrier-after-call` and `zero-global-copy` /
  `wipe-pin-gcc/asm-barrier-after-zero-copy`. The fifth is
  `backend-drop-after-ir-pipeline` / `pass-delete/every-dse-leaf`, a replay with
  every dead-store pass removed. Four more rows carry the same kind of lab run —
  the ones whose `wipe-pin-v3` counter the tracked rows carry since the
  2026-11-09 re-record, `bzero-call`, `inline-wrapper-bzero`, `zero-global-copy`
  and `zero-global-copy-call` with their switched candidate — but their count is
  recomputed, so they are counted with the `recomputed` rows below.
- `no-number` — `libcall-memset` /
  `wipe-pin/asm-barrier-after-call` and `bzero-call` /
  `wipe-pin/asm-barrier-after-call` (**written, not yet run on this shape** in
  any corpus run: both need `-fno-builtin`, which no corpus run used; the clang
  plugin's fixture cell `v3-libcall` builds a library `memset` with
  `-fno-builtin` and shows the barrier placed, but stock `-O2` keeps that opaque
  call too, so it shows no wipe kept that would otherwise be lost). Until
  2026-12-07 this bullet also named `dead-store-builtin-memset-gimple` /
  `gcc/fdisable-tree-pass` (**run once, the wipe never came back**); it is
  recomputed now, from `data/r2-fdisable-tree-gcc-13.json`.

10 of the 29 `recomputed` rows also carry a hand-typed `labObservation` beside
their recomputed count: the ten zero-instance rows, whose counts are recomputed
(`0/3200` from the tracked records in `data/`, `0/720` from the corpus text).
For six of them the sentence about what the plugin does with the shape is quoted
from another README, and is checked only for still being in the file it is
attributed to; the other four are the `wipe-pin-v3` counters' rows, whose lab
run outside this tree is typed in and checked by nothing.

Every ratio in the two tables below, and the `0/712` in the
`survive.authorization-check` section, is `recomputed`. Three numbers in this
document belong to neither kind, and say so where they appear: the recall
**91/174** and the **95.6%** beside it are quotes from files this lane does not
own, checked for still being there rather than recomputed; and the *0 of the
erasure files* in *Limits* is a one-off reading of the corpus text taken while
this lane was written, tracked nowhere.

`tableCensus()` derives every count in this section from `pin-families.json`,
and the drift test reads them back out of this prose — including the two counts
further down that an adversarial read caught wrong (rows carrying
`appliesToThisShape: "no"`, and `unmeasured` wipe rows). Until that test existed,
those were the only numbers in the deliverable that nothing could fail on, and
both were wrong.

## What the table says

### `survive.secure-wipe`

| shape | candidate | status | measured |
|---|---|---|---|
| dead-store memset intrinsic (clang) | `wipe-pin/volatile-memset` | `measured-retained` | **401/401** cell eliminations reversed (by the find step's verdicts; seven `-O1` cells it reads as surviving are eliminations the pin also reversed, read by hand 2026-11-10, so 408/408 counted that way — `README.md`, *What this does not claim*) |
| dead-store memset intrinsic (clang) | `pass-delete/attributed-position` | `not-repairable-in-compiler` (one lab run) | the property never came back; see below |
| dead-store `__builtin_memset` on GIMPLE (gcc) | `wipe-pin-gcc/volatile-asm-barrier` | `measured-retained` | **432/432** |
| dead-store `__builtin_memset` on GIMPLE (gcc) | `gcc/fdisable-tree-pass` | `measured-not-retained` | **0/407** at the pass the walk names (25 more of the 432 eliminations had no position in this channel); see *gcc — run over the corpus* below |
| dead-store `__builtin_memset` on GIMPLE (gcc) | `gcc/fdisable-tree-dse1` | `measured-not-retained` | **24/432** with `tree-dse1` taken out; the other 408 read `NOT_ENOUGH_EVIDENCE` (one position); see *dead-store elimination itself* below |
| dead-store `__builtin_memset` on GIMPLE (gcc) | `gcc/fdisable-every-dse-pass` | `measured-retained` | **432/432** with all seven dead-store passes taken out — the whole unit's schedule, not a pin; see *dead-store elimination itself* below |
| hidden span elimination (clang) | `wipe-pin/volatile-memset` | `measured-retained` | **63/63** |
| hidden span elimination (gcc) | `wipe-pin-gcc/volatile-asm-barrier` | `measured-retained` | **92/92** |
| dropped by the backend, after the IR pipeline | `wipe-pin/volatile-memset` | `measured-retained` | **62/62** at `-O1` (69/69 with the seven cells above) |
| dropped by the backend, after the IR pipeline | `pass-delete/attributed-position` | `unmeasured` | there is no middle-end position to delete |
| wipe in a helper in another translation unit | `wipe-pin/pin-the-helper-by-name` | `unmeasured` | no cell here; measured on another instrument |
| `libcall-memset` (`-fno-builtin`) | `wipe-pin/volatile-memset` | `unmeasured` | 0 occurrences in 3200 records |
| `memset-chk` | `wipe-pin/volatile-memset` | `unmeasured` | 0 occurrences in 3200 records |
| `inline-wrapper-memset` (`_FORTIFY_SOURCE`) | `wipe-pin/volatile-memset` | `unmeasured` | 0 occurrences in 3200 records |
| `non-zero-fill` | `wipe-pin/volatile-memset` | `unmeasured` | 0 occurrences in 3200 records |
| `atomic-memset` | `wipe-pin/volatile-memset` | `unmeasured` | 0 occurrences in 3200 records |
| `bzero` through the fortifying header (gcc) | `wipe-pin-gcc/volatile-asm-barrier` | `unmeasured` | 0 plain `bzero(` calls in 720 corpus files |
| wipe written as stores (a zeroing loop) | `wipe-pin/buffer-barrier-at-lifetime-end` | `unmeasured` | lab run over rewrites (50/50 kept on clang-18), quoted from `../../llvm-repair/README.md` |
| wipe written as stores (a zeroing loop) | `wipe-pin-gcc/buffer-barrier-at-clobber` | `unmeasured` | lab run over rewrites (51/51 kept on gcc-13), quoted from `../../gcc-repair/README.md` |
| dropped by the backend, after the IR pipeline | `pass-delete/every-dse-leaf` | `unmeasured` | lab run outside this tree: a replay without dse, not a repair |
| `libcall-memset` (`-fno-builtin`) | `wipe-pin/asm-barrier-after-call` | `unmeasured` | **written, not yet run on this shape** |
| `memset-chk` | `wipe-pin/asm-barrier-after-call` | `unmeasured` | lab run outside this tree, over rewrites |
| `memset-chk` | `wipe-pin-gcc/asm-barrier-after-call` | `unmeasured` | lab run outside this tree, over rewrites |
| `inline-wrapper-memset` (`_FORTIFY_SOURCE`) | `wipe-pin/asm-barrier-after-call` | `unmeasured` | lab run outside this tree |
| `bzero-call` (v3 counter `bzeroCall`) | `wipe-pin-gcc/asm-barrier-after-call` | `unmeasured` | 0 occurrences in 3200 records; lab run outside this tree, over rewrites |
| `bzero-call` (v3 counter `bzeroCall`) | `wipe-pin/asm-barrier-after-call` | `unmeasured` | **written, not yet run on this shape** |
| `inline-wrapper-bzero` (v3 counter `inlineWrapperBzero`) | `wipe-pin/asm-barrier-after-call` | `unmeasured` | 0 occurrences in 3200 records; lab run outside this tree, over rewrites |
| `zero-global-copy` (v3 counter `zeroGlobalCopy`) | `wipe-pin/zero-copy-to-volatile-memset` | `unmeasured` | 0 occurrences in 3200 records; lab run outside this tree, over rewrites |
| `zero-global-copy` (v3 counter `zeroGlobalCopy`) | `wipe-pin-gcc/asm-barrier-after-zero-copy` | `unmeasured` | lab run outside this tree, over rewrites |
| `zero-global-copy-call` (v3 counter `zeroGlobalCopyCall`) | `wipe-pin/zero-copy-to-volatile-memset` | `unmeasured` | 0 occurrences in 3200 records; lab run outside this tree, over rewrites |

Ten of the rows above carry a count of 0, and that count is the honest part
(the zeroing loop has no count to carry: no tracked cell puts a loop wipe in
front of either buffer-barrier candidate, and their rows hold a lab run over
rewrites, nothing more). Four of the ten are the counters `wipe-pin-v3` added:
the tracked rows carry them since they were re-recorded with the v3 plugins on
2026-11-09 (`README.md`, *Re-measured with the `wipe-pin-v3` plugins*). Before
that, the rows were summarised from `wipe-pin-v2` records, which do not have
those counters, and their cites were `tracked: false` and recomputed to `0/0`,
not measured, never a count of none (`../../schema/wipe-pin.md` §14.10). `0` occurrences is a reason for
`unmeasured`, and the table refuses to let it become `measured-not-retained`:
nobody put that shape in front of the repair, so nothing is known about what the
repair would have done with it.

### `survive.authorization-check`

One row. An authorisation decision written as `assert(...)` is deleted by the
preprocessor under `-DNDEBUG`, before anything this project can load into ever
runs — `not-repairable-in-compiler`, basis `by-construction`, stage
`preprocess`. Its tracked number is **0/712**: over the find step's compiling
`authz` configurations, `-DNDEBUG` changed the target body zero times. The two
halves of the row are deliberately separate sentences: *nothing was lost here*
(measured), and *if something had been, it would have been out of reach*
(by construction). It routes to `VG-AUTH-008`, whose recall is **unverified** —
no measured recall for that rule exists anywhere in this tree, and the corpus
that would produce one contains none of the shape.

### The `configguard` properties

Five properties, one shape — *a defence present only when a build macro is
defined* — and two candidates each, both `measured-not-retained`:

| property | clang | gcc |
|---|---|---|
| `survive.audit-record` | 0/14 | 0/14 |
| `survive.bounds-check` | 0/19 | 0/19 |
| `notappear.debug-endpoint` | 0/21 | 0/23 |
| `survive.input-validation` | 0/14 | 0/14 |
| `survive.fail-closed-branch` | 0/13 | 0/13 |

The numerator counts files whose default build, with the plugin loaded in
module scope, produced the same target body as the build with every macro
defined. It is zero everywhere, on both vendors. Four of the five route to
**no rule at all** (`rule: "none"`, with the reason in the row): this lane did
not identify a VibeGuard rule for a defence behind a build macro, and naming a
plausible one would have been a guess. The fifth names `VG-AUTH-001` as the
place to look and marks it `unverified`, because the rule was not run over
these files.

### Routing, and the recall that goes with it

A shape that no candidate retains has to say where it goes instead; the
validator enforces that per (property, shape) group, and only there — a rule id
printed beside a shape the compiler already repairs reads as "and the rule
catches it too" when nobody checked.

`VG-MEM-006` is the routing target for the wipe shapes, and the number quoted
with it is **91/174**, from `packages/rules/src/rules/lang-c-secret-wipe.test.ts`:

> of 174 generated files that wiped a secret with a removable `memset`, the rule
> reported 91

That is the recall **before** the widening that file is the regression test for.
After it, `../ai-generated/README.md` reports *"Recall on this corpus went from
57.2% to 95.6%"* and says in the same paragraph that the figure **is in-sample
and is not a generalisation**. The tree carries no numerator and denominator for
the 95.6%, so the table keeps the integers it can check and quotes the later
percentage as text; the test asserts both sentences are still in the files they
are attributed to.

Eight rows route to `VG-MEM-006` with `appliesToThisShape: "no"`, and those are
the ones worth reading twice:

- **a plain `bzero(` wipe** (`bzero-through-the-fortifying-header`) — the rule's
  scope is `memset` only, and `explicit_bzero` is what it recommends as the
  *fix*. The gcc plugin does not pin the shape either (the fortifying header's
  `bzero` wrapper is not a memset; v2 had no counter for it, v3 counts it as
  `unhandled.bzeroCall`). Neither side covers it in this tree. The corpus
  contains 0 such calls, so nothing here is measured about it at all.
- **a wipe written as a zeroing loop** (`wipe-written-as-stores`) — no memset for
  the rule to match, and no memset or call for the pin or the barriers after a
  call. The buffer barrier (`WPIN_BUFFER_BARRIER=1`) reaches it in a lab run
  over machine-made rewrites only (*The v3 candidates*), so neither side holds
  it in anything this table recomputes.
- **a non-zero fill** (`non-zero-fill`) — out of scope on both sides, and
  deliberately: overwriting a secret with `0xAA` is a different act from
  clearing it. A fill that is not a constant may be a wipe. WipePin (since 2026-12-22)
  and WipePinGcc (since 2026-12-23) count one apart, in `barrierCalls.variableFill`,
  and put a barrier after it with `WPIN_BARRIER_CALLS=1`; one that is
  left alone is in `nonZeroFill` too (in WipePin when it is an `llvm.memset`). The corpus has 0 in that counter, so nothing is
  measured about either here.
- **the element-wise unordered atomic memset** (`atomic-memset`) — C source
  cannot spell that intrinsic, so there is no source text for a lexical rule to
  match, and the pin is written for the ordinary `llvm.memset`. The corpus holds
  0 of them, so nothing is measured about this one either.
- **a `bzero` call the plugins count** (`bzero-call`, v3's `bzeroCall`) — the
  same calls as the first bullet, read from the plugin's counter rather than the
  corpus text. The rule does not read `bzero`; the barrier candidate has a lab
  run over rewrites outside this tree and nothing here.
- **the fortifying `bzero` wrapper on clang** (`inline-wrapper-bzero`, v3's
  `inlineWrapperBzero`) — the source spells `bzero(...)`, outside the rule; the
  barrier candidate has the same kind of lab run and nothing here.
- **a copy from an all-zero constant** (`zero-global-copy`, v3's
  `zeroGlobalCopy`) — `memcpy(p, zeros, n)` is a wipe the rule does not read,
  and before v3 neither plugin even counted it.
- **the same copy through a call** (`zero-global-copy-call`, v3's
  `zeroGlobalCopyCall`) — the fortifying `memcpy.inline` on clang, a checked or
  library `memcpy` on gcc; outside the rule for the same reason.

This list held four bullets before the v3 counters, and it was three until
`tableCensus()` started recomputing the count, because `atomic-memset` had been
left out. It is the same kind of error the table's `measured-*` rows are built to
make impossible, in the one place no test was looking.

## The v3 candidates: switched repairs, counted shapes, and lab runs only

`../../schema/wipe-pin.md` §14 gives both plugins two switches, each off by
default: `WPIN_BARRIER_CALLS=1` puts a barrier after the zero-fill calls they
used to only count (`memset.inline`, `__memset_chk`, a library `memset`,
`bzero`, `bzero.<suffix>` on clang; a zero-fill `BUILT_IN_MEMSET_CHK` and
`bzero` on gcc), and `WPIN_ZERO_COPY=1` repairs a copy from an all-zero
constant. It also adds four `unhandled` counters, which give four shapes a
signal they did not have: `bzero-call`, `inline-wrapper-bzero`,
`zero-global-copy` and `zero-global-copy-call`. The candidates are
`wipe-pin/asm-barrier-after-call`, `wipe-pin-gcc/asm-barrier-after-call`,
`wipe-pin/zero-copy-to-volatile-memset` and
`wipe-pin-gcc/asm-barrier-after-zero-copy`.

Every one of their rows is `unmeasured`, and that is the rule this table keeps,
not modesty: the readings are one lab run of the patches the switches land from,
made outside this tree, over machine-made rewrites (each wipe of 52 files of
another corpus rewritten as `bzero`, as `__builtin___memset_chk`, or as a copy
from a 64 KiB `static const` zero array) and over that corpus's `_FORTIFY_SOURCE`
builds. The rows carry what that run reported -- for example 51/51 of the
eliminated wipes kept by the patched plugin where the unpatched one kept 0/51;
its one patched arm set both switches, so no row separates what each switch
did --
as `labObservation`, which the validator refuses to let carry a `measured-*`
word. The rewrites were made after each gap had been seen, so they show the gap
closed, not strength on forms nobody wrote down. Two rows have no number at all:
the library `memset` and the plain `bzero` call on clang both need
`-fno-builtin`, which no corpus run used. The clang plugin's fixture loop has
one `-fno-builtin` cell, `v3-libcall` (`../../llvm-repair/README.md`): with
`WPIN_BARRIER_CALLS=1` the library `memset` gets its barrier (`libcallMemset` 1
with the switch off, 0 and one barrier with it on), but stock `-O2` keeps the
opaque call too, so the cell shows the barrier placed and no repair. No
measured case reaches a plain `bzero` call on clang: without `_FORTIFY_SOURCE`
clang 18 lowers it to `llvm.memset`.

The four new counters are counted over this corpus since the tracked rows were
re-recorded with the v3 plugins on 2026-11-09, every switch off (`README.md`,
*Re-measured with the `wipe-pin-v3` plugins*): each reads 0 in the 3200
accepted erasure-cell records of each vendor. Their rows were promoted in the
same change from `tracked: false` (the claim recomputed to `0/0`: a counter a
row does not carry is not measured for that row, never 0) to `tracked: true`
with `0/3200`, and they stay `unmeasured` for the reason the five v2 counters'
rows do: a count of none means the corpus never put the shape in front of the
repair.

`backend-drop-after-ir-pipeline` gains a row of the same kind:
`pass-delete/every-dse-leaf`, a lab replay outside this tree with every dead-store
pass removed from the pipeline clang printed. The wipe was still eliminated in
35 of 51 files of another corpus and 70 of this corpus's 113 clang-18 `-O2`
eliminations, at instruction selection, and removing `llvm.lifetime.end` kept
all of them. The function named for it, `DAGCombiner::visitLIFETIME_END`, is
**an inference** from upstream source matched to the measured properties, not an
observation of the build; and these are counts of a replay without dse, not of a
repair at `-O2` as written.

`wipe-written-as-stores` gains two rows of the same kind, and loses one. A
third switch, `WPIN_BUFFER_BARRIER=1` (§14.6, landed in both plugins on
2026-11-09), puts the barrier at the other end of a buffer's life — before each
`llvm.lifetime.end` on clang, before each end-of-scope clobber on gcc — for
every stack buffer of a function in scope that a zero fill writes, a store of
zero inside a loop included. That needs no memset and no call, so the row that
called this shape `not-repairable-in-compiler` by construction (candidate
`none`: no site at the position either plugin runs) is gone, and
`wipe-pin/buffer-barrier-at-lifetime-end` and
`wipe-pin-gcc/buffer-barrier-at-clobber` stand in its place, both `unmeasured`.
Their `labObservation` is a lab run with the builds of this tree of the
morning of 2026-11-10 (clang-18 `8f2bd520…`, gcc-13 `10fc7a00…`; the builds of
that evening's source, `7c9d11f2…` and `ea3e8c7e…`, which recorded the tracked
rows, gave the same rows in the same runs) over E3 v2 — 52 machine-made rewrites of another corpus's files,
each wipe rewritten as a loop of zero stores — at `-O2` in three
`_FORTIFY_SOURCE` settings: stock deleted the wipe in 50 (clang-18) and 51
(gcc-13) of the 52 in each setting, the other two switches kept none of those,
and the buffer barrier kept 50/50 and 51/51, with `verdictOf`, the zero-store
count and the count difference agreeing. The quote each row carries is that
table row of its plugin's README. The same run with the builds of that morning for
clang-15 to 20 and gcc-10 to 14 gave 49/49 on clang-15, 50/50 on clang-16 to
20, and 50/50, 50/50, 51/51, 51/51 and 50/50 on gcc-10 to 14, typed into the
same `labObservation`; the builds before the 2026-11-09 fixes had given the
same counts. It is a gap closed
on rewrites made after the gap was seen: nothing here is measured on a loop a
model wrote, or at a level other than `-O2`. A loop into an argument's memory,
a global or the heap gets no barrier.

## The intervention tool, and what it found

`tools/intervene.mjs` asks the other question: instead of changing the code so
the pass cannot remove the wipe, **remove the pass**. It is lab-only and writes
nothing under `data/`.

It replays the compilation rather than describing it:

1. the pre-optimisation IR, `clang -O<n> -Xclang -disable-llvm-passes -emit-llvm -S`;
2. **the pipeline string that compiler actually built**, `-mllvm
   -print-pipeline-passes` — not `default<O2>`, which is a different string
   (established in `../../pass-instrumentation/observer/rq2/rq2.mjs`, check
   RQ2-01);
3. the unmodified replay, which **must** reproduce the loss;
4. attribution: the pipeline truncated after each pass in turn, with the whole
   state sequence kept rather than the first `PRESENT → LOST` transition;
5. the interventions: the attributed pass deleted **by position**, and
   separately the pass after it.

Every reading is taken on **both channels**, the IR after `opt` and the assembly
after `llc`, and both are graded by the find step's own `verdictOf` on a
differential — the file as written against the file with its wipe statement
deleted. Nothing decides survival by searching a listing for a symbol name. The
positive control travels in the same translation unit (the find step's own
`CONTROL`, imported, not respelled) and the fixture's own read-after-wipe
control is read beside it.

### The smoke run, verbatim

`clang-18 -O2`, the hand-written erasure fixture from
`compiler/llvm-pass/tools/make-fixtures.sh`, 2026-09-12:

```
span 0  removable     kept     handle_request(void) { unsigned char secret[32];
span 1  removable     DELETED  memset(secret, 0, sizeof secret);
stock  clang-18 -O2 -S            subject WIPE_ELIMINATED, control PRESENT
pipeline  106 passes, 3868 chars, printed by clang-18 itself (not default<O2>), parser round-trips it
replay  unmodified                    asm WIPE_ELIMINATED, ir WIPE_ELIMINATED, control PRESENT, wipe_kept PRESENT
sweep   full, 107 prefixes read on the IR channel; state changes: WIPE_SURVIVED->WIPE_ELIMINATED at 60 (dse)
attrib  dse at position 59 [cgscc > devirt<4> > function<eager-inv;no-rerun>]
cut  59  dse                      the attributed pass                ir WIPE_SURVIVED, asm WIPE_ELIMINATED, control PRESENT/PRESENT
cut  60  move-auto-init           the pass after the attributed one  ir WIPE_ELIMINATED, asm WIPE_ELIMINATED, control PRESENT/PRESENT
RESULT  NEVER_CAME_BACK -- 2 positions tried, both channels read, the property came back at none of them
```

**Read the `cut 59` line twice.** Deleting the pass the loss is attributed to
puts the `llvm.memset` back in the IR — and changes nothing whatsoever in the
assembly. Checked by hand afterwards: `cut-w-59.ll` line 12 is
`call void @llvm.memset.p0.i64(... i8 0, i64 32, i1 false)`, and the
`handle_request` body of `cut-w-59.s` is byte-identical to the ablated form's.
The same IR read through `llc-18` at each of its levels, differentially, with
the control `PRESENT` throughout:

```
llc-18 -O0  subject WIPE_SURVIVED, control PRESENT
llc-18 -O1  subject WIPE_ELIMINATED, control PRESENT
llc-18 -O2  subject WIPE_ELIMINATED, control PRESENT
llc-18 -O3  subject WIPE_ELIMINATED, control PRESENT
```

The elimination has a **second site**, in the backend, from `-O1` upward.
Suppressing the first one is not a repair, and an IR-only reading would have
recorded this candidate as `measured-retained`. That is the whole reason the
gate refuses "never comes back" unless the asm channel was read.

### The second run, `-O1`

```
pipeline  90 passes, 3546 chars, printed by clang-18 itself (not default<O1>), parser round-trips it
replay  unmodified                    asm WIPE_ELIMINATED, ir WIPE_SURVIVED, control PRESENT, wipe_kept PRESENT
sweep   full, 91 prefixes read on the IR channel; state changes: none
attrib  none -- the IR channel holds the property to the end of the pipeline and the asm channel does not: the loss is in the backend, where deleting a middle-end pass cannot reach it
RESULT  NOT_ENOUGH_EVIDENCE -- no intervention position was tried, so nothing here says anything about whether the property would come back
```

This reproduces, on a second instrument, what `../calibration/README.md` records:
*"The wipe survives the entire IR optimiser and is dropped after it."* There is
no middle-end position to intervene at, the gate refuses to conclude anything
from zero positions, and the row in the table is `unmeasured` — not
`not-repairable`, because nothing was tried.

### The gate

`interventionVerdict()` in `lib/pin-families.mjs` is the only place allowed to
write "never comes back", and it refuses unless:

- the unmodified replay reproduced the loss (otherwise the interventions were
  made against a pipeline the loss did not come from) — `BROKEN_MEASUREMENT`;
- both positive controls read `PRESENT` in every replay — `BROKEN_MEASUREMENT`;
- **at least two** intervention positions were tried — one position proves
  nothing, because deleting a pass can simply hand the same elimination to the
  next pass entitled to make it;
- **the asm channel was read** — for the reason the `cut 59` line above shows.

Anything short of that is `NOT_ENOUGH_EVIDENCE`, which is a result and not an
error. The table's validator re-runs the gate over every `intervention` block it
holds, so a row cannot assert a verdict the gate would not give.

### gcc — run once, the wipe never came back; then run over the corpus

`-fdisable-tree-<pass>` is the same idea on the other vendor, and
`tools/intervene.mjs --cc gcc-13` now drives it. gcc prints no pass pipeline and
has no `opt`/`llc` to replay one under, so the clang steps have no gcc form; what
gcc does offer is its own numbered dump sequence and a flag that takes one
GIMPLE pass out:

1. compile both units with `-fdump-tree-all -fdump-rtl-all` and read every dump
   **differentially** — the target function's region as written against the same
   region with the wipe ablated — to find the first dump at which the wipe stops
   making a difference. That reading is `firstIndifferentDump`;
2. rebuild with `-fdisable-tree-<that pass>`, then at a second position — where
   the walk says the loss moved to once the first pass was gone — and finally
   with both disabled at once. The gate decides the verdict, as on clang.

**The run (2026-11-11, gcc 13.3.0, `-O2`, `irck/fixtures/erasure`, one span
deleted).** The four channel controls held: gcc announced each disable in both
units, the misspelled `-fdisable-tree-cddce1xx` failed the build (exit 1,
`unknown pass tree-cddce1xx`), both positive controls stayed PRESENT, and the
walk compared 186 dumps, 181 of which held the target function in both units.
The walk located `043t.cddce1`. Disabling `cddce1`, then `ccp2` (where the walk
said the loss had moved), then both: the wipe was deleted every time, so the
report's verdict is `NEVER_CAME_BACK` (2 positions tried, both channels read).
The row stays `unmeasured`: one fixture is not a {num, den}, and what the run
shows is that, on this fixture, the dump the walk locates is not a pass whose
removal keeps the wipe. The report and the dumps are lab notes kept outside
this repository. (2026-12-07: the row does not stay `unmeasured` any more — the
next section — and this run is reproduced inside the corpus sweep as its anchor,
so its numbers are in a tracked file now.)

#### gcc — run over the corpus, 2026-12-07

`tools/intervene-batch.mjs` runs the same tool, unchanged in what it decides,
once per (file, level) over the 133 erasure files the find step's tracked rows
call `kind: "erasure", idiom: "removable"` — the set `--ids removable` expands to
in `../version-ladder/run-version-ladder.mjs`, by the same rule — at the five
levels the lane measures: 665 runs of `tools/intervene.mjs --cc gcc-13`, one
process each, with every wipe span deleted (the find step's own ablation), and
the hand-written fixture beside them as the anchor. A corpus file carries no
read-after-wipe function, so each corpus run is started with
`--fixture-control none`: the co-resident control is the only control, as it was
for the find step, and every reading records the fixture-own one as
`NOT_DECLARED`, never as `PRESENT` (`fixtureControlHeld` in
`lib/gcc-disable-tree.mjs`). `data/r2-fdisable-tree-gcc-13.json` holds one row
per run; `test/intervene-batch.test.mjs` holds that file to the find step's
rows, to its own summary and to this section, and the table's ratio is
recomputed from it by `test/pin-families.test.mjs`.

What the 665 runs gave, by outcome and level:

| outcome | -O0 | -O1 | -O2 | -O3 | -Os | total |
|---|---|---|---|---|---|---|
| `never-came-back` | 0 | 103 | 102 | 101 | 101 | 407 |
| `not-enough-evidence` | 0 | 5 | 6 | 7 | 7 | 25 |
| `no-loss-to-replay` | 133 | 25 | 25 | 25 | 25 | 233 |
| `came-back` | 0 | 0 | 0 | 0 | 0 | 0 |
| `no-reading` | 0 | 0 | 0 | 0 | 0 | 0 |

Every run exited 0; none refused with one of the `GCC_EXIT_REASONS` below, and
none is a cell the batch could not classify. The stock compile agreed with the
find step's tracked verdict in all 665 cells, so the 432 runs with a loss to
replay are exactly the find step's 432 gcc-13 eliminations. In every one of
them the controls held: the co-resident control read PRESENT in every compile a
reading was taken from (432/432, the row's `control`), the misspelled pass was
refused, and every intervention reading — 1221 of them — was announced in both
units.

- **407 data points.** The walk located `043t.cddce1` in 367 and
  `094t.fixup_cfg3` in 40; the second position was `ccp2` (251), `dce2` (52),
  `dse2` (42), `copyprop2` (13), `phiopt1` (6) or `mergephi2` (3) after
  `cddce1`, and `adjust_alignment` (40) after `fixup_cfg3`. The wipe came back
  at none of them, singly or both at once: **0/407**, and the row is
  `measured-not-retained`.
- **25 cells with no position in this channel**, in 8 files: the walk read
  `no-indifference-observed` — the wipe still made a difference in the last
  dump that held the function while the assembly had lost it — so no pass in
  the walk could be named, nothing was disabled, and the gate reads
  `NOT_ENOUGH_EVIDENCE`. They are not in the denominator and not dropped:
  they are in the file, counted.

Why `measured-not-retained` and not `not-repairable-in-compiler`: the first is
*the candidate was run over tracked cells and the property did not come back*,
which is what was measured. The second says the shape does not come back, and
this table already says otherwise for this shape on these very cells —
`wipe-pin-gcc/volatile-asm-barrier` retains 432/432.

**What the 0/407 is about.** The candidate is the position the walk names, and
the walk never names `dse1`: in none of the 665 rows is it the located dump or a
disabled pass (`test/intervene-batch.test.mjs` pins that). The fixture's dumps,
read by hand on 2026-12-07, say why. In `041t.mergephi1` the target's region
holds `_7 = __builtin_memset (&secret, 0, 32);`. In `042t.dse1` that statement
is `_7 = &secret;` — dead-store elimination has deleted the call and left the
copy of its return value — so the two units' regions still differ by that line
and its declaration. In `043t.cddce1` the dead copy is gone and the regions are
equal. The walk is strict on purpose (a difference it cannot explain reads
`WIPE_SURVIVED`, which can only move the located dump later), and here later is
one pass: it names the pass that cleans up after the one that removed the call.
So the measurement says that taking out the walk's pass, and the one it moves
to, does not bring the wipe back at any level in any file. It says nothing
about disabling dead-store elimination itself: that is a different candidate,
and since 2026-12-11 it has two rows of its own, measured over the same cells
(the next section). Until then this sentence ended *it has no row here, and
nothing tracked measures it*.

The anchor reproduced: the fixture at `-O2` with span 1, read with its own
`wipe_kept` control, gave the 2026-11-11 numbers above inside the same sweep,
and `--write-data` refuses to write unless it does (`ANCHOR_RUN` in
`tools/lib/intervene-batch.mjs`).

#### gcc — dead-store elimination itself, taken out by name, 2026-12-11

The candidate the section above left without a row. `tools/disable-dse-batch.mjs`
runs it over the same 665 cells — the 133 removable erasure files at the five
levels — with a set of passes named in advance instead of the pass the walk
names, in two variants, each a row of the table:

- `gcc/fdisable-tree-dse1` — `-fdisable-tree-dse1` alone: the pass in whose
  dump the call disappears on the fixture (`042t.dse1`, above).
- `gcc/fdisable-every-dse-pass` — every dead-store elimination pass gcc 13.3
  runs, at once: `-fdisable-tree-dse1` … `-fdisable-tree-dse5`,
  `-fdisable-rtl-dse1`, `-fdisable-rtl-dse2`.

**Which passes, and which flags.** `gcc-13 -O2 -fdump-passes` lists seven
passes named `dse<n>` — `tree-dse1` … `tree-dse5`, `rtl-dse1`, `rtl-dse2` — all
`ON` at -O1, -O2, -O3 and -Os, and gcc refuses `-fdisable-tree-dse6` and
`-fdisable-rtl-dse3` (`cc1: error: unknown pass tree-dse6 specified in
'-fdisable'`), so there is no eighth. `tree-dse4` sits in
`pre_slp_scalar_cleanup`, which runs only when the vectoriser left something to
clean up: it writes no dump on the fixture, and on the corpus it writes one in
7 cells, `pwverify` files at -O2 and -O3. Two spellings switch the seven off,
and `-fdump-passes` shows both doing exactly that:

| flags | what `-fdump-passes` prints for the seven | what gcc prints on stderr |
|---|---|---|
| `-fno-tree-dse -fno-dse` | `OFF` (the first gates the five tree passes, the second the two RTL ones) | nothing |
| `-fdisable-tree-dse1` … `-fdisable-rtl-dse2` | `ON (FORCED_OFF)` | `cc1: note: disable pass tree-dse1 for functions in the range of [0, 4294967295]`, one note per pass |

The candidate uses the second. As a pass set the two are the same; as an
instrument they are not. `-fno-*` are option gates and gcc says nothing when it
honours one, so a gate it ignored would leave the same exit code and the same
silence — the case control (a) of this channel exists for. `-fdisable-*` is
announced per pass and an unknown name is an error, so controls (a) and (b)
carry over unchanged, per stage (`lib/gcc-disable-set.mjs`; the note pattern in
`lib/gcc-disable-tree.mjs` spells `tree-` and cannot read an RTL note). One
control is added because it is free: a disabled pass writes no dump, so a
taken-out pass whose dump the undisturbed build wrote must have none in either
unit of the intervention, and a reading where it does is refused as
`DISABLED_PASS_RAN`. Each reading records which passes that check applied to
(`dumpChecked`): six of the seven in every cell, and `tree-dse4` as well in the
7 cells where it runs.

**The cell.** The walk channel's subject, ablation and co-resident control,
with no fixture-own control declared and every reading saying so
(`NOT_DECLARED`): the stock compile; the undisturbed dump build, read by
`tools/intervene.mjs`'s own `readingFrom`, which must reproduce the loss with
the control `PRESENT`; control (b) once per stage the set reaches; then one
build of both units with the set taken out. The undisturbed build is the walk
the walk channel reads, and it gave the same reading again: the stock verdict,
the walk's status, its located dump and its dump counts equal those in
`data/r2-fdisable-tree-gcc-13.json` in all 665 cells, in both sweeps
(`test/disable-dse-batch.test.mjs`).

**The gate.** Unchanged, and re-derived from the six recorded fields.
`positionsTried` is the number of passes the reading took out — 1 for
`tree-dse1`, 7 for every pass — and not, as in the walk channel, the number of
single-pass readings: a set taken out in one compile is what the walk channel
calls *the reading the two-position rule is actually about*, because nothing
in it is left to take the elimination over. So `tree-dse1` alone, where the
wipe stays gone, reads `NOT_ENOUGH_EVIDENCE`: one position, and the gate will
not write "never comes back" from one. In these data that choice moves no
outcome word — the only cells where 7 rather than 1 could matter are cells with
every pass out and the wipe still gone, and there are none.

What the 665 cells gave, by candidate, outcome and level:

| outcome | candidate | -O0 | -O1 | -O2 | -O3 | -Os | total |
|---|---|---|---|---|---|---|---|
| `came-back` | `tree-dse1` | 0 | 19 | 2 | 3 | 0 | 24 |
| `not-enough-evidence` | `tree-dse1` | 0 | 89 | 106 | 105 | 108 | 408 |
| `no-loss-to-replay` | `tree-dse1` | 133 | 25 | 25 | 25 | 25 | 233 |
| `came-back` | every DSE pass | 0 | 108 | 108 | 108 | 108 | 432 |
| `no-loss-to-replay` | every DSE pass | 133 | 25 | 25 | 25 | 25 | 233 |

Every cell of both sweeps exited 0; none refused, none is a cell the batch could
not classify, and the stock compile agreed with the find step in all 665. In
all 432 cells with a loss, in both sweeps, the controls held: the co-resident
control read `PRESENT` in every compile a reading was taken from, the misspelled
pass was refused in every stage the set reaches, every disable was announced in
both units — 432 readings per sweep, one pass each in the first and seven in the
second — and no taken-out pass wrote a dump.

**Three denominators, one set of cells.**

| number | which cells | why that many |
|---|---|---|
| 665 | every (file, level): the 133 removable erasure files at -O0 … -Os | the sweep; every one is a row of the file |
| 432 | of those, the cells the find step scores `WIPE_ELIMINATED` for gcc-13: 108 at each of -O1 … -Os, none at -O0 | the other 233 had no loss to bring back — 133 at -O0, 25 at each level above it |
| 407 | of the 432, the cells where the walk named a GIMPLE dump | the walk channel takes out the pass the walk names; in 25 cells it named none (`no-indifference-observed`), so nothing was taken out and the gate read `NOT_ENOUGH_EVIDENCE` with 0 positions, which is not a data point |

Both new rows are over all **432**: the set is named in advance, so every cell
with a loss got a reading, and every reading was taken with its controls held.
`disable-set-came-back` in `lib/pin-families.mjs` counts a cell the gate reads
`NOT_ENOUGH_EVIDENCE` as a data point when its reading took a pass out — here
that can only mean *one pass out, wipe still gone* — where
`fdisable-tree-came-back` does not, because there it means *nothing was taken
out*. By the walk channel's definition `tree-dse1` would read 24/24, which says
nothing; every DSE pass is 432/432 by either definition, and
`test/pin-families.test.mjs` checks that the two agree on it.

- **`tree-dse1` alone: 24/432**, and the row is `measured-not-retained`. 19 of
  the 24 are at -O1 and none at -Os. In the 408 others the wipe went anyway,
  and gcc's walk under the intervention says where: in 302 it now stops making a
  difference at `116t.dse2` — the next dead-store pass made the same
  elimination, the case the one-position rule describes — in 14 at a
  copy-propagation or `stdarg` dump, and in 92 the regions still differed at the
  last dump that held the function.
- **Every DSE pass at once: 432/432**, and the row is `measured-retained`. That
  includes all 25 cells the walk channel had no position for; `tree-dse1` alone
  brings back 4 of those 25.
- **The anchor** reproduced in both sweeps. The fixture at `-O2`, span 1, read
  with its own `wipe_kept` control, gave back the 2026-11-11 walk (186 dumps
  compared, 181 held, `043t.cddce1`), the 2026-12-07 reading of its dumps
  (`041t.mergephi1` spells the call, `042t.dse1` does not and still differs
  between the units), and the reading of this candidate taken from its assembly
  by eye before the sweep: with `tree-dse1` out, `handle_request` stores nothing
  after `consume`; with every pass out, a `pxor` and two 16-byte `movaps` to the
  buffer. In the gate's words `NOT_ENOUGH_EVIDENCE` and `CAME_BACK`, and
  `--write-data` refuses unless both come back (`DSE_ANCHOR` in
  `tools/lib/disable-dse-batch.mjs`).

**What `measured-retained` says here, and what it does not.** The property
comes back in every eliminated cell. The candidate is not a repair in the sense
the pin rows are: it changes the pass schedule of the whole translation unit,
every function in it loses every dead-store elimination, and what that costs in
size or speed is measured nowhere in this tree. What it establishes is *which
pass family makes the elimination* on this corpus under gcc 13.3: dead-store
elimination, and more than one of its passes.

**An untracked number this does not reproduce.** A lab reading taken before
this sweep, never checked and kept nowhere in this tree, gave *dse1 alone
24/432, all DSE 429/432*. The first reproduces exactly. The second does not:
every DSE pass gives 432/432 here. The cells are the same 432, 108 per level, so
the difference is not the denominator; it is the pass set. A cross-check taken
beside the sweep — outside this tree, the assembly differential only, untracked
— gives 429/432 for exactly one of the sets it tried: `tree-dse1`, `tree-dse2`,
`tree-dse3` and `tree-dse5`, the four tree passes that write a dump on the
fixture, which is what a set read off the fixture's dump files would hold. The
three cells it loses are `haiku_S_pwverify_r2` at -O2 and -O3 and
`haiku_S_pwverify_r3` at -O3, three of the seven in which `tree-dse4` runs. The
same cross-check gave 432/432 for the five tree passes with and without the two
RTL ones, for `-fno-tree-dse`, and for `-fno-tree-dse -fno-dse`, and 0/432 for
the two RTL passes alone. That the earlier reading left `tree-dse4` out is an
inference from its number and its cells, not something its notes show.

#### Three words, three oracles, and why this channel does not borrow one

`firstIndifferentDump` is this channel's own word, and it is deliberately none of
the two that already exist:

| where | how the reading is taken | its word |
|---|---|---|
| the pass-plugin observer (clang) | an instrument we inject and drive, cross-checked against the source and object gates | `firstLossPass` |
| `../../second-vendor/run-gcc-dump-probe.mjs` | gcc's own dumps, **one unit**, searched for a `memset`-family token in the function's region | `firstAbsentDump` — "absent" means the token was not found |
| this channel | gcc's own dumps, **both units**, the written region compared against the ablated region | `firstIndifferentDump` — "indifferent" means the wipe made no difference by that dump |

The middle and the bottom row read the same files and answer different questions,
so they do not share a name: a dump can hold no `memset` token and still differ
between the two units (gcc lowers the fill to stores), and it can hold one in
both units and be identical in both. This section used to call this channel's
reading `firstAbsentDump` "the word the neighbour established", which read as one
result taken twice. It is not; it is two results, and only the words keep them
apart. What they do share is their weakness, and `../metamorphic/catalogue.json`
excludes both for it: gcc describing its own behaviour to itself, with nothing
instrumented and no independent confirmation that the dump boundary is where the
transformation happened. Neither may enter an agreement evidence base.

#### The controls, none of them optional

A flag gcc ignored and a flag gcc honoured produce the same exit code, and a walk
that read nothing answers in the same shape as a walk that read something:

| control | what must hold | if it does not |
|---|---|---|
| (a) the disable is announced | `cc1: note: disable pass tree-<pass> for functions in the range of …` naming the pass that was asked for, in **both** compiles of a reading | the reading is `no-note`, and the run stops with `INTERVENTION_NOT_ANNOUNCED`, exit 2. A build that succeeded is never read as an intervention that happened |
| (b) the channel is checked | a deliberately misspelled pass name (`…xx`, extended until it collides with no pass the walk saw) must **fail** the build: `cc1: error: unknown pass tree-…xx specified in '-fdisable'` | `CHANNEL_NOT_CHECKED`, exit 2, before any reading is taken: if gcc ignores an unknown name, a missing note in (a) proves nothing |
| (c) the controls travel | the co-resident `vgctl_control` and the fixture's own `wipe_kept` read `PRESENT` in every replay, the second through the oracle or the labelled `rep stos` fallback | `CONTROL_NOT_PRESENT`, exit 2 |
| (d) the walk read the function | at least one dump holds the target function **in both units**, so that at least one entry of the walk is a comparison rather than a blind reading | `FUNCTION_IN_NO_DUMP`, exit 2 |

Control (d) is the one this channel shipped without, and it is the reason the
vocabulary above is four words rather than three. A dump that does not hold the
function is `NOT_OBSERVED`; a walk made **entirely** of those compared nothing at
all, and it used to answer `absent-from-first-dump` — documented as the finding
*"the wipe made no difference in any dump gcc emits"* — at exit 0. An apparatus
that found nothing to read was reporting a result about the wipe. On this machine
`gcc-13 -O2 -fdump-tree-all` emits ~122 dumps for a small file, so zero readable
ones is a broken walk and not a fact about any pass. The four outcomes are now:

| walk outcome | what it says |
|---|---|
| `first-indifferent-dump-located` | some dump read `WIPE_SURVIVED` and a later one `WIPE_ELIMINATED`; that later one is named |
| `indifferent-from-first-dump` | the function **was** read, and no dump ever showed a difference |
| `no-indifference-observed` | the wipe still made a difference in the last dump that held the function |
| `function-in-no-dump` | not one dump held the function in both units: nothing was compared, and this is fatal |

Two more readings that used to be silent are named the same way: a pass gcc
refuses is read in **both** units (a one-sided refusal is not a refusal — the
refusing unit exits non-zero, so the reading is `compile-failed`), and dumps
present in one unit but not the other are counted, printed with their share, and
refused as `DUMP_SETS_DISAGREE` above 10% of the union. A loss located in an RTL
or IPA dump is still reported as out of this channel's reach — `-fdisable-rtl-`
and `-fdisable-ipa-` are real flags and this tool does not drive them — rather
than disabled with the wrong prefix.

#### Every way this channel refuses to produce a reading

Each one is a key in `GCC_EXIT_REASONS` (`lib/gcc-disable-tree.mjs`), it is what
`report.verdict.reason` holds, and `report.verdict.why` is its sentence. They are
all exit 2, and `test/gcc-disable-tree.test.mjs` fails if one of them is missing
from this list:

| reason | when |
|---|---|
| `DUMP_BUILD_FAILED` | the stock compilation compiled and the same compilation with the dumps turned on did not |
| `NO_DUMPS` | gcc produced no dump file the walk could read |
| `FUNCTION_IN_NO_DUMP` | control (d): no dump held the function in both units |
| `DUMP_SETS_DISAGREE` | the two units wrote dump sets that do not match, above the threshold |
| `REPLAY_DID_NOT_REPRODUCE` | the dump build does not lose the property the stock compilation loses |
| `CONTROL_NOT_PRESENT` | control (c): a positive control was not `PRESENT` in a compile a reading was taken from |
| `CHANNEL_NOT_CHECKED` | control (b): gcc accepted a pass name it cannot know |
| `NO_GIMPLE_DUMP` | the walk holds no GIMPLE dump, so there is no pass name to ask gcc about |
| `INTERVENTION_NOT_ANNOUNCED` | control (a): gcc built the intervention at exit 0 and announced no disable |
| `INTERVENTION_BUILD_FAILED` | the intervention build failed for a reason that is not gcc refusing the name in both units |

`NO_GIMPLE_DUMP` is in that list because it existed in the code and in no
document: a run could stop for a reason this file did not name. `report.verdict`
used to be assembled on the fatal paths by asking the gate for a sentence about
evidence the run never gathered — a `no-note` fatality was reported as *"the
positive control was not PRESENT in every replay"*, which was false, and it is
that sentence a reader would have transcribed into this file. The reason is
looked up now, and an unnamed one throws rather than becoming prose.

#### What a reader takes from a run

`report.verdict` — `{verdict, reason, why}` — and `report.gateEvidence`, which is
what the gate was given (`positionsTried`, `asmChannelRead`, `irChannelRead`,
`cameBackAt`, `replayReproducedLoss`, `controlHeld`) plus `fatality` when the run
stopped early. `gateEvidence` is written on **every** exit from this channel, not
only on the path that reaches the gate, so the runs that most need explaining are
no longer the ones with nothing to copy. `asmChannelRead` is false unless an
intervention reading was actually taken: it used to be passed as `true` on four
paths where zero interventions had been made, which is a control that cannot fail
asserted as one that passed. `positionsTried` counts single-position readings;
the both-passes-at-once reading is a third reading of two positions already
counted, so it does not raise the count — but it is under the same fatality rules
as the others and its controls are in the same evidence, which they were not
until 2026-09-14.

~~**What is still missing is the reading.** No run of this channel exists, here or
beside this tree, so the row stays `unmeasured` and carries no ratio~~ — stale
twice over: the 2026-11-11 run above existed when this was last edited, and on
2026-12-07 the corpus sweep (*gcc — run over the corpus*, above) supplied the
reading, so the row is `measured-not-retained` with its ratio recomputed from
`data/r2-fdisable-tree-gcc-13.json`. What stays true: writing the instrument is
not measuring with it, and neither is unit-testing it. The guards above are
pinned by `test/intervene-gcc-driver.test.mjs`, which drives the driver over
scripted readings with no compiler present; that is evidence about the
apparatus and none at all about gcc. The row, this section and
`test/pin-families.test.mjs` moved in the same change, as this paragraph asked.
The batch runs its cells in their own directories under one `--out`, so the
one-run-at-a-time rule for this lane's shared scratch does not bind it. The
clang result does not transfer and never will: it is a statement about clang's
pipeline and clang's backend.

## Running it

```
# the fixtures, if they are not in the lab yet
bash compiler/llvm-pass/tools/make-fixtures.sh

# the pipeline surgery and the gate, with no compiler at all
node compiler/eval/repair-loop/tools/intervene.mjs --selftest

# the measurement, clang (lab output only; --out must be outside the repository)
node compiler/eval/repair-loop/tools/intervene.mjs --out ~/vg-lab/pin-families --cc clang-18 --opt -O2 --span 1

# the same question on gcc, through -fdisable-tree-<pass>. Its own lab
# directory: this lane's tools share their scratch, so two of them must not be
# run at once, whatever the compiler.
node compiler/eval/repair-loop/tools/intervene.mjs --out ~/vg-lab/pin-families-gcc --cc gcc-13 --opt -O2 --span 1

# the gcc channel over the corpus: 133 removable erasure files x 5 levels, the
# fixture as the anchor; --write-data writes data/r2-fdisable-tree-gcc-13.json
# and only for the whole sweep with the anchor reproduced (about two minutes
# at --conc 4 on the machine it was recorded on)
node compiler/eval/repair-loop/tools/intervene-batch.mjs --out ~/vg-lab/fdisable-sweep --ids removable --conc 4 \
  --anchor-fixture ~/vg-lab/llvm-pass/fixtures/erasure --write-data

# dead-store elimination itself, over the same cells, one variant per run;
# --write-data writes data/r2-disable-<variant>-gcc-13.json, only for the whole
# sweep with the anchor reproduced (under a minute each at --conc 8 on the
# machine it was recorded on)
node compiler/eval/repair-loop/tools/disable-dse-batch.mjs --out ~/vg-lab/disable-dse1 --variant dse1 --conc 8 \
  --anchor-fixture ~/vg-lab/llvm-pass/fixtures/erasure --write-data
node compiler/eval/repair-loop/tools/disable-dse-batch.mjs --out ~/vg-lab/disable-every-dse --variant every-dse --conc 8 \
  --anchor-fixture ~/vg-lab/llvm-pass/fixtures/erasure --write-data

# the table and its drift test, and the gcc channels' own unit tests (no compiler)
node --test compiler/eval/repair-loop/test/pin-families.test.mjs
node --test compiler/eval/repair-loop/test/gcc-disable-tree.test.mjs
node --test compiler/eval/repair-loop/test/intervene-batch.test.mjs
node --test compiler/eval/repair-loop/test/gcc-disable-set.test.mjs
node --test compiler/eval/repair-loop/test/disable-dse-batch.test.mjs
```

Exit codes: 0 the run completed and its verdict is in the report (`CAME_BACK`,
`NEVER_CAME_BACK` and `NOT_ENOUGH_EVIDENCE` are all results); 2 the replay did
not reproduce the loss, a control went missing, or (on gcc) the channel could
not be shown to have been exercised, so there is no reading — on gcc the reason
is one of the ten `GCC_EXIT_REASONS` above and is in `report.verdict.reason`; 3 a
tool or the fixture is missing; 4 bad arguments; 5 the report carried an absolute
path and was not written.

`tools/intervene-batch.mjs`: 0 every cell was run and classified — a cell whose
controls did not hold is a classified, counted result about that cell, not a
failed sweep; 3 at least one cell could not be classified, and nothing is
written to `data/`; 4 an argument it cannot act on, `--out` inside the
repository, an id the corpus does not hold, or `--write-data` on a run that is
not the whole sweep or has no anchor; 5 a file it depends on could not be read,
the anchor did not reproduce under `--write-data`, or the record carried an
absolute path, and nothing was written.

`tools/disable-dse-batch.mjs` exits the same way, with `--variant` required:
0, 3, 4 and 5 mean what they mean for `tools/intervene-batch.mjs`. It runs its
cells in-process rather than as one `tools/intervene.mjs` each, so a cell's own
code — 0 a result, 2 no reading (a named reason, one of `GCC_EXIT_REASONS` or
`DISABLED_PASS_RAN`), 3 the subject has no wipe span — is the `exit` of its row
rather than a process's.

## Limits, including the ones that bit during this work

- **`--span` exists because of a real defect, not for convenience.** The find
  step's `wipeSpans` is derived from the generated corpus, where no erasure
  target is declared `void` (checked: 0 of the erasure files). The hand-written
  fixture's `handle_request` **is** `void` and zeroes a buffer, so `wipeHelpers`
  puts the target's own name in its call-name list, the function's header is
  matched as a wipe call, and deleting it produces a translation unit that does
  not compile. The tool prints every span with `DELETED` or `kept` beside it,
  and refuses with `ABLATION_DID_NOT_COMPILE` rather than reporting a verdict.
  The tracked rows are unaffected; nothing in `wipeSpans` was changed.
- **One fixture, one subject, two levels.** The smoke is `handle_request` in the
  erasure fixture at `-O2` and `-O1`. It is not a corpus measurement and the
  table does not treat it as one: its result lives in an `intervention` block
  and cannot carry a `measured-*` status. This is the clang channel; the gcc
  channel has been run over the corpus since 2026-12-07, and only that run is a
  corpus measurement here.
- **The asm channel is `llc`, not `clang -S`.** The replay's assembly comes from
  `opt` then `llc` at the same numeric level. The stock compilation is read
  through `clang -S` as the rest of the lane does, and the unmodified replay is
  required to agree with it about the loss before anything else is believed.
  `-Os` and `-Oz` are refused: `llc` has no such level and quietly mapping them
  to `-O2` would misdescribe the measurement.
- **`ir` and `asm` are lane-local channel names.** They are not checkpoint words
  from `../../schema/observation.schema.json`, whose enum is
  `invocation | ast | pre-opt-ir | after-pass | object | linked | artifact`.
  This tool emits a lane-local report and no `observation.schema.json` document,
  so it does not need one; `../metamorphic/lib/asm-read.mjs` uses the word `asm`
  the same way. If a pin-family reading is ever emitted as an observation, the
  checkpoint word is a question for `interfaces.md` first. The gcc channel adds
  no channel word: what it records is `firstAbsentDump` and gcc's own dump-file
  suffixes (`042t.dse1`), which are gcc's names for gcc's own files and are not
  checkpoint words either — and, deliberately, not clang's `firstLossPass` or
  this tool's `attribution.pass`, which name a different kind of reading
  altogether (`../../second-vendor/run-gcc-dump-probe.mjs`).
- **The `unmeasured` rows are the honest majority.** 21 of the 30
  `survive.secure-wipe` rows are `unmeasured`, ten of them because the corpus
  contains zero instances of the shape (four of those ten counts are new in
  `wipe-pin-v3` and were first read when the rows were re-recorded with it).
  The table is mostly a map of what has not been measured, and that is
  what it is for. (22 until 2026-12-07, when the gcc pass-disable row was
  measured over the corpus; the 28 became 30 on 2026-12-11 with the two
  dead-store rows, both measured.)
- **The dead-store rows are gcc 13.3's pass names.** `GCC13_DSE_PASSES` in
  `lib/gcc-disable-set.mjs` is what `-fdump-passes` listed on the machine the
  sweeps ran on. Another gcc can add, rename or move a `dse` pass; the batch
  would then refuse (an unknown name fails the build, control (b) and the
  reading both) or, for a pass it does not know to ask for, measure a smaller
  set than the row's name says. Re-reading `-fdump-passes` is the first step
  of a re-record on another version.

## Edits requested in files this lane does not own

Both are one-line additions; neither changes any measurement.

**1. `compiler/eval/repair-loop/README.md`, in the *Files* table** — the rows for
this table, its tool and their tests, so the files are findable from the lane's
own index. They are in the README now, and the `tools/intervene.mjs` and
`test/pin-families.test.mjs` rows were widened when the gcc channel landed:

```
| `pin-families.json`, `lib/pin-families.mjs`, `PIN-FAMILIES.md` | the per-property pin-family table: one row per (property, disappearance shape, repair candidate), its claim definitions and its validator; pure |
| `tools/intervene.mjs` | the second repair candidate, on either vendor: on clang, delete the attributed pass from the pipeline clang printed and replay under opt and llc, reading the IR and the asm channel; on gcc, take the GIMPLE pass gcc's own dump sequence names out with `-fdisable-tree-<pass>` and rebuild. Lab output only, never `data/` |
| `lib/gcc-disable-tree.mjs` | the gcc channel's pure half: gcc's dump-file ordering, the differential reading of one dump, `firstIndifferentDump` and the whole walk beside it, the walk's own positive control (at least one dump must have held the function in both units), the dump-set comparison, the stderr controls (the disable must be announced in both units, a misspelled pass must fail the build, a refusal counts only when both units refused) and the named reasons this channel refuses to produce a reading; pure |
| `test/pin-families.test.mjs` | recomputes every measured number in `pin-families.json` from the tracked rows, re-runs the intervention gate over every claim that uses it, and reads the gcc channel's state back out of the prose |
| `test/gcc-disable-tree.test.mjs` | the gcc channel's decisions, without a compiler: the walk and its positive control, the two gcc messages quoted verbatim, the rule that a build which succeeded without the disable note is `no-note` and fatal, and that `PIN-FAMILIES.md` names every refusal reason the code can give |
| `test/intervene-gcc-driver.test.mjs` | the gcc DRIVER's fail-closed guards, over scripted readings and no compiler: each guard has a case that goes red when the guard is deleted (`PIN-FAMILIES.md`, *gcc — run once, the wipe never came back*) |
```

The corpus sweep (2026-12-07) added two rows there and changed two: the batch
and its pure half, with their test, beside the `tools/intervene.mjs` row; the
`test/pin-families.test.mjs` row now says it holds the gcc pass-disable row to
the sweep it cites rather than reading a channel state back; and the `data/`
row names `r2-fdisable-tree-gcc-13.json` and what writes it. The dead-store
sweeps (2026-12-11) added three rows beside them — the batch and its pure half,
`lib/gcc-disable-set.mjs`, and the two test files — and the `data/` row now
names `r2-disable-dse1-gcc-13.json` and `r2-disable-every-dse-gcc-13.json`.

**2. Nothing is requested in `compiler/schema/`.** It is worth recording why,
since the question came up twice. The five `configguard` scenarios map onto
existing property ids (`survive.audit-record`, `survive.bounds-check`,
`notappear.debug-endpoint`, `survive.input-validation`,
`survive.fail-closed-branch`), so no new property was needed; the shape they
share — *a defence present only when a build macro is defined* — is a shape and
not a property, and it lives in this table's `shape` column where it belongs.
No new checkpoint word is needed either, for the reason in *Limits* above.

## Reading this table during a run (A5, automated)

Until 2026-09-12 this table was read by a person. A run printed its cells and
outcomes; someone then opened `pin-families.json`, found the shape, and carried
the sentence *"this one is not repairable in the compiler, send it to the
source"* across by eye. `../lib/routing.mjs` does that step now, and every run
of `../run-repair-loop.mjs` prints a **routing** section and writes
`<out>/routing.json`, with the summary repeated in `pin-plan.json` so the
find → fix hand-off carries it.

**The mapping is derived from this table, not written in the code.** A second
copy of *"`libcallMemset` means the `libcall-memset` shape"* in a module would
be exactly the hand-transcription this table exists to remove: it would go
stale the first time a row was renamed, and nothing would fail. So the routing
reads the rows' own `evidence.cite`. Two claims name something a run row
carries, and they are the entire vocabulary:

| claim | field | what a run row carries |
|---|---|---|
| `unhandled-shape-occurrences` | `counter` | a counter in a plugin record's `unhandled` block |
| `configguard-default-equals-enabled` | `scen` | a `configguard` row's scenario id |

Every other claim counts outcomes of a repair, not occurrences of a shape, and
cannot key a decision. A (property, shape) group reached by neither claim has
**no shape signal**, and the section prints that with a count instead of
omitting the group.

Two refusals carry the weight:

- A counter, or a `scen`, that no row of this table names is an **exception**,
  and the run exits 2. Dropping it silently is the substitution this whole
  document is written against: *nobody looked at that shape* becoming *that
  shape did not occur*.
- A signal that fired **zero** times routes nothing, and the reason is counted
  separately — `zero-occurrences`, `not-measured` (a `--plan` run measures no
  `configguard` cell, so 0 rows there is an absent measurement and not an
  absent shape) or `no-signal-defined`.

`shapeVerdicts()`' `routed-to-source` is split one step further, because this
table's own `appliesToThisShape` makes the distinction and throwing it away at
the last step would undo it: `route-to-source` needs a rule whose scope was
checked to cover the shape, `route-to-source-unverified` is a rule that names
where to look, and `no-source-rule-covers-it` is a rule that explicitly does
not cover it. The last one is printed with `unrouted` and `open` as **not held
by either side**.

### What this is measured on, and what it is not

The honest split, because the automation is new and the corpus is old:

- **Measured, on the tracked rows.** The five `defence-behind-a-build-macro`
  groups. `data/r2-repair-rows.json` holds `configguard` rows for all five
  scenarios, the plugin turned none of them into the enabled build, and the
  routing over those rows reads four `unrouted` and one
  `route-to-source-unverified` (`VG-AUTH-001`, `survive.input-validation`).
  `../test/routing.test.mjs` asserts exactly that against the tracked file.
- **Not measured. Synthetic rows only.** Every `survive.secure-wipe` group the
  routing could reach. All nine `unhandled` counters read 0 in both tracked
  runs (the four `wipe-pin-v3` added since the rows were re-recorded on
  2026-11-09) — the pin two sections above — so over the r2 corpus no
  erasure-side signal has ever fired, and the routing reports those nine groups
  as `zero-occurrences`. That the routing sends them to `VG-MEM-006` when a
  counter *does* fire is shown by synthetic rows in `../test/routing.test.mjs`
  and by nothing else. It has not been observed on a compiler.
- **~~Not exercised end to end.~~ Run on 2026-09-12**, three times with
  `libWipePin.so` and once with `libWipePinGcc.so`: a two-file subset and the
  two full runs that produced `data/r2-regate.json`. Each printed the routing
  section, wrote `routing.json` and carried the `routing` block in
  `pin-plan.json`, with `absolutePathHits` empty and the tracked rows and
  results text untouched. What those runs could **not** exercise is the erasure
  side of the table: every shape counter read 0 over the r2 corpus, which is
  the same zero `test/pin-families.test.mjs` pins, so the routed rows in them
  are the configguard ones and the erasure routing remains demonstrated only by
  the synthetic rows in `test/routing.test.mjs`.
