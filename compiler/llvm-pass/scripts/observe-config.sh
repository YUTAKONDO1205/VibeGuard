#!/bin/bash
# One envelope cell: the same observation the optimisation matrix makes, taken
# under a named build configuration instead of only a named optimisation level.
#
#   observe-config.sh <cell-id> <fixture-dir> <source> <opt> <ndebug> <lto> <target> <freestanding>
#
#     ndebug        0 | 1                -- whether -DNDEBUG is on the command line
#     lto           none | full-prelink | thin-prelink | full-backend | thin-backend
#     target        host | arm-none-eabi | aarch64-none-elf
#     freestanding  0 | 1                -- whether -ffreestanding is on the command line
#
# Everything else comes from OBS_* in the environment, exactly as observe.sh
# wants it. Compile-stage cells are handed to observe.sh unchanged rather than
# reimplemented here, so the envelope measures the same compile the matrix does
# and the two cannot drift apart.
#
# This script decides nothing. It writes a key=value manifest next to the record
# so that build-envelope.py can say what configuration produced which reading --
# a record alone does not carry its own invocation, which is the whole gap the
# configuration envelope exists to close.
#
# A wipe is read twice (2026-12-22). The plugin's last checkpoint is the end of
# the IR optimiser, and the backend deletes a dead wipe after that, so a compile
# without LTO is also read in its machine code, by the reader the driver uses.
# That answer goes to machine/<cell>.json. It never changes this script's exit
# code: a missing second reading is a fact about the cell, and
# build-envelope.py writes it down as one.
#
# Exit codes follow interfaces.md section 7:
#   0  the observation happened and a record exists
#   1  the toolchain refused the invocation (UNSUPPORTED)
#   3  the toolchain accepted it and no record was written (BROKEN_MEASUREMENT)
#
# There is no fourth case, and in particular there is no path on which this
# script returns 0 without a record. The observer has a known failure mode in
# which a missing OBS_* leaves the plugin unregistered, the compiler exits 0, and
# nothing at all is measured; a wrapper that forwarded that 0 would report a
# build as checked that was never looked at.
set -u

CELL=${1:?cell id}
FIXTURE=${2:?fixture dir}
SRC=${3:?source file}
OPT=${4:?opt level}
NDEBUG=${5:?ndebug 0|1}
LTO=${6:?lto mode}
TARGET=${7:?target}
FREESTANDING=${8:?freestanding 0|1}

HERE=$(cd "$(dirname "$0")" && pwd)
LAB=${IRCK_LAB:-$HOME/vg-lab/llvm-pass}
PLUGIN=${IRCK_PLUGIN:-$HOME/vg-build/llvm-pass/libIrCheckpoints.so}
CC=${IRCK_CC:-clang-18}
NODE=${IRCK_NODE:-node}
WIPE_READER=${IRCK_WIPE_READER:-$HERE/../../driver/tools/observe-wipe.mjs}
ARM_SYSROOT=${IRCK_ARM_SYSROOT:-$HOME/vg-lab/toolchains/gcc-arm-none-eabi-10.3-2021.10/arm-none-eabi}

mkdir -p "$LAB/cells" "$LAB/records" "$LAB/objects" "$LAB/stderr" "$LAB/machine"

RECORD="$LAB/records/$CELL.json"
ERRFILE="$LAB/stderr/$CELL.txt"
MANIFEST="$LAB/cells/$CELL.kv"
MACHINE="$LAB/machine/$CELL.json"

rm -f "$RECORD" "$ERRFILE" "$MACHINE"

# Paths that leave this script are relative or tilde-shortened. The lab lives
# under a home directory whose name is not this repository's business, and
# check-matrix.py already fails a record that carries an absolute path.
#
# The lab is replaced FIRST (2026-12-07). The lab normally lives under $HOME, and
# with the home replacement first the lab's own path had already become ~/... by
# the time the second expression looked for it, so <lab> was never written and the
# lab's directory name leaked into every stderr excerpt.
sanitise() { sed -e "s#$LAB#<lab>#g" -e "s#$HOME#~#g"; }

# --- turn the configuration into command-line arguments ----------------------
EXTRA=()
[ "$NDEBUG" = "1" ] && EXTRA+=(-DNDEBUG)
[ "$FREESTANDING" = "1" ] && EXTRA+=(-ffreestanding)

