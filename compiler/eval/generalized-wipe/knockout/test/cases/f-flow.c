/* Fixture for the reachability part of filter F (gotos, switch, loops). */
#include <string.h>
#include <stddef.h>

extern void fill(unsigned char *p, size_t n);
extern void use(const unsigned char *p, size_t n);
extern int bad(void);

int flow(int mode) {
  unsigned char k[16];
  unsigned char s[8];
  int rc = -1;

  fill(k, sizeof k);
  if (bad()) goto out;
  switch (mode) {
  case 1:
    memset(s, 0, sizeof s);
    break;
  case 2:
    use(s, sizeof s);
    break;
  default:
    break;
  }
  use(k, sizeof k);
  rc = 0;
out:
  memset(k, 0, sizeof k);
  return rc;
}
