# eval/ablation — the design plan section 24, run rather than estimated

Nine configurations, A–I, each switching on a subset of the six components, each
scored on whether it detected a security property that did not survive
compilation and whether it could say why.

```sh
node compiler/eval/repro/run-repro.mjs --work DIR --only ablation
```

builds the two plugins, lays the cases and the oracle library out under `DIR`,
runs this harness and compares the result with `../repro/expected/ablation.json`.
The harness by itself:

```sh
node compiler/eval/ablation/run-ablation.mjs --lab DIR/lab --out DIR/ablation \
     --observer libPropertyObserver.so --ast-plugin libIntentGate.so
```

`--lab` holds `fixtures/` and `scripts/lib/`, which are `../repro/cases` and
`../repro/lib/oracle` in this tree. Nothing is built or measured under
`compiler/`.

Options: `--fixtures a,b`, `--opts -O0,-O2`, `--compilers clang-18`,
`--skip-tamper`, `--cli <path>` (default `apps/cli/dist/index.js`).

The two plugins have no default. A path that is missing is exit 4 before
anything is written, and so is a file that is there and is not the plugin: each
one is loaded on a small file whose answer is known before the first cell. Until
2026-12-22 the defaults named one machine's build directory, and a wrong one
left a column of incomplete readings in a run that otherwise looked complete.

Exit 3 means that the numbers were written and do not stand by themselves: a
harness control did not hold, or none could be run because the selection has no
clang cell that loses its effect to a named pass, or component F got no answer
on an alteration.

Component F runs on `compiler/evidence/verify.mjs`, over a bundle made from one
of the run's own cells (section 8). `--verifier`, `--pubkey` and `--bundles`,
given together, run the older matrix in `lib/tamper.mjs` instead, on a verifier
and signed bundles that are not in this repository.

---

## 1. What each letter is, in this repository

§24 names configurations by component. Which directory each component *is* is a
claim about this tree, and it is made in `lib/configs.mjs` so that it can be
disagreed with in one place.

| | Component | Driven here as |
|---|---|---|
| Source Gate | the shipped analyser | `apps/cli/dist/index.js <dir> --format json` |
| AST Gate | `compiler/clang-plugin` | `libIntentGate.so` + `tools/lexscan.mjs` + `rules/default-rules.json` |
| Pre/Post IR | `compiler/llvm-pass` | the `ir-pre` and `ir-post` checkpoints through the shared predicate |
| Pass-Level Tracking | `compiler/pass-instrumentation/observer` | `libPropertyObserver.so`, `OBS_*`, standard mode |
| Object/Link Integrity | `compiler/elf-verifier` + `compiler/link-wrapper` | **not these** — see §5 |
| Evidence Verifier | `compiler/evidence/verify.mjs`; for the 2026-08-17 numbers in section 3, a verifier outside this repository | the tamper matrix in `lib/tamper-tracked.mjs`; for those numbers, `lib/tamper.mjs` |

Configurations, verbatim from §24: `A`=Source, `B`=AST, `C`=Pre/Post IR,
`D`=Pass tracking, `E`=Object/Link, `F`=Evidence Verifier, `G`=A+C, `H`=A+C+D,
`I`=A+C+D+E+F. **The AST Gate appears in no combination.** That is §24's shape,
not an omission here.

## 2. What counts as a loss

A configuration cannot be scored until something else says whether there was
anything to detect. Three candidates existed:

1. the manifest's `hypothesis.firstLossStage` — rejected, it is the experiment's
   expectation, and scoring detectors against an expectation measures agreement
   with the author;
2. the existing `_results/trace-*.json` — rejected, those come from the same
   checkpoint chain gates B and C are, so a gate would be scored against its own
   output;
3. **the assembly layer**, read through the shared predicate, with the fixture's
   co-resident control required to be visible in the same text.

(3) is used. `LOST` means the effect is absent from the subject *while the
control still shows it*, which is what separates "the compiler removed it" from
"the oracle cannot see this form of it". At `-O1` and above a wipe is frequently
rendered as inline zeroing rather than a call, and an oracle without the control
would report every such cell as a loss.

