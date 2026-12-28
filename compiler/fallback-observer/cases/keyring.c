// vibeguard:disable-file VG-MEM-006 -- a removable memset is what this file is for.
/* key.c with a buffer the code generator zeroes by calling memset. That call is
 * kept at -O1, so this wipe has a level above -O0 that keeps it. */

#include <string.h>

void read_key(unsigned char *out, unsigned long n);
void use_key(const unsigned char *key, unsigned long n);

void handle_request(void) {
    unsigned char keys[1024];
    read_key(keys, sizeof keys);
    use_key(keys, sizeof keys);
    memset(keys, 0, sizeof keys);
}

void clear_for_caller(unsigned char *out) {
    memset(out, 0, 1024);
}
