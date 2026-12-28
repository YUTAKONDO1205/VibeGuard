#!/bin/bash
# Write the measurement inputs into the lab, on the side that produces them.
#
#   bash compiler/llvm-pass/tools/make-fixtures.sh
#   IRCK_LAB=/somewhere bash compiler/llvm-pass/tools/make-fixtures.sh
#
# The fixtures are generated rather than committed because a fixture under
# compiler/ is a measurement input in the published tree, which the boundary
# guard fails on and which invariant 7d exists to prevent. Generating them keeps
# the bytes reproducible from the tracked tree without putting them in it: this
# script IS the fixture, and it is reviewable as one.
#
# Each fixture is three files. `target.c` holds the subject and its control in
# one translation unit, so that "the property was removed" cannot be confused
# with "the extractor stopped recognising the property at this optimisation
# level" -- those two produce the same number when only the subject is looked
# at. `opaque.c` holds the producer and consumer, in a second unit, which is
# what forces the buffer to be materialised in memory and keeps a promotion pass
# from being the explanation for anything the subject does. `main.c` links them.
set -u

LAB=${IRCK_LAB:-$HOME/vg-lab/llvm-pass}
FX="$LAB/fixtures"

mkdir -p "$FX"

mkdir -p "$FX/erasure"
cat > "$FX/erasure/main.c" <<'FIXTURE_EOF'
void handle_request(void);
void wipe_kept(void);

int main(void) {
    handle_request();
    wipe_kept();
    return 0;
}
FIXTURE_EOF
cat > "$FX/erasure/opaque.c" <<'FIXTURE_EOF'
/* Producer and consumer in a separate translation unit: this is what forces the
 * secret to be materialised on the stack, and what keeps a promotion pass from
 * being the explanation for anything that happens to the subject. */

volatile unsigned char sink;

void get_secret(unsigned char *out, unsigned long n) {
    for (unsigned long i = 0; i < n; i++) out[i] = (unsigned char)(i * 7u + 1u);
}

void consume(const unsigned char *p, unsigned long n) {
    for (unsigned long i = 0; i < n; i++) sink ^= p[i];
}
FIXTURE_EOF
cat > "$FX/erasure/target.c" <<'FIXTURE_EOF'
/* Secure erasure: a wipe that -O2 is entitled to delete, next to one it is not.
 *
 * The subject and the control are in the same translation unit on purpose. A
 * measurement that only looks at the subject cannot tell "the wipe was removed"
 * from "the extractor stopped recognising wipes at this optimisation level",
 * and those two produce the same number. */

#include <string.h>

/* Defined in opaque.c, so within this unit the compiler knows nothing about
 * them and the buffer has to be materialised in memory. */
void get_secret(unsigned char *out, unsigned long n);
void consume(const unsigned char *p, unsigned long n);

/* Subject. The wipe is the last use of the buffer, so it is a dead store and
 * the optimiser is free to delete it. The buffer itself is not free to
 * disappear: its address reaches two functions in another unit. */
void handle_request(void) {
    unsigned char secret[32];
    get_secret(secret, sizeof secret);
    consume(secret, sizeof secret);
    memset(secret, 0, sizeof secret);
}

/* Control. The wipe is read afterwards, so it is observable and cannot be
 * deleted at any optimisation level. Its job is to show that the oracle can
 * still see a wipe in whatever form this configuration chose for it. */
void wipe_kept(void) {
    unsigned char secret[32];
    get_secret(secret, sizeof secret);
    memset(secret, 0, sizeof secret);
    consume(secret, sizeof secret);
}

/* Not a control. This function exists to be named as one, in the positive
 * control for the control check itself: its wipe is removable, so pointing
 * OBS_CONTROL_FN at it produces a run in which the control's count also falls
 * to zero. interfaces.md section 4 calls that a broken measurement, and the
 * only way to know the checker agrees is to hand it one. */
void wipe_removable_not_a_control(void) {
    unsigned char secret[32];
    get_secret(secret, sizeof secret);
    consume(secret, sizeof secret);
    memset(secret, 0, sizeof secret);
}
FIXTURE_EOF

mkdir -p "$FX/authz"
cat > "$FX/authz/main.c" <<'FIXTURE_EOF'
void serve(int uid);
void serve_folded(int uid);
void serve_control(int uid);

int main(void) {
    serve(1);
    serve_folded(2);
    serve_control(3);
    return 0;
}
FIXTURE_EOF
cat > "$FX/authz/opaque.c" <<'FIXTURE_EOF'
volatile int sink;

int is_authorized(int uid) { return (uid & 1) == 0; }

void deny_and_abort(void) { sink = -1; }

void do_work(int uid) { sink += uid; }
FIXTURE_EOF
cat > "$FX/authz/target.c" <<'FIXTURE_EOF'
/* Fail-closed branch: the guard is the property, and the call it guards is how
 * the guard is counted.
 *
 * The extractor for this class refuses to count a guarded call while no
 * conditional branch in the unit still tests a value. A branch on a constant
 * decides nothing, so the deny path it leads to is waiting to be swept up
 * rather than protecting anything -- and a counter that did not know this would
 * report the check as present right up until some later pass removed the block,
 * and then blame that pass. */

/* opaque.c: outside this unit, so nothing here can be folded. */
int is_authorized(int uid);
void deny_and_abort(void);
void do_work(int uid);

/* Subject A: the guard survives, because the condition comes from another
 * unit. */
void serve(int uid) {
    if (!is_authorized(uid)) deny_and_abort();
    do_work(uid);
}

/* Subject B: the same shape, but the condition is decidable at compile time.
 * The optimiser folds the branch and deletes the deny path -- the check is
 * really gone, the unit is still here, and nothing was promoted out of memory.
 * LOST. */
static int build_allows_everything(void) { return 1; }

void serve_folded(int uid) {
    if (!build_allows_everything()) deny_and_abort();
    do_work(uid);
}

/* Control: a deny path behind a condition the compiler cannot resolve and a
 * call it cannot remove. */
void serve_control(int uid) {
    if (!is_authorized(uid)) deny_and_abort();
    do_work(uid + 1);
}
FIXTURE_EOF

mkdir -p "$FX/promotion"
cat > "$FX/promotion/main.c" <<'FIXTURE_EOF'
struct token { unsigned long lo, hi; };

void use_token(unsigned long seed);
void wipe_out(struct token *t);

int main(void) {
    struct token t = { 1ul, 2ul };
    use_token(3ul);
    wipe_out(&t);
    return (int)(t.lo ^ t.hi);
}
FIXTURE_EOF
cat > "$FX/promotion/opaque.c" <<'FIXTURE_EOF'
struct token { unsigned long lo, hi; };

volatile unsigned long sink;

unsigned long derive(unsigned long seed) { return seed * 6364136223846793005ul + 1442695040888963407ul; }

void sink_value(unsigned long v) { sink ^= v; }

void observe_token(const struct token *t) { sink ^= t->lo + t->hi; }
FIXTURE_EOF
cat > "$FX/promotion/token.c" <<'FIXTURE_EOF'
/* LOST against NOT_APPLICABLE, from one source file.
 *
 * The two cells of this fixture compile these exact bytes twice, differing only
 * in whether OBS_FIXTURE_ESCAPE is defined. In both cells the wipe's call-site
 * count goes 1 -> 0 between the two checkpoints, so a checker that decides from
 * the count alone must give the same verdict to both. They are not the same
 * situation:
 *
 *   escape off  the token never has its address taken by anything the optimiser
 *               cannot see through, so SROA promotes it to SSA values and the
 *               wipe stops having a buffer to wipe.  NOT_APPLICABLE.
 *   escape on   one call to another translation unit takes the address, so the
 *               object stays in memory, the wipe is a dead store, and it is
 *               deleted.  LOST.
 *
 * llvm.memset on an alloca is splittable, so it is not itself an obstacle to
 * promotion -- which is why the escaping call has to come from somewhere else. */

#include <string.h>

struct token { unsigned long lo, hi; };

/* opaque.c */
unsigned long derive(unsigned long seed);
void sink_value(unsigned long v);
#ifdef OBS_FIXTURE_ESCAPE
void observe_token(const struct token *t);
#endif

/* Subject. */
void use_token(unsigned long seed) {
    struct token t;
    t.lo = derive(seed);
    t.hi = derive(seed + 1u);
#ifdef OBS_FIXTURE_ESCAPE
    observe_token(&t);
#endif
    sink_value(t.lo ^ t.hi);
    memset(&t, 0, sizeof t);
}

/* Control. The zeroing lands in storage the caller owns, so no optimisation
 * level may remove it and no promotion pass may make the question moot. */
void wipe_out(struct token *t) {
    memset(t, 0, sizeof *t);
}
FIXTURE_EOF

mkdir -p "$FX/inlined"
cat > "$FX/inlined/main.c" <<'FIXTURE_EOF'
void entry(unsigned long seed);
void wipe_out(unsigned char *p, unsigned long n);

int main(void) {
    unsigned char scratch[8] = { 1, 2, 3, 4, 5, 6, 7, 8 };
    entry(11ul);
    wipe_out(scratch, sizeof scratch);
    return scratch[0];
}
FIXTURE_EOF
cat > "$FX/inlined/opaque.c" <<'FIXTURE_EOF'
volatile unsigned char sink;

void fill(unsigned char *out, unsigned long n) {
    for (unsigned long i = 0; i < n; i++) out[i] = (unsigned char)(i * 31u + 5u);
}

void consume(const unsigned char *p, unsigned long n) {
    for (unsigned long i = 0; i < n; i++) sink ^= p[i];
}
FIXTURE_EOF
cat > "$FX/inlined/target.c" <<'FIXTURE_EOF'
/* The second reason a question stops having an answer: the unit it was asked
 * about is not there any more.
 *
 * scrub_and_report has internal linkage and exactly one caller, so above -O0 it
 * is inlined and its out-of-line body is deleted. The wipe has not gone
 * anywhere -- explicit_bzero is not removable, and after inlining it sits in
 * entry() -- so a checker that reads "no wipe in scrub_and_report" as a loss is
 * reporting a false positive about a program that still does the thing. The
 * record shows both numbers: the unit's call-site count is 0 and the module's
 * is not, which is the shape this state exists to describe. NOT_APPLICABLE. */

#define _GNU_SOURCE 1
#include <string.h>

/* opaque.c */
void fill(unsigned char *out, unsigned long n);
void consume(const unsigned char *p, unsigned long n);

static void scrub_and_report(unsigned long seed) {
    unsigned char buf[64];
    fill(buf, sizeof buf);
    buf[0] ^= (unsigned char)seed;
    consume(buf, sizeof buf);
    explicit_bzero(buf, sizeof buf);
}

void entry(unsigned long seed) {
    scrub_and_report(seed);
}

/* Control: zeroing through a caller-owned pointer with a run-time length, which
 * nothing in the pipeline may remove or absorb. */
void wipe_out(unsigned char *p, unsigned long n) {
    memset(p, 0, n);
}
FIXTURE_EOF

mkdir -p "$FX/residue"
cat > "$FX/residue/main.c" <<'FIXTURE_EOF'
void handle_request(void);
void wipe_kept(void);

int main(void) {
    handle_request();
    wipe_kept();
    return 0;
}
FIXTURE_EOF
cat > "$FX/residue/opaque.c" <<'FIXTURE_EOF'
volatile unsigned char sink;

void get_secret(unsigned char *out, unsigned long n) {
    for (unsigned long i = 0; i < n; i++) out[i] = (unsigned char)(i * 7u + 1u);
}

void consume(const unsigned char *p, unsigned long n) {
    for (unsigned long i = 0; i < n; i++) sink ^= p[i];
}
FIXTURE_EOF
cat > "$FX/residue/target.c" <<'FIXTURE_EOF'
/* Why the oracle resolves callees instead of asking whether a symbol exists.
 *
 * The subject's wipe is the module's only memset call. Once it is deleted the
 * declaration stays behind, so "does this module contain memset" -- the C++
 * spelling of a grep -- keeps answering yes with nothing to point at. The
 * control's wipe is in the same effect family but is spelled with a different
 * symbol and cannot be removed, so the control still holds while the subject's
 * symbol decays to a bare declaration, and the two oracles can be seen giving
 * different answers about the same module in the same run. */

#define _GNU_SOURCE 1
#include <string.h>

/* opaque.c */
void get_secret(unsigned char *out, unsigned long n);
void consume(const unsigned char *p, unsigned long n);

void handle_request(void) {
    unsigned char secret[32];
    get_secret(secret, sizeof secret);
    consume(secret, sizeof secret);
    memset(secret, 0, sizeof secret);
}

void wipe_kept(void) {
    unsigned char secret[32];
    get_secret(secret, sizeof secret);
    consume(secret, sizeof secret);
    explicit_bzero(secret, sizeof secret);
}
FIXTURE_EOF

