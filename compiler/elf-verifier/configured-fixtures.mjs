#!/usr/bin/env node
// configured-fixtures — build the images the three must-be-configured readers
// in ./lib/configured.mjs were written against, and read each one back.
//
//   node compiler/elf-verifier/configured-fixtures.mjs <workdir> [--rows a,b] [--allow-missing] [--json <file>]
//
// Every row is a real link by a real compiler: clang-18 and gcc-13, GNU ld, gold
// and lld, in both directions for each property, with the controls the readers
// require. The sources and the rows live in this one file and the test suite
// imports them, so the images a test builds and the images this script builds
// cannot drift apart.
//
// Nothing is written inside the repository: a workdir under compiler/ is refused
// (exit 5), because a build product in a tracked tree is what
// scripts/check-packaging-invariants.mjs exists to stop.
//
// A missing compiler, linker or sanitizer runtime FAILS the run (exit 1) rather
// than shrinking the matrix, because a table with holes in it reads as
// agreement. `--allow-missing` turns those rows into named skips, and the run
// then exits 3 if anything was skipped: a skip is not a pass.
//
// After building, every row is read back with ./lib/configured.mjs through
// ./lib/artifact-policy.mjs and the reading is compared with the row's `expect`.
// A disagreement is exit 2. The printed table is the evidence the catalogue
// entries quote; `--json` writes it as a file.

import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync, existsSync, copyFileSync } from 'node:fs';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

import { readElf } from './lib/elf.mjs';
import { applyArtifactPolicy, exitCodeFor } from './lib/artifact-policy.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMPILER_DIR = resolve(HERE, '..');

const EXIT_OK = 0;
const EXIT_BUILD = 1;
const EXIT_DISAGREE = 2;
const EXIT_SKIPPED = 3;
const EXIT_REFUSED = 5;

// ── sources ─────────────────────────────────────────────────────────────────

export const SOURCES = {
  'sp_control.c': `#include <stdio.h>
/* CONTROL. A 64-byte char array that reaches an external call. Guarded under
   -fstack-protector, -fstack-protector-strong and -fstack-protector-all on
   gcc-13 and clang-18 (measured 2026-12-07). noinline keeps its own symbol. */
__attribute__((noinline)) int vg_sp_control(const char *in) {
  char buf[64];
  unsigned i = 0;
  for (; i + 1 < sizeof buf && in[i]; i++) buf[i] = in[i];
  buf[i] = 0;
  puts(buf);
  return buf[0];
}
`,
  'sp_subject.c': `#include <stdio.h>
/* SUBJECT. Qualifies under -fstack-protector-strong (a local char array) and,
   being 32 bytes, under plain -fstack-protector too. Built with different
   flags from the control in the mixed rows. */
__attribute__((noinline)) int vg_sp_subject(const char *in) {
  char tmp[32];
  unsigned i = 0;
  for (; i + 1 < sizeof tmp && in[i]; i++) tmp[i] = (char)(in[i] ^ 1);
  tmp[i] = 0;
  puts(tmp);
  return tmp[0];
}
`,
  'sp_plain.c': `/* Qualifies under nothing but -fstack-protector-all: no array, no address taken. */
__attribute__((noinline)) int vg_sp_plain(int a, int b) { return a * b + 1; }
`,
  'sp_main.c': `int vg_sp_control(const char *);
int vg_sp_subject(const char *);
int vg_sp_plain(int, int);
int main(int argc, char **argv) {
  return vg_sp_control(argv[0]) + vg_sp_subject(argv[0]) + vg_sp_plain(argc, argc);
}
`,
  // THE TRAP. A program in which no function qualifies under -strong. Built with
  // -fstack-protector-strong it carries no guard reference anywhere, which is
  // exactly what an unprotected build looks like from the outside.
  'sp_main_trap.c': `int vg_sp_plain(int, int);
int main(int argc, char **argv) { (void) argv; return vg_sp_plain(argc, argc); }
`,
  'san_control.c': `/* CONTROL. A load through a pointer parameter and a signed add: instrumented
   by address, thread and memory (the load) and by undefined (the add and the
   pointer arithmetic) on clang-18 and gcc-13 at -O1 (measured 2026-12-07). */
__attribute__((noinline)) int vg_san_control(int *p, int a, int b) { return p[a] + (a + b); }
`,
  'san_subject.c': `__attribute__((noinline)) int vg_san_subject(int *p, int a, int b) { return p[a] + (a + b); }
`,
  'san_main.c': `#include <stdio.h>
#include <stdlib.h>
int vg_san_control(int *, int, int);
int vg_san_subject(int *, int, int);
int main(int argc, char **argv) {
  (void) argv;
  int *p = malloc(16);
  if (!p) return 1;
  p[0] = argc;
  int r = vg_san_control(p, 0, argc) + vg_san_subject(p, 0, argc);
  free(p);
  printf("%d\\n", r);
  return 0;
}
`,
  'tc_a.c': `static int helper(int x) { return x * 3; }
int tc_a(int x) { return helper(x) + 1; }
`,
  'tc_b.c': `#include <stdio.h>
static int helper(int x) { return x * 5; }
int tc_a(int);
int main(int argc, char **argv) { (void) argv; printf("%d\\n", tc_a(argc) + helper(argc)); return 0; }
`,
  'tc_free.c': `volatile int sink;
void _start(void) { sink = 42; for (;;) {} }
`,
};

