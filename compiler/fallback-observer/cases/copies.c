// vibeguard:disable-file VG-MEM-006 -- a removable memset is what this file is for.
/* Functions where a zeroing is left after the wipe has gone, and it is not the
 * wipe, or only a copy of it. The last four are the other way round: the wipe is
 * there and does not look like the call that was written. */

#include <string.h>

void read_key(unsigned char *out, unsigned long n);
void use_key(const unsigned char *key, unsigned long n);
void explicit_bzero(void *p, unsigned long n);
void app_wipe(void *p, unsigned long n);
int is_verbose(void);
int next_request(void);
void read_key_again(void);
void log_line(void);

/* Unrolled at -O2: the second memset is dead and goes, the first stays. */
void wiped_every_round(void) {
    unsigned char key[1024];
    for (int round = 0; round < 2; round++) {
        read_key(key, sizeof key);
        use_key(key, sizeof key);
        memset(key, 0, sizeof key);
    }
}

/* The same, and the key comes from a function that remembers where to put it. */
void filled_by_a_function_that_remembers(void) {
    unsigned char key[1024];
    read_key(key, sizeof key);
    for (int round = 0; round < 2; round++) {
        read_key_again();
        memset(key, 0, sizeof key);
    }
}

/* That function again, and the wipe after it is deleted on the quiet path only. */
void filled_again_then_logs(void) {
    unsigned char key[1024];
    int loud = is_verbose();
    read_key(key, sizeof key);
    use_key(key, sizeof key);
    memset(key, 0, sizeof key);
    read_key_again();
    if (loud) log_line();
    memset(key, 0, sizeof key);
    if (loud) log_line();
}

/* Two memsets in the source and two at -O2, both of them the first one. */
void clears_a_block_each_round(void) {
    unsigned char block[64];
    unsigned char key[32];
    for (int round = 0; round < 2; round++) {
        memset(block, 0, sizeof block);
        read_key(block, sizeof block);
        use_key(block, sizeof block);
    }
    read_key(key, sizeof key);
    use_key(key, sizeof key);
    memset(key, 0, sizeof key);
}

/* The loop has no call in it, and from -O1 up it is a memset. */
unsigned int histogram[64];

void clears_a_table_first(void) {
    unsigned char key[1024];
    for (int i = 0; i < 64; i++) histogram[i] = 0;
    read_key(key, sizeof key);
    use_key(key, sizeof key);
    memset(key, 0, sizeof key);
}

/* From -O2 up the two tests of `loud` are one, and the code between them is there
 * twice. The memset stays where a call follows it and goes where none does. */
void logs_when_asked(void) {
    unsigned char key[1024];
    int loud = is_verbose();
    read_key(key, sizeof key);
    use_key(key, sizeof key);
    if (loud) log_line();
    memset(key, 0, sizeof key);
    if (loud) log_line();
}

/* At -O1 each memset is four stores, and the code generator deletes some of them. */
void wipes_a_reply_too(void) {
    unsigned char key[64];
    unsigned char reply[64];
    app_wipe(reply, sizeof reply);
    read_key(key, sizeof key);
    use_key(key, sizeof key);
    memset(key, 0, sizeof key);
    memset(reply, 0, sizeof reply);
}

/* One call in the source and two at -O2, of which the one for the key is dead. */
unsigned char shared[1024];

void wipes_a_list(void) {
    unsigned char key[1024];
    unsigned char *all[2] = { key, shared };
    read_key(key, sizeof key);
    use_key(key, sizeof key);
    for (int i = 0; i < 2; i++) memset(all[i], 0, 1024);
}

/* The helper has no line tables, so what is inlined from it has the line of the call. */
static unsigned char counters[64];

const unsigned char *counters_seen(void) {
    return counters;
}

__attribute__((nodebug)) static void reset_counters(void) {
    memset(counters, 0, sizeof counters);
}

void calls_a_helper_without_lines(void) {
    unsigned char key[32];
    reset_counters();
    read_key(key, sizeof key);
    use_key(key, sizeof key);
    memset(key, 0, sizeof key);
}

/* A memset no level may delete: the compiler has to assume the assembly reads it. */
void kept_by_a_barrier(void) {
    unsigned char key[32];
    read_key(key, sizeof key);
    use_key(key, sizeof key);
    memset(key, 0, sizeof key);
    __asm__ volatile("" : : "r"(key) : "memory");
}

/* No level may delete this one either: `next_request` may know the address. */
void wiped_after_each_request(void) {
    unsigned char key[1024];
    while (next_request()) {
        read_key(key, sizeof key);
        use_key(key, sizeof key);
        memset(key, 0, sizeof key);
    }
}

/* Both ways out have their wipe, and something is called after each. */
void wiped_before_reporting(void) {
    unsigned char key[1024];
    read_key(key, sizeof key);
    if (is_verbose()) {
        memset(key, 0, sizeof key);
        log_line();
        return;
    }
    use_key(key, sizeof key);
    memset(key, 0, sizeof key);
    app_wipe(0, 0);
}

/* One way out has no wipe on it, and it was written like that. */
void leaves_early(void) {
    unsigned char key[1024];
    read_key(key, sizeof key);
    if (is_verbose()) return;
    use_key(key, sizeof key);
    memset(key, 0, sizeof key);
}

/* From -O1 up the two calls are one call that belongs to neither line. */
void wiped_on_both_ways_out(void) {
    unsigned char key[32];
    read_key(key, sizeof key);
    if (is_verbose()) {
        explicit_bzero(key, sizeof key);
        return;
    }
    use_key(key, sizeof key);
    explicit_bzero(key, sizeof key);
}

/* From -O1 up the two memsets are one, with the line of the second. */
struct session {
    unsigned char key[32];
    unsigned char iv[32];
};

void clear_session(struct session *s) {
    memset(s->key, 0, sizeof s->key);
    memset(s->iv, 0, sizeof s->iv);
}

void clear_for_caller(unsigned char *out) {
    memset(out, 0, 1024);
}

void clear_explicitly(unsigned char *out) {
    explicit_bzero(out, 32);
}
