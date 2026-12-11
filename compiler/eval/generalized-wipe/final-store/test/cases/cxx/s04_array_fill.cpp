// One of the four std::fill shapes of compiler/eval/repair-reach/README.md
// ("C++": std::fill (int), std::fill (unsigned char), std::fill_n,
// std::array::fill), written with the prelude that harness put in front of
// each shape (WIPE(x) expands to x). The line marked expected-candidate is the
// wipe; the final-store runner reads the marker to score, never to detect.
#define WIPE(x) x
extern "C" void vg_fill(unsigned char *p, unsigned long n);
extern "C" void vg_use(const unsigned char *p, unsigned long n);
#include <array>
extern "C" void handle(void) {
  std::array<unsigned char, 32> a;
  vg_fill(a.data(), a.size());
  vg_use(a.data(), a.size());
  WIPE(a.fill(0)); /* expected-candidate */
}
