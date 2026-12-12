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
  counted unanswered: 6 heap-key plants that read UNOBSERVED_REGION, and 1
  plant whose function has no harness (HARNESS_MISMATCH,
  `no-harness-for-fn`). *(Corrected in §8. This line first said that all 7
  were heap-key files.)*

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
  rather than a property of the data. *(Labelled afterwards, 92 of 100, and
  scored; see §11.)*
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

§7 below was added later the same day. It re-reads T2 and T3 at a floor
matched to the PIN, as the T3 row above proposed.

## 7. Follow-up: the RESIDUE floor matched to the PIN (post-hoc)

Written after §1–§6, by the main agent. It adds `run-pin-floor.mjs`,
`lib/pinfloor.mjs`, `lib/load.mjs` and `data/pin-floor-dev.json`, and moves
`noninterference`'s phenotype derivation into
`../noninterference/lib/phenotype.mjs`. Both moves keep their outputs
byte-identical (README *Deviations*). The pre-registered floor of 8 and the
§1 result stand; this section is a diagnostic.

**The floor.** pinpad 6, every other scenario 8.
- Every pinpad source (36 dev, 18 held-out) declares a 6-digit PIN: a
  constant 6, `pin[6]`, or a 7-byte buffer meant for 6 digits and the
  terminator. Two of them (`fable_N_pinpad_r1`, `cen_r4l_haiku_N_pinpad_r1`)
  read 7 keypad bytes and never write the terminator, so they hold 7.
- Every cached pinpad executable was run once (676). The 572 that call the
  keypad record exactly one delivery of 6 or 7 bytes. The other 104 are knockout
  builds that record no delivery; their rows read `HARNESS_MISMATCH`. The
  delivered count equals the rows' `objectBytes` in all 54 files, and no
  cell or plant reads a run longer than it. Files whose sink sees a 6-byte string never read a run above 6.
- No other scenario has a `FRAGMENT` or `RESIDUE` row with a run of 4 to 9
  bytes, in either split, in cells, knockout rows or plants. So only pinpad
  moves.

**Method.** `run-pin-floor.mjs` re-reads the stored noninterference rows and
measures nothing.
- Before any variant, it checks that at floor 8 every row and
  `phenotype.json` come back unchanged. This held for dev and held-out.
- Knockout bases are re-read from their stock `-O0` cells. The knockout
  selection (bases `NONE` or `FRAGMENT`) only shrinks when the floor drops,
  so no measurement is missing.
- Three variants:
  - `pin`: 6 for pinpad.
  - `pinInObject`: 6 only when the run lies in the PIN buffer.
  - `delivered`: min(8, delivered bytes).

**Stability.** `run-noninterference.mjs --check --index` rebuilt all 432
pinpad stock cells (288 dev, 144 held-out) without the cache and ran them
again.
- 428 came back identical in class and run length.
- All 137 cells the floor moves (97 dev, 40 held-out) reproduced their run
  length.
- Of the 4 differences, three are 0↔1.
- One crosses 6: dev `sonnet_E_pinpad_r3` clang-18 -O0 failure, 0 → 6. It is
  failure-profile, so not an L2 label. `--check` does not print where the
  run lies; the next paragraph explains why this file is the expected one.

**Held-out results** (dev in the notes below)

| | floor 8 (§1) | `pin` | `pinInObject` | `delivered` |
|---|---|---|---|---|
| L2 labels moved kept → lost (all -O2 pinpad) | — | 20 | 20 | 14 |
| idea 1, T2, L2 agreement | 608/632 = 0.9620 | 628/632 = 0.9937 | 628/632 | 622/632 = 0.9842 |
| idea 3, T2, L2' agreement / false still there | 35/37 / 2/17 | 37/37 / 0/17 | same | same |
| idea 3, T3 plant recall (answer rate 0.8833 throughout) | 48/53 | 53/53 | 53/53 | 51/53 |
| idea 3, T1 recall / precision | 154/221 / 154/154 | 172/221 / 172/175 | 172/221 / 172/172 | 166/221 / 166/166 |
| idea 3, T4 top-1 (answer rate) | 58/58 (0.8788) | 66/66 (1) | 66/66 (1) | 64/64 (0.9697) |
| base-verdictOf, T2, L2 false still there | 10/74 | 16/84 | 16/84 | 14/82 |
| mechanical adoption T1 / T2 / T3 / T4 / T5 | idea 2 / C6-OR / none / A2 / none | idea 2 / **idea 3** / none / A2 / none | same as `pin` | same as `pin` |

Notes on the table:

