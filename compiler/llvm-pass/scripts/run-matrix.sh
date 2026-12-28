#!/bin/bash
# The whole measurement: every cell, including the ones whose job is to fail.
#
# Run from anywhere:
#   bash compiler/llvm-pass/scripts/run-matrix.sh
#
# Reads:   $IRCK_LAB/fixtures (written by tools/make-fixtures.sh)
# Writes:  $IRCK_LAB (default ~/vg-lab/llvm-pass) -- records/, snapshots/, and
#          objects/: <cell>.o compiled with the plugin, <cell>.ref.o without it
# Decides: nothing. check-matrix.py does that, so the thing that produces the
#          number is not the thing that grades it.
set -u

HERE=$(cd "$(dirname "$0")" && pwd)
LAB=${IRCK_LAB:-$HOME/vg-lab/llvm-pass}
CC=${IRCK_CC:-clang-18}
OBS="$HERE/observe.sh"

# The fixtures are written into the lab rather than kept beside this script: a
# measurement input under compiler/ is a boundary violation, and the guard fails
# the build on one. Generating them here also means a run cannot silently use a
# stale or hand-edited copy -- whatever is in tools/make-fixtures.sh is what was
# measured.
bash "$HERE/../tools/make-fixtures.sh" >/dev/null
FX="$LAB/fixtures"

WIPE_SYMS="llvm.memset,memset,explicit_bzero,bzero,__memset_chk,memset_s"

fail=0

# cell VAR=VAL ... -- <cell-id> <fixture-dir> <source> <opt> [clang args...]
#
# The environment goes through `env` rather than as a prefix on a shell function
# call: a prefix assignment in front of a function persists in the calling shell
# in bash, which would leak one cell's configuration into the next -- and the
# cells that exist to be broken are exactly the ones whose configuration must
# not leak.
cell() {
  local envv=()
  while [ "$1" != "--" ]; do envv+=("$1"); shift; done
  shift
  # In seconds of processor time. The longest cell takes about a fifth of it with a
  # plugin that was built without optimisation; one that is over it leaves no record.
  (ulimit -t 60; env "${envv[@]}" bash "$OBS" "$@") || fail=1
  # The same compile without the plugin. The observer reads the module and keeps
  # handles into it, and the only proof that it changes nothing is that the
  # object comes out the same.
  local id=$1 dir=$2 src=$3 opt=$4
  shift 4
  "$CC" "$opt" -c "$dir/$src" -o "$LAB/objects/$id.ref.o" "$@" || fail=1
}

# --- must-survive, secure erasure -------------------------------------------
# The subject's wipe is a dead store; the control's is observable. Four
# optimisation levels, because a property observed to survive -O1 has not been
# observed to survive -O3.
for O in -O0 -O1 -O2 -O3; do
  cell OBS_EXTRACTOR=ir.wipe-effect \
       OBS_PROPERTY_ID=erasure.wipe \
       OBS_TARGET_FN=handle_request \
       OBS_CONTROL_FN=wipe_kept \
       OBS_EFFECT_SYMBOLS="$WIPE_SYMS" \
       OBS_FIXTURE_REL=erasure/target.c \
       -- "erasure${O}" "$FX/erasure" target.c "$O"
done

# --- LOST against NOT_APPLICABLE, from identical source ----------------------
# Same bytes, one -D apart. The effect count goes 1 -> 0 in both.
for O in -O0 -O2; do
  cell OBS_EXTRACTOR=ir.wipe-effect \
       OBS_PROPERTY_ID=promotion.wipe \
       OBS_TARGET_FN=use_token \
       OBS_CONTROL_FN=wipe_out \
       OBS_EFFECT_SYMBOLS="$WIPE_SYMS" \
       OBS_FIXTURE_REL=promotion/token.c \
       -- "promotion-escape-off${O}" "$FX/promotion" token.c "$O"

  cell OBS_EXTRACTOR=ir.wipe-effect \
       OBS_PROPERTY_ID=promotion.wipe \
       OBS_TARGET_FN=use_token \
       OBS_CONTROL_FN=wipe_out \
       OBS_EFFECT_SYMBOLS="$WIPE_SYMS" \
       OBS_FIXTURE_REL=promotion/token.c \
       -- "promotion-escape-on${O}" "$FX/promotion" token.c "$O" -DOBS_FIXTURE_ESCAPE
