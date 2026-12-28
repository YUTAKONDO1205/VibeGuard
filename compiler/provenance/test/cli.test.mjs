// The executables, run as executables.
//
// THE COUNTING CONTRACT IS TESTED FIRST AND AGAINST AN EMPTY DIRECTORY
//
//   An empty scan reporting exit 0 has happened in this repository three times.
//   Every runner here prints `inputs=N checked=N skipped=S` and exits non-zero
//   when N is 0. The proof is below, and it is run against a directory that
//   really is empty rather than against a mocked one.

import { strict as assert } from 'node:assert';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { EXIT_FINDINGS, EXIT_INCOMPLETE, EXIT_INTEGRITY, EXIT_OK, EXIT_TOOL_FAILED } from '../../driver/lib/exit.mjs';
import { ART } from '../lib/verify-core.mjs';
import { TOOLS, fakeCommit, makeTemp, removeTemp, writeFakePin } from './helpers.mjs';

const COMMIT = fakeCommit('a');

function node(tool, argv, opts = {}) {
  const r = spawnSync(process.execPath, [tool, ...argv], { encoding: 'utf8', ...opts });
  return { out: `${r.stdout ?? ''}${r.stderr ?? ''}`, status: r.status, stdout: r.stdout ?? '' };
}

function counts(text) {
  const m = /inputs=(\d+) checked=(\d+) skipped=(\d+)/.exec(text);
  return m === null ? null : { checked: Number(m[2]), inputs: Number(m[1]), skipped: Number(m[3]) };
}

/** keygen + a pin + one artefact + a signed provenance record. */
function stage(label) {
  const dir = makeTemp(label);
  const keys = join(dir, 'keys');
  const kg = node(TOOLS.keygen, ['--dir', keys]);
  assert.equal(kg.status, EXIT_OK, kg.out);
  const pin = writeFakePin(dir).path;
  mkdirSync(join(dir, 'out'), { recursive: true });
  writeFileSync(join(dir, 'out', 'app'), 'the artefact bytes\n');
  writeFileSync(join(dir, 'src.c'), 'int main(void){return 0;}\n');
  const record = join(dir, 'records', 'provenance.json');
  const mk = node(TOOLS.makeProvenance, [
    '--artifact-root', dir,
    '--subject', 'out/app',
    '--source', 'src.c',
    '--pin', pin,
    '--commit', COMMIT,
    '--out', record,
    '--key', join(keys, 'signing-key.pem'),
    '--build-param', 'cflags=-O2',
  ]);
  assert.equal(mk.status, EXIT_OK, mk.out);
  return {
    dir,
    pin,
    publicKey: join(keys, 'signing-key.pub.pem'),
    privateKey: join(keys, 'signing-key.pem'),
    record,
    signature: join(dir, 'records', 'provenance.sig.json'),
  };
}

// ── the counting contract ───────────────────────────────────────────────────

test('EMPTY SCAN: verify-provenance over an empty directory exits 3 and says inputs=0', () => {
  const s = stage('empty-verify');
  const empty = join(s.dir, 'nothing-here');
  mkdirSync(empty, { recursive: true });
  try {
    const r = node(TOOLS.verifyProvenance, ['--public-key', s.publicKey, '--dir', empty]);
    assert.deepEqual(counts(r.out), { checked: 0, inputs: 0, skipped: 0 });
    assert.equal(r.status, EXIT_INCOMPLETE, r.out);
    assert.match(r.out, /An empty run is not a clean run/);
  } finally { removeTemp(s.dir); }
});

test('EMPTY SCAN: --allow-empty is the only way to get 0 out of an empty directory', () => {
  const s = stage('empty-allow');
  const empty = join(s.dir, 'nothing-here');
  mkdirSync(empty, { recursive: true });
  try {
    const r = node(TOOLS.verifyProvenance, ['--public-key', s.publicKey, '--dir', empty, '--allow-empty']);
    assert.deepEqual(counts(r.out), { checked: 0, inputs: 0, skipped: 0 });
    assert.equal(r.status, EXIT_OK, r.out);
    assert.match(r.out, /proves nothing about anything/);
  } finally { removeTemp(s.dir); }
});

