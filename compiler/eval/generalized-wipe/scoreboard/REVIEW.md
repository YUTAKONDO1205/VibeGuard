# Stage 4: adversarial review of the held-out result

Written 2026-12-11, after the held-out scoreboard run
(`run-scoreboard.mjs --split heldout`, exit 0, problems 0). Nothing in
`lib/`, `run-scoreboard.mjs`, `data/` or any lane was changed by this review.
The pre-registered (mechanical) adoption result stands as computed. Every
"post-hoc reading" below was formed **after** the held-out numbers were
seen. It is reported next to the mechanical result with old and new values,
as `prereg.json` `readMeFirst` requires. It does not replace that result.

## 1. Mechanical held-out result (as computed)

| task | adopted | basis |
|---|---|---|
| T1 | idea 2 (final-store) | recall 197/230 = 0.8565 >= baseline union 179/230 = 0.7783; D2 recall 66/66; precision 197/205 = 0.961 |
| T2 | C6-OR | on L2' only: 37/37 answered correct, answer rate 37/40 = 0.925, false "still there" 0/17 |
| T3 | none | best: idea 3, plant recall 48/53 = 0.906 (< 0.95), answer rate 53/60 |
| T4 | idea 4 A2 | worst-scenario top-1 1.0 on the 66 D2 files (A0 worst 0.0) |
| T5 | none | idea 6 notAdopted by its dev refute 1 |

No combination met `combinations.betterThanSingle`. C1 is below idea 2
(-0.465, CI [-0.596, -0.320]); C6-AND and C6-OR are below idea 1 on L2'
(-0.125 and -0.075); C5 is below idea 3 (-0.117, CI [-0.304, 0.020]); C2
equals A2 (difference 0) and shares its label source.

## 2. How the review was run

- R1 (circularity, label leakage) x2, R2 (same instrument, confounds) x2,
  R4 (completeness) x1. These were independent model agents. They received
  code and rows only, through a copy of the held-out score rows with the
  adoption, combination and refute sections removed. They were told no
  conclusion.
- R3 (reproduction) x4. Each recomputed a deterministic 10% sample of every
  lane's frozen rows (ordered by sha256 of the row key), dev and held-out,
  in a fresh lab with an empty compile cache. The frozen lab was read-only;
  afterwards no file under it was newer than the start of the review. The
  fence mutation was run by the main agent on a worktree of the commit that
  added this lane: one forbidden name was planted into a real file per
  (lane, kind), 25 files across 10 lanes, this one included. The real fence
  test turned red and named the file in 25/25 plantings, and was green again
  after each restore.
- The main agent re-checked every finding that moves an adoption decision
  against the raw rows, with its own join code (§3). Findings marked
  "reviewer claim" were not re-checked.

## 3. Findings that move an adoption decision (re-checked by the main agent)

**F1. L2 reads a fully retained 6-7 digit PIN as "kept" (T2, T3).**
`noninterference` classes a run shorter than its floor of 8 as FRAGMENT. The
corpus PINs are 6-7 digits, and its README says so (lines 223-224). The
scoreboard maps FRAGMENT to kept (`lib/labels.mjs:77`, D7).
- On held-out, idea 1 disagrees with L2 on 24/632 cells. All 24 are -O2
  cells where L2 says kept and idea 1 says lost.
  - 20 of them are pinpad cells reading FRAGMENT with run 6 or 7.
  - The other 4 are 2 census files x 2 compilers whose L1a eraser is a
    scalar (`expected = 0; diff = 0;`, `len = 0;`). They read NONE 0.
- Two of the 20 pinpad cells are also L2' cells
  (`d2_d09_sonnet_S_pinpad_r2` clang-18 -O2, `d2_d22_sonnet_N_pinpad_r1`
  gcc-13 -O2). There, both blind readers say lost, with the eraser absent.
- With the 20 pinpad FRAGMENT cells unlabelled, idea 1 on L2 scores
  608/612 = 0.9935. As computed, it scores 608/632 = 0.9620, below the 0.97
  bar.