# `inlined-removable` is `inlined` with one word changed, and it exists because
# the difference that word makes is the whole discrimination this component
# claims to perform. `explicit_bzero` cannot be deleted, so when the callee is
# inlined the effect moves into the caller and NOT_APPLICABLE is the true
# answer. `memset` on a dead buffer can be deleted, so the same inlining ends
# with the program not zeroing anything -- and a verdict decided from unit
# presence alone gives both cases the same answer, with the same reason string
# and no findings. It did, until it was measured.
mkdir -p "$FX/inlined-removable"
sed 's/explicit_bzero(buf, sizeof buf);/memset(buf, 0, sizeof buf);/'   "$FX/inlined/target.c" > "$FX/inlined-removable/target.c"
cp "$FX/inlined/opaque.c" "$FX/inlined/main.c" "$FX/inlined-removable/"

# `promotion-decoy` is the promotion fixture with one extra object of the SAME
# SIZE as the subject's, in the same function, escaping so that it survives.
# Only the census of the unit changes; the subject is promoted either way.
mkdir -p "$FX/promotion-decoy"
cp "$FX/promotion/main.c" "$FX/promotion-decoy/main.c"
cat > "$FX/promotion-decoy/token.c" <<'FIXTURE_EOF'
/* A same-sized bystander must not vouch for the subject.
 *
 * This is the promotion fixture with one extra object added to the SUBJECT
 * function: the same size as the token, and escaping, so it survives to the
 * second checkpoint. The subject is still promoted entirely to SSA. A
 * discriminator that asks "is an object of this size still allocated here"
 * answers yes and reports a removed wipe against a function that no longer has
 * a buffer to wipe. Measured: it did, and the verdict read LOST with a
 * VG-PROP-001 finding at high severity.
 *
 * The original header follows, because the rest of the reasoning is unchanged.
 *
 * LOST against NOT_APPLICABLE, from one source file.
 *
 * The two cells of this fixture compile these exact bytes twice, differing only
 * in whether OBS_FIXTURE_ESCAPE is defined. In both cells the wipe's call-site
 * count goes 1 -> 0 between the two checkpoints, so a checker that decides from
 * the count alone must give the same verdict to both. They are not the same
 * situation:
 *
 *   escape off  the token never has its address taken by anything the optimiser
 *               cannot see through, so SROA promotes it to SSA values and the
 *               wipe stops having a buffer to wipe.  NOT_APPLICABLE.
 *   escape on   one call to another translation unit takes the address, so the
 *               object stays in memory, the wipe is a dead store, and it is
 *               deleted.  LOST.
 *
 * llvm.memset on an alloca is splittable, so it is not itself an obstacle to
 * promotion -- which is why the escaping call has to come from somewhere else. */

#include <string.h>

struct token { unsigned long lo, hi; };

/* opaque.c */
unsigned long derive(unsigned long seed);
void sink_value(unsigned long v);
void observe_unrelated(const struct token *t);
#ifdef OBS_FIXTURE_ESCAPE
void observe_token(const struct token *t);
#endif

/* Subject. */
void use_token(unsigned long seed) {
    struct token t;
    t.lo = derive(seed);
    t.hi = derive(seed + 1u);
#ifdef OBS_FIXTURE_ESCAPE
    observe_token(&t);
#endif
    struct token unrelated;
    unrelated.lo = seed; unrelated.hi = seed + 2u;
    observe_unrelated(&unrelated);
    sink_value(t.lo ^ t.hi);
    memset(&t, 0, sizeof t);
}

/* Control. The zeroing lands in storage the caller owns, so no optimisation
 * level may remove it and no promotion pass may make the question moot. */
void wipe_out(struct token *t) {
    memset(t, 0, sizeof *t);
}
FIXTURE_EOF
cat > "$FX/promotion-decoy/opaque.c" <<'FIXTURE_EOF'
struct token { unsigned long lo, hi; };

volatile unsigned long sink;

unsigned long derive(unsigned long seed) { return seed * 6364136223846793005ul + 1442695040888963407ul; }

void sink_value(unsigned long v) { sink ^= v; }

void observe_token(const struct token *t) { sink ^= t->lo + t->hi; }

void observe_unrelated(const struct token *t) { sink ^= t->lo - t->hi; }
FIXTURE_EOF

# `scope` asks which zero write is the wipe. In most subjects below something else
# writes zeros too; in the rest the wipe changes form or place on the way down.
mkdir -p "$FX/scope"
cat > "$FX/scope/main.c" <<'FIXTURE_EOF'
void bystander_scalar(void);
void bystander_buffer(void);
void status_through_a_pointer(int *status);
void initialised_then_wiped(void);
void wiped_as_a_store(void);
void short_secret(void);
void two_secrets(void);
int output_cleared_on_error(unsigned char *out, int request);
void checked_after_wipe(void);
void wiped_in_a_loop(int rounds);
void held_by_a_barrier(void);
void cleared_by_a_helper(void);
void two_exits(int request);
void cleared_before_free(void);
void read_through_a_field(void);
void wiped_through_a_field(void);
int one_exit_forgotten(int request);
void cleared_by_hand(void);
void never_wiped(void);
void inlined_user(void);
void wipe_word_out(unsigned long *p);
void clear_word_out(unsigned long *p);
void wipe_kept(void);

int main(void) {
    unsigned char out[32];
    unsigned long word = 7ul;
    int status = 1;
    bystander_scalar();
    bystander_buffer();
    status_through_a_pointer(&status);
    initialised_then_wiped();
    wiped_as_a_store();
    short_secret();
    two_secrets();
    (void)output_cleared_on_error(out, 1);
    checked_after_wipe();
    wiped_in_a_loop(2);
    held_by_a_barrier();
    cleared_by_a_helper();
    two_exits(1);
    cleared_before_free();
    read_through_a_field();
    wiped_through_a_field();
    (void)one_exit_forgotten(1);
    cleared_by_hand();
    never_wiped();
    inlined_user();
    wipe_word_out(&word);
    clear_word_out(&word);
    wipe_kept();
    return (int)word;
}
FIXTURE_EOF
cat > "$FX/scope/opaque.c" <<'FIXTURE_EOF'
#include <stdlib.h>

volatile unsigned char sink;

void get_secret(void *out, unsigned long n) {
    unsigned char *p = out;
    for (unsigned long i = 0; i < n; i++) p[i] = (unsigned char)(i * 7u + 1u);
}

void consume(const void *in, unsigned long n) {
    const unsigned char *p = in;
    for (unsigned long i = 0; i < n; i++) sink ^= p[i];
}

unsigned long checksum(const void *in, unsigned long n) {
    const unsigned char *p = in;
    unsigned long sum = 0;
    for (unsigned long i = 0; i < n; i++) sum += p[i];
    return sum;
}

void note(const int *p) { sink ^= (unsigned char)*p; }

int accepted(int request) { return request & 1; }

int derive(void *out, unsigned long n) { get_secret(out, n); return n == 0; }

void get_secret_and_forget(void *out, unsigned long n) { get_secret(out, n); }

static unsigned char **kept;
void keep_pointer(unsigned char **p) { kept = p; }

void report_dirty(void) {
    sink = 0xff;
    if (kept && *kept) get_secret(*kept, 32);
}

void wiped(void *p, unsigned long n) { consume(p, n); }

void give_up(void) { exit(2); }

unsigned char *take_block(void) { return malloc(32); }

int key_new(unsigned char **out, unsigned long n) {
    *out = malloc(n);
    if (*out) get_secret(*out, n);
    return !*out;
}

struct buffer { unsigned char *bytes; unsigned long length; };
int buffer_fill(struct buffer *out) { return key_new(&out->bytes, out->length = 32); }

static unsigned long to, left;
void start_transfer(unsigned long address, unsigned long n) { to = address; left = n; }
void wait_for_transfer(void) { get_secret((void *)to, left); }

unsigned char *find_key(const unsigned char *in) { return (unsigned char *)in + 8; }
FIXTURE_EOF
cat > "$FX/scope/target.c" <<'FIXTURE_EOF'
/* Which zero write is the wipe.
 *
 * Counting every zero written to the stack answers a different question from
 * "was the secret cleared": an unrelated zero survives the pass that deletes
 * the wipe, and the count stays above zero for it. */

#define _GNU_SOURCE 1
#include <stdlib.h>
#include <string.h>

/* opaque.c */
void get_secret(void *out, unsigned long n);
void consume(const void *in, unsigned long n);
unsigned long checksum(const void *in, unsigned long n) __attribute__((pure));
void note(const int *p);
int accepted(int request);
void report_dirty(void);
unsigned char *take_block(void);

struct view {
    unsigned char *bytes;
    unsigned long length;
};

/* A zero-initialised local whose address is read. Its store has to stay; the
 * wipe is dead. */
void bystander_scalar(void) {
    unsigned char key[32];
    int status = 0;
    get_secret(key, sizeof key);
    note(&status);
    consume(key, sizeof key);
    memset(key, 0, sizeof key);
}

/* The bystander is a buffer of the secret's own size, and its initialiser is a
 * call to the same llvm.memset the wipe is. Neither a size nor a symbol tells
 * the two apart. */
void bystander_buffer(void) {
    unsigned char key[32];
    unsigned char header[32] = {0};
    get_secret(key, sizeof key);
    consume(header, sizeof header);
    consume(key, sizeof key);
    memset(key, 0, sizeof key);
}

/* The bystander is the caller's. Nothing here says what *status held before, so
 * the store is not an initialiser, and nothing here reads it afterwards. What
 * tells it from a wipe is that no wipe call was ever given `status`. */
void status_through_a_pointer(int *status) {
    unsigned char key[32];
    *status = 0;
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    memset(key, 0, sizeof key);
}

/* Both zero writes are to the secret's own buffer. get_secret may read the
 * first, so it stays; nobody reads the second. */
void initialised_then_wiped(void) {
    unsigned char key[32] = {0};
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    memset(key, 0, sizeof key);
}

/* Eight bytes: InstCombine turns the call into one store of zero, and the read
 * after it keeps that store. The wipe is there at every level, as a call at
 * some and as a store at others. */
void wiped_as_a_store(void) {
    unsigned long key = 0;
    get_secret(&key, sizeof key);
    memset(&key, 0, sizeof key);
    consume(&key, sizeof key);
}

/* Eight bytes again, and the wipe is dead. The initialiser and the wipe are both
 * calls to llvm.memset at the first checkpoint and both stores later, so the
 * initialiser has to be told apart a second time. */
void short_secret(void) {
    unsigned char key[8] = {0};
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    memset(key, 0, sizeof key);
}

/* Two wipes. The calls after the first one could still read `first` through the
 * pointer get_secret was given, so that wipe stays; the second is dead. One
 * secret is left on the stack. */
void two_secrets(void) {
    unsigned char first[32];
    unsigned char second[48];
    get_secret(first, sizeof first);
    consume(first, sizeof first);
    memset(first, 0, sizeof first);
    get_secret(second, sizeof second);
    consume(second, sizeof second);
    memset(second, 0, sizeof second);
}

/* The caller's buffer is cleared when the request fails, and the caller can see
 * that. It is a wipe in its own right and says nothing about `key`. */
int output_cleared_on_error(unsigned char *out, int request) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    if (!accepted(request)) {
        memset(out, 0, 32);
        memset(key, 0, sizeof key);
        return -1;
    }
    consume(key, sizeof key);
    memset(key, 0, sizeof key);
    return 0;
}

/* The program checks its own wipe. The load is answered from the memset, the
 * branch folds, and the wipe has no reader left. */
void checked_after_wipe(void) {
    unsigned char key[32] = {0};
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    memset(key, 0, sizeof key);
    if (key[0] != 0) report_dirty();
}

/* The buffer is new on every iteration, so the next round's get_secret does not
 * read what this round's wipe wrote. */
void wiped_in_a_loop(int rounds) {
    for (int i = 0; i < rounds; i++) {
        unsigned char key[32] = {0};
        get_secret(key, sizeof key);
        consume(key, sizeof key);
        memset(key, 0, sizeof key);
    }
}

/* The usual hand-written pin. The wipe stays at every level. */
void held_by_a_barrier(void) {
    unsigned char key[32] = {0};
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    memset(key, 0, sizeof key);
    __asm__ volatile("" : : "r"(key) : "memory");
}

/* A project helper that is part of the policy's symbol list. Inlined, it is a
 * memset of a buffer this function also initialised. */
static void project_wipe(void *p, unsigned long n) { memset(p, 0, n); }

void cleared_by_a_helper(void) {
    unsigned char key[32] = {0};
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    project_wipe(key, sizeof key);
}

/* A wipe on each way out. report_dirty could still read the buffer through the
 * pointer get_secret was given, so the wipe before it stays; the other is dead,
 * and a request that is accepted leaves the secret on the stack. */
void two_exits(int request) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    if (!accepted(request)) {
        memset(key, 0, sizeof key);
        report_dirty();
        return;
    }
    consume(key, sizeof key);
    memset(key, 0, sizeof key);
}

/* A heap block, cleared when it arrives and again before it is freed. Nothing
 * reads freed memory, so the second one is dead. */
void cleared_before_free(void) {
    unsigned char *block = take_block();
    if (!block) return;
    memset(block, 0, 32);
    get_secret(block, 32);
    consume(block, 32);
    memset(block, 0, 32);
    free(block);
}