It is **not** independent of gates B and C in implementation: all three call
`predicates.evaluate`. They differ in the layer they read, not in the matcher.
See §6.

## 3. Measured — clang 18.1.3 / gcc 13.3.0, Ubuntu 24.04 (WSL2), 2026-08-17

88 cells: 5 measurement fixtures × 2 compilers × 4 optimisation levels ×
mitigation off/on = 80 scored, plus 8 artefact-only cells (`notappear`) that are
reported and never scored. 38 of the 80 are losses.

```
configuration  label                       recall  falseAlarm  tp fn fp tn excl  explained/losses
A              Source Gate only            0.447   0.357       17 21 15 27    0  0/38
B              AST Gate only               0.000   0.000        0  3  0  5   72  0/38
C              Pre-Post IR comparison only 0.471   0.000        8  9  0 23   40  0/38
D              Pass-Level Tracking only    0.471   0.000        8  9  0 23   40  8/38
E              Object-Link Integrity only  1.000   0.000       29  0  0 42    9  0/38
F              Evidence Verifier only      n/a     n/a          0  0  0  0   80  0/38
G              A + C                       0.605   0.357       23 15 15 27    0  0/38
H              A + C + D                   0.605   0.357       23 15 15 27    0  8/38
I              A + C + D + E + F           1.000   0.357       38  0 15 27    0  8/38
```

`excl` is not a miss. It is the count of cells where the component was never
asked: `UNSUPPORTED` (no rule in its table, or a compiler it cannot be loaded
into), `NOT_APPLICABLE` (it answers a different question), or
`VERIFICATION_INCOMPLETE` (it ran and its own validity check failed). Folding
those into `fn` would produce a recall that reads as "this component missed it"
for cells where it was never run.

### The four things §24 asks

**Which components contributed to recall.** Every increment is attributable to
exactly one component. A alone reaches 0.447 but with a 0.357 false-alarm rate;
adding C (`G`) takes recall to 0.605 and moves the false alarms not at all,
because C never produces one. Adding D (`H`) changes recall by **nothing** —
0.605 to 0.605. Adding E (`I`) closes the remaining 15 losses.

**Whether Pass-Level Tracking improved the explanation.** This is the clean
result. `C` and `D` detect the *identical* eight cells — verified by set
comparison, not by matching totals:

```
erasure/clang-18__O2__mit-off   erasure/clang-18__O3__mit-off
nullcheck/clang-18__O1__mit-off nullcheck/clang-18__O2__mit-off nullcheck/clang-18__O3__mit-off
signedovf/clang-18__O1__mit-off signedovf/clang-18__O2__mit-off signedovf/clang-18__O3__mit-off
```

C names no pass on any of them; D names one on all eight — `DSEPass` for
`erasure`, `EarlyCSEPass` for `nullcheck` and `signedovf`. **Pass-Level Tracking
added 0.000 recall and 8/8 explanations.** In the combinations: `G` explains
0/38 losses, `H` explains 8/38 with the same recall as `G`. That is what "does
this component improve cause attribution" looks like when the answer is yes and
the answer to "does it find more" is no.

**Source Gate + Compiler Gate.** A is configuration-blind — it reads source, so
it returns the same verdict for all sixteen cells of a fixture. Every one of its
15 false alarms is that blindness: eight are `authz` cells where the assert is
still in the binary because `-DNDEBUG` was not passed, and seven are `erasure`
cells where the wipe survived. The compiler-stage components have a
false-alarm rate of 0.000 and cannot see the two fixtures whose loss happens
before the optimiser runs. Neither is a substitute for the other, and the
measured shape of the combination is that A supplies coverage of the
preprocessor-stage losses and C/D supply the discrimination A does not have.

**What the Evidence Verifier detected.** Ten alterations, ten detected, with the
untouched copy coming back `VERIFIED_CLEAN`:

| alteration | class | verdict | finding |
|---|---|---|---|
| *(nothing)* | negative control | `VERIFIED_CLEAN` | — |
| one byte of the binary flipped | artefact content | `BAD_SIGNATURE` | `HASH_MISMATCH` |
| …and the manifest digest recomputed over it | artefact content, resealed digest | `BAD_SIGNATURE` | `BAD_SIGNATURE` |
| a value inside `evidence.json` rewritten | record content | `BAD_SIGNATURE` | `HASH_MISMATCH` |
| …and the manifest digest recomputed over it | record content, resealed digest | `BAD_SIGNATURE` | `BAD_SIGNATURE` |
| a file added that the manifest does not list | bundle membership | `BAD_SIGNATURE` | `EXTRA_FILE` |
| a listed file deleted | bundle membership | `BAD_SIGNATURE` | `MISSING_FILE` |
| the signature deleted | seal presence | `UNSIGNED` | `UNSIGNED` |
| another signed bundle's signature substituted | seal substitution | `BAD_SIGNATURE` | `BAD_SIGNATURE` |
| a member replaced by a symlink out of the bundle | path escape | `SYMLINK_ESCAPE` | `SYMLINK_ESCAPE`, `MISSING_FILE` |
| a duplicate `bundleId` key in the manifest | record parse ambiguity | `BAD_SIGNATURE` | `BAD_SIGNATURE` |

Nine classes, all detected. The *verdict* word is coarse — seven of ten come
back `BAD_SIGNATURE` — but the finding code separates them, and both are
recorded. What is **not** claimed: that the verifier named the alteration
correctly. "Detected" here means it refused to call the bundle clean.

### Two results that were not the point but are worth reading

**`erasure` at `-O1` is lost in the backend.** Present at `preprocess`, `ast`,
`ir-pre` *and* `ir-post`; absent at `asm`. The observer saw 536 pass invocations
and no state change. C and D both correctly report `NOT_DETECTED` with a reason,
and the loss is still real. This independently reproduces what
`compiler/llvm-pass/README.md` states about its own scope limit — the IR
components stop at the end of the IR optimiser.

**`configguard` is invisible to the Source Gate.** Its defence is inside
`#ifdef ENABLE_AUTH`; the shipped analyser reports nothing anywhere in the
fixture, so A scores 0/8 on it. `nullcheck` and `signedovf` are the same: 0
findings. A's whole 17 true positives come from two fixtures.

### The harness's own controls

Twelve, all held, run on two property families in the same invocation and
recorded in `harnessControls` in the output.

| polarity | control | must produce | observed |
|---|---|---|---|
| negative | observer loaded with no `OBS_*` | exit 0, no log, `refusing to install` | exactly that; the object file is still produced |
| red | observer pointed at a subject name that does not exist | exit 0, non-empty log, control `resolved`, subject **not** `resolved` | 650 passes seen, control `resolved`, subject `not-in-module` |
| red | ground-truth oracle given a control function not in the text | `INVALID_CONTROL` | `INVALID_CONTROL` |
| red | ground-truth oracle given a fictional effect symbol | family-dependent, see below | as predicted, on both families |
| positive | the same oracle, correctly configured | not `INVALID_CONTROL` | `ABSENT`, control count 2 |
| positive | the observer, correctly configured | handshake + subject resolved + a SUMMARY row | `DSEPass`, `LOST`, 650 passes |

The second row is the one that matters: **every invariant a co-resident control
can check is satisfied in that run.** The control resolves, the control is
`PRESENT`, hundreds of passes are counted, and only the subject's rows are
missing — which is also what a subject erased before the first boundary looks
like. `SUBJECTRES` is the only thing separating them, and column D reports
`VERIFICATION_INCOMPLETE` rather than a clean `NOT_DETECTED`.

The fourth row records a real limit rather than a pass. For `callSite` and
`guardedCheck` the symbol list *is* the oracle, so a fictional list blinds it and
the control catches that. For `erasure` it is not: the assembly extractor also
counts inline zeroing stores, which no symbol list turns off, so a wrong symbol
list is **not** caught. The co-resident control defends against the compiler
changing the *form* of the effect. It does not defend against the oracle being
pointed at the wrong effect.

## 4. Where B stands

The AST Gate ran on 8 of 80 cells and detected nothing.

