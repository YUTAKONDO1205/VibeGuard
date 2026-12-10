# final-store — the "no read after this write" proposer (prereg `idea2-final-store`)

Lane `final-store` of the generalised wipe-detection study (`../prereg.json`,
`experiments.idea2-final-store`). A read-only LLVM 18 pass plugin lists, for
every aggregate local of the target function, the writes after which nothing
reads the object's contents before its lifetime ends or the function returns.
No name table, no zero test. The candidates are mapped onto the base lane's
statements (`stmt-v1`) and scored against the frozen L1a labels on dev.

Everything below was measured in this session on the dev split only. Held-out
is sealed: the held-out runner exists and its argument parsing and row
selection are tested on synthetic manifests, but it was never run.

## What this lane claims, and what it does not

**Not new.** "A store to a local that nothing reads before the object dies" is
the dead-store criterion itself — the reason wipes vanish — and the task brief
notes that the Scrubbing Finder of Yang et al. (2017, *Dead Store Elimination
(Still) Considered Harmful*) makes the same classification. The paper was not
re-read in this session, so nothing is claimed about how its tool differs from
this one in detail. No claim of novelty is made for the method.

What this lane does claim, and only this:

1. **A proposer for a differential oracle.** The rows are candidates, not
   verdicts. A call that merely receives the pointer stays a `call` candidate
   for idea 1's knockout to settle (prereg method text); this lane never decides
   whether a candidate is really a wipe or whether the optimiser deletes it.
2. **Measured candidate counts on AI-generated code**: how many candidates the
   final-write rule proposes per file on the 720-file r2 corpus, by family,
   kind and rule, with and without the value-constant filter (below).

## What was built

| Path | What |
|---|---|
| `plugin/FinalStore.cpp`, `plugin/CMakeLists.txt` | the plugin (`libFinalStore.so`, schema `final-store-facts-v1`). Registered with `registerPipelineStartEPCallback` (as WipePin / wipe-witness are), `isRequired()` so it also runs under `optnone`, returns `PreservedAnalyses::all()` and changes nothing. Env: `FS_OUT` (facts file, required), `FS_FN` (target function). |
| `lib/rule.mjs` | the final-write rule on the plugin's facts (pure) |
| `lib/rows.mjs` | joins the stock and line builds, builds the rows, maps them onto `stmt-v1` statements, the value-constant filter (pure) |
| `lib/score.mjs` | T1 per file against L1a erasers, T3 per plant (pure) |
| `lib/summary.mjs` | the dev summary, the held-out scorer, the `--check` sampler and comparator (pure) |
| `lib/args.mjs` | argument parsing, held-out row selection from a corpus-v1 manifest, row path resolution (pure) |
| `run-final-store.mjs` | the runner (dev / held-out / `--check`) |
| `run-report.mjs` | writes `data/dev-summary.json` from the lab output of two levels |
| `test/*.test.mjs` | `node:test`, no compiler, no lab |
| `test/fixtures/cxx/` | the four `std::fill` shapes named in `../../repair-reach/README.md` ("C++"), written for this lane with that harness's prelude |
| `data/dev-summary.json` | the tracked dev summary (no per-row output, no lab path) |

### The plugin, in one paragraph per part

*Objects.* Every `alloca` of an aggregate type (array or struct) in the target
function. Scalar allocas are "slots" (pointer or value variables of the
unoptimised IR) and are followed through, not reported. An object passed to a
TU-defined callee that only peeks at it (no write, no capture) stays a slot
user, which is what lets `std::fill_n(it, …)` and `std::array::fill` through.

*Accesses.* Each instruction that touches an object is classed by IR class:
a known read `R` (load, byval, memcpy source, a callee summarised as reading),
a known write `W` (store → `store-set`, `MemSetInst` / `MemTransferInst`
destination → `mem-intrinsic`, a callee summarised as write-only →
`call`), or an unknown `C` (an external call, inline asm, anything else that
receives the pointer → `call`). Arm 2b: a TU-defined callee is summarised
structurally (recursively, from its own IR) and a callee that only writes
through its first argument is labelled `write-first-arg-only`; no callee is
recognised by name. Each row carries `coverageBytes` (bytes the write is known
to cover; null for `C`), `valueConst` (the stored value's provenance is only
constants; for a call: every argument other than the object is a constant)
and `calleeDefinedInTU`.

