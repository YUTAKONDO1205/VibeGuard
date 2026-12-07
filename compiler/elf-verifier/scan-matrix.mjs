#!/usr/bin/env node
// scan-matrix — build real C into objects and linked images with real
// compilers, read every artefact with elf.forbidden-bytes and elf.symbol-table,
// and compare each reading with the measured table below.
//
//   node scan-matrix.mjs --out <workdir> [--compilers clang-18,gcc-13] [--readings <file.json>]
//   node scan-matrix.mjs --scan <workdir> [--readings <file.json>]     (read a build made earlier)
//
// ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
//
// properties.json gave two reasons the forbidden-string entries were not
// implemented. One was that nothing reads a relocatable object for the
// question. The other was that the only sequence the byte scan had ever found
// was one the fixture generator planted, so what had been measured was the
// scanner's three branches and not its ability to find a secret in code. This
// file answers the second one the only way it can be answered: the needles
// below reach the artefact the way C code puts them there -- a returned string
// literal, a const byte array indexed at run time, a credential in a struct
// initialiser (by pointer and inline), a wide literal in both widths, a stack
// array initialised from a literal -- and the clean readings are produced by
// the build rather than by deleting a line from the source: by the COMPILER
// removing something (an unused internal const, a dead branch, a branch on a
// compile-time constant), by the LINKER doing so under --gc-sections, or, for
// the test credential and the withdrawn value, by the PREPROCESSOR, because
// both sit under `#if VG_DEV` and the release build is -DVG_DEV=0. That last
// pair is the shape such code takes in a real tree; its clean reading shows
// the reader reports CLEAN on a real build with the control live and the
// needle configured, and says nothing about the optimiser.
//
// It is still a fixture. The needles are known in advance because they are
// in the source; what is measured is where the compiler and linker put them
// and whether the reader finds them there, not whether it would find a secret
// nobody knew to look for. A forbidden-string check is only ever as good as
// its list, and that is a property of the oracle, not of this file.
//
// ── WHAT A ROW IS ───────────────────────────────────────────────────────────
//
// One reading is (artefact, question, needle) -> verdict. The artefact is one
// unit built by one compiler at one optimisation level with one variant, at
// one stage: `object` (the .o) or `linked` (an executable), plus the stage
// variants named in STAGES. Every reading carries the sections a hit was found
// in, so a HITS that came from .debug_str is distinguishable from one in
// .rodata.
//
// ── THE TABLE IS A MEASUREMENT ──────────────────────────────────────────────
//
// `expected()` was written from readings on Ubuntu 24.04 (WSL) with clang
// 18.1.3, gcc 13.3.0 and GNU ld 2.42, not from what the code was expected to
// do; data/scan-matrix.readings.json is that run. A different compiler
// version is not this table: the run refuses to compare a compiler whose
// --version first line differs from MEASURED_ON unless --any-version is given,
// and then it reports, it does not pass.
//
// Exit codes (interfaces.md section 7, via ../driver/lib/exit.mjs):
//   0 every reading matches the table
//   2 a reading disagrees with the table
//   3 nothing was read, a compiler is missing, a row failed to build, or the
//     compiler is not the version the table was measured on
//   4 the invocation is malformed

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as zlib from 'node:zlib';

import { readElf } from './lib/elf.mjs';
import { scanForbiddenBytes } from './lib/byte-scan.mjs';
import { scanDefinedSymbols, scanSymbolReferences } from './lib/symbols.mjs';
import { EXIT_OK, EXIT_FINDINGS, EXIT_INCOMPLETE, EXIT_INTEGRITY } from '../driver/lib/exit.mjs';

export const BUILDROOT_NAME = 'buildroot-vgscan';
export const BUILDROOT_TOKEN = '<BUILDROOT>';

/** The --version first lines the table below was measured with. */
export const MEASURED_ON = {
  'clang-18': 'Ubuntu clang version 18.1.3 (1ubuntu1)',
  'gcc-13': 'gcc-13 (Ubuntu 13.3.0-6ubuntu2~24.04.1) 13.3.0',
};

// ════════════════════════════════════════════════════════════════════════════
// Sources. Written into the work directory, never tracked as .c: they are
// compiled into machine-specific objects next to themselves.
// ════════════════════════════════════════════════════════════════════════════

