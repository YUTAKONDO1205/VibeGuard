// OBS_OUT as a template: one log per translation unit for a whole-project build.
//
// THE DEFECT. The stem form of OBS_OUT is per PROCESS (History.h note 3a): the
// first tracker in a process keeps the unsuffixed name and truncates it. A build
// system runs one compiler process per translation unit, so every one of them is
// "the first tracker", every one truncates the same file, and the last compile's
// log is all that survives. Measured below, and kept as a case, because it is
// also what the stem form must go on doing for every existing caller.
//
// THE CHANGE (note 3b). An OBS_OUT whose file name holds `%m` (sanitised module
// id) or `%p` (process id) is expanded per tracker and opened create-new; a name
// already on disk is never truncated, the next free `<name>.<K>.tsv` is taken
// instead, and every tracker appends one line to `<OBS_OUT as written>.modules`.
//
// Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { checker, compile, compileAsync, gate, readLog, requireToolchain, summaryOf } from './harness.mjs';

// Three translation units: the subject lives in a.c, the control in b.c, and
// c.c holds neither -- the shape of every file but one or two in a real
// project.
const SOURCES = {
  'a.c': `#include <string.h>
void fill_bytes(unsigned char *out, unsigned long n);
void sink_bytes(const unsigned char *p, unsigned long n);
void handle_request(void) {
    unsigned char secret[32];
    fill_bytes(secret, sizeof secret);
    sink_bytes(secret, sizeof secret);
    memset(secret, 0, sizeof secret);
}
`,
  'b.c': `#include <string.h>
void fill_bytes(unsigned char *out, unsigned long n);
void sink_bytes(const unsigned char *p, unsigned long n);
void wipe_kept(void) {
    unsigned char secret[32];
    fill_bytes(secret, sizeof secret);
    memset(secret, 0, sizeof secret);
    sink_bytes(secret, sizeof secret);
}
`,
  'c.c': `int bystander(int x) { return x * 3 + 1; }
`,
};

const ENV = {
  OBS_TARGET_FN: 'handle_request',
  OBS_CONTROL_FN: 'wipe_kept',
  OBS_EFFECT_SYMBOLS: 'llvm.memset,memset,explicit_bzero,bzero,__memset_chk',
  OBS_MODE: 'standard',
};

const labs = [];
function freshLab() {
  const d = mkdtempSync(join(tmpdir(), 'vg-obs-pertu-'));
  for (const [n, t] of Object.entries(SOURCES)) writeFileSync(join(d, n), t);
  labs.push(d);
  return d;
}
test.after(() => { for (const d of labs) rmSync(d, { recursive: true, force: true }); });

/** The main logs in a directory: `.tsv`, not side files. */
function logsIn(dir, prefix) {
  return readdirSync(dir).filter((f) => f.startsWith(prefix) && f.endsWith('.tsv') && !f.endsWith('.summary.tsv'))
    .map((f) => join(dir, f)).sort();
}
function manifest(path) {
  if (!existsSync(path)) return null;
  return readFileSync(path, 'utf8').split('\n').filter((l) => l !== '').map((l) => {
    const f = l.split('\t');
    return { fields: f.length, moduleId: f[0], logPath: f[1] };
  });
}
function cc(dir, src, obj, out) {
  const r = compile({ cwd: dir, args: ['-O2', '-c', src, '-o', obj], env: { ...ENV, OBS_OUT: out } });
  assert.equal(r.status, 0, `clang-18 ${src}: ${r.stderr.slice(0, 2000)}`);
  return r;
}

test('stem form, unchanged: three compiles to one OBS_OUT leave only the last one\'s log', {
  skip: gate('stem clobbers'),
}, () => {
  requireToolchain('stem clobbers');
  const dir = freshLab();
  const out = join(dir, 'obs.tsv');
  for (const s of ['a.c', 'b.c', 'c.c']) cc(dir, s, join(dir, s.replace('.c', '.o')), out);
  const log = readLog(out);
  assert.deepEqual(log.handshakes.map((h) => h.moduleId), ['c.c'],
    'the stem form is per process; a second process truncates the first one\'s log');
  assert.deepEqual(manifest(`${out}.modules`).map((l) => l.moduleId), ['c.c']);
  assert.deepEqual(logsIn(dir, 'obs'), [out]);
});

test('template %m.%p: four separate compiles, including one source twice, leave four intact logs', {
  skip: gate('template four'),
}, () => {
  requireToolchain('template four');
  const dir = freshLab();
  const tmpl = join(dir, 'obs.%m.%p.tsv');
  // a.c twice, as a libtool build compiles it (once PIC, once not).
  cc(dir, 'a.c', join(dir, 'a.o'), tmpl);
  cc(dir, 'b.c', join(dir, 'b.o'), tmpl);
  cc(dir, 'c.c', join(dir, 'c.o'), tmpl);
  cc(dir, 'a.c', join(dir, 'a-pic.o'), tmpl);

  const logs = logsIn(dir, 'obs.');
  assert.equal(logs.length, 4, JSON.stringify(readdirSync(dir)));
  const read = logs.map(readLog);
  for (const [i, l] of read.entries()) {
    assert.equal(l.handshakes.length, 1, `${logs[i]}: ${l.handshakes.length} HANDSHAKE(s)`);
    assert.deepEqual(l.torn, []);
  }
  assert.deepEqual(read.map((l) => l.handshakes[0].moduleId).sort(), ['a.c', 'a.c', 'b.c', 'c.c']);

  // The manifest is named after the template as written, and lists exactly
  // the files on disk.
  const man = manifest(`${tmpl}.modules`);
  assert.notEqual(man, null, 'no manifest beside the template');
  assert.equal(man.length, 4);
  assert.deepEqual(man.filter((l) => l.fields !== 2), []);
  assert.deepEqual(man.map((l) => l.logPath).sort(), logs);

  // Both a.c compiles observed the subject, and the run is judged as one run.
  for (const l of read.filter((x) => x.handshakes[0].moduleId === 'a.c')) {
    assert.equal(summaryOf(l, 'handle_request')?.finalState, 'LOST');
  }
  assert.equal(summaryOf(read.find((x) => x.handshakes[0].moduleId === 'b.c'), 'wipe_kept')?.finalState, 'PRESENT');
  const v = checker(logs);
  assert.equal(v.status, 0, v.stdout);
});

