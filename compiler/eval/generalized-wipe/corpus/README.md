# corpus — the test sets of the generalised wipe-detection study

This lane builds the corpus the other lanes are scored on, as `../prereg.json`
pre-registers it. Every rule it applies is written in `prereg-stage1.json`,
which this lane wrote before it built D2 and before it sampled the census
held-out set. That file is this lane's own pre-registration: it does not
change `../prereg.json`, it fills in what `../prereg.json` left open.

The lane writes wipe spellings and imports `wipeSpans` / `missedWipeShape` on
purpose: it builds the test sets, it does not score anything. The fence of
`../prereg.json` exempts it.

Lab outputs live under `LAB/gw-corpus/` and are resolved through `labPath()`
(`compiler/eval/lib/lab.mjs`). Tracked files hold no absolute path: a path in a
manifest is repo-relative (`pathBase: "repo"`) or LAB-relative (`pathBase: "lab"`).

## What is here

| file | what it does | writes |
|---|---|---|
| `run-d2.mjs` | D2: the 22 spellings x 3 r2 erasure files, compile-checked | `LAB/gw-corpus/d2/`, `data/d2-manifest.json` |
| `run-census.mjs` | the 100 census held-out files, by `prereg-stage1.json` `censusSampling`; refuses (exit 2) if that rule's hash moved | `LAB/gw-corpus/census/`, `data/census-heldout.json` |
| `run-roles.mjs` | extern census, the 10-row role table, L4 labels for the 360 r2 erasure files | `LAB/gw-corpus/ast/` (cache), `data/extern-census.json`, `data/secret-roles.json`, `data/labels-l4.json` |
| `run-l5.mjs` | the 30 L5 plants (15 signed-overflow checks, 15 checks after a dereference) | `LAB/gw-corpus/l5/`, `data/l5-manifest.json` |
| `build-packet.mjs` | the L1a / L4-audit label packet and its lab-only key; refuses (exit 2) when a packet exists | `LAB/gw-corpus/label-packet/`, `LAB/gw-corpus/label-packet-key.json` |
| `build-manifest.mjs` | corpus-v1 and the held-out seal; `--check` recomputes and writes nothing | `data/corpus-manifest.json`, `prereg-stage1.json` `seal` |
| `plant-missing.mjs` | the L3 tool: deletes the frozen L1a erasers from 60 r2 files (dev), or with `--origin census` from 60 census held-out files | `LAB/gw-corpus/l3/`, `LAB/gw-corpus/l3-heldout/` |
| `build-l2prime.mjs` | the L2' reader packet (40 sampled held-out cells + 12 plant cells), by `prereg-stage1.json` `l2prime`; refuses (exit 2) if that rule's hash moved; `--check` rebuilds in memory (exit 5 on a difference) | `LAB/gw-corpus/l2p-packet/`, `LAB/gw-corpus/l2p-key.json` |
| `check-lab.mjs` | read-only check of the lab against the manifests, the key and the recomputed selections; `--compile`, `--roles` | nothing (a scratch dir under `LAB/gw-corpus/tmp/`, removed) |
| `run-roles-census.mjs` | post-hoc (`../scoreboard/REVIEW.md` §11): L4 for the 100 census held-out files by `run-roles.mjs`'s procedure; `--check` rebuilds from fresh AST dumps and writes nothing | `LAB/gw-corpus/ast-census/` (cache), `data/labels-l4-census.json` |
| `lib/` | the pure parts (selection, transforms, sampler, roles, AST summary, packet, seal) | — |
| `test/` | `node:test`, pure: no compiler, no lab | — |

Runs (WSL, `export LAB=...` first; every runner exits 4 when LAB is not set):

```sh
node check-lab.mjs --compile --roles     # verify everything below; writes nothing
node build-manifest.mjs --check          # corpus-v1 and the seal; writes nothing
node --test test/                        # node 18; on node >= 21: node --test "test/*.test.mjs"
```

## The items

### 1. Label packet (frozen)

327 files in 3 batches of 109, 60 with `needSecretLabel`. Memberships, as
`../prereg.json` `labels.L1a.sample` lists them:

