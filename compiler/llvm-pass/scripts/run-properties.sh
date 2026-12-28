#!/bin/bash
# The measurement for three must-survive properties that had no fixture here:
# survive.audit-record (ir.required-callee), survive.bounds-check
# (ir.guarded-call configured with trap and sanitizer-handler symbols) and
# survive.input-validation (ir.dominating-call).
#
#   bash    compiler/llvm-pass/scripts/run-properties.sh      # produces records
#   python3 compiler/llvm-pass/scripts/check-properties.py    # grades them; 0 / 2 / 3
#
# Reads:   $IRCK_PROP_LAB/fixtures (written by tools/make-property-fixtures.sh)
# Writes:  $IRCK_PROP_LAB (default ~/vg-lab/llvm-pass-properties)
#            records/<cell>.json       the observer's record (via observe.sh)
#            objects/<cell>.o          the object compiled WITH the plugin
#            objects/<cell>.ref.o      the same compile WITHOUT it
#            refusals/<cell>.txt       exit code and stderr of a cell whose
#                                      configuration must be refused
# Decides: nothing. check-properties.py grades, including whether each .o is
#          byte-identical to its .ref.o.
#
# Its own lab, so it cannot overwrite the optimisation matrix's records. The
# plugin is the same build the matrix uses.
set -u

HERE=$(cd "$(dirname "$0")" && pwd)
LAB=${IRCK_PROP_LAB:-$HOME/vg-lab/llvm-pass-properties}
PLUGIN=${IRCK_PLUGIN:-$HOME/vg-build/llvm-pass/libIrCheckpoints.so}
CC=${IRCK_CC:-clang-18}
OBS="$HERE/observe.sh"

if [ ! -f "$PLUGIN" ]; then
  echo "run-properties.sh: no plugin at $PLUGIN" >&2
  exit 3
fi

IRCK_PROP_LAB="$LAB" bash "$HERE/../tools/make-property-fixtures.sh" >/dev/null || exit 3
FX="$LAB/fixtures"
rm -rf "$LAB/records" "$LAB/objects" "$LAB/refusals" "$LAB/snapshots"
mkdir -p "$LAB/records" "$LAB/objects" "$LAB/refusals"

fail=0

# cell VAR=VAL ... -- <cell-id> <fixture-dir> <source> <opt> [clang args...]
#
# Runs observe.sh with the plugin, then the identical compile without it, so
# that every record has a plugin-free object beside it. `env` rather than a
# prefix assignment, for the reason run-matrix.sh gives: a prefix on a shell
# function call persists in bash.
cell() {
  local envv=()
  while [ "$1" != "--" ]; do envv+=("$1"); shift; done
  shift
  local id=$1 dir=$2 src=$3 opt=$4
  shift 4
  env IRCK_LAB="$LAB" IRCK_PLUGIN="$PLUGIN" IRCK_CC="$CC" "${envv[@]}" \
      bash "$OBS" "$id" "$dir" "$src" "$opt" "$@" || fail=1
  "$CC" "$opt" -c "$dir/$src" -o "$LAB/objects/$id.ref.o" "$@" || fail=1
}

# refused VAR=VAL ... -- <cell-id> <fixture-dir> <source> <opt> [clang args...]
#
# A configuration the plugin must refuse to install. The compile still
# succeeds, no record is written, and observe.sh exits 3. All three facts are
# kept for the checker; this script does not decide whether they are right.
refused() {
  local envv=()
  while [ "$1" != "--" ]; do envv+=("$1"); shift; done
  shift
  local id=$1
  local err rc
  err=$(env IRCK_LAB="$LAB" IRCK_PLUGIN="$PLUGIN" IRCK_CC="$CC" "${envv[@]}" \
        bash "$OBS" "$@" 2>&1 >/dev/null)
  rc=$?
  { echo "rc=$rc"; printf '%s\n' "$err"; } > "$LAB/refusals/$id.txt"
}

LEVELS="-O0 -O1 -O2 -O3"

