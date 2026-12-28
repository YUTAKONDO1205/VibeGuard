/* What a wipe is for, checked by running it: after the function under test has
 * returned, is the key still on the dead part of the stack?
 *
 *   clang -O0 -DSUBJECT=<function> harness.c <the unit>.o
 *   exit 0  every byte of the key is gone
 *   exit 1  some byte is still there
 *
 * This answers the observer's question by a route that shares nothing with it:
 * no IR, no listing and no plugin. Build this file at -O0. */

#include <string.h>

static const unsigned char *key_at;
static unsigned long key_size;
static volatile unsigned char sink;

void read_key(unsigned char *out, unsigned long n) {
    key_at = out;
    key_size = n;
    for (unsigned long i = 0; i < n; i++) out[i] = 0xA5;
}

/* A function that kept the address it was given. */
void read_key_again(void) {
    for (unsigned long i = 0; i < key_size; i++) ((unsigned char *)key_at)[i] = 0xA5;
}

void use_key(const unsigned char *key, unsigned long n) {
    for (unsigned long i = 0; i < n; i++) sink ^= key[i];
}

void app_wipe(void *p, unsigned long n) {
    volatile unsigned char *at = p;
    while (n--) *at++ = 0;
}

/* The quiet way through the cases that ask. */
int is_verbose(void) {
    return 0;
}

void log_line(void) {
}

int next_request(void) {
    static int left = 2;
    return left-- > 0;
}

extern void SUBJECT(void);

int main(void) {
    SUBJECT();
    /* No call from here on: a call would write over what is being read. */
    const unsigned char *at = key_at;
    unsigned long left = 0;
    for (unsigned long i = 0; i < key_size; i++) if (at[i] == 0xA5) left++;
    return left != 0;
}