test('EMPTY SCAN: sign-evidence over an empty directory exits 3 as well', () => {
  const s = stage('empty-sign');
  const empty = join(s.dir, 'nothing-here');
  mkdirSync(empty, { recursive: true });
  try {
    const r = node(TOOLS.signEvidence, ['--key', s.privateKey, '--dir', empty]);
    assert.deepEqual(counts(r.out), { checked: 0, inputs: 0, skipped: 0 });
    assert.equal(r.status, EXIT_INCOMPLETE, r.out);
  } finally { removeTemp(s.dir); }
});

test('EMPTY SCAN: rebuild-compare with no case selected cannot report success', () => {
  const s = stage('empty-rebuild');
  try {
    // `--case` matching nothing is refused up front; selecting none is what an
    // empty input set looks like here, and it is reachable through the filter.
    const r = node(TOOLS.rebuildCompare, ['--work', join(s.dir, 'w'), '--case', 'no-such-case']);
    assert.notEqual(r.status, EXIT_OK, r.out);
    assert.match(r.out, /no such case/);
  } finally { removeTemp(s.dir); }
});

test('every runner prints the counting line, and the counts add up', () => {
  const s = stage('counting');
  try {
    const v = node(TOOLS.verifyProvenance, ['--public-key', s.publicKey, '--record', s.record]);
    const c = counts(v.out);
    assert.deepEqual(c, { checked: 1, inputs: 1, skipped: 0 });
    assert.equal(c.checked + c.skipped, c.inputs);
  } finally { removeTemp(s.dir); }
});

// ── the tools, end to end ───────────────────────────────────────────────────

test('make-provenance writes a SLSA-shaped statement and a detached signature', () => {
  const s = stage('shape');
  try {
    const rec = JSON.parse(readFileSync(s.record, 'utf8'));
    assert.equal(rec.recordVersion, 'provenance-record-v0');
    assert.equal(rec.statement._type, 'https://in-toto.io/Statement/v0.1');
    assert.equal(rec.statement.predicateType, 'https://slsa.dev/provenance/v0.2');
    assert.equal(rec.statement.subject.length, 1);
    assert.equal(rec.statement.subject[0].name, 'out/app');
    assert.match(rec.statement.predicate.builder.id, /^urn:/);
    assert.equal(rec.statement.predicate.invocation.configSource.digest.sha1, COMMIT);
    assert.ok(rec.statement.predicate.materials.length >= 2);
    assert.match(rec.evidenceDigest, /^[0-9a-f]{64}$/);
    assert.match(rec.contextDigest, /^[0-9a-f]{64}$/);

    assert.ok(existsSync(s.signature));
    const sig = JSON.parse(readFileSync(s.signature, 'utf8'));
    assert.equal(sig.sigVersion, 'detached-sig-v0');
    assert.equal(sig.algorithm, 'ed25519');
    assert.match(sig.keyId, /^[0-9a-f]{64}$/);
  } finally { removeTemp(s.dir); }
});

test('make-provenance refuses to write a record naming a file it could not read', () => {
  const s = stage('missing-subject');
  try {
    const out = join(s.dir, 'records', 'missing.json');
    const r = node(TOOLS.makeProvenance, [
      '--artifact-root', s.dir, '--subject', 'out/not-there', '--pin', s.pin,
      '--commit', COMMIT, '--out', out,
    ]);
    assert.equal(r.status, EXIT_INCOMPLETE, r.out);
    assert.equal(existsSync(out), false, 'no record may be written when a named file was unreadable');
    assert.match(r.out, /no record was written/);
  } finally { removeTemp(s.dir); }
});

test('verify-provenance with everything supplied exits 0 and observes every check', () => {
  const s = stage('clean');
  try {
    const r = node(TOOLS.verifyProvenance, [
      '--public-key', s.publicKey, '--record', s.record,
      '--pin', s.pin, '--expect-commit', COMMIT, '--artifact-root', s.dir, '--strict',
    ]);
    assert.equal(r.status, EXIT_OK, r.out);
    assert.match(r.out, /verdict=ok \(0\)/);
    assert.ok(!/NOT_OBSERVED/.test(r.out), r.out);
  } finally { removeTemp(s.dir); }
});

