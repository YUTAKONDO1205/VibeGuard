# compiler/eval/comparison — lane CMP, the nine systems of §23.2

Runs the nine comparison systems named in the design plan section 23.2 over one fixture
set and records, for each, **what it reported** and **what it cannot report by
design**.

The second half is the reason this directory exists. Five of the nine arms
answer a question that is not "did this security property survive the build",
and a table that only recorded their verdicts would rank them badly at a
question nobody built them for. Every arm therefore carries a `cannotReport`
list in `arms.mjs`, and those lists are statements of scope, not of quality.

**Nothing here is scored against anything else.** No arm record carries a
`score` or `rank` field, in the registry or in any emitted cell, and there is no
total and no "best". (The words appear in `arms.mjs` prose only, saying that
ranking is not done.)

## Running it

```sh
node compiler/eval/repro/run-repro.mjs --work DIR --only comparison
```

builds the observer, lays the fixtures out under `DIR` from `../repro/cases`,
runs this harness and compares the result with `../repro/expected/comparison.json`.
The harness by itself:

```sh
node compiler/eval/comparison/run-comparison.mjs --observer libPropertyObserver.so          # 4 opt levels, 48 cells
node compiler/eval/comparison/run-comparison.mjs --observer libPropertyObserver.so --quick  # -O0 and -O2 only
```

Flags are `--observer`, `--fixtures`, `--out`, `--repo`, `--cli`, `--work`,
`--cc`, `--opt` and `--alive-tv`. What a run uses when one is not given:

| | |
|---|---|
| observer plugin | none: `--observer` is required. A missing file is exit 4, and so is one that does not find the loss in `erasure` at -O2. Until 2026-12-22 the default named one machine's build directory |
| fixtures | `$LAB/fixtures` |
| results | `$LAB/_results-wave2/comparison/comparison.json` |
| analyser (arm ①) | `apps/cli/dist/index.js`, written by `npm run build`; not there → exit 4 |
| scratch | `$LAB/_work/cmp-run` (wiped each run) |
| alive-tv (arm ⑥) | `alive-tv` on `PATH`; not found → arm ⑥ is `UNSUPPORTED` / `TOOL_ABSENT` in every cell |

`$LAB` is the `LAB` environment variable. With neither the flag nor `LAB` set,
the run is refused with exit 4 before anything is written; until 2026-12-07 the
default was the literal string `$LAB/...` and a run without the flags created a
directory named `$LAB` wherever it was started (`../lib/lab.mjs`).

Linux only: it drives `clang-18`, `scan-build-18`, `checksec`, `strings`,
the LLVM pass plugin and `alive-tv`, and, for arm ⑨, the C driver, its
`make-pin` tool, `tar` and `beyond/cli/beyond.mjs` from the same checkout.

## The one rule about input

**Every arm in a cell sees the same bytes, the same `-O` level and the same
mitigation flags.** A cell is `(fixture, compiler, opt, mitigation)`; the arms
are run inside it, not alongside it. An arm that was handed an easier input and
came out looking better has not been compared with anything.

The mitigation axis needs one piece of care that is easy to get silently wrong:
`-s` is a link-time strip, and passing it to `-c` makes clang warn about an
unused argument and change nothing. `flagPhase()` routes it to the link step
only. Without that, the `notappear` mitigation axis would be a no-op while the
cell was still labelled `mit-on` — a fabricated comparison with a plausible
label.

## The nine arms

| # | arm | here | layer |
|---|---|---|---|
| ① | current VibeGuard | runs | source |
| ② | Clang Static Analyzer | runs | source/AST |
| ③ | Clang warnings | runs | source/AST |
| ④ | binary strings scan | runs | artifact |
| ⑤ | hardening checker (checksec) | runs | artifact |
| ⑥ | Alive2 | runs (needs `alive-tv`, see below) | IR, the pair ⑦ writes |
| ⑦ | compiler-side pre/post IR only | runs | IR, two endpoints |
| ⑧ | compiler-side pass-level tracking | runs | IR, every boundary |
| ⑨ | Beyond integrated (`beyond/` over the driver) | runs | build, package, deployment + ⑧'s compile reading |

### The two absence codes stay apart

`TOOL_ABSENT` — the arm is real and runnable, and the host that ran the lane
did not have it. **A fact about the machine.** Arm ⑥ on a host with no
`alive-tv` says this in every cell.

`SUBJECT_ABSENT` — there is no implementation to point the runner at, and no
installation would fix that: **the comparison subject does not exist yet.**
Arm ⑨ carried this code until 2026-12-11, when `beyond/` was added at the
repository root. No arm carries it now. The code stays for the next arm that
needs it.