done

# --- a same-sized bystander must not vouch for the subject ---------------------
for O in -O0 -O2; do
  cell OBS_EXTRACTOR=ir.wipe-effect        OBS_PROPERTY_ID=promotion.wipe        OBS_TARGET_FN=use_token        OBS_CONTROL_FN=wipe_out        OBS_EFFECT_SYMBOLS="$WIPE_SYMS"        OBS_FIXTURE_REL=promotion-decoy/token.c        -- "promotion-decoy${O}" "$FX/promotion-decoy" token.c "$O"
done

# --- NOT_APPLICABLE by the unit disappearing --------------------------------
for O in -O0 -O2; do
  cell OBS_EXTRACTOR=ir.wipe-effect \
       OBS_PROPERTY_ID=inlined.wipe \
       OBS_TARGET_FN=scrub_and_report \
       OBS_CONTROL_FN=wipe_out \
       OBS_EFFECT_SYMBOLS="$WIPE_SYMS" \
       OBS_FIXTURE_REL=inlined/target.c \
       -- "inlined${O}" "$FX/inlined" target.c "$O"
done

# --- the unit disappears AND the effect goes with it ---------------------------
# The pair that separates "the question changed" from "the answer is no". Both
# cells lose the subject unit to the inliner; only one still performs the wipe.
for O in -O0 -O2; do
  cell OBS_EXTRACTOR=ir.wipe-effect        OBS_PROPERTY_ID=inlined.wipe        OBS_TARGET_FN=scrub_and_report        OBS_CONTROL_FN=wipe_out        OBS_EFFECT_SYMBOLS="$WIPE_SYMS"        OBS_FIXTURE_REL=inlined-removable/target.c        -- "inlined-removable${O}" "$FX/inlined-removable" target.c "$O"
done

# --- declaration residue: the naive oracle and the call-site oracle disagree --
for O in -O0 -O2; do
  cell OBS_EXTRACTOR=ir.wipe-effect \
       OBS_PROPERTY_ID=residue.wipe \
       OBS_TARGET_FN=handle_request \
       OBS_CONTROL_FN=wipe_kept \
       OBS_EFFECT_SYMBOLS="$WIPE_SYMS" \
       OBS_FIXTURE_REL=residue/target.c \
       -- "residue${O}" "$FX/residue" target.c "$O"
done

# --- must-survive, fail-closed branch ---------------------------------------
for O in -O0 -O2; do
  cell OBS_EXTRACTOR=ir.guarded-call \
       OBS_PROPERTY_ID=authz.failclosed \
       OBS_TARGET_FN=serve \
       OBS_CONTROL_FN=serve_control \
       OBS_EFFECT_SYMBOLS=deny_and_abort \
       OBS_FIXTURE_REL=authz/target.c \
       -- "authz-live${O}" "$FX/authz" target.c "$O"

  cell OBS_EXTRACTOR=ir.guarded-call \
       OBS_PROPERTY_ID=authz.failclosed \
       OBS_TARGET_FN=serve_folded \
       OBS_CONTROL_FN=serve_control \
       OBS_EFFECT_SYMBOLS=deny_and_abort \
       OBS_FIXTURE_REL=authz/target.c \
       -- "authz-folded${O}" "$FX/authz" target.c "$O"
done

