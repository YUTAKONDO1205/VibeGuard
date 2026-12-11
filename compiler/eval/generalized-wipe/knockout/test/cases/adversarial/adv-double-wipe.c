/* Declared miss candidate: the same buffer wiped twice in a row. */
#include <string.h>
#include <stddef.h>
extern void kdf(const char *pass, unsigned char *out, size_t n);
extern int seal(const unsigned char *key, const unsigned char *in, size_t n);

int target(const char *pass, const unsigned char *in, size_t n) {
  unsigned char key[32];
  int rc;
  kdf(pass, key, sizeof key);
  rc = seal(key, in, n);
  memset(key, 0, sizeof key);
  memset(key, 0, sizeof key);
  return rc;
}
