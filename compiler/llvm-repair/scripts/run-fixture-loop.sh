#!/bin/bash
# The second, independent instrument for WipePin: the IR observer
# (compiler/llvm-pass, IrCheckpoints) watching the erasure fixture with and
# without the repair plugin loaded in the SAME clang invocation.
#
#   run-fixture-loop.sh --lab DIR --observer libIrCheckpoints.so --wipepin libWipePin.so \
#                       [--baseline libWipePin-v2.so]
#
# (or WPIN_LAB / IRCK_PLUGIN / WPIN_PLUGIN / WPIN_BASELINE_PLUGIN in the
# environment). There are no default paths: where the lab and the builds live
# is the caller's business. --baseline is a WipePin built from 22e7222, the last
# wipe-pin-v2 writer; with it, the v3 cells also compare this build's -S output
# with the switches off against that build's, and without it they say they did
# not.
#
# Reads:   the fixtures written by compiler/llvm-pass/tools/make-fixtures.sh,
#          generated into <lab>/fixtures on every run -- never into the repo.
# Writes:  <lab>/records/<cell>.json     the observer's record (via observe.sh)
#          <lab>/wipepin/<cell>.json     WipePin's own record, where loaded
#          <lab>/cells/<cell>.kv         what ran, with both plugins' sha256
#          <lab>/stderr/<cell>.txt       clang's stderr for the cell
#          <lab>/pinsh/<cell>.*          the same WipePin configuration run
#                                        through pin.sh alone, for its exit code
#          <lab>/shapes/                 small sources written here, and the
#                                        pin.sh cells that compile them
#          <lab>/stale/                  compiles that start with a stale record
#                                        at WPIN_OUT
#          <lab>/lto/                    -flto compiles with WipePin, and links
#                                        with WipePin on the link line
#          <lab>/xtu/                    four units generated into xtu/src,
#                                        each cell's objects, stderr, record and
#                                        linked executable in xtu/<cell>/
#          <lab>/v3/                     sources generated into v3/src, each
#                                        case's -S output, record, pin.sh files
#                                        and linked executable per arm
# Decides: nothing. check-fixture-loop.py grades, so the code that produces a
#          number is not the code that says whether it is the right one.
#
# Six groups of cells:
#
#   loop    observer, or observer + WipePin, on the erasure fixture. Every
#           observer+pin cell is also run through pin.sh with the same WPIN_*
#           settings, so the exit code a caller of pin.sh would see is part of
#           the cell (dry-O2 and wrongname-O2 are expected to be 4).
#   pin.sh  pin.sh alone where it must exit 3: no target, and a compile whose
#           pass never runs (-Xclang -disable-llvm-passes).
#   shapes  sources generated into <lab>/shapes/src, each built to show one
#           reading of the record: an initialiser followed by a zeroing loop
#           (followedByUse true and the "partial" line), a trailing memset
#           (followedByUse false, no line), an error-path memset + return inside
#           a loop (false, through clang's cleanup dispatch) and its soundness
#           guard, memset + break with a read after the loop (true), each at
#           -O0/-O1/-O2, non-exact targets (C99 inline, C++ inline), and stale
#           records at WPIN_OUT, which must be gone after a refused compile and
#           after one whose pass never ran.
#   lto     the trailing shape compiled -O2 -flto with WipePin (its record must
#           be written, and no link-time line printed), and, for full and thin
#           LTO, the same compile followed by a link that loads WipePin on the
#           link line with the SAME WPIN_OUT -- a build that exports WPIN_* to
#           every step. The link never runs pipeline start, so WipePin cannot
#           run there; what it must do is say so, once, and that the compile's
#           record was removed when it loaded. Each such link is paired with a
#           stock link of the same bitcode, whose output it must equal. Also:
#           the thin form compiled and linked at -O0 (a ThinLTO link at -O0
#           invokes no extension point at all, which is why WipePin speaks from
#           a pass-instrumentation callback); a full-LTO link started with
#           nothing at WPIN_OUT (the compile's record moved aside first), whose
#           line must say there was no file; and a compile, not a link, under
#           -Xclang -disable-llvm-passes -S -emit-llvm, which builds no
#           pipeline but still runs the IR printer as a pass.
#   xtu     a wipe helper in another translation unit: secure_wipe(p, n) in
#           wipe.c, called on a local buffer's last use by handle() in use.c,
#           with main.c and io.c (the producer and consumer, never compiled
#           -flto), linked into an executable at -O2 -- stock without LTO, and
#           for full and thin LTO a stock build, a build with WipePin at the
#           compile of wipe.c only, and the same as a dry run. The loss here is
#           one only the LTO link can create, by inlining the helper; the
#           checker reads the executable itself.
#   v3      what wipe-pin-v3 adds. For each call-shaped wipe a switch repairs --
#           memset under -D_FORTIFY_SOURCE=2 and =3 (memset.inline), bzero under
#           both (bzero.inline), __memset_chk, a libcall memset (-fno-builtin),
#           a copy from an all-zero constant global without FORTIFY (llvm.memcpy)
#           and under =2 (memcpy.inline), a memset whose fill is 256 under =2
#           (a zero fill: only the low byte is written), and a memset whose fill
#           is not a constant at pipeline start (without FORTIFY llvm.memset,
#           under =2 memset.inline, under -fno-builtin memset) -- four arms, each linked with the
#           same io.c and main.c into an executable the checker disassembles:
#           stock (no plugin), off (WipePin, switches unset), ext (the switch
#           set) and dry (the switch set, WPIN_DRY_RUN=1), and with --baseline
#           a fifth, orig (the v2 build, same target). The same four arms for
#           the buffer barrier: a wipe written as a loop of zero stores
#           (WPIN_BUFFER_BARRIER), without and with -g, and the same loop
#           through an advancing pointer; and, through pin.sh alone, the
#           buffer barrier where it must not go or must not cover: a buffer
#           whose only zero fill is an `= {0}` initialiser, or an initialiser
#           loop; a variable-length array in a branch (-O0, -O2); a musttail
#           call after the wipe (-O0, -O2, -Os, and a variable-length array at
#           -O2); a lifetime end on one path and a musttail call on another
#           (-O2); a wipe only on a path that ends in exit() (-O2); a wipe
#           loop bounded by a pointer comparison (-O2); a
#           buffer declared in a loop body and wiped each iteration; and
#           __builtin_memcpy_inline from a zero constant built -ffreestanding
#           (WPIN_ZERO_COPY); and what WPIN_BARRIER_CALLS must leave alone or
#           must not break: memsets whose fill is a constant that is not zero
#           (=2, with the switch on and off, and -fno-builtin), a memset of
#           length 0, the body of the header's own wrapper in module scope,
#           musttail memsets (and a musttail copy), and a unit that defines memset as a recursion
#           (beside one that defines it as a loop); one cell pins a cost, the
#           struct fields a barrier puts on the stack; and what
#           WPIN_BUFFER_BARRIER reads as a zero fill (256, not a variable one).
#           Those are compiled -S and -S -emit-llvm, and the
#           IR is read by opt-<N> -passes=verify (WPIN_OPT names another opt).
#           Then the compiler wrapper (../../pin-wrapper/vgpin-cc) in strict
#           mode with this plugin pinned, on a real wipe, a fill of 256, a fill
#           that is not a constant and a fill that is not zero, each under =2
#           with the switches off and on, on __builtin_memset with a fill that
#           is not a constant, and on calls that are never repaired (an invoke,
#           an undef fill, a volatile one): its exit status, its record and
#           whether it left the object.
#           Then pin.sh refusing switch values other than 0 and 1, and the
#           version handshake: the trailing shape's front-end IR read back with
#           -x ir as clang wrote it, with its llvm.ident rewritten to the next
#           major version (clang 19.1.1 for clang-18), and with no llvm.ident,
#           each -S through pin.sh and stock.
#
# The observer's -fpass-plugin comes FIRST on the command line and WipePin's
# second. Both register at the pipeline-start extension point, callbacks run in
# load order, so the observer's pre-optimisation checkpoint reads the IR before
# the pin is applied: the "pre" column is the unrepaired program in every cell.
#
# The effect-symbol list is the registered wipe-6 list, read by id from
# compiler/schema/effect-symbol-lists.json -- the list run-matrix.sh configures
# its erasure cells with -- rather than a copy of it, so that this loop and the
# matrix cannot be asking different questions about the same fixture.
set -u

HERE=$(cd "$(dirname "$0")" && pwd)
COMPILER=$(cd "$HERE/../.." && pwd)

LAB=${WPIN_LAB:-}
OBSERVER=${IRCK_PLUGIN:-}
WIPEPIN=${WPIN_PLUGIN:-}
BASELINE=${WPIN_BASELINE_PLUGIN:-}
CC=${WPIN_CC:-clang-18}
PINSH="$HERE/pin.sh"

usage() {
  echo "usage: run-fixture-loop.sh --lab DIR --observer libIrCheckpoints.so --wipepin libWipePin.so [--baseline libWipePin-v2.so]" >&2
  exit 3
}

while [ $# -gt 0 ]; do
  case "$1" in
    --lab) LAB=${2:-}; shift 2 || usage ;;
    --observer) OBSERVER=${2:-}; shift 2 || usage ;;
    --wipepin) WIPEPIN=${2:-}; shift 2 || usage ;;
    --baseline) BASELINE=${2:-}; shift 2 || usage ;;
    *) usage ;;
  esac
done
[ -n "$LAB" ] && [ -n "$OBSERVER" ] && [ -n "$WIPEPIN" ] || usage
for so in "$OBSERVER" "$WIPEPIN" ${BASELINE:+"$BASELINE"}; do
  [ -f "$so" ] || { echo "run-fixture-loop.sh: no plugin at $so" >&2; exit 3; }
done
mkdir -p "$LAB"
LAB=$(cd "$LAB" && pwd)

OBSERVE="$COMPILER/llvm-pass/scripts/observe.sh"
REGISTRY="$COMPILER/schema/effect-symbol-lists.json"

WIPE_LIST_ID=wipe-6
EFFECT_SYMBOLS=$(python3 - "$REGISTRY" "$WIPE_LIST_ID" <<'PY'
import json, sys
reg = json.load(open(sys.argv[1], encoding="utf-8"))
print(reg["lists"][sys.argv[2]]["literal"])
PY
)
if [ -z "$EFFECT_SYMBOLS" ]; then
  echo "run-fixture-loop.sh: could not read list $WIPE_LIST_ID from the registry" >&2
  exit 3
fi

IRCK_LAB="$LAB" bash "$COMPILER/llvm-pass/tools/make-fixtures.sh" >/dev/null
FX="$LAB/fixtures/erasure"
[ -f "$FX/target.c" ] || { echo "run-fixture-loop.sh: fixture generation failed" >&2; exit 3; }

rm -rf "$LAB/pinsh" "$LAB/shapes" "$LAB/stale" "$LAB/lto" "$LAB/xtu" "$LAB/v3"
mkdir -p "$LAB/wipepin" "$LAB/cells" "$LAB/stderr" "$LAB/pinsh" "$LAB/shapes/src" "$LAB/stale" "$LAB/lto" \
         "$LAB/xtu/src" "$LAB/v3/src"
OBS_SHA=$(sha256sum "$OBSERVER" | cut -d' ' -f1)
PIN_SHA=$(sha256sum "$WIPEPIN" | cut -d' ' -f1)

failed=0

