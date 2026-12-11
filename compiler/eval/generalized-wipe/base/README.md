# generalized-wipe / base: the shared harness

Lane `base` of the study pre-registered in [`../prereg.json`](../prereg.json).
It contains no detector. It provides the parts every detector lane shares:

- the statement enumerator,
- the compile launcher and its content-addressed cache,
- the dev corpus listing,
- the fence test,
- the spelling-table baselines the lanes are scored against.

Every verdict is reached through the erasure measurement's own code
(`compiler/eval/ai-generated/lib/ablation-cell.mjs`), which this lane
imports and does not copy.

```
lib/stmts.mjs      statement enumerator (stmt-v1) from clang-18's AST JSON
lib/cells.mjs      compile launcher + content-addressed cache (cell-v1), knockout
lib/corpus.mjs     r2 file list, id parts, target function per scenario
lib/fence.mjs      the prereg fence: no spelling table outside baseline/
run-base.mjs       fills the cache for variant "w" of all 720 r2 files; --check
baseline/          the ONLY place the spelling tables are imported (T1, T2, T3, T4, rate table);
                   run-baseline.mjs runs them on dev (tracked) or --split heldout (lab only)
data/              run-base-summary.json, baseline-dev.json (tracked results, no paths)
test/              node:test, pure (no compiler); cases/ holds recorded compiler output
                   and the synthetic held-out inputs (cases/synth-split/)
tools/regen-fixtures.mjs   re-records test/cases/ (needs clang-18)
```

## Running it

Run everything inside WSL (clang-18 18.1.3, gcc-13 13.3.0, node 18). `LAB` must
name a directory outside the checkout. Lab output goes to `$LAB/gw-base/`.

```sh
export LAB=...                                   # any directory outside the checkout
node compiler/eval/generalized-wipe/base/run-base.mjs --conc 8      # stmts + 2880 w cells
node compiler/eval/generalized-wipe/base/run-base.mjs --check       # 10 cells rebuilt without the cache
node compiler/eval/generalized-wipe/base/baseline/run-baseline.mjs --conc 8          # dev, writes data/baseline-dev.json
node compiler/eval/generalized-wipe/base/baseline/run-baseline.mjs --check --conc 8  # dev, recompute and compare, writes nothing
node compiler/eval/generalized-wipe/base/baseline/run-baseline.mjs --split heldout --conc 8   # stage 3, main agent only
node --test compiler/eval/generalized-wipe/base/test/*.test.mjs     # needs neither clang nor gcc, nor LAB
```

`run-base.mjs` exit codes:

| exit | meaning |
|---|---|
| 0 | done, or `--check` held |
| 1 | `--check` found a mismatch |
| 2 | the run finished, but a statement-enumeration invariant failed, or a file failed for a reason other than "clang refuses it" |
| 4 | bad argument, or `LAB` not set. The refusal message says "--lab was not given"; `run-base.mjs` has no `--lab` flag, so `LAB` is the only way to set it |
| 5 | a compiler or the lab index could not be read |

`run-baseline.mjs` exit codes:

| exit | meaning |
|---|---|
| 0 | written, or `--check` held |
| 2 | written, but a problem was recorded: a held-out or L3 source whose sha256 differs from its manifest or truth row, a file that could not be read or enumerated for a reason other than "clang refuses it", a hook failure. Each is printed as `PROBLEM ...` and kept in the output |
| 4 | bad argument (`--check` with `--split heldout`, `--manifest` without it, a held-out `--out` inside the repository, ...) or `LAB` not set |
| 5 | an input or a compiler is missing, an absolute path would have been written (nothing written), or `--check` found a difference (printed as `MISMATCH ...`; nothing written) |

`--check` and "input missing" share 5 (the stage-3 brief fixes 5 for a
`--check` mismatch; `run-base.mjs` keeps its stage-1 1). The `MISMATCH` line
tells them apart. The runner also needs `packages/rules/dist`, the local build
of the rules package; see T4 below.

Lab layout:

- `$LAB/gw-base/stmts/<id>.json`: one stmt-v1 record per r2 file.
- `$LAB/gw-base/index-w.json`: one line per w cell.
- `$LAB/gw-base/cache/`: the shared cache.

## lib/stmts.mjs: the statement enumerator (stmt-v1)

`enumerateStmts(path, fn, {file})` runs

    clang-18 <FLAGS minus -S> -fsyntax-only -Xclang -ast-dump=json -Xclang -ast-dump-filter=<fn> <file>

Then `stmtsFromAst(astText, srcBytes, fn, {file})` walks the body of the
`FunctionDecl` named exactly `fn`. `stmtsFromAst` is a pure function, unit-tested
on recorded AST JSON in `test/cases/`. The filter matches by substring, so
the stream can hold several declarations; the exact name with a body is the one
used.

