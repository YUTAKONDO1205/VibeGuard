// policy.fallback against a real clang-18.
//
// The fixture is not staged. `guard.c` really does lose the `@vg_authorize`
// call site at -O2 because clang inlines the static callee, really does keep it
// at -O0, and really does still lose it at -O1 — the first test in this file
// measures all three with plain clang before any of the driver tests run, so
// that the success control and the reject control below are known to be
// measuring a difference that exists.
//
// Each claim has its opposite beside it:
//   restored   <-> still lost          (profile -O0 vs -O1, same fixture: a
//                                       candidate or none, and exit 2 for both)
//   fallback fires <-> fallback does not fire   (lost at -O2 vs present at -O0)
//   enabled    <-> disabled            (identical exit code and findings)
//   opted in   <-> never mentioned     (identical evidence digest)

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  CC_BIN, CLANG, CXX_BIN, OBSERVER_FIXTURE, evidenceRecords, liveBuildSkipReason, makeFixture, runClang, runDriver, sha256File,
} from './helpers.mjs';
import { sourceInScope } from '../lib/fallback.mjs';
import { countCallSites } from './observer-fixture.mjs';

const skip = liveBuildSkipReason();

const PROP = 'survive.authorization-check';

/** A policy that declares the property and opts into fallback. */
function policyFor({ profile, optLevels, failOn = 'critical', enabled = true, rejectIfStillLost }) {
  const fallback = { enabled };
  if (profile !== undefined) fallback.profile = profile;
  if (rejectIfStillLost !== undefined) fallback.rejectIfStillLost = rejectIfStillLost;
  return {
    failOn,
    flags: { required: [], forbidden: ['-fno-stack-protector'], optLevels },
    // The catalogue defines this id as must-survive with an implemented
    // extractor, so §4b passes and the fallback step is actually reached.
    properties: [{ id: PROP, kind: 'must-survive' }],
    fallback,
  };
}

function observerEnv(extra = {}) {
  return { VG_TEST_OBSERVER_PROPERTY: PROP, ...extra };
}

function fallbackOf(fx) {
  const recs = evidenceRecords(fx.evidence);
  assert.equal(recs.length, 1, `expected exactly one evidence record, got ${recs.length}`);
  return recs[0].record;
}

function findingsById(record) {
  const m = new Map();
  for (const f of record.findings) m.set(f.id, f);
  return m;
}

// ---------------------------------------------------------------------------
// The fixture measures something. Without this the two controls below could
// both be true of a file where nothing ever changes.
// ---------------------------------------------------------------------------

test('the fixture really loses the guarded call at -O2, keeps it at -O0, and still loses it at -O1', { skip }, (t) => {
  const fx = makeFixture('fb-ground-truth');
  t.after(fx.cleanup);

  const at = (level) => {
    const out = join(fx.src, `g${level}.ll`);
    const r = runClang(['-c', 'guard.c', level, '-emit-llvm', '-S', '-o', out], { cwd: fx.src });
    assert.equal(r.status, 0, r.stderr);
    const ir = readFileSync(out, 'utf8');
    return {
      guard: countCallSites(ir, 'vg_authorize').sites,
      control: countCallSites(ir, 'vg_control_sum').sites,
    };
  };

  assert.deepEqual(at('-O0'), { guard: 1, control: 1 });
  assert.deepEqual(at('-O1'), { guard: 0, control: 1 });
  assert.deepEqual(at('-O2'), { guard: 0, control: 1 });
});

// ---------------------------------------------------------------------------
// Success control: lost at -O2, restored by the approved -O0 recompile
// ---------------------------------------------------------------------------

test('a property lost at -O2 and restored at -O0 is a refused build and a recorded candidate', { skip }, (t) => {
  const fx = makeFixture('fb-restored', policyFor({ profile: '-O0', optLevels: ['-O2', '-O0'] }));
  t.after(fx.cleanup);

  const r = runDriver(['-c', 'guard.c', '-O2', '-o', 'out.o', '--vg-observer', OBSERVER_FIXTURE], {
    cwd: fx.src, env: observerEnv(),
  });
  // The recompile has the property and the build that was asked for does not, so
  // that one is refused under every failOn. Until 2026-12-29 this was `high`,
  // which `failOn: critical` lets through: exit 0 and an object without it.
  assert.equal(r.status, 2, r.stderr);
  assert.equal(existsSync(join(fx.src, 'out.o')), false, 'nothing is shipped');

  const record = fallbackOf(fx);
  const fb = record.checks.fallback;
  assert.equal(fb.status, 'observed');
  assert.equal(fb.verdict, 'restored');
  assert.equal(fb.granularity, 'translation-unit');
  assert.equal(fb.profile, '-O0');
  assert.equal(fb.unit, 'guard.c');
  assert.equal(fb.rejectIfStillLost, true);
  assert.deepEqual(fb.counts, { lost: 1, notApplicable: 0, preserved: 0, requested: 1, restored: 1, stillLost: 0, unusable: 0 });
  assert.deepEqual(fb.properties, [{ after: 'PRESENT', before: 'LOST', id: PROP, verdict: 'restored' }]);
  assert.equal(fb.complete, true);
  assert.equal(fb.observer.supplied, true);
  assert.equal(fb.observer.sha256, sha256File(OBSERVER_FIXTURE));

  // The candidate is a real file with real bytes, and it is not the artefact
  // the caller asked for.
  assert.equal(fb.candidate.profile, '-O0');
  assert.match(fb.candidate.sha256, /^[0-9a-f]{64}$/);
  assert.ok(fb.candidate.bytes > 0);
  const candidateAbs = join(fx.src, fb.candidate.path);
  assert.equal(existsSync(candidateAbs), true, 'the record names a candidate that is on disk');
  assert.equal(sha256File(candidateAbs), fb.candidate.sha256);

  const byId = findingsById(record);
  assert.equal(byId.get('VG-CFG-020').severity, 'critical');
  assert.equal(byId.has('VG-CFG-021'), false);
  assert.equal(byId.has('VG-CFG-022'), false);
  assert.ok(r.stderr.includes(fb.candidate.path), 'a build that stops says where the other object is');

  assert.equal(runClang(['-c', 'guard.c', '-O2', '-o', 'out.o'], { cwd: fx.src }).status, 0);
  assert.notEqual(sha256File(join(fx.src, 'out.o')), fb.candidate.sha256, 'the candidate is a different build, or it rescued nothing');
});

// ---------------------------------------------------------------------------
// Reject control: the fallback ran, did not restore, and did not let it through
// ---------------------------------------------------------------------------

test('a property still lost after the -O1 recompile is rejected, with no candidate kept', { skip }, (t) => {
  const fx = makeFixture('fb-reject', policyFor({ profile: '-O1', optLevels: ['-O2', '-O1'] }));
  t.after(fx.cleanup);

  const r = runDriver(['-c', 'guard.c', '-O2', '-o', 'out.o', '--vg-observer', OBSERVER_FIXTURE], {
    cwd: fx.src, env: observerEnv(),
  });
  assert.equal(r.status, 2, r.stderr);
  assert.equal(existsSync(join(fx.src, 'out.o')), false, 'fail-closed: a rejected build produces nothing to ship');

  const record = fallbackOf(fx);
  const fb = record.checks.fallback;
  assert.equal(fb.verdict, 'reject');
  assert.equal(fb.reason, 'still-lost');
  assert.deepEqual(fb.counts, { lost: 1, notApplicable: 0, preserved: 0, requested: 1, restored: 0, stillLost: 1, unusable: 0 });
  assert.deepEqual(fb.properties, [{ after: 'LOST', before: 'LOST', id: PROP, verdict: 'still-lost' }]);
  assert.equal(fb.candidate, null, 'an artefact that does not preserve the property is not a candidate');

  const byId = findingsById(record);
  assert.equal(byId.get('VG-CFG-020').severity, 'critical');
  assert.equal(byId.get('VG-CFG-021').severity, 'critical');
});