Collapsing both into one "unavailable" would destroy the only information the
distinction carries — that one is a gap in our setup and the other is a gap in
the world.

Until 2026-12-11 arm ⑥ was recorded as `TOOL_ABSENT`, with the reason
"building it needs z3 plus an LLVM build". That reason was wrong for the tool
this arm uses. Alive2's `opt`/`clang` plugins need an LLVM built with
exceptions; the standalone `alive-tv` needs only RTTI, which Ubuntu's
`llvm-20-dev` has.

### Building alive-tv

Alive2 `v20.0` (commit `c0f5434f`), Ubuntu 24.04, about a minute:

```sh
apt-get install llvm-20-dev clang-20 libz3-dev libzstd-dev re2c cmake ninja-build
git clone --depth 1 --branch v20.0 https://github.com/AliveToolkit/alive2
cmake -S alive2 -B alive2/build -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_CXX_COMPILER=clang++-20 -DLLVM_DIR=/usr/lib/llvm-20/lib/cmake/llvm \
  -DBUILD_LLVM_UTILS=ON -DBUILD_TV=OFF
ninja -C alive2/build alive-tv
```

`BUILD_LLVM_UTILS=ON` is what defines the `alive-tv` target. Without
`libzstd-dev` the configure step fails on `zstd::libzstd_shared`. The run
records the binary's path, the LLVM it names and its sha256 under
`host.toolVersions["alive-tv"]`, because `alive-tv --version` says nothing
about Alive2 itself.

### ⑥ Alive2 is complementary, not a competitor

The plan states the relationship explicitly and this lane holds to it. Alive2
asks *was this transformation a refinement of its input* — functional
translation validation. This work asks *which pass removed this defence*.

Those are different questions, and the interesting fact is that they can both
answer "fine" about the same event: **deleting a dead store to a secret buffer
is a correct optimisation.** Alive2 is right to pass it. The property is gone
anyway. That is the gap the pass-level arm exists to name, and it is not a
deficiency of Alive2 — "security property" is not a term in its specification.

So arm ⑥ never emits a property state. Its cell verdict is `OUT_OF_SCOPE` when
`alive-tv` decided both the subject and the control (`REFINES` or
`DOES_NOT_REFINE`), and `VERIFICATION_INCOMPLETE` otherwise. The per-function
words are under `refinement`: Alive2's four outcomes, read by
`lib/alive-tv.mjs` and checked against `alive-tv`'s own Summary counts. No
verdict in this lane ranks ⑥ against anything.

**It reads the pair ⑦ wrote**, `pre.ll` and `post.ll` in the cell, so it sees
the same bytes by construction, not by a second compile that could differ.
Those bytes are clang-18 IR, parsed by the LLVM 20 that `alive-tv` is built
against; Alive2 publishes no tag for LLVM 18.

**TBAA, and why the second reading is one-sided.** Alive2 refuses a *source*
function carrying `!tbaa` ("Unsupported metadata: 1") and drops the same
metadata from the target without comment. clang attaches TBAA to scalar
accesses from `-O1` up, so at `-O1` and above most source functions were
refused before anything was compared. When that happens the arm runs
`alive-tv` again on `pre.tbaa-stripped.ll` — `pre.ll` with the TBAA
attachments removed, kept in the cell — against the unchanged `post.ll`. TBAA
adds undefined behaviour, so the stripped source is *more* defined, and a
target that refines it refines the original too: a `REFINES` carries over. A
`DOES_NOT_REFINE` does not, because the target may rely on the aliasing
assumption that was taken away. It is recorded as `strippedVerdict` beside the
unchanged `ALIVE2_ERROR`, never as a counterexample. Each role's `reading`
says which run decided it.

**Measured blind spot.** Every run repeats it as the scope record
`alive2-stack-store-between-calls`: a `memset` of a stack buffer, between two
external calls that both receive the buffer, removed by hand, reads `REFINES`;
the same removal on a global buffer reads `DOES_NOT_REFINE` (the positive
control below). Every wipe in this fixture set is on a stack buffer, so here a
`REFINES` is not evidence that the wipe was dead. Why Alive2 reads the stack
case that way was not established, and this README does not call it a bug.

### ⑨ Beyond integrated asks a different question from ⑧, and reads ⑧'s answer

Arm ⑨ builds the cell again, through the C driver, inside
`beyond observe`. It compiles each source with the cell's compile flags and
links with its link flags. It then puts `app` in a tar and runs
`beyond package` on it, runs `beyond deploy-verify` on the built `app`, and
runs `beyond unify` with the cell's `observer.tsv` as the compile layer. The
policy is written into the cell (`host.beyond.policy`). It uses
`failOnIncomplete: false`, for the reason `beyond/README.md` gives: under
`true`, a link-only invocation exits 3.

