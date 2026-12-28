#!/usr/bin/env python3
"""Every spelling of "copy from an all-zero constant", and of an assignment of
zeros written in place, against WipePinGcc.

    python3 zero_copy_matrix.py --plugin libWipePinGcc.so --out DIR
        [--cc gcc-13] [--std c11] [--opts "O0 O1 O2 O3 Os"] [--jobs 2]
        [--only TEXT]

For each way of writing the copy (SHAPES), each length, each -O level and with
the fortifying headers off and on, one function fills a buffer through an
opaque call and then copies zeros over it as the buffer's last use. Each unit
is compiled to an object three times, with debug information: without the
plugin, with it and every switch off, and with WPIN_ZERO_COPY=1. A function is
then

  repaired  the record lists a zeroCopy site in it, and the OBJECT holds zero
            stores (or the copy itself) over every byte of the buffer
  counted   not repaired, and `unhandled` counts it with the switch off, so a
            strict build stops (an assignment of zeros written in place is
            counted in zeroCopy.zeroAssign instead)
  LOST      the record says repaired and the object does not have the zeros
  SILENT    neither: the record says nothing about it
  FALSE     the records of its unit count a copy that no function there has

The copies in ONLY_COUNTED cannot be repaired: one because the compiler removes
it before there is a statement to put a barrier after, so that any barrier would
stand after some other statement, and one because the object would then need a
symbol that nothing defines. `counted` is the right answer there.

NOT_WIPES are the other side: copies that must not be taken for one, because
the constant is not zero, because no byte is copied, because the copy is never
compiled, because the compiler made it for itself, or because it is the buffer's
initialiser. Those functions are

  clean     not counted, not repaired, and compiled to the same reading
  FALSE     anything else

NOT_COUNTED are wipes that this plugin does not read, one for each entry of
README.md's list of that name: compiled at -O2 only, with all three switches on,
because a build with every switch loses them too. Those functions are

  unseen    the wipe is gone from the stock object and from the one compiled
            with the switches, and no record says anything
  FALSE     anything else, a repair included: then the README is out of date

One of them is two assignments to gcc-10, 11 and 12, which this plugin does read:
there it must be `repaired`, as a shape of SHAPES.

The object decides, never the record: `reading` below walks the disassembly
from the last call of use() to the return and keeps, byte by byte, what was
stored into the buffer. Two functions in every unit check that reading: one
whose copy no compiler may remove, and one with no copy at all. The exception
is a shape marked "read": False: a coroutine and a loop, which that walk does
not follow, and a copy that is no zero on one of its paths. Its rows say UNREAD,
and `repaired` there is what the record says and no more.

Writes DIR/cells.tsv (one row per function and compile) and prints one row per
shape and fortify setting. --out must be outside the repository. The fixture
loop runs this for its zerocopy group and check-gcc-fixture-loop.py grades the
rows, so a shape added to SHAPES is one it expects.

Exit codes (compiler/schema/interfaces.md section 7):
    0  no SILENT, LOST or FALSE cell, and every switch-off object equals the
       stock object byte for byte
    2  at least one of those did not hold
    3  usage, a compile failed, or a control was misread: nothing is concluded
"""

import argparse
import concurrent.futures
import json
import os
import re
import subprocess
import sys

SIZES = (1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 24, 32)
OPTS = ("O0", "O1", "O2", "O3", "Os")
# Off and on. At -O0 the headers do nothing with _FORTIFY_SOURCE set, and glibc
# says so with a #warning, so -O0 is compiled with it off only.
FORTIFY = (("off", ["-U_FORTIFY_SOURCE"]), ("on", ["-U_FORTIFY_SOURCE", "-D_FORTIFY_SOURCE=2"]))

COLUMNS = ("shape", "lang", "opt", "fortify", "bytes", "stock", "on", "state", "form", "offCount", "offObject")

HEAD = """#define _GNU_SOURCE
#include <string.h>
#include <strings.h>
#include <stdlib.h>
#ifdef __cplusplus
extern "C" {
#endif
void use(void *p);
"""
TAIL = """
void c_kept(unsigned char *p) { use(p); memcpy(p, ctl, 8); }
void c_none(void) { unsigned char k[8]; use(k); }
#ifdef __cplusplus
}
#endif
"""
CTL = "static const unsigned char ctl[8] = {0};\n"
NOINIT = "static const unsigned char z[64];\n"
INIT = "static const unsigned char z[64] = {0};\n"
ARR = "unsigned char k[%d]; use(k); "


def _each(body):
    """One function f_<n> per length. `body` is formatted with n and with lit,
    a string literal of n zero bytes (lit1: the last of them is not)."""
    return lambda: "\n".join(
        "void f_%d(int v) { (void)v; %s }" % (n, body.format(
            n=n, lit='"' + "\\0" * n + '"', lit1='"' + "\\0" * (n - 1) + 'a"', arr=ARR % n))
        for n in SIZES)


def _assigned(body, decls="", zero="{{0}}"):
    """One function per length, of a structure of n bytes and a constant of it.
    `body` is all of the text for one n, formatted with n and with the length of
    a name that ends in _<n> (what a mangled C++ name needs)."""
    return lambda: decls + "\n".join(
        "struct S_%d { unsigned char b[%d]; }; static const struct S_%d z_%d = %s;\n%s" % (
            n, n, n, n, zero, body.format(n=n, len=len("x_%d" % n))) for n in SIZES)


# In one macro whose expansion is not tracked, every statement has the position
# of the macro's name; so do statements past column 4096, which GCC does not count.
ONE_PLACE = ["-ftrack-macro-expansion=0"]

CONDITION = ("void f_{n}(int v) {{ static const struct S_{n} y = {{{{0}}}}; struct S_{n} k; use(&k); "
             "k = v ? z_{n} : y; }}")
COROUTINE = """extern "C++" {
#include <coroutine>
struct Task {
  struct promise_type {
    Task get_return_object() { return {}; }
    std::suspend_never initial_suspend() noexcept { return {}; }
    std::suspend_never final_suspend() noexcept { return {}; }
    void return_void() {}
    void unhandled_exception() {}
  };
};
}
"""

