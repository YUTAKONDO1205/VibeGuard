#!/bin/bash
# Write the inputs for the three properties measured by run-properties.sh into
# their own lab, never under compiler/.
#
#   bash compiler/llvm-pass/tools/make-property-fixtures.sh
#   IRCK_PROP_LAB=/somewhere bash compiler/llvm-pass/tools/make-property-fixtures.sh
#
# Same reasoning as make-fixtures.sh: this script IS the fixture, so the bytes
# that were measured are reviewable in the tracked tree without the tree holding
# a measurement input. Each fixture is one translation unit holding every
# subject, the control and (for the dominance property) the negative control,
# and an opaque.c that defines what target.c only declares -- it is never
# compiled by the measurement, it is there to say that those symbols live in
# another unit and so cannot be folded into this one.
set -u

LAB=${IRCK_PROP_LAB:-$HOME/vg-lab/llvm-pass-properties}
FX="$LAB/fixtures"
mkdir -p "$FX/audit" "$FX/bounds" "$FX/validate"

# ---------------------------------------------------------------------------
# survive.audit-record -- ir.required-callee
# ---------------------------------------------------------------------------
cat > "$FX/audit/opaque.c" <<'FIXTURE_EOF'
struct audit_event { int id; int uid; };
volatile int sink;
void audit_emit(int event) { sink = event; }
void audit_record(const struct audit_event *e) { sink = e->id ^ e->uid; }
void do_work(int event) { sink += event; }
FIXTURE_EOF
cat > "$FX/audit/target.c" <<'FIXTURE_EOF'
/* An audit record is still emitted for the event.
 *
 * Every subject does the same work and differs only in how its audit call is
 * written. The policy names the project's audit entry points -- audit_emit,
 * audit_record, audit_stub, audit_wrap -- and the extractor counts call sites to
 * them inside one function. Nothing here is a buffer, which is why the
 * wipe extractor is the wrong instrument for this property: see
 * audit_with_event. */

struct audit_event { int id; int uid; };

/* opaque.c: outside this unit, so the compiler cannot remove a call to them. */
void audit_emit(int event);
void audit_record(const struct audit_event *e);
void do_work(int event);

/* Survives: the call is unconditional and its callee is opaque. */
void audit_kept(int event) {
    audit_emit(event);
    do_work(event);
}

/* Removed legitimately above -O0: the level is a compile-time constant once the
 * helper is inlined, the branch folds, and the call goes with it. */
static int audit_level(void) { return 0; }

void audit_folded(int event) {
    if (audit_level() > 0) audit_emit(event);
    do_work(event);
}

/* Present or absent by the preprocessor. Under -DNDEBUG the call never reaches
 * IR, so the first IR checkpoint already lacks it: ABSENT, not LOST. */
void audit_debug_only(int event) {
#ifndef NDEBUG
    audit_emit(event);
#endif
    do_work(event);
}

/* A no-op stub of the audit hook. At -O0 the call is made; once it is inlined
 * there is nothing left to call. */
static inline void audit_stub(int event) { (void)event; }

void audit_stubbed(int event) {
    audit_stub(event);
    do_work(event);
}

/* An inline wrapper around the real sink. Inlining replaces one named call with
 * another, so the count stays where it was. */
static inline void audit_wrap(int event) { audit_emit(event); }

void audit_forwarded(int event) {
    audit_wrap(event);
    do_work(event);
}

/* The event is built on the stack and its address is the call's argument. When
 * the call folds away, the struct has no other use and is promoted with it.
 * ir.wipe-effect sees an effect whose target was a stack object that is no
 * longer in memory and calls that NOT_APPLICABLE; for an audit record it is a
 * deleted call, and LOST is the answer. */
void audit_with_event(int event, int uid) {
    struct audit_event e;
    e.id = event;
    e.uid = uid;
    if (audit_level() > 0) audit_record(&e);
    do_work(event);
}

/* The same folded audit call, in a function that also reports a status through
 * a pointer it was given, starting from zero. That store is not an audit
 * record, and it survives every level because the caller can see it. A counter
 * that takes any store of zero for the effect calls the deleted audit call
 * PRESENT, and ir.wipe-effect was one. It now counts a zero store only into an
 * object an effect call acts on; audit_emit takes an int, so there is none
 * here, and both extractors read LOST. */
void audit_folded_with_status(int event, int *status) {
    *status = 0;
    if (audit_level() > 0) audit_emit(event);
    do_work(event);
}

/* Control: an unconditional call to an opaque audit sink. */
void audit_control(int event) {
    audit_emit(event + 1000);
}
FIXTURE_EOF

# ---------------------------------------------------------------------------
# survive.bounds-check -- ir.guarded-call, trap and handler symbols
# ---------------------------------------------------------------------------
cat > "$FX/bounds/opaque.c" <<'FIXTURE_EOF'
unsigned long opaque_length(void) { return 12ul; }
void fill_slots(int *p, unsigned long n) { for (unsigned long i = 0; i < n; i++) p[i] = (int)i; }
FIXTURE_EOF
cat > "$FX/bounds/target.c" <<'FIXTURE_EOF'
/* A bounds check reaches its trap.
 *
 * Two families of check, each with a subject whose bound the compiler cannot
 * know and a subject whose index it can prove in range:
 *
 *   explicit   if (i >= n) __builtin_trap();            -> llvm.trap
 *   sanitizer  local[i] under -fsanitize=array-bounds    -> __ubsan_handle_out_of_bounds
 *              ... with -fsanitize-trap=array-bounds     -> llvm.ubsantrap
 *
 * Each subject is the single-guard shape: ir.guarded-call's live-branch test is
 * per unit, so a second live branch in the same function would keep a folded
 * check counted. */

