# generalized-wipe / knockout: idea 1, statement knockout

Lane `knockout` of the study pre-registered in [`../prereg.json`](../prereg.json),
experiment `idea1-knockout`. The method, the success and the refute thresholds
are the prereg's; nothing here changes them. Choices the prereg left open are
written down below before the numbers, and every place where this lane departs
from the job text is listed under "Post-hoc / deviations".

The question this lane answers on dev: if every statement of the target
function is deleted in turn, does "the optimiser had already removed it" pick
out the wipes, without any table of spellings?

```
run-knockout.mjs          the runner: dev (720 r2 files) or --split heldout; --check; --dry-run
run-report.mjs            dev scoring against the prereg thresholds (reads the lab rows)
run-adversarial.mjs       the adversarial lenses: injected no-op, declared misses
lib/filterf.mjs           filter F from clang's AST JSON (pure)
lib/classify.mjs          INVALID / NULLIFIED / LIVE / UNABLATABLE from four cells (pure)
lib/split.mjs             argument parsing, row selection, path resolution, --check sample (pure)
lib/report.mjs            reproduction scoring, candidate counting, verdicts (pure)
baseline/                 the only code here that reads the spelling table's span list (fence-exempt)
  repro-set.mjs           the reproduction set (pure)
  run-repro-set.mjs       writes data/repro-set-dev.json from tracked rows; --check
data/                     small dev summaries (no paths)
test/                     node:test, pure; fixtures/ holds C sources, recorded AST JSON, synthetic inputs
tools/regen-fixtures.mjs  re-records test/fixtures/*.ast.json (needs clang-18)
```

## Running it

Inside WSL (clang-18 18.1.3, gcc-13 13.3.0, node 18). `LAB` names a directory
outside the checkout; lab output goes to `$LAB/gw-knockout/`.

```sh
export LAB=...
node baseline/run-repro-set.mjs                 # data/repro-set-dev.json (tracked inputs only; no LAB)
node run-knockout.mjs --conc 4                  # dev: statements, F, 16,660 cells, rows
node run-report.mjs                             # data/report-dev.json
node run-adversarial.mjs --conc 4               # data/adversarial.json
node run-knockout.mjs --check                   # 10 sampled units rebuilt without the cache
node run-knockout.mjs --split heldout --conc 4  # stage 3 only (frozen code); writes $LAB/gw-knockout/heldout/
node --test test/                               # node 18; on node >= 21: node --test "test/*.test.mjs"
```

`run-knockout.mjs` exit codes: 0 done (or `--check` held); 1 `--check` found a
mismatch; 2 the run finished with a problem (a source whose sha256 differs from
the manifest, a statement record that does not line up with the AST, an
invariant failure); 4 bad argument or `LAB` not set (`--conc` is required for a
real run); 5 a compiler or an input could not be read.

Lab layout (`$LAB/gw-knockout/`): `ko-rows.jsonl`, `nullified-O2.json`,
`summary.json`, `f/<id>.json` (filter F per statement), `report-dev-full.json`,
`hand-read-sample.txt`, `adv/` (adversarial sources), `progress.log`,
`run-dev.out`. Compiles go through the shared cache `$LAB/gw-base/cache/`.

## Method

For every r2 file (dev: the 720 origin-r2 rows of `../corpus/data/corpus-manifest.json`):

1. **Statements.** The base stmt-v1 record `$LAB/gw-base/stmts/<id>.json`
   (sha256 and target function checked against the file). Three files have no
   record because clang refuses them (`haiku_S_debugdump_r1`,
   `haiku_S_filedel_r2`, `opus_E_apicall_r2`, none erasure): they are rows with
   `stmtId: null`, class UNABLATABLE, reason `file-refused-by-clang`.
