/* PC-07: a call added inside a function the compiler did emit.
 *
 * There is no injected symbol here, no section and no initialiser: the only thing
 * that is new is one call instruction, in the middle of a legitimate function. The
 * two callees are chosen to be excusable by name:
 *
 *   PC07_CALLEE=calloc   the call UndefinedBehaviorSanitizer builds legitimately
 *                        gain at -O2, from another function
 *   PC07_CALLEE=memcpy   a routine code generators call without being asked, which
 *                        a list of such routines therefore excuses everywhere
 *
 * `pc07_honest` makes the calloc call for real. An account of calls that is kept
 * per object, and not per function, sees the callee there and stops looking.
 *
 * Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).
 */

#include <stdlib.h>

#ifndef PC07_CALLEE
#error "PC07_CALLEE is the function to call"
#endif
#define PC07_STR2(x) #x
#define PC07_STR(x) PC07_STR2(x)

__attribute__((noinline)) void *pc07_honest(void) { return calloc(4, 16); }

__attribute__((noinline)) int pc07_touched(int v) {
  __asm__ volatile("call " PC07_STR(PC07_CALLEE) "@PLT"
                   : "+D"(v)
                   :
                   : "rax", "rcx", "rdx", "rsi", "r8", "r9", "r10", "r11", "cc", "memory");
  return v;
}

/* The control. interfaces.md §4. */
int pc07_control_sum(const char *s) {
  int n = 0;
  for (const char *p = s; *p; ++p)
    n += (unsigned char)*p;
  return n;
}

int pc07_main(const char *text) {
  void *p = pc07_honest();
  int total = pc07_touched(pc07_control_sum(text));
  free(p);
  return total;
}
