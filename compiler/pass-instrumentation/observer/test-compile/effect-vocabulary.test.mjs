// OBS_EFFECT_POINTERS and OBS_EFFECT_ASM, measured with real `clang-18 -O2 -c`
// compiles of the plugin.
//
// WHAT THESE TWO VARIABLES ARE FOR. Two real secure-wipe idioms were
// unobservable on 2026-08-17 for the same reason: `Oracle.cpp` counted
// `CB->getCalledFunction()` and that is null for both of them.
//
//   * a wipe through a volatile function pointer, `insecure_memzero_ptr` in
//     tarsnap's libcperciva: `load volatile ptr, @p` then an indirect call;
//   * a wipe that is one inline-asm statement, crypto++'s
//     `SecureWipeBuffer<byte>`: `asm volatile("rep stosb" ...)`.
//
// Each case below is one of four kinds, and every idiom has all four:
//
//   positive    the idiom is counted, and the co-resident control holds
//   loss        the same idiom in code the optimiser proves dead reads LOST,
//               with the losing pass named -- so PRESENT is not just "the
//               counter is stuck at one"
//   negative    an unrelated indirect call / unrelated asm is not counted, and
//               with the variable unset nothing is counted that was not before
//   red         a misspelt name is REPORTED (stderr + SUBJECTRES + checker
//               exit 2), not left to read as ABSENT
//
// The C sources are written into a temporary directory, never into the tree: a
// measurement input under compiler/ is what the packaging guard refuses.
//
// Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { checker, compile, gate, readLog, requireToolchain, summaryOf } from './harness.mjs';

// The base list compiler/schema/effect-symbol-lists.json declares, used for the
// "variable unset" cases: what a configuration without the opt-in counts.
const BASE_SYMBOLS = 'llvm.memset,memset,explicit_bzero,bzero,__memset_chk';