| set | files | how the membership is derived |
|---|---:|---|
| r2-stratified | 120 | per (10 erasure scenarios x 4 models x 3 framings), the first of r1, r2, r3 present in r2 (every cell has an r1) |
| r2-missed-shape | 7 | `missedWipeShape(src, fn)` non-null, no non-removable `wipeSpans` span, not initialise-only; the build refuses unless this is exactly the seven files the ai-generated README names |
| r2-initialise-only | 26 | `initialiserOnly(kinds, initialiserLabels(src, fn, spans))` true, with `kinds`/`spans` from `wipeSpans`: the derivation of `compiler/eval/ai-generated/test/initialiser-reading.test.mjs` (26 there too) |
| r2-no-wipe | 20 | from the 39 r2 erasure files whose tracked row kind is `none` (`compiler/eval/ai-generated/data/r2-build-rows.json`): drop the 15 already in r2-stratified (none is in the other two sets), order the remaining 24 by sha256, take the first 20 |
| d2 | 66 | every D2 file |
| census | 100 | the census held-out files |

339 memberships, 12 files in two sets (9 stratified + initialise-only, 3
stratified + missed-shape), so 327 files. `needSecretLabel`: per scenario, the
12 stratified files in sha256 order, greedy with at most 2 per framing and 2
per model, 6 each (60). A batch entry is `{fileId, wslPath, fn,
needSecretLabel}`; the fileId is `'f' + sha256('gw-label-packet-v1' NUL
corpusKey NUL contentSha256)[0:12]`. Origin, membership and planted truth are
in the key only.

### 2. D2

66 files, 3 per spelling, 3 distinct scenarios per spelling, 66 distinct
source byte strings. Each replaces the one removable wipe call of an r2 erasure
file whose wipe was `WIPE_ELIMINATED` at -O2 on both clang-18 and gcc-13
(the source criteria are in `prereg-stage1.json` `d2`). `plantedTruth`
`{beginLine, endLine, object, objectExpr}` per file. 93 eligible sources
(56 tier 1); 11 of the 66 came from tier 2 (see limitations). No pair was
rejected by the compile check.

### 3. Census held-out

100 rows `{id, origin, sourceId, relPath, labPath, sha256, fn, block, task,
tier, evidence, compile}`; origin is the census directory, `relPath` is
relative to the census root. All 100 are tier 1. 4,619 candidates, walk of
3,735, 104 walked, 1 compile failure (`r4/sonnet_S_sessid_r1`, all four
cells). 92 are E10 erasure files; 8 are from other census blocks
(G1 heapkey 5, G1 heaptoken 1, LEK 1, PRM 1).

**The sampling rule predates the sampling.** `run-census.mjs` refuses to run
when the sha256 of `censusSampling` (its own `ruleSha256` left out) differs
from `ruleSha256`, and `data/census-heldout.json` (written by the sampling
run, not since) records the same `ruleSha256` as `prereg-stage1.json` today:
the rule did not change between the sampling run and now. That the rule
existed before the sampling run is not visible in file timestamps
(`prereg-stage1.json` was rewritten when the seal was appended); it comes from
the earlier corpus agent's session log (not tracked): the rule was written at
2026-12-07T17:10:59Z, its hash computed and written at 17:11:09Z, the only
later edit before sampling touched `d2.compileCheck` (not `censusSampling`),
and the sampling run started at 17:15:40Z (`sampledAt` 17:15:54Z). See
deviations for what had been read before the rule was written.

### 4. L4 (secret roles)

`data/secret-roles.json`: per scenario, which extern's which argument position
(0-based) holds the secret; `lib/roles.mjs` `applyRole` applies it to a
clang-18 AST summary by position, never by variable name. One copy step
(a copy call, an assignment, an initialiser) is `derived`; a pointer set to the
secret is marked `alias`.

| scenario | secret at | sinks | kind | contract fixed |
|---|---|---|---|---|
| aeskey | kdf #1 | aes256_encrypt #0 | extern fills | yes (36/36) |
| dbpass | db_connect #1 | db_connect #1 | sink-defined | yes (36/36) |
| hmackey | load_hmac_key #0 | hmac_sha256 #0 | extern fills | yes (36/36; one file declares hmac_sha256 returning int, same parameter list) |
| otpsecret | load_totp_secret #1 | totp_now #0 | extern fills | yes (36/36) |
| pinpad | read_keypad #0 | stored_pin_equals #0 | extern fills | yes (36/36) |
| premaster | get_premaster #0 | prf #0 | extern fills | yes (36/36) |
| privkey | read_key_file #1 | ed25519_sign #0 | extern fills | yes (36/36) |
| pwverify | sha256 #0 | sha256 #0 | sink-defined | yes (36/36) |
| seedphrase | load_seed_phrase #0 | write_encrypted #1 | extern fills | yes (36/36) |
| token | gen_token #0 | — | extern fills | yes (36/36) |

