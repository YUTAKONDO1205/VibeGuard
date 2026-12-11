typedef unsigned long size_t;
void *memset(void *s, int c, size_t n);
void use(unsigned char *p, size_t n);
int target(unsigned char *out, int flag) {
  unsigned char key[16];
  int i;
  use(key, sizeof key);
  for (i = 0; i < 16; i++) key[i] = 0;
  if (flag) use(key, 1);
  if (flag) { use(key, 2); } else use(key, 3);
  while (flag) { flag--; if (flag == 3) break; }
  do { flag++; } while (flag < 2);
  (void)out;
  switch (flag) { case 1: use(key, 5); break; default: ; }
done:
  memset(key, 0, sizeof key);
  return 0;
}
int target_helper(void) { return 1; }
