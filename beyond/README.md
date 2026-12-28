# beyond/

VibeGuard Compiler watches one compilation at a time. For each property it is
asked about, it can say whether the property was still present when a given
pass finished, and it records what each compiler invocation wrote. What it
cannot see is everything a build does that does not go through the compiler:
a script that copies a prebuilt object into the tree, a post-link step that
patches the binary, a compile that bypasses `$CC`, a package that picks up a
stale file, a deployment of something other than what was verified.

`beyond/` answers those questions from the outside. It reads the compiler's
records instead of re-deriving them, compares them with what the build actually
left on disk, follows the artifacts into a package and a deployment, and writes
one document that puts every layer's answer in the same shape.

```
compile   PropertyObserver log  ─┐
build     driver records + tree  ├─ unify ─► beyond-unified-v0 (one verdict, one exit code)
package   tar or directory       │
deploy    the deployed files    ─┘
```

Licence: MIT, as for the rest of the repository outside `compiler/`.

## Commands

```bash
# Run a build with CC/CXX set to the drivers' C and C++ entry points, and
# classify every artifact it created or modified.
node beyond/cli/beyond.mjs observe --root TREE --records EVIDENCE/driver --cc DRIVER_C --cxx DRIVER_CXX \
  --out build.json -- sh build.sh

# Is every ELF/archive in the package one the build layer explained?
node beyond/cli/beyond.mjs package --build build.json --package release.tar --out package.json

# Are the deployed files byte-identical to explained artifacts?
node beyond/cli/beyond.mjs deploy-verify --build build.json --package package.json --deployed /srv/app/app --out deploy.json

# One document. --observer-log adds the compile layer for one property.
node beyond/cli/beyond.mjs unify --build build.json --package package.json --deploy deploy.json \
  --observer-log observer.tsv --property ir.wipe-effect --target-fn handle_request --control-fn wipe_kept \
  --out unified.json
```

`DRIVER_C` and `DRIVER_CXX` are the two entry points in the driver's `cli/`
directory. Without `--cc`/`--cxx`, `observe` leaves `CC`/`CXX` as the build
has them, which suits builds that already call the drivers. Either way,
`build.json` records what was set, under `command.injected`. The build's own
output goes to stderr, so without `--out` the
document is the only thing on stdout. The record directory and the `--out` file
are excluded from the snapshot when they sit inside the tree.

## Exit codes

The same as compiler/schema/interfaces.md §7. Every command writes a document,
and its exit code never says more than that document does.

| exit | verdict | meaning here |
|---|---|---|
| 0 | `VERIFIED_CLEAN` | every artifact explained, every layer looked at something |
| 2 | `FINDINGS_PRESENT` | an artifact nothing explains, a packaged file no build produced, a lost compile-layer property |
| 3 | `VERIFICATION_INCOMPLETE` | nothing to look at, a refused record, a failed build, an unreadable deployment, a compile reading without a surviving control |
| 4 | `EVIDENCE_MISMATCH` | the bytes on disk are not the bytes the evidence describes |
| 1 | — | this tool could not do its job: a missing input, a bad argument, or a unified document that failed its own schema |

`unify` takes the worst layer, in the order `EVIDENCE_MISMATCH` >
`FINDINGS_PRESENT` > `VERIFICATION_INCOMPLETE` > `VERIFIED_CLEAN`. A document
with no layers at all is `VERIFICATION_INCOMPLETE`, never clean.

## How the build layer decides

`observe` takes a snapshot of the tree, runs the build, and takes another.
An artifact is recognised by its bytes, not by its name. It is an ELF
relocatable, executable, shared object or core file, or an `ar` archive. Each
artifact the build created or modified gets exactly one explanation state:

| explanation | when | property state of `beyond.artifact-explained` |
|---|---|---|
| `EXPLAINED` | a verified record lists this path with these bytes, and the record exited 0 | `PRESENT` |
| `EXPLAINED_INCOMPLETE` | records list these bytes, but every such record exited non-zero | `PRESENT` |
| `CHANGED_AFTER_BUILD` | records list this path, but none of them with these bytes | `LOST` |
| `UNEXPLAINED` | no verified record lists this path | `ABSENT` |

The property states are the six of compiler/schema/interfaces.md §3, and
`beyond/` adds none of its own.

A record explains nothing until it passes three checks: `component` is
`driver`, `recordVersion` is `compiler-evidence-v0`, and its `evidenceDigest`
equals the digest re-derived from its own content by `rederiveDigest`, which
is imported from compiler/evidence/verify.mjs and not reimplemented. A record
edited after it was sealed is refused (`BEYOND-BLD-004`) and explains nothing.

Findings: `BEYOND-BLD-001` unexplained (high), `-002` changed after build (high),
`-003` explained only by a non-zero record (medium), `-004` refused record
(medium), `-005` build command failed (high).

## The unified document

[schema/unified.schema.json](schema/unified.schema.json). Every observation
carries the same eleven fields whatever layer produced it, plus `layer`. A
field that does not apply is `null`, never omitted:

`propertyId`, `propertyState`, `delta`, `sourceAnchor`, `artifactLocation`,
`causeStage`, `toolIdentity`, `evidenceDigest`, `coverage`, `confidence`,
`explanationState`.