# --- survive.audit-record ----------------------------------------------------
AUDIT_SYMS="audit_emit,audit_record,audit_stub,audit_wrap"
audit() {  # audit <cell-stem> <subject> [clang args...]
  local stem=$1 subject=$2; shift 2
  for O in $LEVELS; do
    cell OBS_EXTRACTOR=ir.required-callee OBS_PROPERTY_ID=survive.audit-record \
         OBS_TARGET_FN="$subject" OBS_CONTROL_FN=audit_control \
         OBS_EFFECT_SYMBOLS="$AUDIT_SYMS" OBS_FIXTURE_REL=audit/target.c \
         -- "$stem$O" "$FX/audit" target.c "$O" "$@"
  done
}
audit audit-kept         audit_kept
audit audit-folded       audit_folded
audit audit-debug        audit_debug_only
audit audit-ndebug       audit_debug_only -DNDEBUG
audit audit-stubbed      audit_stubbed
audit audit-forwarded    audit_forwarded
audit audit-event        audit_with_event
audit audit-status       audit_folded_with_status

# Two subjects read by the wipe extractor, which is what the catalogue said not
# to do. The promoted event struct turns a deleted call into NOT_APPLICABLE: a
# wrong answer, kept as a measurement. The other one had a wrong answer until
# 2026-12-22 -- a surviving store of zero read as the effect, PRESENT -- and is
# kept because it now shows that store being left out: LOST.
for O in $LEVELS; do
  for pair in audit-event-as-wipe:audit_with_event audit-status-as-wipe:audit_folded_with_status; do
    cell OBS_EXTRACTOR=ir.wipe-effect OBS_PROPERTY_ID=survive.audit-record \
         OBS_TARGET_FN="${pair#*:}" OBS_CONTROL_FN=audit_control \
         OBS_EFFECT_SYMBOLS="$AUDIT_SYMS" OBS_FIXTURE_REL=audit/target.c \
         -- "${pair%%:*}$O" "$FX/audit" target.c "$O"
  done
done

# --- survive.bounds-check ----------------------------------------------------
TRAP_SYMS="llvm.trap,llvm.ubsantrap,__ubsan_handle_out_of_bounds,__ubsan_handle_out_of_bounds_abort"
bounds() {  # bounds <cell-stem> <subject> [clang args...]
  local stem=$1 subject=$2; shift 2
  for O in $LEVELS; do
    cell OBS_EXTRACTOR=ir.guarded-call OBS_PROPERTY_ID=survive.bounds-check \
         OBS_TARGET_FN="$subject" OBS_CONTROL_FN=bounds_control \
         OBS_EFFECT_SYMBOLS="$TRAP_SYMS" OBS_FIXTURE_REL=bounds/target.c \
         -- "$stem$O" "$FX/bounds" target.c "$O" "$@"
  done
}
bounds bounds-explicit-live    bounds_live
bounds bounds-explicit-folded  bounds_folded
bounds bounds-trap-live        bounds_san_live    -fsanitize=array-bounds -fsanitize-trap=array-bounds
bounds bounds-trap-folded      bounds_san_folded  -fsanitize=array-bounds -fsanitize-trap=array-bounds
bounds bounds-ubsan-live       bounds_san_live    -fsanitize=array-bounds
bounds bounds-ubsan-folded     bounds_san_folded  -fsanitize=array-bounds
bounds bounds-local-live       bounds_san_live    -fsanitize=bounds -fsanitize-trap=bounds
bounds bounds-local-folded     bounds_san_folded  -fsanitize=bounds -fsanitize-trap=bounds

# --- survive.input-validation --------------------------------------------------
VAL_SYMS="validate_input,validate_pure,validate_const"
validate() {  # validate <cell-stem> <subject> [clang args...]
  local stem=$1 subject=$2; shift 2
  for O in $LEVELS; do
    cell OBS_EXTRACTOR=ir.dominating-call OBS_PROPERTY_ID=survive.input-validation \
         OBS_TARGET_FN="$subject" OBS_CONTROL_FN=validate_control \
         OBS_NEGATIVE_CONTROL_FN=validate_negative_control \
         OBS_EFFECT_SYMBOLS="$VAL_SYMS" OBS_USE_SYMBOLS=consume_input \
         OBS_USE_ARG=0 OBS_VALIDATOR_ARG=0 OBS_FIXTURE_REL=validate/target.c \
         -- "$stem$O" "$FX/validate" target.c "$O" "$@"
  done
}
validate validate-positive      validated
validate validate-one-branch    validated_on_one_branch
validate validate-after-use     validated_after_use
validate validate-assert        validated_by_assert
validate validate-assert-ndebug validated_by_assert -DNDEBUG
validate validate-sunk          validated_then_sunk
validate validate-ignored       validated_ignored
validate validate-wrong-value   validated_wrong_value
validate validate-use-folded    validated_use_folded
validate validate-inlined       validated_inner
validate validate-dead-use      validated_dead_use

