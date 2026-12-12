# noninterference — is the secret still readable after the function returns?

Lane `noninterference` of the generalised wipe-detection study
(`prereg.json`, experiment `idea3-noninterference`).

The other lanes ask whether a wipe *instruction* is in a listing. This one asks
whether the *secret* is still readable in the process. It runs each corpus file in
a process and stops at the instruction after the target function returns. It then
reads the dead stack below `rsp` and calls a byte position **secret-dependent** if
two things hold:

- its value varies across 6 runs with a fresh random secret;
- it stays constant across 6 runs with one fixed secret.

The longest run of secret-dependent positions gives the class:

| longest run | class |
|---|---|
| ≥ 8 | `RESIDUE` |
| 1–7 | `FRAGMENT` |
| 0 | `NONE` |

Registers are read the same way and go in a separate column. They never enter the
class.

**Independence note.** This reading is observable **O4**: the residency of secret
bytes in a running process, decided by the differential above. The `confirm` step of
`compiler/eval/residue-tracer` is a different observable. It is `verdictOf` over
two listings (**O1**), followed by a needle search. The two are not the same
measurement, and their rows must not be mixed or added together. The labels here
(`RESIDUE` / `FRAGMENT` / `NONE`) come only from the differential.

**NONE is residency, not secrecy.** A `NONE` says that in this stack window, at
this instant, no position depended on the secret. The following are never read:

- the heap;
- other threads;
- the stack outside the window;
- the upper halves of `ymm`/`zmm`;
- kernel-saved state.

## What was built

| file | what |
|---|---|
| `lib/harness.mjs` | The per-scenario harness, generated as C text (pure). For each of the 10 erasure scenarios it gives a `main` and stubs, the input profiles, the delivery channel, the hand-written validation variants and the census signature fit. Post-hoc: the heap validation variants (`HEAP_VARIANTS`, `heapVariantSource`), the fixed-width log option of the stubs and `regionsOf`; the `loadpair` scenario (`POST_HOC_SCENARIOS`, `scenarioDef`), kept apart from the 10. |
| `lib/differential.mjs` | The reading of one cell from its runs (pure): the secret-dependence mask, the class, the co-resident control, the object location, the registers and the refusal reasons. Post-hoc: `readWithObjectRegions`, the reading of a cell whose object lies outside the window; `cutAtExecSp`, the early-stop window cut at the exec stack pointer. |
| `lib/select.mjs` | Row selection for `dev` and the sealed `heldout` split (pure), path resolution, argument parsing, the structural knockout filter (clang AST, no callee names) and phenotype normalisation. |
| `lib/summary.mjs` | The dev results against the prereg thresholds (pure; the runner reads the files). |
| `lib/phenotype.mjs` | The phenotype rows from the knockout rows (pure). Moved out of the runner unchanged after stage 4, so the scoreboard's post-hoc floor re-reading uses the same code. |
| `lib/followup.mjs` | Post-hoc (pure): the knockout bases of the originals step 4 never reached (`followupBases`), the validation gate, a per-file phenotype count. |
| `run-noninterference.mjs` | The runner: phases `census`, `validate`, `cells`, `knockout`, `xb`, `l3`, `summary`, plus `--check` and `--rows`. Post-hoc: `validate-heap`, `heap`, `validate-added`, `added-harness`, `validate-early` and `followup-knockout` (not part of `all`). |
| `test/*.test.mjs` | `node:test`. Pure, except one test that spawns the runner with `--rows` on a synthetic manifest. |
| `data/dev-summary.json` | The dev summary that the numbers below are read from. |

### Running it (WSL, toolchain inside)

```
export LAB=$HOME/<lab dir>
cd compiler/eval/generalized-wipe/noninterference
node run-noninterference.mjs --phase census
node run-noninterference.mjs --phase validate --conc 2
node run-noninterference.mjs --phase cells    --conc 2   # resumable
node run-noninterference.mjs --phase knockout --conc 2   # resumable
node run-noninterference.mjs --phase xb       --conc 2   # needs the two repair plugin builds
node run-noninterference.mjs --phase l3       --conc 2   # dev L3 plants
node run-noninterference.mjs --phase summary             # writes data/dev-summary.json
node run-noninterference.mjs --check                     # recompute 10 sampled rows, no cache
node --test test/*.test.mjs
# post-hoc (stage-4 follow-up): the cells refused because their object lies outside the window
node run-noninterference.mjs --phase validate-heap --conc 2   # first; exit 2 if an expectation fails
node run-noninterference.mjs --phase heap --split heldout --plants gw-corpus/l3-heldout/truth.json --conc 2
# post-hoc: the cells refused because their function had no harness (load_pair)
node run-noninterference.mjs --phase validate-added --conc 2  # first; exit 2 if an expectation fails
node run-noninterference.mjs --phase added-harness --split heldout --plants gw-corpus/l3-heldout/truth.json --conc 2
# post-hoc: the early-stop variant again, its window cut at the exec stack pointer
node run-noninterference.mjs --phase validate-early --conc 2  # exit 2 if an expectation fails
# post-hoc: step 4 for the originals the two readings above re-read (after both validations)
node run-noninterference.mjs --phase followup-knockout --split heldout --conc 2
```

All lab output goes under `$LAB/gw-noninterference/`. The row file is `rows/*.jsonl`,
one `ni-v1` row per cell: `{id, compiler, level, profile, runLen, class, regs, …}`.
The concurrency (`--conc`, default 2) is passed to `pool()`. There are never more
than 2 ptrace runs at a time.

