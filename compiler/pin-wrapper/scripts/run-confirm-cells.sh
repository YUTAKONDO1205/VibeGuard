#!/bin/bash
# vgpin-confirm with real compilers and real plugins, on a handful of generated
# sources, against a fixed table of expected exit codes.
#
#   bash compiler/pin-wrapper/scripts/run-confirm-cells.sh --lab <dir> \
#        [--clang-plugins <dir with libWipePin.so and libWipeKnockout.so> [--cc clang-18]] \
#        [--gcc-plugins <dir with libWipePinGcc.so and libWipeKnockoutGcc.so> [--gcc gcc-13]]
#
# At least one of the two. Everything is generated into <dir>. The sources are
# written here and not kept as files, because the repository's own scanner reads
# every C file under compiler/.
#
# The table, written from what each cell is for (both compilers unless one is
# named; every switch of the plugins on):
#   kept        0  a wipe of a local buffer, at -O0, -O2, -Os and -O3. Checked:
#                  without the plugin the compiler deletes it at the last three.
#                  At -O0 it keeps it itself
#   pin-only    0  the same with every switch of the plugins off, so what keeps
#                  the wipe is the pin itself and not a barrier on the buffer
#   helper      0  the wipe is in a static function inlined into three callers,
#                  and the report names each. The same for an always_inline one
#                  that gets the length from its caller
#   dead-caller 0  as helper, and in one of the callers no way leads to it: that
#                  one is not asked for it
#   calls       0  a helper that is not inlined, one that only this file sees and
#                  one that others may call, at -O2 and -Os
#   inlining    0  a helper of 24 wipes that calls one more. clang -O2 inlines it,
#                  and does not when each mark counts for as much as an asm: then
#                  the last wipe reads as call-gone
#   cxx         0  C++: a destructor, one of a template, and one that is not
#                  inlined, with the ways out that an exception takes
#   exits       0  the same wipe before each of three returns. clang keeps one
#                  copy for all three
#   length      0  88 bytes behind a pointer. gcc computes the count of its
#                  `rep stos` from the address
#   copy        0  wipes written as a copy of zeros, an assignment and mempcpy,
#                  one of 33 bytes among them: gcc loads its last byte by itself
#   loops       0  wipes written as loops, at -O1, -O2 and -Os: one before each of
#                  two returns, in a loop, of a struct's member, over two indices
#                  in either order. clang unrolls or vectorises the outer loop of
#                  the last when the mark in it costs nothing
#   pairs       0  two wipes in each function, and one of them in a branch the
#                  optimiser proves dead, for each of the four lists of the
#                  record. Which of the two has no place is checked, so a knockout
#                  build that takes out or marks another one than it is asked for
#                  fails here. A last function has a wipe and a fill that is no
#                  constant
#   tested      0  -Os: gcc writes the zeros from the variable an `if` has just
#                  found to be 0
#   smallest    0  exits and tested at -Oz: gcc has its counts and its zeros go by
#                  way of the stack or of an exchange of registers. Skipped where the
#                  compiler does not know the option
#   aside       0  gcc -O2 without the wipe puts such a variable aside on the
#                  stack, which must not hide the zeros the wipe wrote
#   checked     0  -D_FORTIFY_SOURCE=3
#   autoinit    0  -ftrivial-auto-var-init=zero, which many projects build with:
#                  the compiler itself clears every buffer first. Skipped where the
#                  compiler does not know the option
#   coverage    0  --coverage
#   calloc      0  a malloc and a memset of all of it, which gcc makes a calloc.
#                  No wipe, but the plugin pins it and the zeros are written
#   fill        0  only a memset whose fill is not a constant: nothing to confirm
#   nothing     0  no wipe
#   shortened   0  a pinned memset and then a memcpy to the same place, on the
#                  heap and in a local buffer. LLVM's MemCpyOpt shortens the
#                  memset to the bytes the memcpy leaves, volatile or not, and
#                  what is left may then be deleted: until 2026-12-24 WipePin
#                  let it, and these two were too-few and no-trace-in-object
#   lto         3  -flto: no machine code to read
#   asm         3  -S: no object to read
# With a compiler that loses something, as it would if the repair plugin had a gap
# (`losing` below):
#   lost        3  one of the three callers of `helper` has no write of zeros. The
#                  line names it
#   lost-call   3  one caller of `calls` does not call the helper. The line names it
#   lost-copy   3  one of the wipes of `copy` is not there
#   lost-loop   3  one of those of `loops`
# and with vgpin-cc in front of the compiler:
#   wrapped     0  VG_PIN_CONFIRM=1 keeps the object of `kept`, and with -MMD and
#                  -save-temps=obj every file is what VG_PIN_CONFIRM=0 leaves. It
#                  keeps it with --coverage and -fsave-optimization-record too,
#                  with which the name of the object is in the object or its record
#   withheld    3  VG_PIN_CONFIRM=1 withholds the object of `lost`, which
#                  VG_PIN_CONFIRM=0 keeps
#   swapped     3  the knockout build pinned as the repair plugin: it refuses to
#                  install without being told what to take out
#   refused     3  vgpin-confirm given the knockout build's record as the build's
# The repair library must also hold none of the knockout build's text.
#
# Exit codes: 0 every expectation held, 2 at least one did not, 3 a tool or a
# plugin this script needs was missing.
set -u