# --- must-not-appear, at the IR checkpoints ---------------------------------
# Not the authoritative checkpoint for this kind -- that is the object, and this
# component does not read objects. properties.json says so rather than letting
# an IR-only reading stand in for one.
for O in -O0 -O2; do
  cell OBS_EXTRACTOR=ir.forbidden-callee \
       OBS_PROPERTY_ID=notappear.deny-path-call \
       OBS_TARGET_FN=serve_folded \
       OBS_CONTROL_FN=serve_control \
       OBS_EFFECT_SYMBOLS=deny_and_abort \
       OBS_FORBIDDEN_SYMBOLS=deny_and_abort \
       OBS_FIXTURE_REL=authz/target.c \
       -- "notappear${O}" "$FX/authz" target.c "$O"
done

# --- which zero write is the wipe ----------------------------------------------
# Four levels each: a dead wipe is erased above -O1, and one of eight bytes is a
# store above -O0.
scope() {  # [ARGS=...] scope <cell-stem> <subject> <control> [symbols]
  for O in ${LEVELS:--O0 -O1 -O2 -O3}; do
    cell OBS_EXTRACTOR=ir.wipe-effect \
         OBS_PROPERTY_ID=scope.wipe \
         OBS_TARGET_FN="$2" \
         OBS_CONTROL_FN="$3" \
         OBS_EFFECT_SYMBOLS="${4:-$WIPE_SYMS}" \
         OBS_FIXTURE_REL="scope/${SRC:-target.c}" \
         -- "scope-$1${O}" "$FX/scope" "${SRC:-target.c}" "$O" ${ARGS:-}
  done
}
scope bystander-scalar  bystander_scalar         wipe_kept
scope bystander-buffer  bystander_buffer         wipe_kept
scope status-out        status_through_a_pointer wipe_kept
scope initialiser       initialised_then_wiped   wipe_kept
scope lowered-kept      wiped_as_a_store         wipe_kept
scope word-control      initialised_then_wiped   wipe_word_out
scope lowered-erased    short_secret             wipe_kept
scope two-secrets       two_secrets              wipe_kept
scope output-cleared    output_cleared_on_error  wipe_kept
scope self-check        checked_after_wipe       wipe_kept
scope loop              wiped_in_a_loop          wipe_kept
scope barrier           held_by_a_barrier        wipe_kept
scope helper            cleared_by_a_helper      wipe_kept  "$WIPE_SYMS,project_wipe"
scope two-exits         two_exits                wipe_kept
scope heap              cleared_before_free      wipe_kept
scope field-read        read_through_a_field     wipe_kept
scope field-wipe        wiped_through_a_field    wipe_kept
scope source-gap        one_exit_forgotten       wipe_kept
scope by-hand           cleared_by_hand          wipe_kept
scope never             never_wiped              wipe_kept