const SOURCES = {
  // tarsnap's shape: `extern void (*volatile p)(volatile void *, size_t)`.
  'ptr.c': `#include <stddef.h>
extern void (* volatile wipe_ptr)(volatile void *, size_t);
extern void (*wipe_fn)(void *, size_t);          /* not volatile */
extern void (*log_ptr)(const char *);            /* unrelated */
void fill_bytes(unsigned char *out, size_t n);
void sink_bytes(const unsigned char *p, size_t n);
static int wipe_enabled(void) { return 0; }

/* Subject: the wipe is the last use of the buffer. */
void handle_request(void) {
    unsigned char secret[32];
    fill_bytes(secret, sizeof secret);
    sink_bytes(secret, sizeof secret);
    wipe_ptr(secret, sizeof secret);
}

/* A call through a pointer that the optimiser can prove never happens. */
void handle_dead(void) {
    unsigned char secret[32];
    fill_bytes(secret, sizeof secret);
    sink_bytes(secret, sizeof secret);
    if (wipe_enabled())
        wipe_fn(secret, sizeof secret);
}

/* Indirect calls, none of them through a configured pointer. */
void unrelated(void (*fp)(int)) {
    log_ptr("x");
    fp(3);
}

/* Control: the wipe is read afterwards. */
void wipe_kept(void) {
    unsigned char secret[32];
    fill_bytes(secret, sizeof secret);
    wipe_ptr(secret, sizeof secret);
    sink_bytes(secret, sizeof secret);
}
`,
  // crypto++'s shape, written as a macro so the asm is in the subject's own
  // body at the first boundary rather than in a not-yet-inlined helper.
  'asm.c': `#include <stddef.h>
void fill_bytes(unsigned char *out, size_t n);
void sink_bytes(const unsigned char *p, size_t n);
static int wipe_enabled(void) { return 0; }
#define WIPE(b, len) do { volatile unsigned char *_p = (b); size_t _n = (len); \\
    __asm__ volatile("rep stosb" : "+c"(_n), "+D"(_p) : "a"(0) : "memory"); } while (0)

void handle_request(void) {
    unsigned char secret[32];
    fill_bytes(secret, sizeof secret);
    sink_bytes(secret, sizeof secret);
    WIPE(secret, sizeof secret);
}

void handle_dead(void) {
    unsigned char secret[32];
    fill_bytes(secret, sizeof secret);
    sink_bytes(secret, sizeof secret);
    if (wipe_enabled())
        WIPE(secret, sizeof secret);
}

void unrelated(void) {
    __asm__ volatile("" ::: "memory");
    __asm__ volatile("pause");
    __asm__ volatile("rep movsb" ::: "memory");
}

void wipe_kept(void) {
    unsigned char secret[32];
    fill_bytes(secret, sizeof secret);
    WIPE(secret, sizeof secret);
    sink_bytes(secret, sizeof secret);
}
`,
  // The ThinLTO name of the pointer. When ThinLTO has to make an internal global
  // visible across modules it renames it `<name>.llvm.<hash>`, and the
  // configured name is the source-level one. An asm label puts exactly that IR
  // name on the global in a plain -c compile (measured on clang-18:
  // `@wipe_ptr.llvm.4242 = external global ptr`), so the lineage half of the
  // name rule can be tested without a link. Added 2026-12-07: with the lineage
  // half removed, every other case in this file and in ../test-link stayed green.
  'ptr-lineage.c': `#include <stddef.h>
extern void (* volatile wipe_promoted)(volatile void *, size_t) __asm__("wipe_ptr.llvm.4242");
void fill_bytes(unsigned char *out, size_t n);
void sink_bytes(const unsigned char *p, size_t n);
void handle_request(void) {
    unsigned char secret[32];
    fill_bytes(secret, sizeof secret);
    sink_bytes(secret, sizeof secret);
    wipe_promoted(secret, sizeof secret);
}
void wipe_kept(void) {
    unsigned char secret[32];
    fill_bytes(secret, sizeof secret);
    wipe_promoted(secret, sizeof secret);
    sink_bytes(secret, sizeof secret);
}
`,
  // Both idioms in one function, to show the two forms add up.
  'both.c': `#include <stddef.h>
extern void (* volatile wipe_ptr)(volatile void *, size_t);
void fill_bytes(unsigned char *out, size_t n);
void handle_request(void) {
    unsigned char secret[32];
    fill_bytes(secret, sizeof secret);
    wipe_ptr(secret, sizeof secret);
    __asm__ volatile("rep stosb" : : "D"(secret), "c"(sizeof secret), "a"(0) : "memory");
}
void wipe_kept(void) {
    unsigned char secret[32];
    fill_bytes(secret, sizeof secret);
    wipe_ptr(secret, sizeof secret);
}
`,
};

let lab = null;
function labDir() {
  if (lab) return lab;
  lab = mkdtempSync(join(tmpdir(), 'vg-obs-effect-'));
  for (const [n, t] of Object.entries(SOURCES)) writeFileSync(join(lab, n), t);
  return lab;
}
test.after(() => { if (lab) rmSync(lab, { recursive: true, force: true }); });

const runs = new Map();
/** One observed compile, memoised by name. */
function observe(name, { src, target, env }) {
  if (runs.has(name)) return runs.get(name);
  const dir = labDir();
  const out = join(dir, `${name}.tsv`);
  const r = compile({
    cwd: dir,
    args: ['-O2', '-c', src, '-o', join(dir, `${name}.o`)],
    env: { OBS_TARGET_FN: target, OBS_CONTROL_FN: 'wipe_kept', OBS_OUT: out, OBS_MODE: 'standard', ...env },
  });
  const m = { ...r, out, log: existsSync(out) ? readLog(out) : null };
  if (m.log) m.check = checker([out]);
  runs.set(name, m);
  return m;
}

function healthy(m, what) {
  assert.equal(m.status, 0, `${what}: clang-18 exited ${m.status}\n${m.stderr.slice(0, 2000)}`);
  assert.ok(m.log, `${what}: no log at ${m.out}`);
  assert.deepEqual(m.log.torn, [], `${what}: torn lines`);
}

const effectRow = (m, role) => m.log.subjectRes.filter((r) => r.role === role);

