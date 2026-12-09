void *memset(void *s, int c, unsigned long n);
void fill(unsigned char *p, unsigned long n);
void sink(const unsigned char *p, unsigned long n);
void target(void) {
  unsigned char k[32];
  fill(k, sizeof k);
  sink(k, sizeof k);
  memset(k, 0, sizeof k);
}