// ── rows ────────────────────────────────────────────────────────────────────
//
// A row is: a compiler, a list of translation units with their own flags, link
// flags, an optional post-link step, and what the readers must say about it.
// `needs` names what has to be installed; a row whose needs are absent is
// missing, not passed.

const SP_ASK = { controls: ['vg_sp_control'], subjects: ['vg_sp_subject'] };
const SAN_ASK = { controls: ['vg_san_control'], subjects: ['vg_san_subject'] };

function spRow(name, cc, { ctl, subj, main = ctl, link = [], post = null, units = null, sp = SP_ASK, expect, needs = [] }) {
  return {
    name,
    group: 'stack-protector',
    cc,
    units: units ?? [
      { src: 'sp_control.c', flags: ['-O2', ...ctl] },
      { src: 'sp_subject.c', flags: ['-O2', ...subj] },
      { src: 'sp_plain.c', flags: ['-O2', ...ctl] },
      { src: 'sp_main.c', flags: ['-O2', ...main] },
    ],
    link,
    post,
    needs,
    ask: { require: ['stack-protector'], stackProtector: sp },
    expect: { 'stack-protector': expect },
  };
}

const ON = ['-fstack-protector-strong'];
const OFF = ['-fno-stack-protector'];

function sanRow(name, cc, { ctl, subj, main = [], link, ask, expect, needs = [] }) {
  return {
    name,
    group: 'sanitizer',
    cc,
    units: [
      { src: 'san_control.c', flags: ['-O1', ...ctl] },
      { src: 'san_subject.c', flags: ['-O1', ...subj] },
      { src: 'san_main.c', flags: ['-O1', ...main] },
    ],
    link,
    post: null,
    needs: [...needs, ...(cc === 'clang' && [...link, ...ctl].some((f) => f.startsWith('-fsanitize=') && !f.includes('trap')) ? ['clang-rt'] : [])],
    ask: { sanitizers: { ...SAN_ASK, ...ask } },
    expect,
  };
}

function tcRow(name, cc, { flags = ['-O2'], link = [], post = null, ask, expect, units = null, needs = [] }) {
  return {
    name,
    group: 'toolchain',
    cc,
    units: units ?? [{ src: 'tc_a.c', flags }, { src: 'tc_b.c', flags }],
    link: [...flags.filter((f) => f.startsWith('-flto')), ...link],
    post,
    needs,
    ask: { toolchain: ask },
    expect,
  };
}

const CCS = ['clang', 'gcc'];