const VGSEC = `/* vgsec_unit.c -- written by compiler/elf-verifier/scan-matrix.mjs. */
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <wchar.h>
#include <uchar.h>

#ifndef VG_DEV
#define VG_DEV 0
#endif

/* CONTROL: printed by main, so no optimisation level can remove it. */
static const char vg_control_banner[] = "vg-scan-control-banner-0001";

/* Every pointer the program uses is stored here. The POINTER is volatile, so
   no store to it is dead and a string whose only use was inlined still has to
   exist as an object in memory. ("volatile const void *" would make the
   pointee volatile and leave every store but the last one removable: the
   first version of this file did that, and -O2 removed four credentials.) */
const void *volatile vg_sink;

/* (a) a string literal returned to a caller */
const char *vg_service_credential(void) { return "vgcred-literal-Zq8r3Kp1Lm"; }

/* (b) a const byte array, indexed at run time so it cannot be folded */
static const unsigned char vg_key_bytes[24] = {
  0x9c, 0x41, 0x07, 0xe2, 0x5b, 0xd3, 0x18, 0xa6, 0x70, 0x2f, 0xc9, 0x84,
  0x3e, 0xb1, 0x66, 0x0d, 0xf5, 0x92, 0x4a, 0x27, 0xe8, 0x13, 0x7b, 0xcc };
unsigned vg_mix(const unsigned char *in, size_t n) {
  unsigned h = 0;
  for (size_t i = 0; i < n; i++) h = h * 31u + (unsigned) (in[i] ^ vg_key_bytes[i % 24]);
  return h;
}

/* (c) credentials in struct initialisers: by pointer, and inline */
struct vg_account { const char *user; const char *credential; int port; };
static const struct vg_account vg_accounts[] = {
  { "svc-backup", "vgcred-struct-Hw4n9Tq2Xe", 5432 },
};
struct vg_inline { char user[16]; char credential[32]; };
static const struct vg_inline vg_inline_acct = { "svc-inline", "vgcred-inline-Rb7m2Wc5Yt" };

/* (d) wide literals: wchar_t is UTF-32LE on x86-64 Linux, char16_t UTF-16LE */
const wchar_t *vg_wide_credential(void) { return L"vgcred-wide-Jk3p8Vn6Qs"; }
const char16_t *vg_u16_credential(void) { return u"vgcred-utf16-Mw5d2Hc7Lp"; }

/* (e) a stack array initialised from a literal */
int vg_send_local(int (*sink)(const char *, size_t)) {
  char pw[] = "vgcred-stack-Fx2k9Lr4Nw";
  return sink(pw, sizeof pw - 1);
}

/* (f) removable by the compiler: an unused internal const */
static const char vg_unused_credential[] = "vgcred-unused-Pd5s1Gh8Mz";

/* (g) an external const nothing references: another unit could name it, so
   the compiler keeps it; only the linker under --gc-sections can drop it */
const char vg_orphan_credential[] = "vgcred-orphan-Tc6v3Bj9Ka";

/* a credential only a self-test build carries */
#if VG_DEV
static const char vg_selftest_login[] = "vgcred-selftest-Ny4b8Kd2Vw";
int vg_selftest(void) { vg_sink = vg_selftest_login; return (int) sizeof vg_selftest_login; }
#else
int vg_selftest(void) { return 0; }
#endif

/* an internal endpoint chosen by a compile-time constant */
const char *vg_endpoint(void) {
  return VG_DEV ? "https://build-cache.corp.internal:8443/v2/upload"
                : "https://updates.example.org/v2/upload";
}

/* a rotated credential: the withdrawn value is still a fallback in a dev build */
static const char vg_current_credential[] = "vgcred-current-Lm3n7Qp1Rs";
#if VG_DEV
static const char vg_withdrawn_credential[] = "vgcred-withdrawn-Gh5j9Kl2Zx";
#endif
const char *vg_credential_for(int legacy) {
#if VG_DEV
  if (legacy) return vg_withdrawn_credential;
#endif
  (void) legacy;
  return vg_current_credential;
}

static int vg_write(const char *p, size_t n) { return (int) fwrite(p, 1, n, stdout); }

int main(int argc, char **argv) {
  if (0) puts("vgcred-deadbranch-Qe4r7Ty1Ui");
  puts(vg_control_banner);
  vg_sink = vg_service_credential();
  vg_sink = vg_accounts[0].credential;
  vg_sink = &vg_inline_acct;
  vg_sink = vg_wide_credential();
  vg_sink = vg_u16_credential();
  vg_sink = vg_endpoint();
  vg_sink = vg_credential_for(argc > 5);
  return (int) vg_mix((const unsigned char *) argv[0], strlen(argv[0]))
       + vg_send_local(vg_write) + vg_selftest();
}
`;

const VGPATH = `/* vgpath_unit.c -- written by compiler/elf-verifier/scan-matrix.mjs. */
#include <assert.h>
#include <stdio.h>

/* CONTROL (alloc): a path the program is meant to carry. */
static const char vg_config_path[] = "/etc/vg-lab-control/settings.conf";

int vg_check(int x) { assert(x >= 0); return x * 2; }
const char *vg_where(void) { return __FILE__; }

int main(int argc, char **argv) {
  (void) argv;
  printf("%s %s %d\\n", vg_config_path, vg_where(), vg_check(argc));
  return 0;
}
`;

const VGDBG = `/* vgdbg_unit.c -- written by compiler/elf-verifier/scan-matrix.mjs. */
#include <stdio.h>

/* static and called once: inlined into main and gone at -O2 */
static void vg_debug_dump_state(int x) { printf("state=%d\\n", x); }
/* static, never called, kept by the attribute */
__attribute__((used)) static void vg_debug_shell(void) { puts("debug shell"); }
/* external, never called: another unit could call it */
void vg_debug_endpoint(void) { puts("debug endpoint"); }
/* CONTROL: external and called */
void vg_control_endpoint(void) { puts("control endpoint"); }

int main(int argc, char **argv) {
  (void) argv;
  vg_debug_dump_state(argc);
  vg_control_endpoint();
  return 0;
}
`;

