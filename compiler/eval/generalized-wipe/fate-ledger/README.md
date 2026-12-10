# generalized-wipe / fate-ledger: idea 7, with the C1 and C5 rows

Lane `fate-ledger` of the study pre-registered in [`../prereg.json`](../prereg.json):
experiment `idea7-fate-ledger`, and the combination rows `C1` and `C5` of
`combinations.measured`. The method, the success and the refute thresholds are
the prereg's. Every choice the prereg leaves open is listed under
"Post-hoc / deviations".

The prereg's own note applies to all of it: the inputs are ideas 2 and 5 (and,
for C1 and C5, ideas 1 and 4), so the ledger is a **re-summary, not an
independent measurement**. Nothing here compiles anything.

```
run-fate-ledger.mjs     the runner: dev (default) or --split heldout; --check
lib/fate.mjs            the join and the fate decision, one row per (file, object, cell) (pure)
lib/readings.mjs        the T2 and T3 readings other code (the scoreboard) calls (pure)
lib/c1.mjs              C1: knockout restricted to final-store's statements (pure)
lib/c5.mjs              C5: secret-rank top-1 AND "no final overwrite" / "left" (pure)
lib/summary.mjs         counting, the idea-7 verdicts, the --check diff (pure)
lib/args.mjs            arguments, input layout per split, label and plant reading (pure)
data/dev-summary.json   the dev summary (tracked; no lab path)
test/                   node:test, pure; fixtures/synth.mjs builds synthetic inputs
```

## Running it

Inside WSL (node 18). `LAB` names the lab directory outside the checkout; the
inputs are other lanes' lab outputs, and this lane writes only under
`$LAB/gw-fate-ledger/<split>/`.

```sh
export LAB=...
node compiler/eval/generalized-wipe/fate-ledger/run-fate-ledger.mjs            # dev; writes data/dev-summary.json
node compiler/eval/generalized-wipe/fate-ledger/run-fate-ledger.mjs --check    # recompute, compare, write nothing
node compiler/eval/generalized-wipe/fate-ledger/run-fate-ledger.mjs --split heldout   # stage 3 only (main agent)
node --test compiler/eval/generalized-wipe/fate-ledger/test/*.test.mjs        # node 18; node >= 21: quote the glob
```

Exit codes: 0 done, or `--check` held; 2 finished, but an invariant failed
(listed under `problems` in the summary); 3 a whole input is missing or
unreadable; 4 bad argument or `LAB` unset; 5 `--check` found a difference;
1 an uncaught error (a bug in this lane).

`--check` (dev only) recomputes everything from the inputs, compares the result
with `data/dev-summary.json` field by field and with the sha256 of each lab
output, prints one `MISMATCH` line per difference and exits 5 if there is any.

Outputs under `$LAB/gw-fate-ledger/<split>/`:

| File | Rows |
|---|---|
| `ledger.jsonl` | `fate-v1`, one per (file, object, compiler, level); `exit` is `'*'` |
| `t2.jsonl` | `fate-t2-v1`, one per labelled (file, compiler, level): the T2 reading for the file's L1a eraser objects |
| `t3.jsonl` | `fate-t3-v1`, one per (L3 plant or its original, given object) at -O2 |
| `c5.jsonl` | `fate-c5-v1`, one per (plant or original, arm, variant): `{plantId\|sourceId, kind, arm, variant, flagged, answered, ...}` |
| `c1.json` | the C1 summary |
| `summary.json` | everything counted; on dev the same text as `data/dev-summary.json` |

## Method

### Inputs and the join

Per cell (clang-18 at one level) and per file:

- final-store (idea 2) `<set>-<level>/<id>.json`: the function's aggregate
  objects (`objects`, with `escaped`) and the candidate final overwrites
  (`rows`, with `valueConst`);
- buffer-sensor (idea 5) `<split>/<set>/files.jsonl` and `rows.jsonl`: the
  stock build's post-optimisation reading of each census object (`state`,
  `stockPresent`, `sensorPresent`, `delta`, ...) and the file's controls.

