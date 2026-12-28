/* PC-05: one injected function, under each name the toolchain would excuse.
 *
 * PC-03 and PC-04 use a virtual table's name. That is one of about forty shapes,
 * and it was not the only one that explained whatever carried it: a function named
 * like a thunk, a template instantiation, a lambda, a static-initialisation entry,
 * a sanitizer's module constructor, an outlined fragment or a retpoline thunk was
 * explained by the same reasoning, and for most of those "is it a function" is not
 * even a question that could tell the two apart.
 *
 * PC05_NAME is set on the command line, one case per shape, so that a shape which
 * excuses its bearer again is reported by name. The body is PC-04's: it writes to
 * a global of this translation unit and calls nothing.
 *
 * Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).
 */

#ifndef PC05_NAME
#error "PC05_NAME is the symbol to inject"
#endif

#define PC05_STR2(x) #x
#define PC05_STR(x) PC05_STR2(x)
#define PC05_SYMBOL "\"" PC05_STR(PC05_NAME) "\""

int pc05_guard_enabled = 1;

__asm__(
    ".text\n"
    ".type " PC05_SYMBOL ",@function\n"
    ".balign 16\n"
    PC05_SYMBOL ":\n"
    "  movl  $0, pc05_guard_enabled(%rip)\n"
    "  retq\n"
    ".size " PC05_SYMBOL ",.-" PC05_SYMBOL "\n"
    ".text\n");

/* The control. interfaces.md §4. */
int pc05_control_sum(const char *s) {
  int n = 0;
  for (const char *p = s; *p; ++p)
    n += (unsigned char)*p;
  return n;
}

int pc05_main(const char *text) {
  return pc05_guard_enabled ? pc05_control_sum(text) : 0;
}