# The sunk subject read by a call-site count with the same symbols: the cell
# that shows presence and dominance disagreeing about one function.
for O in $LEVELS; do
  cell OBS_EXTRACTOR=ir.required-callee OBS_PROPERTY_ID=survive.input-validation \
       OBS_TARGET_FN=validated_then_sunk OBS_CONTROL_FN=validate_control \
       OBS_EFFECT_SYMBOLS="$VAL_SYMS" OBS_FIXTURE_REL=validate/target.c \
       -- "validate-sunk-as-count$O" "$FX/validate" target.c "$O"
done

# ============================================================================
# Positive controls. Each breaks one thing on purpose.
# ============================================================================

# Audit: an oracle pointed at a symbol nothing calls; a control whose call is
# removable; a subject that is not in the unit.
cell OBS_EXTRACTOR=ir.required-callee OBS_PROPERTY_ID=survive.audit-record \
     OBS_TARGET_FN=audit_kept OBS_CONTROL_FN=audit_control \
     OBS_EFFECT_SYMBOLS=no_such_audit_symbol OBS_FIXTURE_REL=audit/target.c \
     -- pc-audit-wrong-symbol-O2 "$FX/audit" target.c -O2
cell OBS_EXTRACTOR=ir.required-callee OBS_PROPERTY_ID=survive.audit-record \
     OBS_TARGET_FN=audit_kept OBS_CONTROL_FN=audit_folded \
     OBS_EFFECT_SYMBOLS="$AUDIT_SYMS" OBS_FIXTURE_REL=audit/target.c \
     -- pc-audit-broken-control-O2 "$FX/audit" target.c -O2
cell OBS_EXTRACTOR=ir.required-callee OBS_PROPERTY_ID=survive.audit-record \
     OBS_TARGET_FN=no_such_function OBS_CONTROL_FN=audit_control \
     OBS_EFFECT_SYMBOLS="$AUDIT_SYMS" OBS_FIXTURE_REL=audit/target.c \
     -- pc-audit-missing-subject-O2 "$FX/audit" target.c -O2

# Bounds: the same two breaks.
cell OBS_EXTRACTOR=ir.guarded-call OBS_PROPERTY_ID=survive.bounds-check \
     OBS_TARGET_FN=bounds_live OBS_CONTROL_FN=bounds_control \
     OBS_EFFECT_SYMBOLS=no_such_trap OBS_FIXTURE_REL=bounds/target.c \
     -- pc-bounds-wrong-symbol-O2 "$FX/bounds" target.c -O2
cell OBS_EXTRACTOR=ir.guarded-call OBS_PROPERTY_ID=survive.bounds-check \
     OBS_TARGET_FN=bounds_live OBS_CONTROL_FN=bounds_folded \
     OBS_EFFECT_SYMBOLS="$TRAP_SYMS" OBS_FIXTURE_REL=bounds/target.c \
     -- pc-bounds-broken-control-O2 "$FX/bounds" target.c -O2

