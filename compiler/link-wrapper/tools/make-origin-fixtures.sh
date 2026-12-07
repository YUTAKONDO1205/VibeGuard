#!/bin/bash
# Capture the link maps and input traces that the origin checks are tested on.
#
#   VG_LINK_LAB=<dir> bash tools/make-origin-fixtures.sh
#
# Writes only testdata/org-*. It is a separate script from make-fixtures.sh on
# purpose: re-running that one rewrites the neg/pos/arc/scr captures, and on a
# machine whose default GCC has moved since they were taken (13 then, 14 on the
# machine this was written on) every one of them would change for a reason
# that has nothing to do with origins.
#
# Real output only, for the reason make-fixtures.sh gives: a hand-written map
# agrees with the parser by construction.
#
# Needs clang-18, ld.lld and ld.bfd, and FAILS if any is missing rather than
# leaving the previous captures in place for the next reader to trust.
set -u

LAB=${VG_LINK_LAB:-$HOME/vg-lab/link-integrity}/origin
HERE=$(cd "$(dirname "$0")" && pwd)
OUT=$HERE/../testdata
CC=${CC:-clang-18}

for tool in "$CC" ld.lld ld.bfd ar; do
  command -v "$tool" >/dev/null 2>&1 || { echo "FAIL: $tool not found; this script does not fall back" >&2; exit 1; }
done

rm -rf "$LAB"
mkdir -p "$LAB"/{vendor,vendor-so,pinned,pinned-nofoo,rogue,gen} "$OUT"
cd "$LAB" || exit 1

# ── crypto: the approved implementation is an archive, libapproved.a ─────────
cat > aes.c <<'EOF'
int aes_encrypt(int x) { return x ^ 0x5a; }
int aes_decrypt(int x) { return x ^ 0x5a; }
EOF
# CONTROL for symbolProviders: a symbol whose provider is known. It lives in a
# member of its own, so it is pulled in whether or not aes.o is.
echo 'int approved_selftest(void) { return 42; }' > selftest.c
cat > app.c <<'EOF'
extern int aes_encrypt(int); extern int approved_selftest(void);
int main(void) { return aes_encrypt(1) + approved_selftest(); }
EOF
# The app's own object defines aes_encrypt, so the archive member that should
# have provided it is never extracted. Nothing in the link fails.
cat > shadow.c <<'EOF'
extern int approved_selftest(void);
int aes_encrypt(int x) { return x + 1; }
int main(void) { return aes_encrypt(1) + approved_selftest(); }
EOF
# A static copy beside the approved one: two definitions of one name.
cat > twin.c <<'EOF'
extern int aes_decrypt(int); extern int approved_selftest(void);
__attribute__((noinline)) static int aes_encrypt(int x) { return x + 1; }
int main(int c, char **v) { (void)v; return aes_encrypt(c) + aes_decrypt(c) + approved_selftest(); }
EOF
# The same, without noinline. At -O2 the static copy is inlined into main and
# leaves no symbol, so the map attributes nothing to it. Captured because it is
# the case this check cannot see, not because it passes.
cat > inlined.c <<'EOF'
extern int aes_decrypt(int); extern int approved_selftest(void);
static int aes_encrypt(int x) { return x + 1; }
int main(int c, char **v) { (void)v; return aes_encrypt(c) + aes_decrypt(c) + approved_selftest(); }
EOF

# ── generated code ───────────────────────────────────────────────────────────
# The generator: one line `name value` in, one function out. Its output is the
# permitted origin of every definition in gen/gen_table.o.
cat > gen/gen.sh <<'EOF'
#!/bin/sh
while read -r name value; do
  [ -n "$name" ] && printf 'int gen_%s(void) { return %s; }\n' "$name" "$value"
done
EOF
printf 'alpha 1\nbeta 2\n' > gen/table.def
printf 'ctl 7\n' > gen/ctl.def
sh gen/gen.sh < gen/table.def > gen/gen_table.c
sh gen/gen.sh < gen/ctl.def > gen/gen_ctl.c
cat > genapp.c <<'EOF'
extern int gen_alpha(void); extern int gen_beta(void); extern int gen_ctl(void);
int main(void) { return gen_alpha() + gen_beta() + gen_ctl(); }
EOF