export const ROWS = [
  // ── stack protection ──────────────────────────────────────────────────────
  ...CCS.flatMap((cc) => [
    spRow(`sp-strong-${cc}`, cc, { ctl: ON, subj: ON, expect: 'PRESENT' }),
    // Off everywhere: the control is unguarded, which the control rule calls
    // BROKEN, so this is exit 3 and not exit 2. See decideStackProtector.
    spRow(`sp-off-${cc}`, cc, { ctl: OFF, subj: OFF, expect: 'NOT_OBSERVED' }),
    // Two translation units, two flag sets: the case the invocation reads one
    // line at a time and only the artefact reads together.
    spRow(`sp-mixed-${cc}`, cc, { ctl: ON, subj: OFF, expect: 'ABSENT' }),
    // -strong then -fno: both compilers take the last, so this is the off row.
    spRow(`sp-override-${cc}`, cc, { ctl: [...ON, ...OFF], subj: [...ON, ...OFF], expect: 'NOT_OBSERVED' }),
    // The trap: protector on, nothing qualifies, no guard reference anywhere.
    // With the control rule this is "control not found", exit 3 -- never "off".
    spRow(`sp-trap-${cc}`, cc, {
      ctl: ON, subj: ON, expect: 'NOT_OBSERVED',
      units: [{ src: 'sp_plain.c', flags: ['-O2', ...ON] }, { src: 'sp_main_trap.c', flags: ['-O2', ...ON] }],
    }),
    spRow(`sp-stripped-${cc}`, cc, { ctl: ON, subj: ON, post: 'strip', expect: 'NOT_OBSERVED' }),
  ]),
  // The row that killed the whole-image reading: in a -static image the C
  // library defines and calls __stack_chk_fail whatever the program was built
  // with. Per function, the off row is still the off row.
  spRow('sp-static-strong-gcc', 'gcc', { ctl: ON, subj: ON, link: ['-static'], expect: 'PRESENT', needs: ['static-libc'] }),
  spRow('sp-static-off-gcc', 'gcc', { ctl: OFF, subj: OFF, link: ['-static'], expect: 'NOT_OBSERVED', needs: ['static-libc'] }),
  spRow('sp-static-mixed-gcc', 'gcc', { ctl: ON, subj: OFF, link: ['-static'], expect: 'ABSENT', needs: ['static-libc'] }),
  // Stub shapes. Each linker lays the PLT out differently; the reader decodes
  // the stub at the call target, and these rows are what show it does.
  spRow('sp-strong-gcc-lld', 'gcc', { ctl: ON, subj: ON, link: ['-fuse-ld=lld'], expect: 'PRESENT', needs: ['lld'] }),
  spRow('sp-strong-gcc-gold', 'gcc', { ctl: ON, subj: ON, link: ['-fuse-ld=gold'], expect: 'PRESENT', needs: ['gold'] }),
  spRow('sp-mixed-gcc-gold', 'gcc', { ctl: ON, subj: OFF, link: ['-fuse-ld=gold'], expect: 'ABSENT', needs: ['gold'] }),
  spRow('sp-strong-gcc-noplt', 'gcc', { ctl: [...ON, '-fno-plt'], subj: [...ON, '-fno-plt'], expect: 'PRESENT' }),
  spRow('sp-strong-gcc-nocet', 'gcc', { ctl: [...ON, '-fcf-protection=none'], subj: [...ON, '-fcf-protection=none'], expect: 'PRESENT' }),
  spRow('sp-strong-clang-lld', 'clang', { ctl: ON, subj: ON, link: ['-fuse-ld=lld'], expect: 'PRESENT', needs: ['lld'] }),
  spRow('sp-mixed-clang-lld', 'clang', { ctl: ON, subj: OFF, link: ['-fuse-ld=lld'], expect: 'ABSENT', needs: ['lld'] }),
  spRow('sp-strong-clang-cet-lld', 'clang', { ctl: [...ON, '-fcf-protection=full'], subj: [...ON, '-fcf-protection=full'], link: ['-fuse-ld=lld'], expect: 'PRESENT', needs: ['lld'] }),
  spRow('sp-all-clang', 'clang', { ctl: ['-fstack-protector-all'], subj: ['-fstack-protector-all'], expect: 'PRESENT' }),
  spRow('sp-basic-gcc', 'gcc', { ctl: ['-fstack-protector'], subj: ['-fstack-protector'], expect: 'PRESENT' }),
  // No flag at all. Ubuntu's gcc-13 defaults to -strong and clang-18 to nothing
  // (measured), so the same command line is PRESENT for one and not for the
  // other -- which is why the invocation half calls an unstated flag unstated.
  spRow('sp-default-gcc', 'gcc', { ctl: [], subj: [], expect: 'PRESENT' }),
  spRow('sp-default-clang', 'clang', { ctl: [], subj: [], expect: 'NOT_OBSERVED' }),

  // ── sanitizers ────────────────────────────────────────────────────────────
  ...CCS.flatMap((cc) => [
    sanRow(`san-asan-${cc}`, cc, {
      ctl: ['-fsanitize=address'], subj: ['-fsanitize=address'], main: ['-fsanitize=address'], link: ['-fsanitize=address'],
      ask: { require: ['address'], forbid: ['thread', 'leak'] },
      expect: { 'sanitizer:address': 'PRESENT', 'sanitizer:thread': 'PRESENT', 'sanitizer:leak': 'PRESENT' },
    }),
    // Forbidding undefined in an ASan image: clang's runtime DEFINES 92
    // __ubsan_handle_* functions, and that must not become a finding.
    sanRow(`san-asan-forbid-ubsan-${cc}`, cc, {
      ctl: ['-fsanitize=address'], subj: ['-fsanitize=address'], main: ['-fsanitize=address'], link: ['-fsanitize=address'],
      ask: { forbid: ['undefined'] },
      expect: { 'sanitizer:undefined': 'NOT_OBSERVED' },
    }),
    sanRow(`san-off-${cc}`, cc, {
      ctl: [], subj: [], link: [],
      ask: { require: ['address'], forbid: ['address', 'thread'] },
      expect: { 'sanitizer:address': ['NOT_OBSERVED', 'PRESENT'], 'sanitizer:thread': 'PRESENT' },
    }),
    // THE DISAGREEMENT. The control's unit has the flag and the subject's does
    // not; the link has it. Read one invocation at a time, the subject's line
    // is a finding and the link line is clean; only the image shows both.
    sanRow(`san-mixed-asan-${cc}`, cc, {
      ctl: ['-fsanitize=address'], subj: [], main: [], link: ['-fsanitize=address'],
      ask: { require: ['address'] },
      expect: { 'sanitizer:address': 'ABSENT' },
    }),
    // The flag only at the link: the runtime is in, nothing is instrumented.
    sanRow(`san-linkonly-asan-${cc}`, cc, {
      ctl: [], subj: [], main: [], link: ['-fsanitize=address'],
      ask: { require: ['address'], forbid: ['address'] },
      expect: { 'sanitizer:address': ['NOT_OBSERVED', 'ABSENT'] },
    }),
    sanRow(`san-ubsan-${cc}`, cc, {
      ctl: ['-fsanitize=undefined'], subj: ['-fsanitize=undefined'], main: ['-fsanitize=undefined'], link: ['-fsanitize=undefined'],
      ask: { require: ['undefined'], forbid: ['address'] },
      expect: { 'sanitizer:undefined': 'PRESENT', 'sanitizer:address': 'PRESENT' },
    }),
    // Trap mode: no runtime, no handler. Required reads BROKEN, forbidden reads
    // NOT_OBSERVED -- both exit 3, because this image and an image with no UBSan
    // at all are byte-for-byte the same kind of thing to this reader.
    sanRow(`san-ubsan-trap-${cc}`, cc, {
      ctl: ['-fsanitize=undefined', '-fsanitize-trap=undefined'], subj: ['-fsanitize=undefined', '-fsanitize-trap=undefined'],
      main: [], link: ['-fsanitize=undefined', '-fsanitize-trap=undefined'],
      ask: { require: ['undefined'], forbid: ['undefined'] },
      expect: { 'sanitizer:undefined': ['NOT_OBSERVED', 'NOT_OBSERVED'] },
    }),
    sanRow(`san-tsan-${cc}`, cc, {
      ctl: ['-fsanitize=thread'], subj: ['-fsanitize=thread'], main: ['-fsanitize=thread'], link: ['-fsanitize=thread'],
      ask: { require: ['thread'], forbid: ['address'] },
      expect: { 'sanitizer:thread': 'PRESENT', 'sanitizer:address': 'PRESENT' },
    }),
    sanRow(`san-leak-${cc}`, cc, {
      ctl: [], subj: [], main: [], link: ['-fsanitize=leak'],
      ask: { require: ['leak'], forbid: ['address'] },
      expect: { 'sanitizer:leak': 'PRESENT', 'sanitizer:address': 'PRESENT' },
    }),
  ]),
  sanRow('san-msan-clang', 'clang', {
    ctl: ['-fsanitize=memory'], subj: ['-fsanitize=memory'], main: ['-fsanitize=memory'], link: ['-fsanitize=memory'],
    ask: { require: ['memory'], forbid: ['address'] },
    expect: { 'sanitizer:memory': 'PRESENT', 'sanitizer:address': 'PRESENT' },
  }),

  // ── toolchain: linker, LTO, target ────────────────────────────────────────
  ...CCS.flatMap((cc) => [
    tcRow(`tc-${cc}-bfd`, cc, { link: ['-fuse-ld=bfd'], ask: { allowedLinkers: ['lld'], lto: 'absent', machine: 'x86_64', elfClass: 64, byteOrder: 'lsb' },
      expect: { 'toolchain:linker': 'NOT_OBSERVED', 'toolchain:lto': 'NOT_OBSERVED', 'toolchain:target': 'PRESENT' } }),
    tcRow(`tc-${cc}-gold`, cc, { link: ['-fuse-ld=gold'], needs: ['gold'], ask: { allowedLinkers: ['lld'], machine: 'aarch64' },
      expect: { 'toolchain:linker': 'ABSENT', 'toolchain:target': 'ABSENT' } }),
    tcRow(`tc-${cc}-lld`, cc, { link: ['-fuse-ld=lld'], needs: ['lld'], ask: { allowedLinkers: ['ld.lld'], lto: 'present' },
      expect: { 'toolchain:linker': 'PRESENT', 'toolchain:lto': 'NOT_OBSERVED' } }),
    tcRow(`tc-${cc}-gold-lto`, cc, { flags: ['-O2', '-flto'], link: ['-fuse-ld=gold'], needs: ['gold'], ask: { allowedLinkers: ['gold'], lto: 'present' },
      expect: { 'toolchain:linker': 'PRESENT', 'toolchain:lto': 'PRESENT' } }),
    tcRow(`tc-${cc}-bfd-lto`, cc, { flags: ['-O2', '-flto'], link: ['-fuse-ld=bfd'], ask: { lto: 'present' },
      expect: { 'toolchain:lto': 'NOT_OBSERVED' } }),
  ]),
  tcRow('tc-clang-lld-lto', 'clang', { flags: ['-O2', '-flto'], link: ['-fuse-ld=lld'], needs: ['lld'], ask: { lto: 'absent', allowedLinkers: ['lld'] },
    expect: { 'toolchain:lto': 'ABSENT', 'toolchain:linker': 'PRESENT' } }),
  tcRow('tc-clang-lld-thinlto', 'clang', { flags: ['-O2', '-flto=thin'], link: ['-fuse-ld=lld'], needs: ['lld'], ask: { lto: 'present' },
    expect: { 'toolchain:lto': 'NOT_OBSERVED' } }),
  // -frecord-gcc-switches leaves the -fltrans witness only when it is on the
  // LINK line, where the ltrans unit is compiled. On the compile lines alone it
  // leaves no .GCC.command.line at all (measured 2026-12-07; the first version
  // of this row expected PRESENT from compile-only switches and read
  // NOT_OBSERVED, which is how that was found).
  tcRow('tc-gcc-lto-switches', 'gcc', { flags: ['-O2', '-flto', '-frecord-gcc-switches'], link: ['-frecord-gcc-switches'], ask: { lto: 'present' },
    expect: { 'toolchain:lto': 'PRESENT' } }),
  tcRow('tc-gcc-lto-switches-compile-only', 'gcc', { flags: ['-O2', '-flto', '-frecord-gcc-switches'], ask: { lto: 'present' },
    expect: { 'toolchain:lto': 'NOT_OBSERVED' } }),
  // A .comment-stripped lld link reads exactly like a GNU ld link.
  tcRow('tc-clang-lld-nocomment', 'clang', { link: ['-fuse-ld=lld'], needs: ['lld'], post: 'remove-comment', ask: { allowedLinkers: ['lld'] },
    expect: { 'toolchain:linker': 'NOT_OBSERVED' } }),
  ...[
    ['aarch64-linux-gnu', 'aarch64', 64, 'lsb'],
    ['riscv64-linux-gnu', 'riscv', 64, 'lsb'],
    ['armv7a-linux-gnueabihf', 'arm', 32, 'lsb'],
    ['i386-linux-gnu', 'i386', 32, 'lsb'],
    ['powerpc64-linux-gnu', 'ppc64', 64, 'msb'],
  ].map(([triple, machine, elfClass, byteOrder]) => tcRow(`tc-target-${machine}`, 'clang', {
    units: [{ src: 'tc_free.c', flags: [`--target=${triple}`, '-O2', '-ffreestanding'] }],
    link: [`--target=${triple}`, '-nostdlib', '-static', '-fuse-ld=lld'], needs: ['lld'],
    ask: { machine, elfClass, byteOrder, allowedLinkers: ['lld'] },
    expect: { 'toolchain:target': 'PRESENT', 'toolchain:linker': 'PRESENT' },
  })),
  tcRow('tc-target-mismatch', 'clang', {
    units: [{ src: 'tc_free.c', flags: ['--target=armv7a-linux-gnueabihf', '-O2', '-ffreestanding'] }],
    link: ['--target=armv7a-linux-gnueabihf', '-nostdlib', '-static', '-fuse-ld=lld'], needs: ['lld'],
    ask: { machine: 'x86_64', elfClass: 64 },
    expect: { 'toolchain:target': 'ABSENT' },
  }),
];