test('verify-provenance refuses to run without a trust anchor', () => {
  const s = stage('no-key');
  try {
    const r = node(TOOLS.verifyProvenance, ['--record', s.record]);
    assert.equal(r.status, EXIT_INCOMPLETE, r.out);
    assert.match(r.out, /--public-key <file> is required/);
  } finally { removeTemp(s.dir); }
});

test('the commit sha edited on disk fails verification — exit 4', () => {
  const s = stage('tamper-commit');
  try {
    const rec = JSON.parse(readFileSync(s.record, 'utf8'));
    rec.statement.predicate.invocation.configSource.digest.sha1 = fakeCommit('b');
    writeFileSync(s.record, `${JSON.stringify(rec, null, 2)}\n`, 'utf8');
    const r = node(TOOLS.verifyProvenance, ['--public-key', s.publicKey, '--record', s.record]);
    assert.equal(r.status, EXIT_INTEGRITY, r.out);
    assert.match(r.out, /VG-ART-120/);
    assert.match(r.out, /verdict=integrity \(4\)/);
  } finally { removeTemp(s.dir); }
});

test('the toolchain digest edited on disk fails verification — exit 4', () => {
  const s = stage('tamper-toolchain');
  try {
    const rec = JSON.parse(readFileSync(s.record, 'utf8'));
    const m = rec.statement.predicate.materials.find((x) => x.uri === 'urn:vibeguard:material:toolchain-pin');
    m.digest.sha256 = 'f'.repeat(64);
    writeFileSync(s.record, `${JSON.stringify(rec, null, 2)}\n`, 'utf8');
    const r = node(TOOLS.verifyProvenance, ['--public-key', s.publicKey, '--record', s.record, '--pin', s.pin]);
    assert.equal(r.status, EXIT_INTEGRITY, r.out);
    assert.match(r.out, /VG-ART-120/);
    assert.match(r.out, /VG-CFG-030/);
  } finally { removeTemp(s.dir); }
});

test('a record re-signed by a different key is refused — exit 4', () => {
  const s = stage('rogue-key');
  const rogueDir = join(s.dir, 'rogue');
  try {
    assert.equal(node(TOOLS.keygen, ['--dir', rogueDir]).status, EXIT_OK);
    const rs = node(TOOLS.signEvidence, ['--key', join(rogueDir, 'signing-key.pem'), '--record', s.record]);
    assert.equal(rs.status, EXIT_OK, rs.out);
    const r = node(TOOLS.verifyProvenance, ['--public-key', s.publicKey, '--record', s.record]);
    assert.equal(r.status, EXIT_INTEGRITY, r.out);
    assert.match(r.out, /VG-ART-122/);
  } finally { removeTemp(s.dir); }
});

test('an artefact byte flipped under a valid record is a finding — exit 2', () => {
  const s = stage('artefact');
  try {
    writeFileSync(join(s.dir, 'out', 'app'), 'the artefact bytes!\n');
    const r = node(TOOLS.verifyProvenance, [
      '--public-key', s.publicKey, '--record', s.record, '--artifact-root', s.dir,
    ]);
    assert.equal(r.status, EXIT_FINDINGS, r.out);
    assert.match(r.out, /VG-ART-126/);
  } finally { removeTemp(s.dir); }
});

test('--strict turns a check nobody made into exit 3, and the plain run lists it', () => {
  const s = stage('strict');
  try {
    const plain = node(TOOLS.verifyProvenance, ['--public-key', s.publicKey, '--record', s.record]);
    assert.equal(plain.status, EXIT_OK, plain.out);
    assert.match(plain.out, /not-observed=3/);
    assert.match(plain.out, /Those are checks nobody made/);

    const strict = node(TOOLS.verifyProvenance, ['--public-key', s.publicKey, '--record', s.record, '--strict']);
    assert.equal(strict.status, EXIT_INCOMPLETE, strict.out);
  } finally { removeTemp(s.dir); }
});

