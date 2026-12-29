// The machine-code wipe reader: what it puts on the command line, what it takes
// for a difference between two listings, and what it reads from clang-18.
//
// The live half is a set of small sources with the state each function has to
// have. Most of them are there because a reader that looked at the source text
// got them wrong.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { CLANG, CLANGXX, DRIVER_DIR, liveBuildSkipReason, makeScratch } from './helpers.mjs';
import { Listing, asMuchAs, compareBodies, hasItsCall, hasNone, isShorter, sameCodeAs } from '../lib/asm-listing.mjs';
import { IrError, IrModule } from '../lib/ir-text.mjs';
import { UNATTRIBUTED_LOSS, observationArgv, observeWipes, sourceKind } from '../lib/wipe-observation.mjs';

const skip = liveBuildSkipReason();

// ---------------------------------------------------------------------------
// The observation's command line
// ---------------------------------------------------------------------------

test('what writes the caller\'s files is dropped; what changes the code is kept, in order', () => {
  const argv = [
    '-c', '-O2', '-MD', '-MF', 'a.d', '-MT', 'a.o', '-MP', '-MMD', '-MJ', 'a.json', '-save-temps=obj', '-ftime-trace',
    '-Wp,-MD,b.d', '-Xclang', '-dependency-file', '-Xclang', 'c.d', '-Xclang', '-opt-record-file', '-Xclang', 'rec.yml', '-Xclang', '-stats-file=st.json',
    '-mllvm', '-info-output-file=iof.txt', '-fpass-plugin=x.so', '-mllvm', '-enable-dse=0', '-Xclang', '-O1',
    '-include', 'pre.h', '-DN=1', 'a.c', 'b.c', 'lib.o', '-lm', '-Iinc', '-o', 'a.o',
  ];
  const got = observationArgv(argv, 'a.c');
  assert.deepEqual(got.argv, [
    '-c', '-O2', '-fpass-plugin=x.so', '-mllvm', '-enable-dse=0', '-Xclang', '-O1', '-include', 'pre.h', '-DN=1', 'a.c', '-lm', '-Iinc', '-o', 'a.o',
  ]);
  assert.equal(got.found, true);
  assert.equal(got.complete, true);
});

test('flags can be appended: a source after -- is moved in front of nothing', () => {
  const got = observationArgv(['-O2', '-c', '--', '-odd.c'], '-odd.c');
  assert.deepEqual(got.argv, ['-O2', '-c', './-odd.c']);
});

test('-flto is seen, and the last of -flto and -fno-lto wins', () => {
  assert.equal(observationArgv(['-flto=thin', 'a.c'], 'a.c').lto, true);
  assert.equal(observationArgv(['-flto', '-fno-lto', 'a.c'], 'a.c').lto, false);
  assert.equal(observationArgv(['-flto-jobs=4', 'a.c'], 'a.c').lto, false);
});

test('a response file is read, and one that cannot be read is said', (t) => {
  const dir = makeScratch('wo-rsp');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'x.rsp'), '-O2 -MD a.c\n');
  assert.deepEqual(observationArgv(['@x.rsp', '-c'], 'a.c', { cwd: dir }).argv, ['-O2', 'a.c', '-c']);
  assert.equal(observationArgv(['@gone.rsp', 'a.c'], 'a.c', { cwd: dir }).complete, false);
});

test('what kind of input it is: -x decides, then the extension', () => {
  assert.deepEqual(
    [['a.c'], ['a.s'], ['a.S'], ['a.ll'], ['a.bc'], ['a.h'], ['-'], ['a.S', 'c'], ['a.c', 'assembler-with-cpp'], ['a.c', 'ir'], ['a.h', 'c++-header'], ['a.c', 'none']]
      .map(([s, x]) => sourceKind(s, x)),
    ['code', 'assembly', 'assembly', 'ir', 'ir', 'header', 'stdin', 'code', 'assembly', 'ir', 'header', 'code'],
  );
});

test('inputs nothing can be taken out of are answered without running a compiler', () => {
  const ask = (source, argv = [source]) => observeWipes({ compiler: 'no-such-compiler', compilerArgv: argv, source });
  assert.deepEqual([ask('a.s').state, ask('a.s').observationBuilds], ['NOT_APPLICABLE', 0]);
  assert.deepEqual([ask('a.ll').state, ask('a.ll').observationBuilds], ['NOT_OBSERVED', 0]);
  assert.deepEqual([ask('-').state, ask('-').observationBuilds], ['NOT_OBSERVED', 0]);
  assert.match(ask('not-there.c').reason, /ENOENT/);
});

test('a compiler that cannot be run is NOT_OBSERVED, never a verdict', (t) => {
  const dir = makeScratch('wo-nocc');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'a.c'), 'void f(void) { char key[8]; use(key); memset(key, 0, 8); }\n');
  const got = observeWipes({ compiler: join(dir, 'no-such-compiler'), compilerArgv: ['a.c'], source: 'a.c', cwd: dir, scratchRoot: dir });
  assert.equal(got.state, 'NOT_OBSERVED');
  assert.match(got.reason, /ENOENT/);
  assert.deepEqual(readdirSync(dir), ['a.c'], 'and its scratch directory is gone');
});

// ---------------------------------------------------------------------------
// Two listings of one function
// ---------------------------------------------------------------------------

const fn = (name, body) => `\t.type\t${name},@function\n${name}:\n${body}\tretq\n.Lfunc_end0:\n\t.size\t${name}, .Lfunc_end0-${name}\n`;
const CONTROL = `${fn('vgctl_control', `\txorps\t%xmm0, %xmm0\n${[0, 16, 32, 48].map((n) => `\tmovups\t%xmm0, ${n}(%rsp)\n`).join('')}`)}${fn('vgctl_control_call', '\tcallq\tmemset@PLT\n')}`;
const listing = (body, { more = '', control = CONTROL, triple = 'x86_64-pc-linux-gnu', aliases = new Map() } = {}) => new Listing(`\t.text\n${fn('f', body)}${more}${control}`, { triple, functions: new Map([['f', {}]]), aliases });
const STATEMENT = { length: 32, kind: 'memset', callee: null, volatile: false, indirect: false };
const zeros = (n, at = 0) => `\txorps\t%xmm0, %xmm0\n${Array.from({ length: n / 16 }, (_, i) => `\tmovups\t%xmm0, ${at + 16 * i}(%rsp)\n`).join('')}`;
const compared = (kept, taken, { statement = STATEMENT, ...opts } = {}) => compareBodies(listing(kept, opts), listing(taken, opts), 'f', statement);

test('a frame that moved is a difference, and not a clear', () => {
  const at = (offset, more = '') => `\tsubq\t$${offset + 8}, %rsp\n\tmovq\t$0, ${offset}(%rsp)\n${more}\taddq\t$${offset + 8}, %rsp\n`;
  const moved = compared(at(24), at(16));
  assert.deepEqual([moved.same, moved.bytes, moved.calls, hasNone(moved)], [false, 0, 0, true]);
  assert.equal(compared(at(24, '\tmovq\t$0, 32(%rsp)\n'), at(16)).bytes, 8, 'the same move, and one zero write more');
});

test('the call that clears all of it is there, whatever stores are beside it where the memory is read', () => {
  const gain = (body) => compared(body, '\tnop\n');
  const call = (n) => gain(`\tmovl\t$${n}, %edx\n\txorl\t%esi, %esi\n\tcallq\tmemset@PLT\n`);
  const beside = gain(`\tmovl\t$32, %edx\n\tcallq\tmemset@PLT\n${zeros(16)}`);
  assert.deepEqual([hasItsCall(call(32), beside, STATEMENT), asMuchAs(call(32), beside, STATEMENT)], [true, false]);
  assert.equal(hasItsCall(call(24), beside, STATEMENT), false, 'a call with another length');
  assert.equal(hasItsCall(gain(zeros(32)), beside, STATEMENT), false, 'no call');
  const twice = gain('\tmovl\t$32, %edx\n\tcallq\tmemset@PLT\n\tmovl\t$32, %edx\n\tcallq\tmemset@PLT\n');
  assert.equal(hasItsCall(call(32), twice, STATEMENT), false, 'one of two is gone');
  assert.equal(hasItsCall(call(32), beside, { ...STATEMENT, length: null }), false, 'a length only the program knows');
});

test('code under the name of an alias, and code of no function the IR has', () => {
  const marker = '\t#VGW7.\n';
  const under = (name, aliases) => listing('\tnop\n', { more: fn(name, marker), aliases });
  const known = under('exported', new Map([['exported', 'f2']]));
  assert.deepEqual([known.marks('f2').has(7), known.functions.has('exported')], [true, false]);
  assert.deepEqual([...under('f.cold', new Map()).strays], [], 'a part of f');
  assert.deepEqual([...under('other', new Map()).strays], [7]);
});

test('the shipped code has to have as much of a clear as the code in which something reads the memory', () => {
  const gain = (body) => compared(body, '\tnop\n');
  const call = (n) => `\tmovl\t$${n}, %edx\n\tcallq\tmemset@PLT\n`;
  assert.equal(asMuchAs(gain(zeros(32)), gain(zeros(32)), STATEMENT), true);
  assert.equal(asMuchAs(gain(zeros(16)), gain(zeros(32)), STATEMENT), false);
  assert.equal(asMuchAs(gain('\tleaq\t(%rsp), %rax\n'), gain('\tleaq\t(%rsp), %rax\n'), STATEMENT), false, 'no zeros on either side is no evidence');
  const long = { ...STATEMENT, length: 4608 };
  // The frame's size, an offset and what a directive says are not lengths.
  const frame = (n) => gain(`\tsubq\t$${n}, %rsp\n\taddq\t$${n}, %rdi\n\t.cfi_def_cfa_offset ${n}\n\tmovq\t%rax, ${n}(%rsp)\n\tcallq\tmemset@PLT\n`);
  assert.deepEqual(frame(136).numbers, []);
  const labels = Array.from({ length: 12 }, (_, i) => `\tmovl\t$.L.str.${i}, %edi\n`).join('');
  assert.deepEqual(compared(`${labels}\tcallq\tmemset@PLT\n`, '').numbers, []);
  assert.deepEqual(gain('\tmovl\t$512, %edx\n\tcallq\tuse@PLT\n\tmovl\t$32, %edx\n\tcallq\tmemset@PLT\n').numbers, [32], 'only what is set up for the clear');
  assert.equal(asMuchAs(frame(72), frame(136), { ...long, length: null }), true);
  assert.equal(asMuchAs(gain(call(4096)), gain(call(4608)), long), false, 'the call is there and clears less');
  assert.equal(asMuchAs(gain(call(4096)), gain(call(4608)), { ...long, length: null }), false);
  assert.equal(asMuchAs(gain(call(4608)), gain(call(4608)), long), true);
  assert.equal(asMuchAs(gain(call(32)), gain(call(32) + call(32)), STATEMENT), false, 'one of the two places it went to is gone');
  assert.deepEqual([zeros(16), zeros(32), call(24), call(32)].map((b) => isShorter(gain(b), gain(call(32)), STATEMENT)), [true, false, true, false], 'all of it in stores is as much as the call');
  // Where zeros are not read, every instruction of the clear has to be there.
  const [store, two] = [gain('\tsb\tzero, 0(a0)\n'), gain('\tsb\tzero, 0(a0)\n\tsw\tzero, 4(a0)\n')];
  assert.deepEqual([sameCodeAs(two, two), sameCodeAs(two, store), sameCodeAs(store, two)], [true, true, false]);
  // Where the clear goes on from other zero stores, taking it out can bring some of those back.
  const instead = compared(call(4608), zeros(32));
  assert.deepEqual([instead.calls, instead.bytes], [1, -32]);
  assert.equal(asMuchAs(instead, instead, long), true);
});

test('a length set after the call, and a clear of a length nobody knows', () => {
  const after = (triple) => compareBodies(...['\tjal\tmemset\n\tdaddiu\t$6, $zero, 512\n', ''].map((b) => listing(b, { triple })), 'f', STATEMENT).numbers;
  assert.deepEqual([after('mips64-linux-gnu'), after('riscv64-linux-gnu')], [[512], []]);
  const rep = compared('\txorl\t%eax, %eax\n\trep;stosq\t%rax, %es:(%rdi)\n', '');
  assert.deepEqual([rep.calls, rep.bytes], [1, 0]);
});

test('only the exact name of a clearing function is a call that clears', () => {
  const calls = (name) => compared(`\tcallq\t${name}@PLT\n`, '').calls;
  assert.deepEqual(['memset', 'explicit_bzero', '__explicit_bzero_chk', 'OPENSSL_cleanse', '__asan_memset'].map(calls), [1, 1, 1, 1, 1]);
  assert.deepEqual(['safe_free', 'wiper', 'fini', 'sha_finish', 'my_memset', 'memset_s_wrapper', 'secure_wipe'].map(calls), [0, 0, 0, 0, 0, 0, 0]);
  assert.equal(compared('\tcallq\tunit_clear@PLT\n', '', { statement: { ...STATEMENT, callee: 'unit_clear' } }).calls, 1, 'the function the statement itself calls');
  assert.equal(compared('\tcallq\t*memset_v(%rip)\n', '').calls, 0, 'an indirect call is one only for a statement that is an indirect call');
  assert.equal(compared('\tcallq\t*memset_v(%rip)\n', '', { statement: { ...STATEMENT, indirect: true } }).calls, 1);
});

test('local labels and constants are compared by what they are, not by their numbers', () => {
  const body = (n, value = '') => `\tje\t.LBB0_${n}\n\tleaq\t.L.str.${n}(%rip), %rdi\n\tmovaps\t.LCPI0_${n}(%rip), %xmm1${value}\n.LBB0_${n}:\n`;
  const constant = (n, value) => `.LCPI0_${n}:\n\t.quad\t${value}\n\t.text\n`;
  const same = (a, b, moreA = '', moreB = '') => compareBodies(listing(a, { more: moreA }), listing(b, { more: moreB }), 'f', STATEMENT).same;
  assert.equal(same(body(1), body(7)), true);
  assert.equal(same(body(1), `${body(1)}\tnop\n`), false);
  assert.equal(same(body(1), body(7), constant(1, 5), constant(7, 5)), true);
  assert.equal(same(body(1), body(7), constant(1, 5), constant(7, 6)), false);
});

test('what the compiler split off a function still belongs to it', () => {
  const cold = listing('\tjmp\tf.cold.1\n', { more: fn('f.cold.1', zeros(32)) });
  assert.equal(compareBodies(cold, listing('\tjmp\tf.cold.1\n', { more: fn('f.cold.1', '') }), 'f', STATEMENT).bytes, 32);
});

test('a function of which only versions for one argument each are left is there, whichever of them came first', () => {
  const ir = { triple: 'x86_64-pc-linux-gnu', functions: new Map([['f', {}], ['one', {}]]), aliases: new Map() };
  const made = (...bodies) => new Listing(`\t.text\n${fn('f', bodies.map((_, i) => `\tcallq\tone.specialized.${i + 1}\n`).join(''))}${bodies.map((b, i) => fn(`one.specialized.${i + 1}`, b)).join('')}${CONTROL}`, ir);
  const [a, b] = [zeros(32), '\tnop\n'];
  const [x, y] = [made(a, b), made(b, a)];
  assert.ok(x.functions.has('one') && !x.functions.has('two'));
  assert.equal(x.text('one'), y.text('one'));
  assert.equal(x.text('f'), y.text('f'));
  assert.equal(x.mentions('f', 'one'), 2);
  assert.deepEqual([x.clears('one').bytes, made(b, b).clears('one').bytes], [32, 0]);
});

test('a target whose zero stores are not read is not said to have none', () => {
  const arm = { triple: 'riscv64-unknown-elf', control: CONTROL };
  const l = listing('', arm);
  assert.deepEqual([l.reads, l.control], [{ inline: false, call: true }, true]);
  assert.equal(listing('', { control: fn('vgctl_control', '\tnop\n') }).control, false);
  const aarch64 = (body) => compareBodies(...[body, ''].map((b) => listing(b, { triple: 'aarch64-linux-gnu', control: fn('vgctl_control', '\tstp\txzr, xzr, [sp]\n\tstp\txzr, xzr, [sp, #16]\n\tmovi\tv0.2d, #0000000000000000\n\tstp\tq0, q0, [sp]\n') })), 'f', STATEMENT).bytes;
  assert.equal(aarch64('\tstp\txzr, xzr, [sp, #8]\n\tstr\twzr, [sp]\n\tstrb\twzr, [sp, #4]\n'), 21);
  assert.equal(aarch64('\tmovi\tv1.2d, #0000000000000000\n\tstr\tq1, [x0]\n'), 16);
  assert.equal(aarch64('\tmovi\tv1.2d, #0000000000000000\n\tldr\tq1, [x1]\n\tstr\tq1, [x0]\n'), 0, 'the register has another value by then');
  assert.equal(aarch64('\tstp\tx19, xzr, [sp]\n\tldr\txzr, [sp]\n'), 0);
});

test('whether a function has anything on the stack is read from its code', () => {
  const uses = (body, o) => listing(body, o).usesStack('f');
  const prologue = '\t.cfi_startproc\n\tpushq\t%rbp\n\t.cfi_offset %rbp, -16\n\tmovq\t%rsp, %rbp\n\tpushq\t%rbx\n\tsubq\t$8, %rsp\n';
  const epilogue = '\taddq\t$8, %rsp\n\tpopq\t%rbx\n\tpopq\t%rbp\n\tretq\n';
  for (const none of ['', '\tmovq\t%rax, (%rdi)\n', '\tcallq\tget@PLT\n', '\tmovq\t%rbp, %rsp\n', '\tleaq\t8(%rbx), %rdi\n']) assert.equal(uses(prologue + none + epilogue), false, none);
  for (const some of [
    '\tmovaps\t%xmm1, (%rsp)\n', '\tmovq\t%rax, -24(%rsp) # 8-byte Spill\n', '\tmovb\t%al, 16(%rsp,%rcx,4)\n', '\tmovl\t%ecx, -4(%rbp)\n', '\tmovups\t(%rsp), %xmm0\n',
    // An address that is taken, an argument that is pushed, a mask behind the operand, a canary or a thread-local stack.
    '\tleaq\t32(%rsp), %rdi\n', '\tmovq\t%rsp, %rdi\n', '\tpushq\t%rax\n', '\tpushq\t8(%rdi)\n', '\tvmovdqu64\t%ymm0, -128(%rsp) {%k1}\n', '\tmovq\t%fs:40, %rax\n', '\tcallq\tOUTLINED_FUNCTION_0\n',
  ]) assert.equal(uses(prologue + some + epilogue), true, some);
  assert.equal(uses('\tsubq\t$40, %rsp\n\tcallq\tget@PLT\n\taddq\t$40, %rsp\n\tretq\n'), true, 'more than it takes to align the stack');
  assert.equal(uses('\tpushq\t%rdi\n\tcallq\tget@PLT\n'), true, 'not a register a prologue saves');
  assert.equal(listing('').usesStack('gone'), true, 'nothing to read is no answer');
  assert.equal(uses('\tpush\trbx\n\tmov\tqword ptr [rsp + 8], rax\n'), true);
  assert.equal(uses('\tret\n', { triple: 'aarch64-linux-gnu' }), true, 'read on x86 only');
});

// ---------------------------------------------------------------------------
// The IR
// ---------------------------------------------------------------------------

test('IR that is not as expected is an error, not an empty function', () => {
  const parse = (body) => { const ir = new IrModule(`source_filename = "a.c"\ntarget triple = "x"\n\ndefine void @f(ptr %p) {\n${body}\n}\n`); return ir.functions.get('f').body.length; };
  assert.equal(parse('  store i8 0, ptr %p\n  ret void'), 2);
  assert.throws(() => new IrModule('define void @f(ptr %p) {\n  ret void\n'), IrError);
  assert.throws(() => new IrModule('module asm\n'), IrError);
});

test('a barrier counts in a called function too, when every way through it comes to it', () => {
  const show = 'call void asm sideeffect "", "r,~{memory}"(ptr %p)';
  const ir = new IrModule(`source_filename = "a.c"
target triple = "x"

define void @always(ptr %p) {
  ${show}
  ret void
}

define void @through(ptr %p) {
  call void @always(ptr %p)
  ret void
}

define void @sometimes(ptr %p, i1 %c) {
  br i1 %c, label %a, label %b

a:
  ${show}
  br label %b

b:
  ret void
}

define void @other(ptr %p, ptr %q) {
  call void @always(ptr %q)
  ret void
}

define void @f(ptr %key, ptr %q) {
  ${show.replace('%p', '%key')}
  call void @always(ptr %key)
  call void @through(ptr %key)
  call void @sometimes(ptr %key, i1 true)
  call void @other(ptr %key, ptr %q)
  ret void
}
`);
  const f = ir.functions.get('f');
  const guards = [0, 1, 2, 3, 4].map((i) => ir.does(f, i, { roots: [{ kind: 'param', name: '%key' }], steps: null }).guards);
  assert.deepEqual(guards, [true, true, true, false, false]);
});

// ---------------------------------------------------------------------------
// Against clang-18
// ---------------------------------------------------------------------------

const HEAD = `#include <string.h>
#include <stdlib.h>
extern void fill(void *); extern int use(const void *);
struct ctx { unsigned h[8]; unsigned char key[64]; };
`;

function observer(t, label = 'wo-live') {
  const dir = makeScratch(label);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const see = (source, { flags = ['-O2'], name = 'a.c', head = HEAD, ...rest } = {}) => {
    writeFileSync(join(dir, name), head + source);
    const cxx = name.endsWith('.cpp');
    return observeWipes({
      compiler: cxx ? CLANGXX : CLANG, compilerArgv: [...flags, '-c', name], source: name, cwd: dir, scratchRoot: join(dir, 'work'), ...rest,
    });
  };
  return Object.assign(see, { dir });
}
/** function -> the states of its spans, in the order of their lines. */
const states = (r) => Object.fromEntries(r.units.map((u) => [u.function, u.spans.map((s) => s.state).join(' ')]));
const spansOf = (r, name) => r.units.filter((u) => u.function === name).flatMap((u) => u.spans);
// Small locals can be in registers, and then a clear of them that is gone is no
// loss. In this syntax that is not read, so the other reasons are what is left.
const IN_MEMORY_FOR_ALL_THAT_IS_READ = ['-O2', '-masm=intel'];
const CXX = '#include <cstring>\n#include <cstdlib>\nextern void fill(void *) noexcept; extern int use(const void *) noexcept;\n';

