// The driver-record verifier: what it calls clean, and what it must not.
//
// The records here are real ones the driver wrote
// (compiler/driver/test/recorded/two-object-build). Their object files were not
// kept, so a case that needs artefact bytes puts its own bytes in the record and
// seals it again. The build, sign and verify chain with a real compiler is in
// ../../provenance/test/verify-signature.test.mjs.

import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { evidenceDigest } from '../canon.mjs';
import { DRIVER_RECORD_VERSIONS, unsupportedDriverRecord, verifyDriverRecord } from '../driver-record.mjs';
import { rederiveDigest, verifyRecord } from '../verify.mjs';
import { cleanup, countingOf, linkDir, makeScratch, REPO_ROOT, run, tryLinkFile, VERIFY } from './helpers.mjs';

const RECORDED = join(REPO_ROOT, 'compiler', 'driver', 'test', 'recorded', 'two-object-build');
const COMPILE = 'driver-a06199bc3789f959.json';
const VECTORS = JSON.parse(readFileSync(new URL('data/driver-record-vectors.json', import.meta.url), 'utf8'));
const recorded = (name) => JSON.parse(readFileSync(join(RECORDED, name), 'utf8'));
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const ids = (r) => r.findings.map((f) => f.id);
const BYTES = Buffer.from('stand-in for main.o\n');

/** Seal `record` again after an edit, and give the name the driver would file it under. */
function seal(record) {
  delete record.evidenceDigest;
  record.evidenceDigest = evidenceDigest(record);
  return `driver-${record.evidenceDigest.slice(0, 16)}.json`;
}

/**
 * A root with one artefact in it and a sealed record that names it. `edit`
 * changes the record before it is sealed, so everything it does is something the
 * digest agrees with.
 */
function stage(t, edit = () => {}) {
  const root = makeScratch('driver-record');
  t.after(() => cleanup(root));
  const record = recorded(COMPILE);
  record.build.artifacts = [{ bytes: BYTES.length, path: 'main.o', sha256: sha256(BYTES) }];
  writeFileSync(join(root, 'main.o'), BYTES);
  edit(record, root);
  const fileName = seal(record);
  const file = join(root, fileName);
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  return { root, record, fileName, file, verify: () => verifyDriverRecord(record, { root, fileName }) };
}

// ── clean, and the ways to fall short of it ─────────────────────────────────

test('clean: sealed, filed under its digest, the bytes match, and the driver exited 0', (t) => {
  const s = stage(t);
  const r = s.verify();
  assert.equal(r.verdict, 'VERIFIED_CLEAN', JSON.stringify(r, null, 1));
  assert.deepEqual(r.findings, []);
  assert.deepEqual(r.checked, ['evidenceDigest', 'fileName', 'exitDecision', 'build.artifacts']);
  assert.deepEqual(r.artifacts, { listed: 1, matched: 1 });

  const cli = run(VERIFY, ['--driver-record', s.file, '--root', s.root]);
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assert.deepEqual(countingOf(cli), { inputs: 1, checked: 1, skipped: 0 });
  assert.match(cli.stdout, /It does not mean a security property holds, and it does not say who wrote the record/);
});

test('the three recorded driver records keep their seal, and without a root are never clean', () => {
  const names = readdirSync(RECORDED).filter((n) => n.endsWith('.json'));
  assert.equal(names.length, 3);
  for (const name of names) {
    const r = verifyDriverRecord(recorded(name), { fileName: name });
    assert.equal(r.verdict, 'VERIFICATION_INCOMPLETE', name);
    assert.deepEqual(r.findings, [], name);
    assert.deepEqual(r.checked.slice(0, 2), ['evidenceDigest', 'fileName'], name);
    assert.ok(r.unchecked.some((u) => u.includes('no --root was given')), name);
  }
  const cli = run(VERIFY, ['--driver-records', RECORDED]);
  assert.equal(cli.status, 3, cli.stdout);
  assert.match(cli.stdout, /VERIFICATION_INCOMPLETE {2}driver-a06199bc3789f959\.json/);
});

test('one digit changed under the digest is exit 4, and nothing else is read from the record', (t) => {
  const s = stage(t);
  // The easy edit: a run that failed, relabelled. No other field is trusted
  // after this, so the only finding is the seal.
  s.record.checks.pluginIntegrity.findingCount = 1;
  const r = s.verify();
  assert.equal(r.verdict, 'EVIDENCE_MISMATCH');
  assert.deepEqual(ids(r), ['VG-ART-050']);
  assert.deepEqual(r.checked, []);
  writeFileSync(s.file, JSON.stringify(s.record), 'utf8');
  assert.equal(run(VERIFY, ['--driver-record', s.file, '--root', s.root]).status, 4);
});

test('sealed again after an edit, the record no longer matches the name it is filed under', (t) => {
  const s = stage(t);
  const oldName = s.fileName;
  s.record.invocation.argv = ['-O0', '-c', 'main.c', '-o', 'main.o'];
  seal(s.record);
  const r = verifyDriverRecord(s.record, { root: s.root, fileName: oldName });
  assert.deepEqual(ids(r), ['VG-ART-094']);
  assert.equal(r.verdict, 'EVIDENCE_MISMATCH');
  writeFileSync(s.file, JSON.stringify(s.record), 'utf8');
  assert.equal(run(VERIFY, ['--driver-record', s.file, '--root', s.root]).status, 4);
  // Under a name that carries no digest there is nothing to compare, and it says so.
  assert.equal(verifyDriverRecord(s.record, { root: s.root, fileName: 'renamed.json' }).checked.includes('fileName'), false);
});