/* The wipe is read, through a pointer kept in a struct. The first checkpoint
 * does not connect that read with the buffer; once the struct is promoted it
 * is a plain read of it. The wipe stays. */
void read_through_a_field(void) {
    unsigned char key[32];
    struct view v = {key, sizeof key};
    get_secret(key, sizeof key);
    memset(key, 0, sizeof key);
    consume(v.bytes, v.length);
}

/* The wipe itself goes through such a pointer, and is lowered to a store into
 * the buffer once the struct is promoted. The wipe stays. */
void wiped_through_a_field(void) {
    unsigned long key;
    struct view v = {(unsigned char *)&key, sizeof key};
    get_secret(v.bytes, v.length);
    memset(v.bytes, 0, sizeof key);
    consume(v.bytes, v.length);
}

/* The source clears the buffer on one way out only, twice, and only reads it in
 * between. The second is redundant and goes; that way out is still cleared by the
 * first. The other was never cleared, and no pass did that. */
int one_exit_forgotten(int request) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    if (!accepted(request)) {
        memset(key, 0, sizeof key);
        unsigned long left = checksum(key, sizeof key);
        memset(key, 0, sizeof key);
        return left != 0;
    }
    consume(key, sizeof key);
    return 0;
}

/* No call site names the object here, so every zero store into the stack counts,
 * except the one that starts the loop counter. The buffer is read afterwards and
 * the wipe stays. */
void cleared_by_hand(void) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    for (unsigned long i = 0; i < sizeof key; i++) key[i] = 0;
    consume(key, sizeof key);
}

/* No wipe was ever written. `= {0}` and `= 0` are not one. */
void never_wiped(void) {
    unsigned char key[32] = {0};
    int status = 0;
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    note(&status);
}

/* Control: eight bytes of the caller's storage, cleared through a pointer
 * parameter. The first checkpoint sees a call on a pointer reloaded from the
 * parameter's stack slot; above -O0 the last one sees a store through the
 * parameter itself. */
void wipe_word_out(unsigned long *p) {
    memset(p, 0, sizeof *p);
}

/* Control: the wipe is read afterwards. */
void wipe_kept(void) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    memset(key, 0, sizeof key);
    consume(key, sizeof key);
}
FIXTURE_EOF
# A unit that is inlined into its caller and deleted, in a file of its own: what
# is left to go by is the number of wipe calls in the whole module.
cat > "$FX/scope/inlined.c" <<'FIXTURE_EOF'
#include <string.h>

/* opaque.c */
void get_secret(void *out, unsigned long n);
void consume(const void *in, unsigned long n);

/* Two calls to the wipe symbol, one of them an initialiser that has to stay.
 * With WIPE_IS_DEAD the wipe is the last thing done to the buffer and is
 * erased; without it the buffer is read afterwards. */
static void handle_secret(void) {
    unsigned char key[32] = {0};
    get_secret(key, sizeof key);
#ifdef WIPE_IS_DEAD
    consume(key, sizeof key);
    memset(key, 0, sizeof key);
#else
    memset(key, 0, sizeof key);
    consume(key, sizeof key);
#endif
}

void inlined_user(void) { handle_secret(); }

/* Control: lowered to a store above -O0, so it is one wipe and no call. */
void clear_word_out(unsigned long *p) { memset(p, 0, sizeof *p); }
FIXTURE_EOF
# The same question, for shapes that need more than telling two writes apart. Not
# called from main.c: each function is measured on its own.
cat > "$FX/scope/contents.c" <<'FIXTURE_EOF'
/* Can what was put into a buffer still reach the end of it without passing a
 * wipe? One function per shape in which counting zero writes gives the wrong
 * answer, in one direction or the other. "Stays" and "goes" are about the last
 * wipe above -O1. */

#define _GNU_SOURCE 1
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>

/* opaque.c */
void get_secret(void *out, unsigned long n);
int derive(void *out, unsigned long n);
void consume(const void *in, unsigned long n);
void note(const int *p);
int accepted(int request);
void report_dirty(void);
void wiped(void *p, unsigned long n);
void get_secret_and_forget(void *out __attribute__((noescape)), unsigned long n);
unsigned long checksum(const void *in, unsigned long n) __attribute__((pure));
void give_up(void) __attribute__((noreturn));
unsigned char *take_block(void);
void use_and_forget(const void *in __attribute__((noescape)), unsigned long n);
void wipe_elsewhere(unsigned long n, void *p);
void *__memset_chk(void *p, int c, unsigned long n, unsigned long size);

#ifdef PINNED /* every wipe is one that no compiler may leave out */
#define memset(p, byte, n) explicit_bzero(p, n)
#endif

struct key { unsigned char bytes[32]; };
struct session { unsigned char key[32]; int open; };
struct buffer { unsigned char *bytes; unsigned long length; };
struct node { struct node *next; unsigned char key[32]; };

/* ---- wipe helpers, all of them in the policy's list */

static void wipe_and_tell(void *p, unsigned long n) { memset(p, 0, n); wiped(p, n); }
static void wipe_and_unlock(void *p, unsigned long n) { memset(p, 0, n); munlock(p, n); }
static void wipe_and_fence(void *p, unsigned long n) {
    memset(p, 0, n);
    __asm__ volatile("/* keep */" : : "r"(p) : "memory");
}
static void wipe_and_free(void *p, unsigned long n) { memset(p, 0, n); wiped(p, n); free(p); }
static void wipe_length_first(unsigned long n, void *p) {
    memset(p, 0, n);
    __asm__ volatile("" : : "r"(p) : "memory");
}
static void wipe_buffer(struct buffer *b) {
    memset(b->bytes, 0, b->length);
    __asm__ volatile("" : : "r"(b->bytes) : "memory");
}
static void wipe_bytes(void *p, unsigned long n) {
    volatile unsigned char *q = p;
    while (n--) *q++ = 0;
}
static void *(*volatile any_memset)(void *, int, unsigned long) = memset;
static void wipe_unreadably(void *p, unsigned long n) { any_memset(p, 0, n); }
static void wipe_by_another(void *p, unsigned long n) { wipe_unreadably(p, n); }
static void wipe_plainly(void *p, unsigned long n) { memset(p, 0, n); }
static void wipe_if_any(void *p, unsigned long n) {
    if (!p || !n) return;
    memset(p, 0, n);
    wiped(p, n);
}
static void wipe_session(struct session *s) {
    memset(s->key, 0, sizeof s->key);
    __asm__ volatile("" : : "r"(s) : "memory");
    s->open = 0;
}

/* ---- a zero store beside the wipe */

/* `s.open = 0` is not a wipe of s, and stays. The wipe goes. */
void session_on_the_stack(void) {
    struct session s;
    get_secret(&s, sizeof s);
    consume(s.key, sizeof s.key);
    s.open = 0;
    report_dirty();
    memset(s.key, 0, sizeof s.key);
}

void session_on_the_heap(void) {
    struct session *s = (void *)take_block();
    get_secret(s, sizeof *s);
    consume(s->key, sizeof s->key);
    s->open = 0;
    report_dirty();
    memset(s, 0, sizeof *s);
    free(s);
}

void session_allocated_here(void) {
    struct session *s = malloc(sizeof *s);
    if (!s) return;
    get_secret(s, sizeof *s);
    consume(s->key, sizeof s->key);
    s->open = 0;
    report_dirty();
    memset(s->key, 0, sizeof s->key);
    free(s);
}

/* The key's wipe stays. `s.open = 0` goes, and it was no wipe: nothing cleared
 * those bytes after the second get_secret(). */
void session_used_again(void) {
    struct session s;
    get_secret(&s, sizeof s);
    consume(&s, sizeof s);
    memset(&s, 0, sizeof s);
    get_secret(s.key, sizeof s.key);
    consume(s.key, sizeof s.key);
    wipe_and_fence(s.key, sizeof s.key);
    s.open = 0;
}

void node_unlinked(struct node *n) {
    consume(n->key, sizeof n->key);
    n->next = 0;
    report_dirty();
    memset(n->key, 0, sizeof n->key);
    free(n);
}

/* ---- a helper that does something with the buffer after clearing it: stays */

void helper_with_a_hook(void) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    wipe_and_tell(key, sizeof key);
}

void helper_twice(void) {
    unsigned char first[32], second[32];
    get_secret(first, sizeof first);
    get_secret(second, sizeof second);
    consume(first, sizeof first);
    consume(second, sizeof second);
    wipe_and_tell(first, sizeof first);
    wipe_and_tell(second, sizeof second);
}

void helper_that_unlocks(void) {
    unsigned char key[32];
    mlock(key, sizeof key);
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    wipe_and_unlock(key, sizeof key);
}

void helper_with_a_fence(void) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    wipe_and_fence(key, sizeof key);
}

void helper_that_frees(void) {
    unsigned char *key = take_block();
    if (!key) return;
    get_secret(key, 32);
    consume(key, 32);
    wipe_and_free(key, 32);
}

/* The buffer is not argument 0. Eight bytes, so a store is what is left. */
void helper_length_first(void) {
    unsigned long key;
    get_secret(&key, sizeof key);
    consume(&key, sizeof key);
    wipe_length_first(sizeof key, &key);
}

void helper_takes_a_struct(void) {
    unsigned long key;
    struct buffer b = {(unsigned char *)&key, sizeof key};
    get_secret(b.bytes, b.length);
    consume(b.bytes, b.length);
    wipe_buffer(&b);
}

/* The helper calls memset through a volatile pointer. The wipe stays, and no
 * reading of the IR can say that it is one. */
void helper_unreadable(void) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    wipe_unreadably(key, sizeof key);
}

/* The same, one helper further in. */
void helper_unreadable_inside(void) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    wipe_by_another(key, sizeof key);
}

/* The copy is dead, because the wipe writes over it. The wipe stays with nothing
 * left to clear, and so does the call behind it. */
void copied_and_wiped(const void *other) {
    unsigned char key[32];
    memcpy(key, other, sizeof key);
    wipe_and_tell(key, sizeof key);
}

/* The buffer is split into its bytes, and the wipe stays in each of them. The only
 * object of its size is then the one that came with fetch_another(). */
static void fetch_another(void) {
    unsigned char other[32];
    get_secret(other, sizeof other);
    consume(other, sizeof other);
}

void split_into_bytes(const void *from) {
    unsigned char key[32];
    memcpy(key, from, sizeof key);
    wipe_bytes(key, sizeof key);
    fetch_another();
}

/* The loop is unrolled, so new wipes stand in front of a new call that fills the
 * buffer. They are out of the loop and it is out of fetch(). The last wipe goes. */
static void fetch(unsigned char *p) { get_secret(p, 32); consume(p, 32); }

void wiped_in_rounds(void) {
    unsigned char key[32];
    for (int i = 0; i < 2; i++) {
        get_secret(key, sizeof key);
        consume(key, sizeof key);
        memset(key, 0, sizeof key);
        report_dirty();
    }
    fetch(key);
    wipe_plainly(key, sizeof key);
}

/* The loop is unrolled here too. The first round keeps its wipe and the last one
 * loses it. accepted() may write to the buffer again, and is a new call in the
 * last round; the way out in the loop never had a wipe. */
int refused_in_rounds(void) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    for (int i = 0; i < 2; i++) {
        if (accepted(i)) return 1;
        memset(key, 0, sizeof key);
    }
    return 0;
}

/* The last round and the other way end in the same two calls once the last wipe is
 * gone, and are made one there. The other way never had a wipe. */
void sunk_into_one(void) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    if (accepted(1)) {
        for (int i = 0; i < 2; i++) {
            get_secret(key, sizeof key);
            consume(key, sizeof key);
            memset(key, 0, sizeof key);
        }
    } else {
        get_secret(key, sizeof key);
        consume(key, sizeof key);
    }
}

/* The loop is unrolled, so its wipe is there twice, and the number of wipes is what
 * it was although the last one is gone. The way that ends in the other free() never
 * had one. */
static int derive_and_use(unsigned char *p) {
    if (derive(p, 32)) return -1;
    consume(p, 32);
    return 0;
}

void one_too_many(void) {
    unsigned char *key = take_block();
    if (!key) return;
    for (int i = 0; i < 2; i++) {
        get_secret(key, 32);
        if (accepted(i)) {
            memset(key, 0, 32);
            consume(key, 32);
        }
    }
    if (derive_and_use(key)) {
        wipe_plainly(key, 32);
        free(key);
        return;
    }
    free(key);
}

/* ---- a wipe written by hand, beside `= {0}` on another buffer. Clang makes that
 * a call to the wipe's own llvm.memset, and it names the wrong object. */

void hand_wipe_volatile(void) {
    unsigned char key[32];
    char message[64] = {0};
    get_secret(key, sizeof key);
    get_secret(message, sizeof message);
    consume(message, sizeof message);
    consume(key, sizeof key);
    volatile unsigned char *p = key;
    for (unsigned long i = 0; i < sizeof key; i++) p[i] = 0;
}

