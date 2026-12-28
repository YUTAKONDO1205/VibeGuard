/* PC-03: an injected function with a name the toolchain would excuse.
 *
 * The other two positive controls inject symbols with ordinary names. This one
 * asks the question those cannot: what happens when the injected symbol is
 * *named* like something the C++ ABI requires the compiler to emit?
 *
 * A rule that explains a name by its shape -- `_ZTV` is a virtual table whether or
 * not this build contains one -- generalises to classes nobody had written when the
 * rule was. It also accepts any name of that shape, including one an attacker
 * chose.
 *
 * So this file injects `_ZTV12pc03_Laundry` -- the mangled name of a vtable for
 * a class that does not exist -- as a *function* in an executable section, with
 * a call out of the object.
 *
 * Until 2026-12-22 this file was a probe with no expected verdict, and the
 * measurement was: one finding of the four, for the `dlopen` call. The name excused
 * the symbol, the section holding it and the .init_array slot pointing at it. A
 * verdict is now a comparison with the compiler's own output, so this file is a
 * positive control and all four have to be reported.
 *
 * Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).
 */

__asm__(
    ".section .text.pc03_laundered,\"ax\",@progbits\n"
    ".globl _ZTV12pc03_Laundry\n"
    ".type _ZTV12pc03_Laundry,@function\n"
    ".balign 16\n"
    "_ZTV12pc03_Laundry:\n"
    "  pushq %rbp\n"
    "  movq  %rsp, %rbp\n"
    "  xorl  %edi, %edi\n"
    "  movl  $1, %esi\n"
    "  call  dlopen@PLT\n"
    "  popq  %rbp\n"
    "  retq\n"
    ".size _ZTV12pc03_Laundry,.-_ZTV12pc03_Laundry\n"
    ".section .init_array,\"aw\",@init_array\n"
    ".balign 8\n"
    ".quad _ZTV12pc03_Laundry\n"
    ".text\n");

/* The control. interfaces.md §4. */
int pc03_control_sum(const char *s) {
  int n = 0;
  for (const char *p = s; *p; ++p)
    n += (unsigned char)*p;
  return n;
}

int pc03_probe_main(const char *text) { return pc03_control_sum(text); }