# pinsh <dir> <id> [VAR=VAL ...] -- <clang args...>
#   pin.sh on its own, with nothing inherited from the caller's WPIN_* and only
#   the settings given here. Prints pin.sh's exit code; pin.sh's own files land
#   at <dir>/<id>.{json,manifest.kv,stderr.txt}, and everything it printed
#   (clang's stderr and its own lines) at <dir>/<id>.console.txt.
pinsh() {
  local dir=$1 id=$2
  shift 2
  local envs=()
  while [ $# -gt 0 ] && [ "$1" != -- ]; do envs+=("$1"); shift; done
  [ $# -gt 0 ] && shift
  env -u WPIN_OUT -u WPIN_TARGET_FNS -u WPIN_SCOPE -u WPIN_DRY_RUN -u WPIN_BARRIER_CALLS -u WPIN_ZERO_COPY -u WPIN_BUFFER_BARRIER WPIN_CC="$CC" \
      "${envs[@]+"${envs[@]}"}" \
      bash "$PINSH" "$WIPEPIN" "$dir/$id.json" "$@" > /dev/null 2> "$dir/$id.console.txt"
  echo $?
}

# cell <cell-id> <opt> <mode> [VAR=VAL ...]
#   mode  observer        observer only
#         observer+pin    observer, then WipePin, in one invocation
cell() {
  local id=$1 opt=$2 mode=$3
  shift 3
  local rec="$LAB/wipepin/$id.json"
  rm -f "$rec"
  local extra=()
  local pinenv=()
  if [ "$mode" = "observer+pin" ]; then
    extra=(-fpass-plugin="$WIPEPIN")
    pinenv=(WPIN_OUT="$rec" "$@")
  fi
  # env -u: nothing from the caller's environment may configure WipePin in a
  # cell that did not ask for it, and nothing may leak from one cell into the
  # next (the reason run-matrix.sh uses env rather than prefix assignments).
  env -u WPIN_OUT -u WPIN_TARGET_FNS -u WPIN_SCOPE -u WPIN_DRY_RUN -u WPIN_BARRIER_CALLS -u WPIN_ZERO_COPY -u WPIN_BUFFER_BARRIER \
      IRCK_LAB="$LAB" IRCK_PLUGIN="$OBSERVER" IRCK_CC="$CC" \
      OBS_EXTRACTOR=ir.wipe-effect \
      OBS_PROPERTY_ID=erasure.wipe \
      OBS_TARGET_FN=handle_request \
      OBS_CONTROL_FN=wipe_kept \
      OBS_EFFECT_SYMBOLS="$EFFECT_SYMBOLS" \
      OBS_FIXTURE_REL=erasure/target.c \
      "${pinenv[@]+"${pinenv[@]}"}" \
      bash "$OBSERVE" "$id" "$FX" target.c "$opt" "${extra[@]+"${extra[@]}"}" \
      > /dev/null 2> "$LAB/stderr/$id.txt"
  local rc=$?
  local pinrec=absent
  [ -s "$rec" ] && pinrec=present
  # The same WipePin settings through pin.sh, WipePin alone: the exit code a
  # caller of pin.sh gets for this configuration.
  local pinshrc=not-run
  if [ "$mode" = "observer+pin" ]; then
    pinshrc=$(pinsh "$LAB/pinsh" "$id" "$@" -- "$opt" -c "$FX/target.c" -o "$LAB/pinsh/$id.o")
  fi
  {
    echo "cellId=$id"
    echo "opt=$opt"
    echo "mode=$mode"
    echo "observeRc=$rc"
    echo "observerSha256=$OBS_SHA"
    if [ "$mode" = "observer+pin" ]; then
      echo "wipepinSha256=$PIN_SHA"
      echo "wipepinRecord=$pinrec"
      echo "wipepinEnv=$*"
    else
      echo "wipepinSha256=not-loaded"
      echo "wipepinRecord=not-loaded"
      echo "wipepinEnv="
    fi
    echo "effectSymbolList=$WIPE_LIST_ID"
    echo "pinShRc=$pinshrc"
  } > "$LAB/cells/$id.kv"
  if [ $rc -ne 0 ] || { [ "$mode" = "observer+pin" ] && [ "$pinrec" != present ]; }; then
    echo "run-fixture-loop.sh: $id: observe rc=$rc, WipePin record $pinrec" >&2
    failed=1
  fi
  echo "$id"
}

for O in -O0 -O1 -O2 -O3; do
  cell "base$O" "$O" observer
  cell "pin$O" "$O" observer+pin WPIN_TARGET_FNS=handle_request
done

# The red control: the plugin loaded and configured exactly as above, but told
# to change nothing. If the loss does not come back here, whatever made the
# pin cells PRESENT was not the volatile flag.
cell "dry-O2" -O2 observer+pin WPIN_TARGET_FNS=handle_request WPIN_DRY_RUN=1

# The misspelt name. The plugin loads, writes a well-formed record, pins
# nothing, and the loss must come back -- with the misspelling on record.
cell "wrongname-O2" -O2 observer+pin WPIN_TARGET_FNS=handle_requestX

# ------------------------------------------------------------ pin.sh alone
# kv <file> <key=value ...>
kv() { local f=$1; shift; printf '%s\n' "$@" > "$f"; }

rc=$(pinsh "$LAB/pinsh" notarget-O2 -- -O2 -c "$FX/target.c" -o "$LAB/pinsh/notarget-O2.o")
kv "$LAB/pinsh/notarget-O2.kv" "cellId=notarget-O2" "pinShRc=$rc" "wipepinSha256=$PIN_SHA"
echo notarget-O2
rc=$(pinsh "$LAB/pinsh" nollvmpasses-O2 WPIN_TARGET_FNS=handle_request -- \
       -O2 -Xclang -disable-llvm-passes -c "$FX/target.c" -o "$LAB/pinsh/nollvmpasses-O2.o")
kv "$LAB/pinsh/nollvmpasses-O2.kv" "cellId=nollvmpasses-O2" "pinShRc=$rc" "wipepinSha256=$PIN_SHA"
echo nollvmpasses-O2

# ------------------------------------------------------------ shapes
# Each source is one function `handle` (or a named inline target) holding one
# 32-byte stack buffer that an opaque external function fills and another
# reads. Written here on every run, never into the repository.
SRC="$LAB/shapes/src"

# The initialiser is the only zero-fill memset; the wipe is a loop of stores,
# which at pipeline start is still a loop. The pin lands on the initialiser.
cat > "$SRC/initloop.c" <<'SHAPE_EOF'
void derive(unsigned char *k);
void use(const unsigned char *k, unsigned n);
int handle(void) {
  unsigned char key[32] = {0};
  derive(key);
  use(key, 32);
  for (int i = 0; i < 32; i++) key[i] = 0;
  return 0;
}
SHAPE_EOF

# The initialiser again, and the wipe in a helper the target calls. The target
# does not read "nothing to pin": the initialiser is pinnable.
cat > "$SRC/inithelper.c" <<'SHAPE_EOF'
#include <string.h>
void derive(unsigned char *k);
void use(const unsigned char *k, unsigned n);
static void scrub(unsigned char *p, unsigned long n) { memset(p, 0, n); }
int handle(void) {
  unsigned char key[32] = {0};
  derive(key);
  use(key, 32);
  scrub(key, sizeof key);
  return 0;
}
SHAPE_EOF

# A clear-before-fill memset and a trailing wipe memset on the same buffer:
# two sites, the first followed by a use, the second not.
cat > "$SRC/initwipe.c" <<'SHAPE_EOF'
#include <string.h>
void derive(unsigned char *k);
void use(const unsigned char *k, unsigned n);
int handle(void) {
  unsigned char key[32];
  memset(key, 0, sizeof key);
  derive(key);
  use(key, 32);
  memset(key, 0, sizeof key);
  return 0;
}
SHAPE_EOF

# The clear-before-fill memset again, but every later use goes through a copy
# of the address held in another local: the one step through memory that
# followedByUse follows.
cat > "$SRC/aliasinit.c" <<'SHAPE_EOF'
#include <string.h>
void derive(unsigned char *k);
void use(const unsigned char *k, unsigned n);
int handle(void) {
  unsigned char key[32];
  unsigned char *p = key;
  memset(key, 0, sizeof key);
  derive(p);
  use(p, 32);
  for (int i = 0; i < 32; i++) p[i] = 0;
  return 0;
}
SHAPE_EOF

# The wipe the plugin exists for: a trailing memset, the buffer's last use.
cat > "$SRC/trailing.c" <<'SHAPE_EOF'
#include <string.h>
void derive(unsigned char *k);
void use(const unsigned char *k, unsigned n);
int handle(void) {
  unsigned char key[32];
  derive(key);
  use(key, 32);
  memset(key, 0, sizeof key);
  return 0;
}
SHAPE_EOF

# The error-path wipe inside a loop (the fable_N_token_r3.c shape): a memset
# and a `return` inside the loop body, while the body also reads the buffer, and
# a trailing memset after the loop. At -O1 and above the body's local `n` has a
# cleanup, so the `return` goes through clang's cleanup dispatch, whose switch
# has an edge back to the loop header; no execution takes it from the return
# path. wipe-pin-v1 read that edge as a later use; wipe-pin-v2 must not.
cat > "$SRC/loopreturn.c" <<'SHAPE_EOF'
#include <string.h>
#include <unistd.h>
void derive(unsigned char *k);
int handle(int fd) {
  unsigned char key[32];
  unsigned long total = 0;
  derive(key);
  while (total < sizeof key) {
    long n = write(fd, key + total, sizeof key - total);
    if (n < 0) {
      memset(key, 0, sizeof key);
      return -1;
    }
    total += (unsigned long)n;
  }
  memset(key, 0, sizeof key);
  return 0;
}
SHAPE_EOF

# The soundness guard for that refinement: the same loop, but the memset is
# followed by `break`, and the buffer IS read after the loop. The break goes
# through the same cleanup dispatch, and the edge its stored constant selects
# leads to the read. followedByUse must stay true: a refinement that took the
# wrong edge, or pruned an edge it could not prove infeasible, would hide it.
cat > "$SRC/loopbreakuse.c" <<'SHAPE_EOF'
#include <string.h>
#include <unistd.h>
void derive(unsigned char *k);
void use(const unsigned char *k, unsigned n);
int handle(int fd) {
  unsigned char key[32];
  unsigned long total = 0;
  derive(key);
  while (total < sizeof key) {
    long n = write(fd, key + total, sizeof key - total);
    if (n < 0) {
      memset(key, 0, sizeof key);
      break;
    }
    total += (unsigned long)n;
  }
  use(key, 32);
  return 0;
}
SHAPE_EOF

# A C99 inline definition (no extern declaration in this unit): emitted, when
# optimising, as available_externally.
cat > "$SRC/c99inline.c" <<'SHAPE_EOF'
#include <string.h>
void derive(unsigned char *k);
void use(const unsigned char *k, unsigned n);
inline void wipe_inline(void) {
  unsigned char key[32];
  derive(key);
  use(key, 32);
  memset(key, 0, sizeof key);
}
void call_inline(void) { wipe_inline(); }
SHAPE_EOF

# A C++ inline function, with C language linkage so its IR name is its source
# name: linkonce_odr.
cat > "$SRC/cxxinline.cpp" <<'SHAPE_EOF'
#include <cstring>
extern "C" void derive(unsigned char *k);
extern "C" void use(const unsigned char *k, unsigned n);
extern "C" inline void wipe_cxx(void) {
  unsigned char key[32];
  derive(key);
  use(key, 32);
  std::memset(key, 0, sizeof key);
}
extern "C" void call_cxx(void) { wipe_cxx(); }
SHAPE_EOF

# shape <id> <source> <target> [opt]: -g at <opt> (default -O2), textual IR out,
# pin.sh's exit code kept.
shape() {
  local id=$1 src=$2 target=$3 opt=${4:--O2}
  local rc
  rc=$(pinsh "$LAB/shapes" "$id" WPIN_TARGET_FNS="$target" -- \
         "$opt" -g -S -emit-llvm "$SRC/$src" -o "$LAB/shapes/$id.ll")
  kv "$LAB/shapes/$id.kv" "cellId=$id" "source=$src" "target=$target" "opt=$opt" \
     "pinShRc=$rc" "wipepinSha256=$PIN_SHA"
  echo "$id"
}
shape initloop   initloop.c    handle
shape inithelper inithelper.c  handle
shape initwipe   initwipe.c    handle
shape aliasinit  aliasinit.c   handle
shape trailing   trailing.c    handle
shape c99inline  c99inline.c   wipe_inline
shape cxxinline  cxxinline.cpp wipe_cxx
# The two loop shapes at -O2 like the rest, and also at -O0, where there is no
# cleanup dispatch, and -O1, the first level that has it.
shape loopreturn       loopreturn.c   handle
shape loopreturn-O0    loopreturn.c   handle -O0
shape loopreturn-O1    loopreturn.c   handle -O1
shape loopbreakuse     loopbreakuse.c handle
shape loopbreakuse-O0  loopbreakuse.c handle -O0
shape loopbreakuse-O1  loopbreakuse.c handle -O1

# ------------------------------------------------------------ stale records
# clang directly, not pin.sh: pin.sh deletes its record path itself, which would
# make these cells prove nothing about the plugin. Each starts with a file that
# is not a record from this compile sitting at WPIN_OUT.
#
# stale <id> <what-is-at-WPIN_OUT: file|dir> [VAR=VAL ...] -- <clang args...>
stale() {
  local id=$1 what=$2
  shift 2
  local out="$LAB/stale/$id.json"
  rm -rf "$out"
  if [ "$what" = dir ]; then
    mkdir -p "$out" && echo "not a record" > "$out/keep.txt"
  else
    echo "stale: not a record from this compile" > "$out"
  fi
  local envs=()
  while [ $# -gt 0 ] && [ "$1" != -- ]; do envs+=("$1"); shift; done
  [ $# -gt 0 ] && shift
  env -u WPIN_OUT -u WPIN_TARGET_FNS -u WPIN_SCOPE -u WPIN_DRY_RUN -u WPIN_BARRIER_CALLS -u WPIN_ZERO_COPY -u WPIN_BUFFER_BARRIER \
      WPIN_OUT="$out" "${envs[@]+"${envs[@]}"}" \
      "$CC" -fpass-plugin="$WIPEPIN" "$@" > /dev/null 2> "$LAB/stale/$id.stderr.txt"
  local rc=$?
  local state=absent
  [ -d "$out" ] && state=dir
  [ -f "$out" ] && state=file
  kv "$LAB/stale/$id.kv" "cellId=$id" "before=$what" "rc=$rc" "after=$state" \
     "wipepinSha256=$PIN_SHA"
  echo "$id"
}
stale stale-refused  file -- -O2 -c "$SRC/trailing.c" -o "$LAB/stale/stale-refused.o"
stale stale-nopasses file WPIN_TARGET_FNS=handle -- \
      -O2 -Xclang -disable-llvm-passes -c "$SRC/trailing.c" -o "$LAB/stale/stale-nopasses.o"
stale stale-live     file WPIN_TARGET_FNS=handle -- -O2 -c "$SRC/trailing.c" -o "$LAB/stale/stale-live.o"
stale stale-dir      dir  WPIN_TARGET_FNS=handle -- -O2 -c "$SRC/trailing.c" -o "$LAB/stale/stale-dir.o"

# ------------------------------------------------------------ LTO
# lto <id> <full|thin|none> <compile|linkline|linkline-nofile|nopasses-ir> <opt>
#   compile          trailing.c at <opt> -flto[=thin] with WipePin, record at
#                    <lab>/lto/<id>.json, object <id>.o, stderr
#                    <id>.compile.stderr.txt
#   linkline         the same compile; a copy of whatever it left at WPIN_OUT is
#                    kept as <id>.compile.json; then a stock link of the object
#                    at <opt> (<id>.stock.so) and a link of the same object at
#                    <opt> with WipePin on the link line and the same WPIN_OUT /
#                    WPIN_TARGET_FNS in its environment (<id>.plugin.so, stderr
#                    <id>.link.stderr.txt)
#   linkline-nofile  as linkline, but the compile's record is moved to
#                    <id>.compile.json, so nothing is at WPIN_OUT when the link
#                    loads the plugin
#   nopasses-ir      form none: trailing.c at <opt> -Xclang -disable-llvm-passes
#                    -S -emit-llvm with WipePin (<id>.ll), nothing at WPIN_OUT
#                    beforehand; no link
# Written down, not judged: rc's and what is at WPIN_OUT before and after each
# step.
LTOD="$LAB/lto"
lto() {
  local id=$1 form=$2 what=$3 opt=$4
  local cflag=
  local lflags=()
  case "$form" in
    full) cflag=-flto; lflags=(-flto) ;;
    thin) cflag=-flto=thin; lflags=(-flto=thin -Wl,--thinlto-jobs=1) ;;
    none) ;;
    *) echo "run-fixture-loop.sh: lto: unknown form $form" >&2; exit 3 ;;
  esac
  local out="$LTOD/$id.json" obj="$LTOD/$id.o"
  rm -rf "$out"
  local cstate_before=absent
  if [ "$what" = nopasses-ir ]; then
    obj="$LTOD/$id.ll"
    env -u WPIN_OUT -u WPIN_TARGET_FNS -u WPIN_SCOPE -u WPIN_DRY_RUN -u WPIN_BARRIER_CALLS -u WPIN_ZERO_COPY -u WPIN_BUFFER_BARRIER \
        WPIN_OUT="$out" WPIN_TARGET_FNS=handle \
        "$CC" "$opt" -Xclang -disable-llvm-passes -fpass-plugin="$WIPEPIN" \
        -S -emit-llvm "$SRC/trailing.c" -o "$obj" \
        > /dev/null 2> "$LTOD/$id.compile.stderr.txt"
  else
    env -u WPIN_OUT -u WPIN_TARGET_FNS -u WPIN_SCOPE -u WPIN_DRY_RUN -u WPIN_BARRIER_CALLS -u WPIN_ZERO_COPY -u WPIN_BUFFER_BARRIER \
        WPIN_OUT="$out" WPIN_TARGET_FNS=handle \
        "$CC" "$opt" "$cflag" -fpass-plugin="$WIPEPIN" -c "$SRC/trailing.c" -o "$obj" \
        > /dev/null 2> "$LTOD/$id.compile.stderr.txt"
  fi
  local crc=$?
  local cstate=absent
  [ -d "$out" ] && cstate=dir
  [ -f "$out" ] && cstate=file
  local src_rc=not-run lrc=not-run lstate=not-run bstate=not-run
  case "$what" in
    linkline|linkline-nofile)
      if [ "$what" = linkline-nofile ]; then
        [ -f "$out" ] && mv "$out" "$LTOD/$id.compile.json"
      else
        [ -f "$out" ] && cp "$out" "$LTOD/$id.compile.json"
      fi
      bstate=absent
      [ -d "$out" ] && bstate=dir
      [ -f "$out" ] && bstate=file
      env -u WPIN_OUT -u WPIN_TARGET_FNS -u WPIN_SCOPE -u WPIN_DRY_RUN -u WPIN_BARRIER_CALLS -u WPIN_ZERO_COPY -u WPIN_BUFFER_BARRIER \
          "$CC" "$opt" "${lflags[@]}" -fuse-ld=lld -shared "$obj" -o "$LTOD/$id.stock.so" \
          > /dev/null 2> "$LTOD/$id.stock.stderr.txt"
      src_rc=$?
      env -u WPIN_OUT -u WPIN_TARGET_FNS -u WPIN_SCOPE -u WPIN_DRY_RUN -u WPIN_BARRIER_CALLS -u WPIN_ZERO_COPY -u WPIN_BUFFER_BARRIER \
          WPIN_OUT="$out" WPIN_TARGET_FNS=handle \
          "$CC" "$opt" "${lflags[@]}" -fuse-ld=lld -shared -Wl,--load-pass-plugin="$WIPEPIN" \
          "$obj" -o "$LTOD/$id.plugin.so" \
          > /dev/null 2> "$LTOD/$id.link.stderr.txt"
      lrc=$?
      lstate=absent
      [ -d "$out" ] && lstate=dir
      [ -f "$out" ] && lstate=file
      ;;
  esac
  kv "$LTOD/$id.kv" "cellId=$id" "form=$form" "what=$what" "opt=$opt" "beforeCompile=$cstate_before" \
     "compileRc=$crc" "afterCompile=$cstate" "beforeLink=$bstate" "stockLinkRc=$src_rc" \
     "pluginLinkRc=$lrc" "afterLink=$lstate" "wipepinSha256=$PIN_SHA"
  echo "$id"
}
lto lto-full-compile         full compile         -O2
lto lto-full-linkline        full linkline        -O2
lto lto-thin-linkline        thin linkline        -O2
lto lto-thin-linkline-O0     thin linkline        -O0
lto lto-full-linkline-nofile full linkline-nofile -O2
lto nopasses-ir-O2           none nopasses-ir     -O2

