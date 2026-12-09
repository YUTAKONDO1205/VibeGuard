/* secret-rank flow fixture: no system header, so the AST dump stays small */
#include "flow-basic.h"

void fill_secret(unsigned char *out, unsigned long n);
int use_secret(const unsigned char *in, unsigned char *res);
static void scrub(volatile unsigned char *p, unsigned long n) { while (n--) *p++ = 0; }

/* the target */
int target(const char *name, unsigned char *result)
{
    unsigned char key[32];   /* key: filled by an extern */
    unsigned char copy[32];
    unsigned char *alias = key;
    int rc;
    fill_secret(key, sizeof key);
    lib_copy(copy, key, sizeof copy);
    rc = use_secret(key, result);
    scrub(key, sizeof key);
    scrub(copy, sizeof copy);
    alias[0] = (unsigned char)name[0];
    return rc;
}
