// NC-08: the C++ machinery the first seven do not reach, in one file.
//
// NC-01..NC-06 each isolate one structure, so that a failure names it. This one
// is wide on purpose: it is compiled at five levels, as position-independent code
// with one section per function, and again under AddressSanitizer and
// UndefinedBehaviorSanitizer together, and the question is whether anything a
// real C++ build contains is still missing from the baseline.
//
// What the compiler is being made to emit:
//
//   * throw, catch and cleanups   -> GCC_except_table<n>, typeinfo for the thrown
//                                    class, __clang_call_terminate, and in PIC
//                                    DW.ref.__gxx_personality_v0
//   * thread_local with a dynamic initialiser, and one defined elsewhere
//                                 -> _ZTW wrappers, _ZTH initialisers, __tls_init
//   * inline variables and a template's static member
//                                 -> _ZGV guards that belong to a COMDAT group and
//                                    an .init_array slot of their own
//   * a static local in an inline function
//                                 -> a weak _ZGV guard
//   * a virtual base              -> VTT, construction tables, virtual thunks, and
//                                    from -O1 specialised clones of a constructor
//   * an explicitly instantiated class template
//                                 -> C5/D5 COMDAT groups. The group's signature is
//                                    a symbol that names no code and no data.
//   * a capture-less lambda converted to a pointer
//                                 -> the static invoker
//
// Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).

#include <map>
#include <stdexcept>
#include <string>
#include <vector>

namespace nc08 {

__attribute__((noinline)) static int opaque(int v) {
  volatile int x = v;
  return x;
}

// --- exceptions ------------------------------------------------------------
class ParseError : public std::runtime_error {
public:
  explicit ParseError(const std::string &what) : std::runtime_error(what) {}
};

struct Cleanup {
  int *slot;
  ~Cleanup() { *slot += 1; }
};

__attribute__((noinline)) int parse(const std::string &text) {
  int cleanups = 0;
  Cleanup guard{&cleanups};
  if (text.empty())
    throw ParseError("empty input: " + text);
  if (text.size() > 64)
    throw std::out_of_range("too long");
  return static_cast<int>(text.size()) + cleanups;
}

__attribute__((noinline)) int guarded(const std::string &text) noexcept {
  try {
    return parse(text);
  } catch (const ParseError &e) {
    return -static_cast<int>(std::string(e.what()).size());
  } catch (const std::exception &) {
    return -1;
  }
}

// --- thread_local ----------------------------------------------------------
thread_local std::string scratch = std::to_string(opaque(7));
extern thread_local int elsewhere;

// --- inline variables and a template's static member -----------------------
inline std::vector<int> shared_table{opaque(1), opaque(2), opaque(3)};
inline const int shared_seed = opaque(11);

template <class T> struct Registry {
  static std::map<int, T> entries;
};
template <class T> std::map<int, T> Registry<T>::entries{{opaque(1), T()}};

// --- a static local in an inline function ----------------------------------
inline const std::string &banner() {
  static const std::string text = "nc08 " + std::to_string(opaque(3));
  return text;
}

// --- an explicitly instantiated class template -----------------------------
template <class T> class Stack {
public:
  Stack() { items_.reserve(static_cast<unsigned>(opaque(4))); }
  ~Stack() { items_.clear(); }
  void push(const T &item) { items_.push_back(item); }
  int depth() const { return static_cast<int>(items_.size()); }

private:
  std::vector<T> items_;
};
template class Stack<long>;

// --- a virtual base --------------------------------------------------------
class Node;
// Handing `this` out of a constructor keeps the construction tables alive at -O2:
// the object is observed while it is still a Left or a Right.
__attribute__((noinline)) int observe(const Node *node);

class Node {
public:
  Node() : id_(opaque(5)) {}
  virtual ~Node() {}
  virtual int weight() const { return id_; }

protected:
  int id_;
};
class Left : public virtual Node {
public:
  // Out of line and with two kinds of caller, so that each has to hand it a VTT --
  // or, from -O1, gets a copy of the constructor specialised for its own.
  __attribute__((noinline)) Left() { id_ += observe(this); }
  int weight() const override { return id_ + 1; }
};
class Right : public virtual Node {
public:
  Right() { id_ += observe(this); }
  int extra() const { return id_ + 2; }
};
class Bottom : public Left, public Right {
public:
  int weight() const override { return id_ + extra(); }
};

class Single : public Left {
public:
  int weight() const override { return id_ + 3; }
};

int observe(const Node *node) { return node->weight(); }

__attribute__((noinline)) Node *make(int which) {
  if (which == 0)
    return new Bottom;
  if (which == 1)
    return new Single;
  return new Node;
}

} // namespace nc08

/// The control. interfaces.md §4.
extern "C" int nc08_control_sum(const char *s) {
  int n = 0;
  for (const char *p = s; *p; ++p)
    n += static_cast<unsigned char>(*p);
  return n;
}

extern "C" int nc08_main(const char *text) {
  using namespace nc08;
  int total = nc08_control_sum(text) + guarded(text);
  scratch += text;
  total += static_cast<int>(scratch.size()) + elsewhere;
  for (int v : shared_table)
    total += v + shared_seed;
  Registry<std::string>::entries[total] = banner();
  total += static_cast<int>(Registry<std::string>::entries.size());

  Node *node = make(opaque(total) % 3);
  total += node->weight();
  delete node;

  Stack<long> stack;
  stack.push(total);
  total += stack.depth();

  int (*twice)(int) = [](int v) { return v * 2; };
  volatile bool pick = true;
  return pick ? twice(total) : total;
}
