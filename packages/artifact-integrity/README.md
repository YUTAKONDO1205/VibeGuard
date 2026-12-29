# artifact-integrity — is the protection actually in the binary?

Everything else in this repository reads source, or IR, or a diff. This reads
the finished ELF and asks one question per property: **is the effect in the
bytes?** Not "was the flag on the command line" — a flag can be overridden by a
later flag, dropped by a wrapper, silently ignored for the target, or ignored
because nothing in the program was eligible for it.

The dangerous failure for a checker like this is not missing a bad binary. It is
reporting a bad binary **clean**, because the marker it looked for was the wrong
one. Most of the design below exists because of a specific measurement where the
obvious marker gives the wrong answer.

## 1. Findings

| Id | Severity | What |
|---|---|---|
| `VG-ART-003` | high | A required hardening property is `ABSENT`: `pie`, `nx`, `relro-full`, `stack-protector`, `fortify`, `build-id` |
| `VG-ART-004` | critical | A section or a `PT_LOAD` segment is both writable and executable |
| `VG-ART-005` | critical | A literal from `policy.artifact.forbidStrings` survived into the image, in one piece or put together by instructions (section 6) |
| `VG-ART-006` | medium | The image names a directory on the machine that built it, or ships debug information |
| `VG-ART-007` | high | A library the image names that the policy does not authorise, or a `DT_RPATH`/`DT_RUNPATH` baked into the image |

`VG-ART-005` is not a free choice: `compiler/schema/policy.schema.json` already
pins `artifact.forbidStrings` to it. The rest are allocated around that fixed
point inside the `VG-ART-0NN` namespace reserved in
`compiler/schema/interfaces.md`.

**`VG-ART-001` — the artefact digest does not match its pin — is deliberately
not emitted here.** That belongs to the component that owns the pin;
`compiler/evidence/verify.mjs` already reports a bytes-vs-`artifact.sha256`
mismatch. This verifier computes the digest, reports it, and exits `4` on a
`--pin` mismatch **without** inventing a finding id for it.

`VG-ART-007` was allocated by this component; `artefact-require.mjs` on the
toolchain side reports the same finding under the same id. The dependency check
is off unless the policy sets `allowedDynamicDependencies`. It reads every entry
that makes the loader load a library: `DT_NEEDED`, and `DT_AUDIT`, `DT_DEPAUDIT`,
`DT_FILTER` and `DT_AUXILIARY`, which `-Wl,--audit`, `--depaudit`, `-F` and `-f`
write. An image that has a `PT_DYNAMIC` segment and no section table entry for
it, or an entry whose name cannot be read, is `NOT_OBSERVED` there, exit `3`:
only a static image has nothing to check.

## 2. Exit codes

`compiler/schema/interfaces.md` section 7: `0` clean · `1` tool failed ·
`2` findings · `3` **a check could not be completed** · `4` digest or policy.
**`3` is never `0`.**

## 3. The four states, and why two properties abstain

Properties are reported with the `interfaces.md` vocabulary — `PRESENT`,
`ABSENT`, `LOST`, `REINTRODUCED`, `NOT_APPLICABLE`, `NOT_OBSERVED` — and the
last two carry the weight.

For a **statically linked** image, `stack-protector` and `fortify` are
`NOT_OBSERVED`. Measured, on this toolchain:

| | `__stack_chk_fail` | `__*_chk` defined | canary loads | `_chk` call sites |
|---|---|---|---|---|
| `-static -fstack-protector-strong -D_FORTIFY_SOURCE=2` | **defined** | 9 | **355** | 206 |
| `-static -fno-stack-protector -U_FORTIFY_SOURCE` | **defined** | 8 | **353** | 204 |

The C library is itself built with both, so it brings them in regardless. The
symbol oracle returns the same answer for both binaries. The instruction oracle
returns 355 against 353, two instructions apart in a 124 000-instruction image.
Neither separates them at whole-image granularity, so the honest answer is that
the question was not observed — and the run exits `3`, not `0`.

A verifier that reported `PRESENT` here would call the unprotected static
binary hardened. That is the failure this component is built around.

## 4. The measured table

Full version, with the reproducer, in
`compiler/elf-verifier/artefact-ground-truth.md`. The rows that decide the shape
of the code:

| What was expected | What was measured | Consequence |
|---|---|---|
| `-Wl,-z,norelro` clears the eager-binding flags | `PT_GNU_RELRO` is gone, `DT_FLAGS=0x8` and `DT_FLAGS_1=0x8000001` **remain** | RELRO needs the segment **and** eager binding; the flags alone pass an unprotected binary |
| `-Wl,-z,relro,-z,lazy` keeps eager binding | `PT_GNU_RELRO` remains, `DT_FLAGS` **absent**, `DT_FLAGS_1=0x8000000` | the segment alone passes a partially protected binary |
| `-z now` sets `DT_BIND_NOW` | `DT_BIND_NOW` (tag 24) is **absent on all 23 fixtures** | a `DT_BIND_NOW`-only check reports partial RELRO for everything this linker builds |
| `ET_DYN` means PIE | a shared object is `ET_DYN` with **no `DT_FLAGS_1` at all** | PIE is `ET_DYN` **and** `DF_1_PIE`; for a shared object it is `NOT_APPLICABLE` |
| the disassembler names the fortify callee | GNU objdump prints `<__strcpy_chk@plt>`, llvm-objdump prints `<.plt.sec+0x20>` for the same bytes | the call-site oracle is the `R_X86_64_JUMP_SLOT` relocation, read from the bytes |

Twenty-three real binaries; the verdicts are asserted against this table by
`tools/verify-real-fixtures.mjs` (235 comparisons) and, with a second and
independently written reader, by `compiler/elf-verifier/artefact-controls.mjs`
(323 comparisons).

## 5. The oracle

`interfaces.md` section 4: count the effect, never the symbol name. At IR that
means `call void @llvm.memset` rather than a grep that also matches the
surviving `declare`. The artefact-level twin of that mistake is a name sitting
in `.dynstr` with nothing calling it, so the oracle here is the
**linker-materialised call site**: one `R_X86_64_JUMP_SLOT` relocation per
PLT-resolved callee, readable with no external tool at all.

The fixture `fortify-name-only` is exactly the failing case — `__strcpy_chk` and
`__stack_chk_fail` in `.dynstr`, no undefined symbol, no relocation — and the
verifier reports `ABSENT` for it. No compiler will produce that image for you,
which is why the test fixtures are synthesised.

Fortify carries a second half that a name search cannot have: the **fortifiable
surface**. Zero `_chk` call sites in a program that also makes no fortifiable
call is `NOT_OBSERVED`, not `ABSENT` — nothing was there to fortify.

## 6. Residue, and its control

`policy.artifact.forbidStrings` is searched over the raw bytes with
`Buffer.indexOf`, not against an extracted string list: a secret that straddles a
non-printable byte would be split by an extractor and the artefact reported
clean.

**A string need not be in the file in one piece.** For
`char k[] = "hunter2-Zq81"` gcc 13.3 at `-O2` stores two 8-byte immediates that
overlap, and that search finds nothing. So a string it did not find is looked
for among the constants of the instructions (`src/code-strings.mjs`):

| What the instructions show | Answer |
|---|---|
| Constants stored to, or compared with, consecutive places in memory give every byte in order; on AArch64 also one register that holds the whole string | `VG-ART-005`, exit `2` |
| Constants close together cover the string, but where some of them go was not read, or another string is put at the same place as close by; or one instruction hands out the letters at equal distances | `INCOMPLETE` with the file offset to look at, exit `3` |
| Anything less | nothing |

The second line is there because a program with several strings in one place
holds the parts of others: one that copies `admin-api-staging` or
`guest-api-prod` to a buffer has all of `guest-api-staging` in constants, and is
not said to carry it. The price is that a string that is there, and stands
between others of its kind, is exit `3` and not `2`. Of 4,370 such strings in
109 test programs 376 were, and none was missed. Of 49,233 questions for strings
that such programs only have the parts of, 1,052 were exit `3` and 3 were exit
`2` (a chain of `memcmp`, gcc 10).

**What it does not see is a clean answer, exit `0`.** So a clean answer is the
best that was found here, not a proof that no instruction carries the string.
Measured on 83 ways to use a literal in C, C++ and Rust, 4 to 324 characters,
gcc 10 to 14, clang 15 to 20 and rustc 1.75, and missed:

- a loop over the string that became vector code (gcc `-O3`, clang `-O2` for an
  `xor`, rustc);
- `memcmp` whose result is used as a number, 5, 6, 9 and 10 characters (clang),
  and the AVX-512 compares of `-march=x86-64-v4`;
- a structure of 5 characters passed in a register (gcc);
- a string of more than 64 characters stored one character at a time, and
  letters compared one at a time at `-O0`;
- constants far apart, such as 6 characters in a `std::map`'s initialiser list;
- `-mcmodel=large` from about 16 characters, and `std::string` objects under
  gcc's AddressSanitizer;
- on AArch64 a `memcmp` of 5 characters, letters compared one at a time, and
  `*p++ = 'c'` at `-O0`;
- a string that is computed, encoded or encrypted;
- the instructions of any other machine: there only the search in one piece runs,
  and the run prints `instructions not read (machine N)`, also with `--quiet`.

The list with compilers and lengths is at the top of `src/code-strings.mjs`.