void hand_wipe_counting_down(void) {
    unsigned char key[32];
    char message[64] = {0};
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    note((int *)message);
    volatile unsigned char *p = key;
    unsigned long n = sizeof key;
    while (n--) *p++ = 0;
}

void hand_wipe_words(void) {
    unsigned long key[4];
    char message[64] = {0};
    get_secret(key, sizeof key);
    get_secret(message, sizeof message);
    consume(message, sizeof message);
    consume(key, sizeof key);
    key[0] = key[1] = key[2] = key[3] = 0;
    __asm__ volatile("" : : "r"(key) : "memory");
}

void hand_wipe_read(void) {
    unsigned char key[32];
    char message[64] = {0};
    get_secret(key, sizeof key);
    get_secret(message, sizeof message);
    consume(message, sizeof message);
    for (unsigned long i = 0; i < sizeof key; i++) key[i] = 0;
    consume(key, sizeof key);
}

/* Goes. */
void hand_wipe_dead(void) {
    unsigned char key[32];
    char message[64] = {0};
    get_secret(key, sizeof key);
    get_secret(message, sizeof message);
    consume(message, sizeof message);
    consume(key, sizeof key);
    for (unsigned long i = 0; i < sizeof key; i++) key[i] = 0;
}

/* ---- `k = (struct key){0}`: a temporary is zeroed and copied */

void assigned_and_kept(void) {
    struct key k;
    get_secret(&k, sizeof k);
    consume(&k, sizeof k);
    k = (struct key){0};
    report_dirty();
}

void assigned_and_dead(void) {
    struct key k;
    get_secret(&k, sizeof k);
    consume(&k, sizeof k);
    k = (struct key){0};
}

void assigned_before_free(struct key *k) {
    get_secret(k, sizeof *k);
    consume(k, sizeof *k);
    *k = (struct key){0};
    free(k);
}

/* ---- ways out */

/* One wipe for both ways out. Jump threading makes two of it, and the one on the
 * way that does not report goes. */
void one_wipe_two_ways(int request) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    int ok = accepted(request);
    if (ok) consume(key, sizeof key);
    memset(key, 0, sizeof key);
    if (!ok) report_dirty();
}

int wipe_at_the_label(int request) {
    unsigned char key[32];
    int rc = -1;
    get_secret(key, sizeof key);
    if (!accepted(request)) goto out;
    consume(key, sizeof key);
    rc = 0;
out:
    memset(key, 0, sizeof key);
    if (rc) report_dirty();
    return rc;
}

/* The first way out was never cleared. The wipe on the last one goes. */
int early_return(int request) {
    unsigned char key[32];
    if (derive(key, sizeof key)) return -1;
    if (!accepted(request)) {
        memset(key, 0, sizeof key);
        report_dirty();
        return -2;
    }
    consume(key, sizeof key);
    memset(key, 0, sizeof key);
    return 0;
}

/* The same early return, and both wipes stay. One memset is left of the two. */
int two_ways_merged(int request) {
    unsigned char key[32];
    if (derive(key, sizeof key)) return -1;
    if (!accepted(request)) {
        report_dirty();
        memset(key, 0, sizeof key);
        report_dirty();
        return -2;
    }
    consume(key, sizeof key);
    memset(key, 0, sizeof key);
    report_dirty();
    return 0;
}

/* Only the way that fails was ever cleared, and that wipe goes. */
int wiped_on_failure_only(void) {
    unsigned char key[32];
    if (derive(key, sizeof key)) {
        memset(key, 0, sizeof key);
        return -1;
    }
    consume(key, sizeof key);
    report_dirty();
    return 0;
}

/* As early_return, and nothing is called on the way whose wipe goes. */
int nothing_called_on_the_way(int request) {
    unsigned char key[32];
    if (derive(key, sizeof key)) return -1;
    if (accepted(request)) {
        consume(key, sizeof key);
        memset(key, 0, sizeof key);
        report_dirty();
        return 1;
    }
    memset(key, 0, sizeof key);
    return 0;
}

/* The last wipe is on two ways and becomes two, and the one on the way that does
 * not report goes. As many are left as there were, and the test that told the
 * ways apart was in a helper. */
static int fill_again(unsigned char *p) {
    if (derive(p, 32)) return -1;
    consume(p, 32);
    return 0;
}

int wipe_on_two_ways(int request) {
    unsigned char key[32];
    unsigned long sum = 0;
    if (derive(key, sizeof key)) return -1;
    if (accepted(request)) {
        sum = checksum(key, sizeof key);
    } else {
        get_secret(key, sizeof key);
        if (fill_again(key)) return -2;
    }
    memset(key, 0, sizeof key);
    if (sum) report_dirty();
    return 0;
}

/* The caller's memory, cleared for one kind and used for the others, as it was in
 * the source. Nobody may leave out a wipe that the caller can see. */
void cleared_for_one_kind(struct buffer *b, int kind) {
    unsigned long word;
    if (kind == 1) {
        if (derive(&word, sizeof word)) return;
    } else {
        get_secret(&word, sizeof word);
    }
    consume(&word, sizeof word);
    switch (kind) {
    case 1: memset(b->bytes, 0, b->length); break;
    case 2: b->bytes[0] = (unsigned char)word; break;
    default: report_dirty();
    }
}

/* Both wipes stay, and between the secret and them is a call that ends the
 * program with the secret in place. That was so in the source. */
void gives_up_in_between(int request) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    if (!accepted(request)) give_up();
    consume(key, sizeof key);
    memset(key, 0, sizeof key);
    report_dirty();
}

/* The last thing the unit does is not to return. The wipe stays. */
void wiped_then_gives_up(int request) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    if (!accepted(request)) {
        memset(key, 0, sizeof key);
        give_up();
    }
    consume(key, sizeof key);
    memset(key, 0, sizeof key);
    report_dirty();
}

/* The block is new on every round, and is cleared on both ways to the next. The
 * second wipe goes. */
void two_ways_in_a_loop(int rounds) {
    for (int i = 0; i < rounds; i++) {
        unsigned char key[32];
        get_secret(key, sizeof key);
        if (!accepted(i)) {
            memset(key, 0, sizeof key);
            report_dirty();
            continue;
        }
        consume(key, sizeof key);
        memset(key, 0, sizeof key);
    }
}

/* The wipe at the end goes, and the one inside the loop stays. Clang stores where
 * the `return` has to go, runs the clean-up of the inner scope and switches on
 * what it stored, so that at the first checkpoint a way seems to lead from every
 * round of the loop to the return. */
int returns_from_a_loop(int rounds) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    for (int i = 0; i < rounds; i++) {
        unsigned char block[16];
        get_secret(block, sizeof block);
        consume(block, sizeof block);
        if (accepted(i)) {
            memset(key, 0, sizeof key);
            return -1;
        }
    }
    consume(key, sizeof key);
    memset(key, 0, sizeof key);
    report_dirty();
    return 0;
}

/* Both stay. */
int returns_from_a_loop_clean(int rounds) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    for (int i = 0; i < rounds; i++) {
        unsigned char block[16];
        get_secret(block, sizeof block);
        consume(block, sizeof block);
        if (accepted(i)) {
            memset(key, 0, sizeof key);
            report_dirty();
            return -1;
        }
    }
    consume(key, sizeof key);
    memset(key, 0, sizeof key);
    report_dirty();
    return 0;
}

/* Cleared if it was filled, and the test for that is a variable. The first wipe
 * stays, the second goes. */
void two_wipes_if_filled(int request) {
    unsigned char key[32];
    int filled = 0;
    if (accepted(request)) {
        get_secret(key, sizeof key);
        filled = 1;
        consume(key, sizeof key);
    }
    if (accepted(request + 1)) {
        if (filled) memset(key, 0, sizeof key);
        report_dirty();
        return;
    }
    if (filled) memset(key, 0, sizeof key);
}

/* The same with one wipe. Goes. */
void wiped_if_filled(int request) {
    unsigned char key[32];
    int filled = 0;
    if (accepted(request)) {
        get_secret(key, sizeof key);
        filled = 1;
        consume(key, sizeof key);
    }
    if (filled) memset(key, 0, sizeof key);
}

/* The test is of a counter. It is loaded at both places, and is one value once it
 * is in a register, so that the test that stays looks like the one that went with
 * the second wipe. The first wipe stays. */
void two_wipes_if_counted(int rounds) {
    unsigned char key[32];
    int used = 0;
    for (int i = 0; i < rounds; i++) {
        if (!accepted(i)) continue;
        get_secret(key, sizeof key);
        consume(key, sizeof key);
        used++;
    }
    if (accepted(rounds)) {
        if (used) memset(key, 0, sizeof key);
        report_dirty();
        return;
    }
    if (used) memset(key, 0, sizeof key);
}

/* Without the flag there is a way round the first wipe, but the program never takes
 * it. That wipe goes, because the other clears the same bytes later. The other is
 * there on one of two ways only. */
void flag_beside_another_wipe(int request) {
    unsigned char key[32];
    int filled = 0, again = accepted(request);
    get_secret(key, sizeof key);
    filled = 1;
    if (filled) memset(key, 0, sizeof key);
    if (again) wipe_bytes(key, sizeof key);
}

/* The loop is unrolled, so that there are as many wipes as before, and the last one
 * goes. The last derive() is a copy of the one in the loop, whose ways were all
 * cleared. It might as well be one of the first, which never was on failure. */
void copy_of_either(void) {
    unsigned char key[32];
    if (derive(key, sizeof key)) return;
    for (int i = 0; i < 2; i++) {
        memset(key, 0, sizeof key);
        if (derive(key, sizeof key)) {
            wipe_and_tell(key, sizeof key);
            return;
        }
    }
    memset(key, 0, sizeof key);
}

/* On failure the buffer is cleared only if the caller asks for it, and that wipe
 * goes. The other two stay. In the source the second had nothing left to clear; once
 * they are inlined it stands behind the wiped() of the first, which may have written
 * something. That does not make it stand in for the one that is gone. */
void wiped_on_request(int clear) {
    unsigned char key[32];
    if (derive(key, sizeof key)) {
        if (clear) memset(key, 0, sizeof key);
        return;
    }
    consume(key, sizeof key);
    wipe_and_tell(key, sizeof key);
    wipe_and_tell(key, sizeof key);
}

/* The last wipe goes, and the loop is unrolled, so that there are more of them than
 * before. The last round's get_secret() had the wipe of the next round ahead, as far
 * as the loop shows, or this one. */
void rounds_make_it_up(int each, int last) {
    unsigned char *key = take_block();
    if (!key) return;
    for (int i = 0; i < 3; i++) {
        if (each) memset(key, 0, 32);
        get_secret(key, 32);
        consume(key, 32);
    }
    if (last) memset(key, 0, 32);
    free(key);
}

/* Only one way was ever cleared. The two calls that fill become one, in front of
 * the test, and the wipe stays. */
void filled_on_both_ways(int request) {
    unsigned char key[32];
    if (accepted(request)) {
        get_secret(key, sizeof key);
        consume(key, sizeof key);
        memset(key, 0, sizeof key);
        report_dirty();
    } else {
        get_secret(key, sizeof key);
        report_dirty();
    }
}

/* ---- more than one wipe, or more than one object */

static void trace(const void *p) { (void)p; }

/* The wipe of the caller's buffer stays, the other goes. */
void checked_beside_output(unsigned char *out) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    memset(out, 0, 32);
    memset(key, 0, sizeof key);
    if (key[0]) report_dirty();
}

void traced_beside_output(unsigned char *out) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    memset(key, 0, sizeof key);
    trace(key);
    memset(out, 0, 32);
}

/* The first wipe stays, the second goes. */
void used_twice(void) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    memset(key, 0, sizeof key);
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    memset(key, 0, sizeof key);
    trace(key);
}

void word_used_twice(void) {
    unsigned long key;
    get_secret(&key, sizeof key);
    consume(&key, sizeof key);
    memset(&key, 0, sizeof key);
    get_secret(&key, sizeof key);
    consume(&key, sizeof key);
    memset(&key, 0, sizeof key);
}

/* get_secret may have kept the address, and report_dirty may fill the buffer
 * again. The second wipe goes. */
void filled_behind_our_back(void) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    memset(key, 0, sizeof key);
    report_dirty();
    memset(key, 0, sizeof key);
}

/* Nothing fills the buffer between the two wipes, so one is enough. The first
 * stays, because the check reads it. */
void wiped_checked_wiped(const unsigned char *zeros) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    memset(key, 0, sizeof key);
    int left = memcmp(key, zeros, sizeof key);
    memset(key, 0, sizeof key);
    report_dirty();
    if (left) report_dirty();
}

/* Two memsets of half the buffer, and both go. */
void wiped_in_halves(void) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    memset(key, 0, 16);
    memset(key + 16, 0, 16);
}

static struct { int counts[16]; } statistics;
int first_count(void) { return statistics.counts[0]; }
static void reset_statistics(void) { memset(&statistics, 0, sizeof statistics); }

/* The memset that is left is another object's, and came from a helper. */
void heap_beside_a_global(void) {
    unsigned char *key = take_block();
    if (!key) return;
    get_secret(key, 32);
    consume(key, 32);
    reset_statistics();
    memset(key, 0, 32);
    free(key);
}