It could not run on 72 for two stated reasons, both recorded per cell: 40 are
`gcc-13` cells, where a clang plugin cannot be loaded; 32 are cells whose
property has no entry in `rules/default-rules.json` — the table targets
`system`/`popen`, the exec family, `gets`, the `str*` family, `memset` and
`explicit_bzero`, and `assert`, `verify_user`, `on_null` and `on_overflow` are
none of those. **Nothing was added to the rule table for this run.** Extending
it would have meant inventing the standard the component is measured against.

On the 8 cells where it did run it returned `Confirmed / direct-call` at the
anchor in all of them, at `-O0` through `-O3`. That is correct and is not a
detection: the AST does not change when the optimiser runs. The gate's product
on those cells is a Derived Requirement (`must-survive`, scope
`function handle_request`, oracle `call-site memset`, expected count 1), which is
recorded in each cell's evidence. B detects a loss only when the loss happens at
or before the AST — a `-DNDEBUG` or an `#ifdef` — and the two fixtures with
exactly that shape are the two its rule table does not cover.

## 5. Column E is not elf-verifier

Both components were invoked and neither produced column E. The attempt is in
`attemptedNotUsed` in the output rather than left to be inferred from an absence.

- `compiler/elf-verifier/classify.mjs` answers "which permitted origin put this
  symbol in the artefact" and refuses without a baseline keyed by (toolchain
  digest, flag set, link form), with no nearest-match lookup by design. Forty
  such baselines were not built in this run.
- `compiler/link-wrapper/vg-link.mjs` compares one link against a `policy.link`
  document. No such policy exists for these fixtures, and writing one here would
  have meant inventing the standard.

What column E actually is: for the artefact-marker fixture, a byte search of the
linked executable for the `mustNotAppear` markers with the control marker
required present. For the must-survive fixtures, `objdump -d` of the subject
function in the linked executable, looking for a call to an effect symbol, with
the control function required to still make one. It is a **call-form-only**
oracle and it says so in every record it writes. That is why it refused nine
cells: all nine are `erasure`, where the surviving wipe is inline zeroing and
there is no call for it to see in either function.

## 6. What this does not measure

- **`I` is not the Beyond integrated system.** `I` is the union of the five
  components, and it is labelled that way in the output. When this lane was
  run, no `beyond/` directory existed. Since 2026-12-11 one does, and it is
  measured as arm ⑨ of the comparison lane (`../comparison`), not as a
  configuration here. It reads the same observer log as one of these
  components and adds the build, package and deployment layers. An ablation
  run that removed one of those layers has not been done.
- **`E`'s recall is close to tautological.** E and the ground-truth oracle ask
  nearly the same question one layer apart — is the effect still in the subject
  at the end. 1.000 is not evidence that an artefact check is the best detector.
  Its informative columns are the nine cells it refused and the zero passes it
  named.
- **B and C share a matcher with the ground truth.** All three call
  `predicates.evaluate`. A false negative common to that matcher is invisible to
  this harness.
- **The rule tables were not extended.** A's coverage (2 of 5 fixtures) and B's
  (1 of 5) are properties of the shipped rule sets on this fixture set, not
  limits of the components' designs.
- **The tamper matrix measures refusal, not diagnosis.** Whether the verifier
  named each alteration correctly is recorded per row and is not aggregated.
- **One fixture per property kind, one machine, one toolchain pair.** Six
  fixtures is not a corpus. No OSS project was compiled here; the 11 pinned
  builds under `oss/` are not touched by this harness.
- **No timing, memory or build-slowdown figure is taken.**
- **The toolchain digest is absent.** `toolchainProvenance()` in the workspace
  returned `{ toolchainDigest: null, unresolved: "toolchain.json missing" }`, so
  the record names the compilers but does not pin their bytes. That is carried
  into the output rather than filled in.
- **`notappear`'s eight cells are reported and never scored.** It declares
  artefact markers, not a compiled property, so there is no assembly-layer oracle
  for it and it enters no denominator. E detected both markers in all eight.

## 7. Output