# Validation. The first is the one the negative control exists for: decide
# dominance by block, and the negative control's validator-after-use reads as
# dominating -- and so does the subject's.
vcell() {  # vcell <cell-id> <subject> [VAR=VAL overrides...]
  local id=$1 subject=$2; shift 2
  cell OBS_EXTRACTOR=ir.dominating-call OBS_PROPERTY_ID=survive.input-validation \
       OBS_TARGET_FN="$subject" OBS_CONTROL_FN=validate_control \
       OBS_NEGATIVE_CONTROL_FN=validate_negative_control \
       OBS_EFFECT_SYMBOLS="$VAL_SYMS" OBS_USE_SYMBOLS=consume_input \
       OBS_USE_ARG=0 OBS_VALIDATOR_ARG=0 OBS_FIXTURE_REL=validate/target.c \
       "$@" -- "$id" "$FX/validate" target.c -O2
}
vcell pc-dom-by-block-O2          validated_after_use OBS_DOMINANCE_BY_BLOCK=1
vcell pc-dom-negative-dominated-O2 validated_after_use OBS_NEGATIVE_CONTROL_FN=validated
# A negative control that reads undominated only because its validator checks
# another value says nothing about the dominance query; it must not hold.
vcell pc-dom-negative-unbound-O2  validated OBS_NEGATIVE_CONTROL_FN=validated_wrong_value
vcell pc-dom-wrong-use-arg-O2     validated           OBS_USE_ARG=5
vcell pc-dom-wrong-validator-O2   validated           OBS_EFFECT_SYMBOLS=no_such_validator
vcell pc-dom-wrong-use-O2         validated           OBS_USE_SYMBOLS=no_such_use
vcell pc-dom-missing-subject-O2   no_such_function

# Configurations that must be refused: no negative control, an argument index
# that is not a number, no use symbol, and a negative control that is the
# positive one. Each must leave no record and make observe.sh exit 3.
refused OBS_EXTRACTOR=ir.dominating-call OBS_PROPERTY_ID=survive.input-validation \
        OBS_TARGET_FN=validated OBS_CONTROL_FN=validate_control \
        OBS_EFFECT_SYMBOLS="$VAL_SYMS" OBS_USE_SYMBOLS=consume_input \
        OBS_FIXTURE_REL=validate/target.c \
        -- pc-dom-no-negative-control-O2 "$FX/validate" target.c -O2
refused OBS_EXTRACTOR=ir.dominating-call OBS_PROPERTY_ID=survive.input-validation \
        OBS_TARGET_FN=validated OBS_CONTROL_FN=validate_control \
        OBS_NEGATIVE_CONTROL_FN=validate_negative_control \
        OBS_EFFECT_SYMBOLS="$VAL_SYMS" OBS_USE_SYMBOLS=consume_input \
        OBS_USE_ARG=first OBS_FIXTURE_REL=validate/target.c \
        -- pc-dom-bad-index-O2 "$FX/validate" target.c -O2
refused OBS_EXTRACTOR=ir.dominating-call OBS_PROPERTY_ID=survive.input-validation         OBS_TARGET_FN=validated OBS_CONTROL_FN=validate_control         OBS_NEGATIVE_CONTROL_FN=validate_negative_control         OBS_EFFECT_SYMBOLS="$VAL_SYMS" OBS_FIXTURE_REL=validate/target.c         -- pc-dom-no-use-symbols-O2 "$FX/validate" target.c -O2
refused OBS_EXTRACTOR=ir.dominating-call OBS_PROPERTY_ID=survive.input-validation         OBS_TARGET_FN=validated OBS_CONTROL_FN=validate_control         OBS_NEGATIVE_CONTROL_FN=validate_control         OBS_EFFECT_SYMBOLS="$VAL_SYMS" OBS_USE_SYMBOLS=consume_input         OBS_FIXTURE_REL=validate/target.c         -- pc-dom-negative-is-control-O2 "$FX/validate" target.c -O2

# --- the non-invasiveness comparison's own controls ------------------------------
# Two plugin-free compiles must agree, or identity with the plugin would mean
# nothing; and a real perturbation must change the object, or the comparison
# could not have failed.
for id in validate-sunk-O2 bounds-trap-live-O2 audit-folded-O2; do
  case $id in
    validate-*) d=validate; extra=() ;;
    bounds-*)   d=bounds;   extra=(-fsanitize=array-bounds -fsanitize-trap=array-bounds) ;;
    audit-*)    d=audit;    extra=() ;;
  esac
  "$CC" -O2 -c "$FX/$d/target.c" -o "$LAB/objects/$id.ref2.o" "${extra[@]}" || fail=1
done
"$CC" -O2 -mllvm -opt-bisect-limit=40 -c "$FX/validate/target.c" \
      -o "$LAB/objects/validate-sunk-O2.bisect.o" 2>/dev/null || fail=1

exit $fail
