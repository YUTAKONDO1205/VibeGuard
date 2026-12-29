# @vibeguard/evidence-verifier

Checks an evidence-carrying artefact bundle: do the files in this directory
agree with each other, and does the record agree with the artefact it names? It
also checks the record a compiler driver writes beside a build, which is a
different document and has its own command.

```sh
node bin/verify-bundle.mjs --bundle  out/wipe/     # one bundle
node bin/verify-bundle.mjs --bundles out/          # every bundle under a root
node bin/verify-bundle.mjs --bundle  out/wipe/ --declared plan.json
node bin/verify-driver-record.mjs --records evidence/driver/ --root src/
node bin/verify-driver-record.mjs --records evidence/driver/ --root . --record-root src/
node bin/check-contract-copies.mjs                 # all copies of each contract agree
node bin/check-fence.mjs                           # are these packages fenced?
npm test -w @vibeguard/evidence-verifier
```

Exit codes are the shared ones: **0** clean, **2** findings at or above the
threshold, **3** the run could not be completed, **4** a record or manifest that
cannot be canonicalised at all, a document that gives a name twice in one object,
or a driver record that is not the one that was sealed. Three is never conflated
with zero — that is the code that keeps "we did not look" from being reported as
"it is clean". A finding below `--fail-on` does not hide it: if anything was left
unchecked, the answer is still 3.

## What it cannot do — read this before the rest

**A bundle that was REGENERATED is not detected, and cannot be by any amount of
hashing.** Every digest in a bundle is computed from the bundle's own contents,
so a bundle rebuilt from different inputs is internally consistent and verifies
clean — correctly, given the question being asked. Anyone who can write the
bundle directory can write a bundle that passes.

There is a test called *"a REGENERATED bundle verifies CLEAN — this is the
limit, not a bug"*. It takes the real artefact bytes, writes a **new record
claiming the security property survived**, seals it properly, and asserts the
verifier reports `VERIFIED_CLEAN`. It does. A limit stated in a README is a
limit people skim; a limit with a passing test next to it is one they remember.