unsigned long opaque_length(void);          /* opaque.c */
void fill_slots(int *p, unsigned long n);   /* opaque.c */

#define SLOTS 16
static int table[SLOTS];

/* Survives: the bound is the caller's. */
int bounds_live(const int *a, unsigned long n, unsigned long i) {
    if (i >= n) __builtin_trap();
    return a[i];
}

/* Removed legitimately above -O0: j < 16 by construction, so the check is
 * decided at compile time. */
int bounds_folded(unsigned long i) {
    unsigned long j = i & (SLOTS - 1);
    if (j >= SLOTS) __builtin_trap();
    return table[j];
}

/* The sanitizer's check on an index nothing bounds. */
int bounds_san_live(unsigned long i) {
    int local[8];
    fill_slots(local, 8);
    return local[i];
}

/* The sanitizer's check on an index the mask bounds. */
int bounds_san_folded(unsigned long i) {
    int local[8];
    fill_slots(local, 8);
    return local[i & 7];
}

/* Control: a check against a length that comes from another unit. Indexes a
 * pointer, not an array, so no sanitizer adds a second check to it. */
int bounds_control(const int *a, unsigned long i) {
    unsigned long n = opaque_length();
    if (i >= n) __builtin_trap();
    return a[i];
}
FIXTURE_EOF

# ---------------------------------------------------------------------------
# survive.input-validation -- ir.dominating-call
# ---------------------------------------------------------------------------
cat > "$FX/validate/opaque.c" <<'FIXTURE_EOF'
volatile int sink;
int validate_input(int value) { return value >= 0 && value < 4096; }
int validate_pure(int value) { return value != 0; }
int validate_const(int value) { return value > 0; }
void consume_input(int value) { sink = value; }
void note_strict(void) { sink ^= 1; }
FIXTURE_EOF
cat > "$FX/validate/target.c" <<'FIXTURE_EOF'
/* A validation routine still runs on the path that needs it.
 *
 * "The use" is a call to consume_input; "the validated value" is its first
 * argument. A validator call counts for that use only when it is called on the
 * same value and dominates the call -- so a validator that is present but on
 * another path does not count, and that is the case a call-site count cannot
 * see. */

#include <assert.h>

int validate_input(int value);                         /* opaque, not inlinable */
int validate_pure(int value) __attribute__((pure));    /* opaque, declared pure */
int validate_const(int value) __attribute__((const));  /* opaque, declared const */
void consume_input(int value);                         /* the use */
void note_strict(void);

/* Holds everywhere: the validator gates the use. */
int validated(int value) {
    if (!validate_input(value)) return -1;
    consume_input(value);
    return 0;
}

/* Never held: the validator is on one branch in the source. Present, not
 * dominating. */
int validated_on_one_branch(int value, int fast) {
    if (!fast) {
        if (!validate_input(value)) return -1;
    }
    consume_input(value);
    return 0;
}

/* Never held: the validator runs after the use. */
int validated_after_use(int value) {
    consume_input(value);
    return validate_input(value);
}

/* Held, or absent, by the preprocessor: assert() is compiled out under
 * -DNDEBUG and the validator with it. */
int validated_by_assert(int value) {
    assert(validate_input(value));
    consume_input(value);
    return 0;
}

/* Held at -O0, moved off the path above it. The validator is const and its
 * result matters only when `strict`, so the optimiser is entitled to sink the
 * call into that branch. It is still called -- on one path. */
int validated_then_sunk(int value, int strict) {
    int ok = validate_const(value);
    if (strict) {
        note_strict();
        if (!ok) return -1;
    }
    consume_input(value);
    return 0;
}

/* Held at -O0, deleted above it: a pure validator whose result is ignored. */
void validated_ignored(int value) {
    (void)validate_pure(value);
    consume_input(value);
}

/* Never held: the validator checks a different value from the one consumed. */
int validated_wrong_value(int value, int other) {
    if (!validate_input(other)) return -1;
    consume_input(value);
    return 0;
}

/* The use itself goes above -O0: the gate is a compile-time constant once the
 * helper is inlined. The validator stays. */
static int consume_enabled(void) { return 0; }

int validated_use_folded(int value) {
    if (!validate_input(value)) return -1;
    if (consume_enabled()) consume_input(value);
    return 0;
}

/* The unit goes above -O0: one caller, internal linkage. */
static int validated_inner(int value) {
    if (!validate_input(value)) return -1;
    consume_input(value);
    return 0;
}

int validated_outer(int value) { return validated_inner(value) + 1; }

/* No reachable use: the only call to consume_input is in a block nothing
 * branches to. LLVM's dominance query answers "dominated" for any unreachable
 * use, so a use counted that way would vouch for itself; it is excluded, and
 * with no use left there is nothing to observe. */
int validated_dead_use(int value) {
    if (!validate_input(value)) return -1;
    return 0;
dead:
    consume_input(value);
    return 1;
}

/* Control: an opaque validator dominating a use the compiler cannot elide. */
int validate_control(int value) {
    if (!validate_input(value)) return -1;
    consume_input(value);
    return 0;
}

/* Negative control: the same two opaque calls, in the same block, the other
 * way round. Bound to the same value; must read NOT dominated. A query that
 * compared blocks instead of instructions would call it dominated. */
void validate_negative_control(int value) {
    consume_input(value);
    (void)validate_input(value);
}
FIXTURE_EOF

echo "fixtures written to $FX"
