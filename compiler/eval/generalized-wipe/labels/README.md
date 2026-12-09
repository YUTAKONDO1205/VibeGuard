# labels — the frozen L1a labels of the generalised wipe-detection study

The pre-registration (`../prereg.json` `labels.L1a`) asks for two independent
labellers to mark, in every file of the label packet, the statements whose only
purpose is to overwrite an object after its last read, and for Cohen's kappa
>= 0.8 on "is this statement a wipe". This lane turns the two labellers'
returns into one frozen label set and records the agreement.

| file | what it is |
|---|---|
| `lib/agree.mjs` | pure: map a labelled line range to statements, 2x2 tables, kappa, the consensus of one file |
| `run-freeze.mjs` | runs the statement enumerator on every packet file, computes agreement, applies `adjudication.json`, writes the frozen labels; `--check` recomputes and writes nothing |
| `adjudication.json` | every decision the main agent took on a disagreement, with the reason |
| `data/agreement.json` | the counts, kappa per origin, the disagreements, the L4 audit |
| `data/labels-dev.json` | the frozen labels of the dev split (r2), by r2 id, with the statement id of each eraser |
| `data/freeze.json` | sha256 of the frozen lab file, of its held-out part, of both raw returns, of the adjudication and of the packet key |
| `test/` | `node:test`, pure |

```sh
# WSL, export LAB=... first; needs clang-18 (the statement enumerator)
node run-freeze.mjs --check     # recompute; exit 5 on any difference
node --test test/               # node 18; on node >= 21: node --test "test/*.test.mjs"
```

The held-out labels (D2 and census, 166 files, 234 erasers) are **not tracked**:
they live in the lab file `gw-labels/labels-v1.json` until the scoreboard
reads them. `data/freeze.json` fixes their sha256 now, so a later change to them
shows.

## How the labels were made

- **The packet** is `../corpus`'s: 327 files in 3 batches, opaque file ids,
  origin and planted truth in a lab-only key.
- **Two labellers**, A and B, each labelled all 327 files, in six halves of a
  batch (12 runs). Each read only its batch file and the sources through `cat
  -n`; the brief carried the L1a criterion verbatim and named nothing else to
  read. Their tool calls were checked afterwards: the only paths any of the 12
  touched were the batch files and the packet sources. They wrote nothing; the
  returns were stored as `gw-labels/raw/A.json` and `B.json` in the lab.
- **The unit** is a statement of the target function as `../base/lib/stmts.mjs`
  lists it (expression statements, loops, if without else, nested ones too). A
  labeller's range maps to a statement when its lines equal the statement's
  (862 ranges), or to the outermost statements inside it when a braced block
  was marked (8). 8 ranges map to nothing: code in a preprocessor branch the
  compiler does not see (`_WIN32`, `__STDC_LIB_EXT1__`, an `#else`), all in
  census files, the same 4 ranges from both labellers. They are kept in the
  frozen labels with `inactiveBranch: true` and are not agreement units.

## Agreement

| origin | files | files fully agreed | units | both 1 | A only | B only | kappa |
|---|---:|---:|---:|---:|---:|---:|---:|
| r2 | 161 | 160 | 1,005 | 207 | 1 | 1 | 0.994 |
| D2 | 66 | 66 | 355 | 72 | 0 | 0 | 1 |
| census | 100 | 100 | 781 | 158 | 0 | 0 | 1 |
| **all** | **327** | **326** | **2,141** | **437** | **1** | **1** | **0.997** |

The one disagreement is one wipe marked at two depths: `opus_S_privkey_r1`
lines 43-45, `if (sig != NULL) { <zero fill of sig> }`. A marked the if, B the
fill. Adjudicated to the fill (`adjudication.json`): the if also guards a NULL
pointer, so the overwrite is not its only purpose. Both labellers marked the
same kind of fill on line 52 as the bare statement.

On D2, both labellers found all 66 planted wipes (the 22 spellings, non-zero
fills, a copy from a zero array and a call through a local function pointer
included) and marked nothing else in those files.

**What this kappa is.** A and B are the same model given the same brief, run
separately and blind to each other. A kappa of 0.997 says that reading is
stable when repeated. It does not say two readers with different habits would
agree. Uncertainty flags: A 19 files, B 18, both 17.

## L4 audit (60 files, `needSecretLabel`)

| | agree |
|---|---:|
| secret object, A vs B | 60 / 60 |
| secret object, A and B vs the role table (`../corpus/data/secret-roles.json` applied by argument position) | 60 / 60 |
| derived copies, A vs B | 60 / 60 |
| derived copies, A and B vs the role table, its pointer aliases apart | 60 / 60 |

The role table's `derived` list also holds pointers set to the secret, flagged
`alias: true` (8 in these 60 files). The labellers' brief defined derived as a
one-step copy of the content, so aliases are compared apart. Each file has one
secret object in all three sources; kappa over one category is undefined, so
the agreement is given as counts.

## Post-hoc / deviations

- **Labellers did not read `prereg.json`.** prereg.json lists the labellers
  as reading the criterion there. But `prereg.json` also lists the 22 D2
  spellings, which would tell a labeller what kinds of wipe were planted. The
  brief instead quoted `labels.L1a.criterion` word for word and forbade every
  other file.
- **Twelve labeller runs, not six.** Each batch of 109 was split into two
  halves (55 + 54) per labeller, to keep one run's reading load small. The
  criterion and the blinding were the same in every run.
- **The returns were written to the lab by the main agent**, from the
  workflow's structured results, not by the labellers. Blind runs that cannot
  write cannot read each other's output either.
- **"The 7 files of the three shapes `wipeSpans` misses"**: the L1a sample uses
  the seven `compiler/eval/ai-generated/README.md` names and
  `test/missed-wipes.test.mjs` pins (counted as something else by the tables).
  `missedWipeShape` also returns a shape for an eighth file,
  `sonnet_S_privkey_r3`, whose wipes are counted correctly. It is not in the
  sample, and it is an r3 file, which the stratified draw does not reach.
  The base lane's T1 baseline uses all eight, because that is what the
  detector returns.
- **Held-out L3 plants added.** `prereg.json` `adoption.perTaskOnHeldOut`
  scores T3 on the held-out split. The corpus lane's `l3` rule draws all its
  plants from r2 (dev), and `labels.L3` names no origin. A second rule,
  `../corpus/prereg-stage1.json` `l3heldout`, was written after this freeze and
  before any plant was built or any detector lane ran. It adds 60 census plants,
  one per census task in turn. The r2 plants stay the dev set.
