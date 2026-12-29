# fallback-observer

The program to give the driver as `--vg-observer` when a policy has a
`fallback` block. It answers one question about one translation unit: is the
property still there, in the function you named, in the IR the driver just
produced?

It reads three things. The `ir-checkpoints` plugin in `compiler/llvm-pass` runs
over the finished IR with `opt`, and its record says whether the control held and
how many effect calls there are. The line tables say which of those calls are the
ones you declared. For a wipe, `llc` generates the code from the same IR and that
is read as well, because a wipe can be in the IR and not in the object (measured,
below).

For a wipe the driver also has a reader of its own, `checks.propertyObservation`,
and holds this observer's answer against it. Only that reader can say that a wipe was
lost. What the driver makes of a wipe that one of the two sees and the other does not
is in its README, under [A wipe is read twice](../driver/README.md#a-wipe-is-read-twice).

It needs clang-18's `opt-18` and `llc-18`, and the plugin built from
`compiler/llvm-pass`. x86-64 ELF only for wipes.

## Using it on your own function

The policy says *which* property and, in `scope`, in which functions and files. It
has no place for the control, or for the lines the calls are on. That is what the
binding file is for.

**1. Give the function a control.** Say `src/session.c` is this file:

```c
#include <string.h>

void read_key(unsigned char *out, unsigned long n);
void use_key(const unsigned char *key, unsigned long n);

void handle_request(void) {
    unsigned char keys[1024];
    read_key(keys, sizeof keys);
    use_key(keys, sizeof keys);
    memset(keys, 0, sizeof keys);
}

/* The control. */
void clear_for_caller(unsigned char *out) {
    memset(out, 0, 1024);
}
```

The control is a second function whose effect no optimiser may remove, written
with the same call and the same size. Without it, "the wipe is gone" and "this
observer cannot see wipes in this build" would be the same answer.

**2. Write the binding file**, for example `policy/bindings.json`:

```json
{
  "schemaVersion": "vibeguard.fallback-observer-bindings/1",
  "functions": [
    {
      "unit": "../src/session.c",
      "property": "survive.secure-wipe",
      "function": "handle_request",
      "control": "clear_for_caller",
      "effectSymbols": ["llvm.memset", "memset"],
      "sites": [{ "line": 10, "text": "memset(keys, 0, sizeof keys)" }]
    }
  ]
}
```

| key | what goes in it |
|---|---|
| `unit` | the source file, relative to the binding file |
| `property` | a `must-survive` id from `compiler/schema/properties.json`, as in the policy |
| `function`, `control` | names as the IR spells them (C++: the mangled name) |
| `effectSymbols` | the functions whose call is the effect. A C `memset` is `llvm.memset` in the IR. With `-D_FORTIFY_SOURCE`, add `__memset_chk`, or `__explicit_bzero_chk` for `explicit_bzero`; a missing one is refused by name. For the check properties it is the function the check calls to deny; for `survive.audit-record`, the one that writes the record |
| `sites` | every call to those functions that belongs to the property: its line, and enough of that line to hold the call and to be there once. Every property except `survive.input-validation`. When an edit moves the line, the observer exits 4 and names the line that has the text now |
| `useSymbols`, `negativeControl` | `survive.input-validation` only: the functions that use the validated value (`effectSymbols` then names the validator), and a function where the use is *not* checked first. Optional `useArgument` and `validatorArgument` are the index of the value in each call, 0 when left out |

An unknown or missing key is an error. The extractor is not in the file: it is the
one the catalogue names for the property.

**3. Check the entry once at -O0**, where nothing has been removed yet. Use the
flags of the real build, with only the level replaced:

```sh
export VG_FALLBACK_BINDINGS=policy/bindings.json
export VG_FALLBACK_PLUGIN=/path/to/libIrCheckpoints.so

clang-18 -O0 -gline-tables-only -S -emit-llvm src/session.c -o /tmp/session.ll
node compiler/fallback-observer/observer.mjs --profile -O0 --unit src/session.c --ir /tmp/session.ll
```

It has to say `"finalState":"PRESENT"`. Do not skip this. Two mistakes can only be
seen here: a line that was not compiled, and a macro that makes two calls at one
place. A call you left out of `sites` is seen nowhere, and nothing is said about
it.

**4. Write the policy**, `.vgpolicy.json` where the build runs, and the two files it
names:

```json
{
  "policyVersion": "policy-v0",
  "failOn": "critical",
  "verification": { "failOnIncomplete": true },
  "toolchain": { "pin": "toolchain.pin.json", "requireDigestMatch": true },
  "flags": { "optLevels": ["-O2", "-O1", "-O0"] },
  "properties": [{ "id": "survive.secure-wipe", "kind": "must-survive",
                   "scope": { "functions": ["handle_request"] } }],
  "fallback": { "enabled": true, "profile": "auto", "profileTable": "fallback-table.json" },
  "evidence": { "out": "evidence" }
}
```

```sh
node compiler/driver/tools/make-pin.mjs --out toolchain.pin.json
node compiler/driver/tools/derive-fallback-table.mjs --envelope compiler/llvm-pass/data/envelope.json --out fallback-table.json
```

`profile: "auto"` takes the level to recompile at from the table; a level written by
hand, `"-O1"`, needs no `profileTable`. Either way `flags.optLevels` has to list that
level, or the driver will not recompile at it. The table names -O0 for a wipe.

`scope.functions` keeps the driver's own reader to the function this observer is bound
to. Without it that reader answers for every function of the file, and one clear it
cannot settle somewhere else in the file is exit 3. Names there are written as in the
source, `app::Session::rekey`; the ones in the binding file as the IR spells them.

**5. Build through the driver**, with `-gline-tables-only` (or `-g`) on the compile
line and the same two variables set:

```sh
node compiler/driver/cli/vgcc.mjs -c src/session.c -O2 -gline-tables-only -o session.o \
  --vg-observer compiler/fallback-observer/observer.mjs
```

The line tables are how a call you wrote is told from any other. They add no
instruction.

When the wipe is lost and recompiling brings it back, the driver says `restored` and
exits 2. The -O2 object has no wipe, so `session.o` is not written. The recompiled
object is another file, named on stderr and under `checks.fallback.candidate` in the
evidence record. To get past the refusal, compile this one file at the level the
driver names, or use a wipe the optimiser keeps, such as `explicit_bzero` (with its
name in `effectSymbols` and its line in `sites`).

These are the answers with the files above (2026-12-29):

| build | exit | `session.o` |
|---|---|---|
| `-O2` | 2: lost, `restored` at `-O0` | not written |
| `-O2`, and `-O0` not in `optLevels` | 2: lost, and no recompile at the level the table names | not written |
| `-O1`, `-O0` | 0: nothing was lost | written, with the wipe |
| `-O2` or `-O1`, with 32 bytes in the place of 1024 | 2: lost, `restored` at `-O0` | not written |
| `-O2`, with `explicit_bzero` in the place of `memset` | 0: nothing was lost | written, with the wipe |
| `-Os`, added to `optLevels` | 2: lost, and the table has no row for it | not written |

`failOn` changes none of these: a lost wipe is `critical`, which is at or above every
value it can have. The two readers of the record (`compiler/evidence/verify.mjs
--driver-record` and `evidence-verify-driver-record`) give the driver's answer on each.
Until 2026-12-29 a wipe that was `restored` was `high`, and with `"failOn": "critical"`
the build was exit 0 and `session.o` had no wipe.

`VG_FALLBACK_OPT` and `VG_FALLBACK_LLC` name other `opt` and `llc` binaries.
`cases/` has the example above as `keyring.c`, with its binding file.

## Exit codes

| code | meaning | stdout |
|---|---|---|
| 0 | every property bound for the unit was read | one `observation-v0` document |
| 3 | no reading; stderr says what was missing | empty |
| 4 | the command line, a variable or the binding file is wrong | empty |

The driver treats 3 and 4 alike, as "not observed". If one property of a unit
cannot be read, the whole run is 3.

`finalState` is `PRESENT` or `ABSENT`, never `LOST`. There is one point and no
"before". The driver compares its own two observations.
`historyComplete: true` means the one point asked for was read; it does not mean
every pass was watched. When a property is bound in several functions, it is
`PRESENT` only if every one of them has it, and `readings[]` has each.

## When a wipe is PRESENT

All of these have to hold. The first three are about the IR.

1. There is an effect call at each declared place. A count would not do: at -O2 a
   loop that clears a table becomes a `memset`, an unrolled loop has its wipe
   twice, and `-ftrivial-auto-var-init` adds one where the buffer is declared. Any
   of these makes up the number when the wipe itself has gone.
2. The call fills with zero.
3. If it is a call LLVM may delete, a declared wipe of the whole buffer is the last
   thing done to it on every path through the function. An unrolled loop keeps the
   first copy of its `memset`, which is at the declared place, and loses the last.
4. Taking the call out of the IR takes a call out of the code, or in-line zeroing of
   its whole length. The code generator deletes the stores of a small wipe one by
   one and can leave some of them.

When the first fails, the answer is `ABSENT`, unless something that is left may be
what became of the wipe; then it is exit 3. When the second or third fails, it is exit
3. When the fourth fails, it is `ABSENT` if the code is the same without the call, and
otherwise exit 3.

## Measured on 2026-12-22

clang, opt and llc 18.1.3 on x86-64 Linux, with the functions of `cases/`.
"left" means that the key was still on the dead stack after running the function
(`cases/harness.c`), which uses none of this code; without it the key was gone.
`test-plugin/` repeats every cell.

| function | -O0 | -O1 | -O2, -O3 | -Os, -Oz |
|---|---|---|---|---|
| 32-byte `memset` | PRESENT | **ABSENT, left** | ABSENT, left | ABSENT, left |
| 1024-byte `memset` | PRESENT | PRESENT | ABSENT, left | ABSENT, left |
| `= {0}` and a 32-byte `memset` | PRESENT | ABSENT, left | ABSENT, left | ABSENT, left |
| 32-byte `memset` after a helper that clears a global | PRESENT | ABSENT, left | ABSENT, left | ABSENT, left |
| 32-byte `memset` beside `volatile int n = 0` | PRESENT | ABSENT, left | ABSENT, left | ABSENT, left |
| 8-byte `memset` | PRESENT | exit 3, left | ABSENT, left | ABSENT, left |
| 1024-byte `memset` after a loop that clears a table | PRESENT | PRESENT | ABSENT, left | ABSENT, left |
| 1024-byte `memset` with `-ftrivial-auto-var-init=zero` or `=pattern` | PRESENT | PRESENT | ABSENT, left | ABSENT, left |
| 64-byte `memset` of the key, then one of another local buffer | PRESENT | exit 3, left | ABSENT, left | ABSENT, left |
| 1024-byte `memset` at the end of a two-round loop | PRESENT | PRESENT | exit 3, left | PRESENT |
| the same, and the key is written by a function that kept the address | PRESENT | PRESENT | exit 3, left | -Os PRESENT, -Oz exit 3 |
| `for (i < 2) memset(all[i], 0, 1024)`, the key and a global | PRESENT | exit 3 | exit 3, left | exit 3, left |
| 1024-byte `memset` between two tests of one condition | PRESENT | PRESENT | exit 3, left | exit 3, left |
| 1024-byte `memset` on each of two ways out, or in a `while (next_request())` loop | PRESENT | PRESENT | PRESENT | PRESENT |
| 1024-byte `memset`, and an early `return` without one | PRESENT | exit 3 | ABSENT, left | ABSENT, left |
| 32-byte `memset` and an empty `asm` that is given the buffer, also with `-D_FORTIFY_SOURCE=2` and `3` | PRESENT | PRESENT | PRESENT | PRESENT |
| `explicit_bzero` | PRESENT | PRESENT | PRESENT | PRESENT |
| `explicit_bzero` on each of two ways out | PRESENT | exit 3 | exit 3 | exit 3 |
| the project's own wipe in another file | PRESENT | PRESENT | PRESENT | PRESENT |

The bold cell is why the generated code is read. The `memset` is in the -O1 IR,
and the code generator deletes it at the sizes measured from 16 to 256 bytes and
keeps it at 257, 512 and 4096. An observer that read only IR would call a build at
-O1 without a wipe restored. The table said -O1 for `survive.secure-wipe` while it was
made from IR readings alone; it says -O0 now.

Line tables: the instructions clang writes for the four C files with wipes are the
same with and without `-gline-tables-only`, and the same as what `llc-18` writes
from the IR, at all six levels.

## What it cannot do

- **Find the function for you.** Code that is in no binding file is not looked
  at, and a unit without an entry is exit 3.
- **Give `auto` a level at -Os or -Oz.** The sweep behind the table has none of them.
  A build there that lost nothing passes, and one that lost the wipe is exit 2
  (`VG-CFG-020` at `critical`, `fallback-no-matching-row`) with no candidate. Write
  `"profile": "-O0"` for such a build.
- **Find a level between.** A 1024-byte wipe is kept at -O1, and the table sends it to
  -O0 with the 32-byte one, because it cannot tell them apart. `"-O1"` written by hand
  is tried and read again: the large wipe is `restored` and has a candidate, and the
  small one ends as `still-lost` without one. Both are exit 2.
- **Read an LTO build.** What ships is generated at the link, from other IR.
  Exit 3.
- **Read a function that was inlined away**, or one with a copy inlined
  into another function in the same file: the copy is optimised for its caller and
  can lose what the function keeps. Exit 3; mark the function `noinline`, or bind
  the caller. A copy that left no instruction with a source line is not noticed.
- **Read a source file with `#line` directives.** Exit 3.
- **Say a wipe is complete.** Copies of the secret in registers, spills or other
  buffers are not covered; `compiler/elf-verifier` and
  `compiler/eval/residue-tracer` look at those.
- **See compiler options that are not in the IR.** `llc` gets the level and the
  relocation model. The equality above was measured with the options shown there
  and is not known for others. With `-mavx` a small wipe is written in a form this
  reader does not know, and that is exit 3.
- **Read code for the other five properties.** They are read as calls in the IR. The
  call that a check leads to counts while a branch in the function still tests a value
  or a `switch` decides whether the call is made, whichever the check was written as
  ([the rule and its limits](../llvm-pass/README.md#what-keeps-a-guarded-call-counted)).
  That the code generator keeps a call to a function outside the file is
  expected, and was not measured here. When a loop with a check in it was unrolled
  and one copy of the check was folded, the answer is `PRESENT`.

These are refused (exit 3) above -O0 for a wipe LLVM may delete, although the wipe
can be there. `explicit_bzero`, or a wipe in another file, avoids all but the last:

- a way out without a wipe on it, once anything was given the buffer:
  `if (read_key(key, n) < 0) return -1;` for example;
- a wipe of a part of a local buffer, or of a buffer the function frees and did not
  allocate;
- a function that is given the buffer after its last wipe, `munlock` for example;
- a wipe of memory that is not the function's own, beside a local buffer of the same
  size that is left uncleared;
- a wipe that became one plain store, which is what 8 bytes do;
- wipes that were made into one: neighbouring fields, or the same call on two ways
  out.

Two things are not ruled out, and could be answered `PRESENT` with the key left:

- A function that was once given the buffer can keep the address and fill the buffer
  again later, without being given it. A call after a wipe that could be one is refused
  when the code around it was copied or when one way from it leads to a wipe, but not
  when it is in a loop: `while (next()) { … memset(…); }` would be refused every time.
- One call in a loop can clear several buffers, and only the copy for the key is
  deleted. That is noticed when the other buffer is not the function's own and has the
  key's size. Write one call for each buffer.

Each extractor's own limits are in `compiler/schema/properties.json` under the
property's `degradationRisk`, and apply here unchanged.