test('one deleted statement among several is the one reported', { skip }, (t) => {
  const see = observer(t);
  const src = `int f(void) {
  unsigned char *key = malloc(32), *token = malloc(32);
  fill(key); fill(token); use(key); use(token);
  memset(key, 0, 32);
  free(key);
  explicit_bzero(token, 32);
  free(token);
  return 1;
}
`;
  const r = see(src);
  assert.equal(r.state, 'LOST');
  assert.deepEqual(spansOf(r, 'f').map((s) => [s.line - HEAD.split('\n').length + 1, s.state]), [[4, 'LOST'], [6, 'PRESENT']]);
  assert.match(r.reason, /^line 8 \(f\): the machine code is the same with and without this statement/);
  assert.equal(r.controlHeld, true);
  assert.equal(see(src, { extraFlags: ['-O0'] }).state, 'PRESENT', 'extraFlags come after the caller\'s');
  // Two calls of a function LLVM knows: the one with a length it can check is deleted.
  const checked = see(`static inline void wipe(void *p, size_t n) { __builtin___memset_chk(p, 0, n, __builtin_object_size(p, 0)); }
void f(size_t n) { unsigned char key[32], token[32]; fill(key); fill(token); use(key); use(token); wipe(key, 32); wipe(token, n); }
`);
  assert.deepEqual(states(checked), { f: 'LOST PRESENT' });
});

test('a clear lost where its function was inlined is lost, although the function keeps its own copy', { skip }, (t) => {
  const see = observer(t);
  const r = see(`extern void init(struct ctx *, const void *); extern void block(struct ctx *);
void mac_final(struct ctx *key, unsigned char *out) { block(key); memcpy(out, key->h, 32); memset(key, 0, sizeof *key); }
void mac(const void *k, unsigned char *out) { struct ctx c; init(&c, k); mac_final(&c, out); }
static inline void done(struct ctx *key, unsigned char *out) { block(key); memcpy(out, key->h, 32); memset(key, 0, sizeof *key); }
void one(const void *k, unsigned char *out) { struct ctx c; init(&c, k); done(&c, out); }
void two(struct ctx *c, unsigned char *out) { done(c, out); }
`);
  assert.deepEqual(states(r), { mac_final: 'PRESENT', mac: 'LOST', one: 'LOST', two: 'PRESENT' });
  assert.deepEqual(spansOf(r, 'mac').map((s) => s.from), [['mac_final']]);
  assert.match(r.reason, /\(mac, inlined from mac_final\)/);

  // A function that is called and not inlined can lose the whole call.
  const called = see(`static __attribute__((noinline)) void scrub(void *p, size_t n) { memset(p, 0, n); }
void once(void) { unsigned char key[64]; fill(key); use(key); scrub(key, 64); }
void kept(unsigned char *key) { use(key); scrub(key, 64); }
int two_calls(void) { unsigned char key[64]; fill(key); int r = use(key); scrub(key, 64); { unsigned char key[64]; fill(key); r += use(key); scrub(key, 64); } return r; }
`);
  assert.deepEqual(states(called), { scrub: 'PRESENT', once: 'LOST', two_calls: 'NOT_OBSERVED' });
  // An unrolled loop has more calls than the source has: with the last one gone there are still two.
  const unrolled = see(`static __attribute__((noinline)) void scrub(void *p, size_t n) { memset(p, 0, n); }
int rounds(size_t len) { int r = 0; for (int k = 0; k < 3; k++) { unsigned char key[len]; fill(key); r += use(key); scrub(key, len); } return r; }
`);
  assert.deepEqual(states(unrolled), { scrub: 'PRESENT', rounds: 'NOT_OBSERVED' });
  assert.match(unrolled.reason, /there are more calls of the function it is in/);
  const cpp = see(`struct Key { unsigned char key[32]; Key() { fill(key); } ~Key() { std::memset(key, 0, sizeof key); } };
void handle() { Key k; use(k.key); }
void handle2(Key *h) { h->~Key(); use(h->key); }
`, { name: 'a.cpp', head: CXX });
  assert.deepEqual(states(cpp), { handle: 'LOST', handle2: 'PRESENT' });
});

test('a clear of which only a part is left is a loss', { skip }, (t) => {
  const r = observer(t)(`struct req { unsigned char key[32]; int rc; };
struct big { unsigned char out[4096]; unsigned char key[512]; };
int bytes(int *rc) { struct req key; fill(&key); use(&key); memset(&key, 0, sizeof key); *rc = key.rc; return 0; }
void call(unsigned char *out) { struct big key; fill(&key); use(&key); memset(&key, 0, sizeof key); memcpy(out, key.out, 4096); }
void whole(struct big *key) { memset(key, 0, sizeof *key); }
`);
  assert.deepEqual(states(r), { bytes: 'LOST', call: 'LOST', whole: 'PRESENT' });
  assert.match(spansOf(r, 'bytes')[0].reason, /cut short: 4 bytes of it are written, \d+ when/);
  assert.match(spansOf(r, 'call')[0].reason, /cut short: it does not have its 4608 bytes/);
  // Of an object nobody calls secret, the same is said, and not that all of it is gone.
  const other = observer(t)(`struct req { unsigned char in[32]; int rc; };
int bytes(int *rc) { struct req r; fill(&r); use(&r); memset(&r, 0, sizeof r); *rc = r.rc; return 0; }
`);
  assert.deepEqual(states(other), { bytes: 'NOT_OBSERVED' });
  assert.match(spansOf(other, 'bytes')[0].reason, /cut short: 4 bytes of it are written, .*; its target is not known to be secret; name the function/);
});

test('a later clear excuses a deleted one only when it clears the same object', { skip }, (t) => {
  const r = observer(t)(`extern unsigned char *derive(int); extern int flag;
static void vwipe(void *p, unsigned n) { volatile unsigned char *q = p; while (n--) *q++ = 0; }
void rotate(void) { unsigned char *key = malloc(32); fill(key); use(key); memset(key, 0, 32); free(key);
  key = malloc(32); fill(key); use(key); explicit_bzero(key, 32); free(key); }
void rekey(int n) { unsigned char *key = derive(n); use(key); memset(key, 0, 32); free(key);
  key = derive(n + 1); use(key); explicit_bzero(key, 32); free(key); }
void again(void) { unsigned char key[32]; fill(key); use(key); memset(key, 0, 32);
  vwipe(key, 32); }
void again_long(void) { unsigned char key[256]; fill(key); use(key); memset(key, 0, 256);
  vwipe(key, 256); }
void shorter(void) { unsigned char key[32]; fill(key); use(key); memset(key, 0, 32);
  vwipe(key, 16); }
void shorter_after(int c) { unsigned char key[32]; fill(key); use(key); memset(key, 0, 32); if (c) flag = 1;
  vwipe(key, 16); }
void sometimes(int c) { unsigned char key[32]; fill(key); use(key); memset(key, 0, 32);
  if (c) vwipe(key, 32); }
`);
  // The line of the clears vwipe() was inlined for is its own, above the others.
  assert.deepEqual(states(r), {
    rotate: 'LOST PRESENT', rekey: 'LOST PRESENT', again: 'PRESENT NOT_APPLICABLE', again_long: 'PRESENT NOT_APPLICABLE', shorter: 'PRESENT NOT_OBSERVED', shorter_after: 'PRESENT NOT_OBSERVED', sometimes: 'PRESENT LOST',
  });
});

test('of clears of one object in a row, deleted together, one loss is reported', { skip }, (t) => {
  const see = observer(t);
  const r = see(`void twice(void) { unsigned char key[32]; fill(key); use(key); memset(key, 0, 32);
  memset(key, 0, 32); }
void pattern(void) { unsigned char key[32]; fill(key); use(key); memset(key, 0, 32);
  memset(key, 0xff, 32);
  memset(key, 0, 32); }
void param(unsigned char *key) { use(key); memset(key, 0, 32);
  memset(key, 0, 32); }
`);
  assert.deepEqual(states(r), { twice: 'NOT_APPLICABLE LOST', pattern: 'NOT_APPLICABLE LOST', param: 'NOT_APPLICABLE PRESENT' });
  const cpp = see(`struct Key { unsigned char key[32]; void wipe() { std::memset(key, 0, sizeof key); } ~Key() { wipe(); } };
void f() { Key k; fill(k.key); use(k.key); k.wipe(); }
`, { name: 'a.cpp', head: CXX });
  assert.equal(cpp.state, 'LOST');
  // Two rows of one object, and one of another that is written again: only the first is lost.
  const mixed = see(`void f(const unsigned char *in) { unsigned char key[32], token[32]; fill(token); use(token); fill(key); use(key); memset(token, 0, 32); memcpy(token, in, 32); use(token);
  if (in[0]) goto out;
  memset(key, 0, 32);
out:
  memset(key, 0, 32); }
`);
  assert.deepEqual(states(mixed), { f: 'NOT_APPLICABLE NOT_APPLICABLE LOST' });
  // At -O1 the last of these is there and the first is not, although taking either out changes the code.
  const freed = see(`void f(void) { unsigned char *key = malloc(64); if (!key) return; fill(key); use(key); memset(key, 0, 64);
  memset(key, 0xff, 64);
  memset(key, 0, 64); free(key); }
`, { flags: ['-O1'] });
  assert.deepEqual(states(freed), { f: 'NOT_OBSERVED PRESENT' });
  // At the ends of two paths, where at -O1 the clears are merged before they are deleted.
  const early = `int f(int n) { unsigned char key[64]; fill(key);
  if (use(key) == 12345) { memset(key, 0, sizeof key); return 1; }
  use(0);
  memset(key, 0, sizeof key);
  return n; }
`;
  for (const flag of ['-O1', '-O2']) assert.equal(see(early, { flags: [flag] }).state, 'LOST', flag);
  const doubled = early.replaceAll('memset(key, 0, sizeof key);', '$& $&');
  for (const flag of ['-O1', '-O2']) assert.equal(see(doubled, { flags: [flag] }).state, 'LOST', `${flag}, each written twice`);
  assert.deepEqual(states(see(early.replaceAll('memset(key, 0,', 'explicit_bzero(key,'))), { f: 'PRESENT PRESENT' });
  // Before free() they are there as one piece of code, and each alone would have been deleted. That is not found out, and is not called a loss.
  const both = see(`int f(int n) { unsigned char *key = malloc(64); if (!key) return -1; fill(key);
  if (use(key) == 5) { memset(key, 0, 64); free(key); return 1; }
  use(0); memset(key, 0, 64); free(key); return n; }
`, { flags: ['-O1'] });
  assert.deepEqual(states(both), { f: 'NOT_OBSERVED NOT_OBSERVED' });
});

test('a lost clear is found whatever the source around it looks like', { skip }, (t) => {
  const see = observer(t);
  writeFileSync(join(see.dir, 'zap.h'), 'static inline void clear_buffer(void *p, size_t n) { memset(p, 0, n); }\n');
  const r = see(`#define ZAP(b) memset((b), 0, sizeof (b))
#include "zap.h"
struct k { unsigned char b[32]; };
int open_brace(int x) {
#if 0
  if (use(0)) {
#endif
  if (use(&x)) {
    x++;
  }
  return x;
}
int after_it(void) { unsigned char key[32]; fill(key); use(key); memset(key, 0, sizeof key); return 1; }
int old_style(n)
  int n;
{ unsigned char key[32]; fill(key); memset(key, 0, sizeof key); return n; }
void macro_kept(void) { unsigned char key[32]; fill(key); memset(key, 0, sizeof key); use(key); }
void macro(void) { unsigned char key[32]; fill(key); use(key); ZAP(key); }
void header(void) { unsigned char key[32]; fill(key); use(key); clear_buffer(key, sizeof key); }
void loop(void) { unsigned char key[32]; fill(key); use(key); unsigned char *p = key; size_t n = sizeof key; while (n > 0) { *p = 0; p++; n--; } }
void literal(void) { struct k key; fill(key.b); use(key.b); key = (struct k){0}; }
int comma(void) { unsigned char key[32]; fill(key); use(key); return memset(key, 0, 32), 0; }
#define DEFINE(n) void n(void) { unsigned char key[32]; fill(key); use(key); memset(key, 0, 32); }
DEFINE(made)
`);
  const lost = 'LOST';
  assert.deepEqual(states(r), { after_it: lost, old_style: lost, macro_kept: 'PRESENT', macro: lost, header: lost, loop: lost, literal: 'NOT_APPLICABLE LOST', comma: lost, made: lost });

  const cpp = see(`#include <array>
#include <algorithm>
class Session { public: Session() : id_{0}, live_{false} { unsigned char seed[32]; fill(seed); id_ = use(seed); std::memset(seed, 0, sizeof seed); }
  int id() const { return id_; } private: int id_; bool live_; };
int in_header() { Session s; return s.id(); }
struct S { int n; int m; S(); };
S::S() : n{0}, m{1} { unsigned char key[32]; fill(key); n = use(key); std::memset(key, 0, sizeof key); }
struct Key { unsigned char key[32]; };
struct Deleter { void operator()(Key *key) const { std::memset(key, 0, sizeof *key); std::free(key); } };
int call_operator() { Key *k = (Key *)std::malloc(sizeof(Key)); fill(k->key); int r = use(k->key); Deleter{}(k); return r; }
static auto check = [](int x) { unsigned char key[32]; fill(key); int r = use(key); std::memset(key, 0, sizeof key); return r + x; };
int lambda(int x) { return check(x); }
void range_for() { unsigned char key[32]; fill(key); use(key); for (auto &b : key) b = 0; }
void std_fill() { std::array<unsigned char, 32> key; fill(key.data()); use(key.data()); std::fill(key.begin(), key.end(), (unsigned char)0); }
void braces() { std::array<unsigned char, 32> key; fill(key.data()); use(key.data()); key = {}; }
void reference() { Key &session = *(Key *)std::malloc(sizeof(Key)); fill(session.key); use(session.key); std::memset(&session, 0, sizeof session); std::free(&session); }
struct A { unsigned char key[32]; void reset() { std::memset(key, 0, sizeof key); } };
extern "C" void reset(int *p) { *p = 3; }
void member() { A a; fill(a.key); use(a.key); a.reset(); use(a.key); }
void array_delete() { unsigned char *key = new unsigned char[32]; fill(key); use(key); std::memset(key, 0, 32); delete[] key; }
`, { name: 'a.cpp', head: CXX });
  assert.deepEqual(states(cpp), {
    in_header: lost, S: lost, call_operator: lost, lambda: lost, range_for: lost, std_fill: lost, braces: 'NOT_APPLICABLE LOST', reference: lost, member: 'PRESENT', array_delete: lost,
  });
});

test('a name that looks like a clear is no evidence of one', { skip }, (t) => {
  const see = observer(t);
  const r = see(`extern void safe_free(void *); extern int wiper_motor_start(int); extern void swipe_left(int *); extern void secure_wipe(void *, size_t);
void f(void) { unsigned char *key = malloc(32); fill(key); use(key); safe_free(key); }
int drive(int x) { swipe_left(&x); return wiper_motor_start(x); }
void g(void) { unsigned char key[32]; fill(key); use(key); secure_wipe(key, 32); }
`);
  assert.deepEqual([r.state, r.units, r.observationBuilds], ['ABSENT', [], 1]);
  assert.match(r.reason, /generated no zero write/);
  const few = see(`void text(char *p, int n) { while (n--) { p += use(p); *p = 0; } }
void fields(unsigned char *key, int *n) { key[0] = 0; key[1] = 0; *n = 0; }
void walk(struct ctx *key, int n) { for (int i = 0; i < n; i++) key[i].h[0] = 0; }
static void put(short *out, const char *s, int n) { for (int i = 0; i < n; i++) out[i] = s[i]; }
void empty(short *out, int n) { put(out, "", n); }
void load(unsigned char *key) { static const unsigned char iv[16] = { 1, 2, 3 }; memcpy(key, iv, 16); }
void part(void) { unsigned char key[32]; fill(key); key[0] = 0; key[1] = 0; use(key); }
`);
  assert.deepEqual([few.state, few.units], ['ABSENT', []], 'the end of a text, two elements, a field of each element, an empty string, a copy of a constant, a part of an array');
  const all = see('void a(unsigned char *key) { use(key); key[0] = 0; key[1] = 0; key[2] = 0; key[3] = 0; }\nvoid b(void) { unsigned char key[2]; fill(key); use(key); key[0] = 0; key[1] = 0; }\nextern unsigned char pin_key[2];\nvoid c(void) { use(pin_key); pin_key[0] = 0; pin_key[1] = 0; }\n');
  assert.deepEqual(states(all), { a: 'PRESENT', b: 'LOST', c: 'PRESENT' }, 'four elements in a row, or all there are');
  // The policy can say that such a function has to have one.
  assert.equal(see('extern void secure_wipe(void *, size_t);\nvoid g(void) { unsigned char key[32]; fill(key); use(key); secure_wipe(key, 32); }\n', { functions: ['g'] }).state, 'NOT_OBSERVED');
  // `finish` contains `fini`, and its calls are not clears; the one in it is.
  const finish = see(`extern int block(struct ctx *);
int sha_finish(struct ctx *key, unsigned char *out) { int r = block(key); memcpy(out, key->h, 32); explicit_bzero(key, sizeof *key); return r; }
int sha(struct ctx *key, unsigned char *out) { int ret; if ((ret = sha_finish(key, out)) != 0) return ret; return 0; }
`);
  assert.equal(finish.state, 'PRESENT');
  assert.equal(states(finish).sha_finish, 'PRESENT');
});

test('a clear of memory nothing was in is an initialiser, and costs no build', { skip }, (t) => {
  const see = observer(t);
  const r = see(`struct session { int id; int flags; long t; };
struct token { int kind; const char *s; int len; };
static int sum(const struct session *k) { return k->id * 31 + k->flags * 17; }
int folded(int a, int b) { struct session key; memset(&key, 0, sizeof key); key.id = a; key.flags = b; return sum(&key); }
struct token *from_malloc(int kind) { struct token *token = malloc(sizeof *token); if (!token) return 0; memset(token, 0, sizeof *token); token->kind = kind; return token; }
int read_back(const unsigned char *s, int n) { int key[4]; memset(key, 0, sizeof key); for (int i = 0; i < n; i++) key[s[i] & 3]++; return key[0]; }
void replaced(const unsigned char *in) { unsigned char key[32]; memset(key, 0, 32); memcpy(key, in, 32); use(key); }
`);
  assert.equal(r.state, 'NOT_APPLICABLE');
  assert.deepEqual(new Set(Object.values(states(r))), new Set(['NOT_APPLICABLE']));
  assert.equal(r.observationBuilds, 1);
  assert.match(r.reason, /initialises the object/);
  // The body a fortified header gives memset is no place of its own.
  const fortified = see('int f(void) { unsigned char key[32]; memset(key, 0, 32); fill(key); return use(key); }\n', { flags: ['-O2', '-D_FORTIFY_SOURCE=2'] });
  assert.deepEqual([states(fortified), fortified.observationBuilds], [{ f: 'NOT_APPLICABLE' }, 1]);
  // The same function initialises one object and clears another.
  const helper = see(`static void ctx_init(struct ctx *key) { memset(key, 0, sizeof *key); }
void first(struct ctx *out) { struct ctx key; ctx_init(&key); fill(&key); use(&key); *out = key; }
void last(void) { struct ctx key; fill(&key); use(&key); ctx_init(&key); }
`);
  assert.deepEqual(states(helper), { first: 'NOT_APPLICABLE', last: 'LOST' });
  // With a wipe in the same function, and a way to it that passes the initialiser by.
  const jumped = see(`int f(const unsigned char *in) {
  unsigned char key[32]; int rc = -1;
  if (use(0)) goto out;
  memset(key, 0, sizeof key);
  memcpy(key, in, sizeof key);
  use(key);
  rc = 0;
out:
  explicit_bzero(key, sizeof key);
  return rc;
}
`);
  assert.deepEqual(states(jumped), { f: 'NOT_APPLICABLE PRESENT' });
  // Each time round a loop the object is a new one.
  const loops = see(`void local(int n) { while (n--) { unsigned char key[32]; memset(key, 0, 32); fill(key); use(key);
  explicit_bzero(key, 32); } }
void heap(int n) { while (n--) { unsigned char *key = malloc(32); memset(key, 0, 32); fill(key); use(key);
  explicit_bzero(key, 32); free(key); } }
`);
  assert.deepEqual(states(loops), { local: 'NOT_APPLICABLE PRESENT', heap: 'NOT_APPLICABLE PRESENT' });
});

test('a zero write replaced by a later write is not a lost wipe; one that is only touched again is', { skip }, (t) => {
  const r = observer(t)(`void replaced(const unsigned char *in) { unsigned char key[32]; fill(key); use(key); memset(key, 0, 32); memcpy(key, in, 32); use(key); }
void touched(void) { unsigned char key[32]; fill(key); use(key); memset(key, 0, 32); key[0] = 1; }
void outlives(unsigned char *restrict key, const unsigned char *restrict in) { use(key); memset(key, 0, 32); memcpy(key, in, 32); }
int beside(const unsigned char *restrict in) { unsigned char key[32]; int r; fill(key); use(key); memset(key, 0, 32); { unsigned char t[32]; memcpy(t, in, 32); r = t[in[0] & 31]; } memcpy(key, in, 32); return r + use(key); }
int freed(const unsigned char *restrict in, void *old) { unsigned char key[32]; fill(key); use(key); memset(key, 0, 32); free(old); memcpy(key, in, 32); return use(key); }
`);
  assert.deepEqual(states(r), { replaced: 'NOT_APPLICABLE', touched: 'LOST', outlives: 'NOT_APPLICABLE', beside: 'NOT_APPLICABLE', freed: 'NOT_APPLICABLE' });
});