const VGCALL = `/* vgcall_unit.c -- written by compiler/elf-verifier/scan-matrix.mjs. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* never written, so a constant 0 once the optimiser looks */
static int vg_debug_mode = 0;

/* SUBJECT: the forbidden call is behind a branch that folds away at -O2 */
int vg_subject_maybe(const char *cmd) {
  if (vg_debug_mode) return system(cmd);
  return 0;
}

/* CONTROL (inverted): the forbidden call is certainly still here */
int vg_control_caller(const char *cmd) { return system(cmd); }

/* SUBJECT: a call whose NAME the toolchain may change (FORTIFY) */
char vg_buf[64];
char *vg_copy(const char *s) { return strcpy(vg_buf, s); }

int main(int argc, char **argv) {
  (void) argc;
  vg_copy(argv[0]);
  return vg_subject_maybe(argv[0]) + vg_control_caller(getenv("VG_CMD"));
}
`;

const VGCALL_SUBJECT = `/* vgcall_subject.c -- written by compiler/elf-verifier/scan-matrix.mjs. */
#include <stdio.h>
#include <stdlib.h>

static int vg_debug_mode = 0;

/* SUBJECT: the only call to the forbidden symbol in this image */
int vg_subject_maybe(const char *cmd) {
  if (vg_debug_mode) return system(cmd);
  return 0;
}

int main(int argc, char **argv) {
  (void) argc;
  /* CONTROL: an import reached the same way, certainly present */
  const char *cmd = getenv("VG_CMD");
  return vg_subject_maybe(cmd ? cmd : argv[0]);
}
`;

const VGSTACK = `/* vgstack_unit.c -- written by compiler/elf-verifier/scan-matrix.mjs.
   One stack array per length, so the encodings a compiler picks for a local
   initialiser (whole in .rodata, 16-byte SSE constants, 8-byte movabs
   immediates, overlapping stores) are each met at least once. */
#include <stddef.h>
#include <stdio.h>
typedef int (*vg_sink_fn)(const char *, size_t);
int vg_s07(vg_sink_fn k) { char p[] = "Ab3dE6g"; return k(p, sizeof p); }
int vg_s12(vg_sink_fn k) { char p[] = "Hj9kLm2nPq4r"; return k(p, sizeof p); }
int vg_s15(vg_sink_fn k) { char p[] = "St5uVw7xYz1aBc3"; return k(p, sizeof p); }
int vg_s23(vg_sink_fn k) { char p[] = "Ke7rTy2uIo9pAs4dFg6hJk1"; return k(p, sizeof p); }
int vg_s31(vg_sink_fn k) { char p[] = "Qw8eRt6yUi4oPa2sDf0gHj8kLz6xCv4"; return k(p, sizeof p); }
int vg_s40(vg_sink_fn k) { char p[] = "Mn1bVc3xZa5sDf7gHj9kLp2oIu4yTr6eWq8aSd0f"; return k(p, sizeof p); }
int vg_s64(vg_sink_fn k) { char p[] = "Gh2jKl4zXc6vBn8mQw1eRt3yUi5oPa7sDf9gHj0kLz2xCv4bNm6qWe8rTy0uIo2p"; return k(p, sizeof p); }
static int vg_put(const char *p, size_t n) { return (int) fwrite(p, 1, n, stdout); }
int main(void) {
  puts("vg-scan-control-banner-0001");
  return vg_s07(vg_put) + vg_s12(vg_put) + vg_s15(vg_put) + vg_s23(vg_put)
       + vg_s31(vg_put) + vg_s40(vg_put) + vg_s64(vg_put);
}
`;

export const STACK_NEEDLES = {
  'len-07': 'Ab3dE6g',
  'len-12': 'Hj9kLm2nPq4r',
  'len-15': 'St5uVw7xYz1aBc3',
  'len-23': 'Ke7rTy2uIo9pAs4dFg6hJk1',
  'len-31': 'Qw8eRt6yUi4oPa2sDf0gHj8kLz6xCv4',
  'len-40': 'Mn1bVc3xZa5sDf7gHj9kLp2oIu4yTr6eWq8aSd0f',
  'len-64': 'Gh2jKl4zXc6vBn8mQw1eRt3yUi5oPa7sDf9gHj0kLz2xCv4bNm6qWe8rTy0uIo2p',
};

export const SOURCES = {
  'vgsec_unit.c': VGSEC,
  'vgpath_unit.c': VGPATH,
  'vgdbg_unit.c': VGDBG,
  'vgcall_unit.c': VGCALL,
  'vgcall_subject.c': VGCALL_SUBJECT,
  'vgstack_unit.c': VGSTACK,
};

// ════════════════════════════════════════════════════════════════════════════
// Needles and controls
// ════════════════════════════════════════════════════════════════════════════

export const SECRET_CONTROL = 'vg-scan-control-banner-0001';