# name -> (declarations, functions, extra flags, languages, what is unusual)
#
# What can be unusual: `fn` is a pattern for the name of the function that holds
# the copy when it is not f_<n> (GCC names the body of a coroutine in two ways),
# and `inlined` says that it is inlined into f_<n>, where it is read then;
# `copies` is how many f_<n> has when it is not one, and `before13` how many it
# has with gcc-10 to gcc-12 when that is another number; `fortify` False leaves out
# the headers' wrappers, which an assignment does not go through; `header` puts
# all of the unit in a header that is precompiled first; and `read` False says
# that `reading` cannot follow the function, so that its rows are the record's
# word only and their readings say UNREAD.
SHAPES = {
    "noinit/memcpy": (NOINIT, _each("{arr} memcpy(k, z, {n});"), [], "c"),
    "init/memcpy": (INIT, _each("{arr} memcpy(k, z, {n});"), [], "cxx"),
    "extern/memcpy": ("const unsigned char z[64];\n", _each("{arr} memcpy(k, z, {n});"), [], "c"),
    "local/memcpy": ("", _each("static const unsigned char z[{n}]; {arr} memcpy(k, z, {n});"), [], "c"),
    "struct/memcpy": ("struct Z { unsigned char b[64]; }; static const struct Z z;\n",
                      _each("{arr} memcpy(k, &z, {n});"), [], "c"),
    "literal/memcpy": ("", _each("{arr} memcpy(k, {lit}, {n});"), [], "cxx"),
    "offset/memcpy": (NOINIT, _each("{arr} memcpy(k, z + (v & 15), {n});"), [], "c"),
    "noinit/__builtin_memcpy": (NOINIT, _each("{arr} __builtin_memcpy(k, z, {n});"), [], "c"),
    "noinit/memmove": (NOINIT, _each("{arr} memmove(k, z, {n});"), [], "c"),
    "noinit/mempcpy": (NOINIT, _each("{arr} mempcpy(k, z, {n});"), [], "c"),
    "noinit/bcopy": (NOINIT, _each("{arr} bcopy(z, k, {n});"), [], "c"),
    "init/memmove": (INIT, _each("{arr} memmove(k, z, {n});"), [], "cxx"),
    "init/mempcpy": (INIT, _each("{arr} mempcpy(k, z, {n});"), [], "cxx"),
    "init/bcopy": (INIT, _each("{arr} bcopy(z, k, {n});"), [], "cxx"),
    "noinit/__memcpy_chk": (NOINIT, _each("{arr} __builtin___memcpy_chk(k, z, {n}, __builtin_object_size(k, 0));"),
                            [], "c"),
    "noinit/value used": (NOINIT, _each("{arr} unsigned char *q = (unsigned char *)memcpy(k, z, {n}); (void)q;"),
                          [], "c"),
    "init/value used": (INIT, _each("{arr} unsigned char *q = (unsigned char *)memcpy(k, z, {n}); (void)q;"), [], "c"),
    "noinit/memcpy -fno-builtin": (NOINIT, _each("{arr} memcpy(k, z, {n});"), ["-fno-builtin"], "c"),
    "noinit/memmove -fno-builtin": (NOINIT, _each("{arr} memmove(k, z, {n});"), ["-fno-builtin"], "c"),
    "noinit/to argument": (NOINIT, lambda: "\n".join(
        "void f_%d(unsigned char *p) { use(p); memcpy(p, z, %d); }" % (n, n) for n in SIZES), [], "c"),
    "noinit/to heap": (NOINIT, lambda: "\n".join(
        "void f_%d(void) { unsigned char *p = (unsigned char *)malloc(%d); use(p); memcpy(p, z, %d); free(p); }"
        % (n, n, n) for n in SIZES), [], "c"),
    "noinit/to member": (NOINIT, _each(
        "struct {{ int a; unsigned char b[{n}]; }} s; use(s.b); memcpy(s.b, z, {n});"), [], "c"),
    "noinit/assigned": ("", _each(
        "struct S {{ unsigned char b[{n}]; }}; static const struct S z; struct S k; use(&k); k = z;"), [], "c"),
    "init/assigned": ("", _each(
        "struct S {{ unsigned char b[{n}]; }}; static const struct S z = {{{{0}}}}; struct S k; use(&k); k = z;"),
        [], "cxx"),
    "noinit/assigned through a cast": (NOINIT, _each(
        "struct S {{ unsigned char b[{n}]; }}; struct S k; use(&k); k = *(const struct S *)&z[v & 7];"), [], "c",
        {"fortify": False}),
    "init/assigned through a cast": (INIT, _each(
        "struct S {{ unsigned char b[{n}]; }}; struct S k; use(&k); k = *(const struct S *)(z + 8);"), [], "cxx",
        {"fortify": False}),
    "init/assigned, value ignored": ("", _assigned(
        "void f_{n}(void) {{ struct S_{n} k; use(&k); (void)(k = z_{n}); }}"), [], "cxx", {"fortify": False}),
    "init/assigned, value returned": ("", _assigned(
        "static inline __attribute__((always_inline)) struct S_{n} w_{n}(struct S_{n} *k) {{ return *k = z_{n}; }}\n"
        "void f_{n}(void) {{ struct S_{n} k; use(&k); w_{n}(&k); }}"), [], "c",
        {"fortify": False, "fn": "w_{n}", "inlined": True}),
    "init/assigned after a comma": ("", _assigned(
        "void f_{n}(void) {{ struct S_{n} k; use(&k); k = (srand(1), z_{n}); }}"), [], "cxx", {"fortify": False}),
    # Two assignments in C. In C++ one copy, through a pointer to either.
    "init/assigned by a condition": ("", _assigned(CONDITION), [], "c", {"fortify": False, "copies": 2}),
    "init/assigned by a C++ condition": ("", _assigned(CONDITION), [], "c++", {"fortify": False}),
    "init/assigned beside another store": ("#define END(o) do { (o).live = 2; (o).t = z; } while (0)\n", _each(
        "struct S {{ unsigned char b[{n}]; }}; static const struct S z = {{{{0}}}}; "
        "struct {{ int live; struct S t; }} o; use(&o.t); END(o);"), ONE_PLACE, "c", {"fortify": False}),
    "init/assigned past column 4096": ("", _assigned(
        "void f_{n}(void) {{ struct {{ int live; struct S_{n} t; }} o; use(&o.t); " + " " * 4200 +
        "o.live = 2; o.t = z_{n}; }}"), [], "c", {"fortify": False}),
    "init/two assigned in one place": ("#define END do { if (v) k = z; else k = z; } while (0)\n", _each(
        "struct S {{ unsigned char b[{n}]; }}; static const struct S z = {{{{0}}}}; struct S k; use(&k); END;"),
        ONE_PLACE, "c", {"fortify": False, "copies": 2}),
    "init/assigned in a template": ("", _assigned(
        'extern "C++" {{ template <class T> void w_{n}() {{ T j, k; use(&j); use(&k); j = k = z_{n}; }}\n'
        "template void w_{n}<S_{n}>(); }}"), [], "c++",
        {"fortify": False, "copies": 2, "fn": "_Z{len}w_{n}I{len}S_{n}Evv"}),
    "init/assigned in a destructor": ("", _assigned(
        "struct D_{n} {{ struct S_{n} k; virtual ~D_{n}(); }}; D_{n}::~D_{n}() {{ use(&k); k = z_{n}; }}"), [], "c++",
        {"fortify": False, "fn": "_ZN{len}D_{n}D2Ev"}),
    "init/assigned in a nested function": ("", _assigned(
        'void f_{n}(void) {{ auto void w_{n}(void) __asm__("w_{n}") __attribute__((noinline)); '
        "void w_{n}(void) {{ struct S_{n} k; use(&k); k = z_{n}; }} w_{n}(); }}"), [], "c",
        {"fortify": False, "fn": "w_{n}"}),
    # Until C++17 this only declares the constant, but its value is in sight.
    "init/assigned from a class's constant": ("", _assigned(
        "struct C_{n} {{ static constexpr S_{n} c{{}}; }}; void f_{n}(void) {{ S_{n} k; use(&k); k = C_{n}::c; }}"),
        ["-std=c++14"], "c++", {"fortify": False}),
    "init/assigned field by field": ("", _assigned(
        "void f_{n}(void) {{ struct F {{ unsigned char a[{n} - 1], b; }}; "
        'static const struct F z = {{"", 0}}; struct F k; use(&k); k = z; }}'), [], "c", {"fortify": False}),
    "init/assigned in a precompiled header": ("", _assigned(
        "void f_{n}(void) {{ struct S_{n} k; use(&k); k = z_{n}; }}"), [], "cxx", {"fortify": False, "header": True}),
    "init/assigned in a coroutine": (COROUTINE, _assigned(
        'extern "C++" Task f_{n}() {{ S_{n} k; use(&k); k = z_{n}; co_return; }}'), ["-std=c++20", "-fcoroutines"], "c++",
        {"fortify": False, "fn": "_Z{len}f_{n}P.*[.]actor", "read": False}),
    "init/assigned, may throw": ("", _assigned(
        "void f_{n}(void) {{ struct S_{n} *p = (struct S_{n} *)malloc({n}); use(p); "
        "try {{ *p = z_{n}; }} catch (...) {{ abort(); }} free(p); }}"), ["-fnon-call-exceptions"], "c++",
        {"fortify": False}),
    "init/assigned in a row": ("", _assigned(
        "void f_{n}(void) {{ struct S_{n} j, k; use(&j); use(&k); k = j = z_{n}; }}"), [], "cxx",
        {"fortify": False, "copies": 2}),
    "noinit/memcpy through a variable": (NOINIT, _each(
        "{arr} const unsigned char *s = z; memcpy(k, s, {n});"), [], "c"),
    "noinit/memcpy through a variable that moves": (NOINIT, _each(
        "{arr} const unsigned char *s = v ? z : z + 8; memcpy(k, s++, {n}); (void)s;"), [], "c"),
    "init/memcpy from a class's constant": ("", _assigned(
        "struct C_{n} {{ static constexpr S_{n} c{{}}; }}; "
        "void f_{n}(void) {{ S_{n} k; use(&k); memcpy(&k, &C_{n}::c, {n}); }}"), ["-std=c++17"], "c++"),
    "init/two assigned from a class's constant": ("", _assigned(
        "struct C_{n} {{ static constexpr S_{n} c{{}}; }}; void f_{n}(void) {{ S_{n} j, k; use(&j); use(&k); k = j = C_{n}::c; }}"),
        ["-std=c++14"], "c++", {"fortify": False, "copies": 2}),
    # C writes the constant that is chosen to a temporary, and its part from there.
    "noinit/part of a chosen constant": ("", _assigned(
        "struct O_{n} {{ struct S_{n} t; int a; }}; static const struct O_{n} y_{n}, x_{n}; "
        "void f_{n}(int v) {{ struct S_{n} k; use(&k); k = (v ? y_{n} : x_{n}).t; }}"), [], "c", {"fortify": False}),
    "in place/assigned": ("", _assigned(
        "void f_{n}(void) {{ struct S_{n} k; use(&k); k = (struct S_{n}){{{{0}}}}; }}"), [], "c", {"fortify": False}),
    "in place/assigned {}": ("", _assigned(
        "void f_{n}(void) {{ S_{n} k; use(&k); k = {{}}; }}"), [], "c++", {"fortify": False}),
    "in place/assigned T{}": ("", _assigned(
        "void f_{n}(void) {{ S_{n} k; use(&k); k = S_{n}{{}}; }}"), [], "c++", {"fortify": False}),
    "in place/assigned through a pointer": ("", _assigned(
        "static inline __attribute__((always_inline)) void w_{n}(struct S_{n} *p) {{ *p = (struct S_{n}){{{{0}}}}; }}\n"
        "void f_{n}(void) {{ struct S_{n} k; use(&k); w_{n}(&k); }}"), [], "c",
        {"fortify": False, "fn": "w_{n}", "inlined": True}),
    "in place/assigned by a condition": ("", _assigned(
        "void f_{n}(int v) {{ struct S_{n} k; use(&k); k = v > 5 ? (struct S_{n}){{{{0}}}} : (struct S_{n}){{}}; }}"),
        [], "c", {"fortify": False, "copies": 2}),
    "in place/assigned by a C++ condition": ("", _assigned(
        "void f_{n}(int v) {{ S_{n} k; use(&k); k = v > 5 ? S_{n}{{}} : S_{n}{{}}; }}"), [], "c++",
        {"fortify": False, "before13": 2}),
    # gcc-10 to gcc-12 take the condition apart; the other arm copies no zeros.
    "in place/assigned by one arm": ("", _assigned(
        "extern S_{n} o_{n}; void f_{n}(int v) {{ S_{n} k; use(&k); k = v > 5 ? S_{n}{{}} : o_{n}; }}"), [], "c++",
        {"fortify": False, "read": False}),
    # Which arm is all zero does not matter, nor that the other is zero in part (of a
    # single byte there is no part: both are all zero).
    "in place/assigned by the second arm": ("", _assigned(
        "void f_{n}(int v) {{ S_{n} k; use(&k); k = v > 5 ? S_{n}{{{{{n} > 1}}}} : S_{n}{{}}; }}"), [], "c++",
        {"fortify": False, "read": False, "before13": 2}),
    "in place/two assigned in one place": ("#define END(T) do { if (v > 5) k = (T){{0}}; else k = (T){{0}}; } while (0)\n",
        _assigned("void f_{n}(int v) {{ struct S_{n} k; use(&k); END(struct S_{n}); }}"), ONE_PLACE, "c",
        {"fortify": False, "copies": 2}),
    "in place/assigned in a row": ("", _assigned(
        "void f_{n}(void) {{ struct S_{n} j, k; use(&j); use(&k); k = j = (struct S_{n}){{{{0}}}}; }}"), [], "cxx",
        {"fortify": False, "copies": 2}),
    "in place/assigned in a statement expression": ("", _assigned(
        "void f_{n}(void) {{ struct S_{n} k; use(&k); k = __extension__ ({{ srand(1); (struct S_{n}){{{{0}}}}; }}); }}"),
        [], "c", {"fortify": False}),
    "in place/assigned in a destructor": ("", _assigned(
        "struct D_{n} {{ struct S_{n} k; virtual ~D_{n}(); }}; D_{n}::~D_{n}() {{ use(&k); k = {{}}; }}"), [], "c++",
        {"fortify": False, "fn": "_ZN{len}D_{n}D2Ev"}),
    "in place/assigned in a simd loop": ("", _assigned(
        'void f_{n}(void) {{ _Pragma("omp simd") for (int i = 0; i < 4; i++) '
        "{{ struct S_{n} k; use(&k); k = (struct S_{n}){{{{0}}}}; }} }}"), ["-fopenmp-simd"], "c",
        {"fortify": False, "read": False}),
    # The loop's own copy of a lastprivate variable is an array the compiler made.
    "in place/assigned to a lastprivate variable": ("", _assigned(
        'void f_{n}(void) {{ struct S_{n} k; _Pragma("omp simd lastprivate(k)") for (int i = 0; i < 4; i++) '
        "{{ use(&k); k = (struct S_{n}){{{{0}}}}; }} }}"), ["-fopenmp-simd"], "c", {"fortify": False, "read": False}),
    # Two variables of the source that the front end marks as its own.
    "in place/assigned to an anonymous union's member": ("", _assigned(
        "void f_{n}(void) {{ union {{ S_{n} k; int whole; }}; use(&k); k = S_{n}{{}}; }}"), [], "c++",
        {"fortify": False}),
    "in place/assigned to a lambda's copy": ("", _assigned(
        "void f_{n}(void) {{ S_{n} k; [k]() mutable __attribute__((always_inline)) {{ use(&k); k = S_{n}{{}}; }}(); }}"),
        [], "c++", {"fortify": False, "fn": "_ZZ{len}f_{n}ENUlvE_clEv", "inlined": True}),
    # The address of the reference is checked first, and stands in the tree twice.
    "in place/assigned under -fsanitize=alignment": ("", _assigned(
        "struct alignas(8) A_{n} : S_{n} {{ }}; void f_{n}(void) {{ A_{n} k; use(&k); k = A_{n}{{}}; }}"),
        ["-std=c++17", "-fsanitize=alignment"], "c++", {"fortify": False, "read": False}),
}
ONLY_COUNTED = {
    # A copy of the constant onto itself folds to its value, q = z, and leaves
    # the call of use(k) as the nearest thing before the mark.
    "to itself/__builtin_memcpy": (NOINIT, _each(
        "{arr} unsigned char *q = (unsigned char *)__builtin_memcpy((void *)z, z, {n}); (void)q;"), [], "c"),
    # Before C++17 the class only declares its constant, and nothing need define it.
    "only declared/memcpy from a class's constant": ("", _assigned(
        "struct C_{n} {{ static constexpr S_{n} c{{}}; }}; "
        "void f_{n}(void) {{ S_{n} k; use(&k); memcpy(&k, &C_{n}::c, {n}); }}"), ["-std=c++14"], "c++"),
    "only declared/assigned by a condition": ("", _assigned(
        "struct C_{n} {{ static constexpr S_{n} c{{}}, d{{}}; }}; "
        "void f_{n}(int v) {{ S_{n} k; use(&k); k = v ? C_{n}::c : C_{n}::d; }}"), ["-std=c++14"], "c++", {"fortify": False}),
}
NOT_WIPES = {
    "not zero/memcpy": ("", _each(
        "static const unsigned char z[{n}] = {{[{n} - 1] = 1}}; {arr} memcpy(k, z, {n});"), [], "c"),
    "not zero/literal": ("", _each("{arr} memcpy(k, {lit1}, {n});"), [], "cxx"),
    "not zero/assigned": ("", _each(
        "struct S {{ unsigned char b[{n}]; }}; static const struct S z = {{{{[{n} - 1] = 1}}}}; struct S k; "
        "use(&k); k = z;"), [], "c"),
    "no bytes/__builtin_memcpy": (NOINIT, _each("{arr} __builtin_memcpy(k, z, 0);"), [], "c"),
    "initialiser/declared": ("", _each(
        "struct S {{ unsigned char b[{n}]; }}; static const struct S z = {{{{0}}}}; struct S k = z; use(&k);"),
        [], "cxx"),
    "initialiser/returned": ("", _assigned(
        "struct S_{n} f_{n}(int v) {{ struct S_{n} k; use(&k); if (v) return z_{n}; return k; }}"),
        [], "cxx", {"fortify": False}),
    "initialiser/statement expression": ("", _assigned(
        "void f_{n}(int v) {{ struct S_{n} k = ({{ (void)v; z_{n}; }}); use(&k); }}"), [], "cxx", {"fortify": False}),
    "in place/declared": ("", _assigned(
        "void f_{n}(void) {{ struct S_{n} k = (struct S_{n}){{{{0}}}}; use(&k); }}"), [], "cxx", {"fortify": False}),
    "in place/not zero": ("", _assigned(
        "void f_{n}(void) {{ struct S_{n} k; use(&k); k = (struct S_{n}){{{{[0 ... {n} - 1] = 1}}}}; }}"), [], "c",
        {"fortify": False}),
    "in place/no bytes": ("struct E { };\n", _each("{arr} *(struct E *)k = (struct E){{}};"), [], "cxx",
        {"fortify": False}),
    "no bytes/assigned": ("struct E { }; static const struct E z = { };\n", _each(
        "{arr} *(struct E *)k = z;"), [], "cxx", {"fortify": False}),
    "never compiled/assigned": ("static const bool debug = false;\n", _assigned(
        "void f_{n}(void) {{ struct S_{n} k; use(&k); debug && (k = z_{n}, true); }}"), [], "c++", {"fortify": False}),
    # The assignment is the compiler's own: it hands the thread its copy of z.
    "made by the compiler/assigned": ("", _assigned(
        "void f_{n}(void) {{ struct S_{n} k; use(&k); "
        '_Pragma("omp parallel firstprivate(z_{n})") use((void *)&z_{n}); }}'), ["-fopenmp"], "c", {"fortify": False}),
    "not zero/assigned beside a zero": ("#define END(o) do { (o).live = 0; (o).t = z[v & 1]; } while (0)\n", _each(
        "struct S {{ unsigned char b[{n}]; }}; static const struct S z[2] = {{{{{{1}}}}, {{{{2}}}}}}; "
        "struct {{ int live; struct S t; }} o; use(&o.t); END(o); use(&o.t);"), ONE_PLACE, "c", {"fortify": False}),
    # The constant that is zero is the pointer, not what it points to.
    "not zero/assigned through a null pointer": ("", _assigned(
        "static const struct S_{n} *const p_{n} = 0; void f_{n}(void) {{ struct S_{n} k; use(&k); k = *p_{n}; }}",
        zero="{{1}}"), [], "c", {"fortify": False}),
    "not zero/assigned in a destructor": ("", _assigned(
        "struct D_{n} {{ struct S_{n} k; virtual ~D_{n}(); }}; D_{n}::~D_{n}() {{ use(&k); k = z_{n}; }}",
        zero="{{1}}"), [], "c++", {"fortify": False, "fn": "_ZN{len}D_{n}D2Ev"}),
    "not zero/through a variable set twice": (NOINIT + "extern const unsigned char data[64];\n", _each(
        "{arr} const unsigned char *s = z; if (v) s = data; memcpy(k, s, {n});"), [], "c"),
    "not zero/through a variable others may set": (NOINIT + "void set(const unsigned char **);\n", _each(
        "{arr} const unsigned char *s = z; set(&s); use(k); memcpy(k, s, {n});"), [], "c"),
    "not zero/through a variable an asm may set": (NOINIT, _each(
        '{arr} const unsigned char *s = z; __asm__("" : "+r"(s)); memcpy(k, s, {n});'), [], "c"),
    # Padding at the end of a class: C++ makes such a value in a temporary.
    "in place/not zero, with padding": ("struct Q { long a = 1; bool b = true; };\n", _each(
        "{arr} Q q; use(&q); q = Q{{}};"), ["-std=c++17"], "c++", {"fortify": False}),
    "a constant/handed to a function": ("", _assigned(
        "struct S_{n} y_{n}(void); void g_{n}(struct S_{n}); static const struct S_{n} x_{n}; "
        "void f_{n}(int v) {{ struct S_{n} k; use(&k); g_{n}(v ? z_{n} : x_{n}); }}"), [], "c", {"fortify": False}),
    "a constant/one number of it": ("", _assigned(
        "struct O_{n} {{ struct S_{n} t; int a; }}; static const struct O_{n} y_{n}, x_{n}; "
        "void f_{n}(int v) {{ struct S_{n} k; use(&k); extern int g; g = (v ? y_{n} : x_{n}).a; }}"), [], "c",
        {"fortify": False}),
}
NOT_COUNTED = {
    "not counted/pointer from another pointer": (NOINIT, _each(
        "{arr} const unsigned char *t = z, *s = t; memcpy(k, s, {n});"), [], "c"),
    "not counted/pointer in a field": (NOINIT, _each(
        "{arr} struct {{ const unsigned char *p; }} h; h.p = z; memcpy(k, h.p, {n});"), [], "c"),
    "not counted/pointer of a condition in a condition": (NOINIT, _each(
        "{arr} const unsigned char *s = v ? z : v > 5 ? z + 1 : z + 2; memcpy(k, s, {n});"), [], "c"),
    "not counted/through a dereferenced pointer": ("", _assigned(
        "void f_{n}(void) {{ struct S_{n} k; use(&k); const struct S_{n} *s = &z_{n}; k = *s; }}"), [], "cxx"),
    "not counted/a reference": ("", _assigned(
        "void f_{n}() {{ S_{n} k; use(&k); const S_{n} &r = z_{n}; k = r; }}"), [], "c++"),
    "not counted/a parameter": ("", _assigned(
        "static void w_{n}(struct S_{n} *d, const struct S_{n} *s) {{ *d = *s; }}\n"
        "void f_{n}(void) {{ struct S_{n} k; use(&k); w_{n}(&k, &z_{n}); }}"), [], "c"),
    "not counted/a template's parameter": ("", _assigned(
        'extern "C++" {{ template <class U> static void w_{n}(U &k, const U &s) {{ k = s; }} }}\n'
        "void f_{n}() {{ S_{n} k; use(&k); w_{n}(k, z_{n}); }}"), [], "c++"),
    "not counted/an accessor": (NOINIT + "static const unsigned char *zeros(void) { return z; }\n", _each(
        "{arr} memcpy(k, zeros(), {n});"), [], "c"),
    "not counted/value of a function": ("", _assigned(
        "static struct S_{n} w_{n}(void) {{ struct S_{n} z = {{{{0}}}}; return z; }}\n"
        "void f_{n}(void) {{ struct S_{n} k; use(&k); k = w_{n}(); }}"), [], "cxx"),
    "not counted/a zero local that is also compared": ("", _assigned(
        "extern int same; void f_{n}(void) {{ struct S_{n} j = {{{{0}}}}, k; use(&k); "
        "same = memcmp(&j, &k, {n}); k = j; }}"), [], "cxx"),
    "not counted/memcpy from a compound literal": ("", _assigned(
        "void f_{n}(void) {{ struct S_{n} k; use(&k); memcpy(&k, &(struct S_{n}){{{{0}}}}, {n}); }}"), [], "c"),
    "not counted/a string beside a number": ("", _each(
        "struct S {{ char b[{n}]; int uid; }} k; use(&k); k = (struct S){{\"\", -1}};"), [], "c"),
    "not counted/both arms zero in part": ("", _assigned(
        "struct P_{n} {{ S_{n} b; int a[9]; }}; "
        "void f_{n}(int v) {{ P_{n} k; use(&k); k = v ? P_{n}{{{{}}, {{1}}}} : P_{n}{{{{}}, {{2}}}}; }}"), [], "c++",
        {"before13": 2}),
    "not counted/a zero beside other numbers, with padding": (
        "struct Q { long b = 0, a = 1; bool f = true; };\n", _each("{arr} Q q; use(&q); q = Q{{}};"), ["-std=c++17"], "c++"),
    "not counted/to an object a condition chooses": ("", _assigned(
        "void f_{n}(int v) {{ S_{n} j, k; use(&j); use(&k); (v ? k : j) = S_{n}{{}}; }}"), [], "c++"),
    "not counted/a constructor": ("", _assigned(
        "struct K_{n} : S_{n} {{ K_{n}() : S_{n}() {{}} }}; void f_{n}() {{ K_{n} k; use(&k); k = K_{n}(); }}"), [], "c++"),
    "not counted/a virtual destructor": ("", _assigned(
        "struct K_{n} {{ S_{n} b{{}}; virtual ~K_{n}() {{}} }}; void f_{n}() {{ K_{n} k; use(&k.b); k = K_{n}(); }}"), [],
        "c++"),
    "not counted/a private member in C++11": ("", _assigned(
        "class K_{n} {{ S_{n} b{{}}; public: void *p() {{ return &b; }} }}; "
        "void f_{n}() {{ K_{n} k; use(k.p()); k = K_{n}(); }}"), ["-std=c++11"], "c++"),
    "not counted/a member with its own operator=": ("", _assigned(
        "struct N {{ int v = 0; N &operator=(const N &o) {{ v = o.v; return *this; }} }};\n".replace("N", "N_{n}") +
        "struct K_{n} {{ S_{n} b; N_{n} n; }}; void f_{n}() {{ K_{n} k; use(&k); k = K_{n}{{}}; }}"), [], "c++"),
    "not counted/std::exchange": ('extern "C++" {\n#include <utility>\n}\n', _assigned(
        "void f_{n}() {{ S_{n} k; use(&k); std::exchange(k, {{}}); }}"), [], "c++"),
    "not counted/made again in place": ('extern "C++" {\n#include <new>\n}\n', _assigned(
        "void f_{n}() {{ S_{n} k; use(&k); new (&k) S_{n}{{}}; }}"), [], "c++"),
    "not counted/std::optional": ('extern "C++" {\n#include <optional>\n}\n', _assigned(
        "void f_{n}() {{ std::optional<S_{n}> o; o.emplace(); use(&*o); o.emplace(); }}"), ["-std=c++17"], "c++"),
    "not counted/std::variant": ('extern "C++" {\n#include <variant>\n}\n', _assigned(
        "void f_{n}() {{ std::variant<S_{n}, int> k; use(&k); k = S_{n}{{}}; }}"), ["-std=c++17"], "c++"),
    "not counted/a loop over its range": ("", _each("{arr} for (auto &b : k) b = 0;"), [], "c++"),
    "not counted/std::fill_n with an int": ('extern "C++" {\n#include <algorithm>\n}\n', _each(
        "{arr} std::fill_n(k, {n}, 0);"), [], "c++"),
    "not counted/std::ranges::fill": ('extern "C++" {\n#include <algorithm>\n#include <span>\n}\n', _each(
        "{arr} std::ranges::fill(std::span(k), (unsigned char)0);"), ["-std=c++20"], "c++"),
}
ALL = {**SHAPES, **ONLY_COUNTED, **NOT_WIPES, **NOT_COUNTED}


