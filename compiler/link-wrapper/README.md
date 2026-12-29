# link-wrapper — what actually went into the link

Everything upstream of this directory watches the compiler. The compiler is not
where a binary gets its final contents: the linker is. It pulls in start-up
objects nobody wrote, members of archives nobody named, shared libraries chosen
by a search path, and — if a linker script is in play — it can place, rename,
wrap or discard any section on the way. A build gate that stops at the object
files has checked the part of the process that is easiest to check.

This component records one link and compares it with `policy.link`. It owns the
`VG-LINK-0NN` namespace (compiler/schema/interfaces.md §2) and nothing else.

```
vg-link.mjs link  --policy <policy.json> [--root <dir>] [--record <out.json>]
                  [--work <dir>] [--allow-empty] -- <the whole link command>

vg-link.mjs recheck <record.json | directory> --root <dir> [--allow-empty]
```

Link with LLD (`-fuse-ld=lld`). It is the only linker whose map is read here. A link by
GNU ld or gold that has no finding is exit 3, because which input defines the entry
point is not known.

## The one design decision everything else follows from

**The map is produced by the wrapper.** There is no flag that accepts a map
file, and a link command line that names the map — `-Wl,-Map=`, `-Wl,-M`,
`--print-map`, any spelling — is refused with exit 4 *before the linker runs*.

If the wrapper accepted a map handed to it, the caller would be supplying the
evidence. A verdict computed from a supplied map describes a link that never
happened and carries the authority of a check that never ran, which is strictly
worse than having no check: the second is visibly absent, the first is a green
tick. So the wrapper picks an unguessable path under its own working directory,
asserts the file does not already exist, runs the link, and then verifies the
file it reads is the one it named and that this run wrote it. The provenance
travels with the parsed map into `lib/verdict.mjs`, which refuses to produce a
verdict without it — deliberately awkward, so that no future caller can get a
verdict out of a map of unknown origin by taking a shorter path.

## Two captures, kept separate