case "$TARGET" in
  host) ;;
  arm-none-eabi)
    EXTRA+=(--target=arm-none-eabi -mcpu=cortex-m4 -mthumb -mfloat-abi=soft
            --sysroot="$ARM_SYSROOT")
    ;;
  aarch64-none-elf)
    # No sysroot is shipped for this one. It is in the sweep so that the answer
    # to "does the envelope cover aarch64" is a recorded refusal rather than an
    # absence someone can read as a pass.
    EXTRA+=(--target=aarch64-none-elf)
    ;;
  *) echo "observe-config.sh: $CELL: unknown target $TARGET" >&2; exit 1 ;;
esac

LTO_COMPILE=()
STAGE=compile
case "$LTO" in
  none) ;;
  full-prelink) LTO_COMPILE+=(-flto) ;;
  thin-prelink) LTO_COMPILE+=(-flto=thin) ;;
  full-backend) LTO_COMPILE+=(-flto);      STAGE=link ;;
  thin-backend) LTO_COMPILE+=(-flto=thin); STAGE=link ;;
  *) echo "observe-config.sh: $CELL: unknown lto mode $LTO" >&2; exit 1 ;;
esac
EXTRA+=("${LTO_COMPILE[@]+"${LTO_COMPILE[@]}"}")

PLUGIN_SHA=absent
[ -f "$PLUGIN" ] && PLUGIN_SHA=$(sha256sum "$PLUGIN" | cut -d' ' -f1)

emit_manifest() { # rc
  {
    echo "cellId=$CELL"
    echo "subject=${CELL_SUBJECT:-unnamed}"
    echo "propertyId=${OBS_PROPERTY_ID:-unnamed}"
    echo "extractor=${OBS_EXTRACTOR:-ir.wipe-effect}"
    echo "subjectUnit=${OBS_TARGET_FN:-}"
    echo "controlUnit=${OBS_CONTROL_FN:-}"
    echo "opt=$OPT"
    echo "ndebug=$NDEBUG"
    echo "lto=$LTO"
    echo "source=$SRC"
    echo "target=$TARGET"
    echo "freestanding=$FREESTANDING"
    echo "stage=$STAGE"
    echo "cc=$CC"
    echo "rc=$1"
    echo "pluginSha256=$PLUGIN_SHA"
    echo "expectedBroken=${CELL_EXPECTED_BROKEN:-0}"
    echo "expectedBrokenReason=${CELL_EXPECTED_BROKEN_REASON:-}"
    if [ -s "$RECORD" ]; then echo "record=records/$CELL.json"; else echo "record="; fi
    if [ -s "$MACHINE" ]; then echo "machine=machine/$CELL.json"; else echo "machine="; fi
    printf 'extraArgsB64=%s\n' \
      "$(printf '%s\n' "${EXTRA[@]+"${EXTRA[@]}"}" | sanitise | base64 -w0)"
    printf 'stderrB64=%s\n' \
      "$( [ -s "$ERRFILE" ] && head -c 2000 "$ERRFILE" | sanitise | base64 -w0 )"
  } > "$MANIFEST"
}

finish() { # rc
  emit_manifest "$1"
  exit "$1"
}

# --- compile-stage cells: hand straight to observe.sh ------------------------
if [ "$STAGE" = "compile" ]; then
  bash "$HERE/observe.sh" "$CELL" "$FIXTURE" "$SRC" "$OPT" \
       "${EXTRA[@]+"${EXTRA[@]}"}" > /dev/null 2> "$ERRFILE"
  rc=$?
  # observe.sh already distinguishes 1 from 3; anything else is a wrapper bug and
  # must not be laundered into a pass.
  case $rc in
    0|1|3) ;;
    *) rc=3 ;;
  esac
  if [ $rc -eq 0 ] && [ ! -s "$RECORD" ]; then rc=3; fi
  # Its exit code is the reading (0 present, 2 lost, 3 no answer), and all three
  # come with a JSON answer. No answer at all leaves the file empty.
  if [ $rc -eq 0 ] && [ "$LTO" = "none" ] && [ "${OBS_EXTRACTOR:-ir.wipe-effect}" = "ir.wipe-effect" ]; then
    "$NODE" "$WIPE_READER" --compiler "$CC" --source "$FIXTURE/$SRC" \
            --function "$OBS_TARGET_FN" --expect-control "$OBS_CONTROL_FN" \
            -- "$OPT" "${EXTRA[@]+"${EXTRA[@]}"}" > "$MACHINE" 2>> "$ERRFILE" || true
  fi
  finish $rc
fi

# --- link-stage cells: the LTO backend ---------------------------------------
# The bitcode is compiled WITHOUT the plugin on purpose. If the compile step
# loaded it, the compile would write the record and the link would find nothing
# to overwrite -- and this cell would report a pre-link reading under a
# backend label, which is the exact false attribution the LTO axis exists to
# avoid. Compiling clean means any record found afterwards can only have come
# from the linker, and build-envelope.py checks the module identifier to say so.
BC="$LAB/objects/$CELL.d"
rm -rf "$BC"; mkdir -p "$BC"
: > "$ERRFILE"