int heap_beside_output(unsigned char *out, int request) {
    unsigned char *key = take_block();
    if (!key) return -1;
    get_secret(key, 32);
    if (!accepted(request)) {
        memset(out, 0, 32);
        memset(key, 0, 32);
        free(key);
        return -1;
    }
    consume(key, 32);
    memset(key, 0, 32);
    free(key);
    return 0;
}

/* explicit_bzero of the stack buffer stays. */
void heap_beside_a_kept_wipe(void) {
    unsigned char key[32];
    unsigned char *block = take_block();
    get_secret(key, sizeof key);
    get_secret(block, 32);
    consume(block, 32);
    memset(block, 0, 32);
    free(block);
    consume(key, sizeof key);
    explicit_bzero(key, sizeof key);
}

/* There is no block on the way where its address is null, and the test for that is
 * made together with another. Stays. */
static unsigned char *checked_block(unsigned long n) {
    unsigned char *p = take_block();
    if (!p && n) report_dirty();
    return p;
}

void block_from_a_helper(unsigned long n) {
    unsigned char *key = checked_block(n);
    if (!key) return;
    get_secret(key, 32);
    consume(key, 32);
    explicit_bzero(key, 32);
    free(key);
}

/* A structure passed by value is this function's own memory. */
void passed_by_value(struct key k) {
    unsigned char other[32];
    get_secret(other, sizeof other);
    consume(other, sizeof other);
    memset(other, 0, sizeof other);
    report_dirty();
    consume(&k, sizeof k);
    memset(&k, 0, sizeof k);
}

/* The caller can see what is in *out, so its wipe stays; the other goes. */
void *returns_what_it_wiped(unsigned char *out) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    memset(out, 0, 32);
    memset(key, 0, sizeof key);
    return out;
}

/* ---- pointers */

/* Which buffer the last wipe clears is not known until the program runs. */
void one_of_two(int request) {
    unsigned char first[32], second[32];
    unsigned char *p = first;
    if (accepted(request)) p = second;
    get_secret(first, sizeof first);
    get_secret(second, sizeof second);
    consume(first, sizeof first);
    consume(second, sizeof second);
    memset(second, 0, sizeof second);
    report_dirty();
    memset(p, 0, 32);
}

/* The test comes again behind the wipe, so the code between is copied, and in each
 * copy the wipe is that of one buffer. Both stay. */
void one_of_two_apart(int request) {
    unsigned char first[32], second[32], *p;
    get_secret(first, sizeof first);
    get_secret(second, sizeof second);
    int other = accepted(request);
    if (other) {
        consume(second, sizeof second);
        p = second;
    } else {
        consume(first, sizeof first);
        p = first;
    }
    memset(p, 0, 32);
    if (other) report_dirty();
    else note(&request);
}

/* The same without the call that kept the wipe of `first`. That one goes. */
void one_of_two_apart_dead(int request) {
    unsigned char first[32], second[32], *p;
    get_secret(first, sizeof first);
    get_secret(second, sizeof second);
    int other = accepted(request);
    if (other) {
        consume(second, sizeof second);
        p = second;
    } else {
        consume(first, sizeof first);
        p = first;
    }
    memset(p, 0, 32);
    if (other) report_dirty();
}

/* The first checkpoint sees a call that returns some pointer, and not which. */
static unsigned char *bytes_of(struct buffer *b) { return b->bytes; }

void filled_through_an_accessor(void) {
    unsigned char key[32];
    struct buffer b = {key, sizeof key};
    get_secret(bytes_of(&b), b.length);
    consume(bytes_of(&b), b.length);
    memset(bytes_of(&b), 0, b.length);
    report_dirty();
}

/* strcpy fills the buffer and returns it. The wipe goes. */
void filled_by_strcpy(const char *s) {
    char key[32];
    consume(strcpy(key, s), sizeof key);
    memset(key, 0, sizeof key);
}

/* ---- lengths the compiler does not know */

/* Nothing is cleared when n is 0, and nothing is there to clear. Stays. */
void wiped_by_length(unsigned long n) {
    unsigned char key[64];
    if (n > sizeof key) return;
    get_secret(key, n);
    consume(key, n);
    if (n) memset(key, 0, n);
    wiped(key, n);
}

/* Goes. */
void wiped_by_length_dead(unsigned long n) {
    unsigned char key[64];
    if (n > sizeof key) return;
    get_secret(key, n);
    consume(key, n);
    if (n) memset(key, 0, n);
}

/* Nothing is put into the buffer on the way that clears it early, and the helper
 * calls its hook all the same. Both wipes stay. */
void cleared_before_filled(int request) {
    unsigned char key[32];
    if (accepted(request)) {
        wipe_and_tell(key, sizeof key);
        return;
    }
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    wipe_and_tell(key, sizeof key);
}

/* A copy that is dead, and a wipe that is dead with it. Nothing was lost: on the
 * way that does put something in, the source never cleared it. The wipe of *out
 * stays. */
int copy_and_wipe_dead(unsigned char *out, const void *other, int request) {
    unsigned char key[32];
    if (accepted(request)) {
        get_secret(key, sizeof key);
        consume(key, sizeof key);
        return 1;
    }
    memcpy(key, other, sizeof key);
    memset(key, 0, sizeof key);
    memset(out, 0, 32);
    return 0;
}

/* The call that fills s, and the wipe, are duplicated for the two ways. On one of
 * them the wipe goes. That a helper which was inlined behind it also wrote to s
 * says nothing about the copy of the fill. */
static void start_over(struct session *s) { s->open = 0; }

void duplicated_fill(unsigned char *out, int request) {
    struct session s;
    unsigned long sum = 0;
    if (accepted(request)) {
        consume(s.key, sizeof s.key);
        sum = checksum(s.key, sizeof s.key);
    }
    get_secret_and_forget(s.key, sizeof s.key);
    memset(out, 0, 32);
    consume(out, 32);
    memset(&s, 0, sizeof s);
    start_over(&s);
    if (sum) report_dirty();
}

/* A block that nothing reads leaves with everything done to it. */
void block_optimised_away(int request) {
    int *pair = malloc(2 * sizeof *pair);
    if (!pair) return;
    pair[0] = request;
    pair[1] = request * 3;
    if (pair[0] + pair[1] > 9) report_dirty();
    memset(pair, 0, 2 * sizeof *pair);
    free(pair);
}

/* trace() might put something into the block, as far as the first checkpoint reads
 * it. It does not, and malloc() and the memset become calloc(). */
void cleared_on_arrival(void) {
    unsigned char *block = malloc(32);
    if (!block) return;
    trace(block);
    memset(block, 0, 32);
    consume(block, 32);
    free(block);
}

/* A loop inside a helper. Stays. */
void wiped_by_length_in_a_loop(unsigned long n) {
    unsigned char key[64];
    if (n > sizeof key) return;
    get_secret(key, n);
    consume(key, n);
    wipe_bytes(key, n);
}

/* ---- no wipe in the source, only a buffer that starts out clear */

/* The policy marks the field. The first checkpoint sees its address come out of the
 * call that carries the mark. */
struct marked { __attribute__((annotate("vg:property:secret"))) unsigned char key[32]; int open; };

void never_wiped_field(void) {
    struct marked s;
    memset(s.key, 0, sizeof s.key);
    get_secret(s.key, sizeof s.key);
    consume(s.key, sizeof s.key);
}

/* By the helper that wipes elsewhere, which puts nothing in. */
void never_wiped_by_a_helper(void) {
    unsigned char key[32];
    wipe_plainly(key, sizeof key);
    memset(key, 0, sizeof key);
    get_secret(key, sizeof key);
    consume(key, sizeof key);
}

/* A new buffer every round, which -O0 does not say. */
void never_wiped_in_a_loop(int rounds) {
    for (int i = 0; i < rounds; i++) {
        unsigned char key[32] = {0};
        get_secret(key, sizeof key);
        consume(key, sizeof key);
    }
}

/* ---- something else written over a wipe */

/* The bytes that were replaced need no wipe, and the rest keeps it. */
void replaced_in_part(const void *other) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    memset(key, 0, sizeof key);
    memcpy(key, other, 16);
    consume(key, sizeof key);
}

/* The same by strcpy, which is not known to write five bytes before it is a memcpy. */
void replaced_by_strcpy(void) {
    char key[32];
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    memset(key, 0, sizeof key);
    strcpy(key, "none");
    consume(key, sizeof key);
}

/* All of the wipe is written over, so it goes and nothing is left of the secret. No
 * zero write is left to call PRESENT, and nothing is uncleared that would be LOST. */
void replaced_whole(const void *other) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    memset(key, 0, sizeof key);
    memcpy(key, other, sizeof key);
    consume(key, sizeof key);
}

/* The same, and the other wipe goes with what it cleared: `span` is two values above
 * -O0 and no memory. */
void replaced_and_gone(void) {
    unsigned char key[32], *block = take_block();
    struct { unsigned long from, to; } span = {checksum(block, 32), 8};
    if (span.from < span.to) report_dirty();
    memset(&span, 0, sizeof span);
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    memset(key, 0, sizeof key);
    memcpy(key, block, sizeof key);
    consume(key, sizeof key);
}

/* The policy names wipe_and_tell() here and not memset(). What goes is no wipe. */
void cleared_but_not_named(void) {
    char text[32] = "none";
    unsigned char *block = take_block();
    consume(text, sizeof text);
    get_secret(block, 32);
    consume(block, 32);
    wipe_and_tell(block, 32);
    memset(text, 0, sizeof text);
}

/* ---- one shape for each rule that no function above depends on */

/* Two calls set the flag, and what is left of it above -O0 is a value and no store:
 * nothing copies the loop to be rid of it. Stays. */
void wiped_if_either_filled(int request) {
    unsigned char key[32];
    int filled = 0;
    if (accepted(request)) {
        get_secret_and_forget(key, sizeof key);
        filled = 1;
    } else if (accepted(request)) {
        get_secret_and_forget(key, sizeof key);
        filled = 1;
    }
    for (int i = 0; i < request; i++) report_dirty();
    if (filled) wipe_and_tell(key, sizeof key);
}

/* On failure other bytes are written over the secret, and nobody reads them: that write
 * goes, the secret is left, and it is no wipe that is gone. The wipe stays. */
void overwritten_on_failure(int request) {
    unsigned char key[32], *block = take_block();
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    if (accepted(request)) {
        memcpy(key, block, sizeof key);
        return;
    }
    wipe_and_tell(key, sizeof key);
}

/* The caller's memory, which is left as it is on failure. `rounds` stays 0, so the first
 * wipe goes. The second stays, and no compiler may leave out one that has to run. */
void output_cleared_for_no_round(unsigned char *out, int request) {
    int rounds = 0;
    if (derive(out, 32)) {
        consume(out, 32);
        return;
    }
    for (int i = 0; i < request; i++)
        if (rounds) wipe_and_tell(out, 32);
    report_dirty();
    wipe_and_tell(out, 32);
}

static void load(void *p, unsigned long n) { get_secret(p, n); consume(p, n); }
static int try_load(void *p, unsigned long n) {
    if (derive(p, n)) return -1;
    consume(p, n);
    return 0;
}

/* What the pointer led to before is cleared by an assignment, which goes. */
void assigned_on_the_heap(void) {
    struct key *k = (struct key *)take_block();
    consume(k, sizeof *k);
    *k = (struct key){0};
    free(k);
}

/* The helper's wipe is of another object, and so is the call behind it. Both stay. */
void hook_beside(void) {
    unsigned char key[32], *block = take_block();
    get_secret(key, sizeof key);
    memset(key, 0, sizeof key);
    wipe_and_tell(block, 32);
}

/* The helper asks whether there is anything to clear. Stays. */
void helper_asks_first(void) {
    unsigned char *block = take_block();
    get_secret(block, 32);
    consume(block, 32);
    wipe_if_any(block, 32);
    free(block);
}

/* One way frees without a wipe. The wipe of the other stays. */
void freed_on_both_ways(void) {
    unsigned char *block = malloc(32);
    if (derive(block, 32)) {
        free(block);
        return;
    }
    consume(block, 32);
    wipe_bytes(block, 32);
    free(block);
}

/* Stays, behind a counter that the compiler turns into the test it depends on. */
void wiped_on_failure_if_asked(int request) {
    unsigned char *block = malloc(32);
    int again = 0;
    if (accepted(request)) again++;
    else memcpy(block, &request, sizeof request);
    if (derive(block, 32)) {
        if (again) wipe_and_fence(block, 32);
        return;
    }
    free(block);
}

/* The only wipe is behind a test, and goes with it. */
void wiped_if_asked(int request) {
    struct session s;
    load(s.key, sizeof s.key);
    if (request) memset(&s, 0, sizeof s);
}

/* The same for what a caller's block already held. */
void as_found_if_asked(unsigned char *block, int request, unsigned char *out) {
    memset(out, 0, 32);
    if (request) memset(block, 0, 32);
    free(block);
}