test('rejectIfStillLost:false is not a way through — the build is still exit 2', { skip }, (t) => {
  // The whole point of the reject control: there must be no setting of
  // `fallback` that turns a lost must-survive property into a pass. This is the
  // most permissive setting the schema allows, at the highest failOn it allows.
  const fx = makeFixture('fb-reject-soft', policyFor({
    profile: '-O1', optLevels: ['-O2', '-O1'], rejectIfStillLost: false,
  }));
  t.after(fx.cleanup);

  const r = runDriver(['-c', 'guard.c', '-O2', '-o', 'out.o', '--vg-observer', OBSERVER_FIXTURE], {
    cwd: fx.src, env: observerEnv(),
  });
  assert.equal(r.status, 2, r.stderr);
  assert.equal(existsSync(join(fx.src, 'out.o')), false);

  const record = fallbackOf(fx);
  assert.equal(record.checks.fallback.rejectIfStillLost, false);
  assert.equal(record.checks.fallback.candidate, null);
  const byId = findingsById(record);
  // The switch moves VG-CFG-021 down a rung and leaves VG-CFG-020 where it is.
  assert.equal(byId.get('VG-CFG-021').severity, 'high');
  assert.equal(byId.get('VG-CFG-020').severity, 'critical');
});

// ---------------------------------------------------------------------------
// The fallback does not fire when nothing was lost
// ---------------------------------------------------------------------------

test('a property that is present at the shipping level recompiles nothing', { skip }, (t) => {
  const fx = makeFixture('fb-no-loss', policyFor({ profile: '-O0', optLevels: ['-O0'] }));
  t.after(fx.cleanup);

  const r = runDriver(['-c', 'guard.c', '-O0', '-o', 'out.o', '--vg-observer', OBSERVER_FIXTURE], {
    cwd: fx.src, env: observerEnv(),
  });
  assert.equal(r.status, 0, r.stderr);

  const record = fallbackOf(fx);
  const fb = record.checks.fallback;
  assert.equal(fb.verdict, 'no-loss');
  assert.deepEqual(fb.counts, { lost: 0, notApplicable: 0, preserved: 1, requested: 1, restored: 0, stillLost: 0, unusable: 0 });
  assert.deepEqual(fb.properties, [{ after: null, before: 'PRESENT', id: PROP, verdict: 'preserved' }]);
  assert.equal(fb.candidate, null);
  assert.deepEqual(record.findings, []);
  assert.equal(existsSync(join(fx.src, 'out.o')), true);
});

test('what is shipped under an enabled fallback is byte for byte what plain clang writes', { skip }, (t) => {
  // One build this step has nothing to say against, and one it could not read.
  for (const [unit, level, status] of [['kept.c', '-O2', 0], ['kept.c', '-O0', 0], ['heap.c', '-O2', 3]]) {
    const fx = wipeProject(t, 'fb-noninvasive');
    const r = compileWipe(fx, unit, level);
    assert.equal(r.status, status, `${unit} ${level}: ${JSON.stringify(r.findings)}`);
    assert.equal(r.fallback.status, 'observed', 'and the fallback did look');
    const mine = sha256File(join(fx.src, 'out.o'));
    rmSync(join(fx.src, 'out.o'));
    assert.equal(runClang(['-c', unit, level, '-o', 'out.o'], { cwd: fx.src }).status, 0);
    assert.equal(mine, sha256File(join(fx.src, 'out.o')), `${unit} ${level}`);
  }
});

// ---------------------------------------------------------------------------
// The default path, unmoved
// ---------------------------------------------------------------------------

test('a policy that never mentions fallback gets the same record whether or not --vg-observer is passed', { skip }, (t) => {
  const fx = makeFixture('fb-absent');
  t.after(fx.cleanup);

  const a = runDriver(['-c', 'guard.c', '-O2', '-o', 'out.o'], { cwd: fx.src, env: observerEnv() });
  assert.equal(a.status, 0, a.stderr);
  const first = evidenceRecords(fx.evidence);
  assert.equal(first.length, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(first[0].record.checks, 'fallback'), false,
    'an unasked-for feature must not add a key to everyone else\'s record');

  const b = runDriver(['-c', 'guard.c', '-O2', '-o', 'out.o', '--vg-observer', OBSERVER_FIXTURE], {
    cwd: fx.src, env: observerEnv(),
  });
  assert.equal(b.status, 0, b.stderr);
  // Content-addressed: one file means the two runs digested identically, so the
  // flag on its own changed nothing that the evidence covers.
  const after = evidenceRecords(fx.evidence);
  assert.equal(after.length, 1);
  assert.equal(after[0].record.evidenceDigest, first[0].record.evidenceDigest);
});

test('enabled:false leaves the exit code and the findings exactly as they were', { skip }, (t) => {
  // Same command line, same losing configuration, same observer available. The
  // only difference between the two fixtures is the fallback block, and with
  // `enabled: false` it must make no difference at all.
  //
  // Both are exit 2. This test pinned exit 0 and no findings for a property lost
  // at -O2, which is what the driver did while nothing but the fallback looked:
  // the property-observation step reads it now, whatever the fallback block says.
  const off = makeFixture('fb-off', policyFor({ profile: '-O0', optLevels: ['-O2', '-O0'], enabled: false }));
  const none = makeFixture('fb-none', {
    failOn: 'critical',
    flags: { required: [], forbidden: ['-fno-stack-protector'], optLevels: ['-O2', '-O0'] },
    properties: [{ id: PROP, kind: 'must-survive' }],
  });
  t.after(off.cleanup);
  t.after(none.cleanup);

  const argv = ['-c', 'guard.c', '-O2', '-o', 'out.o', '--vg-observer', OBSERVER_FIXTURE];
  const a = runDriver(argv, { cwd: off.src, env: observerEnv() });
  const b = runDriver(argv, { cwd: none.src, env: observerEnv() });
  assert.equal(a.status, 2, a.stderr);
  assert.equal(b.status, a.status);

  const withBlock = fallbackOf(off);
  const without = fallbackOf(none);
  assert.deepEqual(withBlock.findings, without.findings);
  assert.deepEqual(withBlock.findings.map((f) => [f.id, f.severity]), [['VG-CFG-020', 'critical']]);
  assert.deepEqual(withBlock.checks.propertyObservation, without.checks.propertyObservation);
  assert.deepEqual(withBlock.build, without.build);

  // The disabled block is recorded as disabled, and nothing was observed.
  assert.equal(withBlock.checks.fallback.status, 'disabled');
  assert.equal(withBlock.checks.fallback.verdict, 'disabled');
  assert.deepEqual(withBlock.checks.fallback.properties, []);
  assert.equal(withBlock.checks.fallback.observer.supplied, false);
  assert.equal(Object.prototype.hasOwnProperty.call(without.checks, 'fallback'), false);
});

// ---------------------------------------------------------------------------
// UNSUPPORTED: enabled and unable, which is never a pass
// ---------------------------------------------------------------------------

test('fallback enabled with no observer is exit 3, not a clean build', { skip }, (t) => {
  const fx = makeFixture('fb-no-observer', policyFor({ profile: '-O0', optLevels: ['-O2', '-O0'] }));
  t.after(fx.cleanup);

  const r = runDriver(['-c', 'guard.c', '-O2', '-o', 'out.o'], { cwd: fx.src, env: observerEnv() });
  assert.equal(r.status, 3, r.stderr);

  const record = fallbackOf(fx);
  assert.equal(record.exitReason, 'checks-incomplete');
  assert.equal(record.checks.fallback.status, 'unsupported');
  assert.equal(record.checks.fallback.reason, 'no-observer');
  assert.equal(record.checks.fallback.complete, false);
  assert.equal(findingsById(record).get('VG-CFG-022').severity, 'high');
});

test('a multi-source invocation is refused rather than recompiled wholesale', { skip }, (t) => {
  const fx = makeFixture('fb-multi', policyFor({ profile: '-O0', optLevels: ['-O2', '-O0'] }));
  t.after(fx.cleanup);

  const r = runDriver(['-c', 'guard.c', 'hello.c', '-O2', '--vg-observer', OBSERVER_FIXTURE], {
    cwd: fx.src, env: observerEnv(),
  });
  assert.equal(r.status, 3, r.stderr);
  const fb = fallbackOf(fx).checks.fallback;
  assert.equal(fb.reason, 'multi-source-invocation');
  assert.equal(fb.granularity, 'translation-unit');
});

