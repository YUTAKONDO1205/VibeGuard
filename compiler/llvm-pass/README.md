# IrCheckpoints — the pre-optimisation and post-optimisation observers

An out-of-tree LLVM pass plugin that reads one IR unit at two checkpoints and
says which of six states a declared security property is in there. It is written
against `compiler/schema/interfaces.md`; that file is the contract and is not
edited from here.

The component exists for one distinction:

| | |
|---|---|
| `LOST` | The effect is gone and the thing it acted on is still there. |
| `NOT_APPLICABLE` | The representation changed, so the question no longer has the same referent — the buffer was promoted out of memory, or the unit was inlined away and deleted. |

Collapsing those two is how a checker of this kind becomes a false-positive
generator. At `-O2` a great many buffers stop being buffers, and reporting each
one as a removed wipe buries the one case where a wipe really was deleted.

`NOT_APPLICABLE` is also not a pass. The record carries
`verdict.completesTheCheck: false` for it, so a caller maps it to exit 3 rather
than to a clean build.

## Building

```sh
cmake -S compiler/llvm-pass -B ~/vg-build/llvm-pass -G Ninja \
      -DCMAKE_BUILD_TYPE=Release -DLLVM_DIR=$(llvm-config-18 --cmakedir)
ninja -C ~/vg-build/llvm-pass          # -> ~/vg-build/llvm-pass/libIrCheckpoints.so
```

Without a build type CMake asks for no optimisation, and the records are the same but
take longer: `scope-parts-O2`, the slowest cell, 12.7 s of CPU time against 1.0 s, and
0.2 s with no plugin (2026-12-24).

Nothing is built or measured under `compiler/`. Measurement output goes to
`~/vg-lab/llvm-pass/`.

## Running the measurement

```sh
bash    compiler/llvm-pass/scripts/run-matrix.sh      # produces records
python3 compiler/llvm-pass/scripts/check-matrix.py    # grades them; 0 / 2 / 3
```

`run-matrix.sh` decides nothing and `check-matrix.py` compiles nothing, so the
code that produces a number is never the code that grades it. The expectations
in `check-matrix.py` were written from what each fixture is for; a cell that
disagrees is printed as a disagreement rather than edited into agreement. Every
cell is compiled twice, with and without the plugin, and the two objects have to
be byte-identical.

## The extractors

There is no generic graph normaliser here, deliberately. A normaliser has to
decide what "the same thing" means for every property at once, and the decision
it makes for a wipe is not the one a fail-closed branch needs. Each extractor
carries its own notion of the effect and of the object the effect acts on, and
puts both in the record.