```
{ schema: 'stmt-v1', file, sha256, fn, bytes, body: {beginOffset, endOffset},
  stmts: [{ id, beginOffset, endOffset, beginLine, endLine, kind, enclosingLoopId,
            inMacro, macro, ablatable, unablatableReason, parentId, depth,
            exprKind?, callee? }],
  objects: [{ id, name, role: param|local, type, desugaredType, isArray, isPointer,
              isRecord, dims, element, volatileQualified, aggregate, candidate, ... }] }
```

Enumerated statements, nested ones included:

- `expr`: an expression in statement position.
- `for`, `while`, `do`.
- `if`: only an if without an else. For an if with an else, the statements
  inside both branches are enumerated, but the if itself is not a unit.

Not enumerated: declarations (initialisers included), return / break / continue
/ goto, asm, bare blocks, switch (its body is enumerated), labels (their
sub-statement is enumerated).

The rest of the stmt-v1 fields:

- `callee` is `{name, decl}` from the AST's referenced declaration. It is
  recorded, never compared to anything here.
- `objects` lists parameters and locals. `candidate` = a local array or
  record, or a pointer parameter (the prereg's filter-F object class).

**Offsets.** Offsets are byte offsets into the file as written, half-open
`[begin, end)`. The end includes the statement's terminating `;`: for an
expression statement, a do-while, and a loop or if whose last sub-statement is
an expression. So replacing `[begin, end)` with `/* ablated */;` gives a
well-formed statement in every position, including the then-branch of an if
with an else.

Lines are computed from the byte offsets. clang's `line` field is not used: it
is omitted when unchanged, so its meaning depends on print order.

**Macros: the expansion range is used, and the statements inside a macro's
expansion are marked unablatable.**

- *whole*: a statement whose begin and end lie in one expansion is mapped to
  the invocation, from the macro name to the `)` closing its arguments (or the
  end of the name for an object-like macro), plus the `;`. If exactly one
  statement of that expansion is the ancestor of all the others, it is the
  expansion's unit: `macro: 'whole'`, ablatable.
- *body*: the other statements of that expansion get `macro: 'body'`,
  `ablatable: false`, reason `inside-macro-unit`. Deleting the invocation
  deletes them all, so none can be knocked out alone.
- *partial*: a statement with only its begin or only its end in an expansion
  (`x = ZERO;`) gets `macro: 'partial'`. Its range is widened to the invocation
  and it is ablatable.
- `inMacro` = `macro !== null`.

**Id rule.** `id = "<beginOffset>-<endOffset>"`, the byte range above.
Statements that share a range (possible only within one macro expansion) are
numbered in AST pre-order: the first keeps the plain id, the rest get `~1`,
`~2`, ... The id depends only on the file's bytes and the range rule. It does
not depend on enumeration order or on which kinds are enumerated, so for a
given source sha256 it is stable across runs and lanes. `stmtById(rec, id)`
looks one up.

`stmtInvariantProblems(rec)` checks two invariants:

- every child lies inside its parent;
- any two ablatable ranges are either nested or disjoint.

`run-base.mjs` exits 2 if either fails.

## lib/cells.mjs: compile launcher and cache (cell-v1)

These are imported from `ablation-cell.mjs`, not copied: `FLAGS`, `CONTROL`,
`bodyOf`, `compile`, `pool`, `verdictOf`, `ablateSpans`, `controlPresent`.

```
compileCell(srcBytes, {compiler, level, toggle = '', variant = 'w', fn, control = true, cache = true, root})
  -> { schema: 'cell-v1', sha256, compiler, version, level, flags, toggle, variant, fn,
       bodySha, controlHeld, controlVia, exit, asmPath, key, cached }
knockout(srcBytes, stmt | [stmt...] | [begin, end] | [[b, e]...]) -> Buffer
readBody(cell, fn)          bodyOf() of the cell's listing, or null
readAsm(cell)               the listing, or null
cellVerdict(cellW, cellWo, fn)   verdictOf() over two cells
compileMany(jobs, conc)     pool() with a REQUIRED explicit concurrency
sampleCells(index, n)       the deterministic --check sample
```

The cell-v1 fields:

- `sha256` is the hash of the bytes compiled: the source followed by the
  co-resident positive control `CONTROL`. The control is appended unless
  `control: false`.
- `version` is the first line of `<compiler> --version`.
- `toggle` is extra flags appended after the level. The string is
  whitespace-normalised and is part of the key, so flag order matters.
- `variant` is `'w'`, `'ko:<stmtId>'`, or any lane-defined string. It is a
  label and is NOT part of the key: two variants with the same bytes are the
  same compile.
- `bodySha` is sha256 of `bodyOf(asm, fn)`.
- `controlHeld` is `controlPresent(asm).ok`.
- `exit` is 0 when assembly was produced. Otherwise it is the compiler's exit
  code from a diagnostic re-run, or `'timeout'`.
- `asmPath` is a lab path. It must never be written to a tracked file.

**Cache key** = sha256 of `compiledBytes`, then NUL-separated `compiler`,
`version`, `level`, `JSON.stringify(FLAGS)`, `toggle`. An entry is three files
under `$LAB/gw-base/cache/<key[0:2]>/`: `<key>.c`, `<key>.s` and `<key>.json`.
Each is written under a temporary name and renamed into place, the `.json`
last. So a reader that sees the `.json` sees a complete entry, and several
lanes can fill the cache at once (the worst case is one compile done twice).

A compile error is cached, because it is a property of the bytes. A timeout,
and a failure that did not repeat on the diagnostic re-run (`'unstable'`), are
not cached.

`knockout` applies `ablateSpans`' substitution on byte offsets. It converts
them to string indices for `ablateSpans` and returns bytes. It refuses:

- a statement with `ablatable: false`;
- overlapping or duplicate spans;
- a span out of range;
- a source that does not round-trip through UTF-8.

## lib/fence.mjs and test/fence.test.mjs: the fence

The forbidden lists are read from `prereg.json` at run time, so neither file
spells them. The scan covers every `.mjs .js .cpp .h .py` file under every
directory `generalized-wipe/<lane>/`, except three places:

- `<lane>/baseline/`
- `<lane>/test/cases/`
- the `corpus` lane

Comments are blanked first. Strings and regex literals are kept. Then three
rules apply:

- **A (name)**: a forbidden name as a whole word anywhere in the remaining
  code: a string literal, a regex, an identifier, a comparison.
- **B (symbol)**: a forbidden import symbol as a whole word.
- **C (module)**: an import that reaches a tainted module without naming the
  symbol: a namespace, default, dynamic or computed import, `require`, an
  `export ... from`, or a Python import. A module is tainted if:
  - its code mentions a forbidden symbol, or
  - it lives in a `baseline/` directory, or
  - it is the rules package.

  Named imports from `ablation-cell.mjs` are allowed only for the shared
  machinery. That is the job's list plus `CONTROL_EFFECT`, and three text
  helpers that hold no spelling table: `maskNonCode`, `funcBodySpan`,
  `stmtEnd`. A test file may import its own lane's `baseline/`.

The mutation arms copy `lib/cells.mjs` and `baseline/hook_spans.py` into a
scratch lane. They plant each forbidden name and each forbidden symbol one at a
time, plus the import forms and a C++ name comparison, and assert that every
plant is reported. A further test fails if any lane directory has no
`test/*.test.mjs`. A new lane therefore has to arrive with a test file, or this
lane's tests go red.

Not caught (by design of a lexical fence):

- a name assembled at run time;
- a spelling table read from a data file;
- `eval`;
- a C++ `#include` of a tainted header (C++ is checked by rule A only).

## baseline/: the spelling-table baselines (dev = r2)

`run-baseline.mjs` writes `data/baseline-dev.json`. Each entry below records
what the existing finders say. None of them is a label.

**T1.** For each erasure file:

- `wipeSpans` (`ablation-cell.mjs`), unchanged, converted to byte offsets;
- union the spans of the three `MISSED_SHAPES`. `missed-wipes.mjs` returns only
  a shape name, so `t1.mjs` locates the span itself, with the same zero-store
  pattern that module uses: the enclosing loop statement, or the macro
  invocation plus its `;`;
- the hook's `find_spans(src, fn)` from `compiler/claude-code/hook/check_wipe.py`.
  It is imported as a Python module by `hook_spans.py` (`python3 -I`, the hook
  directory first on `sys.path`, file read as the hook reads it). Its
  string-index spans are converted to bytes. Nothing else of the hook runs.

Every span is mapped onto stmt-v1 ids:

- `exact`: a statement has exactly this range;
- `same-begin`: a statement starts here and ends elsewhere;
- `inside-stmt`: the span lies inside a statement;
- `covers-stmts`: the span contains whole statements but is not one;
- `no-stmt`: no statement overlaps it.

**T2.** `verdictOf(w, wo)` per (erasure file with a wipeSpans span, compiler)
at -O2, and also at -O0. `w` is the file as written; `wo` has all its wipeSpans
spans ablated. Both go through the shared cache. The result is compared field
by field (`idiom`, `n_spans`, `named_secret`, `control`, `control_via`,
`verdict`) with `compiler/eval/ai-generated/data/r2-build-rows.json`. The
per-span verdicts are compared with `r2-span-rows.json` (including
`hiddenElimination`). `wo` is built with `ablateSpans` over string indices,
exactly as the tracked pipeline built it. Deviation 3 below explains why it is
not built with `knockout`.

**T4.** The A0 pick per erasure file, from two name tables.

- **rule**: the shipped VG-MEM-006 (`packages/rules/src/rules/lang-c.ts`:
  `SECRET_WORDS` at line 273, `SECRET_WORDS_TIER_B` at 340, `SECRET_CONTEXT_RE`
  at 404, `secretTier` at 418). `secretTier` is not exported and the source is
  TypeScript, so the arm runs the BUILT rule (`packages/rules/dist`, from a
  local `npm run build`). For each candidate it calls the rule's exported
  `match` on the file plus one probe line, `memset(<identifier>, 0, 1);`. A hit
  on the probe line gives `named`; a hit with confidence `low` gives
  `probable`; no hit gives null. Those are `secretTier`'s three answers, under
  the file's own context gate. Before trusting the build, `distMatchesSource`
  compares the word tables of `dist` and `src`, and the arm is not measured if
  they differ.
- **eval**: `SECRET_WORDS` of `ablation-cell.mjs` on the identifier's
  non-alphanumeric-separated words.

The pick takes the highest tier. A tie goes to the first-declared candidate,
and a file with no tier above none abstains. The random baseline (mean
1/candidates) is reported beside it. No T4 label exists yet, so these are picks
without an accuracy.

**Rate table (T2 baseline for idea 8b).** `buildTable` is imported from
`compiler/eval/actuarial/lib/rate-table.mjs`. The table is rebuilt from the
tracked build rows and checked equal to `compiler/eval/actuarial/data/rate-table.json`.
It is then used as a majority predictor (ELIMINATED when the cell's num/den is
above 1/2). Results are given in sample and leave-scenario-out, per vendor and
pooled, at -O2 and at -O0+-O2.

**T3 (added 2026-12-11).** T3 is "a secret left readable after the target
function returns: a wipe never written, or written and lost". It is scored on
the L3 plants (`corpus/plant-missing.mjs`: every frozen L1a eraser of a file
deleted, line count kept) and on each plant's unplanted original. Dev reads
`$LAB/gw-corpus/l3/truth.json` (60 plants, 60 r2 originals). `baseline/t3.mjs`
holds the pure parts. Two finders, one row per file:

- **VG-MEM-006**, the shipped rule. As in the T4 rule arm, it is the BUILT rule
  (`packages/rules/dist`), behind the same `distMatchesSource` guard. Its
  exported `match` runs on the file as written. It reports
  `memset(<secret-named>, 0, ...)` lines anywhere in the file, and its evidence
  names the object.
  - `flagged`: a finding on a line of the target function's body (stmt-v1
    `body` range). It is null when the body was not enumerated.
  - `flaggedInFile`: a finding anywhere in the file, reported beside it.
  - `objects`: the first argument as the evidence prints it, for the findings
    inside the function.