test('of memory that lives on, only what is written again is left out', { skip }, (t) => {
  const see = observer(t);
  const pattern = see(`void pattern(unsigned char *key) { use(key); memset(key, 0, 64);
  memset(key, 0xff, 64);
  memset(key, 0, 64); }
struct node { struct node *next; unsigned char key[64]; };
void list(struct node *n) { for (; n; n = n->next) { use(n->key); memset(n->key, 0, 64);
  memset(n->key, 0xff, 64);
  memset(n->key, 0, 64); } }
`, { flags: ['-O1'] });
  assert.deepEqual(states(pattern), { pattern: 'PRESENT PRESENT', list: 'PRESENT PRESENT' }, 'both are there at -O1');
  const r = see(`extern unsigned char *shared[1];
static void vwipe(void *p, unsigned n) { volatile unsigned char *q = p; while (n--) *q++ = 0; }
int again(int n) { unsigned char *key = shared[0]; fill(key);
  if (use(key) == 12345) { memset(key, 0, 64); vwipe(key, 64); return 1; }
  use(&n); memset(key, 0, 64); vwipe(key, 64); return n; }
`);
  assert.deepEqual(states(r), { again: 'PRESENT NOT_APPLICABLE NOT_APPLICABLE' });
});

test('a call that clears a large object, and clears that share one piece of code, are there', { skip }, (t) => {
  const r = observer(t)(`struct sess { int state; unsigned char key[512]; int len; };
void sess_close(struct sess *s) { memset(s, 0, sizeof *s); s->state = 0; s->len = 0; }
static int grow(unsigned char **key, size_t n, size_t m) { unsigned char *p = calloc(m, 1); if (!p) return -1; if (*key) { memcpy(p, *key, n); explicit_bzero(*key, n); free(*key); } *key = p; return 0; }
int mpi_grow(unsigned char **key, size_t n, size_t m) { return m > n ? grow(key, n, m) : 0; }
int mpi_shrink(unsigned char **key, size_t n, size_t m) { if (m > n) return mpi_grow(key, n, m); unsigned char *p = calloc(m, 1); if (!p) return -1; if (*key) { memcpy(p, *key, m); explicit_bzero(*key, n); free(*key); } *key = p; return 0; }
int tail(int c) { unsigned char key[32]; fill(key); if (c) { use(0); explicit_bzero(key, 32); return 1; } explicit_bzero(key, 32); return 0; }
static inline void scrub(void *p, size_t n) { memset(p, 0, n); __asm__ __volatile__("" : : "r"(p) : "memory"); }
int tails(int c) { unsigned char key[32]; fill(key); if (use(key) == 5) { scrub(key, 32); return -1; } if (use(&c)) { scrub(key, 32); return -2; } scrub(key, 32); return 0; }
`);
  assert.equal(r.state, 'PRESENT');
  for (const u of r.units) assert.equal(u.state, 'PRESENT', u.function);
  assert.deepEqual([...new Set(r.units.map((u) => u.function))].sort(), ['mpi_grow', 'mpi_shrink', 'sess_close', 'tail', 'tails']);
});

test('a local reached through a struct that holds its address is still a local', { skip }, (t) => {
  const see = observer(t);
  const r = see(`struct span { unsigned char *p; size_t n; };
static void wipe(struct span s) { memset(s.p, 0, s.n); }
static void wipe_at(struct span *key) { memset(key->p, 0, key->n); }
void by_value(void) { unsigned char key[32]; fill(key); use(key); struct span s = { key, 32 }; wipe(s); }
void by_address(void) { unsigned char buf[32]; struct span s = { buf, 32 }; fill(s.p); use(s.p); wipe_at(&s); }
void lent(struct span *key) { unsigned char buf[32]; fill(buf); use(buf); key->p = buf; memset(key->p, 0, 32); key->p = 0; }
void handed(struct span *key) { use(key->p); memset(key->p, 0, 32); }
struct node { struct node *next; unsigned char key[32]; };
void list(struct node *n) { while (n) { use(n->key); memset(n->key, 0, 32); n = n->next; } }
`);
  assert.deepEqual(states(r), { by_value: 'LOST', by_address: 'LOST', lent: 'LOST', handed: 'PRESENT', list: 'PRESENT' });
  const cpp = see(`#include <algorithm>
#include <vector>
void data() { std::vector<unsigned char> key(32); fill(key.data()); use(key.data()); std::memset(key.data(), 0, key.size()); }
void iterators() { std::vector<unsigned char> key(32); fill(key.data()); use(key.data()); std::fill(key.begin(), key.end(), 0); }
void other() { std::vector<unsigned char> buf(32); fill(buf.data()); use(buf.data()); std::fill(buf.begin(), buf.end(), 0); }
void assign() { std::vector<unsigned char> key(32); fill(key.data()); use(key.data()); key.assign(key.size(), 0); }
`, { name: 'a.cpp', head: CXX });
  // Some versions of libstdc++ leave functions of their own in the machine code beside these.
  const { data, iterators, other, assign } = states(cpp);
  assert.deepEqual({ data, iterators, other, assign }, { data: 'LOST', iterators: 'LOST', other: 'NOT_OBSERVED', assign: 'LOST' });
  assert.equal(spansOf(cpp, 'other')[0].reason, UNATTRIBUTED_LOSS);
});

test('a clear reached through a call that can throw is taken out whole', { skip }, (t) => {
  const r = observer(t)(`extern "C" void *bzero_guard(void *); extern "C" wchar_t *wmemset(wchar_t *, wchar_t, unsigned long);
struct Guard { ~Guard() { use(this); } };
void f(wchar_t *key) { Guard g; use(key); wmemset(key, 0, 8); }
`, { name: 'a.cpp', head: 'extern void fill(void *) noexcept; extern int use(const void *) noexcept;\n' });
  assert.deepEqual(states(r), { f: 'PRESENT' });
});

test('zeros that go on to something else are not taken for the wipe of the object', { skip }, (t) => {
  const see = observer(t);
  const r = see(`struct k { unsigned char b[32]; };
void copied(struct k *out) { struct k key; fill(&key); use(&key); memset(&key, 0, sizeof key); *out = key; }
unsigned long padding(const unsigned char *in) { unsigned char block[16]; unsigned long r = 0; fill(block); memset(block + 8, 0, 8); for (int i = 0; i < 16; i++) r = r * 31 + block[i]; return r; }
`);
  assert.deepEqual(states(r), { copied: 'NOT_OBSERVED', padding: 'NOT_APPLICABLE' });
  // libsodium's BLAKE2b parameters: what clears one field does not touch the next, also through a fortified memset().
  const fields = see(`struct params { unsigned char len, kind, reserved[14], salt[16], personal[16]; };
static void init(unsigned long *h, const struct params *P) { const unsigned char *p = (const unsigned char *)P; for (int i = 0; i < 6; i++) { unsigned long w; memcpy(&w, p + 8 * i, 8); h[i] ^= w; } }
void start(unsigned long *h, int n) { struct params P[1]; P->len = n; P->kind = 1; memset(P->reserved, 0, sizeof P->reserved); memset(P->salt, 0, sizeof P->salt); memset(P->personal, 0, sizeof P->personal); init(h, P);
  unsigned char block[128]; fill(block); h[0] ^= use(block); }
`, { flags: ['-O2', '-D_FORTIFY_SOURCE=2'] });
  assert.deepEqual([...new Set(spansOf(fields, 'start').map((s) => s.state))], ['NOT_APPLICABLE']);
});

const FIELDS = `struct sess { unsigned char rk[64]; int rounds; };
static void zap(unsigned char *p, size_t n) { while (n--) *p++ = 0; }
`;

test('a deleted clear is no value when only other fields are read again', { skip }, (t) => {
  const see = observer(t);
  const src = `${FIELDS}struct in { unsigned char rk[64]; int n; }; struct out { int id; struct in i; int rounds; }; struct view { int kind; union { unsigned char rk[64]; int w[16]; } u; };
static void both(void *p, size_t n) { zap(p, n); } static void back(unsigned char *end, size_t n) { while (n--) *--end = 0; }
struct five { unsigned char rk[64]; int a, b, c, d, e; }; static int sum(const struct five *q) { return q->a + 3 * q->b + 5 * q->c + 7 * q->d + 11 * q->e; }
int member(void) { struct sess s; s.rounds = 10; fill(s.rk); use(s.rk); zap(s.rk, sizeof s.rk); return s.rounds; }
int helpers(void) { struct sess s; s.rounds = 10; fill(s.rk); use(s.rk); both(s.rk, sizeof s.rk); return s.rounds; }
int in_place(void) { struct sess s; s.rounds = 10; fill(s.rk); use(s.rk); unsigned char *p = s.rk; for (size_t n = sizeof s.rk; n--;) *p++ = 0; return s.rounds; }
int backwards(void) { struct sess s; s.rounds = 10; fill(s.rk); use(s.rk); back(s.rk + 64, 64); return s.rounds; }
int nested(void) { struct out s; s.rounds = 10; s.i.n = 3; fill(s.i.rk); use(s.i.rk); zap(s.i.rk, 64); return s.rounds + s.i.n; }
int in_union(void) { struct view s; s.kind = use(0); fill(s.u.rk); use(s.u.rk); zap(s.u.rk, 64); return s.kind; }
int of_array(void) { struct sess s[2]; s[0].rounds = 10; s[1].rounds = 11; fill(s[0].rk); use(s[0].rk); zap(s[0].rk, 64); return s[0].rounds + s[1].rounds; }
int by_cursor(void) { struct sess s; struct { unsigned char *p; int left; } c = { s.rk, 64 }; s.rounds = 10; fill(s.rk); use(s.rk); while (c.left) { *c.p++ = 0; c.left--; } return s.rounds; }
static unsigned char *rk_of(struct sess *s) { return s->rk; } static int *rounds_of(struct in *s) { return &s->n; } struct two { unsigned char enc[32], mac[32]; int n; };
int by_accessor(void) { struct sess s; s.rounds = use(0); fill(s.rk); use(s.rk); zap(rk_of(&s), 64); return s.rounds; }
int then_read_by_accessor(void) { struct in s; s.n = use(0); fill(s.rk); use(s.rk); zap(s.rk, 64); return *rounds_of(&s); }
int two_members(void) { struct two s; s.n = use(0); fill(&s); use(&s); unsigned char *p = s.enc; for (int i = 0; i < 32; i++) *p++ = 0; p = s.mac; for (int i = 0; i < 32; i++) *p++ = 0; return s.n; }
int by_pointers(void) { struct two s; s.n = use(0); fill(&s); use(&s); unsigned char *ks[2] = { s.enc, s.mac }; for (int i = 0; i < 2; i++) zap(ks[i], 32); return s.n; }
int then_stored(void) { struct out s; s.id = use(0); fill(s.i.rk); use(s.i.rk); zap(s.i.rk, 64); s.i.n = 0; return *(int *)((char *)&s + 0) + *rounds_of(&s.i); }
int in_callee(void) { struct five s; s.a = use(0); s.b = use(0); s.c = use(0); s.d = use(0); s.e = use(0); fill(s.rk); use(s.rk); zap(s.rk, 64); return sum(&s); }
`;
  const names = ['member', 'helpers', 'in_place', 'backwards', 'nested', 'in_union', 'of_array', 'by_cursor', 'by_accessor', 'then_read_by_accessor', 'two_members', 'by_pointers', 'then_stored', 'in_callee'];
  const all = (state) => Object.fromEntries(names.map((n) => [n, state]));
  const r = see(src);
  assert.deepEqual(states(r), all('NOT_OBSERVED'));
  assert.deepEqual([...new Set(r.units.map((u) => u.spans[0].reason))], [UNATTRIBUTED_LOSS]);
  assert.deepEqual(states(see(src, { functions: names })), all('LOST'));
  const cpp = see(`#include <algorithm>
#include <array>
struct Base { int rounds; };
struct Sess : Base { unsigned char rk[64]; void wipe() { unsigned char *p = rk; for (unsigned n = sizeof rk; n--;) *p++ = 0; } };
struct Std { std::array<unsigned char, 64> rk; std::array<int, 4> st; };
int derived() { Sess s; s.rounds = 10; fill(s.rk); use(s.rk); s.wipe(); return s.rounds; }
int in_array() { Std s; for (int i = 0; i < 4; i++) s.st[i] = use(0); fill(s.rk.data()); use(s.rk.data()); std::fill(s.rk.begin(), s.rk.end(), 0); return s.st[0] + s.st[3]; }
`, { name: 'a.cpp', head: CXX, functions: ['derived', 'in_array'] });
  assert.deepEqual(states(cpp), { derived: 'LOST', in_array: 'LOST' });
});

test('zeros that the program works with are a value, however the clear and the read go through the memory', { skip }, (t) => {
  const see = observer(t);
  const src = `#include <stddef.h>
${FIELDS}struct list { struct list *next; }; struct linked { unsigned char rk[64]; int rounds; struct list l; };
static void destroy(struct list *l) { struct linked *q = (struct linked *)((char *)l - offsetof(struct linked, l)); zap((unsigned char *)q, sizeof *q); }
int element(void) { struct sess s; s.rounds = 10; fill(s.rk); use(s.rk); zap(s.rk, sizeof s.rk); return s.rk[5] + s.rounds; }
int whole(void) { struct sess s; fill(&s); use(&s); zap((unsigned char *)&s, sizeof s); return s.rounds; }
int from_a_field(void) { struct linked s; s.rounds = 10; fill(s.rk); use(s.rk); destroy(&s.l); return s.rounds; }
int two_views(void) { struct { union { unsigned char b[64]; int w[16]; } k; int rounds; } s; s.rounds = 1; fill(s.k.b); use(s.k.b); zap(s.k.b, 64); int r = 0; for (int i = 0; i < 16; i++) r = r * 31 + s.k.w[i]; return r + s.rounds; }
`;
  assert.deepEqual(states(see(src)), { element: 'NOT_APPLICABLE', whole: 'NOT_APPLICABLE', from_a_field: 'NOT_APPLICABLE', two_views: 'NOT_APPLICABLE' });
  // A reset that starts at one member and goes over the next ones. With a name that says secret it is open, and not lost.
  const reset = (name) => `${FIELDS}struct stats { int id; long first, hits, misses, last; }; struct conn { int fd, state, retries; long rx; };
int to_last(void) { struct stats ${name}; int a = use(0); ${name}.id = a; fill(&${name}.first); use(&${name}); for (long *p = &${name}.first; p <= &${name}.last; p++) *p = 0; if (a & 1) ${name}.hits++; else ${name}.misses += a; return ${name}.id + (int)(${name}.hits + 5 * ${name}.misses); }
int to_end(void) { struct conn ${name}; ${name}.fd = use(0); ${name}.retries = 2; ${name}.rx = 5; use(&${name}); zap((unsigned char *)&${name}.state, sizeof ${name} - offsetof(struct conn, state)); ${name}.retries++; return ${name}.fd + ${name}.retries + (int)${name}.rx; }
`;
  const both = (state) => ({ to_last: state, to_end: state });
  assert.deepEqual(states(see(`#include <stddef.h>\n${reset('c')}`)), both('NOT_APPLICABLE'));
  assert.deepEqual(states(see(`#include <stddef.h>\n${reset('key')}`)), both('NOT_OBSERVED'));
  const kept = see(`${FIELDS}int f(void) { struct sess s[2]; fill(s[0].rk); fill(s[1].rk); zap(s[use(0) & 1].rk, 64); int r = 0; for (int i = 0; i < 64; i++) r = r * 31 + s[0].rk[i] + s[1].rk[i]; return r; }
`);
  assert.deepEqual(states(kept), { f: 'PRESENT' });
});

test('attribution: a secret name, or a function the policy names that has none', { skip }, (t) => {
  const see = observer(t);
  const src = `static void helper(void *p, size_t n) { memset(p, 0, n); }
void f(void) { unsigned char scratch[32]; fill(scratch); use(scratch); memset(scratch, 0, 32); }
void g(void) { unsigned char key[32], tmp[32]; fill(key); fill(tmp); use(key); use(tmp); explicit_bzero(key, 32);
  memset(tmp, 0, 32); }
void h(void) { unsigned char key[32], tmp[32]; fill(key); fill(tmp); use(key); use(tmp); helper(key, 32);
  helper(tmp, 32); }
`;
  const r = see(src);
  assert.deepEqual(states(r), { f: 'NOT_OBSERVED', g: 'PRESENT NOT_OBSERVED', h: 'LOST NOT_OBSERVED' });
  assert.equal(spansOf(r, 'f')[0].reason, UNATTRIBUTED_LOSS);
  assert.deepEqual(spansOf(r, 'h').map((s) => s.attributed), [true, false], 'each call of a helper has its own answer');
  // The answer is about the functions the policy names, and says how much it leaves out.
  const only = (functions) => { const r = see(src, { functions }); return [r.state, states(r), /; (\d+) zero writes? in functions scope\.functions does not name (?:is|are) not part of this answer(?: \(not all known to be there: (.*)\))?$/.exec(r.reason)?.slice(1) ?? null]; };
  assert.deepEqual(only(['f']), ['LOST', { f: 'LOST' }, ['4', 'g, h']]);
  assert.deepEqual(only(['g']), ['NOT_OBSERVED', { g: 'PRESENT NOT_OBSERVED' }, ['3', 'f, h']], 'g has a secret-named statement, so its other one stays unattributed');
  assert.deepEqual(only(['f', 'g', 'helper']), ['LOST', { f: 'LOST', g: 'PRESENT NOT_OBSERVED', h: 'LOST NOT_OBSERVED' }, null], 'what a named helper does is in h');
  // More calls of one helper than are told apart, some for a secret and some not.
  const block = (name, by) => `{ unsigned char ${name}[32]; fill(${name}); use(${name}); ${by}(${name}); }\n`;
  const many = see(`static void helper(void *p, size_t n) { memset(p, 0, n); }
static void one(void *p) { helper(p, 32); }
static void two(void *p) { helper(p, 32); }
void f(void) {\n${(block('key', 'one') + block('tmp', 'two')).repeat(101)}}
`);
  assert.equal(many.state, 'NOT_OBSERVED');
  assert.deepEqual(spansOf(many, 'f').map((s) => s.from), [['helper']], 'not all of it came through one(), nor through two()');
  assert.match(many.reason, /which of the calls that lead to it this is about/);
  // A variable-length array has no name in the IR. Its loss is said, not decided.
  const vla = 'void v(size_t n) { if (n < 4) return; unsigned char key[n]; fill(key); use(key); memset(key, 0, n); }\n';
  assert.deepEqual([see(vla).state, see(vla, { functions: ['v'] }).state], ['NOT_OBSERVED', 'LOST']);
  // The policy may name a member by its class, and a template without its arguments.
  const cpp = 'struct Vault { unsigned char b[32]; void open(); };\nvoid Vault::open() { unsigned char buf[32]; fill(buf); use(buf); std::memset(buf, 0, 32); }\n';
  const named = (functions) => see(cpp, { name: 'a.cpp', head: CXX, functions }).state;
  assert.deepEqual([named(['Vault::open']), named(['open']), named(['Other::open'])], ['LOST', 'LOST', 'NOT_APPLICABLE']);
  assert.equal(see(`template <class T> static void burn(T *p) { std::memset(p, 0, sizeof *p); }
void g() { unsigned char buf[32]; fill(buf); use(buf); burn(&buf); }
`, { name: 'a.cpp', head: CXX, functions: ['burn'] }).state, 'LOST');
});

