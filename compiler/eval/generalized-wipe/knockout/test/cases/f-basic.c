/* Fixture for lib/filterf.mjs. Each statement of `target` carries the
 * expected filter-F value in a trailing comment: F=1 or F=0 (reason).
 * The expectations are restated in test/filterf.test.mjs by line. */
#include <string.h>
#include <stddef.h>

struct ctx { unsigned char key[32]; int n; };
extern void fill(unsigned char *p, size_t n);
extern void use(const unsigned char *p, size_t n);
extern void ext_clear(void *p, size_t n);
extern int check(const unsigned char *p);
int g_count;
unsigned char g_buf[16];

int target(unsigned char *out, const char *pw, size_t len) {
  unsigned char key[32];
  unsigned char tmp[16];
  struct ctx c;
  unsigned char *p;
  size_t i;
  int rc = 0;

  fill(key, sizeof key);
  memset(tmp, 0, sizeof tmp);
  use(tmp, sizeof tmp);
  if (len == 0) {
    memset(key, 0, sizeof key);
    return -1;
  }
  use(key, sizeof key);
  for (i = 0; i < len && i < 32; i++) out[i] = key[i];
  c.n = 3;
  rc = c.n;
  for (i = 0; i < 2; i++) { use(tmp, 4); tmp[1] = 0; }
  memset(&c, 0, sizeof c);
  if (pw != NULL) rc += check((const unsigned char *)pw);
  p = tmp;
  while (i--) *p++ = 0;
  for (i = 0; tmp[i]; i++) tmp[i] = 0;
  g_buf[0] = 0;
  g_count++;
  if (out != NULL) out[0] = 0;
  key[0] ^= 1;
  (void)(memset(tmp, 0, 4), 0);
  memset(key, 0, sizeof key);
  ext_clear(key, sizeof key);
  return rc;
}