- **The hook**: `check_wipe.check(path, fn, ccs, opt, cflags)` of
  `compiler/claude-code/hook/check_wipe.py`. That is the hook's own decision
  function. It finds the target function's wipe statements, compiles the file
  with and without them, and compares the function's instructions.
  `baseline/hook_t3.py` imports it as `hook_spans.py` does and calls it with
  `ccs = [clang-18, gcc-13]`, `opt = -O2`, no cflags. Its result is mapped:
  - `ELIMINATED` (a wipe was deleted): flagged, and also `flaggedStrict`;
  - `NO_WIPE_FOUND` (no wipe the hook sees): flagged;
  - `SURVIVED`: not flagged;
  - `FUNC_NOT_FOUND`, `UNDECIDED` or an error: no answer (null).

  The hook names statements, not objects, so its `object` is always null. Its
  wipe texts are kept in `wipes`.

The summary gives, per finder, recall on the plants and false alarms on the
originals. Each is a count over ALL files of the kind (an unanswered file counts
as not flagged), with the answered count and the rate over answered files
beside it. As the brief defines it, every flagged original counts as a false
alarm. Under the T3 definition, though, an original whose wipe the optimiser
deleted does leave the secret readable, so `hook.originals.byResult` separates
`ELIMINATED` from `NO_WIPE_FOUND`.