def unusual(shape, key, default=None):
    return (ALL[shape][4] if len(ALL[shape]) > 4 else {}).get(key, default)


# ---------------------------------------------------------------- the reading --
#
# Values: an int, an address (base, offset-or-None), or None for anything else.
# `ro` is the base of read-only data and .bss reached through %rip: the only
# such data in a unit of SHAPES is the zero constant, so a load from it is a load
# of zero. In a unit of NOT_WIPES it is not, and there a reading is only compared
# with another one.

_REGS = {}
for _i, _r in enumerate(("ax", "bx", "cx", "dx", "si", "di", "bp", "sp")):
    _low = _r[0] + "l" if _i < 4 else _r + "l"
    for _n, _w in (("r" + _r, 8), ("e" + _r, 4), (_r, 2), (_low, 1)):
        _REGS[_n] = ("r" + _r, _w)
for _i in range(8, 16):
    for _s, _w in (("", 8), ("d", 4), ("w", 2), ("b", 1)):
        _REGS[f"r{_i}{_s}"] = (f"r{_i}", _w)
for _i in range(16):
    _REGS[f"xmm{_i}"] = (f"xmm{_i}", 16)

_CALLER_SAVED = ("rax", "rcx", "rdx", "rsi", "rdi", "r8", "r9", "r10", "r11") + tuple(f"xmm{i}" for i in range(16))
_MEM = re.compile(r"^(-?0x[0-9a-f]+)?\((%\w+)?(?:,(%\w+),(\d+))?\)$")
_ZERO_SECTION = re.compile(r"R_X86_64_(?:PC32|PLT32)\s+(?:\.rodata\S*|\.bss|\.lbss|\.L\w+|z|ctl|z\.\d+|_ZN\w+1cE)(?:[-+]0x[0-9a-f]+)?$")
_VEC_MOVES = {"movaps": 16, "movups": 16, "movapd": 16, "movupd": 16, "movdqa": 16, "movdqu": 16,
              "movlps": 8, "movhps": 8, "movlpd": 8, "movhpd": 8}
