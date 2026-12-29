# artefact verifier — the `VG-ART` block, from this side of the boundary

`README.md` next to this file documents the *introduction analysis*: something
appeared in the artefact, which permitted origin put it there. This is the other
artefact question: something was supposed to be in it — is it?

The verifier itself lives in `packages/artifact-integrity/`, because the shipped
product needs it too and `packages/**` cannot reference `compiler/**`. What is
here is the part that belongs to the compiler tree:

| File | What it is |
|---|---|
| `artefact-fixtures.sh` | Builds the hardening matrix: one fixture, each flag on and off. |
| `artefact-ground-truth.md` | What the matrix actually showed. The detector was written against this, not against expectation. |
| `artefact-controls.mjs` | Checks that table with **this tree's** reader (`./lib/elf.mjs`), independently of the package. |
| `artefact-require.mjs` | The consumer of `policy.artifact` — **one** image against one policy. |
| `run-artefact-policy.mjs` | One policy against a **set** of artefacts, by running `artefact-require.mjs` over each. |
| `lib/artefact-set.mjs` | Which files in a build directory are artefacts. Selection only; it decides no verdict. |
| `artefact-policy.matrix.json` | A policy written for the fixture matrix, so the command below runs on something. |
| `lib/call-sites.mjs` | The calls inside one named function of a linked x86-64 image, and what each reaches (2026-12-07). |
| `lib/configured.mjs` | Stack protector, sanitizers and toolchain identity, decided from those calls and from structural fields (2026-12-07). |
| `lib/code-strings.mjs` | Strings that are in no single place because instructions put them together. A byte-for-byte copy of the package's `src/code-strings.mjs` (2026-12-29). |
| `configured-fixtures.mjs` | Builds and reads back the images `lib/configured.mjs` was written against. |

## Why the check is run twice

The table is asserted by two pieces of code that share no line:

```
packages/artifact-integrity/tools/verify-real-fixtures.mjs   its own reader   235 comparisons
compiler/elf-verifier/artefact-controls.mjs                  ./lib/elf.mjs   323 comparisons
```

The duplication is not an oversight. No program in `packages/**` or
`compiler/**` uses the other's code, so a shared implementation is not
available; and given that, two independently written readers agreeing on
twenty-three real binaries is better evidence than one reader agreeing with
itself. Three of the six decisions are not duplicated at all — `decidePie`,
`decideRelroFull` and `decideNx` already existed in `./lib/elf.mjs` and are
called from `artefact-controls.mjs` rather than rewritten.

## Running it

```sh
bash compiler/elf-verifier/artefact-fixtures.sh /somewhere/matrix
node compiler/elf-verifier/artefact-controls.mjs --dir /somewhere/matrix/bin --verbose
```

Exit codes are the shared set (`../driver/lib/exit.mjs`): `0` agreement, `2` a
row disagrees, `3` nothing was checked.

`artefact-fixtures.sh` **fails rather than skipping** when `gcc`, `readelf`,
`objcopy` or `python3` is missing, and fails if any row of the matrix failed to
build: a table with holes in it reads as agreement, which is the worst thing a
control run can produce.

`artefact-controls.mjs` treats a fixture the table names and the directory does
not hold as a **failure**. `VG_ART_ALLOW_MISSING_FIXTURES=1` downgrades that to
a skip, lists every skipped fixture by name, and still exits `3` when nothing
was read, because an authorised skip of everything is not a pass either.

## Running one policy over a set of artefacts

`artefact-require.mjs` reads one image. A build writes many, so `policy.artifact`
had a reader and no caller until `run-artefact-policy.mjs` existed:

```sh
node compiler/elf-verifier/run-artefact-policy.mjs \
  --policy compiler/elf-verifier/artefact-policy.matrix.json \
  --dir    compiler/elf-verifier/_results/artefact-matrix/bin
```

Measured against the 24-row matrix: `artefacts=24 inspected=24 skipped=0
findings=34 incomplete=2`, exit `2`. The two incomplete entries are
`libshared.so` and `wx-on`, which are built from different sources and carry
neither the control string nor the marker, so their scans are `BROKEN` rather
than clean. One row, `clean`, prints `OK clean exit=0 findings=0 incomplete=0
scan=CLEAN`: it was added on 2026-09-14 and the counts either side of it did
not move, which is what a row that adds a verdict rather than a finding looks
like.