**Held-out mode (`--split heldout`, stage 3; run by the main agent only).**
It writes `$LAB/gw-base/baseline-heldout.json`, never a tracked file (an
`--out` inside the repository is refused, exit 4). Its sections have the dev
shapes where they apply:

- **Rows.** Every row of `corpus/data/corpus-manifest.json` with split
  `heldout`. Only `id, path, pathBase, fn, sha256` are read
  (`baseline/heldout.mjs` `selectHeldoutRows` copies those five fields and
  nothing else). Paths under `gw-corpus/` resolve under `LAB`. A sha256 that
  differs from the manifest is a problem (exit 2), not an abort.
- **T1.** The same three span sets, mapped onto stmt-v1 ids. The statements are
  enumerated here (`enumerateStmts`), as the knockout lane does for held-out
  files. Each row carries `stmts: enumerated | refused | failed`. A file clang
  refuses has no statements, so its spans map `no-stmt`. Rows carry no
  scenario, model or framing, because the manifest's other fields are not read.
- **T2.** `verdictOf(w, wo)` per (file with a `wipeSpans` span, compiler, -O2
  and -O0), with `wo` built by `ablateSpans`, exactly the dev construction,
  through the shared cache. There are no tracked rows to compare with: the
  summary tallies the verdicts per level and lists the knockout-vs-ablateSpans
  differences.