test('a function that is named is what is written inside it too, and what is gone in the functions it calls', { skip }, (t) => {
  const see = observer(t);
  const source = `${INDIRECT}}
template <class F> static __attribute__((noinline)) void twice(F f) { f(0); f(1); }
void outer(const uint8_t *in, uint8_t *out) { uint8_t pass[32]; load(pass, out, 32);
  twice([&](int i) { uint8_t key[32]; load(key, in + 32 * i, 32); out[i] = hash(key, 32) ^ pass[i]; memset(key, 0, 32); });
  wipe(pass, 32); }
void local(const uint8_t *in, uint8_t *out) { uint8_t pass[32]; load(pass, out, 32);
  struct step { static __attribute__((noinline)) void run(const uint8_t *in, uint8_t *out) { uint8_t key[32]; load(key, in, 32); *out = hash(key, 32); memset(key, 0, 32); } };
  step::run(in, out); out[1] = hash(pass, 32); wipe(pass, 32); }
extern "C" void each(void (*)(const uint8_t *, uint8_t *), const uint8_t *, uint8_t *);
void handed(const uint8_t *in, uint8_t *out) { uint8_t pass[32]; load(pass, out, 32); out[1] = hash(pass, 32); wipe(pass, 32);
  each([](const uint8_t *in, uint8_t *out) { uint8_t key[32]; load(key, in, 32); *out = hash(key, 32); memset(key, 0, 32); }, in, out); }
namespace app {
  template <int N> struct Session { static void rekey(const uint8_t *in, uint8_t *out) { uint8_t key[N]; load(key, in, N); *out = hash(key, N); memset(key, 0, N); } };
  extern "C" void plain(const uint8_t *in, uint8_t *out) { uint8_t key[32]; load(key, in, 32); *out = hash(key, 32); memset(key, 0, 32); }
}
void use_it(const uint8_t *in, uint8_t *out) { app::Session<32>::rekey(in, out); }
static __attribute__((noinline)) void release(uint8_t *key) { memset(key, 0, 32); free(key); }
static __attribute__((noinline)) void done(uint8_t *key) { memset(key, 0, 32); __asm__ volatile("" : : "r"(key) : "memory"); }
void helped(const uint8_t *in, uint8_t *out) { uint8_t *key = (uint8_t *)malloc(32), pass[32]; if (!key) return; load(key, in, 32); load(pass, in, 32); *out = hash(key, 32) ^ hash(pass, 32); wipe(pass, 32); release(key); }
void fine(const uint8_t *in, uint8_t *out) { uint8_t key[32], pass[32]; load(key, in, 32); load(pass, in, 32); *out = hash(key, 32) ^ hash(pass, 32); wipe(pass, 32); done(key); }
`;
  const names = ['outer', 'local', 'handed', 'app::Session<32>::rekey', 'app::Session::rekey', 'app::plain', 'helped', 'fine'];
  const all = see(source, { name: 'a.cpp', functions: names });
  assert.deepEqual(Object.fromEntries(Object.entries(all.byName).map(([n, x]) => [n, x.state])), Object.fromEntries(names.map((n) => [n, n === 'fine' ? 'PRESENT' : 'LOST'])));
  // What the others lost is not counted, and that is said.
  const one = see(source, { name: 'a.cpp', functions: ['fine'] });
  assert.equal(one.state, 'PRESENT');
  assert.match(one.reason, /; \d+ zero writes in functions scope\.functions does not name are not part of this answer \(not all known to be there: .*\brelease\b.*\)$/);
  assert.equal(see(source, { name: 'a.cpp', functions: ['helped'] }).state, 'LOST');
  const scratch = see(`${INDIRECT}static __attribute__((noinline)) unsigned sum(const uint8_t *in) { uint8_t block[32]; load(block, in, 32); unsigned h = hash(block, 32); memset(block, 0, 32); return h; }
void entry(const uint8_t *in, uint8_t *out) { uint8_t pass[32]; load(pass, in, 32); *out = hash(pass, 32) ^ sum(in + 32); wipe(pass, 32); }
`, { functions: ['entry'] });
  assert.equal(scratch.state, 'PRESENT', 'what sum() loses is not known to be secret');
  assert.match(scratch.reason, /; 1 zero write in functions scope\.functions does not name is not part of this answer \(not all known to be there: sum\)$/);
  assert.equal(see(source, { name: 'a.cpp', functions: ['other::Session::rekey'] }).state, 'NOT_APPLICABLE');

  // Called through a table: which of them it is, nobody can say here. Lost in part: `key` is a secret, so it counts.
  const table = see(`${INDIRECT}typedef unsigned (*mac)(const uint8_t *in, uint8_t *out);
static unsigned good(const uint8_t *in, uint8_t *out) { uint8_t key[32]; load(key, in, 32); *out = hash(key, 32); wipe(key, 32); return 0; }
static unsigned bad(const uint8_t *in, uint8_t *out) { uint8_t key[32]; load(key, in, 32); *out = hash(key, 32); memset(key, 0, 32); return 1; }
static void other(int *n) { uint8_t key[32]; load(key, (const uint8_t *)n, 32); *n = hash(key, 32); memset(key, 0, 32); }
static mac const macs[] = { good, bad }; void (*kept)(int *) = other;
void entry(const uint8_t *in, uint8_t *out, int n) { uint8_t pass[32]; load(pass, in, 32); *out = hash(pass, 32); wipe(pass, 32); *out += macs[n](in, out); }
__attribute__((noinline)) unsigned reused(const uint8_t *in, uint8_t *out) { uint8_t key[32]; uint64_t v; load(key, in, 32); unsigned t = hash(key, 32); memset(key, 0, 32); memcpy(key, out, 8); memcpy(&v, key, 8); return t + v; }
void calls(const uint8_t *in, uint8_t *out) { uint8_t pass[32]; load(pass, in, 32); *out = hash(pass, 32); wipe(pass, 32); *out += reused(in, out); }
`, { functions: ['entry', 'calls'] });
  const through = table.byName.entry;
  assert.equal(through.state, 'NOT_OBSERVED');
  assert.deepEqual(through.spans.filter((x) => x.state === 'NOT_OBSERVED').map((x) => /; whether entry calls (\w+), whose address is used, could not be established$/.exec(x.reason)?.[1]), ['bad']);
  assert.equal(table.byName.calls.state, 'NOT_OBSERVED');
});

test('two functions on one line are not inside each other', { skip }, (t) => {
  const r = observer(t)(`${INDIRECT}static __attribute__((noinline)) unsigned pub(const uint8_t *in) { uint8_t key[32]; load(key, in, 32); unsigned h = hash(key, 32); memset(key, 0, 32); return h; } void entry(const uint8_t *in, uint8_t *out) { uint8_t key[32]; load(key, in, 32); *out = hash(key, 32); wipe(key, 32); } unsigned more(const uint8_t *in) { return pub(in); }
`, { functions: ['entry', 'more'] });
  assert.deepEqual([r.byName.entry.state, r.byName.more.state], ['PRESENT', 'LOST']);
});

test('scope.functions that names nothing here, or something without a wipe', { skip }, (t) => {
  const see = observer(t);
  const none = 'void f(void) { unsigned char key[32]; fill(key); }\n';
  const zz = see(`${none}void g(void) { unsigned char key[32]; fill(key); memset(key, 0, 32); }\n`, { functions: ['zz'] });
  assert.deepEqual([zz.state, zz.observationBuilds], ['NOT_APPLICABLE', 1]);
  assert.match(zz.reason, /names nothing defined in this file; it has 1 zero write, not examined/);
  assert.equal(see(none, { functions: ['f'] }).state, 'NOT_OBSERVED');
  assert.deepEqual([see(none).state, see(none).observationBuilds], ['ABSENT', 1]);
  const removed = see('void f(void) {\n  unsigned char key[32]; fill(key);\n#if 0\n  memset(key, 0, 32);\n#endif\n}\nvoid g(void) { unsigned char key[32]; fill(key); if (0) memset(key, 0, 32); }\n', { functions: ['f'] });
  assert.equal(removed.state, 'NOT_OBSERVED');
  // A static function that is inlined everywhere: its clear is where it went.
  const helper = see(`static void scrub(void *p, size_t n) { memset(p, 0, n); }
void f(void) { unsigned char key[32]; fill(key); use(key); scrub(key, 32); use(key); }
`, { functions: ['scrub'] });
  assert.deepEqual([helper.state, states(helper)], ['PRESENT', { f: 'PRESENT' }]);
});

test('memory given up by free, by a call that never returns, or never, and memory of the whole program', { skip }, (t) => {
  const see = observer(t);
  const r = see(`extern void quit(int) __attribute__((noreturn)); extern struct ctx *live; static unsigned char pool_key[64];
static inline void release(struct ctx *c) { free(c); }
void through_helper(void) { struct ctx *c = malloc(sizeof *c); fill(c); memset(c->key, 0, sizeof c->key); release(c); }
void leaked(void) { unsigned char *key = malloc(32); if (!key) return; fill(key); use(key); memset(key, 0, 32); }
int dropped(const char *in) { unsigned char *key = malloc(32); int s = 0; if (!key) return 0; for (int i = 0; i < 32; i++) key[i] = use(in + i); for (int i = 0; i < 32; i++) s = s * 31 + key[i]; memset(key, 0, 32); return s; }
void by_call(void) { unsigned char *key; if (posix_memalign((void **)&key, 16, 32)) return; fill(key); use(key); memset(key, 0, 32); free(key); }
void handed(void) { unsigned char *key = live->key; use(key); memset(key, 0, 64); }
void freed_param(unsigned char *key) { use(key); memset(key, 0, 64); free(key); }
void by_value(struct ctx key) { use(&key); memset(&key, 0, sizeof key); }
void never_back(int n) { unsigned char key[32]; for (int i = 0; i < 32; i++) key[i] = n * i; if (key[n & 31] == 7) { memset(key, 0, 32); quit(1); } }
void trapped(unsigned char *restrict key, const unsigned char *restrict in, int c) { use(key); memset(key, 0, 32); if (c) __builtin_trap(); memcpy(key, in, 32); }
void impossible(unsigned char *restrict key, const unsigned char *restrict in, int c) { use(key); memset(key, 0, 32); if (c) __builtin_unreachable(); memcpy(key, in, 32); }
static _Thread_local unsigned char session_key[64];
void thread(void) { fill(session_key); use(session_key); memset(session_key, 0, sizeof session_key); }
int main(void) { fill(pool_key); use(pool_key); memset(pool_key, 0, sizeof pool_key); return 0; }
`);
  assert.equal(spansOf(r, 'thread')[0].attributed, true, 'the address of a thread\'s variable is of that variable');
  assert.deepEqual(states(r), {
    through_helper: 'LOST', leaked: 'PRESENT', dropped: 'LOST', by_call: 'LOST', handed: 'PRESENT', freed_param: 'LOST', by_value: 'LOST', never_back: 'LOST', trapped: 'LOST', impossible: 'NOT_APPLICABLE', thread: 'PRESENT', main: 'PRESENT',
  });
  // A static variable that only one function uses can become a local of it.
  for (const clear of ['memset(&key, 0, sizeof key)', 'scrub(&key, sizeof key)']) {
    const scalar = see(`extern int printf(const char *, ...); static unsigned long long key;
static void scrub(void *p, size_t n) { memset(p, 0, n); }
int main(int c, char **v) { key = strtoull(v[1], 0, 16); printf("%llu", key * 3); ${clear}; return 0; }
`);
    assert.deepEqual(states(scalar), { main: 'LOST' }, clear);
  }
});

// A key that is indexed by data stays in memory, whoever else sees its address.
const MIX = `extern int fails(void);
static void mix(unsigned char *o, const unsigned char *key) { unsigned char a = 1; for (int i = 0; i < 32; i++) { a = key[(a + i) & 31] ^ (unsigned char)(a << 1); o[i] = a; } }
`;

test('a wipe before the function goes where it never comes back from is lost when it is deleted', { skip }, (t) => {
  const see = observer(t);
  const r = see(`extern void wait(void); extern void say(const char *); static volatile int events;
${MIX}static void die(const char *why) { say(why); exit(1); }
static void hang(void) { for (;;) wait(); }
void exits(const unsigned char *in) { unsigned char key[32], tag[32]; memcpy(key, in, 32); mix(tag, key);
  if (use(tag) == 0) { memset(key, 0, 32); die("bad"); }
  explicit_bzero(key, 32); }
void hangs(const unsigned char *in) { unsigned char key[32], tag[32]; memcpy(key, in, 32); mix(tag, key);
  if (use(tag) == 0) { memset(key, 0, 32); hang(); }
  explicit_bzero(key, 32); }
void forever(const unsigned char *in) { unsigned char key[32], tag[32]; memcpy(key, in, 32); mix(tag, key); use(tag); memset(key, 0, 32); for (;;) wait(); }
void serve(const unsigned char *in) { unsigned char key[32], tag[32]; memcpy(key, in, 32); mix(tag, key); use(tag); memset(key, 0, 32); while (1) { if (events) { events = 0; say("event"); } wait(); } }
void rounds(const unsigned char *in) { for (;;) { unsigned char key[32], tag[32]; memcpy(key, in, 32); mix(tag, key); use(tag); memset(key, 0, 32); } }
void repeated(const unsigned char *in) { unsigned char key[32], tag[32]; memcpy(key, in, 32); mix(tag, key); use(tag); for (;;) { memset(key, 0, 32); wait(); } }
`);
  // The clear comes by itself again and again in the last one, which is no reason not to need it.
  assert.deepEqual(states(r), { exits: 'LOST PRESENT', hangs: 'LOST PRESENT', forever: 'LOST', serve: 'LOST', rounds: 'LOST', repeated: 'NOT_OBSERVED' });
  for (const u of r.units) for (const s of u.spans) assert.doesNotMatch(s.reason, /written again/);
  // In C++ such a loop has to do something, or the compiler takes it for a place that is not reached.
  const cpp = see('struct Box { unsigned char key[32]; };\nvoid halt(Box *b) { std::memset(b->key, 0, sizeof b->key); while (true) ; }\n', { name: 'a.cpp', head: CXX });
  assert.deepEqual(states(cpp), { halt: 'LOST' }, 'memory of the caller too');
});

test('a clear in each round and one after the loop: what both of them lost is a loss', { skip }, (t) => {
  const see = observer(t);
  // The compiler takes the last clear out as needless, and then what the last round leaves.
  const r = see(`int rounds(void) { unsigned char key[32]; for (int i = 0; i < 2; i++) { fill(key); use(key); memset(key, 0, 32); }
  memset(key, 0, 32); return 0; }
int login(void) { unsigned char password[64]; for (int n = 0; n < 3; n++) { fill(password); use(password); for (size_t i = 0; i < sizeof password; i++) password[i] = 0; }
  memset(password, 0, sizeof password); return 0; }
`);
  assert.deepEqual(states(r), { rounds: 'LOST NOT_APPLICABLE', login: 'LOST NOT_APPLICABLE' });
  assert.match(spansOf(r, 'login')[1].reason, /^deleted because line \d+ clears the memory before it, and nothing was written there since$/);
  // With a number of rounds nobody knows the clears stay, and the last one is needless.
  const kept = see(`int rounds(int n) { unsigned char key[32]; for (int i = 0; i < n; i++) { fill(key); use(key); memset(key, 0, 32); }
  memset(key, 0, 32); return n; }
void twice(void) { unsigned char secret[64]; fill(secret); use(secret); explicit_bzero(secret, 64);
  memset(secret, 0, 64); }
int opaque(int n) { unsigned char key[32]; for (int i = 0; i < n; i++) { fill(key); use(key); explicit_bzero(key, 32); }
  memset(key, 0, 32); return n; }
`);
  assert.equal(kept.state, 'PRESENT');
  assert.deepEqual(states(kept), { rounds: 'PRESENT NOT_APPLICABLE', twice: 'PRESENT NOT_APPLICABLE', opaque: 'PRESENT NOT_APPLICABLE' });
});

test('a loop with a fixed number of rounds has run when what comes after it is reached', { skip }, (t) => {
  const see = observer(t);
  // The object holds a secret before the loop, so its clear in the loop covers for the last one only if there is a round.
  const f = (name, head) => `void ${name}(int n) { unsigned char key[32]; fill(key); use(key); int k = 0; ${head} { fill(key); use(key); memset(key, 0, 32); __asm__ __volatile__("" : : "r"(key) : "memory"); }
  memset(key, 0, 32); }
`;
  const r = see(f('fixed', 'for (int i = 0; i < 2; i++)') + f('down', 'for (int i = 3; i > 0; i--)') + f('any', 'for (int i = 0; i < n; i++)') + f('none', 'for (int i = 2; i < 2; i++)') + f('set', 'fill(&k); for (; k < 2; k++)')
    + f('from', 'for (int i = n; i < 2; i++)') + f('aliased', 'int i = 0, *p = &i; *p = n; for (; i < 2; i++)')
    + f('left', 'for (int i = 0; i < 2; i++) { if (use(&n)) break;').replace(' }\n', ' } }\n'));
  assert.deepEqual([states(r).fixed, states(r).down], ['PRESENT NOT_APPLICABLE', 'PRESENT NOT_APPLICABLE']);
  assert.deepEqual([states(r).any, states(r).none, states(r).set, states(r).left], ['PRESENT LOST', 'NOT_APPLICABLE LOST', 'PRESENT LOST', 'PRESENT LOST']);
  assert.deepEqual([states(r).from, states(r).aliased], ['PRESENT LOST', 'PRESENT LOST']);
});

test('a clear before a deleted one does its work only when it clears all of the same bytes', { skip }, (t) => {
  const r = observer(t)(`extern void explicit_bzero(void *, size_t);
void whole(void) { unsigned char key[32]; fill(key); use(key);
  explicit_bzero(key, 32);
  memset(key, 0, 32); }
void half(void) { unsigned char key[32]; fill(key); use(key);
  explicit_bzero(key, 16);
  memset(key, 0, 32); }
void beside(void) { unsigned char key[64]; fill(key); use(key);
  explicit_bzero(key + 32, 32);
  memset(key, 0, 32); }
`);
  assert.deepEqual(states(r), { whole: 'PRESENT NOT_APPLICABLE', half: 'PRESENT NOT_OBSERVED', beside: 'PRESENT NOT_OBSERVED' });
});

test('a clear before a deleted one does its work only when it is on every way there', { skip }, (t) => {
  const r = observer(t)(`#define BARRIER(p) __asm__ __volatile__("" : : "r"(p) : "memory")
static inline void maybe(void *p, int c) { if (c) { memset(p, 0, 32); BARRIER(p); } }
static inline void surely(void *p, int c) { if (c) use(&c); memset(p, 0, 32); BARRIER(p); }
static __attribute__((noinline)) void far(void *p, unsigned n) { volatile unsigned char *q = p; while (n--) *q++ = 0; }
static __attribute__((noinline)) void far_maybe(void *p, unsigned n, int c) { volatile unsigned char *q = p; if (c) while (n--) *q++ = 0; }
void a(int c) { unsigned char key[32]; fill(key); use(key); maybe(key, c); memset(key, 0, 32); }
void b(int c) { unsigned char key[32]; fill(key); use(key); surely(key, c); memset(key, 0, 32); }
void d(int c) { unsigned char key[32]; fill(key); use(key); far(key, 32); memset(key, 0, 32); }
void e(int c) { unsigned char key[32]; fill(key); use(key); far_maybe(key, 32, c); memset(key, 0, 32); }
void g(int c) { unsigned char key[32]; fill(key); use(key); if (c) far(key, 32); memset(key, 0, 32); }
void h(int c) { unsigned char key[32]; fill(key); use(key); if (c) { memset(key, 0, 32); BARRIER(key); } else far(key, 32);
  memset(key, 0, 32); }
static __attribute__((noinline)) void plain(void *p, unsigned n) { memset(p, 0, n); }
void k(void) { unsigned char key[32]; fill(key); use(key); plain(key, 32); memset(key, 0, 32); }
void l(unsigned char *key) { use(key); plain(key, 32); }
`);
  const by = states(r);
  assert.deepEqual([by.a, by.b], ['PRESENT LOST', 'PRESENT NOT_APPLICABLE']);
  assert.match(by.k, /LOST/, 'a call that was itself deleted cleared nothing');
  // How much a loop in another function clears is not known. That it is there is no loss.
  assert.deepEqual([by.d, by.e, by.g, by.h], ['NOT_OBSERVED', 'LOST', 'LOST', 'PRESENT NOT_OBSERVED']);
});

test('new contents after a deleted clear: the start of the next round is not called a loss', { skip }, (t) => {
  const see = observer(t);
  const src = `struct entry { unsigned char kind; unsigned addr; };
static unsigned hash(const struct entry *k) { return k->kind * 31u + k->addr; }
unsigned count(const unsigned *a, int n) { struct entry key; unsigned acc = 0; for (int i = 0; i < n; i++) { memset(&key, 0, sizeof key); key.kind = 6; key.addr = a[i]; acc ^= hash(&key); } return acc; }
void label(void) { unsigned char key[64]; fill(key); use(key); memset(key, 0, 64); memcpy(key, "a public label..", 16); }
`;
  const r = see(src, { flags: IN_MEMORY_FOR_ALL_THAT_IS_READ });
  assert.deepEqual(states(r), { count: 'NOT_OBSERVED', label: 'LOST' });
  assert.deepEqual(states(see(src)), { count: 'NOT_APPLICABLE', label: 'LOST' });
  assert.match(spansOf(r, 'count')[0].reason, /given new contents on every way on/);
});

test('a function reached through a table, a pointer or a parameter is followed', { skip }, (t) => {
  const see = observer(t);
  const r = see(`struct ops { void (*init)(unsigned char *); void (*cleanup)(unsigned char *); };
void sw_init(unsigned char *key) { fill(key); }
__attribute__((noinline)) void sw_cleanup(unsigned char *key) { memset(key, 0, 32); }
static const struct ops sw = { sw_init, sw_cleanup };
void table(void) { unsigned char key[32]; sw.init(key); use(key); sw.cleanup(key); }
static const struct mem { void *(*get)(size_t); void (*release)(void *); } mem = { malloc, free };
void by_table(void) { unsigned char *key = mem.get(48); if (!key) return; fill(key); use(key); memset(key, 0, 48); mem.release(key); }
static void (*xfree)(void *) = free;
void by_pointer(void) { unsigned char *key = malloc(48); if (!key) return; fill(key); use(key); memset(key, 0, 48); xfree(key); }
static void destroy(void *key, size_t n, void (*release)(void *)) { memset(key, 0, n); release(key); }
void by_parameter(void) { unsigned char *key = malloc(48); if (!key) return; fill(key); use(key); destroy(key, 48, free); }
`);
  assert.deepEqual(states(r), { sw_cleanup: 'PRESENT', table: 'LOST', by_table: 'LOST', by_pointer: 'LOST', by_parameter: 'LOST' });
  const cpp = see(`#include <memory>
struct Key { unsigned char b[32]; };
static void key_free(Key *key) { if (!key) return; std::memset(key, 0, sizeof *key); std::free(key); }
static void key_clear(Key *key) { std::memset(key, 0, sizeof *key); }
void owned() { std::unique_ptr<Key, void (*)(Key *)> key((Key *)std::malloc(sizeof(Key)), &key_free); if (!key) return; fill(key->b); use(key->b); }
void local() { Key key; std::unique_ptr<Key, void (*)(Key *)> guard(&key, &key_clear); fill(key.b); use(key.b); }
void freed() { std::unique_ptr<unsigned char, decltype(&std::free)> key((unsigned char *)std::malloc(48), &std::free); if (!key) return; fill(key.get()); use(key.get()); std::memset(key.get(), 0, 48); }
`, { name: 'a.cpp', head: CXX });
  assert.deepEqual(states(cpp), { owned: 'LOST', local: 'LOST', freed: 'LOST' });
  // Which function this calls is only known after optimisation, when it is free().
  const late = see(`static int on; extern void other(void *);
void f(struct ctx *c) { void (*release)(void *) = free; if (on) release = other; memset(c->key, 0, sizeof c->key); release(c); }
`);
  assert.equal(late.state, 'NOT_OBSERVED', late.reason);
  // The same for the function that clears: what it is given is known only there.
  for (const how of ['inline', '__attribute__((noinline))']) {
    const r2 = see(`static int on; extern void other(void *, size_t);
static ${how} void scrub(void *p, size_t n) { memset(p, 0, n); }
int once(size_t len) { void (*wipe)(void *, size_t) = scrub; if (on) wipe = other; unsigned char key[len]; fill(key); int r = use(key); wipe(key, len); return r; }
int rounds(size_t len) { void (*wipe)(void *, size_t) = scrub; if (on) wipe = other; int r = 0; for (int k = 0; k < 3; k++) { unsigned char key[len]; fill(key); r += use(key); wipe(key, len); } return r; }
`);
    for (const f of ['once', 'rounds']) assert.equal(states(r2)[f], 'NOT_OBSERVED', `${f}, ${how}`);
  }
  // A variable of this file that nothing here sets holds no other function.
  const unset = see(`static void (*hook)(void *);
void f(struct ctx *c) { void (*release)(void *) = free; if (hook) release = hook; memset(c->key, 0, sizeof c->key); release(c); }
`);
  assert.equal(unset.state, 'LOST', unset.reason);
  // A table that is written to says nothing: the clear is lost all the same, and not silently.
  const hooks = see(`struct hooks { void *(*get)(size_t); void (*release)(void *); } hooks = { malloc, free };
void f(void) { unsigned char *key = malloc(48); if (!key) return; fill(key); use(key); memset(key, 0, 48); hooks.release(key); }
`);
  assert.equal(hooks.state, 'PRESENT', 'a function nobody here knows may read what it is given');
});