It decides nothing itself. It does not parse the policy — each artefact is
handed to `artefact-require.mjs`, which validates it, including the
`expectStrings`-must-be-an-array guard — and it does not compute a severity.
The aggregate exit code is a precedence over the codes the children returned:
findings outrank incompleteness (2 beats 3), `3` never collapses into `0`, and a
child that rejects the policy (`4`) stops the run where it stands. The only
judgement added is *which files are artefacts*, and that is `lib/artefact-set.mjs`.

Exit codes are the shared set (`../driver/lib/exit.mjs`), deliberately not
`run-controls.mjs`'s `0`/`1`: that file predates the shared set, and its `1`
means "a case disagreed", which the shared set spells `2`.

**A run with nothing to inspect is `3`, and there is no flag to make it `0`.**
The matrix is git-ignored and absent from a clean checkout, so this is the
common case rather than an edge one — measured: an absent `--dir` gives
`artefacts=0 inspected=0 ... incomplete=2` and exit `3`; a directory of ordinary
build files gives `artefacts=2 inspected=0 skipped=2` and exit `3`, with every
passed-over file named and the reason it was passed over. `artefact-controls.mjs`
has `--allow-empty` and this does not: there an authorised skip of a named row
is a meaningful record, and here "the build satisfied a policy nothing was read
from" is not an answer anyone wants.

### Who reads the output

Whoever ran the build — a human today. **Nothing schedules this.** The CI job
that covers this directory runs `node test-units.mjs` and nothing else under
`compiler/elf-verifier/`; `test/artefact-policy-run.test.mjs` and
`test/artifact-policy.test.mjs` reach no runner either. Wiring it needs one step
in `.github/workflows/ci.yml`, which this file cannot honestly claim exists:

```yaml
      - name: Artefact policy
        run: node compiler/elf-verifier/run-artefact-policy.mjs --policy <p> --dir <d>
```

Until then this is a command that works and is documented, not a gate that runs.

### A limit it inherited, closed 2026-09-14

The byte scan under it reports a hit, and refuses to report anything when its
control string is missing. Until 2026-09-14 it had **never been shown to report
`CLEAN` with a live control and a forbidden string configured**, because every
image in the matrix that carried the control also carried the marker
(`compiler/schema/properties.json`, `_notAnExtractor.artifactByteScan`). Running
the scan over 23 images instead of 1 did not change that; only a fixture that
held the control and not the marker would, and that is what the `clean` row is:
`clean.c` is `fixture.c` with the one planted line deleted, built under the
hardened row's flags, so the only difference the scan can see is the absent
marker.

These three verdicts are measured against real linked artefacts in
`test/artefact-scan-verdicts.test.mjs` — `clean` is `CLEAN`, `hardened` and
`unhardened` are `HITS`, `wx-on` is `BROKEN` — and through the command line,
where the clean row with `--forbid` set exits `0` with `scan=CLEAN controls=1
hits=0 unverified=0`. That suite does not skip when the git-ignored matrix is
absent: it builds the four rows it needs from the generator's own sources, and
fails rather than skipping when there is no compiler to build them with, unless
`VG_ART_ALLOW_SKIP=1` is set.

What this does NOT show is that the scanner would find a secret nobody planted.
The needle is planted by the generator and the clean row is the same
translation unit with the planted line removed.

## Strings in instructions, dependencies, unknown keys (2026-12-29)

**The scan has a fourth verdict, `PIECES`.** gcc 13.3 at `-O2` stores
`char k[] = "hunter2-Zq81"` as two overlapping immediates, so a search of the
bytes finds nothing and used to answer `CLEAN`. A forbidden string that is
nowhere in one piece is now looked for among the constants of the instructions.
Put together there, it is an ordinary hit (`VG-ART-005`, exit 2). When constants
that stand close together cover it, and some of their places were not read or
another string is put at the same place beside them, the verdict is `PIECES`:
exit 3, with the file offset to disassemble. A control string is never looked for
that way, because it has to show that the plain search works. What was measured,
and what the search does not see and so answers `CLEAN`, is at the top of
`lib/code-strings.mjs`. It reads x86-64 and AArch64; for another machine the run
prints `instructions not read (machine N)`, also with `--quiet`, and only the
plain search ran. `run-artefact-policy.mjs` repeats that line for each such
artefact and has it in its record.

