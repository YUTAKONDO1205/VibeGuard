# compiler/driver — `vgcc` and `vg++`

A compiler driver that checks a build against `.vgpolicy.json`, runs clang-18,
and writes an evidence record saying what it checked. It is a wrapper, not a
compiler: the object files and executables it produces are the ones plain
clang-18 produces from the same command line, byte for byte, and that property
is measured rather than asserted (see [Non-invasiveness](#non-invasiveness)).

The contract it is written against is `compiler/schema/interfaces.md` and
`compiler/schema/policy.schema.json`. Neither is edited by this component.

```
node compiler/driver/cli/vgcc.mjs hello.c -O2 -o app
node compiler/driver/cli/vg++.mjs -c hello.cc -O2 -o hello.o
```

`cli/vgcc` and `cli/vg++` are `/bin/sh` shims for the same programs, so
`CC=…/cli/vgcc make` works without the caller knowing this is a node program:
each compile and the link of the objects it produced exit 0 under a policy they
satisfy. Until 2026-12-22 the link step of such a build exited 3, because a link
has no pass pipeline and the driver counted that as an unfinished check.

They live in `cli/` and not in `bin/` because the repository's `.gitignore`
line 115 is `compiler/**/bin/`, written for the build directories CMake
components produce. It does not distinguish those from a `bin/` holding
sources, so entry points placed there are untracked, `git status` says nothing,
and the component is missing its executables in a fresh clone. Worth knowing
before another component here adds a `bin/`.

## What it does, in order

1. **Policy.** `.vgpolicy.json`, found by searching upward from the working
   directory, or named with `--policy <path>`. Validated against
   `policy.schema.json` before anything else happens. Unreadable, not JSON, a key
   given twice, or schema-invalid is **exit 4**, and no record is written — a
   record of a build checked against an unreadable policy is a record of nothing.
   So is `--policy=` with nothing behind it.
2. **Normalisation.** Response files expanded, `-Xclang` values paired,
   `-Wl,`/`-Xlinker` split, output and source files identified.
3. **Toolchain pin.** Every file the pin names is hashed and compared, the
   version clang reports is compared with the version the pin records, and
   `packages[].version` is compared with the version this machine reports for
   that package. A digest mismatch is `VG-CFG-001` and a package-version
   mismatch is `VG-CFG-013`; with `toolchain.requireDigestMatch` (default true)
   either is **exit 4** and the compiler is never run. A pinned version that
   could not be read back at all is `VG-CFG-014` and exit 3, not exit 4 —
   nothing disagreed, the check simply did not happen.
   Then the binary that will *actually be executed* — from `--vg-clang`, from
   `drivers.cc`/`drivers.cxx`, or from `PATH` — is reconciled with the pinned
   set, symlinks resolved on both sides. Running something the pin does not
   cover is `VG-CFG-012` and **exit 4**, and that one is *not* gated on
   `requireDigestMatch`: that switch downgrades "the pinned files are not the
   pinned bytes", and was never a decision to let the driver run a compiler the
   pin has never seen. `--vg-clang` is recorded as `VG-CFG-015` and confessed in
   `toolchain.compiler.overriddenByFlag`, which is inside the digested part of
   the record.
4. **Flags.** `flags.required` (`VG-CFG-004`), `flags.forbidden`
   (`VG-CFG-002`), `flags.optLevels` (`VG-CFG-003`). Decided once step 5 has read
   from the compiler whether the line compiles anything, because a link of objects
   does not owe a code generation flag. The findings stand in the record in this
   place. See [Flag matching](#flag-matching).
4b. **Declared properties.** Every `policy.properties[]` entry is cross-checked
   against `compiler/schema/properties.json`: the id must be in the catalogue
   (`VG-CFG-016`), the kind must agree with it (`VG-CFG-017`), and there must be
   an implemented extractor at a checkpoint the policy asked for
   (`VG-CFG-018`). Any of those is **exit 3**, because `policy.schema.json`
   already writes that code down: "A property with no reachable checkpoint is
   exit 3, not a pass." An unreadable catalogue is `VG-CFG-019` and also exit 3.
   `properties: []` is legal and is recorded as `requested: 0` with a `claim`
   string saying in words that nothing was asked and therefore nothing was met;
   `properties` absent is a *different* recorded state (`configured: false`).
   Neither is ever rendered as "all requirements met".
5. **Plugin integrity.** `checkPlugins` from `plugin-integrity/integrity.mjs`,
   a static import. If that module is missing the driver refuses to start and
   exits 3 rather than running an unchecked build. It reads the caller's line
   and the commands `clang -###` prints for it, so a plugin loaded by the linker
   or by a config file is checked too. When a load is refused, the shadow
   compile that reads the pass pipeline is not run, because it would execute the
   plugin.
   A relative path on the line starts from the directory clang works in, and
   `-working-directory` moves that. `lib/working-directory.mjs` asks clang where it is.
   The plugin that is compared, the sources and link inputs that are read and the
   artefacts that are digested are then the files clang opens there. The record has the
   directory as `invocation.workingDirectory`, and only when it is not the one the
   driver was started in.
   A link of native objects has no pass pipeline. `lib/link-inputs.mjs` reads the
   inputs to say so, the check stays complete, and the record says why in
   `checks.pluginIntegrity.pipelineNotApplicable`. A link that holds LLVM bitcode
   runs a pipeline in the linker that nothing here reads, and that is exit 3.
   An assembly file, `-E`, `-M`, `-fsyntax-only`, a precompiled header and a
   question such as `--version` have none either, and a build system sends all of
   them.
   `lib/effective-jobs.mjs` decides that from the commands `clang -###` prints
   and not from the names of the files: a command counts as running no pipeline
   only when every action it carries is one known to stop before LLVM IR. The
   plugin loads on such a line are checked all the same.
5a. **Requested properties, observed.** 4b says an extractor exists somewhere. It
   does not look at this build, and until 2026-12-22 nothing did: a policy
   requiring `survive.secure-wipe`, a `memset` the optimiser deletes, exit 0.
   Now every `must-survive` property is read from separate builds whose output is
   discarded, whenever the command line generates code. See
   [What is read of a requested property](#what-is-read-of-a-requested-property).
   Lost is `VG-CFG-020` (critical), **exit 2**, and the compiler is not run. Not
   read is `VG-CFG-024` (low) and **exit 3** after the build. Properties of the
   other kinds are read by other components from other objects; they are listed
   as `deferred` in the record and named on stderr, never as held. A policy that
   requests no property gets no `checks.propertyObservation` key.
5b. **Security-preserving fallback**, and only when `policy.fallback` is
   present. See the section below. A policy that does not mention it never
   reaches this step and its record does not grow a `checks.fallback` key.
6. **Compile.** clang-18 / clang++-18, with the caller's argv. stdout and
   stderr are inherited, so diagnostics arrive unchanged and in order.
7. **Evidence.** Canonicalised and digested by `compiler/evidence/`. The driver
   does not carry its own canonicaliser.
8. **Exit code**, per the table below.

## Exit codes

`interfaces.md` §7 fixes the meanings. What this driver adds is the precedence
between them, first match wins:

| | Rule | Compiler run? |
|---|---|---|
| **4** | policy malformed, a pin digest does not match, or the compiler is not in the pinned set | no |
| **3** | the policy declares a property with no reachable checkpoint | no |
| **2** | findings at or above `failOn`, a `must-survive` property this command line loses included | **no** — a forbidden configuration produces nothing to ship |
| **1** | clang failed; its diagnostics already reached the caller | yes, and it failed |
| **3** | the build succeeded but a check could not be completed, a `must-survive` property nobody could read included, and `verification.failOnIncomplete` (default true) | yes |
| **3** | the record could not be written, so nothing was proved | yes |
| **0** | everything this driver reads of the policy was checked and nothing was found | yes |

Two of those orderings were wrong on the first attempt and are worth stating,
because both were only visible once the driver was run against a real
compiler:

- **2 outranks 3.** A named violation is more actionable than an unfinished
  check, both are non-zero, and the incompleteness is in the record either way.
  What must never happen is 3 collapsing to 0, and it cannot: the 0 branch is
  reached only when `complete` is true.
- **Except for the properties gate, which outranks 2.** That is the one
  departure, and it is deliberate: `policy.schema.json` fixes the code for that
  condition at 3, so letting a policy's own `failOn` re-map it to 2 would make
  the schema's own sentence false. It is also a different kind of statement —
  a finding says the build did something, this says a question the policy asked
  was never put to anything.
- **1 outranks 3, so the incompleteness test runs _after_ the build.** A source
  file that does not compile cannot have its pass pipeline captured, so the
  plugin check reports `complete: false` for every syntax error. Testing
  incompleteness first made every compile error exit 3 with the compiler never
  run and its diagnostics never printed — the driver answering "I could not
  check this" to a question whose real answer was "line 1 does not parse".

A stop that this driver decides says why on stderr, one line for each reason. To a
build that clang failed it adds none of these lines.

**Exit 0 is not the whole policy.** One policy file serves several tools, and this
one does not open the artefact or read the linker's own trace. Where a line links
and the policy asks for something another tool checks, one line on stderr names the
keys and the tool, and the record lists them as `policy.notReadHere`:

```
vgcc: requested and not checked by this step: policy.artifact.require (artefact-require reads it); policy.link.allowedObjects (vg-link reads it)
```

The exit code stays what it was, because that check is not one that failed here.
A configure test that takes any output of a link for a failure (autoconf's
`AC_LANG_WERROR` in front of `AC_LINK_IFELSE`) answers "no" to this line. For such a
configure run, give the driver a policy without the keys it does not read.

| Policy | Read by |
|---|---|
| `policyVersion`, `failOn`, `verification`, `toolchain`, `flags`, `evidence`, `fallback` | this driver |
| `properties` | this driver for `must-survive`; the record names the reader of the other kinds |
| `link.allowedLinkers` | this driver, and `vg-link` |
| the rest of `link` | `vg-link` (`compiler/link-wrapper/`) |
| `artifact` | `artefact-require` (`compiler/elf-verifier/`); its first four keys also `vg-artefact-verify` (`packages/artifact-integrity/`) |

`lib/policy-readers.mjs` holds the table, and a test fails when the schema has a key
that is not in it.

## Non-invasiveness

The research claim this component has to support is that a build observed
through the driver is the same build. Three rules keep it true, and all three
are measured:

- **The shipping build gets the caller's argv verbatim**, minus `--policy` and
  the `--vg-*` flags and nothing else. Not the normalised argv — the original,
  response files unexpanded, joined forms still joined. Normalisation decides
  what to *check*; if it also decided what to *compile*, a normalisation bug
  would become a miscompilation and the object file the driver blessed would
  not be the object file anyone else gets from the same command.
- **Anything the driver adds for its own benefit runs as a separate
  invocation**, with output redirected into the evidence work directory. Not
  the same run with an extra flag: `-mllvm -print-pipeline-passes` short-circuits
  codegen and writes a zero-byte object, so a driver that folded observation
  into the shipping build would be measuring a binary nobody ships and shipping
  a binary nobody measured.
- **Diagnostics are inherited, never buffered or re-printed.**

Measured on clang 18.1.3 (Ubuntu 1:18.1.3-1ubuntu1), node v18.19.1; the fixture
and full log are in `~/vg-lab/driver/`:

| | driver | plain clang-18 |
|---|---|---|
| `-c hello.c -O2 -o out.o` | `a3af2323…a8f94656` | `a3af2323…a8f94656` |
| `hello.c -O2 -o app` | `da308467…c752e6521` | `da308467…c752e6521` |
| `-c hello.c -O2 --vg-observe-pipeline` | `a3af2323…a8f94656` (1440 bytes) | — |

The third row is the positive control for the two-build rule: the driver is
told to add a flag that would truncate codegen, and the artefact the caller
keeps is still the plain one, at its normal size rather than zero. The negative
control for the comparison itself is `-O0` against `-O2`, which digests
differently — without it, "the digests matched" would also hold if the
comparison were a no-op.

## The toolchain pin

`toolchain.pin` in the policy points at this file, relative to the policy.
"Same version" is not the same bytes, so the pin records versions *and*
digests, and the digests decide.

```json
{
  "pinVersion": "toolchain-pin-v0",
  "clang": "18.1.3",
  "root": "/",
  "drivers": { "cc": "usr/bin/clang-18", "cxx": "usr/bin/clang++-18" },
  "packages": [
    { "name": "clang-18", "package": "clang-18", "version": "1:18.1.3-1ubuntu1",
      "path": "usr/bin/clang-18", "sha256": "8ef402d4…" }
  ]
}
```

`path` is relative to `root` so a pin is portable between prefixes and so that
no absolute path has to be written into a record. `package` is optional: the
name the package manager knows the file by, which is the one its version is asked
for under. `name` is a label and need not be one, and a pin without `package` has
its owner looked up on every run, which is slower. Generate a pin from the
installed toolchain with:

```sh
node compiler/driver/tools/make-pin.mjs --out ~/vg-lab/driver/fixture/toolchain.pin.json
```

## Flag matching

A pattern matches a token when they are equal, when the pattern ends `=` and
the token starts with it (`-fsanitize=`), or when the pattern ends `*` and the
token starts with the rest (`-fstack-protector*`). Nothing else — in particular
a bare `-fstack-protector` does **not** match `-fstack-protector-strong`.
Substring matching fails in both directions at once (`-O2` matches inside
`-O2x`; `-fstack-protector` misses `-fstack-protector-strong`) and neither
failure is visible in a green build.

Patterns are matched against a space that includes the cc1 tokens behind
`-Xclang` and the linker tokens behind `-Wl,`/`-Xlinker`, so a policy that
forbids `-load` means it however the caller spelled it.

A pattern names an option and not one way to write it. Where no token matches,
`lib/flag-spelling.mjs` puts the options of the line and the pattern in one
spelling and compares those. `-D NDEBUG`, `--define-macro=NDEBUG`,
`-Wp,-D,NDEBUG`, `-Xclang -D -Xclang NDEBUG`, `CCC_OVERRIDE_OPTIONS='+-DNDEBUG'` and
gcc's `--def NDEBUG` are all `-DNDEBUG`; `--std=c11` is `-std=c11`, `-fcf-protection` is
`-fcf-protection=full`, and `-fsanitize-blacklist=F` is `-fsanitize-ignorelist=F`. The
tables are clang-18's, and the tests hold them against its option table and
`clang -###`. The second names of offload options (CUDA, HIP) and of `-m` options are
not in them.

A linker option is one through every route and in every spelling: `-Wl,-rpath,D`,
`-Wl,--rpath=D`, `-Wl,-R,D`, two `-Xlinker` and `-rpath D` are one option, and so are
`-s` and `-Wl,--strip-all`. The options of one `-Wl,` are compared one by one, so
`-Wl,-rpath,*` and `-Wl,-z,*` find theirs wherever it stands, and `-Wl,-rpath` alone is
that option with any value. A pattern of several (`-Wl,-z,relro,-z,now`) needs them
next to each other and in that order. `-static` and `-Wl,-Bstatic` are two things.

For a macro:

- A forbidden `-DX` is any definition of X, whatever its value. `-DX=0` is that
  value alone, and `-DX=*` is matched as text.
- A required `-DX` is `-DX=1`, as it is to the compiler: `-D_FORTIFY_SOURCE=0` does
  not meet a required `-D_FORTIFY_SOURCE`. The last `-D` or `-U` of the name
  decides, and what `-Wp,` carries is read behind the plain options, wherever it
  stands (measured on clang 15 to 20 and gcc 10 to 14).
- A pattern of -D and -U alone asks for what they leave: `-Wp,-UX,-DX=3` is `-DX=3`,
  met by `-UX -DX=3` and not met when a later `-UX` follows.

Only options are read here. A definition in a file the compiler opens, a header
or an `-include`, is no option. A file that holds options is another matter: for one
that is handed on unopened, as for a `--config` file, the check is incomplete, exit 3.
That is `-Wp,@file` and `-Wl,@file`, and `-D@file`, `-I @file` or `-T@file` too, because
the driver hands the value on as a word of its own. It counts where there is such a
file and the line runs the tool that opens it, for a policy that asks something of that
tool. `-Wl,-rpath,@loader_path/lib` is no file. The check is incomplete as well

- for `--driver-mode=cl` and a compiler named `clang-cl`, where options are spelled
  another way,
- for a `-D` or `-U` with a line break in the name, where a policy asks about macros:
  clang reads what follows as source text (`-D$'X\n#define NDEBUG'`),
- for a forbidden pattern that names two options at once, which no option can match.

Not read, and not reported: the options in a gcc `-specs=` file, a long option of GNU ld
or gold cut short (`--export-dyn`), and a letter of the linker with its value joined
to it other than `-l`, `-L`, `-T`, `-R`, `-z` and `-o` (`-Wl,-efoo`). Outside the macros and
the two families below, a pattern asks whether the option is there, not whether a later
one undoes it: `-Wl,-z,relro,-z,norelro` meets a required `-Wl,-z,relro`.

**Which line owes a required flag.** A line that links objects and compiles nothing
does not owe a flag that only a compile reads, and a line that stops before the link
does not owe a flag that only the link reads. `--version` owes neither. The record
then says `"owed": false` and why. `flags.optLevels` is a question about a compile, too. Both
lists are in `lib/flags.mjs` and hold what is known to be read by one step; a flag on
neither, and one that both read (`-flto`, `-fsanitize=`, `-fprofile-generate`,
`-Ofast`, and `-fno-fast-math` behind `-ffast-math`), is owed by every line. "Compiles
nothing" needs both: the commands `clang -###` prints run no optimiser, and the line
names no source. So a source from the environment or a config file, an assembler file,
`-x c` and a link of bitcode all still owe the compile flags. So does every link by gcc,
which compiles the objects of `gcc -flto` with no flag on the line. A line that only
preprocesses or checks (`-E`, `-M`, `-fsyntax-only`) owes them too, because they change
the text that is read: `-O2`, `-fPIC`, `-ffast-math` and `-fstack-protector-strong` all
define macros in clang-18. A configure script whose `$CC -E` lacks them then takes
another preprocessor, so put them in `CC`. A forbidden flag is forbidden on every line.

Two families are read **in order** instead (`lib/configured.mjs`, 2026-12-07),
because the compiler takes the last one and presence answers the wrong question:

- A required pattern that matches a stack-protector flag (`-fstack-protector`,
  `-strong`, `-all`, `-explicit`, `-fno-stack-protector`) is satisfied only by
  the **last** of them. `-fstack-protector-strong -fno-stack-protector` is
  `VG-CFG-004`; it compiles with no protector on clang-18 and gcc-13 (measured).
- A required `-fsanitize=<names>` is satisfied by the set left after every
  `-fsanitize=` and `-fno-sanitize=` in order, so `-fsanitize=address,undefined`
  satisfies `-fsanitize=address` and `-fsanitize=address -fno-sanitize=address`
  does not. A forbidden `-fsanitize=<names>` matches inside a comma list, which
  the exact-token rule missed.
- Forbidden stack-protector patterns keep presence semantics.
- `-Xclang -stack-protector ...` or `-Xclang -fsanitize=...`, also as `-Xclang=...`,
  makes the reading opaque (`complete: false`, exit 3): cc1 obeys them after the driver's own
  translation, and this file does not model that.
- On a link line, `policy.link.allowedLinkers` is compared with the last
  `-fuse-ld=`, or with `--ld-path=`, which wins in either order on clang-18.
  Not allowed is `VG-CFG-023`; no linker named, or a `-Wl,-fuse-ld=` (gcc obeys it,
  clang does not), is incomplete.

LTO mode and target are read and recorded under `checks.flags.configured`, and
not compared with anything: `policy.toolchain` has no key for either.
`checks.flags.configured` appears only when the policy asks one of the questions of
these families, or when the flag check was incomplete for one of the reasons above that
stand on the line, which are then under `undecided`. Other policies keep their record
byte for byte. Not measured: gcc's
reading of the cc1 forms, `-Xarch_*`, and mold.

## What is read of a requested property

`checks.propertyObservation` lists every property the policy requests.

| Property | Reader |
|---|---|
| `survive.secure-wipe` | the driver itself, `lib/wipe-observation.mjs`, from the machine code |
| any other `must-survive` id | the observer named by `--vg-observer`, from the IR of this command line. The extractors live in the LLVM pass, so without an observer there is no reading, and that is `VG-CFG-024` and exit 3 |
| any other kind | not read here; the record names the component that does |

A wipe is judged by taking it out. The driver compiles the source to the
compiler's own IR once, then generates code from that IR as it is and again with
one clearing statement removed. If a function that contains the statement comes
out the same, the statement was contributing nothing: the wipe is gone. This is
asked in every function the statement was inlined into, so a cleanup helper that
keeps its wipe and loses it in one caller is a loss. A statement that only
initialises memory, or whose bytes are written over afterwards, is not a loss.
Every reading needs a control, a wipe added to the same unit that cannot be
deleted.

A small key can live in registers for its whole life. There is then no memory to
clear, and the clear goes with it: `NOT_APPLICABLE`, and exit 3 when the policy names
the function. That is said only on x86, and only when the function has nothing on the
stack but the registers it saves for its caller. In a function that has anything else
there the answer is `LOST`, also when the key itself never left the registers: another
array, a vector the code generator puts there to get at its bytes, a temporary for a
struct that a call returns. The code does not say what in that memory was the key.
`NOT_APPLICABLE` is not a statement about the registers: a function that is called
while the key is in one can save it on its own stack.

A lost wipe is reported when the buffer's name says it holds a secret (`key`,
`password`, `secret` and so on) or when the policy names the function in
`scope.functions`. Any other deleted zero write is `VG-CFG-024`, with that
advice: the driver cannot tell a scratch buffer from a secret it was not told
about, and it does not stay silent. `scope.files` limits which sources are read.

What this does not say: nothing about copies of the secret in registers, in spill
slots or in other buffers, nothing about code generated at link time (`-flto` is
`VG-CFG-024`), and nothing about a source that clears no memory, which is
recorded as `ABSENT` and is not a finding.

Some clears it does not see, or cannot settle:

- A call to a function of your own that is defined in another file is not known to
  clear anything, whatever its name. A file whose only wipe is such a call is
  `ABSENT`. `x = 0` on a scalar or on one field is not taken as a wipe either, nor is
  writing something else than zeros over a secret, such as `memset(key, 0xff, 32)`.
  When one of these is deleted, nothing says so, also next to another clear that is
  `PRESENT`. The other forms that are not looked for are listed at the top of
  `lib/wipe-observation.mjs`.
- A clear through a pointer to a function (`ops->wipe(key, 0, 32)`) is followed to what
  this file gives the pointer. When only another file sets it, the call is not known to
  clear anything.
- `ABSENT` therefore means that no clear of a form the reader looks for was found,
  and not that the file has nothing to clear.
- Zeros the program reads again are a value it works with, such as the padding of a last
  block. For something whose name says it is a secret, or in a function the policy names,
  a deleted clear like that is `NOT_OBSERVED` and exit 3. For anything else it is
  `NOT_APPLICABLE` and exit 0. One field is enough for that when a loop of your own
  cleared all of a struct. So are the other fields when a loop clears one field of each
  struct in an array and the compiler dropped only some of the rounds. Name the function
  in `scope.functions` when what was cleared matters.
- `s = (struct s){ .fd = -1 };` clears the key in `s` as well. When the compiler drops
  it, that is reported; when it is there, it is not counted as a wipe.
- A clear is only as long as the program made it. `memset(p, 0, sizeof p)` on a
  pointer is `PRESENT` when its eight bytes are.
- A deleted clear of an object that is then used again, such as a lookup key that is
  zeroed and filled in with a constant, is `NOT_OBSERVED` and exit 3: the code does not
  say whether a secret ended there. The same holds inside the sorting, growing and
  node-making code of the C++ library where only some copies of a clear are gone.
- A program's own `calloc` (a `memset` in an allocator it reaches through a pointer)
  is an initialisation the reader cannot always recognise. When the compiler drops
  it, the answer is `NOT_OBSERVED` and exit 3. QuickJS's `quickjs.c` is such a file.
  Leave a file out with `scope.files`, or name the functions that matter in
  `scope.functions`.

It costs builds of the same source. Over 96 files of mbedTLS the median was 4 and
the most 19. `quickjs.c`, a file of 1.7 MB, took 14: 5 minutes and about 550 MB of
memory for the reader, where one build of it takes 15 seconds. `monocypher-ed25519.c`,
with one function that has many clears inlined into it, took 134 builds and 90
seconds. At 160 the driver stops and answers `NOT_OBSERVED`. After 20 seconds it
says on stderr that the reading takes long. Nothing of this runs unless the policy
requests the property.

The same reader without a policy:

```sh
node compiler/driver/tools/observe-wipe.mjs --compiler clang-18 --source t.c --function handle -- -O2
```

It prints one JSON object and exits 0 for present, 2 for lost, 3 for no answer
and 4 for arguments it cannot use.

## Records

Written to `<evidence.out>/driver/driver-<first 16 hex of the digest>.json`.
Content-addressed, so the same build writes the same filename and two different
builds cannot land on one file and lose a record.

Everything a re-run cannot reproduce — wall clock, host, durations — lives in
`context`, which is excluded from the digest as a whole subtree. Two identical
builds therefore write one file, which is checked in the test suite.

That exclusion is a trap for anything a record needs to *commit* to. Which
compiler ran used to be recorded in `context`, so `resolvedFrom: "flag"` — the
record of a build that left the pin — was outside `evidenceDigest`, and a
pinned build and an overridden one digested identically. It now lives in
`toolchain.compiler`, and the pair of tests that keeps it there asserts both
directions: changing `overriddenByFlag` moves the digest, changing a `context`
field does not.

Absolute paths are gated twice: once by this component, naming the offending
JSON pointer, and again by `compiler/evidence/`'s own
`assertNoAbsolutePaths`. Either gate tripping means no file is written and the
run does not report clean.

## `policy.fallback` — the security-preserving fallback

`policy.schema.json` has carried a `fallback` block since the schema was
written, and nothing in `compiler/` read it. It now has one reader, here.
The intent, from the schema: recompile what lost a property at an approved lower
optimisation level, check again, and offer the result as a candidate when it has the
property. The build that lost it is refused either way.

**Off by default and opted into per policy.** A policy with no `fallback` block
never enters this step. This is not a research claim — `-fno-builtin-memset`,
`volatile`, and `memset_s` all exist — it is an operational feature.

### Where "lost" comes from

For everything but a wipe, the driver does not decide `must-survive` for itself.
The implemented extractors for that kind (`compiler/schema/properties.json`) live
in the C++ pass in
`compiler/llvm-pass/`, reachable only by loading a pass plugin into the
compilation — which the non-invasiveness rules above forbid folding into a
shipping build. A third JavaScript re-implementation of the counting rule inside
the driver would be a second definition of a measurement that already has one
home, the mistake `evidence-binding.mjs` refuses to make for canonicalisation.

So the verdict is **read, not derived**:

1. the driver emits textual IR for the invocation as the caller configured it,
   in a separate observation build the caller never sees;
2. it hands that IR to the observer named by `--vg-observer` and reads back the
   subset of `compiler/schema/observation.schema.json` it needs —
   `properties[].{id, kind, control, historyComplete, finalState}`;
3. if a declared `must-survive` property is not `PRESENT`, it recompiles at
   `fallback.profile` and asks **the same observer** again.

One observer for both readings is the point: a "before" from one oracle and an
"after" from another is not a comparison, and the difference between them would
be blamed on the recompile.

With `fallback.enabled: true` and no observer, the honest answer is not "nothing
was lost" — it is that the question was never put. That is `VG-CFG-022`,
`checks.fallback.status: "unsupported"`, and `complete: false`.

The observer contract, in full:

```
<observer> --profile <-O0|-O1|…> --unit <source> --ir <path to textual IR>
```

stdout is the record. A `.mjs`/`.cjs`/`.js` path is run with the node already
running; anything else is executed directly. A reading is refused, rather than
quoted, unless `historyComplete` is true **and** the entry's own `control` is
`PRESENT`: a measurement whose control did not survive has disowned itself.
`compiler/driver/test/observer-fixture.mjs` is a working one in 90 lines, and
[`compiler/fallback-observer`](../fallback-observer/README.md) is the one to use on a
build: it reads the IR of clang-18 with the LLVM pass, in the functions a file names.

The record names the observer by the sha256 of the one file it was given
(`observer.sha256`). Whatever that file runs or loads in turn (a plugin, a
script it sources, a compiler) is not in the digest, so two records with the
same digest are from the same observer only if those did not change either.

There is one entry per property. A record with two entries for one id is refused
(`observer-record-bad-entry`), because nothing says which of them answers for the
file. An observer that looks at several functions gives the worst of their states.

For a property the IR settles, such as `survive.authorization-check`, the state is
the answer about the file: `NOT_APPLICABLE` says that no such guard is in it and is
not a loss, `NOT_OBSERVED` was not read, and every other state but `PRESENT` is a
loss, `ABSENT` too.

### A wipe is read twice

The observer looks at the IR, and the back end deletes a dead wipe after it: at
`-O1` clang-18 leaves the `memset` call in the IR and no store in the object. So
for `survive.secure-wipe` the generated code is read as well, with the reader of
`checks.propertyObservation`, at the shipping level and again after the recompile.

| machine code | IR `PRESENT` or `REINTRODUCED` | IR `LOST` | IR `ABSENT`, `NOT_APPLICABLE` or not usable |
|---|---|---|---|
| `LOST`, its control held | lost | lost | lost |
| `PRESENT`, its control held | kept | not read | kept |
| `NOT_APPLICABLE`, and it lists no function | nothing to lose | nothing to lose | nothing to lose |
| `NOT_APPLICABLE` | nothing to lose | not read | nothing to lose |
| `ABSENT` | not read | not read | nothing to lose |
| `NOT_OBSERVED`, or a control that did not hold | not read | not read | not read |

Only the machine code can say that a wipe was lost. An observer counts the forms
of a wipe it knows, and an eight-byte clear that became a plain store leaves that
count just as a deleted one does. "Not read" is `VG-CFG-022` at `low` and an
incomplete check, exit 3 after the build: no refusal, and no pass. A reader that
lists no function examined none, because `scope.functions` names nothing in this
file; an observer that counts over the whole file is not told that scope.

An observer whose `control.unit` is a function of the same file, and whose control
wipe the reader found there, is taken as pointed at one function. The control is
not counted, and everything but "lost" and "`PRESENT` in both" is then "not read",
because what the reader found elsewhere in the file does not answer for that
function. Name the function in `scope.functions`, so that both look at one place.

An observer that sees only the final IR cannot tell `LOST` from `ABSENT`. For a
wipe it should answer `ABSENT`: a real loss is found by the reader, and `LOST` on a
file that never had a wipe makes the check of that file incomplete.

Every build of this step gets `-w`: a flag that is unused once the action or the
level changes must not stop a `-Werror` line that the caller's own build passes.

### What counts as restored

A state is an answer about a file, and a file can have several wipes. So each wipe
this build was read to have, or to have lost, has to read `PRESENT` in the recompile:
at the same line of the same function, or in the body of the helper it is written
in, when the code of the function still leads there. A recompile that only calls a
helper defined in another file, or that expands the clearing macro to nothing, is
`machine-code-did-not-confirm`, whatever else in the file is cleared.

- Two calls of one helper from one function are one wipe here.
- When a helper in a header is called more than once from one function, the reader
  can list the calls under one line at one level and under several at another. The
  recompile is then not confirmed.
- An observer names no statement. For a property the IR settles, a guard that is back
  in one function answers for the file.

### The level `auto` stands for

`profile: "auto"` takes its level from a table derived by
`tools/derive-fallback-table.mjs`, which holds a wipe to the same rule. Until
2026-12-22 it used IR readings alone and sent a wipe lost at `-O2` to `-O1`, where
the machine code has lost it too. A table has rows for the configurations that lost
a property, so a build at `-O0` matches none. That stops a build only when the build
lost something: it is then `VG-CFG-020` at `critical` and `VG-CFG-022`, and no
candidate. A table that cannot be read, or that was derived from another envelope
than the one on disk, stops every build.

### Which sources a property is asked about

`scope.files` holds paths relative to the policy file. An entry is a file, a directory
and everything below it, a glob (`*`, `?`, `**`, `[ab]`, `{a,b}`), or a name without a
slash, which is that name in any directory. A source is in scope when an entry names
it **or a file it includes**, by clang's own `-MM` list: a wipe in a header, or in a
`.c` another one includes, is compiled there and in no other place. When clang cannot
list the files, the source is in scope. Where the directory of the policy or of
`-working-directory` is reached through a symlink, an entry may use either name.

Every function of a source in scope is then read. With `scope.functions` the answer is
about the clears in the functions it names: those written there or in something that is
written inside them (a lambda, a local class, a parallel region), those inlined into
them, and those of them that were inlined into others. A clear of a secret in a function
they call counts when it is gone or may be, because whether that function is inlined is
the compiler's choice. When it is there, or is of something no name calls secret, it does
not: name that function too when its wipe matters. Where the call goes through a pointer
that the file does not settle, such as a table of operations or a virtual function, every
function that could be meant is looked at, and a `LOST` in one of them is `NOT_OBSERVED`
here. The record says how many other zero writes the answer
leaves out, and in which functions some are not known to be there. It takes as many
builds, because one clear can cover for another. A name is `handle` or
`app::Session::rekey`; template arguments are ignored, and every instance is read. The
symbol of a function and the name of an alias are names of it too. A name that is an ifunc
is `NOT_OBSERVED` and exit 3, because which function runs is decided when the program is
loaded: name the functions it can be.

What is not looked at: headers of a system include directory (`-isystem`), what a
precompiled header was built from, and what a source on standard input includes. An
entry that matches no file at all is not noticed, and neither is a name in
`scope.functions` that no file defines: one invocation cannot know that no other one
has it.

### Granularity is the translation unit, and the record says so

The schema's prose says "recompiling a function". A function is not something a
compiler driver can recompile: clang takes translation units and there is no
supported way to ask it for one function of one TU at another optimisation
level. Every record says `granularity: "translation-unit"`, and an invocation
with more than one source is **not recompiled** (`multi-source-invocation`, exit 3
after the build) rather than rebuilt wholesale and described as the unit that lost the
property. A link of LTO objects is the same case (`no-source-to-recompile`): the code
is generated there and no source is named.

### What it can and cannot do to an exit code

| outcome | `VG-CFG-020` | also | candidate |
|---|---|---|---|
| kept at the shipping level (`no-loss`) | — | — | — |
| nothing in the source to lose (`nothing-to-lose`) | — | — | — |
| the line generates no code, links only native objects, or no property names this source (`no-code-generated`, `link-of-native-objects`, `not-in-scope`) | — | — | — |
| not read at the shipping level, or a line this step cannot recompile (`multi-source-invocation`, `no-source-to-recompile`) | — | `VG-CFG-022` at `low`, `complete: false` | — |
| lost, restored by the recompile (`restored`) | `critical` | — | recorded, with digest and byte count |
| lost, restored, and the candidate could not be built | `critical` | `VG-CFG-022` at `high`, `complete: false` | **none** |
| lost, still lost after the recompile (`still-lost`) | `critical` | `VG-CFG-021` at `critical`, or `high` with `rejectIfStillLost: false` | **none** |
| lost, restored, and the recompile loses another property (`fallback-loses-another-property`) | `critical` | `VG-CFG-021` as above | **none** |
| lost, and the recompile not confirmed in the machine code (`machine-code-did-not-confirm`) | `critical` | `VG-CFG-022` at `high`, `complete: false` | **none** |
| lost, and the `auto` table names no level for this build | `critical` | `VG-CFG-022` at `high`, `complete: false` | **none** |
| enabled by a policy that cannot be applied (no profile, no observer, an `auto` table that is missing, unreadable or stale) | — | `VG-CFG-022` at `high`, `complete: false` | — |

A `VG-CFG-022` at `low` is acted on after the build and under no `failOn` before it: it
says nothing about the program, and a source that does not compile has diagnostics to
show.

`critical` is the top of the severity ladder, so a lost property is at or above
every legal `failOn` and is exit 2 under all of them, restored or not. **There is no
setting of `fallback` that turns a lost `must-survive` property into a pass**,
and `rejectIfStillLost: false` is not one either — it lowers `VG-CFG-021` by one
rung, recording that the policy chose not to treat the failed rescue as its own
separate refusal, and leaves `VG-CFG-020` where it is.

The finding is about the build the command line asks for, and a recompile does not
change that one. The candidate is a separate file under
`<evidence.out>/work/driver-fallback/`, in a directory named after the command line.
stderr and the record name it, and nothing puts it in the place of the output. It
shows that the source keeps the property at the fallback level. To ship it, compile
that one file at that level, or write the wipe so that it stays, with
`explicit_bzero` for example. Both are exit 0 (measured on 2026-12-29).

Until 2026-12-29 the restored case was `high`. Under `failOn: critical` that was exit
0 and an object without the property: with a 32-byte key and `-O2`, `make` linked the
program and all 32 bytes were still on its stack afterwards.

`fallback.profile` must appear in `flags.optLevels` when that list is
non-empty. Recompiling at a level the policy has never been evaluated at is the
complaint `VG-CFG-003` exists to make, and doing it as a *remedy* would make
that check meaningless.

## Driver-owned flags

Consumed by the driver, never forwarded to clang.

| Flag | |
|---|---|
| `--policy <path>` | use this policy instead of searching upward |
| `--vg-clang <path>` | run this compiler instead of the pinned or `PATH` one |
| `--vg-observer <path>` | the property observer. Read when the policy requests a `must-survive` property other than `survive.secure-wipe`, and by `policy.fallback`; with neither it changes nothing, which the test suite checks by digest |
| `--vg-observe-pipeline` | additionally run a separate observation build; the shipped artefact is unaffected |
| `--vg-exposure-frontier <path>` | the frontier measured for THIS build, for the guard `policy.fallback.exposureFrontiers` turns on. Read only when the policy names a sidecar; a policy that names one and a build that supplies none is refused, because an unanswered guard is not a passed one |
| `--vg-verbose` | name the evidence record on stderr |
| `--vg-print-normalised` | dump the normalisation to stderr and carry on |

## Tests

This directory is outside the npm workspace globs, so the tests are `node:test`
and there are no dependencies:

```sh
node --test compiler/driver/test/*.test.mjs
```

Pass a glob, not the directory: on some Node builds here a bare directory
argument throws `MODULE_NOT_FOUND` before a single test runs.

No skips on a machine with clang-18, lld-18, GNU ld, gold and a POSIX shell. The
live ones skip with a printed reason elsewhere; `VG_LINKER_PLUGINS_NO_SKIP=1`, which
CI sets, turns a missing linker into a failure. One of them exists only to check that
they are running at all: `node:test` in Node 18 skips on `{ skip: null }` — the
check is for the property being *present*, not for it being truthy — and this
suite once reported green with all 26 live tests silently skipped.

`fallback-e2e.test.mjs` opens with a measurement rather than an assertion about
the driver: plain clang-18 on `guard.c` reports the `@vg_authorize` call site as
1 at `-O0`, 0 at `-O1` and 0 at `-O2`, with the `noinline` control at 1
throughout. The restored control and the reject control in that file differ only
in `fallback.profile`, so both rest on a difference that has been shown to
exist rather than on a mock that agrees with whatever it is asked.

## Checking policies without compiling

```sh
node compiler/driver/tools/check-gates.mjs <policy-or-directory>... [--allow-empty]
```

Runs the pin-reconciliation and property gates over every `.vgpolicy.json` it
finds, and prints `inputs=N checked=N skipped=S` as its last line. `inputs=0`
is a **failure** unless `--allow-empty` was passed: a scan pointed at the wrong
directory finds nothing, and a runner that reports that cheerfully has said a
tree is clean without opening it. A policy that cannot be read is a failure
too, not a skip; the only skips are the ones `VG_CHECK_GATES_SKIP` names, and
each of those is printed by name above the counting line.
