// The part of the configuration envelope that has to be right when nobody is
// looking: how a cell is labelled when the observation did not happen.
//
// run-envelope.sh needs clang, a pass plugin and a linker, so it does not run
// here. build-envelope.py and check-envelope.py need neither -- they read cell
// manifests and records -- and they are where the discipline actually lives.
// The observer has three ways to produce nothing while the compiler exits 0:
// an unloadable plugin, a missing OBS_* that leaves it unregistered, and a
// pipeline whose extension points it never reaches. In all three the build
// looks fine, so a labelling bug here turns an unexamined build into a clean
// one and no other test in this repository would notice.
//
// Every case below is written as a mutation: the input is a cell that did not
// work, and the assertion is that the label says so. A version of these scripts
// that returned a verdict anyway would pass no test in this file.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const HERE = dirname(fileURLToPath(import.meta.url));
const BUILD = join(HERE, 'build-envelope.py');
const CHECK = join(HERE, 'check-envelope.py');

/** The first python that runs. Named rather than assumed, so a machine without
 *  one reports that instead of reporting a pass. */
function python() {
  for (const cmd of ['python3', 'python']) {
    const r = spawnSync(cmd, ['-c', 'print(1)'], { encoding: 'utf8' });
    if (r.status === 0) return cmd;
  }
  return null;
}
const PY = python();

/** interfaces.md section 5, spelled a third time -- the C++ writes it, the two
 *  python checkers recompute it, and this recomputes it again in another
 *  language. A record whose digest only ever agrees with the code that wrote it
 *  has not been checked by anything. */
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

function makeRecord(overrides = {}) {
  const unit = {
    allocaCount: 1, allocaSizesBytes: [32], allocasEscapingToOpaqueCall: 1,
    effect: 1, effectCallSites: 1, effectTargets: [], forbiddenCallSites: 0,
    liveConditionalBranches: 0, unitPresent: true, zeroStores: 0,
  };
  const rec = {
    schemaVersion: 'ir-checkpoints-v0',
    component: 'IrCheckpoints',
    propertyId: 'erasure.wipe',
    extractor: 'ir.wipe-effect',
    source: 'erasure/target.c',
    module: 'target.c',
    subjectUnit: 'handle_request',
    controlUnit: 'wipe_kept',
    subject: { preOptIr: { ...unit }, postOptIr: { ...unit, effect: 0, effectCallSites: 0 } },
    control: { held: true, minEffectObserved: 1, preOptIr: { ...unit }, postOptIr: { ...unit } },
    firstZeroTransition: { from: 1, pass: 'DSEPass', unit: 'handle_request' },
    oracleDivergence: { totalAfterPassObservations: 288 },
    verdict: { state: 'LOST', reason: 'effect removed', completesTheCheck: true },
    findings: [{ id: 'VG-PROP-001' }],
    ...overrides,
  };
  rec.evidenceDigest = digestOf(rec);
  return rec;
}

