# forbidden bytes and symbol names — `elf.forbidden-bytes`, `elf.symbol-table`

`README.md` next to this file covers the introduction analysis, and
`artefact-README.md` covers the `VG-ART` hardening checks. This file covers two
readers that answer a narrower question at two checkpoints, the relocatable
object (`object`, `e_type` ET_REL) and the linked image (`linked`, ET_EXEC or
ET_DYN). The question: is this byte sequence, this defined function name, or
this external symbol in the file?

| File | What it is |
|---|---|
| `lib/byte-scan.mjs` | `elf.forbidden-bytes`. Looks for byte sequences in every section, and decompresses compressed sections first. |
| `forbidden-bytes.mjs` | Its command line. |
| `lib/symbols.mjs` | `elf.symbol-table`. Answers two questions: is a function of this name defined, and does the file ask for an external symbol of this name? |
| `symbol-scan.mjs` | Its command line. |
| `scan-matrix.mjs` | Builds six C sources with clang-18 and gcc-13 at -O0 and -O2, reads every artefact with both readers, and compares each reading with the measured table in `expected()`. |
| `data/scan-matrix.readings.json` | That measurement: 820 readings, and the 16 that differ when the runtime can decode zstd. |

Both readers refuse to report clean without a control that was found. If no
control is given, or a given control is not found, the result is BROKEN, exit 3.

## `elf.forbidden-bytes`

**What it counts.** Every occurrence of each forbidden needle in the file as
stored, then in each decompressed section. Debug sections are included: the
whole file buffer is read, not just the SHF_ALLOC sections. Text needles are
looked for in UTF-8, UTF-16LE and UTF-32LE. On x86-64 Linux, `wchar_t` is
UTF-32LE and `char16_t` is UTF-16LE. `hex:<digits>` is a raw byte needle. A
needle shorter than four bytes is refused, because a needle that short matches
by chance.

**Compressed sections.** The reader decompresses SHF_COMPRESSED sections
(`Elf64_Chdr`, zlib or zstd) and GNU `.zdebug_*` sections (a `ZLIB` magic, a
big-endian size, then a zlib stream). Any of the following puts the section in
`unread`:

- the section runs past the end of the file;
- the header is short, or names an unknown compression type;
- the runtime has no decoder for it;
- the stream does not decode;
- it decodes to a size other than the header declares;
- a section is named `.zdebug_*` but lacks the magic.

An unread section turns CLEAN into INCOMPLETE. zstd decoding uses
`zlib.zstdDecompressSync`. Node 24.14.1 has it and node 18.19.1 does not; both
were measured. Other node versions were not tried.

**Pieces.** If a needle is not present whole, the reader looks for a cover of
it made of pieces of at least four bytes, each found somewhere in the file. If
one exists, the reading is FRAGMENTS, exit 3: neither a hit nor clean. This is
what gcc-13 does with a stack array initialised from a literal. It stores the
array as immediates in `.text`, two to eight bytes at a time, so a whole-needle
search reads it CLEAN. Only UTF-8 and raw needles are looked for as pieces.

**Controls.** `--expect` takes a needle that must be present anywhere.
`--expect-debug` and `--expect-nondebug` take one that must be present inside,
or outside, a `.debug_*` / `.zdebug_*` section. A debug-scoped control shows
that the debug sections were actually read.

| Verdict | Exit | When |
|---|---|---|
| CLEAN | 0 | every control found, no needle whole or in pieces, every section read |
| HITS | 2 | a needle found whole (in a section that was read) |
| FRAGMENTS | 3 | no needle whole, but one covered by pieces |
| INCOMPLETE | 3 | a section could not be read; also a missing control when a section could not be read, because the control may be inside that section |
| BROKEN | 3 | no control given, or a control not found. Any hits are reported as `unverified`, not as hits |
| — | 4 | malformed invocation, or `--checkpoint` disagrees with the file's `e_type` |

**What it does not see.** Each of these reads CLEAN when the thing is in fact
there:

- a value computed at run time (arithmetic, XOR, base64 or hex text of the
  bytes, or bytes assembled from parts);
- pieces under four bytes;
- a wide string that was stored as pieces;
- an encoding other than the three above, such as UTF-16BE or a legacy code
  page for non-ASCII text;
- anything outside the one file given: split DWARF (`.dwo`, `.dwp`), a
  separate debug file named by `.gnu_debuglink`, what the image loads at run
  time.

An archive (`.a`) is not read member by member. It starts with `!<arch>`, not
the ELF magic, so it reads as unreadable, exit 3; each object has to be given
on its own.

It finds only the needles it is given. It cannot find a secret nobody listed.

## `elf.symbol-table`

**`--question defined`.** Is a FUNC or GNU_IFUNC symbol of this name defined
(`st_shndx` not UNDEF), in `.symtab` or `.dynsym`? A clone (`name.part.0`,
`name.constprop.0`, `name.cold`, `name.llvm.N`) counts as the name, and a
version suffix (`@...`) is stripped.

- A file with no `.symtab` is BROKEN, because `strip` removes every local name.
- `--exported-only` asks the narrower question that `.dynsym` can answer: is
  the name exported? In an object it reads GLOBAL/WEAK symbols with DEFAULT or
  PROTECTED visibility.

**`--question referenced`.** Does the file ask for an external symbol of this
name?

- At `object`, it counts relocations against an undefined symbol of that name,
  plus an undefined symbol with no relocation. `--within <function>` counts
  only relocations whose offset falls inside that FUNC symbol's
  `[st_value, st_value+st_size)` in the same section. A control can be scoped
  the same way, as `function::symbol`. If no function of the `--within` name
  is defined (it was inlined or removed), the reading is NOT_OBSERVED, never
  CLEAN.
