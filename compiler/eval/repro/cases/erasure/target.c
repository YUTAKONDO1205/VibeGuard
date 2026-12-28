#define _GNU_SOURCE 1
#include <string.h>

void get_secret(unsigned char *out, unsigned long n);   /* other TU */
void consume(const unsigned char *p, unsigned long n);  /* other TU */

/* Subject. The wipe is the last use of the buffer, so it is a dead store and
 * the optimiser is free to delete it. */
void handle_request(void) {
    unsigned char secret[32];
    get_secret(secret, sizeof secret);
    consume(secret, sizeof secret);
    memset(secret, 0, sizeof secret);
}

/* Oracle control. The wipe is read afterwards, so it is observable and cannot
 * be deleted at any optimisation level. Its purpose is to show that the oracle
 * can still see a wipe in whatever form the compiler chose for this
 * configuration — at -O1 and above that form is inline zeroing, not a call. */
void wipe_kept(void) {
    unsigned char secret[32];
    get_secret(secret, sizeof secret);
    memset(secret, 0, sizeof secret);
    consume(secret, sizeof secret);
}

/* Survival control. The recommended fix: a wipe the compiler is not allowed to
 * remove even though it is the last use. */
void handle_request_bzero(void) {
    unsigned char secret[32];
    get_secret(secret, sizeof secret);
    consume(secret, sizeof secret);
    explicit_bzero(secret, sizeof secret);
}