test('context is outside the digest: editing it changes nothing here, and the output says so', (t) => {
  const s = stage(t);
  s.record.context.host.node = 'v0.0.0';
  assert.equal(s.verify().verdict, 'VERIFIED_CLEAN');
  assert.deepEqual(s.verify().outsideDigest, ['/context']);
  writeFileSync(s.file, JSON.stringify(s.record), 'utf8');
  assert.match(run(VERIFY, ['--driver-record', s.file, '--root', s.root]).stdout, /context \(time, host\) is outside the digest and was not checked/);
});

// ── the artefacts ───────────────────────────────────────────────────────────

test('one byte of the artefact changed is VG-ART-061 and exit 2', (t) => {
  const s = stage(t);
  const bytes = Buffer.from(BYTES);
  bytes[0] ^= 1;
  writeFileSync(join(s.root, 'main.o'), bytes);
  assert.deepEqual(ids(s.verify()), ['VG-ART-061']);
  assert.equal(run(VERIFY, ['--driver-record', s.file, '--root', s.root]).status, 2);
});

test('a byte count that is not the file\'s is VG-ART-061 even when the digest is right', (t) => {
  const s = stage(t, (r) => { r.build.artifacts[0].bytes += 1; });
  assert.deepEqual(ids(s.verify()), ['VG-ART-061']);
});

test('an artefact that is not there, or is a directory, is VG-ART-060 and never clean', (t) => {
  for (const path of ['gone.o', 'adir']) {
    const s = stage(t, (r, root) => { r.build.artifacts[0].path = path; r.invocation.output = path; mkdirSync(join(root, 'adir')); });
    const r = s.verify();
    assert.deepEqual(ids(r), ['VG-ART-060'], path);
    assert.ok(r.unchecked.includes('build.artifacts[0]'), path);
    assert.equal(run(VERIFY, ['--driver-record', s.file, '--root', s.root]).status, 2, path);
    // --fail-on puts the finding under the threshold. The bytes are still unchecked.
    assert.equal(run(VERIFY, ['--driver-record', s.file, '--root', s.root, '--fail-on', 'critical']).status, 3, path);
  }
});

test('an artefact entry with no usable digest is unchecked, not matched', (t) => {
  for (const patch of [{ sha256: undefined }, { sha256: 'ABC' }, { bytes: '20' }, { bytes: undefined }]) {
    const s = stage(t, (r) => { Object.assign(r.build.artifacts[0], patch); r.build.artifacts = JSON.parse(JSON.stringify(r.build.artifacts)); });
    const r = s.verify();
    assert.equal(r.verdict, 'VERIFICATION_INCOMPLETE', JSON.stringify(patch));
    assert.equal(r.artifacts.matched, 0);
  }
});

test('a path that leaves the root is VG-ART-093 even though the file is there with that digest', (t) => {
  const outer = makeScratch('driver-record-outer');
  t.after(() => cleanup(outer));
  const root = join(outer, 'root');
  mkdirSync(join(root, 'a'), { recursive: true });
  writeFileSync(join(outer, 'outside'), BYTES);
  writeFileSync(join(root, 'main.o'), BYTES);

  for (const path of ['../outside', 'a/../main.o', './main.o', 'a//main.o', '/etc/hostname', 'C:\\outside', 'C:outside', 'a\\..\\main.o', '~/main.o', '.. /outside', '']) {
    const record = recorded(COMPILE);
    record.build.artifacts = [{ bytes: BYTES.length, path, sha256: sha256(BYTES) }];
    record.invocation.output = path;
    const fileName = seal(record);
    for (const r of [verifyDriverRecord(record, { root, fileName }), verifyDriverRecord(record, { fileName })]) {
      assert.ok(ids(r).includes('VG-ART-093'), `${JSON.stringify(path)}: ${ids(r)}`);
      assert.equal(r.verdict, 'FINDINGS_PRESENT', path);
      assert.equal(r.artifacts.matched, 0, path);
    }
  }
});

test('a name that only starts with two dots is inside the root', (t) => {
  // `-o ..build/wipe.o` is an ordinary output, and it used to be VG-ART-093.
  for (const path of ['..build/main.o', '..main.o', '...o', 'a..b/main.o']) {
    const s = stage(t, (r, root) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), BYTES);
      r.build.artifacts[0].path = path;
      r.invocation.output = path;
    });
    assert.equal(s.verify().verdict, 'VERIFIED_CLEAN', `${path}: ${JSON.stringify(s.verify().findings)}`);
  }
});

test('an artefact reached through a link is VG-ART-063 and its bytes are not read', (t) => {
  const s = stage(t, (r, root) => {
    mkdirSync(join(root, 'real'));
    writeFileSync(join(root, 'real', 'main.o'), BYTES);
    linkDir(join(root, 'real'), join(root, 'linked'));
    r.build.artifacts[0].path = 'linked/main.o';
    r.invocation.output = 'linked/main.o';
  });
  const r = s.verify();
  assert.deepEqual(ids(r), ['VG-ART-063']);
  assert.equal(r.artifacts.matched, 0);
});

test('the same for a link that is the file itself', (t) => {
  const probe = makeScratch('driver-record-probe');
  t.after(() => cleanup(probe));
  writeFileSync(join(probe, 'f'), '');
  if (tryLinkFile(join(probe, 'f'), join(probe, 'l')) === null) {
    t.skip('this account cannot create a file link; the directory form above covers the same check');
    return;
  }
  const s = stage(t, (r, root) => {
    tryLinkFile(join(root, 'main.o'), join(root, 'alias.o'));
    r.build.artifacts[0].path = 'alias.o';
    r.invocation.output = 'alias.o';
  });
  assert.deepEqual(ids(s.verify()), ['VG-ART-063']);
});