_COPIES = {"memcpy": 0, "memmove": 0, "mempcpy": 0, "__memcpy_chk": 0, "__memmove_chk": 0, "__mempcpy_chk": 0,
           "bcopy": 1}


def functions(text):
    """{name: [(instruction, relocation or None)]} of `objdump -dr --no-show-raw-insn`."""
    out, body = {}, None
    for line in text.split("\n"):
        m = re.match(r"^[0-9a-f]+ <([^>]+)>:$", line)
        if m:
            body = out.setdefault(m.group(1), [])
            continue
        if body is None or "\t" not in line:
            continue
        if re.match(r"^\s*[0-9a-f]+: R_", line.replace("\t", "")):
            if body:
                body[-1] = (body[-1][0], re.sub(r"^\s*[0-9a-f]+:\s*", "", line).strip())
            continue
        body.append((re.sub(r"\s+#.*$", "", line.split("\t", 1)[1].strip()), None))
    return out


def _operands(s):
    out, depth, cur = [], 0, ""
    for ch in s:
        if ch == "," and depth == 0:
            out.append(cur)
            cur = ""
            continue
        depth += (ch == "(") - (ch == ")")
        cur += ch
    return out + ([cur] if cur else [])


class _Machine:
    def __init__(self):
        self.reg = {"rsp": ("sp", 0), "rdi": ("arg", 0)}
        self.zero = set()   # (base, offset) of every byte known to hold zero
        self.slot = {}      # (base, offset) -> value, for the 8-byte spills of -O0

    def get(self, name):
        full, width = _REGS.get(name.lstrip("%"), (None, 8))
        v = self.reg.get(full)
        if isinstance(v, tuple) and v[0] == "low":
            return 0 if width <= v[1] else None
        return v if width >= 4 or not isinstance(v, int) else v & ((1 << (8 * width)) - 1)

    def put(self, name, v):
        full, width = _REGS.get(name.lstrip("%"), (None, 8))
        if full is None:
            return
        # A write of less than 4 bytes leaves the rest of the register alone:
        # ("low", w) is a register of which only the low w bytes are known zero.
        if width < 4:
            v = self.reg.get(full) if v is not None and self.get(name) == v else \
                ("low", width) if v == 0 else None
        self.reg[full] = v

    def address(self, op, reloc):
        """The address a memory operand names, or None."""
        m = _MEM.match(op)
        if not m:
            return None
        if m.group(2) == "%rip":
            return ("ro", None) if reloc and _ZERO_SECTION.search(reloc) else None
        base = self.get(m.group(2)) if m.group(2) else 0
        if m.group(3):
            # An index makes the offset unknown; which object it is stays known.
            return (base[0], None) if isinstance(base, tuple) else \
                (("ro", None) if self.get(m.group(3)) == ("ro", None) else None)
        if isinstance(base, tuple):
            return (base[0], None if base[1] is None else base[1] + int(m.group(1) or "0", 16))
        return None

    def load(self, at, width):
        if at is None:
            return None
        if at[0] == "ro":
            return 0
        if at[1] is None:
            return None
        known = next((i for i in range(width) if (at[0], at[1] + i) not in self.zero), width)
        if known == width:
            return 0
        if width == 8 and at in self.slot:
            return self.slot[at]
        return ("low", min(known, 2)) if known and width > 2 else None   # as put() leaves it

    def store(self, at, width, v):
        if at is None or at[1] is None or at[0] == "ro" or width is None:
            return
        for i in range(-7, width):
            self.slot.pop((at[0], at[1] + i), None)
        for i in range(width):
            zero = isinstance(v, int) and not v >> 8 * i & 0xff
            (self.zero.add if zero else self.zero.discard)((at[0], at[1] + i))
        if width == 8:
            self.slot[at] = v

    def fill(self, dest, length, v):
        if isinstance(dest, tuple) and dest[1] is not None and isinstance(length, int) and length < 4096:
            for i in range(length):
                self.store((dest[0], dest[1] + i), 1, v)


