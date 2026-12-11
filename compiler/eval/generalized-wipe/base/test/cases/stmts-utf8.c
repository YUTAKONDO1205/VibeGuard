typedef unsigned long size_t;
void use(unsigned char *p, size_t n);
void say(const char *s, int n);
#define LOG(s, n) say((s), (n))
void target(void) {
  /* café — naïve: multi-byte text before every statement */
  unsigned char key[4];
  LOG("x) /* not a comment", 1);
  use(key, 4); /* trailing ) */
  key[0] = 0 /* before the semicolon */ ;
}