# What can still reach the end of the buffer. Two levels: before and after the
# passes that delete a dead wipe.
HELPERS="$WIPE_SYMS,wipe_and_tell,wipe_and_unlock,wipe_and_fence,wipe_and_free"
HELPERS="$HELPERS,wipe_length_first,wipe_buffer,wipe_bytes,wipe_unreadably"
HELPERS="$HELPERS,wipe_by_another,wipe_plainly,wipe_if_any,wipe_session,wipe_elsewhere"
SRC=contents.c LEVELS="-O0 -O2"
while read -r stem subject; do scope "$stem" "$subject" wipe_kept "$HELPERS"; done <<'CELLS'
session-stack     session_on_the_stack
session-heap      session_on_the_heap
session-malloc    session_allocated_here
session-again     session_used_again
node-unlinked     node_unlinked
hook              helper_with_a_hook
hook-twice        helper_twice
unlock            helper_that_unlocks
fence             helper_with_a_fence
wipe-and-free     helper_that_frees
length-first      helper_length_first
struct-argument   helper_takes_a_struct
unreadable        helper_unreadable
unreadable-inside helper_unreadable_inside
copy-wiped        copied_and_wiped
split             split_into_bytes
rounds            wiped_in_rounds
rounds-refused    refused_in_rounds
sunk              sunk_into_one
one-too-many      one_too_many
hand-volatile     hand_wipe_volatile
hand-countdown    hand_wipe_counting_down
hand-words        hand_wipe_words
hand-read         hand_wipe_read
hand-dead         hand_wipe_dead
assigned-kept     assigned_and_kept
assigned-dead     assigned_and_dead
assigned-free     assigned_before_free
two-ways          one_wipe_two_ways
label             wipe_at_the_label
early-return      early_return
ways-merged       two_ways_merged
failure-only      wiped_on_failure_only
nothing-called    nothing_called_on_the_way
wipe-copied       wipe_on_two_ways
one-kind          cleared_for_one_kind
gives-up-between  gives_up_in_between
wiped-gives-up    wiped_then_gives_up
loop-ways         two_ways_in_a_loop
loop-return       returns_from_a_loop
loop-return-kept  returns_from_a_loop_clean
if-filled         wiped_if_filled
if-filled-twice   two_wipes_if_filled
if-counted-twice  two_wipes_if_counted
flag-and-wipe     flag_beside_another_wipe
copy-of-either    copy_of_either
on-request        wiped_on_request
rounds-make-up    rounds_make_it_up
filled-both       filled_on_both_ways
checked-output    checked_beside_output
traced-output     traced_beside_output
used-twice        used_twice
word-twice        word_used_twice
filled-behind     filled_behind_our_back
checked-twice     wiped_checked_wiped
halves            wiped_in_halves
heap-global       heap_beside_a_global
heap-output       heap_beside_output
heap-kept         heap_beside_a_kept_wipe
block-helper      block_from_a_helper
by-value          passed_by_value
returned          returns_what_it_wiped
one-of-two        one_of_two
one-apart         one_of_two_apart
one-apart-dead    one_of_two_apart_dead
accessor          filled_through_an_accessor
strcpy            filled_by_strcpy
by-length         wiped_by_length
by-length-dead    wiped_by_length_dead
by-length-loop    wiped_by_length_in_a_loop
cleared-early     cleared_before_filled
dead-copy         copy_and_wipe_dead
duplicated        duplicated_fill
block-gone        block_optimised_away
block-arrival     cleared_on_arrival
replaced-part     replaced_in_part
replaced-strcpy   replaced_by_strcpy
beside-rounds     wiped_beside_rounds
replaced-whole    replaced_whole
replaced-and-gone replaced_and_gone
never-field       never_wiped_field
never-helper      never_wiped_by_a_helper
never-loop        never_wiped_in_a_loop
assigned-block    assigned_on_the_heap
if-asked          wiped_if_asked
found-if-asked    as_found_if_asked
any-round-dead    wiped_if_any_round_dead
freed-gives-up    freed_and_gives_up
cleared-gives-up  cleared_and_gives_up
by-value-twice    by_value_twice
block-leaked      block_leaked
switched-twice    switched_twice
hook-beside       hook_beside
asks-first        helper_asks_first
both-free         freed_on_both_ways
asked-on-failure  wiped_on_failure_if_asked
before-rounds     filled_before_rounds
any-round         wiped_if_any_round
set-back          counter_set_back
elsewhere         wiped_elsewhere
helper-resets     helper_resets
hand-beside       hand_beside_a_field
either-and-kept   one_of_two_and_one_kept
either-for-two    one_wipe_for_either_kept
fill-either       filled_through_either
quiet-between     quiet_in_between
if-either-filled  wiped_if_either_filled
output-no-round   output_cleared_for_no_round
helper-rounds     helper_in_rounds
failure-if-asked  failure_if_asked
copy-of-closed    copy_of_a_closed_one
a-choice          wiped_through_a_choice
filled-once       filled_once_for_both
either-and-one    one_of_two_and_one
one-for-either    one_wipe_for_either
both-and-again    filled_again_behind_both
any-round-asked   wiped_if_any_round_asked
never-runs        wipe_that_never_runs
overwritten       overwritten_on_failure
zero-first        set_to_zero_first
never-half        never_wiped_half
never-block       never_wiped_block
CELLS
# With a wipe that no compiler may leave out, what the ways through the unit have become
# does not matter.
LEVELS="-O2" ARGS=-DPINNED
while read -r stem subject; do scope "$stem-pinned" "$subject" wipe_kept "$HELPERS"; done <<'CELLS'
one-too-many      one_too_many
one-apart         one_of_two_apart
helper-rounds     helper_in_rounds
copy-of-closed    copy_of_a_closed_one
both-and-again    filled_again_behind_both
any-round-asked   wiped_if_any_round_asked
switched-twice    switched_twice
CELLS
LEVELS="-O0 -O2"; unset ARGS
# A wipe that comes with a call after it has to do as a control as well.
scope hook-control      session_on_the_stack     helper_with_a_hook "$HELPERS"
# The policy decides which call is a wipe: this one is told of the helper alone.
scope not-named         cleared_but_not_named    helper_with_a_hook wipe_and_tell