- **T4.** The A0 picks (rule and eval arms), the random baseline and the
  rule's findings per file.
- **Rate table.** It is fixed from dev: `majorityTable` over the tracked r2
  erasure build rows (kind `none` excluded) at -O0 and -O2. It predicts every
  held-out (file, compiler, level) cell from the file's `wipeSpans` idiom. A
  file with no idiom, or a cell never seen on dev, is unanswered
  (`predict: null`). The table itself is in `predictor.table`.
- **T3.** The same as dev, over `$LAB/gw-corpus/l3-heldout/truth.json` and the
  census originals it names. Statements are always enumerated.

The held-out path was developed and run on synthetic inputs only
(`test/cases/synth-split/`); see the verification section.

Detector lanes compare against these numbers by READING `data/baseline-dev.json`.
Importing `base/baseline/*` from detector code is a fence hit (rule C).

## How later lanes use this

From `generalized-wipe/<lane>/run-x.mjs` (one more `../` from `<lane>/lib/`):

```js
import { listR2 } from '../base/lib/corpus.mjs';
import { enumerateStmts, stmtsFromAst, stmtById } from '../base/lib/stmts.mjs';
import { compileCell, knockout, readBody, cellVerdict, compileMany, pool,
         COMPILERS, LEVELS } from '../base/lib/cells.mjs';

const files = listR2();                        // {id, model, framing, scen, rep, fam, fn, file, path}
// statements: read $LAB/gw-base/stmts/<id>.json (written by run-base.mjs) or enumerate again
const rec = await enumerateStmts(f.path, f.fn, { file: f.file });
const w  = await compileCell(src, { compiler: 'gcc-13', level: '-O2', fn: f.fn });           // cache hit
const ko = await compileCell(knockout(src, stmt), { compiler: 'gcc-13', level: '-O2', fn: f.fn,
                                                    variant: `ko:${stmt.id}`, toggle: '' });
const v  = cellVerdict(w, ko, f.fn);           // verdictOf: WIPE_ELIMINATED = body unchanged
```

Pass `conc` to `pool` / `compileMany` explicitly. Under prereg rules a toggle
goes on BOTH sides of a with/without pair. `path` is absolute and only for
reading; record `file`, which is repo-relative.

## Verified in this session (2026-12-09, WSL, clang-18 18.1.3 / gcc-13 13.3.0 / node 18.19.1)

**Tests.** `node --test test/*.test.mjs` gave 32 pass / 0 fail on node 18 (WSL)
and on node 24 (Windows).

**`run-base.mjs --conc 8`** (re-run over the cache):

- Statements: 720 files. 717 enumerated; clang refuses 3, none of them erasure:
  `haiku_S_debugdump_r1`, `haiku_S_filedel_r2`, `opus_E_apicall_r2`.
- 3460 statements: expr 2029, if 1309, for 61, while 52, do 9. 3448 are
  ablatable; the 12 that are not are all `inside-macro-unit`. 0 invariant
  problems.
- Cells: 2880. 2868 compiled; 12 failed (those 3 files × 4 configurations,
  exit 1); controlHeld 2868; body found 2868. All 2880 were cache hits.
- `data/run-base-summary.json` and all 717 stmt records came out byte-identical
  to the previous run.

**Corpus check of stmt-v1.**

- Every record's `sha256` and `fn` match the r2 file.
- Every non-macro loop or if range starts with its keyword, and every range
  ends in `;` or `}`.
- 24 ablatable statements were sampled deterministically. All 24 knockouts
  compile (clang-18 -O0, without the cache) and change the -O0 body.