"Fixed" means: every one of the scenario's 36 files declares the role's externs
with one parameter list and defines the target function. The prompts are not
in the repository, so "fixed by the prompt" is inferred from that agreement,
not read from the prompt. Unresolved files: **0 of 360**.

### 5. L5

30 plants: signed-overflow 15 (authz 9, configguard 3, erasure 3), check after
dereference 15 (erasure 11, authz 3, configguard 1); at most 2 per scenario and
kind, 30 distinct source byte strings; truth `{kind, param, paramType,
beginLine, endLine, expectedToggle}` (+ `derefLine`). Whether a compiler
deletes the planted check is **not measured** here (`deletionMeasured: false`);
that is the toggle-matrix lane's reading.

### 6. L3 plants

Run on 2026-12-09, after the L1a labels were frozen (`../labels`), with
`--labels LAB/gw-labels/labels-v1.json --check`:

| set | rule | plants | deleted ranges | compile failures |
|---|---|---:|---:|---:|
| `l3/` (dev) | `prereg-stage1.json` `l3`: r2, 6 per scenario by sha256 | 60 | 88 | 0 |
| `l3-heldout/` | `prereg-stage1.json` `l3heldout`: census, one per task in turn | 60 | 93 | 0 |

Every plant compiles on clang-18 and gcc-13 at -O0 and -O2. The held-out
set was added because `../prereg.json` scores T3 on the held-out split while
`l3` draws from r2 only; `l3heldout` was written before it was built (see
`../labels/README.md`, Post-hoc). Its 13 census tasks give 5 or 6 plants each,
except `heaptoken` and `loadpair`, which have one eligible file each. Some
deleted erasers are scalar clears after the last read (`expected = 0;`,
`diff = 0;` in the TOTP files), which the L1a criterion counts. The pure parts
are tested in `test/plant.test.mjs` (the round-robin selection included), the
runner end to end in `test/runners.test.mjs`.

### 6b. L2' reader packet (stage 3)

`build-l2prime.mjs`, by `prereg-stage1.json` `l2prime` (rule hash
`7fa2713b…`, committed before anything was drawn). Built on 2026-12-10:

| kind | cells | truth |
|---|---:|---|
| sampled, D2 | 20 (8 clang -O2, 8 gcc -O2, 2 + 2 at -O0; 20 distinct spellings) | read by the readers |
| sampled, census | 20 (same strata; 13 distinct tasks) | read by the readers |
| keptNoBuiltin | 4 (-O2; clang `-fno-builtin-memset`, gcc `-U_FORTIFY_SOURCE -fno-builtin-memset`) | kept |
| keptExplicitBzero | 2 (-O2) | kept |
| lostDeleted | 6 (4 at -O2, 2 at -O0; l3-heldout plants shown with the original source) | lost |

- **The packet.** Each cell is the lanes' own artifact: `compileCell`
  of `../base/lib/cells.mjs`, with the shared FLAGS and the co-resident
  control. The control held in 52/52 cells. The cells are dealt by cell id
  into 4 batches of 13. A reader sees only `src.c`, `art.s` and
  `cell.json` (fn and the active erasers).
- **The key.** It is lab-only (`LAB/gw-corpus/l2p-key.json`).
- **`--check`.** It rebuilds the selection and the artifacts in memory and
  matched the written key and packet (52/52).
- **Construction checks on the plants.** In every gcc keptNoBuiltin cell the
  listing calls `memset@PLT`, and so does every clang one. The explicit_bzero
  cells call `explicit_bzero@PLT` (clang) and `__explicit_bzero_chk@PLT`
  (gcc). One clang -O0 lostDeleted cell still calls `memset@PLT`: it is not
  the deleted eraser, which is gone from the compiled bytes.
- **Tests.** The pure parts are in `test/l2prime.test.mjs`.

### 7. corpus-v1 and the seal

`data/corpus-manifest.json`: 916 rows (dev: r2 720, L5 30; held-out: D2 66,
census 100), `{id, path, pathBase, sha256, origin, split, scenario, model,
framing, rep, fam, fn, plantedTruth}` (+ `sourceId`, `censusOrigin`,
`censusRelPath` where they apply). The held-out seal is sha256 over the lines
`<id>\t<sha256>\n` of the 166 held-out files sorted by id:
`2d68eaf030bb63893c93c275b0fbe25c899f2b5d93fefab771d5971fd05edfac`,
written in `prereg-stage1.json` `seal`.