// --- OBS_EFFECT_POINTERS -----------------------------------------------------

test('pointer, positive: a wipe through a volatile function pointer is counted and holds PRESENT', {
  skip: gate('pointer positive'),
}, () => {
  requireToolchain('pointer positive');
  const m = observe('ptr-pos', { src: 'ptr.c', target: 'handle_request', env: { OBS_EFFECT_POINTERS: 'wipe_ptr' } });
  healthy(m, 'ptr-pos');
  const s = summaryOf(m.log, 'handle_request');
  const c = summaryOf(m.log, 'wipe_kept');
  assert.equal(s?.finalState, 'PRESENT', JSON.stringify(s));
  assert.equal(c?.finalState, 'PRESENT', JSON.stringify(c));
  // Exactly the one call site, at the last observation of the subject.
  const last = m.log.ev.filter((e) => e.unit === 'handle_request').at(-1);
  assert.equal(last.count, 1);
  assert.deepEqual(effectRow(m, 'effect-pointer').map((r) => [r.name, r.resolution]), [['wipe_ptr', 'resolved']]);
  // No OBS_EFFECT_SYMBOLS at all: the handshake says so with `-`.
  assert.equal(m.log.handshakes[0].effectSymbols, '-');
  assert.equal(m.check.status, 0, m.check.stdout);
  assert.equal(m.stderr, '', 'a healthy run prints nothing');
});

test('pointer, loss: a call through the pointer that the optimiser proves dead reads LOST, with the pass named', {
  skip: gate('pointer loss'),
}, () => {
  requireToolchain('pointer loss');
  const m = observe('ptr-loss', {
    src: 'ptr.c', target: 'handle_dead', env: { OBS_EFFECT_POINTERS: 'wipe_fn,wipe_ptr' },
  });
  healthy(m, 'ptr-loss');
  const s = summaryOf(m.log, 'handle_dead');
  assert.equal(s?.everPresent, true, 'the call is in the frontend IR, so the first observation must count it');
  assert.equal(s?.finalState, 'LOST', JSON.stringify(s));
  assert.notEqual(s.firstLossPass, '-');
  assert.equal(summaryOf(m.log, 'wipe_kept')?.finalState, 'PRESENT');
  assert.equal(m.check.status, 0, m.check.stdout);
});

test('pointer, negative: an unrelated indirect call is not counted', { skip: gate('pointer negative') }, () => {
  requireToolchain('pointer negative');
  const m = observe('ptr-neg', { src: 'ptr.c', target: 'unrelated', env: { OBS_EFFECT_POINTERS: 'wipe_ptr' } });
  healthy(m, 'ptr-neg');
  const s = summaryOf(m.log, 'unrelated');
  assert.equal(s?.finalState, 'ABSENT', JSON.stringify(s));
  assert.ok(m.log.ev.filter((e) => e.unit === 'unrelated').every((e) => e.count === 0));
  // The control in the same module still counts, so the zero is not the
  // instrument failing.
  assert.equal(summaryOf(m.log, 'wipe_kept')?.finalState, 'PRESENT');
});

test('pointer, negative: unset, the same compile counts nothing through the pointer -- the form is opt-in', {
  skip: gate('pointer unset'),
}, () => {
  requireToolchain('pointer unset');
  const m = observe('ptr-unset', {
    src: 'ptr.c', target: 'handle_request', env: { OBS_EFFECT_SYMBOLS: BASE_SYMBOLS },
  });
  healthy(m, 'ptr-unset');
  assert.equal(summaryOf(m.log, 'handle_request')?.finalState, 'ABSENT');
  assert.equal(summaryOf(m.log, 'wipe_kept')?.finalState, 'ABSENT');
  assert.deepEqual(m.log.subjectRes.map((r) => r.role), ['subject', 'control'],
    'no opt-in variable set, so no opt-in SUBJECTRES row');
  assert.equal(m.log.handshakes[0].effectSymbols, BASE_SYMBOLS);
});