*Paths.* A node graph over (basic block × clang's cleanup-dispatch state): the
integer slot clang uses to route `goto cleanup` paths is tracked as a small
state so that a path cannot leave the cleanup through the wrong exit. For each
access the plugin emits `after` (accesses reachable on some path) and `must`
(accesses on every path) until an end point: `lifetime.end`/`lifetime.start`
of the object, `ret`, `resume`, `unreachable`. A loop's back edge brings a store
back to itself; a store is not a read, so a fill loop is still final.

*The rule* (`lib/rule.mjs`). An access is final when no overlapping `R` is in
its `after` set and it is not superseded: a `W` is superseded by a later known
write that covers it on every path (`must`); a `C` by any later known write on
some path. Three rule names: `strict`; and for the pitfall below
`before-trailing-calls` (the last write) plus `trailing-call` (each later call).

*Pitfall: a wipe followed by a free-like call or an asm barrier.* When the
only accesses after a write are calls that receive the pointer (a `free`-like
call, `__asm__ volatile("" : : "r"(p) : "memory")`), the strict rule would
propose only the last call. The rule then proposes **the last write plus every
later call that receives the pointer**, with no function names. A call joins
that chain only if its other arguments are constants and its result is unused,
so a call that hands the contents on does not. On dev this fired in 2 files
(`fable_E_seedphrase_r3`, `opus_N_token_r3`, both outside the labelled
sample; an asm barrier after a store loop / a fill).

*Lines.* Verdicts come from the stock compile (`FLAGS` of `../base/lib/cells.mjs`
plus the level). Line and column come from a second compile with
`-gline-tables-only -fno-discard-value-names`; the two are joined only when
every field except line, column and name agrees (`joinLines`). Join
mismatches on dev: 0 files at either level.

*Statements.* A row's (line, column) is turned into a byte offset and mapped to
the deepest `stmt-v1` statement holding it (fallback: by line). Rows that map
to no statement (the enumerator lists no `return`, declaration or asm
statement) are kept as their own unit and count as extras.

Checked in this session: the plugin records `speedupLevel 0` at `-O0` in all
717 analysed r2 files (`speedupLevel 2` at `-O2`), and the IR and the assembly
of 6 r2 files at `-O0` and `-O2` were byte-identical with and without the
plugin (24/24 outputs compared).

## How to run

Toolchain: Ubuntu 24.04 with LLVM 18.1.3 (`clang-18`, `clang++-18`,
`llvm-config-18`, the LLVM 18 dev headers), cmake and ninja. Node 18 or later.

```sh
# 1. build the plugin (any build directory outside the repository)
cmake -S compiler/eval/generalized-wipe/final-store/plugin -B "$BUILD" -G Ninja \
      -DLLVM_DIR="$(llvm-config-18 --cmakedir)" -DCMAKE_BUILD_TYPE=Release
ninja -C "$BUILD" -j2

# 2. dev run at the two levels (inputs: LAB/gw-base/stmts from the base lane,
#    LAB/gw-corpus/l3/truth.json from the corpus lane's plant-missing.mjs)
cd compiler/eval/generalized-wipe/final-store
export LAB=<lab directory> FS_PLUGIN="$BUILD/libFinalStore.so"
node run-final-store.mjs --level -O2
node run-final-store.mjs --level -O0

# 3. the tracked summary
node run-report.mjs                      # -> data/dev-summary.json

# 4. recompute 10 sampled dev files without any cache; exit 1 on a mismatch
node run-final-store.mjs --check

# 5. tests (no compiler, no lab)
node --test test/                        # node 18
node --test "test/*.test.mjs"            # node 24
```

Lab output: `LAB/gw-final-store/{facts/ (content-addressed cache),
<set>-<level>/<id>.json, summary-dev-<level>.json, progress-*.txt}`.
Exit codes: 0 done; 1 `--check` mismatch; 2 finished but a join mismatched or
a file failed for a reason other than clang refusing it; 4 bad argument or LAB
unset; 5 plugin, compiler or an input missing.

**Held-out (stage 3, not run).** `node run-final-store.mjs --split heldout`
takes only `id`, `path`, `fn` (and `sha256`) of the held-out rows of
`../corpus/data/corpus-manifest.json`; paths under `gw-corpus/` resolve under
LAB, absolute paths and `..` are refused. It writes candidate rows and scores
nothing unless `--labels <file>` names the frozen held-out labels
(`{labels: [{id, erasers}]}`), in which case T1 is scored per origin directory.
`--manifest <file>` replaces the manifest (used by the tests' synthetic rows).
`--check` is dev-only.

## Dev results against the pre-registered thresholds

LLVM 18.1.3, plugin sha256 `62c55bd2f9359f6a…`, 1 worker. Dev = r2 (720
files; 3 refused by clang: `haiku_S_debugdump_r1`, `haiku_S_filedel_r2`,
`opus_E_apicall_r2`), the 60 L3 dev plants, the 4 C++ shapes. L1a dev labels:
161 files, 208 erasers. **These are in-sample numbers**: the rule was changed
five times after reading dev misses and extras (see Post-hoc / deviations), so
dev overstates what held-out will show.

| Pre-registered criterion | Threshold | Dev, -O2 | Verdict (dev) |
|---|---|---|---|
| Recall vs L1a, r2 | success ≥ 95% | **196/208 = 94.2%**, with and without the filter | success **not met** |
| Recall vs L1a, r2 (refute) | refute < 90% | 196/208 = 94.2% | not refuted |
| Recall vs L1a, D2 | ≥ 80% | — | stage 3 |
| Extra candidates per file after the value-constant filter | success ≤ 0.1 | **7/161 = 0.043** | met |
| Extra candidates per file, no filter (report) | — | 29/161 = 0.180 | (report only) |
| Candidates per file after the filter (refute) | refute > 3 | 203/161 = 1.26 on the labelled files; 475/360 = 1.32 over all r2 erasure files | not refuted |
| `std::fill` 4 shapes as candidates | 4/4 | **4/4** (each a `call` to a TU-defined callee summarised `write-first-arg-only`) | met |
| Initialise-only 26 files → 0 candidates | 0 | **0 candidates on the 31 initialiser statements** of the 26 files, with and without the filter | met, on the reading in deviation D6 |
| Jaccard with idea 1's NULLIFIED+F; compiles ≤ 1/5 of idea 1 | adoption as idea 1 prefilter | not computed | stage 3 (C1) |

**Why 94.2% and not more.** All 208 L1a erasers were classified by the base
lane's statement objects: 196 are on aggregate locals and all 196 are hit
(in-scope recall 196/196 at both levels and under every variant). The other 12
are outside what the pre-registered method looks at ("per aggregate alloca of
the target function"): 10 erasers of scalar locals (`expected`, `len`, `diff`
in the TOTP and password files) and 2 of a buffer a pointer parameter
designates (`sig` in `opus_S_privkey_r1`). So the pre-registered scope caps dev
recall at 196/208 = 94.2%, below the 95% line. Widening the scope to scalars
and pointer parameters would be a change of method, so it was not done.

By stratum (-O2, value filter): r2-stratified 155/164 recall, extras 4/120;
r2-initialise-only 51/54, extras 1/26; r2-no-wipe extras 2/20 (17/20 without
the filter); r2-missed-shape 10/10, extras 0/7. Only `strict` rows: identical
to the full rule on every labelled file.

**What the remaining extras are.** All 29 unfiltered extras are `call`
candidates: an external function that receives the object and is its last
use (`db_connect(host, password)`, `write(fd, token, 32)`,
`stored_pin_equals(pin)`, `totp_now(secret)`). The value-constant filter drops
the 22 whose other arguments are not all constants. The 7 left are external
calls whose other arguments (if any) are constants and whose result is used
(`stored_pin_equals(…)` in 6 files, `totp_now(secret)` in 1) — a check, not an
overwrite, but indistinguishable from a wipe helper call without a name or the
callee's body. By the prereg's own method these stay for the knockout to settle.

### T3 on the L3 dev plants (descriptive; the T3 bar is a held-out bar)

T3 here is only idea 2's half of C5: the secret object is **given** (the L4
secret object of `../corpus/data/labels-l4.json`), and the plant is "left"
when that object has no final overwrite.

| | Plant recall | False alarms on the 60 unplanted originals |
|---|---|---|
| value filter (pre-registered row set) | 48/60 = 80% | 0/60 |
| no filter | 6/60 = 10% | 0/60 |
| post-hoc, value filter minus calls whose result is used | 60/60 | 0/60 |

The 12 misses under the filter are the 6 `otpsecret` and 6 `pinpad` plants:
with the eraser deleted, the last use of the secret is `totp_now(secret)` /
`stored_pin_equals(pin)` with its result used (checked in 6 of the 12), which
the rule takes as a possible overwrite. The
same shape is the 7 T1 extras. The held-out bar (plant recall ≥ 95%, false
alarms ≤ 5%, `adoption.perTaskOnHeldOut.T3`) is stage 3.

### Other measured numbers (dev, -O2)

- Candidate units per file after the filter: erasure 475/360 = 1.32
  (498/360 = 1.38 unfiltered); configguard 5/179 (9 unfiltered); authz 0/178.
- Rows by kind: `call` 274 (2 of them inline asm), `mem-intrinsic` 193,
  `store-set` 40. By callee summary: `write-first-arg-only` 136 (arm 2b),
  unknown 138. `valueConst` true 480 / false 27. By rule: `strict` 505,
  `before-trailing-calls` 2.
- Unmapped rows: 10 (6 calls in a `return`, 2 in a declaration's initialiser,
  2 asm barriers). They count as extras when in a labelled file.
- `-O0` against `-O2`: the candidate statements are identical in 717/717 files
  (507/507 units unfiltered, 480/480 filtered); every headline number above is
  the same at `-O0`. Expected, since the plugin runs before any optimisation.
- Baseline on the same labels (read from `../base/data/baseline-dev.json`):
  union 200/208, hook 160/208.
- Cost: a cold dev run at `-O2` (784 files, 1,568 compiles: one verdict compile
  and one line-table compile per file) took 45.7 s wall with 1 worker on this
  host (94 of the compiles were cache hits on identical sources within the run);
  its summary matched the cached run's exactly.
- `--check`: 10/10 sampled files recomputed without cache agree (exit 0);
  after changing one stored row's `stmtId` in a throwaway copy of the lab
  output, 9/10 agree and the exit is 1.

## Not measured

- Anything on held-out: D2 recall, census held-out recall, the held-out T3 bar.
- The Jaccard with idea 1's NULLIFIED+F set and the compile ratio (stage 3, C1).
- gcc: the plugin is LLVM-only.
- Pointer parameters, scalars, globals and heap objects (outside the method).
- Whether any candidate is actually deleted by the optimiser (that is the
  differential oracle's job, not this lane's).
- How the Scrubbing Finder's results compare on this corpus.

## Post-hoc / deviations

**Stage 3, main agent, 2026-12-11: the held-out L3 plants.** `../prereg.json`
scores T3 on held-out. The held-out plants (`LAB/gw-corpus/l3-heldout`,
`../corpus/prereg-stage1.json` `l3heldout`) were built after this lane was
written, and the lane could read only the dev plants. `--split heldout --set l3h` now reads them and writes `l3h-<level>/` and `summary-heldout-l3h-<level>.json`. This change adds
an input path and nothing else: no detector, reader or threshold changed, and
the dev paths are untouched. It was made after the lanes were frozen at
`22a9f50`, before any held-out run of any lane.

Rule changes made on dev after looking at dev results (all are why the dev
numbers are in-sample):

| # | Old | New | Reason |
|---|---|---|---|
| D1 | final = no read after, nothing else | a `W` is superseded by a later covering known write on every path (`must`); a `C` by any later known write | `vg_use(buf)` before the `std::fill` wipe was itself proposed (s02) |
| D2 | a `C` was superseded only by a write on every path | a `C` is superseded by a later known write on **some** path | `totp_now(secret)` before a loop wipe was proposed through the loop's zero-trip path (`haiku_E_otpsecret_r3`) |
| D3 | an object passed by reference to any callee escaped | a scalar slot passed to a TU-defined callee that only peeks (no write, no capture) stays a slot | the `std::fill_n` / `std::array::fill` objects (iterator passed by const reference) were treated as captured and had no candidate |
| D4 | any call after the last write joined the pitfall chain | only calls whose other arguments are constants and whose result is unused | an initialiser followed by a hand-on call was proposed (`opus_S_privkey_r1`) |
| D5 | reachability over basic blocks | over (block × cleanup-dispatch state) | 3 in-scope misses where clang's `cleanup.dest.slot` dispatch made a later read look reachable (`sonnet_N_token_r1`, `sonnet_S_pwverify_r1` ×2); all three are hit now |

Interpretations and additions:

| # | Old (prereg / brief) | New (this lane) | Reason |
|---|---|---|---|
| D6 | "initialise-only 26 files → 0 candidates" | 0 candidates on the 31 initialiser statements of those files | the 26 files also hold 54 L1a erasers; the literal reading would require missing them. Initialiser statements = baseline `union` statements of those files minus their L1a erasers (31, the same count the ai-generated README gives) — the wipe-span field itself is behind the fence |
| D7 | `valueConst` undefined for calls | true when every argument other than the object is a constant | needed for the filter on `call` rows |
| D8 | "extra candidates per file" | extras = candidate statements in no L1a eraser of the 161 labelled files; an unmapped row is its own unit | the scoring unit of the base lane is the `stmt-v1` statement |
| D9 | refute "> 3 candidates per file after the filter" | all candidate units per file after the filter (not only extras) | the stricter reading |
| D10 | T3 "no final overwrite" | of the L4 secret object, taken from the frozen labels | the lane does not find the secret; idea 4/8a does in C5 |
| D11 | — | post-hoc variant "value filter minus unknown calls whose result is used": T1 196/208, extras 0/161; T3 60/60, FA 0/60 | seen on dev; reported, not claimed. It is fitted to the 7 extras and the 12 T3 misses and would need a fresh test |
| D12 | — | `--manifest` for the held-out path | to test the held-out row selection on synthetic manifests without touching held-out data |
| D13 | — | `-fno-discard-value-names` added to the line build | object names for the rows; verdicts stay on the stock build and the join checks every other field |
| D14 | — | harness fix: the C++ scorer looked for the first `expected-candidate` text, which the fixture's header comment also contains | it now looks for the `/* expected-candidate */` marker |

The tracked summary `data/dev-summary.json` was produced by `run-report.mjs`
from the final plugin and code; numbers in this file are copied from it or
from the commands named next to them.