// ── toolchain probe ─────────────────────────────────────────────────────────

export const COMPILERS = {
  clang: process.env.VG_CONF_CLANG || 'clang-18',
  gcc: process.env.VG_CONF_GCC || 'gcc-13',
};

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  return { ok: !r.error && r.status === 0, status: r.status, stdout: r.stdout ?? '', stderr: (r.stderr ?? '') + (r.error ? String(r.error.message) : '') };
}

/**
 * What is installed, by asking it to do the thing rather than by looking for a
 * file. `clang-rt` is a real -fsanitize=address link: libclang-rt-18-dev is a
 * Recommends of the clang-18 package, not a Depends, so clang can be present
 * and its sanitizer runtime absent.
 */
export function probe(scratch) {
  mkdirSync(scratch, { recursive: true });
  const src = join(scratch, 'probe.c');
  writeFileSync(src, 'int main(void) { return 0; }\n');
  const have = {};
  for (const [k, cc] of Object.entries(COMPILERS)) {
    have[k] = run(cc, ['--version']).ok;
    have[`${k}-version`] = have[k] ? run(cc, ['--version']).stdout.split('\n')[0] : null;
  }
  const link = (cc, extra) => run(cc, [src, '-o', join(scratch, 'probe.out'), ...extra]).ok;
  have.lld = have.gcc ? link(COMPILERS.gcc, ['-fuse-ld=lld']) : have.clang ? link(COMPILERS.clang, ['-fuse-ld=lld']) : false;
  have.gold = have.gcc ? link(COMPILERS.gcc, ['-fuse-ld=gold']) : false;
  have['static-libc'] = have.gcc ? link(COMPILERS.gcc, ['-static']) : false;
  have['clang-rt'] = have.clang ? link(COMPILERS.clang, ['-fsanitize=address']) : false;
  have.strip = run('strip', ['--version']).ok;
  have.objcopy = run('objcopy', ['--version']).ok;
  return have;
}