/** One lab on disk, one cell manifest per entry, then build-envelope.py over it. */
function buildEnvelope(cells) {
  const lab = mkdtempSync(join(tmpdir(), 'irck-env-'));
  const out = join(lab, 'out');
  mkdirSync(join(lab, 'cells'), { recursive: true });
  mkdirSync(join(lab, 'records'), { recursive: true });
  mkdirSync(join(lab, 'machine'), { recursive: true });

  for (const c of cells) {
    const kv = {
      cellId: c.cellId, subject: c.subject ?? 'erasure',
      propertyId: 'erasure.wipe', extractor: 'ir.wipe-effect',
      subjectUnit: 'handle_request', controlUnit: 'wipe_kept',
      opt: c.opt ?? '-O2', ndebug: c.ndebug ?? '0', lto: c.lto ?? 'none',
      target: c.target ?? 'host', freestanding: c.freestanding ?? '0',
      stage: c.stage ?? 'compile', cc: 'clang-18', rc: String(c.rc),
      source: c.source ?? 'target.c',
      pluginSha256: c.pluginSha256 ?? 'deadbeef',
      expectedBroken: c.expectedBroken ?? '0',
      expectedBrokenReason: c.expectedBrokenReason ?? '',
      record: c.record ? `records/${c.cellId}.json` : '',
      machine: c.machine === undefined ? '' : `machine/${c.cellId}.json`,
      extraArgsB64: '', stderrB64: Buffer.from(c.stderr ?? '').toString('base64'),
    };
    writeFileSync(join(lab, 'cells', `${c.cellId}.kv`),
      Object.entries(kv).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
    if (c.record) {
      writeFileSync(join(lab, 'records', `${c.cellId}.json`), JSON.stringify(c.record));
    }
    if (c.machine !== undefined) {
      writeFileSync(join(lab, 'machine', `${c.cellId}.json`), typeof c.machine === 'string' ? c.machine : JSON.stringify(c.machine));
    }
  }

  const r = spawnSync(PY, [BUILD], {
    encoding: 'utf8',
    env: { ...process.env, IRCK_ENV_LAB: lab, IRCK_ENVELOPE_OUT: out },
  });
  const envelope = r.status === 0
    ? JSON.parse(readFileSync(join(out, 'envelope.json'), 'utf8'))
    : null;
  return { status: r.status, stderr: r.stderr, envelope, lab, out, cleanup: () => rmSync(lab, { recursive: true, force: true }) };
}

function cellOf(envelope, id) {
  return envelope.cells.find((c) => c.cellId === id);
}

test('a cell that observed nothing is never labelled with a verdict', { skip: PY ? false : 'no python on PATH' }, () => {
  const b = buildEnvelope([
    // The toolchain refused: rc 1, nothing written.
    { cellId: 'refused', rc: 1, stderr: "error: unable to load plugin 'x'" },
    // The toolchain agreed and the observer never registered: rc 3, nothing
    // written, compiler exit status 0. This is the silent mode.
    { cellId: 'silent', rc: 3, stderr: 'no record was written' },
    // Everything worked.
    { cellId: 'observed', rc: 0, record: makeRecord() },
  ]);
  try {
    assert.equal(b.status, 0, b.stderr);
    // The apparatus verdict and the property state are separate columns, and the
    // pair is asserted together on purpose. `state` stays inside the six words
    // interfaces.md section 3 fixes -- NOT_OBSERVED, its own word for "no
    // observation was made here" -- and WHY there was none is in `measurement`.
    // Asserting only one of the two would let a future edit put the apparatus
    // label back into the state column while this test still passed.
    assert.equal(cellOf(b.envelope, 'refused').state, 'NOT_OBSERVED');
    assert.equal(cellOf(b.envelope, 'refused').measurement, 'UNSUPPORTED');
    assert.equal(cellOf(b.envelope, 'silent').state, 'NOT_OBSERVED');
    assert.equal(cellOf(b.envelope, 'silent').measurement, 'BROKEN_MEASUREMENT');
    assert.equal(cellOf(b.envelope, 'observed').state, 'LOST');
    assert.equal(cellOf(b.envelope, 'observed').measurement, 'OK');
    for (const id of ['refused', 'silent']) {
      const c = cellOf(b.envelope, id);
      assert.equal(c.handshake.ok, false);
      assert.equal(c.completesTheCheck, false,
        `${id} must not read as a completed check`);
      assert.equal(c.controlHeld, null);
      assert.deepEqual(c.findings, []);
    }
  } finally { b.cleanup(); }
});

test('a wipe cell carries the machine-code reading, or says why there is none', { skip: PY ? false : 'no python on PATH' }, () => {
  const answer = (over = {}) => ({
    controlHeld: true, function: 'handle_request', reason: 'line 22: deleted', state: 'LOST', ...over,
  });
  const b = buildEnvelope([
    { cellId: 'read', rc: 0, record: makeRecord(), machine: answer() },
    { cellId: 'unheld', rc: 0, record: makeRecord(), machine: answer({ controlHeld: null, state: 'NOT_OBSERVED' }) },
    { cellId: 'silent', rc: 0, record: makeRecord() },
    { cellId: 'empty', rc: 0, record: makeRecord(), machine: '' },
    { cellId: 'other-unit', rc: 0, record: makeRecord(), machine: answer({ function: 'wipe_kept', state: 'PRESENT' }) },
    { cellId: 'other-word', rc: 0, record: makeRecord(), machine: answer({ state: 'KEPT' }) },
    // A reading of the bitcode compile is not a reading of what the link makes.
    { cellId: 'lto', rc: 0, lto: 'full-prelink', record: makeRecord(), machine: answer({ state: 'PRESENT' }) },
    { cellId: 'refused', rc: 1, machine: answer({ state: 'PRESENT' }) },
  ]);
  try {
    assert.equal(b.status, 0, b.stderr);
    const m = (id) => cellOf(b.envelope, id).machine;
    assert.deepEqual(m('read'), {
      controlHeld: true, method: 'assembly-with-and-without-the-statement', reason: 'line 22: deleted', state: 'LOST',
    });
    for (const [id, reason] of [
      ['unheld', /deleted/], ['silent', /no answer/], ['empty', /could not be read/], ['other-unit', /not about this unit/],
      ['other-word', /not about this unit/], ['lto', /generated by the linker/],
    ]) {
      assert.equal(m(id).state, 'NOT_OBSERVED', id);
      assert.equal(m(id).controlHeld, null, id);
      assert.match(m(id).reason, reason, id);
    }
    assert.equal(cellOf(b.envelope, 'read').state, 'LOST', 'the IR state keeps its own column');
    assert.equal('machine' in cellOf(b.envelope, 'refused'), false, 'nothing was compiled, so there is nothing to read');
  } finally { b.cleanup(); }
});

test('a record that no longer hashes to its own digest loses its verdict', { skip: PY ? false : 'no python on PATH' }, () => {
  const tampered = makeRecord();
  tampered.subjectUnit = 'somebody_else';   // digest now stale
  const b = buildEnvelope([{ cellId: 'tampered', rc: 0, record: tampered }]);
  try {
    const c = cellOf(b.envelope, 'tampered');
    assert.equal(c.handshake.digestVerified, false);
    assert.equal(c.handshake.ok, false);
    assert.equal(c.state, 'NOT_OBSERVED',
      'a record whose contents and digest disagree must not be graded');
    assert.equal(c.measurement, 'BROKEN_MEASUREMENT');
  } finally { b.cleanup(); }
});

test('a record from a pipeline the observer never stepped is not a handshake', { skip: PY ? false : 'no python on PATH' }, () => {
  // The file exists, the component and schema are right, and no pass was ever
  // observed. Existence of a record is not evidence that anything ran.
  const b = buildEnvelope([
    { cellId: 'zero-observations', rc: 0,
      record: makeRecord({ oracleDivergence: { totalAfterPassObservations: 0 } }) },
  ]);
  try {
    const c = cellOf(b.envelope, 'zero-observations');
    assert.equal(c.handshake.afterPassObservations, 0);
    assert.equal(c.handshake.ok, false);
    assert.equal(c.state, 'NOT_OBSERVED');
    assert.equal(c.measurement, 'BROKEN_MEASUREMENT');
  } finally { b.cleanup(); }
});

test('a link-stage cell may not report a pre-link module identifier', { skip: PY ? false : 'no python on PATH' }, () => {
  // The failure this prevents: the bitcode compile loads the plugin, writes the
  // record, and the link finds nothing to overwrite -- so a pre-link reading is
  // filed under a backend label and the LTO axis reports an attribution it
  // never made.
  const b = buildEnvelope([
    { cellId: 'backend-honest', rc: 0, stage: 'link', lto: 'full-backend',
      record: makeRecord({ module: 'ld-temp.o' }) },
    { cellId: 'backend-smuggled', rc: 0, stage: 'link', lto: 'full-backend',
      record: makeRecord({ module: 'target.c' }) },
  ]);
  try {
    assert.equal(cellOf(b.envelope, 'backend-honest').handshake.ok, true);
    const bad = cellOf(b.envelope, 'backend-smuggled');
    assert.equal(bad.handshake.ok, false);
    assert.equal(bad.handshake.stageMismatch, 'target.c');
    assert.equal(bad.state, 'NOT_OBSERVED');
    assert.equal(bad.measurement, 'BROKEN_MEASUREMENT');
  } finally { b.cleanup(); }
});

test('a ThinLTO backend record must name the subject\'s bitcode object', { skip: PY ? false : 'no python on PATH' }, () => {
  // 2026-12-11: the -O0 ThinLTO backend is read now, from pass-instrumentation
  // callbacks, and only the module that defines the subject may write. The
  // subject's object is linked first, so a module gate that stopped working
  // leaves the LAST backend's record behind -- main.o's. That record is well
  // formed and its digest verifies; the module identifier is what refuses it.
  const b = buildEnvelope([
    { cellId: 'thin-honest', rc: 0, stage: 'link', lto: 'thin-backend', opt: '-O0',
      record: makeRecord({ module: 'target.o' }) },
    { cellId: 'thin-gate-broken', rc: 0, stage: 'link', lto: 'thin-backend', opt: '-O0',
      record: makeRecord({ module: 'main.o' }) },
    { cellId: 'thin-merged', rc: 0, stage: 'link', lto: 'thin-backend', opt: '-O0',
      record: makeRecord({ module: 'ld-temp.o' }) },
    { cellId: 'thin-prelink-smuggled', rc: 0, stage: 'link', lto: 'thin-backend', opt: '-O0',
      record: makeRecord({ module: 'target.c' }) },
  ]);
  try {
    assert.equal(b.status, 0, b.stderr);
    const honest = cellOf(b.envelope, 'thin-honest');
    assert.equal(honest.handshake.ok, true);
    assert.equal(honest.measurement, 'OK');
    for (const [id, mid] of [['thin-gate-broken', 'main.o'], ['thin-merged', 'ld-temp.o'],
      ['thin-prelink-smuggled', 'target.c']]) {
      const c = cellOf(b.envelope, id);
      assert.equal(c.handshake.digestVerified, true, `${id}: the record itself is sound`);
      assert.equal(c.handshake.ok, false, `${id} must not be graded`);
      assert.equal(c.handshake.stageMismatch, mid);
      assert.equal(c.state, 'NOT_OBSERVED');
      assert.equal(c.measurement, 'BROKEN_MEASUREMENT');
    }
  } finally { b.cleanup(); }
});

test('a record left by a toolchain that exited non-zero is not graded', { skip: PY ? false : 'no python on PATH' }, () => {
  // The -O0 ThinLTO backend's record is rewritten after every pass, so a link
  // that dies part way leaves a well-formed record of an earlier pass. The rc
  // decides the label, as it does for a cell that wrote nothing.
  const b = buildEnvelope([
    { cellId: 'died-refused', rc: 1, stage: 'link', lto: 'thin-backend', opt: '-O0',
      record: makeRecord({ module: 'target.o' }) },
    { cellId: 'died-broken', rc: 3, stage: 'link', lto: 'thin-backend', opt: '-O0',
      record: makeRecord({ module: 'target.o' }) },
  ]);
  try {
    assert.equal(b.status, 0, b.stderr);
    const refused = cellOf(b.envelope, 'died-refused');
    assert.equal(refused.handshake.digestVerified, true);
    assert.equal(refused.handshake.ok, false);
    assert.equal(refused.state, 'NOT_OBSERVED');
    assert.equal(refused.measurement, 'UNSUPPORTED');
    assert.equal(refused.controlHeld, null);
    const broken = cellOf(b.envelope, 'died-broken');
    assert.equal(broken.handshake.ok, false);
    assert.equal(broken.measurement, 'BROKEN_MEASUREMENT');
  } finally { b.cleanup(); }
});

test('an envelope with no cell manifests is exit 3, not an empty pass', { skip: PY ? false : 'no python on PATH' }, () => {
  const lab = mkdtempSync(join(tmpdir(), 'irck-env-empty-'));
  try {
    const r = spawnSync(PY, [BUILD], {
      encoding: 'utf8',
      env: { ...process.env, IRCK_ENV_LAB: lab, IRCK_ENVELOPE_OUT: join(lab, 'out') },
    });
    assert.equal(r.status, 3, 'nothing to assemble must not assemble to nothing');
  } finally { rmSync(lab, { recursive: true, force: true }); }
});

// --- check-envelope.py: the checks that must fire ---------------------------
//
// Asserted on the message rather than the exit code. A partial envelope
// disagrees for many reasons at once, so "exit 2" alone would pass even if the
// check under test never ran.

function runCheck(envelope) {
  const dir = mkdtempSync(join(tmpdir(), 'irck-chk-'));
  const path = join(dir, 'envelope.json');
  writeFileSync(path, JSON.stringify(envelope));
  const r = spawnSync(PY, [CHECK], {
    encoding: 'utf8',
    env: { ...process.env, IRCK_ENVELOPE_JSON: path },
  });
  rmSync(dir, { recursive: true, force: true });
  return r;
}

function gradedCell(over = {}) {
  return {
    cellId: over.cellId ?? 'c', control: over.control ?? '-',
    subject: over.subject ?? 'erasure', propertyId: 'erasure.wipe',
    extractor: 'ir.wipe-effect', subjectUnit: 'handle_request', controlUnit: 'wipe_kept',
    config: { opt: '-O2', ndebug: false, lto: 'none', target: 'host',
              freestanding: false, extraArgs: [], cc: 'clang-18', ...(over.config ?? {}) },
    rc: over.rc ?? 0, pluginSha256: 'deadbeef',
    handshake: { recordWritten: true, component: 'IrCheckpoints',
                 schemaVersion: 'ir-checkpoints-v0', moduleId: 'target.c',
                 afterPassObservations: 288, digestVerified: true, stage: 'compile',
                 pluginSha256: 'deadbeef', ok: true, ...(over.handshake ?? {}) },
    expectedBroken: over.expectedBroken ?? false,
    expectedBrokenReason: over.expectedBrokenReason ?? '',
    state: over.state ?? 'LOST', reason: over.reason ?? 'effect removed',
    controlHeld: over.controlHeld ?? true, completesTheCheck: true,
    firstZeroPass: over.firstZeroPass ?? 'DSEPass',
    findings: over.findings ?? ['VG-PROP-001'],
    subjectEffect: { preOpt: 1, postOpt: 0, unitPresentPostOpt: true },
    ...(over.machine === null ? {} : {
      machine: { controlHeld: true, method: 'm', reason: 'r', state: 'LOST', ...over.machine },
    }),
  };
}

function envelopeOf(cells) {
  return {
    schemaVersion: 'security-configuration-envelope-v0', component: 'IrCheckpoints',
    axes: {}, pluginSha256Observed: ['deadbeef'], pluginSha256Configured: ['deadbeef'],
    counts: { cells: cells.length, graded: cells.length, unsupported: 0,
              brokenMeasurement: 0, handshakeOk: cells.length },
    cells,
  };
}

test('the canary fires when erasure -O2 stops being LOST', { skip: PY ? false : 'no python on PATH' }, () => {
  const good = runCheck(envelopeOf([gradedCell()]));
  assert.ok(!/This cell is the canary/.test(good.stderr),
    'the canary must not fire on a cell that is LOST');
  const bad = runCheck(envelopeOf([
    gradedCell({ state: 'PRESENT', firstZeroPass: null, findings: [] }),
  ]));
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /This cell is the canary/);
});