# What is reached by way of a pointer in memory, of a function of the module, or by
# somebody who kept the address. "-dead" and "-kept" are one function with two wipes.
SRC=reached.c
while read -r stem subject; do scope "$stem" "$subject" wipe_kept; done <<'CELLS'
block-in-a-field        block_in_a_field
block-in-a-global-dead  block_in_a_global_dead
block-in-a-global-kept  block_in_a_global_kept
block-from-a-call-dead  block_from_a_call_dead
block-from-a-call-kept  block_from_a_call_kept
field-from-a-call-dead  field_from_a_call_dead
field-from-a-call-kept  field_from_a_call_kept
block-if-needed         block_made_if_needed
block-in-place          block_put_in_place
grown-dead              grown_dead
grown-kept              grown_kept
by-an-accessor-dead     by_an_accessor_dead
by-an-accessor-kept     by_an_accessor_kept
accessor-beside         accessor_beside_a_wipe
one-part-dead           one_part_of_two_dead
one-part-kept           one_part_of_two_kept
unknown-parts-dead      two_unknown_parts_dead
unknown-parts-kept      two_unknown_parts_kept
buffer-by-helpers-dead  buffer_by_helpers_dead
buffer-by-helpers-kept  buffer_by_helpers_kept
cleaned-up-dead         cleaned_up_dead
cleaned-up-kept         cleaned_up_kept
cleaned-beside          cleaned_beside_a_wipe
freed-by-a-helper-dead  freed_by_a_helper_dead
freed-by-a-helper-kept  freed_by_a_helper_kept
freed-or-cleared        freed_or_cleared
one-way-dead            cleared_on_one_way_dead
one-way-kept            cleared_on_one_way_kept
one-way-gap             cleared_on_one_way_or_left
freed-one-way-dead      freed_on_one_way_dead
freed-one-way-kept      freed_on_one_way_kept
cleared-at-start        cleared_at_the_start
wiped-and-set-dead      wiped_and_set_dead
wiped-and-set-kept      wiped_and_set_kept
copy-cleared            copy_cleared_by_a_helper
local-of-a-helper-dead  local_of_a_helper_dead
local-of-a-helper-kept  local_of_a_helper_kept
shown-beside            shown_beside_a_helper
picked                  picked_by_a_helper
helpers-down            helpers_all_the_way_down
last-round              refused_three_times
last-round-more         refused_more_than_twice
last-round-asked        refused_and_asked_twice
one-becomes-two         one_call_becomes_two
stops-or-wipes          stops_or_wipes
loop-beside             loop_beside_a_wipe
kept-pointer            filled_through_a_kept_pointer
pointer-kept-before     filled_through_a_pointer_kept_before
device                  filled_by_a_device
asm                     filled_by_asm
atomics                 filled_by_atomics
through-a-result        filled_through_a_result
weak-helper             cleared_by_a_weak_helper
CELLS
# Named by the policy, the helper is a wipe for what its body says and not for its name.
scope named-helper-dead freed_by_a_helper_dead wipe_kept "$WIPE_SYMS,session_free_gone"
scope named-helper-kept freed_by_a_helper_kept wipe_kept "$WIPE_SYMS,session_free_stays"
scope callback          wiped_with_a_callback  wipe_kept "$WIPE_SYMS,wipe_and_call"
scope callback-beside   callback_beside_a_wipe wipe_kept "$WIPE_SYMS,wipe_and_call"
scope cleared-inline    cleared_inline         wipe_kept "$WIPE_SYMS,wipe_inline"
scope fortified-beside  fortified_beside_a_wipe wipe_kept "$WIPE_SYMS,__memset_chk"
# -O1 turns such a loop upside down, and -Os makes one wipe of the two.
LEVELS="-O0 -O1 -O2 -Os"
scope tried-again-dead  tried_again_dead       wipe_kept
scope tried-again-kept  tried_again_kept       wipe_kept
scope tries-left-dead   tries_left_dead        wipe_kept
scope tries-left-kept   tries_left_kept        wipe_kept
LEVELS="-O0 -O2"
# The compiler clears every local where it starts. None of that is a wipe.
ARGS=-ftrivial-auto-var-init=zero
scope auto-init-dead    by_an_accessor_dead    wipe_kept
scope auto-init-kept    cleaned_up_kept        wipe_kept
SRC=target.c
scope auto-init-never   never_wiped            wipe_kept
unset ARGS
SRC=reached.cpp
while read -r stem subject; do scope "$stem" "$subject" wipe_kept; done <<'CELLS'
vector-dead             vector_dead
vector-kept             vector_kept
pushed-back             pushed_back
unique-dead             unique_dead
unique-kept             unique_kept
owned-dead              owned_dead
owned-kept              owned_kept
owned-beside            owned_beside_a_wipe
std-fill                filled_with_zeros
CELLS
# Once more with a wipe that a compiler may take out, and does not because it is read.
ARGS=-DREAD_BACK
SRC=reached.c
while read -r stem subject; do scope "$stem-read" "$subject" wipe_kept; done <<'CELLS'
block-in-a-field        block_in_a_field
block-in-a-global-kept  block_in_a_global_kept
block-from-a-call-kept  block_from_a_call_kept
field-from-a-call-kept  field_from_a_call_kept
grown-kept              grown_kept
by-an-accessor-kept     by_an_accessor_kept
accessor-beside         accessor_beside_a_wipe
one-part-kept           one_part_of_two_kept
unknown-parts-kept      two_unknown_parts_kept
buffer-by-helpers-kept  buffer_by_helpers_kept
cleaned-up-kept         cleaned_up_kept
cleaned-beside          cleaned_beside_a_wipe
freed-by-a-helper-kept  freed_by_a_helper_kept
one-way-kept            cleared_on_one_way_kept
freed-one-way-kept      freed_on_one_way_kept
wiped-and-set-kept      wiped_and_set_kept
local-of-a-helper-kept  local_of_a_helper_kept
helpers-down            helpers_all_the_way_down
one-becomes-two         one_call_becomes_two
stops-or-wipes          stops_or_wipes
loop-beside             loop_beside_a_wipe
CELLS
LEVELS="-O0 -O1 -O2 -Os"
scope tried-again-kept-read  tried_again_kept   wipe_kept
scope tries-left-kept-read   tries_left_kept    wipe_kept
LEVELS="-O0 -O2"
SRC=reached.cpp
while read -r stem subject; do scope "$stem-read" "$subject" wipe_kept; done <<'CELLS'
vector-kept             vector_kept
unique-kept             unique_kept
owned-kept              owned_kept
owned-beside            owned_beside_a_wipe
CELLS
unset ARGS
SRC=parts.c
scope parts             cleared_in_parts         wipe_kept
SRC=unwind.cpp
scope destructor        cleared_by_a_destructor  wipe_kept
scope throw             cleared_on_a_throw       wipe_kept
unset SRC LEVELS

