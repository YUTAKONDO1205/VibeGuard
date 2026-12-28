// check-matrix.py, exercised without a compiler: what it does with an
// ir.wipe-effect record that says which zero write it took for the wipe.
//
// run-matrix.sh needs clang-18 and the plugin and does not run here. The grader
// needs neither. Each case hands it a lab built by hand and asserts the exit
// code; all but the first are a record or an object wrong in one way, and the
// assertion is that the grader notices.
//
// This suite fails, and does not skip, when python is missing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const CHECK = join(dirname(fileURLToPath(import.meta.url)), 'check-matrix.py');

const PY = ['python3', 'python'].find((cmd) => {
  const r = spawnSync(cmd, ['-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' });
  return r.status === 0 && r.stdout.trim() === '3';
});

/** interfaces.md section 5. */
function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).sort()
    .map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}

const alloca = (viaCallSite) => ({ kind: 'alloca', sizeBytes: 32, viaCallSite });

function unit(over = {}) {
  return {
    unitPresent: true, effect: 1, effectCallSites: 1, zeroStores: 0, uncountedZeroWrites: 0,
    zeroStoresOutOfScope: 0, wipeHelperCalls: 0, wipedObjectsLeft: 0, wipedObjectsUndecided: 0,
    zeroWriteBasis: 'wiped-objects',
    effectTargets: [alloca(true)], allocasEscapingToOpaqueCall: 1, ...over,
  };
}

/** scope-bystander-scalar-O2 as the plugin writes it: the wipe is erased and an
 *  `int status = 0;` is still stored. */
function record({ subjectPre = {}, subjectPost = {}, state = 'LOST', findings = ['VG-PROP-001'],
                  pass = 'DSEPass', mutate = () => {} } = {}) {
  const rec = {
    schemaVersion: 'ir-checkpoints-v0', extractor: 'ir.wipe-effect', propertyId: 'scope.wipe',
    source: 'scope/target.c', subjectUnit: 'bystander_scalar', controlUnit: 'wipe_kept',
    subject: {
      preOptIr: unit({ zeroStoresOutOfScope: 1, ...subjectPre }),
      postOptIr: unit({
        effect: 0, effectCallSites: 0, zeroStoresOutOfScope: 1, effectTargets: [], ...subjectPost,
      }),
    },
    control: { held: true, minEffectObserved: 1, preOptIr: unit(), postOptIr: unit() },
    firstZeroTransition: { pass },
    verdict: { state, reason: 'effect removed', completesTheCheck: true },
    findings: findings.map((id) => ({ id, where: { pass: 'DSEPass' } })),
  };
  mutate(rec);
  rec.evidenceDigest = createHash('sha256').update(canonical(rec), 'utf8').digest('hex');
  rec.context = { generatedAt: 1700000000 };
  return rec;
}

const CELL = 'scope-bystander-scalar-O2';