export function missingFor(row, have) {
  const need = [row.cc, ...row.needs];
  if (row.post === 'strip') need.push('strip');
  if (row.post === 'remove-comment') need.push('objcopy');
  return need.filter((n) => !have[n]);
}

/** Build one row into `dir`. Returns `{ ok, path, log }`. */
export function buildRow(row, dir) {
  mkdirSync(dir, { recursive: true });
  const cc = COMPILERS[row.cc];
  const log = [];
  const objs = [];
  for (const [i, u] of row.units.entries()) {
    const srcPath = join(dir, u.src);
    writeFileSync(srcPath, SOURCES[u.src]);
    const obj = join(dir, `${row.name}.${i}.o`);
    const args = [...u.flags, '-c', srcPath, '-o', obj];
    const r = run(cc, args, { cwd: dir });
    log.push({ cmd: [cc, ...args.map((a) => (isAbsolute(a) ? relative(dir, a) || '.' : a))].join(' '), ok: r.ok, stderr: r.stderr.trim().split('\n').slice(0, 3) });
    if (!r.ok) return { ok: false, path: null, log };
    objs.push(obj);
  }
  const out = join(dir, row.name);
  const largs = [...objs, ...row.link, '-o', out];
  const r = run(cc, largs, { cwd: dir });
  log.push({ cmd: [cc, ...largs.map((a) => (isAbsolute(a) ? relative(dir, a) : a))].join(' '), ok: r.ok, stderr: r.stderr.trim().split('\n').slice(0, 3) });
  if (!r.ok) return { ok: false, path: null, log };
  if (row.post === 'strip') {
    const s = run('strip', [out]);
    log.push({ cmd: `strip ${row.name}`, ok: s.ok, stderr: s.stderr.trim().split('\n').slice(0, 2) });
    if (!s.ok) return { ok: false, path: null, log };
  }
  if (row.post === 'remove-comment') {
    const s = run('objcopy', ['--remove-section', '.comment', out]);
    log.push({ cmd: `objcopy --remove-section .comment ${row.name}`, ok: s.ok, stderr: s.stderr.trim().split('\n').slice(0, 2) });
    if (!s.ok) return { ok: false, path: null, log };
  }
  return { ok: true, path: out, log };
}