const POINTERS = 'typedef void *(*set)(void *, int, size_t); struct ops { void (*init)(void); set wipe; };\n';

test('a clear through a pointer to a function is one when the pointer can be to a function that clears', { skip }, (t) => {
  const see = observer(t);
  const r = see(`${POINTERS}static void *mine(void *p, int c, size_t n) { return p; }
static const set table[2] = { mine, memset }, same[2] = { memset, memset }; static const struct ops ops = { 0, memset };
static set pick(void) { return memset; } static void with(void *p, set f) { f(p, 0, 32); } static void by(const struct ops *o, void *p) { o->wipe(p, 0, 32); }
void local(void) { unsigned char key[32]; set f = memset; fill(key); use(key); f(key, 0, 32); }
void unprototyped(void) { unsigned char key[32]; void *(*f)() = memset; fill(key); use(key); f(key, 0, sizeof key); }
void one_of(int n) { unsigned char key[32]; set f = n ? memset : memset; fill(key); use(key); f(key, 0, 32); }
void element(void) { unsigned char key[32]; fill(key); use(key); table[1](key, 0, 32); }
void any_element(int n) { unsigned char key[32]; fill(key); use(key); same[n & 1](key, 0, 32); }
void field(void) { unsigned char key[32]; const struct ops *o = &ops; fill(key); use(key); o->wipe(key, 0, 32); }
void own_field(void) { unsigned char key[32]; struct ops o = { 0, memset }; fill(key); use(key); o.wipe(key, 0, 32); }
void returned(void) { unsigned char key[32]; fill(key); use(key); pick()(key, 0, 32); }
void parameter(void) { unsigned char key[32]; fill(key); use(key); with(key, memset); }
void struct_parameter(void) { unsigned char key[32]; struct ops o = { 0, memset }; fill(key); use(key); by(&o, key); }
static void second(const set *t, void *p) { t[1](p, 0, 32); } void table_parameter(void) { unsigned char key[32]; fill(key); use(key); second(table, key); }
void own_table(void) { unsigned char key[32]; set t[2]; t[0] = mine; t[1] = memset; fill(key); use(key); second(t, key); }
static const struct ops all[2] = { { 0, memset }, { 0, mine } }; void first_of_table(void) { unsigned char key[32]; const struct ops *o = all; fill(key); use(key); o->wipe(key, 0, 32); }
static const set many[9] = { mine, memset, mine, mine, mine, mine, mine, mine, mine }; void by_bytes(void) { unsigned char key[32]; fill(key); use(key); (*(const set *)((const char *)many + sizeof(set)))(key, 0, 32); }
void padded(void) { char password[32]; char *(*f)(char *, const char *, size_t) = strncpy; fill(password); use(password); f(password, "", 32); }
static const unsigned char zeros[32]; void copied_zeros(void) { unsigned char key[32]; void *(*f)(void *, const void *, size_t) = memcpy; fill(key); use(key); f(key, zeros, 32); }
static void by_copy(const struct ops *o, void *p) { struct ops own = *o; own.wipe(p, 0, 32); } void copied_struct(void) { unsigned char key[32]; fill(key); use(key); by_copy(&ops, key); }
`);
  const names = ['local', 'unprototyped', 'one_of', 'element', 'any_element', 'field', 'own_field', 'returned', 'parameter', 'struct_parameter', 'table_parameter', 'own_table', 'first_of_table', 'by_bytes', 'padded', 'copied_zeros', 'copied_struct'];
  assert.deepEqual(states(r), Object.fromEntries(names.map((n) => [n, 'LOST'])));
  // One helper, and a function that clears for one of its calls only.
  const two = see(`${POINTERS}static void *mine(void *p, int c, size_t n) { use(p); return p; } static void with(void *p, set f) { f(p, 0, 32); } static void put(void *p, int c) { memset(p, c, 32); }
void f(void) { unsigned char key[32], tag[32]; fill(key); use(key); memset(tag, 1, 32); with(tag, mine); with(key, memset); }
void g(void) { unsigned char key[32], tag[32]; fill(key); use(key); put(tag, 7); use(tag); put(key, 0); }
static set same(set f) { return f; } static void returned(void *p, set f) { same(f)(p, 0, 32); }
void h(void) { unsigned char key[32], tag[32]; fill(key); use(key); memset(tag, 1, 32); returned(tag, mine); returned(key, memset); }
`);
  assert.deepEqual(states(two), { f: 'LOST', g: 'LOST', h: 'NOT_APPLICABLE LOST' });
  // One that is given a function the compiler does not know by one of them, whichever is first.
  const [strong, weak] = [['kept', 'explicit_bzero'], ['gone', 'bzero']].map(([f, by]) => `void ${f}(void) { unsigned char key[32]; fill(key); use(key); wipe(key, ${by}); }\n`);
  for (const fns of [strong + weak, weak + strong]) {
    assert.deepEqual(states(see(`#include <strings.h>\nstatic void wipe(void *p, void (*f)(void *, size_t)) { f(p, 32); }\n${fns}`)), { kept: 'PRESENT', gone: 'LOST' });
  }
  // What a pointer starts with is not all it can be once something here sets it.
  const filled = see(`static void nothing(void *p) {} static void (*hook)(void *) = nothing; void set_hook(void (*f)(void *)) { hook = f; }
void f(void) { unsigned char key[32]; hook(key); memset(key, 0, 32); }
`);
  assert.deepEqual(states(filled), { f: 'LOST' });
});

test('a clear through a pointer whose value the IR does not say is found when the compiler finds it', { skip }, (t) => {
  const see = observer(t);
  const src = `${POINTERS}static void init(struct ops *o) { o->init = 0; o->wipe = memset; } static void get(set *out) { *out = memset; }
static set once; __attribute__((constructor)) static void start(void) { once = memset; }
void initialised(void) { unsigned char key[32]; struct ops o; init(&o); fill(key); use(key); o.wipe(key, 0, 32); }
void out_parameter(void) { unsigned char key[32]; set f; get(&f); fill(key); use(key); f(key, 0, 32); }
void set_at_start(void) { unsigned char key[32]; fill(key); use(key); once(key, 0, 32); }
void twice(void) { unsigned char key[32]; set f; get(&f); fill(key); use(key); f(key, 0, 32); f(key, 0, 32); }
void after_another(void) { unsigned char key[32]; set f; get(&f); fill(key); use(key); memset(key, 0, 32); f(key, 0, 32); }
`;
  const r = see(src);
  assert.deepEqual(Object.fromEntries(r.units.map((u) => [u.function, u.state])), { initialised: 'LOST', out_parameter: 'LOST', set_at_start: 'LOST', twice: 'LOST', after_another: 'LOST' });
  const cpp = see(`struct Wiper { void *(*f)(void *, int, unsigned long); Wiper() : f(std::memset) {} void wipe(void *p) { f(p, 0, 32); } };
void constructed() { unsigned char key[32]; Wiper w; fill(key); use(key); w.wipe(key); }
`, { name: 'a.cpp', head: CXX });
  assert.deepEqual(states(cpp), { constructed: 'LOST' });
  // The compiler does not find it either: nothing says that the call clears, so nothing is said of it.
  const other = see(`${POINTERS}extern void setup(struct ops *); extern set given; set mine(void) { return memset; }
void set_elsewhere(void) { unsigned char key[32]; struct ops o; setup(&o); fill(key); use(key); o.wipe(key, 0, 32); }
void from_elsewhere(void) { unsigned char key[32]; fill(key); use(key); given(key, 0, 32); }
`);
  assert.equal(other.state, 'ABSENT', other.reason);
  // A call with other arguments than such a function takes is none, and costs no build.
  const callback = see(`${POINTERS}extern void (*done)(void *, int, size_t, int); set mine(void) { return memset; }
void f(void) { unsigned char key[32]; fill(key); use(key); done(key, 0, 32, 1); }
`);
  assert.deepEqual([callback.state, callback.observationBuilds], ['ABSENT', 1]);
});

test('a lookup that calls itself is not followed for longer than it takes to say so', { skip, timeout: 60000 }, (t) => {
  const r = observer(t)(`${POINTERS}extern int next(void); static void *mine(void *p, int c, size_t n) { return p; } struct node { int k; set f; const struct node *l, *m, *r; };
static set find(const struct node *t, int k) { if (!t) return memset; if (k == t->k) return mine; if (k < t->k) return find(t->l, k); if (k > 7) return find(t->m, k); return find(t->r, k); }
static set pick(int n) { if (n < 1) return mine; if (n < 2) return memset; if (n & 1) return pick(n - 1); return pick(n / 2); }
static const struct node leaf = { 1, 0, 0, 0, 0 }, root = { 5, 0, &leaf, 0, 0 };
void by_tree(void) { unsigned char key[32]; fill(key); use(key); find(&root, next())(key, 0, 32); }
void by_number(void) { unsigned char key[32]; fill(key); use(key); pick(5)(key, 0, 32); }
`);
  // find() can return memset(), and the call is there. pick(5) is memset(), and it is gone.
  assert.equal(states(r).by_tree, 'PRESENT');
  assert.match(states(r).by_number, /LOST|NOT_OBSERVED/);
});

test('a call through a pointer that is there, or that is to no function that clears, stops nothing', { skip }, (t) => {
  const see = observer(t);
  const r = see(`${POINTERS}static set hook = memset; void set_hook(set f) { hook = f; } static set const volatile fixed = memset; static void *mine(void *p, int c, size_t n) { return p; } static const set table[2] = { mine, memset }; struct alg { int id; set wipe; } algs[3] = { { 1, mine }, { 2, memset }, { 0, 0 } };
void hooked(void) { unsigned char key[32]; fill(key); use(key); hook(key, 0, 32); }
void through_volatile(void) { unsigned char key[32]; fill(key); use(key); fixed(key, 0, 32); }
void unknown_element(int n) { unsigned char key[32]; fill(key); use(key); table[n & 1](key, 0, 32); }
void looked_up(int id) { unsigned char key[32]; fill(key); use(key); for (const struct alg *a = algs; a->id; a++) if (a->id == id) a->wipe(key, 0, 32); }
void documented(void) { unsigned char key[32]; void (*f)(void *, size_t) = explicit_bzero; fill(key); use(key); f(key, 32); }
`);
  assert.deepEqual(states(r), { hooked: 'PRESENT', through_volatile: 'PRESENT', unknown_element: 'PRESENT', looked_up: 'PRESENT', documented: 'PRESENT' });
  assert.match(spansOf(r, 'through_volatile')[0].reason, /through a volatile pointer/);
  assert.doesNotMatch(spansOf(r, 'hooked')[0].reason, /volatile/);
  const none = see(`${POINTERS}extern set given; static void *mine(void *p, int c, size_t n) { return p; }
int sevens(void) { unsigned char key[32]; int r = 0; set f = memset; fill(key); f(key, 7, 32); for (int i = 0; i < 32; i++) r = r * 3 + key[i]; return r; }
void not_a_clear(void) { unsigned char key[32]; set f = mine; void (*g)(void *) = fill; g(key); use(key); f(key, 0, 32); }
void not_known(void) { unsigned char key[32]; fill(key); use(key); if (given) given(key, 0, 32); }
static int off(void) { return 0; } void never_the_clear(void) { unsigned char key[32]; set f = off() ? memset : mine; fill(key); use(key); f(key, 0, 32); }
void copied(unsigned char *out) { unsigned char key[32]; void *(*f)(void *, const void *, size_t) = memcpy; fill(key); f(out, key, 32); }
`);
  assert.equal(none.state, 'ABSENT', none.reason);
  // One helper that is given a clear by one function, and something else by the other.
  const given = see(`${POINTERS}static void *mine(void *p, int c, size_t n) { return p; } static void with(void *p, set f) { f(p, 0, 32); }
void other(void) { unsigned char key[32]; fill(key); use(key); with(key, mine); } void out(unsigned char *key) { with(key, memset); }
`);
  assert.deepEqual(states(given), { other: 'NOT_APPLICABLE', out: 'PRESENT' });
  const value = see(`${POINTERS}int f(void) { int a[16], r = 0; set clear = memset; clear(a, 0, sizeof a); for (int i = 0; i < 9; i++) a[use(0) & 15]++; for (int i = 0; i < 16; i++) r = r * 31 + a[i]; return r; }
`);
  assert.deepEqual(states(value), { f: 'NOT_APPLICABLE' });
});

test('what can have written to an object before its clear: no clear of it is an initialiser', { skip }, (t) => {
  const see = observer(t);
  // Each fills the key in a way that leaves its address, or a neighbour's, with somebody else.
  const r = see(`struct iov { void *base; size_t len; }; struct msg { struct iov *iov; size_t n; }; struct xfer { unsigned long long addr; unsigned len; };
extern long readv_(int, const struct iov *, int); extern long recvmsg_(int, struct msg *, int); extern int ioctl_(int, unsigned long, ...);
struct buf { unsigned char *data; size_t len; }; extern int decrypt(struct buf *); extern struct iov dma; extern void dma_start(void);
struct io { int (*read)(struct io *, void *, size_t); };
struct cipher { const void *ops; int bits; }; struct aes { struct cipher base; unsigned char key[32]; }; extern void cipher_setup(struct cipher *);
struct wire { unsigned hdr; unsigned char payload[36]; }; struct packet { unsigned short type, flags; unsigned len; unsigned char key[32]; };
int vector(int fd) { unsigned char key[32]; struct iov v[1]; v[0].base = key; v[0].len = 32; if (readv_(fd, v, 1) != 32) return -1; int d = key[fd & 31]; memset(key, 0, 32); return d; }
int message(int fd) { unsigned char key[64]; struct iov v = { key, 64 }; struct msg m = { &v, 1 }; if (recvmsg_(fd, &m, 0) != 64) return -1; int d = key[fd & 63]; memset(key, 0, 64); return d; }
int integer(int fd) { unsigned char key[32]; struct xfer x = { (unsigned long long)(size_t)key, 32 }; if (ioctl_(fd, 0x4010, &x) < 0) return -1; int d = key[fd & 31]; memset(key, 0, 32); return d; }
int method(struct io *io) { unsigned char key[32]; if (io->read(io, key, 32) < 0) return -1; memset(key, 0, 32); return 0; }
int device(void) { unsigned char key[32]; dma.base = key; dma.len = 32; dma_start(); memset(key, 0, 32); return 0; }
int descriptor(void) { unsigned char key[32]; struct buf b = { key, 32 }; if (decrypt(&b)) return -1; memset(key, 0, 32); return 0; }
int neighbour(int n) { struct aes ctx; ctx.base.bits = n; cipher_setup(&ctx.base); int d = ctx.key[n & 31]; memset(ctx.key, 0, 32); return d; }
void overlaid(void) { struct packet m; struct wire *w = (struct wire *)&m; use(&w->hdr); fill(w->payload); memset(m.key, 0, 32); }
void either(int c) { unsigned char key[32], spare[32]; fill(key); unsigned char *p = c ? spare : key; memset(p, 0, 32); }
void later(int c) { unsigned char spare[32], key[32]; struct buf b; b.len = 32; b.data = spare; if (c) use(spare); fill(key); use(key); b.data = key; memset(b.data, 0, b.len); }
`);
  const lost = Object.fromEntries(['vector', 'message', 'integer', 'method', 'device', 'descriptor', 'neighbour', 'overlaid', 'later'].map((n) => [n, 'LOST']));
  assert.deepEqual(states(r), { ...lost, either: 'PRESENT' });
  const both = see(`int f(int a) { unsigned char key[32], token[32]; unsigned char *p = a ? key : token; fill(p); use(p);
  memset(key, 0, 32);
  memset(token, 0, 32); return 0; }
`);
  assert.deepEqual(states(both), { f: 'LOST LOST' });
  // Written here, and not by a store.
  const other = see(`int swapped(const unsigned *in) { unsigned key[8]; int s = 0; for (int i = 0; i < 8; i++) __atomic_exchange_n(&key[i], in[i], __ATOMIC_SEQ_CST); for (int i = 0; i < 8; i++) s = s * 31 + key[i]; memset(key, 0, 32); return s; }
int spread(const unsigned char *in) { unsigned char key[32]; int s = 0; memset(key, in[0], 32); for (int i = 0; i < 32; i++) s = s * 31 + key[in[i] & 31]; memset(key, 0, 32); return s; }
`);
  assert.deepEqual(states(other), { swapped: 'LOST', spread: 'LOST' });
  // What a second return of setjmp() finds was written on a way that no block leads along.
  const jumps = see(`#include <setjmp.h>
static jmp_buf env;
void f(void) { unsigned char key[32]; if (setjmp(env)) { memset(key, 0, 32); return; } fill(key); use(key); if (use(0)) longjmp(env, 1); }
`);
  assert.deepEqual(states(jumps), { f: 'LOST' });
  const coroutine = see(`#include <coroutine>
struct Task { struct promise_type { Task get_return_object() { return {std::coroutine_handle<promise_type>::from_promise(*this)}; } std::suspend_never initial_suspend() { return {}; }
  std::suspend_always final_suspend() noexcept { return {}; } void return_void() {} void unhandled_exception() {} }; std::coroutine_handle<promise_type> h; };
Task work() { unsigned char key[32]; fill(key); co_await std::suspend_always{}; use(key); std::memset(key, 0, sizeof key); }
`, { name: 'a.cpp', head: CXX, flags: ['-O2', '-std=c++20'] });
  assert.ok(['LOST', 'NOT_OBSERVED'].includes(coroutine.state), coroutine.reason);
});

test('a clear that is one only where it is called, or that goes element by element, is listed', { skip }, (t) => {
  const see = observer(t);
  const r = see(`struct aes { unsigned rk[60]; int n; };
static void zero_word(unsigned *w) { *w = 0; }
static void store32(unsigned char *p, unsigned v) { p[0] = v; p[1] = v >> 8; p[2] = v >> 16; p[3] = v >> 24; }
void word(void) { struct aes key; fill(key.rk); use(key.rk); for (int i = 0; i < 60; i++) zero_word(&key.rk[i]); }
void bytes(void) { unsigned char key[32]; fill(key); use(key); for (int i = 0; i < 8; i++) store32(key + 4 * i, 0); }
void number(unsigned char *out, unsigned n) { store32(out, n); }
`);
  assert.deepEqual(states(r), { word: 'LOST', bytes: 'LOST', number: 'NOT_APPLICABLE' });
  const cpp = see(`#include <algorithm>
#include <array>
#include <utility>
struct Key { std::array<unsigned char, 32> b{}; int n = 0; };
void each() { std::array<unsigned char, 32> key; fill(key.data()); use(key.data()); std::for_each(key.begin(), key.end(), [](unsigned char &b) { b = 0; }); }
void generated() { std::array<unsigned char, 32> key; fill(key.data()); use(key.data()); std::generate(key.begin(), key.end(), [] { return 0; }); }
void exchanged() { Key key; fill(key.b.data()); use(key.b.data()); std::exchange(key, Key{}); }
`, { name: 'a.cpp', head: CXX });
  const last = Object.fromEntries(Object.entries(states(cpp)).map(([f, s]) => [f, s.split(' ').includes('LOST')]));
  assert.deepEqual([last.each, last.generated, last.exchanged], [true, true, true], JSON.stringify(states(cpp)));
  const fortified = see('static const unsigned char zeros[32];\nvoid f(void) { unsigned char key[32]; fill(key); use(key); memcpy(key, zeros, sizeof key); }\n', { flags: ['-O2', '-D_FORTIFY_SOURCE=2'] });
  assert.deepEqual(states(fortified), { f: 'LOST' });
});

test('a byte where a text ends, and a constant that has zeros in it, are not clears', { skip }, (t) => {
  const r = observer(t)(`extern void set(char *, char *); extern int next_line(char *, int); extern long read_some(int, void *, size_t);
struct fe { unsigned long n[5]; }; struct head { unsigned char pad[28], id[4]; };
static const struct fe one = {{1, 0, 0, 0, 0}}, none = {{0}}; static const struct head first = {{0}, "abc"};
void pairs(void) { char key[256]; while (next_line(key, 256)) { char *p = strchr(key, '='); if (!p) continue; *p++ = 0; set(key, p); } }
void lines(int fd) { char key[128]; long n; while ((n = read_some(fd, key, 127)) > 0) { key[n] = 0; set(key, key); } }
void empty(int fd) { char key[128]; for (int i = 0; i < 9; i++) { char *p = key; *p = 0; read_some(fd, p, 128); } }
void set_one(struct fe *key) { *key = one; }
void set_head(struct head *key) { *key = first; }
void set_none(struct fe *key) { *key = none; }
void up(int fd) { char key[128]; read_some(fd, key, 128); for (int i = 0; i < 128; i++) { char *p = &key[i]; *p = 0; } }
void down(int fd) { char key[128]; read_some(fd, key, 128); char *p = key + 128; while (p > key) *--p = 0; }
void rows(int fd) { char key[4][32]; read_some(fd, key, 128); for (int i = 0; i < 4; i++) { char *p = key[i]; for (int j = 0; j < 32; j++) *p++ = 0; } }
`);
  assert.deepEqual(states(r), { set_head: 'NOT_APPLICABLE', set_none: 'PRESENT', up: 'LOST', down: 'LOST', rows: 'LOST' });
});

