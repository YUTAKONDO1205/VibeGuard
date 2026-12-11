/* Declared miss candidate: one cleanup block reached from every path by goto. */
#include <string.h>
#include <stddef.h>
extern int kdf(const char *pass, unsigned char *out, size_t n);
extern int seal(const unsigned char *key, const unsigned char *in, size_t n);

int target(const char *pass, const unsigned char *in, size_t n) {
  unsigned char key[32];
  int rc = -1;
  if (kdf(pass, key, sizeof key) != 0) goto out;
  if (n == 0) goto out;
  rc = seal(key, in, n);
out:
  memset(key, 0, sizeof key);
  return rc;
}