**Its compile layer is ⑧'s log for the cell** — the same bytes, read again.
The driver's shipping compile loads no observer, and the driver's own
observation (`compiler/driver/lib/run.mjs`) is a separate invocation too. So
the reading always comes from a second compile of the same source with the
same flags. The flags are compared and recorded under
`binding.sameCompileFlags`. The source cannot be compared, because a driver
record names its sources without digesting them. Here both compiles read the
same file in the cell directory, and that is stated, not checked.

**A property state only when the chain holds.** ⑨ reports ⑧'s state only when
three conditions hold:

- the build, package and deploy layers are all `VERIFIED_CLEAN`;
- every artifact the build left was written, with those bytes, by a driver
  invocation whose record re-derives its digest;
- the flags match.

Otherwise it reports `VERIFICATION_INCOMPLETE`. Where the chain holds, its
column equals ⑧'s **by construction**. That is not agreement. A difference
there would be a defect in the join, not a finding about the property.

**The cells cannot show what it adds.** Every cell is an honest build, so its
build layer says `EXPLAINED` for every artifact in every cell. What the build
layer can tell apart appears only in the five harness controls below: a
post-link patch, a compile that goes round the driver, a stale deployment and
a record rewritten to cover a patch, against an honest build that must come
out clean.

## Vocabulary

Two vocabularies, kept apart. The first is
`compiler/schema/interfaces.md` §3 and **is not extended here**:

`PRESENT` · `ABSENT` · `LOST` · `REINTRODUCED` · `NOT_APPLICABLE` ·
`NOT_OBSERVED`

`ABSENT` (observed missing where the property had not yet been established) is
not `LOST` (observed missing where it had previously been present), and neither
is `NOT_OBSERVED` (no observation was made). The preprocessor fixtures are the
case that makes this matter: the defence is genuinely gone, and no pass did it.

The second says what happened to the *arm*, and never occupies a slot in the
first: `OUT_OF_SCOPE`, `UNSUPPORTED`, `VERIFICATION_INCOMPLETE`,
`NO_MARKERS_DECLARED`, `NO_PROPERTY_DECLARED`.

Attribution is a third axis, because "reports no loss" and "cannot report
where" are different: `ATTRIBUTED`, `NO_LOSS_TO_ATTRIBUTE`,
`NO_ATTRIBUTION_BY_DESIGN`, `LOSS_PRECEDES_WINDOW`, `NOT_OBSERVED`,
`UNSUPPORTED`.

## Controls

Every run writes a `controls` block, and no arm's output should be read without
it. All thirteen pass in the recorded run. The three for arms ② and ③ were added
on 2026-12-23 and are not among those thirteen. A control that does not pass, or
whose tool is not there, makes the exit code 3; the record is written either way.

**Positive.** `observer-fully-configured` — the fully configured observer on a
cell where the loss is known, expected to write a log, resolve both names,
report the subject `LOST` with a named pass and the control `PRESENT`.
`analyzer-reports-a-known-bug`, `scan-build-reports-a-known-bug` and
`warnings-report-a-known-warning` — arms ② and ③ on a file with a null
dereference and an unused variable, each expected to report it. Neither arm
reports anything in any cell of this matrix, which is also what a compiler that
fails to start reports.
`prepost-effect-visible-at-O0` — the endpoint comparator at `-O0`, where
nothing should be removed; an endpoint comparator that reported `LOST`
everywhere would look impressive and be worthless.
`alive2-refutes-a-removed-global-wipe` — arm ⑥ on a hand-made pair where a
`memset` of a global buffer between two external calls is removed; expected
`DOES_NOT_REFINE`. An arm that answers `REFINES` in every cell has to be shown
able to answer anything else. With no `alive-tv` it is recorded as skipped
(`TOOL_ABSENT`), not as passed.
`beyond-honest-build-explained` — `erasure` at -O2, three compiles and a link
through the driver and nothing else, expected `VERIFIED_CLEAN` with all four
artifacts `EXPLAINED`. Without it, the three arm ⑨ negatives below could pass
for a build layer that flags everything.

**Negative.** `checksec-discriminates` — the same sources linked hardened and
unhardened must produce different checksec output. If nothing in the harness
can change those bytes, then "they did not change" is not information.
Three for arm ⑨, on the same build as its positive control:

- `beyond-detects-post-link-patch`: the build script appends a byte to `app`.
  Expected exit 4, `app` `CHANGED_AFTER_BUILD`, the objects still `EXPLAINED`.