test('no artefact listed, or none for the output the command line names, is not clean', (t) => {
  const none = stage(t, (r) => { r.build.artifacts = []; }).verify();
  assert.equal(none.verdict, 'VERIFICATION_INCOMPLETE');
  assert.match(none.unchecked.join('\n'), /lists nothing/);
  const other = stage(t, (r) => { r.invocation.output = 'app'; }).verify();
  assert.equal(other.verdict, 'VERIFICATION_INCOMPLETE');
  assert.match(other.unchecked.join('\n'), /no digest for the output the command line names \(app\)/);
});

// ── which records it reads ──────────────────────────────────────────────────

test('dispatch: only a driver record of a known version, and anything else is exit 3', (t) => {
  assert.deepEqual(DRIVER_RECORD_VERSIONS, ['compiler-evidence-v0']);
  const cases = {
    'a later version': (r) => { r.recordVersion = 'compiler-evidence-v1'; },
    'no version': (r) => { delete r.recordVersion; },
    'both version keys': (r) => { r.schemaVersion = 'evidence-v0'; },
    'schemaVersion only': (r) => { delete r.recordVersion; r.schemaVersion = 'evidence-v1'; },
    'another component': (r) => { r.component = 'link-wrapper'; },
    'no component': (r) => { delete r.component; },
  };
  for (const [name, edit] of Object.entries(cases)) {
    const s = stage(t, edit);
    const r = s.verify();
    assert.equal(r.verdict, 'UNSUPPORTED', name);
    assert.deepEqual(r.unchecked, ['*'], name);
    assert.deepEqual(r.checked, [], name);
    const cli = run(VERIFY, ['--driver-record', s.file, '--root', s.root]);
    assert.equal(cli.status, 3, name);
    assert.equal(countingOf(cli).checked, 0, name);
  }
  for (const junk of [null, [], 'x', 1]) assert.notEqual(unsupportedDriverRecord(junk), null);
});

test('--record still does not check a driver record, and now names the flag that does', () => {
  const cli = run(VERIFY, ['--record', join(RECORDED, COMPILE)]);
  assert.equal(cli.status, 3);
  assert.match(cli.stdout + cli.stderr, /this is a driver record, which --driver-record reads/);
  assert.equal(verifyRecord(recorded(COMPILE)).verdict, 'UNSUPPORTED');
});

test('a field this has never heard of verifies, and is named as not judged', (t) => {
  // A record with one must not break this check, and must not look as if this
  // check approved it.
  const s = stage(t, (r) => {
    r.somethingNew = { complete: true, value: 1 };
    r.checks.laterCheck = { complete: true };
    r.checks.properties.observed = { complete: true, verdict: 'present' };
  });
  const r = s.verify();
  assert.equal(r.verdict, 'VERIFIED_CLEAN', JSON.stringify(r, null, 1));
  assert.deepEqual(r.notRead, ['/somethingNew', '/checks/laterCheck']);
  assert.deepEqual(r.properties.notJudged, ['/checks/properties/observed']);
  const cli = run(VERIFY, ['--driver-record', s.file, '--root', s.root]);
  assert.match(cli.stdout, /in the record and not judged: \/somethingNew, \/checks\/laterCheck/);
  assert.match(cli.stdout, /another observation in this record, not judged here: \/checks\/properties\/observed/);
});

test('an observation under any other name is found by the word, and named as not judged', (t) => {
  // `checks.propertyObservation` was in this list until 2026-12-23. It is read now.
  for (const [pointer, put] of [
    ['/observed', (r, v) => { r.observed = v; }],
    ['/checks/observed', (r, v) => { r.checks.observed = v; }],
  ]) {
    const s = stage(t, (r) => put(r, { complete: true }));
    assert.deepEqual(s.verify().properties.notJudged, [pointer]);
    const { stdout } = run(VERIFY, ['--driver-record', s.file, '--root', s.root]);
    assert.ok(stdout.includes(`another observation in this record, not judged here: ${pointer}`), stdout);
  }
});

test('an unfinished new field is still unfinished', (t) => {
  const r = stage(t, (x) => { x.checks.observed = { complete: false }; }).verify();
  assert.equal(r.verdict, 'VERIFICATION_INCOMPLETE');
  assert.ok(r.unchecked.includes('/checks/observed/complete is false'));
});

// ── what the record says did not finish ─────────────────────────────────────

const UNFINISHED = {
  'complete: false': (r) => { r.checks.pluginIntegrity.complete = false; },
  'complete: null': (r) => { r.checks.fallback = { complete: null }; },
  'a dropped plugin finding': (r) => { r.checks.pluginIntegrity.malformedFindings = 1; },
  'an unread response file': (r) => { r.checks.responseFiles.unresolved = 2; },
  'an unobserved pinned version': (r) => { Object.assign(r.checks.toolchainPin, { unobserved: ['demo'], unobservedCount: 1 }); },
  'an unpaired -Xclang': (r) => { r.invocation.unpairedXclang = 1; },
  'an unrecoverable command line': (r) => { r.checks.flags.environmentOverride.recoverable = false; },
  'an undecided flag question': (r) => { r.checks.flags.configured = { undecided: ['x'] }; },
};

for (const [name, edit] of Object.entries(UNFINISHED)) {
  test(`not clean: exit 0 with ${name}, under failOnIncomplete: false`, (t) => {
    // The driver writes exactly this record: exitCode 0, "clean", and the
    // unfinished check in a count. Reading only the `complete` fields missed six
    // of the eight.
    const s = stage(t, edit);
    const r = s.verify();
    assert.equal(r.verdict, 'VERIFICATION_INCOMPLETE', JSON.stringify(r, null, 1));
    assert.deepEqual(r.findings, []);
    assert.equal(run(VERIFY, ['--driver-record', s.file, '--root', s.root]).status, 3);
  });
}

