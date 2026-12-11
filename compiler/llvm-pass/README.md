# IrCheckpoints — the pre-optimisation and post-optimisation observers

An out-of-tree LLVM pass plugin that reads one IR unit at two checkpoints and
says which of six states a declared security property is in there. It is written
against `compiler/schema/interfaces.md`; that file is the contract and is not
edited from here.

The component exists for one distinction:

| | |
|---|---|
| `LOST` | The effect is gone and the thing it acted on is still there. |
| `NOT_APPLICABLE` | The representation changed, so the question no longer has the same referent — the buffer was promoted out of memory, or the unit was inlined away and deleted. |

Collapsing those two is how a checker of this kind becomes a false-positive
generator. At `-O2` a great many buffers stop being buffers, and reporting each
one as a removed wipe buries the one case where a wipe really was deleted.

`NOT_APPLICABLE` is also not a pass. The record carries
`verdict.completesTheCheck: false` for it, so a caller maps it to exit 3 rather
than to a clean build.

## Building

```sh
cmake -S compiler/llvm-pass -B ~/vg-build/llvm-pass -G Ninja \
      -DLLVM_DIR=$(llvm-config-18 --cmakedir)
ninja -C ~/vg-build/llvm-pass          # -> ~/vg-build/llvm-pass/libIrCheckpoints.so
```

Nothing is built or measured under `compiler/`. Measurement output goes to
`~/vg-lab/llvm-pass/`.

## Running the measurement

```sh
bash    compiler/llvm-pass/scripts/run-matrix.sh      # produces records
python3 compiler/llvm-pass/scripts/check-matrix.py    # grades them; 0 / 2 / 3
```

`run-matrix.sh` decides nothing and `check-matrix.py` compiles nothing, so the
code that produces a number is never the code that grades it. The expectations
in `check-matrix.py` were written from what each fixture is for; a cell that
disagrees is printed as a disagreement rather than edited into agreement.

## The extractors

There is no generic graph normaliser here, deliberately. A normaliser has to
decide what "the same thing" means for every property at once, and the decision
it makes for a wipe is not the one a fail-closed branch needs. Each extractor
carries its own notion of the effect and of the object the effect acts on, and
puts both in the record.

| extractor | counts | `NOT_APPLICABLE` when |
|---|---|---|
| `ir.wipe-effect` | call sites to a wipe symbol **plus** inline stores of a zero constant into a stack object or a pointer parameter | the wiped stack object was promoted out of memory, or the unit is gone |
| `ir.guarded-call` | call sites to a deny symbol, but only while some conditional branch in the unit still tests a value | the unit is gone |
| `ir.forbidden-callee` | call sites to a forbidden symbol; opposite polarity, a non-zero count is the finding | the unit is gone |
| `ir.required-callee` | call sites to a required symbol, and nothing else: no zero-store half, no memory-object test | the unit is gone |
| `ir.dominating-call` | reachable call sites to a use symbol that a validator call bound to the same value dominates; zero unless **every** use is dominated | the use is gone, or the unit is gone |