test('keygen refuses to overwrite a key without --force, and writes no key to the source tree', () => {
  const s = stage('keygen');
  try {
    const again = node(TOOLS.keygen, ['--dir', join(s.dir, 'keys')]);
    assert.equal(again.status, EXIT_INCOMPLETE, again.out);
    assert.match(again.out, /invalidates every/);
    const forced = node(TOOLS.keygen, ['--dir', join(s.dir, 'keys'), '--force']);
    assert.equal(forced.status, EXIT_OK, forced.out);
  } finally { removeTemp(s.dir); }
});

test('sign-evidence --skip-signed names every skip instead of counting it silently', () => {
  const s = stage('skip-named');
  try {
    const r = node(TOOLS.signEvidence, [
      '--key', s.privateKey, '--dir', join(s.dir, 'records'), '--skip-signed',
    ]);
    assert.deepEqual(counts(r.out), { checked: 0, inputs: 1, skipped: 1 });
    // Until 2026-12-23 the line said "already signed", which nobody had looked at.
    assert.match(r.out, /skipped: provenance\.json \(provenance\.sig\.json says it is over this record; it was not verified\)/);
    assert.match(r.out, /No signature was verified/);
    assert.equal(r.status, EXIT_OK, r.out);
  } finally { removeTemp(s.dir); }
});

test('sign-evidence --skip-signed: a signature that is not over the record as it is now is no reason to skip', () => {
  const s = stage('skip-stale');
  try {
    const dir = join(s.dir, 'records');
    const [was, signature] = [s.record, s.signature].map((p) => readFileSync(p, 'utf8'));
    const skip = () => node(TOOLS.signEvidence, ['--key', s.privateKey, '--dir', dir, '--skip-signed']);
    const refused = (why) => {
      const r = skip();
      assert.equal(r.status, EXIT_TOOL_FAILED, `${why}: ${r.out}`);
      assert.match(r.out, /provenance\.json: not skipped: provenance\.sig\.json is not a signature over this record as it is now/, why);
      assert.deepEqual(counts(r.out), { checked: 1, inputs: 1, skipped: 0 });
    };
    writeFileSync(s.record, JSON.stringify({ ...JSON.parse(was), component: 'edited' }));
    refused('the record was edited');
    assert.equal(readFileSync(s.signature, 'utf8'), signature, 'and it is not signed again without being asked');
    writeFileSync(s.record, was);
    writeFileSync(s.signature, '{"sigVersion":"detached-sig-v0"}');
    refused('the signature is empty');
    writeFileSync(s.signature, signature);
    assert.equal(skip().status, EXIT_OK, 'the control');
    // A record that says two things was skipped before anybody read it.
    writeFileSync(s.record, was.replace('{', '{"component":"other",'));
    assert.equal(skip().status, EXIT_INTEGRITY);
  } finally { removeTemp(s.dir); }
});

test('sign-evidence --dir: a file that cannot be signed is refused by name, and the ones after it are signed', () => {
  const s = stage('sign-rest');
  try {
    const dir = join(s.dir, 'some');
    mkdirSync(dir);
    const at = (n) => join(dir, n);
    for (const n of ['a.json', 'c.json']) copyFileSync(s.record, at(n));
    const nested = `${'['.repeat(60000)}${']'.repeat(60000)}`;
    // The first three have no canonical form (interfaces.md section 5), or no room
    // for one on the stack. The others are JSON and no record: they used to be
    // signed, and verify-signature then did not know what they were.
    for (const text of ['{"n":1.5}', '{"0":1}', `{"n":${nested}}`, 'null', '5', '[1]', '"x"']) {
      writeFileSync(at('b.json'), text);
      for (const n of ['a.sig.json', 'b.sig.json', 'c.sig.json']) rmSync(at(n), { force: true });
      const r = node(TOOLS.signEvidence, ['--key', s.privateKey, '--dir', dir]);
      const what = text.slice(0, 20);
      assert.equal(r.status, EXIT_TOOL_FAILED, `${what}: ${r.out}`);
      assert.match(r.out, /^b\.json: not signed: it (has no canonical form|does not hold a JSON object)/m, what);
      assert.deepEqual(counts(r.out), { checked: 3, inputs: 3, skipped: 0 }, what);
      assert.deepEqual(['a', 'b', 'c'].map((n) => existsSync(at(`${n}.sig.json`))), [true, false, true], what);
    }
  } finally { removeTemp(s.dir); }
});