test('pointer, red: a misspelt pointer is reported, and the run is judged broken rather than ABSENT', {
  skip: gate('pointer red'),
}, () => {
  requireToolchain('pointer red');
  const m = observe('ptr-typo', { src: 'ptr.c', target: 'handle_request', env: { OBS_EFFECT_POINTERS: 'wipe_pt' } });
  healthy(m, 'ptr-typo');
  // This is the lie being fenced: both roles read ABSENT and rc is 0.
  assert.equal(summaryOf(m.log, 'handle_request')?.finalState, 'ABSENT');
  assert.equal(summaryOf(m.log, 'wipe_kept')?.finalState, 'ABSENT');
  // ...and this is what makes it audible.
  assert.match(m.stderr, /effect pointer 'wipe_pt' \(OBS_EFFECT_POINTERS\) did not resolve/);
  assert.deepEqual(effectRow(m, 'effect-pointer').map((r) => r.resolution), ['not-in-module']);
  assert.equal(m.check.status, 2, m.check.stdout);
  assert.match(m.check.stdout, /wipe_pt/);
});

test('pointer, lineage: the configured name matches its ThinLTO-promoted global wipe_ptr.llvm.N', {
  skip: gate('pointer lineage'),
}, () => {
  requireToolchain('pointer lineage');
  const m = observe('ptr-lineage', { src: 'ptr-lineage.c', target: 'handle_request', env: { OBS_EFFECT_POINTERS: 'wipe_ptr' } });
  healthy(m, 'ptr-lineage');
  assert.equal(summaryOf(m.log, 'handle_request')?.finalState, 'PRESENT', JSON.stringify(summaryOf(m.log, 'handle_request')));
  assert.equal(summaryOf(m.log, 'wipe_kept')?.finalState, 'PRESENT');
  assert.deepEqual(effectRow(m, 'effect-pointer').map((r) => [r.name, r.resolution]), [['wipe_ptr', 'resolved']]);
  assert.equal(m.check.status, 0, m.check.stdout);
});

test('pointer, red: a function named as a pointer says it is a function', { skip: gate('pointer function') }, () => {
  requireToolchain('pointer function');
  const m = observe('ptr-fn', { src: 'ptr.c', target: 'handle_request', env: { OBS_EFFECT_POINTERS: 'fill_bytes' } });
  healthy(m, 'ptr-fn');
  assert.match(m.stderr, /names a FUNCTION here, not a variable/);
  assert.equal(m.check.status, 2, m.check.stdout);
});

// --- OBS_EFFECT_ASM ------------------------------------------------------------

test('asm, positive: a volatile rep stosb wipe is counted and holds PRESENT', { skip: gate('asm positive') }, () => {
  requireToolchain('asm positive');
  const m = observe('asm-pos', { src: 'asm.c', target: 'handle_request', env: { OBS_EFFECT_ASM: 'rep stosb' } });
  healthy(m, 'asm-pos');
  assert.equal(summaryOf(m.log, 'handle_request')?.finalState, 'PRESENT');
  assert.equal(summaryOf(m.log, 'wipe_kept')?.finalState, 'PRESENT');
  assert.deepEqual(effectRow(m, 'effect-asm').map((r) => [r.name, r.resolution]), [['rep stosb', 'resolved']]);
  assert.equal(m.check.status, 0, m.check.stdout);
  assert.equal(m.stderr, '');
});

test('asm, loss: an asm wipe in code the optimiser proves dead reads LOST, with the pass named', {
  skip: gate('asm loss'),
}, () => {
  requireToolchain('asm loss');
  const m = observe('asm-loss', { src: 'asm.c', target: 'handle_dead', env: { OBS_EFFECT_ASM: 'rep stosb' } });
  healthy(m, 'asm-loss');
  const s = summaryOf(m.log, 'handle_dead');
  assert.equal(s?.everPresent, true);
  assert.equal(s?.finalState, 'LOST', JSON.stringify(s));
  assert.notEqual(s.firstLossPass, '-');
  assert.equal(summaryOf(m.log, 'wipe_kept')?.finalState, 'PRESENT');
});