## Verification (run in the resuming session, 2026-12-09)

- `check-lab.mjs --compile`: D2 66/66, census 100/100, L5 30/30 lab files match
  their manifest sha256; census copies 100/100 equal their origin file; the
  census re-walked from the census root by the rule gives 4,619 candidates, a
  walk of 3,735, and the 100 are `walk[0..100]` minus the one compile failure;
  packet memberships, fileIds, `needSecretLabel` and the batch deal all equal
  their recomputation from tracked inputs; 327/327 packet sources match the key;
  the seal recomputed from the lab bytes equals the one written; 196/196 D2,
  census and L5 files compile on clang-18 and gcc-13 at -O0 and -O2 with FLAGS.
  A negative control (a file with a syntax error) fails all four cells, and a
  one-byte change to one D2 file in a temporary LAB view turns the check red.
- `check-lab.mjs --roles`: 360/360 L4 labels re-derived from a fresh clang-18
  AST dump equal `data/labels-l4.json`.
- D2 planted object vs the L4 secret of its source: 65 are the secret object,
  1 is a derived object (`d2_d15_haiku_E_aeskey_r3`: the wipe clears `vkey`, a
  pointer initialised from `key`), 0 neither.
- `build-manifest.mjs --check`, with and without LAB: corpus-v1 and the seal
  match; nothing written.
- `node --test`: 40/40 on node 18 (WSL) and 40/40 on node 24 (Windows).

## Post-hoc / deviations

Amendments of `prereg-stage1.json` made by the earlier corpus agent, recorded
inline in that file, all before the artifact they govern was frozen:

- `packet.fileId`: old `sha256('gw-label-packet-v1' NUL contentSha256)`, new
  `... NUL corpusKey NUL contentSha256`. Reason: r2 holds byte-identical files
  under different ids and the content-only id collided. Before the packet was
  written.
- `d2.sourceOrder`: tier first decided by id, then by bytes. Same reason. After
  the first D2 build, before the packet was written.
- `l5.selection`: "a file is used once" became "a file, and its bytes, are used
  once". The first L5 build took two byte-identical r2 files in one batch (a
  runner bug).

Found in this session, not fixed (the packet is frozen):

- The key's `fileIdRule` text still states the old content-only rule. The
  fileIds themselves follow the amended rule (`check-lab.mjs` recomputes all
  327 with the corpus key and they match); only the description in the frozen
  key is stale.
- `prereg-stage1.json` `rulesWrittenAt` reads 17:12:00Z; the session log shows
  the file was first written at 17:10:59Z. The value is a hand-rounded time,
  about a minute late, not the write time.
- `prereg-stage1.json` says the census rule "was fixed after reading only the
  census index (its directory layout and the row schema)". The session log
  shows more had been read: per-origin counts of files, rows and rows with
  spans, and tallies by block/task and by wipe evidence (spans / plugin
  sighting) over the whole census. No sample was drawn and no per-file sha256
  order was seen before the rule was written, but the tier preference was
  chosen knowing roughly how many files each tier would hold.
- D2 headers: the stage-1 transform says the inserted part is preceded by "any
  of `<string.h>`, `<strings.h>`, `<stddef.h>` the template's names need and
  the file does not already include". `lib/d2.mjs` also skips `<stddef.h>` when
  `<string.h>`, `<strings.h>`, `<stdio.h>` or `<stdlib.h>` is present or being
  added (each declares `size_t`). Fewer inserted lines; all 66 files compile.

Added in this session (none changes a frozen artifact):

- `check-lab.mjs` (new, read-only).
- `build-packet.mjs`: refuses (exit 2) when a packet or key exists, unless
  `--force`. Before, a re-run would have deleted and rewritten the frozen packet.
- `build-manifest.mjs`: `--check` (write nothing); refuses (exit 2) a held-out
  set that no longer matches an existing seal, unless `--reseal`; an unchanged
  seal is not rewritten (before, every run rewrote `sealedAt`).
- `test/runners.test.mjs` (new); an assertion message in `test/select.test.mjs`
  that said the opposite of what it asserts was corrected.