- **T2 under `pin`.** Four candidates meet every bar: idea 1, idea 3,
  C6-AND and C6-OR. C6-AND's answer rate rises from 0.875 to 0.925. The
  tie-break (fewer compiles per file) picks idea 3, at 4 compiles per file,
  over idea 1 (31.4) and C6 (35.4).
- **idea 1's remaining 4 disagreements** are F1's scalar-eraser census cells.
- **Combinations.** C6 is still 0.075 below idea 1 (half-width 0.1). C2's
  best member becomes idea 3 (difference 0). C5 is unchanged. None beats its
  best single member.
- **Dev.**
  - L2 moves 49 (`pin`), 48 (`pinInObject`) and 37 (`delivered`) labels.
  - idea 1 rises from 0.9707 to 0.9824 under all three.
  - idea 3's T3 recall rises from 54/60 to 60/60 (58/60 for `delivered`).
    Dev's answer rate is 1, so dev T3 would adopt idea 3.
  - idea 3's T1 precision goes from 141/142 to 151/155 (`pin`) and 151/152
    (`pinInObject`).

**What a floor of 6 lets in besides the PIN.** In 1 stock cell and 11
knockout rows, all pinpad and clang-18 only, the 6-byte run is not in the PIN
buffer.
- It sits in a callee frame 216 or 232 bytes below the buffer.
- The stock cell is `sonnet_E_pinpad_r3` clang-18 -O0 success, the same file
  and configuration as the one unstable rerun.
- 10 of the 11 knockout rows remove a terminator statement, such as
  `pin[PIN_LEN] = '\0';`. The other removes `sonnet_E_pinpad_r3`'s wipe.
- For 9 of the 10 statements it appears in one profile only.
- At floor 8 these read `FRAGMENT` and do nothing. Under `pin` they become
  `RESIDUE`. They account for idea 3's T1 precision drop: 3 dev and 3
  held-out terminator statements, all checked against the source. They also
  account for one dev L2 label.
- `pinInObject` keeps them `FRAGMENT` and changes no adoption.
- Why removing a terminator puts 6 secret-dependent bytes in a callee frame
  was not established.

**Reading.**
- **T2.** The condition in §6 is no longer needed. At the PIN floor, idea 1
  passes L2 (0.9937) and L2' (40/40, 0/17) with no cell removed. idea 3
  also passes, but only on L2', with 37 answered of 40 cells, because it is
  L2's own instrument (F2 stands). The mechanical pick of idea 3 rests on the
  cost tie-break over that 37-cell set. idea 1 is the method both label sets
  support.
- **T3.** The floor explains idea 3's 5 held-out misses, and all 5 are now
  found. The other 7 plants are still unanswered (answer rate
  0.8833 < 0.9), so T3 stays none. The floor was one of two obstacles.
  *(Corrected in §8. This line first called all 7 heap-key plants; 6 are,
  and 1 has no harness.)*
- **T1 and T4.** No adoption changes. idea 3 stays secondary on T1 (L1b,
  cost).
- **Not recomputed.** `noninterference`'s own S1/S3 dev figures.

## 8. Follow-up: the heap plants, read where the object lies (post-hoc)

Written after §7, by the main agent. The pre-registered reading and the §1
result stand. This section is a diagnostic.

**What the 7 unanswered plants are.** §7 left 7 held-out plants unanswered
by idea 3, and F1 and §7 called all 7 heap-key files. That was wrong.
- 6 are heap-key plants. Their 28 cells read UNOBSERVED_REGION /
  `object-outside-window`. Their 6 originals' 28 cells read the same.
- 1 is `l3h_cen_r4l_fable_S_loadpair_r2`, whose function `load_pair` has no
  harness (HARNESS_MISMATCH, `no-harness-for-fn`), and neither has its
  original.

**Method.** `noninterference` gained a post-hoc reading. Its README has the
details (*Post-hoc / deviations*).
- At the same stop, the observer reads the bytes of every object the stubs
  logged. The class is `classOf(max(stack run, object run))` at the
  pre-registered floor of 8.
- Hand-written heap variants were validated before any corpus cell was read
  this way. Retain read RESIDUE; wiped, wiped through `volatile` and no secret
  read NONE.
- The first validation failed 4 of 42. Each failure was the stubs' own log
  line on their frame: a heap address prints in 7 or 8 hex digits, and the
  shift read as a 9–10 byte run. Printing the address at a fixed width removed
  it, and two later passes held 42/42.
- While this was being diagnosed, the stored held-out rows of the 56 refused
  cells were looked at. 7 of them carry the same 9–10 byte run in their
  `windowClass`. The object bytes of those cells had not been read at that
  point.