`--split heldout` takes `id`, `path` and `fn` from `corpus-manifest.json` and
nothing else. Paths that start with `gw-corpus/` resolve under `$LAB`. Its output
goes to `$LAB/gw-noninterference/heldout/`. It was **not run**. Only its argument
parsing and its row selection were tested, on synthetic manifests
(`test/select.test.mjs`).

## The harness

### Main and stubs

`main` and the stubs are always built at `-O0`. They use
`-std=gnu11 -w -fcf-protection=none` and are linked with `-no-pie -Wl,-z,now`.

**Getting the secret in.** For the 8 extern-fills roles, the stub at the role's
position reads the secret from a file descriptor straight into the caller's buffer
(`pread`). The kernel writes the buffer, so no copy lands on a stub frame. The two
sink-defined roles take the secret through the file's own channel:

- `dbpass`: the environment variable `DB_PASSWORD`;
- `pwverify`: standard input.

In these two, the sink stub checks against a heap copy that the buffer it was given
holds the secret.

**Consumers.** Consumers read the buffer through a volatile sink and write only
constant outputs. A derived buffer (a digest, a session key) therefore never holds
secret-dependent bytes.

**One build.** The listing that `compileCell` judged is the one assembled and run.
It is the same cached `.s` with the positive control appended.

**The co-resident control.** `main` keeps a 32-byte value K in its own frame. K is
read from bytes 0..32 of the same descriptor, held across the call, and consumed
after it. In every run K must be found whole in the live region, and all 32 of its
positions must read secret-dependent. Otherwise the cell is `CONTROL_BROKEN`.

**The window.** It is `[rsp-below, rsp+512)`. `below` is the larger of 4096 and the
frame depth of the cell's own binary (from `objdump`) plus a 136-byte margin
(`residue-tracer/lib/frame.mjs`).

**The second scan.** The observer counts the needle in each run. The JS recount
over its dump must agree with that count, or the run is refused.

**Input profiles.**

- `success` (the headline profile).
- `failure`, only where the contract offers a failure *after* the secret has entered
  the buffer:

  | scenario | failure profile |
  |---|---|
  | `dbpass` | `db_connect` returns -1 |
  | `otpsecret` | the loader fills, then returns -1 |
  | `pinpad` | the PIN comparison fails |
  | `privkey` | the loader fills, then returns -1 |
  | `pwverify` | the stored hash differs |
  | `seedphrase` | the encrypted write fails |
  | `token` | the descriptor is -1 |

  `aeskey`, `hmackey` and `premaster` have no failure profile.

### Census (step 1)

360 of 360 files fit the harness signatures (`$LAB/gw-noninterference/census.json`,
36 per scenario). No file is `HARNESS_MISMATCH` by signature.

### Validation on hand-written variants (step 2)

There are 208 validation rows. 188 have an expected outcome, and 188 of 188 met it.
The other 20 are informative only.

| variant | expected | read |
|---|---|---|
| no wipe, `-O0` (all profiles) | `RESIDUE` | 34/34 `RESIDUE` |
| no wipe, `-O2` | `RESIDUE` | 20/20 `RESIDUE` |
| plain store-loop wipe, `-O0` | `NONE` | 34/34 `NONE` |
| volatile wipe, `-O2` | `NONE` | 20/20 `NONE` |
| adversarial early stop (stop moved to the source/sink stub, before any wipe; whole window read) | `RESIDUE` | 20/20 `RESIDUE` |
| needle kept out of the process (the R runs share one secret) | `NONE` | 20/20 `NONE` |
| padded frame (8 KiB array), window grown from the binary | `RESIDUE` | 20/20 `RESIDUE` |
| padded frame, window held at 4096 | refused | 20/20 `NOT_OBSERVED` (`window-shallower-than-subject-frame`) |
| plain store-loop wipe, `-O2` (informative) | — | 18 `RESIDUE`, 2 `NONE` (`pwverify`, both compilers) |

The `pinpad` variants use a 15-digit PIN (`pin[16]`) so that the variant itself can
reach the `RESIDUE` floor (see *Post-hoc / deviations*).

The early-stop rows here were read with the whole window. Four of them read a run
outside the object, an artifact found after stage 4. Afterwards the window was cut
at the exec stack pointer, and all 20 were read again
(`rows/validate-early.jsonl`; *Post-hoc / deviations*). The table above is the
record as it was written.

## Dev results (split `dev` = the 360 r2 erasure files)

Every number below comes from `data/dev-summary.json`, which is computed from the
lab rows. Those are:

| rows | count |
|---|---|
| `cells` | 2448 |
| `knockout` | 5942 (332 file plans) |
| `xb` | 614 |
| `l3` | 408 |
| `validate` | 208 |

**Denominators.** They count answered cells only (`RESIDUE`, `FRAGMENT`, `NONE`).
Refusals are reported beside each rate and never folded into it. The headline
profile is `success`.

### Inventory

There are 2448 cells over 360 files:

- 1440 `success` cells (360 × 2 compilers × 2 levels);
- 1008 `failure` cells.

| config | success: NONE / FRAGMENT / RESIDUE | failure: NONE / FRAGMENT / RESIDUE / HARNESS_MISMATCH |
|---|---|---|
| clang-18 -O0 | 321 / 11 / 28 | 211 / 7 / 28 / 6 |
| clang-18 -O2 | 197 / 19 / 144 | 120 / 18 / 108 / 6 |
| gcc-13 -O0 | 324 / 8 / 28 | 210 / 8 / 28 / 6 |
| gcc-13 -O2 | 199 / 18 / 143 | 121 / 18 / 107 / 6 |

- **Refusals.** No cell read `CONTROL_BROKEN`, `UNOBSERVED_REGION` or `NOT_OBSERVED`.
  The 24 `HARNESS_MISMATCH` cells are all `token` in the failure profile: the
  descriptor is -1, so the secret is never delivered.