/** shape -> [needle, the catalogue entry it stands for] */
export const SECRET_NEEDLES = {
  literal: ['vgcred-literal-Zq8r3Kp1Lm', 'unobservable.secret-literal'],
  'byte-array': ['hex:9c4107e25bd318a6702fc9843eb1660df5924a27e8137bcc', 'unobservable.secret-literal'],
  'struct-pointer': ['vgcred-struct-Hw4n9Tq2Xe', 'unobservable.secret-literal'],
  'struct-inline': ['vgcred-inline-Rb7m2Wc5Yt', 'unobservable.secret-literal'],
  'wide-utf32': ['vgcred-wide-Jk3p8Vn6Qs', 'unobservable.secret-literal'],
  'wide-utf16': ['vgcred-utf16-Mw5d2Hc7Lp', 'unobservable.secret-literal'],
  'stack-array': ['vgcred-stack-Fx2k9Lr4Nw', 'unobservable.secret-literal'],
  unused: ['vgcred-unused-Pd5s1Gh8Mz', 'unobservable.secret-literal'],
  'dead-branch': ['vgcred-deadbranch-Qe4r7Ty1Ui', 'unobservable.secret-literal'],
  orphan: ['vgcred-orphan-Tc6v3Bj9Ka', 'unobservable.secret-literal'],
  'test-credential': ['vgcred-selftest-Ny4b8Kd2Vw', 'notappear.test-credential'],
  'internal-url': ['build-cache.corp.internal', 'notappear.internal-url'],
  withdrawn: ['vgcred-withdrawn-Gh5j9Kl2Zx', 'unobservable.stale-credential'],
};

export const PATH_CONTROL = '/etc/vg-lab-control/settings.conf';
export const PATH_DEBUG_CONTROL = 'vgpath_unit.c';

export const ENDPOINTS = ['vg_debug_dump_state', 'vg_debug_shell', 'vg_debug_endpoint'];
export const ENDPOINT_CONTROL = 'vg_control_endpoint';

// ════════════════════════════════════════════════════════════════════════════
// The plan
// ════════════════════════════════════════════════════════════════════════════

export const OPTS = ['O0', 'O2'];

/**
 * Path-unit variants. `$B` is replaced by the absolute build root. Every
 * variant compiles from an ABSOLUTE source path with the build root as the
 * working directory, which is what CMake does and what puts the path in.
 *
 * Every variant that emits debug info also says `-gno-record-gcc-switches`
 * (2026-12-07). Without it, whether the compiler records its own command line
 * in DW_AT_producer is the distribution's default, and that default decides the
 * `*-filemap` cells. A recorded command line carries the build root three times
 * (the `-ffile-prefix-map=$B=.` argument itself, the source path, the `-o`
 * path), and no prefix map rewrites it. ubuntu-latest's clang 18.1.8
 * (20ubuntu8) recorded it by default, and the first CI run of this matrix read
 * every clang filemap cell as HITS in .debug_str. The flag comes after any
 * default, so it wins. Clang reads it as `-gno-record-command-line`. It is
 * not added to the `g0` rows: `readStep` treats any `-g` flag other than `-g0`
 * as debug info, and would then expect the debug-scoped control.
 */
const NOREC = '-gno-record-gcc-switches';
export const PATH_VARIANTS = {
  g0: ['-g0'],
  g: ['-g', NOREC],
  'g-dwarf4': ['-gdwarf-4', NOREC],
  'g-debugmap': ['-g', NOREC, '-fdebug-prefix-map=$B=.'],
  'g-filemap': ['-g', NOREC, '-ffile-prefix-map=$B=.'],
  'g0-filemap': ['-g0', '-ffile-prefix-map=$B=.'],
  'gz-zlib': ['-g', NOREC, '-gz=zlib'],
  'gz-zlib-macromap': ['-g', NOREC, '-gz=zlib', '-fmacro-prefix-map=$B=.'],
  'gz-zlib-filemap': ['-g', NOREC, '-gz=zlib', '-ffile-prefix-map=$B=.'],
  'gz-zstd-macromap': ['-g', NOREC, '-gz=zstd', '-fmacro-prefix-map=$B=.'],
  'gz-zstd-filemap': ['-g', NOREC, '-gz=zstd', '-ffile-prefix-map=$B=.'],
};

export function hasZstdDecoder() {
  return typeof zlib.zstdDecompressSync === 'function';
}

function family(cc) {
  return cc.startsWith('clang') ? 'clang' : cc.startsWith('gcc') ? 'gcc' : cc;
}

/**
 * Every build step, in order. A step writes one file under the build root.
 * `reads` lists what is read from it afterwards; a step without `reads` is an
 * intermediate.
 */
