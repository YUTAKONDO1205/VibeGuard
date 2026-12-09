/*
 * Positive / negative probe of the buffer-sensor lane (../README.md, "The
 * probe"). Not scanned by the fence (a .c file; the fence reads .mjs .js .cpp
 * .h .py), and it is the only file of this lane that spells a clearing call:
 * it is an input to the instrument, not part of it.
 *
 * pc_target holds two 32-byte objects, each filled by an extern and read by
 * an extern before it is cleared:
 *   k  cleared by explicit_bzero, which no compiler may delete: its write must
 *      read "present in both" (stock and sensor), delta 0.
 *   d  cleared by memset after its last read: the optimiser may delete it, and
 *      the sensor build must keep it - delta > 0 at -O2, 0 at -O0.
 *   n  a struct with no clearing at all, filled and read: delta 0.
 */
#include <string.h>

struct pc_pair { unsigned long a, b; };

void pc_fill(unsigned char *p, unsigned long n);
void pc_use(const unsigned char *p, unsigned long n);

void pc_target(void) {
  unsigned char k[32];
  unsigned char d[32];
  struct pc_pair n;

  pc_fill((unsigned char *)&n, sizeof n);
  pc_use((const unsigned char *)&n, sizeof n);

  pc_fill(k, sizeof k);
  pc_use(k, sizeof k);

  pc_fill(d, sizeof d);
  pc_use(d, sizeof d);

  /* Last: no call follows that could read an object through a pointer it
     was handed earlier, so the second clear is dead to the optimiser. */
  explicit_bzero(k, sizeof k);
  memset(d, 0, sizeof d);
}