The map and `-Wl,-t` see different things, and neither is sufficient. A third, the
list of files the linker read, answers only the question of
[linker scripts](#linker-scripts).

| | in the map | in `-Wl,-t` |
|---|---|---|
| object files | yes | yes |
| archive members | yes, as `lib.a(member.o)` | yes |
| shared libraries | **no** — they contribute no input section | yes |
| the dynamic loader | no | yes |
| the linker script | no | no — asked for separately, see [Linker scripts](#linker-scripts) |
| symbol → defining input | yes | no |
| `.init_array` contributors | yes | no |

Two consequences that were measured rather than assumed:

- **`-Wl,-t` goes to the linker's STDOUT, not stderr.** A wrapper that captures
  the linker's output the way one captures diagnostics records an empty input
  list and then reports a link with nothing wrong in it. In the measured link,
  stdout held eleven lines and stderr held nothing.
- **A `.so` never appears in a map.** A check built on the map alone cannot see
  a library substitution at all.

The two are recorded as separate `sources` per input and merged nowhere. An
input the map has and the trace does not is `VG-LINK-008`: everything that
contributed bytes was opened, so the two accounts of the link disagree.

## The map's grammar is its indentation

```
             VMA              LMA     Size Align Out     In      Symbol
            1670             1670      174    16 .text
            1670             1670       26    16         /lib/x86_64-linux-gnu/Scrt1.o:(.text)
            1670             1670       26     1                 _start
            2840             2840        8     8         main.o:(.init_array)
```

Four fixed columns — VMA, LMA and Size in hex, Align in decimal — then one
space, then an indentation of 0, 8 or 16 further spaces which is the *only*
thing distinguishing an output section from an input section from a symbol. A
parser that splits on whitespace loses that, and then reports `_start` as a
linker input, which the policy fails to authorise. `test/map-parse.test.mjs`
asserts the distinction directly.

## Findings

| id | severity | meaning |
|---|---|---|
| `VG-LINK-001` | high | an object the policy does not authorise was linked in |
| `VG-LINK-002` | high | an archive member the policy does not authorise was pulled in |
| `VG-LINK-003` | high | a shared library the policy does not authorise |
| `VG-LINK-004` | high | a linker script was used, however it reached the linker, and the policy forbids them |
| `VG-LINK-005` | high | the linker itself is not authorised |
| `VG-LINK-006` | critical | the artefact on disk is not the one this link produced |
| `VG-LINK-007` | critical | the map was not produced by this wrapper |
| `VG-LINK-008` | high | the map and the input trace describe different links |
| `VG-LINK-009` | high | `.init_array` carries a contribution from an unauthorised input |
| `VG-LINK-010` | high | the entry point is defined by an unauthorised input. A file whose entry address is 0 has none, as nearly every shared library |
| `VG-LINK-011` | high | the link command line could not be fully observed |
| `VG-LINK-012` | high | a symbol `policy.link.symbolProviders` names is defined by an input that is not its approved provider |
| `VG-LINK-013` | critical | a generated object linked in does not have the digest its generation record gives |
| `VG-LINK-014` | critical | a file the link opened has a pinned basename and different bytes |

013 and 014 are critical for the reason `VG-PLG-003` is: the policy named the
file *and* its bytes, and the bytes differ.

Exit codes are the shared ones (interfaces.md §7): 0 clean · 1 the linker failed
· 2 findings at or above `failOn` · 3 a check could not be completed · 4 the
observation or the policy cannot be trusted.

## Absent is not empty, and neither is clean

`policy.link` is the interface; the permitted key set is read out of
`compiler/schema/policy.schema.json` at run time rather than repeated here, so
this component cannot drift from the contract by being edited. It carried four
keys until the three origin keys below were added to the schema.

| policy state | what happens |
|---|---|
| `allowedObjects: [...]` | every object is compared with it |
| `allowedObjects: []` | an explicit decision: no object is authorised, every one is a finding |
| `allowedObjects` absent | object authorisation **was not checked** — exit 3, and every input it could not check is printed by name |
| `link` absent | nothing about the link can be checked — exit 3 |
| `forbidLinkerScripts` absent | the schema's default is `true`; absent does not read as permitted |

A policy entry matches an input by exact string, by glob (`*` within a path
segment, `**` across), or — only when the entry contains no `/` — by basename.
The record says which of the three matched, because a basename match is the
weakest and a reader should be able to see it was the one relied on.

## Linker scripts

`forbidLinkerScripts` is about what the linker read, and the command line does
not say what that was. All of these hand LLD 18.1.3 a script (measured), and LLD
itself still exits 0 when the script makes the program lose a constructor: `-T x`, `-Tx`,
`-Xlinker --script=x`, `--for-linker`, `-Wl,-T -Wl,x`, clang's `-Ttext`; the file as
an input, with no suffix or as `x.o`; `-lfoo` where `libfoo.so` is a text; an `INPUT` or
`INCLUDE` in another script; a clang configuration file, `CCC_OVERRIDE_OPTIONS`,
a gcc specs file, `LIBRARY_PATH`. So there are two readings, joined into one finding
per script.

- **The linker is asked.** The wrapper adds `--dependency-file=<its own path>`. LLD
  18.1.3, GNU ld 2.42 and gold write every file they read into it, by every route
  above, and the linked bytes are the same with and without the option (measured
  with all three).
- **The command line is read** for the options that name a script, through
  `-Wl,`, `-Xlinker` and `--for-linker`. It gives the finding the option to name.

The list also holds version scripts, dynamic lists and files of names, so the
content of each file decides, not its name (`lib/input-kind.mjs`):

| content | is |
|---|---|
| only `OUTPUT_FORMAT` `OUTPUT_ARCH` `TARGET` `GROUP` `INPUT` `SEARCH_DIR`, with nothing but names in them | a stub, no finding: `libc.so`, `libm.so` and `libgcc_s.so` of a glibc system are this. A script that a stub names is in the list itself |
| any other linker script statement, `vgx = 1;`, `PROVIDE`, `EXTERN` and `INCLUDE` among them, and one of the six above that holds more than names | a script |
| a version script, a dynamic list, a list of names, a text that begins with a lower-case word and assigns nothing to it | no script: as an input, all three linkers fail on it |
| something else, a file whose name is not UTF-8, or one that is gone or changed since the linker wrote the list | not known: exit 3 under a policy that forbids scripts. A file that is gone or changed is taken for an object or data where LLD's trace has it as an input |

Measured on one Ubuntu 24.04 machine: of 8,766 libraries and start-up objects,
8,746 are objects and 20 are stubs; the 167 linker scripts that its binutils and
its Arm toolchain install are all scripts.

**The list leaves two questions open**, and for them the command that the driver
prints for `-###` is followed as well: its script options, inputs and `-l`
libraries, and what those name in turn. That is another run of the driver, so it
is done only for a link where one of them comes up.

- *As what was a file read?* The list does not say. `module.exports = {...};` and
  `width = 80;` are linker scripts from beginning to end, and data where they stand
  behind `--format=binary`. A text that the trace has as an input is data when the
  command names it nowhere else, and is judged by its content when it does.
- *Is it the file of that name?* LLD writes `a\b.txt` as `a/b.txt`, and `x/../b.txt` as
  `b.txt`, which is another file where `x` is a symbolic link (measured). When the
  command line, `LIBRARY_PATH` or a stub has such a name, or options come from a
  response, configuration or specs file or from `CCC_OVERRIDE_OPTIONS`, the names of
  the command are compared with the list, and the file that was opened is judged too.

When the command cannot be had or followed to its end, that is exit 3 under a policy
that forbids scripts.

**When the linker writes no list**, because it does not know the option or something
between the wrapper and the linker takes it away, the printed command is all there
is. The run says so in one line, and what could not be followed is exit 3: more than
eight files deep, a file that is not found, a name that is not UTF-8. When there is
no such command either, only the command line is left, and a policy that forbids
scripts gets exit 3. A linker that does not know the option fails on it, so a link
that fails is run once more without it. The second run is the one that counts and
the one whose messages are shown.

The record has it under `observation`:

| key | holds |
|---|---|
| `provenance.linkerReads` | `from`: `dependency-file`, `printed-command` or `nothing`; `why`, when it is not the first; `files`: how many |
| `command.scripts[]` | `seenBy`: `command-line`, or the `from` above, or both; `namedBy`: the option; `sha256` |
| `command.scriptsUnread[]` | the files that could not be judged and why, only when there are any |

A policy with `forbidLinkerScripts: false` gets the same record and no finding.

A command line, or a configuration or specs file it names, may have a
`--dependency-file` of its own. The linkers write only the last one, which is the
wrapper's, and the same bytes are then written to the caller's.

What this does not see:

- **The files are read after the link.** One that was replaced is judged by its new
  content if that was within the same tick of the filesystem's clock as the list, if
  it is on another filesystem than `--work`, or if a directory or a second symbolic
  link on the way to it was replaced and not the file.
- **A file that is gone or changed and that LLD's trace has as an input** is not asked
  about further. It was an object or data. That it was read as a script as well is
  not found out.
- **A stub given with `-T` by a configuration file** is judged as a stub. Measured with
  LLD: one that names no file changes nothing in the output. One that names files
  adds them where the option stands, and they are judged as every other input is.
- **A stub can say in which format a file is read.** `TARGET(binary)` in one makes data
  of the objects behind it, as `--format=binary` does on the line (measured). Neither
  is a finding.
- **A configuration file that clang reads without being told to** (`clang.cfg`) does not
  make the wrapper look at the printed command. A `--dependency-file` that only such a
  file has is not written, and a name in it that LLD rewrites is taken as listed.
- **An object can ask for a library by a name that LLD rewrites**
  (`#pragma comment(lib, "x/../b.txt")`). Objects are not read for that, so the file
  that the list names is judged, and a script behind the symbolic link is exit 0
  (measured). Under a plain name it is found like any other.
- **mold and other linkers were not measured.** One that ignores the option without
  a list goes by the printed command.

## Where a definition came from

`allowedObjects` answers "may this input be linked in". It cannot answer "may
`aes_encrypt` come from here": an application's own object is authorised to be
linked, and if it defines `aes_encrypt` itself the archive member that should
have provided it is never extracted. Nothing fails. Measured: `shadow.o` with
its own `aes_encrypt`, linked with `-lapproved`, passes every check above with
`shadow.o` authorised and `libapproved.a(aes.o)` absent from the link.

Three keys were added to the schema's `link` section for that, one per catalogue
entry of kind must-originate-from (compiler/schema/properties.json). They are
**additions to `policy.schema.json`**, not something this component reads on
its own, and the whole `link` subtree is now also validated by
`compiler/driver/lib/jsonschema.mjs` — the driver's validator, so that the two
programs that read one policy agree on whether it is well formed.

| key | question | finding |
|---|---|---|
| `symbolProviders` | each definition of a named symbol, attributed by the map to the object or archive member that provided it, against `providers` | `VG-LINK-012` |
| `generatedObjects` | the bytes of each recorded generated object the link opened, against the digest recorded when it was generated; the finding names the definitions the map attributes to it | `VG-LINK-013` |
| `pinnedLibraries` | the bytes of every file the linker's trace says it opened whose basename is pinned, against the pin | `VG-LINK-014` |

```json
"symbolProviders": [{ "symbols": ["aes_encrypt"], "providers": ["libapproved.a"],
                      "control": { "symbol": "approved_selftest", "provider": "libapproved.a" } }],
"generatedObjects": { "objects": [{ "object": "gen/gen_table.o", "sha256": "…",
                                    "generator": "gen/gen.sh", "inputSha256": "…" }],
                      "control": { "symbol": "gen_ctl", "object": "gen/gen_ctl.o" } },
"pinnedLibraries":  { "pins": [{ "name": "libfoo.so", "sha256": "…" }], "control": "libapproved.a" }
```

**Every rule carries a control, and a broken control is not a pass.** An
attribution step that has stopped resolving anything says "no definition from
an unapproved provider" for every symbol, which is what a clean link says. A
digest step that returned nothing finds no mismatch. So each rule names
something whose answer is known in advance — a symbol whose provider is known, a
recorded object expected to match, a pin expected to match — and when that
answer does not come back the rule is BROKEN and the run is exit 3. A mismatch
read while the control was broken is counted as *unverified* and is not a
finding, the convention compiler/elf-verifier's byte scan already follows. A
control that names no pin or no recorded object is refused when the policy is
read (exit 4), because it could never hold.

**The bytes are the bytes of the file the linker opened, read from its trace.**
`-lfoo -Lpinned` suggests `pinned/libfoo.so`; which file the search ended on is
another matter. Measured with clang-18 and LLD 18.1.3: with `LIBRARY_PATH=rogue`
in the environment and a command line naming only `-Lpinned-nofoo`, the trace
says `rogue/libfoo.so`, the recorded command line does not mention `rogue` at
all, and the pin reports `VG-LINK-014` on `rogue/libfoo.so`. A pin's `name` is a
basename and never a path, so a file of that name is compared wherever it was
found; the same bytes from another directory (`pinned-nofoo/libpin.a`, a copy)
read MATCH, because the pin is about bytes. Every opened file's digest is in
the record under `observation.files`, pinned or not.

What was measured, all through the CLI against real links (the live suite
repeats each one):

| link | reading | exit |
|---|---|---|
| `app.o -lapproved` (lld) | `aes_encrypt` APPROVED from `libapproved.a(aes.o)`, control HELD | 0 |
| `shadow.o -lapproved` (lld) | `aes_encrypt` UNAPPROVED from `shadow.o`, `VG-LINK-012` | 2 |
| `twin.o -lapproved` (lld), a `static noinline` copy | two definitions: one UNAPPROVED (`twin.o`), one APPROVED | 2 |
| generated objects as recorded (lld) | MATCH, MATCH, control HELD | 0 |
| `gen_table.o` regenerated from a changed input / hand-edited (lld) | MISMATCH, `VG-LINK-013` naming `gen_alpha, gen_beta` | 2 |
| pinned archive, static library and `.so` as built (lld) | MATCH ×3, control HELD | 0 |
| `pinned/libfoo.so` or `pinned/libpin.a` overwritten, same name and path (lld) | MISMATCH on that file, `VG-LINK-014`; `allowedLibraries` authorised it by name | 2 |
| `libfoo.so` found through `LIBRARY_PATH` (lld and bfd) | MISMATCH on `rogue/libfoo.so`, `VG-LINK-014` | 2 |

What this does not see, stated so the boundary is visible:

- **A function the optimiser inlined leaves no symbol.** Measured: the same
  `static` copy as `twin.o` without `noinline`, at -O2, is folded into `main`;
  the map has one `aes_encrypt`, the archive's, and the link reads **clean,
  exit 0**. The hand-rolled code is in the image and nothing here attributes
  it. `test/origins.test.mjs` pins that reading so that it is visible, not so
  that it is accepted.
- **A shared library defines nothing in a map.** A named symbol provided by a
  `.so` has no definition to attribute: it reads ABSENT and the run is exit 3,
  not approved. Measured with `libapproved.so`, where the control lives in the
  same `.so` and is BROKEN as well. The bytes of that `.so` are what
  `pinnedLibraries` can speak to.
- **GNU ld's map is not parsed** (see below), so under bfd the attribution
  step resolves nothing: both controls that depend on it read BROKEN, exit 3 —
  measured, including a regenerated object whose mismatch was read and held back
  as unverified. `pinnedLibraries` needs only the trace and **does** work under
  bfd (measured clean and substituted). Under bfd every link is exit 3 anyway,
  because the entry point cannot be resolved without a map; a reader should not
  take a bfd 3 for a pin failure, and the record says which it was. gold was not
  measured.
- **lld's trace omits an archive from which nothing was extracted.** A pin on
  it reads NOT_OPENED, exit 3. bfd's trace lists every archive it walked, once
  per pass (`libgcc.a` four times in the measured link).
- **The digest is taken after the link.** The trace exists only once the linker
  has finished, so a file replaced between the linker reading it and the
  wrapper reading it is digested as the replacement.
- **`generator` and `inputSha256` are carried, not checked.** What is compared
  is the object's bytes with the recorded digest. That the recorded generator,
  given the recorded input, produced those bytes is the generation record's
  claim; checking it belongs to whatever wrote the record. A generated object
  that arrives as an archive member is not digested here (exit 3: pin the
  archive instead).
- **A provider is matched by name, not by bytes.** `providers: ["libapproved.a"]`
  is satisfied by any archive of that name, wherever the search found it. That
  is what `pinnedLibraries` is for, and a policy that means "this code, from
  these bytes" names the archive in both.
- **Binding is not in the map.** A local and a global definition of one name
  are both attributed and both judged; the map does not say which is which.
- **Under bfd an archive is filed as an object** in `observation.inputs`
  (unchanged behaviour of `observe.mjs`: bfd's trace gives a bare `lib.a`), so a
  policy for a bfd link authorises archives through `allowedObjects`.

## Paths in the record

interfaces.md §5 forbids absolute paths in a record: a digest over a
machine-specific string is reproducible on exactly one machine. Every input
therefore gets a portable **ref**:

```
main.o                                          under the link root
libarch.a(arch.o)                               under it, archive member
system:lib/x86_64-linux-gnu/Scrt1.o             a toolchain root
system:usr/lib/gcc/x86_64-linux-gnu/13/crtbeginS.o
withheld:rogue.o                                an account-named directory
```

The last form is the one that matters. A path through a per-user home directory
names an account, which no word list can contain and which is published the
moment it is committed. The path is withheld, the basename is kept, and the
withholding is recorded as a problem — reported rather than emitted, per §5.
`.` and `..` are collapsed first, so the two spellings of one crt object
(`/usr/bin/../lib/gcc/...` in the map, the same in the trace) become one ref
instead of a spurious `VG-LINK-008`.

## Counting

Both subcommands print

```
inputs=N checked=N skipped=S
```

and exit non-zero when `N` is 0 unless `--allow-empty` was passed. Every skipped
case is printed **by name**: a count of skipped cases without their names tells
a reader that something was not checked without telling them what.

## Running the tests

The parsing and verdict logic is pure — no filesystem, no child process, no
clock — and runs anywhere:

```sh
node --test compiler/link-wrapper/test/refs.test.mjs \
             compiler/link-wrapper/test/map-parse.test.mjs \
             compiler/link-wrapper/test/trace-parse.test.mjs \
             compiler/link-wrapper/test/cmdline.test.mjs \
             compiler/link-wrapper/test/verdict.test.mjs \
             compiler/link-wrapper/test/external-map.test.mjs \
             compiler/link-wrapper/test/counting.test.mjs \
             compiler/link-wrapper/test/artifact-recheck.test.mjs \
             compiler/link-wrapper/test/canonical.test.mjs \
             compiler/link-wrapper/test/exit.test.mjs \
             compiler/link-wrapper/test/origins.test.mjs \
             compiler/link-wrapper/test/input-kind.test.mjs \
             compiler/link-wrapper/test/linker-reads.test.mjs
```

`input-kind.test.mjs` and `linker-reads.test.mjs` also write a few small files into
the system temporary directory, because what they test reads files.

`origins.test.mjs` reads real maps and traces (`testdata/org-*`) and supplies
the file digests itself, so that each case can say exactly whose bytes differ.
Whether a real file with a pinned name and different bytes is caught is the live
suite's question, not this one's.

Pass the files, not the directory: `node --test <dir>` throws
`MODULE_NOT_FOUND` on current runtimes. Let the shell expand a glob.

The live suite needs a real toolchain and **fails rather than skipping** when
there is none, because a skipped live test and a passing one are the same green
tick in a summary:

```sh
node --test compiler/link-wrapper/test/live-link.test.mjs           # 8 cases
VG_LINK_ALLOW_SKIP=1 node --test compiler/link-wrapper/test/live-link.test.mjs
```

With the variable set, the seven toolchain cases skip and are listed by name in
the output. `VG_LINK_SCRATCH=<dir>` moves the live build off the system
temporary directory.

The origin checks have a live suite of their own, under the same rule:

```sh
node --test compiler/link-wrapper/test/live-origins.test.mjs        # 14 cases
```

It needs clang that links through **both** `-fuse-ld=lld` and `-fuse-ld=bfd`,
and fails when either is missing. Each case copies one built lab, so a case that
overwrites `pinned/libfoo.so` cannot leak into the next, and every digest in its
policies is taken from the files as built, before any case swaps anything.

Linker scripts have one too, under the same rule and with the same two linkers:

```sh
node --test compiler/link-wrapper/test/live-scripts.test.mjs        # 18 cases
```

## The proofs of concept

```sh
VG_LINK_LAB=<dir> bash compiler/link-wrapper/tools/poc.sh
```

Ten cases, each in both directions: an unapproved object linked in (negative:
the approved link is clean), a post-link modification (negative: the untouched
artefact is not reported), an externally supplied map (negative: the ordinary
link is not refused), and the empty-scan guard. It fails if `clang-18` is
missing rather than reporting an empty success.

Every fixture carries a **control** whose zeroing cannot be optimised away —
`control_fn`'s buffer escapes into another translation unit — and the control's
authorisation is asserted in the positive run as well as the negative one. A run
in which the control moves says nothing about the thing being detected;
`tools/make-fixtures.sh` fails outright if the control's call site count reaches
zero, counted per function on `call void @llvm.memset` rather than on the
surviving `declare` line (interfaces.md §4).

## testdata/

Real output from LLD 18.1.3, captured by `tools/make-fixtures.sh`; regenerate it
with that script rather than editing by hand. A hand-written map agrees with the
parser by construction and proves only that the author was consistent with
themselves.

| file | link |
|---|---|
| `neg.map.txt` / `neg.trace` | two approved objects |
| `pos.map.txt` / `pos.trace` | the same, plus an unapproved object with a constructor |
| `arc.map.txt` / `arc.trace` | an archive member pulled in to resolve a symbol |
| `scr.map.txt` / `scr.trace` | a linker script that adds a section |
| `neg.elfhdr.hex` / `pos.elfhdr.hex` | the first 64 bytes of a real artefact, hex-encoded |

The `org-*` captures are written by `tools/make-origin-fixtures.sh`, a separate
script because re-running `make-fixtures.sh` rewrites the four above: they were
taken when the machine's default GCC was 13, and its crt objects have moved to
14 since. They are LLD 18.1.3 except the two `-bfd` ones, which are GNU ld 2.42.

| file | link |
|---|---|
| `org-crypto-ok.*` | `app.o -lapproved`: `aes_encrypt` from the approved archive |
| `org-crypto-shadow.*` | `shadow.o` defines its own `aes_encrypt`; the archive member is never extracted |
| `org-crypto-twin.*` | a `static noinline` copy beside the archive's: two definitions of one name |
| `org-crypto-inlined.*` | the same copy inlined at -O2: no symbol, the blind spot |
| `org-crypto-shared.*` | the approved implementation as a `.so`: nothing for the map to attribute |
| `org-crypto-bfd.*` | `app.o -lapproved` through GNU ld; its map is not one this parser reads |
| `org-gen-ok.*` | two objects from a generator's output |
| `org-pins-ok.*` | an archive, a static library and a shared library, as built |
| `org-pins-libpath.*` | `libfoo.so` resolved through `LIBRARY_PATH=rogue` |
| `org-pins-ok-bfd.*` | the pins link through GNU ld: archives in the trace, not members |

Two naming decisions, both forced by something outside this directory. The maps
are `.map.txt` because `.gitignore` ignores `compiler/**/*.map` — build products,
correctly — and a fixture that is never committed is a suite that only ever runs
on the machine that generated it; the ignore file is not this component's to
edit. The ELF headers are hex text rather than binary because a binary file is
reported as *skipped* by the repository's own scanners, and a fixture that
silently opts out of them is a small hole in a check that exists to have none.

## What this does not check

Stated rather than implied, because a reader is entitled to know where the
boundary is:

- **Only lld's map format is parsed.** GNU `ld` writes a different one. A link
  through `bfd` or `gold` produces no readable map here, and the wrapper reports
  that as exit 3 rather than as a clean link.
- **What a linker script does is not analysed.** Its content is read to tell a
  script from a stub or a list, and its use is a finding when the policy forbids
  scripts. When the policy permits them, the record names each script with its
  digest and says nothing about its effect.
- **A response file makes the command line unobservable** (`VG-LINK-011`,
  exit 3), in `-Wl,@file` as well. Expanding one is not implemented. A linker
  script in it is found all the same, by the linker's own list.
- **The linker is read from `-fuse-ld=` only.** Two other spellings choose it,
  and both were measured on 2026-12-07 to change which linker ran. clang's
  `--ld-path=<binary>` wins over `-fuse-ld=` in either order, and gcc's
  collect2 takes `-Wl,-fuse-ld=` over the driver's `-fuse-ld=`. Until that day
  this component read `lld` for `-fuse-ld=lld --ld-path=/usr/bin/ld.gold`, and
  a policy allowing only lld passed a gold link. Either spelling now makes the
  `allowedLinkers` question incomplete (exit 3), not a finding: a path does
  not say which linker it is, and `-Wl,-fuse-ld=` means different things
  under the two drivers. The compiler driver asks the same question of the
  command line (`VG-CFG-023`, `compiler/driver/lib/configured.mjs`), where
  `--ld-path` is read as deciding.
- **`recheck` proves the artefact has not changed since the link, not that it is
  the artefact anyone intended.** It compares with the digest the same run
  sealed; a record and an artefact replaced together would agree with each
  other. Binding the record to something outside this component is the evidence
  layer's job, not this one's.