function grade(rec, { cell = CELL, ref = 'same bytes' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'irck-matrix-'));
  try {
    for (const d of ['records', 'objects']) mkdirSync(join(dir, d));
    writeFileSync(join(dir, 'records', `${cell}.json`), JSON.stringify(rec));
    writeFileSync(join(dir, 'objects', `${cell}.o`), 'same bytes');
    if (ref !== null) writeFileSync(join(dir, 'objects', `${cell}.ref.o`), ref);
    return spawnSync(PY, [CHECK, '--only', cell], {
      encoding: 'utf8', env: { ...process.env, IRCK_LAB: dir },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function refused(r, pattern) {
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, pattern);
}

test('python 3 is on PATH -- this suite fails rather than skips without it', () => {
  assert.ok(PY, 'no python 3 found as python3 or python');
});

test('an erased wipe beside a surviving zero store, read as LOST, grades clean', () => {
  const r = grade(record());
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /1 of \d+ cells graded \(--only\)/);
});

test('the zero store counted as the wipe is a disagreement', () => {
  refused(grade(record({
    state: 'PRESENT', findings: [], pass: null,
    subjectPre: { effect: 2, zeroStores: 1, zeroStoresOutOfScope: 0 },
    subjectPost: { effect: 1, zeroStores: 1, zeroStoresOutOfScope: 0, effectTargets: [alloca(false)] },
  })), /state PRESENT, expected LOST/);
});

test('a record from a plugin with no wipe scope is refused, not read as zero', () => {
  refused(grade(record({
    mutate: (x) => {
      for (const role of ['subject', 'control'])
        for (const at of ['preOptIr', 'postOptIr'])
          for (const k of ['zeroWriteBasis', 'uncountedZeroWrites', 'zeroStoresOutOfScope',
                           'wipeHelperCalls', 'wipedObjectsLeft', 'wipedObjectsUndecided'])
            delete x[role][at][k];
    },
  })), /the plugin that wrote this record has no wipe scope/);
});

test('an effect that is not the sum of its parts is a disagreement', () => {
  refused(grade(record({ subjectPre: { effect: 2 } })),
          /subject\.preOptIr: effect 2, but call sites 1 \+ helper calls 0 \+ zero stores 0 - uncounted 0 = 1/);
});

test('the call of a helper that wipes is a part of the sum', () => {
  // The unit has no wipe of its own at the first checkpoint: the helper is inlined later.
  const cell = 'scope-owned-dead-O2';
  const helped = (wipeHelperCalls) => record({
    subjectPre: { effect: 1, effectCallSites: 0, wipeHelperCalls, zeroStoresOutOfScope: 0, effectTargets: [] },
    subjectPost: { zeroStoresOutOfScope: 0 },
  });
  const good = grade(helped(1), { cell });
  assert.equal(good.status, 0, good.stdout + good.stderr);
  refused(grade(helped(0), { cell }), /effect 1, but call sites 0 \+ helper calls 0/);
});

test('a cell that says what is counted is held to it', () => {
  const cell = 'scope-session-again-O2';
  const kept = (over = {}) => record({
    state: 'PRESENT', findings: [], pass: null,
    subjectPre: { effect: 2, effectCallSites: 2, zeroStoresOutOfScope: 0 },
    subjectPost: { effect: 2, effectCallSites: 2, zeroStoresOutOfScope: 0,
                   effectTargets: [alloca(true), alloca(true)] },
    ...over,
  });
  const good = grade(kept(), { cell });
  assert.equal(good.status, 0, good.stdout + good.stderr);
  refused(grade(kept({ subjectPre: { effect: 3, effectCallSites: 2, zeroStores: 1, zeroStoresOutOfScope: 0 } }),
                { cell }), /effect 3 -> 2, expected 2 -> 2/);
});

test('two checkpoints read by different rules cannot be compared', () => {
  refused(grade(record({ subjectPost: { zeroWriteBasis: 'every-zero-store' } })),
          /the two counts are not comparable/);
});

test('LOST with no other zero write left in the unit shows nothing', () => {
  refused(grade(record({ subjectPost: { zeroStoresOutOfScope: 0 } })),
          /no other zero write is left to be mistaken for the wipe/);
});

test('one of two wiped buffers left uncleared must be LOST, and say which pass did it', () => {
  const cell = 'scope-two-secrets-O2';
  const two = (over = {}) => record({
    pass: null, subjectPre: { effect: 2, effectCallSites: 2, zeroStoresOutOfScope: 0 },
    subjectPost: { effect: 1, effectCallSites: 1, zeroStoresOutOfScope: 0, wipedObjectsLeft: 1 },
    ...over,
  });
  const good = grade(two(), { cell });
  assert.equal(good.status, 0, good.stdout + good.stderr);
  refused(grade(two({ state: 'PRESENT', findings: [] }), { cell }), /state PRESENT, expected LOST/);
  refused(grade(two({ mutate: (x) => { x.findings[0].where.pass = null; } }), { cell }),
          /the finding does not name DSEPass/);
});

test('an object that lost its wipe cannot be in a unit that reads PRESENT', () => {
  const cell = 'scope-hook-O2';
  const kept = (post) => record({
    state: 'PRESENT', findings: [], pass: null,
    subjectPost: { effect: 1, effectCallSites: 1, effectTargets: [alloca(true)], ...post },
  });
  const good = grade(kept({}), { cell });
  assert.equal(good.status, 0, good.stdout + good.stderr);
  refused(grade(kept({ wipedObjectsLeft: 1 }), { cell }),
          /1 object\(s\) lost a wipe, and the state is PRESENT/);
  refused(grade(kept({ wipedObjectsUndecided: 1 }), { cell }),
          /1 object\(s\) could not be decided, and the state is PRESENT/);
});

test('a wipe no reading of the IR can recognise is an incomplete check, and not a pass', () => {
  const cell = 'scope-unreadable-O2';
  const unread = (completesTheCheck) => record({
    state: 'NOT_OBSERVED', findings: [], pass: null, subjectPost: { wipedObjectsUndecided: 1 },
    mutate: (x) => { x.verdict = { state: 'NOT_OBSERVED', reason: 'wipe-coverage-undecided: ...', completesTheCheck }; },
  });
  const good = grade(unread(false), { cell });
  assert.equal(good.status, 0, good.stdout + good.stderr);
  refused(grade(unread(true), { cell }), /completesTheCheck True, expected False/);
});

test('a pinned wipe counts, and the initialiser beside it does not', () => {
  const cell = 'scope-barrier-O2';
  const pinned = (effect) => {
    const reading = {
      effect, effectCallSites: 2, uncountedZeroWrites: 2 - effect, zeroStoresOutOfScope: 0,
      effectTargets: [alloca(true)],
    };
    return record({ state: 'PRESENT', findings: [], pass: null, subjectPre: reading, subjectPost: reading });
  };
  const good = grade(pinned(1), { cell });
  assert.equal(good.status, 0, good.stdout + good.stderr);
  refused(grade(pinned(2), { cell }), /expected the pinned wipe alone, named by its own call/);
});

test('a wipe with no call site has to say that no object was named', () => {
  const cell = 'scope-by-hand-O0';
  const stores = (basis) => {
    const reading = {
      effect: 1, effectCallSites: 0, zeroStores: 2, uncountedZeroWrites: 1,
      zeroStoresOutOfScope: 0, zeroWriteBasis: basis, effectTargets: [alloca(false)],
    };
    return record({ state: 'PRESENT', findings: [], pass: null, subjectPre: reading, subjectPost: reading });
  };
  const good = grade(stores('every-zero-store'), { cell });
  assert.equal(good.status, 0, good.stdout + good.stderr);
  refused(grade(stores('wiped-objects'), { cell }), /no effect call site at the first checkpoint/);
});

test('an object that differs from its plugin-free twin is a disagreement', () => {
  refused(grade(record(), { ref: 'other bytes' }), /differs from the one compiled without it/);
});

test('a missing plugin-free object is exit 3, never 0', () => {
  const r = grade(record(), { ref: null });
  assert.equal(r.status, 3, r.stdout + r.stderr);
});

test('an unknown cell in --only is an invocation error, exit 4', () => {
  const r = spawnSync(PY, [CHECK, '--only', 'no-such-cell'], { encoding: 'utf8' });
  assert.equal(r.status, 4, r.stdout + r.stderr);
});