# The same question once the unit has been inlined away and only the module's
# wipe calls are left to count. The control has none above -O0.
for O in -O0 -O1 -O2 -O3; do
  inlined=(OBS_EXTRACTOR=ir.wipe-effect OBS_PROPERTY_ID=scope.wipe
           OBS_TARGET_FN=handle_secret OBS_CONTROL_FN=clear_word_out
           OBS_EFFECT_SYMBOLS="$WIPE_SYMS" OBS_FIXTURE_REL=scope/inlined.c)
  cell "${inlined[@]}" -- "scope-inlined-kept${O}" "$FX/scope" inlined.c "$O"
  cell "${inlined[@]}" -- "scope-inlined-erased${O}" "$FX/scope" inlined.c "$O" -DWIPE_IS_DEAD
done

# ============================================================================
# Positive controls. Each one breaks something on purpose. A run in which they
# all still look fine has proved the corresponding check is inert.
# ============================================================================

# PC1  Switch off the memory-object discriminator. The cell that reads
#      NOT_APPLICABLE must then read LOST -- otherwise the discriminator is not
#      what produced that verdict.
cell OBS_EXTRACTOR=ir.wipe-effect \
     OBS_PROPERTY_ID=promotion.wipe \
     OBS_TARGET_FN=use_token \
     OBS_CONTROL_FN=wipe_out \
     OBS_EFFECT_SYMBOLS="$WIPE_SYMS" \
     OBS_FIXTURE_REL=promotion/token.c \
     OBS_DISABLE_MEMOBJ_DISCRIMINATOR=1 \
     -- "pc1-no-discriminator-O2" "$FX/promotion" token.c -O2