test('sign-evidence does not sign or write through a link', () => {
  const s = stage('sign-link');
  try {
    const far = join(s.dir, 'far');
    mkdirSync(far);
    copyFileSync(s.record, join(far, 'r.json'));
    const linked = join(s.dir, 'linked');
    symlinkSync(far, linked, process.platform === 'win32' ? 'junction' : 'dir');
    const sign = (...argv) => node(TOOLS.signEvidence, ['--key', s.privateKey, ...argv]);
    const refused = sign('--record', join(linked, 'r.json'));
    assert.equal(refused.status, EXIT_TOOL_FAILED, refused.out);
    assert.match(refused.out, /r\.json: not signed: linked, on the path to it or to its signature, is a symbolic link/);
    assert.equal(existsSync(join(far, 'r.sig.json')), false);
    // The caller can say which link is expected, as with verify-signature.
    mkdirSync(join(far, 'sub'));
    copyFileSync(s.record, join(far, 'sub', 'r.json'));
    assert.equal(sign('--record', join(linked, 'sub', 'r.json'), '--link-boundary', join(linked, 'sub')).status, EXIT_OK);
    if (process.platform === 'win32') return; // a file link needs a privilege there
    // A signature that is a link to a file that does not exist yet. The envelope
    // used to be written at the far end of it.
    const target = join(s.dir, 'elsewhere.json');
    copyFileSync(s.record, join(far, 'dangling.json'));
    symlinkSync(target, join(far, 'dangling.sig.json'));
    assert.equal(sign('--record', join(far, 'dangling.json')).status, EXIT_TOOL_FAILED);
    assert.equal(existsSync(target), false);
  } finally { removeTemp(s.dir); }
});

test('verify-provenance: a --fail-on that is no severity stops the run, and does not hide a finding', () => {
  const s = stage('fail-on');
  try {
    writeFileSync(join(s.dir, 'out', 'app'), 'other bytes\n');
    const verify = (...argv) => node(TOOLS.verifyProvenance, ['--public-key', s.publicKey, '--record', s.record, '--artifact-root', s.dir, ...argv]);
    assert.equal(verify().status, EXIT_FINDINGS);
    // Every one of these was "verdict=ok (0)" until 2026-12-23.
    for (const word of ['hihg', 'High', 'toString', '__proto__', 'none']) {
      const r = verify('--fail-on', word);
      assert.equal(r.status, EXIT_INCOMPLETE, `${word}: ${r.out}`);
      assert.match(r.out, /--fail-on ".*" is not one of low, medium, high, critical/);
      assert.doesNotMatch(r.out, /verdict=/);
    }
    assert.equal(verify('--fail-on', 'high').status, EXIT_FINDINGS);
    assert.equal(verify('--fail-on', 'critical').status, EXIT_OK, 'the control: a threshold still is one');
  } finally { removeTemp(s.dir); }
});