LAB='' CLANG='' GCCP='' CC=clang-18 GCC=gcc-13
usage() { echo "usage: run-confirm-cells.sh --lab <dir> [--clang-plugins <dir> [--cc clang-18]] [--gcc-plugins <dir> [--gcc gcc-13]]" >&2; exit 3; }
while [ $# -gt 1 ]; do
  case "$1" in
    --lab) LAB=$2 ;;
    --clang-plugins) CLANG=$2 ;;
    --gcc-plugins) GCCP=$2 ;;
    --cc) CC=$2 ;;
    --gcc) GCC=$2 ;;
    *) usage ;;
  esac
  shift 2
done
[ $# -eq 0 ] && [ -n "$LAB" ] && [ -n "$CLANG$GCCP" ] || usage
HERE=$(cd "$(dirname "$0")/.." && pwd)
for t in python3 objdump sha256sum; do
  command -v "$t" >/dev/null || { echo "run-confirm-cells.sh: no $t" >&2; exit 3; }
done

mkdir -p "$LAB" && cd "$LAB" || exit 3
LAB=$PWD
bad=0 cells=0
wrong() { echo "FAIL $*"; bad=$((bad + 1)); }

write_sources() {
  cat >kept.c <<'C'
#include <string.h>
extern void use(void *);
void f(void) { unsigned char k[64]; use(k); memset(k, 0, sizeof k); }
C
  cat >helper.c <<'C'
#include <string.h>
extern void use(void *);
struct key { unsigned char k[40]; int n; };
static inline void wipe(struct key *s) { memset(s, 0, sizeof *s); }
static inline __attribute__((always_inline)) void scrub(void *p, size_t n) { memset(p, 0, n); }
void one(void) { struct key s; use(&s); wipe(&s); }
void two(void) { struct key s; use(&s); use(&s); wipe(&s); }
int three(int x) { struct key s; use(&s); if (x) use(&x); wipe(&s); return x; }
void four(void) { unsigned char a[16], b[100]; use(a); use(b); scrub(a, sizeof a); scrub(b, sizeof b); }
void five(void) { unsigned char a[33]; use(a); scrub(a, sizeof a); }
C
  cat >dead-caller.c <<'C'
#include <string.h>
extern void use(void *);
static int never;
static void wipe(unsigned char *p) { memset(p, 0, 48); }
void one(void) { unsigned char k[48]; use(k); wipe(k); }
void two(void) { unsigned char k[48]; use(k); if (never) wipe(k); }
void three(void) { unsigned char k[48]; use(k); use(k); wipe(k); }
C
  cat >calls.c <<'C'
#include <string.h>
extern void use(void *);
struct key { unsigned char k[64]; };
__attribute__((noinline)) void clear(struct key *s) { memset(s, 0, sizeof *s); }
__attribute__((noinline)) static void scrub(void *p, size_t n) { memset(p, 0, n); }
void one(void) { struct key s; use(&s); clear(&s); }
void two(void) { struct key s; use(&s); use(&s); clear(&s); }
int three(int x) {
  struct key s;
  use(&s);
  if (x) { scrub(&s, sizeof s); return 1; }
  use(&x);
  scrub(&s, sizeof s);
  return 0;
}
C
  {
    printf '#include <string.h>\nextern void use(void *);\nstruct state {'
    for n in {1..24}; do printf ' unsigned char k%s[16]; int n%s;' "$n" "$n"; done
    printf ' };\n__attribute__((noinline)) static void last(struct state *s) { memset(s, 0, sizeof *s); }\n'
    printf 'void clear(struct state *s) {'
    for n in {1..24}; do printf ' memset(s->k%s, 0, 16);' "$n"; done
    printf ' last(s); }\n'
    for f in one two three; do printf 'void %s(void) { struct state s; use(&s); clear(&s); }\n' "$f"; done
  } >inlining.c
  cat >exits.c <<'C'
#include <string.h>
extern int step(void *, int);
int f(int x) {
  unsigned char k[64];
  if (step(k, 1)) { memset(k, 0, sizeof k); return 3; }
  if (step(k, 2)) { memset(k, 0, sizeof k); return 4; }
  step(k, 3);
  memset(k, 0, sizeof k);
  return x;
}
C
  cat >length.c <<'C'
#include <string.h>
extern void use(void *);
void f(unsigned char *p) { use(p); memset(p, 0, 88); }
C
  cat >copy.c <<'C'
#define _GNU_SOURCE
#include <string.h>
extern void use(void *);
struct key { unsigned char k[96]; };
static const struct key zeros;
void copy(void) { struct key s; use(&s); memcpy(&s, &zeros, sizeof s); }
void assign(void) { struct key s; use(&s); s = zeros; }
void literal(void) { struct key s; use(&s); s = (struct key){{0}}; }
void *chained(unsigned char *p) { use(p); return mempcpy(p, &zeros, sizeof zeros); }
void tail(void) { unsigned char k[33]; use(k); memcpy(k, &zeros, sizeof k); }
C
  cat >tested.c <<'C'
#include <string.h>
extern void fetch(void *), send(void *);
int f(int x) {
  unsigned char k[96];
  fetch(k);
  if (x) { memset(k, 0, sizeof k); return 1; }
  send(k);
  memset(k, 0, sizeof k);
  return 0;
}
C
  cat >aside.c <<'C'
#include <stdlib.h>
#include <string.h>
extern void out_of_memory(void);
void *get(size_t n, int clear) {
  void *p = malloc(n);
  if (!p) out_of_memory();
  if (clear) memset(p, 0, n);
  return p;
}
C
  cat >loops.c <<'C'
extern void use(void *);
struct part { char c; unsigned char k[31]; int n; };
int ends(int x) {
  for (int t = 0; t < 2; t++) {
    unsigned char k[64];
    use(k);
    if (x) { for (int i = 0; i < 64; i++) k[i] = 0; return 1; }
    use(&x);
    for (int i = 0; i < 64; i++) k[i] = 0;
  }
  return 0;
}
void member(void) { struct part s; use(&s); for (int i = 0; i < 31; i++) s.k[i] = 0; }
void grid(void) { int m[4][8]; use(m); for (int i = 0; i < 4; i++) for (int j = 0; j < 8; j++) m[i][j] = 0; }
void columns(void) { int m[2][64]; use(m); for (int i = 0; i < 64; i++) for (int j = 0; j < 2; j++) m[j][i] = 0; }
void first(int n) { int m[2][64]; use(m); for (int i = 0; i < n; i++) for (int j = 0; j < 2; j++) m[j][i] = 0; }
void some(int n) { unsigned char k[40]; use(k); for (int i = 0; i < n; i++) k[i] = 0; }
C
  cat >pairs.c <<'C'
#include <string.h>
#include <strings.h>
extern void use(void *);
static int never;
static const unsigned char zeros[64];
void first(void) { unsigned char k[64], s[32]; use(k); use(s); if (never) memset(s, 0, sizeof s); memset(k, 0, sizeof k); }
void second(void) { unsigned char k[64], s[32]; use(k); use(s); memset(k, 0, sizeof k); if (never) memset(s, 0, sizeof s); }
void call(void) { unsigned char k[64], s[32]; use(k); use(s); if (never) bzero(s, sizeof s); bzero(k, sizeof k); }
void copy(void) { unsigned char k[64], s[32]; use(k); use(s); if (never) memcpy(s, zeros, sizeof s); memcpy(k, zeros, sizeof k); }
void loop(void) {
  unsigned char k[64], s[32];
  use(k);
  use(s);
  if (never) for (int i = 0; i < 32; i++) s[i] = 0;
  for (int i = 0; i < 64; i++) k[i] = 0;
}
void mixed(int c) { unsigned char k[64], s[32]; use(k); use(s); memset(s, c, sizeof s); memset(k, 0, sizeof k); }
C
  cat >cxx.cpp <<'C'
#include <cstring>
void use(void *);
struct Key {
  unsigned char k[48];
  Key() { use(k); }
  ~Key() { std::memset(k, 0, sizeof k); }
};
template <unsigned N> struct Sized {
  unsigned char k[N];
  Sized() { use(k); }
  ~Sized() { std::memset(k, 0, N); }
};
struct Secret {
  unsigned char k[64];
  Secret();
  ~Secret();
};
__attribute__((noinline)) Secret::~Secret() { std::memset(k, 0, sizeof k); }
void f() { Key k; use(&k); }
void g() { Sized<32> a; use(&a); Sized<100> b; use(&b); }
void h() { Sized<32> a; use(&a); }
int i(int x) { Secret s; if (x) return 1; use(&s); return 0; }
C
  cat >calloc.c <<'C'
#include <stdlib.h>
#include <string.h>
void *f(void) { char *p = malloc(64); if (p) memset(p, 0, 64); return p; }
C
  cat >fill.c <<'C'
#include <string.h>
extern void use(void *);
void f(int c) { unsigned char k[64]; use(k); memset(k, c, sizeof k); }
C
  cat >nothing.c <<'C'
extern void use(void *);
void f(void) { unsigned char k[64]; use(k); }
C
  cat >shortened.c <<'C'
#include <stdlib.h>
#include <string.h>
extern void use(void *);
int f(const char *q, const char *s) {
  char *p = malloc(64);
  int r;
  if (!p) return -1;
  use(p);
  memset(p, 0, 64);
  memcpy(p, q, 24);
  r = memcmp(p, s, 24);
  free(p);
  return r;
}
C
  cat >shortened-local.c <<'C'
#include <string.h>
extern void use(void *);
int f(const char *q) {
  unsigned char k[64];
  use(k);
  memset(k, 0, sizeof k);
  memcpy(k, q, 24);
  return k[3] * k[5];
}
C
}

# cell <name> <expected exit> <file> <options...>: vgpin-confirm alone
cell() {
  local name=$1 want=$2 file=$3 rc=0 given=()
  [ "$name" != refused ] || given=(--object knockout.o --record knockout.json)
  shift 3
  cells=$((cells + 1))
  python3 "$HERE/vgpin-confirm" --verbose --report "$name.json" ${given[@]+"${given[@]}"} -- "$COMPILER" "$@" "$file" -o never.o >"$name.log" 2>&1 || rc=$?
  if [ "$rc" -eq "$want" ]; then echo "ok   $TAG $name ($rc)"; else wrong "$TAG $name: exit $rc, expected $want"; cat "$name.log"; fi
  [ ! -e never.o ] || wrong "$TAG $name: it wrote the build's object"
}
says() { grep -q -- "$2" "$1" || { wrong "$TAG $1: no \"$2\""; cat "$1"; }; }
are() { # <report> <function> <list> <the verdicts of its entries there, in order>
  local got
  got=$(python3 -c 'import json, sys
print(*(s["verdict"] for s in json.load(open(sys.argv[1]))["sites"] if [s["function"], s["list"]] == sys.argv[2:]))' "$1" "$2" "$3")
  [ "$got" = "$4" ] || wrong "$TAG $1: $3 in $2 is \"$got\", expected \"$4\""
}
places() { # <report> <function with the wipe> <the functions it has to be in>
  local got
  got=$(python3 -c 'import json, sys
print(*sorted({p for s in json.load(open(sys.argv[1]))["sites"] if s["function"] == sys.argv[2] for p in s["places"]}))' "$1" "$2")
  [ "$got" = "$3" ] || wrong "$TAG $1: the wipe of $2 is in \"$got\", expected \"$3\""
}

# The compiler alone has to delete the wipe of kept.c, or the cell shows nothing.
stock_writes_none() { # <optimisation level>
  "$COMPILER" "$1" -c kept.c -o stock.o || { wrong "$TAG stock compile"; return; }
  if objdump -d --no-show-raw-insn stock.o | grep -E 'movaps|movups|movq +\$0x0|stos|memset' | grep -vq 'nop'; then
    wrong "$TAG $1: the stock compiler keeps the wipe of kept.c, so the cell shows nothing"
  fi
}

# A compiler that stands for the real one with a gap in its repair plugin: it compiles
# to assembly, drops the lines of one function that match a pattern, and assembles the
# rest. Not in the marked unit, which is what says that they should be there.
ZEROS='movaps|movups|mov[bwlq].\$0,|movw.%ax,|stos|memset'
losing() { # <file> <function> <pattern>
  { printf '#!/bin/bash\nREAL=%q FUNCTION=%q DROP=%q\n' "$COMPILER" "$2" "$3"
    cat <<'SH'
case " $* " in *' -c '*) ;; *) exec "$REAL" "$@" ;; esac
args=() out=
while [ $# -gt 0 ]; do
  case $1 in -c) args+=(-S) ;; -o) out=$2; shift ;; *) args+=("$1") ;; esac
  shift
done
t=$(mktemp -d) || exit
trap 'rm -rf "$t"' EXIT
"$REAL" "${args[@]}" -o "$t/all.s" || exit
[ "${WPIN_KNOCKOUT-}" != where ] || DROP='^no such line$'
F=$FUNCTION: D=$DROP awk '/^[A-Za-z_]/ { inside = index($0, ENVIRON["F"]) == 1 } !(inside && $0 ~ ENVIRON["D"])' \
  "$t/all.s" >"$t/less.s" && "$REAL" -c "$t/less.s" -o "$out"
SH
  } >"$1"
  chmod +x "$1"
}