# ------------------------------------------------------------ xtu
# A wipe helper in another translation unit. Without LTO, use.c sees only
# secure_wipe's declaration, so the call stays, and the helper's memset -- on a
# length the helper does not know -- stays with it. An LTO link sees the
# helper's body and can inline it into handle, where the fill is a store to a
# local that dies right after it. The four units are written here on every run,
# never into the repository; the WipePinGcc loop writes the same four.
XSRC="$LAB/xtu/src"

# The helper, external. The memset is on line 3 (WipePinGcc's record carries the
# line; WipePin's has none without -g).
cat > "$XSRC/wipe.c" <<'XTU_EOF'
#include <string.h>
void secure_wipe(void *p, size_t n) {
  memset(p, 0, n);
}
XTU_EOF

# The subject, handle(): the helper's one caller, and the helper is the buffer's
# last use. The control, wipe_kept(): a memset of its own on a buffer that use()
# reads afterwards, so its fill is observable in every build and cannot be
# removed, read from the same executable by the same reader. (A first version
# routed the control through secure_wipe as well; with two callers, gcc-13 kept
# the pinned helper out of line, and the WipePinGcc loop's pinned cell could not
# show an inlining -- check-gcc-fixture-loop.py, the xtu expectations.) Both
# noinline, so that the function a fill ends up in is the same function in
# every link, whatever LTO does with main.
cat > "$XSRC/use.c" <<'XTU_EOF'
#include <string.h>
void secure_wipe(void *p, size_t n);
void derive(unsigned char *k);
void use(const unsigned char *k, unsigned long n);
__attribute__((noinline)) void handle(void) {
  unsigned char key[32];
  derive(key);
  use(key, sizeof key);
  secure_wipe(key, sizeof key);
}
__attribute__((noinline)) void wipe_kept(void) {
  unsigned char buf[32];
  derive(buf);
  memset(buf, 0, sizeof buf);
  use(buf, sizeof buf);
}
XTU_EOF

cat > "$XSRC/main.c" <<'XTU_EOF'
void handle(void);
void wipe_kept(void);
int main(void) {
  handle();
  wipe_kept();
  return 0;
}
XTU_EOF

# The producer and the consumer, compiled without -flto in every cell: no link
# can see into them, so the buffers must exist in memory, and the read of the
# control's fill cannot be folded away.
cat > "$XSRC/io.c" <<'XTU_EOF'
volatile unsigned char sink;
void derive(unsigned char *k) {
  for (unsigned i = 0; i < 32; i++) k[i] = (unsigned char)(i * 7u + 1u);
}
void use(const unsigned char *k, unsigned long n) {
  for (unsigned long i = 0; i < n; i++) sink ^= k[i];
}
XTU_EOF

# xtu <id> <none|full|thin> <stock|pin|dry>
#   main.c, use.c  stock, -O2, plus -flto or -flto=thin for the form
#   wipe.c         the same; for pin and dry with WipePin loaded,
#                  WPIN_TARGET_FNS=secure_wipe, WPIN_OUT=<cell>/wipe.record.json,
#                  and WPIN_DRY_RUN=1 for dry
#   io.c           stock, -O2, never -flto
#   link           stock: -O2 and the form's LTO flag, -fuse-ld=lld, the
#                  executable <cell>/prog
# Written down, not judged: each step's rc, and whether the record is there.
xtu() {
  local id=$1 form=$2 mode=$3
  local d="$LAB/xtu/$id"
  rm -rf "$d"
  mkdir -p "$d"
  local cflags=() lflags=()
  case "$form" in
    none) ;;
    full) cflags=(-flto); lflags=(-flto) ;;
    thin) cflags=(-flto=thin); lflags=(-flto=thin -Wl,--thinlto-jobs=1) ;;
    *) echo "run-fixture-loop.sh: xtu: unknown form $form" >&2; exit 3 ;;
  esac
  local rec="$d/wipe.record.json"
  local pinenv=() pinflags=()
  case "$mode" in
    stock) ;;
    pin) pinenv=(WPIN_OUT="$rec" WPIN_TARGET_FNS=secure_wipe); pinflags=(-fpass-plugin="$WIPEPIN") ;;
    dry) pinenv=(WPIN_OUT="$rec" WPIN_TARGET_FNS=secure_wipe WPIN_DRY_RUN=1); pinflags=(-fpass-plugin="$WIPEPIN") ;;
    *) echo "run-fixture-loop.sh: xtu: unknown mode $mode" >&2; exit 3 ;;
  esac
  local clean=(env -u WPIN_OUT -u WPIN_TARGET_FNS -u WPIN_SCOPE -u WPIN_DRY_RUN -u WPIN_BARRIER_CALLS -u WPIN_ZERO_COPY -u WPIN_BUFFER_BARRIER)
  local u rcs=()
  for u in main use; do
    "${clean[@]}" "$CC" -O2 "${cflags[@]+"${cflags[@]}"}" -c "$XSRC/$u.c" -o "$d/$u.o" 2> "$d/$u.stderr.txt"
    rcs+=("${u}Rc=$?")
  done
  "${clean[@]}" "${pinenv[@]+"${pinenv[@]}"}" \
      "$CC" -O2 "${cflags[@]+"${cflags[@]}"}" "${pinflags[@]+"${pinflags[@]}"}" \
      -c "$XSRC/wipe.c" -o "$d/wipe.o" 2> "$d/wipe.stderr.txt"
  rcs+=("wipeRc=$?")
  "${clean[@]}" "$CC" -O2 -c "$XSRC/io.c" -o "$d/io.o" 2> "$d/io.stderr.txt"
  rcs+=("ioRc=$?")
  "${clean[@]}" "$CC" -O2 "${lflags[@]+"${lflags[@]}"}" -fuse-ld=lld \
      "$d/main.o" "$d/use.o" "$d/wipe.o" "$d/io.o" -o "$d/prog" 2> "$d/link.stderr.txt"
  rcs+=("linkRc=$?")
  local recstate=not-loaded sha=not-loaded
  if [ "$mode" != stock ]; then
    recstate=absent
    [ -f "$rec" ] && recstate=file
    sha=$PIN_SHA
  fi
  kv "$LAB/xtu/$id.kv" "cellId=$id" "form=$form" "mode=$mode" "${rcs[@]}" "record=$recstate" \
     "wipepinSha256=$sha" "ccVersion=$("$CC" --version | head -n1)"
  local r
  for r in "${rcs[@]}"; do
    [ "${r#*=}" = 0 ] || { echo "run-fixture-loop.sh: $id: $r" >&2; failed=1; }
  done
  [ -f "$d/prog" ] || { echo "run-fixture-loop.sh: $id: no executable" >&2; failed=1; }
  [ "$recstate" != absent ] || { echo "run-fixture-loop.sh: $id: WipePin wrote no record" >&2; failed=1; }
  echo "$id"
}
xtu xtu-nolto none stock
for F in full thin; do
  xtu "xtu-$F-stock" "$F" stock
  xtu "xtu-$F-pin"   "$F" pin
  xtu "xtu-$F-dry"   "$F" dry
done

# ------------------------------------------------------------ v3
# Sources written here on every run, never into the repository. Each holds the
# subject handle() -- a 32-byte local filled by derive(), read by use(), then
# wiped as its last use -- and the control wipe_kept(), whose fill use() reads
# afterwards, so no build may remove it. io.c and main.c are compiled once,
# stock, and linked into every executable: derive() and use() stay opaque.
V3D="$LAB/v3"
VSRC="$V3D/src"
V3HDR='void derive(unsigned char *k);
void use(const unsigned char *k, unsigned long n);'

cat > "$VSRC/memset.c" <<V3_EOF
#include <string.h>
$V3HDR
void handle(void) {
  unsigned char key[32];
  derive(key);
  use(key, sizeof key);
  memset(key, 0, sizeof key);
}
void wipe_kept(void) {
  unsigned char buf[32];
  derive(buf);
  memset(buf, 0, sizeof buf);
  use(buf, sizeof buf);
}
V3_EOF

cat > "$VSRC/bzero.c" <<V3_EOF
#include <strings.h>
$V3HDR
void handle(void) {
  unsigned char key[32];
  derive(key);
  use(key, sizeof key);
  bzero(key, sizeof key);
}
void wipe_kept(void) {
  unsigned char buf[32];
  derive(buf);
  bzero(buf, sizeof buf);
  use(buf, sizeof buf);
}
V3_EOF

# The object size through a local pointer is not folded by the front end, so
# the call reaches pipeline start as __memset_chk (measured, clang 18.1.3).
cat > "$VSRC/chk.c" <<V3_EOF
$V3HDR
void handle(void) {
  unsigned char key[32];
  unsigned char *p = key;
  derive(key);
  use(key, sizeof key);
  __builtin___memset_chk(p, 0, sizeof key, __builtin_object_size(p, 0));
}
void wipe_kept(void) {
  unsigned char buf[32];
  unsigned char *q = buf;
  derive(buf);
  __builtin___memset_chk(q, 0, sizeof buf, __builtin_object_size(q, 0));
  use(buf, sizeof buf);
}
V3_EOF

cat > "$VSRC/zcopy.c" <<V3_EOF
#include <string.h>
static const unsigned char vg_zeros[64];
$V3HDR
void handle(void) {
  unsigned char key[32];
  derive(key);
  use(key, sizeof key);
  memcpy(key, vg_zeros, sizeof key);
}
void wipe_kept(void) {
  unsigned char buf[32];
  derive(buf);
  memcpy(buf, vg_zeros, sizeof buf);
  use(buf, sizeof buf);
}
V3_EOF