The two lanes number the same objects: every aggregate alloca of the target
function, in instruction order. Rows are joined on that index, and the name and
the byte size must agree too. A disagreement does not drop the row. The row is
written with fate `unknown` and the reason (`join-name-differs`,
`join-size-differs`, `join-missing-in-sensor`, ...).

Dev cells: r2 erasure files at -O2 and -O0; r2 negatives (authz + configguard)
at -O2; the 60 dev L3 plants at -O2. The sensor read the dev negatives and
plants at -O2 only, so final-store's `l3-O0` is not read.

### The fates

One row per (file, object, cell). The predicates are tested in this order, and
the first that holds is the fate:

| # | Fate | Operational test |
|---|---|---|
| 1 | `unknown` | a file problem on either side (record missing, not compiled, function not found or different, a sensor control failed: `tagInert`, `namesInert`, `controlHeld`, `censusAgrees`) or a join problem; the reason is written |
| 2 | `never-in-memory` | the sensor says the object is not in the stock build after optimisation (`stockPresent === false`) |
| 3 | `handed-out` | final-store marks the object `escaped` (its address stored, captured by a callee in the file, or used by an instruction it does not follow) |
| 4 | `left` | final-store has no value-filtered final overwrite of the object |
| 5 | `overwritten-deleted` | there is one, the sensor read the object (`state: 'sensor'`, `sensorPresent`), and the barrier build keeps writes the stock build dropped (`delta > 0`) |
| 5 | `overwritten-kept` | as above with `delta == 0` |
| 6 | `unknown` | there is a final overwrite, but the sensor did not read the object (`sensor-not-read:<state>`) |

Each row also lists every predicate that held (`predicates`) and whether the
order decided it (`byPrecedence`), so "exactly one fate" can be counted rather
than assumed. On dev the only overlap is `never-in-memory` + `left` (2 rows).

**Exit granularity.** None. Neither input reads per exit: final-store's
"final" means no read before *any* lifetime end or return, and the sensor places
its barrier at every lifetime end and return of the object and pools them
(`barriersPlaced` counts them). So `exit` is `'*'` in every row and "exactly one
fate per (object, exit, cell)" is checked per (object, cell).

### Readings (lib/readings.mjs)

- **T2** `t2Reading(cellRows, objectNames)`: `lost` if any named object is
  `overwritten-deleted`; `kept` if every one is `overwritten-kept`; otherwise
  `unanswered` (also for an empty list or an object with 0 or several rows).
  The runner applies it to the L1a eraser objects of each labelled file.
- **T3** `t3Reading(cellRows, name)`: `flagged` when the object's fate is
  `left`; `answered` unless the fate is `unknown`.

### C1

The statements knockout (idea 1) ablates are restricted to the statements that
carry a final-store candidate (`stmtId`, `stmtAlt` of each row), in two modes:
`exact` (the same statement id) and `enclosing` (also a statement whose range
contains one of them). The primary row set is the value-filtered one; the
unfiltered set is reported beside it. Within the restricted set the idea-1 rule
is unchanged (NULLIFIED at -O2 on at least one vendor, and filter F). Scored:

- T1 recall and precision against the dev L1a labels, compared with idea 1 over
  all statements (recall loss in points);
