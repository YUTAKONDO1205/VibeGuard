// Tests for beyond/: the build monitor, the release layers, the compile-layer
// converter, the unifier and the CLI.
//
//   node --test beyond/test/*.test.mjs
//
// Pure: nothing here builds anything. The three driver records were written by
// the real driver for a two-object build on 2026-12-11 (clang-18 18.1.3) and
// are kept unedited in the driver's own test directory (RECORDS below; its
// README says why there). The observer logs in data/observer/ were written by
// the PropertyObserver plugin in the comparison lane the same day. Neither is
// hand-written. The digests below are those of the bytes that build produced,
// read with sha256sum from the build tree; the binaries themselves are not kept.
//
// Licence: MIT (see LICENSE at the repository root).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { kindOf, snapshot, diffSnapshots } from '../lib/snapshot.mjs';
import { readRecords, incompleteIn } from '../lib/records.mjs';
import { explain, monitorBuild } from '../lib/build-monitor.mjs';
import { observePackage, verifyDeployment } from '../lib/release.mjs';
import { compileLayer } from '../lib/compile-layer.mjs';
import { unify, EXIT_FOR } from '../lib/unify.mjs';
import { validate } from '../../compiler/driver/lib/jsonschema.mjs';
import { evidenceDigest } from '../../compiler/evidence/canon.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..', '..');
const RECORDS = join(REPO, 'compiler/driver/test/recorded/two-object-build');
const OBS = join(HERE, 'data', 'observer');
const CLI = join(HERE, '..', 'cli', 'beyond.mjs');
const SCHEMA = JSON.parse(readFileSync(join(HERE, '..', 'schema', 'unified.schema.json'), 'utf8'));

// What sha256sum said about the three files the recorded build wrote.
const REAL = {
  'target.o': '6fbd98d3832fbd04c8e7da5c43b305405a8c814dd96d6234acd3791c7983e30a',
  'main.o': '5e6d599c3896a8f1c3eb185f26aa79aef6d9179b4ce60b939dbb0785b401b0f9',
  app: '86418d9adb0f984b6249a9f3b31ab2922e613a9ce01797e7b16cec34d42d03e3',
};
const KIND = { 'target.o': 'elf-relocatable', 'main.o': 'elf-relocatable', app: 'elf-shared' };
const ROOT = join(tmpdir(), 'beyond-not-a-real-tree'); // record paths resolve under it; nothing is read there

const scratch = () => mkdtempSync(join(tmpdir(), 'beyond-test-'));
const elf = (eType, extra = '') => Buffer.concat([
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, eType, 0]),
  Buffer.from(extra),
]);
const artifact = (path, sha256, kind = KIND[path] ?? 'elf-relocatable') => ({ path, kind, sha256, bytes: 1 });
const diffOf = (created, modified = []) => ({ created, modified, deleted: [] });
const afterOf = (files) => new Map(files.map((f) => [f.path, f]));

// ---------------------------------------------------------------------------
// snapshot

test('an artifact is recognised by its bytes, not by its name', () => {
  assert.equal(kindOf(elf(1)), 'elf-relocatable');
  assert.equal(kindOf(elf(2)), 'elf-executable');
  assert.equal(kindOf(elf(3)), 'elf-shared');
  const be = elf(0);
  be[5] = 2; be[16] = 0; be[17] = 2; // big-endian e_type 2
  assert.equal(kindOf(be), 'elf-executable');
  assert.equal(kindOf(Buffer.from('!<arch>\nfoo')), 'archive');
  assert.equal(kindOf(Buffer.from('#!/bin/sh\necho hi\n')), 'other');
  assert.equal(kindOf(Buffer.from([0x7f, 0x45])), 'other', 'too short to be an ELF header');
});

