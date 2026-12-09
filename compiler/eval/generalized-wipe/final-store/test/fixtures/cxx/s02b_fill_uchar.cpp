// One of the four std::fill shapes of compiler/eval/repair-reach/README.md
// ("C++": std::fill (int), std::fill (unsigned char), std::fill_n,
// std::array::fill), written with the prelude that harness put in front of
// each shape (WIPE(x) expands to x). The line marked expected-candidate is the
// wipe; the final-store runner reads the marker to score, never to detect.
#define WIPE(x) x
extern "C" void vg_fill(unsigned char *p, unsigned long n);
extern "C" void vg_use(const unsigned char *p, unsigned long n);
#include <algorithm>
extern "C" void handle(void) {
  unsigned char buf[32];
  vg_fill(buf, sizeof buf);
  vg_use(buf, sizeof buf);
  WIPE(std::fill(buf, buf + sizeof buf, (unsigned char)0)); /* expected-candidate */
}