def _run(body, consumer):
    """(machine at the return, the buffer's address) or a string saying why
    the function could not be read."""
    m, buf = _Machine(), None
    last = max((i for i, (ins, r) in enumerate(body) if _callee(ins, r) == consumer), default=None)
    if last is None:
        return f"no call of {consumer}"
    for i, (ins, reloc) in enumerate(body):
        ins = re.sub(r"^(?:bnd|notrack|data16)\s+", "", ins)
        parts = ins.split(None, 1)
        op = parts[0]
        ops = _operands(parts[1]) if len(parts) > 1 else []
        callee = _callee(ins, reloc)
        # A jump to another function is a call and then the return.
        tail = op == "jmp" and callee is not None and callee != "__stack_chk_fail"
        if op == "ret":
            return (m, buf) if buf else "the return comes before the call"
        if op == "call" or tail:
            if callee == "__stack_chk_fail":
                continue
            args = [m.get(r) for r in ("rdi", "rsi", "rdx")]
            if i == last:
                buf = args[0]
                if not isinstance(buf, tuple) or buf[1] is None:
                    return "the buffer's address was not followed"
                m.zero = {z for z in m.zero if z[0] != buf[0]}   # the consumer may write all of it
            elif callee in _COPIES:
                d = _COPIES[callee]
                m.fill(args[d], args[2], 0 if args[1 - d] in (("ro", None),) else None)
            elif callee in ("memset", "__memset_chk"):
                m.fill(args[0], args[2], args[1])
            for r in _CALLER_SAVED:
                m.reg[r] = None
            if callee == "malloc":
                m.reg["rax"] = ("heap", 0)
            if tail:
                return (m, buf) if buf else "the return comes before the call"
            continue
        if op == "push":
            at = m.reg["rsp"] = (m.reg["rsp"][0], m.reg["rsp"][1] - 8)
            m.store(at, 8, m.get(ops[0]) if ops[0].startswith("%") else None)
            continue
        if op == "pop":
            m.put(ops[0], m.load(m.reg["rsp"], 8))
            m.reg["rsp"] = (m.reg["rsp"][0], m.reg["rsp"][1] + 8)
            continue
        if op == "leave":
            sp = m.reg["rbp"]
            m.reg["rbp"] = m.load(sp, 8)
            m.reg["rsp"] = (sp[0], sp[1] + 8)
            continue
        s = re.match(r"^(rep )?(stos|movs)([bwlq])?\b", ins)
        if s and ("(%rdi)" in ins or "(%rsi)" in ins or not ops):
            unit = {"b": 1, "w": 2, "l": 4, "q": 8}.get(s.group(3) or "l")
            count = m.get("rcx") if s.group(1) else 1
            value = m.get({1: "al", 2: "ax", 4: "eax", 8: "rax"}[unit]) if s.group(2) == "stos" else \
                m.load(m.get("rsi"), 1)
            n = count * unit if isinstance(count, int) else None
            for r in ("rdi",) + (("rsi",) if s.group(2) == "movs" else ()):
                a = m.get(r)
                if r == "rdi":
                    m.fill(a, n, 0 if value == 0 else None)
                if isinstance(a, tuple) and a[0] != "ro":
                    m.reg[r] = (a[0], None if a[1] is None or n is None else a[1] + n)
            if s.group(1):
                m.reg["rcx"] = 0
            continue
        if len(ops) != 2:
            for o in ops:
                if o.startswith("%") and op not in ("cmp", "test"):
                    m.put(o, None)
            continue
        src, dst = ops
        if op in ("cmp", "test", "cmpb", "cmpl", "cmpq", "testb"):
            continue
        if op == "lea":
            m.put(dst, m.address(src, reloc))
            continue
        if op in ("xor", "pxor", "xorps", "xorpd") and src == dst:
            m.put(dst, 0)
            continue
        if op in ("add", "sub") and dst.startswith("%") and src.startswith("$"):
            v, k = m.get(dst), int(src[1:], 16) * (1 if op == "add" else -1)
            m.put(dst, v + k if isinstance(v, int) else
                  (v[0], v[1] + k) if isinstance(v, tuple) and v[1] is not None else None)
            continue
        if op == "add" and dst.startswith("%") and ("ro", None) in (m.get(src) if src.startswith("%") else None, m.get(dst)):
            m.put(dst, ("ro", None))
            continue
        if op.startswith("cmov"):   # one of the two values, so known only when they are the same
            v = m.get(src) if src.startswith("%") else \
                m.load(m.address(src, reloc), _REGS.get(dst.lstrip("%"), (None, 8))[1])
            if v is None or v != m.get(dst):
                m.put(dst, None)
            continue
        if op.startswith("mov"):
            if src.startswith("$"):
                v = int(src[1:], 16)
            elif src.startswith("%"):
                v = m.get(src)
            else:
                width = _VEC_MOVES.get(op) or (8 if op in ("movq", "movabs") and dst.startswith("%xmm") else
                                               4 if op == "movd" else
                                               {"movzbl": 1, "movzwl": 2, "movzbw": 1}.get(op) or
                                               _REGS.get(dst.lstrip("%"), (None, 8))[1])
                v = m.load(m.address(src, reloc), width)
            if dst.startswith("%"):
                m.put(dst, v)
            else:
                width = _VEC_MOVES.get(op) or {"movb": 1, "movw": 2, "movl": 4, "movq": 8, "movd": 4}.get(op) or \
                    (_REGS.get(src.lstrip("%"), (None, None))[1] if src.startswith("%") else None)
                m.store(m.address(dst, reloc), width, v)
            continue
        # Anything else: the destination is no longer known.
        if dst.startswith("%"):
            m.put(dst, None)
        else:
            m.store(m.address(dst, reloc), 8, None)
    return "no return"