wrap() { # <expected exit> <VG_PIN_CONFIRM> <args...>
  local want=$1 on=$2 rc=0
  shift 2
  cells=$((cells + 1))
  VG_PIN_CC=$COMPILER VG_PIN_CONFIRM=$on python3 "$HERE/vgpin-cc" "$@" >wrap.log 2>&1 || rc=$?
  if [ "$rc" -eq "$want" ]; then echo "ok   $TAG vgpin-cc, VG_PIN_CONFIRM=$on: $* ($rc)"
  else wrong "$TAG vgpin-cc, VG_PIN_CONFIRM=$on: $*: exit $rc, expected $want"; cat wrap.log; fi
}

SWITCHES='{"WPIN_BARRIER_CALLS":"1","WPIN_ZERO_COPY":"1","WPIN_BUFFER_BARRIER":"1"}'
run_family() { # <family> <compiler> <repair plugin> <knockout plugin>
  local family=$1 repair=$3 knockout=$4 major o
  COMPILER=$2 TAG=$2
  command -v "$COMPILER" >/dev/null || { echo "run-confirm-cells.sh: no $COMPILER" >&2; exit 3; }
  for p in "$repair" "$knockout"; do [ -s "$p" ] || { echo "run-confirm-cells.sh: no plugin at $p" >&2; exit 3; }; done
  major=$("$COMPILER" -dumpversion | cut -d. -f1)
  mkdir -p "$family" && cd "$family" || exit 3
  write_sources
  pins() { # <file> <plugin> <knockout plugin> [the pin's env]
    printf '{"schemaVersion":"vgpin-pins-v1","pins":[{"family":"%s","compilerMajor":%s,"plugin":"%s","sha256":"%s","knockoutPlugin":"%s","knockoutSha256":"%s","env":%s}]}\n' \
      "$family" "$major" "$2" "$(sha256sum "$2" | cut -d' ' -f1)" "$3" "$(sha256sum "$3" | cut -d' ' -f1)" \
      "${4:-$SWITCHES}" >"$1"
  }
  pins pins.json "$repair" "$knockout"
  pins bare.json "$repair" "$knockout" '{}'
  pins swapped.json "$knockout" "$knockout"
  export VGPIN_PINS=$PWD/pins.json

  for s in WPIN_KNOCKOUT wipe-knockout; do
    grep -q "$s" "$knockout" || wrong "$TAG the knockout build does not hold \"$s\", so its absence shows nothing"
    if grep -q "$s" "$repair"; then wrong "$TAG the repair plugin holds \"$s\""; fi
  done

  for o in -O2 -Os -O3; do stock_writes_none "$o"; done
  for o in -O0 -O2 -Os -O3; do cell "kept$o" 0 kept.c "$o" -c; done
  VGPIN_PINS=$PWD/bare.json
  cell pin-only 0 kept.c -O2 -c
  says pin-only.json '"confirmed"'
  VGPIN_PINS=$PWD/pins.json
  cell helper 0 helper.c -O2 -c
  places helper.json wipe 'one three two'
  places helper.json scrub 'five four'
  cell dead-caller 0 dead-caller.c -O2 -c
  places dead-caller.json wipe 'one three'
  for o in -O2 -Os; do cell "calls$o" 0 calls.c "$o" -c; done
  cell inlining 0 inlining.c -O2 -c
  for o in -O2 -Os; do cell "cxx$o" 0 cxx.cpp "$o" -c; done
  cell exits 0 exits.c -O2 -c
  cell length 0 length.c -O2 -c
  cell copy 0 copy.c -O2 -c
  for o in -O1 -O2 -Os; do cell "loops$o" 0 loops.c "$o" -c; done
  cell pairs 0 pairs.c -O2 -fno-builtin-bzero -c
  are pairs.json first pinned 'no-place confirmed'
  are pairs.json second pinned 'confirmed no-place'
  are pairs.json call barrierCalls 'no-place confirmed'
  are pairs.json copy zeroCopy 'no-place confirmed'
  are pairs.json loop bufferBarriers 'no-place confirmed'
  are pairs.json mixed barrierCalls 'variable-fill'
  are pairs.json mixed pinned 'confirmed'
  cell tested 0 tested.c -Os -c
  if "$COMPILER" -Oz -c nothing.c -o stock.o 2>/dev/null; then
    for f in exits tested; do cell "smallest-$f" 0 $f.c -Oz -c; done
  else
    echo "skip $TAG smallest: this compiler does not know the option"
  fi
  cell aside 0 aside.c -O2 -c
  cell checked 0 kept.c -O2 -D_FORTIFY_SOURCE=3 -c
  if "$COMPILER" -ftrivial-auto-var-init=zero -c nothing.c -o stock.o 2>/dev/null; then
    for f in kept exits; do cell "autoinit-$f" 0 $f.c -O2 -ftrivial-auto-var-init=zero -c; done
  else
    echo "skip $TAG autoinit: this compiler does not know the option"
  fi
  cell coverage 0 helper.c -O2 --coverage -c
  cell calloc 0 calloc.c -O2 -c
  says calloc.json '"confirmed"'
  cell fill 0 fill.c -O2 -c
  says fill.log '1 variable-fill'
  cell nothing 0 nothing.c -O2 -c
  cell shortened 0 shortened.c -O2 -c
  cell shortened-local 0 shortened-local.c -O2 -c
  cell lto 3 kept.c -O2 -flto -c
  cell asm 3 kept.c -O2 -S

  losing lost-two two "$ZEROS"
  losing lost-call two 'call.*clear'
  losing lost-assign assign "$ZEROS"
  losing lost-member member "$ZEROS"
  COMPILER=$PWD/lost-two cell lost 3 helper.c -O2 -c
  says lost.log 'in wipe.*: not-everywhere: in two it clears'
  COMPILER=$PWD/lost-call cell lost-call 3 calls.c -O2 -c
  says lost-call.log 'in clear.*: call-gone: two calls clear'
  COMPILER=$PWD/lost-assign cell lost-copy 3 copy.c -O2 -c
  says lost-copy.log 'zeroCopy.* in assign.*: no-zero-write'
  COMPILER=$PWD/lost-member cell lost-loop 3 loops.c -O2 -c
  says lost-loop.log 'bufferBarriers.* in member: no-zero-write'

  for on in 0 1; do
    rm -rf "files$on"
    mkdir "files$on"
    (cd "files$on" && cp ../kept.c .)
    cd "files$on" && wrap 0 "$on" -O2 -MMD -MF kept.d -save-temps=obj -c kept.c -o kept.o && rm -f wrap.log && cd ..
  done
  diff -r files0 files1 >/dev/null || wrong "$TAG VG_PIN_CONFIRM=1 changed a file of the build"
  [ -s files1/kept.d ] || wrong "$TAG no dependency file, so the comparison shows less"
  for f in --coverage -fsave-optimization-record; do wrap 0 1 -O2 $f -c kept.c -o named.o; done
  COMPILER=$PWD/lost-two wrap 0 0 -O2 -c helper.c -o lost.o
  [ -e lost.o ] || wrong "$TAG the object that lost a wipe is missing without the check"
  rm -f lost.o
  COMPILER=$PWD/lost-two wrap 3 1 -O2 -c helper.c -o lost.o
  [ ! -e lost.o ] || wrong "$TAG the object that lost a wipe was not withheld"
  VGPIN_PINS=$PWD/swapped.json
  wrap 3 0 -O2 -c kept.c -o swapped.o
  says wrap.log 'refusing to install'
  # And when it does run, what it writes is no repair record.
  WPIN_KNOCKOUT=none WPIN_SCOPE=module WPIN_OUT=$PWD/knockout.json \
    "$COMPILER" "$([ "$family" = clang ] && echo -fpass-plugin= || echo -fplugin=)$knockout" -O2 -c kept.c -o knockout.o 2>/dev/null
  VGPIN_PINS=$PWD/pins.json
  cell refused 3 kept.c -O2 -c
  cd "$LAB" || exit 3
}

[ -z "$CLANG" ] || run_family clang "$CC" "$(cd "$CLANG" && pwd)/libWipePin.so" "$CLANG/libWipeKnockout.so"
[ -z "$GCCP" ] || run_family gcc "$GCC" "$(cd "$GCCP" && pwd)/libWipePinGcc.so" "$GCCP/libWipeKnockoutGcc.so"
echo "$cells cell(s), $bad failure(s)"
[ "$cells" -gt 0 ] && [ "$bad" -eq 0 ] || exit 2
