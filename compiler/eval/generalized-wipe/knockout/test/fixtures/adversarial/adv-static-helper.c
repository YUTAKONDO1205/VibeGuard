/* Control (expected capture): a static helper in the same file. */
#include <stddef.h>
extern void kdf(const char *pass, unsigned char *out, size_t n);
extern int seal(const unsigned char *key, const unsigned char *in, size_t n);
static void scrub(void *p, size_t n) { unsigned char *q = p; while (n--) *q++ = 0; }

int target(const char *pass, const unsigned char *in, size_t n) {
  unsigned char key[32];
  int rc;
  kdf(pass, key, sizeof key);
  rc = seal(key, in, n);
  scrub(key, sizeof key);
  return rc;
}