`ablation.json` (~500 KB) and `summary.txt` under `--out`. The JSON carries every
cell with its five checkpoint verdicts, its ground truth and reason, all six gate
results with their reasons and evidence, the nine configuration results, the
per-component and per-configuration tallies, the harness controls, the tamper
matrix and `notMeasured`.

Bundles given with `--bundles` are copied before being altered and are never
written to.

## 8. Run again from tracked files, 2026-12-22

Same machine and compilers as section 3, through `../repro/run-repro.mjs`, with
the cases, the oracle library and both plugins taken or built from this tree.

**Components A to E and all nine configurations: no difference.** All 88 cells
have the same ground truth, the same five checkpoint verdicts and the same
result for every component, the eight named passes are the same eight, the nine
rows of the table in section 3 are the same numbers, and all twelve harness
controls held. This was compared with the four result files that were kept from
2026-08-16 and 2026-08-17.

The recall column in section 3 does not have the same denominator in every row,
because a cell in `excl` is not counted against the component: it is 38 losses
for A, G, H and I, 17 for C and D, 29 for E and 3 for B. That is stated there,
and it still makes the column easy to misread, so here is the same table over
all 38 losses:

| | A | B | C | D | E | F | G | H | I |
|---|---|---|---|---|---|---|---|---|---|
| detected, of 38 losses | 17 | 0 | 8 | 8 | 29 | 0 | 23 | 23 | 38 |
| | 0.447 | 0.000 | 0.211 | 0.211 | 0.763 | 0.000 | 0.605 | 0.605 | 1.000 |

For E this is the number that counts the nine `erasure` cells it refused, and
for C and D the one that counts the `gcc-13` cells they cannot be loaded into.
`summary.txt` prints both columns.

The missing toolchain digest named in section 6 is filled in when
`run-repro.mjs` starts the run: it is the sha256 of the versions and banners it
read, not of the compilers' bytes.

**Component F: a new measurement, not a repeat.** The table in section 3 was
made with a verifier that is not in this repository, on bundles that carry a
file list and a detached signature. The bundles made here, in the format the
tracked verifier reads (`evidence-bundle-v0`), carry neither. The same ten
alterations, written in the form these bundles have, and what the verifier in
this tree answered on 2026-12-23:

| alteration | verdict | finding |
|---|---|---|
| *(nothing)* | `VERIFIED_CLEAN` | |
| one byte of the binary flipped | `FINDINGS_PRESENT` | `VG-ART-061` |
| ...and its digest recomputed and the record resealed | **`VERIFIED_CLEAN`** | |
| a value inside `evidence.json` rewritten | `FINDINGS_PRESENT` | `VG-ART-050` |
| ...and the record resealed | **`VERIFIED_CLEAN`** | |
| a file added that nothing names | `FINDINGS_PRESENT` | `VG-ART-086` |
| the artefact deleted | `FINDINGS_PRESENT` | `VG-ART-060` |
| the signature deleted | not applicable: there is no signature | |
| another bundle's signature substituted | not applicable: there is no signature | |
| `evidence.json` replaced by a symlink out of the bundle | `FINDINGS_PRESENT` | `VG-ART-063` |
| a duplicate `evidenceDigest` key in the manifest | `EVIDENCE_MISMATCH` | refused before anything is read from it, exit 4 |

Six of the eight that apply are detected and two are missed. Those two are what
a digest without a key can do: it says that the record belongs to the artefact,
and anybody who can write one can write the other. On 2026-12-22 the count was
four: the added file and the duplicate key came back `VERIFIED_CLEAN`, and the
verifier was changed to refuse both. None of the 2026-08-17 count, ten of ten,
carries over to the verifier in this tree.

The eight stay eight when the verifier gives no answer on one of them, for
instance because it crashes: that row is named as NO ANSWER and the run is exit
3. Counted out, it would make the verifier look better for failing.
`test/tamper-tracked.test.mjs` runs the verifier of this tree over the same
alterations and compares the rows with `../repro/expected/ablation.json`.

F also stays outside the scored cells, as before: it checks a record, and a
compiled property that did not survive is not a fault in the record. Its column
in the tables above is a fact about the question, not about the verifier.