test('a library function the program calls to clear its own object is not the library\'s clear', { skip }, (t) => {
  const see = observer(t);
  const r = see(`#include <algorithm>
#include <array>
#include <bitset>
#include <unordered_map>
#include <vector>
void array() { std::array<unsigned char, 32> okm; fill(okm.data()); use(okm.data()); okm.fill(0); }
void range() { unsigned char block[64]; fill(block); use(block); std::fill(std::begin(block), std::end(block), 0); }
void assign() { std::vector<unsigned char> buf(48); fill(buf.data()); use(buf.data()); buf.assign(buf.size(), 0); }
void vector() { std::vector<unsigned char> buf(48); fill(buf.data()); use(buf.data()); std::fill(buf.begin(), buf.end(), 0); }
void flags() { std::bitset<256> bits; fill(&bits); use(&bits); bits.reset(); }
void named() { std::vector<unsigned char> key(48); fill(key.data()); use(key.data()); for (auto &b : key) b = 0; }
int map(int n) { std::unordered_map<int, int> m; for (int i = 0; i < n; i++) m[i] = i; m.clear(); return (int)m.size(); }
`, { name: 'a.cpp', head: CXX });
  const by = states(r);
  const own = ['array', 'range', 'assign', 'vector', 'flags'];
  for (const f of own) assert.ok(spansOf(r, f).some((s) => s.state === 'NOT_OBSERVED' && s.reason === UNATTRIBUTED_LOSS), `${f}: ${by[f]}`);
  assert.match(by.named, /LOST/, 'what a loop over a container clears has the name of the container');
  for (const [f, s] of Object.entries(by)) if (!own.includes(f) && f !== 'named') assert.doesNotMatch(s, /LOST|NOT_OBSERVED/, `${f}: a hash table clears its own buckets`);
  // What a library deletes of its own is not the program's, unless a name says that it is a secret.
  mkdirSync(join(see.dir, 'usr', 'include'), { recursive: true });
  writeFileSync(join(see.dir, 'usr', 'include', 'lib.h'), `static inline void lib_mix(unsigned char *out, const unsigned char *in) { for (int i = 0; i < 32; i++) out[i] = in[i] * 7 + 1; }
static inline void lib_sum(unsigned char *out, const unsigned char *in) { unsigned char block[32]; memcpy(block, in, 32); lib_mix(out, block); memset(block, 0, 32); }
static inline void lib_derive(unsigned char *out, const unsigned char *in) { unsigned char key[32]; memcpy(key, in, 32); lib_mix(out, key); memset(key, 0, 32); }
static inline void lib_wipe(void *p, size_t n) { memset(p, 0, n); }
`);
  const lib = `#include "lib.h"
void sum(unsigned char *restrict out, const unsigned char *restrict in) { lib_sum(out, in); }
void derive(unsigned char *restrict out, const unsigned char *restrict in) { lib_derive(out, in); }
void mine(unsigned char *restrict out, const unsigned char *restrict in) { unsigned char block[32]; memcpy(block, in, 32); lib_mix(out, block); lib_wipe(block, 32); }
`;
  assert.deepEqual(states(see(lib, { flags: [...IN_MEMORY_FOR_ALL_THAT_IS_READ, '-Iusr/include'] })), { sum: 'NOT_APPLICABLE', derive: 'LOST', mine: 'NOT_OBSERVED' });
  assert.deepEqual(states(see(lib, { flags: ['-O2', '-Iusr/include'] })), { sum: 'NOT_APPLICABLE', derive: 'NOT_APPLICABLE', mine: 'NOT_APPLICABLE' });
});

test('a volatile loop under a name the compiler does not know as its own is read as the loop it is', { skip }, (t) => {
  const see = observer(t);
  const src = `static void mbedtls_zeroize(void *v, size_t n) { volatile unsigned char *p = (unsigned char *)v; while (n--) *p++ = 0; }
void crypto_wipe(void *secret, size_t size) { volatile unsigned char *v = secret; for (size_t i = 0; i < size; i++) v[i] = 0; }
struct aes { int n; unsigned *rk; unsigned buf[68]; };
static void aes_free(struct aes *ctx) { if (!ctx) return; mbedtls_zeroize(ctx, sizeof *ctx); }
void small(void) { unsigned char key[32]; fill(key); use(key); mbedtls_zeroize(key, sizeof key); }
void large(void) { struct aes key; fill(&key); use(&key); aes_free(&key); }
void own(void) { unsigned char key[64]; fill(key); use(key); crypto_wipe(key, sizeof key); }
void heap(void) { unsigned char *key = malloc(48); if (!key) return; fill(key); use(key); mbedtls_zeroize(key, 48); free(key); }
`;
  for (const flag of ['-Os', '-O1', '-O2', '-O3']) {
    const r = see(src, { flags: [flag] });
    assert.equal(r.state, 'PRESENT', `${flag}: ${r.reason}`);
    for (const u of r.units) assert.equal(u.state, 'PRESENT', `${flag} ${u.function}`);
  }
});

test('a clear the optimiser gives another form is not called short: an allocator, a string, zeroed variables', { skip }, (t) => {
  const see = observer(t);
  const src = `#include <string>
#include <vector>
template <class T> struct Zeroing { using value_type = T; Zeroing() = default; template <class U> Zeroing(const Zeroing<U> &) {}
  T *allocate(std::size_t n) { return static_cast<T *>(::operator new(n * sizeof(T))); } void deallocate(T *p, std::size_t n) { std::memset(p, 0, n * sizeof(T)); ::operator delete(p); } };
template <class T, class U> bool operator==(const Zeroing<T> &, const Zeroing<U> &) { return true; }
template <class T, class U> bool operator!=(const Zeroing<T> &, const Zeroing<U> &) { return false; }
void allocator() { std::vector<unsigned char, Zeroing<unsigned char>> key(32); fill(key.data()); use(key.data()); }
void grown() { std::vector<unsigned char, Zeroing<unsigned char>> key; key.resize(32); fill(key.data()); key.push_back(1); use(key.data()); }
void string() { std::string password(48, 'x'); fill(&password[0]); use(password.data()); for (char &c : password) c = 0; }
`;
  const r = see(src, { name: 'a.cpp', head: CXX });
  assert.deepEqual([r.state, r.units.filter((u) => u.state !== 'PRESENT')], ['PRESENT', []], r.reason);
  const vectors = `#include <vector>
struct Key { unsigned char key[32]; Key() {} Key(const Key &o) { std::memcpy(key, o.key, 32); } ~Key() { std::memset(key, 0, sizeof key); } };
void nested() { std::vector<std::vector<Key>> v; v.resize(1); v[0].reserve(1); v[0].emplace_back(); fill(v[0][0].key); use(v[0][0].key); }
void local() { Key k; fill(k.key); use(k.key); }
`;
  const zeroed = see(vectors, { name: 'a.cpp', head: CXX, flags: ['-O2', '-ftrivial-auto-var-init=zero'] });
  const by = Object.fromEntries(zeroed.units.map((u) => [u.function, u.state]));
  assert.deepEqual([by.nested, by.local], ['PRESENT', 'LOST'], zeroed.reason);
});

test('a clear that cannot be deleted is there: through a volatile pointer, a library, a barrier, a volatile loop', { skip }, (t) => {
  const r = observer(t)(`static void *(*const volatile memset_v)(void *, int, size_t) = memset;
extern void sodium_memzero(void *, size_t);
static void clear_ctx(unsigned char *ctx, int all) { if (all) sodium_memzero(ctx, 32); }
void pointer(void) { unsigned char key[32]; fill(key); use(key); memset_v(key, 0, 32); }
void library(unsigned char *key) { use(key); clear_ctx(key, 1); }
void barrier(void) { unsigned char key[32]; fill(key); use(key); memset(key, 0, 32); __asm__ __volatile__("" : : "r"(key) : "memory"); }
void loop(void) { unsigned char key[32]; fill(key); use(key); volatile unsigned char *p = key; for (int i = 0; i < 32; i++) p[i] = 0; }
`);
  assert.equal(r.state, 'PRESENT');
  assert.deepEqual(states(r), { pointer: 'PRESENT', library: 'PRESENT', barrier: 'PRESENT', loop: 'PRESENT' });
});

test('a zero store folded into other constants is there', { skip }, (t) => {
  // The four zero bytes become the upper half of one eight-byte constant.
  const r = observer(t)(`struct p { unsigned char a, b, c, d; unsigned int e; unsigned long long g; };
void f(struct p *key) { key->a = 1; key->b = 2; key->c = 3; key->d = 4; memset(&key->e, 0, 4); key->g = 7; }
void g(void) { struct p key; fill(&key); use(&key); key.a = 1; key.b = 2; key.c = 3; key.d = 4; memset(&key.e, 0, 4); use(&key); }
`);
  assert.deepEqual(states(r), { f: 'PRESENT', g: 'PRESENT' });
});

test('the address of a local that a setter, a constructor or a copy puts in the caller\'s struct', { skip }, (t) => {
  const see = observer(t);
  const r = see(`struct span { unsigned char *p; size_t n; }; struct op { struct span in; int flags; }; struct req { int rc; unsigned char key[32]; }; struct conn { struct req *cur; int n; };
static void set(struct span *s, unsigned char *p, size_t n) { s->p = p; s->n = n; }
static void clear(struct span *s) { memset(s->p, 0, s->n); s->p = 0; s->n = 0; }
static void attach(struct conn *c, struct req *r) { c->cur = r; c->n++; }
static int finish(struct conn *c) { struct req *r = c->cur; memset(r, 0, sizeof *r); c->cur = 0; return r->rc; }
void setter(struct span *key) { unsigned char buf[32]; fill(buf); use(buf); set(key, buf, sizeof buf); clear(key); }
void copied(struct op *key) { unsigned char buf[32]; fill(buf); use(buf); key->in = (struct span){ buf, 32 }; key->flags |= 1; memset(key->in.p, 0, key->in.n); key->in = (struct span){ 0, 0 }; }
int read_after(struct conn *c) { struct req key; key.rc = use(0); fill(key.key); use(key.key); attach(c, &key); return finish(c); }
void own(struct span *key) { use(key->p); clear(key); }
`);
  const by = states(r);
  for (const f of ['setter', 'copied', 'read_after']) assert.match(by[f], /^(?:LOST|NOT_OBSERVED)$/, `${f}: ${by[f]}`);
  assert.equal(by.setter, 'LOST');
  assert.equal(by.own, 'PRESENT', 'what the caller put there is the caller\'s');
  const cpp = see(`struct Buf { unsigned char *p; size_t n; Buf() : p(nullptr), n(0) {} Buf(unsigned char *p, size_t n) : p(p), n(n) {} void wipe() { std::memset(p, 0, n); } };
struct Job { Buf in; int id; };
void run(Job &j) { unsigned char key[32]; fill(key); use(key); j.in = Buf(key, sizeof key); ++j.id; j.in.wipe(); j.in = Buf(); }
`, { name: 'a.cpp', head: CXX });
  assert.match(states(cpp).run, /LOST|NOT_OBSERVED/);
});

test('an address that is a number for a while is still that address', { skip }, (t) => {
  const r = observer(t)(`#include <stddef.h>
#include <stdint.h>
struct item { long next; unsigned char key[32]; }; typedef uintptr_t handle; struct sess { int rc; unsigned char key[32]; };
static int sess_close(handle h) { struct sess *s = (struct sess *)h; memset(s, 0, sizeof *s); return s->rc; }
void aligned(void) { unsigned char raw[32 + 63]; unsigned char *key = (unsigned char *)((uintptr_t)(raw + 63) & ~(uintptr_t)63); fill(key); use(key); memset(raw, 0, sizeof raw); }
void container(void) { struct item it; unsigned char *key = it.key; struct item *back = (struct item *)((uintptr_t)key - offsetof(struct item, key)); fill(back->key); use(back->key); memset(&it, 0, sizeof it); }
int closed(void) { struct sess key; key.rc = use(0); fill(key.key); use(key.key); return sess_close((handle)&key); }
int low_bits(const unsigned char *in) { unsigned char key[32]; int odd = (uintptr_t)key & 7; memset(key, 0, 32); memcpy(key, in, 32); return use(key) + odd; }
long distance(const unsigned char *in) { unsigned char key[32]; unsigned char *p = key; memset(key, 0, 32); while (*in) *p++ = *in++; long n = p - key; use(key); return n; }
`);
  const by = states(r);
  for (const f of ['aligned', 'container', 'closed']) assert.match(by[f], /LOST|NOT_OBSERVED/, `${f}: ${by[f]}`);
  assert.deepEqual([by.low_bits, by.distance], ['NOT_APPLICABLE', 'NOT_APPLICABLE'], 'its low bits, and how far it is from another');
});

test('what is written through one member of a struct can reach the next', { skip }, (t) => {
  const r = observer(t)(`struct keys { unsigned char iv[16]; unsigned char key[32]; };
int whole(const unsigned char *okm, int n) { struct keys k; memcpy(k.iv, okm, sizeof k); int r = k.key[n & 31]; memset(k.key, 0, sizeof k.key); return r; }
int moved(const unsigned char *okm, int n) { struct keys k; unsigned char *p = k.iv; for (int i = 0; i < 48; i++) p[i] = okm[i]; int r = k.key[n & 31]; memset(k.key, 0, sizeof k.key); return r; }
int sized(const unsigned char *okm, size_t len, int n) { struct keys k; memcpy(k.iv, okm, len); int r = k.key[n & 31]; memset(k.key, 0, sizeof k.key); return r; }
int beside(const unsigned char *okm, int n) { struct keys k; memcpy(k.iv, okm, sizeof k.iv); memset(k.key, 0, sizeof k.key); memcpy(k.key, okm, 32); return use(&k); }
`);
  assert.deepEqual(states(r), { whole: 'LOST', moved: 'LOST', sized: 'LOST', beside: 'NOT_APPLICABLE' });
});

test('an object that is given its default contents again: the part of them that is zeros is a clear', { skip }, (t) => {
  const see = observer(t);
  const r = see(`struct session { int fd; int tries; unsigned char key[32]; }; struct sha { unsigned h[4]; unsigned char key[64]; };
static const struct sha INIT = { .h = { 1, 2, 3, 4 } };
static void reset(struct session *s, int fd) { *s = (struct session){ .fd = fd, .tries = 3 }; }
void literal(void) { struct session key; fill(key.key); use(key.key); key = (struct session){ .fd = -1 }; }
void called(void) { struct session key; fill(key.key); use(key.key); reset(&key, -1); }
void constant(void) { struct sha key = INIT; fill(key.key); use(key.key); key = INIT; }
void first(void) { struct session key; key = (struct session){ .fd = -1 }; fill(key.key); use(key.key); explicit_bzero(&key, sizeof key); }
void kept(struct session *key) { use(key->key); *key = (struct session){ .fd = -1 }; }
void data(const struct session *in) { struct session key; fill(key.key); use(key.key); struct session t = { .fd = 1 }; memcpy(t.key, in->key, 32); key = t; }
`);
  const by = states(r);
  for (const f of ['literal', 'called', 'constant']) assert.match(by[f], /LOST$/, `${f}: ${by[f]}`);
  assert.equal(by.first, 'NOT_APPLICABLE PRESENT');
  assert.doesNotMatch(`${by.kept} ${by.data}`, /LOST|NOT_OBSERVED|PRESENT/, 'one that is there is no wipe to rely on, and other contents are none');
  const cpp = see(`#include <array>
#include <utility>
struct Ctx { std::array<unsigned char, 32> key{}; int rounds = 10; void clear() { *this = Ctx{}; } };
void member() { Ctx key; fill(key.key.data()); use(key.key.data()); key.clear(); }
void exchanged() { Ctx key; fill(key.key.data()); use(key.key.data()); (void)std::exchange(key, Ctx{}); }
`, { name: 'a.cpp', head: CXX });
  assert.match(states(cpp).member, /LOST/);
  assert.match(states(cpp).exchanged, /LOST/);
});

test('clears that go through the fields of elements, a pointer in a struct, a padding copy, or numbers of another type', { skip }, (t) => {
  const r = observer(t)(`struct pair { unsigned hi, lo; }; struct cursor { unsigned char *p; int left; };
static struct ctx none; static struct ctx changed; void change(void) { changed.h[0] = 1; }
void fields(void) { struct pair key[16]; fill(key); use(key); for (int i = 0; i < 16; i++) { key[i].hi = 0; key[i].lo = 0; } }
void one_field(void) { struct pair key[16]; fill(key); use(key); for (int i = 0; i < 16; i++) key[i].hi = 0; explicit_bzero(key, sizeof key); }
void moved(void) { unsigned char key[32]; fill(key); use(key); struct cursor c = { key, 32 }; while (c.left) { *c.p++ = 0; c.left--; } }
void padded(void) { char password[64]; fill(password); use(password); strncpy(password, "", sizeof password); }
void doubles(void) { double key[8]; fill(key); use(key); for (int i = 0; i < 8; i++) key[i] = 0.0; }
void from_static(void) { struct ctx key; fill(&key); use(&key); key = none; }
void not_zero(void) { struct ctx key; fill(&key); use(&key); key = changed; explicit_bzero(&key, sizeof key); }
`);
  assert.deepEqual(states(r), { fields: 'LOST', one_field: 'PRESENT', moved: 'LOST', padded: 'LOST', doubles: 'LOST', from_static: 'LOST', not_zero: 'PRESENT' });
});

test('a function is found under the name its code has: an alias, a destructor, a name outside ASCII', { skip }, (t) => {
  const see = observer(t);
  const r = see(`static int auth_v1(void) { unsigned char key[32]; fill(key); int r = use(key); memset(key, 0, 32); return r; }
int auth(void) __attribute__((alias("auth_v1")));
static int second_v1(void) { unsigned char key[32]; fill(key); int r = use(key); memset(key, 0, 32); return r; }
int second(void) __attribute__((alias("second_v1"))); int third(void) __attribute__((alias("second"))); int call_it(void) { return second_v1(); }
int authentifi\u00e9(void) { unsigned char key[32]; fill(key); int r = use(key); memset(key, 0, 32); return r; }
`);
  const by = states(r);
  assert.deepEqual([by.auth_v1, by.second_v1, by.authentifi\u00e9], ['LOST', 'LOST', 'LOST']);
  const named = see(`namespace cl\u00e9 { int lire() { unsigned char buf[32]; fill(buf); int r = use(buf); std::memset(buf, 0, 32); return r; } }\n`, { name: 'a.cpp', head: CXX, functions: ['cl\u00e9::lire'] });
  assert.deepEqual(states(named), { lire: 'LOST' });
  // clang writes the complete destructor as an alias of the base one.
  const cpp = see(`struct Ctx { unsigned char key[32]; Ctx(); ~Ctx(); };
Ctx::~Ctx() { std::memset(key, 0, sizeof key); }
void test() { Ctx c; fill(c.key); use(c.key); }
`, { name: 'a.cpp', head: CXX });
  assert.equal(states(cpp).test, 'LOST');
});

test('scope.functions finds a function by its symbol and by an alias, and says that an ifunc is not read', { skip }, (t) => {
  const see = observer(t);
  const body = (clear) => `{ unsigned char buf[32]; fill(buf); int r = use(buf); ${clear} return r; }`;
  const [lost, kept] = [body('memset(buf, 0, 32);'), body('explicit_bzero(buf, 32);')];
  const by = (src, name, opts = {}) => { const r = see(src, { functions: [name], ...opts }); return [r.state, r.byName[name]?.state, r.units.map((u) => u.function).join(' ')]; };

  const label = `int auth(void) __asm__("secret_auth"); int auth(void) ${lost}\n`;
  assert.deepEqual(by(label, 'secret_auth'), ['LOST', 'LOST', 'auth']);
  assert.deepEqual(by(label, 'auth'), ['LOST', 'LOST', 'auth']);

  const alias = (b) => `static int auth_v1(void) ${b}\nint auth(void) __attribute__((alias("auth_v1"))); int again(void) __attribute__((alias("auth")));\n`;
  for (const name of ['auth', 'again']) assert.deepEqual([by(alias(lost), name), by(alias(kept), name)], [['LOST', 'LOST', 'auth_v1'], ['PRESENT', 'PRESENT', 'auth_v1']]);
  const cpp = `namespace app { struct Ctx { unsigned char key[32]; int rekey(); ~Ctx(); }; Ctx::~Ctx() { std::memset(key, 0, 32); } int rekey_v1(Ctx *) asm("rekey_v1"); int rekey_v1(Ctx *) ${lost.replace('memset', 'std::memset')} int rekey(Ctx *) __attribute__((alias("rekey_v1"))); }\n`;
  const inCpp = { name: 'a.cpp', head: CXX };
  assert.deepEqual(by(cpp, 'app::rekey', inCpp), ['LOST', 'LOST', 'rekey_v1']);
  // The alias of its destructor does not make a class the name of a function.
  assert.deepEqual(by(cpp, 'app::Ctx', inCpp), ['NOT_APPLICABLE', undefined, '']);
  const ring = 'namespace app { template <class T> struct Ring { T v[8]; ~Ring(); }; template <class T> Ring<T>::~Ring() { std::memset(v, 0, sizeof v); } template struct Ring<int>; }\nint f() { app::Ring<int> r; fill(r.v); return use(r.v); }\n';
  assert.deepEqual(by(ring, 'app::Ring', inCpp), ['NOT_APPLICABLE', undefined, '']);
  // What assembly outside of functions names it.
  for (const text of ['.symver auth_v1, auth@@V1', '.globl auth; .set auth, auth_v1', 'auth = auth_v1']) {
    assert.deepEqual(by(`__attribute__((used)) int auth_v1(void) ${lost}\n__asm__("${text}");\n`, 'auth'), ['LOST', 'LOST', 'auth_v1'], text);
    assert.deepEqual(by(`__attribute__((used)) int auth_v1(void) ${lost}\n__asm__("${text}");\n`, 'aut'), ['NOT_APPLICABLE', undefined, ''], text);
  }

  const ifunc = `int auth_v1(void) ${kept}\nstatic int (*pick(void))(void) { return auth_v1; }\nint auth(void) __attribute__((ifunc("pick"))); int again(void) __attribute__((alias("auth")));\n`;
  for (const name of ['auth', 'again']) {
    const r = see(ifunc, { functions: [name] });
    assert.deepEqual([r.state, r.byName[name].state], ['NOT_OBSERVED', 'NOT_OBSERVED'], name);
    assert.match(r.reason, new RegExp(`^${name} is an ifunc: which function runs is decided when the program is loaded; name the functions it can be`));
  }
  assert.deepEqual(by(ifunc, 'auth_v1'), ['PRESENT', 'PRESENT', 'auth_v1']);
  // Beside one that is there, it is still open.
  assert.equal(see(ifunc, { functions: ['auth_v1', 'auth'] }).state, 'NOT_OBSERVED');

  // The versions of one function have its name, and all of them are read.
  const versions = (one, other) => `__attribute__((cpu_specific(generic))) int auth(void) ${one}\n__attribute__((cpu_specific(haswell))) int auth(void) ${other}\n__attribute__((cpu_dispatch(generic, haswell))) int auth(void);\n`;
  assert.deepEqual([versions(lost, kept), versions(kept, lost), versions(kept, kept)].map((v) => by(v, 'auth')[0]), ['LOST', 'LOST', 'PRESENT']);

  const declared = `extern int auth(void); int other(void) ${lost}\nint caller(void) { return auth(); }\n`;
  assert.deepEqual([by(declared, 'auth'), by(declared, 'no_such')], [['NOT_APPLICABLE', undefined, ''], ['NOT_APPLICABLE', undefined, '']]);
});

