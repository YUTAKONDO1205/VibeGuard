# `compiler/evidence` — canonical records, and the check that they are canonical

Every component in this directory that records something writes it through here.
The contract is `../schema/interfaces.md` §5; this is its implementation, plus
the vectors and the verifier that keep two implementations of it from drifting
apart without anybody noticing.

| File | What it is |
|---|---|
| `canon.mjs` | Generation side. `canonicalJson`, `evidenceDigest`, and `sealRecord` — the chokepoint every writer goes through. |
| `clock.mjs` | The only place in this component allowed to read a clock, plus the audit that proves it is still the only one. |
| `paths.mjs` | The absolute-path gate. Runs **before** the digest, inside `sealRecord`. |
| `counting.mjs` | The counting contract: `inputs=N checked=N skipped=S`, and a run that checked nothing does not exit 0. |
| `fsguard.mjs` | Symlink refusal. A linked component anywhere on the path to an input is refused, not followed. Also `resolveInside`: a path a document names has to be a plain relative one that stays under the directory it is read from. |
| `machine.mjs` | Machine identity in a record, and the delegation to `scripts/check-disclosure-shape.mjs`. |
| `store.mjs` | Where measurement records live, and what makes one valid. |
| `validate-store.mjs` | The measurement-record validator. Written before the first record existed. |
| `record-run.mjs` | The writer: provenance, measured toolchain, seal, out-of-tree. |
| `verify.mjs` | Independent verifier. Re-derives the digest from the rules without importing `canon.mjs`. |
| `driver-record.mjs` | The verifier for the compiler driver's own record, `driver-<16 hex>.json`. See [Driver records](#driver-records). |
| `property-observation.mjs` | What the driver read about each requested property, `checks.propertyObservation`: does it report a loss, does it leave something unread, does it agree with itself. |
| `cells.mjs` | One entry of `properties[].states[]`: is it a reading, and does it agree with itself. |
| `entry.mjs` | Whether a file was started as the command or imported. Every command here and in `beyond/` asks it, so one that is started through a symbolic link runs. The tools in `../provenance` are never imported and always run. |
| `record-files.mjs` | Which files in a directory are records and which are signatures, by content and not by name; whether a file is UTF-8, and whether its text gives one name twice. Shared by every command here, `../provenance` and `beyond/`. |
| `ledger.mjs` | The double-entry ledger: at every planned checkpoint the four accounts must add up to what the declaration opened. `evidence-v1` only. |
| `checkpoint-map.mjs` | The alias table. The record vocabulary, the observation vocabulary the policy and the schema use, and the conversion between them — including the two words that convert to nothing. Plus the per-lane table, for a lane that reads one checkpoint word in two pipelines. |
| `produce.mjs` | The writer of `evidence-v1`: a lane result in, a record out, and a declaration built from the policy **before** it. Refuses to emit without one. |
| `testdata/digest-vectors.json` | 22 input/output pairs and 8 inputs that must be refused. |
| `testdata/bundles/`, `testdata/records/`, `testdata/declarations/` | Static record and bundle fixtures: three `evidence-v0`, eleven `evidence-v1` and one `evidence-v2` that exists only because this verifier must refuse it, plus three bundle manifests and two declaration documents — 23 files, which is what `find testdata -type f ! -name make-fixtures.mjs ! -name digest-vectors.json | wc -l` prints. Sealed through `canon.mjs` once and committed as bytes; `node testdata/make-fixtures.mjs` rebuilds the whole set byte-identically when a record body has to change, and `node verify.mjs --digest <file>` re-derives one digest on its own. The stand-in artefact is ASCII and is called `wipe-object.txt`, not `wipe.o`: `.gitignore` line 100 is `compiler/**/*.o`, so under the obvious name the file is never committed and every bundle test fails on a fresh clone with `VG-ART-060`; and `scripts/check-packaging-invariants.mjs` refuses a committable file under `compiler/` whose extension its egress tripwire cannot read, which ruled out inventing one. |
| `test/data/ledger-vectors.json` | 35 `evidence-v1` ledgers with the findings each must produce. `packages/evidence-verifier` holds a byte-identical copy: its verifier and this one are written apart, and this file is what keeps their answers the same. Edit it here and copy it there. |
| `test/data/driver-record-vectors.json` | 161 synthetic driver records and 6 directories of them, each with the exit code and the finding ids it must give. Copied to `packages/evidence-verifier` the same way, for the same reason. |
| `test/data/bundle-vectors.json` | 68 bundles, sealed or with one part gone, the same for `--bundle`. |
| `test/*.test.mjs` | 520 cases. `node --test compiler/evidence/test/*.test.mjs` — glob it; passing the directory throws `MODULE_NOT_FOUND` on newer runtimes. |

> That count read "71 cases" until the ledger was added, when the suite as it
> then stood ran 72. The line was one out and nothing was checking it; it is
> now the number `node --test` printed: 72 before the ledger, 102 with it, 112
> once the ten cases below — nine of them regressions found by taking this
> directory apart rather than by reading it — were added, 143 with the
> producer and the alias table, 241 on 2026-12-22 with the driver records,
> the shared ledger vectors and the path gate, 512 on 2026-12-23 with the
> shared driver record and bundle vectors, and 520 on 2026-12-28 with eight more
> of the former.

The measurement record store — where records live, what one must carry, and what
none of it can detect — is documented separately in [`STORE.md`](./STORE.md).

## The rules

1. `context` and `evidenceDigest` are removed from the **top level** before
   digesting, and `context` is removed as a **whole subtree**. Nothing else is
   removed, at any depth: a key called `context` below the top level is an
   ordinary key and is digested like any other.
2. Object keys sort lexicographically at every level, inside arrays of objects
   too. Array order itself is significant and is never sorted.
3. No insignificant whitespace.
4. Every number is an integer. A non-integer is a malformed record, not a
   rounding question — the canonicaliser fails rather than rounds. A ratio is a
   pair: `{"num": 3, "den": 4}`.
5. SHA-256 over the UTF-8 bytes of the canonical text, lowercase hex.

### Why rule 1 is a place and not a list of names

It used to be a list — drop `generatedAt` and `evidenceDigest`. A list only
covers what was known when it was written. Provenance for a *different*
repository was later added to the record, was not on the list, and so went into
the digest; the next uncommitted edit over there moved all forty digests without
a single measurement having changed. Nothing detected it, because there was
nothing to detect it with: the digest did exactly what it had been told to do.

With the exclusion expressed as a place, the schema itself says where volatile
fields live, and adding one more cannot move a digest. Anything a re-run cannot
reproduce — wall clock, host, durations, provenance of some other repository —
goes in `context`. That is the whole convention, and `C3d` in the controls below
replays the accident to show the rule now absorbs it.

## API

These signatures are depended on by other components. They do not change.

```js
import { canonicalJson, evidenceDigest, sealRecord, writeRecordSync } from './canon.mjs';

canonicalJson(obj) -> string      // rules 1–3; the text the digest is taken over
evidenceDigest(rec) -> string     // rule 5; exactly sha256(canonicalJson(rec))
```

`canonicalJson` applies the rule-1 exclusion, so `evidenceDigest(x)` is
`sha256(canonicalJson(x))` and the two can never drift. For a sub-object, where
a top-level `context` key would be ordinary data, use `canonicalJsonRaw`.
`canonicalText` is an alias of `canonicalJson`, under the name the out-of-repo
reference uses.

```js
sealRecord(record, { contextExtra, pathMode }) -> record   // the write path
writeRecordSync(file, record, opts) -> record
```

`sealRecord` is the generation-side chokepoint: it attaches `context` from
`clock.mjs`, **gates on absolute paths**, canonicalises (which is where a
non-integer number fails), and only then sets `evidenceDigest`. Nothing computes
a digest by hand.

```js
import { nowIso, timeSource, TIME_SOURCE, SOURCE_DATE_EPOCH, runContext } from './clock.mjs';
```

`nowIso()` is the only timestamp source. When `SOURCE_DATE_EPOCH` is set to
whole seconds, every timestamp derives from it and a re-run is byte-identical;
when it is not, `timeSource()` says `wall-clock` and `sourceDateEpoch` is
`null`, so a reader can tell the two situations apart. A malformed
`SOURCE_DATE_EPOCH` throws at import rather than quietly falling back to the
wall clock.

```js
import { relativise, assertNoAbsolutePaths, findAbsolutePaths } from './paths.mjs';
```