/** The policy object `applyArtifactPolicy` takes, for one row. */
export function policyFor(row) {
  return {
    require: row.ask.require ?? [],
    forbidStrings: [],
    expectStrings: [],
    stackProtector: row.ask.stackProtector,
    sanitizers: row.ask.sanitizers,
    toolchain: row.ask.toolchain,
  };
}

/**
 * Read one built image back and compare with the row's expectation. A
 * sanitizer named under both `require` and `forbid` in one row carries a
 * two-element expectation, required first.
 */
export function readRow(row, path) {
  const elf = readElf(path);
  const policy = policyFor(row);
  let result;
  if (elf.supported) {
    result = applyArtifactPolicy(elf, policy);
  } else {
    result = applyArtifactPolicy({ supported: false, path, reason: elf.reason }, policy);
  }
  const got = {};
  for (const r of result.records) {
    const key = r.property;
    got[key] = got[key] === undefined ? r.state : [].concat(got[key], r.state);
  }
  const disagreements = [];
  for (const [k, want] of Object.entries(row.expect)) {
    const g = got[k];
    if (JSON.stringify(g) !== JSON.stringify(want)) disagreements.push(`${k}: expected ${JSON.stringify(want)}, read ${JSON.stringify(g)}`);
  }
  return { got, exit: exitCodeFor(result), disagreements, result };
}