- The same floor accounts for all 5 of idea 3's held-out T3 misses: 5
  pinpad plants that read FRAGMENT 6/7 at -O0. Its other 7 plants are
  heap-key files that read UNOBSERVED_REGION and are counted unanswered.

**F2. The T2 label rule is asymmetric in adoption (T2).**
`lib/t2.mjs:22-23` scores idea 3, C6-AND and C6-OR on L2' only, and every
other method on L2 and L2'. `decideTask` requires the bars on every label set
of a method and has no betterThanSingle or member check.
- idea 1 fails only "L2: agreement >= 0.97" (0.962).
- On L2', idea 1 scores 40/40 with 0/17 false "still there". C6-OR scores
  37/40, and its cost is 35.37 compiles/file against idea 1's 31.37.
- C6-OR is adopted because it is exempt from L2, where its own member
  idea 3 provides the label. It is not adopted because it is better.

**F3. C6-OR is not a pre-registered candidate (T2).**
`prereg.json` `combinations` names C6 as "idea 1 (O1) AND idea 3 (O4) (T2).
Scored on L2' only." The OR reading was added by scoreboard decision D12 and
admitted as an adoption candidate by D30. C6-AND fails its answer rate
(35/40 = 0.875).

**F4. Held-out T4 is not the pre-registered quantity, and it is a re-test of dev (T4).**
- The bar is "leave-scenario-out worst fold top-1 >= 75% and >= A0 + 10pt".
- The held-out models were trained on all 360 dev files (secret-rank
  README line 63, `run-secret-rank.mjs:623`). The 66 scored files are D2
  files: each is a dev file with one statement respelled, and it carries
  that file's dev L4 object (D15).
- Every arm except A0 scores 1.0 there. A2 also shares its construction
  with L4 (secret-rank README).

**F5. 32 of the 664 held-out T2 cells leave every L2 denominator unrecorded (T2).**
- `universe()` iterates over the cells idea 3 labelled. The 32 cells are:
  - 4 cells of a file with no active eraser;
  - 24 UNOBSERVED_REGION cells;
  - 4 HARNESS_MISMATCH cells.
- `counts.t2.L2` reports 632 cells and 0 excluded, and `absent` does not
  list them.

## 4. Findings that qualify a number but do not move a decision

- **D2 was selected with idea 1's own oracle** (R1a-3, R1b-3; re-checked):
  `corpus/prereg-stage1.json` admits a D2 source only if its wipe span is
  WIPE_ELIMINATED at -O2 on both vendors in the tracked ablation rows. 16 of
  the 17 L2' "lost" cells and 116 of the 144 held-out L2 "lost" cells are D2
  -O2 cells. On the 28 census cells that L2 labels lost, idea 1 reads all 28
  lost, so its false "still there" stays 0/28 outside D2 (main agent's
  count).
- **idea 2's T1 advantage comes from D2** (R1a-4; re-checked on the rows):
  - census: idea 2 recall 125/158 = 0.791, against the union baseline's
    149/158 = 0.943 and the hook's 129/158 = 0.817;
  - D2: idea 2 72/72, union baseline 30/72.

  D2's selection makes every planted wipe a dead final store into a local
  aggregate, which is idea 2's scope. final-store's five dev-tuned rule
  changes (its README) were not re-measured on held-out.
- **-O0 halves every T2 error rate** (R2b-2; re-checked): all 144 held-out
  L2 "lost" cells are -O2. The "all" scope mixes in an equal number of -O0
  cells that every method gets right.
- **Scalar erasers count as a lost wipe** (R2b-3; re-checked on the 4
  cells): idea 1's T2 reading has no filter F, so a register-only scalar
  `x = 0;` that is NULLIFIED turns its cell to lost while the buffer wipe is
  LIVE.
- **C5 may flag a plant from its source text** (R1b-2; reviewer claim):
  idea 2 runs at pipeline start and A2 reads the AST, so a flag may only
  mean "the deleted overwrite statement is missing". L3 has no "written and
  lost" positive to tell the two apart.