test('sign-evidence: an argument nobody would read stops the run, and nothing is signed', () => {
  // `--record dir/*.json` reaches this as several names. The first was signed, the
  // rest were dropped, and the exit code was 0.
  const s = stage('sign-args');
  try {
    const [a, b] = ['a', 'b'].map((n) => join(s.dir, `${n}.json`));
    for (const p of [a, b]) copyFileSync(s.record, p);
    const sign = (...argv) => node(TOOLS.signEvidence, ['--key', s.privateKey, ...argv]);
    for (const argv of [['--record', a, b], ['--record', a, '--skip-signed', b], ['--record', a, '--skip-singed'], ['--record', a, '--record'],
      ['--record', a, '--dir', ''], ['--record', a, '--key', s.privateKey], ['--record', a, '--skip-signed=no']]) {
      const r = sign(...argv);
      assert.equal(r.status, EXIT_INCOMPLETE, `${argv.slice(2).join(' ')}: ${r.out}`);
      assert.equal(existsSync(join(s.dir, 'a.sig.json')), false, argv.slice(2).join(' '));
    }
    // Named one by one, both are signed.
    const both = sign('--record', a, '--record', b);
    assert.equal(both.status, EXIT_OK, both.out);
    assert.deepEqual(counts(both.out), { checked: 2, inputs: 2, skipped: 0 });
    for (const n of ['a.sig.json', 'b.sig.json']) assert.ok(existsSync(join(s.dir, n)), n);
  } finally { removeTemp(s.dir); }
});

test('verify-provenance: the same, and both records are read when both are named', () => {
  const s = stage('verify-args');
  try {
    const bad = join(s.dir, 'records', 'bad.json');
    copyFileSync(s.signature, join(s.dir, 'records', 'bad.sig.json'));
    const record = JSON.parse(readFileSync(s.record, 'utf8'));
    writeFileSync(bad, JSON.stringify({ ...record, component: 'edited' }));
    const verify = (...argv) => node(TOOLS.verifyProvenance, ['--public-key', s.publicKey, '--record', s.record, ...argv]);
    assert.equal(verify().status, EXIT_OK);
    for (const argv of [[bad], ['--strict', bad], ['--strcit'], ['--pin'], ['--expect-commit', COMMIT, '--expect-commit', COMMIT]]) {
      const r = verify(...argv);
      assert.equal(r.status, EXIT_INCOMPLETE, `${argv[0]}: ${r.out}`);
      assert.equal(counts(r.out), null, argv[0]);
    }
    const both = verify('--record', bad);
    assert.equal(both.status, EXIT_INTEGRITY, both.out);
    assert.deepEqual(counts(both.out), { checked: 2, inputs: 2, skipped: 0 });
  } finally { removeTemp(s.dir); }
});

test('--dir: a record under a signature\'s name is signed and checked, and a signature with no record is said', () => {
  // Every `*.sig.json` used to be passed over by its name, without a word.
  const s = stage('sig-names');
  try {
    const dir = join(s.dir, 'set');
    mkdirSync(join(dir, 'nested'), { recursive: true });
    copyFileSync(s.record, join(dir, 'r.sig.json'));
    const sign = () => node(TOOLS.signEvidence, ['--key', s.privateKey, '--dir', dir]);
    const verify = () => node(TOOLS.verifyProvenance, ['--public-key', s.publicKey, '--dir', dir]);
    const signed = sign();
    assert.equal(signed.status, EXIT_OK, signed.out);
    assert.match(signed.out, /signed r\.sig\.json -> r\.sig\.sig\.json/);
    assert.match(signed.out, /not signed, in the same directory: nested/);
    assert.equal(verify().status, EXIT_OK, verify().out);

    copyFileSync(s.signature, join(dir, 'gone.sig.json'));
    const orphan = verify();
    assert.equal(orphan.status, EXIT_INCOMPLETE, orphan.out);
    assert.match(orphan.out, /gone\.sig\.json\n.*no record beside it/);
    assert.deepEqual(counts(orphan.out), { checked: 2, inputs: 2, skipped: 0 });
    assert.match(sign().out, /not signed, in the same directory: gone\.sig\.json \(a signature with no record beside it\), nested/);
  } finally { removeTemp(s.dir); }
});

