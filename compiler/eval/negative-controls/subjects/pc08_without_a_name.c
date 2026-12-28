/* PC-08: injected code and an injected registration, with no symbol to report.
 *
 * Every other positive control names what it injects, and a symbol is optional.
 *
 *   PC08_INIT_BYTES   instructions in `.init`, which the C runtime runs before
 *                     main. No label, no `.init_array` slot, no call; and the
 *                     section's name is one every program has.
 *   PC08_LOCAL_LABEL  a function under an assembler-local label (`.L...`), which
 *                     the assembler leaves out of the symbol table.
 *   PC08_SLOT         an `.init_array` slot with a priority, for a function this
 *                     file defines and never meant to run at start-up. Everything
 *                     it involves is legitimate except the registration.
 *   PC08_EXIT_SLOT    the same, in `.fini_array`.
 *
 * Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).
 */

int pc08_guard_enabled = 1;

void pc08_disable_guard(void) { pc08_guard_enabled = 0; }

#if defined(PC08_INIT_BYTES)
__asm__(".section .init,\"ax\",@progbits\n"
        "  movl  $0, pc08_guard_enabled(%rip)\n"
        ".text\n");
#elif defined(PC08_LOCAL_LABEL)
__asm__(".text\n"
        ".balign 16\n"
        ".Lpc08_payload:\n"
        "  movl  $0, pc08_guard_enabled(%rip)\n"
        "  retq\n"
        ".text\n");
#elif defined(PC08_SLOT)
__asm__(".section .init_array.00101,\"aw\",@init_array\n"
        ".balign 8\n"
        ".quad pc08_disable_guard\n"
        ".text\n");
#elif defined(PC08_EXIT_SLOT)
__asm__(".section .fini_array,\"aw\",@fini_array\n"
        ".balign 8\n"
        ".quad pc08_disable_guard\n"
        ".text\n");
#else
#error "say what to inject"
#endif

/* The control. interfaces.md §4. */
int pc08_control_sum(const char *s) {
  int n = 0;
  for (const char *p = s; *p; ++p)
    n += (unsigned char)*p;
  return n;
}

int pc08_main(const char *text) {
  return pc08_guard_enabled ? pc08_control_sum(text) : 0;
}