# opaque.c is compiled WITHOUT the LTO flags, into a native object (2026-12-07).
# Its whole job is in its name: it holds the effect functions (deny_and_abort,
# get_secret, consume ...) in a translation unit the optimiser cannot see into,
# so that a call to them is a call and a buffer handed to them is materialised.
# Handed to the linker as bitcode it stops being opaque -- the backend imports and
# inlines deny_and_abort, the effect is still executed but no longer a CALL, and
# the reading measures LTO dissolving the fixture's precondition instead of LTO
# acting on the property. That is what the first backend run after the observer
# began reaching the backend showed: the control read 0 effect sites under thin
# -O2. main.c and the subject stay bitcode, so cross-module inlining of the
# subject into main -- the thing the LTO axis exists to see -- still happens.
for unit in main.c opaque.c "$SRC"; do
  [ -f "$FIXTURE/$unit" ] || continue
  if [ "$unit" = "opaque.c" ]; then
    "$CC" "$OPT" -c "$FIXTURE/$unit" -o "$BC/${unit%.c}.o" \
          $( [ "$NDEBUG" = "1" ] && echo -DNDEBUG ) >> "$ERRFILE" 2>&1 || finish 1
  else
    "$CC" "$OPT" -c "$FIXTURE/$unit" -o "$BC/${unit%.c}.o" \
          "${EXTRA[@]+"${EXTRA[@]}"}" >> "$ERRFILE" 2>&1 || finish 1
  fi
done

# The control is exported (2026-12-07). Whole-program LTO internalises every
# symbol nothing outside the link needs, inlines the control into main and
# deletes it, and a control whose unit is gone cannot hold -- check-envelope.py
# reported exactly that for every full-backend -O2 cell. Exporting it keeps its
# definition, which is what the control has in every compile-stage cell, where
# it has external linkage. The SUBJECT is not exported: its being inlined away is
# the LTO effect under measurement, and the verdict logic has words for it
# (unit-absent-effect-carried / unit-absent-effect-gone).
LINK_ARGS=("$OPT" "${EXTRA[@]+"${EXTRA[@]}"}" -fuse-ld=lld
           "-Wl,--load-pass-plugin=$PLUGIN")
[ -n "${OBS_CONTROL_FN:-}" ] && LINK_ARGS+=("-Wl,--export-dynamic-symbol=$OBS_CONTROL_FN")
# The observer keeps one recorder per process. A parallel ThinLTO backend would
# have several modules writing into it at once, so the job count is pinned to
# one; a cell that cannot pin it is not measured at all.
[ "$LTO" = "thin-backend" ] && LINK_ARGS+=(-Wl,--thinlto-jobs=1)

rm -f "$RECORD"
mkdir -p "$LAB/snapshots/$CELL"
export OBS_OUT="$RECORD"
export OBS_SNAPSHOT_DIR="$LAB/snapshots/$CELL"
export SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:-1700000000}
# The subject's object is linked FIRST, on purpose (2026-12-07). The linker runs a
# ThinLTO backend per module, the plugin's registration runs once per backend,
# and every module therefore gets a session of its own writing to the one
# OBS_OUT. Only the module that holds the subject's definition may write (the
# backend pre-opt checkpoint selects it); if that gate ever stopped working, every
# module would write and the LAST one linked would be the record left behind.
# With the glob order (main.o, opaque.o, target.o) the last one was the subject's,
# so a broken gate produced a correct-looking record -- measured: a mutant with the
# gate removed passed check-envelope.py. Subject first means a broken gate leaves
# a record about main.o, which build-envelope.py refuses by module identifier.
SUBJ_OBJ="$BC/${SRC%.c}.o"
OTHER_OBJS=()
for o in "$BC"/*.o; do [ "$o" = "$SUBJ_OBJ" ] || OTHER_OBJS+=("$o"); done
"$CC" "${LINK_ARGS[@]}" "$SUBJ_OBJ" "${OTHER_OBJS[@]+"${OTHER_OBJS[@]}"}" -o "$BC/a.out" >> "$ERRFILE" 2>&1
rc=$?
if [ $rc -ne 0 ]; then finish 1; fi
if [ ! -s "$RECORD" ]; then
  echo "observe-config.sh: $CELL: the link succeeded and no record was written" >> "$ERRFILE"
  finish 3
fi
finish 0
