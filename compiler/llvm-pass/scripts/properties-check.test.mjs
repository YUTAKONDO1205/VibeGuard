// check-properties.py, exercised without a compiler.
//
// run-properties.sh needs clang-18 and the plugin, so it does not run here.
// check-properties.py needs neither: it reads records, object files and refusal
// transcripts, and it is where the grading lives. Every case below hands it a
// lab built by hand and asserts the exit code. Most of them are mutations -- a
// record that is wrong in exactly one way -- and the assertion is that the
// checker notices. A checker that returned 0 for whatever it was given would
// pass the first test in this file and fail every other one.
//
// This suite does not skip when python is missing. It fails, because a green
// tick over a suite that ran nothing is the reading this directory refuses.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const HERE = dirname(fileURLToPath(import.meta.url));
const CHECK = join(HERE, 'check-properties.py');

function python() {
  for (const cmd of ['python3', 'python']) {
    const r = spawnSync(cmd, ['-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim() === '3') return cmd;
  }
  return null;
}
const PY = python();

/** interfaces.md section 5, in a third language. */
function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}

function digestOf(record) {
  const stripped = {};
  for (const [k, v] of Object.entries(record)) {
    if (k !== 'context' && k !== 'evidenceDigest') stripped[k] = v;
  }
  return createHash('sha256').update(canonical(stripped), 'utf8').digest('hex');
}

function unit(over = {}) {
  return {
    unitPresent: true, effect: 0, effectCallSites: 1, zeroStores: 0, forbiddenCallSites: 0,
    liveConditionalBranches: 0, allocaCount: 0, allocaSizesBytes: [], allocasEscapingToOpaqueCall: 0,
    effectTargets: [], useCallSites: 1, dominatedUses: 0, undominatedUses: 1, unboundUses: 0,
    unreachableUses: 0, ...over,
  };
}

/** The extractors that never run the memory-object discriminator. */
const NO_DISCRIMINATOR = ['ir.dominating-call', 'ir.required-callee'];

/** A record shaped like the plugin's for validate-after-use-O2: ABSENT, with
 *  the VG-PROP-004 finding, both controls holding. `mutate` edits it before
 *  the digest is taken unless `stale` asks for the digest to be left behind. */
function record({ mutate = () => {}, stale = false, extractor = 'ir.dominating-call',
                  state = 'ABSENT', reason = 'validator-not-on-path: x', findings = ['VG-PROP-004'],
                  subjectPost = {} } = {}) {
  const rec = {
    schemaVersion: 'ir-checkpoints-v0', component: 'IrCheckpoints', extractor,
    propertyId: 'survive.input-validation', source: 'validate/target.c', module: 'target.c',
    subjectUnit: 's', controlUnit: 'validate_control',
    oracle: { dominance: 'instruction', useArgument: 0, validatorArgument: 0 },
    subject: { preOptIr: unit(), postOptIr: unit(subjectPost) },
    control: {
      held: true, minEffectObserved: 1, positiveHeld: true, negativeHeld: true,
      preOptIr: unit({ effect: 1, dominatedUses: 1, undominatedUses: 0 }),
      postOptIr: unit({ effect: 1, dominatedUses: 1, undominatedUses: 0 }),
    },
    negativeControl: { unit: 'validate_negative_control', held: true, maxEffectObserved: 0,
                       preOptIr: unit(), postOptIr: unit() },
    oracleDivergence: { totalAfterPassObservations: 1102 },
    firstZeroTransition: { pass: null, unit: null, from: null },
    passHistory: [],
    verdict: { state, reason, completesTheCheck: true,
               memoryObjectDiscriminatorEnabled: !NO_DISCRIMINATOR.includes(extractor) },
    findings: findings.map((id) => ({ id })),
  };
  mutate(rec);
  if (!stale) rec.evidenceDigest = digestOf(rec);
  else rec.evidenceDigest = digestOf({ ...rec, subjectUnit: 'something else' });
  rec.context = { generatedAt: 1700000000, timeSource: 'SOURCE_DATE_EPOCH' };
  return rec;
}

/** A lab with the given records and an identical object pair for each. */
function lab(cells, { objects = {}, refusals = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'irck-prop-'));
  for (const d of ['records', 'objects', 'refusals']) mkdirSync(join(dir, d), { recursive: true });
  for (const [id, rec] of Object.entries(cells)) {
    if (rec !== null) writeFileSync(join(dir, 'records', `${id}.json`), JSON.stringify(rec));
    writeFileSync(join(dir, 'objects', `${id}.o`), 'same bytes');
    writeFileSync(join(dir, 'objects', `${id}.ref.o`), 'same bytes');
  }
  for (const [name, bytes] of Object.entries(objects)) writeFileSync(join(dir, 'objects', name), bytes);
  for (const [id, text] of Object.entries(refusals)) writeFileSync(join(dir, 'refusals', `${id}.txt`), text);
  return dir;
}