test('a field the verdict rests on cannot be left out', (t) => {
  const remove = [
    ['build', 'artifacts'], ['build', 'shipping', 'attempted'], ['checks', 'flags', 'environmentOverride', 'recoverable'],
    ['checks', 'pluginIntegrity', 'complete'], ['checks', 'pluginIntegrity', 'malformedFindings'], ['checks', 'properties', 'complete'],
    ['checks', 'responseFiles', 'unresolved'], ['checks', 'toolchainPin', 'unobservedCount'], ['exitCode'], ['exitReason'],
    ['findings'], ['invocation', 'unpairedXclang'], ['policy', 'failOn'], ['checks'], ['policy'],
    ['checks', 'pluginIntegrity', 'findingCount'], ['checks', 'properties', 'unanswerable'],
    ['checks', 'toolchainPin', 'compilerInPinSet'], ['checks', 'toolchainPin', 'mismatchCount'],
    // Clean without them until 2026-12-23, and with a signal in the first it was 095.
    ['build', 'shipping', 'signal'], ['build', 'shipping', 'spawnError'], ['checks', 'toolchainPin', 'status'],
  ];
  for (const path of remove) {
    const r = stage(t, (x) => { delete path.slice(0, -1).reduce((o, k) => o[k], x)[path.at(-1)]; }).verify();
    assert.equal(r.verdict, 'VERIFICATION_INCOMPLETE', path.join('/'));
    assert.match(r.unchecked.join('\n'), new RegExp(`/${path.join('/')}.* is missing or has an unusable value`));
  }
  // The fields that are there are still read. Without that, one deleted field turned
  // a failed run from a finding into "incomplete".
  const failed = stage(t, (r) => { delete r.checks.responseFiles.unresolved; r.exitCode = 2; r.exitReason = 'findings'; });
  assert.deepEqual(ids(failed.verify()), ['VG-ART-096']);
});

// ── the driver's own exit ───────────────────────────────────────────────────

test('a run that did not exit 0 is VG-ART-096, and one that exited 3 is unchecked', (t) => {
  for (const [exitCode, exitReason] of [[1, 'compile-failed'], [2, 'findings'], [4, 'pin-mismatch']]) {
    const s = stage(t, (r) => { r.exitCode = exitCode; r.exitReason = exitReason; });
    assert.deepEqual(ids(s.verify()), ['VG-ART-096'], exitReason);
    assert.equal(run(VERIFY, ['--driver-record', s.file, '--root', s.root]).status, 2, exitReason);
  }
  const s = stage(t, (r) => { r.exitCode = 3; r.exitReason = 'incomplete'; });
  assert.deepEqual(ids(s.verify()), []);
  assert.equal(run(VERIFY, ['--driver-record', s.file, '--root', s.root]).status, 3);
});

test('a record that contradicts itself is VG-ART-095, sealed or not', (t) => {
  const F = (severity) => ({ id: 'VG-CFG-001', severity });
  const cases = {
    'exit 0 with another reason': (r) => { r.exitReason = 'findings'; },
    'clean with another exit': (r) => { r.exitCode = 2; },
    'an exit code the driver does not have': (r) => { r.exitCode = 7; r.exitReason = 'other'; },
    'exit 0 and a finding at the threshold': (r) => { r.findings = [F('high')]; },
    'exit 0 and a severity nobody can read': (r) => { r.findings = [F('urgent')]; },
    'exit 0 and the compiler did not run': (r) => { r.build.shipping.attempted = false; },
    'exit 0 and the compiler failed': (r) => { r.build.shipping.exitCode = 1; },
    'exit 0 and the property check did not finish': (r) => { r.checks.properties.complete = false; },
    'exit 0 and a pin mismatch': (r) => { r.checks.toolchainPin.mismatchCount = 1; },
    'exit 0 and a compiler outside the pin': (r) => { r.checks.toolchainPin.compilerInPinSet = false; },
    'exit 0 and a property nothing can answer': (r) => { r.checks.properties.unanswerable = 3; },
    'a plugin finding that is not in the record': (r) => { r.checks.pluginIntegrity.findingCount = 1; },
    'the same, whatever the exit code': (r) => { r.checks.pluginIntegrity.findingCount = 1; r.exitCode = 1; r.exitReason = 'tool-failed'; },
  };
  // Each check `failOnIncomplete` turns into exit 3, one at a time.
  // `complete: null` is not one: nobody writes it, so it says nothing the exit code
  // could contradict. It was 095 here until 2026-12-23 and is unchecked, above.
  for (const [name, edit] of Object.entries(UNFINISHED).filter(([n]) => n !== 'complete: null')) {
    cases[`exit 0, failOnIncomplete, and ${name}`] = (r) => { r.policy.failOnIncomplete = true; edit(r); };
  }
  const unusable = stage(t, (r) => { r.policy.failOnIncomplete = true; UNFINISHED['complete: null'](r); }).verify();
  assert.deepEqual([unusable.verdict, ids(unusable)], ['VERIFICATION_INCOMPLETE', []]);
  for (const [name, edit] of Object.entries(cases)) {
    const s = stage(t, edit);
    assert.ok(ids(s.verify()).includes('VG-ART-095'), name);
    assert.equal(run(VERIFY, ['--driver-record', s.file, '--root', s.root]).status, 2, name);
  }
  // The clean negatives: no pin to compare with, a finding below the threshold,
  // and an unfinished check the policy said to report and go on.
  assert.equal(stage(t, (r) => {
    Object.assign(r.checks.toolchainPin, { compilerInPinSet: null, compilerReconciliation: 'not-configured', status: 'not-configured' });
  }).verify().verdict, 'VERIFIED_CLEAN');
  assert.equal(stage(t, (r) => { r.findings = [F('medium')]; }).verify().verdict, 'VERIFIED_CLEAN');
  assert.deepEqual(ids(stage(t, (r) => { r.checks.responseFiles.unresolved = 1; }).verify()), []);
  // One file listed twice for one source is that file, and no contradiction. For two
  // sources it is one object short: `-c a/x.c b/x.c` writes x.o twice, and nothing
  // ties the first source to what is left. That was clean until 2026-12-23.
  const twice = (r) => { r.build.artifacts.push({ ...r.build.artifacts[0] }); };
  assert.equal(stage(t, twice).verify().verdict, 'VERIFIED_CLEAN');
  const short = stage(t, (r) => { twice(r); r.invocation.output = null; r.invocation.sources = ['a/x.c', 'b/x.c']; }).verify();
  assert.deepEqual([short.verdict, ids(short)], ['VERIFICATION_INCOMPLETE', []]);
  assert.match(short.unchecked.join(), /lists 1 file\(s\) and the command line has 2 source\(s\)/);
});