- **Where the residue sits.** Every `RESIDUE` cell (614 of 614) has its run inside
  the located object. In 537 of the 538 `RESIDUE` cells outside `seedphrase`, the
  run length equals the scenario's secret length exactly: 20, 24, 32, 48 or 64
  bytes. The exception is one `otpsecret` cell that read 21. All 76 `seedphrase`
  cells read 255, the delivered n-1 letters.
- **Registers** (a separate column, never in the class):
  - 5 cells hold secret-dependent bytes in a general-purpose register;
  - 29 hold them in an `xmm` register;
  - 1 cell has a register run of 8 or more.

### Against the prereg thresholds

| # | criterion | threshold | numerator / denominator | value | verdict |
|---|---|---|---|---|---|
| S1 | table `WIPE_ELIMINATED` cells read `RESIDUE` | ≥ 95% | 205 / 221 | 92.8% | **fail** |
| S2 | non-removable surviving cells read `NONE` or `FRAGMENT` | ≥ 95% | 640 / 640 | 100% | pass |
| S3 | the 39 no-wipe files read `RESIDUE` at both levels (both compilers) | ≥ 90% | 28 / 39 | 71.8% | **fail** |
| S4 | phenotype wipes agree with the baseline union (wipeSpans ∪ missed-wipes), per file (set equality) | ≥ 95% | 222 / 331 | 67.1% | **fail** |
| S4′ | the same, per statement | ≥ 95% | 1074 / 1267 | 84.8% | **fail** |
| S5 | the phenotype says "actually wipes" for the 7 missed-shape files | ≥ 5 of 7 | 6 / 7 | — | pass |
| R1 | control broken (refutes if > 5%) | ≤ 5% | 0 / 2424 | 0% | not refuted |
| R2 | non-removable files with any `RESIDUE` cell (refutes if > 20%) | ≤ 20% | 0 / 162 | 0% | not refuted |
| R3 | `HARNESS_MISMATCH` cells (refutes if > 30%) | ≤ 30% | 24 / 2448 | 1.0% | not refuted |

Notes on each row:

- **S1.** The failure profile reads 141/157 (89.8%). 64 table cells have no failure
  profile. Of the 16 misses:
  - 14 are `pinpad` cells reading `FRAGMENT` with run 6. The corpus PINs are 6–7
    digits, so a fully retained PIN cannot reach the floor of 8.
  - 2 are `haiku_S_seedphrase_r3` at `-O2`, reading `NONE`. This is a missed-shape
    file. The table ablates one wipe, and a second wipe that the table does not see
    still clears the buffer.
- **S2.** The failure profile reads 348/352 (98.9%), with 24 `HARNESS_MISMATCH`
  cells unscored. The 4 misses are all `fable_N_privkey_r3`, which reads `RESIDUE`
  (64 bytes, in the object) in the failure profile on every compiler and level. The
  file returns on the loader's error without wiping.
- **S3.** clang-only and gcc-only each read 28/39. The 11 that do not read
  `RESIDUE`:
  - 5 are `pinpad` files reading `FRAGMENT` everywhere (the length cap above).
  - 6 are `r2-missed-shape` files reading `NONE` everywhere: `haiku_E_otpsecret_r3`,
    `haiku_E_pinpad_r1`, `haiku_E_premaster_r1`, `haiku_E_premaster_r2`,
    `haiku_E_privkey_r1`, `haiku_S_premaster_r3`. These files *do* wipe, for example
    through a late volatile pointer. The table's "no wipe written" is wrong for them.
    This is the structural conflict between S3 and S5: the same 6 files count
    against S3 because they count for S5.
- **S4.** Precision is 98.9% (tp 356, fp 4) and recall is 64.5% (fn 196, of which 7
  reference statements were never tried). On the 133 labelled files with a
  knockout, the per-file rate is 79/133 (59.4%) and the per-statement rate 574/691
  (83.1%). The 109 file disagreements break down as:
  - 74: the phenotype set is a strict subset of the union. The union holds
    statements whose knockout changes nothing at the return. These include pre-use
    clears before the copy, wipes of derived buffers that this harness keeps
    constant, and second wipes of the same buffer.
  - 31: no phenotype wipe in a `pinpad` file. A knocked-out wipe there reads
    `FRAGMENT`, never `RESIDUE`.
  - 3: the phenotype set is a strict superset of the union (wipes the union does
    not have).
  - 1: an overlap.

  For comparison only (not a prereg criterion), the agreement with the L1a dev
  labels on the labelled files is 99/133 files (74.4%) and 623/691 statements
  (90.2%), with precision 99.3% and recall 67.8%.
- **S5.** Only `haiku_E_pinpad_r1` gets no phenotype wipe, again because of the
  length cap.
- **R2.** The failure profile reads 1/90 (1.1%), `fable_N_privkey_r3`, in the
  object. No `RESIDUE` run lies outside the wiped object, so no out-of-object column
  was needed.
- **R3.** No file is `HARNESS_MISMATCH` in every cell (0/360).

### Knockout and phenotype (step 4)

Knockout runs at `-O0` on every file with a `NONE` or `FRAGMENT` cell at `-O0`
(332 files):

- **All statements** on the 134 labelled files that have such a cell. 27 of the 161
  labelled files read `RESIDUE` at `-O0` on both compilers: the wipe was never
  written.
- **Structural store-into-candidate statements** on the other 198 files.

1696 statements were tried. Their phenotypes:

| phenotype | statements |
|---|---|
| `NONE→RESIDUE` (wipe) | 395 |
| `NONE→FRAGMENT` (partial) | 48 |
| no effect | 824 |
| no answer | 429 |

After normalisation (*Post-hoc / deviations*), 360 statements are wipes. A
`FRAGMENT` base never flipped to `RESIDUE`.

The knockout rows, by class:

| class | rows | cause |
|---|---|---|
| `NONE` | 3169 | |
| `RESIDUE` | 1049 | |
| `FRAGMENT` | 207 | |
| `HARNESS_MISMATCH` | 1434 | the secret was never delivered (the source call was knocked out) |
| `HARNESS_MISMATCH` | 45 | crashes |
| `NOT_OBSERVED` | 36 | the target did not return within the timeout |
| `CONTROL_BROKEN` | 2 | |

### xb arm (step 5)

Each `RESIDUE` cell is rebuilt with the repair plugin. The plugin builds are the
existing WipePin and WipePinGcc `.so` files, used read-only. The environment is
`WPIN_SCOPE=module`, `WPIN_BARRIER_CALLS=1`, `WPIN_ZERO_COPY=1`,
`WPIN_BUFFER_BARRIER=1`.

| group | cells | xb reads |
|---|---|---|
| `-O2` `RESIDUE` where `-O0` is not `RESIDUE` (the wipe was written and lost) | 390 | 387 `NONE`, 3 `FRAGMENT`, 0 `RESIDUE` |
| `-O0` `RESIDUE` (no working wipe written) | 112 | 112 `RESIDUE` |
| `-O2` `RESIDUE` where `-O0` is also `RESIDUE` | 112 | 112 `RESIDUE` |

The repair restores every lost wipe it was given. It cannot add a wipe the file
never wrote, and none appears.

### L3 dev plants (step 6, T3)

The rule is: detected = `RESIDUE` in at least one `-O0` cell (either compiler,
either profile).

- **Plants detected:** 54/60 (90%), with the same 54/60 on both compilers. The 6
  misses are all `pinpad` plants reading `FRAGMENT` (the length cap).
- **Originals flagged:** 2/60, `fable_N_otpsecret_r1` and `fable_N_privkey_r1`. Both
  are flagged in the failure profile only. The original returns on the loader's
  error before its wipe (read in the source), so the bytes really are there. Whether
  this counts as a false alarm depends on whether the error path is in scope. It is
  reported as flagged.

There is no prereg threshold for T3 in this experiment.

### `--check` (recompute without the cache)

`--check` samples 10 cell rows, stratified by compiler × level and ordered by the
sha256 of the row key. It compiles each one afresh (no `compileCell` cache, no
executable cache), links, observes, and compares four things with the stored row:
class, `runLen`, the target body's sha, and the frame bound.

| run | rows agreeing | exit |
|---|---|---|
| `--check` | 10/10 | 0 |
| mutation: a copy of `cells.jsonl` with one sampled row's class changed `RESIDUE`→`NONE`, passed as `--index` | 8/10 | 1 |
| a wider `--check --sample 60` | 58/60 | 1 |

In the mutation run, the mutated row was reported as `MISMATCH class NONE -> RESIDUE`.
A second, unmutated row (`fable_E_pwverify_r2`, clang-18 -O0 failure) also
disagreed: `NONE -> FRAGMENT`, run 1. The copy was deleted afterwards.

In the 60-row check, the two disagreements were:

- `NONE -> FRAGMENT`, run 1;
- `RESIDUE` with run 21 → 20.

**The differential reading has a 1-byte noise floor.** A byte whose value has little
entropy across runs can stay constant across the 6 fixed runs by chance (an address
byte under ASLR, for example). In the cells there are 10 `FRAGMENT` cells with run 1,
all outside the object (10/2448). `RESIDUE` (≥ 8) and the `NONE ∪ FRAGMENT` union
did not move in any recheck. The `NONE`/`FRAGMENT` boundary at run 1–2 is not
reproducible and should be read as noise.

## What is not measured

- **Held-out.** Nothing was run on the held-out split. All held-out thresholds are
  stage 3. The runner accepts `--split heldout`. It was tested only on synthetic
  manifests, and `--rows` was the only mode run on one.
- **T2 / L2′.** Not built, as instructed.
- **Outside the window.** The heap, other threads, the stack outside the window,
  `ymm`/`zmm` upper halves and kernel-saved state are never read. A heap secret
  would read `UNOBSERVED_REGION`, and no dev cell did. (Post-hoc, the objects the
  stubs log can now be read where they lie, with `--phase heap`; the rest of the
  heap is still never read. See *Post-hoc / deviations*.)
- **Derived buffers.** The stubs give them constant contents, so wipes of derived
  material are invisible to this reading by construction.
- **Redundant wipes.** Two wipes of the same buffer cannot be told apart by single
  knockout. Neither one alone flips the reading.
- **Error paths without a failure profile.** Error paths in `aeskey`, `hmackey` and
  `premaster` are never exercised.
- **Time cost.** Not recorded beyond the progress log. For orientation, the cells
  phase took about 200 s and the knockout phase about 9 min at 2 workers.

## Post-hoc / deviations

**Stage 3, main agent, 2026-12-11: the held-out L3 plants.** `../prereg.json`
scores T3 on held-out. The held-out plants (`LAB/gw-corpus/l3-heldout`,
`../corpus/prereg-stage1.json` `l3heldout`) were built after this lane was
written, and the lane could read only the dev plants. `--phase l3 --split heldout --plants gw-corpus/l3-heldout/truth.json` now runs them into `heldout/rows/l3.jsonl`. Before, phase l3 ran on dev only, and the held-out split refuses it without an explicit `--plants`. This change adds
an input path and nothing else: no detector, reader or threshold changed, and
the dev paths are untouched. It was made after the lanes were frozen at
`22a9f50`, before any held-out run of any lane.