export function plan(compilers) {
  const steps = [];
  const add = (s) => steps.push(s);
  for (const cc of compilers) {
    for (const opt of OPTS) {
      const tag = `${cc}-${opt}`;
      // secrets: variant x debug, object / linked / linked-gc
      for (const variant of ['dev', 'release']) {
        for (const g of ['g0', 'g']) {
          const base = `sec-${tag}-${variant}-${g}`;
          const def = `-DVG_DEV=${variant === 'dev' ? 1 : 0}`;
          const meta = { family: 'secrets', cc, opt, variant, debug: g };
          add({ id: `${base}.o`, kind: 'compile', cc, src: 'vgsec_unit.c', flags: [`-${opt}`, `-${g}`, def],
            reads: { ...meta, stage: 'object' } });
          add({ id: `${base}`, kind: 'link', cc, inputs: [`${base}.o`], flags: [`-${opt}`, `-${g}`],
            reads: { ...meta, stage: 'linked' } });
          add({ id: `${base}.fs.o`, kind: 'compile', cc, src: 'vgsec_unit.c',
            flags: [`-${opt}`, `-${g}`, def, '-ffunction-sections', '-fdata-sections'] });
          add({ id: `${base}.gc`, kind: 'link', cc, inputs: [`${base}.fs.o`], flags: [`-${opt}`, `-${g}`, '-Wl,--gc-sections'],
            reads: { ...meta, stage: 'linked-gc' } });
        }
      }
      // paths
      for (const [variant, flags] of Object.entries(PATH_VARIANTS)) {
        const base = `path-${tag}-${variant}`;
        const meta = { family: 'paths', cc, opt, variant };
        add({ id: `${base}.o`, kind: 'compile', cc, src: 'vgpath_unit.c', flags: [`-${opt}`, ...flags],
          reads: { ...meta, stage: 'object' } });
        add({ id: base, kind: 'link', cc, inputs: [`${base}.o`], flags: [`-${opt}`, ...flags],
          reads: { ...meta, stage: 'linked' } });
      }
      // endpoints
      {
        const base = `dbg-${tag}`;
        const meta = { family: 'endpoints', cc, opt };
        add({ id: `${base}.o`, kind: 'compile', cc, src: 'vgdbg_unit.c', flags: [`-${opt}`],
          reads: { ...meta, stage: 'object' } });
        add({ id: base, kind: 'link', cc, inputs: [`${base}.o`], flags: [`-${opt}`],
          reads: { ...meta, stage: 'linked' } });
        add({ id: `${base}.stripped`, kind: 'strip', from: base, reads: { ...meta, stage: 'linked-stripped' } });
        add({ id: `${base}.rdyn`, kind: 'link', cc, inputs: [`${base}.o`], flags: [`-${opt}`, '-rdynamic'] });
        add({ id: `${base}.rdyn.stripped`, kind: 'strip', from: `${base}.rdyn`,
          reads: { ...meta, stage: 'linked-rdynamic-stripped' } });
      }
      // stack arrays of seven lengths, object only
      add({ id: `stack-${tag}.o`, kind: 'compile', cc, src: 'vgstack_unit.c', flags: [`-${opt}`],
        reads: { family: 'stack-lengths', cc, opt, stage: 'object' } });
      // calls, function-scoped at object
      add({ id: `call-${tag}.o`, kind: 'compile', cc, src: 'vgcall_unit.c', flags: [`-${opt}`],
        reads: { family: 'calls-scoped', cc, opt, stage: 'object' } });
      // calls, image granularity
      {
        const base = `callsub-${tag}`;
        const meta = { family: 'calls-image', cc, opt };
        add({ id: `${base}.o`, kind: 'compile', cc, src: 'vgcall_subject.c', flags: [`-${opt}`],
          reads: { ...meta, stage: 'object' } });
        add({ id: base, kind: 'link', cc, inputs: [`${base}.o`], flags: [`-${opt}`],
          reads: { ...meta, stage: 'linked' } });
        add({ id: `${base}.noplt.o`, kind: 'compile', cc, src: 'vgcall_subject.c', flags: [`-${opt}`, '-fno-plt'] });
        add({ id: `${base}.noplt`, kind: 'link', cc, inputs: [`${base}.noplt.o`], flags: [`-${opt}`],
          reads: { ...meta, stage: 'linked-noplt' } });
        add({ id: `${base}.static`, kind: 'link', cc, inputs: [`${base}.o`], flags: [`-${opt}`, '-static'],
          reads: { ...meta, stage: 'linked-static' } });
      }
    }
  }
  return steps;
}

// ════════════════════════════════════════════════════════════════════════════
// Building
// ════════════════════════════════════════════════════════════════════════════

export function compilerVersion(cc) {
  const r = spawnSync(cc, ['--version'], { encoding: 'utf8' });
  if (r.error || r.status !== 0) return null;
  return r.stdout.split('\n')[0].trim();
}

/**
 * Build every step under `<out>/buildroot-vgscan`. Throws on the first step
 * that fails: a matrix with a hole in it reads as agreement.
 */