`unify` validates the document against the schema before writing it, using
compiler/driver/lib/jsonschema.mjs. If the document fails its own schema, it is
not written, and the exit code is 1.

The compile layer reads one PropertyObserver log per property. It reports
`NOT_OBSERVED` instead of `LOST` in each of these cases:

- the log has no records;
- the subject itself was not observed;
- the subject's name did not resolve to a defined function in the module;
- the control did not survive.

A reading counts as a finding (`BEYOND-CMP-001`) only when the control
survived, the subject is `LOST` or `ABSENT`, and the property is of a kind
that is violated by its effect being missing (`must-survive`,
`must-be-configured`). Readings for any other kind are carried and not
judged, and that layer is `VERIFICATION_INCOMPLETE`.

## Measured

On 2026-12-11, under WSL Ubuntu 24.04 with clang-18 18.1.3, a two-file C
program was built through the real C driver, passed as `--cc`. The build ran
three invocations: compile `target.c`, compile `main.c`, link `app`.
There were four variants of the build script:

| build | observe exit | verdict | what the layer said |
|---|---|---|---|
| as written | 0 | `VERIFIED_CLEAN` | `target.o`, `main.o`, `app` all `EXPLAINED` |
| `printf X >> app` after the link | 4 | `EVIDENCE_MISMATCH` | `app` `CHANGED_AFTER_BUILD` |
| `main.c` compiled with `clang-18` directly | 2 | `FINDINGS_PRESENT` | `main.o` `UNEXPLAINED` |
| the append, then the link record's digest field rewritten to the new bytes | 2 | `FINDINGS_PRESENT` | record refused (`BEYOND-BLD-004`), `app` `UNEXPLAINED` |

The same clean build was then taken further. `package` on a tar of `app` gave
`VERIFIED_CLEAN`. `deploy-verify` on the built `app` gave `VERIFIED_CLEAN`.
`deploy-verify` on the appended `app` from the second variant gave
`EVIDENCE_MISMATCH` (`BEYOND-DEP-001`, critical). `unify` over the clean layers
gave `VERIFIED_CLEAN` with 5 observations.

The three records from the clean build are kept, unedited, in
[compiler/driver/test/recorded/two-object-build/](../compiler/driver/test/recorded/two-object-build/).
Three PropertyObserver logs are in [test/data/observer/](test/data/observer/).
The suite reads both (`node --test beyond/test/*.test.mjs`, 34 tests as of
2026-12-23). Nothing in it builds anything.

**One measurement that shaped the reader.** When these runs were made, the driver
marked every link-only invocation `/checks/pluginIntegrity/complete: false`,
because a link compiles nothing and so gave it no pass pipeline to check. Under a
policy with `verification.failOnIncomplete: true` the link exited 3, and a
`set -e` build stopped there. The first run of the post-build variant above ended
at the link, before the append ever ran. The variants were therefore measured
with `failOnIncomplete: false`. Since 2026-12-22 the driver reads the inputs, and
a link of native objects is complete; a link that holds LLVM bitcode is still
marked, so the case below still arises. The reader does not overrule a record's
policy: a record that exited 0 explains its artifacts. It also does not hide what
the policy let through. Every claim carries `incompleteChecks`, and the explaining
record's list appears in `explainedBy[].incompleteChecks` in the build layer.

## What this does not establish

- **Who wrote a record.** The digest check proves integrity, not authenticity.
  Someone who can write to the evidence directory can also write a record that
  is consistent with itself. This reader does not check signatures. To find out
  who asserted a record, sign it with
  `compiler/provenance/tools/sign-evidence.mjs` and check it with
  `compiler/provenance/tools/verify-signature.mjs` and a key you already trust.
  A signature beside its record is not read as a record. One whose record is gone
  is reported as refused, because what that record explained is gone too.
- **That one record is right on its own.** This layer holds the files a build
  left against every record. To hold one record against the files it names, use
  `compiler/evidence/verify.mjs --driver-record <file> --root <dir>`. That check
  reads more than this one does: `incompleteChecks` here lists only a
  `complete: false`, and a driver record writes some unfinished checks as counts.
- **What happened outside `--root`.** The snapshot covers one tree. A build
  that writes outside it, or a record whose artifact path resolves outside it,
  is not seen.
- **Anything about artifacts the build did not touch.** Pre-existing artifacts
  are inputs. They are listed in `untouchedArtifacts`, and they are not judged.
  Which of them a link consumed is a question for compiler/link-wrapper.
- **Where a deployed file lives.** `deploy-verify` matches by bytes, and the
  path in the document is the basename of what it was given. Two deployed files
  with the same name in different directories are reported under one name.
- **Package formats beyond tar and plain directories.** A tar is unpacked with
  the system `tar`. Zip, deb, rpm and OCI images are not read.
- **What runs.** There is no runtime verifier, no provenance graph across
  builds, and no signing. A clean document says what was on disk at observation
  time. It says nothing about what a host later executes.
- **Cost on large trees.** Each snapshot hashes every file in the tree, and
  `observe` takes two. Its time on a large tree has not been measured.