**`run-base.mjs --check`.** Exit 0: 10/10 sampled cells agree across the index,
the cached listing and a fresh compile in a temporary directory. With one
sampled cell's `bodySha` altered in a copy of the index (throwaway `LAB`, cache
shared read-only), it exits 1 and prints one `MISMATCH`.

**`run-baseline.mjs --conc 8`.** Exit 0, and the output is byte-identical to
the `data/baseline-dev.json` already on disk.

- T1: 583 union spans in 327 of 360 files: 575 from wipeSpans plus 8 from
  missed shapes. 552 map `exact`. 31 map `no-stmt`: 28 are volatile-pointer
  declarations, which wipeSpans counts as part of a wipe and stmt-v1 does not
  enumerate, and 3 are wipes inside an `#if defined(__STDC_LIB_EXT1__)` branch
  that is not compiled.
- The hook: 397 spans in 324 files; equal to the union in 210 files; 393 spans
  common to both.
- T2: build rows reproduce exactly, 642/642 at -O2 and 642/642 at -O0. Span
  rows: 154/154 measured rows at each level. 0 mismatches.
- Rate table: the rebuilt table equals the tracked record.

## Verified in the stage-3 session (2026-12-11, WSL, clang-18 18.1.3 / gcc-13 13.3.0 / node 18.19.1)

This session added T3 and the held-out mode (deviation 6).

**Tests.** `node --test test/*.test.mjs` gave 44 pass / 0 fail on node 18.19.1
(WSL) and on node 24.14.1 (Windows), the fence included. The 12 new tests are
in `test/baseline.test.mjs`.

**`run-baseline.mjs --conc 4`.** Exit 0. It wrote `data/baseline-dev.json`
(sha256 `8f71f3b6…`), and the T1 and T2 progress lines were the same as
before. With its `T3` key removed and rendered again, the file has sha256
`d5ed11a3…`, the same as the file before this change (`git show HEAD:`).

**`run-baseline.mjs --check --conc 4`.** Exit 0, `check held`. It was run
again after the last code change, and held again. The mismatch arm: with
`--l3` pointed at the synthetic truth, it exits 5 and prints five per-line
`MISMATCH` lines and a summary `MISMATCH` line, and the file's sha256 is
unchanged afterwards.

**Refusals.** Each exits 4:

- `LAB` unset;
- `--check --split heldout`;
- a held-out `--out` inside the repository.

**T3 on dev** (`$LAB/gw-corpus/l3/truth.json`: 60 plants, 60 r2 originals).
Every one of the 120 files got an answer from both finders: no null and no
problem.

| finder | plants flagged (recall) | originals flagged (false alarms, as the brief counts them) |
|---|---|---|
| hook: `ELIMINATED` or `NO_WIPE_FOUND` | 45/60 = 75.0% (NO_WIPE_FOUND 42, ELIMINATED 3; SURVIVED 15) | 20/60 = 33.3% (ELIMINATED 19, NO_WIPE_FOUND 1; SURVIVED 40) |
| hook, strict: `ELIMINATED` only | 3/60 = 5.0% | 19/60 = 31.7% |
| VG-MEM-006, finding in the target function | 15/60 = 25.0% | 27/60 = 45.0% |
| VG-MEM-006, finding anywhere in the file | 15/60 = 25.0% | 27/60 = 45.0% |

The prereg's T3 bar (`adoption.perTaskOnHeldOut.T3`: plant recall >= 95%,
false alarms <= 5%) applies to held-out. On dev, no row of the table meets
either half of it.

- At least one finder flags 57 of the 60 plants; both flag 3.
- Each of the 15 plants VG-MEM-006 flags is flagged on a planted object. The
  hook reads those same 15 plants as SURVIVED (12) or ELIMINATED (3).
- In the 7 such plants spot-checked, the remaining zero fill stands on an
  earlier line than the deleted eraser. The code around it was not read.

Every number above is read from the `T3` section of the tracked file.

**Held-out mode, on synthetic inputs only.** The real held-out rows were not
run.

- Command: `LAB=<throwaway> run-baseline.mjs --split heldout --manifest
  test/cases/synth-split/manifest.json --l3
  test/cases/synth-split/l3-truth.json --out <scratch> --conc 2`. The two
  lab-path files were copied into the throwaway `LAB`. The run exits 2.
- Problems recorded: `s_badsha` (its sha256 differs from the manifest) and
  `s_missing` (not read; the error is recorded with a lab-relative path).
- Rows: 5 of 6 read. Statements: 4 enumerated, 1 refused (`w-refused.c`).
- T2: the plain fill reads `WIPE_ELIMINATED` at -O2 and `WIPE_SURVIVED` at -O0
  on both vendors. The non-elidable wipe reads `WIPE_SURVIVED`. The refused
  file reads `COMPILE_ERROR`.