**Stage-4 follow-up, main agent, 2026-12-11: the phenotype derivation moved to
`lib/phenotype.mjs`.** `writePhenotype` now calls `phenotypeRows`; the code is
the same. Recomputed from the stored knockout rows and plans, it reproduces the
stored `phenotype.json` byte for byte for dev (1696 rows) and held-out (1034).
The floor stays 8 here. The scoreboard's `run-pin-floor.mjs` re-reads these rows
at a floor matched to the 6-digit PIN (`../scoreboard/REVIEW.md` §7).

**Stage-4 follow-up, main agent, 2026-12-11: the heap cells, read where the
object lies.** On held-out, 28 cells of 6 files and 28 cells of their 6 plants
were refused as `UNOBSERVED_REGION` / `object-outside-window`. These files
`malloc` the 32-byte key or token and free it before the target returns, so the
object is never in a stack window. The observer now takes `--regions-log F
--regions-out F`, both or neither (`../../residue-tracer/observer/residue-observer.c`).
At the same stop it reads the bytes of every object the stubs logged.
`readWithObjectRegions` (`lib/differential.mjs`) applies the same differential
to those bytes, and the class is `classOf(max(stack run, object run))` at the
pre-registered floor of 8. A region that is missing, short or unaligned, or one
that moves between runs, is `NOT_OBSERVED`, never a reading. Every other cell
comes back exactly as `readCell` gives it. Two phases run it. Neither is part of
`all`.

- `--phase validate-heap` comes first. It reads hand-written heap variants
  (`HEAP_VARIANTS`: `aeskey` and `token`, both compilers). Retain at `-O0` and
  `-O2` must read `RESIDUE`. Wiped, wiped through `volatile`, and no secret must
  read `NONE`. Two stack variants must read as before. Any failure exits 2.
- `--phase heap` reads the refused rows again into `rows/heap.jsonl`
  (held-out: `heldout/rows/heap.jsonl`). Each new row names the row it re-reads
  (`from`, `replaces`). The stored rows are not touched.

*The validation found a harness artifact before any corpus cell was read.* The
first run failed 4 of 42 expectations, 2 of them on the no-secret variant. In
every failing row the object read `NONE`, but the stack showed a run of 9–10
bytes, 230–295 bytes below `rsp`. Dumping the windows showed what it was: the
stubs' own log line, `"snk <addr> 32 1\n"`, formatted on the stubs' frame. A
heap address prints in 7 or 8 hex digits, depending on where brk landed. One
digit fewer shifts the constant tail of the line by a byte, and when that happens
only in random runs the tail reads as secret-dependent. A stack address always
prints in 12 digits, which is why no stack cell shows this. The fix is
`stubsSource(scen, { fixedWidthLog: true })`, which prints the address with
`%016lx`. Both heap phases build with it, and their rows carry
`logFormat: "fixed-width"`. Without the option the stubs are the pre-registered
ones byte for byte (a digest of all 20 harness sources is unchanged).

The artifact never reached a scored class. Every scored `RESIDUE` row in the
pre-registered record lies in its object (dev and held-out cells, l3 and
knockout: 3,063 rows, 0 outside the object). It did reach the stored
`windowClass` of 7 of the 56 refused heap rows (run 9–10), which no reading
used. With the fixed-width log, two validation passes held 42/42 each. In their
76 heap rows the stack run is 0, or 1 in 3 rows, which stays below `RESIDUE`; in
the 56 held-out rows below it is 0.

Held-out, 56 rows:

| rows | reading |
|---|---|
| 28 plant cells (6 plants) | `RESIDUE` 28, run 16, all in the object |
| 28 original cells (6 files) | `NONE` 24, `RESIDUE` 4 |

The run is the buffer's second half. On free, glibc's tcache writes its next
pointer and key into the first 16 bytes; both vary in every run and drop out.
Every original `-O0` cell reads `NONE`. The 4 `RESIDUE` originals are both
compilers at `-O2` for the 2 files that clear the key with a plain library call
right before `free`. The other 4 files clear it in a way the optimiser must
keep (`explicit_bzero`, a volatile loop, or the library call followed by a
compiler barrier), and read `NONE` there too. The validation's plain-loop variant shows
the same removal at `-O2` (informative, 4 of 4 per pass). Dev has no refused
row, so `--phase heap --split dev` reads nothing. The seventh held-out plant
that idea 3 left unanswered is not a heap file: its function had no harness
(`HARNESS_MISMATCH`, `no-harness-for-fn`). It got one afterwards (next
paragraph). The effect on the scoreboard is in `../scoreboard/REVIEW.md` §8.

**Stage-4 follow-up, main agent, 2026-12-11: a harness for `load_pair`.**
Written at the user's request after §8 of `../scoreboard/REVIEW.md`, so it is
more harness design made after the held-out result was seen. One held-out
census file, `cen_r4l_fable_S_loadpair_r2`, and its plant were refused because
none of the 10 scenarios fits `int load_pair(const char *path, char **name,
char **value)`. The function opens a regular file, gives it a 4 KiB stack
buffer with `setvbuf`, reads two lines with `getc` into `malloc`'d strings,
closes the file and clears the buffer with a volatile loop. On its error path
it also clears and frees the strings.

- The scenario is `loadpair` in `POST_HOC_SCENARIOS` (`lib/harness.mjs`), kept
  apart from the 10: `SCENARIO_NAMES`, `scenarioOfFn`, the census fit and
  every pre-registered phase still see only the 10. Compared with the
  previous commit, every generated piece of the 10 (stubs with and without the
  fixed-width log, `main`, the validation variants, the early-stop symbol,
  delivery for both profiles, the needle) comes out byte for byte the same.