test('the machine-code column is graded, and each of its rules fires', { skip: PY ? false : 'no python on PATH' }, () => {
  const at = (opt, state, machine) => gradedCell({ cellId: `erasure${opt}`, config: { opt }, state, machine });
  const grade = (...cells) => runCheck(envelopeOf(cells)).stderr;
  const rules = /machine reading|machine code/;
  assert.doesNotMatch(grade(
    at('-O0', 'PRESENT', { state: 'PRESENT' }), at('-O1', 'PRESENT', {}), at('-O2', 'LOST', {}), at('-O3', 'LOST', {}),
  ), rules);
  // The one this column exists for: the IR keeps the wipe and the backend does not.
  assert.match(grade(at('-O1', 'PRESENT', { state: 'PRESENT' })), /erasure -O1: the machine code reads PRESENT, expected LOST/);
  assert.match(grade(at('-O0', 'PRESENT', {})), /erasure -O0: the machine code reads LOST, expected PRESENT/);
  assert.match(grade(at('-O2', 'LOST', null)), /a wipe cell with no machine reading/);
  assert.match(grade(at('-O2', 'LOST', { state: 'PRESENT' })), /LOST in the IR and PRESENT in the machine code/);
  assert.match(grade(at('-O2', 'LOST', { controlHeld: false })), /whose control did not hold/);
  assert.match(grade(at('-O2', 'LOST', { controlHeld: null, state: 'NOT_OBSERVED' })), /an ordinary host compile was not read/);
  const unread = (config, reason) => gradedCell({
    cellId: 'x', config, state: 'PRESENT', machine: { controlHeld: null, reason, state: 'NOT_OBSERVED' },
  });
  assert.doesNotMatch(grade(unread({ lto: 'full-prelink' }, 'made by the linker')), rules);
  assert.match(grade(unread({ lto: 'full-prelink' }, '')), /no reason is given/);
});

