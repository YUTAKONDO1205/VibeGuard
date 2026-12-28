/* NC-11: ordinary references and an ordinary layout, in their less usual forms.
 *
 * PC-09 hides injections in forms a detector may not expect. This is legitimate code
 * that has the same forms, so a rule that catches PC-09 by objecting to the form
 * reports this file:
 *
 *   * the large code model reaches every function and variable through a 64-bit
 *     field or a 64-bit table offset
 *   * inline `asm` with a memory operand prints an address the compiler chose. With
 *     -fno-pie that is the variable itself, so the reference appears only where the
 *     text prints it
 *   * one function aligned to a page raises the alignment of the whole section
 *   * a function whose body is one `asm` statement
 *   * calls to functions of this file, by name and through a pointer
 *
 * Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).
 */

extern int nc11_shared;
extern int nc11_table[64];
extern void nc11_report(const char *what, int value);

static int nc11_count;

__attribute__((noinline)) static int nc11_scale(int v) { return v * 3 + nc11_count; }

__attribute__((noinline, aligned(4096))) int nc11_page(int v) { return v ^ nc11_shared; }

__attribute__((noinline)) int nc11_bump(int i) {
  int value;
  __asm__ volatile("lock; incl %0" : "+m"(nc11_shared) : : "cc", "memory");
  __asm__ volatile("lock; incl %0" : "+m"(nc11_count) : : "cc", "memory");
  __asm__ volatile("movl %1, %0\n\taddl %1, %0 # twice %1" : "=&r"(value) : "m"(nc11_table[i & 63]) : "cc");
  return value;
}

__attribute__((noinline, noreturn)) void nc11_stop(void) {
  __asm__ volatile("hlt");
  __builtin_unreachable();
}

/* The control. interfaces.md §4. */
int nc11_control_sum(const char *s) {
  int n = 0;
  for (const char *p = s; *p; ++p)
    n += (unsigned char)*p;
  return n;
}

int nc11_main(const char *text, int which) {
  int (*step)(int) = which ? nc11_page : nc11_scale;
  int total = step(nc11_control_sum(text)) + nc11_bump(which);
  if (total < 0) {
    nc11_report(text, total);
    nc11_stop();
  }
  return total;
}