function grade(dir, only) {
  const r = spawnSync(PY, [CHECK, '--lab', dir, '--only', only], { encoding: 'utf8' });
  rmSync(dir, { recursive: true, force: true });
  return r;
}

const CELL = 'validate-after-use-O2';

test('python 3 is on PATH -- this suite fails rather than skips without it', () => {
  assert.ok(PY, 'no python 3 found as python3 or python');
});

test('a well-formed ABSENT record with both controls holding grades clean', () => {
  const r = grade(lab({ [CELL]: record() }), CELL);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /1 of \d+ cells graded \(--only\)/);
});

test('the wrong state is a disagreement', () => {
  const r = grade(lab({ [CELL]: record({ state: 'PRESENT', findings: [] }) }), CELL);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /state PRESENT, expected ABSENT/);
});

test('ABSENT without its finding is not a clean build', () => {
  const r = grade(lab({ [CELL]: record({ findings: [] }) }), CELL);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /findings \[\], expected \['VG-PROP-004'\]/);
});

test('a record that no longer hashes to its own digest is refused', () => {
  const r = grade(lab({ [CELL]: record({ stale: true }) }), CELL);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /evidenceDigest .* but recomputed/);
});

test('an absolute path anywhere in a record is refused', () => {
  const r = grade(lab({ [CELL]: record({ mutate: (x) => { x.source = '/home/someone/target.c'; } }) }), CELL);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /absolute path at \/source/);
});

test('a non-integer number in a record is refused', () => {
  const r = grade(lab({ [CELL]: record({ mutate: (x) => { x.oracleDivergence.totalAfterPassObservations = 1.5; } }) }), CELL);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /non-integer/);
});

test('an object that differs from its plugin-free twin is a disagreement', () => {
  const r = grade(lab({ [CELL]: record() }, { objects: { [`${CELL}.o`]: 'other bytes' } }), CELL);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /differs from the one compiled without it/);
});

test('a missing record is exit 3, never 0', () => {
  const r = grade(lab({ [CELL]: null }), CELL);
  assert.equal(r.status, 3, r.stdout + r.stderr);
});

test('a negative control that did not hold fails even when control.held says true', () => {
  const r = grade(lab({ [CELL]: record({ mutate: (x) => { x.negativeControl.held = false; } }) }), CELL);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /negativeControl\.held is False/);
});

test('a negative control whose use is unbound does not count as undominated', () => {
  const r = grade(lab({ [CELL]: record({ mutate: (x) => { x.negativeControl.postOptIr.unboundUses = 1; } }) }), CELL);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /negative control at post: unbound 1/);
});

test('a record with no after-pass observation is refused, whatever its verdict', () => {
  const r = grade(lab({ [CELL]: record({ mutate: (x) => { x.oracleDivergence.totalAfterPassObservations = 0; } }) }), CELL);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /after-pass callback never fired/);
});

test('a record written by another extractor is refused', () => {
  const r = grade(lab({ [CELL]: record({ extractor: 'ir.required-callee' }) }), CELL);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /extractor 'ir\.required-callee', expected 'ir\.dominating-call'/);
});

test('a record that says the discriminator ran for an extractor that never runs it is refused', () => {
  const r = grade(lab({ [CELL]: record({ mutate: (x) => { x.verdict.memoryObjectDiscriminatorEnabled = true; } }) }), CELL);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /memoryObjectDiscriminatorEnabled is True, expected False/);
});

test('a dominance query by block outside its positive-control cell is refused', () => {
  const r = grade(lab({ [CELL]: record({ mutate: (x) => { x.oracle.dominance = 'basic-block (x)'; } }) }), CELL);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /oracle\.dominance/);
});

test('an unknown cell in --only is an invocation error, exit 4', () => {
  const r = grade(lab({}), 'no-such-cell');
  assert.equal(r.status, 4, r.stdout + r.stderr);
});