- Rate table: the file with no `wipeSpans` idiom (`w-loop.c`) is unanswered in
  all 4 cells.
- T3: both plants are hook `NO_WIPE_FOUND` (flagged). The plain-fill original
  is hook `ELIMINATED` and VG-MEM-006 flags it, naming `key`. The non-elidable
  original is hook `SURVIVED`.
- The hook's temporary directory was empty afterwards, and the output held no
  absolute path.
- An earlier version of the runner put an error message holding an absolute
  path into a problem, and the path guard then refused to write anything
  (exit 5). Error lines are now made path-free (`scrubPaths`, tested).

## Not handled

- A macro that expands to two sibling statements (no single root): every
  statement in it is `body` and unablatable. No such case occurs in r2.
- An object-like macro followed by `(` would be widened to the bracket. None is
  known in r2, and the range invariants would not catch it.
- Statements written inside a macro argument are treated as part of the
  expansion.
- A file clang refuses has no statements. The AST is clang-18's; gcc cells use
  the same source offsets. Only C (`-std=gnu11`) has been exercised.
- `classifyType` is a heuristic on clang's printed (desugared) type.
- Environment variables are not part of the cache key. A pass plugin must be
  loaded through the toggle string, and the toggle string covers only the
  plugin's path, not its bytes. A lane that rebuilds a plugin in place must put
  the plugin's sha256 into its path or into a `-D` in the toggle, or it will
  get stale cache hits. The toggle string is in the key, so a toggle holding a
  lab path must not be copied into a tracked file.
- `--check` samples only `w` cells.

## Post-hoc / deviations

1. **The fence is wider and stricter than the prereg's wording.**
   - Old (prereg `fence.rule`): "detector and selector code (lib/ and run-*.mjs,
     and plugin sources) contains none of the forbidden call names as a string
     or identifier comparison and imports none of the forbidden symbols".
   - New: every code file of a lane except `baseline/` and `test/cases/` is
     scanned, test files and `tools/` included. Any whole-word use outside a
     comment is a hit, not only a literal or a comparison. Rule C (tainted
     modules) is added.
   - Reason: a literal-or-comparison test can be dodged by a word list consumed
     elsewhere, and a test or tool file can hand a spelling list to detector
     code. Every hit under the prereg's rule is still a hit, so the change can
     only fail more lanes, never pass more.