def _callee(ins, reloc):
    if not re.match(r"^(?:bnd |notrack )?(?:call|jmp)\b", ins):
        return None
    if reloc:
        m = re.match(r"R_X86_64_(?:PLT32|PC32)\s+([A-Za-z_]\w*)(?:[-+]0x[0-9a-f]+)?$", reloc)
        return m.group(1) if m else None
    m = re.search(r"<([A-Za-z_]\w*)>$", ins)
    return m.group(1) if m else None


def reading(body, nbytes, consumer="use"):
    """KEPT, GONE, PARTIAL or `NOT_READ: why`: how much of the `nbytes` buffer
    handed to the last call of `consumer` holds zero at the function's return."""
    if body is None:
        return "NOT_READ: not in the object"
    got = _run(body, consumer)
    if isinstance(got, str):
        return "NOT_READ: " + got
    m, buf = got
    n = sum((buf[0], buf[1] + i) in m.zero for i in range(nbytes))
    return "KEPT" if n == nbytes else "GONE" if n == 0 else "PARTIAL"


# ----------------------------------------------------------------- the matrix --

class Unusable(Exception):
    pass


def units(opts=OPTS):
    """Every (shape, language, level, fortify setting) the matrix has."""
    return [(shape, lang, opt, fort) for shape, spec in ALL.items()
            for lang in {"c": ("c",), "c++": ("cxx",), "cxx": ("c", "cxx")}[spec[3]]
            for opt in opts if opt == "O2" or shape not in NOT_COUNTED
            for fort in FORTIFY
            if not (fort[0] == "on" and (opt == "O0" or not unusual(shape, "fortify", True)))]