| extractor | counts | `NOT_APPLICABLE` when |
|---|---|---|
| `ir.wipe-effect` | call sites to a wipe symbol **plus** inline stores of a zero constant into the objects those calls act on, less the ones that are not a wipe. While the object is there the count alone decides nothing ([below](#which-zero-write-is-the-wipe)) | every wiped object is gone from the unit, or the unit is gone |
| `ir.guarded-call` | call sites to a deny symbol, but only while some conditional branch in the unit still tests a value or a `switch` [decides about the call](#what-keeps-a-guarded-call-counted) | the unit is gone |
| `ir.forbidden-callee` | call sites to a forbidden symbol; opposite polarity, a non-zero count is the finding | the unit is gone |
| `ir.required-callee` | call sites to a required symbol, and nothing else: no zero-store half, no memory-object test | the unit is gone |
| `ir.dominating-call` | reachable call sites to a use symbol that a validator call bound to the same value dominates; zero unless **every** use is dominated | the use is gone, or the unit is gone |

The last two are described, with their measurements, under
[Three more must-survive properties](#three-more-must-survive-properties).

The zero-store half of `ir.wipe-effect` is not a convenience. Above `-O0` the
compiler is entitled to render a wipe either as a call or as inline zeroing, and
an extractor that knows only the call form reports the *control* as lost, which
makes the whole measurement worthless.

### What keeps a guarded call counted

One of these, in the function as it is at the checkpoint:

- a conditional branch on something other than a constant, anywhere in the function;
- where there is no such branch, a `switch` that decides about the call. It tests
  something other than a constant, no deny call has been made on the way to it, one way
  out of it can come to a deny call, and another need not. A block that begins with
  `unreachable` is not a way out, and an exception on the way is not a way past the call.

`liveConditionalBranches` in the record is the number of those branches or, where there
is none, of those switches.

Until 2026-12-29 only branches counted, and a check that is still made could read as
gone. No `switch` has to be in the source for that: clang 18 makes one out of an
ordinary chain of comparisons. Old and new, clang 18.1.3 on x86-64, 2026-12-29:

```
the guard                                              -O0             -O1 to -O3, -Os, -Oz
                                                       old     new     old     new
if (r != 3 && r != 17 && r != 90) deny();              PRESENT PRESENT LOST    PRESENT
if (r == 1) a(); else if (r == 7) b(); else deny();    PRESENT PRESENT LOST    PRESENT
switch (r) { case 1: a(); break; … default: deny(); }  ABSENT  PRESENT ABSENT  PRESENT
the same with an r that is known at compile time       ABSENT  PRESENT ABSENT  LOST
switch (r) { case 1: a(); break; … } deny();           ABSENT  ABSENT  ABSENT  ABSENT
if (yes()) deny(); switch (r) { case 1: a(); break; … }
                                                       PRESENT PRESENT LOST    LOST
if (yes()) deny(); if (r == 1) a();                    PRESENT PRESENT PRESENT PRESENT
```

`yes()` is a `static` function that returns 1. What this gets wrong, all of it towards
`PRESENT` but the last:

- The branch half is per unit and not per call. In the last row the deny call is made in
  every case, and any other `if` in the function keeps it counted. The calibration
  battery records that case, so the rule was left as it is. A `switch` does not do that.
- At `-O0` a test of a constant that is held in a variable is a test of a value, for a
  `switch` as for an `if`.
- At `-O0` clang puts a `switch` of its own behind a scope with an early exit. In C++ a
  deny call after a scope that is left when an exception was caught counts because of it,
  with no check in the source. From `-O1` up it did not in the shapes that were tried.
- A computed `goto` does not count, so a check that is made with one reads as gone.

No state moved in the matrix, the properties below, the envelope or the ladder, so
`data/` was not measured again.

### Which zero write is the wipe

Until 2026-12-22 that half counted every zero store into every stack object and
pointer parameter, and the call half counted every call to `llvm.memset`. Both
let something else vouch for a wipe that was gone. At `-O2`, with the wipe erased
by `DSEPass` and the control held, `int status = 0; note(&status);` in the same
function read `PRESENT`, and so did the buffer's own `= {0}`.

Counting fewer of them was not enough. The first repair counted only zero writes
into an object a wipe call names, left out initialisers, and wanted the write to be
the last thing that happens to the object. `s.open = 0` next to the erased wipe of
`s.key` still read `PRESENT`, and a wipe helper that logs after clearing read
`LOST` with its wipe in place. Which zero write is the wipe is the wrong question:
the same `memset` is one on the way that has a secret in the buffer and not on the
way that has none.

So since 2026-12-23 one question is asked about every object a wipe acts on, at the
first checkpoint and at every later one, and the two answers are compared:

> Can something that was put into this object still reach the end of the object
> without passing a wipe?

| | |
|---|---|
| puts something in | a call that is given the object's address and may write to it; a store or a copy of anything but zeros; once somebody may have kept the address, any call that may write memory it was not given; and, before all of these, what a parameter, a global or a pointer that came from somewhere else already holds. Memory fresh from `malloc` or on the stack holds nothing yet |
| clears | a zero write, for the bytes it covers: a call to a wipe symbol, a `memset` or a copy of zeros, or stores of zero that a pass made out of one. A write that clears in a loop, or only if its own length or pointer is not zero, clears where that loop or that test is entered |
| is the end | a return, `lifetime.end`, the call that frees the object, which `realloc` is too; and, counted separately, a call that never returns and unwinding out of the unit |

Reading the object is none of the three, so a check after the wipe or a trace call
says nothing. A zero write that nothing put in can reach is an initialiser. It is no
wipe, and it does not name an object. Neither is `s.open = 0` in an object that a
wipe call also acts on: it was a store at the first checkpoint, and the policy names
the call. An `asm` statement with an empty template does nothing at run time and is
none of the three either; it is how a wipe is pinned.

An object is known by the pointers to it. What `malloc` returned, what `s->bytes` holds
after `s->bytes = malloc(n)`, and what is left of `s->bytes` when SROA has taken `s` apart
are one block. A pointer that a call may have written over is not the `NULL` that was in
it before.

A call of a function whose body is in the module does what that body does. What it clears,
puts something in, keeps the address of or frees, and which pointer it returns, is read
from there, and from what it calls in turn. So a destructor, a clean-up helper, an
accessor such as `data()` and one that allocates need no entry in the policy. One that the
policy names is taken at its word for what it clears. One that it does not name is a wipe
of what it always leaves clean; `wipeHelperCalls` counts the calls of those. What such a
helper clears on some of its ways only vouches for nothing, and when that goes after
inlining the object is undecided. A function is a call like any other, and its body is
not read, if the linker may put another one in its place (`weak`), if it takes a variable
number of arguments, if it is longer than 4000 instructions or more than 16 calls away
from the unit, which would take too long, or if it is the unit itself.

The answer is kept per byte range, cut at the bounds of every zero write, and ways
that the unit's own constants rule out are not followed: `if (filled) wipe()`, the number
clang stores before the clean-up of a scope, and `if (tries == 3)` behind a loop that was
left by a `break` before its count ran out.

An object has lost its wipe when something is open now that was closed at the first
checkpoint, where "open" means that what is in the object there can reach an end
uncleared:

- a call, a store or an end that was there then, or one side of a branch on the same
  value;
- a call or a store that is new, because it was inlined or copied, unless what it
  came from was open already. One that came in with a wipe helper and stands behind
  that helper's wipe is not looked at;
- a way on which a wipe was ahead, with that wipe gone and none ahead any more.

A wipe that a pass moved, split, turned into stores or merged with another opens
nothing and loses nothing. Memory that outlives the unit is judged only where none of
its wipes is left, because a compiler may move a write the caller can see, or make two
of them one, but not leave it out. Where the two checkpoints cannot be compared, the
object is undecided: a wipe helper that clears in a way nobody can read; a pointer that
may address several objects; a call that may be a copy of an open one or of a closed
one, or that may stand for one of each; a way that only a flag ruled out before; a test
that looks turned round; a wipe that is gone on a way that was open beside it, when
copies of another one make up the number.

A wipe through a pointer that may be to either of two buffers clears both of them as
far as this goes, or a unit that wipes whichever it filled would read `LOST`. It is no
answer for a wipe of just one of them that is gone. So for such an object the question
is put once more with those writes left out, and if that comes out differently the
object is undecided.

`LOST` if any object lost its wipe; otherwise `NOT_OBSERVED`, with
`completesTheCheck: false`, if any is undecided; otherwise `PRESENT` while a counted
write remains. If none does and one of the objects is still there, what the wipes
cleared is gone as well, or is written over: there is no wipe to call `PRESENT` and
nothing uncleared to call `LOST`, and that is `NOT_OBSERVED` too
(`nothing-left-to-clear`). If every such object is gone from the unit, there is nothing
to ask about and the state is `NOT_APPLICABLE`.

A unit that has no wipe at the first checkpoint is `ABSENT`, unless a function that is
inlined brings one in: `PRESENT` if it stays, and `NOT_OBSERVED` if it, or a copy of it,
goes again (`inlined-wipe-gone`).

A wipe call names its object. In a unit that has one, a loop that clears a whole local is
a wipe of that local as well.

A unit in which no wipe call acts on anything that holds something is read by its
stores. Every zero store that finds something in a stack object or behind a pointer
parameter then counts, except into scalars that are only loaded and stored, and the
question is put for the objects that those stores cover whole.

Every reading of a wipe unit carries the parts, and `check-matrix.py` adds them
up: `effect` = `effectCallSites` + `wipeHelperCalls` + `zeroStores` − `uncountedZeroWrites`.

| field | |
|---|---|
| `zeroWriteBasis` | `wiped-objects`: the objects are those the effect calls act on. `every-zero-store`: no effect call at the first checkpoint, or only initialisers. `null`: the unit was not a definition at the first checkpoint, or is gone at this one |
| `wipeHelperCalls` | calls of a function of the module that the policy does not name and that clears what it is given |
| `uncountedZeroWrites` | effect call sites and in-scope zero writes that are not a wipe: an initialiser, a call that acts on some other object, a field set to zero |
| `zeroStoresOutOfScope` | zero stores into anything else |
| `wipedObjectsLeft` | objects that lost their wipe. Any makes the unit `LOST`, whatever the count is |
| `wipedObjectsUndecided` | objects for which that could not be told |

The `scope` cells, the plugin before 2026-12-22 against this one, clang 18.1.3 on
x86-64, 2026-12-23. First what else can stand in for the wipe.
`-O3` reads as `-O2` in every row and `-O1` as `-O0` in all but the two inlined
ones:

```
cell                  what else writes zeros, or what is different     old -O2         new -O2
bystander-scalar      a local `int status = 0;`                        PRESENT         LOST
bystander-buffer      another buffer of the same size, `= {0}`         PRESENT         LOST
status-out            `*status = 0` through a parameter                PRESENT         LOST
initialiser           the secret's own `= {0}`                         PRESENT         LOST
word-control          the same; the control's wipe is 8 bytes          PRESENT         LOST
self-check            the same, and the wipe is read back at once      PRESENT         LOST
loop                  the same, inside a loop                          PRESENT         LOST
helper                the same; the wipe is an inlined helper          PRESENT         LOST
heap                  a heap block cleared on arrival                  PRESENT         LOST
lowered-erased        `= {0}` and wipe of 8 bytes, both stores later   PRESENT         LOST
two-secrets           the wipe of another secret                       PRESENT         LOST
output-cleared        the caller's buffer, cleared on error            PRESENT         LOST
two-exits             the same secret's wipe on another path           PRESENT         LOST
never                 two initialisers and no wipe at all              PRESENT         ABSENT
lowered-kept          the wipe is a store, and stays                   PRESENT         PRESENT
barrier               the wipe is pinned by an empty asm               PRESENT         PRESENT
field-read            the wipe is read through a struct field          PRESENT         PRESENT
field-wipe            the wipe goes through a struct field             PRESENT         PRESENT
by-hand               the wipe is a loop of stores, and is read        PRESENT         PRESENT
source-gap            one way out never cleared in the source          PRESENT         PRESENT
inlined-kept          the unit is inlined away; both calls stay        NOT_OBSERVED    NOT_APPLICABLE
inlined-erased        the same; the wipe is erased                     LOST            NOT_OBSERVED
```

`never` read `PRESENT` at every level, `-O0` included. In the two inlined rows
the module's call sites are compared with the unit's. The old comparison took the
control's *effect* off that number although the control's wipe had become a store
and was not in it; `inlined-erased` was `LOST` by that slip and is now what the
count can support, an incomplete check.

Then what is still in the buffer at the end, 2026-12-23 and 24. These are read at `-O0`
and `-O2`; every wipe there is stands at `-O0`. Run, each function of the first block
leaves words of the secret behind at `-O2` on a way out where it leaves none at `-O0`,
and none of the second does.

```
the wipe goes     what else there is                                old -O2         new -O2
session-stack     `s.open = 0`, and the wipe of `s.key`             PRESENT         LOST
session-heap      the same in a block that is freed                 LOST            LOST
session-malloc    the same, allocated in the unit                   NOT_APPLICABLE  LOST
node-unlinked     `n->next = 0` before the wipe                     PRESENT         LOST
two-ways          one wipe on two ways out; one copy goes           PRESENT         LOST
label             the same behind a `goto out`                      PRESENT         LOST
early-return      a way out never cleared; the last wipe goes       PRESENT         LOST
failure-only      only the failing way is cleared                   LOST            LOST
nothing-called    no call on the way that loses its wipe            PRESENT         LOST
loop-ways         two wipes in a loop, one goes                     PRESENT         LOST
loop-return       a `return` out of a loop's inner scope            PRESENT         LOST
if-filled         `if (filled)` round the wipe                      LOST            LOST
if-filled-twice   the same with two wipes, one goes                 PRESENT         LOST
rounds            the loop round the first wipe is unrolled         PRESENT         LOST
rounds-refused    the same; only the last copy goes                 PRESENT         LOST
sunk              two ways become one behind the lost wipe          PRESENT         LOST
duplicated        the filling call and the wipe are copied          PRESENT         LOST
checked-output    a wipe of the caller's buffer stays               PRESENT         LOST
traced-output     the same, and a trace call after the wipe         PRESENT         LOST
returned          the same, and the unit returns that buffer        PRESENT         LOST
used-twice        the first of two wipes stays                      PRESENT         LOST
word-twice        the same in 8 bytes                               PRESENT         LOST
filled-behind     a call that kept the address fills again          PRESENT         LOST
halves            two wipes of half the buffer                      LOST            LOST
heap-global       a helper's wipe of a global stays                 PRESENT         LOST
heap-output       a wipe of the caller's buffer stays               PRESENT         LOST
heap-kept         a wipe of a stack buffer stays                    PRESENT         LOST
by-value          a structure passed by value                       PRESENT         LOST
strcpy            `strcpy` fills the buffer                         LOST            LOST
by-length-dead    the length is a variable                          LOST            LOST
throw             a wipe in a `catch` stays                         PRESENT         LOST
hand-dead         a loop of stores beside another's `= {0}`         PRESENT         LOST
assigned-dead     `k = (struct key){0}`                             NOT_APPLICABLE  LOST
assigned-free     the same before `free`                            NOT_APPLICABLE  LOST
hook-control      as `session-stack`; the control is `hook`         PRESENT         LOST
one-apart-dead    `p` is one of two buffers; one copy goes          PRESENT         LOST
assigned-block    the same for a block from elsewhere               NOT_APPLICABLE  LOST
if-asked          the only wipe is behind `if (request)`            LOST            LOST
found-if-asked    the same for what a caller's block held           PRESENT         LOST
any-round-dead    `if (used > 0)` round the wipe                    PRESENT         LOST
freed-gives-up    before `free` and a call that never returns       PRESENT         LOST
cleared-gives-up  before a call that never returns                  PRESENT         LOST
by-value-twice    an argument of two ways out; one copy goes        PRESENT         LOST
block-leaked      a block that nobody frees; one of two goes        PRESENT         LOST
switched-twice    in the second of two alike `switch`es             PRESENT         LOST
filled-once       two filling calls become one, never cleared       PRESENT         LOST

the wipe stays
session-again     `s.open = 0` goes, and is no wipe                 PRESENT         PRESENT
hook              the wipe helper calls a log after it              PRESENT         PRESENT
hook-twice        the same helper for two buffers                   PRESENT         PRESENT
unlock            the wipe helper calls `munlock`                   PRESENT         PRESENT
fence             the wipe helper has an `asm` of its own           PRESENT         PRESENT
wipe-and-free     the wipe helper frees the block                   PRESENT         PRESENT
destructor        the wipe is in a C++ destructor                   REINTRODUCED    PRESENT
length-first      the buffer is not argument 0                      PRESENT         PRESENT
struct-argument   the buffer is a field of the argument             PRESENT         PRESENT
accessor          the pointer comes out of a helper                 PRESENT         PRESENT
hand-volatile     volatile stores beside another's `= {0}`          PRESENT         PRESENT
hand-countdown    the same, counting down                           PRESENT         PRESENT
hand-words        four stores of a word                             PRESENT         PRESENT
hand-read         a loop of stores, read afterwards                 PRESENT         PRESENT
assigned-kept     `k = (struct key){0}`                             PRESENT         PRESENT
ways-merged       two wipes become one                              PRESENT         PRESENT
gives-up-between  a call that never returns before the wipe         PRESENT         PRESENT
wiped-gives-up    a call that never returns after it                PRESENT         PRESENT
one-kind          only one `case` clears the caller's memory        PRESENT         PRESENT
loop-return-kept  as `loop-return`                                  PRESENT         PRESENT
filled-both       two filling calls become one                      PRESENT         PRESENT
checked-twice     two wipes, and one is enough                      PRESENT         PRESENT
cleared-early     a wipe before anything is put in                  PRESENT         PRESENT
one-of-two        `p` is one buffer or the other                    PRESENT         PRESENT
block-helper      `malloc` and its test are in a helper             PRESENT         PRESENT
by-length         `if (n) memset(key, 0, n)`                        PRESENT         PRESENT
by-length-loop    a loop in a helper                                LOST            PRESENT
copy-wiped        what it clears was dead, and went                 PRESENT         PRESENT
dead-copy         a copy goes with its own wipe                     PRESENT         PRESENT
replaced-part     half of the wipe is written over                  PRESENT         PRESENT
replaced-strcpy   the same by `strcpy`, known to be 5 bytes later   PRESENT         PRESENT
hook-beside       the helper with a log clears another object       PRESENT         PRESENT
asks-first        the wipe helper tests its pointer and length      PRESENT         PRESENT
both-free         another way frees with nothing cleared            NOT_APPLICABLE  PRESENT
asked-on-failure  `if (again)`, a counter that becomes a test       PRESENT         PRESENT
before-rounds     `if (!filled)` behind a loop                      PRESENT         PRESENT
any-round         `if (used > 0)` becomes a test turned round       PRESENT         PRESENT
set-back          `used = 0` before `if (used)`                     PRESENT         PRESENT
elsewhere         in a helper in another file; the second goes      PRESENT         PRESENT
helper-resets     the wipe helper sets a field to 0 as well         PRESENT         PRESENT
hand-beside       by hand, beside another object's `s.open = 0`     PRESENT         PRESENT
either-and-kept   one through `p`, one of the buffer itself         PRESENT         PRESENT
either-for-two    two wipes become one through a pointer            PRESENT         PRESENT
fill-either       two calls behind it become one the same way       PRESENT         PRESENT
quiet-between     a helper clears something else in between         PRESENT         PRESENT
if-either-filled  `if (filled)` for two calls behind two tests      PRESENT         PRESENT
output-no-round   the caller's buffer; a wipe that never runs goes  PRESENT         PRESENT
not-named         a `memset` goes; the policy names the helper      LOST            PRESENT
a-choice          a helper returns one buffer or the other          PRESENT         PRESENT

no wipe in the source
never-field       a marked field that starts out clear              PRESENT         ABSENT
never-helper      cleared by a helper and again, then filled        PRESENT         ABSENT
never-loop        `= {0}` on a new buffer every round               PRESENT         ABSENT
never-half        clears the half that nothing was put into         PRESENT         ABSENT
never-block       a block that is tested and never filled           NOT_APPLICABLE  ABSENT
block-arrival     cleared on arrival and never filled               NOT_APPLICABLE  ABSENT

what the IR cannot tell, or a limit
block-gone        goes with the block, which nothing reads          NOT_APPLICABLE  NOT_APPLICABLE
replaced-whole    goes; all it cleared is written over              LOST            NOT_OBSERVED
replaced-and-gone the same beside one that goes with its object     LOST            NOT_OBSERVED
unreadable        stays; the helper calls a volatile pointer        LOST            NOT_OBSERVED
unreadable-inside stays; the same one helper further in             LOST            NOT_OBSERVED
split             stays; SROA makes 32 objects of the buffer        REINTRODUCED    NOT_OBSERVED
wipe-copied       one of two copies goes, two are left              PRESENT         NOT_OBSERVED
one-too-many      the last goes, a copy makes up the number         PRESENT         NOT_OBSERVED
copy-of-either    the same; which call was copied is not known      PRESENT         NOT_OBSERVED
if-counted-twice  the second goes; `if (used)` for a counter        PRESENT         NOT_OBSERVED
flag-and-wipe     one goes behind `if (filled)`, one stays          PRESENT         NOT_OBSERVED
on-request        one goes behind `if (clear)`, two stay            PRESENT         NOT_OBSERVED
rounds-make-up    the last goes, and the loop makes three of one    PRESENT         NOT_OBSERVED
beside-rounds     goes; `if (used)` for a sum, and a loop beside    PRESENT         NOT_OBSERVED
one-apart         stays, once for each buffer `p` could be          PRESENT         NOT_OBSERVED
any-round-asked   stays, behind a test that became another          PRESENT         NOT_OBSERVED
copy-of-closed    stays; which call was copied is not known         PRESENT         NOT_OBSERVED
both-and-again    stays; three alike calls become two               PRESENT         NOT_OBSERVED
helper-rounds     one of two rounds and the last go                 PRESENT         NOT_OBSERVED
failure-if-asked  the one behind `if (request)` goes                PRESENT         NOT_OBSERVED
either-and-one    goes; the one through `p` stays                   PRESENT         NOT_OBSERVED
one-for-either    two go; two others became one through a pointer   PRESENT         NOT_OBSERVED
zero-first        goes; `key = 0` in front of it did its work       PRESENT         NOT_OBSERVED
never-runs        goes; no run could ever have come to it           LOST            LOST
overwritten       stays; other bytes written over the secret go     PRESENT         PRESENT
```

Then wipes that a unit reaches by way of something else, 2026-12-24: a pointer in memory
that is not a local, a function of the module, or C++. `-dead` and `-kept` are one function
with two wipes, a `memset` and an `explicit_bzero`. The `-kept` ones are read once more with
a `memset` that is read back (`-kept-read`), and give the same.

```
the wipe goes          what is between the unit and the wipe            old -O2         new -O2
block-in-a-global-dead the block is in a `static` pointer               LOST            LOST
block-from-a-call-dead `key = NULL; key_new(&key)`                      PRESENT         LOST
field-from-a-call-dead the same through a structure                     PRESENT         LOST
grown-dead             `realloc`                                        NOT_APPLICABLE  LOST
by-an-accessor-dead    `key_of(&s)`, after `memset(&s, 0, sizeof s)`    PRESENT         LOST
accessor-beside        the same; the wipe of another buffer stays       PRESENT         LOST
buffer-by-helpers-dead a helper allocates and clears the block          NOT_APPLICABLE  LOST
cleaned-up-dead        `__attribute__((cleanup))`                       NOT_APPLICABLE  LOST
cleaned-beside         the same; the wipe of another buffer stays       PRESENT         LOST
freed-by-a-helper-dead a helper that is not inlined clears and frees    NOT_APPLICABLE  LOST
named-helper-dead      the same, named by the policy                    PRESENT         LOST
tried-again-dead       a loop that is left by a `break`; also at `-Os`  PRESENT         LOST
loop-beside            a loop clears another local                      PRESENT         LOST
kept-pointer           filled by who kept the address of a pointer      PRESENT         LOST
pointer-kept-before    the same, before the pointer was set             LOST            LOST
device                 filled by who has the address as a number        LOST            LOST
asm                    filled by an `asm` statement                     LOST            LOST
atomics                filled by atomic additions                       PRESENT         LOST
through-a-result       filled through what a `pure` function returned   LOST            LOST
auto-init-dead         `-ftrivial-auto-var-init=zero`                   PRESENT         LOST
vector-dead            `std::vector`                                    PRESENT         LOST
unique-dead            `std::unique_ptr`                                LOST            LOST
owned-dead             the destructor of a class with a pointer         REINTRODUCED    LOST
owned-beside           a destructor; the wipe of another buffer stays   PRESENT         LOST

the wipe stays
block-in-a-field       `s->bytes = malloc(n); if (!s->bytes) return;`   PRESENT         PRESENT
buffer-by-helpers-kept                                                  PRESENT         PRESENT
cleaned-up-kept                                                         REINTRODUCED    PRESENT
freed-by-a-helper-kept                                                  NOT_APPLICABLE  PRESENT
one-way-kept           a helper clears it where it fails                PRESENT         PRESENT
local-of-a-helper-kept a helper clears a buffer of its own              PRESENT         PRESENT
helpers-down           forty helpers, each calls the one below twice    PRESENT         PRESENT
callback               the wipe helper calls through a pointer          PRESENT         PRESENT
cleared-inline         the wipe helper is `always_inline`               PRESENT         PRESENT
one-becomes-two        one call becomes two                             PRESENT         PRESENT
stops-or-wipes         a helper that never returns, before the wipe     PRESENT         PRESENT
pushed-back            `push_back` in a loop; the wipe is pinned        REINTRODUCED    PRESENT
owned-kept                                                              REINTRODUCED    PRESENT
parts                  500 wipes, each behind a test of its own         PRESENT         PRESENT
...-kept               every other `-dead` above that has one           PRESENT         PRESENT

no wipe that the first checkpoint can see
auto-init-never        two initialisers, and the compiler's own         PRESENT         ABSENT
weak-helper            in a `weak` function that is not in the policy   ABSENT          ABSENT
std-fill               `std::fill`; it goes                             NOT_APPLICABLE  NOT_OBSERVED

the wipe goes, and it was in a helper
one-way-dead           which clears it where it fails                   PRESENT         NOT_OBSERVED
local-of-a-helper-dead which clears a buffer of its own                 PRESENT         NOT_OBSERVED
```

In the last two the secret is left behind. The first checkpoint does not say on which way
through the helper its wipe was, or of which of its objects, and what is gone after
inlining could be another one's.

`destructor` is `ABSENT` at `-O0`: the wipe is in another unit until it is inlined.
`never-loop` is `PRESENT` there, which is wrong; the first list below says why.

What this still gets wrong, measured on probes.

Towards `PRESENT`:

- A wipe call names the objects. If the unit also clears a second buffer by hand, and not
  with a loop over the whole of a local, nothing says when that goes: four stores that
  cover it, or a loop over a block from the allocator.
- A buffer that a wipe call clears on one way out and a loop written by hand on another
  one. When only the loop goes, the unit stays `PRESENT`.
- A wipe helper that fills the buffer again after clearing it is taken at its word.
- Other bytes written over a secret are no wipe. When such a write goes, as it does in
  `overwritten`, the secret is left and nothing says so.
- A loop that does nothing but clear counts where it is entered, also when the loop it is
  in may have no rounds. Another wipe beside it can go unnoticed.
- A wipe behind a test that only a pass can work out (`n = 0; n += 2; if (n) wipe();`)
  looks like one that may be passed by, so its way out was open before it went. If a
  loop beside it is unrolled and has a wipe of its own, the number is right as well.
  `beside-rounds` is undecided only for the call on both ways that may fill the buffer.
- At `-O0` there are no lifetime markers, so an initialiser inside a loop looks like a
  write to a buffer the previous round filled, and a unit that never wipes can read
  `PRESENT` there. Above `-O0` it reads `ABSENT`.
- What a wipe call is given is taken as meant: `memset(key, 0, 16)` on a buffer of 64
  bytes, or a fill value that is not zero, is a wipe of what it covers.
- This is IR. At `-O1` the back end can still drop a wipe that the last pass left.

Towards `LOST`, a false alarm:

- With no wipe call in the unit, a `s.n = 0` that is erased is a wipe that is erased,
  whatever it was meant to be.
- A wipe that can never run, on a way that takes two answers of one test that do not go
  together, is a wipe until the compiler has found that out and dropped it
  (`never-runs`).
- When two ways out both clear a buffer and then make the same call, the compiler can
  put one clear and one call in front of the branch. Once somebody may have kept the
  address, that call may write to the buffer, and the unit can read `LOST` with its wipe
  in place. Seen at `-O1`.
- A branch is known again by what it tests. If the first of two that test the same is
  gone, the second is read as the first, although more has been put in by then.
- The number of stack objects of one size is compared when the wiped one is gone, and a
  local of an inlined helper can make up for it (`properties.json`,
  `degradationRisk[1]`).

How often: 240 generated programs with one to three buffers and wipes of every form
above were compiled at `-O1` and `-O2` and run, with their stack and heap searched for
the secret afterwards (2026-12-24, clang 18.1.3; the generator is not in this
repository). Of the 139 that left one behind, 136 read `LOST` and 3 `PRESENT`, all 3 by
the first two entries of the list above. Of the 341 that did not, 1 read `LOST` and 7
`NOT_OBSERVED`. Real code has simpler ways out than that, and the machine code is read
as well for a wipe (`compiler/driver/lib/wipe-observation.mjs`).

Towards `NOT_OBSERVED` or `ABSENT`, an incomplete check:

- A wipe through `static void *(*volatile p)(void *, int, size_t) = memset;` is an
  indirect call. Inside a helper that the policy names it is `NOT_OBSERVED` once
  inlined; in the unit itself nothing names it and the unit reads `ABSENT`.
- A pointer that may address one of several objects by the last checkpoint, and the
  rows of the last block of the two tables above.
- A wipe in a function that is not read (it is `weak` or variadic, calls itself, or is too
  long) and that the policy does not name is not seen. The unit reads `ABSENT`, or
  `NOT_OBSERVED` if that function is inlined and the wipe goes (`inlined-wipe-gone`).
- A block that was known by the pointer in a slot, when the slot is gone and the pointers
  that were loaded from it no longer lead to one object. One unit of QuickJS reads so,
  `js_operators_create_internal`, and what it sets to zero is no secret.
- The symbol list is configuration. With `_FORTIFY_SOURCE`, glibc spells the calls
  `__memset_chk` and `__explicit_bzero_chk`, and a list has to name them.

## The oracle rules, and how they are obeyed

`interfaces.md` §4 gives three rules. Each is obeyed structurally and then
measured, so the obedience is a number in the record rather than a claim in a
comment.

**Walk call sites, never the symbol table.** Effects are counted by walking
`CallBase` and resolving `getCalledFunction()`. The naive alternative is kept
and recorded next to it so the two can be seen disagreeing in the same run. In
the `residue` fixture at `-O2`:

```
oracleDivergence.callSiteOracle.pass                          DSEPass          (observation 68)
oracleDivergence.nameLookupOracle.sweptByPass                 GlobalOptPass    (observation 131)
oracleDivergence.observationsBetween                          63
oracleDivergence.declaredButUncalledWhenTheCallLeftTheUnit    ["llvm.memset.p0.i64"]
```

That is the failure the rule prevents, measured: the call went at `DSEPass`, the
leftover `declare` stayed for 63 more pass observations, and a name lookup would
have named the global-cleanup pass as the cause.

Note that the declaration is swept *before* the post-optimisation checkpoint, so
the residue is only visible mid-pipeline — which is why the after-pass probe
exists and why looking only at the two endpoints would have missed it.

**Count inside one IR unit.** The `inlined` fixture at `-O2`: the subject's
per-unit count is 0 while `naiveOracle.moduleWideCallSitesPostOpt` is 2. The
effect is still in the program — it moved into the caller — so the per-unit
reading has to be `NOT_APPLICABLE`, and a module-wide count would have reported
it present in a function that no longer exists.

**Carry a control that cannot be removed.** Every cell names a co-resident
control unit and every record carries `control.held` and
`control.minEffectObserved`. A run in which the control also fell to zero sets
`held: false`, emits `VG-PROP-003`, and sets `completesTheCheck: false`.

## The fixtures

| fixture | subject | shows |
|---|---|---|
| `erasure` | `handle_request` | a wipe that is a dead store; `LOST` at `-O2`/`-O3`, attributed to `DSEPass` |
| `promotion` | `use_token` | the same source compiled twice, one `-D` apart: `NOT_APPLICABLE` without the escape, `LOST` with it |
| `inlined` | `scrub_and_report` | `NOT_APPLICABLE` because the unit was inlined and deleted, while the effect is still in the module |
| `residue` | `handle_request` | the two oracles disagreeing about the same module in the same run |
| `authz` | `serve`, `serve_folded` | a guard that survives and a guard that folds |
| `scope` | a hundred and forty-five, in `target.c`, `inlined.c`, `contents.c` and `unwind.cpp` | which zero write is the wipe, and whether what was in the buffer can still reach its end without one ([above](#which-zero-write-is-the-wipe)) |

`promotion` is the load-bearing one. Both of its cells compile the same file and
both show the effect count going `1 → 0`; a checker that decides from the count
alone must give them the same verdict. It does not, and the record says which
fact separated them:

```
                              effect 1→0   allocasEscapingToOpaqueCall   post allocaSizes   verdict
promotion-escape-off -O2      yes          0                             []                 NOT_APPLICABLE
promotion-escape-on  -O2      yes          1                             [16]               LOST
```

## Positive controls

A check that cannot fail is not checking anything. Four cells exist to fail, and
`check-matrix.py` fails the run if they stop failing.

| cell | breaks | must produce |
|---|---|---|
| `pc1-no-discriminator-O2` | `OBS_DISABLE_MEMOBJ_DISCRIMINATOR=1` — the `LOST`/`NOT_APPLICABLE` discriminator itself | `LOST` where the same cell otherwise reads `NOT_APPLICABLE` |
| `pc2-broken-control-O2` | names a control whose wipe *is* removable | `control.held: false`, `VG-PROP-003`, `completesTheCheck: false` |
| `pc3-missing-subject-O2` | names a subject that is not in the unit | `NOT_OBSERVED` — never `ABSENT`, never a pass |
| `pc4-wrong-symbol-O2` | configures the oracle against a symbol nothing calls | `ABSENT` subject **and** `control.held: false` |

`pc4` is the one that matters most in practice: an oracle pointed at the wrong
symbol reads every unit as clean, and the only thing that catches it is the
control failing at the same time.

`check-matrix.py` also re-derives every record's `evidenceDigest` from
`interfaces.md` §5 in Python, independently of the C++ that wrote it, checks
that no absolute path appears anywhere in any record, and then alters a record
to confirm the digest check can fail. The object comparison is shown able to fail
the same way: `erasure` at `-O0` and at `-O2` must differ.

## The second channel: what the source declared

Everything above re-derives the property **from the code**. The metadata channel
does the opposite: it reads **what the source declared**, and never counts a call
site or a store. Keeping both is a deliberate dual representation, and it exists
for one sentence — **metadata disappearing is not the same event as processing
disappearing.** Either can go without the other, and one channel cannot tell you
which happened.

The carrier was measured before it was used. `__attribute__((annotate("...")))`
reaches IR with **no Clang plugin loaded** (clang-18 18.1.3, `-O0` through
`-O3`), in exactly two forms, and both are read:

| carrier | form in IR | measured durability |
|---|---|---|
| on a function | an entry in the appending global `@llvm.global.annotations` | survives every `-O` level tried |
| on a local variable | a `llvm.var.annotation` call in the function | survives unless the code it sits in is deleted |

`!annotation` instruction metadata was looked for in optimised output and was
**not** found (`opt-18 -passes=annotation2metadata` left the probe module
unchanged), so no reader for it is written. An unexercised reader would be a
claim the measurement does not support.

### The four cells, and why they need their own words

The six states of `interfaces.md` §3 are the *structural* channel's answers: they
describe what the code does. Spelling "the annotation went missing" as `LOST`
would put a word meaning *the program stopped doing the thing* on an event where
the program still does it. So the vocabularies are disjoint — checked by `grep`
before the names were chosen, and re-checked by `check-dual-channel.py` on every
run, because a `grep` stops being a guarantee once the code can emit strings.

| metadata | structure | state |
|---|---|---|
| present | present | `BOTH_CHANNELS_SURVIVED` |
| **absent** | **present** | **`ANNOTATION_ERASED_EFFECT_SURVIVED`** — §10.4's case. Not a loss: the program still wipes, and only the evidence that it was asked to has gone. |
| present | absent | `ANNOTATION_SURVIVED_EFFECT_ERASED` — the metadata now asserts something the code no longer does. A metadata-only checker calls this clean. |
| absent | absent | `BOTH_CHANNELS_ERASED` |

Four more states exist so that table is only entered when it means something:
`CHANNELS_NOT_OBSERVED`, `ANNOTATION_NOT_DECLARED`, `EFFECT_NOT_ESTABLISHED`,
`SUBJECT_UNIT_ABSENT_AT_POST`. Without the second of those, a fixture compiled
with no annotations at all would report the headline state by default — the
metadata channel's version of reading "we did not look" as "it is not there".

`verdict.state` is **not** touched by any of this. The metadata channel is a
second reading, not a second vote, and `check-dual-channel.py` fails the run if
changing only `OBS_ANNOTATION_PREFIX` moves `verdict.state`.

### Running it

```sh
bash    compiler/llvm-pass/scripts/run-dual-channel.sh    # produces records
python3 compiler/llvm-pass/scripts/check-dual-channel.py  # grades them; 0 / 2 / 3
```

Its own lab (`~/vg-lab/llvm-pass-dual`) and its own plugin build
(`~/vg-build/llvm-pass-dualchannel`), so it cannot overwrite the optimisation
matrix's records.

### Measured: all four cells, from one fixture file

`red_subject`'s annotation sits inside a block the optimiser proves unreachable
and deletes; its wipe is on the live path and survives.

```
cell                     unit scope                         verdict   meta   struct
dual-red-O0              BOTH_CHANNELS_SURVIVED             PRESENT   1->1   2->2
dual-red-O2              ANNOTATION_ERASED_EFFECT_SURVIVED  PRESENT   1->0   2->1
dual-both-survive-O2     BOTH_CHANNELS_SURVIVED             PRESENT   1->1   1->1
dual-metadata-lies-O2    ANNOTATION_SURVIVED_EFFECT_ERASED  LOST      1->1   1->0
dual-both-erased-O2      BOTH_CHANNELS_ERASED               LOST      1->0   1->0
dual-wrong-prefix-O2     ANNOTATION_NOT_DECLARED            PRESENT   0->0   2->1
dual-no-annotation-O2    ANNOTATION_NOT_DECLARED            PRESENT   0->0   2->1
```

The `-O0` row is the load-bearing one: without it, `-O2` reading zero would not
be evidence that anything was *removed*. And `dual-red-O2` is the whole point —
the annotation is gone, the wipe is still there, and `verdict.state` is
`PRESENT`. A checker that watched only the declaration would have reported a
deleted wipe against a program that wipes.

### What the annotation carrier turned out to be, measured

Two results that were not expected and are recorded because they constrain what
this channel can claim. Both are reproducible — `bash
compiler/llvm-pass/tools/probe-annotation-carrier.sh` prints the tables below
and decides nothing:

**Annotations are not inert; they change what the optimiser emits.** One
attribute apart, same file, `-O2`: with `annotate` on a `static` function that is
inlined into its only caller, the function is **still there** afterwards (2
definitions, 2 `memset` sites); without it, the function is inlined and deleted
(1 definition, 1 `memset` site). The entry in `@llvm.global.annotations` counts
as a use. So a declaration is also a pin, and "annotate everything" is not a free
measurement.

**Consequently, `ANNOTATION_ERASED_EFFECT_SURVIVED` was hard to produce, and one
obvious route to it does not exist.** A function-level annotation was not
erasable in the middle end in any shape tried — including a `static` function
inlined away, which the annotation itself keeps alive. `llvm.var.annotation` is
`memory(inaccessiblemem: readwrite)`, so it is not dead-code-eliminated either:
an annotated local that is *never touched at all* still has its annotation, and
its `alloca`, at `-O2`. The one mechanism that did produce the cell is the one in
the fixture: **the annotation is code, and code the optimiser proves unreachable
takes its annotations with it, while an effect elsewhere in the unit survives.**
That is a real mechanism and it is demonstrated, but it is one mechanism, not a
survey.

At **module** scope in the same records the erasure is only partial —
`localAnnotations` 2 → 0 while `functionAnnotations` 3 → 3 — which is why unit
scope and module scope are both recorded and neither is derived from the other.

## Configuration

Six names are fixed by `interfaces.md` §0:

| | |
|---|---|
| `OBS_TARGET_FN` | subject IR unit |
| `OBS_CONTROL_FN` | control IR unit |
| `OBS_EFFECT_SYMBOLS` | comma separated |
| `OBS_OUT` | record path |
| `OBS_SNAPSHOT_DIR` | where IR is dropped at each count change |
| `OBS_REQUIRE_LIVE_BRANCH` | `1` to demand a live conditional branch |

Six more were needed and are **not** added to `interfaces.md` from here —
that file says a component needing an unlisted shape reports it instead. They
are `OBS_EXTRACTOR`, `OBS_FORBIDDEN_SYMBOLS`, `OBS_PROPERTY_ID`,
`OBS_FIXTURE_REL`, `OBS_DISABLE_MEMOBJ_DISCRIMINATOR` and
`OBS_ANNOTATION_PREFIX`. The first five are listed under
`interfaceExtensionsRequested` in `compiler/schema/properties.json`;
`OBS_ANNOTATION_PREFIX` is **not** yet, because `compiler/schema/` is another
component's tree — it is reported here and the entry is a follow-up.

`OBS_ANNOTATION_PREFIX` (default `vg:property:`) selects which annotation
strings the metadata channel counts. Pointing it at a vocabulary nothing carries
is that channel's own wrong-symbol control, and `dual-wrong-prefix-O2` fails the
run if doing so stops changing what is counted.

Five more are read only when `OBS_EXTRACTOR=ir.dominating-call`, and are
reported here in the same way rather than added to `interfaces.md`:

| | |
|---|---|
| `OBS_USE_SYMBOLS` | comma separated: the calls that consume the validated value. Required |
| `OBS_USE_ARG` | which argument of the use call is the validated value. Default `0` |
| `OBS_VALIDATOR_ARG` | which argument of the validator call is the value it checks. Default `0` |
| `OBS_NEGATIVE_CONTROL_FN` | a unit whose validator is bound to the use and does not dominate it. Required, and may not name the subject or the control |
| `OBS_DOMINANCE_BY_BLOCK` | positive control only: compare blocks instead of instructions |

A missing `OBS_USE_SYMBOLS` or `OBS_NEGATIVE_CONTROL_FN`, or an index that is not
a plain number, makes the plugin refuse to install. The compile still succeeds
and no record is written, so `observe.sh` exits 3.

## Three more must-survive properties

`survive.audit-record`, `survive.bounds-check` and `survive.input-validation` in
`compiler/schema/properties.json` had no fixture here. They have one now, in a
runner and a checker of their own, so the optimisation matrix above is untouched:

```sh
bash    compiler/llvm-pass/scripts/run-properties.sh      # produces records
python3 compiler/llvm-pass/scripts/check-properties.py    # grades them; 0 / 2 / 3 / 4
```

Its own lab (`~/vg-lab/llvm-pass-properties`), the same plugin build as the
matrix. Fixtures are written by `tools/make-property-fixtures.sh`. Every cell is
compiled twice, with and without the plugin, and the checker requires the two
objects to be byte-identical; it also requires two plugin-free compiles to agree
and `-mllvm -opt-bisect-limit=40` to change the object, so that identity is a
result the comparison could have failed to give. All numbers below are clang
18.1.3 on x86-64, measured 2026-12-07; 136 cells, all agreeing with
expectations written before the first run. One expectation has moved since, with
the reading it describes: `audit-status-as-wipe`, on 2026-12-22, below.

### An audit record: `ir.required-callee`

Call sites to the policy's audit symbols, counted in one function. That is
`ir.wipe-effect` with two things taken out, and both had to go. The fixture
keeps the wipe extractor's reading of two subjects as cells, so what it says about
a call with no buffer is a measurement rather than a warning:

```
                        call sites   zero stores   wipe-effect      required-callee
audit-event      -O2    1 -> 0       0 -> 0        NOT_APPLICABLE   LOST
audit-status     -O2    1 -> 0       0 -> 0 (*)    LOST             LOST

(*) zeroStoresOutOfScope 1 -> 1
```

`audit-event` builds its event on the stack and passes the address. When the
audit call folds away the struct has no other use and is promoted, so the
memory-object test says the question lost its referent. `audit-status` also
writes `*status = 0` through a pointer it was given, and that store survives. It
is a status and not a wipe: no audit call ever took `status`. Until 2026-12-22 the
zero-store half counted it anyway and this cell was pinned `PRESENT` at every
level, which was the defect recorded as a measurement. It is now out of scope and
the cell reads `LOST`. Same at -O1 and -O3.

That one agreement does not make the wipe extractor usable here: `audit-event` is
still wrong.

| subject | -O0 | -O1 | -O2 | -O3 | first zero at -O2 |
|---|---|---|---|---|---|
| `audit_kept` — unconditional call | PRESENT | PRESENT | PRESENT | PRESENT | |
| `audit_folded` — behind a level that folds to 0 | PRESENT | LOST | LOST | LOST | `IPSCCPPass` |
| `audit_debug_only` — inside `#ifndef NDEBUG` | PRESENT | PRESENT | PRESENT | PRESENT | |
| `audit_debug_only` with `-DNDEBUG` | ABSENT | ABSENT | ABSENT | ABSENT | |
| `audit_stubbed` — a no-op `static inline` hook | PRESENT | LOST | LOST | LOST | `SROAPass` |
| `audit_forwarded` — inline wrapper around the sink | PRESENT | PRESENT | PRESENT | PRESENT | |
| `audit_with_event` | PRESENT | LOST | LOST | LOST | `IPSCCPPass` |
| `audit_folded_with_status` | PRESENT | LOST | LOST | LOST | `IPSCCPPass` |

The `-DNDEBUG` row is ABSENT and not LOST because the preprocessor removed the
call before the first IR checkpoint existed. `audit_stubbed`'s loss is named
`SROAPass`: the after-pass callback reads Function and Module units only, so a
change made by a CGSCC pass, the inliner among them, is attributed to the next
function pass observed. That is true of every extractor here and is first visible
in this table.

### A bounds check: `ir.guarded-call`, configured

No new code. `ir.guarded-call` with `llvm.trap`, `llvm.ubsantrap`,
`__ubsan_handle_out_of_bounds` and `__ubsan_handle_out_of_bounds_abort` as its
symbols. The handler family is listed name by name: `matchesSymbol` has no
wildcard, so a handler not in the list is not counted.

| family | check | flags | live: -O0..-O3 | folded: -O0 | folded: -O1..-O3 |
|---|---|---|---|---|---|
| `explicit` | `if (i >= n) __builtin_trap();` — live: `n` from the caller; folded: `i & 15` against 16 | none | PRESENT | PRESENT | LOST |
| `trap` | `local[i]`; folded: `local[i & 7]` | `-fsanitize=array-bounds -fsanitize-trap=array-bounds` | PRESENT | PRESENT | LOST |
| `ubsan` | the same | `-fsanitize=array-bounds` | PRESENT | PRESENT | LOST |
| `local` | the same | `-fsanitize=bounds -fsanitize-trap=bounds` | PRESENT | PRESENT | LOST |

The cells are `bounds-<family>-live<O>` and `bounds-<family>-folded<O>`.

Every folded cell's first zero at -O2 is `EarlyCSEPass`. The control is a check
against a length returned by a function in another unit. Under
`-fsanitize=bounds` the local-bounds checks are inserted by `BoundsCheckingPass`
**after** the first checkpoint, at -O0 as well: `bounds-local-live-O0` reads
1 → 2 call sites. The extractor counts them like any other; it does not know
which check came from where.

Each subject is the single-guard shape on purpose. The live-branch test is per
unit, so a function with a second live branch keeps a folded check counted, and
nothing here measures that case except as the known PRESENT-ward risk
`properties.json` already lists. The fixture also does not separate a check
removed because the compiler proved it redundant from one removed for a wrong
reason: every LOST above is the first kind.

### Validation on the path: `ir.dominating-call`

The question is not whether the validator is called but whether it is called on
every path to the place that needs it, so the extractor builds a
`DominatorTree` for the unit at each checkpoint.

- **The use** is every call site, in the subject, to a symbol in
  `OBS_USE_SYMBOLS`, in a block reachable from the entry. **The validated value**
  is that call's argument `OBS_USE_ARG`.
- A validator call counts for a use when its argument `OBS_VALIDATOR_ARG` is the
  same value **and** it dominates the use instruction. Same value means the same
  SSA value after pointer casts are stripped, with one look-through: a load from
  a stack slot that is written exactly once and whose address goes nowhere else
  is read as the value stored there. That is what lets -O0, where clang spills
  every parameter and reloads it before each call, bind at all; a slot written
  twice is not looked through.
- A use in an unreachable block is excluded and counted as `unreachableUses`,
  because LLVM's dominance query answers "dominated" for any unreachable use.
- The number compared is the count of dominated uses, and it is **zero unless
  every use is dominated**.

When a property that held at the first checkpoint stops holding, the verdict
separates three things:

| | state | why |
|---|---|---|
| the use is gone | `NOT_APPLICABLE` | there is no longer a path that needs the validation; `completesTheCheck: false` |
| the validator is gone | `LOST` | `validator-call-removed` |
| both are there, no domination | `LOST` | `validator-moved-off-path` — the case a call-site count cannot see |

| subject | -O0 | -O1 | -O2 | -O3 | at -O2 |
|---|---|---|---|---|---|
| `validated` — the validator gates the use | PRESENT | PRESENT | PRESENT | PRESENT | |
| `validated_then_sunk` — const validator, result used only when `strict` | PRESENT | LOST | LOST | LOST | sunk into the branch by `InstCombinePass`; call sites 1 → 1 |
| `validated_ignored` — pure validator, result ignored | PRESENT | LOST | LOST | LOST | deleted by `EarlyCSEPass` |
| `validated_use_folded` — the use is behind a gate that folds to 0 | PRESENT | NOT_APPLICABLE | NOT_APPLICABLE | NOT_APPLICABLE | use removed by `IPSCCPPass` |
| `validated_inner` — inlined into its only caller | PRESENT | NOT_APPLICABLE | NOT_APPLICABLE | NOT_APPLICABLE | unit gone |
| `validated_by_assert` — `assert(validate(x))` | PRESENT | PRESENT | PRESENT | PRESENT | |
| `validated_by_assert` with `-DNDEBUG` | ABSENT | ABSENT | ABSENT | ABSENT | validator never in IR |
| `validated_on_one_branch` | ABSENT | ABSENT | ABSENT | ABSENT | present, not dominating |
| `validated_after_use` | ABSENT | ABSENT | ABSENT | ABSENT | present, not dominating |
| `validated_wrong_value` — validator checks another variable | ABSENT | ABSENT | ABSENT | ABSENT | `unboundUses` 1 |
| `validated_dead_use` — the only use is unreachable | NOT_OBSERVED | NOT_OBSERVED | NOT_OBSERVED | NOT_OBSERVED | no use to ask about |

`validated_then_sunk` is the load-bearing row. The same function read by
`ir.required-callee` with the same symbols (`validate-sunk-as-count`) is PRESENT
at every level, because the call is still there.

ABSENT from either new extractor carries **`VG-PROP-004`** ("a declared security
property was not established at the first IR checkpoint"). A must-survive
property that was never there is not a clean build, and
`compiler/schema/emit-observation.mjs` refuses to write a must-survive record that
ends ABSENT with no finding naming it. The other three extractors still emit no
finding for ABSENT with a held control; that is left alone so that their records
stay byte-identical (re-measured: the 26 matrix and 12 dual-channel records,
`context` aside, and the 26 matrix objects), and it is a gap rather than a
decision.

Neither new extractor runs the memory-object test, and their records say so:
`verdict.memoryObjectDiscriminatorEnabled` is `false` for them whatever
`OBS_DISABLE_MEMOBJ_DISCRIMINATOR` says, and `check-properties.py` grades that
field on every record.

#### The control rule for a dominance property

A count's control shows that the oracle can still see an effect. A dominance
query has a second way to fail that such a control cannot catch: answering
"dominates" too often — comparing blocks instead of instructions, or a query
that always says yes. Either makes the subject read PRESENT and a positive
control hold. So the rule has two halves, checked with the same query at the same
checkpoints, and `control.held` is their conjunction (`control.positiveHeld` and
`control.negativeHeld` say which half failed):

- **positive** (`OBS_CONTROL_FN`) — an opaque validator, external and not
  inlinable, dominates a use the compiler cannot elide, an external sink. Every
  use must read dominated at both checkpoints and at every after-pass
  observation.
- **negative** (`OBS_NEGATIVE_CONTROL_FN`) — the same two opaque calls, the use
  first and the validator after it in the same block, on the same value. At both
  checkpoints the unit is there, the use is reachable, the validator is called
  on the used value (`unboundUses` 0, so the answer is about position and not
  about binding), and the use reads **not** dominated. At every after-pass
  observation in between, the unit's dominated-use count must stay 0. Only that
  count is read there, so an observation at which the validator or the binding
  had briefly gone would also read 0. No cell here produces one.

If either half fails, `control.held` is false, the record carries `VG-PROP-003`
and `completesTheCheck: false`: BROKEN, exit 3, never clean. The cells that show
each piece is load-bearing:

| cell | breaks | result |
|---|---|---|
| `pc-dom-by-block-O2` | `OBS_DOMINANCE_BY_BLOCK=1` | the subject `validated_after_use` reads **PRESENT**; `negativeHeld: false` and `VG-PROP-003` are what refuse it |
| `pc-dom-negative-dominated-O2` | a negative control whose validator dominates | `negativeHeld: false` |
| `pc-dom-negative-unbound-O2` | a negative control whose validator checks another value | `negativeHeld: false` — undominated because unbound proves nothing |
| `pc-dom-wrong-use-arg-O2` | `OBS_USE_ARG=5` | nothing binds; both halves fail |
| `pc-dom-wrong-validator-O2` | a validator symbol nothing calls | ABSENT, `control.held: false` |
| `pc-dom-wrong-use-O2` | a use symbol nothing calls | NOT_OBSERVED, `control.held: false` |
| `pc-dom-missing-subject-O2` | a subject not in the unit | NOT_OBSERVED |
| `pc-dom-no-negative-control-O2`, `pc-dom-bad-index-O2`, `pc-dom-no-use-symbols-O2`, `pc-dom-negative-is-control-O2` | no negative control; `OBS_USE_ARG=first`; no `OBS_USE_SYMBOLS`; the negative control named as the positive one | refused: no record, `observe.sh` exit 3, the reason on stderr |

The audit and bounds properties have the matrix's usual three: wrong symbol,
removable control, missing subject (bounds has the first two).

### What these three do not measure

- **clang-18 at -O0..-O3 on x86-64 only.** No gcc, no LTO, no C++, no other
  target.
- **Indirect calls** are not counted by any of the three, as everywhere here.
- **A validator or audit call that is inlined** reads as removed. Measured for
  `audit_stubbed`, whose body is empty. Not measured for a validator with a real
  body that is inlined into the subject: the check would still run, as inline
  code, and this extractor would report LOST. The policy has to name a symbol the
  compiler cannot inline.
- **Binding** looks through one shape only, the single-assignment stack slot. A
  validator called on `(long)x` while the use takes `x`, or on a field while the
  use takes the struct, is unbound and reads ABSENT or LOST.
- **The validator's result is not followed.** It has to run on every path to the
  use; whether its answer gates anything is not looked at.
- **`NOT_APPLICABLE` for an inlined subject** reuses the matrix's module-wide
  rule. For `ir.dominating-call` it counts validator call sites, and the fixture
  holds several subjects that call the same validator, so `validate-inlined` is
  NOT_APPLICABLE without having checked that the caller's copy dominates
  anything. The reason string says so.
- **-O0 observes little in between.** Every function is `optnone`, so the
  after-pass callback sees only the required module passes (3 observations per
  cell here, 14 under `-fsanitize=bounds`). The two checkpoints are read in full
  at every level; the checker refuses any record with zero after-pass
  observations.

## The LTO backend (2026-12-07)

Until 2026-12-07 the two checkpoints were the `PipelineStart` and
`OptimizerLast` extension points, and the LTO backend pipelines invoke neither,
so every envelope cell with `lto=full-backend` or `lto=thin-backend` was
declared broken in advance. The observer now also registers where the backend
does stand, measured on LLVM 18.1.3:

| Pipeline | pre-opt checkpoint | post-opt checkpoint |
|---|---|---|
| compile (unchanged) | `PipelineStart` | `OptimizerLast` |
| full LTO backend, every level | `FullLinkTimeOptimizationEarly` | `FullLinkTimeOptimizationLast` |
| ThinLTO backend, `-O1` and up | `PipelineEarlySimplification`, only when `PipelineStart` did not fire, and only in the module that defines the subject | `OptimizerLast` |
| ThinLTO backend, `-O0` (since 2026-12-11) | the before-pass callback of the first module pass, only when no extension point scheduled a pre-opt observer, and only in the module that defines the subject | the after-pass callback of every module pass; the record is rewritten each time, so the last write is the one after the last pass |

`buildThinLTODefaultPipeline` returns at `-O0` before invoking any extension
point. Until 2026-12-11 that left nowhere to stand, and those three cells were
declared broken with the reason `thin-backend-O0-invokes-no-extension-point`.
See [The ThinLTO backend at `-O0`](#the-thinlto-backend-at--o0-2026-12-11) for
how they are read now.

lld runs the plugin's registration once per backend, so a ThinLTO link gives
every module a session of its own writing to one `OBS_OUT`. The pre-opt
checkpoint selects the module holding the subject's definition and the other
sessions write nothing. The record's `module` is that object's name (`target.o`)
under ThinLTO and `ld-temp.o` under full LTO, and `build-envelope.py` and
`check-envelope.py` both refuse a backend record whose module is not the one its
mode implies.

Three harness decisions in `observe-config.sh`, each forced by a measured
failure:

- **`opaque.c` is compiled native, not as bitcode.** As bitcode the backend
  inlined `deny_and_abort`, and the authz control read 0 effect sites under thin
  `-O2`. That measured LTO dissolving the fixture, not LTO acting on the
  property.
- **The control function is exported** (`--export-dynamic-symbol`). Without it
  whole-program LTO internalised the control, inlined it into `main` and deleted
  it, and every full-backend `-O2` cell failed its control. The subject is not
  exported, because its disappearance is the effect being measured.
- **The subject's object is linked first.** With the glob order the subject's
  module was linked last. A mutant with the module gate removed then left the
  subject's record behind anyway and passed `check-envelope.py`. Linked first, a
  broken gate leaves a record about `main.o`, and that is refused (measured:
  `check-envelope.py` exit 2 on the same mutant).

Result of the full envelope run on 2026-12-07 (`node
compiler/envelope/envelope-pipeline.mjs`, exit 0): 74 cells, 67 graded,
3 unsupported, 4 broken. Before the change it was 58 / 3 / 13. The 58 cells that
were already graded read the same as with the old plugin, digests aside.
Fragility is 0.293, 17 of 58 eligible cells. What the backend adds:

- `-O0`, full backend: PRESENT for all three subjects.
- `-O2`, full backend: NOT_APPLICABLE for all three subjects. The subject is
  inlined into `main` and has no unit of its own. Not one of these cells is
  eligible, so they move no fragility number.
- `-O2`, ThinLTO backend: `ndebug-guard` PRESENT. `erasure` and `authz-folded`
  are ABSENT, because the prelink compile had already removed the effect
  (LOST at `IPSCCPPass` / `DSEPass` in the prelink cells). The backend had
  nothing left to remove.

The graded envelope, its grade table and the fragility text are kept in
[`data/`](data/), so `compiler/driver/test/derive-fallback-table.test.mjs` reads
a real measured envelope without the lab. Re-measuring replaces them.

### The ThinLTO backend at `-O0` (2026-12-11)

The `-O0` backend invokes no extension point, but two other things still happen
there. Measured on LLVM 18.1.3 with a lab probe plugin that printed every
extension-point invocation and every pass-instrumentation callback, on the
`erasure` fixture linked as `observe-config.sh` links it:

- lld runs the plugin's registration once per backend module (twice here,
  `target.o` and `main.o`) and hands it a `PassBuilder` whose instrumentation
  callbacks are set;
- no extension-point callback is invoked, not one of the six module-level ones;
- the before-pass and after-pass callbacks fire for the backend's seven module
  passes: `VerifierPass`, `WholeProgramDevirtPass`, `LowerTypeTestsPass` twice,
  `EliminateAvailableExternallyPass`, `GlobalDCEPass`, `VerifierPass`.

So the observer takes both checkpoints from those callbacks in a pipeline whose
construction scheduled none of its pre-opt observers. The pre-opt reading is the
module as the first pass receives it. Nothing tells a callback that a pass is the
last one, so the post-opt reading is taken after every module pass and the record
is rewritten each time. The module gate is the ThinLTO backend's own: only the
module holding the subject's definition is selected, and the subject is linked
first, so a broken gate leaves a record about `main.o`.

Every other pipeline schedules a pre-opt observer and is read exactly as before.
On the full envelope the 67 records the old plugin writes are identical to the new
plugin's, `context` aside and evidence digests included. The three new records:

| subject | module | after-pass observations | subject effect | control | state |
|---|---|---|---|---|---|
| `erasure` | `target.o` | 7 | 1 → 1 | held, 1 → 1 | `PRESENT` |
| `authz-folded` | `target.o` | 7 | 1 → 1 | held, 1 → 1 | `PRESENT` |
| `ndebug-guard` | `target.o` | 7 | 1 → 1 | held, 1 → 1 | `PRESENT` |

`check-envelope.py` now holds each of these against the thin-prelink `-O0` cell of
the same source. At `-O0` the thin link imports nothing and the backend has no
pass that edits a function body, so the backend's first checkpoint must read the
effect count the prelink compile's last checkpoint left in the bitcode, its last
checkpoint must read the same count, and the two states must agree. The rule was
written before the first reading existed.

The linked executable is byte-identical with and without the plugin for all three
cells; two plugin-free links agree, and a link with one more exported symbol does
not. `test-link/thin-backend-o0.test.mjs` links the three cells through
`observe-config.sh` and asserts all of the above. It needs clang-18, an lld and
the built plugin, and fails rather than skips without them. ci.yml runs it in the
`native-plugins` job.

Two mutations were measured, each on the full envelope and on that test:

| mutation | envelope | `check-envelope.py` | link test |
|---|---|---|---|
| the before-pass registration removed | the three cells `BROKEN_MEASUREMENT` (the link succeeds and no record is written) | exit 2, three disagreements | 9 of 13 fail |
| the module gate removed (`RequireSubject`) | all six thin-backend cells `BROKEN_MEASUREMENT`: their record names `main.o` | exit 2, six disagreements | 9 of 13 fail |

Two things changed with it. A compile under `-Xclang -disable-llvm-passes -S
-emit-llvm` builds no pipeline but runs the IR printer as a pass, so the plugin
now writes a record there whose checkpoints straddle that one pass (one
observation, nothing optimised). Before, it wrote none. The same compile with `-c`
runs no pass and still writes none. And because a link that dies part way now
leaves a well-formed record of an earlier pass, `build-envelope.py` no longer
grades a record from a cell whose toolchain exited non-zero. No cell in the
envelope had both, so no cell moved.

Result of the full envelope run on 2026-12-11 (`node
compiler/envelope/envelope-pipeline.mjs`, exit 0): 74 cells, 70 graded,
3 unsupported, 1 broken (the `pce2` control, by design). Fragility is 0.279,
17 of 61 eligible cells. The three new cells are eligible and all hold.

Result on 2026-12-24, which is what `data/` holds: the same 74 states, and beside 22
cells of a wipe what the driver's reader finds in the machine code of the same compile
(`machine`). Two cells that hold in the IR have lost the wipe there, `-O1` with and
without `NDEBUG`, and count as failing. Four that hold in the IR are left out, because
a link generates their machine code and the reader reads one compile. Fragility is
0.333, 19 of 57 eligible cells. What changed is what is read, not what the compiler does.

## What this component does not do

- It stops at the end of the IR optimiser. At `-O1` this fixture's wipe survives
  every checkpoint here and is dropped later; that is a scope limit, and
  `erasure-O1` records `PRESENT` for exactly that reason.
- It reads no object file, no link, and no command line. Every `must-not-appear`
  property is therefore at most partial, and the `must-originate-from`,
  `must-be-configured` and `must-remain-unobservable` kinds have no
  implementation at all. `compiler/schema/properties.json` says so per property
  rather than leaving it to be inferred.
- It counts no indirect call. `getCalledFunction()` returns null for one, so a
  wipe or a deny path reached through a function pointer reads as absent — a
  visible false positive rather than silence, which is the direction chosen
  everywhere an unknown had to be resolved.
- The metadata channel is read at the two endpoints only. There is no
  pass-by-pass history for it, so `dualChannel` can say *that* an annotation went
  but never *which pass took it* — `passHistory` and `firstZeroTransition` are
  the structural channel's alone. The record says so rather than leaving the
  asymmetry to be noticed.
- `ANNOTATION_ERASED_EFFECT_SURVIVED` is demonstrated by one mechanism
  (unreachable-code elimination removing the block an annotation lives in). Two
  other routes to it were tried and **do not exist** in the middle end — see the
  measured note above. No claim is made about how often the cell occurs in real
  code.

## The ladder: what exposure a build actually compiles under

The fallback lookup keys a measured envelope by a nominal six-axis config key
(`cc`, `freestanding`, `lto`, `ndebug`, `opt`, `target`). Run this driver's own
`normalise` and `driverConfigAxes` over `-O2`, over `-O2 -D_FORTIFY_SOURCE=3`,
over `-O2 -fno-builtin-memset` and over `-O2 -ffast-math` and the same key comes
back for all four — so a cell measured under one is quoted for the others.

The ladder is a small graded specimen compiled *separately* under the real
build's own flags. Which of its rungs survived is a measured index of what that
invocation's optimiser does to property-shaped code, and two builds whose
frontiers differ are two exposures whichever key they share.

```sh
bash    compiler/llvm-pass/tools/make-ladder.sh              # writes the specimen
bash    compiler/llvm-pass/scripts/run-ladder.sh O2 -O2      # one exposure, twelve observations
python3 compiler/llvm-pass/scripts/build-ladder-frontier.py  # assembles; grades nothing
python3 compiler/llvm-pass/scripts/check-ladder.py           # grades health; 0 / 2 / 3
```

Same split as `run-matrix.sh` / `check-matrix.py`: the runner decides nothing,
the assembler grades nothing, and comparing two frontiers belongs to neither —
that is `compiler/envelope/frontier-match.mjs`. Its own lab
(`~/vg-lab/llvm-pass-ladder`), and no new C++: the twelve rungs are configured
through the `OBS_*` names the observer already reads.

**It never fills or chooses a cell.** A ladder reading is a measurement of the
ladder, not of the user's program, so it can refuse a quotation and nothing
else. Measured limits, clang 18.1.3 on 2026-08-17: `-O2`, `-O3` and `-Os` are
indistinguishable to these rungs, and so are `_FORTIFY_SOURCE=2` and `=3` — what
is separated is fortification on from off. A command line carrying an LTO token
is refused at measurement time rather than measured, because the observer does
not reach the LTO backend. (2026-12-07: the observer now reaches the backend in
the envelope (see "The LTO backend" above). The ladder's runner was not changed
and still refuses an LTO token, so this sentence still describes the ladder.)