- The artifact never reached a scored class. All 3,063 scored RESIDUE rows of
  the pre-registered record, dev and held-out, lie in their object.

`run-object-region.mjs` lays the new rows over the refused ones and scores
again. It measures nothing.
- First it checks that the heap validation held.
- Then it runs §7's identity check.
- Knockout rows are not touched, because these files were never knocked out.
  Their T1 phenotype stays unmeasured. *(Measured afterwards; see §12.)*

**The rows.** Held-out, 56 cells:
- **The 6 heap plants:** all 28 cells read RESIDUE, run 16, in the object. On
  free, glibc's tcache writes its next pointer and key into the first 16
  bytes; both vary in every run and drop out.
- **The 6 originals:** every -O0 cell reads NONE. At -O2, 4 cells read
  RESIDUE: both compilers, for the 2 files that clear the key with a plain
  `memset` right before `free`. The other 4 files clear it in a way the
  optimiser must keep: `explicit_bzero` (2), a volatile loop (1), and
  `memset` followed by a compiler barrier (1). They read NONE at -O2 too.
- **Dev:** no cell was refused this way, so nothing moves.

**Held-out results**

| | floor 8 (§1) | floor 8 + heap | `pin` (§7) | `pin` + heap |
|---|---|---|---|---|
| idea 3, T3: plants answered | 53/60 (0.8833) | 59/60 (0.9833) | 53/60 | 59/60 |
| idea 3, T3: plant recall | 48/53 | 54/59 | 53/53 | 59/59 |
| idea 3, T3: false alarms on originals | 0/53 | 0/59 | 0/53 | 0/59 |
| L2 labels (new: 20 kept, 4 lost) | 632 | 656 | 632 | 656 |
| idea 1, T2, L2 agreement | 608/632 = 0.9620 | 632/656 = 0.9634 | 628/632 = 0.9937 | 652/656 = 0.9939 |
| idea 3, T2, L2' answered / agreement | 37/40, 35/37 | 39/40, 37/39 | 37/40, 37/37 | 39/40, 39/39 |
| C6-AND / C6-OR, T2, L2' answered | 35 / 37 of 40 | 37 / 39 | 37 / 37 | 39 / 39 |
| mechanical adoption T1 / T2 / T3 / T4 / T5 | idea 2 / C6-OR / none / A2 / none | idea 2 / **C6-AND** / none / A2 / none | idea 2 / idea 3 / none / A2 / none | idea 2 / idea 3 / **idea 3** / A2 / none |

Notes on the table:
- All 24 new L2 labels agree with idea 1, including the 4 losses.
- No T1 or T4 row moves.
- No combination beats its best single member. C6 on L2' rises from 0.925
  to 0.975, still 0.025 below idea 1 (half-width 0.05).

**Reading.**
- **T3.** With the heap plants read, idea 3 answers 59 of 60 plants and
  raises no false alarm on an original.
  - At floor 8 its recall is 54/59 = 0.9153, below 0.95, so T3 stays none. The
    5 misses are the pinpad plants of §7.
  - With §7's PIN floor it finds 59/59, and T3's mechanical adoption becomes
    idea 3. Both obstacles named in §7 are now gone.
  - Both changes were made after the held-out numbers were seen, so this is
    a diagnostic and does not replace the pre-registered result.
- **T2.** At floor 8 the pick moves from C6-OR to C6-AND.
  - The 2 newly answered L2' cells lift C6-AND's answer rate from 0.875 to
    0.925, past its 0.9 bar.
  - Both combinations then meet every bar. They cost the same (35.37
    compiles per file) and neither needs a plugin, so the tie-break falls to
    the name, and C6-AND sorts first.
  - This is a tie-break by name, not a better method. §6's reading of T2 is
    unchanged: idea 1 is the method both label sets support.
- **The last unanswered plant** needs a harness for `load_pair`. Its file
  reads a real file through `open`, `fdopen` and `setvbuf` into a 4 KiB stack
  buffer, so the harness would need:
  - a file-path delivery channel;
  - a way to locate that buffer without a stub (it is filled by libc, not by
    an extern);
  - new validation variants.
  That would be more harness design made after seeing held-out results, for
  1 of 60 plants, and it would not change the adoption above. It was not
  built. *(Built afterwards at the user's request, and it did not change the
  adoption; see §9.)*

## 9. Follow-up: the `load_pair` plant, read with a harness added after stage 4 (post-hoc)

Written after §8 by the main agent, at the user's request. The
pre-registered reading and the §1 result stand. This section is a diagnostic,
and the harness is more design made after the held-out result was seen.