def run(cmd, env=None):
    e = {k: v for k, v in os.environ.items() if not k.startswith("WPIN_")}
    e.update(env or {})
    p = subprocess.run(cmd, capture_output=True, encoding="utf-8", errors="replace", env=e)
    if p.returncode != 0:
        raise Unusable(f"{os.path.basename(cmd[0])} exited {p.returncode}: {p.stderr[-300:]}")
    return p.stdout


def unit(job):
    """The rows of one (shape, language, level, fortify) unit."""
    shape, lang, opt, (fname, fflags), args = job
    decls, body, extra = ALL[shape][:3]
    base = os.path.join(args.out, re.sub(r"\W+", "-", f"{shape}-{lang}-{opt}-{fname}"))
    src = base + (".c" if lang == "c" else ".cpp")
    text = HEAD + CTL + decls + body() + TAIL
    if unusual(shape, "header"):
        with open(base + ".h", "w", encoding="utf-8", newline="\n") as f:
            f.write(text)
        text = f'#include "{os.path.basename(base)}.h"\n'
    with open(src, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
    std = ["-std=" + args.std] if lang == "c" and args.std else []
    # -g, because the line table is part of what the switches off must not
    # change; the option after it keeps the plugin's path out of the object. The
    # driver picks cc1plus from .cpp.
    cc = [args.cc, "-" + opt, "-w", "-g", "-gno-record-gcc-switches"] + std + fflags + extra
    if unusual(shape, "header"):
        run(cc + ["-x", "c-header" if lang == "c" else "c++-header", base + ".h", "-o", base + ".h.gch"])
        with open(base + ".h", "w", encoding="utf-8", newline="\n") as f:
            f.write("#error the precompiled header was not used\n")
    objs, recs = {}, {}
    switches = {"WPIN_ZERO_COPY": "1"}
    if shape in NOT_COUNTED:
        switches.update(WPIN_BARRIER_CALLS="1", WPIN_BUFFER_BARRIER="1")
    for mode, env in (("stock", None), ("off", {}), ("on", switches)):
        o = f"{base}-{mode}.o"
        if env is None:
            run(cc + ["-c", src, "-o", o])
        else:
            rec = o + ".json"
            run(cc + [f"-fplugin={args.plugin}", "-c", src, "-o", o], dict(env, WPIN_SCOPE="module", WPIN_OUT=rec))
            with open(rec, encoding="utf-8") as f:
                recs[mode] = json.load(f)
        with open(o, "rb") as f:
            data = f.read()
        objs[mode] = (data, functions(run(["objdump", "-dr", "--no-show-raw-insn", o])))

    def copies(rec):
        in_place = rec["zeroCopy"].get("zeroAssign", {})
        return (rec["unhandled"]["zeroGlobalCopy"] + rec["unhandled"]["zeroGlobalCopyCall"]
                + in_place.get("leftAlone", 0) + in_place.get("mayInitialise", 0))

    def alone(fn, env):
        rec = base + f"-{fn}.json"
        run(cc + [f"-fplugin={args.plugin}", "-c", src, "-o", base + f"-{fn}.o"],
            dict(env, WPIN_TARGET_FNS=fn, WPIN_OUT=rec))
        with open(rec, encoding="utf-8") as f:
            return copies(json.load(f))

    for mode in objs:
        for fn, want in (("c_kept", "KEPT"), ("c_none", "GONE")):
            got = reading(objs[mode][1].get(fn), 8)
            if got != want:
                raise Unusable(f"{shape} {lang} {opt} {fname} {mode}: control {fn} reads {got}, not {want}")
    sites = {}
    for s in recs["on"]["zeroCopy"]["sites"]:
        sites.setdefault(s["function"], []).append(s)
    # The copies of each function, or none, and one in the c_kept control. Any
    # other number is taken apart by compiling for one function at a time.
    each = 0 if shape in NOT_WIPES or shape in NOT_COUNTED else unusual(shape, "copies", 1)
    if int(run([args.cc, "-dumpversion"]).split(".")[0]) < 13:
        each = unusual(shape, "before13", each)
    as_expected = copies(recs["off"]) == each * len(SIZES) + 1
    # A site the plugin could not put a barrier after is in one count only.
    placed = recs["on"]["zeroCopy"]["repairedCount"] == recs["on"]["zeroCopy"]["wouldRepairCount"]
    rows = []
    for n in SIZES:
        fn = unusual(shape, "fn", "f_{n}").format(n=n, len=len(f"x_{n}"))
        fn = next((f for f in objs["stock"][1] if re.fullmatch(fn, f)), fn)
        read = f"f_{n}" if unusual(shape, "inlined") else fn
        # A complete destructor is the base one's alias, and objdump prints either name.
        stock, on = (reading(objs[k][1].get(read) or objs[k][1].get(read.replace("D2Ev", "D1Ev")), n)
                     if unusual(shape, "read", True) else "UNREAD" for k in ("stock", "on"))
        for r in (stock, on):
            if r.startswith("NOT_READ"):
                raise Unusable(f"{shape} {lang} {opt} {fname} {fn}: {r}")
        counted = each if as_expected else alone(fn, {})
        mine = sites.get(fn, [])
        if shape in NOT_WIPES:
            state = "clean" if not mine and not counted and on == stock else "FALSE"
        elif shape in NOT_COUNTED and not each:
            state = "unseen" if not mine and not counted and on == stock == "GONE" else "FALSE"
        elif mine:
            state = "repaired" if len(mine) == each and placed and on in ("KEPT", "UNREAD") else "LOST"
        else:
            state = "counted" if counted and alone(fn, {"WPIN_ZERO_COPY": "1"}) else "SILENT"
        if not counted and state == "repaired":
            state = "SILENT"   # with the switch off nothing says it is there
        forms = ",".join(f"{s['form']}:{s['callee'] or '-'}:{s['lengthBytes']}" for s in mine) or "-"
        rows.append((shape, lang, opt, fname, str(n), stock, on, state, forms, str(counted),
                     "same" if objs["off"][0] == objs["stock"][0] else "DIFFERS"))
    # What the two records count must be what these functions and the control
    # count: anything else is a copy that is not there, and stops a strict build.
    with_switch = sum(int(r[9]) for r in rows if r[7] == "counted")
    if copies(recs["off"]) != sum(int(r[9]) for r in rows) + 1 or copies(recs["on"]) != with_switch:
        rows = [r[:7] + ("FALSE",) + r[8:] for r in rows]
    return rows


class Parser(argparse.ArgumentParser):
    def error(self, message):
        """Usage is 3 here: argparse's own 2 is this tool's "a cell is wrong"."""
        self.print_usage(sys.stderr)
        print(f"zero_copy_matrix.py: {message}", file=sys.stderr)
        sys.exit(3)


def main():
    ap = Parser()
    ap.add_argument("--plugin", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--cc", default="gcc-13")
    ap.add_argument("--std", default="")
    ap.add_argument("--opts", default=" ".join(OPTS))
    ap.add_argument("--jobs", type=int, default=2)
    ap.add_argument("--only", default="", help="only the shapes whose name contains this")
    args = ap.parse_args()
    args.plugin, args.out = os.path.abspath(args.plugin), os.path.abspath(args.out)
    repo = os.path.realpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", ".."))
    if (os.path.realpath(args.out) + os.sep).startswith(repo + os.sep):
        print("zero_copy_matrix.py: --out is inside the repository", file=sys.stderr)
        sys.exit(3)
    if not os.path.isfile(args.plugin):
        print("zero_copy_matrix.py: no plugin at --plugin", file=sys.stderr)
        sys.exit(3)
    os.makedirs(args.out, exist_ok=True)
    jobs = [(shape, lang, opt, fort, args) for shape, lang, opt, fort in units(args.opts.split()) if args.only in shape]
    rows, broken = [], []
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.jobs) as pool:
        for fut in [pool.submit(unit, j) for j in jobs]:
            try:
                rows += fut.result()
            except (Unusable, OSError, ValueError, KeyError) as e:
                broken.append(f"{e.__class__.__name__}: {e}")
    with open(os.path.join(args.out, "cells.tsv"), "w", encoding="utf-8", newline="\n") as f:
        f.write("\t".join(COLUMNS) + "\n")
        f.writelines("\t".join(r) + "\n" for r in rows)
    states = ("repaired", "counted", "clean", "unseen", "LOST", "SILENT", "FALSE")
    print(f"{'shape':30} {'lang':4} {'fortify':7} {'cells':>5} {'stock gone':>10} " +
          " ".join(f"{s:>8}" for s in states) + "  bytes not repaired")
    for key in dict.fromkeys(r[:2] + (r[3],) for r in rows):
        mine = [r for r in rows if r[:2] + (r[3],) == key]
        left = sorted({int(r[4]) for r in mine if r[7] not in ("repaired", "clean", "unseen")})
        print(f"{key[0]:30} {key[1]:4} {key[2]:7} {len(mine):5} {sum(r[5] == 'GONE' for r in mine):10} " +
              " ".join(f"{sum(r[7] == s for r in mine):8}" for s in states) + "  " +
              (",".join(map(str, left)) or "-"))
    differs = {r[:4] for r in rows if r[10] != "same"}
    bad = sum(r[7] in ("LOST", "SILENT", "FALSE") for r in rows)
    print(f"\n{len(rows)} cells in {len(jobs) - len(broken)} units: " +
          ", ".join(f"{s} {sum(r[7] == s for r in rows)}" for s in states) +
          f"; switch-off objects that differ from stock: {len(differs)}")
    if broken or not rows:
        print("\nNOT CONCLUDED:\n  " + "\n  ".join(broken or ["no cell matched"]))
        sys.exit(3)
    if bad or differs:
        sys.exit(2)


if __name__ == "__main__":
    main()