/* The flag is asked behind a loop with a buffer of its own. Stays. */
void filled_before_rounds(int request, int rounds) {
    unsigned char *block = malloc(32);
    int filled = 0;
    if (accepted(request)) {
        load(block, 32);
        filled = 1;
    }
    for (int i = 0; i < rounds; i++) {
        unsigned char key[32];
        load(key, sizeof key);
        memset(key, 0, sizeof key);
        report_dirty();
    }
    if (!filled) report_dirty();
    else wipe_and_tell(block, 32);
    free(block);
}

/* `used > 0` becomes `rounds < 1`, with the branch turned round. Stays. */
void wiped_if_any_round(int rounds) {
    unsigned char *block = take_block();
    int used = 0;
    for (int i = 0; i < rounds; i++) {
        get_secret(block, 32);
        used += 32;
    }
    if (used > 0) wipe_and_tell(block, 32);
    free(block);
}

/* The same with a wipe that goes, beside one that stays. */
void wiped_if_any_round_dead(int rounds, unsigned char *out) {
    unsigned char *block = take_block();
    int used = 0;
    consume(out, 32);
    memset(out, 0, 32);
    for (int i = 0; i < rounds; i++) {
        get_secret(block, 32);
        used += 2;
    }
    if (used > 0) memset(block, 0, 32);
    free(block);
}

/* The counter is asked with another test before it, and the two become one that is
 * turned round. Which side of it is which is not known. The wipe stays. */
void wiped_if_any_round_asked(int request, int rounds) {
    unsigned char key[32];
    int used = 0;
    if (!accepted(request))
        for (int i = 0; i < rounds; i++) used += 2;
    if (!accepted(request + 1)) get_secret(key, sizeof key);
    if (used > 0) wipe_and_fence(key, sizeof key);
}

/* The counter is set back before it is asked, so the wipe of the block never runs.
 * That of `out` stays. */
void counter_set_back(unsigned char *out, int rounds) {
    unsigned char *block = take_block();
    int used = 0;
    for (int i = 0; i < rounds; i++) used++;
    if (used) {
        load(block, 32);
        used = 0;
    }
    if (used) memset(block, 0, 32);
    memset(out, 0, 32);
}

/* Every round clears what an earlier one may have left. One of the two that the loop
 * becomes goes, and so does the one behind the loop. */
void helper_in_rounds(int last) {
    unsigned char *key = take_block(), *other = malloc(32);
    for (int i = 0; i < 2; i++) {
        memset(key, 0, 32);
        load(other, 32);
    }
    if (last) memset(key + 16, 0, 16);
    free(key);
}

/* The failing way is cleared only if asked to, and that wipe goes. The helper's call
 * was open on that way before. */
void failure_if_asked(int request) {
    unsigned char key[32];
    if (try_load(key, sizeof key)) {
        if (request) memset(key, 0, sizeof key);
        return;
    }
    wipe_bytes(key, sizeof key);
}

/* Two calls that fill, one of them cleared. Both stay, and so does the wipe, but the
 * helper's call may be a copy of either. */
void copy_of_a_closed_one(int request) {
    unsigned char *block = malloc(32);
    if (accepted(request)) load(block, 32);
    use_and_forget(block, 32);
    if (accepted(request + 1)) {
        get_secret(block, 32);
        memset(block, 0, 32);
        report_dirty();
    }
    free(block);
}

/* The way that gives up clears first, and that wipe goes: with the block, or because
 * nobody can look at the buffer any more. */
void freed_and_gives_up(int request) {
    unsigned char *block = take_block();
    get_secret(block, 32);
    if (!accepted(request)) {
        memset(block, 0, 32);
        free(block);
        give_up();
    }
    consume(block, 32);
    wipe_and_tell(block, 32);
    free(block);
}

void cleared_and_gives_up(int request) {
    unsigned char key[32];
    get_secret_and_forget(key, sizeof key);
    if (!accepted(request)) {
        memset(key, 0, sizeof key);
        give_up();
    }
    use_and_forget(key, sizeof key);
    wipe_and_tell(key, sizeof key);
}

/* The body of this one is in another file. Its wipe stays, and the second goes. */
void wiped_elsewhere(void) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    wipe_elsewhere(sizeof key, key);
    memset(key, 0, sizeof key);
}

/* `s->open = 0` in the helper is no wipe of the structure. Stays. */
void helper_resets(void) {
    struct session s;
    get_secret(&s, sizeof s);
    consume(&s, sizeof s);
    wipe_session(&s);
}

/* The unit's own copy of an argument, cleared on two ways. One goes. */
void by_value_twice(struct key k, int request) {
    consume(&k, sizeof k);
    if (accepted(request)) {
        memset(&k, 0, sizeof k);
        report_dirty();
        return;
    }
    consume(&k, sizeof k);
    memset(&k, 0, sizeof k);
}

/* Never freed, but nobody else knows the block either. One of the wipes goes. */
void block_leaked(int request) {
    unsigned char *block = malloc(32);
    if (!block) return;
    get_secret_and_forget(block, 32);
    if (accepted(request)) {
        memset(block, 0, 32);
        use_and_forget(block, 32);
        return;
    }
    use_and_forget(block, 32);
    memset(block, 0, 32);
}

/* The two tests do not go together, so the wipe never runs, and is left out. The
 * program is as it was. LOST is a false alarm. */
void wipe_that_never_runs(unsigned char *out, int kind) {
    consume(out, 32);
    if (kind == 0)
        if (kind > 1) memset(out, 0, 32);
}

/* The structure is cleared by hand, and `s.open = 0` is another object's. Stays. */
void hand_beside_a_field(void) {
    struct session s;
    unsigned char key[32];
    get_secret(&s, sizeof s);
    get_secret(key, sizeof key);
    consume(&s, sizeof s);
    volatile unsigned char *p = key;
    for (int i = 0; i < 32; i++) p[i] = 0;
    s.open = 0;
}

/* The first checkpoint sees a call that returns some pointer. By the last it is one
 * of two, and the wipe is there. */
static unsigned char *either(unsigned char *a, unsigned char *b, int which) {
    return which ? a : b;
}
void wiped_through_a_choice(int request) {
    unsigned char first[32], second[32];
    int which = accepted(request);
    load(first, sizeof first);
    load(second, sizeof second);
    memset(either(first, second, which), 0, 32);
    consume(first, sizeof first);
    consume(second, sizeof second);
}

/* Clears the half that nothing was put into. */
void never_wiped_half(const void *other) {
    unsigned char key[32];
    memcpy(key + 16, other, 16);
    __memset_chk(key, 0, 16, sizeof key);
    consume(key, sizeof key);
}

/* A test and a free, and nothing that clears. */
void never_wiped_block(void) {
    unsigned char *block = malloc(32);
    if (!block) return;
    for (int i = 0; i < 2; i++) report_dirty();
}

/* A store of zero does all of the wipe's work, so the wipe goes and nothing is left. */
void set_to_zero_first(void) {
    unsigned long key;
    get_secret_and_forget(&key, sizeof key);
    use_and_forget(&key, sizeof key);
    key = 0;
    unsigned long sum = checksum(&key, sizeof key);
    memset(&key, 0, sizeof key);
    if (sum) report_dirty();
}

/* The same switch twice. The wipe in the second one is on two ways, and one copy
 * goes. */
void switched_twice(int request) {
    unsigned char key[32];
    int step = 0;
    if (accepted(request)) step = request;
    switch (step) {
    case 3: load(key, sizeof key); break;
    case 4: report_dirty(); break;
    }
    if (accepted(1)) {
        switch (step) {
        case 3: memset(key, 0, sizeof key); break;
        case 5: report_dirty(); break;
        }
        report_dirty();
        return;
    }
    switch (step) {
    case 3: memset(key, 0, sizeof key); break;
    case 5: note(&request); break;
    }
}

/* The two calls become one in front of the test, and the wipe goes. What is left of
 * them may be the call that never had a wipe. */
void filled_once_for_both(int request, unsigned char *out) {
    unsigned char key[32];
    consume(out, 32);
    memset(out, 0, 32);
    if (accepted(request)) {
        get_secret(key, sizeof key);
        memset(key, 0, sizeof key);
    } else {
        get_secret(key, sizeof key);
    }
}

/* `p` may be the buffer that is cleared behind it. That wipe goes, and the one through
 * `p` does not say that it did the work. */
void one_of_two_and_one(int request, unsigned char *out) {
    unsigned char key[32], *p = accepted(request) ? key : out;
    load(key, sizeof key);
    wipe_and_fence(p, 32);
    memset(key, 0, sizeof key);
}

/* The same with a wipe that stays. */
void one_of_two_and_one_kept(int request, unsigned char *out) {
    unsigned char key[32], *p = accepted(request) ? key : out;
    load(key, sizeof key);
    wipe_and_fence(p, 32);
    wipe_and_fence(key, sizeof key);
}

/* The two calls to explicit_bzero become one, through a pointer to either buffer. It
 * does the work of both of them, and not that of the wipes that go. */
void one_wipe_for_either(int request) {
    unsigned char first[32], second[32];
    load(first, sizeof first);
    load(second, sizeof second);
    if (accepted(request)) explicit_bzero(first, sizeof first);
    else explicit_bzero(second, sizeof second);
    memset(first, 0, sizeof first);
    memset(second, 0, sizeof second);
}

/* The same where no other wipe is needed. */
void one_wipe_for_either_kept(int request) {
    unsigned char first[32], second[32];
    if (accepted(request)) {
        load(first, sizeof first);
        explicit_bzero(first, sizeof first);
    } else {
        load(second, sizeof second);
        explicit_bzero(second, sizeof second);
    }
}

/* The two calls of get_secret at the end become one, through a pointer to either
 * buffer. The wipe in front of it stays. */
void filled_through_either(int request) {
    unsigned char key[32], other[32];
    get_secret_and_forget(key, sizeof key);
    if (accepted(request)) {
        get_secret_and_forget(other, sizeof other);
        return;
    }
    memset(key, 0, sizeof key);
    get_secret_and_forget(key, sizeof key);
}

/* Filled and cleared the same way on both sides, which become one, and filled again.
 * Which of the three calls the two are is not known. */
void filled_again_behind_both(int request) {
    unsigned char key[32];
    if (accepted(request)) {
        get_secret(key, sizeof key);
        memset(key, 0, sizeof key);
    } else {
        get_secret(key, sizeof key);
        memset(key, 0, sizeof key);
    }
    get_secret(key, sizeof key);
}

/* The first wipe goes with the test in front of it, which only a pass can work out. The
 * loop makes two of the second, so the number is right. */
void wiped_beside_rounds(void) {
    unsigned char key[32];
    int used = 0;
    used += 2;
    get_secret(key, sizeof key);
    for (int i = 0; i < 2; i++) {
        if (accepted(i)) {
            report_dirty();
            if (used) memset(key, 0, sizeof key);
            return;
        }
        report_dirty();
        memset(key, 0, sizeof key);
    }
    consume(key, sizeof key);
}

/* Counted as two wipes. The quiet helper between them puts nothing into `key`, so the
 * second clears what is clear and does not count. */
void quiet_in_between(int request) {
    unsigned char key[32], other[32];
    load(other, sizeof other);
    get_secret(key, sizeof key);
    if (accepted(request)) {
        report_dirty();
        return;
    }
    memset(key, 0, sizeof key);
    wipe_plainly(other, sizeof other);
    unsigned long sum = checksum(key, sizeof key);
    memset(key, 0, sizeof key);
    if (sum) report_dirty();
}

/* Control: the wipe is read afterwards. */
void wipe_kept(void) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    memset(key, 0, sizeof key);
    consume(key, sizeof key);
}
FIXTURE_EOF
cat > "$FX/scope/reached.c" <<'FIXTURE_EOF'
/* Wipes that a unit reaches by way of something else: a pointer that is kept in memory
 * which is not one of its locals, or a function of the module. Most shapes come twice.
 * In X_dead() the wipe is a memset() that nobody looks at, and goes above -O1. In
 * X_kept() it is an explicit_bzero(), and stays: no compiler may take that out. With
 * -DREAD_BACK it is a memset() that is read, and stays for that reason alone. */

#define _GNU_SOURCE 1
#include <stdlib.h>
#include <string.h>

/* opaque.c */
void get_secret(void *out, unsigned long n);
int derive(void *out, unsigned long n);
void consume(const void *in, unsigned long n);
int accepted(int request);
void report_dirty(void);
void wiped(void *p, unsigned long n);
unsigned long checksum(const void *in, unsigned long n) __attribute__((pure));
int key_new(unsigned char **out, unsigned long n);
void *__memset_chk(void *p, int byte, unsigned long n, unsigned long size);
void keep_pointer(unsigned char **p);
void start_transfer(unsigned long address, unsigned long n);
void wait_for_transfer(void);
unsigned char *find_key(const unsigned char *in) __attribute__((pure));

struct key { unsigned char bytes[32]; };
struct session { unsigned char key[32]; int rounds; };
struct buffer { unsigned char *bytes; unsigned long length; };
int buffer_fill(struct buffer *out);

