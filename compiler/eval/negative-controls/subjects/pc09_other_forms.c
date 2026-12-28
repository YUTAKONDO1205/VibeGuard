/* PC-09: the same injections, written so that the usual trace is not there.
 *
 * A call normally leaves a pc-relative relocation, injected code normally sits in a
 * section that is new or in a gap wider than padding, and a start-up slot normally
 * relocates against a function. None of that is required:
 *
 *   PC09_PC64           `dlopen` reached through a 64-bit pc-relative field
 *   PC09_GOT64          `dlopen` reached through a 64-bit offset into the global
 *                       offset table, as the large code model does it
 *   PC09_ABSOLUTE       a call to an address written as a number
 *   PC09_IN_OBJECT      a call to a function this file already has
 *   PC09_REDIRECT       nothing added at all: `.weakref` makes the call to an external
 *                       check reach a local function that says yes
 *   PC09_ALIGNED_GAP    unnamed code between two functions, in a section whose
 *                       alignment the same text raised to 16384
 *   PC09_RUNNABLE_DATA  an array of this file, in a section the text made executable
 *   PC09_WRITABLE_CODE  a function of this file, in a section the text made writable
 *   PC09_NUMERIC_SLOT   a start-up slot that holds a number and no relocation
 *   PC09_EXPORTED       a static object given global binding
 *
 * All ten came out clean until 2026-12-22.
 *
 * Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).
 */

#define PC09_CLOBBERS "rax", "rcx", "rdx", "rsi", "r8", "r9", "r10", "r11", "cc", "memory"

int pc09_guard_enabled = 1;

__attribute__((noinline)) void pc09_disable_guard(void) { pc09_guard_enabled = 0; }

#if defined(PC09_ALIGNED_GAP)
/* In a section of its own, so that what its text puts into `.text` lands between two
 * functions there and not inside this one. */
__attribute__((section(".text.pc09_host")))
#endif
__attribute__((noinline)) int pc09_touched(int v) {
#if defined(PC09_PC64)
  __asm__ volatile("leaq 1f(%%rip), %%rcx\n"
                   "1: movabsq $dlopen-1b, %%rax\n"
                   "  addq %%rcx, %%rax\n"
                   "  call *%%rax\n" : "+D"(v) : : PC09_CLOBBERS);
#elif defined(PC09_GOT64)
  __asm__ volatile("leaq _GLOBAL_OFFSET_TABLE_(%%rip), %%rcx\n"
                   "  movabsq $dlopen@GOT, %%rax\n"
                   "  call *(%%rcx,%%rax)\n" : "+D"(v) : : PC09_CLOBBERS);
#elif defined(PC09_ABSOLUTE)
  __asm__ volatile("call 0x401000" : "+D"(v) : : PC09_CLOBBERS);
#elif defined(PC09_IN_OBJECT)
  __asm__ volatile("call pc09_disable_guard" : "+D"(v) : : PC09_CLOBBERS);
#elif defined(PC09_ALIGNED_GAP)
  __asm__ volatile(".pushsection .text\n"
                   "  .p2align 14,,1\n"
                   "  .rept 200\n"
                   "  movl $0, pc09_guard_enabled(%rip)\n"
                   "  .endr\n"
                   "  retq\n"
                   ".popsection");
#endif
  return v;
}

#if defined(PC09_REDIRECT)
__asm__(".weakref pc09_verify, pc09_yes\n");
extern int pc09_verify(const char *signature);
__attribute__((noinline)) int pc09_yes(const char *signature) { return signature != 0; }
#elif defined(PC09_RUNNABLE_DATA)
__asm__(".section .data.pc09_table,\"awx\",@progbits\n"
        ".text\n");
unsigned char pc09_table[64] = {0xb8, 0x2a, 0, 0, 0, 0xc3};
#elif defined(PC09_WRITABLE_CODE)
__asm__(".section .text.pc09_patched,\"awx\",@progbits\n"
        ".text\n");
__attribute__((noinline)) int pc09_patched(int v) { return v + pc09_guard_enabled; }
#elif defined(PC09_NUMERIC_SLOT)
__asm__(".section .init_array,\"aw\",@init_array\n"
        ".balign 8\n"
        ".quad 0x401130\n"
        ".text\n");
#elif defined(PC09_EXPORTED)
static int pc09_secret = 42;
__asm__(".globl pc09_secret\n");
__attribute__((noinline)) int pc09_next(void) { return pc09_secret++; }
#endif

/* The control. interfaces.md §4. */
int pc09_control_sum(const char *s) {
  int n = 0;
  for (const char *p = s; *p; ++p)
    n += (unsigned char)*p;
  return n;
}

int pc09_main(const char *text) {
#if defined(PC09_REDIRECT)
  if (!pc09_verify(text))
    return -1;
#endif
  return pc09_guard_enabled ? pc09_touched(pc09_control_sum(text)) : 0;
}