test('a declaration that a cell is broken is refused when the cell works', { skip: PY ? false : 'no python on PATH' }, () => {
  const r = runCheck(envelopeOf([
    gradedCell({ expectedBroken: true, expectedBrokenReason: 'no-sysroot-for-triple' }),
  ]));
  assert.equal(r.status, 2);
  assert.match(r.stderr, /declared broken .* and it was not/);
});

test('a graded cell with no handshake is refused', { skip: PY ? false : 'no python on PATH' }, () => {
  const r = runCheck(envelopeOf([gradedCell({ handshake: { ok: false } })]));
  assert.equal(r.status, 2);
  assert.match(r.stderr, /graded with no handshake/);
});

test('an absolute path anywhere in the envelope is refused', { skip: PY ? false : 'no python on PATH' }, () => {
  const r = runCheck(envelopeOf([gradedCell({ reason: '/home/someone/lab/erasure/target.c' })]));
  assert.equal(r.status, 2);
  assert.match(r.stderr, /absolute path at/);
});

test('a cross-target cell with no native twin is refused', { skip: PY ? false : 'no python on PATH' }, () => {
  const twinned = runCheck(envelopeOf([
    gradedCell({ cellId: 'host' }),
    gradedCell({ cellId: 'arm', config: { target: 'arm-none-eabi' } }),
  ]));
  assert.ok(!/would cross a second axis/.test(twinned.stderr),
    'a cross-target cell with an exact native twin is comparable');
  const lonely = runCheck(envelopeOf([
    gradedCell({ cellId: 'host', config: { freestanding: false } }),
    gradedCell({ cellId: 'arm', config: { target: 'arm-none-eabi', freestanding: true } }),
  ]));
  assert.equal(lonely.status, 2);
  assert.match(lonely.stderr, /would cross a second axis/);
});