test('sign-evidence does not write a signature over a file that is not one', () => {
  // The signature of `r.json` goes to `r.sig.json`. A record with that name was
  // replaced by it.
  const s = stage('no-overwrite');
  try {
    const [r, taken] = [join(s.dir, 'r.json'), join(s.dir, 'r.sig.json')];
    copyFileSync(s.record, r);
    copyFileSync(s.record, taken);
    const before = readFileSync(taken, 'utf8');
    for (const extra of [[], ['--skip-signed']]) {
      const run = node(TOOLS.signEvidence, ['--key', s.privateKey, '--record', r, ...extra]);
      assert.equal(run.status, EXIT_TOOL_FAILED, run.out);
      assert.match(run.out, /r\.sig\.json is there and is not a detached signature/);
      assert.equal(readFileSync(taken, 'utf8'), before);
    }
    // A signature is what it may replace.
    copyFileSync(s.signature, taken);
    assert.equal(node(TOOLS.signEvidence, ['--key', s.privateKey, '--record', r]).status, EXIT_OK);
  } finally { removeTemp(s.dir); }
});

test('a name given twice in one object: not signed, and exit 4 in the record or its signature', () => {
  const s = stage('twice');
  try {
    const verify = () => node(TOOLS.verifyProvenance, ['--public-key', s.publicKey, '--record', s.record, '--json']);
    const ids = (r) => JSON.parse(r.stdout.slice(0, r.stdout.lastIndexOf('}') + 1)).results[0].findings.map((f) => f.id);
    for (const [path, id] of [[s.record, ART.SIGNED_OTHER_BYTES], [s.signature, ART.SIGNATURE_MALFORMED]]) {
      const text = readFileSync(path, 'utf8');
      const key = Object.keys(JSON.parse(text))[0];
      writeFileSync(path, text.replace('{', `{ ${JSON.stringify(key)}: "read by a person",`));
      const r = verify();
      assert.equal(r.status, EXIT_INTEGRITY, r.out);
      assert.ok(ids(r).includes(id), `${id}: ${ids(r)}`);
      if (path === s.record) {
        const sign = node(TOOLS.signEvidence, ['--key', s.privateKey, '--record', path]);
        assert.equal(sign.status, EXIT_INTEGRITY, sign.out);
        assert.match(sign.out, /not signed/);
      }
      writeFileSync(path, text);
      assert.equal(verify().status, EXIT_OK, 'put back');
    }
  } finally { removeTemp(s.dir); }
});

test('every tool acts when it is started through a linked directory', () => {
  const dir = makeTemp('linked');
  try {
    const link = join(dir, 'tools');
    symlinkSync(dirname(TOOLS.keygen), link, process.platform === 'win32' ? 'junction' : 'dir');
    // With no arguments every one of them refuses. An exit 0 would mean it never ran.
    for (const tool of Object.values(TOOLS)) {
      const direct = node(tool, ['--record']);
      const linked = node(join(link, basename(tool)), ['--record']);
      assert.notEqual(direct.status, EXIT_OK, basename(tool));
      assert.equal(linked.status, direct.status, basename(tool));
    }
  } finally { removeTemp(dir); }
});

test('rebuild-compare fails rather than skips when the compiler is absent', () => {
  const s = stage('no-compiler');
  try {
    const env = { ...process.env };
    delete env.PROVENANCE_ALLOW_MISSING_TOOLS;
    const r = node(TOOLS.rebuildCompare, ['--work', join(s.dir, 'w'), '--cc', 'clang-does-not-exist-18'], { env });
    assert.equal(r.status, EXIT_INCOMPLETE, r.out);
    assert.match(r.out, /That is a failure, not a skip/);
  } finally { removeTemp(s.dir); }
});

test('rebuild-compare turns that into a NAMED skip only when the environment authorises it', () => {
  const s = stage('authorised-skip');
  try {
    const r = node(TOOLS.rebuildCompare, [
      '--work', join(s.dir, 'w'), '--cc', 'clang-does-not-exist-18', '--case', 'same-path-clean',
    ], { env: { ...process.env, PROVENANCE_ALLOW_MISSING_TOOLS: '1' } });
    assert.deepEqual(counts(r.out), { checked: 0, inputs: 1, skipped: 1 });
    assert.match(r.out, /skipped: same-path-clean \(clang-does-not-exist-18 is not installed/);
  } finally { removeTemp(s.dir); }
});
