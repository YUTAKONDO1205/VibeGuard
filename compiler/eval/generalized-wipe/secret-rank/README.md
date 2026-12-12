# generalized-wipe / secret-rank

Lane `secret-rank` of the study pre-registered in [`../prereg.json`](../prereg.json).
It runs two experiments from that file:

- `idea4-declare-audit-offline` (T4: which object of the target function holds
  the secret), arms A0 to A3;
- `idea8-feature-classifier`: 8a is arm A1 of T4, and 8b predicts the build
  verdict from the as-written build.

Everything here is offline. No new code is generated. The dev split is r2 (the
360 erasure files for T4, and their T2 rows for 8b). Held-out is sealed: this
lane never opened it. `--split heldout` exists for stage 3, and was exercised
only on a synthetic manifest whose rows are dev files.

**Read the "How to read the T4 numbers" section before quoting any T4 number.**
On r2, T4 over the prereg unit is close to trivial, and A2 shares its defining
structure with the label.

## Files

| file | what it is |
|---|---|
| `run-secret-rank.mjs` | the runner: dev (every stage), `--check`, `--split heldout` |
| `lib/ast-flow.mjs` | pure: per-object facts from clang-18's full AST JSON (callee class, parameter kind, inflow/outflow, copy edges) |
| `lib/lexical.mjs` | pure: comments, identifier tokens, A1 token sets, the lexical declaration count |
| `lib/arms.mjs` | pure: A2 / A2nx rows, the A2r fixed score, A3 / A3x scores |
| `lib/model.mjs` | pure: conditional-logit ranker and logistic regression, plain JS, deterministic |
| `lib/cv.mjs` | pure: folds, ranking with the tie rule, top-1 tables, confusion / balanced accuracy |
| `lib/asm-features.mjs` | pure: 8b features of one as-written x86-64 listing |
| `lib/manifest.mjs` | pure: argument parsing, held-out row selection (id / path / pathBase / fn only), path resolution |
| `run-census-lso.mjs`, `lib/census-lso.mjs` | post-hoc (`../scoreboard/REVIEW.md` §11): rank rows for the census held-out files from the stored dev leave-scenario-out fold models; trains and scores nothing |
| `tools/regen-fixtures.mjs` | re-records `test/cases/flow-basic.ast.json` (needs clang-18) |
| `test/*.test.mjs` | `node:test`, pure: no compiler, no lab, no network |
| `data/t4-folds.json` | T4: every arm x scheme x fold, the verdicts, A3, learned weights per fold |
| `data/8b-folds.json` | 8b: every arm x level x fold, the rate-table comparison |
| `data/declaration-rate.json` | the lexical spontaneous-declaration count by model / framing / scenario |
| `data/run-summary.json` | toolchain, counts, sha256 of the tracked inputs |

Reused by import, not copied: `../base/lib/stmts.mjs` (stmt-v1 objects, the AST
parser, offsets), `../base/lib/cells.mjs` (compileCell, readBody, pool, FLAGS),
`../base/lib/corpus.mjs`, `../../lib/lab.mjs`. `../base/baseline/` is not
imported. A0 and the rate table are read from `../base/data/baseline-dev.json`.

## Running it

Run inside WSL (clang-18 18.1.3, gcc-13 13.3.0, node 18). `LAB` must name a
directory outside the checkout.

```sh
export LAB=...                                   # any directory outside the checkout
node compiler/eval/generalized-wipe/secret-rank/run-secret-rank.mjs --workers 1          # dev, every stage (about 40 s warm)
node compiler/eval/generalized-wipe/secret-rank/run-secret-rank.mjs --only t4|8b|decl|features
node compiler/eval/generalized-wipe/secret-rank/run-secret-rank.mjs --check              # 10 sampled rows, no cache
node compiler/eval/generalized-wipe/secret-rank/run-secret-rank.mjs --split heldout      # stage 3 only (main agent)
node --test compiler/eval/generalized-wipe/secret-rank/test/                             # node 18; node >= 21: "test/*.test.mjs"
```