test('one helper that sets a pad and clears a key: the loss is of the call that clears', { skip }, (t) => {
  const r = observer(t)(`static void set(void *p, int v, size_t n) { memset(p, v, n); }
static void set_bytes(unsigned char *p, unsigned char v, size_t n) { while (n--) *p++ = v; }
void f(void) { unsigned char key[32], pad[32]; set(pad, 0x36, 32); fill(key); use(key); use(pad); set(key, 0, 32); }
void g(void) { unsigned char key[32], pad[32]; set_bytes(pad, 0x36, 32); fill(key); use(key); use(pad); set_bytes(key, 0, 32); }
`);
  assert.deepEqual(states(r), { f: 'LOST', g: 'LOST' });
});

test('a clear that cannot be deleted is not called lost inside a container, whatever becomes of its copies', { skip }, (t) => {
  const see = observer(t);
  const head = `${CXX}#include <algorithm>\n#include <deque>\n#include <memory>\n#include <string>\n#include <unordered_map>\n#include <vector>\n`;
  const secret = (wipe) => `struct Secret { unsigned char key[32]; Secret() = default; Secret(const Secret &o) { std::memcpy(key, o.key, 32); } Secret &operator=(const Secret &o) { std::memcpy(key, o.key, 32); return *this; }
  bool operator<(const Secret &o) const { return std::memcmp(key, o.key, 32) < 0; } ~Secret() { ${wipe} } };\n`;
  const loop = 'volatile unsigned char *p = key; for (int i = 0; i < 32; i++) p[i] = 0;';
  const barrier = 'std::memset(key, 0, 32); __asm__ __volatile__("" : : "r"(key) : "memory");';
  const uses = `void deque() { std::deque<Secret> q(3); for (auto &s : q) { fill(s.key); use(s.key); } }
void sorted() { std::vector<Secret> v(3); for (auto &s : v) fill(s.key); std::sort(v.begin(), v.end()); use(v[0].key); }
`;
  for (const [wipe, flags] of [[loop, ['-O2']], [barrier, ['-O2', '-D_FORTIFY_SOURCE=2']], [barrier, ['-O1']]]) {
    const r = see(secret(wipe) + uses, { name: 'a.cpp', head, flags });
    assert.equal(r.state, 'PRESENT', `${flags.join(' ')}: ${r.reason}`);
  }
  // A swap clears what is written next, and a local whose destructor clears it again and shows it.
  const moving = see(`struct Secret { unsigned char key[32]; Secret() { fill(key); } ~Secret() { ${barrier} } bool operator<(const Secret &o) const { return std::memcmp(key, o.key, 32) < 0; }
  Secret(Secret &&o) noexcept { std::memcpy(key, o.key, 32); std::memset(o.key, 0, 32); } Secret &operator=(Secret &&o) noexcept { std::memcpy(key, o.key, 32); std::memset(o.key, 0, 32); return *this; } };
void sorted() { std::vector<Secret> v(3); std::sort(v.begin(), v.end()); use(v[0].key); }
`, { name: 'a.cpp', head, flags: ['-Os'] });
  assert.doesNotMatch(JSON.stringify(states(moving)), /LOST/);
  const map = see(`struct Key { unsigned char key[32]; ~Key() { std::memset(key, 0, 32); } };
void f() { std::unordered_map<std::string, std::unique_ptr<Key>> m; auto k = std::make_unique<Key>(); fill(k->key); use(k->key); m["a"] = std::move(k); m.clear(); }
`, { name: 'a.cpp', head, flags: ['-O2', '-D_FORTIFY_SOURCE=2'] });
  assert.doesNotMatch(JSON.stringify(states(map)), /"[^"]*LOST[^"]*"/, 'a call became inline stores: that is no short clear');
});

test('a clear that goes with the memory it clears is no loss, in a function that uses no stack', { skip }, (t) => {
  const see = observer(t);
  const src = `#include <stdint.h>
struct words { uint64_t w[4]; }; struct block { uint64_t w[32]; };
extern void take(uint64_t); extern void get(void *, size_t); extern struct words derive(const uint8_t *); extern uint64_t sum(struct block);
void registers(uint64_t x) { uint64_t key[2]; key[0] = x; key[1] = x * 3; take(key[0] ^ key[1]); memset(key, 0, sizeof key); }
void scratch(uint64_t x) { uint64_t w[2]; w[0] = x; w[1] = x * 3; take(w[0] ^ w[1]); memset(w, 0, sizeof w); }
static inline uint64_t mixed(uint64_t x) { uint64_t key[2]; key[0] = x; key[1] = x * 5; uint64_t r = key[0] ^ key[1]; memset(key, 0, sizeof key); return r; }
void inlined(uint64_t x) { take(mixed(x) + 1); }
static inline uint64_t folded(struct words key) { uint64_t r = key.w[0] ^ key.w[1] ^ key.w[2] ^ key.w[3]; memset(&key, 0, sizeof key); return r; }
void by_value(const struct words *in) { take(folded(*in)); }
void indexed(uint32_t x, int n) { uint32_t key[16]; for (int i = 0; i < 16; i++) key[i] = x * i + 1; for (int i = 0; i < n; i++) take(key[(x + i) & 15]); memset(key, 0, sizeof key); }
void partly(uint32_t x) { struct { uint32_t k; uint8_t buf[32]; } secret; secret.k = x; get(secret.buf, 32); take(secret.k + secret.buf[3]); memset(&secret, 0, sizeof secret); }
/* In these the local is gone from the optimised IR, and what was in it is on the stack:
   the code generator gets at the elements of a vector there, a function fills the
   temporary for what it returns, and a copy is made for a call. */
void elements(void) { uint8_t raw[32], key[32]; get(raw, 32); memcpy(key, raw, 32); for (int i = 0; i < 32; i++) key[i] ^= 0x36; uint64_t s = 0; for (int i = 0; i < 32; i++) s = s * 31 + key[i]; take(s); memset(key, 0, 32); explicit_bzero(raw, 32); }
void returned(const uint8_t *in) { struct words key; key = derive(in); take(key.w[0] ^ key.w[1] ^ key.w[2] ^ key.w[3]); memset(&key, 0, sizeof key); }
void handed(const struct block *in) { struct block key = *in; take(sum(key)); memset(&key, 0, sizeof key); }
`;
  const r = see(src, { head: '#define _GNU_SOURCE\n#include <string.h>\n' });
  assert.deepEqual(states(r), {
    registers: 'NOT_APPLICABLE', scratch: 'NOT_APPLICABLE', inlined: 'NOT_APPLICABLE', by_value: 'NOT_APPLICABLE',
    indexed: 'LOST', partly: 'LOST', elements: 'LOST PRESENT', returned: 'LOST', handed: 'LOST',
  });
  assert.match(spansOf(r, 'registers')[0].reason, /^deleted with the memory it clears/);
  const only = (flags) => see('extern void take(unsigned long);\nvoid f(unsigned long x) { unsigned long key[2]; key[0] = x; key[1] = x * 3; take(key[0] ^ key[1]); memset(key, 0, sizeof key); }\n', { flags });
  assert.deepEqual([['-O0'], ['-O1'], ['-O2', '-g'], ['-O3', '-march=x86-64-v3'], ['-O2', '-fno-omit-frame-pointer']].map((f) => only(f).state), ['PRESENT', 'NOT_APPLICABLE', 'NOT_APPLICABLE', 'NOT_APPLICABLE', 'NOT_APPLICABLE']);
  // Where that cannot be read, the clear is gone and that is what is said.
  assert.deepEqual(states(only(['-O2', '-masm=intel'])), { f: 'LOST' });
});

test('a pointer variable that is given another object: what is done through it then is not done to the first', { skip }, (t) => {
  const r = observer(t)(`#include <stdint.h>
static __attribute__((noinline)) unsigned hash(const uint8_t *p, int n) { unsigned h = 7; for (int i = 0; i < n; i++) h = h * 31 + p[i]; return h; }
static void wipe(void *p, size_t n) { memset(p, 0, n); __asm__ volatile("" : : "r"(p) : "memory"); }
struct part { uint8_t *p; size_t n; };
void pad(const uint8_t *in, uint8_t *out) { uint8_t key[64], mac[32], *p;
  for (p = key; p < key + 64; p++) *p = in[p - key]; unsigned h = hash(key, 64); memset(key, 0, 64);
  for (p = mac; p < mac + 32; p++) *p = h >> ((p - mac) & 7); memcpy(out, mac, 32); p = mac; wipe(p, 32); }
void parts(const uint8_t *in, uint8_t *out) { uint8_t key[32], salt[16]; struct part all[2] = { { key, 32 }, { salt, 16 } };
  for (int i = 0; i < 32; i++) key[i] = in[i]; for (int i = 0; i < 16; i++) salt[i] = in[32 + i]; *out = hash(key, 32) ^ hash(salt, 16); memset(key, 0, 32); wipe(all[1].p, 16); }
void either(const uint8_t *in, uint8_t *out) { uint8_t key[32], salt[16], *p = key;
  for (int i = 0; i < 32; i++) p[i] = in[i]; unsigned h = hash(p, 32); memset(p, 0, 32); p = salt; if (h & 1) { memcpy(p, out, 16); h += hash(p, 16); } else wipe(p, 16); *out = h; }
void same(const uint8_t *in, uint8_t *out) { uint8_t key[32], *p = key; for (int i = 0; i < 32; i++) p[i] = in[i]; *out = hash(p, 32); p = key; wipe(p, 32); }
`);
  // The clear in `wipe` comes first, then the one of the key. There is nothing in the salt that `either` clears.
  assert.deepEqual(states(r), { pad: 'PRESENT LOST', parts: 'PRESENT LOST', either: 'NOT_APPLICABLE LOST', same: 'PRESENT' });
});

// What a pointer points to, and what is in the memory, can change in ways the reader
// does not follow. Then the compiler has to be asked, and is: none of these is PRESENT.
const INDIRECT = `#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
static __attribute__((noinline)) unsigned hash(const uint8_t *p, int n) { unsigned h = 7; for (int i = 0; i < n; i++) h = h * 31 + p[i]; return h; }
static void wipe(void *p, size_t n) { memset(p, 0, n); __asm__ volatile("" : : "r"(p) : "memory"); }
static __attribute__((noinline)) void load(uint8_t *k, const uint8_t *in, int n) { for (int i = 0; i < n; i++) k[i] = in[i] ^ 7; }
`;
test('a pointer that is changed through its address, a copy of a struct or an index points to what is not known', { skip }, (t) => {
  const c = observer(t)(`${INDIRECT}struct part { uint8_t *p; size_t n; };
static struct part over(uint8_t *p, size_t n) { struct part c; c.p = p; c.n = n; return c; }
static void retarget(struct part *c, uint8_t *p, size_t n) { c->p = p; c->n = n; }
void address(const uint8_t *in, uint8_t *out) { uint8_t key[32], salt[16], *p = key, **pp = &p;
  load(p, in, 32); unsigned h = hash(p, 32); memset(key, 0, 32); *pp = salt; load(p, out, 16); h += hash(p, 16); wipe(p, 16); *out = h; }
void copied(const uint8_t *in, uint8_t *out) { uint8_t key[32], salt[16]; struct part c = { key, 32 }, other = { salt, 16 };
  load(c.p, in, 32); unsigned h = hash(c.p, 32); memset(key, 0, 32); c = other; load(c.p, out, 16); h += hash(c.p, 16); wipe(c.p, 16); *out = h; }
void returned(const uint8_t *in, uint8_t *out) { uint8_t key[32], salt[16]; struct part c = { key, 32 };
  load(c.p, in, 32); unsigned h = hash(c.p, 32); memset(key, 0, 32); c = over(salt, 16); load(c.p, out, 16); h += hash(c.p, 16); wipe(c.p, 16); *out = h; }
void indexed(const uint8_t *in, uint8_t *out) { uint8_t key[32], salt[2][16], *all[2]; all[0] = key;
  load(all[0], in, 32); unsigned h = hash(all[0], 32); memset(key, 0, 32); for (int i = 0; i < 2; i++) all[i] = salt[i]; load(all[0], out, 32); h += hash(all[0], 16); wipe(all[0], 16); *out = h; }
static void put(uint8_t **pp, const uint8_t *s, size_t n) { memcpy(*pp, s, n); *pp += n; }
void cursor(const uint8_t *in, uint8_t *out) { uint8_t key[64], mac[16], *p = key; put(&p, in, 32); put(&p, in + 32, 32); unsigned h = hash(key, 64); memset(key, 0, 64);
  p = mac; for (int i = 0; i < 16; i++) p[i] = h >> (i & 7); memcpy(out, p, 16); wipe(p, 16); }
void given(const uint8_t *in, uint8_t *out) { uint8_t key[32]; struct part c = { out, 32 }; retarget(&c, key, 32);
  load(c.p, in, 32); unsigned h = hash(c.p, 32); memset(c.p, 0, 32); *out = h; }
`, { functions: ['address', 'copied', 'returned', 'indexed', 'cursor', 'given'] });
  assert.equal(c.state, 'LOST');
  for (const [name, { state }] of Object.entries(c.byName)) assert.match(state, /^(?:LOST|NOT_OBSERVED)$/, name);
  // put() moves the pointer and does not keep its address: after `p = mac` it is known again.
  assert.deepEqual([c.byName.cursor.state, c.byName.given.state], ['LOST', 'LOST']);

  const cpp = observer(t)(`${INDIRECT}
void reference(const uint8_t *in, uint8_t *out) { uint8_t key[32], salt[16], *p = key, *&cur = p;
  load(p, in, 32); unsigned h = hash(p, 32); memset(key, 0, 32); cur = salt; load(p, out, 16); h += hash(p, 16); wipe(p, 16); *out = h; }
void closure(const uint8_t *in, uint8_t *out) { uint8_t key[32], salt[16], *p = key; auto next = [&] { p = salt; };
  load(p, in, 32); unsigned h = hash(p, 32); memset(key, 0, 32); next(); load(p, out, 16); h += hash(p, 16); wipe(p, 16); *out = h; }
void length(const uint8_t *in, uint8_t *out) { uint8_t key[32];
  load(key, in, 32); unsigned h = hash(key, 32); size_t n = 32; size_t &left = n; left = 8; memset(key, 0, n); h += hash(key, 32); memset(key, 0, 32); *out = h; }
}
`, { name: 'a.cpp', functions: ['reference', 'closure', 'length'] });
  assert.equal(Object.keys(cpp.byName).length, 3);
  for (const [name, { state }] of Object.entries(cpp.byName)) assert.match(state, /^(?:LOST|NOT_OBSERVED)$/, name);
});

test('memory whose address was put somewhere can be written to by a function that is not given it', { skip }, (t) => {
  const r = observer(t)(`${INDIRECT}static uint8_t *kept; extern int more(void);
static __attribute__((noinline)) void keep(uint8_t *p) { kept = p; }
static __attribute__((noinline)) void refill(const uint8_t *in) { if (kept) load(kept, in, 32); }
void registered(const uint8_t *in, uint8_t *out) { uint8_t key[32]; keep(key); refill(in); unsigned h = hash(key, 32); memset(key, 0, 32); refill(in + 32); h += hash(key, 32); memset(key, 0, 32); *out = h; }
void through(const uint8_t *in, uint8_t *out) { uint8_t key[32], salt[32], *p = salt, **pp = &p; load(salt, out, 32); unsigned h = hash(p, 32); *pp = key;
  load(key, in + 32, 32); h += hash(key, 32); memset(key, 0, 32); load(p, in, 32); h += hash(key, 32); memset(key, 0, 32); *out = h; }
void twice(const uint8_t *in, uint8_t *out) { uint8_t key[32]; load(key, in, 32); unsigned h = hash(key, 32); memset(key, 0, 32); h += more(); h += hash(key, 32); memset(key, 0, 32); *out = h; }
void halves(void) { uint8_t key[32]; for (int i = 0; i < 2; i++) { fill(key); use(key); memset(key, 0, 32); } more(); memset(key, 0, 32); }
`, { functions: ['registered', 'through', 'twice', 'halves'] });
  assert.deepEqual([r.byName.registered.state, r.byName.through.state], ['LOST', 'LOST']);
  // fill() may have told more() of the key. Nothing says that it did, or that more() writes to it.
  assert.deepEqual(r.byName.halves.spans.map((x) => x.state), ['PRESENT', 'NOT_OBSERVED']);
  assert.match(r.byName.halves.reason, /clears the same object before it, but whether something that may know the address/);
  // more() cannot know of this key, and there is nothing in it that the second clear would clear.
  assert.equal(r.byName.twice.state, 'PRESENT');
});

test('an address that leaves its variable as a number or as bytes is as far away as one that is stored', { skip }, (t) => {
  const see = observer(t);
  const start = `${INDIRECT}static uint8_t *kept; static uintptr_t number;
static __attribute__((noinline)) void refill(const uint8_t *in) { load(kept, in, 32); }
static __attribute__((noinline)) void renumber(const uint8_t *in) { load((uint8_t *)number, in, 32); }
`;
  const ways = {
    atomic: '__atomic_store_n(&kept, key, __ATOMIC_RELEASE);', swapped: '__atomic_exchange_n(&kept, key, __ATOMIC_ACQ_REL);', compared: '{ uint8_t *was = 0; __atomic_compare_exchange_n(&kept, &was, key, 0, __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE); }',
    bytes: 'uint8_t *p = key; memcpy(&kept, &p, sizeof p);', bcopied: 'uint8_t *p = key; bcopy(&p, &kept, sizeof p);', member: 'struct { long n; uint8_t *p; } s = { 1, key }; memcpy(&kept, &s.p, sizeof s.p);',
    again: 'uint8_t *p = key, *q; memcpy(&q, &p, sizeof p); __atomic_store_n(&kept, q, __ATOMIC_RELEASE);', pun: 'uint8_t *p = key; number = *(uintptr_t *)&p;', opaque: '__asm__("" : "=r"(number) : "0"(key));',
  };
  const once = see(`${start}${Object.entries(ways).map(([name, put]) => `void ${name}(const uint8_t *in, uint8_t *out) { uint8_t key[32]; ${put} ${/number/.test(put) ? 'renumber' : 'refill'}(in); *out = hash(key, 32); memset(key, 0, 32); }`).join('\n')}\n`);
  assert.deepEqual(states(once), Object.fromEntries(Object.keys(ways).map((n) => [n, 'LOST'])));
  const twice = see(`${start}${Object.entries(ways).map(([name, put]) => { const fill = /number/.test(put) ? 'renumber' : 'refill'; return `void ${name}(const uint8_t *in, uint8_t *out) { uint8_t key[32]; ${put} ${fill}(in); unsigned h = hash(key, 32); memset(key, 0, 32); ${fill}(in + 32); h += hash(key, 32); memset(key, 0, 32); *out = h; }`; }).join('\n')}\n`);
  assert.deepEqual(states(twice), Object.fromEntries(Object.keys(ways).map((n) => [n, 'PRESENT LOST'])));
  // And what is found there later is the same memory.
  const found = see(`${start}void entry(const uint8_t *in, uint8_t *out) { uint8_t key[32], *p = key; memcpy(&kept, &p, sizeof p); load(kept, in, 32); *out = hash(kept, 32); memset(kept, 0, 32); }
`, { functions: ['entry'] });
  assert.deepEqual(states(found), { entry: 'LOST' });
  // What is reduced to its low bits or copied to another variable is not away.
  const kept = see(`${start}extern int more(void);
void entry(const uint8_t *in, uint8_t *out) { uint8_t key[32], *p = key, *q; memcpy(&q, &p, sizeof q); load(q, in, 32); unsigned h = hash(q, 32) + ((uintptr_t)p % 16 == 0); memset(key, 0, 32); h += more(); h += hash(key, 32); memset(key, 0, 32); *out = h; }
`);
  assert.deepEqual(states(kept), { entry: 'PRESENT NOT_APPLICABLE' });
});

test('an exchange with memory puts the address there', () => {
  // clang-18 makes a number of the pointer first. The instructions take a pointer as well.
  const lends = (text) => { const ir = new IrModule(`source_filename = "a.c"\ntarget triple = "x"\n\n@g = global ptr null\n\ndefine void @f(ptr %p, ptr %q) {\n  ${text}\n  ret void\n}\n`); return ir.lends(ir.functions.get('f'), '%p'); };
  assert.deepEqual(['cmpxchg ptr @g, ptr null, ptr %p seq_cst seq_cst', 'atomicrmw xchg ptr @g, ptr %p seq_cst'].map((x) => lends(`%x = ${x}`)), [true, true]);
  assert.deepEqual(['cmpxchg ptr %p, ptr null, ptr %q seq_cst seq_cst', 'atomicrmw xchg ptr %p, ptr %q seq_cst'].map((x) => lends(`%x = ${x}`)), [false, false], 'an exchange in the object itself');
});

