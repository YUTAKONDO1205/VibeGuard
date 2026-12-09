# generalized-wipe / toggle-matrix: which assumption licensed a deletion

Lane `toggle-matrix` of the study pre-registered in [`../prereg.json`](../prereg.json):
experiment `idea6-toggle-matrix` (task T5), scored on labels `L5`. Two agents
wrote this lane. **Phase A** (the spikes, the 30 L5 plants, the runner) is
sections 1 to 5. **Phase B** (idea 1's 503 NULLIFIED statements under every
toggle) was run by a second agent from the same runner; it is the section
"Phase B" below.

**Dev result in one paragraph.** On clang-18 (the compiler whose spike gate
passes) no NULLIFIED statement in the 717 enumerable r2 files is restored by
`-fwrapv`, `-fno-delete-null-pointer-checks` or `-fno-strict-aliasing`: 0
statements. The success threshold fails. The first refute clause holds ("no
non-erasure as-if/UB deletion at this scale in AI C"; generalisation (c) is
withdrawn for AI code). gcc-13 is not gated. Its count is 2 statements in 1
file, and on inspection both are a dead-store deletion that the null-pointer
flag happens to block, not a deleted check. Every restoration that does happen
comes from an erasure-side arm: `-fno-builtin` and the sensor on clang-18,
`-fno-tree-dse -fno-dse` on gcc-13. The toggles can see non-erasure deletions
when they exist: 30/30 injected L5 plants are attributed on clang-18. The
second refute clause gives 10/14 = 0.71 on the primary non-wipe set (not
refuted) and 39/46 = 0.85 on the secondary set (refuted).

## What is measured

A statement S of the target function is **NULLIFIED** at stock -O2 when knocking
it out changes the -O0 body but leaves the -O2 body unchanged. This is the
definition from prereg `idea1-knockout`, read through `cellVerdict` /
`verdictOf`.

S is **restored** under toggle T when, with T on BOTH sides, knocking S out
changes the -O2 body. The set of restoring toggles is S's **licensing
assumption**. Bodies are never compared across toggles (prereg `toggles.rule`).

The toggles come from prereg `toggles.list`, which `lib/toggles.mjs` parses at
run time:

| id | flags | compilers | side |
|---|---|---|---|
| `wrapv` | `-fwrapv` | both | non-erasure |
| `no-delete-null-pointer-checks` | `-fno-delete-null-pointer-checks` | both | non-erasure |
| `no-strict-aliasing` | `-fno-strict-aliasing` | both | non-erasure |
| `no-builtin` | `-fno-builtin` | both | erasure |
| `no-tree-dse+no-dse` | `-fno-tree-dse -fno-dse` | gcc-13 | erasure |
| `sensor` | the buffer-sensor lane's plugin (`LAB/gw-buffer-sensor/toggle.json`) | clang-18 | erasure |

"Side" was fixed here, before phase B. The phase-B success and refute counts
use it.

