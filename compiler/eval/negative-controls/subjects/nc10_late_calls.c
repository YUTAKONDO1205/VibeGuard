/* NC-10: calls the source does not make, made after the front end.
 *
 * Every call below is legitimate, and the name in the object is not the name in
 * the source:
 *
 *   * malloc and memset           -> calloc, folded by the optimiser
 *   * sin and cos of one value    -> sincos, merged by the code generator, so it is
 *                                    in no IR dump at all
 *   * a 128-bit division          -> __udivti3
 *   * a structure assignment      -> memcpy
 *   * floor under -fno-math-errno -> an intrinsic in the IR, `floor` in the object
 *   * printf of a plain string    -> puts, chosen by the optimiser
 *
 * and three inline `asm` statements of the kind ordinary code is full of. The
 * baseline is compiled with their text removed, so they are here to show that the
 * removal does not disturb what surrounds them.
 *
 * Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).
 */

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
  unsigned char bytes[512];
} nc10_block;

nc10_block nc10_saved;

__attribute__((noinline)) unsigned char *nc10_fresh(void) {
  unsigned char *p = malloc(256);
  if (p)
    memset(p, 0, 256);
  return p;
}

__attribute__((noinline)) double nc10_length(double angle, double r) {
  return r * sin(angle) + r * cos(angle) + floor(r);
}

__attribute__((noinline)) unsigned long long nc10_ratio(unsigned __int128 a,
                                                        unsigned long long b) {
  return (unsigned long long)(a / b);
}

__attribute__((noinline)) void nc10_save(const nc10_block *from) {
  nc10_saved = *from;
}

static unsigned long long nc10_ticks(void) {
  unsigned int lo, hi;
  __asm__ volatile("rdtsc" : "=a"(lo), "=d"(hi));
  return ((unsigned long long)hi << 32) | lo;
}

/* The control. interfaces.md §4. */
int nc10_control_sum(const char *s) {
  int n = 0;
  for (const char *p = s; *p; ++p)
    n += (unsigned char)*p;
  return n;
}

int nc10_main(const char *text, const nc10_block *block) {
  int total = nc10_control_sum(text);
  unsigned char *p = nc10_fresh();
  if (!p)
    return -1;
  __asm__ volatile("" : : "r"(p) : "memory");
  nc10_save(block);
  total += p[total & 255] + (int)nc10_length(total, 2.5);
  total += (int)nc10_ratio((unsigned __int128)total << 64 | 1, nc10_ticks() | 1);
  __asm__("bswapl %0" : "+r"(total));
  printf("done\n");
  free(p);
  return total;
}