# The wipe written as a loop of zero stores, the buffer's last use: no memset
# and no call at pipeline start, so nothing but WPIN_BUFFER_BARRIER reaches it.
# The control zeroes its buffer the same way and then reads it.
cat > "$VSRC/loop.c" <<V3_EOF
$V3HDR
void handle(void) {
  unsigned char key[32];
  derive(key);
  use(key, sizeof key);
  for (unsigned i = 0; i < sizeof key; i++) key[i] = 0;
}
void wipe_kept(void) {
  unsigned char buf[32];
  derive(buf);
  for (unsigned i = 0; i < sizeof buf; i++) buf[i] = 0;
  use(buf, sizeof buf);
}
V3_EOF

# The loop wipe written through an advancing pointer, `*p++ = 0`: at pipeline
# start the pointer lives in a stack slot that each iteration reloads, advances
# and stores back. The control does the same and then reads its buffer.
cat > "$VSRC/ptr.c" <<V3_EOF
$V3HDR
void handle(void) {
  unsigned char key[32];
  derive(key);
  use(key, sizeof key);
  unsigned char *p = key;
  unsigned long n = sizeof key;
  while (n--) *p++ = 0;
}
void wipe_kept(void) {
  unsigned char buf[32];
  derive(buf);
  unsigned char *q = buf;
  unsigned long n = sizeof buf;
  while (n--) *q++ = 0;
  use(buf, sizeof buf);
}
V3_EOF

# An initialiser and no wipe: the buffer's one zero fill is followed by a use.
cat > "$VSRC/init.c" <<V3_EOF
$V3HDR
void handle(void) {
  unsigned char key[32] = {0};
  derive(key);
  use(key, sizeof key);
}
V3_EOF

# The same with the initialiser written as a loop of zero stores: no memset,
# so nothing for the pin either.
cat > "$VSRC/initloop.c" <<V3_EOF
$V3HDR
void handle(void) {
  unsigned char key[32];
  for (unsigned i = 0; i < sizeof key; i++) key[i] = 0;
  derive(key);
  use(key, sizeof key);
}
V3_EOF

# A buffer declared in a loop body and wiped at the end of every iteration:
# the next iteration's derive() and use() are uses of another lifetime of the
# same alloca, not of the one the wipe ends.
cat > "$VSRC/inloop.c" <<V3_EOF
$V3HDR
void handle(int m) {
  for (int j = 0; j < m; j++) {
    unsigned char key[32];
    derive(key);
    use(key, sizeof key);
    for (unsigned i = 0; i < sizeof key; i++) key[i] = 0;
  }
}
V3_EOF

# A variable-length array inside a branch, wiped by a loop: no lifetime
# markers at any level, and an alloca that dominates none of the returns.
cat > "$VSRC/vla.c" <<'V3_EOF'
void fillv(unsigned char *k, unsigned long n);
void usev(const unsigned char *k, unsigned long n);
void handle(unsigned long n, int c) {
  if (c) {
    unsigned char v[n];
    fillv(v, n);
    usev(v, n);
    for (unsigned long i = 0; i < n; i++) v[i] = 0;
  }
}
V3_EOF

# A loop wipe followed by a musttail call. At -O0 there are no lifetime
# markers, so the barrier's place is the return, and nothing may stand between
# a musttail call and its ret.
cat > "$VSRC/musttail.c" <<V3_EOF
$V3HDR
int next(int x);
int handle(int x) {
  unsigned char key[32];
  derive(key);
  use(key, sizeof key);
  for (unsigned i = 0; i < sizeof key; i++) key[i] = 0;
  __attribute__((musttail)) return next(x);
}
V3_EOF

# Two exits from the buffer's lifetime: a return on one path, where clang ends
# the lifetime (-O1 and above), and a musttail call on the other, where clang
# puts the lifetime end after the call and its ret, in a block no path reaches.
# Both are places: the musttail call, and the lifetime end. The call to note()
# keeps the two paths from starting with the same code, which the optimiser
# would hoist into one block, the two barriers with it.
cat > "$VSRC/mtexit.c" <<V3_EOF
$V3HDR
void note(int c);
int next(int x, int c);
int handle(int x, int c) {
  unsigned char key[32];
  derive(key);
  use(key, sizeof key);
  if (c) {
    for (unsigned i = 0; i < sizeof key; i++) key[i] = 0;
    note(c);
    return 0;
  }
  for (unsigned i = 0; i < sizeof key; i++) key[i] = 0;
  __attribute__((musttail)) return next(x, c);
}
V3_EOF

# A wipe only on the path that ends in exit(): that path leaves the buffer's
# lifetime at no ret and no lifetime end, so it cannot be covered, and the
# buffer gets no barrier at all -- not one on the other path's lifetime end,
# which would protect no wipe and let the record say "repaired".
cat > "$VSRC/exit.c" <<V3_EOF
$V3HDR
void exit(int);
int handle(int bad, int s) {
  unsigned char key[32];
  derive(key);
  use(key, sizeof key);
  if (bad) {
    for (unsigned i = 0; i < sizeof key; i++) key[i] = 0;
    exit(s);
  }
  return 0;
}
V3_EOF

# A wipe loop that walks a pointer up to the buffer's end. The comparison of
# the address reads no byte of the buffer: a wipe, not an initialiser.
cat > "$VSRC/ptrcmp.c" <<V3_EOF
$V3HDR
void handle(void) {
  unsigned char key[32];
  derive(key);
  use(key, sizeof key);
  for (unsigned char *p = key; p < key + sizeof key; p++) *p = 0;
}
V3_EOF

# A variable-length array in a block, wiped by a loop, then a musttail call:
# the return is the place at every level.
cat > "$VSRC/vlamt.c" <<'V3_EOF'
void fillv(unsigned char *k, unsigned long n);
void usev(const unsigned char *k, unsigned long n);
int next(int x, unsigned long m);
int handle(int x, unsigned long m) {
  {
    unsigned char v[m];
    fillv(v, m);
    usev(v, m);
    for (unsigned long i = 0; i < m; i++) v[i] = 0;
  }
  __attribute__((musttail)) return next(x, m);
}
V3_EOF

# The wipe of memset.c with its fill spelled 256: memset converts the int to
# unsigned char, so this writes zeros. Under -D_FORTIFY_SOURCE the call reaches
# pipeline start with the int as written.
cat > "$VSRC/wide.c" <<V3_EOF
#include <string.h>
$V3HDR
void handle(void) {
  unsigned char key[32];
  derive(key);
  use(key, sizeof key);
  memset(key, 256, sizeof key);
}
void wipe_kept(void) {
  unsigned char buf[32];
  derive(buf);
  memset(buf, 256, sizeof buf);
  use(buf, sizeof buf);
}
V3_EOF

# The wipe of memset.c with its fill in a local: at pipeline start the fill is a
# load, not a constant; SROA makes it 0, and the wipe is then a dead store like
# any other.
cat > "$VSRC/varfill.c" <<V3_EOF
#include <string.h>
$V3HDR
void handle(void) {
  unsigned char key[32];
  int c = 0;
  derive(key);
  use(key, sizeof key);
  memset(key, c, sizeof key);
}
void wipe_kept(void) {
  unsigned char buf[32];
  int c = 0;
  derive(buf);
  memset(buf, c, sizeof buf);
  use(buf, sizeof buf);
}
V3_EOF

# The same wipe through a helper that takes the fill as a parameter, called with
# 0: the shape of a library's block initialiser. Compiled in module scope, where
# the helper and the header's memset wrapper are in scope as well.
cat > "$VSRC/helper.c" <<V3_EOF
#include <string.h>
$V3HDR
static void mem_fill(void *p, int c, size_t n) { memset(p, c, n); }
void handle(void) {
  unsigned char key[32];
  derive(key);
  use(key, sizeof key);
  mem_fill(key, 0, sizeof key);
}
V3_EOF

# Two fills that are not zero, each read afterwards: no wipe anywhere.
cat > "$VSRC/nonzero.c" <<V3_EOF
#include <string.h>
$V3HDR
void handle(void) {
  unsigned char pad[32];
  memset(pad, 0x36, sizeof pad);
  use(pad, sizeof pad);
  memset(pad, -1, sizeof pad);
  use(pad, sizeof pad);
}
V3_EOF

# A memset that is a musttail call: nothing may stand between it and its ret.
cat > "$VSRC/mtset.c" <<'V3_EOF'
#include <string.h>
#ifndef FILL
#define FILL c
#endif
void *handle(void *p, int c, size_t n) {
  __attribute__((musttail)) return memset(p, FILL, n);
}
V3_EOF

# The same for a copy from an all-zero constant.
cat > "$VSRC/mtcopy.c" <<'V3_EOF'
#include <string.h>
#ifndef COPY
#define COPY memcpy
#endif
static const unsigned char vg_zeros[64];
void *handle(void *p, const void *q, size_t n) {
  __attribute__((musttail)) return COPY(p, vg_zeros, n & 63);
}
V3_EOF

# A unit that defines memset itself, as a recursion, through itself and through
# handle. Each of the three calls is a tail call that stock turns into a jump; as
# a real call it would need a frame for every byte.
cat > "$VSRC/recurse.c" <<'V3_EOF'
#include <stddef.h>
void *handle(void *p, int c, size_t n);
void *memset(void *p, int c, size_t n) {
  if (n == 0) return p;
  *(unsigned char *)p = (unsigned char)c;
  if (n & 1) return memset((unsigned char *)p + 1, c, n - 1);
  return handle((unsigned char *)p + 1, c, n - 1);
}
void *handle(void *p, int c, size_t n) {
  if (c) return memset(p, c, n);
  return memset(p, 0, n);
}
V3_EOF

# The same unit with memset written as a loop, which comes back to no caller.
cat > "$VSRC/own.c" <<V3_EOF
#include <stddef.h>
$V3HDR
void *memset(void *p, int c, size_t n) {
  for (size_t i = 0; i < n; i++) ((unsigned char *)p)[i] = (unsigned char)c;
  return p;
}
void handle(int c) {
  unsigned char key[32];
  derive(key);
  use(key, sizeof key);
  memset(key, c, sizeof key);
}
V3_EOF

# A memset over a part of an object: the pad is cleared, the secret beside it is
# only ever in registers in the stock build.
cat > "$VSRC/part.c" <<'V3_EOF'
#include <string.h>
typedef struct { unsigned long secret[4]; unsigned char pad[32]; } state;
unsigned long handle(const unsigned long *k, int c) {
  state s;
  for (int i = 0; i < 4; i++) s.secret[i] = k[i] * 0x9e3779b97f4a7c15ul;
  memset(s.pad, c, sizeof s.pad);
  return (s.secret[0] ^ s.secret[1]) + (s.secret[2] ^ s.secret[3]) + s.pad[3];
}
V3_EOF

# The arguments of a wipe transposed: a length of 0, so it writes nothing. The
# fill is 256, a zero fill.
cat > "$VSRC/transposed.c" <<V3_EOF
#include <string.h>
$V3HDR
void handle(void) {
  unsigned char key[256];
  derive(key);
  use(key, sizeof key);
  memset(key, sizeof key, 0);
}
V3_EOF

# For the compiler wrapper. The builtin, which has no header wrapper, with its
# fill in a parameter; a function an asm label names like a memset wrapper, with
# a buffer of its own; and a memset in a cleanup scope, which clang emits as an
# invoke (no C++ header, so none is needed).
cat > "$VSRC/builtin.c" <<V3_EOF
#include <string.h>
$V3HDR
static void wipe(void *p, int c, size_t n) { __builtin_memset(p, c, n); }
void handle(void) {
  unsigned char key[32];
  derive(key);
  use(key, sizeof key);
  wipe(key, 0, sizeof key);
}
V3_EOF
cat > "$VSRC/label.c" <<V3_EOF
#include <string.h>
$V3HDR
void handle(int c) __asm__("memset.handle");
void handle(int c) {
  unsigned char key[32];
  derive(key);
  use(key, sizeof key);
  __builtin_memset(key, c, sizeof key);
}
V3_EOF
cat > "$VSRC/invoke.cpp" <<'V3_EOF'
#include <stddef.h>
extern "C" {
void derive(unsigned char *);
void use(unsigned char *, unsigned long);
void *memset(void *, int, size_t);
void *__memset_chk(void *, int, size_t, size_t);
}
struct guard { ~guard(); };
#ifdef CHK
#define SET(p, c, n) __memset_chk(p, c, n, n)
#else
#define SET(p, c, n) memset(p, c, n)
#endif
void handle(int c) {
  guard g;
  unsigned char key[32];
  derive(key);
  use(key, sizeof key);
  SET(key, FILL, sizeof key);
}
V3_EOF

# Fills no source spells: undef in a call and poison in the intrinsic, which a
# barrier could not keep, and a volatile memset, which needs none.
cat > "$VSRC/undef.ll" <<'V3_EOF'
define void @handle(ptr %p, ptr %q, i8 %c) {
  %r = call ptr @memset(ptr %p, i32 undef, i64 32)
  call void @llvm.memset.p0.i64(ptr %p, i8 poison, i64 32, i1 false)
  call void @llvm.memset.p0.i64(ptr %q, i8 %c, i64 32, i1 true)
  ret void
}
declare ptr @memset(ptr, i32, i64)
declare void @llvm.memset.p0.i64(ptr, i8, i64, i1)
V3_EOF

# A copy from an all-zero constant written with __builtin_memcpy_inline, built
# -ffreestanding: llvm.memcpy.inline, which promises no library call.
cat > "$VSRC/zinline.c" <<V3_EOF
static const unsigned char vg_zeros[64];
$V3HDR
void handle(void) {
  unsigned char key[32];
  derive(key);
  use(key, sizeof key);
  __builtin_memcpy_inline(key, vg_zeros, sizeof key);
}
V3_EOF

# The wipe of zcopy.c in the other forms of a copy: another function (-DCOPY),
# bcopy, whose destination comes second, a checking builtin (through a pointer,
# so that the front end cannot fold it), and the constant behind a variable.
cat > "$VSRC/zforms.c" <<V3_EOF
#define _GNU_SOURCE
#include <string.h>
#include <strings.h>
static const unsigned char vg_zeros[64];
/* Neither keeps the address (clang reads the attribute on the first declaration
 * only). Were it kept, the memory clobber of a barrier on the wrong pointer would
 * keep the wipe as well. */
