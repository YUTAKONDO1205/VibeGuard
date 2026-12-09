/* Declared miss candidate: the wipe is a helper defined in another file. */
#include <stddef.h>
extern void kdf(const char *pass, unsigned char *out, size_t n);
extern int seal(const unsigned char *key, const unsigned char *in, size_t n);
extern void clear_buffer(void *p, size_t n); /* defined in another translation unit */

int target(const char *pass, const unsigned char *in, size_t n) {
  unsigned char key[32];
  int rc;
  kdf(pass, key, sizeof key);
  rc = seal(key, in, n);
  clear_buffer(key, sizeof key);
  return rc;
}