- **The C5 error correlation drops every unit where A2 fails** (R2a-2;
  reviewer claim). The C5 claim already fails condition 1.
- **The T5 gate was re-set per compiler after the spikes ran** (R2b-6;
  reviewer claim). gcc-13 defines `_FORTIFY_SOURCE=3` at -O2, so a strict
  reading is "no verdict" rather than notAdopted. Either way, T5 adopts
  nothing.
- **Census T4 could be labelled** (R4-2; reviewer claim): the role table
  resolves on the census erasure files, so "census has no L4" is a choice
  rather than a property of the data.
- **7 census files are r2 dev files up to whitespace or comments** (R1b-5;
  reviewer claim). 4 of the 60 held-out L3 plants come from them.
- **Decisions were fixed after the held-out lane outputs existed in the
  lab** (R1b-4). Blindness of the build agents rests on their transcripts.
  The main agent audited each one (no access to a held-out path), but this
  cannot be shown from the outputs alone.

## 5. Reproduction (R3)

| lane | sampled rows | identical | not identical |
|---|---|---|---|
| knockout | 2380 (dev and held-out, 6 row files) | 2380 | 0 |
| toggle-matrix | 860 | 860 | 0 |
| base (w cells, both baseline files) | 672 | 672 | 0 |
| secret-rank | 2337 | 2337 | 0 |
| fate-ledger | 307 | 307 | 0 |
| final-store | 181 | 173 | 8: `facts.module` only (see below) |
| buffer-sensor | 312 | 310 | 2: C++ `o4.json` incidental run counters |
| noninterference | 1466 class-bearing cells (plus plans and derived files) | see below | see below |

- **final-store:** the facts cache key hashes the source bytes, not the file
  name. Byte-identical r2 files therefore inherit the first file's module
  name: 47/720 records at each level. All other fields, the rows and the
  verdicts agree. The main agent confirmed one group: four r2 files with
  identical sha256.
- **noninterference:** runtime readings are not bit-reproducible.
  - In the sample, 12/1466 cells changed class, all NONE <-> FRAGMENT. No
    cell moved into or out of RESIDUE, so no sampled L2 or L2' label moved.
  - Needle lengths (1-3), register counts and ASLR-dependent heap offsets
    differ in many rows.
  - The frozen side of a flipped cell was re-read by the main agent. The
    repeated re-runs (majority value restored) are a reviewer claim.
- The r2 corpus holds at least 30 groups of byte-identical files (56 extra
  copies). The bootstrap resamples whole scenarios, so the copies inflate n
  but not the interval's unit.
- `base/data/baseline-dev.json` gained its T3 section after the lanes froze.
  Three tracked records (secret-rank `data/run-summary.json`, knockout
  `data/report-dev.json`, `data/repro-set-dev.json`) still name its old
  sha256 `d5ed11a3...`. The sections they read are unchanged: the other keys
  are equal, in the same order. secret-rank `--check` and both lanes' tests
  pass.

## 6. Post-hoc reading per task (formed after the held-out numbers were seen)

| task | mechanical | post-hoc reading | why |
|---|---|---|---|
| T1 | idea 2 | idea 2 for respelled deletable wipes only. On natural code the spelling table is better. | §4: census 0.791 vs 0.943 |
| T2 | C6-OR | idea 1, conditionally. Under the pre-registered candidates no method passes. With the pinpad FRAGMENT cells unlabelled, idea 1 passes L2 (0.9935) and L2' (40/40, 0/17). | F1, F2, F3 |
| T3 | none | none (unchanged). The floor of 8 causes idea 3's misses; a floor matched to the secret length is the next experiment, not a result. | F1 |
| T4 | idea 4 A2 | no evidence beyond dev: A2 is circular with L4, and the held-out files re-test dev | F4 |
| T5 | none | none (or "no verdict" under a strict gate) | §4 |

Combinations: none is better than its best single member, under either
reading.