// ── command line ────────────────────────────────────────────────────────────

function main(argv) {
  let work = null;
  let only = null;
  let allowMissing = false;
  let jsonOut = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--rows') only = String(argv[++i] ?? '').split(',').filter(Boolean);
    else if (a === '--allow-missing') allowMissing = true;
    else if (a === '--json') jsonOut = argv[++i];
    else if (a === '-h' || a === '--help') {
      process.stdout.write('usage: node configured-fixtures.mjs <workdir> [--rows a,b] [--allow-missing] [--json <file>]\n');
      return EXIT_OK;
    } else if (!work) work = a;
    else { process.stderr.write(`configured-fixtures: unexpected argument ${a}\n`); return EXIT_BUILD; }
  }
  if (!work) { process.stderr.write('configured-fixtures: a workdir is required\n'); return EXIT_BUILD; }
  const abs = resolve(work);
  const rel = relative(COMPILER_DIR, abs);
  if (!rel.startsWith('..') && !isAbsolute(rel)) {
    process.stderr.write(`configured-fixtures: refusing to write under compiler/ (${rel || '.'}); build products do not go in the tracked tree\n`);
    return EXIT_REFUSED;
  }
  const rows = only ? ROWS.filter((r) => only.includes(r.name)) : ROWS;
  if (only && rows.length !== only.length) {
    process.stderr.write(`configured-fixtures: unknown row(s): ${only.filter((n) => !ROWS.some((r) => r.name === n)).join(', ')}\n`);
    return EXIT_BUILD;
  }
  if (existsSync(join(abs, 'bin'))) rmSync(join(abs, 'bin'), { recursive: true, force: true });
  mkdirSync(join(abs, 'bin'), { recursive: true });
  const have = probe(join(abs, 'probe'));
  process.stdout.write(`clang: ${have['clang-version'] ?? 'absent'}\ngcc:   ${have['gcc-version'] ?? 'absent'}\n`);
  process.stdout.write(`lld=${have.lld} gold=${have.gold} static-libc=${have['static-libc']} clang-rt=${have['clang-rt']} strip=${have.strip} objcopy=${have.objcopy}\n\n`);

  const table = [];
  let built = 0; let failed = 0; let skipped = 0; let disagreed = 0;
  for (const row of rows) {
    const miss = missingFor(row, have);
    if (miss.length) {
      skipped += 1;
      table.push({ row: row.name, status: 'missing', missing: miss });
      process.stdout.write(`MISSING  ${row.name.padEnd(28)} needs ${miss.join(', ')}\n`);
      continue;
    }
    const b = buildRow(row, join(abs, 'work', row.name));
    if (!b.ok) {
      failed += 1;
      table.push({ row: row.name, status: 'build-failed', log: b.log });
      process.stdout.write(`FAILED   ${row.name.padEnd(28)} ${b.log[b.log.length - 1].cmd}\n         ${b.log[b.log.length - 1].stderr.join('\n         ')}\n`);
      continue;
    }
    built += 1;
    const dest = join(abs, 'bin', row.name);
    copyFileSync(b.path, dest);
    const r = readRow(row, dest);
    if (r.disagreements.length) disagreed += 1;
    table.push({ row: row.name, group: row.group, cc: row.cc, status: 'built', build: b.log.map((l) => l.cmd), got: r.got, exit: r.exit, disagreements: r.disagreements });
    const gotText = Object.entries(r.got).filter(([k]) => k in row.expect).map(([k, v]) => `${k}=${[].concat(v).join('/')}`).join(' ');
    process.stdout.write(`${r.disagreements.length ? 'DISAGREE' : 'OK      '} ${row.name.padEnd(28)} exit=${r.exit} ${gotText}\n`);
    for (const d of r.disagreements) process.stdout.write(`         ${d}\n`);
  }
  process.stdout.write(`\nrows=${rows.length} built=${built} failed=${failed} missing=${skipped} disagreed=${disagreed}\n`);
  if (jsonOut) {
    writeFileSync(jsonOut, `${JSON.stringify({
      recordType: 'configured-fixtures', schemaVersion: 1,
      toolchain: { clang: have['clang-version'], gcc: have['gcc-version'], lld: have.lld, gold: have.gold, clangRt: have['clang-rt'] },
      counts: { rows: rows.length, built, failed, missing: skipped, disagreed },
      rows: table,
    }, null, 2)}\n`);
  }
  if (failed > 0) return EXIT_BUILD;
  if (skipped > 0 && !allowMissing) {
    process.stderr.write('configured-fixtures: rows are missing a toolchain piece. Not skipping: a matrix with holes reads as agreement.\n');
    return EXIT_BUILD;
  }
  if (disagreed > 0) return EXIT_DISAGREE;
  if (skipped > 0) return EXIT_SKIPPED;
  if (built === 0) return EXIT_SKIPPED;
  return EXIT_OK;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