Closing it needs three things this package does not have: a detached signature
over the canonical text (the same bytes the digest is taken over, so "the
signature verifies" and "the digest matches" cannot come apart), a way to
distribute the public half, and a decision about who holds the private half.
Until then this is **modification** detection, not tamper detection.

Smaller limits, also reported in every result and printed by the CLI on every
run:

- a change confined to **insignificant whitespace in `manifest.json`** is not
  detected. The manifest commits to its canonical *meaning*, and a file cannot
  commit to its own bytes. Every other file in the bundle is covered
  byte-for-byte. Measured: with a single-bit flip there is in fact no such
  change — JSON's only whitespace is space, tab, LF and CR, and flipping the low
  bit of any of them produces a character `JSON.parse` refuses — so the sweep in
  `test/reject-one-byte.test.mjs` rejects **every** byte of the manifest. The
  branch is still there so the claim is exact rather than lucky;
- the record's **internal semantics** — the confidence table, the stage table,
  coverage against `states[]`, the recorded command line — are the toolchain-side
  verifier's job and are not re-checked here. A record with no command line is
  exit 3 there and can be clean here. This package checks the *binding*, and the
  ledger of an `evidence-v1` record. What the record itself says it did not look
  at is carried into the answer, in either version;
- a ledger held against **no outside declaration** is held against a list the
  bundle carries itself. A property dropped from every place it was mentioned
  leaves books that balance;
- a path is checked **before** the file is read, not while it is. A file swapped
  in between is not seen, and neither is a hard link to a file outside: it looks
  the same as a file that was always there.

## What it does check

| Id | Condition |
|---|---|
| `VG-ART-050` | the record's `evidenceDigest` does not seal the record |
| `VG-ART-060` | the artefact the record names is not in the bundle |
| `VG-ART-061` | the artefact's bytes do not hash to what the record says |
| `VG-ART-062` | the manifest names a different `evidenceDigest` |
| `VG-ART-063` | a file is reached through a symbolic link |
| `VG-ART-064` | a planned (property, checkpoint) is in none of the ledger's four accounts |
| `VG-ART-065` | the tally written in the record is not the recomputed one |
| `VG-ART-066` | a property is reported that nobody declared |
| `VG-ART-067` | the record's own declaration is not the one in force |
| `VG-ART-068` | a state is reported at a checkpoint not planned for that property |
| `VG-ART-080` | `bundleDigest` does not match the manifest it seals |
| `VG-ART-081` | the manifest's two copies of `evidenceDigest` disagree |
| `VG-ART-082` | the manifest lists no files, so it commits to nothing |
| `VG-ART-083` | a file the manifest lists is missing from the bundle |
| `VG-ART-084` | a listed file's length differs — truncated or extended |
| `VG-ART-085` | a listed file's content differs |
| `VG-ART-086` | the bundle holds a file the manifest does not list |
| `VG-ART-087` | the manifest and the record name different artefacts |
| `VG-ART-088` | a measurement's control did not hold: its count is zero, or `controlHeld` is `false` |
| `VG-ART-089` | a verdict and its effect count disagree on zero-versus-nonzero |
| `VG-ART-090` | a state name outside the six-state vocabulary |
| `VG-ART-091` | `REINTRODUCED` with no preceding loss in the same history |
| `VG-ART-092` | `contextDigest` does not match the context it commits to |
| `VG-ART-093` | a path is not a plain relative one, leaves the bundle or the root, or is listed twice |
| `VG-ART-094` | a driver record's file name carries another record's digest |
| `VG-ART-095` | a driver record contradicts itself |
| `VG-ART-096` | the run a driver record describes did not end clean |
| `VG-ART-097` | a driver record reports a must-survive property as gone |

050 to 068 and 093 to 097 name conditions the toolchain-side verifier also
names, and the ids are the same on purpose: one condition, one id. Two ids for
one condition produces a report that has to be read twice to notice it says one
thing. The band of this package starts at 080 because 050–069 is the toolchain's
record-internal band and 070–079 was already in use elsewhere in this namespace.

A field nobody could check is **not** a field that passed: an unchecked field
puts the verdict at `VERIFICATION_INCOMPLETE`, not `VERIFIED_CLEAN`.

### Every path is input

The bundle is written by the party being checked, and so is every path in it. A
manifest that listed `../outside.txt` with the right digest of that file used to
verify clean, because the paths were joined to the bundle directory and read.

A path is now looked at twice before a file is opened. The **spelling**: no
`..`, no `.`, no empty segment, no segment of only dots and spaces, no
backslash, no drive letter, not absolute, nothing listed twice. (Windows drops
dots and spaces from the end of a name, so `.. ` can be `..` there. A name that
only starts with dots, `..build`, is a name.) The rules are the same on every
platform, so a bundle cannot be fine on one machine and an escape on another.
Then the **filesystem**: every component on the way down is examined, and a link
is refused even when it points back inside. A path that is refused is reported
and its file is not read.

What is on the disk and not in the manifest counts as well. A link, a pipe or a
device that no entry lists is `VG-ART-086`, like any other unlisted file. So is
a file whose name is not UTF-8: no manifest can name it, and once decoded it can
look like a name that is listed. When `manifest.json` or `evidence.json` itself is
a pipe or a directory, it is not opened and the exit is 3.

### A name written twice

`{"exitCode": 2, "exitCode": 0}` is one document with two readings. `JSON.parse`
keeps the last value, another reader may keep the first, and the digest is taken
over what was kept. A record, a manifest or a `--declared` file with a repeated
name in any object is therefore exit 4, before anything else in it is read
(`src/json-text.mjs`). Two spellings of one name, `"a"` and `"\u0061"`, are the
same name.

Bytes that are not UTF-8 are read as one replacement character by a decoder, so
several files would read as the text that was sealed. Such a file is not JSON
here: it is not checked, exit 3.

## `evidence-v1` and its ledger

A record says `evidence-v0` or `evidence-v1`. Anything else is `UNSUPPORTED` and
exit 3.

An `evidence-v1` record carries a ledger. For each property and each checkpoint
it was planned at, the record has to say one of four things: present, absent,
unobserved, or unresolved with a reason. Accepting the version without checking
that would be worse than refusing it, so `src/ledger-audit.mjs` checks it, with
code written from the rules and not from the toolchain's reader.

**The list of what was planned should not come from the record.** The strongest
source available is used, and the output names it:

1. `--declared <file>`, an `evidence-declaration-v1` document the caller names;
2. the `declares` block of the bundle's manifest;
3. the record's own declaration.

With only the third, a producer that forgot a property everywhere produces books
that balance.

A ledger can balance over a cell nobody looked at. These are listed as unchecked,
and the exit is 3:

- a cell that is `unobserved`, whatever counts stand beside it, or `unresolved`;
- an `unresolved[]` entry that settles no planned cell, or names one the record
  also has a reading for;
- a cell whose `state` and `verdict` do not say the same thing, or whose verdict is
  not `PRESENT` or `ABSENT`;
- a property with no usable id, or a cell with no usable checkpoint or state;
- a verdict on a measurement that was broken. A cell that does not say whether it
  was rests on its control, as `schema/interfaces.md` section 3.1 has it;
- a property listed with no states;
- a `coverage.observed` below `coverage.planned`, or one of the two missing.

All but the second are asked of an `evidence-v0` record too. There every
`unresolved[]` entry counts, because there is no plan to place it in.

A control that did not hold (a count of zero, or `controlHeld: false`) is
`VG-ART-088` and exit 2. The cell is listed as unchecked as well, so `--fail-on
critical` makes it exit 3 and not 0. That is about a cell that gives a verdict. One
that says itself that nobody looked is unchecked and no more, whatever its counts:
a control of zero is a reason not to have looked.

Until 2026-12-23 the toolchain-side verifier answered clean for some of these
records. It leaves them open now as well, and the shared `bundle-vectors.json` is
what holds the two to one answer.

If accounts were declared and the record says `evidence-v0`, the ledger is
reported as unchecked. Otherwise relabelling a record would switch the check off.

## The record a compiler driver writes

`bin/verify-driver-record.mjs` reads the JSON documents a compiler driver leaves
beside a build. They have `recordVersion` and no `schemaVersion`. A document with
both, or a version not in `DRIVER_RECORD_VERSIONS`, is `UNSUPPORTED` and exit 3.
A new version is added there after someone has read what changed in it. A new
*field* does not need that: it is listed as "not read" when it appears at the top
level or in `build`, `checks`, `checks.properties` or
`checks.propertyObservation`. A new field in another block is not listed.

The paths in such a record are relative to a directory the record does not name.
`--root` names it. Without `--root` no file is compared and the exit is 3.

The driver writes them relative to the directory of its policy. A build in a
sibling directory is therefore recorded as `../build/hello.o`. With `--root`
alone that is `VG-ART-093`, critical, exit 2: following it would let the record
choose a file outside the root. `--record-root` (2026-12-23) separates the two
questions. It names the directory the paths start from, and `--root` still names
the one they have to end in:

```sh
node bin/verify-driver-record.mjs --records tree/evidence --root tree --record-root tree/src
```

Both are the caller's. `..` is read at the front of a path only. After a name, or
when the result is outside `--root`, the path is refused as before, and so is
every other spelling listed above. No link may be on the way, down or up.

That rule is about the paths in the record. The directories on the command line
are the caller's own words: a `--root` or a `--records` that is a link is
followed. A record file that is itself a link is not read, exit 3. The
toolchain-side verifier refuses all of these with exit 2, so the two answers
differ there.

An output of `/dev/null` is recorded as `../../dev/null` with no bytes. Nothing
was kept that could be compared, so it is "not checked" with that reason, with or
without `--record-root`. With a length or a digest beside it, it is a path that
leaves the root like any other.

**What clean means.** All of these:

- the digest re-derives, and the file is named after it when it has such a name;
- every artefact the record lists is under `--root` with those bytes;
- the record's own `exitCode` is 0, and nothing beside it contradicts that. An
  `exitCode` of 0 beside a compiler outside the pin set, a pin mismatch, a property
  nobody can answer for, a compiler that was killed or did not start, or more
  plugin findings than findings is `VG-ART-095`. So is a list whose length is not
  the count beside it, whatever the `exitCode`;
- nothing in the record says a check did not finish. A `complete` that is anything
  but `true` says so. The driver writes some of those as a count, so the counts
  are read too, and a field the answer rests on that is missing or of the wrong
  type is also "not checked". `context` is left out, because it is outside the
  digest;
- `checks.propertyObservation` has an answer for every property the policy
  requests; see below;
- the record does not report a must-survive property as gone. Until 2026-12-29 the
  driver let such a build through under `failOn: critical` when its fallback had
  brought the property back in a second file, because that finding was `high`. Here it
  is `VG-ART-097` and exit 2. A caller who shares that threshold passes `--fail-on
  critical`; the loss is printed and the exit is 0;
- `checks.fallback`, when it is there, has a usable reading of each property it
  lists. `lost`, `still-lost`, `restored` and a block that ends in `reject` are a
  loss (097): `restored` is the fallback build, and the build as it was
  configured had lost the property. Where a row has a reading of the machine code,
  that reading decides, as it does in the driver: `ABSENT` in the IR beside `PRESENT`
  in the code is not a loss (it was called one until 2026-12-28), and `LOST` in the IR
  beside it is "not checked". A row marked `unusable`, a word this package
  does not know, `no-loss` over an empty list and a machine-code reading whose
  control fell are "not checked". `not-applicable` is neither.

**What clean does not mean.** `checks.properties` can say
`all-requested-reachable`. That is a catalogue lookup: an extractor exists for
each property the policy names. It does not say one ran, and it does not say a
property holds in the artefact. Every run prints that sentence, and the JSON
output carries `propertiesCheck.propertyHolds: "NOT_ESTABLISHED"`. If the record
holds an observation of the artefact in a place this package does not know, the
output says it was not read.

Nor does it mean that the driver found nothing. Any other finding below the
recorded policy's own threshold, a required flag that was missing for example,
leaves the exit at 0. All of the record's findings are printed on every run, with
what `checks.fallback` read, and are in the JSON as `recordFindings` and
`fallback`.

**What the driver read.** `checks.propertyObservation` is the driver's own reading
of each requested property. This package does not open the artefact, so it quotes
that reading and does not repeat it: one line per property with its state and its
reader, and never "holds". What it checks is what the block says about itself
(`src/property-observation.mjs`, added 2026-12-23):

| The block says | Answer |
|---|---|
| `LOST`, for the property or for any source, function or span below it | `VG-ART-097`, exit 2, also when the driver exited 0 |
| `PRESENT`, and the control behind it held | clean, quoted |
| `ABSENT` with `controlHeld: null` and no units, or `NOT_APPLICABLE`: the driver's words for "nothing was there to read" | clean, and the line gives the driver's reason and says it is no pass for the property |
| `ABSENT` in any other shape, or in one function | not checked, exit 3 |
| `NOT_OBSERVED`, `REINTRODUCED`, a control that fell, `PRESENT` in a source and in none of its functions, a requested property it does not mention, a source of the command line it does not mention, `attempted` or `complete` not `true`, a shape this package cannot read | not checked, exit 3 |
| `satisfied` that is not `true` for `PRESENT` and `false` for the rest, `counts` that disagree with the lists, a source that is not on the command line | `VG-ART-095`, exit 2 |
| a deferred property | the exit does not change, and every run prints a line for it |
| nothing, because there is no block, and the policy requests properties | not checked, exit 3 |

The driver writes a loss as `LOST` and never as `ABSENT`. An `ABSENT` with a
control or a function beside it is therefore a shape nobody here can read, and
not a loss.

**A deferred property is one this record says nothing about.** The driver leaves
it to another component, or to the step that generates code, and exits 0. The
line names who reads it and why, and ends with "This record says nothing about
it". The JSON has the same in `propertyObservation.deferred[].readBy`. Nothing
here looks for the other component's answer.

A policy that requests none needs no block. **A driver from before 2026-12-28 does not
write the block**, so a record it made under a policy that requests a property is exit 3
here. Such a record used to be clean. It is exit 3 also when all it requested is a
`must-be-configured` property: a driver that has the block writes it for those too,
and without it nothing says they were left to somebody.

An absolute path in the record is not looked for. The toolchain-side verifier
reports one (`VG-ART-051`), so it can refuse a record that is clean here.

| Exit | Driver records |
|---|---|
| 0 | every record is clean |
| 2 | a changed or missing artefact, a path that leaves the root, a run that did not end clean, a record that contradicts itself, a property the driver read as lost |
| 3 | no `--root`, an unfinished check, a property nobody read, a missing or unusable field, an output that is not listed or went to the null device, an unknown version, a file that does not parse, a signature whose record is not there, an empty directory, an argument the command does not know |
| 4 | the digest or the file name disagrees with the record, or its text gives a name twice. Nothing else is read from it |

A record for a step that only links is exit 3 when the driver wrote
`checks.pluginIntegrity.complete: false` in it. This package does not make an
exception for it. Where the driver writes `true`, the record gets the same answer
as any other.

`--records` reads a directory that also holds signatures. A file is one when it is
named `*.sig.json` and its `sigVersion` says so; the name alone would let a record
leave the scan. It is listed and not checked, because this command holds no key,
and it does not change the exit code. One whose record is not in the directory is
exit 3. Any other `.json` file is read as a record.

**A driver record inside a bundle is not supported.** Sealing a bundle sets
`context` and `artifact` in the record it holds. That would change a driver
record's digest, which is also its file name and what a signature over it would
cover. The generator refuses such a record, and `verify-bundle` answers
`UNSUPPORTED` and names the other command.

## Why this does not import the generator

One line would do it, and it would make every check here vacuous: two sides that
share an implementation agree by construction, so "the digest matches" would
mean "the same function was run twice", which is true of a correct record and of
a broken one alike. The toolchain workspace made the same decision for the same
reason.

`src/rederive.mjs` is therefore a **fourth** independent implementation of the
canonicalisation rules, in a fourth shape: two-phase — validate the whole tree
collecting every violation with its path, then emit — where the generator next
door is a single-pass iterative emitter. It uses `JSON.stringify` for string
literals where the generator hand-rolls the escaper, so the vectors covering
control characters, astral planes and combining marks compare two genuinely
different escapers.

The only thing the two sides share is the **contract**: `digest-vectors.json`,
`ledger-vectors.json` and, since 2026-12-23, `driver-record-vectors.json` and
`bundle-vectors.json`, vendored here as well, byte for byte. The second holds 35
records with the ledger answer each must get. The third holds 161 driver records
and 6 directories of them, and the fourth 68 bundles, with the exit code
and the finding ids each must get. The test suite runs all of them.

For the digests, both sides reproduce all 22 vectors and refuse all 8 must-fail
inputs, and both verifying commands check that before they read a bundle or a
record — an uncalibrated canonicaliser cannot tell a bad record from
its own bug, and it will report the second as the first with a critical severity
attached. A calibration failure exits 3, not 2: there are no findings, only a
broken tool.

### Keeping the copies honest

`bin/check-contract-copies.mjs` asks git for everything that would reach a
commit, keeps every file with the name of one of the four contracts wherever it
lives, and requires all copies of each to agree. The contracts are counted
separately, so one that agrees does not answer for another. It
names no directory, so it covers the toolchain copy without pointing at it —
which matters, because a quoted path into that directory would itself be a
boundary violation. Fewer than two copies is a failure: "all copies agree" is
trivially true of one copy and of none. A copy that cannot be read is exit 3, also
when the others agree. Until 2026-12-23 it was only listed as skipped.

Measured 2026-08-07: `inputs=3 checked=3 skipped=0`, all three agreeing on
`c859dc00…`.

Measured 2026-12-22: the same for `digest-vectors.json`, and for
`ledger-vectors.json` `inputs=2 checked=2 skipped=0`, both on `5d294379…`.

Measured 2026-12-23: the same for both, and `inputs=2 checked=2 skipped=0` for
each of the two new ones: `driver-record-vectors.json` on `9140cb06…` and
`bundle-vectors.json` on `8f42cf52…`.

## Are these packages fenced out of the shipped bundles? — 2026-08-07: NO; 2026-12-22: yes

Measured 2026-12-22: `inputs=2 checked=2 skipped=0`, both packages on both
lists, exit 0. The two entries asked for below have been added since. The rest of
this section is the state as this package was written.

`bin/check-fence.mjs` reads the packaging invariants script and reports whether
both packages appear in `CLI_ONLY_PACKAGES` and `CLI_ONLY_PATH_TOKENS`. It
parses those two array literals rather than grepping the file, because that file
is mostly commentary and several comments discuss which packages are CLI-only; a
substring match would report a fence that does not exist, which is worse than
reporting none.

Measured 2026-08-07, and this is the state as this package was written:

```
inputs=2 checked=2 skipped=0
NOT FENCED @vibeguard/evidence-bundle    — missing from CLI_ONLY_PACKAGES and CLI_ONLY_PATH_TOKENS
NOT FENCED @vibeguard/evidence-verifier  — missing from CLI_ONLY_PACKAGES and CLI_ONLY_PATH_TOKENS
exit 2
```

**A new package under `packages/` is not automatically fenced.** The toolchain
README says so in as many words, and the probe confirms it: the load-bearing
import-boundary invariant works from a list of names, and a package that is not
on the list is not looked for. The bundle-leak probe is name-based too. Nothing
else stands in the way — the workspace glob already includes these packages, so
they install and resolve like any other.

The remedy is two entries in one file, and that file is not this package's to
edit:

```
scripts/check-packaging-invariants.mjs
  CLI_ONLY_PACKAGES    += '@vibeguard/evidence-bundle', '@vibeguard/evidence-verifier'
  CLI_ONLY_PATH_TOKENS += 'evidence-bundle', 'evidence-verifier'
```

The test suite asserts that the **probe** works, in both directions, against
sources it writes itself — and asserts that it can still find its subject in the
real file. It deliberately does **not** assert today's answer: a test asserting
"fenced" would be red until somebody else changes that file, and one asserting
"not fenced" would go red the day they do. A test that breaks when the bug is
fixed is worse than no test. The live answer comes from `npm run check:fence`.

## Counting contract

Every runner prints `inputs=N checked=N skipped=S` on every path, including the
failing ones, and exits non-zero when `N` is zero unless `--allow-empty` was
passed. Skipped cases are listed by name. A missing prerequisite fails rather
than skipping — `check-contract-copies` without a git checkout exits 3 with the
reason, it does not report agreement.

With `--bundles`, a directory is a bundle when it holds `evidence.json` or
`manifest.json`, so one that lost its record stays in the count. Directories that
hold neither are named on a line of their own and do not change the exit code.

An argument the command does not know, an option given twice and a `--fail-on`
that is not a severity stop the run with exit 3. They used to be dropped:
`--record dir/*.json` checked the first record and exited 0, and
`--declared=plan.json` ran without the declaration.

An **empty bundle directory** gets the same treatment inside `verifyBundle`
itself: it is `VERIFICATION_INCOMPLETE` with the error *"contains no files … a
different answer from verified"*, never `VERIFIED_CLEAN`.

## Running time

The one-byte sweeps are exhaustive rather than sampled: every byte of the
artefact, of `evidence.json` and of `manifest.json` is flipped and re-verified.
That is about 2,900 full verifications, measured at roughly 36 s on the Windows
development machine and expected to be several times faster on Linux. It is the
strongest form of the claim and it is why the suite is not instant.

## Measured 2026-12-22

Records and artefacts from the real writers: one file compiled and linked with
the driver (the last row is another build), and one `evidence-v1` record from the toolchain's producer, sealed
with the generator next door. "Before" is this package without the changes of
this date.

| Case | Before | Now |
|---|---|---|
| bundle whose manifest lists `../outside.txt` with the right digest | `VERIFIED_CLEAN`, exit 0 | `VG-ART-093`, exit 2 |
| sealed `evidence-v1` record, two planned cells, both reported | `UNSUPPORTED`, exit 3 | `VERIFIED_CLEAN`, exit 0 |
| the same with one cell left out, `--declared` | `UNSUPPORTED`, exit 3 | `VG-ART-064`, exit 2 |
| driver record of the compile, `--root` | no command for it | `VERIFIED_CLEAN`, exit 0 |
| the same without `--root` | no command for it | exit 3 |
| the same after one byte was added to the object file | no command for it | `VG-ART-061`, exit 2 |
| the same with one digested field edited | no command for it | `VG-ART-050`, exit 4 |
| driver record of the link, `--root` | no command for it | exit 3, `pluginIntegrity` did not finish |
| driver record of a second file, compiled under `failOn: critical`, in which the driver's test observer read a property as lost | no command for it | `VG-ART-097`, exit 2 |

The same day, on bundles made with the test fixtures and read on Linux:

| Case | Before | Now |
|---|---|---|
| `evidence-v0` record, one cell `UNOBSERVED` with `effect: 0, control: 1` | `VERIFIED_CLEAN`, exit 0 | exit 3 |
| an unlisted file whose name is not UTF-8, beside a listed name it decodes to | `VERIFIED_CLEAN`, exit 0 | `VG-ART-086`, exit 2 |
| `evidence.json` is a pipe | did not end; stopped after 10 s | exit 3 |
| `--bundles` over a good bundle and a changed one without its `evidence.json` | `inputs=1`, exit 0 | `inputs=2`, exit 2 |

## Measured 2026-12-23

On Windows, with records from the test fixtures. "Before" is this package as the
two tables above left it. Those tables were not measured again.

| Case | Before | Now |
|---|---|---|
| `"exitCode": 2` written in front of the `"exitCode": 0` of a sealed driver record | `VERIFIED_CLEAN`, exit 0 | exit 4 |
| the same with `schemaVersion` in a bundle's `manifest.json` | `VERIFIED_CLEAN`, exit 0 | exit 4 |
| `"__proto__": 1` added to a sealed driver record | `VERIFIED_CLEAN`, exit 0 | `VG-ART-050`, exit 4 |
| the same in `manifest.json` | `VERIFIED_CLEAN`, exit 0 | `VG-ART-080`, exit 2 |
| `propertyObservation` says `LOST`, `exitCode` is 0 | `VERIFIED_CLEAN`, exit 0 | `VG-ART-097`, exit 2 |
| `propertyObservation` says `NOT_OBSERVED` | `VERIFIED_CLEAN`, exit 0 | exit 3 |
| a property is requested and there is no `propertyObservation` | `VERIFIED_CLEAN`, exit 0 | exit 3 |
| `exitCode` 0 beside a pin mismatch, a compiler outside the pin set, an unanswerable property, or more plugin findings than findings (four records) | `VERIFIED_CLEAN`, exit 0 | `VG-ART-095`, exit 2 |
| output in `../out`, `--root` alone | `VG-ART-093`, exit 2 | the same |
| output in `../out`, with `--record-root` | no such option, exit 3 | `VERIFIED_CLEAN`, exit 0 |
| `--records` on a directory with a signature beside its record | exit 3 | `VERIFIED_CLEAN`, exit 0 |