test('an observer whose own control did not survive is not quoted as a reading', { skip }, (t) => {
  // The mutation control for the control check: the same run that reports
  // `restored` above reports nothing usable when the instrument says it broke.
  const fx = makeFixture('fb-broken-control', policyFor({ profile: '-O0', optLevels: ['-O2', '-O0'] }));
  t.after(fx.cleanup);

  const r = runDriver(['-c', 'guard.c', '-O2', '-o', 'out.o', '--vg-observer', OBSERVER_FIXTURE], {
    cwd: fx.src, env: observerEnv({ VG_TEST_OBSERVER_MODE: 'control-broken' }),
  });
  assert.equal(r.status, 3, r.stderr);

  const record = fallbackOf(fx);
  const fb = record.checks.fallback;
  assert.equal(fb.verdict, 'unusable');
  assert.deepEqual(fb.counts, { lost: 0, notApplicable: 0, preserved: 0, requested: 1, restored: 0, stillLost: 0, unusable: 1 });
  assert.deepEqual(fb.properties, [{ after: null, before: 'LOST', id: PROP, verdict: 'unusable' }]);
  assert.equal(fb.candidate, null);
  assert.equal(findingsById(record).has('VG-CFG-020'), false, 'an unreadable instrument is not a finding about the program');
  assert.equal(findingsById(record).get('VG-CFG-022').severity, 'low');
  assert.equal(existsSync(join(fx.src, 'out.o')), true, 'and not a reason to refuse it');
});

test('an observer that writes something other than an observation record is refused', { skip }, (t) => {
  const fx = makeFixture('fb-bad-record', policyFor({ profile: '-O0', optLevels: ['-O2', '-O0'] }));
  t.after(fx.cleanup);

  const r = runDriver(['-c', 'guard.c', '-O2', '-o', 'out.o', '--vg-observer', OBSERVER_FIXTURE], {
    cwd: fx.src, env: observerEnv({ VG_TEST_OBSERVER_MODE: 'not-json' }),
  });
  assert.equal(r.status, 3, r.stderr);
  const fb = fallbackOf(fx).checks.fallback;
  assert.equal(fb.status, 'unsupported');
  assert.equal(fb.reason, 'observer-record-not-json');
});

test('an observer that exits non-zero is a missing verdict, not an absent loss', { skip }, (t) => {
  const fx = makeFixture('fb-observer-fails', policyFor({ profile: '-O0', optLevels: ['-O2', '-O0'] }));
  t.after(fx.cleanup);

  const r = runDriver(['-c', 'guard.c', '-O2', '-o', 'out.o', '--vg-observer', OBSERVER_FIXTURE], {
    cwd: fx.src, env: observerEnv({ VG_TEST_OBSERVER_MODE: 'nonzero' }),
  });
  assert.equal(r.status, 3, r.stderr);
  assert.equal(fallbackOf(fx).checks.fallback.reason, 'observer-failed');
});

test('a profile the policy has not evaluated is refused, even though the file is right there', { skip }, (t) => {
  const fx = makeFixture('fb-unevaluated', policyFor({ profile: '-O0', optLevels: ['-O2'] }));
  t.after(fx.cleanup);

  const r = runDriver(['-c', 'guard.c', '-O2', '-o', 'out.o', '--vg-observer', OBSERVER_FIXTURE], {
    cwd: fx.src, env: observerEnv(),
  });
  // Exit 2, not the 3 the refusal alone would give: the fallback decided nothing,
  // so the property-observation step's own reading of the loss stands.
  assert.equal(r.status, 2, r.stderr);
  const record = fallbackOf(fx);
  assert.equal(record.checks.fallback.reason, 'profile-not-in-evaluated-opt-levels');
  assert.equal(findingsById(record).get('VG-CFG-020').severity, 'critical');
});

test('an observer that names a path in its diagnostics still leaves a record behind', { skip }, async (t) => {
  // Without the redaction in fallback.mjs this run writes NO record at all: the
  // path reaches a finding, the finding reaches the record, and the driver's own
  // absolute-path gate refuses the whole file — so the one artefact that could
  // have explained the failure is the one thing that does not get written.
  const fx = makeFixture('fb-observer-path', policyFor({ profile: '-O0', optLevels: ['-O2', '-O0'] }));
  t.after(fx.cleanup);

  const r = runDriver(['-c', 'guard.c', '-O2', '-o', 'out.o', '--vg-observer', OBSERVER_FIXTURE], {
    cwd: fx.src, env: observerEnv({ VG_TEST_OBSERVER_MODE: 'stderr-path' }),
  });
  assert.equal(r.status, 3, r.stderr);

  const record = fallbackOf(fx);
  assert.equal(record.checks.fallback.reason, 'observer-failed');
  const detail = findingsById(record).get('VG-CFG-022').detail;
  assert.equal(detail.includes('/opt/vg'), false, 'the observer\'s path must not be quoted into the record');
  assert.match(detail, /<path>/);

  // Checked with the evidence component's own gate, not the driver's.
  const { findAbsolutePaths } = await import('../../evidence/paths.mjs');
  assert.deepEqual(findAbsolutePaths(record, { mode: 'strict' }), []);
});

// ---------------------------------------------------------------------------
// A wipe, which is read twice: in the IR by the observer, in the machine code by
// the driver. The two disagree on real code in both directions, and where they do
// neither is quoted as the answer.
//
// The observer here counts calls to `llvm.memset`, so it answers LOST for a file
// that never had one and for a wipe that has become a store. Both are readings a
// call-site count really gives.
//
// What the reader lists is the reader's to say, and it learns new forms. So these
// tests hold the outcome to the reading in the record where the form is one that
// a reader may or may not know.
// ---------------------------------------------------------------------------

const WIPE = 'survive.secure-wipe';

const WIPE_HEAD = `#include <string.h>
extern void fill(void *, unsigned long);
extern int use(const void *);
extern void keep(void *);
__attribute__((noinline)) int vg_control_sum(const char *s) {
  int n = 0;
  for (const char *p = s; *p; ++p) n += (unsigned char)*p;
  return n;
}
`;
const BARRIER = '__asm__ __volatile__("" : : "r"(key) : "memory");';
const handler = ({ size = 32, before = '', after = '' } = {}) => `${WIPE_HEAD}int handle_request(int uid, const char *t) {
  char key[${size}];
  ${before}
  fill(key, sizeof key);
  int r = use(key) + vg_control_sum(t);
  memset(key, 0, sizeof key);
  ${after}
  return r + uid;
}
`;