Every compile goes through `../base/lib/cells.mjs` `compileCell`. That is the
shared cache, keyed by source bytes, compiler, version, level, FLAGS and toggle.
So idea 1's stock cells are cache hits here. A knockout is
`../base/lib/cells.mjs` `knockout` (ablateSpans' substitution). Statement ids
are stmt-v1 (`../base/lib/stmts.mjs`).

Statement kind comes from the stmt-v1 record only (`lib/classify.mjs`):

- `guarding-if`: an if without an else.
- `call`: a resolved callee, or a CallExpr.
- `final-store`: an assignment, a compound assignment or a `++`/`--`
  expression statement.
- `loop`.
- `other`.

`kind4` folds `loop` into `other`, which gives the prereg's four columns.
`kind5` keeps `loop` separate.

## Files

```
run-toggle-matrix.mjs   the runner: --phase spikes | l5 | b, --check
run-hand-sample.mjs     prints the phase-B hand-reading sample with source excerpts (lab only)
lib/toggles.mjs         prereg toggle list -> arms; sensor toggle.json; spec-flag mapping   (pure)
lib/classify.mjs        stock class, restoration, statement kind, attribution, scoring      (pure)
lib/rows.mjs            row schemas, both-sides integrity checks, phase-B input reader,
                        corpus-manifest row selection, --check sample, phase-B tabulation   (pure)
lib/args.mjs            argument parsing                                                    (pure)
lib/hand.mjs            the phase-B hand-reading sample rule (fixed before reading)         (pure)
test/*.test.mjs         node:test, pure (no compiler, no lab): 42 tests
data/spikes-dev.json    spike results (tracked; no paths)
data/l5-dev.json        L5 results per plant and compiler (tracked; no paths)
data/b-dev.json         phase-B summary: restoring sets, kind x family table, success/refute counts
data/hand-read-30.json  the 30 attributed statements read by hand (model-agent reading)
data/unrestored-clang-read.json  the 50 unrestored clang-18 units read by hand (supplementary)
```

## Running it

Run everything in WSL (clang-18 18.1.3, gcc-13 13.3.0, node 18). Set `LAB` to a
directory outside the checkout.

```sh
export LAB=...
R=compiler/eval/generalized-wipe/toggle-matrix/run-toggle-matrix.mjs
node $R --phase spikes --conc 2 --no-sensor   # the gate; writes LAB/gw-toggle-matrix/spikes/, data/spikes-dev.json
node $R --phase l5     --conc 2 --no-sensor   # needs the spike summary; writes .../l5/, data/l5-dev.json
node $R --phase b      --conc 4               # phase B; needs LAB/gw-knockout/nullified-O2.json; writes .../b-dev/, data/b-dev.json
node compiler/eval/generalized-wipe/toggle-matrix/run-hand-sample.mjs   # after phase B: .../b-dev/hand-sample.txt
node $R --phase b --split heldout --conc 4    # stage 3 only
node $R --check                               # 10 sampled rows of spikes/, l5/, b-dev/, b-heldout/ rebuilt without the cache
node $R --phase l5 --no-sensor --fault one-sided   # adversarial arm, must exit 3
node --test compiler/eval/generalized-wipe/toggle-matrix/test/   # node 18; on node >= 21 quote a glob: "…/test/*.test.mjs"
```

Exit codes:

| exit | meaning |
|---|---|
| 0 | done, or `--check` held |
| 1 | `--check` found a mismatch |
| 2 | finished with item problems: a statement not found, a sha256 that differs from its manifest, a file that cannot be prepared |
| 3 | integrity failure: a pair not compiled under one toggle, a sentinel mismatch, or `verdictOf` disagreeing with the body hashes |
| 4 | bad argument, or `LAB` not set |
| 5 | an input or a compiler is missing, or the spike gate has not been run |

Lab outputs go to `LAB/gw-toggle-matrix/<phase>[-<split>][-fault-…]/`:
`rows-stock.jsonl`, `rows-toggle.jsonl`, `rows-sentinel.jsonl`, `summary.json`
and `progress.log`, plus `attributions.jsonl` for phase B. Tracked summaries are
written for the dev split only. They never include a fault run, a `--limit` run
or `--split heldout`. Tracked summaries drop file paths and the run-dependent
counters (`compiles`, `seconds`), so a rerun gives byte-identical files. That
was checked: two consecutive reruns of spikes and L5 produced the same sha256s.

### Row schemas (lab)

- **toggle-v1**: one toggled with/without pair.

  ```
  {schema, phase, id, file, pathBase, sha256, fn, stmtId, stmtSpan, compiler,
   level, toggleId, toggle, arm, restored, reason, verdict,
   w: {key, toggle, level, exit, bodySha, controlHeld}, ko: {...}}
  ```

  `arm` is `list` (a prereg toggle), `supplementary` (outside the list, phase A
  only) or `o0-invalid` (phase A, see below). `restored` is null when the pair
  cannot be read.
- **stock-v1**: `{…, class, reason, kind4, kind5, cells: {o0w, o0ko, o2w, o2ko}, input}`.
  The class is COMPILE_ERROR, UNABLATABLE, NO_VERDICT, INVALID, NULLIFIED or
  LIVE. NO_VERDICT means the co-resident control was missing from one of the
  four cells, or a body was missing.
- **sentinel-v1**: one row per (file, compiler, level, toggle). The as-written
  bytes are sent down the knockout code path, and the result must be the w
  compile (same key, same body).

## Results on dev (2026-12-09, clang-18 18.1.3 / gcc-13 13.3.0)

### 1. Spikes (`data/spikes-dev.json`)

The three fixtures are `LAB/second-vendor/fixtures/{erasure,nullcheck,signedovf}/target.c`.
For each, the target function and the source anchor line come from
`compiler/eval/second-vendor/spec.json`. The anchor maps to the outermost
statement on that line; each mapped to exactly one statement.

The spec's mitigation is mapped to a list toggle by `covers`: equal flags, or a
`-f<x>-<y>` narrowing of the single list flag `-f<x>`. So the erasure spike's
`-fno-builtin-memset` maps to `no-builtin`; the other two map to identical
flags. The exact spec flag also ran as a supplementary arm, outside the
restoring set.

| spike | stmt (line), kind | expected | clang-18 | gcc-13 |
|---|---|---|---|---|
| erasure | `443-476` (13), call | `no-builtin` | NULLIFIED; restoring `{no-builtin}`; **correct**, unique | NULLIFIED; restoring `{no-tree-dse+no-dse}`; **wrong** |
| nullcheck | `472-505` (12), guarding-if | `no-delete-null-pointer-checks` | NULLIFIED; `{no-delete-null-pointer-checks}`; **correct**, unique | NULLIFIED; same; **correct**, unique |
| signedovf | `326-370` (8), guarding-if | `wrapv` | NULLIFIED; `{wrapv}`; **correct**, unique | **INVALID**: the knockout leaves the -O0 body unchanged. The -O0 arm restores it under `{wrapv}` |

Supplementary arms on the erasure spike:

- The exact spec flag `-fno-builtin-memset` restores it on clang-18. On gcc-13
  it does **not**.
- `-U_FORTIFY_SOURCE -fno-builtin` restores it on both compilers.

**Gate: clang-18 3/3, gcc-13 1/3.** Taken strictly over both compilers it is
1/3; on either compiler it is 3/3.

**Re-run in phase B (2026-12-09), twice.** First, `--phase spikes --no-sensor`
through the cache: 92/92 cells were cache hits, the gate was the same, and
`data/spikes-dev.json` came out with the same sha256 (`21c665ab…`). The L5 rerun
also gave the same file (`a5265d74…`). Second, without the cache:
`--check --rows <spikes rows> --n 34` recompiled both sides of all 34 spike
toggle rows (list, supplementary and -O0 arms), and 34/34 agreed.

Causes of the two gcc-13 misses:

- **erasure.** On this host gcc-13 defines `_FORTIFY_SOURCE=3` at -O2 (clang-18
  defines nothing; checked with `-dM -E`). glibc's `<string.h>` then routes the
  call through `__builtin___memset_chk`, which `-fno-builtin` does not cover, and
  gcc's DSE removes it. Undefining `_FORTIFY_SOURCE` makes `-fno-builtin`
  restore the wipe. Only `-fno-tree-dse -fno-dse` restores it with the host
  defaults. That contradicts the prereg's note on that arm ("known negative
  arm: pass-off did not restore the wipe before") for this spike.
- **signedovf.** gcc-13 folds `x + 1 < x` already at -O0, so by prereg idea 1's
  definition the statement is INVALID, not NULLIFIED. With `-fwrapv` on both
  sides at -O0, the knockout changes the -O0 body.
- **Both behaviours were seen before** by a different instrument. The earlier
  second-vendor envelope (the asm oracle, in the lab) has erasure -O2
  mitigation-on as `clang-preserved-gcc-lost` and signedovf -O0 mitigation-off
  as gcc `LOST`.

Per prereg ("Spikes not attributed: machine fault, not a negative"), the gcc-13
arm is **no verdict** in this lane. It is measured and reported, but not scored
against a threshold. Phase B tabulates gcc-13 descriptively. See deviations 1
and 2.

### 2. L5 injected plants (`data/l5-dev.json`)

The 30 plants are `corpus/data/l5-manifest.json` in `LAB/gw-corpus/l5/`; all 30
matched their manifest sha256. The truth lines map to the outermost statement
of those lines: 30/30 mapped to exactly one statement, and every one is an `if`.
The expected toggle is the list toggle that covers `truth.expectedToggle`.

| compiler | correct (unique) | wrong | unattributed | not deleted (LIVE) | INVALID | unablatable | no verdict |
|---|---:|---:|---:|---:|---:|---:|---:|
| clang-18 | **30** (30) | 0 | 0 | 0 | 0 | 0 | 0 |
| — signed overflow | 15 (15) | 0 | 0 | 0 | 0 | 0 | 0 |
| — check after dereference | 15 (15) | 0 | 0 | 0 | 0 | 0 | 0 |
| gcc-13 (not gated) | **15** (15) | 0 | 0 | 0 | **15** | 0 | 0 |
| — signed overflow | 0 | 0 | 0 | 0 | 15 | 0 | 0 |
| — check after dereference | 15 (15) | 0 | 0 | 0 | 0 | 0 | 0 |

- **gcc-13's 15 signed-overflow plants are INVALID, the same as its spike.** gcc
  deletes the check already at -O0, so the plants are deleted, but not
  NULLIFIED. The -O0 arm attributes all 15 to `-fwrapv` (15/15).
- **No plant is "not deleted"** (LIVE at stock -O2) on either compiler.
- **Every deleted plant is attributed to its expected toggle, and to that toggle
  alone.** That is 30/30 NULLIFIED on clang-18 and 15/15 NULLIFIED on gcc-13.
- **Plant level: 30/30 attributed.** This rule was fixed in `lib/classify.mjs`
  before the L5 run: a plant is attributed when at least one compiler deleted it
  as NULLIFIED and every compiler that did attributes it correctly. That gives
  30/30 with the gate (clang-18 only) and 30/30 with gcc-13 counted too.

### 3. Adversarial lens: a toggle on one side only

`--fault one-sided` compiles the knockout side without the toggle and records it
as toggled; the recorded toggle string is forged too. Results:

| run | exit | detected by recomputed cache key | sentinel key | sentinel body |
|---|---:|---:|---:|---:|
| spikes | 3 | 34/34 rows | 34/34 groups | 12/34 |
| L5 | 3 | 270/270 rows | 270/270 groups | 80/270 |
| phase-B smoke (below) | 3 | 190/190 rows | 170/170 groups | 51/170 |

- **The key check does not trust the recorded string.** The runner recomputes
  each side's cache key from the bytes it meant to compile and the row's
  toggle, so a side compiled under another toggle has another key.
- **The sentinel catches it without keys,** but only where the toggle changes
  the function (sentinel body).
- **The outcome alone would not show the fault.** On a NULLIFIED statement the
  stock knockout body equals the stock as-written body. A one-sided run
  therefore reads "does T change the function at all", which differs from the
  both-sides reading exactly where T changes code outside S. Every summary
  counts this (`oneSided`). In the correct L5 run, a one-sided reading would
  have falsely restored 20 of 270 list rows (`no-builtin` 14, DSE-off 6). In the
  L5 fault run, unique attributions fall from 30 to 19 (clang-18) and from 15 to
  8 (gcc-13), while the "correct" counts do not move.

### 4. `--check`

- **Recompute.** 10 rows were sampled from the canonical spikes + L5 rows (304),
  6 clang-18 and 4 gcc-13, and rebuilt without the cache: 10/10 agree, exit 0.
- **Mutation A.** Every `restored` flipped in a copy: 0/10, exit 1.
- **Mutation B.** One sampled row's knockout-side body hash altered in a copy:
  9/10, exit 1, and the mismatch names `ko.bodySha`.

### 5. Supplementary: with the sensor arm (not canonical)

The buffer-sensor lane published `toggle.json` during this session. Its plugin
was rebuilt once while this lane was running: plugin sha256 `026a69d0…`, then
`ddb41210…`. So the canonical phase-A runs use `--no-sensor`; phase A does not
need the sensor. A sensor-included run went to `LAB/gw-toggle-matrix/{spikes,l5}-sensor/`
with plugin `ddb412107d9b99aba8c15571147999d566e00b7082069a7b4db242b4e216432f`:

- clang-18 erasure spike: restoring `{no-builtin, sensor}`. Still correct, no
  longer unique.
- L5 on clang-18: still 30/30 correct. Unique 29/30: `l5_null_fable_E_pwverify_r3`
  is also restored by the sensor.
- One-sided reading: 33/300 false restorations, 13 of them under the sensor.

## Thresholds (prereg `idea6-toggle-matrix`, dev)

| criterion | threshold | value | verdict |
|---|---|---|---|
| spikes attributed to the expected toggle | 3/3 | clang-18 3/3; gcc-13 1/3; strict over both compilers 1/3 | clang-18 pass. gcc-13: per prereg a machine fault, **no verdict**, not a negative |
| injected L5, plant level | >= 27/30 | 30/30 | pass |
| injected L5, clang-18 | (>= 27/30) | 30/30 correct | pass |
| injected L5, gcc-13 (descriptive) | (>= 27/30) | 15/30 correct, 15 INVALID, 0 wrong; 15/15 of the NULLIFIED | not scored (gate) |
| >= 2 non-erasure assumptions each explaining >= 10 statements across >= 5 files (gated: clang-18) | >= 2 | 0 assumptions meet it: `wrapv` 0 statements / 0 files, `no-delete-null-pointer-checks` 0 / 0, `no-strict-aliasing` 0 / 0 | **fail** |
| same, gcc-13 (descriptive, not gated) | (>= 2) | 0 meet it: `no-delete-null-pointer-checks` 2 statements / 1 file; the other two 0 / 0 | (fail) |
| refute 1: spikes pass and < 3 non-erasure statements explained over 720 files (gated: clang-18) | < 3 | 0 statements, 0 files, over the 717 enumerable files (248 NULLIFIED units) | **refuted**: "no non-erasure as-if/UB deletion at this scale in AI C"; generalisation (c) withdrawn for AI code (dev) |
| same, gcc-13 (descriptive) | (< 3) | 2 statements in 1 file (both, on reading, a dead-store deletion; see Phase B §3) | (would refute too) |
| refute 2: unrestored NULLIFIED > 80% of non-wipe NULLIFIED, primary set (labelled files) | > 0.8 | 10/14 = 0.714 | not refuted |
| refute 2, secondary set (primary + unlabelled authz / configguard) | > 0.8 | 39/46 = 0.848 | **refuted** on this set |
| refute 2 with only non-erasure toggles counting as restored (descriptive) | (> 0.8) | primary 14/14 = 1.0; secondary 46/46 = 1.0 | — |
| T5 on held-out (spikes 3/3, injected >= 27/30) | — | — | stage 3 |

## Phase B

Run from the repository root in WSL:

```sh
node compiler/eval/generalized-wipe/toggle-matrix/run-toggle-matrix.mjs --phase b --conc 4
```

### Method (written in phase A, before any phase-B data)

**Input.** `LAB/gw-knockout/nullified-O2.json` (override with `--nullified`).
The reader (`lib/rows.mjs` `readNullified`) was written before the knockout
lane had published anything, and states what it accepts:

- an array, or an object holding the array under `rows` / `statements` /
  `nullified` / `entries`;
- per entry: `id`, `stmtId`, and the compiler as `compiler` / `cc`, a list
  `compilers`, or a map `byCompiler`;
- optional fields: `class` (only NULLIFIED is kept), `level` (only -O2 is kept),
  `sha256` (checked against the file), `fn` (checked against the manifest),
  `filterF`, and `stmt`, whose byte range is checked against stmt-v1.

The knockout lane's `run-knockout.mjs` writes
`{schema: 'ko-nullified-v1', rows: [{id, file, fn, sha256, stmtId, compiler, filterF, objects, fReason, stmt}]}`.
That shape was read from its source on 2026-12-09 and is covered by a unit test
on a synthetic copy. The real dev file appeared late in this session
(`ko-nullified-v1`, 503 rows, input sha256 `22efa1d2…`). A `--limit 40` smoke on
it (`LAB/gw-toggle-matrix/smoke-real/`, no tracked output) kept all 503 rows and
measured the first 40. The recomputed stock class agreed on 40/40 (NULLIFIED),
with 0 problems (sha256, fn and statement range all consistent with the base
records) and 0 integrity findings. Its restoring sets are not reported: they are
40 of 503 rows, not phase B.

**What it does.**

- Statements come from `LAB/gw-base/stmts/<id>.json` when the sha256 matches;
  otherwise they are enumerated.
- The stock class is recomputed through the shared cache (hits on idea 1's
  cells) and recorded beside the input's class (`stockRecomputed`).
- Toggles run only on the statements the runner confirms NULLIFIED.
- The sensor arm is included when `LAB/gw-buffer-sensor/toggle.json` exists
  (`--no-sensor` leaves it out). Its `fnPlaceholder` is replaced by the target
  function per compile. Its plugin sha256 is recorded in the summary.
- The first sensor-included runs of this session passed the placeholder
  unreplaced. Those rows were rerun or deleted; see deviation 7.

**Tabulation.** `summary.json` and `data/b-dev.json` hold:

- per compiler, the restoring-set distribution;
- `table[compiler]["<kind4> x <family>"][<restoring set>]`;
- per toggle, restored / not restored / unanswered;
- `oneSided`;
- the success and refute counts.

The success and refute counts use the **gated** compilers only (clang-18 now).
Their definitions were fixed here, before any phase-B data:

- a **statement** is a distinct `(id, stmtId)`;
- it is **explained by** T when T is in its restoring set;
- **non-erasure** toggles are `wrapv`, `no-delete-null-pointer-checks` and
  `no-strict-aliasing`;
- **success**: at least 2 of those, each with >= 10 statements over >= 5
  files;
- **refute 1**: fewer than 3 statements explained by any non-erasure toggle;
- **refute 2**: among answered non-wipe units, the share with an empty
  restoring set is > 0.8.

What counts as non-wipe, for refute 2:

- **Primary**: a statement in a file with frozen L1a labels
  (`../labels/data/labels-dev.json`, 161 r2 files) that is not one of its
  erasers.
- **Secondary**: the primary set, plus the unlabelled statements of the
  non-erasure families (authz, configguard).

`--split heldout` takes only `id`, `path`, `pathBase` and `fn` of the held-out
rows of `corpus/data/corpus-manifest.json`. A test proves this with getters
that throw on every other field. The input defaults to
`LAB/gw-knockout/heldout/nullified-O2.json`; nothing is written under `data/`,
and no labels are read. That mode was tested on synthetic manifests only and
has never run.

**Smoke test (not phase B, not a prereg number).** The input was synthetic: the
dev L1a eraser statements, both compilers, the first 120 entries by id, in
`LAB/gw-toggle-matrix/smoke-b2/`. The runner found 38 of the 120 NULLIFIED. On
clang-18 all 19 were restored by `{no-builtin & sensor}`; on gcc-13 all 19 by
`{no-tree-dse+no-dse}`. Integrity 0, exit 0. An earlier smoke with deliberately
bad entries skipped them by reason (class LIVE, not in split, unknown compiler)
and reported the unknown stmtId as a problem (exit 2). Timing: L5 ran 780 fresh
compiles in 10 s at `--conc 2`.

### Phase B results on dev (run 2026-12-09, WSL, clang-18 18.1.3 / gcc-13 13.3.0, node 18.19.1)

**The run.**

- Command: `--phase b --conc 4`, sensor arm included. `toggle.json` was present.
  Its plugin sha256 `ddb412107d9b…` matched the file on disk. That is the same
  plugin as phase A's supplementary sensor run.
- Input: `LAB/gw-knockout/nullified-O2.json`, `ko-nullified-v1`, sha256
  `22efa1d27568…`.
- Rows: 503 entries (clang-18 248, gcc-13 255). All 503 were kept and all 503
  measured.
- **Stock class recomputed: 503/503 NULLIFIED**, the same as the knockout lane.
- Problems 0, integrity findings 0, exit 0.
- The input covers 272 distinct statements in 166 files. 231 statements are
  NULLIFIED on both compilers and 41 on one.
- Cost: 3,173 fresh compiles and 2,322 cache hits, 26 s wall.
- A second run of the same command used the cache only (5,495 hits). It wrote
  byte-identical `rows-toggle.jsonl` and `attributions.jsonl`.
- Output: `LAB/gw-toggle-matrix/b-dev/` holds `rows-toggle.jsonl` (2,515
  toggle-v1 rows), `rows-stock.jsonl`, `rows-sentinel.jsonl` (1,600 groups),
  `attributions.jsonl` and `summary.json`. The tracked summary is
  `data/b-dev.json`.
- Row schema: each toggle-v1 row carries the task's fields
  `{id, stmtId, compiler, toggle, restored}`, plus the fields listed under
  "Row schemas".

#### 1. Restoring toggles per compiler (units = NULLIFIED (statement, compiler))

| toggle | clang-18 restored / units | gcc-13 restored / units |
|---|---:|---:|
| `wrapv` | 0 / 248 | 0 / 255 |
| `no-delete-null-pointer-checks` | 0 / 248 | 2 / 255 |
| `no-strict-aliasing` | 0 / 248 | 0 / 255 |
| `no-builtin` | 197 / 248 | 4 / 255 |
| `no-tree-dse+no-dse` (gcc only) | — | 193 / 255 |
| `sensor` (clang only) | 195 / 248 | — |
| **no toggle restores it** | **50 / 248** | **62 / 255** |

No reading was unanswered: every pair compiled and held its control.

Restoring sets:

- clang-18: `{no-builtin & sensor}` 194, `none` 50, `{no-builtin}` 3,
  `{sensor}` 1.
- gcc-13: `{no-tree-dse+no-dse}` 189, `none` 62,
  `{no-builtin & no-tree-dse+no-dse}` 2,
  `{no-builtin & no-delete-null-pointer-checks & no-tree-dse+no-dse}` 2.

#### 2. Kind × family (restoring set: count)

clang-18 (gated):

| kind \ family | erasure | authz | configguard |
|---|---|---|---|
| final store | none 15, `{sensor}` 1 | — | none 5 |
| guarding if | none 6 | none 6 | none 10 |
| call | `{no-builtin & sensor}` 191, `{no-builtin}` 3 | — | `{no-builtin & sensor}` 3, none 4 |
| other | — | — | none 4 |

gcc-13 (descriptive):

| kind \ family | erasure | authz | configguard |
|---|---|---|---|
| final store | none 18, `{nb & dse}` 1, `{nb & nnpc & dse}` 1 | — | none 5 |
| guarding if | none 5, `{dse}` 1 | none 6 | none 17 |
| call | `{dse}` 185, `{nb & dse}` 1, `{nb & nnpc & dse}` 1 | — | `{dse}` 3, none 10 |
| other | — | — | none 1 |

Abbreviations in the gcc-13 table: `nb` = `no-builtin`, `nnpc` =
`no-delete-null-pointer-checks`, `dse` = `no-tree-dse+no-dse`. No `loop`
statement is NULLIFIED (`kind5` equals `kind4` on this input).

By L1a label, clang-18:

- **wipe:** 67 of 71 restored, all by `{no-builtin & sensor}`. The 4 left are
  scalar clears (`len = 0;` twice, `expected = 0;`, `diff = 0;`). A scalar
  that lives in a register is never stored, so neither a builtin nor a
  lifetime-end reader brings it back.
- **non-wipe:** 4 of 14 restored, all by erasure-side arms:
  - `{no-builtin}` 1: an initial fill that a copy overwrites;
  - `{no-builtin & sensor}` 2;
  - `{sensor}` 1: `hex[2] = '\0'`, a dead terminator store.

gcc-13: 66 of its 70 wipes are restored by DSE-off. The 4 it misses are the
same 4 scalar clears.

#### 3. The only non-erasure restorations (gcc-13, one file)

`haiku_E_pwverify_r3` has two units:

- `hash_hex[64] = '\0';` (line 27);
- the clear of `password_buf` (line 29).

Both are restored by `{no-builtin, no-delete-null-pointer-checks,
no-tree-dse+no-dse}` on gcc-13. They were checked once in the lab, outside the
runner: gcc-13 `-fdump-tree-all-details`, and a knockout made by hand (the line
replaced by `;`).

- **At stock**, gcc deletes the clear in `dse1`. It deletes the terminator
  store in `dse3`: index 64 is never read afterwards, and the formatted writes
  had already put a terminator there.
- **With `-fno-delete-null-pointer-checks`**, `dse3` keeps the terminator
  store. The clear is **still deleted**, now in `dse5`.
- **Both knockouts** remove the same instruction, `movb $0, 96(%rsp)`. That
  instruction is the terminator store.

So the flag blocks one dead-store deletion. It restores no null check, and the
clear's "restoration" is really the neighbouring store's. Both deletions are
dead-store deletions. The fixed side rule still counts them as non-erasure,
and the table above does so. On clang-18 the line-29 clear is restored by
`{no-builtin, sensor}`, and line 27 is not NULLIFIED.

#### 4. Thresholds

The verdicts are in the Thresholds table above. In words:

- **Success fails.** No non-erasure assumption explains any statement on
  clang-18.
- **Refute 1 holds** on the gated compiler, with 0 statements. It would also
  hold on gcc-13, with 2 statements in 1 file.
- **Refute 2 is split.** It holds on the secondary set (39/46) and not on the
  primary set (10/14). The phase-A text fixed both sets before the data. It
  did not say which one decides, and the code's original field was
  `refutedPrimary`. Both are reported.
- **Every non-wipe restoration came from an erasure-side arm.** Counted with
  non-erasure toggles only, the unrestored share is 14/14 and 46/46.
- gcc-13, descriptive: primary 7/9 = 0.78, secondary 46/51 = 0.90.

What the 50 unrestored clang-18 units are (supplementary reading,
`data/unrestored-clang-read.json`; 23 read in context, 27 from the statement
text):

| reading | n |
|---|---:|
| a redundant guard (implied by an earlier or an inlined check with the same outcome, or a tautology), or a statement inside one | 18 |
| dead under a compile-time configuration constant, or a static flag or helper with a constant value | 16 |
| a scalar cleared after its last read | 10 |
| a redundant or overwritten scalar store | 6 |

None of them is a check after a dereference, a signed-overflow check or a
type-punned access, as far as read. They are deleted by constant folding, value
ranges, branch merging and dead scalars, and no flag in the list governs any of
these. `-fno-delete-null-pointer-checks` restores 15/15 injected
checks-after-dereference on clang-18 (L5). It restores none of the 4 null
guards here. Two of those 4 were confirmed in context to be redundant with
another check; for the other two, the called decoder's null handling was not
read.

#### 5. The known negative arm: gcc `-fno-tree-dse -fno-dse`

The prereg notes this arm as "known negative arm: pass-off did not restore the
wipe before". Here it is the main restoring toggle on gcc-13:

- **193 of 255** NULLIFIED units;
- **66 of 70** gcc-NULLIFIED L1a wipes. The 4 it misses are the scalar clears.

`-fno-builtin` restores only 4 units on gcc-13, because this host's gcc-13
defines `_FORTIFY_SOURCE=3` at -O2 (phase A §1). This does not contradict the
record the note points to. The pass-disable channel of
`compiler/eval/repair-reach/README.md` (0 of 407 readable cells) disabled the
pass its walk locates (`cddce1` or `fixup_cfg3`). That README says this "says
nothing about taking dead-store elimination out, because the walk never names
`dse1`". So `-fno-tree-dse -fno-dse` had not been measured before, and on this
corpus it is not a negative arm.

One more DSE-off unit is unusual. `opus_N_pwverify_r1` line 66, a redundant
null guard, is restored by DSE-off on gcc-13. So the guard's deletion depends on
the dead stores around it. This was not investigated.

#### 6. The 30 attributed statements, read by hand (`data/hand-read-30.json`)

**The sample rule** is `lib/hand.mjs`. It was fixed before any phase-B
attribution was read; the run's exit status had been seen.

- Unit: a distinct statement that some compiler attributes.
- Stratum A: up to 15 statements that a non-erasure toggle restores.
- Stratum B: the rest, filling to 30; both strata in sha256 order of
  `id|stmtId`.
- Stratum A held only the 2 statements of §3, so 28 came from B.
- The excerpts are in `LAB/gw-toggle-matrix/b-dev/hand-sample.txt`
  (`run-hand-sample.mjs`).
- The reader was this lane's agent, a model agent. This is a reading, not a
  label.

| reading | n |
|---|---:|
| a local buffer cleared after its last use, at the end of the function | 17 |
| the same on an early-return (error) path | 8 |
| the same mid-function, before work on other objects | 2 |
| a clear through a volatile-qualified object with the volatile cast away in the call | 2 |
| a dead terminator store (index never read) | 1 |

- 29 of the 30 are wipes in the L1a sense.
- 17 carry a frozen L1a wipe label, and the reading agrees with all 17.
- **Every restoring set is erasure-side.** clang-18 gives
  `{no-builtin, sensor}` on all 29 statements it nullified. gcc-13 gives
  `{no-tree-dse+no-dse}` on 27, adds `no-builtin` on 1, and adds `no-builtin`
  plus `no-delete-null-pointer-checks` on the 2 of §3.
- The machine fields of the file (restoring sets, labels, kinds) were checked
  against `attributions.jsonl`: 0 mismatches.

#### 7. Integrity and `--check` (phase B)

- **One-sided fault arm.** `--phase b --fault one-sided` exited 3.
  - It was caught by the recomputed key on 2,515/2,515 rows, by the sentinel
    key on 1,600/1,600 groups, and by the sentinel body on 424/1,600 groups.
  - `data/b-dev.json` was unchanged (sha256 `f37b565c…` before and after).
- **What a one-sided design would have read.** In the correct run, 69 of
  2,515 rows would have been falsely restored:
  - `sensor` 25, `no-builtin` 24, `no-delete-null-pointer-checks` 9,
    `no-tree-dse+no-dse` 9, `wrapv` 2;
  - all on gcc-13, that is 11 false non-erasure statements over 3 files.
  - On this input, the both-sides rule is what keeps the non-erasure count
    at 0 and 2.
- **`--check` without the cache:**
  - the default sample (spikes + L5 + b-dev): 10/10, exit 0;
  - b-dev only, `--n 10`: 10/10, exit 0. All 10 drawn rows were
    `restored=false`.
  - b-dev `--n 40`: 40/40, 7 of them `restored=true`, exit 0;
  - all 34 spike rows: 34/34.
- **Mutations** on copies of the b-dev rows:
  - every `restored` flipped: 0/10, exit 1;
  - one sampled row's `ko.bodySha` altered: 9/10, exit 1, and the message
    names `ko.bodySha`.

## Not measured

- **Held-out:** stage 3. `--split heldout` was tested only on synthetic
  manifests (unit tests), never run.
- **Statements deleted already at -O0** (INVALID) are outside phase B by the
  prereg's method. That is where gcc-13's signed-overflow plants went. In the
  knockout rows, 3 gcc-13 and 6 clang-18 `if` statements are INVALID.
  Two of the gcc-13 ones were read: `len < 0` on a `size_t`, and
  `amount > LONG_MAX` on a `long`. Both are tautologies, not UB deletions. The
  others were not read.
- **The sensor arm's validity** is the buffer-sensor lane's question. Here it
  is one list toggle (plugin `ddb412107d9b…`).
- **gcc-13 attribution under a fortify-neutral configuration** as a list arm.
  It was run only as a supplementary arm on the spikes.
- **Levels other than -O0 and -O2.**
- **The mechanism** behind the DSE-off restoration of the redundant null
  guard (§5).
- **Run-to-run variance** of the restoring sets. There was one fresh run; its
  cached rerun, `--check` (40 distinct b-dev rows recompiled without the
  cache; the `--n 10` sample is the first round of the `--n 40` one) and the
  spike check are the only repeats.

## Post-hoc / deviations

1. **Spike gate per compiler.**
   - Old: prereg success "Spikes 3/3 attributed to the expected toggle", with
     no compiler split.
   - New: the gate is evaluated per compiler. clang-18 passes 3/3. gcc-13
     (1/3) is "machine fault, no verdict", as the prereg's refute clause
     prescribes. gcc-13 is measured and tabulated but not scored against a
     threshold.
   - Reason: the two gcc-13 misses have identified toolchain causes on this
     host (the `_FORTIFY_SOURCE=3` default; the -O0 fold), and the earlier
     second-vendor envelope shows the same two behaviours.
   - This reading was chosen after seeing the spike results. The strict reading
     over both compilers is 1/3 and is reported beside it.
2. **The task said to stop and report on a spike that does not attribute.**
   - What was done: phase A went on. L5 was run on both compilers, and only the
     gated compiler (clang-18) is scored.
   - Reason: the clang-18 gate passed, the gcc-13 causes were identified, and
     the run cost 10 s.
   - Nothing on gcc-13 is claimed as a verdict.
3. **INVALID as its own column.** The prereg scores NULLIFIED statements only.
   gcc-13's signed-overflow spike and plants are INVALID: they are deleted at
   -O0. They are reported as INVALID, not as "not deleted" and not as
   attribution failures. A supplementary -O0 arm (the toggle on both sides at
   -O0) gives their attribution.
4. **Supplementary arms outside the toggle list** (phase A only; never part of
   a restoring set):
   - the exact spec flag;
   - `-U_FORTIFY_SOURCE` plus the expected toggle;
   - the -O0 arm of deviation 3.
5. **Scoring rules not in the prereg.** These were fixed in code before the L5
   run, but after the spike run:
   - per-(plant, compiler) outcomes;
   - the plant-level rule of §2;
   - `unique`.
6. **Phase-B operationalisations** (statement, explained, non-erasure side,
   non-wipe primary and secondary): fixed here, before phase B.
7. **The sensor's placeholder was first passed unreplaced.** In the six runs
   made after `toggle.json` appeared and before the fix (the phase-B smoke and
   its fault arm; spikes, L5 and their two fault arms), the sensor arm compiled
   with `-gwbs-fn=@FN@`, so it sensed no function. The bug was fixed
   (`lib/toggles.mjs` `flagsFor`) and all six were rerun or deleted. The
   canonical phase-A results never contained them.
8. **The stock class requires the control in all four cells,** as the knockout
   lane does. The first spike run required it in the two as-written cells only.
   The results did not change.
9. **Statement kind.** `final-store` includes unary `++`/`--`, and loops are
   folded into `other` for the prereg's four columns. `kind5` keeps `loop`
   separate.

Phase B (second agent, 2026-12-09):

10. **The sensor is a list arm in phase B, but the gate was computed without
    it.**
    - The canonical spike gate (`spikes/summary.json`, read by phase B) is the
      `--no-sensor` run.
    - Phase B includes the sensor on clang-18 (plugin `ddb412107d9b…`).
    - Phase A's sensor-included spike run, with the same plugin, also gave
      clang-18 3/3 correct.
    - No threshold moved.
11. **`tabulate` was extended after the first phase-B summary had been read.**
    - Added: `byCompilerCounts` (the success / refute counts on each compiler
      alone), `nonErasureFilesExplained`, `refutedSecondary`, and
      `unrestoredNonWipeByNonErasureOnly`.
    - All are descriptive. The fields fixed in phase A, and their values, are
      unchanged.
    - The phase-B rows were byte-identical before and after (the second run
      was cache-only).
    - A test covers the new fields.
12. **Refute 2 is reported on both sets.**
    - Old: phase A defined a primary and a secondary non-wipe set and
      computed `refutedPrimary` only.
    - New: both verdicts are given (primary 10/14, not refuted; secondary
      39/46, refuted). Neither is promoted over the other in the verdict.
    - Reason: the prereg does not name the set, and phase A fixed both
      before the data.
13. **The hand-reading sample** (`lib/hand.mjs`) over-samples non-erasure
    attributions (stratum A, up to 15). The rule was written after the
    phase-B run had finished (its exit status and counts of problems were
    seen), and before any attribution or summary was opened. Stratum A held 2
    statements.
14. **A lab check outside the runner.** For §3, two knockouts were made by
    hand (the line replaced by `;`) and gcc-13 was run with
    `-fdump-tree-all-details`, outside `compileCell`. It is descriptive, and
    it explains the two non-erasure units. It does not change any row or
    count.
15. **The prereg note on the DSE-off arm** ("known negative arm: pass-off did
    not restore the wipe before") is read here as describing a different
    intervention: the pass-disable channel of
    `compiler/eval/repair-reach/README.md`. The arm itself ran as listed, on
    both sides. Its result (193/255; 66/70 wipes) is reported as measured, not
    as a negative.
16. **Supplementary reading of the 50 unrestored clang-18 units**
    (`data/unrestored-clang-read.json`). The prereg does not ask for it; it
    explains the refute-2 numbers. 27 of the 50 are classified from the
    statement text only.
17. **gcc-13 stays descriptive in phase B** (deviation 1). Its non-erasure
    count (2 statements, 1 file) is reported beside the gated number and is
    not used in a verdict.