# ── pinned libraries ─────────────────────────────────────────────────────────
echo 'int pin_fn(int x) { return x - 1; }' > pin.c
echo 'int pin_fn(int x) { return x - 2; }' > rogue/pin.c
echo 'int foo_fn(int x) { return x * 3; }' > foo.c
echo 'int foo_fn(int x) { return x * 4; }' > rogue/foo.c
cat > pinapp.c <<'EOF'
extern int foo_fn(int); extern int pin_fn(int); extern int approved_selftest(void);
int main(void) { return foo_fn(2) + pin_fn(3) + approved_selftest(); }
EOF

set -e
for u in aes selftest app shadow twin inlined genapp pin pinapp; do "$CC" -c -O2 -fPIC "$u.c" -o "$u.o"; done
for u in gen_table gen_ctl; do "$CC" -c -O2 -fPIC "gen/$u.c" -o "gen/$u.o"; done
"$CC" -c -O2 -fPIC rogue/pin.c -o rogue/pin.o
ar rcs vendor/libapproved.a aes.o selftest.o
ar rcs pinned/libpin.a pin.o
cp pinned/libpin.a pinned-nofoo/libpin.a
(cd rogue && ar rcs libpin.a pin.o)   # same member name, pin.o, different bytes
"$CC" -shared -fPIC foo.c -o pinned/libfoo.so
"$CC" -shared -fPIC rogue/foo.c -o rogue/libfoo.so
"$CC" -shared -fPIC aes.c selftest.c -o vendor-so/libapproved.so
set +e

n=0
capture() { # name linker [env...] -- link arguments
  local name=$1 ld=$2; shift 2
  local envs=()
  while [ "$1" != "--" ]; do envs+=("$1"); shift; done
  shift
  env "${envs[@]}" "$CC" "-fuse-ld=$ld" "-Wl,-Map=$name.map" -Wl,-t "$@" -o "$name.bin" > "$name.t" 2> "$name.err" || {
    echo "FAIL: link $name" >&2; cat "$name.err" >&2; exit 1; }
  if [ -s "$name.err" ]; then echo "FAIL: link $name wrote to stderr" >&2; cat "$name.err" >&2; exit 1; fi
  cp "$name.map" "$OUT/$name.map.txt"; cp "$name.t" "$OUT/$name.trace"; n=$((n + 2))
  if [ "$ld" = lld ]; then head -c 64 "$name.bin" | xxd -p -c 32 > "$OUT/$name.elfhdr.hex"; n=$((n + 1)); fi
  printf '   %-22s %-4s map=%s trace=%s\n' "$name" "$ld" "$(wc -c < "$name.map")" "$(wc -l < "$name.t")"
}

echo "== links =="
capture org-crypto-ok       lld -- app.o -Lvendor -lapproved
capture org-crypto-shadow   lld -- shadow.o -Lvendor -lapproved
capture org-crypto-twin     lld -- twin.o -Lvendor -lapproved
capture org-crypto-inlined  lld -- inlined.o -Lvendor -lapproved
capture org-crypto-shared   lld -- app.o -Lvendor-so -lapproved
capture org-crypto-bfd      bfd -- app.o -Lvendor -lapproved
capture org-gen-ok          lld -- genapp.o gen/gen_table.o gen/gen_ctl.o
capture org-pins-ok         lld -- pinapp.o -Lvendor -Lpinned -lapproved -lpin -lfoo
# The command line names pinned-nofoo, which has no libfoo.so. LIBRARY_PATH,
# which the wrapper's command line never shows, supplies one from rogue/.
capture org-pins-libpath    lld LIBRARY_PATH=rogue -- pinapp.o -Lvendor -Lpinned-nofoo -lapproved -lpin -lfoo
capture org-pins-ok-bfd     bfd -- pinapp.o -Lvendor -Lpinned -lapproved -lpin -lfoo

echo "captured=$n"
if [ "$n" -eq 0 ]; then echo "FAIL: nothing captured" >&2; exit 1; fi

if grep -qE '/(home|Users|root)/|/mnt/[a-z]/' "$OUT"/org-*.map.txt "$OUT"/org-*.trace; then
  echo "FAIL: an account-shaped path reached the captured testdata" >&2
  exit 1
fi
echo "ok: no account-shaped path in the captures"