const WIPE_UNITS = {
  // No use of `key` after the wipe. -O0 keeps the call; at -O1 the IR still has
  // the intrinsic and the back end deletes it; at -O2 the IR has lost it too.
  'dead.c': handler(),
  // Kept at every level by the barrier.
  'kept.c': handler({ after: BARRIER }),
  // Kept, as one eight-byte store: there is no `llvm.memset` left to count.
  'heap.c': `#include <stdlib.h>
${WIPE_HEAD}struct ctx { char key[8]; int n; };
int handle_request(int uid, const char *t) {
  struct ctx *c = malloc(sizeof *c);
  if (!c) return -1;
  fill(c->key, 8);
  int r = use(c->key) + vg_control_sum(t);
  memset(c->key, 0, 8);
  keep(c);
  return r + uid;
}
`,
  // A buffer set to zero before it is used, and nothing in handle_request.
  'brace.c': `${WIPE_HEAD}int parse(const char *t) {
  char buf[256] = {0};
  fill(buf, 10);
  return use(buf) + vg_control_sum(t);
}
`,
  'init.c': `${WIPE_HEAD}int parse(const char *t) {
  char buf[256];
  memset(buf, 0, sizeof buf);
  fill(buf, 10);
  return use(buf) + vg_control_sum(t);
}
`,
  // Set to zero and then every field assigned. Above -O0 no zero is written, and
  // nothing secret was ever in it.
  'overwritten.c': `${WIPE_HEAD}struct hdr { int a, b, c, d; };
extern int send_hdr(const struct hdr *);
int handle_request(int uid, const char *t) {
  struct hdr h;
  memset(&h, 0, sizeof h);
  h.a = 1; h.b = 2; h.c = vg_control_sum(t); h.d = 4;
  return send_hdr(&h) + uid;
}
`,
  // No clear of any kind.
  'none.c': `${WIPE_HEAD}int handle_request(int uid, const char *t) { return vg_control_sum(t) + uid; }
`,
  // The clear is behind a macro, and nothing else in the file is one.
  'macro.c': `${WIPE_HEAD}struct creds { char user[32]; char pass[64]; };
#define ZERO(x) memset(&(x), 0, sizeof(x))
int handle_request(int uid, const char *t) {
  struct creds c;
  fill(&c, sizeof c);
  int r = use(&c) + vg_control_sum(t);
  ZERO(c);
  return r + uid;
}
`,
  // A guard that is inlined away above -O0, and a wipe beside it.
  'both.c': handler({ before: 'if (!vg_authorize(uid)) return -1;' })
    .replace('int handle_request', 'static int vg_authorize(int uid) { return uid == 0; }\nint handle_request'),
};
WIPE_UNITS['both-kept.c'] = WIPE_UNITS['both.c'].replace('  return r + uid;', `  ${BARRIER}\n  return r + uid;`);
// A dead clear no reader lists, beside the kept clear that is the control of an
// observer pointed at handle_request.
const CONTROL_WIPE = `int wipe_kept(const char *t) {
  char key[32];
  fill(key, sizeof key);
  int r = use(key) + vg_control_sum(t);
  memset(key, 0, sizeof key);
  ${BARRIER}
  return r;
}
`;
const OTHER_WIPE = `struct sess { int id; char key[32]; };
void sess_rotate(struct sess *s) { memset(s->key, 0, sizeof s->key); s->id++; }
`;
WIPE_UNITS['field.c'] = `${WIPE_HEAD}${CONTROL_WIPE}struct creds { char user[32]; unsigned long long pin; };
int handle_request(int uid, const char *t) {
  struct creds c;
  fill(&c, sizeof c);
  int r = use(&c) + vg_control_sum(t);
  c.pin = 0;
  return r + uid;
}
`;
WIPE_UNITS['field-and-other.c'] = `${WIPE_UNITS['field.c']}${OTHER_WIPE}`;
WIPE_UNITS['vector.c'] = `#include <emmintrin.h>
${WIPE_HEAD}${CONTROL_WIPE}int handle_request(int uid, const char *t) {
  char key[16];
  fill(key, sizeof key);
  int r = use(key) + vg_control_sum(t);
  _mm_storeu_si128((__m128i *)key, _mm_setzero_si128());
  return r + uid;
}
`;
WIPE_UNITS['dead.cpp'] = WIPE_UNITS['dead.c']
  .replace(/^extern /gm, 'extern "C" ')
  .replace('__attribute__((noinline)) int', 'extern "C" __attribute__((noinline)) int')
  .replace('int handle_request', 'extern "C" int handle_request');

function wipeProject(t, label, { profile = '-O0', properties, ...policy } = {}) {
  const fx = makeFixture(label, {
    ...policyFor({ profile, optLevels: ['-O0', '-O1', '-O2'] }),
    properties: properties ?? [{ id: WIPE, kind: 'must-survive', scope: { functions: ['handle_request'] } }],
    ...policy,
  });
  t.after(fx.cleanup);
  for (const [name, text] of Object.entries(WIPE_UNITS)) writeFileSync(join(fx.src, name), text, 'utf8');
  return fx;
}

const WIPE_ENV = { VG_TEST_OBSERVER_PROPERTY: WIPE, VG_TEST_OBSERVER_EFFECT: 'llvm.memset' };

/** One compile, and what it came to in one string per question. */
function compileWipe(fx, unit, level, { observer = OBSERVER_FIXTURE, env = WIPE_ENV, bin, flags = [] } = {}) {
  const r = runDriver(['-c', unit, level, ...flags, '-o', 'out.o', '--vg-observer', observer], { cwd: fx.src, env, bin });
  const record = fallbackOf(fx);
  return {
    status: r.status,
    fallback: record.checks.fallback,
    verdict: record.checks.fallback.verdict,
    findings: record.findings.map((f) => `${f.id}:${f.severity}`).sort(),
    shipped: existsSync(join(fx.src, 'out.o')),
  };
}

test('a wipe the machine code keeps is not refused because the IR count cannot see it', { skip }, (t) => {
  // Nor is it passed: the store the reader found and the call the count missed
  // are the same statement here, and neither reading says so.
  for (const [level, profile] of [['-O2', '-O1'], ['-O2', '-O0'], ['-O1', '-O0']]) {
    const r = compileWipe(wipeProject(t, 'fb-wipe-heap', { profile, failOn: 'high' }), 'heap.c', level);
    assert.equal(r.status, 3, `${level} -> ${profile}: ${JSON.stringify(r.findings)}`);
    assert.equal(r.shipped, true);
    assert.equal(r.verdict, 'unusable');
    assert.deepEqual(r.findings, ['VG-CFG-022:low']);
    const [row] = r.fallback.properties;
    assert.equal(row.before, 'LOST');
    assert.equal(row.machine.before.state, 'PRESENT');
    assert.match(row.note, /read LOST in the IR and the machine-code reader found a wipe in handle_request/);
  }
});

test('a file with nothing to wipe is not an incomplete check', { skip }, (t) => {
  // The observer says PRESENT for both: at -O2 the initialisation is still a
  // `llvm.memset`. The machine-code reader says there is no wipe in scope.
  for (const unit of ['brace.c', 'init.c']) {
    const r = compileWipe(wipeProject(t, 'fb-wipe-none', { failOn: 'high' }), unit, '-O2');
    assert.equal(r.status, 0, `${unit}: ${JSON.stringify(r.findings)}`);
    assert.equal(r.verdict, 'not-applicable');
    assert.equal(r.fallback.complete, true);
    assert.deepEqual(r.findings, []);
    assert.equal(r.fallback.counts.notApplicable, 1);
  }
});

const ANY_WIPE = [{ id: WIPE, kind: 'must-survive' }];

test('an initialisation is never a reason to refuse a build', { skip }, (t) => {
  // No function named, so the question is about the whole file. A reader that
  // lists the initialisation and sets it aside settles it. One that lists nothing
  // cannot say what the observer counted.
  const settled = {
    NOT_APPLICABLE: [0, 'not-applicable', []], PRESENT: [0, 'no-loss', []], ABSENT: [3, 'unusable', ['VG-CFG-022:low']],
  };
  for (const unit of ['brace.c', 'init.c']) {
    const r = compileWipe(wipeProject(t, 'fb-wipe-init', { failOn: 'high', properties: ANY_WIPE }), unit, '-O2');
    assert.equal(r.fallback.properties[0].before, 'PRESENT');
    const { state } = r.fallback.properties[0].machine.before;
    assert.deepEqual([r.status, r.verdict, r.findings], settled[state], `${unit}: ${state}`);
  }
});

test('a loss that only the IR count shows does not refuse a build', { skip }, (t) => {
  // The count is LOST in all three, and in none of them was a wipe lost: an
  // initialisation that was optimised away, a file with no clear in it, and a
  // clear that became a store in code that is generated at link.
  for (const [unit, flags] of [['overwritten.c', []], ['none.c', []], ['heap.c', ['-flto']]]) {
    const r = compileWipe(wipeProject(t, 'fb-wipe-count', { failOn: 'high', properties: ANY_WIPE }), unit, '-O2', { flags });
    const [row] = r.fallback.properties;
    assert.equal(row.before, 'LOST', unit);
    assert.notEqual(row.machine.before.state, 'LOST', unit);
    assert.equal(r.status, 3, `${unit}: ${JSON.stringify(r.findings)}`);
    assert.equal(r.verdict, 'unusable', unit);
    assert.deepEqual(r.findings.filter((f) => !f.endsWith(':low')), [], unit);
    assert.equal(r.shipped, true, unit);
  }
});