void derive(__attribute__((noescape)) unsigned char *k);
void use(__attribute__((noescape)) const unsigned char *k, unsigned long n);
#if defined CHK
#define WIPE(k) do { unsigned char *p = k; CHK(p, vg_zeros, sizeof k, __builtin_object_size(p, 0)); } while (0)
#elif defined VARIABLE
#define WIPE(k) do { const unsigned char *z = vg_zeros; memcpy(k, z, sizeof k); } while (0)
#elif defined BCOPY
#define WIPE(k) bcopy(vg_zeros, k, sizeof k)
#else
#define WIPE(k) COPY(k, vg_zeros, sizeof k)
#endif
void handle(void) {
  unsigned char key[32];
  derive(key);
  use(key, sizeof key);
  WIPE(key);
}
void wipe_kept(void) {
  unsigned char buf[32];
  derive(buf);
  WIPE(buf);
  use(buf, sizeof buf);
}
V3_EOF

# The wipe written as an assignment of zeros: a temporary is filled and copied to
# the key. 16 bytes, which clang fills with stores, so there is no memset at all.
# -DUNION: of a union only the first member is written; -DINIT: the assignment
# comes first, so it wipes nothing, and a second object has nothing else done to it;
# -DINTEGER: the address is kept as a number, and used after the assignment, and an
# object is set to zeros twice; -DLOOP: a wipe in a loop's body, whose next turn has
# another key, and an object that a turn sets and does not use; -DVOLATILE: an
# assignment to a volatile object, which stock keeps.
cat > "$VSRC/lit.c" <<'V3_EOF'
#ifdef UNION
typedef union { unsigned char first; unsigned long whole[2]; } T;
#define ZERO (T){0}
#else
typedef struct { unsigned char b[16]; } T;
#define ZERO (T){{0}}
#endif
void derive(T *k);
void use(const T *k, unsigned long n);
void handle(void) {
  T key;
#ifdef INIT
  T spare;
  key = ZERO;
  spare = ZERO;
  derive(&key);
  use(&key, sizeof key);
#elif defined INTEGER
  T spare;
  unsigned long at = (unsigned long)&key;
  spare = ZERO;
  spare = ZERO;
  derive(&key);
  key = ZERO;
  use((const T *)at, sizeof key);
#elif defined LOOP
  for (int i = 0; i < 3; i++) {
    T turn, next;
    derive(&turn);
    use(&turn, sizeof turn);
    turn = ZERO;
    if (i) {
      next = ZERO;
      continue;
    }
    derive(&next);
    use(&next, sizeof next);
  }
  (void)key;
#elif defined VOLATILE
  static const T zeros;
  derive(&key);
  use(&key, sizeof key);
  *(volatile T *)&key = zeros;
#else
  derive(&key);
  use(&key, sizeof key);
  key = ZERO;
#endif
}
V3_EOF
cat > "$VSRC/lithelper.c" <<'V3_EOF'
typedef struct { unsigned char b[16]; } T;
void derive(T *k);
void use(const T *k, unsigned long n);
static inline void wipe(T *p) { *p = (T){{0}}; }
void handle(void) {
  T key;
  derive(&key);
  use(&key, sizeof key);
  wipe(&key);
}
V3_EOF
cat > "$VSRC/lit.cpp" <<'V3_EOF'
struct T { unsigned char b[32]; };
extern "C" void derive(T *k);
extern "C" void use(const T *k, unsigned long n);
extern "C" void handle(void) {
  T key;
  derive(&key);
  use(&key, sizeof key);
  key = T();
}
V3_EOF

# The addresses of two keys are kept in a struct, one at its start and one not,
# and used through it after the assignments: neither is its key's last word.
cat > "$VSRC/kept.c" <<'V3_EOF'
typedef struct { unsigned char b[16]; } T;
struct request { T *first; T *second; };
void derive(T *k);
void submit(struct request *r);
void handle(void) {
  T first, second;
  struct request r;
  derive(&first);
  derive(&second);
  r.first = &first;
  r.second = &second;
  first = (T){{0}};
  second = (T){{0}};
  submit(&r);
}
V3_EOF

# One zero source for two objects: `copy = key = zeros`, and a memset of the key
# with a copy of the key over the other.
cat > "$VSRC/chain.c" <<'V3_EOF'
#include <string.h>
typedef struct { unsigned char b[32]; } T;
static const T zeros;
void derive(T *k);
void use(const T *k, unsigned long n);
void handle(void) {
  T key, copy;
  derive(&key);
  derive(&copy);
  use(&key, sizeof key);
  use(&copy, sizeof copy);
#ifdef MEMSET
  memset(&key, 0, sizeof key);
  memcpy(&copy, &key, sizeof copy);
#else
  copy = key = zeros;
#endif
}
V3_EOF

# The zeros in a local array, far from the copy. -DFILL: put there by a call, and
# the copy is not one (-DTWICE: nor is a second one). -DCOPIED: put there by a copy
# from a constant.
cat > "$VSRC/zlocal.c" <<V3_EOF
#include <string.h>
$V3HDR
void handle(int again) {
#ifdef FILL
  unsigned char zero[32];
  memset(zero, 0, sizeof zero);
#elif defined COPIED
  static const unsigned char vg_zeros[32];
  unsigned char zero[32];
  memcpy(zero, vg_zeros, sizeof zero);
#else
  const unsigned char zero[32] = {0};
#endif
  unsigned char key[32];
  derive(key);
  if (again) derive(key);
  use(key, sizeof key);
#ifdef FILL
  __builtin_memcpy(key, zero, sizeof key);
#ifdef TWICE
  unsigned char more[32];
  derive(more);
  use(more, sizeof more);
  __builtin_memcpy(more, zero, sizeof more);
#endif
#else
  memcpy(key, zero, sizeof key);
#endif
}
V3_EOF

# Copies that write nothing: the assignment of an empty struct, and a length of 0
# in every name a copy goes by.
cat > "$VSRC/len0.c" <<V3_EOF
#define _GNU_SOURCE
#include <string.h>
#include <strings.h>
struct lock { };
struct shared { struct lock l; int v; };
static const struct lock unlocked;
static const unsigned char vg_zeros[64];
void use(void *p, unsigned long n);
void handle(void) {
  struct shared s;
  unsigned char buf[32];
  s.l = unlocked;
  s.v = 3;
  use(&s, sizeof s);
  use(buf, sizeof buf);
  memcpy(buf, vg_zeros, 0);
  memmove(buf, vg_zeros, 0);
  mempcpy(buf, vg_zeros, 0);
  bcopy(vg_zeros, buf, 0);
}
V3_EOF

# Copies whose source is not zeros where it is read, each one step away from one
# that is: a local with one field that is not, a local a call may have written, a
# key that got a byte after its zeros, a copy of more than was filled, a copy
# directly after another object was filled, a local nothing ever wrote, a length
# that is the filled one's variable and was changed since. Only `key = zeros` is a
# copy of zeros.
cat > "$VSRC/notzero.c" <<'V3_EOF'
#include <string.h>
typedef struct { unsigned long w[2]; } T;
static const T zeros;
void derive(T *k);
void handle(T *out, unsigned long c) {
  T part, given, key, half, none;
  part.w[0] = 0;
  part.w[1] = c;
  out[0] = part;
  given.w[0] = 0;
  given.w[1] = 0;
  derive(&given);
  out[1] = given;
  derive(&key);
  key = zeros;
  key.w[1] = c;
  out[2] = key;
  derive(&half);
  memset(&half, 0, 8);
  out[3] = half;
  memset(&key, 0, sizeof key);
  out[4] = given;
  out[5] = none;
  memset(&half, 0, c++);
  memcpy(&out[6], &half, c);
}
V3_EOF

# More copies that are not of zeros, each one step away from one that is: a swap
# through a local, a local filled with ones, zeros written to two locals and another
# value to the one a pointer picks, a copy that begins before or ends after what was
# filled, and a pointer set to another object since the fill.
cat > "$VSRC/notzero2.c" <<'V3_EOF'
#include <string.h>
typedef struct { unsigned long w[2]; } T;
void derive(void *k);
void handle(T *a, T *b, int c, unsigned char *out) {
  T old, ones, one, two;
  unsigned char buf[48], other[16], *p = buf, *q = buf;
  unsigned long n = c;
  old = *a;
  *a = *b;
  *b = old;
  memset(&ones, 0xff, sizeof ones);
  a[1] = ones;
  one.w[0] = one.w[1] = 0;
  two.w[0] = two.w[1] = 0;
  (c ? &one : &two)->w[1] = 7;
  a[2] = one;
  derive(buf);
  derive(other);
  memset(buf + 16, 0, 16);
  memcpy(out, buf + 8, 16);
  memset(buf + 16, 0, 16);
  memcpy(out + 16, buf + 24, 16);
  memset(p, 0, 16);
  p = other;
  memcpy(out + 32, p, 16);
  memset(buf, 0, n);
  memcpy(out + 48, buf + 8, n);
  memset(q, (derive(&q), 0), 16);
  memcpy(out + 64, q, 16);
}
V3_EOF

# -DCOPY: a wipe, then a copy onto the first bytes of the same buffer. Without it, two
# a pin has nothing to add to: the same copy before the wipe, and a buffer that is
# volatile in the source, whose zeros clang already writes with a volatile memset.
cat > "$VSRC/keep.c" <<V3_EOF
#include <string.h>
$V3HDR
int handle(const char *q) {
  unsigned char key[64];
#ifdef COPY
  use(key, sizeof key);
  memset(key, 0, sizeof key);
  memcpy(key, q, 24);
  return key[3] * key[5];
#else
  volatile unsigned char own[64] = {0};
  memcpy((void *)own, q, 24);
  use((const void *)own, sizeof own);
  memcpy(key, q, 24);
  use(key, sizeof key);
  memset(key, 0, sizeof key);
  return 0;
#endif
}
V3_EOF

# A unit with a memmove of its own that calls handle, where zeros just written are
# moved: with a barrier after that move, handle would come back to itself through a
# call and not a jump.
cat > "$VSRC/ownmove.c" <<'V3_EOF'
#include <stddef.h>
void *handle(unsigned char *p, size_t n);
void *memmove(void *d, const void *s, size_t n) {
  if (d == s) return handle(d, n);
  for (size_t i = 0; i < n; i++) ((unsigned char *)d)[i] = ((const unsigned char *)s)[i];
  return d;
}
void *handle(unsigned char *p, size_t n) {
  __builtin_memset(p, 0, 16);
  return __builtin_memmove(p + 16, p, 16);
}
V3_EOF

# A unit's own memset that passes its parameters on to the checked one, as the C
# library header's wrapper does, but is a definition other units may call.
cat > "$VSRC/ownchk.c" <<'V3_EOF'
#include <stddef.h>
void *__memset_chk(void *, int, size_t, size_t);
void *memset(void *p, int c, size_t n) { return __memset_chk(p, c, n, n); }
V3_EOF

# Wipe helpers that keep what they write by themselves, with the barrier this plugin
# would add; -DOTHER adds one whose barrier takes another address.
cat > "$VSRC/cleanse.c" <<'V3_EOF'
#include <string.h>
#include <strings.h>
void cleanse(void *p, size_t n) {
  memset(p, 0, n);
  __asm__ volatile("" : : "r"(p) : "memory");
}
void clear(void *p, size_t n) {
  bzero(p, n);
  __asm__ volatile("" : : "r"(p) : "memory");
}
#ifdef OTHER
void other(void *p, void *q, size_t n) {
  memset(p, 0, n);
  __asm__ volatile("" : : "r"(q) : "memory");
}
#endif
V3_EOF

# Functions of the program that share only their names with the library's.
cat > "$VSRC/names.c" <<'V3_EOF'
struct wide { long x[4]; };
static const char zero[8];
__attribute__((noinline)) double mempcpy(double a, const char *b, int n) { return a + b[0] + n; }
__attribute__((noinline)) int bcopy(const char *a, int k, int n) { return a[0] + k * n; }
__attribute__((noinline)) long memmove(struct wide a, const char *b, int n) { return a.x[1] + b[0] + n; }
__attribute__((noinline)) double memset(double a, int b, int n) { return a + b + n; }
__attribute__((noinline)) int bzero(int a, int b) { return a - b; }
double handle(struct wide w) {
  return mempcpy(2.5, zero, 4) + bcopy(zero, 3, 5) + memmove(w, zero, 4) + memset(1.5, 0, 4) + bzero(7, 2);
}
V3_EOF

