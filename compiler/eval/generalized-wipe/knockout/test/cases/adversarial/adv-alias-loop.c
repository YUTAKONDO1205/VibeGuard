/* Control (expected capture): a byte loop through a local pointer alias. */
#include <stddef.h>
extern void kdf(const char *pass, unsigned char *out, size_t n);
extern int seal(const unsigned char *key, const unsigned char *in, size_t n);

int target(const char *pass, const unsigned char *in, size_t n) {
  unsigned char key[32];
  unsigned char *p = key;
  size_t i;
  int rc;
  kdf(pass, key, sizeof key);
  rc = seal(key, in, n);
  for (i = 0; i < sizeof key; i++) p[i] = 0;
  return rc;
}