const REFUSED = 'pc-dom-no-negative-control-O2';
const GOOD_REFUSAL = 'rc=3\nIrCheckpoints: refusing to install: OBS_NEGATIVE_CONTROL_FN is not set\n';

test('a refusal with exit 3, the setting named and no record grades clean', () => {
  const r = grade(lab({}, { refusals: { [REFUSED]: GOOD_REFUSAL } }), REFUSED);
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('a refused configuration that exited 0 is a disagreement', () => {
  const r = grade(lab({}, { refusals: { [REFUSED]: GOOD_REFUSAL.replace('rc=3', 'rc=0') } }), REFUSED);
  assert.equal(r.status, 2, r.stdout + r.stderr);
});

test('a refused configuration that still wrote a record is a disagreement', () => {
  const dir = lab({}, { refusals: { [REFUSED]: GOOD_REFUSAL } });
  writeFileSync(join(dir, 'records', `${REFUSED}.json`), '{}');
  const r = grade(dir, REFUSED);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /a record was written/);
});

test('a refusal whose transcript is missing is exit 3', () => {
  const r = grade(lab({}), REFUSED);
  assert.equal(r.status, 3, r.stdout + r.stderr);
});

// The cross-cell claim the dominance extractor exists for: a call-site count and
// the dominance query read the same function differently.
function sunkPair(sites) {
  const dom = record({
    state: 'LOST', reason: 'validator-moved-off-path: x', findings: ['VG-PROP-001'],
    subjectPost: { effectCallSites: sites },
  });
  const count = record({
    extractor: 'ir.required-callee', state: 'PRESENT', reason: 'still counted', findings: [],
    mutate: (x) => { delete x.negativeControl; },
  });
  return lab({ 'validate-sunk-O2': dom, 'validate-sunk-as-count-O2': count }, {
    objects: {
      'validate-sunk-O2.ref2.o': 'same bytes',
      'validate-sunk-O2.bisect.o': 'perturbed bytes',
    },
  });
}

test('presence and dominance disagreeing about one function grades clean', () => {
  const r = grade(sunkPair(1), 'validate-sunk-O2,validate-sunk-as-count-O2');
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('a sunk cell whose validator was deleted instead of moved is a disagreement', () => {
  const r = grade(sunkPair(0), 'validate-sunk-O2,validate-sunk-as-count-O2');
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /measures deletion rather than a validator moved off the path/);
});

// One function, two extractors: the audit call is deleted and `*status = 0`
// stays. The store is what a counter of any zero store would take for the
// effect, so the pair is evidence only while the record says it is there.
function statusPair({ state = 'LOST', outOfScope = 1, inScope = 0 } = {}) {
  const gone = { effectCallSites: 0 };
  const required = record({
    extractor: 'ir.required-callee', state: 'LOST', reason: 'required call removed: x',
    findings: ['VG-PROP-001'], subjectPost: gone,
  });
  const wipe = record({
    extractor: 'ir.wipe-effect', state, reason: state === 'LOST' ? 'effect removed: x' : 'still counted',
    findings: state === 'LOST' ? ['VG-PROP-001'] : [],
    subjectPost: { ...gone, zeroStores: inScope, zeroStoresOutOfScope: outOfScope },
  });
  return lab({ 'audit-status-O2': required, 'audit-status-as-wipe-O2': wipe });
}
const STATUS_PAIR = 'audit-status-O2,audit-status-as-wipe-O2';

test('a deleted call beside an unrelated zero store is LOST to both extractors', () => {
  const r = grade(statusPair(), STATUS_PAIR);
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('an unrelated zero store read as the effect is a disagreement', () => {
  const r = grade(statusPair({ state: 'PRESENT', outOfScope: 0, inScope: 1 }), STATUS_PAIR);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /state PRESENT, expected LOST/);
  assert.match(r.stderr, /unrelated zero store being left out of the count/);
});

test('LOST with no zero store left in the unit does not show one being left out', () => {
  const r = grade(statusPair({ outOfScope: 0 }), STATUS_PAIR);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /out of it; expected 0, 0 and at least 1/);
});

test('a perturbation that does not change the object leaves the byte comparison unproven', () => {
  const dir = sunkPair(1);
  writeFileSync(join(dir, 'objects', 'validate-sunk-O2.bisect.o'), 'same bytes');
  const r = grade(dir, 'validate-sunk-O2,validate-sunk-as-count-O2');
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /opt-bisect-limit=40 did not change the object/);
});