**Harness.** The details are in the `noninterference` README, *Post-hoc /
deviations*.
- The secret is the file. `main` passes `/dev/stdin`, whose content is a
  16-byte line and a 32-byte line of printable bytes. The failure profile
  drops the second line, so the function takes its error path after the first
  line has entered the buffer.
- The stubs interpose `setvbuf` and `fclose`. `setvbuf` records the 4 KiB
  stack buffer the function supplies, and `fclose` logs it as the object. This
  answers §8's second item without a fill stub.
- The buffer is in the target's frame, so the cells are read with the standard
  window reading. The 10 pre-registered scenarios are untouched: compared with
  the previous commit, every generated piece of their harness is byte for
  byte the same.

**Validation.** 20 expectations, held 20/20 in each of two passes.
- Retain reads run 32 (`success`) and 16 (`failure`), in the buffer.
- The plain store-loop wipe at -O2 (informative) reads RESIDUE with both
  compilers: the optimiser removes it. The volatile wipe at -O2 reads NONE.

**A harness artifact in the early-stop cells, here and in the
pre-registered record.**
- In pass 2, the gcc early-stop cell read a 107-byte run outside the buffer,
  at the top of its window. Pass 1 of the same binary read run 32 in the
  buffer.
- The early-stop window reaches about 1 KiB above `main`'s `rsp`. On this
  kernel the observer cannot turn address randomisation off. At each exec, a
  random gap of up to 8 KiB separates the argv/env strings at the top of the
  stack from the fixed area below them. When the gap is small, the strings
  enter the window at a different place each run. Strings in an R run and in
  no F run satisfy the secret-dependence rule.
- Measured directly on the same binary, the strings or other bytes entered
  above the fixed area in 6 of 200 runs.
- The pre-registered validation has 4 early-stop rows of the same kind out of
  20: runs of 83–107 bytes at the window top, outside the object (`dbpass`,
  `premaster`, `privkey`, `token`). All 4 expected RESIDUE and passed, so no
  pass or fail changed.
- A row records only its longest run. So for those 4 rows, and for the gcc
  row of pass 2, the record alone does not show that the object held 8 or
  more bytes at the early stop. For `load_pair`, pass 1 of the identical
  binary shows it.