test('a snapshot diff names created, modified and deleted files, and nothing unchanged', () => {
  const d = scratch();
  try {
    writeFileSync(join(d, 'keep'), 'same');
    writeFileSync(join(d, 'edit'), 'one');
    writeFileSync(join(d, 'gone'), 'bye');
    const before = snapshot(d);
    writeFileSync(join(d, 'edit'), 'two');
    rmSync(join(d, 'gone'));
    mkdirSync(join(d, 'sub'));
    writeFileSync(join(d, 'sub', 'app'), elf(3));
    const after = snapshot(d);
    const diff = diffSnapshots(before, after);
    assert.deepEqual(diff.created.map((f) => f.path), ['sub/app']);
    assert.equal(diff.created[0].kind, 'elf-shared');
    assert.deepEqual(diff.modified.map((f) => f.path), ['edit']);
    assert.deepEqual(diff.deleted.map((f) => f.path), ['gone']);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// records

test('the recorded driver records verify, and say what each invocation wrote', () => {
  const r = readRecords(RECORDS, ROOT, ROOT);
  assert.equal(r.accepted.length, 3);
  assert.equal(r.rejected.length, 0);
  for (const [path, sha] of Object.entries(REAL)) {
    const claims = r.byPath.get(path);
    assert.equal(claims?.length, 1, path);
    assert.equal(claims[0].sha256, sha, path);
    assert.equal(claims[0].exitCode, 0, path);
  }
  assert.equal(r.byPath.get('app')[0].action, 'link');
});

test('a link record carries the check the driver itself marks incomplete', () => {
  const link = readdirSync(RECORDS).filter((n) => n.endsWith('.json'))
    .map((n) => JSON.parse(readFileSync(join(RECORDS, n), 'utf8')))
    .find((x) => x.invocation.action === 'link');
  assert.deepEqual(incompleteIn(link.checks), ['/checks/pluginIntegrity/complete']);
  const r = readRecords(RECORDS, ROOT, ROOT);
  assert.deepEqual(r.byPath.get('app')[0].incompleteChecks, ['/checks/pluginIntegrity/complete']);
});

test('a record changed after sealing explains nothing', () => {
  const d = scratch();
  try {
    for (const n of readdirSync(RECORDS).filter((x) => x.endsWith('.json'))) copyFileSync(join(RECORDS, n), join(d, n));
    const name = readdirSync(d).find((n) => JSON.parse(readFileSync(join(d, n), 'utf8')).invocation.action === 'link');
    const rec = JSON.parse(readFileSync(join(d, name), 'utf8'));
    rec.build.artifacts[0].sha256 = 'f'.repeat(64); // cover a rewritten binary
    writeFileSync(join(d, name), JSON.stringify(rec));
    const r = readRecords(d, ROOT, ROOT);
    assert.equal(r.accepted.length, 2);
    assert.equal(r.rejected.length, 1);
    assert.match(r.rejected[0].reason, /does not match the re-derived/);
    assert.equal(r.byPath.has('app'), false);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('a record of another shape is refused by name, not read', () => {
  const d = scratch();
  try {
    writeFileSync(join(d, 'a.json'), JSON.stringify({ component: 'link-wrapper' }));
    writeFileSync(join(d, 'b.json'), JSON.stringify({ component: 'driver', recordVersion: 'compiler-evidence-v9' }));
    writeFileSync(join(d, 'c.json'), '{not json');
    const r = readRecords(d, ROOT, ROOT);
    assert.equal(r.accepted.length, 0);
    assert.deepEqual(r.rejected.map((x) => x.record), ['a.json', 'b.json', 'c.json']);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('a detached signature beside a record is not a record that failed', () => {
  // Signing the record directory used to add one BEYOND-BLD-004 per record.
  const d = scratch();
  try {
    for (const n of readdirSync(RECORDS).filter((x) => x.endsWith('.json'))) {
      copyFileSync(join(RECORDS, n), join(d, n));
      writeFileSync(join(d, n.replace(/\.json$/, '.sig.json')), JSON.stringify({ sigVersion: 'detached-sig-v0' }));
    }
    const r = readRecords(d, ROOT, ROOT);
    assert.equal(r.accepted.length, 3);
    assert.deepEqual(r.rejected, []);
    // A signature by its content and with its record there. Anything else is reported:
    // another file under that name, a signature whose record was taken away.
    writeFileSync(join(d, 'sig.json'), '{}');
    writeFileSync(join(d, 'other.sig.json'), '{"component":"driver"}');
    rmSync(join(d, readdirSync(RECORDS).filter((x) => x.endsWith('.json')).sort()[0]));
    const after = readRecords(d, ROOT, ROOT);
    assert.equal(after.accepted.length, 2);
    assert.deepEqual(after.rejected.map((x) => x.record).sort(), ['driver-a06199bc3789f959.sig.json', 'other.sig.json', 'sig.json']);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('an artifact in a directory whose name starts with two dots is inside the tree', () => {
  const d = scratch();
  try {
    const n = readdirSync(RECORDS).filter((x) => x.endsWith('.json')).sort()[0];
    const at = (path) => {
      const rec = JSON.parse(readFileSync(join(RECORDS, n), 'utf8'));
      rec.build.artifacts[0].path = path;
      delete rec.evidenceDigest;
      writeFileSync(join(d, 'r.json'), JSON.stringify({ ...rec, evidenceDigest: evidenceDigest(rec) }));
      return [...readRecords(d, ROOT, ROOT).byPath.keys()];
    };
    assert.deepEqual(at('..build/main.o'), ['..build/main.o']);
    assert.deepEqual(at('../build/main.o'), []);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('a record that is not UTF-8 explains nothing', () => {
  // Read as text, every byte that is none becomes U+FFFD, so a record sealed over
  // that character was accepted from files with other bytes in it.
  const d = scratch();
  try {
    const n = readdirSync(RECORDS).filter((x) => x.endsWith('.json')).sort()[0];
    const rec = JSON.parse(readFileSync(join(RECORDS, n), 'utf8'));
    delete rec.evidenceDigest;
    rec.invocation.argv.push('-DX=\ufffd');
    const bytes = Buffer.from(JSON.stringify({ ...rec, evidenceDigest: evidenceDigest(rec) }));
    const i = bytes.indexOf('\ufffd');
    writeFileSync(join(d, 'as-sealed.json'), bytes);
    writeFileSync(join(d, 'other-bytes.json'), Buffer.concat([bytes.subarray(0, i), Buffer.from([0xff]), bytes.subarray(i + 3)]));
    const r = readRecords(d, ROOT, ROOT);
    assert.deepEqual(r.accepted.map((x) => x.record), ['as-sealed.json']);
    assert.deepEqual(r.rejected.map((x) => x.record), ['other-bytes.json']);
    assert.match(r.rejected[0].reason, /not UTF-8/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('a record whose text gives one name twice explains nothing', () => {
  // The digest covers the last one. The first is what a person reads.
  const d = scratch();
  try {
    const n = readdirSync(RECORDS).filter((x) => x.endsWith('.json')).sort()[0];
    writeFileSync(join(d, n), readFileSync(join(RECORDS, n), 'utf8').replace('{', '{ "exitCode": 2,'));
    const r = readRecords(d, ROOT, ROOT);
    assert.equal(r.accepted.length, 0);
    assert.match(r.rejected[0].reason, /"exitCode" twice in one object/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// build monitor

const records = () => readRecords(RECORDS, ROOT, ROOT);
const realFiles = () => Object.entries(REAL).map(([p, s]) => artifact(p, s));

test('a build whose every artifact a clean record wrote is VERIFIED_CLEAN', () => {
  const files = realFiles();
  const b = monitorBuild(diffOf(files), afterOf(files), records(), { exitCode: 0 });
  assert.equal(b.verdict.state, 'VERIFIED_CLEAN');
  assert.deepEqual(b.artifacts.map((a) => a.explanationState), ['EXPLAINED', 'EXPLAINED', 'EXPLAINED']);
  assert.equal(b.findings.length, 0);
});

test('a binary rewritten after the observed link is CHANGED_AFTER_BUILD and an evidence mismatch', () => {
  const files = realFiles().map((f) => (f.path === 'app' ? { ...f, sha256: 'a'.repeat(64) } : f));
  const b = monitorBuild(diffOf(files), afterOf(files), records(), { exitCode: 0 });
  assert.equal(b.verdict.state, 'EVIDENCE_MISMATCH');
  const app = b.artifacts.find((a) => a.path === 'app');
  assert.equal(app.explanationState, 'CHANGED_AFTER_BUILD');
  assert.equal(app.propertyState, 'LOST');
  assert.deepEqual(app.recordedSha256, [REAL.app]);
  assert.deepEqual(b.findings.map((f) => f.id), ['BEYOND-BLD-002']);
});

test('an object no observed compiler wrote is UNEXPLAINED, even when it sits next to explained ones', () => {
  const files = [...realFiles(), artifact('vendor/prebuilt.o', 'b'.repeat(64))];
  const b = monitorBuild(diffOf(files), afterOf(files), records(), { exitCode: 0 });
  assert.equal(b.verdict.state, 'FINDINGS_PRESENT');
  const pre = b.artifacts.find((a) => a.path === 'vendor/prebuilt.o');
  assert.equal(pre.explanationState, 'UNEXPLAINED');
  assert.equal(pre.propertyState, 'ABSENT');
  assert.deepEqual(b.findings.map((f) => f.id), ['BEYOND-BLD-001']);
});

test('an artifact explained only by a non-zero record is EXPLAINED_INCOMPLETE, never EXPLAINED', () => {
  const claims = [{ sha256: REAL.app, exitCode: 3, record: 'r.json' }];
  assert.equal(explain(artifact('app', REAL.app), claims).state, 'EXPLAINED_INCOMPLETE');
  assert.equal(explain(artifact('app', REAL.app), [...claims, { sha256: REAL.app, exitCode: 0, record: 's.json' }]).state, 'EXPLAINED');
  assert.equal(explain(artifact('app', REAL.app), []).state, 'UNEXPLAINED');
});

test('a build that looked at nothing, or failed, is never clean', () => {
  const none = monitorBuild(diffOf([]), new Map(), records(), { exitCode: 0 });
  assert.equal(none.verdict.state, 'VERIFICATION_INCOMPLETE');
  assert.match(none.verdict.unobserved.join(' '), /no artifact/);
  const files = realFiles();
  const failed = monitorBuild(diffOf(files), afterOf(files), records(), { exitCode: 2 });
  assert.equal(failed.verdict.state, 'VERIFICATION_INCOMPLETE');
  assert.ok(failed.findings.some((f) => f.id === 'BEYOND-BLD-005'));
});

test('files that are not artifacts are counted and never judged', () => {
  const files = [...realFiles(), { path: 'main.d', kind: 'other', sha256: 'c'.repeat(64), bytes: 1 }];
  const b = monitorBuild(diffOf(files), afterOf(files), records(), { exitCode: 0 });
  assert.equal(b.verdict.state, 'VERIFIED_CLEAN');
  assert.equal(b.counts.otherFilesTouched, 1);
  assert.equal(b.artifacts.some((a) => a.path === 'main.d'), false);
});

// ---------------------------------------------------------------------------
// package and deployment

const cleanBuild = () => {
  const files = realFiles();
  return monitorBuild(diffOf(files), afterOf(files), records(), { exitCode: 0 });
};

test('a packaged artifact is matched by its bytes; a same-named stale one is not waved through', () => {
  const good = observePackage(afterOf([artifact('bin/app', REAL.app)]), cleanBuild(), { name: 'rel.tar' });
  assert.equal(good.verdict.state, 'VERIFIED_CLEAN');
  assert.equal(good.members[0].matches[0].path, 'app');
  const stale = observePackage(afterOf([artifact('bin/app', 'd'.repeat(64))]), cleanBuild(), { name: 'rel.tar' });
  assert.equal(stale.verdict.state, 'FINDINGS_PRESENT');
  assert.equal(stale.findings[0].id, 'BEYOND-PKG-001');
  assert.match(stale.findings[0].detail, /same name, different bytes/);
});

test('a deployment that is not what was verified is an evidence mismatch; an unreadable one is not observed', () => {
  const ok = verifyDeployment([{ path: 'app', sha256: REAL.app, kind: 'elf-shared' }], cleanBuild());
  assert.equal(ok.verdict.state, 'VERIFIED_CLEAN');
  const stale = verifyDeployment([{ path: 'app', sha256: 'e'.repeat(64), kind: 'elf-shared' }], cleanBuild());
  assert.equal(stale.verdict.state, 'EVIDENCE_MISMATCH');
  assert.equal(stale.findings[0].severity, 'critical');
  const gone = verifyDeployment([{ path: 'app', sha256: null, kind: null, error: 'ENOENT' }], cleanBuild());
  assert.equal(gone.verdict.state, 'VERIFICATION_INCOMPLETE');
  assert.equal(gone.deployed[0].propertyState, 'NOT_OBSERVED');
});

test('the release layers trust only what the build layer explained', () => {
  const files = realFiles().map((f) => (f.path === 'app' ? { ...f, sha256: 'a'.repeat(64) } : f));
  const tampered = monitorBuild(diffOf(files), afterOf(files), records(), { exitCode: 0 });
  // The rewritten app is in the build tree, so its bytes are "from the build" --
  // and still not explained, so a deployment of them is a mismatch.
  const d = verifyDeployment([{ path: 'app', sha256: 'a'.repeat(64), kind: 'elf-shared' }], tampered);
  assert.equal(d.verdict.state, 'EVIDENCE_MISMATCH');
});

// ---------------------------------------------------------------------------
// compile layer (VibeGuard Compiler's observation, read)

const PROP = { id: 'ir.wipe-effect', targetFn: 'handle_request', controlFn: 'wipe_kept', sourceFile: 'target.c' };

test('a recorded -O2 loss is read as LOST with the pass the observer named', () => {
  const c = compileLayer(readFileSync(join(OBS, 'erasure-O2-lost.tsv'), 'utf8'), PROP);
  assert.equal(c.observation.propertyState, 'LOST');
  assert.deepEqual(c.observation.delta, { from: 'PRESENT', to: 'LOST', pass: 'DSEPass', seq: 172 });
  assert.equal(c.observation.confidence, 'measured-with-control');
  assert.equal(c.verdict.state, 'FINDINGS_PRESENT');
  assert.deepEqual(c.findings.map((f) => f.id), ['BEYOND-CMP-001']);
});

test('a recorded -O0 reading is PRESENT and clean', () => {
  const c = compileLayer(readFileSync(join(OBS, 'erasure-O0-present.tsv'), 'utf8'), PROP);
  assert.equal(c.observation.propertyState, 'PRESENT');
  assert.equal(c.verdict.state, 'VERIFIED_CLEAN');
  assert.equal(c.findings.length, 0);
});

test('a subject name that resolved to nothing is NOT_OBSERVED, never LOST, and raises no finding', () => {
  const c = compileLayer(readFileSync(join(OBS, 'red-subject-unresolved.tsv'), 'utf8'), { ...PROP, targetFn: 'handle_requestX' });
  assert.equal(c.observation.propertyState, 'NOT_OBSERVED');
  assert.equal(c.observation.confidence, 'not-measured');
  assert.equal(c.verdict.state, 'VERIFICATION_INCOMPLETE');
  assert.equal(c.findings.length, 0);
});

test('a reading whose control did not survive disowns itself', () => {
  const text = readFileSync(join(OBS, 'erasure-O2-lost.tsv'), 'utf8')
    .replace(/(SUMMARY\twipe_kept\twipe_kept\tcontrol\t0\t-\t-\t-\t-\t-1\t)PRESENT/, '$1LOST');
  assert.notEqual(text, readFileSync(join(OBS, 'erasure-O2-lost.tsv'), 'utf8'), 'the edit must apply');
  const c = compileLayer(text, PROP);
  assert.equal(c.observation.propertyState, 'NOT_OBSERVED');
  assert.equal(c.findings.length, 0);
});

test('a missing effect is a finding for every kind that needs the effect present, and only those', () => {
  const lostLog = readFileSync(join(OBS, 'erasure-O2-lost.tsv'), 'utf8');
  for (const kind of ['Must-Survive', 'must-be-configured', 'Must-Be-Configured']) {
    const c = compileLayer(lostLog, { ...PROP, kind });
    assert.equal(c.verdict.state, 'FINDINGS_PRESENT', kind);
    assert.deepEqual(c.findings.map((f) => f.id), ['BEYOND-CMP-001'], kind);
  }
  const other = compileLayer(lostLog, { ...PROP, kind: 'must-not-appear' });
  assert.equal(other.observation.propertyState, 'LOST', 'the reading is carried');
  assert.equal(other.findings.length, 0, 'and not judged');
  assert.equal(other.verdict.state, 'VERIFICATION_INCOMPLETE');
});

test('a log saved with CRLF line ends reads the same; only its digest differs', () => {
  for (const [file, target, state] of [
    ['erasure-O2-lost.tsv', 'handle_request', 'LOST'],
    ['erasure-O0-present.tsv', 'handle_request', 'PRESENT'],
  ]) {
    const lf = readFileSync(join(OBS, file), 'utf8').replace(/\r\n/g, '\n');
    const a = compileLayer(lf, { ...PROP, targetFn: target });
    const b = compileLayer(lf.replace(/\n/g, '\r\n'), { ...PROP, targetFn: target });
    assert.equal(b.observation.propertyState, state, file);
    assert.deepEqual({ ...b.observation, evidenceDigest: null }, { ...a.observation, evidenceDigest: null }, file);
    assert.notEqual(b.observation.evidenceDigest, a.observation.evidenceDigest, 'the digest names the bytes as given');
  }
});

test('an empty log observed nothing', () => {
  const c = compileLayer('', PROP);
  assert.equal(c.observation.propertyState, 'NOT_OBSERVED');
  assert.equal(c.verdict.state, 'VERIFICATION_INCOMPLETE');
});

// ---------------------------------------------------------------------------
// unify

const FIELDS = ['layer', 'propertyId', 'propertyState', 'delta', 'sourceAnchor', 'artifactLocation',
  'causeStage', 'toolIdentity', 'evidenceDigest', 'coverage', 'confidence', 'explanationState'];

test('every unified record carries every section-18 field, and the document validates', () => {
  const c = compileLayer(readFileSync(join(OBS, 'erasure-O2-lost.tsv'), 'utf8'), PROP);
  const b = cleanBuild();
  const p = observePackage(afterOf([artifact('app', REAL.app)]), b, { name: 'rel.tar' });
  const d = verifyDeployment([{ path: 'app', sha256: REAL.app, kind: 'elf-shared' }], b, p);
  const u = unify({ compile: [c], build: b, package: p, deploy: d });
  for (const o of u.observations) assert.deepEqual(Object.keys(o), FIELDS);
  assert.deepEqual(validate(SCHEMA, u), []);
  assert.equal(u.verdict.state, 'FINDINGS_PRESENT', 'the compile layer lost the property; the rest is clean');
  assert.equal(u.verdict.exitCode, 2);
  assert.equal(u.verdict.layers['compile:ir.wipe-effect'], 'FINDINGS_PRESENT');
});

test('the verdict is the worst layer, in the stated order', () => {
  const v = (state) => ({ layer: 'build', verdict: { state, unobserved: [] }, artifacts: [], findings: [] });
  assert.equal(unify({ build: v('VERIFIED_CLEAN') }).verdict.state, 'VERIFIED_CLEAN');
  const d = (state) => ({ layer: 'deploy', verdict: { state, unobserved: [] }, deployed: [], findings: [] });
  assert.equal(unify({ build: v('FINDINGS_PRESENT'), deploy: d('EVIDENCE_MISMATCH') }).verdict.state, 'EVIDENCE_MISMATCH');
  assert.equal(unify({ build: v('VERIFICATION_INCOMPLETE'), deploy: d('VERIFIED_CLEAN') }).verdict.state, 'VERIFICATION_INCOMPLETE');
  assert.deepEqual(EXIT_FOR, { VERIFIED_CLEAN: 0, FINDINGS_PRESENT: 2, VERIFICATION_INCOMPLETE: 3, EVIDENCE_MISMATCH: 4 });
});

test('a document with no layer looked at nothing and is not clean', () => {
  const u = unify({});
  assert.equal(u.verdict.state, 'VERIFICATION_INCOMPLETE');
  assert.deepEqual(validate(SCHEMA, u), []);
});

test('the schema is not vacuous: a record missing a field, or a new state word, is refused', () => {
  const u = unify({ build: cleanBuild() });
  const missing = structuredClone(u);
  delete missing.observations[0].confidence;
  assert.ok(validate(SCHEMA, missing).length > 0);
  const word = structuredClone(u);
  word.observations[0].propertyState = 'MOSTLY_PRESENT';
  assert.ok(validate(SCHEMA, word).length > 0);
  const abs = structuredClone(u);
  abs.observations[0].artifactLocation = '/home/someone/app';
  assert.ok(validate(SCHEMA, abs).length > 0);
});

// ---------------------------------------------------------------------------
// the CLI, end to end, with no compiler: the "build" writes one ELF-headed file,
// and a driver-shaped record sealed with compiler/evidence/canon.mjs says it did.

function sealedRecord(sha256) {
  const rec = {
    component: 'driver',
    recordVersion: 'compiler-evidence-v0',
    exitCode: 0,
    exitReason: 'clean',
    invocation: { action: 'link', sources: [], linkInputs: [] },
    build: { artifacts: [{ bytes: 18, path: 'app', sha256 }] },
    checks: {},
  };
  rec.evidenceDigest = evidenceDigest(rec);
  return rec;
}

function run(args, cwd) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

test('the CLI observes, packages, deploys and unifies, and its exit codes follow its documents', () => {
  const d = scratch();
  try {
    const tree = join(d, 'tree');
    const ev = join(d, 'evidence');
    mkdirSync(tree);
    mkdirSync(ev);
    const bytes = elf(3);
    const sha = (b) => spawnSync(process.execPath, ['-e', `process.stdout.write(require('crypto').createHash('sha256').update(Buffer.from('${b.toString('hex')}','hex')).digest('hex'))`], { encoding: 'utf8' }).stdout;
    writeFileSync(join(ev, 'driver-x.json'), JSON.stringify(sealedRecord(sha(bytes))));
    const write = `require('fs').writeFileSync('app', Buffer.from('${bytes.toString('hex')}','hex'))`;

    const ob = run(['observe', '--root', tree, '--records', ev, '--out', join(d, 'build.json'), '--', process.execPath, '-e', write], d);
    assert.equal(ob.status, 0, ob.stderr);
    const build = JSON.parse(readFileSync(join(d, 'build.json'), 'utf8'));
    assert.equal(build.verdict.state, 'VERIFIED_CLEAN');

    mkdirSync(join(d, 'pkg'));
    copyFileSync(join(tree, 'app'), join(d, 'pkg', 'app'));
    assert.equal(run(['package', '--build', join(d, 'build.json'), '--package', join(d, 'pkg'), '--out', join(d, 'package.json')], d).status, 0);
    assert.equal(run(['deploy-verify', '--build', join(d, 'build.json'), '--package', join(d, 'package.json'), '--deployed', join(tree, 'app'), '--out', join(d, 'deploy.json')], d).status, 0);
    const un = run(['unify', '--build', join(d, 'build.json'), '--package', join(d, 'package.json'), '--deploy', join(d, 'deploy.json'),
      '--observer-log', join(OBS, 'erasure-O0-present.tsv'), '--property', 'ir.wipe-effect', '--target-fn', 'handle_request', '--control-fn', 'wipe_kept',
      '--out', join(d, 'unified.json')], d);
    assert.equal(un.status, 0, un.stderr);
    const u = JSON.parse(readFileSync(join(d, 'unified.json'), 'utf8'));
    assert.deepEqual(validate(SCHEMA, u), []);
    assert.equal(u.observations.length, 4);

    // The same build with a post-build step that appends one byte.
    rmSync(join(tree, 'app'));
    const tamper = `${write};require('fs').appendFileSync('app','X')`;
    const ob2 = run(['observe', '--root', tree, '--records', ev, '--out', join(d, 'build2.json'), '--', process.execPath, '-e', tamper], d);
    assert.equal(ob2.status, 4);
    assert.equal(JSON.parse(readFileSync(join(d, 'build2.json'), 'utf8')).artifacts[0].explanationState, 'CHANGED_AFTER_BUILD');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('a record directory whose name starts with two dots is still left out of the snapshot', () => {
  const d = scratch();
  try {
    mkdirSync(join(d, '..records'));
    const write = "require('fs').writeFileSync('..records/driver-0.log', 'x')";
    const r = run(['observe', '--root', d, '--records', join(d, '..records'), '--', process.execPath, '-e', write], d);
    assert.equal(JSON.parse(r.stdout).counts.otherFilesTouched, 0);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('the CLI acts when it is started through a linked directory', () => {
  // It compared the typed path with its own as text, so through a link it did
  // nothing and exited 0.
  const d = scratch();
  try {
    const link = join(d, 'cli');
    symlinkSync(dirname(CLI), link, process.platform === 'win32' ? 'junction' : 'dir');
    const r = spawnSync(process.execPath, [join(link, 'beyond.mjs'), 'nonsense'], { cwd: d, encoding: 'utf8' });
    assert.equal(r.status, 1, r.stderr);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('the CLI refuses a bad invocation with exit 1 rather than guessing', () => {
  assert.equal(run(['observe', '--root', '.'], HERE).status, 1);
  assert.equal(run(['nonsense'], HERE).status, 1);
  assert.equal(run(['observe', '--root', HERE, '--records', HERE, '--cc', join(HERE, 'no-such-driver'), '--', process.execPath, '-e', '0'], HERE).status, 1,
    'a --cc that does not exist is refused before the build runs');
  assert.equal(run(['unify', '--observer-log', join(OBS, 'erasure-O0-present.tsv')], HERE).status, 1, '--property is required with a log');
});