test('template %m alone: the same source compiled three times takes .1 and .2, and truncates nothing', {
  skip: gate('template collision'),
}, () => {
  requireToolchain('template collision');
  const dir = freshLab();
  const tmpl = join(dir, 'm.%m.tsv');
  cc(dir, 'a.c', join(dir, 'a1.o'), tmpl);
  const first = readFileSync(join(dir, 'm.a.c.tsv'), 'utf8');
  cc(dir, 'a.c', join(dir, 'a2.o'), tmpl);
  cc(dir, 'a.c', join(dir, 'a3.o'), tmpl);
  assert.deepEqual(logsIn(dir, 'm.').map((p) => p.slice(dir.length + 1)), ['m.a.c.1.tsv', 'm.a.c.2.tsv', 'm.a.c.tsv']);
  assert.equal(readFileSync(join(dir, 'm.a.c.tsv'), 'utf8'), first, 'the first log was rewritten');
  assert.equal(manifest(`${tmpl}.modules`).length, 3);
});

test('template %p: one clang invocation with two sources gives two logs; the stem form gives one', {
  skip: gate('one invocation'),
}, () => {
  requireToolchain('one invocation');
  const dir = freshLab();
  const both = (out) => compile({ cwd: dir, args: ['-O2', '-c', 'a.c', 'b.c'], env: { ...ENV, OBS_OUT: out } });
  assert.equal(both(join(dir, 'p.%p.tsv')).status, 0);
  const logs = logsIn(dir, 'p.');
  assert.equal(logs.length, 2, JSON.stringify(readdirSync(dir)));
  assert.deepEqual(logs.map((p) => readLog(p).handshakes[0].moduleId).sort(), ['a.c', 'b.c']);
  assert.equal(checker(logs).status, 0);

  assert.equal(both(join(dir, 'stem.tsv')).status, 0);
  assert.equal(readLog(join(dir, 'stem.tsv')).handshakes.length, 1,
    'README: a clang invocation with several sources runs several frontends, and the stem keeps one');
});

test('template: eight concurrent compiles leave eight logs and eight whole manifest lines', {
  skip: gate('concurrent'),
}, async () => {
  requireToolchain('concurrent');
  const dir = freshLab();
  const tmpl = join(dir, 'cc.%m.%p.tsv');
  const jobs = [];
  for (let i = 0; i < 8; i++) {
    const src = ['a.c', 'b.c', 'c.c'][i % 3];
    jobs.push(compileAsync({ cwd: dir, args: ['-O2', '-c', src, '-o', join(dir, `j${i}.o`)], env: { ...ENV, OBS_OUT: tmpl } }));
  }
  const res = await Promise.all(jobs);
  assert.deepEqual(res.map((r) => r.status), Array(8).fill(0));
  const logs = logsIn(dir, 'cc.');
  assert.equal(logs.length, 8);
  for (const p of logs) {
    const l = readLog(p);
    assert.equal(l.handshakes.length, 1);
    assert.deepEqual(l.torn, []);
  }
  const man = manifest(`${tmpl}.modules`);
  assert.equal(man.length, 8);
  assert.deepEqual(man.filter((l) => l.fields !== 2), []);
  assert.deepEqual(man.map((l) => l.logPath).sort(), logs);
});

test('template: an unknown token, a token in a directory, and a lone % refuse to install', {
  skip: gate('template refusals'),
}, () => {
  requireToolchain('template refusals');
  const dir = freshLab();
  const cases = [
    [join(dir, 'x.%q.%m.tsv'), /holds '%q', which is not a token/],
    [join(dir, 'd%p', 'x.tsv'), /has '%p' in a directory/],
    [join(dir, 'x.%m%'), /ends in a lone '%'/],
  ];
  for (const [out, want] of cases) {
    const r = compile({ cwd: dir, args: ['-O2', '-c', 'a.c', '-o', join(dir, 'r.o')], env: { ...ENV, OBS_OUT: out } });
    assert.equal(r.status, 0);
    assert.match(r.stderr, /refusing to install/);
    assert.match(r.stderr, want);
  }
  assert.deepEqual(logsIn(dir, 'x.'), []);
});

test('template: %% is a literal percent sign', { skip: gate('percent') }, () => {
  requireToolchain('percent');
  const dir = freshLab();
  cc(dir, 'a.c', join(dir, 'a.o'), join(dir, 'pct.%%.%m.tsv'));
  assert.ok(existsSync(join(dir, 'pct.%.a.c.tsv')), JSON.stringify(readdirSync(dir)));
});