# PC2  Name a control whose effect the compiler is allowed to delete. The
#      control must be reported as not having held, and the run must not come
#      back clean.
cell OBS_EXTRACTOR=ir.wipe-effect \
     OBS_PROPERTY_ID=erasure.wipe \
     OBS_TARGET_FN=handle_request \
     OBS_CONTROL_FN=wipe_removable_not_a_control \
     OBS_EFFECT_SYMBOLS="$WIPE_SYMS" \
     OBS_FIXTURE_REL=erasure/target.c \
     -- "pc2-broken-control-O2" "$FX/erasure" target.c -O2

# PC3  Point the subject at a function that is not in this translation unit.
#      The result must be NOT_OBSERVED, never ABSENT and never a pass.
cell OBS_EXTRACTOR=ir.wipe-effect \
     OBS_PROPERTY_ID=erasure.wipe \
     OBS_TARGET_FN=no_such_function \
     OBS_CONTROL_FN=wipe_kept \
     OBS_EFFECT_SYMBOLS="$WIPE_SYMS" \
     OBS_FIXTURE_REL=erasure/target.c \
     -- "pc3-missing-subject-O2" "$FX/erasure" target.c -O2

# PC4  Configure the oracle against a symbol nothing calls. The control must be
#      reported as not having held -- an oracle pointed at the wrong symbol must
#      not read as a clean build.
cell OBS_EXTRACTOR=ir.wipe-effect \
     OBS_PROPERTY_ID=erasure.wipe \
     OBS_TARGET_FN=handle_request \
     OBS_CONTROL_FN=wipe_kept \
     OBS_EFFECT_SYMBOLS=no_such_wipe_symbol \
     OBS_FIXTURE_REL=erasure/target.c \
     -- "pc4-wrong-symbol-O2" "$FX/erasure" target.c -O2

exit $fail