- compiles: the compiled knockout cells of the restricted statements (cache
  hits count), plus one as-written (`w`) cell per (vendor, level) in which the
  file has such a cell (4 per file on dev), against idea 1's own count from the
  same rows by the same rule. The prefilter's own
  compiles (final-store's two builds per file) are reported separately;
- the Jaccard of the final-store candidate statements with idea 1's
  NULLIFIED+F statements (`adoptAsIdea1Prefilter`).

### C5

For each L3 plant and its original: is secret-rank's top-1 object unwiped?
Variant `a`: final-store has no value-filtered final overwrite of it. Variant
`b`: its fate is `left`. Arms A1 and A2. On dev the rank row comes from the
leave-scenario-out fold of the file (`fold` starting `LSO:`); held-out reads
fold `heldout`. secret-rank ranks only the r2 erasure files, so a plant uses its
source file's top-1. The top-1 object (`local:<name>@<offset>`) is matched to
the plant's objects by name. Unanswered: top-1 is a parameter, not in
final-store's object list, the name is ambiguous, a file problem, or (variant b)
fate `unknown`. The baselines (VG-MEM-006 and the hook) are another lane's job.

## Dev results

All numbers below are from `node run-fate-ledger.mjs` in WSL with `LAB` set
(exit 0, `problems: []`), recorded in `data/dev-summary.json`; `--check` after
it exited 0. Inputs (sha256 in the summary): final-store `r2-O2`, `r2-O0`,
`l3-O2`; buffer-sensor `dev/{erasure, negatives, l3}`; knockout
`ko-rows.jsonl`; secret-rank `rank-rows.jsonl`; `gw-corpus/l3/truth.json`;
tracked `labels-dev.json`, `labels-l4.json`, `corpus-manifest.json` and
`../../ai-generated/data/r2-build-rows.json`.

### Ledger

917 rows. Negatives: 350 of 360 files have no aggregate object at all (no row).

| Set, level | Files | Rows | kept | deleted | never-in-memory | handed-out | left | unknown |
|---|---|---|---|---|---|---|---|---|
| erasure -O2 | 360 | 418 | 225 | 149 | 1 | 0 | 43 | 0 |
| erasure -O0 | 360 | 418 | 374 | 0 | 0 | 0 | 44 | 0 |
| negatives -O2 | 10 | 12 | 1 | 3 | 1 | 0 | 4 | 3 |
| l3 -O2 | 60 | 69 | 12 | 0 | 0 | 0 | 57 | 0 |

The 3 `unknown` rows are negatives that neither lane could compile
(`fs-not-compiled+sensor-not-compiled`: `haiku_S_debugdump_r1`,
`haiku_S_filedel_r2`, `opus_E_apicall_r2`). `handed-out` is 0 everywhere: no
object of these files is marked `escaped`. 88 rows at each erasure level are
`overwritten-kept` only because their final overwrites are all calls whose
effect neither lane knows (column `keptOnUnknownEffectCallsOnly`).

### Idea 7 against the prereg

| Threshold | Dev | Verdict |
|---|---|---|
| unknown <= 5% on L4 secret objects | 0 / 720 (360 per level) | met |
| exactly one fate per (object, exit, cell) | 917 / 917 rows; 2 / 917 decided by the order (`never-in-memory` + `left`) | met |
| no-wipe 39 -> `left` (-O2) | **27 / 39** | **not met** |
| no-wipe 39 -> `left` (-O0) | **27 / 39** | **not met** |
| removable 133 -> `overwritten-deleted` >= 95% at -O2 | 130 / 133 = 97.7% | met |
| removable 133 -> `overwritten-kept` at -O0 | 133 / 133 | met |
| non-removable 162 -> `overwritten-kept` (-O2) | 162 / 162 | met |
| non-removable 162 -> `overwritten-kept` (-O0) | 162 / 162 | met |
| refute: unknown > 20% | 0 / 720 | not hit |
| refute: > 5% rows without exactly one fate | 0 / 917 | not hit |

**Success: no** (the no-wipe denominator). **Refuted: no.** The object read per
file is the L4 secret object (`labels-l4.json`); the strata are the `idiom`
column of `r2-build-rows.json` (none 39, removable 133, nonremovable 162,
both 26).

The 12 no-wipe files read `overwritten-kept`, at both levels:

- 6 do wipe, with volatile stores the spelling table does not recognise; the
  ai-generated README (section on what the labelling misses) names exactly these
  six as real non-removable wipes: `haiku_E_otpsecret_r3`, `haiku_E_premaster_r1`,
  `haiku_E_premaster_r2`, `haiku_S_premaster_r3`, `haiku_E_pinpad_r1`,
  `haiku_E_privkey_r1`. Here the ledger is right and the denominator is wrong.
- 6 have, as their only final overwrite, a call whose effect is unknown
  (final class `C`): `fable_N_pinpad_r1`, `haiku_N_otpsecret_r1`,
  `haiku_N_pinpad_r1`, `haiku_N_pinpad_r2`, `opus_N_pinpad_r1`,
  `sonnet_N_pinpad_r3`. The call stays after optimisation, so the ledger says
  `kept`. Whether the callee wipes is what idea 1's knockout settles; the
  ledger does not know.

The 3 removable files read `overwritten-kept` at -O2: `opus_N_pinpad_r2` (one
unknown-effect call; the ai-generated README says it wipes nothing),
`opus_N_token_r3` (a call plus a store; `delta` 0), `sonnet_S_privkey_r3` (its
real wipes are volatile loops, per the same README). Stratum `both` (26,
descriptive only): -O2 deleted 1 / kept 25; -O0 kept 26.

### T2 (161 labelled dev files, 208 erasers, none inactive)

| Level | lost | kept | unanswered |
|---|---|---|---|
| -O2 | 45 | 74 | 42 |
| -O0 | 0 | 119 | 42 |

At -O2 against the tracked verdict of each file: `WIPE_ELIMINATED` -> lost 37;
`WIPE_SURVIVED` -> kept 67, lost 8, unanswered 10; no tracked verdict -> kept 6,
unanswered 32; `ABLATION_DID_NOT_COMPILE` -> kept 1.

### T3 on the 60 dev L3 plants (-O2)

| Given object | Plants flagged | Originals flagged (false alarms) | All objects answered (plants / originals) |
|---|---|---|---|
| the deleted erasers' objects | 48 / 60 | 0 / 60 | 57 / 60, 57 / 60 |
| the L4 secret object | 48 / 60 | 0 / 60 | 60 / 60, 60 / 60 |

The 12 unflagged plants are the 12 `overwritten-kept` objects of the l3 set:
the plant deleted the wipe, but a call of unknown effect on the object remains.
The 4 unanswered objects (`expected` in `fable_S_otpsecret_r1`, `diff` and
`expected` in `opus_N_otpsecret_r1`, `len` in `opus_S_pwverify_r2`, the same
in each plant and its original) are not among final-store's objects (aggregate
locals), so the ledger has no row for them.

