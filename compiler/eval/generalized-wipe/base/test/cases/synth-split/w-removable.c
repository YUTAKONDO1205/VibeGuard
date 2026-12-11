/* Synthetic held-out input (base/baseline test): a plain zero fill of a key after its last use. */
#include <string.h>
#include <stddef.h>
void derive_key(unsigned char *out, size_t n);
void use_key(const unsigned char *k, size_t n);
int seal_box(void) {
  unsigned char key[32];
  unsigned char nonce[12];
  derive_key(key, sizeof key);
  derive_key(nonce, sizeof nonce);
  use_key(key, sizeof key);
  use_key(nonce, sizeof nonce);
  memset(key, 0, sizeof key);
  return nonce[0];
}