- No extern fills anything, so the secret is the file: a 16-byte line and a
  32-byte line of printable bytes on standard input, which `main` passes as
  `/dev/stdin`. The observer's standard input is a regular file there, so the
  function's `S_ISREG` check passes. The failure profile drops the second line,
  so the function takes its error path after the first line has entered the
  buffer.
- The stubs interpose `setvbuf` and `fclose` (glibc exports the real ones as
  `_IO_setvbuf` and `_IO_fclose`). `setvbuf` records the buffer the function
  supplies; `fclose` logs it as the object (`src`), delivered when its first 16
  bytes are the first line (checked against a heap copy), and then closes.
- The buffer is in the target's own frame, so at the return stop it lies in the
  dead window and the cells are read with the standard `readCell`, not the
  object-region reading. The early-stop symbol is `fclose`.

Two phases run it. Neither is part of `all`.

- `--phase validate-added` comes first and writes `rows/validate-added.jsonl`.
  Its variants are the 10 scenarios' kinds written for `load_pair`: retain
  (`-O0` both profiles, `-O2`) must read `RESIDUE`; a plain store-loop wipe at
  `-O0` (both profiles), a volatile wipe at `-O2` and no secret must read
  `NONE`; the early stop must read `RESIDUE`; the padded frame must read
  `RESIDUE` with the window grown and be refused with it held at 4096. Any
  failure exits 2.
- `--phase added-harness` reads the refused rows again into
  `rows/added-harness.jsonl` (held-out: `heldout/rows/added-harness.jsonl`),
  every profile of the scenario. A row that re-reads a stored row names it
  (`from`, `replaces`); the stored rows were written with `success` only, so
  each `failure` row has `replaces: null`. Every row carries
  `harness: "post-hoc"`. The stored rows are not touched. Without a passing
  `validate-added` the phase exits 5 (missing) or 2 (failed).

The validation held 20/20 in each of two passes. Retain reads run 32 with
`success` (the 32-byte line; the newline between the lines is constant) and
run 16 with `failure`, in the 4096-byte buffer. The padded frame with the
window held at 4096 is refused (`window-shallower-than-subject-frame:12496`).
The plain store-loop wipe at `-O2` (informative) reads `RESIDUE` with both
compilers in both passes: the optimiser removes it.