`relativise(p, root)` produces the form a record carries. It throws when there
is no relative path that means the same thing on another machine — a different
drive, or an escape from the root — because the contract says to report that
rather than emit it.

## Why the gate is on the generation side

A scan that runs after the fact finds a leak in a record that has already been
digested, indexed and sealed. The expensive part is not regenerating it; it is
that every digest computed in between was computed over a machine-specific
string and so is not reproducible anywhere else. `sealRecord` refuses first, and
`verify.mjs` repeats the scan only as a second opinion on records some other
generator produced.

## Strictness beyond the five rules

These refuse inputs that a laxer canonicaliser would silently mangle. None of
them changes the output for any input the rules already accept — checked
three-way against the reference implementation over 22 vectors and 40 real
records, all agreeing on both the canonical text and the digest.

- **A key that JavaScript treats as an array index** (`"0"`, `"10"`) is refused.
  This one was found by the vectors rather than reasoned out. Sorting the keys
  is not enough to fix the byte order, because an engine puts integer-index keys
  first, in ascending numeric order, ahead of every string key and regardless of
  insertion order. So the object rule 2 asks for serialises as
  `{"0":7,"9":9,"10":8,"-":6}` if you build an object and stringify it, and as
  `{"-":6,"0":7,"10":8,"9":9}` if you emit the sorted text directly. Both obey
  rule 2; the bytes differ; the digest differs. Rule 2 does not say which is
  right, so neither does this component: the key is unrepresentable and nothing
  has to guess. Prefix it (`"k10"`), or carry the map as an array of
  `{key, value}` pairs. Both spellings are recorded in the `mustFail` entry
  `an-array-index-key-is-refused`.
- **An integer outside the exact-integer range** is refused, because
  `JSON.stringify(1e21)` is `"1e+21"` and an implementation in another language
  writes the digits — same value, different bytes.
- **`undefined` as an object member** is refused rather than dropped. The
  contract defines `null` as "not applicable"; a member that simply vanishes
  says nothing at all.
- **`Date`, `Map`, `Set`, class instances** are refused rather than serialised
  as `{}`, and a cycle is reported as a cycle.

## Running it

```sh
node verify.mjs --self-test            # reproduce every vector, both directions
node verify.mjs --bundle <dir>         # one bundle directory
node verify.mjs --bundles <dir>        # every bundle directory beneath <dir>
node verify.mjs --record <evidence.json>
node verify.mjs --record <evidence.json> --declared <declaration.json>
node verify.mjs --driver-record <driver-….json> --root <dir>
node verify.mjs --driver-records <dir> --root <dir>
                                       # --record-root <dir> for an output outside the policy's directory
node verify.mjs --digest <file.json>   # re-derived digest, nothing else
node verify.mjs --clock-audit <dir>    # fail if anything but clock.mjs reads a clock
node verify.mjs --paths <file.json>    # absolute paths, as the gate would see them

node validate-store.mjs --self-test    # every store detector, both directions
node validate-store.mjs --store <dir>  # every measurement record in a store
node --test compiler/evidence/test/*.test.mjs
```

Writing one, which is two commands run at two different times:

```sh
# BEFORE the run: open the accounts from the policy.
node produce.mjs --declare --policy <policy.json> --lane <lane> --out <declaration.json>

# AFTER it: hold the measurement against them.
node produce.mjs --lane <lane-result.json> --declaration <declaration.json> \
                 --envelope <envelope.json> --out <lab>/evidence.json

node verify.mjs --record <lab>/evidence.json --declared <declaration.json>
```

`--out` for the record is refused inside the checkout: a record is measurement
output and lives where measurement output lives (`../schema/interfaces.md` §1).
The declaration is not — it is a plan written before the run, and the repository
is where a plan belongs.

The envelope is the one input neither the lane nor this component can derive:
`{"toolchain": {…}, "command": {"argv": [...]}}`, §5's two required blocks. A
lane result carries version strings and no digest of a pinned set, and no argv
at all, so both are supplied rather than guessed — see the header of
`produce.mjs`.

Exit codes are the shared ones (`../schema/interfaces.md` §7): `0` checked and
clean, `2` findings at or above the threshold, `3` a check could not be
completed, `4` the record is malformed and nothing downstream of it means
anything. `3` is never conflated with `0`: a bundle with no findings but a field
nothing could check reports `VERIFICATION_INCOMPLETE` and exits `3`, because a
field nobody checked is not a field that passed. `--record` now answers the same
way; it used to return `0` over the same unchecked list, so one record got two
different verdicts depending on which flag was used to look at it.

Since 2026-12-23 a property the record says nobody observed is one of those
fields: a cell that is `UNOBSERVED`, and every `unresolved[]` entry, is named as
unchecked and the answer is `3`. It was `0`, with the shortfall in the counts. An
unchecked field stays `3` when the findings beside it are below `--fail-on`.

A name given twice in one object is `4` in every mode that reads a record, a
manifest or a declaration. `JSON.parse` keeps the last of the two, so a digest
covers the last one, and the first is what a person reads. A file that is not
UTF-8 is not checked, `3`: a decoder turns every such byte into the same
character, so several files would have one digest.

`--fail-on` takes `low`, `medium`, `high` or `critical`, and `--mode` takes
`strict` or `machine-roots`. Any other word is `3` and nothing is checked.

### What a `states[]` entry has to be

Until 2026-12-23 only the word in `verdict` was read, so `PRESENT` over a
measurement that broke, or beside a control that fell, was clean. An entry is a
reading when all of this holds, and is not checked (`3`) otherwise:

- `checkpoint` is a word, and the property has a `propertyId`;
- `verdict` is `PRESENT` or `ABSENT`, and `state`, if it is there, goes with it:
  `PRESENT` and `REINTRODUCED` with the first, `ABSENT` and `LOST` with the second;
- `measurement` is `OK` or not there;
- `effect` and `control` are counts. An `evidence-v1` record may say
  `controlHeld: true` in place of both.

A control of 0, or `controlHeld: false`, is `VG-ART-088`. A verdict its own count
disagrees with is `VG-ART-089`, a state outside the vocabulary `VG-ART-090`, and
`REINTRODUCED` with nothing gone before it `VG-ART-091`. An entry that says itself
that nobody looked is `3` whatever its counts are.

### What `--bundle` covers

A manifest from `packages/evidence-bundle` has `files[]` and `bundleDigest`. Then
the manifest has to match its own digest, every listed file has to be there with
its length and digest, and a file that is not listed is `VG-ART-086`. With either
of the two there, the other is asked for: a manifest whose `bundleDigest` was
deleted is `VG-ART-080` and not one of the smaller kind below.

`evidenceDigest` and `context` of the manifest are outside its digest, so what is
compared with the record is the sealed copy: `binds.evidenceDigest`,
`binds.artifact` and `contextDigest`. One that is missing is not checked. The list
is held against the files even when `evidence.json` is gone or cannot be read; it
is one of them. A manifest of an unknown `schemaVersion` is `3`.

`--bundles` takes every directory with an `evidence.json` or a `manifest.json`, so
a bundle that lost its record stays in the count. A linked one is `VG-ART-063`.
Everything else beside them is named as not looked at.

The bundles under `testdata/` are the older, smaller kind: a manifest with an
`evidenceDigest` and no list. In one of those a file is known when it is
`manifest.json`, `evidence.json` or the artefact the record names, and any other is
`VG-ART-086`. What that cannot see is printed on every run, as `not covered`:

- a file that was **taken away**, other than the record and its artefact;
- a change to `manifest.json` itself, apart from the two fields that are held
  against the record;
- for both kinds, the `context` of each document (rule 1).

A detached signature inside the bundle directory is an unlisted file. Keep it
beside the bundle, as [`../provenance/README.md`](../provenance/README.md) does.

### The counting contract

Every mode prints `inputs=N checked=N skipped=S`, and a run that **checked
nothing** exits `3` unless `--allow-empty` was passed. `checked + skipped` must
equal `inputs`; a run where it does not also exits `3`. The rule lives in
`counting.mjs` and is imported, not repeated.

It is a module because this exact bug has appeared three times here. Most
recently `--self-test`, handed a vector file containing `{"vectors":[]}`,
reproduced every one of its nought vectors, agreed with `canon.mjs` about all
nought of them, and exited `0`. Nothing it printed was false; the exit code was.
The test that pins it is `test/selftest-empty.test.mjs`, and it asserts both
directions — the empty file exits `3`, the real one still exits `0`.