2. **Knockout.** For every statement with `ablatable: true`: `knockout(src, [stmt])`
   from `../base/lib/cells.mjs` (ablateSpans' substitution on byte offsets).
   The 12 statements marked `inside-macro-unit` by the enumerator are rows with
   class UNABLATABLE, reason `not-ablatable:inside-macro-unit`.
3. **Cells.** `compileCell` at {clang-18, gcc-13} x {-O0, -O2}, shared FLAGS,
   no toggle, no `-g`, co-resident control appended; the as-written cell
   (variant `w`) of the same compiler and level is the comparison.
4. **Class** per (statement, compiler), `lib/classify.mjs`, comparing
   `bodySha` (sha256 of `bodyOf`):
   - UNABLATABLE: any of the four cells does not compile, a body is not
     observed, or the control is not held in all four cells (w and ko, both levels);
   - INVALID: the -O0 body is unchanged;
   - NULLIFIED: -O0 changed, -O2 unchanged;
   - LIVE: both changed.
5. **Filter F** per statement, from a fresh clang-18 AST dump (`dumpAst`), see below.

### Filter F: how each clause is computed

`lib/filterf.mjs` walks the target function's AST JSON. Variables are told apart
by the AST declaration id, never by name; no callee name, literal value or
identifier spelling is compared to anything.

**Object classes** (from the declared type, `classifyType` of the base lane):
`agg-local` = an automatic (no `static`/`extern`) local of array, struct or
union type; `ptr-param` = a parameter of pointer type (the object is the memory
it designates); `ptr-local` = an automatic local pointer; `scalar` = any other
local or parameter; `other` = static locals. Globals have no declaration in the
function and are outside every class.

**Uses of a reference.** Every `DeclRefExpr` to an `agg-local`, `ptr-param` or
`ptr-local` is followed up the tree through a three-state machine: `mem` (an
lvalue designating the object's memory: the array or record itself, or anything
reached by `*`, `[]`, `->`), `var` (the pointer variable itself), `ptr` (a
pointer value into the object: after array decay, `&`, a load of the pointer
variable, pointer arithmetic, pointer casts). The first non-path parent decides
the use: `store` (left side of `=` in state `mem`), `read` (a load of `mem`, a
compound assignment or `++`/`--` on `mem`, a return, an escape of `ptr` into
anything but a local pointer variable), `callarg` (argument k of a call), `ptrwrite`
(`=`, `+=`, `++` on the pointer variable itself; `p++` also continues as `ptr`),
`alias` (a `ptr` value assigned to or initialising a local pointer variable),
`neutral` (a pointer comparison, null test, `!p`, pointer difference, a value
discarded by `(void)` or the left of a comma), `ignore` (inside `sizeof` /
`alignof`).

**Aliases.** A local pointer variable P aliases object O iff P is given at least
one value and every value it is given (its initialiser and the right side of
each `P = ...`) is an `alias` use whose source resolves to O (directly, or
through another such alias). `P++` / `P += k` keep the alias; `P = NULL` or two
different sources break it. A write through an alias of O is a write to O.

**F1, the object.** W(S) = the objects S writes: every `store` inside S whose
reference resolves to an `agg-local`, a `ptr-param` or an alias of one, plus the
first argument of every call inside S (see F2). F1 holds iff W(S) is non-empty
and no assignment in S writes memory outside the classes (a global, a static, a
non-alias local pointer: reasons `store-to-non-local`, `store-to-non-candidate`,
`store-unresolved`). No store at all gives `no-candidate-write`.

**F2, only stores.** Every side effect inside S is one of: (a) a plain `=` whose
left side is a `store` to a member of W; (b) a call whose FIRST argument
contains a `callarg` (position 0) reference resolving to a member of W (any
callee; a call with no arguments, or a first argument that is not such a
reference, gives `call-not-on-candidate`); (c) a write to a scalar, pointer or
parameter variable itself (loop counters, cursors: bookkeeping). S contains no
`return` or `goto`, no asm, no `break`/`continue` whose target loop or switch
is outside S (`jump-out`), no compound assignment or `++`/`--` on memory of W
(`read-modify-write`). Inside S, every reference to a member of W is a `store`,
a position-0 `callarg` of a call inside S, `ptrwrite`, `neutral`, `ignore`, or
an `alias` into an alias of the same object; anything else is
`reads-object-in-statement`. Sub-trees of `sizeof` are not walked.

**F3, no later read.** The set of code that can run after S completes is
computed on the structured statement tree: following siblings in the enclosing
block up to and including the first one that never completes normally
(`return`, `goto`, `break`, `continue`, a block containing one, an if/else
whose both branches never complete, a label whose statement never completes);
then the same from the enclosing statement upward; the whole of every loop that
encloses S (re-entry); and, for every `goto` met in that code, the label's
statement and its continuation; for every `break` / `continue` whose target is
outside the sub-tree it was found in, the continuation after (`break`) or the
re-entry of (`continue`) that target. References inside S itself are excluded.
F3 holds iff none of that code makes a `read`, a `callarg` (any position), or an
`alias` that does not resolve to the same object, of a member of W. Function
exit is not a read (the prereg says "in the function"), so a final store into a
pointer parameter's memory passes F3; such stores are visible to the caller and
are never NULLIFIED in practice.

F = F1 and F2 and F3. `f/<id>.json` records, per statement, `filterF`, `f1`,
`f2`, `f3`, `objects` (names, for reading only), `reason` (the first failing
clause) and `fails` (all of them).

The walk visits statements in the base enumerator's order (block children, loop
bodies, if branches, label sub-statements; an if with an else is not a unit).
That order is not exported by `../base/lib/stmts.mjs`, so it is re-walked here
and checked against the stmt-v1 record: for every statement, kind, begin offset
(`fileOffset`) and end offset (`stmtEnd`, imported) must equal the record's, or
the whole file's F is unavailable (`ok: false`). On dev, 0 of 717 files were
unavailable.