That file is in the package too, byte for byte, because neither side may import
the other. `../driver/test/policy-artifact-keys.test.mjs` fails when the two
differ, and runs both programs on the same images: they give the same exit codes.
`lib/byte-scan.mjs`, which the scan matrix is recorded with, is a different
reader and did not change.

**`allowedDynamicDependencies` is read.** A library named by `DT_NEEDED`,
`DT_AUDIT`, `DT_DEPAUDIT`, `DT_FILTER` or `DT_AUXILIARY` that is not in the list,
and any `DT_RPATH` or `DT_RUNPATH`, is `VG-ART-007` (high), as in the package. An
empty list allows none. A static image is `NOT_APPLICABLE`; one with a
`PT_DYNAMIC` segment and no section table entry for it, or an entry whose name
cannot be read, is `NOT_OBSERVED`, exit 3. The names are read through the section
table, which the loader does not use: a table that was changed on purpose can
show other names than the ones that are loaded, and that is not detected.
`--allowed-lib <name>` adds to the list or starts one.

**A key that `policy.schema.json` does not have is exit 4 and is named**, at the
top level and in `artifact`. So are a list that is not one and an empty string.
`$schema` and `$comment` are taken as notes. Keys inside the other sections are
not looked at here: a misspelt `link.allowedLinker` is refused by the driver and
by the link wrapper, and this reader then has no linker to compare. It wants the section inside `"artifact"`: the bare section, which the package accepts, was
read here as a policy that asks nothing, and is now exit 4 with that sentence.

**Functions named for a question nobody asked are exit 3**: `stackProtector` with
controls or subjects while `require` does not hold `stack-protector`, and
`sanitizers` with them and neither `require` nor `forbid`. The policy reads as if
they were checked.

**An option without a value is exit 1**, when the value is empty, when the next
word is another option, and when a comma list names nothing: that is what an
unset shell variable leaves, and it used to ask nothing. So is a second
`--artifact`, `--policy` or `--expect-*`, of which the first would be ignored.

## Stack protector, sanitizers, toolchain (2026-12-07)

Three questions `policy.artifact` could not ask before. All three are read by
`lib/configured.mjs`, reached through `artefact-require.mjs`, and each answers
`NOT_OBSERVED` (exit 3) whenever the image cannot carry the answer.

```sh
node compiler/elf-verifier/artefact-require.mjs --artifact app \
  --require stack-protector --sp-control vg_sp_control --sp-subject vg_sp_subject
node compiler/elf-verifier/artefact-require.mjs --artifact app \
  --require-sanitizer address --san-control vg_san_control --forbid-sanitizer thread
node compiler/elf-verifier/artefact-require.mjs --artifact app \
  --expect-machine x86_64 --expect-class 64 --allowed-linker lld --expect-lto present
node compiler/elf-verifier/configured-fixtures.mjs /somewhere/configured   # the 67 rows
```

**Stack protector is decided per function, not per image.** The reader finds
every call inside a named function's `[st_value, st_value+st_size)` and resolves
it to a callee through the symbol table or by decoding the PLT stub it lands on.
A function is guarded when one of those calls reaches `__stack_chk_fail`. The
policy names a **control** -- a `noinline` function with a char array of at least
8 bytes that reaches an external call, which `-fstack-protector`, `-strong` and
`-all` all guard on clang-18 and gcc-13 -- and optionally **subjects**. Control
unguarded or not found: `NOT_OBSERVED` ("BROKEN"), because "nothing qualified"
and "protection off" otherwise read the same. Control guarded and a subject not:
`ABSENT`, `VG-ART-003` -- the two-TUs-with-different-flags case, which no single
command line shows. A protector-off build is therefore exit 3, not exit 2.
Functions that are not named are not read.

**Sanitizers** are decided from instrumentation calls inside named functions
(`__asan_*`, `__ubsan_handle_*`, `__tsan_*`, `__msan_*`, `__hwasan_*`), never
from definitions: clang's static ASan, TSan and MSan runtimes each define 92
`__ubsan_handle_*` functions. A forbidden sanitizer is `ABSENT` (`VG-ART-010`) when
its runtime is linked (`__asan_init` etc., or a `DT_NEEDED` naming it) or when a
function outside the runtime calls into it. `leak` instruments nothing and is
read from the runtime alone. A forbidden `undefined` with no runtime and no
handler call is `NOT_OBSERVED`, because `-fsanitize-trap=undefined` leaves exactly
that on both compilers.