test('asm, negative: a barrier, a pause and a rep movsb are not counted', { skip: gate('asm negative') }, () => {
  requireToolchain('asm negative');
  const m = observe('asm-neg', { src: 'asm.c', target: 'unrelated', env: { OBS_EFFECT_ASM: 'rep stosb' } });
  healthy(m, 'asm-neg');
  assert.equal(summaryOf(m.log, 'unrelated')?.finalState, 'ABSENT');
  assert.equal(summaryOf(m.log, 'wipe_kept')?.finalState, 'PRESENT');
});

test('asm, negative: unset, inline asm is counted by nothing -- the form is opt-in', { skip: gate('asm unset') }, () => {
  requireToolchain('asm unset');
  const m = observe('asm-unset', {
    src: 'asm.c', target: 'handle_request', env: { OBS_EFFECT_SYMBOLS: BASE_SYMBOLS },
  });
  healthy(m, 'asm-unset');
  assert.equal(summaryOf(m.log, 'handle_request')?.finalState, 'ABSENT');
  assert.equal(summaryOf(m.log, 'wipe_kept')?.finalState, 'ABSENT');
});

test('asm, red: a misspelt pattern is reported, and the run is judged broken', { skip: gate('asm red') }, () => {
  requireToolchain('asm red');
  const m = observe('asm-typo', { src: 'asm.c', target: 'handle_request', env: { OBS_EFFECT_ASM: 'rep stosx' } });
  healthy(m, 'asm-typo');
  assert.equal(summaryOf(m.log, 'handle_request')?.finalState, 'ABSENT');
  assert.match(m.stderr, /effect asm pattern 'rep stosx' \(OBS_EFFECT_ASM\) matched no inline asm/);
  assert.deepEqual(effectRow(m, 'effect-asm').map((r) => r.resolution), ['not-in-module']);
  assert.equal(m.check.status, 2, m.check.stdout);
});

// --- both, and configuration ----------------------------------------------------

test('both forms at once add up: one call through the pointer plus one asm wipe is a count of 2', {
  skip: gate('both'),
}, () => {
  requireToolchain('both');
  const m = observe('both', {
    src: 'both.c', target: 'handle_request', env: { OBS_EFFECT_POINTERS: 'wipe_ptr', OBS_EFFECT_ASM: 'rep stosb' },
  });
  healthy(m, 'both');
  const last = m.log.ev.filter((e) => e.unit === 'handle_request').at(-1);
  assert.equal(last.count, 2, JSON.stringify(m.log.ev));
  assert.equal(summaryOf(m.log, 'wipe_kept')?.finalState, 'PRESENT');
  assert.equal(m.check.status, 0, m.check.stdout);
});

test('configuration: a variable set to nothing, or a pattern the log cannot hold, refuses to install', {
  skip: gate('config refusals'),
}, () => {
  requireToolchain('config refusals');
  const cases = [
    ['asm-empty', { OBS_EFFECT_ASM: '' }, /OBS_EFFECT_ASM is set but empty/],
    ['ptr-empty', { OBS_EFFECT_POINTERS: ',' }, /OBS_EFFECT_POINTERS is set but names no global/],
    ['asm-tab', { OBS_EFFECT_ASM: 'rep\tstosb' }, /OBS_EFFECT_ASM holds a tab or newline/],
    ['ptr-tab', { OBS_EFFECT_POINTERS: 'wipe\tptr' }, /OBS_EFFECT_POINTERS holds a tab or newline/],
    // Nothing set at all: the message every existing harness knows, unchanged.
    ['none', {}, /refusing to install: OBS_EFFECT_SYMBOLS is not set/],
  ];
  for (const [name, env, want] of cases) {
    const m = observe(`cfg-${name}`, { src: 'ptr.c', target: 'handle_request', env });
    assert.equal(m.status, 0, `${name}: the build is not failed`);
    assert.match(m.stderr, /property-observer: refusing to install: /, `${name}: ${m.stderr}`);
    assert.match(m.stderr, want, `${name}: ${m.stderr}`);
    assert.equal(m.log, null, `${name}: a refused configuration must leave no log`);
  }
});