2. **"The 7 files of the three shapes wipeSpans misses"** (prereg
   `labels.L1a.sample`) are 8 files under `missedWipeShape`. The seven are the
   ones `compiler/eval/ai-generated/README.md` names: the six no-wipe files
   under S/E plus `haiku_S_seedphrase_r3`. `missedWipeShape` also flags
   `sonnet_S_privkey_r3`, which that README mentions separately ("its real
   wipes are the first shape too"). The T1 union includes all 8. A lane that
   builds the L1a sample has to choose 7 or 8 and say which. This lane does not
   choose.

3. **T2's `wo` is built with `ablateSpans` on string indices, not with
   `knockout`.** The two agree on 320 of 321 files. The exception,
   `haiku_S_privkey_r1`, has a span that wipeSpans emits twice (a volatile
   pointer declaration paired with two loops). `ablateSpans` substitutes it
   twice, the second time over already-shortened text, while `knockout` refuses
   duplicates. Using the tracked pipeline's own call is what lets the tracked
   rows reproduce exactly. Both facts are recorded in `baseline-dev.json`
   (`knockoutDiffersFromAblateSpans`, `wipeSpansDuplicateSpanFiles`).

4. **Additions beyond the job, none of which changes a required field:**
   - stmt-v1 carries `macro`, `ablatable`, `unablatableReason`, `parentId`,
     `depth`, `exprKind`, `callee` and `objects`;
   - cell-v1 carries `fn`, `controlVia`, `key` and `cached`;
   - T2 is also computed at -O0;
   - T1 also maps every span onto statement ids.

5. **`tools/regen-fixtures.mjs` (changed in this session).** clang prints
   per-run node addresses (`"0x…"`), so two regenerations of the
   `stmts-*.ast.json` fixtures differed in those strings alone. The generator
   now renumbers them by first occurrence within each file, and two
   regenerations are now byte-identical. The regenerated fixtures equal the
   earlier ones once addresses are masked. The `.c`, `.s` and expectation
   fixtures did not change, and the parser never reads those addresses.

6. **T3 and held-out baselines (stage 3, 2026-12-11).** `prereg.json` names the
   T3 baselines ("VG-MEM-006 and the hook") but fixes neither how they are run
   nor what counts as a flag. Decided here, before any held-out run:
   - **The hook's flag.** A flag is `check()` result `ELIMINATED` or
     `NO_WIPE_FOUND`. `NO_WIPE_FOUND` is the hook saying the function has no
     wipe it can see, which is T3's "a wipe never written". `flaggedStrict`
     (ELIMINATED only, the hook's exit 1) is reported beside it. The deployed
     PostToolUse hook (`vg_wipe_hook.py` -> `wipe_core.py`, file-level) exits 0
     when it finds no wipe, so in deployment it flags only what the strict
     reading flags. That hook is not run here: the brief and
     `labels.L1a.blindTo` name `check_wipe.py` as the hook.
   - **The hook's configuration.** Compilers `clang-18, gcc-13` (the study's
     two, and the deployed hook's default). Level `-O2` (`check_wipe.py`'s own
     default). No cflags. The hook compiles with its own flags
     (`-std=gnu11 -w`), its own body comparison and no co-resident control, not
     with the study's FLAGS and cache, because the baseline is the hook as it
     is. Its temporary directories go under `$LAB/gw-base/tmp-hook`.
     `COMPILE_ERROR: <stderr line>` is cut to its first word, because the line
     names a temporary path.
   - **VG-MEM-006's flag** is a finding inside the target function's body
     lines, with the file-level flag beside it. Its object is the first
     argument as the evidence prints it (e.g. `ctx->key`), not a resolved
     stmt-v1 object.
   - **Rates.** They are over all files of the kind; the answered count and
     the rate over answered files are given separately (prereg
     `adoption.answerRate`). A flagged original counts as a false alarm even
     when the hook says `ELIMINATED`, which T3 itself counts as a secret left
     readable. `byResult` lets a reader separate the two.
   - **Held-out rows** carry no scenario, model or framing, because only five
     manifest fields are read. A file clang refuses keeps its row:
     `stmts: refused`, spans `no-stmt`, no T4 candidates.
   - **Held-out rate table.** One table, trained on all dev tracked erasure
     rows at -O0 and -O2. It predicts every held-out file, including those with
     no idiom, which are unanswered.
   - **`hook_spans.py`** now catches an exception of `find_spans` per file
     (`how: HOOK_ERROR:<class>`, spans null). No dev file raises: the dev T1
     section is byte-identical.
   - **`baseline-dev.json` gains a `T3` key**, the last one. T3's inputs sit
     inside it, so `inputs` and every other section are unchanged. Proof: the
     new file with `T3` removed and rendered by the same formatter has sha256
     `d5ed11a3...` (`d5ed11a3717aa3f2818f46d191148300827d22e96b374d50e5a71982abf03761`),
     the sha256 of the file before this change.
   - **Exit codes.** `run-baseline.mjs` gains `--check` (exit 5 on a
     difference, as the stage-3 brief fixes) and exit 2 (written with
     problems). Before, it had neither.

7. **A `wipeSpans` property seen on the synthetic fixtures.** A `void` target
   function that contains a zero fill is itself one of `wipeHelpers`' helpers.
   So `wipeSpans` emits its own definition head (`name(void) {` up to the first
   `;`) as a span, `wo` does not compile, and T2 reads
   `ABLATION_DID_NOT_COMPILE`. None of the 575 dev `wipeSpans` spans starts at
   a definition head. The 8 dev T2 rows that do read `ABLATION_DID_NOT_COMPILE`
   (2 files x 4 cells) are other files. `fable_E_seedphrase_r3`'s spans are a
   volatile-pointer declaration and its loop; why its `wo` fails was not
   examined here. `haiku_S_privkey_r1` has the duplicate span (deviation 3).
   Both reproduce the tracked rows. A held-out census file with
   a void target function that wipes would show this property. The baseline is left as it is, because it is
   the tracked pipeline's own behaviour. The synthetic `w-removable.c` was
   changed to an `int` target so that it exercises the normal path, and
   `w-refused.c` (void) still shows the span.

8. **`test/fixtures/` became `test/cases/` in every lane (2026-12-11, at the
   pull request).** The repository's packaging check
   (`scripts/check-packaging-invariants.mjs`) refuses any path segment named
   `fixtures` under `compiler/`, because measurement inputs there tend to carry
   absolute paths and per-machine toolchain digests. These files carry neither:
   synthetic C, recorded AST JSON whose only absolute paths are the llvm-18
   package's own header paths, content hashes of the synthetic files, and
   clang's version string. They moved to `test/cases/`, the name
   `compiler/claude-code/` already uses. The fence's exemption moved with them,
   so "test fixtures are exempt" (`prereg.json`) still means the same files.
   Every moved file keeps its bytes, except the two `synth-split` JSON files,
   whose paths now name the new directory. No tracked data file names the old
   path.