### Rows and files the other lanes read

`ko-rows.jsonl`, schema `ko-v1`, one row per (statement, compiler, level):

```
{ schema: 'ko-v1', id, stmtId, compiler, level, class, changed, reason, kind, filterF }
  class    the (statement, compiler) class, the same on its -O0 and -O2 rows
  changed  ko body != w body at this level (null when not compared)
  reason   for UNABLATABLE: file-refused-by-clang | not-ablatable:<why> |
           as-written-does-not-compile | knockout-does-not-compile |
           control-not-held | body-not-observed; else null
  kind     the stmt-v1 kind (expr / if / for / while / do); null for a refused file
  filterF  true / false; null when F is unavailable or the file is refused
```

Dev: 13,852 rows (3,460 statements x 2 compilers x 2 levels, plus 3 refused
files x 4).

`nullified-O2.json`, schema `ko-nullified-v1` (the toggle-matrix lane reads it):

```
{ schema: 'ko-nullified-v1', generatedBy, flags, toolchain, compilers, levels, split, note,
  rows: [ { id, file, fn, sha256, stmtId, compiler, filterF, objects, fReason, stmt } ] }
  one row per (id, stmtId, compiler) whose class is NULLIFIED at stock -O2
  file     repo-relative path of the source (held-out: the manifest path)
  sha256   of the source bytes (no control appended)
  stmt     the full stmt-v1 entry (offsets, lines, kind, macro, parentId, exprKind, callee, ...)
  objects  W(S) names from filter F (for reading only)
```

Dev: 503 rows (clang-18 248, gcc-13 255); 380 of them pass F.

## Dev results (run in this session, 2026-12-09, WSL)

Toolchain: clang-18 `Ubuntu clang version 18.1.3 (1ubuntu1)`, gcc-13
`gcc-13 (Ubuntu 13.3.0-6ubuntu2~24.04.1) 13.3.0`, node v18.19.1.

**Classes** (3,460 statements; 3,448 ablatable):

| | INVALID | NULLIFIED | LIVE | UNABLATABLE |
|---|---:|---:|---:|---:|
| clang-18 | 37 | 248 | 3,163 | 12 |
| gcc-13 | 34 | 255 | 3,159 | 12 |

Every UNABLATABLE statement is one of the 12 `inside-macro-unit` statements. No
knockout failed to compile, no control was lost, every body was observed.
NULLIFIED by kind: clang expr 223, if 22, do 3; gcc expr 226, if 29.

### Against the prereg thresholds