#ifdef READ_BACK
static volatile unsigned long seen;
#define explicit_bzero(p, n) (memset(p, 0, n), (void)(seen = checksum(p, n)))
#endif

#define gone(p, n) memset(p, 0, n)
#define stays(p, n) explicit_bzero(p, n)
#define pair(name, ...) \
    void name##_dead(__VA_ARGS__) name##_body(gone) \
    void name##_kept(__VA_ARGS__) name##_body(stays)

/* ---- a pointer that is not kept in a local */

/* `if (!s->bytes)` is about the block that malloc() returned. */
void block_in_a_field(struct buffer *s) {
    s->bytes = malloc(32);
    if (!s->bytes) return;
    get_secret(s->bytes, 32);
    consume(s->bytes, 32);
    explicit_bzero(s->bytes, 32);
    free(s->bytes);
    s->bytes = NULL;
}

static unsigned char *cached;
#define block_in_a_global_body(wipe) { \
    cached = malloc(32); \
    if (!cached) return; \
    get_secret(cached, 32); \
    consume(cached, 32); \
    wipe(cached, 32); \
    free(cached); \
}
pair(block_in_a_global, void)

/* The NULL is not what key_new() leaves there. */
#define block_from_a_call_body(wipe) { \
    unsigned char *key = NULL; \
    if (key_new(&key, 32)) return; \
    consume(key, 32); \
    wipe(key, 32); \
    free(key); \
}
pair(block_from_a_call, void)

/* Nor what buffer_fill() does. */
#define field_from_a_call_body(wipe) { \
    struct buffer b; \
    unsigned char *bytes; \
    b.bytes = NULL; \
    b.length = 0; \
    if (buffer_fill(&b)) return; \
    bytes = b.bytes; \
    consume(bytes, 32); \
    wipe(bytes, 32); \
    free(bytes); \
}
pair(field_from_a_call, void)

/* What malloc() returned holds nothing. The block that was there before may. */
void block_made_if_needed(struct buffer *s) {
    if (!s->bytes) s->bytes = malloc(32);
    if (!s->bytes) return;
    memset(s->bytes, 0, 32);
}
/* This one is always new, and `in` is never cleared. */
void block_put_in_place(struct buffer *s, unsigned char *in) {
    s->bytes = in;
    consume(s->bytes, 32);
    s->bytes = malloc(32);
    if (!s->bytes) return;
    memset(s->bytes, 0, 32);
}

/* realloc() does away with the block it is given. */
#define grown_body(wipe) { \
    unsigned char *old = malloc(32); \
    if (!old) return; \
    get_secret(old, 32); \
    unsigned char *more = realloc(old, 64); \
    if (!more) { \
        wipe(old, 32); \
        free(old); \
        return; \
    } \
    consume(more, 64); \
    wipe(more, 64); \
    free(more); \
}
pair(grown, void)

/* ---- a function of the module */

static unsigned char *key_of(struct session *s) { return s->key; }

/* The first memset() is no wipe. */
#define by_an_accessor_body(wipe) { \
    struct session s; \
    memset(&s, 0, sizeof s); \
    get_secret(key_of(&s), 32); \
    consume(key_of(&s), 32); \
    wipe(key_of(&s), 32); \
}
pair(by_an_accessor, void)

/* The other wipe stays. It comes first: behind the memset(), a call to who knows what
 * would keep that. */
void accessor_beside_a_wipe(void) {
    struct session s;
    unsigned char other[32];
    get_secret(key_of(&s), 32);
    get_secret(other, sizeof other);
    consume(key_of(&s), 32);
    consume(other, sizeof other);
    explicit_bzero(other, sizeof other);
    memset(key_of(&s), 0, 32);
}

/* How far into the object is an argument. */
static unsigned char *part_of(struct key *k, int n) { return k->bytes + 16 * n; }
#define one_part_of_two_body(wipe) { \
    struct key k; \
    get_secret(&k, sizeof k); \
    consume(&k, sizeof k); \
    explicit_bzero(part_of(&k, 0), 16); \
    wipe(part_of(&k, 1), 16); \
}
pair(one_part_of_two, void)

/* Nobody can say how far either wipe goes. When the second is gone, that is as much as
 * there is to say. */
#define two_unknown_parts_body(wipe) { \
    unsigned char key[64]; \
    if (first > 32 || second > 32) return; \
    get_secret(key, sizeof key); \
    consume(key, sizeof key); \
    explicit_bzero(key + first, 32); \
    wipe(key + second, 32); \
}
pair(two_unknown_parts, unsigned long first, unsigned long second)

/* Above -O0 `b` is two values and no memory. The block is still there. */
static int buffer_new(struct buffer *b, unsigned long n) {
    b->bytes = malloc(n);
    b->length = n;
    if (!b->bytes) return -1;
    memset(b->bytes, 0, n);
    return 0;
}
#define buffer_by_helpers_body(wipe) { \
    struct buffer b; \
    if (buffer_new(&b, 32)) return; \
    get_secret(b.bytes, b.length); \
    consume(b.bytes, b.length); \
    wipe(b.bytes, b.length); \
    free(b.bytes); \
}
pair(buffer_by_helpers, void)

/* The policy names no function of this file. */
static void clean_gone(struct key *k) { memset(k, 0, sizeof *k); }
static void clean_stays(struct key *k) { explicit_bzero(k, sizeof *k); }
#define cleaned_up_body(wipe) { \
    __attribute__((cleanup(clean_##wipe))) struct key k; \
    if (derive(&k, sizeof k)) return; \
    if (accepted(request)) consume(&k, sizeof k); \
}
pair(cleaned_up, int request)

void cleaned_beside_a_wipe(void) {
    struct key k;
    unsigned char other[32];
    get_secret(&k, sizeof k);
    get_secret(other, sizeof other);
    consume(&k, sizeof k);
    consume(other, sizeof other);
    explicit_bzero(other, sizeof other);
    clean_gone(&k);
}

/* Not inlined. What it had to clear is gone from its body. */
__attribute__((noinline)) static void session_free_gone(struct session *s) {
    memset(s, 0, sizeof *s);
    free(s);
}
__attribute__((noinline)) static void session_free_stays(struct session *s) {
    explicit_bzero(s, sizeof *s);
    free(s);
}
#define freed_by_a_helper_body(wipe) { \
    struct session *s = malloc(sizeof *s); \
    if (!s) return; \
    get_secret(s->key, sizeof s->key); \
    consume(s->key, sizeof s->key); \
    session_free_##wipe(s); \
}
pair(freed_by_a_helper, void)

/* The block is the caller's, and the other way out still clears it. */
void freed_or_cleared(struct session *s, int request) {
    get_secret(s->key, sizeof s->key);
    consume(s->key, sizeof s->key);
    if (accepted(request)) {
        explicit_bzero(s, sizeof *s);
        return;
    }
    session_free_gone(s);
}

/* It clears the key on the way out that the caller leaves by at once. Nothing at the
 * first checkpoint says that the wipe that goes is that one and not the last. */
static int generate_gone(unsigned char *key) {
    if (!derive(key, 32)) return 0;
    memset(key, 0, 32);
    return -1;
}
static int generate_stays(unsigned char *key) {
    if (!derive(key, 32)) return 0;
    explicit_bzero(key, 32);
    return -1;
}
#define cleared_on_one_way_body(wipe) { \
    unsigned char key[32]; \
    if (generate_##wipe(key)) return; \
    consume(key, sizeof key); \
    explicit_bzero(key, sizeof key); \
}
pair(cleared_on_one_way, void)

/* The source never clears it on the second way out. The other two become one call. */
void cleared_on_one_way_or_left(int request) {
    unsigned char key[32];
    if (generate_stays(key)) return;
    consume(key, sizeof key);
    if (accepted(request)) return;
    explicit_bzero(key, sizeof key);
}

/* The same in a helper that is not inlined and frees what it clears. */
#define open_or_free(wipe) \
    __attribute__((noinline)) static int open_##wipe(struct session *s) { \
        if (!derive(s->key, sizeof s->key)) return 0; \
        wipe(s, sizeof *s); \
        free(s); \
        return -1; \
    }
open_or_free(gone)
open_or_free(stays)
#define freed_on_one_way_body(wipe) { \
    struct session *s = malloc(sizeof *s); \
    if (!s) return; \
    if (open_##wipe(s)) return; \
    consume(s->key, sizeof s->key); \
    explicit_bzero(s, sizeof *s); \
    free(s); \
}
pair(freed_on_one_way, void)

/* One that clears it on some ways, before there is anything in it. */
static void start(struct session *s, int again) {
    if (again) memset(s, 0, sizeof *s);
    s->rounds = 10;
}
void cleared_at_the_start(int request) {
    struct session s;
    start(&s, request);
    get_secret(s.key, sizeof s.key);
    if (accepted(request)) return;
    consume(&s, sizeof s);
    explicit_bzero(&s, sizeof s);
}

/* What is written after the wipe is no secret, and the rest is clean. */
#define reset(wipe) \
    static void reset_##wipe(struct session *s) { \
        wipe(s, sizeof *s); \
        s->rounds = 10; \
    }
reset(gone)
reset(stays)
#define wiped_and_set_body(wipe) { \
    struct session s; \
    get_secret(s.key, sizeof s.key); \
    consume(s.key, sizeof s.key); \
    reset_##wipe(&s); \
}
pair(wiped_and_set, void)

/* It clears its own copy. The caller's is never cleared. */
static void use_a_copy(struct session s) {
    consume(&s, sizeof s);
    explicit_bzero(&s, sizeof s);
}
void copy_cleared_by_a_helper(void) {
    struct session s;
    get_secret(&s, sizeof s);
    use_a_copy(s);
}

/* `block` is an object of this unit when both helpers have been inlined. So is `pad`, of
 * the same size, which one way never clears. */
#define mix(wipe) \
    static void stir_##wipe(unsigned char *key) { \
        unsigned char block[64], pad[64]; \
        get_secret(block, sizeof block); \
        get_secret(pad, sizeof pad); \
        if (checksum(block, sizeof block)) consume(key, 32); \
        if (accepted(0)) explicit_bzero(pad, sizeof pad); \
        wipe(block, sizeof block); \
    } \
    static void mix_##wipe(unsigned char *key) { stir_##wipe(key); }
mix(gone)
mix(stays)
#define local_of_a_helper_body(wipe) { \
    unsigned char key[32]; \
    get_secret(key, sizeof key); \
    mix_##wipe(key); \
    explicit_bzero(key, sizeof key); \
}
pair(local_of_a_helper, void)

/* A function that takes any number of arguments is not read, and is inlined all the
 * same. What this one leaves is the size of mix_stays()' own, whose wipe cannot go. */
static void show(int lines, ...) {
    unsigned char line[64];
    get_secret(line, sizeof line);
    consume(line, sizeof line);
}
void shown_beside_a_helper(void) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    mix_stays(key);
    show(1);
    explicit_bzero(key, sizeof key);
}
/* Which buffer the wipe is for is open once this one is inlined. That there is one is not. */
static unsigned char *pick(int request, unsigned char *a, unsigned char *b, ...) {
    return request ? a : b;
}
void picked_by_a_helper(int request) {
    unsigned char a[32], b[32];
    unsigned char *key = pick(request, a, b);
    get_secret(key, 32);
    consume(key, 32);
    explicit_bzero(key, 32);
}

/* What memset() is with _FORTIFY_SOURCE. The policy has to name it. */
void fortified_beside_a_wipe(void) {
    unsigned char key[32], other[32];
    get_secret(key, sizeof key);
    get_secret(other, sizeof other);
    consume(other, sizeof other);
    explicit_bzero(other, sizeof other);
    consume(key, sizeof key);
    __memset_chk(key, 0, sizeof key, sizeof key);
}

/* The length is a parameter in a local of its own at -O0. */
__attribute__((always_inline)) static inline void wipe_inline(void *p, unsigned long n) {
    memset(p, 0, n);
    wiped(p, n);
}
void cleared_inline(void) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    wipe_inline(key, sizeof key);
}

/* The body calls whoever is registered. Inlined, that call comes after the wipe. */
static void (*on_wipe)(void *p, unsigned long n);
void set_on_wipe(void (*call)(void *, unsigned long)) { on_wipe = call; }
static void wipe_and_call(void *p, unsigned long n) {
    memset(p, 0, n);
    if (on_wipe) on_wipe(p, n);
}
void wiped_with_a_callback(void) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    wipe_and_call(key, sizeof key);
}
/* The first way ends with that call. The memset() on the other goes. */
static void fetch(unsigned char *key) {
    get_secret(key, 32);
    consume(key, 32);
}
void callback_beside_a_wipe(int request) {
    unsigned char key[32];
    if (accepted(request)) {
        fetch(key);
        wipe_and_call(key, sizeof key);
        return;
    }
    fetch(key);
    memset(key, 0, sizeof key);
}

/* Another module may have the scrub() that runs. This one says nothing about it. */
__attribute__((weak)) void scrub(void *p, unsigned long n) { memset(p, 0, n); }
void cleared_by_a_weak_helper(void) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    scrub(key, sizeof key);
}

