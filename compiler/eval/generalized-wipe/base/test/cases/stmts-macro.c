typedef unsigned long size_t;
void *memset(void *s, int c, size_t n);
void use(unsigned char *p, size_t n);
#define CLR(p, n) memset((p), 0, (n))
#define WIPE(p, n) do { volatile unsigned char *q_ = (volatile unsigned char *)(p); size_t k_ = (n); while (k_--) *q_++ = 0; } while (0)
#define ID(x) x
#define ZERO 0
#define BOTH(p) use((p), 1); use((p), 2)
void target(void) {
  unsigned char key[8];
  int i;
  for (i = 0; i < 8; i++) key[i] = ZERO;
  CLR(key, sizeof key);
  WIPE(key, sizeof key);
  ID(use(key, 4));
  BOTH(key);
  key[0] = ZERO;
}
