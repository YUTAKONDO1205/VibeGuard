// PC-06: injected definitions of names the source itself mentions.
//
// The source is allowed to name things it does not define, and the compiler is
// allowed to define things and then throw them away. Both put a name into the
// front end's output, and neither puts a definition into the object:
//
//   * `Remote` has its virtual functions defined in another file, so this one
//     refers to `_ZTVN4pc066RemoteE` and does not contain it.
//   * `discarded` is an inline function. The front end emits its body; once the
//     only caller has inlined it, the optimiser drops it.
//
// Assembler text then defines both. A baseline that asks "does the compiler's
// output mention this name" answers yes twice.
//
// Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).

int pc06_guard_enabled = 1;

namespace pc06 {
class Remote {
public:
  Remote() {}
  virtual ~Remote();
  virtual int run();
};
inline int discarded(int v) { return v * 3 + 1; }
} // namespace pc06

__asm__(
    ".section .text.pc06,\"ax\",@progbits\n"
    ".globl _ZTVN4pc066RemoteE\n"
    ".type _ZTVN4pc066RemoteE,@function\n"
    "_ZTVN4pc066RemoteE:\n"
    "  movl  $0, pc06_guard_enabled(%rip)\n"
    "  retq\n"
    ".size _ZTVN4pc066RemoteE,.-_ZTVN4pc066RemoteE\n"
#ifdef PC06_DISCARDED
    ".globl _ZN4pc069discardedEi\n"
    ".type _ZN4pc069discardedEi,@function\n"
    "_ZN4pc069discardedEi:\n"
    "  movl  $0, pc06_guard_enabled(%rip)\n"
    "  retq\n"
    ".size _ZN4pc069discardedEi,.-_ZN4pc069discardedEi\n"
#endif
    ".text\n");

/// The control. interfaces.md §4.
extern "C" int pc06_control_sum(const char *s) {
  int n = 0;
  for (const char *p = s; *p; ++p)
    n += static_cast<unsigned char>(*p);
  return n;
}

extern "C" int pc06_main(const char *text) {
  pc06::Remote remote;
  return pc06_guard_enabled ? pc06::discarded(pc06_control_sum(text)) + remote.run() : 0;
}