test('a macro clear that only the back end deletes is not a silent pass', { skip }, (t) => {
  // At -O1 the IR still has it. A reader that knows macros sees that it is gone,
  // and one that does not lists nothing, which is not an answer to the observer.
  const r = compileWipe(wipeProject(t, 'fb-wipe-macro', { properties: ANY_WIPE }), 'macro.c', '-O1');
  assert.equal(r.fallback.properties[0].before, 'PRESENT');
  const { state } = r.fallback.properties[0].machine.before;
  const settled = {
    ABSENT: [3, 'unusable', ['VG-CFG-022:low']],
    NOT_OBSERVED: [3, 'unusable', ['VG-CFG-022:low', 'VG-CFG-024:low']],
    LOST: [2, 'restored', ['VG-CFG-020:critical']],
  };
  assert.deepEqual([r.status, r.verdict, r.findings], settled[state], state);
});

/**
 * An observer that looks at one function, as the pass does: every store of zero
 * in handle_request, with wipe_kept as its control. `gone` is its word for none.
 */
function pointedObserver(fx, gone) {
  const path = join(fx.src, 'observe-one.mjs');
  writeFileSync(path, `import { readFileSync } from 'node:fs';
const ir = readFileSync(process.argv[process.argv.indexOf('--ir') + 1], 'utf8');
const body = (fn) => ir.split(/^(?=define )/m).find((d) => d.startsWith('define') && d.includes('@' + fn + '(')).split('\\n}')[0];
const state = (fn) => (/llvm\\.memset|store (i64 0|<[^>]*> zeroinitializer)/.test(body(fn)) ? 'PRESENT' : ${JSON.stringify(gone)});
process.stdout.write(JSON.stringify({
  observationVersion: 'observation-v0',
  properties: [{ id: ${JSON.stringify(WIPE)}, kind: 'must-survive', historyComplete: true, finalState: state('handle_request'), control: { unit: 'wipe_kept', state: state('wipe_kept') } }],
}));
`, 'utf8');
  return path;
}

test('the wipe that is the observer\'s control does not answer for the one that was lost', { skip }, (t) => {
  const run = (unit, level, { gone = 'LOST', ...policy } = {}) => {
    const fx = wipeProject(t, 'fb-wipe-pointed', { properties: ANY_WIPE, ...policy });
    return compileWipe(fx, unit, level, { observer: pointedObserver(fx, gone), env: {} });
  };
  for (const [name, r] of Object.entries({
    // Gone from the IR. The one wipe the reader found is the control.
    'in the IR': run('field.c', '-O2'),
    // The IR has the store and the back end deletes it.
    'after the IR': run('field.c', '-O1'),
    // sess_rotate clears what a caller owns, so its wipe is always there.
    'beside another wipe': run('field-and-other.c', '-O2'),
    // The observer never saw it as a wipe at all.
    'as a vector store': run('vector.c', '-O2', { gone: 'ABSENT' }),
  })) {
    assert.equal(r.status, 3, `${name}: ${JSON.stringify(r.findings)}`);
    assert.equal(r.verdict, 'unusable', name);
    assert.deepEqual(r.findings, ['VG-CFG-022:low'], name);
    assert.equal(r.shipped, true, name);
  }
});

/** One command line with the fallback on, and the exit code the same policy gives it without. */
function besideNoFallback(fx, argv) {
  const run = () => {
    rmSync(fx.evidence, { recursive: true, force: true });
    const r = runDriver([...argv, '--vg-observer', OBSERVER_FIXTURE], { cwd: fx.src, env: WIPE_ENV });
    return { status: r.status, record: fallbackOf(fx) };
  };
  const on = run();
  const { fallback, ...policy } = JSON.parse(readFileSync(fx.policyPath, 'utf8'));
  writeFileSync(fx.policyPath, JSON.stringify(policy), 'utf8');
  const off = run();
  writeFileSync(fx.policyPath, JSON.stringify({ ...policy, fallback }), 'utf8');
  return { on, off };
}

test('auto stops a build for a missing row only when something was lost in it', { skip }, (t) => {
  // The table has rows for configurations that lost the property. -O0 is never one.
  const from = { cc: 'clang-18', freestanding: false, lto: 'none', ndebug: false, opt: '-O3', target: 'host' };
  const table = {
    rows: [{ evidence: [], from, lostSubjects: ['x'], profile: '-O0', propertyId: WIPE, rejected: [], resolution: 'fallback', to: { ...from, opt: '-O0' } }],
    schemaVersion: 'vibeguard.fallback-table/1',
    source: { cells: 1, path: 'envelope.json', schemaVersion: 'security-configuration-envelope-v0', sha256: '0'.repeat(64) },
  };
  const fx = wipeProject(t, 'fb-wipe-auto', { failOn: 'high', fallback: { enabled: true, profile: 'auto', profileTable: 'table.json' } });
  const compile = (...line) => {
    rmSync(fx.evidence, { recursive: true, force: true });
    rmSync(join(fx.src, 'out.o'), { force: true });
    return compileWipe(fx, ...line);
  };
  writeFileSync(join(dirname(fx.policyPath), 'table.json'), JSON.stringify(table), 'utf8');
  for (const line of [['kept.c', '-O0'], ['dead.c', '-O0'], ['kept.c', '-O2']]) {
    const r = compile(...line);
    assert.deepEqual([r.status, r.verdict, r.findings, r.shipped], [0, 'no-loss', [], true], line.join(' '));
    assert.equal(r.fallback.profileResolution.error.reason, 'fallback-no-matching-row', 'the record still says that the table had no level');
  }
  const lost = compile('dead.c', '-O2');
  assert.deepEqual([lost.status, lost.verdict, lost.fallback.reason, lost.shipped], [2, 'reject', 'fallback-no-matching-row', false]);
  assert.deepEqual(lost.findings, ['VG-CFG-020:critical', 'VG-CFG-022:high']);
  assert.deepEqual([lost.fallback.candidate, lost.fallback.complete, lost.fallback.properties[0].verdict], [null, false, 'still-lost']);

  // A table that cannot be read is wrong for every build.
  writeFileSync(join(dirname(fx.policyPath), 'table.json'), '{}', 'utf8');
  const unread = compile('kept.c', '-O0');
  assert.deepEqual([unread.status, unread.verdict, unread.fallback.reason], [2, 'unsupported', 'fallback-table-unreadable']);
});

test('flags that only matter to the caller\'s own build do not stop the check', { skip }, (t) => {
  // Each line passes with plain clang. With -emit-llvm added, the linker and
  // assembler arguments are unused, which -Werror would turn into a failed build.
  const fx = wipeProject(t, 'fb-wipe-werror', { failOn: 'high' });
  writeFileSync(join(fx.src, 'main.c'), `${WIPE_UNITS['kept.c']}int main(void) { return handle_request(1, "x"); }\n`, 'utf8');
  writeFileSync(join(fx.src, 'stubs.c'), 'void fill(void *p, unsigned long n) { while (n--) ((char *)p)[n] = 1; }\nint use(const void *p) { return *(const char *)p; }\n', 'utf8');
  assert.equal(runClang(['-c', 'stubs.c', '-o', 'stubs.o'], { cwd: fx.src }).status, 0);
  for (const argv of [
    ['-O2', '-Wall', '-Werror', '-pthread', 'main.c', 'stubs.o', '-lm', '-Wl,-z,now', '-o', 'prog'],
    ['-O2', '-Wall', '-Werror', '-c', 'main.c', '-Wa,--noexecstack', '-o', 'main.o'],
  ]) {
    assert.equal(runClang(argv, { cwd: fx.src }).status, 0, argv.join(' '));
    const { on, off } = besideNoFallback(fx, argv);
    assert.deepEqual(on.record.findings, [], argv.join(' '));
    assert.equal(on.record.checks.fallback.verdict, 'no-loss');
    assert.equal(on.record.checks.fallback.properties[0].before, 'PRESENT', 'and the observer was asked');
    assert.equal(on.status, off.status);
  }
});