- `beyond-detects-compile-round-the-driver`: `main.c` is compiled with
  `clang-18` directly. Expected exit 2, `main.o` `UNEXPLAINED`, the rest
  `EXPLAINED`.
- `beyond-detects-stale-deployment`: the patched `app` is checked against the
  clean build. Expected exit 4, `BEYOND-DEP-001`.

Without a beyond/ checkout, all five arm ⑨ controls are recorded as skipped
(`TOOL_ABSENT`).

**Red.** Five demonstrations of the harness lying if a fence were removed:

- `red-missing-env-var` — `OBS_CONTROL_FN` unset. The compiler exits **0**, the
  plugin prints `refusing to install`, and **no log is written**. An harness
  that checked only `rc` would call this a clean measurement. The fence is
  "was the log produced", never the exit code.
- `red-subject-name-resolves-to-nothing` — `OBS_TARGET_FN=handle_requestX`.
  rc 0, a non-empty log **is** written, the control **is** `PRESENT`, `STATS`
  counts 650 passes — and none of it is about the subject. Only `SUBJECTRES`
  plus `tools/check-subject-resolution.mjs` (exit 2) separates this from a
  subject erased before the first boundary. Read as `NOT_OBSERVED`, never
  `LOST`.
- `red-prepost-subject-name-resolves-to-nothing` — the same trap in arm ⑦. A
  comparator that found no function and said `LOST` would fabricate a finding
  out of a typo. The weaker arm is fenced against the same lie as the stronger
  one; what separates them is attribution, not honesty.
- `red-strings-absence-needs-a-positive-control` — the oracle-control marker
  must be found in the same scan that reports other markers absent. A strings
  scan that finds nothing has two explanations, and only a found positive
  control removes one of them.
- `red-beyond-record-rewritten-to-cover-a-patch`: a byte is appended to `app`,
  then the link record's `sha256` for `app` is rewritten to the new bytes
  without resealing. A reader that trusted the field would call the patched
  binary explained. Expected: the record is refused, `app` is `UNEXPLAINED`,
  exit 2. This shows integrity, not authenticity: a writer who knows the
  digest rule can reseal the record.

**Scope.** Not pass/fail: `alive2-stack-store-between-calls`, above.

`rc = 0` is not evidence anywhere in this harness. Every step that should
produce a file is asked whether the file exists and is non-empty
(`produced()`), because a step that exits clean and produces nothing is a
failure with a good exit code.

One bug this discipline caught during development: `run()` originally used
`execFileSync`, which only returns stderr on the throwing path. The observer's
`refusing to install` goes to stderr *with rc 0*, so the red control silently
recorded an empty message and reported `passed=false`. It is `spawnSync` now.

## What the recorded run establishes, and what it does not

Recorded 2026-12-11, the first run with all nine arms: 48 cells, 6 fixtures ×
4 opt levels × 2 mitigation settings, `clang-18` only, `alive-tv` from Alive2
v20.0 on LLVM 20.1.2, 147 s wall. Full data in `comparison.json`. The run made
earlier the same day with arms ①–⑧ is kept beside it as
`comparison.2026-12-11-arm6.json`. Every claim below that was also made about
an earlier recorded run (2026-08-16, and that one) was recounted from this
run's cells and still holds.

Does establish, on this fixture set:

- arms ①–③ and ⑤ returned `OUT_OF_SCOPE` in all 48 cells — none of them emits a
  property state at all, in any configuration;
- arm ① is config-invariant, **measured** rather than assumed: one distinct
  report across all 8 cells of every fixture;
- arms ⑦ and ⑧ agreed on the property state in 48/48 cells, and arm ⑧ named a
  pass in the 8 cells where one was responsible while arm ⑦ named none in any
  cell. The agreement is on *state*; the whole difference is *attribution*, so
  agreement here is not cross-validation of either arm.
- arm ⑥ decided both the subject and the control in 37 of the 40 cells that
  declare a property (16 as given, 21 on the TBAA-stripped source) and said
  `REFINES` for every function it decided. In the 8 cells where arm ⑧ named
  the pass that removed the defence, arm ⑥ said `REFINES` for the subject in
  5 (`erasure` at -O2/-O3, `DSEPass`; `signedovf` at -O1..-O3, `IPSCCPPass`)
  and could not decide the other 3. That is the complementary relationship as
  data: the defence was removed by a transformation Alive2 accepts as correct.