test('a pointer that is set in a thousand places, none of them known, is one unknown pointer', () => {
  // The stack pointer of an interpreter: `sp` is given to a function in each case of
  // a switch in a loop. Every load of it can see what each of those calls left there.
  const n = 1000;
  const cases = Array.from({ length: n }, (_, k) => `c${k}:
  %a${k} = load ptr, ptr %sp
  %b${k} = getelementptr i8, ptr %a${k}, i64 8
  store ptr %b${k}, ptr %sp
  call void @step(ptr %sp)
  br label %loop
`).join('\n');
  const ir = new IrModule(`source_filename = "a.c"
target triple = "x"

declare void @step(ptr)

define void @f(ptr %p, i32 %op) {
  %sp = alloca ptr
  store ptr %p, ptr %sp
  br label %loop

loop:
  %top = load ptr, ptr %sp
  switch i32 %op, label %end [
${Array.from({ length: n }, (_, k) => `    i32 ${k}, label %c${k}`).join('\n')}
  ]

${cases}
end:
  ret void
}
`);
  const f = ir.functions.get('f');
  const top = f.body.findIndex((x) => x.text.startsWith('%top'));
  assert.equal(f.stored('%sp', top).filter((x) => x.value === null).length, 1);
  assert.deepEqual(ir.roots(f, '%top', top).map((r) => r.kind).sort(), ['param', 'unknown']);
});

test('memory that another thread or a device fills while the program waits is not known to be clean', { skip }, (t) => {
  const r = observer(t)(`${INDIRECT}static uint8_t *volatile rx; static volatile int go, done;
static inline void wait_for(int r) { go = r; while (done < r) ; }
void entry(uint8_t *out) { uint8_t key[32]; rx = key; wait_for(1); unsigned h = hash(key, 32); memset(key, 0, 32); wait_for(2); h += hash(key, 32); memset(key, 0, 32); *out = h; }
void polled(uint8_t *out) { uint8_t key[32]; rx = key; while (done < 1) ; unsigned h = hash(key, 32); memset(key, 0, 32); while (done < 2) ; h += hash(key, 32); memset(key, 0, 32); *out = h; }
`);
  assert.deepEqual(states(r), { entry: 'PRESENT NOT_OBSERVED', polled: 'PRESENT NOT_OBSERVED' });
  assert.match(r.reason, /a function called since then or another thread, wrote to it could not be established/);
});

test('a function the compiler makes a version of for each argument is read in all of them', { skip }, (t) => {
  const r = observer(t)(`${INDIRECT}typedef unsigned (*mix)(unsigned, unsigned); extern int rounds(int);
static unsigned mix_a(unsigned x, unsigned y) { return x * 31 + y; }
static unsigned mix_b(unsigned x, unsigned y) { return (x ^ y) * 16777619u; }
static __attribute__((noinline)) unsigned one(const uint8_t *in, uint8_t *out, mix f) { uint8_t key[32]; unsigned h = 7; load(key, in, 32);
  for (int r = 0; r < rounds(3); r++) for (int i = 0; i < 32; i++) h = f(h, key[i]); for (int i = 0; i < rounds(16); i++) out[i + 8] = f(h, i); memset(key, 0, 32); return h; }
void entry(const uint8_t *in, uint8_t *out) { out[0] = one(in, out, mix_a); out[1] = one(in + 32, out + 32, mix_b); }
`);
  assert.deepEqual(states(r), { one: 'LOST' });
});

test('an object that is cleared to be used again is not the end of a secret', { skip }, (t) => {
  const see = observer(t);
  const src = `struct flow_key { unsigned src, dst; unsigned short sport, dport; unsigned char proto, pad[3]; };
static inline unsigned hash(const struct flow_key *k) { return k->src * 31u ^ k->dst * 17u ^ k->sport ^ ((unsigned)k->dport << 16) ^ k->proto; }
unsigned tab[256];
unsigned constant(unsigned s, unsigned d) { struct flow_key key; memset(&key, 0, sizeof key); key.src = s; key.dst = d; unsigned v = tab[hash(&key) & 255]; if (v) return v;
  memset(&key, 0, sizeof key); key.proto = 6; return tab[hash(&key) & 255]; }
unsigned sometimes(unsigned s, unsigned d, int any) { struct flow_key key = { 0 }; key.src = s; key.dst = d; unsigned v = tab[hash(&key) & 255]; if (v) return v;
  memset(&key, 0, sizeof key); if (!any) key.dst = d; return tab[hash(&key) & 255]; }
void marked(void) { struct { int fd; unsigned char key[32]; } key; fill(key.key); use(key.key); memset(&key, 0, sizeof key); key.fd = -1; }
`;
  const by = states(see(src, { flags: IN_MEMORY_FOR_ALL_THAT_IS_READ }));
  assert.deepEqual([by.constant, by.sometimes, by.marked], ['NOT_APPLICABLE NOT_OBSERVED', 'NOT_APPLICABLE NOT_OBSERVED', 'LOST'], 'a mark that nobody reads is not a use');
  const small = states(see(src));
  assert.deepEqual([small.constant, small.sometimes, small.marked], ['NOT_APPLICABLE NOT_APPLICABLE', 'NOT_APPLICABLE NOT_APPLICABLE', 'LOST']);
});

test('optimisation levels, debug information, sanitizers and fortified headers do not change the answer', { skip }, (t) => {
  const see = observer(t);
  const src = `static void say(int n) { use(n ? "one" : "two"); use("three"); }
void lost(void) { unsigned char key[32]; fill(key); say(use(key)); memset(key, 0, 32); }
void kept(unsigned char *key) { use(key); say(1); memset(key, 0, 32); }
`;
  for (const flags of [['-O2', '-g'], ['-O3', '-ggdb3'], ['-Os'], ['-Oz'], ['-O1'], ['-O2', '-D_FORTIFY_SOURCE=2'], ['-O2', '-fPIC', '-fno-plt'], ['-O2', '-ffunction-sections', '-fcoverage-mapping', '-fprofile-instr-generate'], ['-O2', '-fbasic-block-sections=all'], ['-O2', '--coverage']]) {
    assert.deepEqual(states(see(src, { flags })), { lost: 'LOST', kept: 'PRESENT' }, flags.join(' '));
  }
  // A byte that is set to itself in a loop is a question that asks itself.
  assert.deepEqual(states(see(`static void set(unsigned char *key, int n, int c) { for (; n; n--) { memset(key, c, 32); c = c; } }
void f(unsigned char *key) { use(key); set(key, 3, 0); explicit_bzero(key, 32); }
`)), { f: 'PRESENT' });
  // Debug information moves C++ landing pads, so the caller's is kept in every build.
  const cpp = `extern void more(unsigned char *);
struct Key { unsigned char key[32]; Key() { more(key); } ~Key() { std::memset(key, 0, sizeof key); } };
void handle() { Key k; more(k.key); }
void handle2(Key *h) { h->~Key(); more(h->key); }
`;
  for (const flags of [['-O2'], ['-O2', '-g']]) assert.deepEqual(new Set(Object.values(states(see(cpp, { flags, name: 'a.cpp', head: CXX }))).join(' ').split(' ')), new Set(['LOST', 'PRESENT']), flags.join(' '));
  for (const flags of [[], ['-O0'], ['-O0', '-g']]) assert.deepEqual(states(see(src, { flags })), { lost: 'PRESENT', kept: 'PRESENT' }, flags.join(' '));
});

test('the control and the wipe are read in the forms AVX gives them', { skip }, (t) => {
  const see = observer(t);
  const src = 'void f(void) { unsigned char key[64]; fill(key); use(key); memset(key, 0, 64); }\nvoid g(void) { unsigned char key[64]; fill(key); memset(key, 0, 64); use(key); }\n';
  for (const flag of ['-mavx2', '-mavx512f', '-march=x86-64-v4']) assert.deepEqual(states(see(src, { flags: ['-O2', flag] })), { f: 'LOST', g: 'PRESENT' }, flag);
});

test('other architectures: a call that clears is read everywhere, inline zero stores on AArch64 too', { skip }, (t) => {
  const see = observer(t);
  const head = 'typedef __SIZE_TYPE__ size_t;\nvoid *memset(void *, int, size_t); void explicit_bzero(void *, size_t);\nextern void fill(void *); extern int use(const void *);\n';
  const src = `void lost(void) { unsigned char key[4096]; fill(key); use(key); memset(key, 0, sizeof key); }
void kept(void) { unsigned char key[4096]; fill(key); use(key); explicit_bzero(key, sizeof key); }
void param(unsigned char *key) { use(key); memset(key, 0, 4096); }
`;
  for (const target of ['aarch64-linux-gnu', 'aarch64-none-elf', 'mips-linux-gnu', 'armv7a-none-eabi', 'riscv64-unknown-elf', 'i386-pc-linux-gnu', 'thumbv7m-none-eabi']) {
    const r = see(src, { head, flags: ['-O2', `--target=${target}`] });
    assert.deepEqual(states(r), { lost: 'LOST', kept: 'PRESENT', param: 'PRESENT' }, `${target}: ${r.reason}`);
  }
  const small = 'void lost(void) { unsigned char key[32]; fill(key); use(key); memset(key, 0, 32); }\nvoid param(unsigned char *key) { use(key); memset(key, 0, 32); }\nvoid kept(void) { unsigned char key[32]; fill(key); use(key); memset(key, 0, 32); __asm__ __volatile__("" : : "r"(key) : "memory"); }\n';
  // Without unwind tables an empty line table changes how a function is written.
  for (const target of ['aarch64-linux-gnu', 'aarch64-none-elf']) assert.deepEqual(states(see(small, { head, flags: ['-O2', `--target=${target}`] })), { lost: 'LOST', param: 'PRESENT', kept: 'PRESENT' }, target);
  // Where inline zero stores are not read, the instructions that come and go with the statement are.
  assert.deepEqual(states(see(small, { head, flags: ['-O2', '--target=riscv64-unknown-elf'] })), { lost: 'LOST', param: 'PRESENT', kept: 'PRESENT' });
});

test('without machine code to read there is no answer', { skip }, (t) => {
  const see = observer(t);
  const src = 'void f(void) { unsigned char key[32]; fill(key); use(key); memset(key, 0, 32); }\n';
  const lto = see(src, { flags: ['-O2', '-flto'] });
  assert.match(lto.reason, /link/);
  assert.deepEqual([lto.state, lto.observationBuilds], ['NOT_OBSERVED', 0]);
  assert.match(see(src, { flags: ['-O2', '-emit-llvm'] }).reason, /LLVM IR/);
  assert.match(see(`${src}int broken( {\n`).reason, /exited 1/);
});

// ---------------------------------------------------------------------------
// Builds: how many, what they leave behind, and one that is not what it should be
// ---------------------------------------------------------------------------

test('the number of builds follows the clears of one function, not those of the file', { skip }, (t) => {
  const see = observer(t);
  const many = Array.from({ length: 40 }, (_, i) => `void lost${i}(void) { unsigned char key[32]; fill(key); use(key); memset(key, 0, 32); }\nvoid kept${i}(unsigned char *key) { use(key); memset(key, 0, 32); }\n`).join('');
  const r = see(many);
  assert.deepEqual([...new Set(r.units.map((u) => `${u.function.slice(0, 4)} ${u.state}`))].sort(), ['kept PRESENT', 'lost LOST']);
  assert.equal(r.units.length, 80);
  assert.ok(r.observationBuilds <= 8, `${r.observationBuilds} builds`);
});

test('what is not read when the limit on builds is reached is not observed', { skip }, (t) => {
  const src = 'void f(void) { unsigned char key[32]; fill(key); use(key); memset(key, 0, 32); }\nvoid g(void) { unsigned char key[32]; fill(key); use(key); explicit_bzero(key, 32); }\n';
  const see = observer(t);
  const { observationBuilds: all } = see(src);
  assert.ok(all > 4, `${all} builds`);
  for (let maxBuilds = 4; maxBuilds < all; maxBuilds += 1) {
    const r = see(src, { maxBuilds });
    assert.equal(r.observationBuilds, maxBuilds);
    assert.deepEqual(states(r), { f: 'NOT_OBSERVED', g: 'PRESENT' }, `${maxBuilds} builds`);
    assert.match(r.reason, /the limit on observation builds/);
  }
});

test('flags that write the caller\'s files write nothing, and the scratch of a run that was interrupted is removed', { skip }, (t) => {
  const see = observer(t);
  const work = join(see.dir, 'work');
  const gone = spawnSync('true').pid;
  const [old, alive, recent] = [`vg-wipe-${gone}-abc`, `vg-wipe-${process.ppid}-abc`, `vg-wipe-${gone}-def`];
  const yesterday = Date.now() / 1000 - 86400;
  for (const name of [old, alive, recent, 'other']) { mkdirSync(join(work, name), { recursive: true }); if (name !== recent) utimesSync(join(work, name), yesterday, yesterday); }
  const src = 'void f(void) { unsigned char key[32]; fill(key); use(key); memset(key, 0, 32); }\n';
  const flags = ['-O2', '-save-stats', '--save-stats=cwd', '-gen-cdb-fragment-path', 'cdb', '-MJ', 'x.json', '-MD', '-save-temps', '-ftime-trace', '-fsave-optimization-record', '-gsplit-dwarf', '-fstack-usage', '-serialize-diagnostics', 'd.dia',
    '-Xclang', '-stats-file=st.json', '-mllvm', '-stats', '-mllvm', '-info-output-file=iof.txt', '-Xclang', '-opt-record-file', '-Xclang', 'rec.yml', '-fmodules', '-fmodules-cache-path=mc'];
  assert.equal(see(src, { flags, env: { ...process.env, CC_PRINT_OPTIONS: '1', CC_PRINT_OPTIONS_FILE: 'options.txt' } }).state, 'LOST');
  assert.deepEqual(readdirSync(see.dir).sort(), ['a.c', 'work']);
  assert.deepEqual(readdirSync(work).sort(), ['other', alive, recent].sort(), 'one whose process is alive is left alone, and one that may belong to a process in another container');
});

test('an observation that takes long says so once', { skip }, (t) => {
  const see = observer(t);
  const said = [];
  see('void f(void) { unsigned char key[32]; fill(key); use(key); memset(key, 0, 32); }\n', { onSlow: (n) => said.push(n), slowMs: 0 });
  assert.deepEqual(said, [1]);
});

/** clang-18 with `edit`, a shell command, run on the output of the builds `when` (a shell test) selects. */
function altered(t, when, edit) {
  const see = observer(t, 'wo-altered');
  const compiler = join(see.dir, 'cc');
  writeFileSync(compiler, `#!/bin/sh
${CLANG} "$@" || exit $?
echo >> count
n=$(wc -l < count)
for out in "$@"; do :; done
case "$*" in *-emit-llvm*) is=front ;; *'-x ir'*) is=ir ;; *) is=source ;; esac
if ${when}; then ${edit} "$out"; fi
`);
  chmodSync(compiler, 0o755);
  return see(`void f(void) { unsigned char key[32]; fill(key); use(key); memset(key, 0, 32); }
void g(unsigned char *key) { use(key); memset(key, 0, 32); }
`, { compiler });
}

test('a clear is read only where the control is, in every build', { skip }, (t) => {
  const unaltered = altered(t, 'false', 'true');
  assert.deepEqual(states(unaltered), { f: 'LOST', g: 'PRESENT' });
  const blind = "sed -i 's/^vgctl_control/not_&/'";
  const first = altered(t, '[ $is = ir ]', blind);
  assert.deepEqual([first.state, first.controlHeld], ['NOT_OBSERVED', false]);
  // From the build without a statement on, and from the build with the readers on.
  const { observationBuilds: n } = unaltered;
  assert.deepEqual(states(altered(t, `[ $n -eq 5 ]`, blind)), { f: 'NOT_OBSERVED', g: 'NOT_OBSERVED' });
  assert.deepEqual(states(altered(t, `[ $n -eq ${n - 1} ]`, blind)), { f: 'NOT_OBSERVED', g: 'PRESENT' });
  assert.deepEqual(states(altered(t, `[ $n -eq ${n} ]`, blind)), { f: 'NOT_OBSERVED', g: 'PRESENT' });
});

test('a function whose code differs from the shipped one is not observed; the others are', { skip }, (t) => {
  const r = altered(t, '[ $is = source ]', "sed -i 's/^f:.*/&\\n\\tnop/'");
  assert.deepEqual(states(r), { f: 'NOT_OBSERVED', g: 'PRESENT' });
  assert.match(spansOf(r, 'f')[0].reason, /not the same when it is generated from the compiler's own IR/);
});

test('IR in a form the reader does not know is not observed', { skip }, (t) => {
  const r = altered(t, '[ $is = front ]', "sed -i 's/call void @llvm.memset/callz void @llvm.memset/'");
  assert.equal(r.state, 'NOT_OBSERVED');
  assert.match(r.reason, /IR could not be read/);
});

test('the source is read under its own name: headers beside it, __FILE__, -Werror, a symlinked directory', { skip }, (t) => {
  const dir = makeScratch('wo-paths');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'real', 'sub'), { recursive: true });
  symlinkSync(join(dir, 'real'), join(dir, 'link'));
  writeFileSync(join(dir, 'real', 'sub', 'near.h'), '#define LEN 32\nextern void use(void *);\n');
  writeFileSync(join(dir, 'real', 'sub', 'a.c'), `#include "near.h"
#include <string.h>
_Static_assert(sizeof(__FILE__) > 3, "");
void f(void) { unsigned char key[LEN]; int unused; use(key); memset(key, 0, LEN); }
`);
  const see = (source, cwd, env = process.env) => observeWipes({
    compiler: CLANG, compilerArgv: ['-O2', '-Wall', '-Wextra', '-Werror', '-c', source], source, cwd, env, scratchRoot: join(dir, 'work'),
  }).state;
  const real = join(dir, 'real');
  assert.equal(see('sub/a.c', real), 'LOST');
  assert.equal(see('./sub/../sub/a.c', real), 'LOST');
  assert.equal(see(join(real, 'sub', 'a.c'), dir), 'LOST');
  // A linked directory has two names, and which one the compiler uses is $PWD's
  // business: entered through the link, or told about it by the environment only.
  const link = join(dir, 'link');
  assert.equal(see('sub/a.c', real, { ...process.env, PWD: link }), 'LOST');
  assert.equal(see('sub/a.c', link, { ...process.env, PWD: '/' }), 'LOST');
  assert.equal(see('../sub/a.c', join(real, 'sub')), 'LOST');
});

test('a source that is not UTF-8, with CRLF line ends, is read and left alone', { skip }, (t) => {
  const dir = makeScratch('wo-bytes');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bytes = Buffer.concat([
    // The assertion holds only for a copy that carries the same bytes.
    Buffer.from('_Static_assert(sizeof("'), Buffer.from([0x83, 0x4c, 0xe9]), Buffer.from('") == 4, "");\r\nextern void use(void *);\r\nvoid f(void) {\r\n  unsigned char key[32];\r\n  use(key);\r\n  __builtin_memset(key, 0, 32);\r\n}\r\n'),
  ]);
  writeFileSync(join(dir, 'a.c'), bytes);
  const r = observeWipes({ compiler: CLANG, compilerArgv: ['-O2', '-c', 'a.c'], source: 'a.c', cwd: dir, scratchRoot: join(dir, 'work') });
  assert.equal(r.state, 'LOST');
  assert.equal(r.units[0].spans[0].line, 6);
  assert.deepEqual(readFileSync(join(dir, 'a.c')), bytes);
  assert.deepEqual(readdirSync(join(dir, 'work')), []);
});

// ---------------------------------------------------------------------------
// tools/observe-wipe.mjs
// ---------------------------------------------------------------------------

const TOOL = resolve(DRIVER_DIR, 'tools', 'observe-wipe.mjs');
const tool = (args, cwd) => {
  const r = spawnSync(process.execPath, [TOOL, ...args], { cwd, encoding: 'utf8' });
  return { status: r.status, out: r.stdout ? JSON.parse(r.stdout) : null, err: r.stderr };
};

test('observe-wipe refuses arguments it cannot use with exit 4', () => {
  assert.equal(tool([]).status, 4);
  assert.equal(tool(['--compiler', 'cc', '--source', 'a.c']).status, 4);
  assert.equal(tool(['--compiler', 'cc', '--source', 'a.c', '--function', 'f', '-O2']).status, 4);
});

test('observe-wipe prints one object about one function, and its exit code is the answer', { skip }, (t) => {
  const dir = makeScratch('wo-tool');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'a.c'), `${HEAD}void f(void) { unsigned char scratch[32]; use(scratch); memset(scratch, 0, 32); }
void ctl(void) { unsigned char scratch[32]; use(scratch); explicit_bzero(scratch, 32); }
void none(void) { use(0); }
static void scrub(void *p, size_t n) { memset(p, 0, n); }
void through(void) { unsigned char key[32]; use(key); scrub(key, 32); }
`);
  const ask = (fn, level, extra = []) => tool(['--compiler', CLANG, '--source', 'a.c', '--function', fn, ...extra, '--', level], dir);
  const lost = ask('f', '-O2');
  assert.equal(lost.status, 2, lost.err);
  assert.deepEqual([lost.out.function, lost.out.state, lost.out.controlHeld, lost.out.spans.length], ['f', 'LOST', true, 1]);
  assert.equal(ask('f', '-O0').status, 0);
  assert.equal(ask('ctl', '-O2').status, 0, 'what another function lost is not this one\'s answer');
  assert.equal(ask('none', '-O2').status, 3);
  // A static function that is inlined everywhere has no code but that of its callers.
  const inlined = ask('scrub', '-O2');
  assert.deepEqual([inlined.status, inlined.out.state, inlined.out.spans.map((s) => s.from)], [2, 'LOST', [['scrub']]]);
  assert.deepEqual([ask('gone', '-O2').status, ask('gone', '-O2').out.state], [3, 'NOT_APPLICABLE']);
  assert.equal(ask('f', '-O2', ['--expect-control', 'ctl']).status, 2);
  const broken = ask('ctl', '-O2', ['--expect-control', 'f']);
  assert.deepEqual([broken.status, broken.out.state, broken.out.controlHeld], [3, 'NOT_OBSERVED', false]);
});