// --- the ThinLTO backend at -O0 (2026-12-11) --------------------------------

/** A thin-backend -O0 cell and the thin-prelink -O0 cell of the same subject. */
function thinPair(subject, backend, prelink) {
  const be = gradedCell({
    cellId: `${subject}+opt=O0+ndebug=0+lto=thin-backend+target=host+free=0`, subject,
    config: { opt: '-O0', lto: 'thin-backend' },
    handshake: { moduleId: 'target.o', stage: 'link' },
    state: backend.state, firstZeroPass: null, findings: [],
  });
  be.subjectEffect = { preOpt: backend.pre, postOpt: backend.post, unitPresentPostOpt: true };
  const pl = gradedCell({
    cellId: `${subject}+opt=O0+ndebug=0+lto=thin-prelink+target=host+free=0`, subject,
    config: { opt: '-O0', lto: 'thin-prelink' },
    state: prelink.state, firstZeroPass: null, findings: [],
  });
  pl.subjectEffect = { preOpt: prelink.pre, postOpt: prelink.post, unitPresentPostOpt: true };
  return [be, pl];
}

const FIRST_CHECKPOINT = /-O0 thin-backend: the backend's first checkpoint read/;
const MOVED = /-O0 thin-backend: the effect count moved .* inside a backend pipeline/;
const STATES_SPLIT = /-O0: thin-backend reads \S+ and thin-prelink reads/;