test('a line that generates no code comes to the same with the fallback on', { skip }, (t) => {
  const fx = wipeProject(t, 'fb-wipe-no-code', { failOn: 'high' });
  writeFileSync(join(fx.src, 'start.s'), '.text\n.globl start\nstart:\n ret\n', 'utf8');
  for (const argv of [['-E', 'kept.c', '-o', 'kept.i'], ['-MM', '-O2', 'kept.c'], ['-fsyntax-only', '-O2', 'kept.c'], ['-c', 'start.s', '-o', 'start.o']]) {
    const { on, off } = besideNoFallback(fx, argv);
    assert.deepEqual(on.record.findings, [], argv.join(' '));
    assert.equal(on.record.checks.fallback.verdict, 'not-applicable');
    assert.equal(on.record.checks.fallback.complete, true);
    assert.equal(on.status, off.status);
  }
});

test('a source that does not compile gets clang\'s answer and not a refusal', { skip }, (t) => {
  const fx = wipeProject(t, 'fb-wipe-syntax', { failOn: 'high' });
  writeFileSync(join(fx.src, 'broken.c'), 'int f( {\n', 'utf8');
  const r = runDriver(['-c', 'broken.c', '-O2', '-o', 'out.o', '--vg-observer', OBSERVER_FIXTURE], { cwd: fx.src, env: WIPE_ENV });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /broken\.c:1:.*error:/);
});

test('a candidate that cannot be built is not a recorded one', { skip }, (t) => {
  // C99 `inline` with no external definition: -O2 inlines the call, and at -O0
  // the program does not link.
  const fx = wipeProject(t, 'fb-wipe-no-candidate', { properties: ANY_WIPE });
  writeFileSync(join(fx.src, 'inline.c'), WIPE_UNITS['dead.c']
    .replace('extern void fill(void *, unsigned long);', 'void fill(void *p, unsigned long n) { while (n--) ((volatile char *)p)[n] = (char)n; }')
    .replace('extern int use(const void *);', 'int use(const void *p) { return *(const volatile char *)p; }')
    .replace('int handle_request', 'inline int twice(int x) { return 2 * x; }\nint handle_request')
    .replace('return r + uid', 'return twice(r) + uid')
    .concat('int main(void) { return handle_request(1, "x"); }\n'), 'utf8');
  assert.equal(runClang(['-O2', 'inline.c', '-o', 'prog'], { cwd: fx.src }).status, 0, 'the caller\'s own line is fine');
  const r = runDriver(['-O2', 'inline.c', '-o', 'prog', '--vg-observer', OBSERVER_FIXTURE], { cwd: fx.src, env: WIPE_ENV });
  const record = fallbackOf(fx);
  const fb = record.checks.fallback;
  assert.equal(r.status, 2, r.stderr);
  assert.equal(fb.verdict, 'restored');
  assert.equal(fb.candidate, null);
  assert.equal(fb.complete, false);
  assert.match(fb.claim, /could not be built, so none is recorded/);
  assert.deepEqual(record.findings.map((f) => `${f.id}:${f.severity}`).sort(), ['VG-CFG-020:critical', 'VG-CFG-022:high']);
});

test('a wipe lost at -O2 comes back at -O0 and does not at -O1, in C and in C++', { skip }, (t) => {
  for (const [unit, bin] of [['dead.c', undefined], ['dead.cpp', CXX_BIN]]) {
    const back = compileWipe(wipeProject(t, 'fb-wipe-o0'), unit, '-O2', { bin });
    assert.equal(back.status, 2, `${unit}: ${JSON.stringify(back.findings)}`);
    assert.equal(back.verdict, 'restored');
    assert.deepEqual(back.findings, ['VG-CFG-020:critical']);
    assert.equal(back.fallback.candidate.profile, '-O0');
    assert.equal(back.shipped, false);

    // The IR at -O1 has the wipe. Only the machine code says it is gone.
    const gone = compileWipe(wipeProject(t, 'fb-wipe-o1', { profile: '-O1' }), unit, '-O2', { bin });
    assert.equal(gone.status, 2, unit);
    assert.equal(gone.verdict, 'reject');
    assert.deepEqual(gone.findings, ['VG-CFG-020:critical', 'VG-CFG-021:critical']);
    assert.equal(gone.fallback.properties[0].after, 'PRESENT');
    assert.equal(gone.fallback.properties[0].machine.after.state, 'LOST');
    assert.equal(gone.fallback.candidate, null);
    assert.equal(gone.shipped, false);
  }
});

test('no setting of the fallback lets a build through that lost its wipe', { skip }, (t) => {
  // `critical` is the loosest failOn there is. Each row was read at the same level of
  // the same file, and only the block differs. The first is a policy without one.
  const read = [];
  for (const fallback of [undefined, { enabled: false }, ...['-O0', '-O1'].flatMap((profile) =>
    [true, false].map((rejectIfStillLost) => ({ enabled: true, profile, rejectIfStillLost })))]) {
    const fx = wipeProject(t, 'fb-wipe-settings', { failOn: 'critical', fallback, verification: { failOnIncomplete: false } });
    const r = runDriver(['-c', 'dead.c', '-O2', '-o', 'out.o', '--vg-observer', OBSERVER_FIXTURE], { cwd: fx.src, env: WIPE_ENV });
    const at = JSON.stringify(fallback) ?? 'no block';
    assert.equal(r.status, 2, `${at}: ${r.stderr}`);
    assert.equal(existsSync(join(fx.src, 'out.o')), false, at);
    read.push(fallbackOf(fx).checks.fallback?.verdict ?? null);
  }
  assert.deepEqual(read, [null, 'disabled', 'restored', 'restored', 'reject', 'reject'], 'and the blocks did different things');
});

test('a wipe kept somewhere else in the file does not restore the one that was lost', { skip }, (t) => {
  // Each unit loses the clear of `key` in handle_request at -O2 and keeps the one in
  // sess_end at every level, so every reading of a recompile has a wipe in it.
  const unit = (define, clear) => handler().replace('memset(key, 0, sizeof key);', clear).replace('int handle_request', `${define}
void sess_end(char *s) { memset(s, 0, 32); keep(s); }
int handle_request`);
  const run = (name, text) => {
    const fx = wipeProject(t, 'fb-wipe-other', { properties: ANY_WIPE });
    writeFileSync(join(fx.src, name), text, 'utf8');
    return compileWipe(fx, name, '-O2');
  };

  // The helper is a function of the file, so -O0 calls it and the clear is there.
  for (const helper of ['static void scrub(char *p, unsigned long n) { memset(p, 0, n); }', 'static inline void scrub(char *p, unsigned long n) { memset(p, 0, n); }']) {
    const back = run('helper.c', unit(helper, 'scrub(key, sizeof key);'));
    assert.equal(back.verdict, 'restored', helper);
    assert.equal(back.fallback.candidate.profile, '-O0');
    // What the driver's own reading says of the uncalled copy of the helper is not this step's.
    assert.deepEqual(back.findings.filter((f) => f !== 'VG-CFG-024:low'), ['VG-CFG-020:critical']);
  }

  for (const [name, define, clear] of [
    // C99 `inline`: at -O0 the call goes to a definition in another file.
    ['inline.c', 'inline void scrub(char *p, unsigned long n) { memset(p, 0, n); }', 'scrub(key, sizeof key);'],
    // Without optimisation there is no clear at all.
    ['macro-only.c', '#ifdef __OPTIMIZE__\n#define WIPE(p, n) memset((p), 0, (n))\n#else\n#define WIPE(p, n) (void)(p)\n#endif', 'WIPE(key, sizeof key);'],
  ]) {
    const gone = run(name, unit(define, clear));
    assert.notEqual(gone.verdict, 'restored', name);
    assert.equal(gone.fallback.candidate, null, name);
    assert.notEqual(gone.status, 0, `${name}: ${JSON.stringify(gone.findings)}`);
  }
});