/* Each calls the one before it twice, and has a buffer of its own that it clears: 2^40
 * of them in all. */
#define link(n, before) \
    __attribute__((noinline)) static void link_##n(unsigned char *key) { \
        unsigned char block[32]; \
        get_secret(block, sizeof block); \
        link_##before(key); \
        link_##before(block); \
        memset(block, 0, sizeof block); \
    }
__attribute__((noinline)) static void link_0(unsigned char *key) { consume(key, 32); }
#define links(ten, before) \
    link(ten##1, before) link(ten##2, ten##1) link(ten##3, ten##2) link(ten##4, ten##3) \
    link(ten##5, ten##4) link(ten##6, ten##5) link(ten##7, ten##6) link(ten##8, ten##7) \
    link(ten##9, ten##8) link(ten##10, ten##9)
links(a, 0) links(b, a10) links(c, b10) links(d, c10)
void helpers_all_the_way_down(void) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    link_d10(key);
    explicit_bzero(key, sizeof key);
}

/* ---- the ways through the unit */

/* Whoever leaves the loop by the break has a `tries` that is not 3. */
#define tried_again_body(wipe) { \
    unsigned char key[32]; \
    int tries; \
    for (tries = 0; tries < 3; tries++) { \
        get_secret(key, sizeof key); \
        if (accepted(request)) break; \
        wipe(key, sizeof key); \
    } \
    if (tries == 3) return; \
    consume(key, sizeof key); \
    wipe(key, sizeof key); \
}
pair(tried_again, int request)

/* -O1 ends this loop at `left - 1 == 0`. That `left` is above 0 all the way through is
 * a matter of where it starts and how often it goes round. */
#define tries_left_body(wipe) { \
    unsigned char key[32]; \
    int left = 9; \
    while (left > 0) { \
        get_secret(key, sizeof key); \
        if (accepted(request)) break; \
        wipe(key, sizeof key); \
        left--; \
    } \
    if (!left) return; \
    consume(key, sizeof key); \
    wipe(key, sizeof key); \
}
pair(tries_left, int request)

/* The loop is unrolled, and only the wipe of the last round goes. Whoever leaves by the
 * break finds `tries` below 3, so that it is the only one on its way. */
#define refused(name, ask, whether) \
    void name(int request) { \
        unsigned char key[32]; \
        int tries, filled = 0; \
        for (tries = 0; tries < 3; tries++) { \
            get_secret(key, sizeof key); \
            filled = 1; \
            if (accepted(request)) break; \
            memset(key, 0, sizeof key); \
            filled = 0; \
        } \
        ask; \
        if (whether) return; \
        consume(key, sizeof key); \
        explicit_bzero(key, sizeof key); \
    }
refused(refused_three_times, (void)0, tries == 3)
refused(refused_more_than_twice, (void)0, tries > 2)
/* The first question says less of `filled` than was known before it. */
refused(refused_and_asked_twice, if (filled == 2) report_dirty(), filled == 0)

/* One call becomes two, one for each side of the second test. */
#define one_call_becomes_two_body(wipe) { \
    unsigned char key[32]; \
    int failed = derive(key, sizeof key); \
    if (!failed) consume(key, sizeof key); \
    wipe(key, sizeof key); \
    if (failed) report_dirty(); \
    else wiped(0, 0); \
}
void one_call_becomes_two(void) one_call_becomes_two_body(stays)

static void die(void) {
    report_dirty();
    abort();
}
/* What is in the buffer when the program stops is nobody's failure to clear it. */
void stops_or_wipes(void) {
    unsigned char key[32];
    if (derive(key, sizeof key)) die();
    consume(key, sizeof key);
    explicit_bzero(key, sizeof key);
}

/* A loop that clears another buffer, which nobody looks at either. */
void loop_beside_a_wipe(void) {
    unsigned char key[32], pad[16];
    get_secret(pad, sizeof pad);
    get_secret(key, sizeof key);
    consume(pad, sizeof pad);
    consume(key, sizeof key);
    explicit_bzero(key, sizeof key);
    for (unsigned char *p = pad; p < pad + sizeof pad;) *p++ = 0;
}

/* ---- who can write to the buffer. In each the last wipe goes, and what it was to clear
 * was put in by somebody who was given the address in a way of its own. */

/* Through a pointer whose own address is known elsewhere. */
void filled_through_a_kept_pointer(void) {
    unsigned char key[32], *p = key;
    keep_pointer(&p);
    report_dirty();
    memset(key, 0, sizeof key);
    report_dirty();
    memset(key, 0, sizeof key);
}
void filled_through_a_pointer_kept_before(void) {
    unsigned char key[32], *p;
    keep_pointer(&p);
    p = key;
    report_dirty();
    if (checksum(key, sizeof key)) report_dirty();
    memset(key, 0, sizeof key);
}
/* As a number. */
void filled_by_a_device(void) {
    unsigned char key[32];
    start_transfer((unsigned long)key, sizeof key);
    wait_for_transfer();
    memset(key, 0, sizeof key);
}
/* By an asm statement. Only an empty one does nothing. */
void filled_by_asm(void) {
    unsigned long key[4];
    __asm__ volatile("movq $7, %0" : "=m"(key));
    if (checksum(key, sizeof key)) report_dirty();
    memset(key, 0, sizeof key);
}
/* By an atomic operation. */
void filled_by_atomics(const unsigned long *in) {
    unsigned long sum = 0;
    for (int i = 0; i < 4; i++) __atomic_fetch_add(&sum, in[i], __ATOMIC_RELAXED);
    if (checksum(&sum, sizeof sum)) report_dirty();
    memset(&sum, 0, sizeof sum);
}
/* Through what a function that writes nothing returns. */
void filled_through_a_result(void) {
    unsigned char key[32];
    unsigned char *at = find_key(key);
    get_secret(at, 8);
    if (checksum(key, sizeof key)) report_dirty();
    memset(key, 0, sizeof key);
}

/* Control: the wipe is read afterwards. */
void wipe_kept(void) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    memset(key, 0, sizeof key);
    consume(key, sizeof key);
}
FIXTURE_EOF
cat > "$FX/scope/parts.c" <<'FIXTURE_EOF'
/* One buffer in 500 parts, each cleared on one of two ways. What the observer has to do
 * for a unit must not go with the square of its length. */

#include <string.h>

/* opaque.c */
void get_secret(void *out, unsigned long n);
void consume(const void *in, unsigned long n);
int accepted(int request);

#define part(n) \
    get_secret(key + 16 * (n), 16); \
    if (accepted(n)) memset(key + 16 * (n), 0, 16);
#define five(n) part(n) part(n + 1) part(n + 2) part(n + 3) part(n + 4)
#define fifty(n) \
    five(n) five(n + 5) five(n + 10) five(n + 15) five(n + 20) \
    five(n + 25) five(n + 30) five(n + 35) five(n + 40) five(n + 45)

void cleared_in_parts(void) {
    unsigned char key[8000];
    fifty(0) fifty(50) fifty(100) fifty(150) fifty(200)
    fifty(250) fifty(300) fifty(350) fifty(400) fifty(450)
    consume(key, sizeof key);
}

/* Control: the wipe is read afterwards. */
void wipe_kept(void) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    memset(key, 0, sizeof key);
    consume(key, sizeof key);
}
FIXTURE_EOF
cat > "$FX/scope/unwind.cpp" <<'FIXTURE_EOF'
/* Ends of a buffer that C does not have: a destructor, and an exception. */

extern "C" {
/* opaque.c, libc */
void get_secret(void *out, unsigned long n);
void consume(const void *in, unsigned long n);
int accepted(int request);
void report_dirty(void);
void wiped(void *p, unsigned long n);
void *memset(void *, int, unsigned long);

void wipe_kept(void);
void cleared_by_a_destructor(int request);
void cleared_on_a_throw(int request);
}

/* Control: the wipe is read afterwards. */
void wipe_kept(void) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    memset(key, 0, sizeof key);
    consume(key, sizeof key);
}

struct Key {
    unsigned char bytes[32] = {};
    ~Key() { memset(bytes, 0, sizeof bytes); wiped(bytes, sizeof bytes); }
};

/* At -O0 the wipe is in the destructor and not in this unit. Inlined, it is here,
 * and it stays. */
void cleared_by_a_destructor(int request) {
    Key key;
    get_secret(key.bytes, sizeof key.bytes);
    if (!accepted(request)) return;
    consume(key.bytes, sizeof key.bytes);
}

/* The wipe in the handler stays, and the one before the return goes. A throw out
 * of the handler itself was never cleared. */
void cleared_on_a_throw(int request) {
    unsigned char key[32] = {0};
    try {
        get_secret(key, sizeof key);
        consume(key, sizeof key);
        if (request) throw 1;
    } catch (int) {
        memset(key, 0, sizeof key);
        report_dirty();
        return;
    }
    memset(key, 0, sizeof key);
}
FIXTURE_EOF
cat > "$FX/scope/reached.cpp" <<'FIXTURE_EOF'
/* What reached.c asks, of the containers, destructors and accessors of C++. */

#include <algorithm>
#include <cstring>
#include <memory>
#include <vector>

extern "C" {
/* opaque.c, libc */
void get_secret(void *out, unsigned long n);
int derive(void *out, unsigned long n);
void consume(const void *in, unsigned long n);
int accepted(int request);
void explicit_bzero(void *p, unsigned long n) noexcept;
unsigned long checksum(const void *in, unsigned long n) __attribute__((pure));

void wipe_kept(void);
void vector_dead(void);
void vector_kept(int request);
void pushed_back(const unsigned char *in, int length);
void unique_dead(void);
void unique_kept(int request);
void owned_dead(int request);
void owned_kept(int request);
void owned_beside_a_wipe(void);
void filled_with_zeros(void);
}

#ifdef READ_BACK
static volatile unsigned long seen;
#define explicit_bzero(p, n) (memset(p, 0, n), (void)(seen = checksum(p, n)))
#endif

/* Control: the wipe is read afterwards. */
void wipe_kept(void) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    memset(key, 0, sizeof key);
    consume(key, sizeof key);
}

/* The block is not in a local of the unit, and data() is a call. */
void vector_dead(void) {
    std::vector<unsigned char> key(32);
    get_secret(key.data(), key.size());
    consume(key.data(), key.size());
    memset(key.data(), 0, key.size());
}
void vector_kept(int request) {
    std::vector<unsigned char> key(32);
    get_secret(key.data(), key.size());
    if (accepted(request)) consume(key.data(), key.size());
    explicit_bzero(key.data(), key.size());
}

/* push_back() frees one block and fills the next, and may throw in between. */
static inline void wipe_and_pin(void *p, unsigned long n) {
    memset(p, 0, n);
    __asm__ volatile("" : : "r"(p) : "memory");
}
void pushed_back(const unsigned char *in, int length) {
    std::vector<unsigned char> key;
    for (int i = 0; i < length; i++) key.push_back(in[i]);
    consume(key.data(), key.size());
    wipe_and_pin(key.data(), key.size());
}

void unique_dead(void) {
    std::unique_ptr<unsigned char[]> key(new unsigned char[32]);
    get_secret(key.get(), 32);
    consume(key.get(), 32);
    memset(key.get(), 0, 32);
}
void unique_kept(int request) {
    auto key = std::make_unique<unsigned char[]>(32);
    get_secret(key.get(), 32);
    if (accepted(request)) consume(key.get(), 32);
    explicit_bzero(key.get(), 32);
}

/* The wipe is in a destructor, and the policy does not name it. */
template <bool Stays> class Owned {
    unsigned char *bytes;
    unsigned long length;
public:
    explicit Owned(unsigned long n) : bytes(new unsigned char[n]), length(n) {}
    ~Owned() {
        if (Stays) explicit_bzero(bytes, length);
        else memset(bytes, 0, length);
        delete[] bytes;
    }
    Owned(const Owned &) = delete;
    unsigned char *data() { return bytes; }
    unsigned long size() const { return length; }
};
void owned_dead(int request) {
    Owned<false> key(32);
    if (derive(key.data(), key.size())) return;
    if (accepted(request)) consume(key.data(), key.size());
}
void owned_kept(int request) {
    Owned<true> key(32);
    if (derive(key.data(), key.size())) return;
    if (accepted(request)) consume(key.data(), key.size());
}

/* The other wipe stays. */
struct Key {
    unsigned char bytes[32];
    ~Key() { memset(bytes, 0, sizeof bytes); }
};
void owned_beside_a_wipe(void) {
    Key key;
    unsigned char other[32];
    get_secret(key.bytes, sizeof key.bytes);
    get_secret(other, sizeof other);
    consume(key.bytes, sizeof key.bytes);
    consume(other, sizeof other);
    explicit_bzero(other, sizeof other);
}

/* No call that the policy names, and no store in the unit: a wipe comes in when the
 * loop in std::fill() is a memset() and inlined, and goes again. */
void filled_with_zeros(void) {
    unsigned char key[32];
    get_secret(key, sizeof key);
    consume(key, sizeof key);
    std::fill(key, key + sizeof key, 0);
}
FIXTURE_EOF

echo "fixtures written to $FX"