test('the -O0 backend reading must agree with the -O0 prelink of the same bitcode', { skip: PY ? false : 'no python on PATH' }, () => {
  const agree = runCheck(envelopeOf(thinPair('erasure',
    { pre: 1, post: 1, state: 'PRESENT' }, { pre: 1, post: 1, state: 'PRESENT' })));
  for (const rx of [FIRST_CHECKPOINT, MOVED, STATES_SPLIT]) {
    assert.doesNotMatch(agree.stderr, rx, 'an agreeing pair must not fire the rule');
  }

  // A reading of some other module, or of the right one at the wrong moment:
  // the backend's first checkpoint does not see what the prelink wrote.
  const elsewhere = runCheck(envelopeOf(thinPair('erasure',
    { pre: 0, post: 0, state: 'ABSENT' }, { pre: 1, post: 1, state: 'PRESENT' })));
  assert.equal(elsewhere.status, 2);
  assert.match(elsewhere.stderr, FIRST_CHECKPOINT);
  assert.match(elsewhere.stderr, STATES_SPLIT);

  // A count that moves inside a backend whose passes cannot edit a body.
  const moved = runCheck(envelopeOf(thinPair('authz-folded',
    { pre: 1, post: 0, state: 'LOST' }, { pre: 1, post: 1, state: 'PRESENT' })));
  assert.equal(moved.status, 2);
  assert.match(moved.stderr, MOVED);
  assert.doesNotMatch(moved.stderr, FIRST_CHECKPOINT);
});

test('a -O0 thin-backend cell that observed nothing is a disagreement, not a declared gap', { skip: PY ? false : 'no python on PATH' }, () => {
  // What removing the observer's instrumentation fallback produces: the link
  // succeeds and no record is written. Until 2026-12-11 that was the declared
  // outcome; the declaration is gone, so it is refused.
  const id = 'erasure+opt=O0+ndebug=0+lto=thin-backend+target=host+free=0';
  const c = gradedCell({ cellId: id, config: { opt: '-O0', lto: 'thin-backend' },
    handshake: { ok: false, recordWritten: false, moduleId: null, stage: 'link' },
    state: 'NOT_OBSERVED', firstZeroPass: null, findings: [],
    reason: `observe-config.sh: ${id}: the link succeeded and no record was written` });
  c.measurement = 'BROKEN_MEASUREMENT';
  c.controlHeld = null;          // gradedCell's `?? true` would keep a null out
  c.completesTheCheck = false;
  c.subjectEffect = null;
  const r = runCheck(envelopeOf([c]));
  assert.equal(r.status, 2);
  assert.match(r.stderr, new RegExp(`${id.replace(/[+]/g, '\\+')}: BROKEN_MEASUREMENT -- `));
});