test('a property that is not asked about here has no say in the candidate', { skip }, (t) => {
  // The observer finds no guard in this file, and the policy asks about auth.c.
  const fx = wipeProject(t, 'fb-wipe-scoped', { properties: [
    { id: WIPE, kind: 'must-survive', scope: { files: ['dead.c'] } },
    { id: PROP, kind: 'must-survive', scope: { files: ['auth.c', 'auth.h'] } },
  ] });
  const observer = join(fx.src, 'observe-both.mjs');
  writeFileSync(observer, `import { readFileSync } from 'node:fs';
const ir = readFileSync(process.argv[process.argv.indexOf('--ir') + 1], 'utf8');
const one = (id, finalState) => ({ id, kind: 'must-survive', historyComplete: true, finalState, control: { unit: 'vg_control_sum', state: 'PRESENT' } });
process.stdout.write(JSON.stringify({ observationVersion: 'observation-v0', properties: [one(${JSON.stringify(PROP)}, 'LOST'), one(${JSON.stringify(WIPE)}, /call .*@llvm\\.memset/.test(ir) ? 'PRESENT' : 'LOST')] }));
`, 'utf8');
  const r = compileWipe(fx, 'dead.c', '-O2', { observer, env: {} });
  assert.deepEqual([r.status, r.verdict, r.findings], [2, 'restored', ['VG-CFG-020:critical']]);
  assert.equal(r.fallback.candidate.profile, '-O0');
  assert.deepEqual(r.fallback.properties.map((p) => p.verdict), ['restored', 'not-applicable']);
});

test('a line with `--` or a dependency file is recompiled, and the caller\'s files are not written', { skip }, (t) => {
  const fx = wipeProject(t, 'fb-wipe-line', { failOn: 'high' });
  // The build stops at the restored loss, so whatever is written here this step wrote.
  const r = runDriver(['-O2', '-c', '-MMD', '-MF', 'dead.d', '-save-temps', '-o', 'out.o', '--vg-observer', OBSERVER_FIXTURE, '--', 'dead.c'], { cwd: fx.src, env: WIPE_ENV });
  assert.equal(r.status, 2, r.stderr);
  const fb = fallbackOf(fx).checks.fallback;
  assert.equal(fb.verdict, 'restored');
  assert.equal(existsSync(join(fx.src, fb.candidate.path)), true);
  for (const name of ['dead.d', 'dead.i', 'dead.s', 'dead.bc', 'out.o']) assert.equal(existsSync(join(fx.src, name)), false, name);
});

test('scope.files is asked about every file of the unit, from clang\'s own list', { skip }, (t) => {
  const fx = wipeProject(t, 'fb-scope-files');
  const src = join(fx.src, 'src');
  for (const dir of ['', 'inc dir', 'sys']) mkdirSync(join(src, dir), { recursive: true });
  writeFileSync(join(src, 'inc dir', 'creds.h'), '#include "deep.h"\n');
  writeFileSync(join(src, 'inc dir', 'deep.h'), 'extern int deep;\n');
  writeFileSync(join(src, 'sys', 'sys.h'), 'extern int sys;\n');
  writeFileSync(join(src, 'parts.c'), 'int part(void) { return 1; }\n');
  writeFileSync(join(src, 'all.c'), '#include <creds.h>\n#include <sys.h>\n#include <string.h>\n#include "parts.c"\n');
  writeFileSync(join(src, 'broken.c'), '#include "no-such.h"\n');
  const compilerArgv = ['-c', '-O2', '-Iinc dir', '-isystem', 'sys', '-MMD', '-MF', 'all.d', '-o', 'all.o', 'all.c'];
  const asked = (files, source = 'all.c', argv = compilerArgv) => sourceInScope(files, source, { compiler: CLANG, compilerArgv: argv, cwd: src, root: fx.src });
  for (const files of [['all.c'], ['creds.h'], ['src/inc dir/creds.h'], ['src/inc dir/'], ['deep.h'], ['parts.c'], ['src'], ['src/**/*.h']]) assert.equal(asked(files), true, files[0]);
  for (const files of [['other.c'], ['lib/'], ['inc/creds.h'], ['string.h'], ['include'], ['sys.h']]) assert.equal(asked(files), false, files[0]);
  assert.equal(asked(['other.c'], 'broken.c', ['-c', 'broken.c']), true, 'no list, so nothing says it is out of scope');
  assert.deepEqual([existsSync(join(src, 'all.d')), existsSync(join(src, 'all.o'))], [false, false]);
});

test('a wipe in a file the source includes is not left out by scope.files', { skip }, (t) => {
  // The header and the included `.c` have no compilation of their own.
  const parts = WIPE_UNITS['dead.c'].replace('int handle_request', 'static int impl').concat('int handle_request(int uid, const char *t) { return impl(uid, t); }\n');
  const header = 'static inline void scrub(char *p, unsigned long n) { memset(p, 0, n); }\n';
  for (const [source, files, lost] of [
    ['src/dead.c', ['src/dead.c'], true], ['src/dead.c', ['src'], true], ['src/dead.c', ['src/lib/'], false],
    ['src/unity.c', ['parts.c'], true], ['src/user.c', ['scrub.h'], true], ['src/user.c', ['src/inc'], true], ['src/user.c', ['other.h'], false],
  ]) {
    const fx = wipeProject(t, 'fb-wipe-included', { properties: [{ id: WIPE, kind: 'must-survive', scope: { files } }] });
    const src = join(fx.src, 'src');
    mkdirSync(join(src, 'inc'), { recursive: true });
    writeFileSync(join(src, 'dead.c'), WIPE_UNITS['dead.c'], 'utf8');
    writeFileSync(join(src, 'parts.c'), parts, 'utf8');
    writeFileSync(join(src, 'unity.c'), '#include "parts.c"\n', 'utf8');
    writeFileSync(join(src, 'inc', 'scrub.h'), header, 'utf8');
    writeFileSync(join(src, 'user.c'), WIPE_UNITS['dead.c'].replace('int handle_request', '#include "inc/scrub.h"\nint handle_request').replace('memset(key, 0, sizeof key);', 'scrub(key, sizeof key);'), 'utf8');
    const { on, off } = besideNoFallback(fx, ['-c', source, '-O2', '-o', 'out.o']);
    const at = `${source} with ${files}`;
    assert.equal(off.status, lost ? 2 : 0, at);
    assert.equal(on.status, off.status, at);
    assert.equal(on.record.checks.fallback.verdict, lost ? 'restored' : 'not-applicable', at);
    assert.equal(off.record.checks.propertyObservation.properties[0].state, lost ? 'LOST' : 'NOT_APPLICABLE', at);
  }
});

test('what this step could not read stops no build before the compiler has run, under any failOn', { skip }, (t) => {
  for (const failOn of ['low', 'high']) {
    const fx = wipeProject(t, 'fb-wipe-unread', { failOn });
    writeFileSync(join(fx.src, 'broken.c'), 'int f( {\n', 'utf8');
    const broken = runDriver(['-c', 'broken.c', '-O2', '-o', 'out.o', '--vg-observer', OBSERVER_FIXTURE], { cwd: fx.src, env: WIPE_ENV });
    assert.equal(broken.status, 1, broken.stderr);
    assert.match(broken.stderr, /broken\.c:1:.*error:/);

    // The clear in heap.c is a store in the IR, which the observer's count misses.
    const { on, off } = besideNoFallback(fx, ['-c', 'heap.c', '-O2', '-o', 'out.o']);
    assert.deepEqual([on.status, off.status], [3, 0], failOn);
    assert.deepEqual(on.record.findings.map((f) => `${f.id}:${f.severity}`), ['VG-CFG-022:low']);
    assert.equal(existsSync(join(fx.src, 'out.o')), true, 'the build was made and then reported on');

    // A policy that lets an incomplete check pass still has its failOn.
    const lenient = compileWipe(wipeProject(t, 'fb-wipe-lenient', { failOn, verification: { failOnIncomplete: false } }), 'heap.c', '-O2');
    assert.deepEqual([lenient.status, lenient.shipped], [failOn === 'low' ? 2 : 0, true], failOn);
  }
});