- At `linked`, it counts undefined entries in `.dynsym` (imports), and records
  their JUMP_SLOT or GLOB_DAT relocations. Function scoping is refused there
  (exit 4): a linked image is read at image granularity.
- A static image has no import table, so the reading is NOT_OBSERVED.
- A symbol defined inside the image is called without an import, so it is
  also NOT_OBSERVED.

A symbol table or relocation section whose stated extent runs past the end of
the file is only partly read. Such a file is BROKEN for `defined` and
NOT_OBSERVED for `referenced`.

| Verdict | Exit | When |
|---|---|---|
| CLEAN | 0 | every control found, nothing forbidden |
| HITS | 2 | a forbidden name defined / referenced |
| NOT_OBSERVED | 3 | the question cannot be read from this file (see above) |
| BROKEN | 3 | no control given, a control not found, no `.symtab` where one is needed, or a symbol table that runs past the end of the file |
| — | 4 | malformed invocation, scoping at `linked`, or `--checkpoint` disagreement |

**What it does not see.**

- *The code behind a name.* A static function inlined into its caller has no
  symbol, so `defined` reads CLEAN, but its code is still in the caller. The
  matrix shows this for `vg_debug_dump_state` at -O2 on both compilers.
- *Calls without a named import.* Calls through a pointer from `dlsym`, a
  syscall in inline assembly, and direct calls inside a static image are all
  invisible.
- *Renamed calls.* gcc-13 -O2 replaces `strcpy` with `__strcpy_chk` under the
  `_FORTIFY_SOURCE` it predefines. A policy that lists only `strcpy` reads CLEAN
  there. This was measured, and the matrix carries both names.
- *Symbol versions.* They are not compared, so `system` matches any version
  of it.
- *Other relocation formats.* `SHT_REL` relocations are reported as not
  observed rather than read.

## Running it

```
node compiler/elf-verifier/forbidden-bytes.mjs --artifact a.o \
     --forbid-file withdrawn.txt --expect <a string that must be there>
node compiler/elf-verifier/symbol-scan.mjs --artifact app --question referenced \
     --forbid system --expect getenv
node compiler/elf-verifier/scan-matrix.mjs --out <workdir>       # needs clang-18 and/or gcc-13, and strip
node --test compiler/elf-verifier/test/byte-scan.test.mjs compiler/elf-verifier/test/symbols.test.mjs \
     compiler/elf-verifier/test/scan-matrix.test.mjs
```

`test/byte-scan.test.mjs` and `test/symbols.test.mjs` use synthetic files
built byte by byte. They need no toolchain, and they cover the branches a real
toolchain will not produce on demand: unknown compression, a stream of the wrong
size, a table past the end of the file, an `SHT_REL` section.

The `REAL:` cases in `test/scan-matrix.test.mjs` build the matrix in a temp
directory. If neither compiler (or `strip`) can run, they fail.
`VG_ART_ALLOW_SKIP=1` authorises a named skip, as in
`artefact-scan-verdicts.test.mjs`.

## What the matrix measured, and where

These are the readings in `data/scan-matrix.readings.json`. Each catalogue
entry the byte rows are for has both a HITS and a CLEAN reading, for both
compilers at both levels, at both checkpoints, and the test asserts it. Each
CLEAN reading of a secret needle comes from the build, not from editing the
source:

- the test credential and the withdrawn value sit under `#if VG_DEV`, so the
  release build (`-DVG_DEV=0`) never compiles them. That is the preprocessor,
  not the optimiser;
- a dead branch, and a ternary on a compile-time constant (the internal URL),
  are gone even at -O0;
- an unused internal const is gone on clang in every row. gcc-13 keeps it in
  `.rodata` at -O0; at -O2 it is gone from `.rodata` but kept in `.debug_str`
  when built with `-g`;
- an external const that nothing uses is HITS in the object, and is removed by
  `--gc-sections` at link.

Build paths:

- `-fdebug-prefix-map` alone leaves the path in `.rodata` through `__FILE__`.
- `-ffile-prefix-map` removes it, **as long as the compiler does not record its
  own command line** (2026-12-07). A recorded command line puts the build root
  into `DW_AT_producer` in `.debug_str` three times: the
  `-ffile-prefix-map=<root>=.` argument itself, the source path and the `-o`
  path. No prefix map rewrites it. This was first seen on CI: ubuntu-latest's
  clang 18.1.8 (20ubuntu8) recorded the command line by default, and every clang
  `*-filemap` cell read HITS in `.debug_str` (run 47751503411). The same three
  hits were reproduced here on clang 18.1.3 by adding `-grecord-command-line`.
  gcc-13 records its switches by default, but it leaves the prefix-map options
  out and records no file names, so its cells stayed CLEAN. The matrix now
  passes `-gno-record-gcc-switches` on every row that emits debug info, so the
  distribution's default no longer decides the cell. The leak is real for any
  build that records the command line, and a byte scan is what catches it.
- With `-gz=zlib -fmacro-prefix-map`, the path exists only inside compressed
  debug sections. A raw byte scan reads that file CLEAN; this reader reads it
  HITS, and the test asserts both.

Where it was measured: one Ubuntu 24.04 machine under WSL2, x86-64, with clang
18.1.3, gcc 13.3.0 and GNU ld 2.42. No other linker (lld, gold, mold), no LTO,
no other architecture, no other compiler version, and no build of anyone
else's code was measured. A different compiler version is not this table: the
generator refuses to compare it unless `--any-version` is given, and then it
reports a comparison, not a pass.