**Toolchain.** Target from `e_machine`, `EI_CLASS` and `EI_DATA`, read by a
separate ELF32/ELF64, LSB/MSB reader so that a wrong-target image can still be
read (`VG-ART-011` on mismatch). Linker from what the linker writes: lld puts
`Linker: ... LLD` in `.comment`, gold writes an `NT_GNU_GOLD_VERSION` note, and
GNU ld writes nothing -- so GNU ld is never identified, and an lld image with its
`.comment` removed reads the same (`NOT_OBSERVED`). LTO is one-sided: `ld-temp.o`
(clang full LTO through lld or gold), `<artificial>` (gcc through gold) or a
`-fltrans` unit in `.GCC.command.line` (gcc with `-frecord-gcc-switches` on the
**link** line) prove LTO happened; nothing proves it did not, so `lto: "absent"`
is decided only against a witness and otherwise `NOT_OBSERVED`.

The policy-file keys are `artifact.stackProtector {controls, subjects}`,
`artifact.sanitizers {require, forbid, controls, subjects}` and
`artifact.toolchain {machine, elfClass, byteOrder, lto, allowedLinkers}`, with the
same shapes in `policy.schema.json`. `link.allowedLinkers` is compared with the
image only when `artifact.toolchain` is present.

What is measured: 67 rows, clang-18.1.3 and gcc-13.3.0, GNU ld 2.42, gold 1.16,
ld.lld 18.1.3, one WSL Ubuntu-24.04 box. For every non-stripped stack-protector
and sanitizer row the calls found in each named function equal GNU objdump's
call and tail-call targets for the same bytes (`test/configured-artefacts.test.mjs`).
Over **every** function of the 61 linked images (31,974 functions) the reader
resolved no call objdump did not show. In 6,537 of those functions objdump shows
a call the reader leaves unresolved: calls through function-pointer variables in
the sanitizer runtimes, and calls into IFUNC PLT entries (`R_X86_64_IRELATIVE`,
no symbol) in the static libc. Neither kind is a guard or an instrumentation
call in any row. That whole-image comparison was a one-off script, not a test.

What is NOT measured: any architecture but x86-64 for the call-site reader
(others are refused, `NOT_OBSERVED`); any compiler, linker or libc version but
the ones above; mold; `-fstack-protector-explicit` (gcc only -- clang-18 rejects
it); `-fsanitize=hwaddress` on clang (does not link on x86-64 here) and
`memory` on gcc (not supported); and whether a function the policy names as a
subject really qualifies for the protector -- an unguarded subject reads `ABSENT`
whether it was built without the flag or simply has nothing to protect.

## What the table is for

Four rows contradict the implementation anyone would write first, and one row is
the reason two properties abstain instead of answering. They are set out in
`artefact-ground-truth.md` sections 2 and 3; the short version:

- `-Wl,-z,norelro` **leaves `DT_FLAGS=BIND_NOW` set**, so an eager-binding check
  passes a binary with no `PT_GNU_RELRO`.
- `-Wl,-z,relro,-z,lazy` **keeps `PT_GNU_RELRO`**, so a segment check passes a
  binary with lazy binding.
- `DT_BIND_NOW` is **absent on all 24 fixtures**, including the hardened link.
- `ET_DYN` alone reports a shared library as a position-independent executable.
- In a `-static` image `__stack_chk_fail` is **defined either way**, and the
  canary-load count is 355 against 353. Whole-image granularity cannot decide
  it. Since 2026-12-07 it is decided per named function instead (section above);
  without a named control it is still `NOT_OBSERVED` and exit 3.

## Not touched

Nothing in this directory that existed before was edited. `baseline.mjs`,
`classify.mjs`, `controls.mjs`, `run-controls.mjs`, `test-units.mjs`,
`README.md` and everything under `lib/` are another block's, and
`artefact-controls.mjs` only *imports* from `lib/elf.mjs`.
On 2026-12-07 `lib/call-sites.mjs` and `lib/configured.mjs` were added beside
them, and `lib/artifact-policy.mjs` -- this block's own file -- moved
`stack-protector` from the unsupported list to the supported one. `lib/elf.mjs`
was not edited.