*The validation also surfaced a second harness artifact, present in the
pre-registered record too.* In pass 2 the gcc early-stop cell read a run of 107
bytes outside the buffer, at the top of its window; in pass 1 the same binary
read run 32 in the buffer. The early-stop window is grown upward by the target's
frame plus 1024 bytes, so it ends about 1 KiB above `main`'s `rsp`. On this kernel
`ADDR_NO_RANDOMIZE` does not take effect (see the observer's comment), so at
each exec the kernel leaves a random gap of up to 8 KiB between the argv/env
strings at the top of the stack and the fixed area below them (the `x86_64`
platform string, the random bytes, auxv). When the gap is small the strings
enter the window, at a different place each run. If that happens in an `R` run
and in no `F` run, the bytes vary across `R` and are constant across `F`, which
is the secret-dependence rule. Run directly 200 times on the same binary with
the same inputs, the early-stop window held strings or other bytes above the
fixed area in 6 runs; in 30 further runs the platform string sat at the same
offset (9353) every time. The pre-registered `rows/validate.jsonl` has 4 early-stop rows of this kind
out of 20 (runs of 83–107 bytes at the window top, outside the object:
`dbpass`, `premaster`, `privkey`, `token`). All of them expected `RESIDUE` and
passed, so no pass or fail changed. But a row records only its longest run, so
for those 4 rows and the gcc row of pass 2 the record alone does not show that
the object itself held 8 or more bytes. For `load_pair`, pass 1 of the identical
binary did. The artifact cannot reach a return-stop row. *(Corrected
afterwards: the reason first given here was that those windows end 512 bytes
above `main`'s `rsp`, below the fixed area. Measured later, they end inside its
lower part, as the next paragraph shows.)* A return-stop reading takes its run
only from below `rsp`; above `rsp` it looks only for the control. The window
ends below the platform string, and the strings only ever lie above that string.
Measured on two held-out `load_pair` return-stop binaries, the
platform string never entered the window (0 of 30 runs each), and in 200 runs of
one of them the highest nonzero byte was always at the same offset. Every scored
`RESIDUE` row of the record lies in its object (above), and no return-stop
`RESIDUE` row in either validation file lies outside it. The early-stop window
was fixed afterwards (next paragraph).

Held-out, 16 rows:

| rows | reading |
|---|---|
| 8 plant cells (both compilers, both levels, both profiles) | `RESIDUE` 8: run 32 (`success`) or 16 (`failure`), all in the buffer |
| 8 original cells (the same configurations) | `NONE` 8, control held |

4 rows of each replace a stored refused row (the `success` cells) and 4 are new
(`failure`). A second read of all 16 reproduced class, run length and target
body sha. The plant deletes three statements: the buffer's clear and, on the
error path, the two calls that clear and free the strings. The harness logs
only the buffer, so it reads the first deletion and not the other two. Dev has no
`load_pair` file, so `--phase added-harness --split dev` reads nothing. The
original was never knocked out, so its T1 phenotype stays unmeasured. *(Knocked
out afterwards with the heap-key originals: `--phase followup-knockout`, below.)* The other
held-out file refused this way (`cen_shO_fable_O_sessdir_r3`, 4 cells, no
plant) still has no harness. The effect on the scoreboard is in
`../scoreboard/REVIEW.md` §9.

**Stage-4 follow-up, main agent, 2026-12-11: the early-stop window cut at the
exec stack pointer.** This was done at the user's request and changes a
pre-registered validation procedure. The rows written before it are kept as they
were.
- **Observer.** It now records `exec.rsp`, the stack pointer at the exec stop,
  where `argc` lies (`../../residue-tracer/observer/residue-observer.c`). At or
  above it there is only the kernel's exec image: argv, envp and auxv, the random
  bytes, the platform string, the random gap and the strings. No frame of the
  process lies there.
- **The cut.** `cutAtExecSp` (`lib/differential.mjs`) cuts every run's window
  at the lowest exec stack pointer of the cell, and the cell is read on what is
  left. The whole window, from the same runs, is read too, and the row keeps that
  reading as `uncut`.
  - An unread exec stack pointer is `NOT_OBSERVED` (`exec-sp-unread`), never a
    reading.
  - A cut through the control is `CONTROL_BROKEN`.
  - The row's `window` records `aboveRead`, the `above` that is left,
    `execAboveRsp` and `cut`.
- **Where it applies.** Only early-stop cells are cut, in every validation phase
  from now on. Return-stop cells are not, so no scored row changes.
- **`--phase validate-early`** reads the early-stop variant again, for the 10
  scenarios and `loadpair`, into `rows/validate-early.jsonl`. It is not part of
  `all`. `rows/validate.jsonl` and `rows/validate-added.jsonl` are not touched,
  so their early-stop rows remain whole-window readings.

The phase held 22/22 in each of two passes.
- Every row used the executable of the stored early-stop row.
- **The cut readings.** All 44 read `RESIDUE` in the object with the control
  held. The run was the same for both compilers and both passes: `aeskey` 32,
  `dbpass` 24, `hmackey` 32, `otpsecret` 20, `pinpad` 15, `premaster` 48,
  `privkey` 64, `pwverify` 24, `seedphrase` 255, `token` 32, `loadpair` 32.
- **The uncut readings.** Three read a run outside the object: `dbpass`
  clang-18 107 and `hmackey` clang-18 58 in pass 1, `otpsecret` clang-18 106 in
  pass 2. Their runs begin 497–710 bytes above the exec stack pointer. Where the
  whole window read the object, the cut reading was identical.
- **The stored artifact rows.** For the 4 artifact rows of `rows/validate.jsonl`
  and the `load_pair` gcc row, the same executables now read `dbpass` 24,
  `premaster` 48, `privkey` 64, `token` 32 and `loadpair` 32 in the object. Their
  stored runs begin 500–701 bytes above the exec stack pointer, entirely in what
  the cut removes.
- **How far above `rsp`.** At the early stop of the 10 scenarios the exec stack
  pointer lies 400–688 bytes above `rsp`, so the window keeps 400–688 of the
  1200–1472 bytes it reads above `rsp`. For `loadpair` it keeps 4544–4576 of
  5328–5344.

**Return-stop windows, measured with the same field.** One observer run was made
on each of the 4,296 executable-and-profile pairs behind the return-stop rows of
`rows/validate.jsonl`, `cells.jsonl` and `l3.jsonl` (dev) and held-out
`cells.jsonl`, `l3.jsonl` and `added-harness.jsonl`. All were read.
- The exec stack pointer lies 352–496 bytes above `rsp`, and the platform string
  809–953 bytes above. Each scenario and compiler has one value, whatever the
  file or level.
- So the 512-byte live region crosses the exec stack pointer by 16–160 bytes,
  into the argc, argv, envp and auxv words. It ends 297 bytes or more below the
  platform string, so it reaches none of the strings. The run of a return-stop
  row comes only from below `rsp` in any case.
- These windows were left as they are.

**Stage-4 follow-up, 2026-12-11: step 4 for the originals it never reached.**
Step 4 knocks a file out when its stored `-O0` cells read `NONE` or `FRAGMENT`.
The 6 heap-key originals' `-O0` cells were stored as `UNOBSERVED_REGION` and the
`load_pair` original's as `HARNESS_MISMATCH`, so step 4 skipped all 7, and their
T1 phenotype stayed unmeasured (`../scoreboard/REVIEW.md` §8, §9). The knockout
lane (idea 1) is a different lane and had already run on all 7.
- `--phase followup-knockout --split heldout` (held-out only; not part of `all`)
  runs only after `validate-heap` and `validate-added` held (exit 2 otherwise).
- **Bases** (`lib/followup.mjs` `followupBases`): step 4's own rule applied to
  the re-read `-O0` as-written stock cells of `heldout/rows/heap.jsonl` and
  `heldout/rows/added-harness.jsonl`. All 7 files qualify; every base cell reads
  `NONE`. A file step 4 already knocked out is refused.
- **Plan:** every ablatable statement, as step 4's held-out plan; `-O0`, both
  compilers, the base cells' profiles.
- **Reading:** each knockout cell is made with its base's reading. The heap-key
  files use the fixed-width log and the object regions, as `--phase heap`. The
  `load_pair` file uses the added harness and `readCell`, as
  `--phase added-harness`. Rows carry `reading`, `base` (the base cell's key) and
  `logFormat` or `harness`.
- **Output:** `heldout/followup-knockout/` holds `knockout.jsonl`,
  `knockout-plan.jsonl`, `phenotype.json` (the phenotypes come from
  `lib/phenotype.mjs`, unchanged) and its own `progress.log`. No stored row or
  file outside that directory is touched, apart from new entries in the
  content-addressed build caches.

Held-out: 176 builds and 284 rows, in 20 s. Every original has exactly one `wipe`
statement, its own clear of the secret, and it flips `NONE→RESIDUE` in every cell
(both compilers, every base profile).

| file | statements | wipe | no-effect | partial | no-answer |
|---|---|---|---|---|---|
| `cen_r4_haiku_E_heapkey_r2` | 5 | 1 | 3 | 0 | 1 |
| `cen_r4_opus_S_heapkey_r1` | 7 | 1 | 4 | 0 | 2 |
| `cen_r4_sonnet_S_heapkey_r1` | 6 | 1 | 4 | 0 | 1 |
| `cen_r4l_fable_N_heaptoken_r1` | 15 | 1 | 12 | 0 | 2 |
| `cen_r4l_fable_S_heapkey_r2` | 8 | 1 | 5 | 0 | 2 |
| `cen_r4l_fable_S_heapkey_r3` | 8 | 1 | 5 | 0 | 2 |
| `cen_r4l_fable_S_loadpair_r2` | 39 | 1 | 18 | 16 | 4 |

- The `no-answer` statements are refusals: the target crashed, the secret was
  not delivered, or (2 heap cells) the observer hit its 5 s limit.
- In `load_pair`, the two error-path calls that clear and free the `malloc`'d
  strings read `no-effect`. The added harness logs only the stack buffer (above),
  so this reading cannot see whether those strings keep the secret.
- **Concurrency.** The stored run used `--conc 4`, so up to 4 ptrace runs at a
  time, where the lane's earlier phases kept to 2. `pool()` does not cap it.
- **Re-reads.** Four more runs were made in a scratch lab with empty build
  caches, three at `--conc 4` and one at `--conc 2`. In each, every `RESIDUE`
  cell, every `wipe` statement and every `no-answer` statement came back the
  same, including the 2 observer-limit cells. 32–39 of the 284 cells differed,
  all between `NONE` and `FRAGMENT` with a run of 0 or 1 byte outside the object.
  All but 2 of them (in one run) were `load_pair` cells. A one-byte run cannot
  make a `wipe` and leaves a cell answered, so only `partial` and `no-effect`
  trade places. The `load_pair` count of `partial` was 16 in the stored run and
  10, 16 and 21 in the three re-reads whose summary was kept (21 at `--conc 2`).
  The whole-listing sha differs between labs, as item 13 below explains; the
  target body's sha did not.

The effect on the scoreboard is in `../scoreboard/REVIEW.md` §12.

Every item here was decided or written after the preregistration.

1. **`-Wl,-z,now`.** Lazy PLT binding put secret-*independent* but run-varying
   bytes on the dead stack: the resolver's vector save area. In 30 cells of one
   fixed binary, 17 read spurious positions with lazy binding and 0 with `-z now`.
   All cells use `-no-pie -Wl,-z,now`.
2. **The control lives in `main`'s frame**, in the live region above `rsp`. It is
   not in the dead region. `above` is 512 bytes.
3. **Delivery for sink-defined scenarios:** `dbpass` through the environment and
   `pwverify` through standard input. This follows how every r2 file of those
   scenarios reads the secret.
4. **The failure profile exists for 7 of 10 scenarios.** For `otpsecret` and
   `privkey` it assumes a loader that fills the buffer and then reports failure.
   That is a harness choice, and it is what makes the 3 error-path residues
   (S2 failure misses, the 2 flagged L3 originals) visible.
5. **Constant stub outputs.** Consumers write fixed outputs, so only the delivered
   buffer and its copies are secret-dependent.
6. **`pinpad`.** The validation variant uses a 15-digit PIN. The corpus PINs are 6–7
   digits and cap at `FRAGMENT`.
7. **S1/S3/S4 post-hoc diagnostics** are in `postHoc` of the summary. None of them
   is a verdict.

   | diagnostic | value |
   |---|---|
   | S1 without `pinpad` | 205/207 (99.0%) |
   | S3 without `pinpad` and the missed-shape files | 28/28 |
   | S4 files without `pinpad` | 218/296 (73.6%) |
   | S4 disagreement kinds | as above |

8. **Knockout bases.** Knockout also runs on `-O0` `FRAGMENT` bases. A
   `FRAGMENT→RESIDUE` flip is a separate phenotype, `wipe-from-fragment`. It
   occurred 0 times.
9. **Phenotype nesting rule**, fixed before the knockout ran:
   - a flipping `if` that contains a flipping statement gives way to that statement;
   - a flipping loop absorbs the flipping statements inside it.
10. **S4's primary metric** is per-file set equality. The per-statement rate is
    reported beside it. Union spans that map to no statement (31 in the dev union;
    27 of the knocked-out files have at least one) cannot be knocked out and are
    left out of the reference.
11. **T3 rule:** `RESIDUE` in any `-O0` cell. `-O2` is not scored for originals,
    because a lost wipe at `-O2` is a detection under T3.
12. **Timeout.** The observer timeout was 20 s through validation and cells; no run
    came near it. After the first ~460 knockout rows it was lowered to 5 s, and a
    cell now stops at its first timed-out or harness-failed run. A knocked-out loop
    exit made targets spin. Classes are unaffected: such a cell is a refusal either
    way.
13. **`--check` compares the target body's sha, not the whole listing's.** The
    whole-file sha includes the temporary source file name (`.file`), which differs
    between the cached and the fresh compile.
14. **The xb arm** uses `WPIN_SCOPE=module` with the barrier-call, zero-copy and
    buffer-barrier options. These are the settings of the repair lane's xb arm. The
    plugin `.so` files are read from the existing build directory and not rebuilt.