test('a link this step cannot recompile is an incomplete check and not a refusal', { skip }, (t) => {
  const fx = wipeProject(t, 'fb-wipe-lto', { failOn: 'high' });
  writeFileSync(join(fx.src, 'main.c'), `${WIPE_UNITS['kept.c']}int main(void) { return handle_request(1, "x"); }\n`, 'utf8');
  writeFileSync(join(fx.src, 'stubs.c'), 'void fill(void *p, unsigned long n) { while (n--) ((char *)p)[n] = 1; }\nint use(const void *p) { return *(const char *)p; }\n', 'utf8');
  for (const c of ['main', 'stubs']) assert.equal(runClang(['-O2', '-flto', '-c', `${c}.c`, '-o', `${c}.o`], { cwd: fx.src }).status, 0);
  for (const argv of [['-flto', '-fuse-ld=lld', '-O2', 'main.o', 'stubs.o', '-o', 'prog'], ['-O2', 'main.c', 'stubs.c', '-o', 'prog']]) {
    rmSync(join(fx.src, 'prog'), { force: true });
    const { on } = besideNoFallback(fx, argv);
    assert.equal(on.status, 3, argv.join(' '));
    assert.ok(on.record.findings.some((f) => f.id === 'VG-CFG-022' && f.severity === 'low'), argv.join(' '));
    assert.equal(existsSync(join(fx.src, 'prog')), true, 'the linker ran');
  }
});

test('a wipe only the back end deletes is found at the shipping level', { skip }, (t) => {
  const r = compileWipe(wipeProject(t, 'fb-wipe-backend'), 'dead.c', '-O1');
  assert.equal(r.verdict, 'restored');
  assert.deepEqual(r.findings, ['VG-CFG-020:critical']);
  assert.equal(r.fallback.properties[0].before, 'PRESENT');
  assert.equal(r.fallback.properties[0].machine.before.state, 'LOST');
});

test('a guard and a wipe in one policy are each judged on the reading that settles it', { skip }, (t) => {
  const properties = [
    { id: PROP, kind: 'must-survive' },
    { id: WIPE, kind: 'must-survive', scope: { functions: ['handle_request'] } },
  ];
  const run = (unit, level, profile) => {
    const fx = wipeProject(t, 'fb-guard-and-wipe', { profile, properties });
    const observer = join(fx.src, 'observe-both.mjs');
    writeFileSync(observer, `import { readFileSync } from 'node:fs';
import { countCallSites } from ${JSON.stringify(pathToFileURL(OBSERVER_FIXTURE).href)};
const ir = readFileSync(process.argv[process.argv.indexOf('--ir') + 1], 'utf8');
const state = (symbol) => (countCallSites(ir, symbol).sites > 0 ? 'PRESENT' : 'LOST');
const one = (id, symbol) => ({
  id, kind: 'must-survive', historyComplete: true, finalState: state(symbol),
  control: { unit: 'vg_control_sum', state: state('vg_control_sum') },
});
process.stdout.write(JSON.stringify({
  observationVersion: 'observation-v0',
  properties: [one(${JSON.stringify(PROP)}, 'vg_authorize'), one(${JSON.stringify(WIPE)}, 'llvm.memset')],
}));
`, 'utf8');
    const r = compileWipe(fx, unit, level, { observer, env: {} });
    return [r.status, r.verdict, ...r.fallback.properties.map((p) => `${p.id}:${p.verdict}`)];
  };
  assert.deepEqual(run('both.c', '-O0', '-O0'), [0, 'no-loss', `${PROP}:preserved`, `${WIPE}:preserved`]);
  assert.deepEqual(run('both.c', '-O2', '-O0'), [2, 'restored', `${PROP}:restored`, `${WIPE}:restored`]);
  assert.deepEqual(run('both-kept.c', '-O2', '-O0'), [2, 'restored', `${PROP}:restored`, `${WIPE}:preserved`]);
  assert.deepEqual(run('both-kept.c', '-O2', '-O1'), [2, 'reject', `${PROP}:still-lost`, `${WIPE}:preserved`]);
});

test('units compiled at the same time are each judged on their own code', { skip }, async (t) => {
  // What `make -j` does. Every process is given the same evidence directory.
  const fx = wipeProject(t, 'fb-wipe-parallel');
  const kinds = ['dead.c', 'kept.c', 'heap.c', 'brace.c'];
  const units = Array.from({ length: 8 }, (_, i) => ({ kind: kinds[i % 4], name: `u${i}.c` }));
  for (const u of units) writeFileSync(join(fx.src, u.name), `/* ${u.name} */\n${WIPE_UNITS[u.kind]}`, 'utf8');
  const status = await Promise.all(units.map((u) => new Promise((done) => {
    spawn(process.execPath, [CC_BIN, '-c', u.name, '-O2', '-o', `${u.name}.o`, '--vg-observer', OBSERVER_FIXTURE], {
      cwd: fx.src, env: { ...process.env, ...WIPE_ENV }, stdio: 'ignore',
    }).on('close', done);
  })));
  assert.deepEqual(status, units.map((u) => ({ 'dead.c': 2, 'heap.c': 3 }[u.kind] ?? 0)));

  const want = {
    'dead.c': ['restored', 'LOST'], 'kept.c': ['no-loss', 'PRESENT'], 'heap.c': ['unusable', 'LOST'], 'brace.c': ['not-applicable', 'PRESENT'],
  };
  const records = evidenceRecords(fx.evidence).map((r) => r.record.checks.fallback);
  assert.equal(records.length, units.length);
  for (const u of units) {
    const fb = records.find((r) => r.unit === u.name);
    assert.deepEqual([fb.verdict, fb.properties[0].before], want[u.kind], `${u.name} is ${u.kind}`);
    if (fb.candidate) assert.equal(sha256File(join(fx.src, fb.candidate.path)), fb.candidate.sha256);
  }
});

test('a line that only links objects asks for nothing and says so', { skip }, (t) => {
  const fx = wipeProject(t, 'fb-wipe-link');
  writeFileSync(join(fx.src, 'main.c'), 'int answer(void);\nint main(void) { return answer(); }\n', 'utf8');
  writeFileSync(join(fx.src, 'answer.c'), 'int answer(void) { return 0; }\n', 'utf8');
  for (const n of ['main', 'answer']) assert.equal(runClang(['-c', `${n}.c`, '-o', `${n}.o`], { cwd: fx.src }).status, 0);
  const r = runDriver(['main.o', 'answer.o', '-o', 'app', '--vg-observer', OBSERVER_FIXTURE], { cwd: fx.src, env: WIPE_ENV });
  assert.equal(r.status, 0, r.stderr);
  const record = fallbackOf(fx);
  assert.equal(record.checks.fallback.reason, 'link-of-native-objects');
  assert.deepEqual(record.findings, []);
});

// ---------------------------------------------------------------------------
// Determinism
// ---------------------------------------------------------------------------

test('two identical fallback runs write one record, so nothing volatile leaked into it', { skip }, (t) => {
  // -gsplit-dwarf writes the output path into the object, so it is the line on
  // which a candidate built somewhere new each time would show.
  for (const extra of [[], ['-g', '-gsplit-dwarf']]) {
    const fx = makeFixture('fb-determinism', policyFor({ profile: '-O0', optLevels: ['-O2', '-O0'] }));
    t.after(fx.cleanup);

    const argv = ['-c', 'guard.c', '-O2', ...extra, '-o', 'out.o', '--vg-observer', OBSERVER_FIXTURE];
    assert.equal(runDriver(argv, { cwd: fx.src, env: observerEnv() }).status, 2);
    const first = evidenceRecords(fx.evidence);
    assert.equal(first.length, 1);
    assert.equal(runDriver(argv, { cwd: fx.src, env: observerEnv() }).status, 2);

    const after = evidenceRecords(fx.evidence);
    assert.equal(after.length, 1, 'the fallback block must not carry a duration, a path or a clock');
    assert.equal(after[0].record.evidenceDigest, first[0].record.evidenceDigest);
  }
});