### Symlinked inputs are refused

A symbolic link on any component of the path to an input — including the
ancestors, since a linked *directory* redirects everything beneath it at once —
is refused rather than followed, and exits `2`. `--link-boundary <dir>` stops the
upward walk for a machine whose home directory is legitimately a link.

A report that names one path and reads another is wrong in every line, and the
substitution needs no privileges and leaves no trace in the record. What this
does **not** catch is a coherent regeneration of the evidence; that limit is
stated in full in [`STORE.md`](./STORE.md).

### Independence

Nothing on the verification path imports `canon.mjs`. `verify.mjs` re-derives
the canonical text from the written rules with a different shape of code — an
explicit serialiser rather than sort-then-stringify — because a verifier that
shares the generator's implementation agrees with it by construction and proves
nothing about any record. The one place `canon.mjs` is loaded is the cross-check
inside `--self-test`, which is reported as its own line.

The two sides are calibrated against `testdata/digest-vectors.json`, whose
expected values were produced by running the independent reference
canonicaliser that lives in the prototype workspace, never by hand. The eleven
vectors carried over from that workspace's own file were recomputed rather than
copied, and matched what was recorded there.

## Driver records

The compiler driver writes one record per invocation, at
`<evidence.out>/driver/driver-<first 16 hex of the digest>.json`
(`../driver/README.md`). It is not an evidence record: it says
`recordVersion: compiler-evidence-v0` and `component: driver`, and has no
`schemaVersion`. `--record` still refuses it. `--driver-record` and
`--driver-records` check it.

`--root` is the directory no artefact may be outside of. Without it no file is
compared and the answer is exit 3. The record's paths are relative to the directory
of the policy the driver ran under, and the record does not name that directory.
When it is `--root` itself, nothing else is needed. For an output outside it, give
both:

```sh
# policy in src/, and `-o ../build/wipe.o`
node verify.mjs --driver-records <dir> --root . --record-root src
```

A path is then followed from `--record-root`, through `..` at its front only, and
has to end inside `--root`. Links are refused along the whole way, and so is a
`--root` that is itself a link, with exit 2; `packages/evidence-verifier` follows
that one, as the caller's own word. Without `--record-root` such a path is
`VG-ART-093`, and the finding says what to give.

**What clean means.** All four, and nothing else:

1. The digest re-derives, and a file called `driver-<16 hex>.json` is named after
   it. A record under any other name has only the first half checked.
2. Every artefact the record lists is under `--root` with those bytes.
3. The driver exited 0 for this invocation.
4. Nothing in the record says that a check did not finish, that a must-survive
   property is gone, or that one the driver had to read was not read.

The fourth reads more than `complete: false`. Several unfinished checks are in the
record only as a count: a response file the driver could not read, a plugin
finding it dropped, a pinned version it could not observe, a token it could not
pair. Under `failOnIncomplete: false` such a record says exit 0, "clean", and has
no `complete: false` in it. Here it is exit 3. A field the answer rests on that is
missing, or is of another type than the driver writes, is exit 3 too, and takes part
in no contradiction.

Until 2026-12-29 a policy with `failOn: critical` let the driver exit 0 on a build in
which it saw a property gone, when its fallback had brought the property back in a
second file (`VG-CFG-020`, high). Such a record is `VG-ART-097` and exit 2 here. So is
a loss `checks.fallback` read, also when it is `restored`: that is said of a recompiled
candidate, and the artefact in the record is the build as it was configured. A row or a
verdict of that block that is neither a loss nor a reading that held is exit 3.

For a wipe the driver reads the machine code beside the observer's IR, and that
reading decides (`machine` in the row). `ABSENT` in the IR and `PRESENT` in the code
is a wipe in a form the observer does not know, and no loss. Until 2026-12-28 both
readers of driver records called it one. All 360 pairs of readings were put through the
driver's own step that day: both readers gave the driver's answer on 340. On the other
20 the control of the IR reading had fallen, which the row does not say, and both gave
exit 3 where the driver had passed.

**What the driver read about each property.** A policy that requests a property
gives a record with `checks.propertyObservation`. Every run prints one line for
each: its state, the reader, the reason. The state is the driver's reading, and
nothing here repeats it on the artefact.

A driver from before 2026-12-28 does not write that block. A record it made under a
policy that requests a property is not checked, exit 3. The builds of
`compiler/fallback-observer/test-plugin` give each record to this reader and to the one
in `packages/evidence-verifier`: exit 2 where the driver read the wipe as lost, 3 where a
check was left unfinished, 0 on the rest.

| In the block | Answer |
|---|---|
| `LOST`, for the property or in a source, function or line of it | `VG-ART-097`, exit 2, also when the driver exited 0 |
| `PRESENT`, with a control that held | clean |
| `ABSENT` with no units and no control, `NOT_APPLICABLE` | nothing was read, because there was nothing of the kind to read. No finding and not unchecked; the line says that it says nothing about the property |
| `NOT_OBSERVED`, `REINTRODUCED`, a state this does not know, `ABSENT` with anything behind it, `PRESENT` where `controlHeld` is not `true`, `attempted` or `complete` not exactly `true`, a requested id the block does not mention | not checked, exit 3 |
| a source of the command line with no reading; `PRESENT` in a source whose units are all something else | not checked, exit 3 |
| `counts` that disagree with the lists, `satisfied` that is not true exactly for `PRESENT`, a source that is not on the command line | `VG-ART-095`, exit 2 |
| an entry in `deferred[]`: another component reads it, from an artefact, a link or a process | the answer does not change. The line names who reads it and says that this record says nothing about it. With `--json` it is in `properties.observation.deferred` |
| no block, and the policy requests a property | not checked, exit 3. This is every such record of a driver that does not write the block. It holds for a policy that requests only `must-not-appear` properties too: a driver that writes the block does so whenever anything is requested |

**What clean does not mean.**

- **It does not mean a security property holds.** `checks.properties.verdict:
  all-requested-reachable` says that every property the policy names is in the
  catalogue and has an extractor. It does not say that one ran. Every run prints
  this. A `PRESENT` in the block above is the driver's word. A deferred property was
  not read at all, and its record can be clean. An observation of the artefact under
  any other name is named, and not judged.
- **It does not mean the driver found nothing.** Its other findings below the
  policy's `failOn` do not change the answer: with `failOn: critical`, a forbidden
  flag is a `high` finding in a clean record. Every run lists them.
- **It does not judge the build's configuration.** The recorded command line,
  flags, policy and toolchain are covered by the digest and not judged. A policy
  with no toolchain pin gives a clean record. Every run says so, with the pin
  status the record gives.
- **It does not say who wrote the record.** Someone who can write the evidence
  directory can write a record that agrees with itself and with the files. That
  takes a signature: [`../provenance/README.md`](../provenance/README.md), which
  has the build, sign and verify commands in one sequence.
- **`context` was not checked.** It is outside the digest (rule 1).

| Exit | Driver records |
|---|---|
| 0 | every record is clean, or has only findings below `--fail-on`. `VG-ART-095` to `-097` are `high`, so with `--fail-on critical` a run that failed exits 0. The plain output has a note naming them; with `--json`, read `verdict` |
| 2 | a finding at or above `--fail-on`: a changed file, a path that leaves the root, a driver that did not exit 0, a record that contradicts itself, a property reported gone; or a symbolic link on the path to the record or the root |
| 3 | something was not checked: no `--root`, an unfinished check, a missing field, another `recordVersion`, an output that went to the null device, a requested property nobody read, a file that cannot be read, a signature with no record beside it, an empty directory, or an argument nothing would read |
| 4 | it is not the record that was sealed: `VG-ART-050`, `VG-ART-094`, a value with no canonical form, or a name given twice in one object. Nothing else is read from it |

`VG-ART-050` is exit 4 here and exit 2 for an evidence record. An evidence
record keeps the older answer. A driver record that fails its digest has nothing
else that can be believed, and `packages/evidence-verifier` gives the same 4.

The digest is of the value the text parses to, and `JSON.parse` keeps the last of
two equal names. A second `"exitCode": 2` written above the sealed one would be what
a person reads and not what was digested, so such a file is exit 4, here and in
every other mode.

`VG-ART-095` holds the exit code against the fields listed in `contradictions()`,
and only those. It catches a careless edit. Someone who seals a record again can
change the other fields to match, and only a signature notices that.

Before using it in a build:

- **A link-only record is clean only if the driver calls the step finished.** A
  link has no pass pipeline to read. Where the driver writes that as
  `checks.pluginIntegrity.complete: false`, the record says a check did not finish
  and the answer is exit 3. Where it writes `complete: true` with
  `pipelineNotApplicable`, it is not. A command that compiles and links in one step
  is not affected.
- **A step that writes no file is never clean** (`-fsyntax-only`, `-E` to standard
  output, `-o /dev/null`). No artefact is tied to the record, so there is nothing to
  compare. A configure script writes such records for each flag it tries.
- **Two sources with one base name and no `-o` leave one object** (`-c a/x.c b/x.c`),
  so the first source's output is gone and the answer is exit 3.
- **An output outside the policy's directory needs `--record-root`** (above). The
  driver records it as `../out/app`.
- **A record describes one invocation, not the present.** Compile the same file
  twice with different flags into the same `main.o` and both records stay in the
  directory. The older one is then `VG-ART-061`. That is correct, and it means
  `--driver-records` over a directory that is never emptied will report it.
- **Everything in the directory is accounted for.** `--driver-records` reads every
  `*.json` that is not a detached signature by its content, whatever it is called.
  Signatures are named as not checked here. Subdirectories and other files are
  named as not read, and do not change the exit code.
- **One value per option, one mode per run.** `--driver-record dir/*.json` reaches
  the program as several names. In every mode, a word nothing would read is exit 3
  and nothing is checked. Use `--driver-records <dir>`.
- **A new `recordVersion` is exit 3** until it is added to
  `DRIVER_RECORD_VERSIONS` in `driver-record.mjs`. A new *field* is not: it is
  listed as "in the record and not judged".

## The double-entry ledger (`evidence-v1`)

`coverage` is two integers. `VG-ART-058` holds `observed` against `states[]`,
and `VG-ART-059` complains when `planned - observed` is positive and
`unresolved[]` is empty. Both are recomputed from the properties the record
carries, so a record that never mentions a property at all passes both of them:
the property is missing from the numerator and from the denominator at the same
time, and two numbers that moved together still agree.

An `evidence-v1` record carries a ledger, and the ledger is held to one identity
at **every planned checkpoint**:

```
present + absent + unobserved + unresolved  ==  declared(checkpoint)
```

One CELL per (declared property, planned checkpoint). Every cell posts to
exactly one of the four accounts. `unresolved[]` is the suspense account — "we
did not look here, and here is why" — and a cell that posts to none of the four
is `VG-ART-064`.

The three left-hand columns are the record's own verdict vocabulary, `PRESENT` /
`ABSENT` / `UNOBSERVED`. `../schema/interfaces.md` §3 keeps "we did not see it"
and "it is not there" apart with two words; this keeps them apart with two
columns that both have to be filled in, so the first cannot be lost by omission
rather than by a wrong word.

### Where `declared` comes from, and why that is the whole design

From the **declaration** — the list of accounts, opened before the run — and
never from `record.properties.length`. Taken from the record's own property
array the identity holds for every record that was ever written and the check is
theatre. `testdata/records/v1-observed-only.json` exists to prove this one is
not: it declares four properties, carries states for two, keeps its own totals
consistent with the two it carries, and must fail. The planned checkpoint list
comes from the same place for the same reason — derived from the checkpoints
that turn up in `states[]` it would say that every run planned exactly what it
managed to do.

Three sources, strongest first. The ordering is by how much of the document the
record's own producer wrote.

| Source | Where it is read from | What it can catch |
|---|---|---|
| `external` | `--declared <file>`, a `evidence-declaration-v1` document | Everything below, plus a record that shrank both of its own books. The only source the producer did not write. |
| `manifest` | a `declares` block in the bundle's `manifest.json` | A record that disagrees with the bundler about which properties were in scope. |
| `record` | `declaredProperties` and `ledger.plannedCheckpoints` | A record that dropped a property from `properties[]` while still declaring it. Not one that dropped it from both. |

The source in force is named in the report (`ledger: <source> declaration, …`)
and in `--json` output, because how much the check is worth depends on which one
answered. When the source is not the record, the two are compared and a
disagreement is `VG-ART-067`.

### Writing less must never buy a cleaner verdict

Four of this component's checks exist because it did. Each was found by taking a
fixture that verified clean and removing something from it, and in each case the
removal answered *better* than the honest version: a producer escaped
`VERIFICATION_INCOMPLETE` by writing less information, not more. The rule that
replaced each one is stated here because it is a rule producers have to know.