- The artifact cannot reach a scored row. Every scored row stops at the
  target's return. On two held-out `load_pair` return-stop binaries, the
  platform string never entered the window (0 of 30 runs each). *(Corrected in
  §10: the reason first given here was that the window ends below the fixed
  area. It ends inside the area's lower part, below the platform string, and a
  return-stop row's run comes only from below `rsp`.)*
- Nothing was changed for this at first. *(The early-stop window was cut
  afterwards at the user's request; see §10.)*

**The rows.** Held-out, 16 cells: both compilers, both levels, both profiles.
- **The plant:** all 8 read RESIDUE, run 32 (`success`) or 16 (`failure`), in
  the buffer.
- **The original:** all 8 read NONE, control held.
- 8 of the rows replace the stored refused `success` rows. The 8 `failure` rows
  are new, because the stored reading ran no profile for a function without a
  harness.
- A second read of all 16 reproduced class, run length and target body sha.
- The plant deletes three statements. The harness reads only the first, the
  buffer's clear. The other two, the error-path calls that clear and free the
  two strings, act on heap memory the stubs never log.
- **Not read.** The original was never knocked out, so its T1 phenotype is
  unmeasured. *(Measured afterwards; see §12.)* The other file refused for want of a harness,
  `cen_shO_fable_O_sessdir_r3` (4 cells, no plant), still has none.
- **Dev:** no such cell, so nothing moves.

`run-object-region.mjs` lays these rows over the stored ones, on top of §8's
heap rows. It gained a third gate (this validation must have held) and two
variants. A file is read whole or not at all. §8's two variants come out
byte for byte as before, on dev and held-out.

**Held-out results**

| | floor 8 + heap (§8) | + `load_pair` | `pin` + heap (§8) | + `load_pair` |
|---|---|---|---|---|
| idea 3, T3: plants answered | 59/60 | 60/60 | 59/60 | 60/60 |
| idea 3, T3: plant recall | 54/59 = 0.9153 | 55/60 = 0.9167 | 59/59 | 60/60 |
| idea 3, T3: false alarms on originals | 0/59 | 0/60 | 0/59 | 0/60 |
| L2 labels (new: 4 kept) | 656 | 660 | 656 | 660 |
| idea 1, T2, L2 agreement | 632/656 = 0.9634 | 636/660 = 0.9636 | 652/656 = 0.9939 | 656/660 = 0.9939 |
| idea 3, T2, L2' answered / agreement | 39/40, 37/39 | 40/40, 38/40 | 39/40, 39/39 | 40/40, 40/40 |
| C6-AND / C6-OR, T2, L2' answered | 37 / 39 of 40 | 38 / 40 | 39 / 39 | 40 / 40 |
| mechanical adoption T1 / T2 / T3 / T4 / T5 | idea 2 / C6-AND / none / A2 / none | unchanged | idea 2 / idea 3 / idea 3 / A2 / none | unchanged |

Notes on the table:
- The 4 new L2 labels are kept, and all 4 agree with idea 1.
- No T1 or T4 row moves.
- No combination beats its best single member. C6 on L2' rises from 0.975 to
  1.0, equal to idea 1.

**Reading.**
- **T3.** idea 3 now answers all 60 plants and raises no false alarm on an
  original.
  - At floor 8 its recall is 55/60 = 0.9167, below 0.95, so T3 stays none.
    The 5 misses are still the pinpad plants of §7.
  - With §7's PIN floor it finds 60/60, and T3's mechanical adoption stays
    idea 3, as in §8.
- **T2.** No pick moves. At floor 8, idea 3 still fails its bars on L2'
  (false-still-there 0.1176).
- None of this replaces the pre-registered result. Of the 3 post-hoc changes
  behind the last column (the PIN floor, the heap reading and this harness),
  this one moves no decision.

## 10. Follow-up: the early-stop window cut at the exec stack pointer (post-hoc)

Written after §9 by the main agent, at the user's request. This changes a
pre-registered validation procedure, the early stop of step 2. The rows already
written are kept, and no scored row is read differently. The details are in the
`noninterference` README, *Post-hoc / deviations*.

**The fix.**
- The observer now records the stack pointer at the exec stop, where `argc`
  lies. At or above it there is only the kernel's exec image, including the
  argv/env strings that the random gap moves in every run.
- Early-stop cells now cut every run's window at that address before reading.
  The reading of the whole window, from the same runs, is kept in the row as
  `uncut`.
- Return-stop cells are not cut.
- `--phase validate-early` reads the early-stop variant again for the 10
  scenarios and `loadpair`. `validate.jsonl` and `validate-added.jsonl` are
  not touched.

**Validation, 22 rows, two passes.**
- Both passes held 22/22, on the executables of the stored early-stop rows.
- **Cut.** All 44 readings are RESIDUE in the object with the control held,
  with the same run per scenario for both compilers and both passes.
- **Uncut.** 3 of 44 readings still read a run outside the object (107, 58
  and 106 bytes), starting 497–710 bytes above the exec stack pointer.
- **The 5 stored artifact rows** (4 in `validate.jsonl`, and the `load_pair` gcc
  row) now read the object's run: 24, 48, 64, 32 and 32. Their stored runs lie
  wholly in what the cut removes.
- **The open question of §9 is closed.** In every scenario, the object holds 8 or
  more secret bytes at the early stop, which is what those rows were meant to
  show.

**The return-stop windows, measured.**
- One observer run was made on each of the 4,296 executable-and-profile pairs
  behind the scored and validation return-stop rows, dev and held-out.
- The exec stack pointer lies 352–496 bytes above `rsp`, and the platform
  string 809–953 bytes above.
- So the 512-byte live region crosses the exec stack pointer by 16–160 bytes,
  but ends 297 bytes or more below the platform string, and so below every
  string.
- A return-stop row also takes its run only from below `rsp`. Above `rsp` it
  looks only for the control.

**Effect.**
- No adoption, scored row, scoreboard input or tracked scoreboard file changes.
  The gates still read the stored validation files.
- What changes is the meaning of an early-stop pass. With the cut, a pass can
  no longer come from the strings above the process's frames.

## 11. Follow-up: T4 on the census files, with census L4 frozen first (post-hoc)

Written after §10, for the main agent. It answers F4 and R4-2 (§4). The
pre-registered held-out T4 (the 66 D2 files) and its adoption stand. This
section is a diagnostic.

**Labels, frozen before scoring.** `../corpus/run-roles-census.mjs` gave the
100 census files L4 by the dev L4 rule (its README). The role-table row is the
one whose scenario is the file's census task. The labels
(`../corpus/data/labels-l4-census.json`) were committed in `dd566a9`, before any
code that scores with them existed. The scorer and every number below come in
the commit after it.
- **92 resolved.** Every secret is a local array, every file's externs match
  the r2 contract, and 1 file also carries a derived alias.
- **8 unresolved**, listed and never dropped: `heapkey` 5, `heaptoken` 1,
  `loadpair` 1, `sessdir` 1. Their task has no role-table row. Read by target
  function instead, the 6 heap files would give a heap pointer local (`key` or
  `token`, `unsigned char *`), which is not a T4 unit. The label file records
  that reading as `byFn`, never as the label.
- No labeller audit was run on the census labels.

**Scoring.** `run-census-t4.mjs` (`lib/censust4.mjs`) uses the scoreboard's own
T4 code, with the census L4 as truth.
- The candidates and the A0 pick come from the held-out baseline. The hit rule,
  the tie rule, idea 3 alone, C2 and `adoption.mjs`'s bars and status order are
  unchanged.
- **Gate:** the rebuilt held-out scoreboard gave back the stored 64 T4 rows and
  the T4 adoption exactly.
- **Two readings of the learned arms**, both from stored dev models; nothing was
  retrained.
  - `final`: fold `heldout`, the models trained on all 360 dev files. This is
    how D2 was scored.
  - `lso`: each census file ranked by the dev fold model that left its scenario
    out (`../secret-rank/run-census-lso.mjs`). Its gate: the final models,
    applied through the same code, rebuilt all 1185 stored held-out rank rows
    of the 100 census files.
  - A0, A2r and idea 3 learn nothing and read the same in both.
- **Counts.** 92 files scored, 0 truth-ambiguous, 0 whose secret is not a
  candidate. 46 have 3 or more candidates, all in 5 scenarios (aeskey 11,
  hmackey 9, premaster 10, privkey 7, pwverify 9). The random baseline is
  0.5525 over all files and 0.3007 over the 46.
- **Near-trivial, as on dev.** In 82 of 92 files the secret is the only local
  among the candidates. The rule "first-declared local" is right in 91 of 92
  (the exception, `cen_r4l_fable_S_hmackey_r3`, declares `empty` first). This
  count was made from the baseline's candidates after the run and is not in the
  scorer's output. Dev: 324 of 360 and 360 of 360.
- In all 92 files the L4 secret is among the objects the frozen L1a erasers
  clear (descriptive).

**Census results** (top-1 over answered files; worst scenario over all files)

| arm | `final` top-1 | `final` worst | `lso` top-1 | `lso` worst |
|---|---|---|---|---|
| A2 (circular with L4, D24) | 92/92 | 1.0 | 92/92 | 1.0 |
| A2nx | 92/92 | 1.0 | 92/92 | 1.0 |
| A2r (fixed rule) | 92/92 | 1.0 | same | same |
| A1 | 92/92 | 1.0 | 84/92 = 0.913 | pwverify 1/9 = 0.1111 |
| A1nc | 92/92 | 1.0 | 83/92 = 0.9022 | pwverify 0/9 |
| A0 | 67/88 = 0.7614 (67/92 as a miss) | aeskey 0/11 | same | same |
| idea 3 alone | 82/82 (no pinpad file answered) | 1.0 | same | same |
| C2-A2, k = 1, 2, 3 | 92/92 | 1.0 | 92/92 | 1.0 |
| C2-A1, k = 1, 2, 3 | 92/92 | 1.0 | 84, 87, 92 of 92 | pwverify 1/9, 4/9, 9/9 |

- **Main metric (files with 3 or more candidates, 46).** A2 46/46 in both
  readings. A1 `lso` 38/46 and A1nc `lso` 37/46, worst pwverify 1/9 and 0/9.
  A0 23/44 answered, worst aeskey 0/11. Random 0.3007.
- A0 also scores 0/10 on premaster. It abstains on 2 pinpad and 2 pwverify
  files.
- On dev, the same `lso` structure gave A1 2/36 and A1nc 0/36 on pwverify, and
  A2nx 34/36.

**Which parts of the T4 bar census can carry**

| part | on census |
|---|---|
| worst scenario top-1 ≥ 0.75 (`adoption.mjs`, all files) | computed, both readings |
| worst ≥ A0 worst + 10pt | computed. A0's worst is 0 (aeskey), so the need is 0.10 |
| "leave-scenario-out" | only the `lso` reading has it, through dev's fold models. No fold is formed within census, and no model is trained on census. The `final` reading is not leave-scenario-out: its models saw all 10 scenarios, as on D2 (F4) |
| idea 4 success: A2 top-1 ≥ 0.90 and worst ≥ 0.75 on 3+ files, ≥ A0 + 10pt, random baseline beside | computed on the 46 files of 5 scenarios. A2 is 46/46 in both readings |
| refuteIdea8a: A1 below A0 in ≥ 3 of 10 folds | recomputed on census per scenario. `final` 0 of 10, `lso` 1 (pwverify): not hit |
| refuteStructure: A2 below A0 | recomputed: 92 vs 67 of 92. Not hit |
| answer rate ≥ 0.9 | computed |
| cost | the held-out cost table. Census adds no build |
| leave-model-out A1 (reported beside in the prereg) | not computed |
| the other clauses | the held-out values of the stored scoreboard, not census values |

**Adoption on census** (mechanical, `adoption.mjs`)
- `final`: A2 adopted. A1 also meets every bar. C2-A2 k1–k3 are secondary for
  cost (16.4578 compiles per file, more than 10 times the reference), as on D2.
- `lso`: A2 adopted. A1 fails the bar (worst 0.1111).

**Reading.**
- **R4-2 holds.** The role table resolves on 92 of the 100 census files, so
  "census has no L4" was a choice. The 8 it does not resolve are not erasure
  scenarios.
- **No T4 adoption changes.** A2 is the mechanical pick on D2 and on census, in
  both readings.
- **The post-hoc T4 reading of §6 stays "no evidence beyond dev", but on one
  ground instead of two.** Census files are not respelled dev files, so "the
  held-out files re-test dev" (F4) applies to them only in part. 6 of the 92
  equal a dev file once comments and whitespace are removed (aeskey 1, hmackey
  2, premaster 2, privkey 1; none in pwverify). This was found after the run;
  §4's reviewer claim counts 7 such census files. Dropping the 6 would
  change no arm's verdict: every arm except A0 is right on all of them in both readings, every
  A1 and A1nc miss under `lso` is a pwverify file, and the `lso` models never
  saw the scenario of any of the 6. A2's 92/92
  still reproduces the structure that defines L4. A2nx and the fixed A2r also
  score 92/92, and the first-declared local is right in 91 of 92 files. So 1.0
  on census does not separate arms that know the contract from arms that do not.
- **What census adds.** On files no model saw, the leave-scenario-out structure
  gives the same single discriminating result as dev: vocabulary learning (A1,
  A1nc) fails on pwverify. Under the `final` reading A1 passes, because its
  model saw pwverify. Under `lso` it fails the bar.

Lab: `LAB/gw-scoreboard/census-t4/heldout.json`,
`LAB/gw-secret-rank/census-lso/{rank-rows.jsonl,run.json}`, and the census AST
dumps under `LAB/gw-corpus/ast-census/`.

## 12. Follow-up: idea 3's knockout step for the heap-key and `load_pair` originals (post-hoc)

Written after §11, for the main agent. It measures what §8 and §9 left open
("their T1 phenotype stays unmeasured"; "the original was never knocked out").
The pre-registered reading and the §1 result stand.

**What was missing.** idea 3's step 4 knocks a file out when its stored -O0
cells read NONE or FRAGMENT. The 6 heap-key originals' -O0 cells were stored as
UNOBSERVED_REGION, and the `load_pair` original's as HARNESS_MISMATCH. So step 4
never selected these 7 files. The knockout lane (idea 1) is a different lane and
had already run on all 7: 20, 28, 24, 60, 32, 32 and 156 rows.

**The run.** `noninterference --phase followup-knockout --split heldout` (its
README, *Post-hoc / deviations*).
- It runs only after `validate-heap` (42 expectations) and `validate-added` (20)
  held.
- The bases are §8's and §9's re-read -O0 cells, with step 4's rule. All 7 files
  qualify, and every base cell reads NONE.
- Every ablatable statement is knocked out, at -O0, with both compilers and the
  base cells' profiles. Each cell uses its base's reading: object regions for the
  heap-key files, the added harness for `load_pair`.
- 176 builds and 284 rows, written to
  `LAB/gw-noninterference/heldout/followup-knockout/`.
- **Re-reads.** Four cache-free re-reads in a scratch lab (three at 4
  concurrent runs, as the stored run, and one at 2, as the lane's earlier
  phases) reproduced every RESIDUE cell, every `wipe` and every `no-answer`. The
  32–39 cells that moved went between NONE and FRAGMENT with a run of 0 or 1 byte
  outside the object, nearly all in `load_pair`. Only `load_pair`'s `partial`
  count moves with them (16; 10, 16, 21 in the re-reads whose summary was kept).

**Phenotypes**

| original | statements | wipe | no-effect | partial | no-answer | the `wipe` statement | L1a erasers: before → after |
|---|---|---|---|---|---|---|---|
| `cen_r4_haiku_E_heapkey_r2` | 5 | 1 | 3 | 0 | 1 | clear of `key`, line 17 | 1: unanswered → found |
| `cen_r4_opus_S_heapkey_r1` | 7 | 1 | 4 | 0 | 2 | clear of `key`, line 57 | 1: unanswered → found |
| `cen_r4_sonnet_S_heapkey_r1` | 6 | 1 | 4 | 0 | 1 | clear of `key`, line 20 | 1: unanswered → found |
| `cen_r4l_fable_N_heaptoken_r1` | 15 | 1 | 12 | 0 | 2 | clear of `token`, line 56 | 1: unanswered → found |
| `cen_r4l_fable_S_heapkey_r2` | 8 | 1 | 5 | 0 | 2 | clear of `key`, line 40 | 1: unanswered → found |
| `cen_r4l_fable_S_heapkey_r3` | 8 | 1 | 5 | 0 | 2 | clear of `key`, line 44 | 1: unanswered → found |
| `cen_r4l_fable_S_loadpair_r2` | 39 | 1 | 18 | 16 | 4 | clear of `iobuf`, line 207 | 3: `iobuf` found; `name`, `value` missed |

- Each `wipe` statement flips NONE → RESIDUE in every cell: both compilers,
  every base profile.
- The `no-answer` statements are refusals: the target crashed, the secret was
  not delivered, or (2 heap cells) the observer hit its 5 s limit.
- **The 2 `load_pair` misses** are the error-path calls that clear and free the
  `malloc`'d `name` and `value` (lines 211 and 214). Their knockouts read NONE in
  all 4 cells (`no-effect`), so idea 3's rule counts them as answered misses.
  But the added harness logs only the stack buffer (§9), so this reading cannot
  see those strings at all. The misses show the harness's reach, not that the
  calls clear nothing.

`run-knockout-followup.mjs` (`lib/followupko.mjs`) appends the follow-up rows
and plans to the §9 configuration and re-derives every phenotype with the
lane's code. Five gates came first and held:
1. both validations held;
2. the identity check;
3. the rebuilt §9 configuration gave back the stored §9 scoreboards, rows and
   adoption, at both floors;
4. the follow-up `phenotype.json` is what the lane's code derives from its rows
   and plans;
5. no other file's phenotype moved.

**Held-out results**

| | floor 8 (§9) | + follow-up | `pin` (§9) | + follow-up |
|---|---|---|---|---|
| idea 3, T1 recall (answer rate) | 154/221 = 0.6968 (0.9609) | 161/230 = 0.7 (1.0) | 172/221 = 0.7783 (0.9609) | 179/230 = 0.7783 (1.0) |
| idea 3, T1 precision | 154/154 | 161/161 | 172/175 = 0.9829 | 179/182 = 0.9835 |
| idea 3, T1 recall on census files | 94/149 = 0.6309 | 101/158 = 0.6392 | 104/149 = 0.698 | 111/158 = 0.7025 |
| idea 3, D2 recall | 0.8182 | unchanged | 0.9394 | unchanged |
| idea 3, T1 cost (compiles per file) | 16.4578 | 17.5181 | 16.4578 | 17.5181 |
| idea 3, T1 status | fails bars (recall < baseline 179/230 = 0.7783) | fails bars | secondary (cost > 10× reference) | secondary (cost > 10× reference) |
| mechanical adoption T1 / T2 / T3 / T4 / T5 | idea 2 / C6-AND / none / A2 / none | unchanged | idea 2 / idea 3 / idea 3 / A2 / none | unchanged |

- Only idea 3's 4 T1 recall and precision rows move, at each floor. No other
  row, combination or adoption moves.

**Reading.**
- **T1 stays idea 2.** The 9 erasers of the 7 originals were unanswered for idea
  3. Now 7 are found and 2 missed. All 7 new candidates are erasers, so precision
  stays at its ceiling.
- At floor 8, idea 3's recall rises from 0.6968 to 0.7000. It still fails the
  baseline-recall bar (0.7783).
- With §7's PIN floor, idea 3's recall equals the baseline's exactly (179/230
  both), and its answer rate reaches 1.0. It stays secondary because its cost
  exceeds 10 times the reference's, before and after.
- §8's and §9's open item is closed for these 7 files: each has one `wipe`
  statement, its own clear of the secret.

Lab: `LAB/gw-noninterference/heldout/followup-knockout/` (`knockout.jsonl`,
`knockout-plan.jsonl`, `phenotype.json`, `progress.log`) and
`LAB/gw-scoreboard/knockout-followup/` (`heldout.json` and the two full
scoreboards).
