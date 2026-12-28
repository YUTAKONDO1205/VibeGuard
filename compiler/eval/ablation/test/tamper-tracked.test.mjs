// Component F on the tracked verifier, over a bundle made from a small file.
// The rows are what the verifier in this tree says, and they have to be the ones
// ../../repro/expected/ablation.json and README.md section 8 give. What is
// asserted about the matrix itself is that an untouched bundle has to be clean
// before any row counts, and that a missed alteration is reported as missed.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { COMPONENTS } from '../lib/configs.mjs';
import { MUTATIONS, runTamperMatrix } from '../lib/tamper.mjs';
import { TRACKED_MUTATIONS, runTrackedTamperMatrix } from '../lib/tamper-tracked.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VERIFIER = path.join(HERE, '..', '..', '..', 'evidence', 'verify.mjs');
const RECORDED = path.join(HERE, '..', '..', 'repro', 'expected', 'ablation.json');
// The symlink row needs a right that an ordinary Windows account does not have.
const skip = process.platform === 'win32' ? 'symlinks' : false;

const run = (cmd, args) => {
  const r = spawnSync(cmd === 'node' ? process.execPath : cmd, args, { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
};
const matrix = (over = {}) => {
  const workDir = mkdtempSync(path.join(tmpdir(), 'tamper-'));
  try {
    const executable = path.join(workDir, 'exe');
    writeFileSync(executable, Buffer.from(Array.from({ length: 512 }, (_, i) => i % 251)));
    const reading = (verdict, effect) => ({ verdict, effect: { count: effect }, control: { count: 1 } });
    return runTrackedTamperMatrix({
      run,
      verifier: VERIFIER,
      workDir,
      subject: {
        executable,
        prop: { propertyId: 'erasure.wipe', targetFn: 'handle_request' },
        cell: { compiler: 'clang-18', flags: ['-O2'] },
        readings: { 'ir-pre': reading('PRESENT', 1), 'ir-post': reading('ABSENT', 0) },
        pass: 'DSEPass',
        toolchainDigest: 'a'.repeat(64),
      },
      ...over,
    });
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
};

test('the untouched bundle is clean and every alteration has a row', { skip }, () => {
  const m = matrix();
  assert.equal(m.status, 'RAN', m.reason);
  assert.deepEqual(m.rows.map((r) => r.id), TRACKED_MUTATIONS.map((t) => t.id));
  const row = Object.fromEntries(m.rows.map((r) => [r.id, r]));
  assert.equal(row.none.verdict, 'VERIFIED_CLEAN');
  assert.equal(row.none.detected, false);
  // Nothing recomputed: the digest rule catches these without a key.
  for (const id of ['artifact-byte-flipped', 'evidence-field-edited', 'file-removed', 'symlink-escape']) {
    assert.equal(row[id].detected, true, `${id}: ${row[id].verdict} ${row[id].reason ?? ''}`);
  }
  // No signature in this format, so these are not rows it could have passed.
  assert.equal(row['signature-removed'].status, 'UNSUPPORTED');
  assert.equal(row['signature-from-another-bundle'].status, 'UNSUPPORTED');
});

test('an alteration the verifier calls clean is counted as missed', { skip }, () => {
  const m = matrix();
  const missed = m.rows.filter((r) => r.status === 'RAN' && r.id !== 'none' && r.verdict === 'VERIFIED_CLEAN').map((r) => r.id);
  assert.deepEqual(m.missed, missed);
  assert.equal(m.detected + m.missed.length, m.ofMutations);
  assert.equal(m.ofMutations + m.unsupported, TRACKED_MUTATIONS.length - 1);
  // A digest anybody can recompute stops nobody who recomputes it. If this ever
  // changes, the bundle format gained a key and README.md section 8 is out of date.
  assert.ok(missed.includes('evidence-field-edited-resealed'), `missed: ${missed}`);
});

test('a verifier that does not call the untouched bundle clean voids the matrix', { skip }, () => {
  const dirty = (cmd, args) => ({ status: 2, stderr: '', stdout: JSON.stringify([{ verdict: 'FINDINGS_PRESENT', findings: [], bundle: args[2] }]) });
  const m = matrix({ run: dirty });
  assert.equal(m.status, 'VOID');
  assert.equal(m.detected, null);
  assert.equal(m.ofMutations, null);
});

test('a verifier that prints nothing is incomplete in every row and detects nothing', { skip }, () => {
  const m = matrix({ run: () => ({ status: 1, stdout: '', stderr: 'no such module' }) });
  assert.equal(m.status, 'VOID');
  assert.ok(m.rows.filter((r) => r.status !== 'UNSUPPORTED').every((r) => r.status === 'VERIFICATION_INCOMPLETE' && !r.detected));
});

test('the recorded rows are what the verifier in this tree says today', { skip }, () => {
  const rows = JSON.parse(readFileSync(RECORDED, 'utf8')).parts['component F, tracked verifier'].rows;
  const now = Object.fromEntries(matrix().rows.map((r) => [r.id, {
    status: r.status, exitCode: r.exitCode, verdict: r.verdict, findingCodes: r.findingCodes, detected: r.detected,
  }]));
  assert.deepEqual(JSON.parse(JSON.stringify(now)), rows,
    'compiler/evidence/verify.mjs changed what it answers: record the ablation again and correct README.md section 8');
});

/** The real verifier, except that it crashes on the bundles `on` matches. */
const crashing = (on) => (cmd, args) => (args.some((a) => on.test(a)) ? { status: 1, stdout: '', stderr: 'TypeError: crashed' } : run(cmd, args));

test('an alteration the verifier crashes on stays in the total and is named', { skip }, () => {
  const whole = matrix();
  const m = matrix({ run: crashing(/[\\/](?:file-added|manifest-duplicate-key|[a-z-]+-resealed)[\\/]/) });
  assert.equal(m.status, 'RAN');
  assert.deepEqual(m.undecided, ['artifact-byte-flipped-resealed', 'evidence-field-edited-resealed', 'file-added', 'manifest-duplicate-key']);
  assert.equal(m.ofMutations, whole.ofMutations, 'the matrix did not get smaller');
  assert.equal(m.detected + m.missed.length + m.undecided.length, m.ofMutations);
  assert.deepEqual(whole.undecided, []);
});

test('the older matrix counts an alteration without an answer in the same way', { skip }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tamper-signed-'));
  try {
    const at = (...p) => path.join(dir, ...p);
    for (const b of ['bundle', 'donor']) {
      mkdirSync(at(b));
      for (const f of ['evidence.json', 'manifest.json']) writeFileSync(at(b, f), '{\n  "bundleId": "b"\n}\n');
    }
    writeFileSync(at('key.pub'), 'key');
    const verify = (_, args) => (args[1].includes('duplicate') ? { status: 1, stdout: '', stderr: 'crashed' }
      : { status: 0, stderr: '', stdout: JSON.stringify({ verdict: args[1].includes(`${path.sep}none${path.sep}`) ? 'VERIFIED_CLEAN' : 'DIGEST_MISMATCH' }) });
    const m = runTamperMatrix({ run: verify, verifier: VERIFIER, bundle: at('bundle'), donor: at('donor'), pubkey: at('key.pub'), workDir: at('work') });
    assert.equal(m.status, 'RAN', m.reason);
    // The stand-in bundles have no artefact and no signature, so those
    // alterations cannot be applied to them, and one more makes it crash.
    assert.ok(m.undecided.includes('manifest-duplicate-key') && m.undecided.includes('artifact-byte-flipped'), `${m.undecided}`);
    assert.equal(m.ofMutations, MUTATIONS.length - 1);
    assert.equal(m.detected + m.undecided.length, m.ofMutations);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the component table does not say which verifier ran', () => {
  // It is copied into every output, and a run can be given another verifier.
  const { implementedBy } = COMPONENTS.evidenceVerifier;
  assert.doesNotMatch(implementedBy, /\.mjs/);
  assert.match(implementedBy, /binaries\.evidenceVerifier/);
});

test('no cell to make a bundle from is not observed', () => {
  assert.equal(matrix({ subject: null }).status, 'NOT_OBSERVED');
});