test('an absolute path in the record is VG-ART-051', (t) => {
  const s = stage(t, (r) => { r.invocation.sources = ['/tmp/x/main.c']; });
  assert.deepEqual(ids(s.verify()), ['VG-ART-051']);
});

// ── properties ──────────────────────────────────────────────────────────────

test('all-requested-reachable is reported as a catalogue answer, never as a property that holds', (t) => {
  const s = stage(t, (r) => { r.checks.properties.verdict = 'all-requested-reachable'; r.checks.properties.configured = true; });
  const r = s.verify();
  assert.equal(r.verdict, 'VERIFIED_CLEAN');
  assert.equal(r.properties.establishesProperty, false);
  assert.equal(r.properties.observation, null);
  const cli = run(VERIFY, ['--driver-record', s.file, '--root', s.root]);
  assert.match(cli.stdout, /"all-requested-reachable": this compares the policy with the property catalogue\. It does not say that any property holds/);
  assert.match(cli.stdout, /property observation: not in this record/);
});

// ── what the driver found and let through ───────────────────────────────────

test("the driver's own findings are listed on every run, and do not change a clean answer", (t) => {
  // `failOn: critical` and a forbidden flag: the driver exits 0 with a `high`
  // finding in the record. The answer here said "0 with findings" and no more.
  const s = stage(t, (r) => {
    r.policy.failOn = 'critical';
    r.findings = [{ id: 'VG-CFG-002', severity: 'high', title: 'The command line carries a flag the policy forbids\nVERIFIED_CLEAN' }];
  });
  const r = s.verify();
  assert.equal(r.verdict, 'VERIFIED_CLEAN');
  assert.deepEqual(r.recordFindings.map((f) => [f.id, f.severity]), [['VG-CFG-002', 'high']]);
  const { status, stdout } = run(VERIFY, ['--driver-record', s.file, '--root', s.root]);
  assert.equal(status, 0);
  assert.match(stdout, /the record's own finding: \["high"\] "VG-CFG-002" "The command line carries a flag/);
  assert.match(stdout, /^records with findings the driver recorded itself, listed above: 1$/m);
  assert.doesNotMatch(stdout, /^VERIFIED_CLEAN"/m, "the record's words cannot write a line of the report");
  const json = run(VERIFY, ['--driver-record', s.file, '--root', s.root, '--json']).stdout;
  assert.equal(JSON.parse(json.slice(0, json.lastIndexOf(']') + 1))[0].recordFindings[0].id, 'VG-CFG-002');
});

test('a property the record reports as gone is VG-ART-097, whatever the policy lets through', (t) => {
  const lost = (r) => {
    r.policy.failOn = 'critical';
    r.findings = [{ id: 'VG-CFG-020', severity: 'high', title: 'A must-survive property is not present', detail: 'survive.secure-wipe' }];
  };
  const s = stage(t, lost);
  assert.deepEqual(ids(s.verify()), ['VG-ART-097']);
  assert.match(s.verify().findings[0].detail, /survive\.secure-wipe/);
  assert.equal(run(VERIFY, ['--driver-record', s.file, '--root', s.root]).status, 2);
  // Stopped before it compiled, there is no artefact the property is gone from.
  const stopped = stage(t, (r) => { lost(r); r.exitCode = 2; r.exitReason = 'findings-at-threshold'; r.build.shipping.attempted = false; });
  assert.deepEqual(ids(stopped.verify()), ['VG-ART-096']);
});

test('what is never judged is said on every run, with the pin status', (t) => {
  const s = stage(t, (r) => { r.checks.toolchainPin.status = 'not-configured'; });
  assert.equal(s.verify().pinStatus, 'not-configured');
  assert.match(run(VERIFY, ['--driver-record', s.file, '--root', s.root]).stdout,
    /not judged here: the recorded command line, flags, policy and toolchain \(its pin status is "not-configured"\)/);
});

/** The clean record of `stage`, with the named shared vector's answer about its one property in it. */
function observed(t, vector, edit = () => {}) {
  const { checks, invocation } = VECTORS.cases.find((c) => c.name === vector).record;
  return stage(t, (r) => {
    r.invocation.sources = structuredClone(invocation.sources); // the ones the readings are of
    Object.assign(r.checks, { properties: structuredClone(checks.properties), propertyObservation: structuredClone(checks.propertyObservation) });
    edit(r.checks.propertyObservation);
  });
}

test('every requested property gets a line, and the words on it follow what was read', (t) => {
  // The shared vectors say what each block does to the answer. This says what a
  // person is told.
  const NOTHING = 'Nothing was read here, so this says nothing about the property';
  const lines = (s, status) => {
    const r = run(VERIFY, ['--driver-record', s.file, '--root', s.root]);
    assert.equal(r.status, status, r.stdout);
    assert.match(r.stdout, /these states are the driver's own reading, and were not repeated here on the artefact/);
    return r.stdout;
  };
  const json = run(VERIFY, ['--driver-record', observed(t, 'observation-deferred').file, '--json']).stdout;
  assert.deepEqual(JSON.parse(json.slice(0, json.lastIndexOf(']') + 1))[0].properties.observation.deferred.map((d) => [d.id, d.readBy.length]), [['notappear.demo-url', 1]]);
  const present = lines(observed(t, 'observation-present'), 0);
  assert.match(present, /^ +property "survive\.demo-wipe": "PRESENT", reader "demo-reader", read at "function": "it is PRESENT"$/m);
  // No statement of the kind its reader knows: clean, and it must not read like PRESENT.
  assert.match(lines(observed(t, 'observation-absent'), 0), new RegExp(`"survive\\.demo-wipe": "ABSENT", .*${NOTHING}`));
  // The same word with a reading behind it is not that.
  assert.doesNotMatch(lines(observed(t, 'observation-absent-after-a-reading'), 3), new RegExp(NOTHING));
  assert.doesNotMatch(lines(observed(t, 'observation-absent-control-fell'), 3), new RegExp(NOTHING));
  // Clean, so the reader of it and what this record is silent on are on the line.
  const deferred = lines(observed(t, 'observation-deferred'), 0);
  assert.match(deferred, /property "notappear\.demo-url": deferred, read by "demo-reader" at "linked": .*\. This record says nothing about it$/m);
  // A line break in the record's words does not write a line of this report.
  const forged = observed(t, 'observation-present', (b) => { b.properties[0].reason = 'x\nVERIFIED_CLEAN  other.json'; });
  assert.doesNotMatch(lines(forged, 0), /^VERIFIED_CLEAN {2}other\.json/m);
});

test('attempted has to be exactly true, whatever complete says', (t) => {
  // The driver writes attempted: false with complete: false. Either is enough.
  for (const attempted of [false, null, 'true']) {
    const r = observed(t, 'observation-present', (b) => { b.attempted = attempted; }).verify();
    assert.deepEqual([r.verdict, ids(r)], ['VERIFICATION_INCOMPLETE', []], `${attempted}`);
    assert.match(r.unchecked.join('\n'), /propertyObservation\.attempted is/);
  }
});

test('a record the driver wrote before it read properties is not clean when the policy asked for one', () => {
  const old = join(REPO_ROOT, 'compiler', 'schema', 'emitter-inputs', 'driver-record-compile-only.json');
  const r = verifyDriverRecord(JSON.parse(readFileSync(old, 'utf8')), {});
  assert.deepEqual([r.verdict, ids(r)], ['VERIFICATION_INCOMPLETE', []]);
  assert.match(r.unchecked.join('\n'), /requests 1 property and the record has no checks\.propertyObservation/);
});

// ── where the record's paths start ──────────────────────────────────────────

test('--record-root: a path that climbs out of the policy directory, and still ends inside --root', (t) => {
  // `-o ../build/main.o` under a policy in src/. Without the option there is no
  // --root that can check it: src/ refuses the path and its parent has no such name.
  const s = stage(t, (r, root) => {
    for (const d of ['src', 'build']) mkdirSync(join(root, d));
    writeFileSync(join(root, 'build', 'main.o'), BYTES);
    r.build.artifacts[0].path = '../build/main.o';
    r.invocation.output = '../build/main.o';
  });
  const check = (...argv) => run(VERIFY, ['--driver-record', s.file, ...argv]);
  const src = join(s.root, 'src');
  const clean = check('--root', s.root, '--record-root', src);
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  for (const argv of [['--root', src], ['--root', s.root], ['--root', src, '--record-root', src]]) {
    const r = check(...argv);
    assert.equal(r.status, 2, argv.join(' '));
    assert.match(r.stdout, /VG-ART-093/);
    // The finding says what to give, unless it was given.
    assert.equal(r.stdout.includes('--record-root'), !argv.includes('--record-root'), argv.join(' '));
  }

  // It says where the paths start, not where they may end.
  assert.equal(check('--record-root', src).status, 3);
  assert.equal(check('--root', s.root, '--record-root').status, 3);
  assert.equal(check('--root', s.root, '--record-root', join(s.root, 'nope')).status, 3);
  assert.equal(check('--root', s.root, '--record-root', join(s.root, 'build', 'main.o')).status, 3);

  // A link: refused as the option itself, and on the way to the artefact.
  linkDir(src, join(s.root, 'linked'));
  const linked = check('--root', s.root, '--record-root', join(s.root, 'linked'));
  assert.equal(linked.status, 2);
  assert.match(linked.stderr, /refusing to follow a symbolic link on the path to the record root/);
  mkdirSync(join(src, 'sub'));
  const r = verifyDriverRecord(s.record, { root: s.root, recordRoot: join(s.root, 'linked', 'sub'), fileName: s.fileName });
  assert.deepEqual(ids(r), ['VG-ART-063']);
});

// ── the command line ────────────────────────────────────────────────────────

test('--driver-records reads every record in the directory and leaves signatures alone', (t) => {
  const s = stage(t);
  const dir = join(s.root, 'records');
  mkdirSync(dir);
  writeFileSync(join(dir, s.fileName), JSON.stringify(s.record), 'utf8');
  writeFileSync(join(dir, s.fileName.replace(/\.json$/, '.sig.json')), '{"sigVersion":"detached-sig-v0"}', 'utf8');
  const clean = run(VERIFY, ['--driver-records', dir, '--root', s.root]);
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.deepEqual(countingOf(clean), { inputs: 1, checked: 1, skipped: 0 });
  assert.match(clean.stdout, /not checked here, 1 detached signature\(s\): driver-[0-9a-f]{16}\.sig\.json/);

  // A second record that does not parse: not skipped quietly.
  writeFileSync(join(dir, 'broken.json'), '{', 'utf8');
  const broken = run(VERIFY, ['--driver-records', dir, '--root', s.root]);
  assert.equal(broken.status, 3);
  assert.match(broken.stdout, /broken\.json[\s\S]*does not parse/);
  assert.deepEqual(countingOf(broken), { inputs: 2, checked: 1, skipped: 1 });
});

/** A directory beside the artefact with the clean record in it, plus whatever `add` puts there. */
function directory(t, add) {
  const s = stage(t);
  const dir = join(s.root, 'records');
  mkdirSync(dir);
  writeFileSync(join(dir, s.fileName), JSON.stringify(s.record), 'utf8');
  add(dir, s);
  return run(VERIFY, ['--driver-records', dir, '--root', s.root]);
}

/** A sealed record of a run that failed, as text. */
const failed = () => {
  const r = recorded(COMPILE);
  Object.assign(r, { exitCode: 2, exitReason: 'findings-at-threshold' });
  seal(r);
  return JSON.stringify(r);
};

test('--driver-records: a record is one by its content, not by its name', (t) => {
  for (const name of ['driver-0000.sig.json', 'driver-0000.JSON']) {
    const r = directory(t, (dir) => writeFileSync(join(dir, name), failed(), 'utf8'));
    assert.equal(r.status, 2, `${name}: ${r.stdout}`);
    assert.match(r.stdout, /VG-ART-096/);
    assert.equal(countingOf(r).inputs, 2);
  }
});

test('--driver-records: a signature whose record is gone is reported, and is not clean', (t) => {
  const r = directory(t, (dir) => writeFileSync(join(dir, 'driver-1111.sig.json'), '{"sigVersion":"detached-sig-v0"}', 'utf8'));
  assert.equal(r.status, 3, r.stdout);
  assert.match(r.stdout, /VERIFICATION_INCOMPLETE {2}driver-1111\.sig\.json[\s\S]*no record beside it/);
  assert.deepEqual(countingOf(r), { inputs: 2, checked: 1, skipped: 1 });
});

test('--driver-records: what is not read is named, and a file that cannot be does not end the run', (t) => {
  const nested = directory(t, (dir) => { mkdirSync(join(dir, 'nested')); writeFileSync(join(dir, 'notes.txt'), '', 'utf8'); });
  assert.equal(nested.status, 0, nested.stdout);
  assert.match(nested.stdout, /not read, in the same directory: nested, notes\.txt/);

  // `a.json` sorts before the real record, which still gets its answer.
  const deep = `{"a":${'['.repeat(20000)}${']'.repeat(20000)}}`;
  for (const put of [(p) => mkdirSync(p), (p) => writeFileSync(p, deep.replace('{', '{"component":"driver","recordVersion":"compiler-evidence-v0",'), 'utf8')]) {
    const r = directory(t, (dir) => put(join(dir, 'a.json')));
    assert.equal(r.status, 3, r.stdout);
    assert.match(r.stdout, /VERIFICATION_INCOMPLETE {2}a\.json[\s\S]*could not be checked[\s\S]*VERIFIED_CLEAN {2}driver-/);
    assert.deepEqual(countingOf(r), { inputs: 2, checked: 1, skipped: 1 });
  }
});

test('a name given twice in one object is exit 4: the digest covers only the last', (t) => {
  const s = stage(t);
  const text = readFileSync(s.file, 'utf8');
  for (const added of ['"exitCode": 2, "findings": [{"severity": "critical"}],', '"exitCode": 0,', '"context": {},']) {
    writeFileSync(s.file, text.replace('{', `{ ${added}`), 'utf8');
    const r = run(VERIFY, ['--driver-record', s.file, '--root', s.root]);
    assert.equal(r.status, 4, added + r.stdout);
    assert.match(r.stdout, /EVIDENCE_MISMATCH[\s\S]* twice in one object/);
  }
});

test('a record that has no canonical form is exit 4, not clean', (t) => {
  const s = stage(t);
  s.record.build.artifacts[0].bytes += 0.5;
  const r = s.verify();
  assert.equal(r.verdict, 'EVIDENCE_MISMATCH');
  assert.deepEqual(r.checked, []);
  writeFileSync(s.file, JSON.stringify(s.record), 'utf8');
  assert.equal(run(VERIFY, ['--driver-record', s.file, '--root', s.root]).status, 4);
});

test('a linked record, record directory or root is refused with exit 2', (t) => {
  const s = stage(t);
  const records = join(s.root, 'records');
  mkdirSync(join(s.root, 'real'));
  mkdirSync(records);
  writeFileSync(join(s.root, 'real', s.fileName), JSON.stringify(s.record), 'utf8');
  linkDir(join(s.root, 'real'), join(s.root, 'linked'));
  linkDir(s.root, join(s.root, 'real', 'root'));
  // A directory link stands in for a file link: this platform may not make one.
  linkDir(join(s.root, 'real'), join(records, 'r.json'));
  for (const argv of [
    ['--driver-record', join(s.root, 'linked', s.fileName), '--root', s.root],
    ['--driver-records', join(s.root, 'linked'), '--root', s.root],
    ['--driver-records', records, '--root', s.root],
    ['--driver-record', s.file, '--root', join(s.root, 'real', 'root')],
  ]) {
    const r = run(VERIFY, argv);
    assert.equal(r.status, 2, argv.join(' '));
    assert.match(r.stderr, /refusing to follow a symbolic link/);
  }
});

test('--fail-on hides no finding: the note names what is under it', (t) => {
  const s = stage(t, (r) => { r.exitCode = 2; r.exitReason = 'findings-at-threshold'; });
  const r = run(VERIFY, ['--driver-record', s.file, '--root', s.root, '--fail-on', 'critical']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /note: findings below --fail-on do not change the exit code: VG-ART-096/);
});

test('an argument nobody would read stops the run, in every mode', (t) => {
  // `--driver-record dir/*.json` reaches this as several names. The first was
  // checked, the rest were dropped, and the exit code was the first one's.
  const good = stage(t);
  const bad = stage(t, (r) => { r.exitCode = 2; r.exitReason = 'findings-at-threshold'; });
  const G = ['--driver-record', good.file, '--root', good.root];
  const bundle = join(REPO_ROOT, 'compiler', 'evidence', 'testdata', 'bundles', 'v0-complete');
  const record = join(bundle, 'evidence.json');
  const forms = [
    ['--driver-record', good.file, bad.file, '--root', good.root],
    [...G, '--driver-record', bad.file],
    [...G, '--driver-records', dirname(bad.file)],
    [...G, '--root', bad.root],
    [...G, '--jsno'], [...G, '-json'], [...G, '--fail-on'], [...G, '--fail-on', '--json'],
    // A word that is no severity. `toString` is a name every object has, and with
    // it a failed record was exit 0 until 2026-12-23; the others were read as low.
    ...['toString', '__proto__', 'hihg', 'High', 'none'].map((w) => ['--driver-record', bad.file, '--root', bad.root, '--fail-on', w]),
    ['--bundle', bundle, '--fail-on', 'toString'], ['--record', record, '--fail-on', 'constructor'],
    ['--paths', record, '--mode', 'strcit'],
    ['--driver-record', good.file, '--root', ''],
    ['--driver-record', '--root', good.root],
    ['--record', record, ...G],
    ['--record', record, bad.file],
    ['--bundle', bundle, bundle],
    ['--bundle', bundle, '--record', record],
    ['--self-test', 'x'],
  ];
  for (const argv of forms) {
    const r = run(VERIFY, argv);
    assert.equal(r.status, 3, `${argv.join(' ')}\n${r.stdout}`);
    assert.match(r.stderr, /Nothing was checked\./, argv.join(' '));
    assert.deepEqual(countingOf(r), { inputs: 0, checked: 0, skipped: 0 });
  }
  assert.equal(run(VERIFY, [...G, '--fail-on', 'high', '--link-boundary', good.root, '--json', '--allow-empty']).status, 0);
});

test('--json carries the verdict, the property reading and what was not judged', (t) => {
  const s = stage(t);
  const cli = run(VERIFY, ['--driver-record', s.file, '--root', s.root, '--json']);
  assert.equal(cli.status, 0, cli.stderr);
  const [r] = JSON.parse(cli.stdout.slice(0, cli.stdout.lastIndexOf(']') + 1));
  assert.equal(r.verdict, 'VERIFIED_CLEAN');
  assert.equal(r.properties.establishesProperty, false);
  assert.deepEqual(r.notRead, []);
  assert.deepEqual(r.outsideDigest, ['/context']);
});

test('an empty directory, a missing record and a root that is not a directory are exit 3', (t) => {
  const s = stage(t);
  mkdirSync(join(s.root, 'empty'));
  assert.equal(run(VERIFY, ['--driver-records', join(s.root, 'empty'), '--root', s.root]).status, 3);
  assert.equal(run(VERIFY, ['--driver-record', join(s.root, 'nope.json'), '--root', s.root]).status, 3);
  assert.equal(run(VERIFY, ['--driver-record', s.file, '--root', join(s.root, 'main.o')]).status, 3);
  assert.equal(run(VERIFY, ['--driver-record', s.file, '--root', join(s.root, 'nope')]).status, 3);
  assert.equal(run(VERIFY, ['--driver-record', dirname(s.file), '--root', s.root]).status, 3);
});

// ── a key the digest used to lose ───────────────────────────────────────────

test('a __proto__ key is part of the digest, at any depth and in both canonicalisers', () => {
  // `{}['__proto__'] = x` sets a prototype and adds no member, so both
  // canonicalisers dropped the key: it could be written into a sealed or signed
  // record and the digest did not move. JSON.parse makes it an ordinary key.
  const plain = JSON.parse('{"a":{"b":1}}');
  for (const text of ['{"a":{"b":1},"__proto__":{"x":2}}', '{"a":{"b":1,"__proto__":{"x":2}}}']) {
    const with_ = JSON.parse(text);
    assert.notEqual(evidenceDigest(with_), evidenceDigest(plain), text);
    assert.equal(rederiveDigest(with_), evidenceDigest(with_), text);
  }
  assert.equal(rederiveDigest(plain), evidenceDigest(plain));
});

test('a __proto__ key added to a sealed driver record is exit 4', (t) => {
  const s = stage(t);
  const text = readFileSync(s.file, 'utf8').replace('{', '{ "__proto__": { "exitCode": 0 },');
  assert.deepEqual(ids(verifyDriverRecord(JSON.parse(text), { root: s.root, fileName: s.fileName })), ['VG-ART-050']);
});
