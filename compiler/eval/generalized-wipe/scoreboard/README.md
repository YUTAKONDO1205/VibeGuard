# GW/scoreboard: rows, combinations and adoption

This lane scores. It never measures: it compiles nothing and loads no plugin.
It reads the frozen outputs of the detector lanes, the labels and the baselines.
It writes one table of rows, the combination tests of `prereg.json`
`combinations`, the independence inventory, the refute verdicts, a cost table
and the adoption decision per task.

| idea | lane | read for |
|---|---|---|
| 1 | `knockout` | T1, T2; C1, C6 member |
| 2 | `final-store` | T1; C1, C5 member |
| 3 | `noninterference` | T1, T2 (L2' only), T3; C2, C6 member |
| 4 / 8a / 8b | `secret-rank` | T4 (arms A2, A1), T2 (8b); C2, C5 member |
| 5 | `buffer-sensor` | T2 |
| 6 | `toggle-matrix` | T5 (tracked dev summaries) |
| 7 | `fate-ledger` | T2, T3; its C1 / C5 records |

Labels: L1a (T1), L2 and L2' (T2), L3 (T3), L4 (T4), L5 (T5). The baselines
come from `../base`: span union, hook, `verdictOf`, rate table, VG-MEM-006 and
A0.

## Files

| file | what it does |
|---|---|
| `run-scoreboard.mjs` | the runner: reads, scores, writes (exit codes below) |
| `lib/inputs.mjs` | arguments and the input layout per split (pure) |
| `lib/load.mjs` | reads every input of a split into the object `buildScoreboard` takes (moved out of the runner unchanged, stage-4 follow-up) |
| `lib/stats.mjs` | FNV-1a seed, mulberry32, type-7 quantile, cluster bootstrap |
| `lib/rows.mjs` | row builders (`ratioRow` with a bootstrap CI, `plainRow`, `absent`) |
| `lib/labels.mjs` | L1a (dev, held-out), L2, L2', L4 (dev; held-out D2) |
| `lib/t1.mjs` … `lib/t5.mjs` | per-task method readers and scoring |
| `lib/combos.mjs` | AND / OR readings, error correlation, paired difference, `betterThanSingle` |
| `lib/inventory.mjs` | the independence inventory, as data |
| `lib/cost.mjs` | compiles per file and the 10× test |
| `lib/adoption.mjs` | bars, candidates, refute clauses, the decision per task |
| `lib/scoreboard.mjs` | builds the scoreboard (pure: input objects in, one object out) |
| `data/dev-scoreboard.json` | the dev run's output (tracked; `--check` reproduces it byte for byte) |
| `run-pin-floor.mjs`, `lib/pinfloor.mjs` | post-hoc (REVIEW.md §7): the same scoreboard with idea 3's RESIDUE floor matched to the 6-digit PIN; never a verdict |
| `data/pin-floor-dev.json` | that re-reading's dev output (tracked; `run-pin-floor.mjs --check` reproduces it) |
| `run-object-region.mjs`, `lib/objregion.mjs` | post-hoc (REVIEW.md §8, §9): the same scoreboard with the heap cells the window refused read where the object lies (`noninterference --phase heap`), alone and with the PIN floor; then also with the `load_pair` cells read with the harness added after stage 4 (`noninterference --phase added-harness`); never a verdict |
| `data/object-region-dev.json` | that re-reading's dev output (tracked; `run-object-region.mjs --check` reproduces it while the two validation files it names by sha256 are unchanged; dev has no refused cell of either kind, so nothing moves from the overlays themselves) |
| `run-census-t4.mjs`, `lib/censust4.mjs` | post-hoc (REVIEW.md §11): T4 on the census held-out files, with the census L4 labels frozen before it was written (`../corpus/data/labels-l4-census.json`), by the same T4 code; learned arms read twice, from the final models and from the dev leave-scenario-out fold models (`../secret-rank/run-census-lso.mjs`); never a verdict |
| `run-knockout-followup.mjs`, `lib/followupko.mjs` | post-hoc (REVIEW.md §12): the §9 configuration again with idea 3's knockout step run on the 7 held-out originals it never reached (`noninterference --phase followup-knockout`); never a verdict |
| `test/*.test.mjs` | 11 test files; `test/cases/heldout-synth.mjs` builds a synthetic held-out lab tree |

Code reused read-only from `../fate-ledger/lib`: `c1.mjs` (`c1Summary`,
`fsCandidateStmts`, `restrictUnits`, `nests`, `compileCount`, …), `fate.mjs`
(`fsFileProblem`, `bsFileProblem`, `finalsOf`, `FATES`), `readings.mjs`
(`cellKey`, `indexByCell`, `t2Reading`, `fateByName`) and `args.mjs` (`plantsOf`).
`../../lib/lab.mjs` provides `labPath`. `run-pin-floor.mjs` also reads
`../noninterference/lib/differential.mjs` (`RESIDUE_FLOOR`, `SCORED`) and
`phenotype.mjs` (`phenotypeRows`). `run-object-region.mjs` also reads
`LAB/gw-noninterference/rows/validate-heap.jsonl` and `validate-added.jsonl`
(the two post-hoc validations, which must have held) and `heap.jsonl` and
`added-harness.jsonl` beside the noninterference rows. `run-census-t4.mjs` also
reads `../corpus/data/labels-l4-census.json` and
`LAB/gw-secret-rank/census-lso/rank-rows.jsonl`. `run-knockout-followup.mjs` also
reads `LAB/gw-noninterference/heldout/followup-knockout/` and the stored §9
scoreboards in `LAB/gw-scoreboard/object-region/`. No other lane's data is edited; the one
code change outside this lane is the phenotype move described under
*Deviations*.

## Running

```
node run-scoreboard.mjs                  # dev: writes data/dev-scoreboard.json
node run-scoreboard.mjs --check          # dev: recompute and compare with the tracked file; writes nothing
node run-scoreboard.mjs --split heldout  # stage 3, main agent only: writes $LAB/gw-scoreboard/heldout/scoreboard.json
```

Run them from the repository root with `LAB` set to the lab root, under WSL
(`wsl -d Ubuntu-24.04 bash -s <<'EOF' … EOF`), because the lab lives there.
`--out PATH` (held-out only) writes elsewhere, and a path inside the repository
is refused. `--manifest PATH` and `--input NAME=PATH` replace inputs; the tests
use them. A replaced input is recorded as `override` and its path is never
written.

| exit | meaning |
|---|---|
| 0 | written (or `--check` reproduced the tracked file exactly) |
| 2 | written, but `problems` is not empty (listed on stdout and in the file) |
| 3 | a required input (manifest; L1a: `labels-dev.json`, or held-out `labels-v1.json` + `label-packet-key.json`) is missing or unreadable |
| 4 | bad argument, `LAB` unset, or a held-out output path inside the repository |
| 5 | `--check` found a difference, or the output would carry an absolute path (nothing written) |
| 1 | anything else (an uncaught error, i.e. a bug in this lane) |

### Inputs

Inputs common to both splits (tracked):
- `corpus/data/corpus-manifest.json` (required);
- `corpus/data/labels-l4.json`;
- `toggle-matrix/data/spikes-dev.json` and `l5-dev.json`.

| input | dev | held-out |
|---|---|---|
| L1a | `labels/data/labels-dev.json` (tracked, required) | `LAB/gw-labels/labels-v1.json` + `LAB/gw-corpus/label-packet-key.json` (required) |
| L2' | none (held-out only) | `LAB/gw-labels/l2prime-v1.json` |
| baseline | `base/data/baseline-dev.json` (tracked) | `LAB/gw-base/baseline-heldout.json` |
| idea 1 | `LAB/gw-knockout/ko-rows.jsonl`, `f/` | `LAB/gw-knockout/heldout/ko-rows.jsonl`, `heldout/f/` |
| idea 2 | `LAB/gw-final-store/r2-O2/`, `l3-O2/` | `LAB/gw-final-store/heldout-O2/`, `l3h-O2/` |
| idea 3 | `LAB/gw-noninterference/rows/` | `LAB/gw-noninterference/heldout/rows/` |
| ideas 4 / 8a / 8b | `LAB/gw-secret-rank/rank-rows.jsonl`, `8b-rows.jsonl` | `LAB/gw-secret-rank/heldout/rank-rows.jsonl`, `heldout/8b-rows.jsonl` |
| idea 5 | `LAB/gw-buffer-sensor/dev/erasure/` | `LAB/gw-buffer-sensor/heldout/all/` |
| idea 7 | `LAB/gw-fate-ledger/dev/` | `LAB/gw-fate-ledger/heldout/` |
| L3 plants | `LAB/gw-corpus/l3/truth.json` | `LAB/gw-corpus/l3-heldout/truth.json` |

Every input is recorded in the output with its sha256. A directory gets one
sha over the sorted `name<TAB>sha` lines of the files read. A missing optional
input is a `problem`, so the run exits 2, and the rows that need it are listed
under `absent`.

Where the held-out paths come from: each is written by its lane's tracked code
or README. The knockout README names `heldout/` (`ko-rows.jsonl`, `f/`). The
noninterference README names `heldout/rows`. `secret-rank/run-secret-rank.mjs`
writes `heldout/rank-rows.jsonl` and `heldout/8b-rows.jsonl`.
`fate-ledger/lib/args.mjs` reads `gw-final-store/heldout-O2`, `l3h-O2`,
`gw-buffer-sensor/heldout/all` and writes `gw-fate-ledger/heldout`.
`base/baseline/run-baseline.mjs` writes `baseline-heldout.json`, and
`labels/run-freeze-l2prime.mjs` writes `l2prime-v1.json`.

The held-out files are assumed to have the same row schema as the lanes' dev
outputs, because the same writers produce both. That assumption was checked
against the writers' code only, never against a held-out file. The `L2'`
reader (`labels.mjs` `l2PrimeLabels`) follows `labels/run-freeze-l2prime.mjs`:
each record has `labels[]` with `id`, `compiler`, `level`, `toggle` and
`label`. The 40 sampled cells have `toggle: ''` (`corpus/lib/l2prime.mjs`
`sampleCells`), and plant cells are not in the frozen labels.

### Output

The output has `schema: 'gw-scoreboard-v1'` and these fields: `split`,
`inputs`, `bootstrap`, `counts`, `rows`, `absent`, `combinations`,
`inventory`, `notBuilt`, `refutes`, `refuteRecompute`, `costs`, `adoption`
and `problems`.

Each row has these fields:
- `{method, task, split, labelSet, scope, n, answered, answerRate, metric, value, num, den, ciLow, ciHigh, note}`;
- for T3, also `level`;
- in some rows, `extra`.

`value` is computed on the answered units. `answerRate` = answered / n.

### Label rule

idea 3, C6-AND and C6-OR are never scored on L2: L2 is idea 3's own reading.
`lib/t2.mjs` `scoreT2` throws if asked to, and the dev scoreboard lists the
refusal under `absent`.

C6 is scored on L2' only. Every other T2 method is scored on L2 and, in the
held-out split, also on L2'.

## Dev results

Everything below is transcribed from `data/dev-scoreboard.json`. One command
produced that file, run under WSL Node v18.19.1 from the repository root:

    LAB=<lab root> node compiler/eval/generalized-wipe/scoreboard/run-scoreboard.mjs

It exited 0 with 150 rows, 17 absent, 10 combination results and 0 problems.
`--check` then reproduced the file exactly and exited 0.

The dev run is a **preview**. The prereg decides on held-out. CIs are 95%
percentile intervals from a 2000-resample cluster bootstrap over scenarios (D9).

Counts:
- L1a: 161 labelled files, 208 active erasers, 0 inactive.
- T2 L2: 512 cells, 81 lost, 431 kept. 928 cells are excluded because the file has no active eraser.
- T3: 60 plants and 60 originals.
- T4: 360 files, 180 of them with ≥ 3 candidates. Truth-ambiguous: 0. No truth: 0.
- C1: 713 files, 4656 compiles with the prefilter.

### T1 (L1a: 161 files, 208 active erasers)

| method | recall on answered [95% CI] | answered / erasers | precision [95% CI] | non-wipe candidates / labelled files |
|---|---|---|---|---|
| idea1 | 67/208 = 0.3221 [0.2827, 0.3799] | 208/208 | 67/67 = 1 [1, 1] | 0/161 |
| idea2 | 196/208 = 0.9423 [0.8872, 1] | 208/208 | 196/203 = 0.9655 [0.8848, 1] | 7/161 |
| idea2-unfiltered | 196/208 = 0.9423 [0.885, 1] | 208/208 | 196/225 = 0.8711 [0.8125, 0.9095] | 29/161 |
| idea3 | 141/208 = 0.6779 [0.4392, 0.9422] | 208/208 | 141/142 = 0.993 [0.9769, 1] | 1/161 |
| C1 | 67/208 = 0.3221 [0.2832, 0.3833] | 208/208 | 67/67 = 1 [1, 1] | 0/161 |
| base-union | 200/208 = 0.9615 [0.9324, 0.9903] | 208/208 | 200/261 = 0.7663 [0.7081, 0.8421] | 61/161 |
| base-hook | 162/208 = 0.7788 [0.6834, 0.9497] | 208/208 | 161/167 = 0.9641 [0.9162, 0.9931] | 6/161 |

D2 recall is held-out only. Dev has no D2 files, so its 7 rows are `absent`.
On held-out, T1 rows are written for the scopes `all`, `origin:d2` and
`origin:census`, and the D2 recall rows (D6) are added.

### T2 (L2 = the noninterference success-profile class; dev has no L2')

| method | scope | agreement on answered [95% CI] | false "still there" [95% CI] | answer rate |
|---|---|---|---|---|
| idea1 | all | 497/512 = 0.9707 [0.9429, 0.9924] | 0/81 = 0 [0, 0] | 512/512 = 1 |
| idea1 | -O2 | 241/256 = 0.9414 [0.8905, 0.9847] | 0/81 = 0 [0, 0] | 256/256 = 1 |
| idea5 | all | 234/238 = 0.9832 [0.9571, 1] | 0/41 = 0 [0, 0] | 238/512 = 0.4648 |
| idea5 | -O2 | 115/119 = 0.9664 [0.9145, 1] | 0/41 = 0 [0, 0] | 119/256 = 0.4648 |
| idea5 | clang-18 | 234/238 = 0.9832 [0.9561, 1] | 0/41 = 0 [0, 0] | 238/256 = 0.9297 |
| idea7 | all | 234/238 = 0.9832 [0.9565, 1] | 0/41 = 0 [0, 0] | 238/512 = 0.4648 |
| idea7 | -O2 | 115/119 = 0.9664 [0.9091, 1] | 0/41 = 0 [0, 0] | 119/256 = 0.4648 |
| idea7 | clang-18 | 234/238 = 0.9832 [0.9573, 1] | 0/41 = 0 [0, 0] | 238/256 = 0.9297 |
| idea8b | all | 434/484 = 0.8967 [0.8333, 0.9509] | 12/81 = 0.1481 [0.0303, 0.2727] | 484/512 = 0.9453 |
| idea8b | -O2 | 192/242 = 0.7934 [0.6666, 0.9087] | 12/81 = 0.1481 [0.0278, 0.2727] | 242/256 = 0.9453 |
| base-verdictOf | all | 467/484 = 0.9649 [0.9444, 0.9867] | 13/81 = 0.1605 [0.05, 0.284] | 484/512 = 0.9453 |
| base-verdictOf | -O2 | 225/242 = 0.9298 [0.8871, 0.9739] | 13/81 = 0.1605 [0.0294, 0.2771] | 242/256 = 0.9453 |
| base-rateTable | all | 477/488 = 0.9775 [0.9504, 0.9959] | 0/81 = 0 [0, 0] | 488/512 = 0.9531 |
| base-rateTable | -O2 | 233/244 = 0.9549 [0.8984, 0.9916] | 0/81 = 0 [0, 0] | 244/256 = 0.9531 |

All 81 lost cells are at -O2.

idea 5 and idea 7 read clang only, so in scope `all` they answer at most half
the cells. Their clang-18 scope is shown beside it.

idea 3, C6-AND and C6-OR are not scored on L2 (label rule). The L2' rows of
every T2 method are `absent` on dev.

### T3 (L3: 60 plants, 60 originals)

The false-alarm column follows D-T3FA (below). The raw "any flag on an
original" count is shown beside it.

| method | level read | plant recall on answered [95% CI] | plants answered | false alarms (D-T3FA) [95% CI] | originals answered | any flag on an original | -O2-only flags on originals |
|---|---|---|---|---|---|---|---|
| idea3 | -O0 | 54/60 = 0.9 [0.7, 1] | 60/60 | 2/60 = 0.0333 [0, 0.0833] | 60/60 | 2/60 | 0 |
| idea7 | -O2 | 48/60 = 0.8 [0.5, 1] | 60/60 | 0/60 = 0 [0, 0] | 60/60 | 19/60 | 19 |
| C5-A2-a | -O2 | 48/60 = 0.8 [0.5, 1] | 60/60 | 0/60 = 0 [0, 0] | 60/60 | 0/60 | 0 |
| C5-A1-a | -O2 | 48/60 = 0.8 [0.5, 1] | 60/60 | 1/60 = 0.0167 [0, 0.05] | 60/60 | 1/60 | 0 |
| C5-A2-b | -O2 | 48/60 = 0.8 [0.5, 1] | 60/60 | 0/60 = 0 [0, 0] | 60/60 | 0/60 | 0 |
| C5-A1-b | -O2 | 48/60 = 0.8 [0.5, 1] | 60/60 | 1/60 = 0.0167 [0, 0.05] | 60/60 | 1/60 | 0 |
| base-hook | -O2 | 45/60 = 0.75 [0.5667, 0.9167] | 60/60 | 1/60 = 0.0167 [0, 0.05] | 60/60 | 20/60 | 19 |
| base-hook-strict | -O2 | 3/60 = 0.05 [0, 0.15] | 60/60 | 0/60 = 0 [0, 0] | 60/60 | 19/60 | 19 |
| base-VG-MEM-006 | source | 15/60 = 0.25 [0.1167, 0.3833] | 60/60 | 0/60 = 0 [0, 0] | 60/60 | 27/60 | 27 |
| base-VG-MEM-006-inFile | source | 15/60 = 0.25 [0.1167, 0.3833] | 60/60 | 0/60 = 0 [0, 0] | 60/60 | 27/60 | 27 |

The baseline rows agree with the base README's dev T3 table:
- hook: 45/60, with 20/60 flags on originals (19 `ELIMINATED` and 1 `NO_WIPE_FOUND`);
- VG-MEM-006: 15/60, with 27/60 flags on originals.

### T4 (L4: 360 files, 180 with ≥ 3 candidates; each file read from its leave-scenario-out fold)

| method | top-1 on answered, all files [95% CI] | answered | worst scenario, all files | top-1, 3+ files | worst scenario, 3+ |
|---|---|---|---|---|---|
| base-A0 | 277/349 = 0.7937 [0.493, 1] | 349/360 | 0/36 = 0 (aeskey) | 102/174 = 0.5862 [0.1724, 1] | 0/36 = 0 (aeskey) |
| idea8a-A1 | 326/360 = 0.9056 [0.7167, 1] | 360/360 | 2/36 = 0.0556 (pwverify) | 146/180 = 0.8111 [0.4333, 1] | 2/36 = 0.0556 (pwverify) |
| idea8a-A1nc | 324/360 = 0.9 [0.7, 1] | 360/360 | 0/36 = 0 (pwverify) | 144/180 = 0.8 [0.4, 1] | 0/36 = 0 (pwverify) |
| idea4-A2 | 360/360 = 1 [1, 1] | 360/360 | 36/36 = 1 (aeskey) | 180/180 = 1 [1, 1] | 36/36 = 1 (aeskey) |
| idea4-A2nx | 358/360 = 0.9944 [0.9833, 1] | 360/360 | 34/36 = 0.9444 (pwverify) | 178/180 = 0.9889 [0.9667, 1] | 34/36 = 0.9444 (pwverify) |
| idea4-A2r | 360/360 = 1 [1, 1] | 360/360 | 36/36 = 1 (aeskey) | 180/180 = 1 [1, 1] | 36/36 = 1 (aeskey) |
| idea3 (alone) | 296/296 = 1 [1, 1] | 296/360 | 33/33 = 1 (aeskey) | 165/165 = 1 [1, 1] | 33/33 = 1 (aeskey) |
| C2-A2-k1 | 360/360 = 1 [1, 1] | 360/360 | 36/36 = 1 (aeskey) | 180/180 = 1 [1, 1] | 36/36 = 1 (aeskey) |
| C2-A2-k2 | 360/360 = 1 [1, 1] | 360/360 | 36/36 = 1 (aeskey) | 180/180 = 1 [1, 1] | 36/36 = 1 (aeskey) |
| C2-A2-k3 | 360/360 = 1 [1, 1] | 360/360 | 36/36 = 1 (aeskey) | 180/180 = 1 [1, 1] | 36/36 = 1 (aeskey) |
| C2-A2-k1-confirmedOnly | 296/296 = 1 [1, 1] | 296/360 | 33/33 = 1 (aeskey) | 165/165 = 1 [1, 1] | 33/33 = 1 (aeskey) |
| C2-A2-k2-confirmedOnly | 296/296 = 1 [1, 1] | 296/360 | 33/33 = 1 (aeskey) | 165/165 = 1 [1, 1] | 33/33 = 1 (aeskey) |
| C2-A2-k3-confirmedOnly | 296/296 = 1 [1, 1] | 296/360 | 33/33 = 1 (aeskey) | 165/165 = 1 [1, 1] | 33/33 = 1 (aeskey) |
| C2-A1-k1 | 326/360 = 0.9056 [0.7167, 1] | 360/360 | 2/36 = 0.0556 (pwverify) | 146/180 = 0.8111 [0.4333, 1] | 2/36 = 0.0556 (pwverify) |
| C2-A1-k2 | 345/360 = 0.9583 [0.875, 1] | 360/360 | 21/36 = 0.5833 (pwverify) | 165/180 = 0.9167 [0.75, 1] | 21/36 = 0.5833 (pwverify) |
| C2-A1-k3 | 353/360 = 0.9806 [0.9417, 1] | 360/360 | 29/36 = 0.8056 (pwverify) | 173/180 = 0.9611 [0.8833, 1] | 29/36 = 0.8056 (pwverify) |

A0 abstains on 11 files. Counting each abstention as a miss gives 277/360. The
name in parentheses is the worst scenario; when several scenarios tie, the
first in name order is shown.

### T5 (toggle-matrix dev summaries; no held-out L5 exists)

| method | scope | metric | value |
|---|---|---|---|
| idea6 | clang-18 (gated compiler) | spikes | 3/3 |
| idea6 | clang-18 (gated compiler) | injected | 30/30 |
| idea6 | both compilers (strict, beside) | spikes | 1/3 |
| idea6 | gcc-13 (beside) | injected | 15/30 |

### Combinations (dev: descriptive; the prereg decides on held-out)

| combination | value (D10) | vs best single method: diff [95% CI], half-width | vs best single member | error correlation P(B wrong given A wrong) / P(A wrong given B wrong) | instruments | label from a member | claim |
|---|---|---|---|---|---|---|---|
| C1 | 0.3221 | idea2 0.9423: −0.6202 [−0.671, −0.5657], 0.0526 | idea2 (same) | 1 / 0.0851 (208 both answered): **not independent** | one (by the prereg) | no | no |
| C6-AND, C6-OR | absent: L2' is held-out only | | | | two | no | |
| C5-A2-a (primary) | 0.8 | idea3 0.8667: −0.0667 [−0.25, 0.05], 0.15 | none (C5's members have no T3 reading of their own) | undefined / 0 (115 both answered): independent | two | no | no |
| C5-A1-a | 0.7833 | idea3 0.8667: −0.0833 [−0.25, 0.0333], 0.1417 | none | 0 / 0 (115): independent | two | no | no |
| C5-A2-b | 0.8 | idea3 0.8667: −0.0667 [−0.25, 0.05], 0.15 | none | undefined / 0 (115): independent | two | no | no |
| C5-A1-b | 0.7833 | idea3 0.8667: −0.0833 [−0.2667, 0.0333], 0.15 | none | 0 / 0 (115): independent | two | no | no |
| C2-A2-k1, k2, k3 | 1 | idea4-A2 1: 0 [0, 0], 0 | idea4-A2 (same) | not assessable: no member wrong (296 both answered) | two | **yes** (L4 and idea 3's secret delivery share `secret-roles.json`) | no |

How to read the C1 row:
- In the error correlation, A = idea 2 and B = idea 1. idea 2 misses 12 erasers, idea 1 misses 141, and 12 are missed by both.
- C1's own prereg criteria (D32), from fate-ledger `c1Summary`:
  - compiles: 3216 C1 compiles + 1440 prefilter compiles against 16632 for idea 1, so compileRatioWithPrefilter = 0.2799, above the 1/5 limit. Without the prefilter the ratio is 0.1934.
  - recall loss: 0 points.
  - criteria met: **false**. The compile criterion fails and the recall criterion holds.
- fate-ledger `c1Summary`'s `jaccardWithIdea1` is 191/480. 289 items are only in the first set and 0 only in the second.

C5 against the T3 baselines, using the D10 metric (plant recall − false-alarm rate):

| | hook 0.7333 | VG-MEM-006 0.25 |
|---|---|---|
| C5-A2-a | +0.0667 [−0.2, 0.3167] | +0.55 [0.2, 0.85] |
| C5-A1-a | +0.05 [−0.2167, 0.2837] | +0.5333 [0.1667, 0.8167] |
| C5-A2-b | +0.0667 [−0.2, 0.3333] | +0.55 [0.2, 0.8333] |
| C5-A1-b | +0.05 [−0.2167, 0.2667] | +0.5333 [0.2, 0.8333] |

`betterThanSingle` holds only if all four conditions hold:
1. the difference exceeds the half-width of its interval;
2. the members are two instruments;
3. the error correlation is below 0.8 and assessable;
4. the label was produced by neither member.

On dev, no combination makes the claim.

### Independence inventory (`lib/inventory.mjs`; tested in `test/inventory.test.mjs`)

Oracle families of the deciding readers:
- O1 body diff: idea 1.
- O2 IR count: ideas 2, 5, 7.
- O3 disassembly: idea 8b.
- O4 runtime memory: idea 3.
- lexical: A1, A2.

| combination | task / label | members (families) | shared parts | label shared | instruments |
|---|---|---|---|---|---|
| C1 | T1 / L1a | idea2 proposes, idea1 decides (O2, O1) | statement enumerator (base stmt-v1), flags (`base/lib/cells.mjs`) | no | **one**: the prereg calls C1 one instrument (the same final oracle) |
| C5 | T3 / L3 | idea2 (variant b: idea7), idea4-A2 (O2, lexical) | statement enumerator | no | two |
| C6 | T2 / L2' | idea1, idea3 (O1, O4) | compile launcher (`compileCell`), flags | no | two |
| C2 | T4 / L4 | idea4-A2 ranks, idea3 confirms (lexical, O4) | statement enumerator, label source (`secret-roles.json`) | **yes** | two |

The table checks six parts:
- statement enumerator;
- knockout;
- compile launcher;
- flags;
- body extraction;
- label source.

Each entry carries a one-line reason per part. C7 (optional in the prereg) was
not built by any lane. It is listed under `notBuilt`.

### Refutes

| clause | kind | verdict used on dev | dev recomputation (D34) |
|---|---|---|---|
| idea1 reproduction < 95% | refute | not hit (186/186) | not recomputed |
| idea1 > 1 non-wipe candidate per file after F | refute | not hit (0/161) | 0/161 labelled files |
| idea1 D2 capture < 50% | refute | n/a (held-out only) | |
| idea2 r2 recall < 90% | refute | not hit (196/208) | not recomputed |
| idea2 > 3 candidates per file after the filter | refute | not hit (203/161) | 203/161 labelled files with a usable record |
| idea3 R1: control broken > 5% | control | not hit (0/2424) | 0/2448 cells (see Deviations) |
| idea3 R2: RESIDUE in > 20% of non-removable files | refute | not hit (0/162) | not recomputed (D25) |
| idea3 R3: HARNESS_MISMATCH > 30% | refute | not hit (24/2448) | 24/2448 cells; files of the 10 dev scenarios 24/2448 |
| idea4: A1 below A0 in ≥ 3 of 10 scenario folds | refute | not hit (1 fold: pwverify) | 1 of 10 (pwverify); A0 abstention as a miss |
| idea4: A2 below A0 | refute | not hit (1.0 vs 0.5667) | A2 360/360 vs A0 277/360 |
| idea5 fill < 3/4 | refute | not hit (4/4) | not recomputed |
| idea5 > 1 non-wipe delta per file | refute | not hit (1/161) | 1/161 labelled files with a usable -O2 sensor record |
| idea6 spikes not attributed (machine fault) | control | not hit (clang-18 3/3) | |
| idea6 refute 1: spikes pass and < 3 non-erasure statements explained | refute | **HIT** (0 statements, gated clang-18) | |
| idea6 refute 2: unrestored NULLIFIED > 80% of non-wipe NULLIFIED | refute | not hit (primary 10/14; secondary set 39/46 beside) | |
| idea7 unknown > 20% | refute | not hit (0/720) | 0/720 truth objects × levels (clang-18) |
| idea7 > 5% rows without exactly one fate | refute | not hit (0/917) | 0/917 rows |
| idea8b: balanced accuracy below rate table + 5 pt | refute | **HIT** (0.9394 vs bar 1.0287, O0+O2; -O2 0.8777 vs 0.996) | |

The verdicts used on dev are the lanes' README verdicts, transcribed into
`lib/adoption.mjs` `CLAUSES`. Every dev recomputation reaches the same
verdict. Only R1's denominator differs (see Deviations).

### Costs (compiles per file, D17 / D28)

| method | compiles / file | source |
|---|---|---|
| idea1 | 23.3268 | knockout cells + as-written cells (fate-ledger `compileCount`) |
| idea2 | 2 | 2 plugin compiles per file per level read |
| idea3 (T2, T3) | 4 | distinct (compiler, level) builds per file; profiles share a build |
| idea3@T1 (T1, T4, C2) | 13.4222 | its cells + its knockout rows |
| idea5 | 12 | 6 builds per (file, level) read |
| idea7 | 14 | idea 2 + idea 5 (no build of its own) |
| idea8b | 4 | 4 as-written cells (read from the base cache, counted as work) |
| A0, A1, A2 (all arms) | 0 | AST only |
| C1 | 6.5302 | `c1Summary` `compilesWithPrefilter` / files |
| C5 (variant a / b) | 2 / 14 | idea 2 / idea 7 |
| C6 | 27.3268 | idea 1 + idea 3 |
| C2 | 13.4222 | idea 3 T1 cost |
| baselines | union 0, hook 4, verdictOf 8, rate table 0, VG-MEM-006 0, A0 0 | |

The reference per task is the task's baseline: T1 union, T2 `verdictOf`, T3
hook, T4 A0. A reference of 0 is floored at 1, so on T1 and T4 the
secondary-diagnostic limit is 10 compiles per file. On T2 it is 80, on T3 40.

### Adoption (dev preview, D29)

| task | candidate | status | compiles / file | plugin | reasons |
|---|---|---|---|---|---|
| T1 | idea1 | barsNotEvaluable | 23.3268 | no | D2 recall not evaluable on dev; recall 0.3221 < baseline 0.9615 |
| T1 | idea2 | barsNotEvaluable | 2 | yes | D2 recall not evaluable on dev; recall 0.9423 < baseline 0.9615 |
| T1 | idea3 | barsNotEvaluable | 13.4222 | no | D2 recall not evaluable on dev; recall 0.6779 < baseline 0.9615 |
| T1 | C1 | barsNotEvaluable | 6.5302 | yes | D2 recall not evaluable on dev; recall 0.3221 < baseline 0.9615 |
| T2 | **idea1** | **adopted** | 23.3268 | no | every bar met (agreement 0.9707 ≥ 0.97, false still there 0 ≤ 0.01, answer rate 1 ≥ 0.9; cost ≤ 80) |
| T2 | idea3 | notScored | 4 | no | no row in this split (label rule; L2' is held-out) |
| T2 | idea5 | failsBars | 12 | yes | answer rate 0.4648 < 0.9 |
| T2 | idea7 | failsBars | 14 | yes | answer rate 0.4648 < 0.9 |
| T2 | idea8b | notAdopted | 4 | no | its refute was hit (lane README) |
| T2 | C6-AND, C6-OR | notScored | 27.3268 | no | no row in this split |
| T3 | idea3 | failsBars | 4 | no | plant recall 0.9 < 0.95 |
| T3 | idea7 | failsBars | 14 | yes | plant recall 0.8 < 0.95 |
| T3 | C5-A2-a | failsBars | 2 | yes | plant recall 0.8 < 0.95 |
| T4 | **idea4-A2** | **adopted** | 0 | no | every bar met (worst scenario 1 ≥ 0.75 and ≥ A0 worst 0 + 0.1) |
| T4 | idea8a-A1 | failsBars | 0 | no | worst scenario 0.0556 < 0.75 and < 0.1 |
| T4 | C2-A2-k1, k2, k3 | secondaryDiagnosticOnly | 13.4222 | no | bars met; cost 13.4222 > 10× the reference (floored 1) |
| T5 | idea6 | notAdopted | n/a | no | refute 1 was hit (lane README). T5 is decided on dev in every split |

Dev preview result: T1 none, T2 idea1, T3 none, T4 idea4-A2, T5 none.

The T2 adoption of idea 1 is close to the bar: 497/512 = 0.9707 against
0.97. Its bootstrap interval [0.9429, 0.9924] reaches below the bar. The bars
are applied to the point value, as the prereg writes them.

## Decisions prereg.json does not fix

Each decision was fixed at the time stamp shown, before the scoreboard
computed any number. The first scoreboard run was at 2026-12-10T16:29:35Z.

Before that, I had read every lane's README, including the lanes' own dev
numbers; the disclosures below say where that matters. No scoring code
(`lib/*.mjs`, `run-scoreboard.mjs`) was changed after the first scoreboard
run. Later changes touched only `test/`; see Deviations.

### D-T3FA (2026-12-10T15:51:23Z)

When it was fixed:
- After reading the base README's dev T3 baseline table, which the brief asked me to read.
- Before reading any detector lane's T3 number.

What L3 says about an unplanted original:
- Its source contains its L1a eraser.
- Its -O0 build does not leave its secret.
- prereg T3 counts both "a wipe never written" and "written and lost" as a secret left readable.
- noninterference item 11 does not score -O2 on originals.

Rule. A flag on an unplanted original is a **false alarm** if and only if it asserts "secret left" about the source or the -O0 artifact:
- (a) it was read from the -O0 artifact (idea 3 RESIDUE at -O0); or
- (b) it asserts that no wipe is written, at any level or from source:
  - hook `NO_WIPE_FOUND`;
  - idea 2 "no final overwrite";
  - idea 7 "left";
  - C5.

A flag whose "secret left" claim concerns only the -O2 artifact, while asserting that a wipe *is* written, is not a false alarm. This covers:
- hook `ELIMINATED`;
- idea 7 overwritten-deleted;
- VG-MEM-006, which flags a written fill as removable.

Such flags are counted in their own column (-O2-only, unscorable on L3).

How it is counted:
- The denominator is the originals the method answered.
- The raw "any flag" count is always reported beside the rate.
- For plant recall, any flag on a plant counts.
- Every T3 row names the level it reads.

### D1–D20 (2026-12-10T16:04:18Z)

**D1. Statement match (T1).** A candidate statement matches an eraser when
their byte ranges nest (equal, contains, or inside). This is the knockout
lane's judgement (`nests`), which fate-ledger's C1 reuses. Baseline spans are
matched by their own byte range.

**D2. T1 units.** Units are the active L1a erasers of the labelled files
(`inactiveBranch` excluded). Candidates are the distinct statements (or
unmapped rows, or spans) that a method proposes in a labelled file.
- recall = found / answered erasers.
- precision = matching candidates / candidates.

An eraser is unanswered when:
- idea 1: there is no class other than UNABLATABLE on either vendor, or no row;
- idea 2: the file has no usable final-store record;
- idea 3: the statement was not tried, or its phenotype is no-answer;
- C1: as for idea 1;
- union baseline: never (it is lexical);
- hook: `hook.how != detected`.

A matching candidate makes an eraser found regardless of these rules.

**D3. idea 1 T1 rule.** NULLIFIED at -O2 on at least one vendor, AND filter F.
This is the knockout README's headline rule, fixed there before its report.

**D4. idea 2 T1 rows.** The final-store -O2 records are read twice:
- value-filtered (primary, pre-registered);
- unfiltered (beside).

Unmapped rows are candidates of their own (final-store D8; fate-ledger
`fsCandidateStmts`).

**D5. idea 3 T1.** Phenotype rows with `wipe: true`: the lane's normalised
strict phenotype.

**D6. D2 recall (held-out).** For each D2 file, take the erasers whose line
range intersects `plantedTruth`'s.
- found: all of them are found;
- unanswered: none is a miss and one is unanswered;
- a D2 file with no such eraser is "no label" and is listed.

**D7. T2.** The universe is (file, clang-18 | gcc-13, -O0 | -O2) over the
labelled files with ≥ 1 active eraser.

A file with several erasers is read the same way by every method:
- lost if any eraser reads lost;
- kept if all read kept;
- otherwise unanswered.

This is fate-ledger `t2Reading`'s rule.

Per-method readings:
- idea 1, per eraser and cell: the knockout row's `changed` at that level (true → kept, false → lost); UNABLATABLE or null → unanswered.
- idea 3 / L2: the success-profile class. RESIDUE → lost; NONE or FRAGMENT → kept.
- idea 5, per eraser object (clang only): the sensed row with exactly that name. delta > 0 → lost; delta 0 → kept. Unanswered when the row is absent, refused or a duplicate name, or the file or control failed.
- idea 7: `t2Reading` over the ledger rows (clang only).
- idea 8b: arm `8b`. The dev fold is `LSO:<scenario>` and the held-out fold is `heldout`; pred 1 → lost.
- `verdictOf`: ELIMINATED → lost; SURVIVED → kept.
- rate table:
  - dev: leave-scenario-out majority (num/den > 1/2) of (idiom, vendor, level), from the baseline's T2 rows;
  - held-out: the baseline-heldout predictions;
  - no idiom → unanswered.

**D8. T2 metrics.**
- agreement = agree / answered.
- false still there = (answered, label lost, reads kept) / (answered, label lost).
- answer rate = answered / labelled cells.

Scopes: `all` (the headline), -O2, and clang-18 for the clang-only methods.

**D9. Bootstrap.** 2000 resamples.
- Scenarios are resampled whole, with replacement. This is a one-stage cluster bootstrap: files are not resampled within a scenario, because two-stage resampling counts the within-cluster variance twice.
- A file's clang / gcc / -O0 / -O2 cells, and a plant together with its original, move with their scenario.
- Cluster = the manifest `scenario` (for census rows, their task).
- PRNG: mulberry32, seeded with FNV-1a of `gw-scoreboard-v1|<row key>`.
- Interval: percentile, with linear interpolation at 0.025 / 0.975 over the defined resamples. Resamples with an undefined statistic are dropped and counted.

**D10. Comparison metric for combinations against single methods.** Computed
over all units, with an unanswered unit counted as wrong or not flagged.
- T1: found / n erasers.
- T2: correct / n labelled cells.
- T3: plant recall over all plants, minus the false-alarm rate (D-T3FA) over all originals.
- T4: top-1 over all files.

The interval of the difference comes from a paired cluster bootstrap.

Condition (1) compares against the best **single method** on that task and
label set: the prereg's wording, baselines excluded. The difference to the
best single **member** (the brief's wording) is shown beside it.

**D11. Error correlation.** Computed over the cells where both members
answered and a label exists. It reports P(B wrong | A wrong) and P(A wrong |
B wrong).
- not independent: either defined direction is ≥ 0.8;
- not assessable: no direction is defined, because no member is wrong anywhere. This blocks a claim, since a claim needs every condition to hold positively.

**D12. C6 (held-out L2' only).**
- AND: both lost → lost; both kept → kept; otherwise unanswered.
- OR: either lost → lost; both kept → kept; otherwise unanswered.

**D13. C5 primary.** Arm A2, variant a. This follows the prereg's text order
("idea 2 … (or idea 7)", "idea 4/8a"), and A2 is idea 4's pre-registered
success arm. A1 and variant b are shown beside.

**D14. C2.** The ranking arm's top-k is checked against idea 3:
- idea 3 "confirms" object O when a phenotype-wipe statement S of the file (`wipe: true`, an -O0 NONE→RESIDUE flip) writes O.
- The objects S writes are the knockout lane's filter-F `objects` of S.
- Top-1 after confirmation: within the top-k, confirmed objects move ahead of unconfirmed ones, and the order is otherwise kept. Every file is answered.
- Confirmed-only, beside: answered only when some top-k object is confirmed.
- idea 3 alone on T4: the first-declared confirmed candidate; unanswered if there is none.

The primary arm is A2, with A1 beside, for k = 1, 2, 3.

idea 3's secret delivery is built from `secret-roles.json`, the table that
defines L4. The label source is therefore shared, and the prereg clause
"never scored on a label a member produced" applies: no C2 claim, whatever the
numbers.

**D15. T4.**
- Hit: the top-1 is a local whose name is a truth name.
  - dev truth: the L4 `secretObjects`;
  - held-out D2 truth: the source's L4 `secretObjects` plus `plantedTruth.object`.
- Join by name, role local. If two candidates in the file hold the truth name, the file is unanswered (truth-ambiguous).
- Dev arms come from the file's LSO fold.
- A0: the baseline `a0Rule.pick`. An abstention is unanswered; the value with abstention as a miss goes in the note.
- Held-out: D2 files only, per scenario. The worst scenario is taken over the scenarios with ≥ 1 D2 file, on all files (adoption), with 3+ files beside.
- The "A0 + 10 pt" bar compares the method's worst scenario with A0's worst scenario.

**D16. T3 levels.**
- D-T3FA applies.
- idea 3: -O0, both compilers, both profiles (its item 11).
- idea 7: the fate at -O2 of the L4 secret object. On held-out there is no given object, so every unit is unanswered.
- C5: -O2.
- hook: -O2. The headline flag is ELIMINATED or NO_WIPE_FOUND; strict is beside.
- VG-MEM-006: source. The headline is "in the target body"; `inFile` is beside.
- The bootstrap unit is the source file (plant + original).

**D17. Cost.** Cost counts the compiler invocations per file that produce
assembly, IR or an object, in the task's split. AST-only dumps count 0 for
every method, and links are not counted. The reference is the task's
reference baseline:
- T1: union, 0;
- T2: `verdictOf`, 8 per file;
- T3: hook, 4 per file;
- T4: A0, 0.

A reference of 0 is floored at 1, so that "> 10×" stays defined.

**D18. Adoption logic.**
- Candidates: the methods of the eight ideas and the combinations. The baselines are the reference and are never adopted.
- notAdopted: the experiment's refute was hit. The dev verdicts come from the READMEs; on held-out, the refutes are recomputed where they are defined.
- A broken control → "no verdict". A combination inherits a member's "no verdict", but not its refute.
- Order: the bars, then secondary (answer rate < 90% or cost > 10×).
- Tie-break: fewer compiles, then no plugin, then name.
- idea 6 on T5: gated compiler clang-18 (toggle-matrix deviation 1), with strict beside. Refute 1 was hit on dev → notAdopted.

**D19. idea 1 D2 capture (held-out refute < 50%).** A D2 file is captured
when all its planted erasers (D6) are NULLIFIED at -O2 on ≥ 1 vendor; F is not
required. A spelling is captured when ≥ 2 of its files are. On held-out, the
non-wipe candidates per labelled file are recomputed too.

**D20.** T1 for C1 and T3 for C5 are read through fate-ledger's pure libs
(the `c1.mjs` functions and the `c5.jsonl` rows).

### D21–D29 (2026-12-10T16:17:59Z)

**D21. T1 matching details.**
- An eraser without a `stmtId` (dev: 0/208) is matched by no statement method. Whether it is answered follows the method's rule.
- Union and hook spans match by their own byte range.
- A candidate that nests only with an inactive-branch eraser is left out of precision.

**D22. T3 answered and flag rules, per method.**
- idea 3:
  - answered: some -O0 cell of the unit (either compiler, either profile) reads RESIDUE, FRAGMENT or NONE;
  - flag: RESIDUE in some -O0 cell;
  - every flag on an original is a false alarm.
- idea 7:
  - reads the L4 object's -O2 fate;
  - answered: fate ≠ unknown;
  - flag: `left` or `overwritten-deleted`;
  - false alarm: `left` on an original;
  - -O2-only: `overwritten-deleted` on an original.
- hook:
  - answered: ELIMINATED, NO_WIPE_FOUND or SURVIVED;
  - flag: ELIMINATED or NO_WIPE_FOUND;
  - false alarm: NO_WIPE_FOUND on an original;
  - -O2-only: ELIMINATED.
- hook strict: flag = ELIMINATED only.
- VG-MEM-006:
  - answered: `flagged != null`;
  - every flag on an original is -O2-only.
- C5:
  - answered and flagged come from the c5 row;
  - a flag on an original is a false alarm.

**D23. Which rows adoption reads.**
- T1: recall and precision (value on answered, scope `all`) and D2 recall.
- T2: the headline scope (`all`) on every label set the method is scored on. All of them must meet the bars.
- T3: values on answered.
- T4: the worst scenario on answered over all files. The bar's A0 term is A0's worst scenario on answered.

The answer rate for the secondary test is the minimum answer rate among the
rows the bars read.

**D24. Label-source sharing.** Two sharings are noted on the rows and in the
adoption reasons:
- A2 and L4 share the extern-contract construction.
- idea 3's secret delivery is built from `secret-roles.json`, which defines L4.

They block only the combination claim, not adoption.

**D25. Held-out refute recomputation.**
- idea 1: D2 capture (D19), and non-wipe candidates per labelled file.
- idea 2: candidate units per labelled file after the value filter.
- idea 3:
  - R1 is a control clause, so a hit means "no verdict";
  - R3 is computed over every held-out cell row (both profiles), literally, with the fitting-scenario share beside;
  - R2 is not recomputed, because its non-removable set comes from dev tables.
- idea 4: A1 below A0 in ≥ 3 D2 scenarios; A2 below A0, pooled over D2. A0 abstention counts as a miss.
- idea 5: non-wipe delta objects per labelled file, at -O2.
- idea 7: the unknown share on the D2 truth objects, and the rows without exactly one fate.
- idea 6 and 8b: dev verdicts only. There is no held-out L5, and 8b's bar is a leave-scenario-out quantity.

**D26. T4 ties.**
- Several rank-1 rows: the first-declared one wins (smallest declaration offset). This is the secret-rank lane's tie rule.
- C2 orders by rank, then by declaration offset.

**D27. C5 error correlation.**
- A wrong: answered, and the top-1 is not a deleted object (c5 `top1IsDeletedObject`).
- B wrong: the overwrite reader's reading on the plant's deleted object(s) contradicts L3.
  - variant a: the final-store finals of that object, value filter;
  - variant b: the fate-ledger t3 rows with `objectSource: 'deleted'`, flag = left.
- With several objects: flagged if any reads flagged; unanswered if one cannot be read and none is flagged.

**D28. Cost sources.** As in the Costs table above. Plugin builds: idea 2,
idea 5, idea 7, C1, C5.

**D29. The dev run is a preview.** It computes adoption with the same logic,
marked as a preview. T5 is decided on dev numbers, since no held-out L5
exists, and is labelled so.

### D30–D31 (2026-12-10T16:24:01Z)

**D30. Adoption candidates are the pre-registered primary readings only.**

| task | candidates |
|---|---|
| T1 | idea1; idea2 (value filter); idea3; C1 (value filter, exact) |
| T2 | idea1, idea3, idea5, idea7, idea8b, C6-AND, C6-OR |
| T3 | idea3, idea7, C5 (A2, variant a: D13) |
| T4 | idea4-A2, idea8a-A1, C2 (A2, k = 1, 2, 3) |
| T5 | idea6 |

These variants are scored but never adopted:
- idea 2 unfiltered;
- A1nc, A2nx, A2r;
- C5 with A1 or variant b;
- C2 with A1, or confirmed-only;
- the strict and inFile baselines.

**D31. Status order.**
1. no verdict: a broken control of the method or, for a combination, of a member. It comes before notAdopted because the prereg says a broken control is never a negative.
2. notAdopted: a refute of the method itself.
3. the bars. A bar that cannot be evaluated in the split, such as D2 recall on dev, gives `barsNotEvaluable`.
4. secondaryDiagnosticOnly.
5. meetsBars. Among the methods that meet the bars, the tie-break picks the one adopted.

### D32–D34 (2026-12-10T16:25:48Z)

**D32. C1's own criteria.** The prereg asks for "compiles ≤ 1/5, recall loss
≤ 1 pt". They are judged on fate-ledger `c1Summary`'s value-filter / exact
block, with compiles counted **with** the final-store prefilter (the
pipeline's honest cost). The ratio without the prefilter is shown beside.

**D33. Best single method per task** for the combination comparison: the
single primary readings of D30.
- T1: idea1, idea2, idea3.
- T2, on L2': idea1, idea3, idea5, idea7, idea8b.
- T3: idea3, idea7.
- T4: idea4-A2, idea8a-A1.

Best single member:
- C1: idea1 or idea2.
- C6: idea1 or idea3.
- C2: idea4-A2 or idea3 alone.
- C5: its members have no T3 reading of their own, and the scoreboard reports this.

C5 is also compared with the two T3 baselines.

**D34.** The held-out refute recomputations of D25 also run on dev, as a
cross-check against the lanes' README verdicts. On dev, the README verdict
decides.

### Disclosures

- **Lane dev numbers were seen first.** All decisions were taken after reading the lanes' READMEs, including their dev numbers. They are blind only to numbers the scoreboard computed. On held-out they are fully blind: no held-out output was opened.
- **D-T3FA** was fixed after reading the base README's dev T3 baseline table (hook 45/60 and 20/60; VG-MEM-006 15/60 and 27/60), but before reading any detector lane's T3 number.
- **D13 (C5 primary) is not blind.** The fate-ledger README's dev C5 table had been read. **D32** was likewise fixed after that README's dev C1 summary had been read.
- **D14 wording.** In my scratch log, the sentence on "idea 3 alone on T4" corrected itself mid-sentence. The rule as recorded at that time stamp is "the first-declared confirmed candidate", and that is what `lib/t4.mjs` implements. Only the wording was cleaned up here.
- **A2 / L4 circularity.** The secret-rank lane already reports that A2 and L4 share the extern-contract construction. A2's 360/360 on dev should be read with that in mind (D24). The prereg does not treat this as disqualifying for adoption, and neither does this lane.

## Deviations and post-hoc changes

- **No scoring code changed after the first scoreboard run (16:29:35Z).** The later edits were these:
  1. `test/stats.test.mjs`: a test that compared the percentile endpoints of two keys could pass by chance, because the endpoints happened to be equal. It now compares the two keys' resample streams.
  2. `test/cases/heldout-synth.mjs`: the synthetic baseline carried a span-table key whose name is on the fence list. `runner.test.mjs` imports the fixture by name, so the base fence failed. The key was unused (`t1.mjs` reads the baseline's `union` and `hook.spans`) and was removed.
- **idea 3 R1 denominator.** The noninterference README gives 0/2424; the dev recomputation gives 0/2448. 2448 − 2424 = 24, which equals the number of `HARNESS_MISMATCH` cells. The README probably excludes those cells from R1. This was not verified beyond the arithmetic. The verdict is the same.

- **Stage-4 follow-up (main agent, 2026-12-11), after the held-out result was recorded.** Two moves, neither changing a number: the runner's input reading went to `lib/load.mjs` (`--check` still reproduces `data/dev-scoreboard.json` and the held-out output is byte-identical), and `noninterference`'s phenotype derivation went from its runner to `../noninterference/lib/phenotype.mjs` (the stored `phenotype.json` of dev and held-out is reproduced byte for byte). Then `run-pin-floor.mjs` was added. It re-reads the stored noninterference rows at a floor matched to the PIN and scores them again; it measures nothing. Results and the stability rerun are in REVIEW.md §7.
- **Second stage-4 follow-up (main agent, 2026-12-11): the heap cells.** `noninterference` gained a post-hoc reading of the cells its window refused because their object lies outside it (its README, *Post-hoc / deviations*), and `run-object-region.mjs` lays those rows over the stored ones and scores again. Two gates come first: the heap validation must have held (exit 5 otherwise), and the identity check of `run-pin-floor.mjs` must hold. `l2Moves` moved from `run-pin-floor.mjs` to `lib/pinfloor.mjs` so both runners share it; `run-pin-floor.mjs --check` and `run-scoreboard.mjs --check` still reproduce their tracked files exactly. Results are in REVIEW.md §8.
- **Third stage-4 follow-up (main agent, 2026-12-11): the `load_pair` cells.** At the user's request, `noninterference` gained a harness for the one held-out function none of its 10 scenarios fits (its README, *Post-hoc / deviations*). `lib/objregion.mjs` gained `overlayAddedHarness`: a row that names a refused row replaces it, a profile the stored reading never ran is appended after the stored rows (so position-paired comparisons still line up), and a file is read whole or not at all. `run-object-region.mjs` gained a third gate (the added harness's validation must have held) and two variants, `objectRegion+addedHarness` and `objectRegion+addedHarness+pin`, each compared with its variant without the added harness. The output schema became `gw-object-region-v2`. The two earlier variants come out exactly as before, on dev and held-out. Results are in REVIEW.md §9.
- **Fourth stage-4 follow-up (main agent, 2026-12-11): the early-stop window.** At the user's request, `noninterference` now cuts the window of its early-stop validation cells at the exec stack pointer, and re-read those cells into `validate-early.jsonl` (its README, *Post-hoc / deviations*). Nothing here changed: the gates still read the stored validation files, and no scored row is an early-stop row. REVIEW.md §10.
- **Fifth stage-4 follow-up (2026-12-11): census T4.** The census held-out files were given L4 by the dev L4 rule (`../corpus/run-roles-census.mjs`, its README), and the labels were committed before any code that scores with them existed. `run-census-t4.mjs` scores T4 on the 92 resolved census files with the scoreboard's own T4 code and adoption logic; the 8 unresolved files (their task has no role-table row) are listed, not dropped. Gate: the rebuilt held-out T4 rows and T4 adoption must equal the stored ones. The learned arms are read from the final models and, beside that, from the stored dev leave-scenario-out fold models (`../secret-rank/run-census-lso.mjs`). Nothing in the pre-registered scoreboard changes. REVIEW.md §11.
- **Sixth stage-4 follow-up (2026-12-11): idea 3's knockout step for the originals it never reached.** `noninterference --phase followup-knockout` knocked out, at -O0, the 6 heap-key originals and the `load_pair` original from their re-read -O0 cells (§8, §9). `run-knockout-followup.mjs` appends those rows and plans to the §9 configuration, re-derives the phenotypes with the lane's code, and scores again. Five gates: both validations held, the identity check, the rebuilt §9 configuration equals the stored §9 scoreboards, the follow-up phenotype file is what the lane's code derives, and no other file's phenotype moves. REVIEW.md §12.

## What is not done, and limits

- **C7** (optional in the prereg) was not built by any lane, so it is not scored.
- **T5** has no held-out L5. It is decided on dev in every split (D29), and `toggle-matrix`'s held-out output (`b-heldout/`) is not read. Its schema was not given to this lane.
- **Census files have no L4**, so T4 on held-out is D2 only. The census files are not T4 units. *(Post-hoc: census L4 was labelled after stage 4 and T4 scored on it beside the pre-registered result; REVIEW.md §11. The pre-registered scoreboard still scores T4 on D2 only.)*
- **idea 7 on held-out T3**: there is no given object, so every unit is unanswered. The idea7 T3 row reports answered 0.
- **idea 3 R2** is not recomputed on held-out (D25). The dev verdict stands.
- **Held-out -O0 cells for idea 5 and idea 7** exist only if those lanes ran -O0 on held-out. Otherwise those cells are unanswered.
- **Held-out schemas** were checked against the writers' tracked code (see Inputs), never against a held-out file. If a held-out file differs from its dev counterpart, the run reports `problems` (exit 2), or a rule silently reads it as unanswered. Answer rates far below their dev values should be checked first.
- **`ci.yml` runs this lane's tests** (`run_suite gw-scoreboard …`, added by the main agent in stage 3).

## Held-out run (stage 3, main agent only)

From the repository root under WSL, with `LAB` set to the lab root:

    node compiler/eval/generalized-wipe/scoreboard/run-scoreboard.mjs --split heldout

The run writes `$LAB/gw-scoreboard/heldout/scoreboard.json` and nothing
tracked. Exit 0 means it wrote the file. Exit 2 means it wrote the file but
`problems` is not empty: each problem is printed, usually a missing held-out
lane output. Exit 3 means a required label file is missing.

The end-to-end path was tested on synthetic data only (`test/runner.test.mjs`).
That test covers the L2' schema, D2 recall, T4 per scenario, C6 AND/OR, the
held-out refute recomputation, determinism and exits 4, 3, 2 and 5.

## Verification

Each command was run from the repository root.

| command | result |
|---|---|
| `node --test "compiler/eval/generalized-wipe/scoreboard/test/*.test.mjs"` (Windows, Node v24) | 45/45 pass, exit 0 |
| `node --test compiler/eval/generalized-wipe/scoreboard/test/` (WSL, Node v18.19.1) | 46/46 pass, exit 0 (Node 18 also counts the fixture file as a test file) |
| `node --test compiler/eval/generalized-wipe/base/test/*.test.mjs` (the base fence; Windows and WSL) | 44/44 pass, exit 0 |
| `LAB=<lab root> node compiler/eval/generalized-wipe/scoreboard/run-scoreboard.mjs` (WSL) | exit 0; 150 rows, problems 0 |
| the same with `--check` | exit 0, "reproduced exactly (150 rows)" |
| `--check` after changing one value in the tracked file (0.9707 → 0.9708), then restoring it | exit 5 with a `MISMATCH` line; after the restore, exit 0 again |
