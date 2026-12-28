// vibeguard:disable-file VG-MEM-006 -- a removable memset is what this file is for.
/* The worked example of README.md: a key wiped just before it goes out of scope.
 * The wipe is a dead store, so an optimiser may delete it, and at 32 bytes both
 * the IR pipeline (-O2) and the code generator (-O1) of clang 18 do. */

#include <string.h>

/* In another file, so the compiler knows nothing about them and the buffer has
 * to be in memory. */
void read_key(unsigned char *out, unsigned long n);
void use_key(const unsigned char *key, unsigned long n);

void handle_request(void) {
    unsigned char key[32];
    read_key(key, sizeof key);
    use_key(key, sizeof key);
    memset(key, 0, sizeof key);
}

/* The control: a zeroing the caller can see, which no level may delete. */
void clear_for_caller(unsigned char *out) {
    memset(out, 0, 32);
}