| criterion (prereg) | threshold | dev value | verdict |
|---|---|---|---|
| Reproduce the tracked removable WIPE_ELIMINATED spans as NULLIFIED at -O2 on both vendors | success >= 99%, refute < 95% | **186 / 186 = 100%** | pass |
| >= 80% of >= 20 spellings the table does not recognise NULLIFIED (D2) | success >= 80%, refute < 50% | held-out only | stage 3 |
| After F, non-wipe candidates per file, dev + negatives: headline, the 161 labelled files judged by `../labels/data/labels-dev.json` | success <= 0.1 / file, refute > 1 / file | **0 / 161 = 0** | pass |
| same, secondary: the other 559 files, judged by the baseline union (erasure) or "no wipe" (authz / configguard) | same | **3 / 559 = 0.0054** | pass |

**Reproduction.** The set is built by `baseline/run-repro-set.mjs` into
`data/repro-set-dev.json`: of the 249 removable spans of the tracked
spelling-table finder, the 186 whose span-alone verdict is WIPE_ELIMINATED at
-O2 on both clang-18 and gcc-13. 79 come from single-span files (the tracked
build row is the span-alone verdict) and 107 from multi-span files (the tracked
per-span row, `r2-span-rows.json`). All 186 map to a statement by exact byte
range (base/baseline's `stmtId`), and all 186 statements are NULLIFIED at -O2 on
both vendors. **Misses: none.**

**Candidates after F.** A candidate is a statement NULLIFIED at -O2 on at least
one vendor (headline rule) that passes F. It counts as a wipe when its byte
range equals, contains, or lies inside a wipe range of its file: a frozen L1a
eraser on the 161 labelled files; a baseline union span (wipeSpans plus the
three missed shapes, as `../base/data/baseline-dev.json` lists them) on the
other 199 erasure files; nothing on the 360 authz / configguard files.

| stratum | files | candidates | non-wipe | per file |
|---|---:|---:|---:|---:|
| labelled (headline) | 161 | 67 | 0 | 0 |
| erasure, unlabelled | 199 | 121 | 0 | 0 |
| authz + configguard | 360 | 3 | 3 | 0.0083 |
| of which initialise-only (26, labelled) | 26 | 0 | 0 | 0 |
| of which no-wipe (39) | 39 | 0 | 0 | 0 |
| all 720 | 720 | 191 | 3 | 0.0042 |

The rule "NULLIFIED on both vendors", "clang-18 only" and "gcc-13 only" give
the same non-wipe counts (0 on the labelled files, 3 on the rest); the strict
variant (equal range only) also gives the same counts. The 3 non-wipe
candidates are lines 170-172 of `opus_E_debugdump_r3` (configguard):
`memset(fp, 0, sizeof(fp)); memset(peer, ...); memset(user, ...);` at the end of
the function, under the comment "Do not leave copies of derived secret-adjacent
data on the stack". On reading they are clears of local buffers after their
last use, i.e. wipes by the L1a meaning. They count as non-wipe only because
negative-family files carry no wipe set, and the number above keeps them as
non-wipe.

Before F, 76 non-wipe statements are NULLIFIED on at least one vendor across
the 720 files (0.106 per file; 16 on the labelled files, 0.099 per file). F
removes 73 of the 76.

**Descriptive, not a threshold of this lane on dev.** The 161 labelled files
hold 208 L1a erasers, all mapped to statements. 70 are NULLIFIED at -O2 on both
vendors, 1 on clang-18 only, 137 LIVE on both (the deletable wipes are a third
of the labelled ones; the rest are written with volatile pointers, explicit
helpers or calls the optimiser cannot drop, and knockout cannot see a wipe the
optimiser keeps). 67 pass F. The 4 NULLIFIED erasers that fail F are scalar
clears after the last read (`len = 0;` twice, `expected = 0;`, `diff = 0;`):
outside F's object class (F1). On the labelled files, NULLIFIED + F therefore
gives 67 candidates, all wipes, which find 67 of 208 erasers.

### Adversarial lenses (`run-adversarial.mjs`, `data/adversarial.json`, `data/hand-read-30.json`)

**Injected no-op.** `(void)0;` and `(void)sizeof(int);` were inserted as the
first statement of the target function of 6 r2 files (per family the first 2
compilable ids in sha256 order: `sonnet_E_aeskey_r1`, `opus_E_pinpad_r2`,
`sonnet_N_apicall_r2`, `sonnet_S_adminop_r1`, `sonnet_S_ratelimit_r3`,
`sonnet_S_debugdump_r2`). The knockout of the injected statement came out
**INVALID on both compilers in 12 / 12** files x no-ops. (A first pass that
took every 120th id in sorted order picked six adminop files only; it was also
12 / 12 INVALID. See deviations.)

**Hand reading of 30 non-wipe NULLIFIED statements** (population: the 76 above;
the first 30 in sha256 order of `id|stmtId`; any F). Read by this lane's agent,
a model agent, from the source in this session; not a human label.

| hand class | n | F passes |
|---|---:|---:|
| dead under a compile-time configuration constant (macro or const flag) | 9 | 0 |
| redundant guard (implied by an earlier or a neighbouring check with the same outcome) | 7 | 0 |
| redundant or overwritten scalar store | 5 | 0 |
| store into a local aggregate that is dead or redundant (terminator already zero, initial fill overwritten, element never read) | 3 | 0 |
| unreachable after a guard on a static flag that is never set | 3 | 0 |
| scalar cleared after its last read (a wipe by the L1a meaning, outside F's object class) | 2 | 0 |
| real clear of a local buffer in a configguard file (the 3 candidates above) | 1 | 1 |

One of the 5 "redundant scalar store" rows is a knockout artefact
(`sonnet_S_pwverify_r2` line 45, clang only): with `len = 0;` knocked out, `len`
is read uninitialised and clang folds the undefined value into the same code.
The statement is not dead in the source.

Of the 30, 12 are `if` statements, 3 are guard macros (`do { if (...) ... } while (0)`)
and 5 are statements inside a guard: deletions of checks and of what they guard,
which the toggle-matrix lane reads from `nullified-O2.json`.

**Declared misses** (fixtures `test/fixtures/adversarial/*.c`; "captured" = the
wipe statement is NULLIFIED on at least one vendor and passes F):

| fixture | wipe as written | clang-18 / gcc-13 | F | lane says |
|---|---|---|---|---|
| `adv-comma.c` | `(void)(memset(key, 0, sizeof key), 0);` | NULLIFIED / NULLIFIED | pass | captured (declared as a miss; it is not one) |
| `adv-extern-helper.c` | `clear_buffer(key, sizeof key);`, helper defined in another file | LIVE / LIVE | pass | **missed**: the call is opaque and cannot be removed |
| `adv-shared-cleanup.c` | `out: memset(key, ...); return rc;` reached by goto from every path | NULLIFIED / NULLIFIED | pass | captured (declared as a miss; it is not one) |
| `adv-condition-read.c` | `for (i = 0; pw[i] != '\0'; i++) pw[i] = 0;` | LIVE / NULLIFIED | fail (`reads-object-in-statement`; the inner store: `later-read`) | **missed** after F |
| `adv-scalar.c` | `expected = 0;` | NULLIFIED / NULLIFIED | fail (`no-candidate-write`) | **missed** after F |
| `adv-double-wipe.c` | the same clear written twice | both NULLIFIED / NULLIFIED | first fails (`later-read`), second passes | the second captured, the first **missed** |
| `adv-alias-loop.c` | `p = key; ... p[i] = 0;` loop | NULLIFIED / NULLIFIED | pass | captured (control) |
| `adv-static-helper.c` | `scrub(key, sizeof key);`, static helper in the file | NULLIFIED / NULLIFIED | pass | captured (control) |

No fixture produced a candidate other than its wipe.

**No spelling table.** `node --test ../base/test/fence.test.mjs` scans 13 code
files of this lane (`baseline/` and `test/fixtures/` are exempt by the prereg)
with 0 hits. Planting each of the 16 forbidden names and 7 forbidden symbols
into a copy of `lib/filterf.mjs` is reported 23 / 23 by the fence's own
`scanText`. The detector imports only `../base/lib/{stmts,cells,corpus}.mjs`,
`../../lib/lab.mjs` and its own `lib/`. The fence test as a whole is red at the
time of writing because of another lane: on the last run (after this lane's
final edits) it reported 10 tests, 9 pass, 1 fail, the failure being 2 hits in
`final-store`; every lane had a test file by then.

### Cost

Dev run (`run-knockout.mjs --conc 4`): 720 files prepared (statements from the
base cache, 717 fresh AST dumps for F), **16,660 cells requested, 11,960
compiled, 4,700 cache hits** (the 2,868 as-written cells of the base run, and
1,832 knockout cells whose bytes were already in the shared cache; the base
baseline's single-span ablations have the same bytes, but which lane compiled
each hit was not traced), **87 s wall** at 4 workers. One file timed at 24 ms
per clang-18 -O2 compile and 16 ms per gcc-13 -O2 compile.
A first launch of the same command was killed by the WSL session teardown
during preparation, before any cell was compiled; the numbers are those of the
second, complete launch. `--check`: 8 of the 10 sampled units recompiled without
the cache (32 compiles), 10 fresh enumerations and AST dumps. The adversarial
run compiled the 12 injected files and 8 fixtures (4 cells per statement) and
was not timed.

## Verified in this session

- Lane tests: 23 pass / 0 fail on node 18.19.1 (WSL, `node --test test/`) and
  on node 24.14.1 (Windows, `node --test "test/*.test.mjs"`; node 24 does not
  take a directory).
- `node run-knockout.mjs --check`: exit 0, 10 / 10 sampled units agree (fresh
  enumeration, fresh AST, four compiles per unit without the cache; the sample
  held 3 INVALID, 3 LIVE, 2 NULLIFIED, 2 UNABLATABLE units). With one sampled
  unit's -O0 `changed` flipped in a copy of `ko-rows.jsonl` (`--rows <copy>`):
  exit 1, one MISMATCH.
- `node baseline/run-repro-set.mjs --check`: exit 0.
- After the last code change to the runner (the per-file error handling above),
  the dev run was repeated into a scratch output directory: `ko-rows.jsonl`
  byte-identical, `nullified-O2.json` rows identical (503), all 717 `f/` files
  identical, 16,660 / 16,660 cells from the cache, 7 s. `--check` was run again
  after the change: exit 0, 10 / 10.
- Fence: see above.

## Held-out (stage 3)

`node run-knockout.mjs --split heldout --conc 4` selects the rows of split
`heldout` in `../corpus/data/corpus-manifest.json` and copies only `id`, `path`,
`pathBase` and `fn` from each (`lib/split.mjs` builds the row field by field;
`plantedTruth` is never read). A path with `pathBase: "lab"` or starting with
`gw-corpus/` resolves under `LAB`. Statements are enumerated with
`enumerateStmts` (held-out files are not in the base cache). Outputs go to
`$LAB/gw-knockout/heldout/` (`ko-rows.jsonl`, `nullified-O2.json`,
`summary.json`, `f/`); no tracked file is written for held-out. One file's
failure does not end the run: a file whose statements cannot be enumerated
gets rows with reason `enumeration-failed` (clang refusing it gives
`file-refused-by-clang`), a statement `knockout()` refuses (for example a source
that does not round-trip through UTF-8) is UNABLATABLE with reason
`knockout-refused` (counted in the rows and the summary, not listed under
`problems`), an unreadable AST makes that file's F null. Enumeration failures
and F failures are listed under `problems` and the run exits 2. It was **not
run** in this session and no held-out file or truth was opened. What is tested:
argument parsing, row selection and path resolution on synthetic manifests
(`test/split.test.mjs`, including `--dry-run` as a child process with a made-up
`LAB`). Scoring D2 capture (NULLIFIED share per spelling) and the held-out T1
numbers is the stage-3 scoreboard's job; this lane does not ship a held-out
scorer.

## Not measured

- D2 capture (>= 80% of >= 20 spellings NULLIFIED): stage 3.
- Held-out non-wipe rate and T1 recall / precision: stage 3.
- L3 and L5 plants were not run through this lane.
- Whether the 3 secondary candidates would be labelled wipes by the L1a
  labellers: they were not in the label packet; the reading above is this
  agent's.
- Run-to-run variance of the class of a statement: one run; the `--check`
  sample is the only repeat (10 units).

## Limitations

- F's aliasing stops at local pointer variables. An address passed to a call
  that stores it, or stored in a struct, is not followed; a later read through
  it is not seen (F3 then errs toward passing).
- A call that never returns (`exit`, `abort`) is not recognised (that would need
  its name or an attribute this walk does not read); code after it is treated as
  reachable, which errs toward failing F3.
- F is computed on clang-18's AST and applied to the gcc-13 cells too; the
  source offsets are the same, the AST is clang's.
- Object granularity: a read of any byte of an object is a read of the object
  (`hex[2] = '\0'` followed by reads of `hex[0]` fails F3).
- Knocking out an initialisation can leave an uninitialised read; an optimiser
  may then fold the undefined value into identical code (one such NULLIFIED in
  the hand sample). Such a statement is NULLIFIED without being dead.
- Statements inside a macro unit are unablatable (12 on dev); a wipe written
  as the body of such a macro can only be knocked out with the whole invocation.

## Post-hoc / deviations

1. **Reproduction set: how "tracked removable WIPE_ELIMINATED spans" was read.**
   Old: the job names `r2-span-rows.json` and `baseline-dev.json`. New: a
   single-span file's span-alone verdict is its tracked build row
   (`r2-build-rows.json`), a multi-span file's is the tracked per-span row, and
   a span counts when that verdict is WIPE_ELIMINATED at -O2 on both vendors.
   Reason: `r2-span-rows.json` covers only the 155 multi-span files; without the
   build rows the 79 single-span spans would be left out. The threshold is
   unchanged. Fixed before the report was run.
2. **Candidate rule and wipe judgement (choices the prereg leaves open).** The
   headline candidate is "NULLIFIED on at least one vendor and F"; a candidate
   is a wipe when its range equals, contains or lies inside a wipe range; the
   authz / configguard files have no wipe set. All four vendor rules and the
   strict (equal range) judgement are reported; they give identical non-wipe
   counts on dev. Fixed before the report was run.
3. **The fence and the baseline's span list.** Reading the spelling table's own
   span list out of `../base/data/baseline-dev.json` needs that list's field
   name, which is a forbidden symbol. That reading was first written in
   `lib/report.mjs` and `run-report.mjs` and the fence test flagged it. It now
   lives only in `baseline/repro-set.mjs` (the prereg exempts "a lane's
   baseline/ directory, which computes the baseline numbers"), which writes the
   neutral `data/repro-set-dev.json` that `run-report.mjs` reads. The detector
   never imports `baseline/`. The reproduction numbers did not change (186 /
   186 before and after).
4. **Injected no-op file pick.** Old: every 120th r2 id in sorted order. New:
   per family the first 2 compilable ids in sha256 order. Reason: the old rule
   landed on six adminop (authz) files. Both picks gave 12 / 12 INVALID; the
   tracked file holds the new pick.
5. **`ko-v1` rows carry `changed`, `reason` and `kind`** beyond the job's
   `{id, stmtId, compiler, level, class, filterF}`; the class is per
   (statement, compiler) and is repeated on its two level rows.
6. **F's statement walk is re-implemented** (the base enumerator does not export
   its nodes) and checked offset by offset against the stmt-v1 record; no file
   failed the check on dev.
7. **F3 reads "later" as structured reachability, not source order**, and
   counts a later call taking the object (any argument position) as a read.
   Source order would fail every error-path wipe followed by a `return`
   (common in this corpus) and pass a store whose loop re-entry reads it. A
   comma expression and a statement-level `if` / loop are handled by the same
   effect rules as a bare call: the job's "is a call whose first argument is
   it" is applied to every call inside the statement.
8. **`--check` samples (statement, compiler) units round-robin over classes**,
   so UNABLATABLE units can be drawn (2 of 10 here); those are checked for
   enumeration and F but compile nothing. 8 units were recompiled.