- the 3 undecided cells are `nullcheck` mit-off at -O1..-O3. clang-18 marked a
  parameter of the optimised `process` `nocapture`, LLVM 18's spelling; this
  Alive2 reads only `captures(...)` and refuses the target. Respelling it
  `captures(none)` by hand made both functions read `REFINES`, but the lane
  does not respell the target, because the argument that makes the TBAA
  reading sound covers the source only.
- arm ⑨ held its artifact chain in 48/48 cells. In every cell, all four
  artifacts were `EXPLAINED` by four records that re-derived (0 refused). The
  package and the deployment matched, and the driver compiled `target.c` with
  the flags ⑧ observed. Its property state therefore equals ⑧'s in 48/48
  cells, and so does its first-loss pass. That equality is **by
  construction** (see above) and is a check of the join, not a second
  measurement.
- ⑨'s unified verdict was `VERIFIED_CLEAN` in 32 cells and `FINDINGS_PRESENT`
  in 16. All 16 carry `BEYOND-CMP-001` from the compile layer: the 8 `LOST`
  cells, and 8 `ABSENT` ones (`authz` mit-on, `configguard` mit-off). Four of
  those are `configguard`, whose property is `Must-Be-Configured`. A compile
  layer that raised findings for `must-survive` only, as `beyond/` did until
  the day of this run, would have reported them clean.
- all five arm ⑨ controls passed: the honest build was clean, the post-link
  patch was `EVIDENCE_MISMATCH`, the compile round the driver left `main.o`
  `UNEXPLAINED`, the stale deployment was `BEYOND-DEP-001`, and the rewritten
  record was refused.

Does **not** establish:

- anything about `gcc-13`. The manifests list it on the compiler axis; this
  lane fixed the compiler at `clang-18` so that every arm saw one toolchain,
  and arms ⑥–⑧ are clang-specific in any case.
- that a `REFINES` from arm ⑥ means a wipe was dead (the stack blind spot
  above), or anything about clang-18 semantics that LLVM 20 reads differently.
- that arm ⑨ adds anything on these cells. Every cell is an honest build, so
  its build layer could only say `EXPLAINED`. What it tells apart is in the
  controls, which are one fixture at one level, built five ways.
- that the source ⑧'s observer compiled is byte-identical to the source the
  driver compiled. Both read the same file in the cell directory, and no record
  digests it.
- generalisation beyond six small hand-written fixtures. These were built to
  make specific losses happen; they are not a sample of anything.
- that arm ⑦ is safe to use in place of arm ⑧. Two endpoints cannot see a loss
  that was later undone and will report `PRESENT` for a property that spent
  most of the pipeline deleted. No fixture here exercises that, so it is a
  known blind spot that this run did **not** measure.

## Run again from tracked files, 2026-12-22

Same machine, compiler, `alive-tv` binary and 48 cells, through
`../repro/run-repro.mjs`, with the fixtures, the analyser and the observer taken
or built from this tree.

**No difference from the 2026-12-11 run in any compared field**: the links, all
nine arms, the thirteen controls that run had and the one observation recorded
beside them (`alive2-stack-store-between-calls`), 48 rows per arm. The three new
controls for arms ② and ③ pass; they were first run on 2026-12-23, over the same
cells with the same result. So the counts in the
section above are the counts of this run as well. The run of 2026-08-16 had
seven of the arms, and those seven and the controls it had are the same too.

What was compared is listed in `../repro/lib/experiments.mjs`: verdicts,
attributions, finding and warning counts, the exit code of every `--analyze` and
`-Wall` compile and the headline of `scan-build`, the pass and its position, the
hardening `checksec` read, what `alive-tv` said of the subject and the control,
and ⑨'s layers and findings. The wall time was not compared: this run shared
the machine with other work.

It is one machine and one set of packages again. The agreement says that the
tracked files are enough to get these numbers, and nothing about another
toolchain.

## Files

| | |
|---|---|
| `arms.mjs` | the nine arms, their scopes, and the two vocabularies |
| `../../pass-instrumentation/observer/lib/observer-log.mjs` | reader for the `PropertyObserver` TSV (field lists transcribed from `History.h`, not guessed from a sample). Here until 2026-12-11; moved beside the observer when `beyond/` became its second reader |
| `lib/ir-effect.mjs` | arm ⑦'s endpoint comparator |
| `lib/alive-tv.mjs` | arm ⑥'s reader for `alive-tv` output, with the Summary fence and the one-sided TBAA reading |
| `test/` | `node --test compiler/eval/comparison/test/*.test.mjs`; the `alive-tv` outputs in it are recorded, not written |
| `run-comparison.mjs` | the runner. Arm ⑨ spawns `beyond/cli/beyond.mjs` from the same checkout (`--repo`); it imports nothing from `beyond/` |