The last two are described, with their measurements, under
[Three more must-survive properties](#three-more-must-survive-properties).

The zero-store half of `ir.wipe-effect` is not a convenience. Above `-O0` the
compiler is entitled to render a wipe either as a call or as inline zeroing, and
an extractor that knows only the call form reports the *control* as lost, which
makes the whole measurement worthless.

## The oracle rules, and how they are obeyed

`interfaces.md` §4 gives three rules. Each is obeyed structurally and then
measured, so the obedience is a number in the record rather than a claim in a
comment.

**Walk call sites, never the symbol table.** Effects are counted by walking
`CallBase` and resolving `getCalledFunction()`. The naive alternative is kept
and recorded next to it so the two can be seen disagreeing in the same run. In
the `residue` fixture at `-O2`:

```
oracleDivergence.callSiteOracle.pass                          DSEPass          (observation 68)
oracleDivergence.nameLookupOracle.sweptByPass                 GlobalOptPass    (observation 131)
oracleDivergence.observationsBetween                          63
oracleDivergence.declaredButUncalledWhenTheCallLeftTheUnit    ["llvm.memset.p0.i64"]
```

That is the failure the rule prevents, measured: the call went at `DSEPass`, the
leftover `declare` stayed for 63 more pass observations, and a name lookup would
have named the global-cleanup pass as the cause.

Note that the declaration is swept *before* the post-optimisation checkpoint, so
the residue is only visible mid-pipeline — which is why the after-pass probe
exists and why looking only at the two endpoints would have missed it.

**Count inside one IR unit.** The `inlined` fixture at `-O2`: the subject's
per-unit count is 0 while `naiveOracle.moduleWideCallSitesPostOpt` is 2. The
effect is still in the program — it moved into the caller — so the per-unit
reading has to be `NOT_APPLICABLE`, and a module-wide count would have reported
it present in a function that no longer exists.

**Carry a control that cannot be removed.** Every cell names a co-resident
control unit and every record carries `control.held` and
`control.minEffectObserved`. A run in which the control also fell to zero sets
`held: false`, emits `VG-PROP-003`, and sets `completesTheCheck: false`.

## The fixtures

| fixture | subject | shows |
|---|---|---|
| `erasure` | `handle_request` | a wipe that is a dead store; `LOST` at `-O2`/`-O3`, attributed to `DSEPass` |
| `promotion` | `use_token` | the same source compiled twice, one `-D` apart: `NOT_APPLICABLE` without the escape, `LOST` with it |
| `inlined` | `scrub_and_report` | `NOT_APPLICABLE` because the unit was inlined and deleted, while the effect is still in the module |
| `residue` | `handle_request` | the two oracles disagreeing about the same module in the same run |
| `authz` | `serve`, `serve_folded` | a guard that survives and a guard that folds |

`promotion` is the load-bearing one. Both of its cells compile the same file and
both show the effect count going `1 → 0`; a checker that decides from the count
alone must give them the same verdict. It does not, and the record says which
fact separated them:

```
                              effect 1→0   allocasEscapingToOpaqueCall   post allocaSizes   verdict
promotion-escape-off -O2      yes          0                             []                 NOT_APPLICABLE
promotion-escape-on  -O2      yes          1                             [16]               LOST
```

## Positive controls

A check that cannot fail is not checking anything. Four cells exist to fail, and
`check-matrix.py` fails the run if they stop failing.

| cell | breaks | must produce |
|---|---|---|
| `pc1-no-discriminator-O2` | `OBS_DISABLE_MEMOBJ_DISCRIMINATOR=1` — the `LOST`/`NOT_APPLICABLE` discriminator itself | `LOST` where the same cell otherwise reads `NOT_APPLICABLE` |
| `pc2-broken-control-O2` | names a control whose wipe *is* removable | `control.held: false`, `VG-PROP-003`, `completesTheCheck: false` |
| `pc3-missing-subject-O2` | names a subject that is not in the unit | `NOT_OBSERVED` — never `ABSENT`, never a pass |
| `pc4-wrong-symbol-O2` | configures the oracle against a symbol nothing calls | `ABSENT` subject **and** `control.held: false` |

`pc4` is the one that matters most in practice: an oracle pointed at the wrong
symbol reads every unit as clean, and the only thing that catches it is the
control failing at the same time.

`check-matrix.py` also re-derives every record's `evidenceDigest` from
`interfaces.md` §5 in Python, independently of the C++ that wrote it, checks
that no absolute path appears anywhere in any record, and then alters a record
to confirm the digest check can fail.

## The second channel: what the source declared

Everything above re-derives the property **from the code**. The metadata channel
does the opposite: it reads **what the source declared**, and never counts a call
site or a store. Keeping both is a deliberate dual representation, and it exists
for one sentence — **metadata disappearing is not the same event as processing
disappearing.** Either can go without the other, and one channel cannot tell you
which happened.

The carrier was measured before it was used. `__attribute__((annotate("...")))`
reaches IR with **no Clang plugin loaded** (clang-18 18.1.3, `-O0` through
`-O3`), in exactly two forms, and both are read:

| carrier | form in IR | measured durability |
|---|---|---|
| on a function | an entry in the appending global `@llvm.global.annotations` | survives every `-O` level tried |
| on a local variable | a `llvm.var.annotation` call in the function | survives unless the code it sits in is deleted |

`!annotation` instruction metadata was looked for in optimised output and was
**not** found (`opt-18 -passes=annotation2metadata` left the probe module
unchanged), so no reader for it is written. An unexercised reader would be a
claim the measurement does not support.

### The four cells, and why they need their own words

The six states of `interfaces.md` §3 are the *structural* channel's answers: they
describe what the code does. Spelling "the annotation went missing" as `LOST`
would put a word meaning *the program stopped doing the thing* on an event where
the program still does it. So the vocabularies are disjoint — checked by `grep`
before the names were chosen, and re-checked by `check-dual-channel.py` on every
run, because a `grep` stops being a guarantee once the code can emit strings.

| metadata | structure | state |
|---|---|---|
| present | present | `BOTH_CHANNELS_SURVIVED` |
| **absent** | **present** | **`ANNOTATION_ERASED_EFFECT_SURVIVED`** — §10.4's case. Not a loss: the program still wipes, and only the evidence that it was asked to has gone. |
| present | absent | `ANNOTATION_SURVIVED_EFFECT_ERASED` — the metadata now asserts something the code no longer does. A metadata-only checker calls this clean. |
| absent | absent | `BOTH_CHANNELS_ERASED` |

Four more states exist so that table is only entered when it means something:
`CHANNELS_NOT_OBSERVED`, `ANNOTATION_NOT_DECLARED`, `EFFECT_NOT_ESTABLISHED`,
`SUBJECT_UNIT_ABSENT_AT_POST`. Without the second of those, a fixture compiled
with no annotations at all would report the headline state by default — the
metadata channel's version of reading "we did not look" as "it is not there".

`verdict.state` is **not** touched by any of this. The metadata channel is a
second reading, not a second vote, and `check-dual-channel.py` fails the run if
changing only `OBS_ANNOTATION_PREFIX` moves `verdict.state`.

### Running it

```sh
bash    compiler/llvm-pass/scripts/run-dual-channel.sh    # produces records
python3 compiler/llvm-pass/scripts/check-dual-channel.py  # grades them; 0 / 2 / 3
```

Its own lab (`~/vg-lab/llvm-pass-dual`) and its own plugin build
(`~/vg-build/llvm-pass-dualchannel`), so it cannot overwrite the optimisation
matrix's records.

### Measured: all four cells, from one fixture file

`red_subject`'s annotation sits inside a block the optimiser proves unreachable
and deletes; its wipe is on the live path and survives.

```
cell                     unit scope                         verdict   meta   struct
dual-red-O0              BOTH_CHANNELS_SURVIVED             PRESENT   1->1   2->2
dual-red-O2              ANNOTATION_ERASED_EFFECT_SURVIVED  PRESENT   1->0   2->1
dual-both-survive-O2     BOTH_CHANNELS_SURVIVED             PRESENT   1->1   1->1
dual-metadata-lies-O2    ANNOTATION_SURVIVED_EFFECT_ERASED  LOST      1->1   1->0
dual-both-erased-O2      BOTH_CHANNELS_ERASED               LOST      1->0   2->0
dual-wrong-prefix-O2     ANNOTATION_NOT_DECLARED            PRESENT   0->0   2->1
dual-no-annotation-O2    ANNOTATION_NOT_DECLARED            PRESENT   0->0   2->1
```

The `-O0` row is the load-bearing one: without it, `-O2` reading zero would not
be evidence that anything was *removed*. And `dual-red-O2` is the whole point —
the annotation is gone, the wipe is still there, and `verdict.state` is
`PRESENT`. A checker that watched only the declaration would have reported a
deleted wipe against a program that wipes.

### What the annotation carrier turned out to be, measured

Two results that were not expected and are recorded because they constrain what
this channel can claim. Both are reproducible — `bash
compiler/llvm-pass/tools/probe-annotation-carrier.sh` prints the tables below
and decides nothing:

**Annotations are not inert; they change what the optimiser emits.** One
attribute apart, same file, `-O2`: with `annotate` on a `static` function that is
inlined into its only caller, the function is **still there** afterwards (2
definitions, 2 `memset` sites); without it, the function is inlined and deleted
(1 definition, 1 `memset` site). The entry in `@llvm.global.annotations` counts
as a use. So a declaration is also a pin, and "annotate everything" is not a free
measurement.

**Consequently, `ANNOTATION_ERASED_EFFECT_SURVIVED` was hard to produce, and one
obvious route to it does not exist.** A function-level annotation was not
erasable in the middle end in any shape tried — including a `static` function
inlined away, which the annotation itself keeps alive. `llvm.var.annotation` is
`memory(inaccessiblemem: readwrite)`, so it is not dead-code-eliminated either:
an annotated local that is *never touched at all* still has its annotation, and
its `alloca`, at `-O2`. The one mechanism that did produce the cell is the one in
the fixture: **the annotation is code, and code the optimiser proves unreachable
takes its annotations with it, while an effect elsewhere in the unit survives.**
That is a real mechanism and it is demonstrated, but it is one mechanism, not a
survey.

At **module** scope in the same records the erasure is only partial —
`localAnnotations` 2 → 0 while `functionAnnotations` 3 → 3 — which is why unit
scope and module scope are both recorded and neither is derived from the other.

## Configuration

Six names are fixed by `interfaces.md` §0:

| | |
|---|---|
| `OBS_TARGET_FN` | subject IR unit |
| `OBS_CONTROL_FN` | control IR unit |
| `OBS_EFFECT_SYMBOLS` | comma separated |
| `OBS_OUT` | record path |
| `OBS_SNAPSHOT_DIR` | where IR is dropped at each count change |
| `OBS_REQUIRE_LIVE_BRANCH` | `1` to demand a live conditional branch |

Six more were needed and are **not** added to `interfaces.md` from here —
that file says a component needing an unlisted shape reports it instead. They
are `OBS_EXTRACTOR`, `OBS_FORBIDDEN_SYMBOLS`, `OBS_PROPERTY_ID`,
`OBS_FIXTURE_REL`, `OBS_DISABLE_MEMOBJ_DISCRIMINATOR` and
`OBS_ANNOTATION_PREFIX`. The first five are listed under
`interfaceExtensionsRequested` in `compiler/schema/properties.json`;
`OBS_ANNOTATION_PREFIX` is **not** yet, because `compiler/schema/` is another
component's tree — it is reported here and the entry is a follow-up.

`OBS_ANNOTATION_PREFIX` (default `vg:property:`) selects which annotation
strings the metadata channel counts. Pointing it at a vocabulary nothing carries
is that channel's own wrong-symbol control, and `dual-wrong-prefix-O2` fails the
run if doing so stops changing what is counted.

Five more are read only when `OBS_EXTRACTOR=ir.dominating-call`, and are
reported here in the same way rather than added to `interfaces.md`:

| | |
|---|---|
| `OBS_USE_SYMBOLS` | comma separated: the calls that consume the validated value. Required |
| `OBS_USE_ARG` | which argument of the use call is the validated value. Default `0` |
| `OBS_VALIDATOR_ARG` | which argument of the validator call is the value it checks. Default `0` |
| `OBS_NEGATIVE_CONTROL_FN` | a unit whose validator is bound to the use and does not dominate it. Required, and may not name the subject or the control |
| `OBS_DOMINANCE_BY_BLOCK` | positive control only: compare blocks instead of instructions |

A missing `OBS_USE_SYMBOLS` or `OBS_NEGATIVE_CONTROL_FN`, or an index that is not
a plain number, makes the plugin refuse to install. The compile still succeeds
and no record is written, so `observe.sh` exits 3.

## Three more must-survive properties

`survive.audit-record`, `survive.bounds-check` and `survive.input-validation` in
`compiler/schema/properties.json` had no fixture here. They have one now, in a
runner and a checker of their own, so the optimisation matrix above is untouched:

```sh
bash    compiler/llvm-pass/scripts/run-properties.sh      # produces records
python3 compiler/llvm-pass/scripts/check-properties.py    # grades them; 0 / 2 / 3 / 4
```

Its own lab (`~/vg-lab/llvm-pass-properties`), the same plugin build as the
matrix. Fixtures are written by `tools/make-property-fixtures.sh`. Every cell is
compiled twice, with and without the plugin, and the checker requires the two
objects to be byte-identical; it also requires two plugin-free compiles to agree
and `-mllvm -opt-bisect-limit=40` to change the object, so that identity is a
result the comparison could have failed to give. All numbers below are clang
18.1.3 on x86-64, measured 2026-12-07; 136 cells, all agreeing with
expectations written before the first run.

### An audit record: `ir.required-callee`

Call sites to the policy's audit symbols, counted in one function. That is
`ir.wipe-effect` with two things taken out, and both had to go. The fixture
keeps the wipe extractor's reading of two subjects as cells, so its wrong answers
are measurements rather than a warning:

```
                        call sites   zero stores   wipe-effect      required-callee
audit-event      -O2    1 -> 0       0 -> 0        NOT_APPLICABLE   LOST
audit-status     -O2    1 -> 0       0 -> 1        PRESENT          LOST
```

`audit-event` builds its event on the stack and passes the address. When the
audit call folds away the struct has no other use and is promoted, so the
memory-object test says the question lost its referent. `audit-status` also
writes `*status = 0` through a pointer it was given; that store survives, and the
zero-store half counts it as the effect. Same at -O1 and -O3.

| subject | -O0 | -O1 | -O2 | -O3 | first zero at -O2 |
|---|---|---|---|---|---|
| `audit_kept` — unconditional call | PRESENT | PRESENT | PRESENT | PRESENT | |
| `audit_folded` — behind a level that folds to 0 | PRESENT | LOST | LOST | LOST | `IPSCCPPass` |
| `audit_debug_only` — inside `#ifndef NDEBUG` | PRESENT | PRESENT | PRESENT | PRESENT | |
| `audit_debug_only` with `-DNDEBUG` | ABSENT | ABSENT | ABSENT | ABSENT | |
| `audit_stubbed` — a no-op `static inline` hook | PRESENT | LOST | LOST | LOST | `SROAPass` |
| `audit_forwarded` — inline wrapper around the sink | PRESENT | PRESENT | PRESENT | PRESENT | |
| `audit_with_event` | PRESENT | LOST | LOST | LOST | `IPSCCPPass` |
| `audit_folded_with_status` | PRESENT | LOST | LOST | LOST | `IPSCCPPass` |

The `-DNDEBUG` row is ABSENT and not LOST because the preprocessor removed the
call before the first IR checkpoint existed. `audit_stubbed`'s loss is named
`SROAPass`: the after-pass callback reads Function and Module units only, so a
change made by a CGSCC pass, the inliner among them, is attributed to the next
function pass observed. That is true of every extractor here and is first visible
in this table.

### A bounds check: `ir.guarded-call`, configured

No new code. `ir.guarded-call` with `llvm.trap`, `llvm.ubsantrap`,
`__ubsan_handle_out_of_bounds` and `__ubsan_handle_out_of_bounds_abort` as its
symbols. The handler family is listed name by name: `matchesSymbol` has no
wildcard, so a handler not in the list is not counted.

| family | check | flags | live: -O0..-O3 | folded: -O0 | folded: -O1..-O3 |
|---|---|---|---|---|---|
| `explicit` | `if (i >= n) __builtin_trap();` — live: `n` from the caller; folded: `i & 15` against 16 | none | PRESENT | PRESENT | LOST |
| `trap` | `local[i]`; folded: `local[i & 7]` | `-fsanitize=array-bounds -fsanitize-trap=array-bounds` | PRESENT | PRESENT | LOST |
| `ubsan` | the same | `-fsanitize=array-bounds` | PRESENT | PRESENT | LOST |
| `local` | the same | `-fsanitize=bounds -fsanitize-trap=bounds` | PRESENT | PRESENT | LOST |

The cells are `bounds-<family>-live<O>` and `bounds-<family>-folded<O>`.

Every folded cell's first zero at -O2 is `EarlyCSEPass`. The control is a check
against a length returned by a function in another unit. Under
`-fsanitize=bounds` the local-bounds checks are inserted by `BoundsCheckingPass`
**after** the first checkpoint, at -O0 as well: `bounds-local-live-O0` reads
1 → 2 call sites. The extractor counts them like any other; it does not know
which check came from where.

Each subject is the single-guard shape on purpose. The live-branch test is per
unit, so a function with a second live branch keeps a folded check counted, and
nothing here measures that case except as the known PRESENT-ward risk
`properties.json` already lists. The fixture also does not separate a check
removed because the compiler proved it redundant from one removed for a wrong
reason: every LOST above is the first kind.

### Validation on the path: `ir.dominating-call`

The question is not whether the validator is called but whether it is called on
every path to the place that needs it, so the extractor builds a
`DominatorTree` for the unit at each checkpoint.

- **The use** is every call site, in the subject, to a symbol in
  `OBS_USE_SYMBOLS`, in a block reachable from the entry. **The validated value**
  is that call's argument `OBS_USE_ARG`.
- A validator call counts for a use when its argument `OBS_VALIDATOR_ARG` is the
  same value **and** it dominates the use instruction. Same value means the same
  SSA value after pointer casts are stripped, with one look-through: a load from
  a stack slot that is written exactly once and whose address goes nowhere else
  is read as the value stored there. That is what lets -O0, where clang spills
  every parameter and reloads it before each call, bind at all; a slot written
  twice is not looked through.
- A use in an unreachable block is excluded and counted as `unreachableUses`,
  because LLVM's dominance query answers "dominated" for any unreachable use.
- The number compared is the count of dominated uses, and it is **zero unless
  every use is dominated**.

When a property that held at the first checkpoint stops holding, the verdict
separates three things:

| | state | why |
|---|---|---|
| the use is gone | `NOT_APPLICABLE` | there is no longer a path that needs the validation; `completesTheCheck: false` |
| the validator is gone | `LOST` | `validator-call-removed` |
| both are there, no domination | `LOST` | `validator-moved-off-path` — the case a call-site count cannot see |

| subject | -O0 | -O1 | -O2 | -O3 | at -O2 |
|---|---|---|---|---|---|
| `validated` — the validator gates the use | PRESENT | PRESENT | PRESENT | PRESENT | |
| `validated_then_sunk` — const validator, result used only when `strict` | PRESENT | LOST | LOST | LOST | sunk into the branch by `InstCombinePass`; call sites 1 → 1 |
| `validated_ignored` — pure validator, result ignored | PRESENT | LOST | LOST | LOST | deleted by `EarlyCSEPass` |
| `validated_use_folded` — the use is behind a gate that folds to 0 | PRESENT | NOT_APPLICABLE | NOT_APPLICABLE | NOT_APPLICABLE | use removed by `IPSCCPPass` |
| `validated_inner` — inlined into its only caller | PRESENT | NOT_APPLICABLE | NOT_APPLICABLE | NOT_APPLICABLE | unit gone |
| `validated_by_assert` — `assert(validate(x))` | PRESENT | PRESENT | PRESENT | PRESENT | |
| `validated_by_assert` with `-DNDEBUG` | ABSENT | ABSENT | ABSENT | ABSENT | validator never in IR |
| `validated_on_one_branch` | ABSENT | ABSENT | ABSENT | ABSENT | present, not dominating |
| `validated_after_use` | ABSENT | ABSENT | ABSENT | ABSENT | present, not dominating |
| `validated_wrong_value` — validator checks another variable | ABSENT | ABSENT | ABSENT | ABSENT | `unboundUses` 1 |
| `validated_dead_use` — the only use is unreachable | NOT_OBSERVED | NOT_OBSERVED | NOT_OBSERVED | NOT_OBSERVED | no use to ask about |

`validated_then_sunk` is the load-bearing row. The same function read by
`ir.required-callee` with the same symbols (`validate-sunk-as-count`) is PRESENT
at every level, because the call is still there.

ABSENT from either new extractor carries **`VG-PROP-004`** ("a declared security
property was not established at the first IR checkpoint"). A must-survive
property that was never there is not a clean build, and
`compiler/schema/emit-observation.mjs` refuses to write a must-survive record that
ends ABSENT with no finding naming it. The other three extractors still emit no
finding for ABSENT with a held control; that is left alone so that their records
stay byte-identical (re-measured: the 26 matrix and 12 dual-channel records,
`context` aside, and the 26 matrix objects), and it is a gap rather than a
decision.

Neither new extractor runs the memory-object test, and their records say so:
`verdict.memoryObjectDiscriminatorEnabled` is `false` for them whatever
`OBS_DISABLE_MEMOBJ_DISCRIMINATOR` says, and `check-properties.py` grades that
field on every record.

#### The control rule for a dominance property

A count's control shows that the oracle can still see an effect. A dominance
query has a second way to fail that such a control cannot catch: answering
"dominates" too often — comparing blocks instead of instructions, or a query
that always says yes. Either makes the subject read PRESENT and a positive
control hold. So the rule has two halves, checked with the same query at the same
checkpoints, and `control.held` is their conjunction (`control.positiveHeld` and
`control.negativeHeld` say which half failed):

- **positive** (`OBS_CONTROL_FN`) — an opaque validator, external and not
  inlinable, dominates a use the compiler cannot elide, an external sink. Every
  use must read dominated at both checkpoints and at every after-pass
  observation.
- **negative** (`OBS_NEGATIVE_CONTROL_FN`) — the same two opaque calls, the use
  first and the validator after it in the same block, on the same value. At both
  checkpoints the unit is there, the use is reachable, the validator is called
  on the used value (`unboundUses` 0, so the answer is about position and not
  about binding), and the use reads **not** dominated. At every after-pass
  observation in between, the unit's dominated-use count must stay 0. Only that
  count is read there, so an observation at which the validator or the binding
  had briefly gone would also read 0. No cell here produces one.

If either half fails, `control.held` is false, the record carries `VG-PROP-003`
and `completesTheCheck: false`: BROKEN, exit 3, never clean. The cells that show
each piece is load-bearing:

| cell | breaks | result |
|---|---|---|
| `pc-dom-by-block-O2` | `OBS_DOMINANCE_BY_BLOCK=1` | the subject `validated_after_use` reads **PRESENT**; `negativeHeld: false` and `VG-PROP-003` are what refuse it |
| `pc-dom-negative-dominated-O2` | a negative control whose validator dominates | `negativeHeld: false` |
| `pc-dom-negative-unbound-O2` | a negative control whose validator checks another value | `negativeHeld: false` — undominated because unbound proves nothing |
| `pc-dom-wrong-use-arg-O2` | `OBS_USE_ARG=5` | nothing binds; both halves fail |
| `pc-dom-wrong-validator-O2` | a validator symbol nothing calls | ABSENT, `control.held: false` |
| `pc-dom-wrong-use-O2` | a use symbol nothing calls | NOT_OBSERVED, `control.held: false` |
| `pc-dom-missing-subject-O2` | a subject not in the unit | NOT_OBSERVED |
| `pc-dom-no-negative-control-O2`, `pc-dom-bad-index-O2`, `pc-dom-no-use-symbols-O2`, `pc-dom-negative-is-control-O2` | no negative control; `OBS_USE_ARG=first`; no `OBS_USE_SYMBOLS`; the negative control named as the positive one | refused: no record, `observe.sh` exit 3, the reason on stderr |

The audit and bounds properties have the matrix's usual three: wrong symbol,
removable control, missing subject (bounds has the first two).

### What these three do not measure

- **clang-18 at -O0..-O3 on x86-64 only.** No gcc, no LTO, no C++, no other
  target.
- **Indirect calls** are not counted by any of the three, as everywhere here.
- **A validator or audit call that is inlined** reads as removed. Measured for
  `audit_stubbed`, whose body is empty. Not measured for a validator with a real
  body that is inlined into the subject: the check would still run, as inline
  code, and this extractor would report LOST. The policy has to name a symbol the
  compiler cannot inline.
- **Binding** looks through one shape only, the single-assignment stack slot. A
  validator called on `(long)x` while the use takes `x`, or on a field while the
  use takes the struct, is unbound and reads ABSENT or LOST.
- **The validator's result is not followed.** It has to run on every path to the
  use; whether its answer gates anything is not looked at.
- **`NOT_APPLICABLE` for an inlined subject** reuses the matrix's module-wide
  rule. For `ir.dominating-call` it counts validator call sites, and the fixture
  holds several subjects that call the same validator, so `validate-inlined` is
  NOT_APPLICABLE without having checked that the caller's copy dominates
  anything. The reason string says so.
- **-O0 observes little in between.** Every function is `optnone`, so the
  after-pass callback sees only the required module passes (3 observations per
  cell here, 14 under `-fsanitize=bounds`). The two checkpoints are read in full
  at every level; the checker refuses any record with zero after-pass
  observations.

## The LTO backend (2026-12-07)

Until 2026-12-07 the two checkpoints were the `PipelineStart` and
`OptimizerLast` extension points, and the LTO backend pipelines invoke neither,
so every envelope cell with `lto=full-backend` or `lto=thin-backend` was
declared broken in advance. The observer now also registers where the backend
does stand, measured on LLVM 18.1.3:

| Pipeline | pre-opt checkpoint | post-opt checkpoint |
|---|---|---|
| compile (unchanged) | `PipelineStart` | `OptimizerLast` |
| full LTO backend, every level | `FullLinkTimeOptimizationEarly` | `FullLinkTimeOptimizationLast` |
| ThinLTO backend, `-O1` and up | `PipelineEarlySimplification`, only when `PipelineStart` did not fire, and only in the module that defines the subject | `OptimizerLast` |
| ThinLTO backend, `-O0` (since 2026-12-11) | the before-pass callback of the first module pass, only when no extension point scheduled a pre-opt observer, and only in the module that defines the subject | the after-pass callback of every module pass; the record is rewritten each time, so the last write is the one after the last pass |

`buildThinLTODefaultPipeline` returns at `-O0` before invoking any extension
point. Until 2026-12-11 that left nowhere to stand, and those three cells were
declared broken with the reason `thin-backend-O0-invokes-no-extension-point`.
See [The ThinLTO backend at `-O0`](#the-thinlto-backend-at--o0-2026-12-11) for
how they are read now.

lld runs the plugin's registration once per backend, so a ThinLTO link gives
every module a session of its own writing to one `OBS_OUT`. The pre-opt
checkpoint selects the module holding the subject's definition and the other
sessions write nothing. The record's `module` is that object's name (`target.o`)
under ThinLTO and `ld-temp.o` under full LTO, and `build-envelope.py` and
`check-envelope.py` both refuse a backend record whose module is not the one its
mode implies.

Three harness decisions in `observe-config.sh`, each forced by a measured
failure:

- **`opaque.c` is compiled native, not as bitcode.** As bitcode the backend
  inlined `deny_and_abort`, and the authz control read 0 effect sites under thin
  `-O2`. That measured LTO dissolving the fixture, not LTO acting on the
  property.
- **The control function is exported** (`--export-dynamic-symbol`). Without it
  whole-program LTO internalised the control, inlined it into `main` and deleted
  it, and every full-backend `-O2` cell failed its control. The subject is not
  exported, because its disappearance is the effect being measured.
- **The subject's object is linked first.** With the glob order the subject's
  module was linked last. A mutant with the module gate removed then left the
  subject's record behind anyway and passed `check-envelope.py`. Linked first, a
  broken gate leaves a record about `main.o`, and that is refused (measured:
  `check-envelope.py` exit 2 on the same mutant).

Result of the full envelope run on 2026-12-07 (`node
compiler/envelope/envelope-pipeline.mjs`, exit 0): 74 cells, 67 graded,
3 unsupported, 4 broken. Before the change it was 58 / 3 / 13. The 58 cells that
were already graded read the same as with the old plugin, digests aside.
Fragility is 0.293, 17 of 58 eligible cells. What the backend adds:

- `-O0`, full backend: PRESENT for all three subjects.
- `-O2`, full backend: NOT_APPLICABLE for all three subjects. The subject is
  inlined into `main` and has no unit of its own. Not one of these cells is
  eligible, so they move no fragility number.
- `-O2`, ThinLTO backend: `ndebug-guard` PRESENT. `erasure` and `authz-folded`
  are ABSENT, because the prelink compile had already removed the effect
  (LOST at `IPSCCPPass` / `DSEPass` in the prelink cells). The backend had
  nothing left to remove.

The graded envelope, its grade table and the fragility text are kept in
[`data/`](data/), so `compiler/driver/test/derive-fallback-table.test.mjs` reads
a real measured envelope without the lab. Re-measuring replaces them.

### The ThinLTO backend at `-O0` (2026-12-11)

The `-O0` backend invokes no extension point, but two other things still happen
there. Measured on LLVM 18.1.3 with a lab probe plugin that printed every
extension-point invocation and every pass-instrumentation callback, on the
`erasure` fixture linked as `observe-config.sh` links it:

- lld runs the plugin's registration once per backend module (twice here,
  `target.o` and `main.o`) and hands it a `PassBuilder` whose instrumentation
  callbacks are set;
- no extension-point callback is invoked, not one of the six module-level ones;
- the before-pass and after-pass callbacks fire for the backend's seven module
  passes: `VerifierPass`, `WholeProgramDevirtPass`, `LowerTypeTestsPass` twice,
  `EliminateAvailableExternallyPass`, `GlobalDCEPass`, `VerifierPass`.

So the observer takes both checkpoints from those callbacks in a pipeline whose
construction scheduled none of its pre-opt observers. The pre-opt reading is the
module as the first pass receives it. Nothing tells a callback that a pass is the
last one, so the post-opt reading is taken after every module pass and the record
is rewritten each time. The module gate is the ThinLTO backend's own: only the
module holding the subject's definition is selected, and the subject is linked
first, so a broken gate leaves a record about `main.o`.

Every other pipeline schedules a pre-opt observer and is read exactly as before.
On the full envelope the 67 records the old plugin writes are identical to the new
plugin's, `context` aside and evidence digests included. The three new records:

| subject | module | after-pass observations | subject effect | control | state |
|---|---|---|---|---|---|
| `erasure` | `target.o` | 7 | 1 → 1 | held, 1 → 1 | `PRESENT` |
| `authz-folded` | `target.o` | 7 | 1 → 1 | held, 1 → 1 | `PRESENT` |
| `ndebug-guard` | `target.o` | 7 | 1 → 1 | held, 1 → 1 | `PRESENT` |

`check-envelope.py` now holds each of these against the thin-prelink `-O0` cell of
the same source. At `-O0` the thin link imports nothing and the backend has no
pass that edits a function body, so the backend's first checkpoint must read the
effect count the prelink compile's last checkpoint left in the bitcode, its last
checkpoint must read the same count, and the two states must agree. The rule was
written before the first reading existed.

The linked executable is byte-identical with and without the plugin for all three
cells; two plugin-free links agree, and a link with one more exported symbol does
not. `test-link/thin-backend-o0.test.mjs` links the three cells through
`observe-config.sh` and asserts all of the above. It needs clang-18, an lld and
the built plugin, and fails rather than skips without them. ci.yml runs it in the
`native-plugins` job.

Two mutations were measured, each on the full envelope and on that test:

| mutation | envelope | `check-envelope.py` | link test |
|---|---|---|---|
| the before-pass registration removed | the three cells `BROKEN_MEASUREMENT` (the link succeeds and no record is written) | exit 2, three disagreements | 9 of 13 fail |
| the module gate removed (`RequireSubject`) | all six thin-backend cells `BROKEN_MEASUREMENT`: their record names `main.o` | exit 2, six disagreements | 9 of 13 fail |

Two things changed with it. A compile under `-Xclang -disable-llvm-passes -S
-emit-llvm` builds no pipeline but runs the IR printer as a pass, so the plugin
now writes a record there whose checkpoints straddle that one pass (one
observation, nothing optimised). Before, it wrote none. The same compile with `-c`
runs no pass and still writes none. And because a link that dies part way now
leaves a well-formed record of an earlier pass, `build-envelope.py` no longer
grades a record from a cell whose toolchain exited non-zero. No cell in the
envelope had both, so no cell moved.

Result of the full envelope run on 2026-12-11 (`node
compiler/envelope/envelope-pipeline.mjs`, exit 0): 74 cells, 70 graded,
3 unsupported, 1 broken (the `pce2` control, by design). Fragility is 0.279,
17 of 61 eligible cells. The three new cells are eligible and all hold.

## What this component does not do

- It stops at the end of the IR optimiser. At `-O1` this fixture's wipe survives
  every checkpoint here and is dropped later; that is a scope limit, and
  `erasure-O1` records `PRESENT` for exactly that reason.
- It reads no object file, no link, and no command line. Every `must-not-appear`
  property is therefore at most partial, and the `must-originate-from`,
  `must-be-configured` and `must-remain-unobservable` kinds have no
  implementation at all. `compiler/schema/properties.json` says so per property
  rather than leaving it to be inferred.
- It counts no indirect call. `getCalledFunction()` returns null for one, so a
  wipe or a deny path reached through a function pointer reads as absent — a
  visible false positive rather than silence, which is the direction chosen
  everywhere an unknown had to be resolved.
- The metadata channel is read at the two endpoints only. There is no
  pass-by-pass history for it, so `dualChannel` can say *that* an annotation went
  but never *which pass took it* — `passHistory` and `firstZeroTransition` are
  the structural channel's alone. The record says so rather than leaving the
  asymmetry to be noticed.
- `ANNOTATION_ERASED_EFFECT_SURVIVED` is demonstrated by one mechanism
  (unreachable-code elimination removing the block an annotation lives in). Two
  other routes to it were tried and **do not exist** in the middle end — see the
  measured note above. No claim is made about how often the cell occurs in real
  code.

## The ladder: what exposure a build actually compiles under

The fallback lookup keys a measured envelope by a nominal six-axis config key
(`cc`, `freestanding`, `lto`, `ndebug`, `opt`, `target`). Run this driver's own
`normalise` and `driverConfigAxes` over `-O2`, over `-O2 -D_FORTIFY_SOURCE=3`,
over `-O2 -fno-builtin-memset` and over `-O2 -ffast-math` and the same key comes
back for all four — so a cell measured under one is quoted for the others.

The ladder is a small graded specimen compiled *separately* under the real
build's own flags. Which of its rungs survived is a measured index of what that
invocation's optimiser does to property-shaped code, and two builds whose
frontiers differ are two exposures whichever key they share.

```sh
bash    compiler/llvm-pass/tools/make-ladder.sh              # writes the specimen
bash    compiler/llvm-pass/scripts/run-ladder.sh O2 -O2      # one exposure, twelve observations
python3 compiler/llvm-pass/scripts/build-ladder-frontier.py  # assembles; grades nothing
python3 compiler/llvm-pass/scripts/check-ladder.py           # grades health; 0 / 2 / 3
```

Same split as `run-matrix.sh` / `check-matrix.py`: the runner decides nothing,
the assembler grades nothing, and comparing two frontiers belongs to neither —
that is `compiler/envelope/frontier-match.mjs`. Its own lab
(`~/vg-lab/llvm-pass-ladder`), and no new C++: the twelve rungs are configured
through the `OBS_*` names the observer already reads.

**It never fills or chooses a cell.** A ladder reading is a measurement of the
ladder, not of the user's program, so it can refuse a quotation and nothing
else. Measured limits, clang 18.1.3 on 2026-08-17: `-O2`, `-O3` and `-Os` are
indistinguishable to these rungs, and so are `_FORTIFY_SOURCE=2` and `=3` — what
is separated is fortification on from off. A command line carrying an LTO token
is refused at measurement time rather than measured, because the observer does
not reach the LTO backend. (2026-12-07: the observer now reaches the backend in
the envelope (see "The LTO backend" above). The ladder's runner was not changed
and still refuses an LTO token, so this sentence still describes the ladder.)