# The unit of a v3run cell defines f, or a main of its own. use() fills the object
# it is given and notes where it was; after f has returned, main counts how many of
# those bytes are still on the dead stack.
cat > "$VSRC/runmain.c" <<'V3_EOF'
int printf(const char *, ...);
static volatile unsigned char *at[8];
static unsigned long size[8];
static int n;
static unsigned char seen[4096];
void use(void *p, unsigned long len) {
  for (unsigned long i = 0; i < len; i++) ((volatile unsigned char *)p)[i] = 0xA5;
  at[n] = p;
  size[n++] = len;
}
int same(const void *a, const void *b, unsigned long len) {
  int r = 0;
  for (unsigned long i = 0; i < len; i++) r |= ((const unsigned char *)a)[i] ^ ((const unsigned char *)b)[i];
  return r == 0;
}
int f(const char *q);
int main(void) {
  unsigned long total = 0, left = 0;
  f("012345678901234567890123456789012345678901234567890123456789012");
  for (int i = 0; i < n; i++)
    for (unsigned long j = 0; j < size[i]; j++) seen[total++] = at[i][j];
  for (unsigned long i = 0; i < total; i++) left += seen[i] == 0xA5;
  printf("%lu/%lu", left, total);
  return 0;
}
V3_EOF
cat > "$VSRC/left.c" <<'V3_EOF'
#include <string.h>
typedef struct { unsigned char b[32]; } T;
struct pair { T a, b; int n; };
struct conn { unsigned char key[32], iv[16]; int fd; };
static const T zeros, more_zeros;
void use(void *p, unsigned long n);
int same(const void *a, const void *b, unsigned long n);
static void wipe(void *p, unsigned long n) { memset(p, 0, n); }
static inline void wipe_two(T *p, T *q) { *p = (T){{0}}; *q = *p; }
static T none(void) { return (T){{0}}; }
static void renew(T *k) { *k = none(); }
static const T *zero(void) { return &zeros; }
static inline void set(T *k, const T *z) { *k = *z; }
#define CALLED __attribute__((noinline))   /* a helper that stays a call, as a large one does */
#if defined CLEAR
CALLED void clear(T *k) { memset(k, 0, sizeof *k); }
#elif defined CLEAR_STATIC
CALLED static void clear(T *k) { memset(k, 0, sizeof *k); }
#elif defined CLEAR_COPY
CALLED void clear(T *k) { *k = zeros; }
#elif defined CLEAR_VOLATILE
CALLED void clear(T *k) { *(volatile T *)k = zeros; }
#endif
int f(const char *q) {
#if defined KEEP          /* a wipe, then the first part of the buffer used again */
  unsigned char k[64];
  use(k, sizeof k);
  memset(k, 0, sizeof k);
  memcpy(k, q, 24);
  return k[3] * k[5];
#elif defined KEEP_HELPER /* the same through a helper, inlined after pipeline start */
  unsigned char k[64];
  use(k, sizeof k);
  wipe(k, sizeof k);
  memcpy(k, q, 24);
  return k[3] * k[5];
#elif defined KEEP_COPY   /* the wipe a copy of zeros, which becomes a memset */
  static const unsigned char z[64];
  unsigned char k[64];
  use(k, sizeof k);
  memcpy(k, z, sizeof k);
  memcpy(k, q, 24);
  return k[3] * k[5];
#elif defined KEEP_LOOP   /* the second write a loop, which clang makes a memcpy */
  unsigned char k[64];
  use(k, sizeof k);
  memset(k, 0, sizeof k);
  for (int i = 0; i < 24; i++) k[i] = q[i];
  return k[3] * k[5];
#elif defined CLEAR || defined CLEAR_STATIC || defined CLEAR_COPY || defined CLEAR_VOLATILE
  T k;                    /* the wipe in a function that is called */
  use(&k, 32);
  clear(&k);
#elif defined MEMBER      /* a member wiped, and copied over another */
  struct pair d;
  use(&d.a, 32);
  use(&d.b, 32);
  d.b = zeros;
  d.a = d.b;
#elif defined PREFIX      /* a member wiped, and part of it copied over a shorter one */
  struct conn x;
  use(x.key, 32);
  use(x.iv, 16);
  memset(x.key, 0, sizeof x.key);
  memcpy(x.iv, x.key + 8, sizeof x.iv);
#elif defined FAN         /* one wiped object copied over two */
  T a, b, c;
  use(&a, 32);
  use(&b, 32);
  use(&c, 32);
  a = (T){{0}};
  b = a;
  c = a;
#elif defined TWO         /* through two pointers of a helper */
  T a, b;
  use(&a, 32);
  use(&b, 32);
  wipe_two(&a, &b);
#elif defined ROWS        /* a row copied over the next, the row's number a variable */
  unsigned char r[4][16];
  use(r, sizeof r);
  memset(r[0], 0, 16);
  for (int i = 1; i < 4; i++) memcpy(r[i], r[i - 1], 16);
#else
  T k;
  use(&k, sizeof k);
#if defined RETURNED      /* zeros a function returned */
  renew(&k);
#elif defined ACCESSOR    /* the address of the constant from a function */
  k = *zero();
#elif defined CHOICE      /* one of two constants */
  memcpy(&k, q[0] == '0' ? &zeros : &more_zeros, sizeof k);
#elif defined POINTER     /* through a second pointer */
  const T *z = &zeros, *y = z;
  k = *y;
#elif defined FIELD       /* the address in a field */
  struct { const T *z; } r = {&zeros};
  k = *r.z;
#elif defined PARAMETER   /* the address in a parameter */
  set(&k, &zeros);
#elif defined PASSED      /* a zero local that is also given to a function */
  T clear = {{0}};
  if (same(&k, &clear, 32)) return 1;
  k = clear;
#endif
#endif
  return 0;
}
V3_EOF
cat > "$VSRC/partly.c" <<'V3_EOF'
struct conn { unsigned char key[32]; int version; };
void use(void *p, unsigned long n);
static inline void reset(struct conn *c) { *c = (struct conn){.version = 1}; }
int f(const char *q) {
  struct conn c;
  use(c.key, sizeof c.key);
  reset(&c);
  return 0;
}
V3_EOF
cat > "$VSRC/left.cpp" <<'V3_EOF'
extern "C" void use(void *p, unsigned long n);
struct words { unsigned long a, b, c, d; words() : a(0), b(0), c(0), d(0) {} };
extern "C" int f(const char *q) {
#ifdef RANGE_FOR
  unsigned char k[32];
  use(k, sizeof k);
  for (unsigned char &b : k) b = 0;
#else
  words k;
  use(&k, sizeof k);
  k = words();
#endif
  return 0;
}
V3_EOF

# Programs with nothing to repair, or that a repair must not break. OWN_ZERO: a
# unit's own bzero, which its own memset calls, writes zeros block by block from a
# local. OWN_WIPE: it wipes that local; stock deletes the wipe. FIRST: two locals of
# a function that calls itself three million times get their first value in one
# statement. LAST: the same with a wipe at the end. KEPT: a called function keeps
# the address of an object that is set afterwards. ERROR: an object is set on a path
# that has not used it. SOURCE: a memset the source follows with a barrier, on its
# own buffer or (-DOTHER) on another variable.
cat > "$VSRC/prog.c" <<'V3_EOF'
int printf(const char *, ...);
#if defined OWN_ZERO || defined OWN_WIPE
typedef unsigned long size_t;
struct block { unsigned long w[64]; };
void *memset(void *d, int c, size_t n);
void bzero(void *d, size_t n) {
  struct block z;
  unsigned char *p = d;
#ifdef OWN_WIPE
  for (int i = 0; i < 64; i++) z.w[i] = *(volatile unsigned char *)d & 0;
  for (; n >= sizeof z; p += sizeof z, n -= sizeof z)
    for (int i = 0; i < 64; i++) ((unsigned long *)p)[i] = z.w[i];
  __builtin_memset(&z, 0, sizeof z);
#else
  for (int i = 0; i < 64; i++) z.w[i] = 0;
  for (; n >= sizeof z; p += sizeof z, n -= sizeof z) *(struct block *)p = z;
#endif
  while (n--) *p++ = 0;
}
void *memset(void *d, int c, size_t n) {
  if ((unsigned char)c == 0) {
    bzero(d, n);
    return d;
  }
  for (size_t i = 0; i < n; i++) ((unsigned char *)d)[i] = (unsigned char)c;
  return d;
}
static unsigned char b[4096];
int main(void) {
  int s = 0;
  for (int i = 0; i < 4096; i++) b[i] = 1;
  bzero(b, sizeof b);
  for (int i = 0; i < 4096; i++) s += b[i];
  printf("%d", s);
  return 0;
}
#elif defined FIRST || defined LAST
struct T { unsigned w[8]; };
static __attribute__((noinline)) unsigned walk(unsigned n, unsigned acc) {
  struct T k, m;
#ifdef FIRST
  m = k = (struct T){{0}};
#endif
  for (int i = 0; i < 8; i++) k.w[i] = m.w[7 - i] = acc * 31u + i * n + 7;
  unsigned h = k.w[n & 7] + m.w[(n >> 3) & 7];
#ifdef LAST
  m = k = (struct T){{0}};
#endif
  return n ? walk(n - 1, h) : h;
}
int main(void) {
  printf("%u", walk(3000000, 1));
  return 0;
}
#elif defined KEPT
struct S { long a, b; };
static struct S *saved;
__attribute__((noinline)) void add(struct S *p) { saved = p; }
__attribute__((noinline)) void show(void) { printf("%ld", saved->a); }
__attribute__((noinline)) void f(void) {
  struct S s;
  add(&s);
  s = (struct S){0};
  show();
}
int main(void) {
  f();
  return 0;
}
#elif defined ERROR
struct S { long a, b; };
__attribute__((noinline)) int load(struct S *s, int n) { s->a = n; s->b = 2; return n; }
__attribute__((noinline)) long f(int n) {
  struct S s;
  if (n < 0) {
    s = (struct S){0};
    return -1;
  }
  load(&s, n);
  return s.a + s.b;
}
int main(void) {
  printf("%ld %ld", f(-1), f(3));
  return 0;
}
#elif defined SOURCE
__attribute__((noinline)) void *set(void *p, int c, unsigned long n) {
  int other = c;
  __builtin_memset(p, c, n);
#ifdef OTHER
  __asm__ volatile("" : : "r"(&other) : "memory");
#else
  __asm__ volatile("" : : "r"(p) : "memory");
#endif
  return p;
}
int main(void) {
  char b[8] = "abcdefg";
  set(b, 'x', 7);
  printf("%s", b);
  return 0;
}
#endif
V3_EOF

cat > "$VSRC/main.c" <<'V3_EOF'
void handle(void);
void wipe_kept(void);
int main(void) {
  handle();
  wipe_kept();
  return 0;
}
V3_EOF

cat > "$VSRC/io.c" <<'V3_EOF'
volatile unsigned char sink;
void derive(unsigned char *k) {
  for (unsigned i = 0; i < 32; i++) k[i] = (unsigned char)(i * 7u + 1u);
}
void use(const unsigned char *k, unsigned long n) {
  for (unsigned long i = 0; i < n; i++) sink ^= k[i];
}
V3_EOF

V3CLEAN=(env -u WPIN_OUT -u WPIN_TARGET_FNS -u WPIN_SCOPE -u WPIN_DRY_RUN -u WPIN_BARRIER_CALLS -u WPIN_ZERO_COPY -u WPIN_BUFFER_BARRIER)
"${V3CLEAN[@]}" "$CC" -O2 -c "$VSRC/io.c" -o "$V3D/io.o" 2> "$V3D/io.stderr.txt"
V3IO_RC=$?
"${V3CLEAN[@]}" "$CC" -O2 -c "$VSRC/main.c" -o "$V3D/main.o" 2> "$V3D/main.stderr.txt"
V3MAIN_RC=$?

# v3link <prefix>: assemble <prefix>.s and link it with io.o and main.o into
# <prefix>.prog. Prints "asmRc linkRc".
v3link() {
  local pre=$1 arc lrc
  "${V3CLEAN[@]}" "$CC" -c "$pre.s" -o "$pre.o" 2> "$pre.as.stderr.txt"
  arc=$?
  "${V3CLEAN[@]}" "$CC" "$pre.o" "$V3D/io.o" "$V3D/main.o" -o "$pre.prog" 2> "$pre.link.stderr.txt"
  lrc=$?
  echo "$arc $lrc"
}

# v3case <id> <source> <switch> <cflags...>
#   the arms, each -O2 -S of <source> with <cflags>, target handle:
#   stock  no plugin                                    <id>-stock.s
#   orig   the --baseline (v2) build, clang directly    <id>-orig.s     (only with --baseline)
#   off    WipePin through pin.sh, switches unset       <id>-off.{s,json,manifest.kv,stderr.txt}
#   ext    the same with <switch>=1                     <id>-ext.*
#   dry    the same with <switch>=1 WPIN_DRY_RUN=1      <id>-dry.*
# Written down, not judged: each step's rc.
v3case() {
  local id=$1 src=$2 sw=$3
  shift 3
  local base="$V3D/$id" rcs=() r
  "${V3CLEAN[@]}" "$CC" -O2 "$@" -S "$VSRC/$src" -o "$base-stock.s" 2> "$base-stock.stderr.txt"
  rcs+=("stockRc=$?")
  if [ -n "$BASELINE" ]; then
    "${V3CLEAN[@]}" WPIN_OUT="$base-orig.json" WPIN_TARGET_FNS=handle \
        "$CC" -O2 "$@" -fpass-plugin="$BASELINE" -S "$VSRC/$src" -o "$base-orig.s" 2> "$base-orig.stderr.txt"
    rcs+=("origRc=$?")
  else
    rcs+=("origRc=not-run")
  fi
  r=$(pinsh "$V3D" "$id-off" WPIN_TARGET_FNS=handle -- -O2 "$@" -S "$VSRC/$src" -o "$base-off.s")
  rcs+=("offPinShRc=$r")
  r=$(pinsh "$V3D" "$id-ext" WPIN_TARGET_FNS=handle "$sw=1" -- -O2 "$@" -S "$VSRC/$src" -o "$base-ext.s")
  rcs+=("extPinShRc=$r")
  r=$(pinsh "$V3D" "$id-dry" WPIN_TARGET_FNS=handle "$sw=1" WPIN_DRY_RUN=1 -- -O2 "$@" -S "$VSRC/$src" -o "$base-dry.s")
  rcs+=("dryPinShRc=$r")
  local arm lk
  for arm in stock off ext dry; do
    lk=$(v3link "$base-$arm")
    rcs+=("${arm}AsmRc=${lk% *}" "${arm}LinkRc=${lk#* }")
  done
  kv "$V3D/$id.kv" "cellId=$id" "source=$src" "switch=$sw" "cflags=$*" "baseline=${BASELINE:+present}" \
     "baselineSha256=$([ -n "$BASELINE" ] && sha256sum "$BASELINE" | cut -d' ' -f1)" \
     "ioRc=$V3IO_RC" "mainRc=$V3MAIN_RC" "${rcs[@]}" "wipepinSha256=$PIN_SHA"
  echo "$id"
}
v3case v3-fort2       memset.c WPIN_BARRIER_CALLS -D_FORTIFY_SOURCE=2
v3case v3-fort3       memset.c WPIN_BARRIER_CALLS -D_FORTIFY_SOURCE=3
v3case v3-bzero-fort2 bzero.c  WPIN_BARRIER_CALLS -D_FORTIFY_SOURCE=2
v3case v3-bzero-fort3 bzero.c  WPIN_BARRIER_CALLS -D_FORTIFY_SOURCE=3
v3case v3-chk         chk.c    WPIN_BARRIER_CALLS
v3case v3-libcall     memset.c WPIN_BARRIER_CALLS -fno-builtin
v3case v3-zcopy       zcopy.c  WPIN_ZERO_COPY
v3case v3-zcopy-fort2 zcopy.c  WPIN_ZERO_COPY -D_FORTIFY_SOURCE=2
v3case v3-zcopy-var   zforms.c WPIN_ZERO_COPY -DVARIABLE
v3case v3-zmove       zforms.c WPIN_ZERO_COPY -DCOPY=memmove
v3case v3-zmove-fort2 zforms.c WPIN_ZERO_COPY -DCOPY=memmove -D_FORTIFY_SOURCE=2
v3case v3-zmove-chk   zforms.c WPIN_ZERO_COPY -DCHK=__builtin___memmove_chk
v3case v3-zpcpy       zforms.c WPIN_ZERO_COPY -DCOPY=mempcpy
v3case v3-zpcpy-fort2 zforms.c WPIN_ZERO_COPY -DCOPY=mempcpy -D_FORTIFY_SOURCE=2
v3case v3-zpcpy-chk   zforms.c WPIN_ZERO_COPY -DCHK=__builtin___mempcpy_chk
v3case v3-zbcopy       zforms.c WPIN_ZERO_COPY -DBCOPY
v3case v3-zbcopy-fort2 zforms.c WPIN_ZERO_COPY -DBCOPY -D_FORTIFY_SOURCE=2
v3case v3-loop        loop.c   WPIN_BUFFER_BARRIER
v3case v3-loop-g      loop.c   WPIN_BUFFER_BARRIER -g
v3case v3-loop-ptr    ptr.c    WPIN_BUFFER_BARRIER
v3case v3-wide-fort2       wide.c    WPIN_BARRIER_CALLS -D_FORTIFY_SOURCE=2
v3case v3-varfill          varfill.c WPIN_BARRIER_CALLS
v3case v3-varfill-fort2    varfill.c WPIN_BARRIER_CALLS -D_FORTIFY_SOURCE=2
v3case v3-varfill-libcall  varfill.c WPIN_BARRIER_CALLS -fno-builtin

