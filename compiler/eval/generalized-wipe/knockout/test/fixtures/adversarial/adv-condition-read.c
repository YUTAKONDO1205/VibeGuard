/* Declared miss candidate: a clear whose loop condition reads the buffer. */
#include <stddef.h>
extern int read_secret(char *out, size_t n);
extern int check(const char *s);

int target(void) {
  char pw[64];
  size_t i;
  int rc;
  if (read_secret(pw, sizeof pw) != 0) return -1;
  pw[sizeof pw - 1] = '\0';
  rc = check(pw);
  for (i = 0; pw[i] != '\0'; i++) pw[i] = 0;
  return rc;
}