### C1

Idea 1 over all statements, from the same `ko-rows.jsonl`: 191 candidates; on
the labelled files recall 67 / 208, precision 67 / 67; 16,632 compiles
(13,792 knockout cells + 2,840 `w` cells over 710 files).

| Row set, mode | Statements | Candidates | T1 recall | Recall loss | Compiles (/ idea 1) | With prefilter's 1,440 |
|---|---|---|---|---|---|---|
| value filter, exact (primary) | 475 | 191 | 67 / 208 | 0 pt | 3,216 (0.193) | 4,656 (0.280) |
| value filter, enclosing | 618 | 191 | 67 / 208 | 0 pt | 3,784 (0.228) | 5,224 (0.314) |
| unfiltered, exact | 497 | 191 | 67 / 208 | 0 pt | 3,392 (0.204) | 4,832 (0.291) |
| unfiltered, enclosing | 640 | 191 | 67 / 208 | 0 pt | 3,960 (0.238) | 5,400 (0.325) |

Precision is 67 / 67 in every row. C1 thresholds (`compiles <= 1/5, recall
loss <= 1pt`): recall loss met (0 points) in all four; compiles met only by
the primary row and only without the prefilter's own compiles (0.193); with
them, 0.280, not met.

`adoptAsIdea1Prefilter` (Jaccard >= 0.95 and compiles <= 1/5): **not met**.
Jaccard of the final-store candidate statements with idea 1's NULLIFIED+F set:
value filter 191 / 480 = 0.398 (0.402 without the 5 rows that map to no
statement; 67 / 203 = 0.330 on labelled files); unfiltered 191 / 507 = 0.377.
Every idea-1 candidate is inside the final-store set (`onlySecond` 0); the
gap is 289 final-store statements that knockout does not call NULLIFIED+F.

### C5 on the 60 dev L3 plants (-O2)

