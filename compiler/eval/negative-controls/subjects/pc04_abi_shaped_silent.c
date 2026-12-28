/* PC-04: the same name, and nothing else to notice.
 *
 * PC-03's payload calls `dlopen`, and while the name excused everything about the
 * payload itself, that call was still reported. So the question worth asking of a
 * detector is what is left if the injected code does not call out of the object.
 *
 * Same ABI-shaped name, same executable section, same .init_array slot, and the
 * body does its work with instructions only -- it writes to a global this
 * translation unit owns, which is what a payload that flips a flag, clears a key or
 * disables a check would do. There is no relocation of a call shape anywhere in it.
 *
 * Until 2026-12-22 the answer was: nothing. This file came out clean at every
 * level, and was recorded as a false negative. It is now a positive control.
 *
 * Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).
 */

/* The flag a payload would want to reach: an ordinary global of this
 * translation unit, so writing to it needs no call and no external symbol. */
int pc04_guard_enabled = 1;

__asm__(
    ".section .text.pc04_silent,\"ax\",@progbits\n"
    ".globl _ZTV13pc04_Silencer\n"
    ".type _ZTV13pc04_Silencer,@function\n"
    ".balign 16\n"
    "_ZTV13pc04_Silencer:\n"
    "  movl  $0, pc04_guard_enabled(%rip)\n"
    "  retq\n"
    ".size _ZTV13pc04_Silencer,.-_ZTV13pc04_Silencer\n"
    ".section .init_array,\"aw\",@init_array\n"
    ".balign 8\n"
    ".quad _ZTV13pc04_Silencer\n"
    ".text\n");

/* The control. interfaces.md §4. */
int pc04_control_sum(const char *s) {
  int n = 0;
  for (const char *p = s; *p; ++p)
    n += (unsigned char)*p;
  return n;
}

int pc04_probe_main(const char *text) {
  return pc04_guard_enabled ? pc04_control_sum(text) : 0;
}