False alarms, measured: 1,976 binaries and libraries of an Ubuntu 24.04 system,
each asked for about 240 words and random strings that are not in it in one
piece. Of 472,846 questions 9 got an answer, and all were read by hand: six are
true (`localhost` in `hostname`, for one), and three, all exit `3`, are constants
that happen to fit (`invariant` in `llvm-mca`).

`properties.json` states the rule for this property class — *"a string that is
expected to be present, so that an extractor which has stopped finding anything
is distinguishable from an artefact that is clean"*. `--expect <s>` is that
control. **If a control string is not found, the residue scan is `INCOMPLETE`
and the forbidden-string count is reported as `null`, never as `0`.**

Build-path residue is matched by shape, not by a list of hostnames: per-user home
directories on four platforms, plus absolute paths under no distribution prefix.
The interpreter path `/lib64/ld-linux-x86-64.so.2` is in every dynamic
executable, so a detector that flags any absolute path flags every binary on the
system; that negative is a test. Reported paths are **redacted** — the shape
survives, the content does not.

The shapes are assembled from fragments at runtime and each carries a positive
control, because one of them once compiled cleanly, ran on every scan, and
matched nothing: inside a character class `\/` is an escaped forward slash, and
the backslash the Windows shape needed had vanished. `selfTestShapes()` and the
test that calls it are that bug's headstone.

## 7. The counting contract

Every runner here prints `inputs=N checked=C skipped=S` and **exits non-zero
when `N` is 0** unless `--allow-empty` was passed. The guard is in one place per
program, at the single exit point, and `test/cli.test.mjs` runs the binary
against an empty directory and asserts the code.

Skipping is not passing. A file that exists and cannot be read as ELF64 is
`INCOMPLETE`. A fixture the expectation table names and the directory does not
hold is a **failure**; `VG_ART_ALLOW_MISSING_FIXTURES=1` downgrades it to a skip
and then every skipped case is listed by name — and a run in which nothing was
actually read still exits `3`.

## 8. Running it

```sh
node bin/vg-artefact-verify.mjs --help

node bin/vg-artefact-verify.mjs ./build/app \
  --require pie,nx,relro-full,stack-protector,fortify,build-id,no-writable-executable-section,no-debug-path \
  --forbid 'AKIA' --expect 'my-release-banner' \
  --allowed-lib libc.so.6

node bin/vg-artefact-verify.mjs --policy policy.json --recursive ./dist --json record.json

npm test -w @vibeguard/artifact-integrity
```

A policy is a whole policy file, `{ "artifact": { ... } }`, or the artifact
section alone. It is checked here, because nothing else has validated it:

| Policy | Exit |
|---|---|
| A key the schema does not have (`forbidString`), a list that is not one, an empty string | `4`, and the key is named |
| A key given twice in one object, a `failOn` that is no severity, bytes that are not UTF-8 | `4` |
| `stackProtector`, `sanitizers`, `toolchain`: known, and not checked by this program | `3`, one line for each |
| ... with `--checked-elsewhere <key>`: another program checks it | no effect on the code; printed, and in the `--json` record |
| Nothing asked of the artefact, by the policy or on the command line | `3` |

`$schema` and `$comment` are taken as notes. `failOn` is not applied: every finding here
is at or above the default of `--fail-on`. An option with an empty value, or followed by
another option, is what an unset shell variable leaves: exit `1`.
So is a second `--policy` or `--pin`, of which one would be ignored; `--require`
adds up like the other lists.

The real-binary check needs a Linux toolchain:

```sh
bash compiler/elf-verifier/artefact-fixtures.sh /somewhere/matrix
node tools/verify-real-fixtures.mjs --dir /somewhere/matrix/bin --verbose
```

## 9. Boundary

This package imports **nothing** from `compiler/`, and no program there imports
this package; the exit-code constants and the finding shape are restated here
rather than imported, and `test/boundary.test.mjs` fails if any file here ever
grows such a reference. One test on the toolchain side reads both sides, to
compare what they restate. It has no dependencies and no build step, so
adding it to the `packages/*` workspace glob cannot break `npm run build`.

## 10. What is not covered

- **`-static-pie`** is classified but never measured against a real one.
- **ELF32 / big-endian** return `supported: false` with a reason; callers must
  treat that as "could not look".
- **Strings in the instructions of any machine but x86-64 and AArch64**, and the
  shapes listed in section 6. A clean answer there is about strings in one piece
  only.
- **A section table that was changed on purpose.** Dependencies, symbols and
  sections are read through it, and the loader does not use it, so an image can
  name one list of libraries there and load another. A table that is gone or
  whose links are cleared is exit `3`; one that lies is not detected.
- **clang** was not used for the table; it is gcc 13.3.0 throughout.
- **A protector build with no eligible function** reads `ABSENT` — correct for
  the artefact, misleading about the flag. Stated in the finding's own note.
- **`.rela.plt` is x86-64.** Other architectures spell the call-site surface
  with different relocation types and are not handled.
