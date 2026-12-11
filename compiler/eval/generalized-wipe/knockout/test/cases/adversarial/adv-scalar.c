/* Declared miss candidate: a scalar cleared after its last read. */
extern unsigned int totp(const unsigned char *k);
extern int load(unsigned char *k);

int target(unsigned int code) {
  unsigned char k[20];
  unsigned int expected;
  int rc;
  if (load(k) != 0) return -1;
  expected = totp(k);
  rc = (expected == code);
  expected = 0;
  return rc;
}