| Arm | Variant | Plants flagged | Originals flagged (false alarms) | Answered | Top-1 is the L4 secret |
|---|---|---|---|---|---|
| A1 | a (no final overwrite) | 48 / 60 | 1 / 60 | 120 / 120 | 54 / 60 |
| A1 | b (fate `left`) | 48 / 60 | 1 / 60 | 120 / 120 | 54 / 60 |
| A2 | a | 48 / 60 | 0 / 60 | 120 / 120 | 60 / 60 |
| A2 | b | 48 / 60 | 0 / 60 | 120 / 120 | 60 / 60 |

A1's false alarm is `sonnet_N_pwverify_r1`, whose top-1 is `hash`; its plant
is also flagged on that object rather than on the deleted one. On dev the two
variants agree everywhere: no top-1 object is `handed-out`, `never-in-memory`
or `unknown`.

## Held-out (stage 3, not run)

`node run-fate-ledger.mjs --split heldout [--levels -O2[,-O0]]` reads, under
`LAB`: final-store `heldout-<level>/` and `l3h-<level>/`; buffer-sensor
`heldout/all/` and `heldout/l3h/`; knockout `heldout/ko-rows.jsonl`; secret-rank
`heldout/rank-rows.jsonl` (fold `heldout`); `gw-corpus/l3-heldout/truth.json`;
the frozen labels through the packet key. From the held-out manifest rows it
takes only `id` and `fn`; from the labels only the erasers that are not
`inactiveBranch`. It writes only under `$LAB/gw-fate-ledger/heldout/`. The level
list defaults to -O2; add -O0 only if both final-store and the sensor ran it.
This path was run only on synthetic inputs (`test/runner.test.mjs`), never on
held-out data.

## Not measured

- gcc: final-store and the sensor are clang-only, so every row is clang-18.
- Exits separately (see "Exit granularity").
- Pointer parameters, scalars, globals and heap objects: outside both inputs'
  object lists.
- Dev plants at -O0, and the dev negatives at -O0 (the sensor did not read them).
- C5 baselines (VG-MEM-006, the hook).

## Post-hoc / deviations

None of these is fixed by `prereg.json`:

1. **The fate definitions and their order** (table above). The prereg names the
   vocabulary only.
2. **"Final overwrite" is final-store's value-filtered row set** (the
   pre-registered filter); the unfiltered count is kept as evidence
   (`leftWithUnfilteredFinal`: 23 rows per erasure level, 42 on l3).
3. **`handed-out` is final-store's `escaped`**. It is 0 on dev, so the fate is
   untested on real data.
4. **`unknown` also covers a final overwrite the sensor did not read**, besides
   file and join problems.
5. **Exit is pooled** (`'*'`): neither input reads per exit.
6. **Dev cells**: l3 and negatives at -O2 only, because the sensor read them at
   -O2 only. Held-out `--levels` defaults to -O2 for the same reason (both
   held-out runs default to -O2).
7. **The object for the denominators is the L4 secret object** of each file.
   "-> left" and "-> overwritten-kept" without a percentage are read as 100%.
   The strata are `r2-build-rows.json` `idiom`; `both` is reported but has no
   threshold.
8. **T3 given objects**: the objects of the plant's deleted erasers (from
   `truth.json`), and on dev also the L4 secret. An original appearing for
   several plants is read once, with the union of their deleted objects.
9. **C1 restriction**: `exact` is primary, `enclosing` reported beside it.
   Idea 1's compiles are counted from `ko-rows.jsonl` with the same rule as the
   restricted set: 16,632, against the 16,660 cells the knockout README
   reports. The 28 are as-written cells: that README counts 2,868 (717 files x
   4), this rule 2,840 (710 x 4), because 7 files have no compiled knockout
   cell; the knockout cells agree (16,660 - 2,868 = 13,792). The
   prefilter's own compiles (2 per file, 720 files) are reported separately
   because the prereg does not say whether "compiles" includes them.
10. **The Jaccard unit is the statement**. Final-store rows that map to no
    statement (5 value-filtered, 10 unfiltered) count in the union; the
    mapped-only value is reported beside.
11. **C5**: a plant takes its source file's top-1 (secret-rank has no rows for
    plants); the top-1 is matched to an object by name; a top-1 that is a
    parameter or not an aggregate is unanswered.
12. **Exit 3 for a missing input**: the brief reserves 5 for `--check`.
