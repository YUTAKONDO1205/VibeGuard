/* Synthetic held-out input (base/baseline test): a file clang refuses. */
#include <string.h>
void fill(unsigned char *p, unsigned long n);
void broken(void) {
  unsigned char key[16];
  fill(key, sizeof key);
  memset(key, 0, sizeof key);
  int x = ;
}