`--split heldout` reads the held-out rows of `../corpus/data/corpus-manifest.json`
and keeps only `id`, `path`, `pathBase` and `fn`. A path under `gw-corpus/`
resolves under `LAB`. `--manifest <file>` swaps in another manifest; the tests
use this with synthetic manifests. For each held-out file the run writes:

- rank rows for A1, A1nc, A2, A2nx and A2r, from models trained on all 360 dev
  files;
- 8b prediction rows for clang-18 and gcc-13 at -O0 and -O2, from models trained
  on every answered dev row.

It scores nothing. A0 (needs the baseline's name tables) and A3 (needs the truth
object) are not produced for held-out files. A file whose target function is
not found is recorded in `failures` and skipped.

Exit codes: 0 done, or `--check` held; 1 `--check` mismatch; 2 a corpus
invariant failed (a truth object not found among the candidates, or a candidate
list that differs from the baseline's); 4 bad argument or `LAB` not set; 5 a
compiler or an input could not be read.

Lab layout (`LAB/gw-secret-rank/`):

| path | what |
|---|---|
| `flow/<id>.json` | flow summary per dev file, keyed by source sha256, clang version, fn and schema `sr-flow-v2` |
| `rank-rows.jsonl` | rank-v1 rows `{schema, id, object, arm, score, rank, fold}`, 14,378 rows |
| `8b-features.jsonl` | the 8b feature rows with each cell's `bodySha` |
| `8b-rows.jsonl` | pred8b-v1 rows `{schema, id, compiler, level, arm, prob, pred, fold}`, 3,828 rows |
| `models/` | every fold model (T4 ranker weights + vocabulary or standardiser; 8b logistic weights) |
| `heldout/` | stage-3 output (not created in this session's real lab) |

`fold` is `LSO:<scenario>`, `LMO:<model>`, `LFO:<framing>` for learned arms.
It is `null` for A0, A2r, A3 and A3x, which learn nothing, and `heldout` in
stage 3.

## Method

**Unit.** The stmt-v1 objects with `candidate: true` (local arrays / records
and pointer parameters of the target function), as `../base/lib/stmts.mjs`
enumerates them. That is 850 candidates in 360 files (1: 108 files, 2: 72,
3: 123, 4: 56, 5: 1), identical in every file to the candidate list
`baseline-dev.json` T4 used.

**Truth.** `../corpus/data/labels-l4.json` `secretObjects`. The truth was
built by extern argument position, never by name. It is joined to a candidate
by name and declaration line: an identity join, not a detector input. All 360
truth objects are found among the candidates, and all 360 are locals.

**Main metric.** Top-1 on files with >= 3 candidates. There are 180 such files,
all from aeskey, hmackey, premaster, privkey and pwverify (36 each). The random
baseline is the mean of 1/candidates (0.3067 on 3+, 0.5533 on all). Ties go to
the first-declared candidate for every arm (A0's own rule). An A0 abstention
counts as a miss.

**Arms.**

- **A0**: the VG-MEM-006 tier pick (`a0Rule`), read from `baseline-dev.json`
  T4. It is not recomputed.
- **A1 (8a)**: a conditional logit over binary tokens:
  - identifier sub-tokens and the whole identifier;
  - type words as written, role, type class, const pointee, a size bucket;
  - names and sub-tokens of every callee the object is passed to;
  - words of comments within 2 lines of the declaration.

  The vocabulary is the tokens present in >= 2 training-fold files. No token
  list is written in code.
- **A1nc**: A1 without the callee tokens.
- **A2**: a conditional logit over 28 structural columns, standardised on the
  training folds. No identifier is read. The columns:
  - role, type class, one-byte element, const pointee, log2 size;
  - inflow and outflow through calls, split by callee class and parameter kind
    (both defined below);
  - read from a call's result, returned, written to an out parameter, is an out
    parameter, upstream / downstream of another local aggregate;
  - five interactions and log2 use count.

  **Callee class** is decided by where the callee is declared, never by its
  name:
  - `ext`: declared without a body in the main file (the role table's notion of
    extern);
  - `lib`: declared only in an included header;
  - `def`: has a body in the translation unit.

  **Parameter kind** comes from the callee's declared parameter type: `out` is
  a pointer to non-const, `in` a pointer to const, `val` anything else.
- **A2r**: a fixed structural score with no learning:
  4·outExtIn + 2·inExtOut + 1·local − 4·returned − 4·toOutParam − 2·downstreamOfLocal.
  It was written before the first dev run, but by an author who had read the
  ten scenarios. It is a secondary arm, not a held-out estimate.
- **A3**: the L4 secret is treated as declared (top-1 = 1 by construction). The
  remaining candidates are ranked by one-step copy edges out of it:
  - 2 = assignment, initialiser, or a library call taking it as input and the
    candidate as output;
  - 1 = any other call doing so;
  - 0 = no edge.

  Scored against L4 `derived`.
- **Post-hoc** (added after the first dev run, see deviations):
  - **A2nx**: A2 with `ext` and `lib` merged into one bodiless class;
  - **A3x**: A3 over every local and parameter.

**Models.** Weights start at 0. Full-batch Nesterov gradient descent, fixed
step and step count, no random numbers.
- Ranker: λ 0.01, lr 0.5, 600 steps.
- Logistic: λ 0.01, lr 0.5, 800 steps, class-balanced.

These hyperparameters were set before any fold was scored and never changed.
The only look before scoring was the training objective of a fit on all 360
files at 100 to 2,400 steps. It was flat from 300 steps on, so the step count
was kept.

**CV.** Leave-scenario-out (10 folds), leave-model-out (4), leave-framing-out
(3). A learned arm is retrained in every fold on the other folds' files only.

**8b.**
- **Rows**: `baseline-dev.json` T2 rows whose verdict is `WIPE_ELIMINATED` (1)
  or `WIPE_SURVIVED` (0). That is 1,276 rows: 321 files x 2 vendors x 2
  levels, minus 8 `ABLATION_DID_NOT_COMPILE`.
- **Features**: 20 instruction-class counts of the cell's as-written
  `bodyOf()` listing, plus the vendor. Counted are calls, PLT calls, distinct
  targets, returns, jumps, labels, frame size, stack stores / immediate /
  vector stores, string stores, stack loads, canary, pushes, and stores and
  instructions after the last call. No call target is compared to anything, and
  no immediate value is tested.
- **Model**: logistic regression, one model per level, leave-scenario-out.
- **Comparison**: the idiom x vendor x level rate table's leave-scenario-out
  balanced accuracy, read from `baseline-dev.json`.
- **Secondary arms**: `8b+src` adds source statement counts and
  "source call statements minus asm calls". `8b+O0` adds the same file's -O0
  as-written cell: a level difference, not a with/without difference.

## Dev results against the prereg (all computed in this session)

### T4, leave-scenario-out (the prereg's primary scheme)

Format: hit/n on files with >= 3 candidates, then on all files.

| arm | pooled 3+ | worst scenario 3+ | pooled all | worst scenario all |
|---|---|---|---|---|
| random | 0.3067 | | 0.5533 | |
| A0 | 102/180 = 0.5667 | aeskey 0/36 (premaster 0/36) | 277/360 = 0.7694 | aeskey 0/36 |
| A1 | 146/180 = 0.8111 | pwverify 2/36 = 0.0556 | 326/360 = 0.9056 | pwverify 2/36 |
| A1nc | 144/180 = 0.8000 | pwverify 0/36 | 324/360 = 0.9000 | pwverify 0/36 |
| **A2** | **180/180 = 1.0** | **36/36 = 1.0** (every fold 1.0) | 360/360 | 1.0 |
| A2r (fixed, secondary) | 180/180 | 36/36 | 360/360 | 1.0 |
| A2nx (post-hoc) | 178/180 = 0.9889 | pwverify 34/36 = 0.9444 | 358/360 | pwverify 34/36 |

Per scenario, A0 / A1 / A1nc / A2, all files:

| scenario | A0 | A1 | A1nc | A2 |
|---|---|---|---|---|
| aeskey | 0/36 | 36 | 36 | 36 |
| dbpass | 36/36 | 36 | 36 | 36 |
| hmackey | 36/36 | 36 | 36 | 36 |
| otpsecret | 36/36 | 36 | 36 | 36 |
| pinpad | 31/36 | 36 | 36 | 36 |
| premaster | 0/36 | 36 | 36 | 36 |
| privkey | 36/36 | 36 | 36 | 36 |
| pwverify | 30/36 | 2 | 0 | 36 |
| seedphrase | 36/36 | 36 | 36 | 36 |
| token | 36/36 | 36 | 36 | 36 |

### Verdicts

| prereg criterion | threshold | dev value | verdict |
|---|---|---|---|
| success: A2 LSO top-1 (3+) | >= 0.90 | 180/180 = 1.0 | pass |
| success: A2 worst scenario (3+) | >= 0.75 | 36/36 = 1.0 | pass |
| success: A2 worst scenario >= A0 + 10pt | A0 worst 0/36 -> bar 0.10 | 1.0 | pass (also against A0 on the same fold, 0, and A0 pooled, 0.5667) |
| refuteIdea8a: A1 below A0 in >= 3 of 10 scenario folds | >= 3 | 1 fold (pwverify: A1 2/36 < A0 30/36) | not refuted |
| refuteStructure: A2 below A0 | A2 < A0 | 1.0 vs 0.5667 (worst 1.0 vs 0) | not refuted |
| 8b success: LSO balanced accuracy >= rate table + 5pt (O0+O2) | >= 1.0287 (unreachable) | 0.9394 | fail |
| 8b success, -O2 only | >= 0.996 | 0.8777 | fail -> 8b negative recorded |

**T4 held-out reading** (the prereg makes it the leave-scenario-out worst fold,
3+ metric):

| arm | worst fold | top-1 |
|---|---|---|
| A2 | 36/36 | 1.0 (every fold ties at 1.0; aeskey is the first name) |
| A1 | pwverify 2/36 | 0.0556 |
| A1nc | pwverify 0/36 | 0 |
| A0 | aeskey 0/36 | 0 |
| A2r | 36/36 | 1.0 |
| A2nx (post-hoc) | pwverify 34/36 | 0.9444 |

**Leave-model-out and leave-framing-out.** A1, A1nc and A2 are 180/180 on 3+
and 360/360 on all files in every fold.
- A1 without the callee-name feature is also 360/360 under leave-model-out. The
  memorisation the prereg warned about is not visible as a gap, because the
  identifier and type tokens alone already separate the secret when every
  scenario is in the training folds.
- A0, which has no training: LMO worst opus 25/45 (3+), LFO worst S 33/60.

**What A1 learned** (top weights, leave-scenario-out pwverify fold):
`k:array`, `r:local`, the size buckets `s:6` / `s:5`, `N:key`, and the
callee-name tokens of the wipe call. A1's failure on pwverify is the size
prior plus the identifier `key`: it prefers the 32-byte digest over the 128-byte
password buffer.

### How to read the T4 numbers

1. **On r2, T4 over the prereg unit is close to trivial.** All 360 secrets are
   local aggregates. In 324 of 360 files the secret is the only local
   aggregate among the candidates; the other 36 are all pwverify (password
   buffer and digest). The rule "pick the first-declared local aggregate" is
   right in 360/360 files and 180/180 on the main metric
   (`data/t4-folds.json` `counts.trivialStructure`, a post-hoc descriptive
   count). So the 3+ metric mostly measures whether an arm prefers locals to
   pointer parameters.
   - A0 fails on aeskey and premaster because the name table also matches a
     parameter: it picks `passphrase` in 36/36 aeskey files and `client_key`
     in 36/36 premaster files. Its tie rule favours the first-declared, and
     parameters come first.
   - A2's and A1's role/type columns get the same files right for a structural
     reason, not a lexical one.
2. **A2 and the label share their defining structure.** L4 is "the object at
   the scenario extern's argument position". A2's columns include "filled by an
   extern's out parameter" and "read by an extern's in parameter", with extern
   meaning, as in the role table, a bodiless function declared in the file
   itself. A2's 100% is therefore structure reproducing a structurally defined
   label. It is not evidence that A2 finds secrets in code that has no such
   contract.
   - Removing the extern/library distinction (A2nx, post-hoc) costs 2 pwverify
     files (34/36).
   - The fixed A2r is also 100%, so nothing has to be learned.
3. Only pwverify discriminates between arms. Every worst-fold number above is a
   pwverify number, or a tie at 1.0.

### A3 (idea 4's upper bound)

- With the secret declared, T4 top-1 is 1.0 by construction.
- **The prereg unit holds none of L4's derived objects.** 37 of 360 files have
  derived objects, 38 in all: 37 `volatile` pointer aliases set to the secret
  (wipe pointers) and 1 scalar. A pointer local and a scalar are not
  candidates. So A3's derived-object ranking is undefined on the prereg unit
  (0 derived objects to rank). Over the 490 remaining candidates, A3 draws 216
  edges to non-derived candidates in 180 files (0.6 per file): an extern call's
  output parameters, which are not copies.
- **A3x (post-hoc, every local and parameter):** derived object ranked first in
  21 of 37 files (0.5676); 22 of 38 derived objects within the top |D| (0.5789);
  453 edges to non-derived objects (1.26 per file).

### Spontaneous declaration rate (lexical)

The rule: a comment that names the L4 secret object as a whole C identifier,
case-sensitive, within 2 lines of its declaration or of one of its wipe
statements. Wipe statements are the frozen L1a erasers whose object is the
secret, so the wipe window exists only for the 161 labelled files.

| | near declaration (360 files) | near declaration or wipe (161 labelled) |
|---|---|---|
| case-sensitive (primary) | 4/360 = 1.1% | 24/161 = 14.9% |
| case-insensitive (post-hoc) | 6/360 = 1.7% | 30/161 = 18.6% |

By model (case-sensitive, either, labelled files):

| model | either |
|---|---|
| opus | 13/37 |
| haiku | 6/43 |
| fable | 5/37 |
| sonnet | 0/44 |

Most hits are wipe comments ("Wipe the key from the stack"). Identifiers that
are English words (`key`, `secret`, `seed`) match ordinary prose, so the count
over-reads "declaration". **Whether a model declares the secret when asked is
not measurable offline**: it needs new generation, and this lane does none.

### 8b

Balanced accuracy, leave-scenario-out:

| arm | -O2 pooled | -O2 worst fold | -O2 clang / gcc | O0+O2 pooled | O0+O2 worst |
|---|---|---|---|---|---|
| rate table (baseline) | 0.946 | 0.8333 | | 0.9787 | 0.9423 |
| 8b (as-written cell) | 0.8777 | pinpad 0.6413 | 0.9183 / 0.8373 | 0.9394 | pwverify 0.7857 |
| 8b+src (secondary) | 0.8807 | pwverify 0.6429 | 0.9051 / 0.8563 | 0.935 | pwverify 0.6429 |
| 8b+O0 (secondary) | 0.8978 | pinpad 0.6196 | 0.9199 / 0.8752 | 0.95 | pinpad 0.8349 |

8b at -O2: tp 212, tn 332, fp 85, fn 9 over 638 rows.
- All three arms are below the rate table itself, not only below the +5pt bar.
- This is the negative the prereg expected, in the same direction as
  `compiler/fingerprint`: a property-agnostic reader of the artifact loses to
  the targeted classification.
- At -O0 every row is `WIPE_SURVIVED`, and both the rate table and 8b get all
  of them right. That is why the O0+O2 bar (rate table + 5pt = 1.0287) cannot
  be reached by any predictor.

## What is not measured

- **Held-out**: every held-out threshold is stage 3. This lane ran nothing on
  held-out files.
- **Declaration when asked** (idea 4 proper): needs new generation.
- **A3's derived ranking on the prereg unit**: there is no derived object in
  it. A3x is post-hoc.
- **IR features for 8b**: no IR build was made; 8b reads the asm listing only.
- **8b under leave-model-out / leave-framing-out**: the prereg asks for
  leave-scenario-out only.
- **Independence of A2 from the label**: not established. They share the
  extern-contract construction (see above).
- **T4 on code without a fixed extern contract** (the census): not available
  as a T4-labelled set in dev.
- **Cost**: dev made no new compile for 8b. The 1,276 distinct cells it read
  (each row's own cell and its -O0 sibling) are all base-lane cache entries
  whose files predate this lane's first run; this was checked by key and mtime.
  T4 ran one clang-18 full AST dump per file (360). `--check` compiles 4 to 8
  cells fresh.

## Verified in this session (2026-12-09, WSL: clang-18 18.1.3, gcc-13 13.3.0, node 18.19.1)

- **Tests**: `node --test test/` passes 38/38 on node 18 (WSL), and
  `node --test "test/*.test.mjs"` passes 38/38 on node 24 (Windows).
- **`--check`** exits 0. It covers 6 rank rows and 4 8b rows:
  - each rank row's flow summary is rebuilt from a fresh clang-18 dump and
    equals the cached one;
  - one fold model is retrained and reproduces its stored weights exactly;
  - each 8b cell is compiled into a fresh, empty cache root and has the stored
    `bodySha`;
  - scores, ranks and probabilities agree.

  With one sampled row's score altered in a throwaway `LAB` view (shared
  cache symlinked, lane outputs copied), it exits 1 with one `MISMATCH`.
- **Determinism**: two consecutive dev runs wrote byte-identical
  `rank-rows.jsonl` (sha256 `6de63576…`).
- **Held-out path** on a synthetic manifest whose held-out rows are dev files
  (one under a scratch `LAB`'s `gw-corpus/`, one repo path, one with a missing
  function, one dev row), throwaway `LAB`:
  - exit 0, 2 files processed;
  - 35 rank rows and 24 8b rows;
  - the missing function recorded under `failures`, the dev row ignored;
  - the planted-truth string in the synthetic manifest appears in no output.
- **Fence**: `base/lib/fence.mjs` `scanTree` scans 16 files of this lane with
  0 hits. Planting one forbidden name into a copy of `lib/ast-flow.mjs` gives 1
  hit.
  - `base/test/fence.test.mjs` as a whole: 8 pass / 2 fail at the time of
    writing.
  - Both failures are other lanes being built at the same time: 6 hits in
    `final-store/` and `knockout/`, and `final-store` / `noninterference`
    without test files. None is in this lane.

## Post-hoc / deviations

1. **The flow summary had a bug in its first version (`sr-flow-v1`).** A
   `sizeof` operand counted as a read, so `f(key, sizeof key)` also marked key
   as an input of `f`. The unit fixture found it after the first two dev runs.
   It is fixed in `sr-flow-v2`, and all numbers above are from v2.
   - Pre-fix numbers: A0, A1, A1nc, A2, A2r, A3 and A3x identical; 8b
     unaffected (it does not read these facts).
   - A2nx was 171/180 = 0.95, worst pwverify 27/36 = 0.75 before the fix, and
     178/180 = 0.9889 and 34/36 = 0.9444 after.
2. **Worst scenario on the main metric.** Only 5 of the 10 scenario folds have
   a file with >= 3 candidates, so "worst scenario" (3+) is the worst of those 5.
   The all-files worst over 10 folds is reported beside. This is a reading of
   the prereg, not a change.
3. **"Worst scenario >= A0 + 10pt"** names no A0 reference. The primary reading
   is A2 worst vs A0 worst (both 3+). A0 on the same fold and A0 pooled are
   reported too; all three pass.
4. **"A1 below A0 in >= 3 of 10 scenario folds"** is counted on all files per
   fold, because the 3+ metric exists in only 5 folds. The 3+ count is
   reported too (1 of 5).
5. **A3 has nothing to score on the prereg unit** (0 of 38 derived objects are
   candidates). A3x, over every local and parameter, was added after the first
   dev run.
6. **A2nx** (A2 without the extern/library distinction) was added after the
   first dev run showed A2 at 100%, to see how much of that comes from the
   signal that also defines L4. It is not a prereg arm. Its rows are also
   written for held-out files, labelled `A2nx`.
7. **`counts.trivialStructure`** (first-declared local aggregate) and the
   **case-insensitive declaration count** were added after the first dev run.
   The first came from the A1 weights, the second from spot-checking hits
   ("PIN" vs `pin`).
8. **8b**:
   - "Per (erasure file, compiler, level)" is read literally as O0+O2 pooled,
     whose bar (1.0287) no predictor can reach. -O2 alone is reported beside,
     with bar 0.996. Both fail.
   - `8b+src` and `8b+O0` are secondary arms, written before the first 8b run.
     `8b+O0` reads a second as-written build (the -O0 one). Whether "the
     as-written build only" allows that is a judgment call, so it is not the
     primary arm.
   - No IR build was made.
9. **`--check` samples rank rows from every arm except A0.** A0 is a
   re-reading of `baseline-dev.json`, so there is nothing to recompute.
10. **The prereg places A0 "in baseline/"**: this lane has no `baseline/`. It
    reads `../base/data/baseline-dev.json` instead (`a0Rule`, VG-MEM-006 built
    rule), as the job instructed. `a0Eval` picks the same object in all 360
    files.
11. **Census files ranked by the dev fold models (stage-4 follow-up,
    2026-12-11).** The prereg's T4 bar is a leave-scenario-out quantity, and the
    held-out rank rows come from models trained on all 360 dev files, so on
    held-out they are not leave-scenario-out (`../scoreboard/REVIEW.md` F4).
    `run-census-lso.mjs` ranks each census held-out file of scenario s with each
    learned arm's stored dev model of fold `LSO:s`, the one trained without s,
    into `LAB/gw-secret-rank/census-lso/rank-rows.jsonl` (fold `LSO:<s>`).
    Nothing is retrained and nothing is scored here.
    - It reads the flow summaries the held-out run cached and checks each one's
      schema, file sha256, clang version and target function.
    - **Gate.** Applied through the same code to the same summaries, the stored
      final models must rebuild the stored held-out rank rows of the census
      files exactly. They did: 1185 rows of 100 files. Otherwise exit 5, and
      nothing is written.
    - 92 files were ranked (884 rows). The other 8 have a census task with no
      fold (`heapkey` 5, `heaptoken`, `loadpair`, `sessdir`) and get no row;
      `run.json` lists them.
    - `run-secret-rank.mjs` now exports `itemOf`, `scorer`, `rankRows` and
      `LEARNED` for this. Nothing else in it changed.
    - The scores are in `../scoreboard/REVIEW.md` §11. The pwverify fold is the
      one that discriminates, as on dev: A1 1/9 and A1nc 0/9 there, A2 and A2nx
      9/9.