export function build(out, compilers) {
  const root = join(resolve(out), BUILDROOT_NAME);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'out'), { recursive: true });
  for (const [name, text] of Object.entries(SOURCES)) writeFileSync(join(root, 'src', name), text);
  const versions = {};
  for (const cc of compilers) {
    const v = compilerVersion(cc);
    if (v === null) throw new Error(`compiler ${cc} is not runnable here`);
    versions[cc] = v;
  }
  const steps = plan(compilers);
  const sub = (f) => f.replaceAll('$B', root);
  for (const s of steps) {
    let cmd;
    let args;
    if (s.kind === 'compile') {
      cmd = s.cc;
      args = ['-c', join(root, 'src', s.src), '-o', join(root, 'out', s.id), ...s.flags.map(sub)];
    } else if (s.kind === 'link') {
      cmd = s.cc;
      args = [...s.inputs.map((i) => join(root, 'out', i)), '-o', join(root, 'out', s.id), ...s.flags.map(sub)];
    } else if (s.kind === 'strip') {
      cmd = 'strip';
      args = ['--strip-all', '-o', join(root, 'out', s.id), join(root, 'out', s.from)];
    }
    const r = spawnSync(cmd, args, { cwd: root, encoding: 'utf8' });
    if (r.error || r.status !== 0) {
      throw new Error(`step ${s.id} failed: ${cmd} ${args.join(' ')}\n${r.error?.message ?? r.stderr}`);
    }
  }
  const ld = spawnSync('ld', ['--version'], { encoding: 'utf8' });
  const manifest = {
    buildroot: root,
    compilers: versions,
    linker: ld.error || ld.status !== 0 ? null : ld.stdout.split('\n')[0].trim(),
    steps: steps.filter((s) => s.reads).map((s) => ({ id: s.id, ...s.reads })),
  };
  writeFileSync(join(root, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

// ════════════════════════════════════════════════════════════════════════════
// Reading
// ════════════════════════════════════════════════════════════════════════════

function sectionsOf(result) {
  return [...new Set((result.hits ?? []).map((h) => h.section ?? '(none)'))].sort();
}

/** Every reading for one manifest step. */
export function readStep(root, step, buildroot) {
  const elf = readElf(join(root, 'out', step.id));
  if (!elf.supported) throw new Error(`${step.id}: ${elf.reason}`);
  const base = { artefact: step.id, family: step.family, cc: family(step.cc), compiler: step.cc, opt: step.opt,
    variant: step.variant ?? null, debug: step.debug ?? null, stage: step.stage };
  const out = [];
  if (step.family === 'secrets') {
    for (const [shape, [needle, property]] of Object.entries(SECRET_NEEDLES)) {
      const r = scanForbiddenBytes(elf, { forbid: [needle], expect: [SECRET_CONTROL] });
      out.push({ ...base, question: 'bytes', shape, property, verdict: r.verdict, sections: sectionsOf(r),
        fragmentPieces: r.fragments[0]?.pieces.length ?? 0, checkpoint: r.checkpoint });
    }
  } else if (step.family === 'paths') {
    const debug = PATH_VARIANTS[step.variant].some((f) => f.startsWith('-g') && f !== '-g0');
    const expect = [PATH_CONTROL, ...(debug ? [{ needle: PATH_DEBUG_CONTROL, within: 'debug' }] : [])];
    const r = scanForbiddenBytes(elf, { forbid: [buildroot], expect });
    out.push({ ...base, question: 'bytes', shape: 'build-root', property: 'unobservable.internal-path', verdict: r.verdict,
      sections: sectionsOf(r), compressed: [...new Set(r.decompressed.map((d) => d.compression))].sort(),
      unread: r.unread.length, checkpoint: r.checkpoint });
  } else if (step.family === 'endpoints') {
    const exportedOnly = step.stage === 'linked-rdynamic-stripped';
    for (const ep of ENDPOINTS) {
      const r = scanDefinedSymbols(elf, { forbid: [ep], expect: [ENDPOINT_CONTROL], exportedOnly });
      out.push({ ...base, question: exportedOnly ? 'defined-exported' : 'defined', shape: ep,
        property: 'notappear.debug-endpoint', verdict: r.verdict,
        sections: [...new Set(r.hits.map((h) => `${h.symbol.table}:${h.symbol.bind}`))].sort(), checkpoint: r.checkpoint });
    }
  } else if (step.family === 'calls-scoped') {
    const qs = [
      ['system-in-subject', ['system'], 'vg_subject_maybe', ['vg_control_caller::system']],
      ['strcpy-in-copy', ['strcpy'], 'vg_copy', ['vg_control_caller::system']],
      ['strcpy_chk-in-copy', ['__strcpy_chk'], 'vg_copy', ['vg_control_caller::system']],
      ['system-object-wide', ['system'], null, ['getenv']],
    ];
    for (const [shape, forbid, within, expect] of qs) {
      const r = scanSymbolReferences(elf, { forbid, expect, within });
      out.push({ ...base, question: 'referenced', shape, property: 'notappear.forbidden-external-call', verdict: r.verdict,
        sections: [...new Set(r.hits.flatMap((h) => h.references.map((x) => x.function ?? x.import ?? '?')))].sort(),
        checkpoint: r.checkpoint });
    }
  } else if (step.family === 'stack-lengths') {
    for (const [shape, needle] of Object.entries(STACK_NEEDLES)) {
      const r = scanForbiddenBytes(elf, { forbid: [needle], expect: [SECRET_CONTROL] });
      out.push({ ...base, question: 'bytes', shape, property: 'unobservable.secret-literal', verdict: r.verdict,
        sections: sectionsOf(r), fragmentPieces: r.fragments[0]?.pieces.length ?? 0, checkpoint: r.checkpoint });
    }
  } else if (step.family === 'calls-image') {
    const r = scanSymbolReferences(elf, { forbid: ['system'], expect: ['getenv'] });
    out.push({ ...base, question: 'referenced', shape: 'system-image', property: 'notappear.forbidden-external-call',
      verdict: r.verdict,
      sections: [...new Set(r.hits.flatMap((h) => (h.relocations ?? h.references.map((x) => ({ r_type: x.function ?? '?' }))).map((x) => x.r_type)))].sort(),
      checkpoint: r.checkpoint });
  }
  return out;
}

export function readAll(root, manifest) {
  return manifest.steps.flatMap((s) => readStep(root, s, manifest.buildroot));
}

// ════════════════════════════════════════════════════════════════════════════
// The measured table
// ════════════════════════════════════════════════════════════════════════════

/**
 * What each reading was measured to be. Written FROM a run, see the header.
 * `zstd` is whether this runtime can decode zstd: it moves two path variants
 * between INCOMPLETE and a real answer, and both are measured outcomes.
 */
export function expected(r, { zstd = hasZstdDecoder() } = {}) {
  if (r.family === 'secrets') {
    const dev = r.variant === 'dev';
    switch (r.shape) {
      case 'literal':
      case 'struct-pointer':
      case 'struct-inline':
      case 'wide-utf32':
      case 'wide-utf16':
        return 'HITS';
      case 'byte-array':
        return 'HITS';
      case 'stack-array':
        return r.cc === 'gcc' ? 'FRAGMENTS' : 'HITS';
      case 'unused':
        if (r.cc === 'clang') return 'CLEAN';
        if (r.opt === 'O0') return r.stage === 'linked-gc' ? 'CLEAN' : 'HITS';
        return r.debug === 'g' ? 'HITS' : 'CLEAN';
      case 'dead-branch':
        return 'CLEAN';
      case 'orphan':
        return r.stage === 'linked-gc' ? 'CLEAN' : 'HITS';
      case 'test-credential':
      case 'internal-url':
      case 'withdrawn':
        return dev ? 'HITS' : 'CLEAN';
      default:
        return null;
    }
  }
  if (r.family === 'paths') {
    switch (r.variant) {
      case 'g0':
      case 'g':
      case 'g-dwarf4':
      case 'g-debugmap':
      case 'gz-zlib':
      case 'gz-zlib-macromap':
        return 'HITS';
      case 'g-filemap':
      case 'g0-filemap':
      case 'gz-zlib-filemap':
        return 'CLEAN';
      case 'gz-zstd-macromap':
        if (zstd) return 'HITS';
        // Without a zstd decoder the path is out of reach wherever the
        // section holding it was compressed, and read wherever it was not.
        // Which it was is not fixed by the flags: an assembler or a linker
        // compresses a section only when that makes it smaller, and the
        // section holds the build root, so its LENGTH decides. Measured: the
        // clang-18 -O0 image read HITS (.debug_line_str left uncompressed,
        // unread=3) built under one directory and INCOMPLETE (unread=4) built
        // under a longer one. Both are right answers -- a hit is a hit whatever
        // else could not be read, and an unread section is never clean -- so
        // the table accepts either and nothing else. CLEAN is not in the set.
        return ['HITS', 'INCOMPLETE'];
      case 'gz-zstd-filemap':
        return zstd ? 'CLEAN' : 'INCOMPLETE';
      default:
        return null;
    }
  }
  if (r.family === 'endpoints') {
    if (r.stage === 'linked-stripped') return 'BROKEN';
    if (r.stage === 'linked-rdynamic-stripped') return r.shape === 'vg_debug_endpoint' ? 'HITS' : 'CLEAN';
    if (r.shape === 'vg_debug_dump_state') return r.opt === 'O0' ? 'HITS' : 'CLEAN';
    return 'HITS';
  }
  if (r.family === 'calls-scoped') {
    switch (r.shape) {
      case 'system-in-subject': return r.opt === 'O0' ? 'HITS' : 'CLEAN';
      case 'strcpy-in-copy': return r.cc === 'gcc' && r.opt === 'O2' ? 'CLEAN' : 'HITS';
      case 'strcpy_chk-in-copy': return r.cc === 'gcc' && r.opt === 'O2' ? 'HITS' : 'CLEAN';
      case 'system-object-wide': return 'HITS';
      default: return null;
    }
  }
  if (r.family === 'calls-image') {
    if (r.stage === 'linked-static') return 'NOT_OBSERVED';
    return r.opt === 'O0' ? 'HITS' : 'CLEAN';
  }
  if (r.family === 'stack-lengths') {
    // clang-18 copies every one of these from .rodata.str1.* (or, for the
    // 7-byte one at -O2, from one movabs immediate, which holds all 8 bytes).
    if (r.cc === 'clang') return 'HITS';
    // gcc-13: 7 bytes + NUL fit one movabs, whole. At -O0 everything longer is
    // movabs/movl immediates, some overlapping. At -O2 the first 16-byte
    // blocks come from .rodata.cst16 and the tail from an immediate, so the
    // lengths whose blocks happen to sit back to back there read whole.
    if (r.shape === 'len-07') return 'HITS';
    if (r.opt === 'O0') return 'FRAGMENTS';
    return ['len-15', 'len-31', 'len-64'].includes(r.shape) ? 'HITS' : 'FRAGMENTS';
  }
  return null;
}

/**
 * Whether a reading is what the table says. A table entry is one verdict, or
 * -- for the one cell whose outcome depends on how long the build path is --
 * a list of the verdicts that are each a correct answer.
 */
export function accepts(want, got) {
  return Array.isArray(want) ? want.includes(got) : want === got;
}

/** A reading with nothing machine-specific in it: the build root is a token. */
export function normalise(reading, buildroot) {
  const s = JSON.stringify(reading).split(buildroot).join(BUILDROOT_TOKEN);
  return JSON.parse(s);
}

/** One line per reading: the form data/scan-matrix.readings.json stores. */
export function line(r) {
  return [r.family, r.compiler, r.opt, r.variant ?? '-', r.debug ?? '-', r.stage, r.question, r.shape].join(' ')
    + ` = ${r.verdict}` + (r.sections?.length ? ` [${r.sections.join(',')}]` : '')
    + (r.fragmentPieces ? ` pieces=${r.fragmentPieces}` : '')
    + (r.compressed?.length ? ` compressed=${r.compressed.join(',')}` : '')
    + (r.unread ? ` unread=${r.unread}` : '');
}

// ════════════════════════════════════════════════════════════════════════════
// Command line
// ════════════════════════════════════════════════════════════════════════════

function main(argv) {
  let out = null;
  let scanDir = null;
  let readingsOut = null;
  let compilers = ['clang-18', 'gcc-13'];
  let anyVersion = false;
  try {
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      const next = () => {
        const v = argv[++i];
        if (v === undefined) throw new TypeError(`${a} needs a value`);
        return v;
      };
      if (a === '--out') out = next();
      else if (a === '--scan') scanDir = next();
      else if (a === '--readings') readingsOut = next();
      else if (a === '--compilers') compilers = next().split(',').map((s) => s.trim()).filter(Boolean);
      else if (a === '--any-version') anyVersion = true;
      else throw new TypeError(`unknown option ${a}`);
    }
    if ((out === null) === (scanDir === null)) throw new TypeError('give exactly one of --out <workdir> or --scan <workdir>');
    if (compilers.length === 0) throw new TypeError('--compilers is empty');
  } catch (e) {
    process.stderr.write(`scan-matrix: ${e.message}\n`);
    return EXIT_INTEGRITY;
  }

  let manifest;
  let root;
  if (out !== null) {
    try {
      manifest = build(out, compilers);
    } catch (e) {
      process.stderr.write(`scan-matrix: ${e.message}\nNot skipping: a matrix with a hole in it reads as agreement.\n`);
      return EXIT_INCOMPLETE;
    }
    root = manifest.buildroot;
  } else {
    root = join(resolve(scanDir), BUILDROOT_NAME);
    if (!existsSync(join(root, 'manifest.json'))) {
      process.stderr.write(`scan-matrix: no ${BUILDROOT_NAME}/manifest.json under ${scanDir}\n`);
      return EXIT_INCOMPLETE;
    }
    manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
  }

  for (const [cc, v] of Object.entries(manifest.compilers)) {
    process.stdout.write(`compiler ${cc}: ${v}\n`);
    if (MEASURED_ON[cc] !== v && !anyVersion) {
      process.stderr.write(`scan-matrix: ${cc} is "${v}", the table was measured on "${MEASURED_ON[cc] ?? 'nothing'}". ` +
        'Refusing to compare; --any-version reports instead.\n');
      return EXIT_INCOMPLETE;
    }
  }

  const readings = readAll(root, manifest).map((r) => normalise(r, manifest.buildroot));
  const zstd = hasZstdDecoder();
  let agree = 0;
  const disagree = [];
  for (const r of readings) {
    const want = expected(r, { zstd });
    if (accepts(want, r.verdict)) agree++;
    else disagree.push(`${line(r)}   (table says ${[want].flat().join(' or ')})`);
  }
  for (const r of readings) process.stdout.write(`${line(r)}\n`);
  process.stdout.write(`readings=${readings.length} agree=${agree} disagree=${disagree.length} zstdDecoder=${zstd} node=${process.versions.node}\n`);
  for (const d of disagree) process.stdout.write(`  DISAGREE ${d}\n`);

  if (readingsOut) {
    writeFileSync(readingsOut, `${JSON.stringify({
      measuredWith: { compilers: manifest.compilers, linker: manifest.linker ?? null, node: process.versions.node, zstdDecoder: zstd },
      readings: readings.map(line),
    }, null, 2)}\n`);
  }
  if (readings.length === 0) return EXIT_INCOMPLETE;
  if (disagree.length > 0) return EXIT_FINDINGS;
  return EXIT_OK;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