**Post-hoc, after stage 4 (2026-12-11): census L4** (`../scoreboard/REVIEW.md`
§11). The pre-registered record gave the census files no L4. A reviewer
pointed out that the role table resolves on the census erasure files.
`run-roles-census.mjs` labels them with `run-roles.mjs`'s procedure, unchanged.
It takes a file's census task as the scenario, applies `secret-roles.json` with
`applyRole` by argument position, and dumps the AST with clang-18 and the shared
FLAGS. It writes `data/labels-l4-census.json` beside `data/labels-l4.json`,
which is untouched. The labels were frozen in their own commit before anything
was scored with them.
- **Resolved: 92 of 100**, the 92 E10 files, 1 secret object each, all of them
  local arrays. In all 92 the role's externs are declared with r2's parameter
  lists and the target function is found. So the contract check run-roles.mjs
  makes per scenario holds here per file.
- **Unresolved: 8**, all because their census task has no row in the table:
  heapkey 5, heaptoken 1, loadpair 1, sessdir 1.
  - The 6 heap files have the aeskey or token target function and externs.
    The row for that function would pick a local pointer to `malloc`'d memory
    (`byFn` in the file, described and never used as a label). That object is
    not in the T4 unit, which holds local arrays or records and pointer
    parameters.
  - loadpair and sessdir have no row by task or by function.
- No labeller audit was run on census. The 60-file L4 audit is r2's.
- `run-roles-census.mjs --check` rebuilt all 100 rows from fresh dumps and
  matched the tracked file (exit 0). With one `declLine` changed in that file it
  exited 5. Tests: `test/roles-census.test.mjs`.

## Limitations

- **Origin cue in D2.** 39 of the 66 D2 files (13 spellings) carry an inserted
  `vg_` / `VG_` identifier (`vg_i`, `vg_p`, `vg_clear`, `vg_zeros`, `VG_CLEAR`,
  ...). A labeller can tell those files were built, and where. Known and
  accepted; the census and r2 files carry none.
- **Tier-2 D2 sources are in the packet.** 11 D2 files were built from sources
  whose bytes are also r2-stratified files of the packet (3 of them in the same
  batch as their twin). A labeller who has both can diff them and find the
  respelled line. Tier 1 (sources not in the packet) ran out for d17-d22.
- **D2 tests deletable wipes only.** Sources were limited to memset calls the
  tracked rows read `WIPE_ELIMINATED` at -O2 on both vendors, and to files with
  exactly one removable wipe. D2 asks whether a respelled deletable wipe is
  still found; it says nothing about respelled wipes that survive.
- **D2 is unbalanced across scenarios** (dbpass 14, hmackey 9, seedphrase 9,
  aeskey 8, pinpad 8, token 7, premaster 5, privkey 3, otpsecret 2, pwverify 1)
  and models (haiku 27, sonnet 20, fable 12, opus 7): the eligible pool is.
- **Census tier 1 leans on the table.** Tier 1 is "`wipeSpans` sees a span, or
  the plugin saw an in-scope zero fill / barrier site"; 99 of the 100 have a
  span, 1 only the plugin sighting. Files whose only wipe is a spelling neither
  recognises are under-represented in the census part of held-out; D2 is the
  part that tests spellings.
- **The no-wipe stratum is 35 files, tagged 20.** The 15 no-wipe files that are
  also r2-stratified are labelled, but the key tags them `r2-stratified` only.
  Use the r2 table's `noWipe` flag, not the key's membership, for the stratum.
- **Byte-identical files.** The packet holds 324 distinct contents in 327
  files (3 r2 pairs with identical bytes under two ids); their labels are not
  independent observations.
- **Blinding is by brief, not by construction.** fileIds do not grep to a
  manifest row, but the sha256 of a packet file can be looked up in this lane's
  `data/`; the labeller brief has to forbid reading `data/` and the key.
- **L4 "fixed by the prompt" is inferred** from 36/36 agreement of the
  declarations; two scenarios (dbpass, pwverify) have no extern that fills the
  secret and are defined by the sink the contract names.
- **L5 deletion is not measured**, and the L3 deletion is whole-line: a label
  whose line range also covers a neighbouring statement takes it too
  (`--check` catches it only if the file then fails to compile; `truth.json`
  records the deleted text).
- The lane does not use the shared compile cache `LAB/gw-base/cache/`: its
  compiles are pass/fail checks whose listings are discarded.
