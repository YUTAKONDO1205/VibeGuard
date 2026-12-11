/* Declared miss candidate: the wipe written inside a comma expression. */
#include <string.h>
#include <stddef.h>
extern void kdf(const char *pass, unsigned char *out, size_t n);
extern int seal(const unsigned char *key, const unsigned char *in, size_t n);

int target(const char *pass, const unsigned char *in, size_t n) {
  unsigned char key[32];
  int rc;
  kdf(pass, key, sizeof key);
  rc = seal(key, in, n);
  (void)(memset(key, 0, sizeof key), 0);
  return rc;
}