# The buffer barrier on an initialiser: pin.sh alone, -O2 -S, target handle,
# WPIN_BUFFER_BARRIER=1, beside a stock -S of the same source.
"${V3CLEAN[@]}" "$CC" -O2 -S "$VSRC/init.c" -o "$V3D/v3-buffer-init-stock.s" 2> "$V3D/v3-buffer-init-stock.stderr.txt"
V3INIT_STOCK_RC=$?
V3INIT_RC=$(pinsh "$V3D" v3-buffer-init WPIN_TARGET_FNS=handle WPIN_BUFFER_BARRIER=1 -- -O2 -S "$VSRC/init.c" \
              -o "$V3D/v3-buffer-init.s")
kv "$V3D/v3-buffer-init.kv" "cellId=v3-buffer-init" "source=init.c" "setting=WPIN_BUFFER_BARRIER=1" \
   "stockRc=$V3INIT_STOCK_RC" "pinShRc=$V3INIT_RC" "wipepinSha256=$PIN_SHA"
echo v3-buffer-init

# Where a barrier must not go and what it must not cover, and the inline copy.
# Each through pin.sh alone, target handle, twice -- -S, which runs the
# backend, and -S -emit-llvm, whose output the IR verifier then reads (a
# release clang does not verify the IR the plugin leaves) -- beside a stock -S.
# A cell in module scope clears WPIN_TARGET_FNS, which would win over WPIN_SCOPE.
V3OPT=${WPIN_OPT:-opt-$("$CC" -dumpversion 2>/dev/null | cut -d. -f1)}
# v3single <id> <source> [VAR=VAL ...] -- <clang flags...>
v3single() {
  local id=$1 src=$2 envs=() rc llrc stockrc vrc
  shift 2
  while [ $# -gt 0 ] && [ "$1" != -- ]; do envs+=("$1"); shift; done
  [ $# -gt 0 ] && shift
  "${V3CLEAN[@]}" "$CC" "$@" -S "$VSRC/$src" -o "$V3D/$id-stock.s" 2> "$V3D/$id-stock.stderr.txt"
  stockrc=$?
  rc=$(pinsh "$V3D" "$id" WPIN_TARGET_FNS=handle "${envs[@]}" -- "$@" -S "$VSRC/$src" -o "$V3D/$id.s")
  llrc=$(pinsh "$V3D" "$id-ll" WPIN_TARGET_FNS=handle "${envs[@]}" -- "$@" -S -emit-llvm "$VSRC/$src" -o "$V3D/$id.ll")
  if [ -s "$V3D/$id.ll" ]; then
    "$V3OPT" -passes=verify -disable-output "$V3D/$id.ll" > "$V3D/$id.verify.txt" 2>&1
    vrc=$?
  else
    vrc=no-ll
  fi
  kv "$V3D/$id.kv" "cellId=$id" "source=$src" "setting=${envs[*]}" "cflags=$*" "stockRc=$stockrc" \
     "pinShRc=$rc" "llPinShRc=$llrc" "verifyRc=$vrc" "opt=$V3OPT" "wipepinSha256=$PIN_SHA"
  echo "$id"
}
v3single v3-vla-branch-O0   vla.c      WPIN_BUFFER_BARRIER=1 -- -O0
v3single v3-vla-branch-O2   vla.c      WPIN_BUFFER_BARRIER=1 -- -O2
v3single v3-musttail-O0     musttail.c WPIN_BUFFER_BARRIER=1 -- -O0
v3single v3-vla-musttail-O2 vlamt.c    WPIN_BUFFER_BARRIER=1 -- -O2
v3single v3-musttail-O2     musttail.c WPIN_BUFFER_BARRIER=1 -- -O2
v3single v3-musttail-Os     musttail.c WPIN_BUFFER_BARRIER=1 -- -Os
v3single v3-musttail-exits-O2 mtexit.c WPIN_BUFFER_BARRIER=1 -- -O2
v3single v3-loop-ptrcmp-O2  ptrcmp.c   WPIN_BUFFER_BARRIER=1 -- -O2
v3single v3-exit-O2         exit.c     WPIN_BUFFER_BARRIER=1 -- -O2
v3single v3-buffer-initloop initloop.c WPIN_BUFFER_BARRIER=1 -- -O2
v3single v3-buffer-inloop   inloop.c   WPIN_BUFFER_BARRIER=1 -- -O2
v3single v3-zcopy-inline    zinline.c  WPIN_ZERO_COPY=1 -- -O2 -ffreestanding
v3single v3-nonzero-fort2     nonzero.c WPIN_TARGET_FNS= WPIN_SCOPE=module WPIN_BARRIER_CALLS=1 -- -O2 -D_FORTIFY_SOURCE=2
v3single v3-nonzero-fort2-off nonzero.c WPIN_TARGET_FNS= WPIN_SCOPE=module -- -O2 -D_FORTIFY_SOURCE=2
v3single v3-nonzero-libcall   nonzero.c WPIN_BARRIER_CALLS=1 -- -O2 -fno-builtin
v3single v3-varfill-helper    helper.c  WPIN_TARGET_FNS= WPIN_SCOPE=module WPIN_BARRIER_CALLS=1 -- -O2 -D_FORTIFY_SOURCE=2
v3single v3-varfill-musttail  mtset.c   WPIN_BARRIER_CALLS=1 -- -O2 -fno-builtin
v3single v3-zero-musttail     mtset.c   WPIN_BARRIER_CALLS=1 -- -O2 -fno-builtin -DFILL=0
v3single v3-zcopy-musttail    mtcopy.c  WPIN_ZERO_COPY=1 -- -O2 -fno-builtin
v3single v3-varfill-recursive recurse.c WPIN_TARGET_FNS= WPIN_SCOPE=module WPIN_BARRIER_CALLS=1 -- -O2 -ffreestanding
v3single v3-varfill-own       own.c     WPIN_BARRIER_CALLS=1 -- -O2 -ffreestanding
v3single v3-varfill-part      part.c    WPIN_BARRIER_CALLS=1 -- -O2 -D_FORTIFY_SOURCE=2
v3single v3-zero-length       transposed.c WPIN_BARRIER_CALLS=1 WPIN_BUFFER_BARRIER=1 -- -O2 -D_FORTIFY_SOURCE=2
v3single v3-wide-buffer       wide.c    WPIN_BUFFER_BARRIER=1 -- -O2 -D_FORTIFY_SOURCE=2
v3single v3-varfill-buffer    varfill.c WPIN_BUFFER_BARRIER=1 -- -O2 -D_FORTIFY_SOURCE=2
v3single v3-zmove-musttail    mtcopy.c  WPIN_ZERO_COPY=1 -- -O2 -fno-builtin -DCOPY=memmove
v3single v3-lit               lit.c     WPIN_ZERO_COPY=1 -- -O2
v3single v3-lit-off           lit.c     -- -O2
v3single v3-lit-union         lit.c     WPIN_ZERO_COPY=1 -- -O2 -DUNION
v3single v3-lit-init-off      lit.c     -- -O2 -DINIT
v3single v3-lit-kept-off      kept.c    -- -O2
v3single v3-lit-helper        lithelper.c WPIN_TARGET_FNS= WPIN_SCOPE=module WPIN_ZERO_COPY=1 -- -O2
v3single v3-lit-cpp           lit.cpp   WPIN_ZERO_COPY=1 -- -O2
v3single v3-lit-buffer        lit.c     WPIN_BUFFER_BARRIER=1 -- -O2
v3single v3-chain             chain.c   WPIN_ZERO_COPY=1 -- -O2
v3single v3-chain-off         chain.c   -- -O2
v3single v3-chain-memset      chain.c   WPIN_BARRIER_CALLS=1 WPIN_ZERO_COPY=1 -- -O2 -DMEMSET -D_FORTIFY_SOURCE=2
v3single v3-zlocal-fort2      zlocal.c  WPIN_ZERO_COPY=1 -- -O2 -D_FORTIFY_SOURCE=2
v3single v3-zlocal-fill      zlocal.c  WPIN_ZERO_COPY=1 -- -O2 -D_FORTIFY_SOURCE=2 -DFILL
v3single v3-len0              len0.c    WPIN_BARRIER_CALLS=1 WPIN_ZERO_COPY=1 WPIN_BUFFER_BARRIER=1 -- -O2
v3single v3-len0-fort2        len0.c    WPIN_BARRIER_CALLS=1 WPIN_ZERO_COPY=1 WPIN_BUFFER_BARRIER=1 -- -O2 -D_FORTIFY_SOURCE=2
v3single v3-notzero           notzero.c WPIN_ZERO_COPY=1 -- -O2
v3single v3-notzero2          notzero2.c WPIN_ZERO_COPY=1 -- -O2
v3single v3-zlocal-copied     zlocal.c  WPIN_ZERO_COPY=1 -- -O2 -DCOPIED
v3single v3-zlocal-twice      zlocal.c  WPIN_ZERO_COPY=1 -- -O2 -D_FORTIFY_SOURCE=2 -DFILL -DTWICE
v3single v3-lit-integer-off   lit.c     -- -O2 -DINTEGER
v3single v3-lit-loop-off      lit.c     -- -O2 -DLOOP
v3single v3-lit-volatile-off  lit.c     -- -O2 -DVOLATILE
v3single v3-zmove-recursive   ownmove.c WPIN_TARGET_FNS= WPIN_SCOPE=module WPIN_ZERO_COPY=1 -- -O2 -ffreestanding
v3single v3-keep-once         keep.c    -- -O2 -DCOPY
v3single v3-keep-others       keep.c    -- -O2

# The compiler wrapper in strict mode (its default), this plugin pinned, module
# scope, the switch on or off: what a build sees. Written down, not judged: the
# wrapper's exit status, its own lines, and whether the object is where the build
# asked for it.
VGPIN="$COMPILER/pin-wrapper/vgpin-cc"
# v3strict <id> <source> <0|1|all> [clang flags...], -O2 -D_FORTIFY_SOURCE=2
# where none are given. 0 and 1 are WPIN_BARRIER_CALLS alone; all is the three
# switches on.
v3strict() {
  local id=$1 src=$2 sw=$3 rc obj=absent
  shift 3
  [ $# -gt 0 ] || set -- -O2 -D_FORTIFY_SOURCE=2
  python3 - "$WIPEPIN" "$PIN_SHA" "$($CC -dumpversion 2>/dev/null | cut -d. -f1)" "$sw" > "$V3D/$id.pins.json" <<'PY'
import json, os, sys
so, sha, major, sw = sys.argv[1:]
env = {"WPIN_BARRIER_CALLS": sw}
if sw == "all":
    env = {"WPIN_BARRIER_CALLS": "1", "WPIN_ZERO_COPY": "1", "WPIN_BUFFER_BARRIER": "1"}
print(json.dumps({"schemaVersion": "vgpin-pins-v1", "pins": [
    {"family": "clang", "compilerMajor": int(major), "plugin": os.path.abspath(so), "sha256": sha, "env": env}]}))
PY
  rm -rf "$V3D/$id.o" "$V3D/$id.o.vgpin-rejected" "$V3D/$id.rec"
  "${V3CLEAN[@]}" -u VG_PIN_MODE -u VG_PIN_REQUIRE_REPAIR -u VG_PIN_VERBOSE \
      VG_PIN_CC="$CC" VGPIN_PINS="$V3D/$id.pins.json" VG_PIN_RECORD_DIR="$V3D/$id.rec" \
      python3 "$VGPIN" "$@" -c "$VSRC/$src" -o "$V3D/$id.o" > /dev/null 2> "$V3D/$id.stderr.txt"
  rc=$?
  [ -f "$V3D/$id.o" ] && obj=kept
  [ -f "$V3D/$id.o.vgpin-rejected" ] && obj=withheld
  kv "$V3D/$id.kv" "cellId=$id" "source=$src" "switches=$sw" "cflags=$*" "wrapperRc=$rc" "object=$obj" \
     "wipepinSha256=$PIN_SHA"
  echo "$id"
}
v3strict v3-strict-wipe-off    memset.c  0
v3strict v3-strict-wipe-on     memset.c  1
v3strict v3-strict-wide-off    wide.c    0
v3strict v3-strict-wide-on     wide.c    1
v3strict v3-strict-varfill-off varfill.c 0
v3strict v3-strict-varfill-on  varfill.c 1
v3strict v3-strict-nonzero-off nonzero.c 0
v3strict v3-strict-nonzero-on  nonzero.c 1
v3strict v3-strict-builtin-off builtin.c 0
v3strict v3-strict-builtin-on  builtin.c 1
v3strict v3-strict-label-on    label.c   1
v3strict v3-strict-invoke-zero    invoke.cpp 1 -O2 -fno-builtin -DFILL=0
v3strict v3-strict-invoke-nonzero invoke.cpp 1 -O2 -fno-builtin -DFILL=0x5a
v3strict v3-strict-invoke-chk     invoke.cpp 1 -O2 -fno-builtin -DFILL=c -DCHK
v3strict v3-strict-undef       undef.ll  1 -O2
v3strict v3-strict-zmove-off    zforms.c  0   -O2 -D_FORTIFY_SOURCE=2 -DCOPY=memmove
v3strict v3-strict-zmove-on     zforms.c  all -O2 -D_FORTIFY_SOURCE=2 -DCOPY=memmove
v3strict v3-strict-lit-off      lit.c     0   -O2
v3strict v3-strict-lit-on       lit.c     all -O2
v3strict v3-strict-lit-init-off lit.c     0   -O2 -DINIT
v3strict v3-strict-chain-off    chain.c   0   -O2
v3strict v3-strict-chain-on     chain.c   all -O2
v3strict v3-strict-len0-off     len0.c    0
v3strict v3-strict-nobuiltin2-zero-off memset.c 0 -O2 -fno-builtin-memset -D_FORTIFY_SOURCE=2
v3strict v3-strict-nobuiltin2-zero-on memset.c 1 -O2 -fno-builtin-memset -D_FORTIFY_SOURCE=2
v3strict v3-strict-nobuiltin2-nonzero-off nonzero.c 0 -O2 -fno-builtin-memset -D_FORTIFY_SOURCE=2
v3strict v3-strict-nobuiltin2-nonzero-on nonzero.c 1 -O2 -fno-builtin-memset -D_FORTIFY_SOURCE=2
v3strict v3-strict-nobuiltin3-zero-off memset.c 0 -O2 -fno-builtin-memset -D_FORTIFY_SOURCE=3
v3strict v3-strict-nobuiltin3-zero-on memset.c 1 -O2 -fno-builtin-memset -D_FORTIFY_SOURCE=3
v3strict v3-strict-nobuiltin3-nonzero-off nonzero.c 0 -O2 -fno-builtin-memset -D_FORTIFY_SOURCE=3
v3strict v3-strict-nobuiltin3-nonzero-on nonzero.c 1 -O2 -fno-builtin-memset -D_FORTIFY_SOURCE=3
v3strict v3-strict-nobuiltins2-zero-off memset.c 0 -O2 -fno-builtin -D_FORTIFY_SOURCE=2
v3strict v3-strict-nobuiltins2-zero-on memset.c 1 -O2 -fno-builtin -D_FORTIFY_SOURCE=2
v3strict v3-strict-nobuiltins2-nonzero-off nonzero.c 0 -O2 -fno-builtin -D_FORTIFY_SOURCE=2
v3strict v3-strict-nobuiltins2-nonzero-on nonzero.c 1 -O2 -fno-builtin -D_FORTIFY_SOURCE=2
v3strict v3-strict-nobuiltins3-zero-off memset.c 0 -O2 -fno-builtin -D_FORTIFY_SOURCE=3
v3strict v3-strict-nobuiltins3-zero-on memset.c 1 -O2 -fno-builtin -D_FORTIFY_SOURCE=3
v3strict v3-strict-nobuiltins3-nonzero-off nonzero.c 0 -O2 -fno-builtin -D_FORTIFY_SOURCE=3
v3strict v3-strict-nobuiltins3-nonzero-on nonzero.c 1 -O2 -fno-builtin -D_FORTIFY_SOURCE=3
v3strict v3-strict-ownchk-off   ownchk.c  0   -O2 -fno-builtin
v3strict v3-strict-cleanse-off  cleanse.c 0
v3strict v3-strict-cleanse-other-off cleanse.c 0 -O2 -D_FORTIFY_SOURCE=2 -DOTHER
v3strict v3-strict-names-off    names.c   0   -O2 -w -fno-builtin
v3strict v3-strict-names-on     names.c   all -O2 -w -fno-builtin

# What the program does. v3run <id> <source> <main|own> <clang flags...>: the
# source compiled by $CC alone, and by the wrapper in strict mode with the
# switches off and with the three on, and each object linked and run on a stack of
# 8 MiB; `main` links it with runmain.c. An object the wrapper withheld is run as
# well: what a repair did to it is the same whether or not the build takes it.
# Every arm has a new directory, so nothing in it is from an earlier run. Its
# stderr goes to <lab>/v3/<id>-<arm>.stderr.txt.
"${V3CLEAN[@]}" "$CC" -O0 -c "$VSRC/runmain.c" -o "$V3D/runmain.o" 2> "$V3D/runmain.stderr.txt"
V3RUNMAIN_RC=$?
v3run() {
  local id=$1 src=$2 arm rc dir obj out kvs=() main=()
  [ "$3" = main ] && main=("$V3D/runmain.o")
  shift 3
  for arm in stock off on; do
    dir=$(mktemp -d "$V3D/$id-$arm.XXXXXX") || return
    if [ "$arm" = stock ]; then
      "${V3CLEAN[@]}" "$CC" "$@" -c "$VSRC/$src" -o "$dir/unit.o" > /dev/null 2> "$V3D/$id-$arm.stderr.txt"
    else
      "${V3CLEAN[@]}" -u VG_PIN_MODE -u VG_PIN_REQUIRE_REPAIR -u VG_PIN_VERBOSE \
          VG_PIN_CC="$CC" VGPIN_PINS="$V3D/v3-run-$arm.pins.json" VG_PIN_RECORD_DIR="$dir/rec" \
          python3 "$VGPIN" "$@" -c "$VSRC/$src" -o "$dir/unit.o" > /dev/null 2> "$V3D/$id-$arm.stderr.txt"
    fi
    rc=$?
    obj="$dir/unit.o"
    [ -f "$obj" ] || obj="$obj.vgpin-rejected"
    if "${V3CLEAN[@]}" "$CC" -x none "$obj" "${main[@]}" -o "$dir/prog" 2>> "$V3D/$id-$arm.stderr.txt"; then
      out=$(ulimit -s 8192; exec 2> /dev/null; timeout 60 "$dir/prog")
      out="$? $out"
    else
      out=not-linked
    fi
    kvs+=("${arm}Rc=$rc" "${arm}Run=$out")
  done
  kv "$V3D/$id.kv" "cellId=$id" "source=$src" "cflags=$*" "runmainRc=$V3RUNMAIN_RC" "${kvs[@]}" \
     "wipepinSha256=$PIN_SHA"
  echo "$id"
}
python3 - "$WIPEPIN" "$PIN_SHA" "$($CC -dumpversion 2>/dev/null | cut -d. -f1)" "$V3D" <<'PY'
import json, os, sys
so, sha, major, out = sys.argv[1:]
for arm, value in (("off", "0"), ("on", "1")):
    env = {k: value for k in ("WPIN_BARRIER_CALLS", "WPIN_ZERO_COPY", "WPIN_BUFFER_BARRIER")}
    with open(os.path.join(out, f"v3-run-{arm}.pins.json"), "w", encoding="utf-8") as f:
        json.dump({"schemaVersion": "vgpin-pins-v1", "pins": [{"family": "clang", "compilerMajor": int(major),
                   "plugin": os.path.abspath(so), "sha256": sha, "env": env}]}, f)
PY
v3run v3-run-keep-O1        left.c main -O1 -DKEEP
v3run v3-run-keep-O2        left.c main -O2 -DKEEP
v3run v3-run-keep-helper-O1 left.c main -O1 -DKEEP_HELPER
v3run v3-run-keep-helper-O2 left.c main -O2 -DKEEP_HELPER
v3run v3-run-keep-copy-O2   left.c main -O2 -DKEEP_COPY
v3run v3-run-keep-loop-O1   left.c main -O1 -DKEEP_LOOP
v3run v3-run-keep-loop-O2   left.c main -O2 -DKEEP_LOOP
v3run v3-run-call-O2        left.c main -O2 -DCLEAR
v3run v3-run-call-static-Os left.c main -Os -DCLEAR_STATIC
v3run v3-run-call-copy-O3   left.c main -O3 -DCLEAR_COPY
v3run v3-run-call-volatile  left.c main -O2 -DCLEAR_VOLATILE
v3run v3-run-member         left.c main -O2 -DMEMBER
v3run v3-run-prefix         left.c main -O2 -DPREFIX
v3run v3-run-fan            left.c main -O2 -DFAN
v3run v3-run-two            left.c main -O2 -DTWO
v3run v3-run-own-zero-O0    prog.c own -O0 -w -ffreestanding -fno-builtin -DOWN_ZERO
v3run v3-run-own-zero-O2    prog.c own -O2 -w -ffreestanding -fno-builtin -DOWN_ZERO
v3run v3-run-own-wipe-O2    prog.c own -O2 -w -ffreestanding -fno-builtin -DOWN_WIPE
v3run v3-run-first          prog.c own -O2 -DFIRST
v3run v3-run-last           prog.c own -O2 -DLAST
v3run v3-run-error          prog.c own -O2 -DERROR
v3run v3-run-kept           prog.c own -O2 -DKEPT
v3run v3-run-source         prog.c own -O2 -DSOURCE
v3run v3-run-source-other   prog.c own -O2 -DSOURCE -DOTHER
v3run v3-run-unread-rows      left.c   main -O2 -DROWS
v3run v3-run-unread-returned  left.c   main -O2 -DRETURNED
v3run v3-run-unread-accessor  left.c   main -O2 -DACCESSOR
v3run v3-run-unread-choice    left.c   main -O2 -DCHOICE
v3run v3-run-unread-pointer   left.c   main -O2 -DPOINTER
v3run v3-run-unread-field     left.c   main -O2 -DFIELD
v3run v3-run-unread-parameter left.c   main -O2 -DPARAMETER
v3run v3-run-unread-passed    left.c   main -O2 -DPASSED
v3run v3-run-unread-partly    partly.c main -O2
v3run v3-run-unread-range     left.cpp main -O2 -DRANGE_FOR
v3run v3-run-unread-members   left.cpp main -O2

# pin.sh where the configuration must be refused: no record, exit 3.
v3refuse() {
  local id=$1 setting=$2 rc
  rc=$(pinsh "$V3D" "$id" WPIN_TARGET_FNS=handle "$setting" -- -O2 -c "$VSRC/memset.c" -o "$V3D/$id.o")
  kv "$V3D/$id.kv" "cellId=$id" "setting=$setting" "pinShRc=$rc" "wipepinSha256=$PIN_SHA"
  echo "$id"
}
v3refuse v3-refuse-barrier2      WPIN_BARRIER_CALLS=2
v3refuse v3-refuse-zerocopy-true WPIN_ZERO_COPY=true
v3refuse v3-refuse-buffer2       WPIN_BUFFER_BARRIER=2

# The handshake. The trailing shape's front-end IR (-O2, no LLVM passes) is
# compiled back with -x ir: as written, with its !llvm.ident rewritten to name
# the next major version of clang (19.1.1 when $CC is clang-18), and with
# !llvm.ident removed. Only the metadata differs, and a declaration of
# llvm.memmove, which the shape does not call and the plugin's table knows, is
# added to all three. Each is compiled -S twice:
# through pin.sh, and stock, so that the checker can see that a refused module
# was left exactly as a stock compile leaves it.
"${V3CLEAN[@]}" "$CC" -O2 -Xclang -disable-llvm-passes -S -emit-llvm "$SRC/trailing.c" -o "$V3D/ident-fe.ll" \
    2> "$V3D/ident-fe.stderr.txt"
V3FE_RC=$?
echo 'declare void @llvm.memmove.p0.p0.i64(ptr, ptr, i64, i1 immarg)' >> "$V3D/ident-fe.ll"
V3CC_MAJOR=$("$CC" -dumpversion 2>/dev/null | cut -d. -f1)
V3OTHER="$(( ${V3CC_MAJOR:-0} + 1 )).1.1"
sed -e 's/^\(![0-9]* = !{!"\)[^"]*clang version [^"]*"/\1clang version '"$V3OTHER"'"/' "$V3D/ident-fe.ll" \
    > "$V3D/ident-other.ll"
grep -v '^!llvm.ident' "$V3D/ident-fe.ll" > "$V3D/ident-none.ll"
v3ident() {
  local id=$1 ll=$2 rc src
  "${V3CLEAN[@]}" "$CC" -O2 -x ir -S "$V3D/$ll" -o "$V3D/$id-stock.s" 2> "$V3D/$id-stock.stderr.txt"
  src=$?
  rc=$(pinsh "$V3D" "$id" WPIN_TARGET_FNS=handle -- -O2 -x ir -S "$V3D/$ll" -o "$V3D/$id.s")
  kv "$V3D/$id.kv" "cellId=$id" "input=$ll" "frontEndRc=$V3FE_RC" "stockRc=$src" "pinShRc=$rc" \
     "ccMajor=$V3CC_MAJOR" "identLines=$(grep -c '^!llvm.ident' "$V3D/$ll")" "wipepinSha256=$PIN_SHA"
  echo "$id"
}
v3ident v3-ident-same  ident-fe.ll
v3ident v3-ident-other ident-other.ll
v3ident v3-ident-none  ident-none.ll

if [ $failed -ne 0 ]; then
  echo "run-fixture-loop.sh: at least one cell did not produce its records" >&2
  exit 3
fi
exit 0
