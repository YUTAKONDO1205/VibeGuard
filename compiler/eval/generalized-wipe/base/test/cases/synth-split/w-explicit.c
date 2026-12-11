/* Synthetic held-out input (base/baseline test): a wipe the optimiser may not delete. */
#include <string.h>
#include <stddef.h>
void load_secret(unsigned char *out, size_t n);
int sign_with(const unsigned char *s, size_t n, const char *msg);
int sign_msg(const char *msg) {
  unsigned char secret[64];
  char buf[16];
  int rc;
  load_secret(secret, sizeof secret);
  buf[0] = msg[0];
  rc = sign_with(secret, sizeof secret, buf);
  explicit_bzero(secret, sizeof secret);
  return rc;
}