| Written out | What it used to answer | What it answers now |
|---|---|---|
| `ledger.entries` carrying the planned checkpoint names and no counts | `ledger.entries` **CHECKED**, exit 0 — nothing had been compared | every entry of a v1 ledger carries `declared` and all four accounts; a number the entry omits is a number nobody compared, so `ledger.entries` is **UNCHECKED** and the run exits 3, exactly as omitting the whole block does |
| a declared property with `"plannedCheckpoints": []` | the property matched no checkpoint, opened no account, posted to no column, and still counted in `declaredProperties` — exit 0 | a property planned nowhere is not a declared property: the declaration is refused, `ledger` is **UNCHECKED**, exit 3 |
| `ledger.plannedCheckpoints` narrowed while the record keeps its states at the dropped checkpoint | the column vanished from the ledger and the remaining cells balanced — exit 0 | `VG-ART-068`: a state at a checkpoint the declaration does not plan **for the property that carries it** is posted to no column and is named |
| `manifest.json` that is not a JSON object, or one that names no `evidenceDigest` | `VERIFIED_CLEAN`, exit 0 — the cross-check had not happened (for the literal `null`, only after the manifest read was moved; the full before/after is under [Compatibility](#compatibility-what-the-new-schema-version-cost)) | **UNCHECKED** (`manifest.json` / `manifest.evidenceDigest`), exit 3 |

The shape of all four is the same, and it is worth naming because it is easy to
reintroduce: a check written as "compare the fields that are there" reports
agreement over the empty set. The ledger's own rule — that an unchecked field is
not a field that passed — has to be applied one level down, to the *fields
inside* the block, or the block as a whole becomes the empty-input-set bug that
`counting.mjs` exists for.

### What this does not catch

- **A record that shrank both books.** With the declaration read out of the
  record, a producer that drops a property from `properties[]` *and* from
  `declaredProperties` emits a record that balances.
  `testdata/records/v1-shrunk-declaration.json` is that record and its test
  asserts **exit 0**, on purpose; the test after it names an outside declaration
  and the same record exits 2. Nothing inside a document can hold the document
  to a plan it also wrote, which is the same limit `STORE.md` states for the
  digests.
- **The same trick along the checkpoint axis.** A record that narrows
  `ledger.plannedCheckpoints` *and* drops the states at the dropped checkpoint
  balances over what is left, and `VG-ART-068` has nothing to notice because the
  record no longer carries the observation either. This is the previous limit
  with `plannedCheckpoints` in place of `declaredProperties`, it is closed by the
  same thing — an outside declaration, which reports
  `the record does not plan ["ir-post"]` as `VG-ART-067` — and the test named
  `a narrowed plan whose states went with it is the disclosed limit` asserts both
  halves.
- **A coherent regeneration.** As with `VG-ART-050`, a bundle rebuilt wholesale
  from different inputs is internally consistent and verifies. The ledger is a
  disagreement detector, not tamper detection.
- **A checkpoint vocabulary mismatch.** Checkpoint names are compared as
  strings. This component's records use `preprocess` / `ast` / `ir-pre` /
  `ir-post` / `asm` / `artifact` (the names `STAGE_TABLE` in `verify.mjs` maps),
  while `policy.schema.json`'s `observeAt` and `observation.schema.json` use
  `invocation` / `ast` / `pre-opt-ir` / `after-pass` / `object` / `linked` /
  `artifact` / `process`. A producer that copies `observeAt` straight into
  `plannedCheckpoints` gets an imbalance at every checkpoint naming every
  declared property. That is a true report — nothing was posted — but the cause
  is a vocabulary mismatch and the finding will not say so. **The verifier still
  cannot say so**; what changed is that the conversion now exists, in
  [`checkpoint-map.mjs`](./checkpoint-map.mjs), is executed by `produce.mjs`
  rather than described, and refuses the two words (`invocation`, `process`)
  that have no counterpart instead of approximating them. A record written by
  hand against the wrong vocabulary still lands here.
- **A blanket `unresolved[]` entry** is refused rather than honoured: an entry
  settles a cell only when it names the property *and* the checkpoint
  (`checkpoint`, or `checkpoints` for several). An entry naming a property alone
  would let one line settle every cell a run skipped, which is the suspense
  account swallowing the ledger instead of exposing it.
- **A manifest of the smaller kind in place of a sealed one.** A bundle with no
  `manifest.json` is UNCHECKED, exit 3 (until 2026-12-23 it was clean, and one
  deleted file switched off the file list, the seal and `declares`). But whoever
  can rewrite the manifest can leave out both `files` and `bundleDigest`, and
  that is the smaller kind above: exit 0, with what is not covered printed. The
  other verifier refuses it. Only a signature shows that a bundle was rewritten.
- **A `--fail-on` above the finding's severity.** `--fail-on` gates the exit
  code, not the check. Every ledger finding is `high` except `VG-ART-066` and
  `VG-ART-068`, which are `medium`, so `--fail-on critical` suppresses all of
  them, and a record whose only fault is one of `VG-ART-065` to `VG-ART-068` can
  exit 0 with the finding printed. A cell in no account (`VG-ART-064`) is on the
  unchecked list as well, so it is exit 3 at any threshold (exit 0 until
  2026-12-24, which was better than the exit 3 for saying `UNOBSERVED`). The
  default is `low`, where nothing is suppressed; a run that suppresses anything
  says so on its last line (`note: N finding(s) are below --fail-on …`), and
  the test named `--fail-on is a gate on the exit code, not on the check`
  measures both ends rather than leaving it to be discovered.

### Why the ledger is a new schema version

Because `evidence-v0` has no ledger, and this README's own rule is that "a field
nobody checked is not a field that passed". Adding a mandatory check to v0 would
land every record ever written on `VERIFICATION_INCOMPLETE` and exit 3 — a true
statement about nothing, since the field the report would be complaining about
does not exist in that schema. So `evidence-v0` was verified exactly as before when
the ledger came (on 2026-12-23 the rules both versions share changed: a cell nobody
read, an unlisted file, a missing manifest), `evidence-v1` is verified with the ledger, and anything else is `UNSUPPORTED`
and exit 3 — on **both** entry points.

That last clause is narrower than it sounds and was not true when it was first
written. `KNOWN_RECORD_VERSIONS` was consulted in `verifyBundle` alone, and the
ledger check is the first check here keyed on a schema version: it returns
nothing at all for anything that is not exactly `evidence-v1`. So a record
relabelled `evidence-v2` and resealed went through `--record` with the ledger
silently skipped — no finding, no `unchecked` entry, no `ledger:` line, exit 0 —
while the same bytes through `--bundle` were `UNSUPPORTED` and exit 3. A version
bump is not a way to buy a clean verdict, so the gate now lives in
`verifyRecord`, which both paths go through, and
`testdata/records/v2-relabelled.json` — `v1-unbalanced.json` relabelled and
resealed — is checked on both flags.

The distinction the code makes is narrow and worth stating: a v0 record is not
pushed onto `unchecked` for the ledger, because there is nothing to have looked
at; a **v1** record with no `ledger` block *is* pushed onto `unchecked`, because
there is. That is why `testdata/records/v1-no-ledger.json` exits 3 rather than
0, and `test/record-v0.test.mjs` asserts that no v0 run so much as mentions the
word.

### What the producer writes — implemented, on a [SPEC-INPUT] input

This used to read "[SPEC], not implemented here", and it was the gap that made
every check above self-referential: each one had only ever been run against a
record written by hand in `testdata/` to exercise it. `produce.mjs` closes the
first half of that and `test/produce.test.mjs` runs its output back through
`verify.mjs` as a subprocess, so the checks are now calibrated against something
a producer actually emits.

The second half is open and is marked rather than glossed. The lane the producer
reads is `compiler/eval/lto-window`, which writes its result to the lab
directory named by `--out` — measurement output, outside the checkout
(`../schema/interfaces.md` §1) — so there is no recorded run of it on disk here
and the suite may not compile one. The lane result the tests convert is
**constructed**: its fields are taken from `run-lto-window.mjs`'s own
`results.cells.push({…})` and from `lib/cell.mjs`'s `finish()`, and its verdicts
are plausible rather than measured. So:

| Claim | Status |
|---|---|
| The producer converts the lane's cell shape into a record the verifier accepts, and a missing cell makes it a record the verifier refuses | measured, `node --test compiler/evidence/test/*.test.mjs` |
| A real `lto-window` run produces a record that verifies | **measured 2026-09-12 and it does NOT** — exit 2, VG-ART-064 and VG-ART-056, both of them the verifier working. See below; the earlier exit 0 was produced by a producer defect and is corrected there |
| A record that has been altered after the fact is refused, on three different paths | **measured 2026-09-12**, see below |
| A measured cell the declaration did not plan for is refused, not dropped | **measured 2026-09-12** — exit 4, naming each cell and checkpoint |

### Measured, 2026-09-12 — a real `lto-window` result through the whole pipe

The lane result is the `-O2` full-LTO run of `compiler/eval/lto-window` (clang-18
18.1.3, LLD 18.1.3, on WSL2): 15 cells, 9 subject keys. The envelope carries the
lane's own recorded `toolchain` block and the compile command.

**The end-to-end exits 2, and that is the result.** An earlier version of this
section reported exit 0 and was wrong for a reason worth keeping, because it is
the same shape of error twice in one directory.

The first attempt used a policy with `observeAt: ["after-pass"]`, so the
declaration opened accounts at `ir-post` only. The lane measures at compile AND
at link; both map into the record, at `ir-pre` and `ir-post`. The producer then
kept the planned checkpoints that were measured and **dropped every measured
checkpoint that was not planned, with no trace** — not in `skipped`, not in
`unresolved[]`, not on stderr, while `counts` still said `checked=15 skipped=0`.
What came out verified clean. It was also a different claim from the one that was
measured: the loss interval is computed from the states present, so removing an
earlier reading moves the interval and `mayNamePass` goes false, stripping the
pass name while keeping the unit. A run that measured *DSEPass removed it in the
LTO backend* emitted *lost somewhere in compile, by nothing*.

That is now a refusal (`produce.mjs`, exit 4), naming each cell and checkpoint:

```
produce: 3 measured cell(s) landed at a record checkpoint the declaration did not plan for:
  xtu.full.compile        -> lto-window.xtu.full.clang        at ir-pre
  xtu.thin.compile        -> lto-window.xtu.thin.clang        at ir-pre
  xtu-inline.full.compile -> lto-window.xtu-inline.full.clang at ir-pre
```

With the policy widened to `["pre-opt-ir", "after-pass"]` the record is written —
and the **verifier refuses it, at exit 2, with two high findings**:

```
ledger: external declaration, 9 declared properties, 18 planned cell(s)
        - ir-pre  present=0 absent=6 unobserved=0 unresolved=0 of 9
        - ir-post present=1 absent=1 unobserved=7 unresolved=0 of 9

[high] VG-ART-064  The ledger does not balance at a planned checkpoint
  ir-pre: the declaration opens 9 accounts here and 6 are posted. 3 cells are in
  none of the four accounts: lto-window.{xtu,xtu-inline,erasure}.full.gcc
[high] VG-ART-056  A property reappears as PRESENT after a loss without a REINTRODUCED marker
  lto-window.xtu-inline.full.clang: checkpoint "ir-post" is PRESENT again
```

**Both are the verifier working, and neither is noise.**

`VG-ART-064` is a policy that asked for something the lane does not measure. The
gcc subjects have a link cell and no compile cell, so an account opened for them
at `ir-pre` can never be posted to. The ledger's whole purpose is to notice a
planned checkpoint that nobody mentioned, and it noticed. Under the narrow policy
this was invisible.

`VG-ART-056` is a **producer gap**, and the honest place for it is here rather
than in a policy tweak. `xtu-inline.full.clang` reads `ir-pre: ABSENT` then
`ir-post: PRESENT`: at compile the observer sees no wipe in `handle` because the
wipe is a call into another translation unit, and at link — after inlining — it
is there. Nothing was removed and put back; the record vocabulary has one word
(`ABSENT`) where the lane distinguishes *not applicable here* from *it was taken
away*, and `produce.mjs` has no way to emit the `REINTRODUCED` marker that would
say so. The verifier is right to refuse a chain it cannot read, and the fix is a
producer that can mark a reappearance. **Not implemented; open.**

The state chains, in full, so the two findings can be read against them:

```
lto-window.xtu.full.clang          ir-pre:ABSENT -> ir-post:LOST
lto-window.xtu.thin.clang          ir-pre:ABSENT -> ir-post:NOT_OBSERVED
lto-window.xtu.full.gcc                             ir-post:NOT_OBSERVED
lto-window.xtu-inline.full.clang   ir-pre:ABSENT -> ir-post:PRESENT      <- VG-ART-056
lto-window.xtu-inline.thin.clang   ir-pre:ABSENT -> ir-post:NOT_OBSERVED
lto-window.xtu-inline.full.gcc                      ir-post:NOT_OBSERVED
lto-window.erasure.full.clang      ir-pre:LOST   -> ir-post:NOT_OBSERVED
lto-window.erasure.thin.clang      ir-pre:LOST   -> ir-post:NOT_OBSERVED
lto-window.erasure.full.gcc                         ir-post:NOT_OBSERVED
```

**The first attempt without `--envelope` failed too, and that failure is the more
useful half:**

```
produce: no envelope was given. interfaces.md §5 requires `toolchain` on every
record and verify.mjs requires a non-empty `command.argv` (VG-ART-052); a lane
result carries neither in that shape, and nothing here will invent them.
```

A producer that filled those in from what it could see would have written a
record whose toolchain field was the producer's guess, sealed under a digest,
indistinguishable afterwards from one that was measured.

### The verifier is not vacuous on real records either

Three alterations of the record above, each caught on a different path, with the
unmodified pair still exiting 0 in between:

| what was changed | exit | finding |
|---|---|---|
| one property deleted from the record, declaration untouched | 2 | **VG-ART-065** — `ir-post: the ledger says unobserved=7, the recomputation gives 6` (and `unresolved=0` vs `1`) |
| one cell flipped `absent` → `present` | 2 | **VG-ART-050** — `evidenceDigest does not match the record it seals` |
| the declaration opened a tenth account the record never had | 2 | **VG-ART-067** — `the record does not declare ["lto-window.ghost.full.clang"], which the external declaration does` |
| nothing changed | **0** | — |

The first is the ledger doing the job it exists for: the record's own summary and
its own detail were produced by two different pieces of arithmetic and the
verdict rests on the recomputation. The digest check catches the second before
the ledger is even consulted, and says in its own text that this is *a
disagreement inside the evidence, not a tamper detection* — nothing binds a
record to an authority, so a record regenerated wholesale would agree with
itself. That limit is unchanged and is not closed by any of this.

The recipe, for another lane result:

```sh
# after a real run has written <lab>/_results/<stamp>/lto-window.json
node produce.mjs --declare --policy <policy.json> --lane lto-window --out <lab>/declaration.json
node produce.mjs --lane <lab>/_results/<stamp>/lto-window.json \
                 --declaration <lab>/declaration.json \
                 --envelope <lab>/envelope.json \
                 --out <lab>/evidence.json
node verify.mjs --record <lab>/evidence.json --declared <lab>/declaration.json
```

The policy's `properties[].id` have to be the subject keys the producer derives
— `lto-window.<fixture>.<form>.<vendor>` — because that is the only name a cell
carries that is stable across the two windows; `subjectKeyOf` is where that is
written down and why the vendor is part of it.

The two edits this component once asked for in files it does not own have both
landed: see [the last section](#edits-requested-in-files-this-lane-does-not-own).

## Finding IDs

`verify.mjs` emits `VG-ART-05N`/`VG-ART-06N` and, since 2026-12-22,
`VG-ART-093`; `driver-record.mjs` adds `094` to `097`. Since 2026-12-23 `--bundle`
also emits `080` to `092`, with the numbers and meanings
`packages/evidence-verifier` gives them; `088` to `091` are about a `states[]`
entry, so `--record` emits them too. The namespace belongs to the
artefact verifier (`../schema/interfaces.md` §2); the 050–069 band is taken by
this component so nothing else in the namespace collides with it. `063` was
already emitted by the symlink refusal and was missing from this table; `068` is
now taken by the checkpoint-axis complaint below, and `069` is the last one left
unused.

| ID | Meaning |
|---|---|
| `VG-ART-050` | `evidenceDigest` missing, or does not match a re-derivation |
| `VG-ART-051` | The record carries an absolute path |
| `VG-ART-052` | `command.argv` is empty |
| `VG-ART-053` | `confidence` disagrees with `agreement.level` |
| `VG-ART-054` | `firstLoss.stage` is not the stage the interval maps to |
| `VG-ART-055` | A pass is named for a stage that cannot attribute one |
| `VG-ART-056` | `PRESENT` after a loss with no `REINTRODUCED` marker |
| `VG-ART-057` | `fragility` violates `0 <= lost <= evaluated` |
| `VG-ART-058` | `coverage` disagrees with `states[]` |
| `VG-ART-059` | A coverage shortfall is not accounted for in `unresolved[]` |
| `VG-ART-060` | The referenced artefact is not in the bundle, or is not a file |
| `VG-ART-061` | The artefact's bytes do not match `artifact.sha256` |
| `VG-ART-062` | `manifest.json` names a different `evidenceDigest` |
| `VG-ART-063` | A symbolic link on the path to the record or the artefact |
| `VG-ART-064` | The ledger does not balance at a planned checkpoint |
| `VG-ART-065` | The record's own ledger disagrees with the recomputed one |
| `VG-ART-066` | The record reports a property the declaration opened no account for |
| `VG-ART-067` | The declaration in force and the record's own declaration disagree |
| `VG-ART-068` | The record carries a state at a checkpoint the declaration does not plan for that property |
| `VG-ART-080` | `bundleDigest` does not match the manifest it seals, or is not there |
| `VG-ART-081` | The two copies of `evidenceDigest` in the manifest disagree |
| `VG-ART-082` | A sealed manifest lists no files, or an entry with no path |
| `VG-ART-083` | A file the manifest lists is missing from the bundle |
| `VG-ART-084` | A listed file has a different length |
| `VG-ART-085` | A listed file has different content |
| `VG-ART-086` | The bundle holds a file that nothing lists |
| `VG-ART-087` | The manifest binds another artefact than the record names |
| `VG-ART-088` | A measurement whose control did not hold |
| `VG-ART-089` | A verdict and its effect count disagree, or a count is negative |
| `VG-ART-090` | A state outside the vocabulary |
| `VG-ART-091` | `REINTRODUCED` with nothing gone before it |
| `VG-ART-092` | `contextDigest` does not match the manifest's `context` |
| `VG-ART-093` | An artefact path, or a path in `manifest.files`, is not a plain relative one, or leaves the bundle or the `--root`, or is listed twice. The file is not read |
| `VG-ART-094` | A driver record is filed under another record's digest |
| `VG-ART-095` | A driver record contradicts itself, for example `exitCode: 0` beside a finding at the policy's threshold |
| `VG-ART-096` | The driver did not exit 0 for the invocation the record describes |
| `VG-ART-097` | A driver record that reports a must-survive property as gone: in its findings, in the fallback, or in `checks.propertyObservation` |

A digest mismatch is a **disagreement inside the evidence**, not tamper
detection. Nothing binds a record to an authority, so a record regenerated
wholesale from a modified artefact verifies. The findings say that, and must
keep saying it.

## What has been measured

Every claim below was produced by running the code, not by reading it.

| Claim | How |
|---|---|
| All 22 vectors reproduce; all 8 must-fail inputs are refused; `canon.mjs` agrees | `node verify.mjs --self-test` → exit 0 |
| 40 real records verify clean — recomputed digest, artefact bytes, manifest digest, coverage, confidence, stage table | `node verify.mjs --bundles <bundle root>` → 40 clean, exit 0 |
| Reference implementation, `canon.mjs` and `verify.mjs` agree on canonical text *and* digest for 22 vectors + 40 real records | three-way comparison, 62/62 |
| A one-byte flip in a vector input is caught | tampered copy → exit 3, names the vector |
| A float outside `context` fails and is never rounded; a float inside `context` goes with the subtree | `--digest` → exit 4 / exit 0 |
| A flipped artefact byte, and a changed digested field, are caught | copied bundle → exit 2, `VG-ART-061` / `VG-ART-050` |
| Changing `context`, and adding a key nobody listed under `context`, do not move the digest; the same key one level up does | copied bundle → exit 0, exit 0, exit 2 |
| A manifest naming a different digest is caught | copied bundle, record re-sealed → exit 2, `VG-ART-062` |
| A field nothing could check reports `VERIFICATION_INCOMPLETE` and exit 3, with no findings | copied bundle with `coverage` removed → exit 3 |
| The path gate refuses a value, a sentence, an array element, an object key, a `~/` path, and one hidden inside `context` | `sealRecord` → six refusals, before any digest |
| `relativise` and the classifier behave, including on what they must *not* flag — a version string, `8/16`, `-O2`, a relative path — and every `relativise` result survives the gate | 30 cases, 30 passed |
| The clock audit is clean here and catches a stage that formats its own timestamp, without flagging prose about clocks | `--clock-audit` → exit 0 / exit 2 naming file, line and call |
| Two pinned runs are byte-identical; an unpinned run declares `wall-clock`; a malformed epoch is refused | probe under three environments |
| The whole suite: 72 cases passed before the ledger was added, 102 after, 112 once the regressions below were closed; 0 failures at each count | `node --test compiler/evidence/test/*.test.mjs` → exit 0 all three times |
| The four `evidence-v0` probes answer identically before and after: bundle 0, record 0, missing `coverage` 3, `VG-ART-053` 2 | those four commands run against `verify.mjs` as it stood before `ledger.mjs` existed and against it now, outputs diffed, empty |
| A fifth probe did **not**: a v0 bundle whose `manifest.json` holds the four bytes `null` went 3 → 0 and is back to 3, and three more manifest shapes moved 0 → 3 with it | `--bundle` over five copied bundles, `null` / `[]` / `"x"` / `3` / `{}` → `VERIFICATION_INCOMPLETE`, exit 3 each |
| A balanced v1 record and a balanced v1 bundle exit 0, with `ledger` and `ledger.entries` on the checked list | `--record` / `--bundle` → exit 0 |
| A v1 record that leaves a planned cell in no account is `VG-ART-064` and exits 2, naming the property and the checkpoint | `--record testdata/records/v1-unbalanced.json` → exit 2, twice |
| That same record slips past `VG-ART-059`, which is the instrument that existed before: its `unresolved[]` is non-empty and settles nothing | same run, `VG-ART-059` absent from the findings |
| A v1 record that lists only the properties it observed fails, and its declared count (4) is not its `properties.length` (2) | `--record testdata/records/v1-observed-only.json` → exit 2 |
| A v1 record with no `ledger` block exits 3 with no findings and `ledger` on the unchecked list | `--record testdata/records/v1-no-ledger.json` → exit 3 |
| A ledger block carrying the planned checkpoint names and no counts is UNCHECKED for `ledger.entries`, not CHECKED: writing the shell costs exactly what omitting it costs | `--record testdata/records/v1-count-free-ledger.json` → exit 3, `unchecked: ledger.entries`, no findings |
| A declared property with `"plannedCheckpoints": []` is refused, so the ledger is UNCHECKED rather than balanced over the properties that are left | `--record testdata/records/v1-planned-nowhere.json` → exit 3, `ledger: NOT CHECKED - demo.fortify plans no checkpoints at all` |
| A narrowed `plannedCheckpoints` with the states still in the record is `VG-ART-068`, naming both cells | `--record testdata/records/v1-narrowed-plan.json` → exit 2 |
| A record relabelled to a version this verifier does not know is `UNSUPPORTED` and exit 3 through `--record`, not only through `--bundle` | `--record testdata/records/v2-relabelled.json` → exit 3; same file as a bundle → exit 3 |
| A record whose own ledger disagrees with the recomputation is `VG-ART-065`, separately from the balance | `--record testdata/records/v1-ledger-disagrees.json` → exit 2, balance still checked |
| A record that shrank both of its books exits 0 unaided and exits 2 against an outside declaration | `--record` with and without `--declared` → exit 0, then exit 2 with `VG-ART-064` and `VG-ART-067` |
| A declaration NARROWER than the record's own is compared too, and what the record has extra is named | `--record testdata/bundles/v1-balanced/evidence.json --declared testdata/declarations/two-properties.json` → exit 2, `VG-ART-067` naming `demo.fortify` and `demo.stackprot` |
| `--fail-on critical` suppresses every ledger finding and exits 0, and the run prints which findings it suppressed | `--record testdata/records/v1-unbalanced.json --fail-on critical` → exit 0 with `VG-ART-064` printed; `--fail-on high` → exit 2 |
| A `declares` block in the manifest becomes the declaration in force, and the report says so | `--bundle testdata/bundles/v1-manifest-declared` → exit 0, source `manifest` |
| The fixture builder rebuilds all 23 fixture files byte-identically — 15 records (3 of them a bundle's `evidence.json`), 3 artefacts, 3 manifests, 2 declarations | `node testdata/make-fixtures.mjs`, then `diff -rq` against a copy taken first → the 19 that existed before are unchanged, the 4 new ones are the only additions |
| The clock audit still passes over the enlarged directory, the fixture builder included | `--clock-audit .` → **23 of 24 files, 0 reads, exit 0** (re-measured 2026-09-12; this row read `19 of 20` from an earlier, smaller directory and was left standing beside the row below, which had the right number all along — two readings of one command in one table) |
| The vectors still reproduce and the store validator still self-tests clean | `--self-test` → 22/22 + 8/8, `canon.mjs` agrees on 30, exit 0; `validate-store.mjs --self-test` → 14/14 fired, 3/3 silent, exit 0 |
| The producer's output verifies: `produce` -> `verify --record --declared` exits 0 with **nothing** on the unchecked list, over a [SPEC-INPUT] lane result | `test/produce.test.mjs`, "produce -> verify --record --declared exits 0" |
| Taking one cell out of the lane result makes the same producer, over the same declaration, emit a record that exits 2 with `VG-ART-064` naming the property — and `VG-ART-065` stays silent, so it is the declaration that caught it and not the record disagreeing with itself | same file, "drop one cell and the producer emits a record the verifier refuses" |
| The producer refuses to emit with no declaration, through the API and through the CLI, and no file is written | same file, two cases; exit 4 |
| The alias table's observation vocabulary is the one in `../schema/observation.schema.json`, read from the schema at test time rather than copied | `test/checkpoint-map.test.mjs`, first case |
| The whole suite after the producer: 143 cases, 0 failures | `node --test compiler/evidence/test/*.test.mjs` → exit 0 |
| The clock audit is still clean over the enlarged directory, and the vectors still reproduce | `--clock-audit .` → 23 of 24 files, 0 reads, exit 0; `--self-test` → 22/22 + 8/8, `canon.mjs` agrees on 30, exit 0 |
| The disclosure check reads all four new files rather than skipping any as binary — which is what a stray NUL byte in the source would cost, and is why `SEP` is built from a code point | `check-disclosure-shape.mjs --paths <the four>` → scanned 4, hits 0, skipped 0 |
| The repository-wide packaging check passes over the new files, and the disclosure check is clean over this directory | `check-packaging-invariants.mjs` → exit 0; `check-disclosure-shape.mjs --paths <every file under compiler/evidence>` → 0 hits over 46 files. Run over the whole repository it reports **0 hits over 2,756 files, exit 0** (re-measured 2026-09-12). This row used to say `3 hits and exit 1` in `compiler/eval/lto-window/test/record.test.mjs`; those were the account-name strings §2.20(c)4 records as replaced with placeholders, so the sentence was stale on the day it was written into a table whose premise is that its rows had just been run |

### Measured 2026-12-22: driver records, the path gate, and a key the digest lost

"Before" is the tree at `db6fcbd`, run beside the changed one on the same inputs.
WSL Ubuntu 24.04, node 18.19.1, clang 18.1.3. The rows in the table above were
not run again, except the ones named here.

| Claim | Before | Now |
|---|---|---|
| A copy of `v0-complete` whose `artifact.path` is `../outside`, with the right digest of that file | `VERIFIED_CLEAN`, exit 0, `artifact.sha256` on the checked list | `VG-ART-093`, exit 2, `artifact.sha256` unchecked |
| A `__proto__` key written into a sealed and signed record | the digest did not move and the signature verified | the digest moves, the signature does not verify |
| A real driver record through `verify.mjs` | `UNSUPPORTED`, exit 3, and no other command | `--driver-record` |
| `vgcc -O2 -c wipe.c -o wipe.o` with the real driver, then `--driver-records … --root .` | — | `VERIFIED_CLEAN`, artefacts 1/1, exit 0 |
| The same for `vgcc -O2 wipe.c main.c -o app` | — | `VERIFIED_CLEAN`, exit 0 |
| `vgcc wipe.o main.o -o app` under `failOnIncomplete: false`, where the driver exits 0 | — | exit 3, `/checks/pluginIntegrity/complete is false` |
| The three records in `../driver/test/recorded/two-object-build`, whose object files were not kept | — | the seal and the name hold for all three; exit 3 |
| `-c wipe.c -o ..build/wipe.o`: two leading dots are part of a name, not a step up | — | `VERIFIED_CLEAN`, exit 0 |
| `-fno-stack-protector` where the policy forbids it, under `failOn: critical`: the driver exits 0 | — | `VERIFIED_CLEAN`, and the run lists `VG-CFG-002` from the record |
| `--record <clean> <unbalanced>`, and `--bundle <clean> <another>`: a second name on the line | the second was ignored, exit 0 | exit 3, nothing checked |
| `--record <clean> --declared=x.json`: an option in a spelling this does not have | ignored, exit 0 | exit 3, nothing checked |
| `--self-test` | 22/22, 8/8, 30 agree | the same |
| The whole suite | 150 cases | 241 on Linux, 0 skipped. On Windows 240 and one named skip: that account cannot create a file link |

The second row was a hole in both canonicalisers of this component. `out['__proto__'] = x` on an
ordinary object sets its prototype and adds no member, so the key never reached
the canonical text. No record seen here has such a key, and no digest of a record
without one moved: the vectors and the committed bundles are the check.
`../link-wrapper/lib/canonical.mjs` and `../elf-verifier/lib/canonical.mjs` have
their own copy of the rules and dropped the key too, until 2026-12-23. Each has a
test for it now.

### Measured 2026-12-23: what a verdict used to pass over

"Before" is the tree at `db6fcbd` again, on the same inputs. WSL Ubuntu 24.04,
node 18.19.1, clang 18.1.3.

| Input | Before | Now |
|---|---|---|
| `v0-complete` with a file added to the directory | `VERIFIED_CLEAN`, exit 0 | `VG-ART-086`, exit 2 |
| A bundle sealed by `packages/evidence-bundle`, untouched | exit 0 | exit 0 |
| The same with a file added; with one length changed in `manifest.files` | exit 0 both | `VG-ART-086`; `VG-ART-080` and `VG-ART-084`. Exit 2 both |
| `testdata/bundles/v1-balanced`: two cells `UNOBSERVED`, one property in `unresolved[]` for two more | `VERIFIED_CLEAN`, exit 0 | exit 3, each named |
| `v1-unbalanced.json --fail-on critical` | exit 0 | exit 3: the finding is below the threshold and the unread cells still are not read |
| A name given twice in `evidence.json`, through `--bundle`, `--record`, `--digest`; and in `manifest.json` | exit 0, four times | exit 4, four times |
| `verify.mjs --record testdata/records/v0-finding.json`, started through a linked directory | no output, exit 0 | `VG-ART-053`, exit 2, as without the link |
| `vgcc -O2 -c wipe.c -o ../build/wipe.o` with the policy in `src/`: `--root .`, and `--root src` | — | `VG-ART-093`, exit 2 |
| The same with `--root . --record-root src`; then with one byte added to the object | — | `VERIFIED_CLEAN`, exit 0; `VG-ART-061`, exit 2 |

So these rows of the older tables no longer hold. A balanced v1 record is exit 0
only when every cell was observed. `--fail-on critical` does not turn an unbalanced
one into exit 0. `v1-manifest-declared` is exit 3 and not 0, because its record has
cells nobody read; the declaration in force is still the manifest's. A bundle with
no `manifest.json` is exit 3 and not 0. The other rows were not run again.

Of the 67 bundles then in `test/data/bundle-vectors.json`, the code of earlier the same
day answered 54 otherwise than now, and of the 153 driver records 39. Most were
exit 0.

124 different driver records from real builds with clang 18.1.3, read without
`--root` and with that one gap left out of the count: 44 clean, 23 with a finding,
57 not checked. 50 of them have `checks.propertyObservation`, written by a driver
that was not in this tree then. It is now (2026-12-28), and the 124 were not made again.
Between the earlier code and this one, four answers moved, all four `-o /dev/null`:
`VG-ART-093` before, not checked now.

## Compatibility: what the new schema version cost

Almost nothing, and the "almost" is the part worth reading. `verifyRecord` and
`verifyBundle` had no test in this directory before the ledger was added — the
forty real records in the table above live outside the checkout — so the v0
fixtures under `testdata/` were written **first** and run against `verify.mjs` as
it stood before `ledger.mjs` existed. Those outputs are what
`test/record-v0.test.mjs` asserts, copied rather than predicted:

```
--bundle testdata/bundles/v0-complete                  VERIFIED_CLEAN  checked=7 unchecked=0  exit 0
--record testdata/bundles/v0-complete/evidence.json    checked 5, unchecked 0                exit 0
--record testdata/records/v0-unchecked.json            unchecked: coverage                   exit 3
--record testdata/records/v0-finding.json              VG-ART-053                            exit 2
```

Four probes, and all four are byte-identical after the change. This section used
to say "byte-for-byte unchanged" on the strength of exactly those four, and that
was a claim about `evidence-v0` asserted well past what had been measured. A
fifth probe, which nobody had run, was not unchanged:

```
--bundle <v0-complete, manifest.json = the four bytes `null`>
  before ledger.mjs   VERIFICATION_INCOMPLETE  checked=6 unchecked=1  exit 3
  with ledger.mjs     VERIFIED_CLEAN           checked=6 unchecked=0  exit 0   ← the regression
  now                 VERIFICATION_INCOMPLETE  checked=6 unchecked=1  exit 3
```

The cause was a refactor, not a decision: the manifest had to be read before the
record so that a `declares` block could become the ledger's declaration, and
reading it once moved the `man.evidenceDigest` access out of the `try` that had
been catching it. A manifest of literal `null` had thrown there and landed on
`unchecked`; guarded instead, it landed nowhere, and a cross-check that did not
happen was reported as one that passed. That is the single conflation these exit
codes exist to prevent, and it arrived in the change that added them.

The guard is now on the manifest's SHAPE rather than on which line happens to
throw, which means three more v0 answers moved — deliberately, and only in the
direction of "nobody checked this":

| `manifest.json` holds | before | now |
|---|---|---|
| a JSON object with a matching `evidenceDigest` | exit 0, `manifest.evidenceDigest` checked | unchanged |
| bytes that do not parse | exit 3, `manifest.json` unchecked | unchanged |
| `null` | exit 3, then exit 0 after the ledger landed | exit 3, `manifest.json` unchecked |
| `[]`, `"x"`, `3` | exit 0, silently | exit 3, `manifest.json` unchecked |
| a JSON object with no `evidenceDigest` | exit 0, silently | exit 3, `manifest.evidenceDigest` unchecked |
| nothing (no `manifest.json` at all) | exit 0 | unchanged — an absent document is not an unchecked field |

No v0 fixture, and none of the forty real records, is in any of the moved rows;
what moved is what a v0 bundle with a broken or silent manifest answers, and it
moved from 0 to 3. The same four probes above, plus all five manifest shapes,
are now in `test/record-v0.test.mjs`, so the next refactor of this path is held
to the whole table rather than to the four fixtures that happened to exist.

The one v1-visible difference in the original probe is the point of the whole
exercise: before the ledger, every `evidence-v1` fixture — unbalanced,
observed-only, no-ledger, ledger-disagrees, undeclared — exited **0** from
`--record`, and the bundle path called v1 `UNSUPPORTED`.

## Edits requested in files this lane does not own

Both are in place.

1. The `evidence-v1` fields are `../schema/interfaces.md` §5.1, since 2026-12-23.
   It names `checkpoint-map.mjs` as the mapping between the two checkpoint
   vocabularies. It does not ask a producer to record which rows it used; that is
   this component's own rule.
2. `packages/evidence-bundle` writes a `declares` block into the manifest
   (`seal-bundle.mjs --declared`), inside what `bundleDigest` covers. `--bundle`
   reads it and prefers it to the record's own copy.

`--declared <file>` takes a standalone `evidence-declaration-v1` document. Two are in
`testdata/declarations/`, and both are read by tests: `four-properties.json` is
WIDER than the records it is pointed at, so it exercises "the record does not
declare X"; `two-properties.json` is NARROWER, so it exercises the other branch,
"the record declares X, which the declaration does not". It was committed with
nothing reading it, which left that second branch untested on the `--declared`
path.
