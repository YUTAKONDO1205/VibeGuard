// vibeguard:disable-file VG-MEM-006 -- a removable memset is what this file is for.
/* Wipes that a count of "is there a zeroing in this function" gets wrong. */

#include <string.h>

void read_key(unsigned char *out, unsigned long n);
void use_key(const unsigned char *key, unsigned long n);
void explicit_bzero(void *p, unsigned long n);
void app_wipe(void *p, unsigned long n);

/* Two zeroings. The first is needed and stays; the second is the wipe. */
void initialised_first(void) {
    unsigned char key[32] = { 0 };
    read_key(key, sizeof key);
    use_key(key, sizeof key);
    memset(key, 0, sizeof key);
}

/* `rounds` is zeroed on the stack and has nothing to do with the key. */
void counts_from_zero(void) {
    volatile int rounds = 0;
    unsigned char key[32];
    read_key(key, sizeof key);
    use_key(key, sizeof key);
    rounds = rounds + 1;
    memset(key, 0, sizeof key);
}

/* At -O1 and above the helper is inlined, and its memset stands in this function
 * whether or not the function's own one is left. */
static unsigned char counters[64];

const unsigned char *counters_now(void) {
    return counters;
}

static void reset_counters(void) {
    memset(counters, 0, sizeof counters);
}

void calls_a_helper_that_clears(void) {
    unsigned char key[32];
    reset_counters();
    read_key(key, sizeof key);
    use_key(key, sizeof key);
    memset(key, 0, sizeof key);
}

/* A function the optimiser is told not to touch. */
void wiped_explicitly(void) {
    unsigned char key[32];
    read_key(key, sizeof key);
    use_key(key, sizeof key);
    explicit_bzero(key, sizeof key);
}

/* The project's own wipe, defined in another file. */
void wiped_by_the_project(void) {
    unsigned char key[32];
    read_key(key, sizeof key);
    use_key(key, sizeof key);
    app_wipe(key, sizeof key);
}

/* Eight bytes. Clang turns the memset into one plain store at -O1. */
void small_key(void) {
    unsigned char key[8];
    read_key(key, sizeof key);
    use_key(key, sizeof key);
    memset(key, 0, sizeof key);
}

void clear_for_caller(unsigned char *out) {
    memset(out, 0, 32);
}

void clear_explicitly(unsigned char *out) {
    explicit_bzero(out, 32);
}

void clear_by_the_project(unsigned char *out) {
    app_wipe(out, 32);
}
