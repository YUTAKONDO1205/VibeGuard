// verify-signature: the signature on the kinds of record in the README's table.
//
// NO KEY IS CHECKED IN. Each test makes one in a temporary directory.
//
// The last test is the whole chain with a real compiler: build, sign, check the
// signature, check the record against the file it names. It is the command
// sequence in ../README.md, run.

import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { evidenceDigest } from '../../evidence/canon.mjs';
import { DETACHED_SIGNATURE_VERSION } from '../../evidence/record-files.mjs';
import { generateSigningKeyPair } from '../lib/keys.mjs';
import { buildProvenanceRecord } from '../lib/record.mjs';
import { contextDigest, signRecord, SIG_VERSION } from '../lib/signing.mjs';
import { buildStatement } from '../lib/statement.mjs';
import { ART } from '../lib/verify-core.mjs';
import { recordKind, verifySigned } from '../lib/verify-signed.mjs';
import { fakeCommit, makeTemp, PROVENANCE_DIR, removeTemp, TOOLS } from './helpers.mjs';

const COMPILER = resolve(PROVENANCE_DIR, '..');
const VERIFY = join(COMPILER, 'evidence', 'verify.mjs');
const RECORDED = join(COMPILER, 'driver', 'test', 'recorded', 'two-object-build');
const DRIVER_RECORD = 'driver-a06199bc3789f959.json';
const BUNDLE = join(COMPILER, 'evidence', 'testdata', 'bundles', 'v1-balanced');
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const write = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');

function node(tool, argv, opts = {}) {
  const r = spawnSync(process.execPath, [tool, ...argv], { encoding: 'utf8', ...opts });
  return { status: r.status, stdout: r.stdout ?? '', out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

function keys(dir, name = 'keys') {
  const r = node(TOOLS.keygen, ['--dir', join(dir, name)]);
  assert.equal(r.status, 0, r.out);
  return { publicKey: join(dir, name, 'signing-key.pub.pem'), privateKey: join(dir, name, 'signing-key.pem') };
}

/** The recorded driver record, copied and signed by the real signer. */
function stage(t, label) {
  const dir = makeTemp(label);
  t.after(() => removeTemp(dir));
  const k = keys(dir);
  const record = join(dir, DRIVER_RECORD);
  copyFileSync(join(RECORDED, DRIVER_RECORD), record);
  const s = node(TOOLS.signEvidence, ['--key', k.privateKey, '--record', record]);
  assert.equal(s.status, 0, s.out);
  const signature = record.replace(/\.json$/, '.sig.json');
  return { dir, ...k, record, signature, verify: (...extra) => node(TOOLS.verifySignature, ['--public-key', k.publicKey, '--record', record, ...extra]) };
}

/** Sign in memory, edit, and check: `[name, state]` for every check, the ids, and the kind. */
function check(record, edit = () => {}) {
  const pair = generateSigningKeyPair();
  const envelope = signRecord({ record, privateKey: pair.privateKey, publicKey: pair.publicKey });
  const after = JSON.parse(JSON.stringify(record));
  edit(after);
  const r = verifySigned({ record: after, envelope, trustedPublicKey: pair.publicKey });
  return { ...r, ids: r.findings.map((f) => f.id), state: Object.fromEntries(r.checks.map((c) => [c.name, c.state])) };
}

const sealed = (record) => ({ ...record, evidenceDigest: evidenceDigest(record) });

// ── a driver record, through the command line ───────────────────────────────

test('a signed driver record verifies, and its context is named as not covered', (t) => {
  const s = stage(t, 'ok');
  const r = s.verify();
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /PRESENT +record-kind - driver record/);
  assert.match(r.out, /PRESENT +self-digest/);
  assert.match(r.out, /NOT_OBSERVED +context - this driver record's context subtree is not covered by its signature/);
  assert.match(r.out, /not covered or not checked: 1/);
  assert.match(r.out, /It does not say the record is true/);
  assert.match(r.out, /inputs=1 checked=1 skipped=0/);

  const strict = s.verify('--strict');
  assert.equal(strict.status, 3, strict.out);
});

test('verify-provenance still refuses the same record: its rule did not move', (t) => {
  const s = stage(t, 'prov');
  const r = node(TOOLS.verifyProvenance, ['--public-key', s.publicKey, '--record', s.record]);
  assert.notEqual(r.status, 0, r.out);
});

test('without a trusted key there is nothing to check against, so exit 3', (t) => {
  const s = stage(t, 'nokey');
  for (const argv of [['--record', s.record], ['--record', s.record, '--public-key'], ['--record', s.record, '--public-key', join(s.dir, 'nope.pem')]]) {
    const r = node(TOOLS.verifySignature, argv);
    assert.equal(r.status, 3, r.out);
    assert.match(r.out, argv.length === 4 ? /cannot use that public key/ : /--public-key <file> is required/);
    assert.doesNotMatch(r.out, /PRESENT +signature /);
  }
});

test('a signed field edited afterwards is exit 4, sealed again or not', (t) => {
  const s = stage(t, 'edit');
  const record = json(s.record);
  record.exitCode = 2;
  write(s.record, record);
  const plain = s.verify('--json');
  assert.equal(plain.status, 4, plain.out);
  assert.deepEqual(JSON.parse(plain.stdout).results[0].findings.map((f) => f.id),
    [ART.SIGNED_OTHER_BYTES, ART.SIGNATURE_INVALID, ART.EVIDENCE_DIGEST_MISMATCH]);

  // Sealed again, the record agrees with itself. Only the signature objects.
  write(s.record, sealed(record));
  const again = s.verify('--json');
  assert.equal(again.status, 4, again.out);
  assert.deepEqual(JSON.parse(again.stdout).results[0].findings.map((f) => f.id), [ART.SIGNED_OTHER_BYTES, ART.SIGNATURE_INVALID]);
});

test('context edited afterwards still verifies, which is why it is never reported as intact', (t) => {
  const s = stage(t, 'context');
  const record = json(s.record);
  record.context = { host: { platform: 'somewhere else' } };
  write(s.record, record);
  const r = s.verify();
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /NOT_OBSERVED +context/);
  assert.equal(s.verify('--strict').status, 3);
});

test('context taken out afterwards is not covered either, and --strict still says so', (t) => {
  // Deleting it used to turn NOT_OBSERVED into "the record has no context", and
  // --strict from exit 3 into exit 0. Nothing in the signed bytes says that the
  // record ever had one.
  const s = stage(t, 'context-gone');
  const record = json(s.record);
  delete record.context;
  write(s.record, record);
  const r = s.verify();
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /NOT_OBSERVED +context - this driver record has no context, and its signature cannot say whether one was taken out/);
  assert.equal(s.verify('--strict').status, 3);
});

test('a name given twice in one object is exit 4: the signature covers only the last', (t) => {
  const s = stage(t, 'twice');
  const text = readFileSync(s.record, 'utf8');
  for (const added of ['"exitCode": 2, "findings": [{"severity": "critical"}],', '"context": {"host": {}},']) {
    writeFileSync(s.record, text.replace('{', `{ ${added}`), 'utf8');
    const r = s.verify('--json');
    assert.equal(r.status, 4, r.out);
    assert.deepEqual(JSON.parse(r.stdout).results[0].findings.map((f) => f.id), [ART.SIGNED_OTHER_BYTES]);
  }
  writeFileSync(s.record, text, 'utf8');
  const envelope = readFileSync(s.signature, 'utf8');
  writeFileSync(s.signature, envelope.replace('{', '{ "sigVersion": "read by a person",'), 'utf8');
  const r = s.verify('--json');
  assert.equal(r.status, 4, r.out);
  assert.deepEqual(JSON.parse(r.stdout).results[0].findings.map((f) => f.id), [ART.SIGNATURE_MALFORMED]);
});

test('a record that has no canonical form is exit 4, never a pass', (t) => {
  const s = stage(t, 'canonical');
  const record = json(s.record);
  record.build.artifacts[0].bytes += 0.5;
  write(s.record, record);
  const r = s.verify('--json');
  assert.equal(r.status, 4, r.out);
  assert.deepEqual(JSON.parse(r.stdout).results[0].findings.map((f) => f.id), [ART.SIGNED_OTHER_BYTES]);
});

test("an envelope whose own key is not the one its keyId names is exit 4", (t) => {
  const s = stage(t, 'embedded');
  const other = keys(s.dir, 'other');
  const twin = join(s.dir, 'twin.json');
  copyFileSync(s.record, twin);
  assert.equal(node(TOOLS.signEvidence, ['--key', other.privateKey, '--record', twin]).status, 0);
  // The signature and the keyId are the trusted key's. Only the embedded key is not.
  write(s.signature, { ...json(s.signature), publicKey: json(join(s.dir, 'twin.sig.json')).publicKey });
  const r = s.verify('--json');
  assert.equal(r.status, 4, r.out);
  assert.deepEqual(JSON.parse(r.stdout).results[0].findings.map((f) => f.id), [ART.SIGNATURE_MALFORMED]);
});

test('evidenceDigest is outside the signed bytes, so it is re-derived', (t) => {
  const s = stage(t, 'digest');
  const record = json(s.record);
  record.evidenceDigest = 'f'.repeat(64);
  write(s.record, record);
  const r = s.verify('--json');
  assert.equal(r.status, 4, r.out);
  assert.deepEqual(JSON.parse(r.stdout).results[0].findings.map((f) => f.id), [ART.EVIDENCE_DIGEST_MISMATCH]);
});

test('evidenceDigest taken out is not checked, and one that is no digest is exit 4', (t) => {
  // Both were "verdict=ok (0)" until 2026-12-23: it is outside the signed bytes, so
  // removing it needs no key.
  const s = stage(t, 'nodigest');
  const record = json(s.record);
  delete record.evidenceDigest;
  write(s.record, record);
  const gone = s.verify();
  assert.equal(gone.status, 3, gone.out);
  assert.match(gone.out, /NOT_OBSERVED +self-digest - the driver record has no evidenceDigest\. Every one is written with it/);
  for (const junk of [5, null, ['a'], '']) {
    write(s.record, { ...record, evidenceDigest: junk });
    const r = s.verify('--json');
    assert.equal(r.status, 4, `${JSON.stringify(junk)}: ${r.out}`);
    assert.deepEqual(JSON.parse(r.stdout).results[0].findings.map((f) => f.id), [ART.EVIDENCE_DIGEST_MISMATCH]);
  }
});

test('what the envelope says beside the signature is held against the record, or named as unsigned', (t) => {
  const s = stage(t, 'claims');
  const envelope = json(s.signature);
  const edited = (edit) => {
    const e = JSON.parse(JSON.stringify(envelope));
    edit(e);
    write(s.signature, e);
    const r = s.verify('--json');
    const [one] = JSON.parse(r.stdout).results;
    return { status: r.status, ids: one.findings.map((f) => f.id), extras: one.checks.find((c) => c.name === 'envelope-extras')?.detail ?? null };
  };
  assert.deepEqual(edited(() => {}), { status: 0, ids: [], extras: null });
  const wrong = {
    'payload.bytes': (e) => { e.payload.bytes += 1; },
    'payload.bytes gone': (e) => { delete e.payload.bytes; },
    'subject.evidenceDigest': (e) => { e.subject.evidenceDigest = '0'.repeat(64); },
    // `Buffer.from(s, 'base64')` skips what is not base64, so these verified.
    'signature with other characters in it': (e) => { e.signature = `${e.signature.slice(0, 8)} !approved! ${e.signature.slice(8)}`; },
    'publicKey with other characters in it': (e) => { e.publicKey = `${e.publicKey}\n`; },
  };
  for (const [name, edit] of Object.entries(wrong)) assert.deepEqual(edited(edit), { status: 4, ids: [ART.SIGNATURE_MALFORMED], extras: null }, name);

  const unsigned = {
    approvedBy: (e) => { e.approvedBy = 'somebody'; },
    'payload.note': (e) => { e.payload.note = 'x'; },
    'subject.file ("other.json")': (e) => { e.subject.file = 'other.json'; },
    'subject.file (null)': (e) => { delete e.subject; },
  };
  for (const [name, edit] of Object.entries(unsigned)) {
    const r = edited(edit);
    assert.deepEqual([r.status, r.ids], [0, []], name);
    assert.ok(r.extras.includes(`no signature covers ${name} in the signature file`), `${name}: ${r.extras}`);
  }
  // And --strict, which asks for everything to be covered, says 3. The recorded
  // driver record is 3 there already, for its context.
  edited(unsigned.approvedBy);
  assert.match(s.verify().out, /NOT_OBSERVED +envelope-extras/);
});

test("another key's signature is exit 4, even when the envelope carries that key", (t) => {
  const s = stage(t, 'otherkey');
  const other = keys(s.dir, 'other');
  // The forger signs properly with their own key and ships it in the envelope.
  assert.equal(node(TOOLS.signEvidence, ['--key', other.privateKey, '--record', s.record]).status, 0);
  const r = s.verify('--json');
  assert.equal(r.status, 4, r.out);
  assert.ok(JSON.parse(r.stdout).results[0].findings.some((f) => f.id === ART.UNTRUSTED_KEY));
  assert.equal(node(TOOLS.verifySignature, ['--public-key', other.publicKey, '--record', s.record]).status, 0, 'the control: that key does verify it');

  // Relabelled with the trusted key's id, the signature itself fails.
  const envelope = json(s.signature);
  envelope.keyId = JSON.parse(r.stdout).results[0].checks.find((c) => c.name === 'trusted-key').detail.match(/trusted key is (\S+)/)[1];
  delete envelope.publicKey;
  write(s.signature, envelope);
  const relabelled = s.verify('--json');
  assert.equal(relabelled.status, 4, relabelled.out);
});

test('a missing, unreadable or malformed signature is never a pass', (t) => {
  const s = stage(t, 'nosig');
  const envelope = json(s.signature);
  write(s.signature, { ...envelope, algorithm: 'none' });
  assert.equal(s.verify().status, 4, 'an algorithm this does not know');
  writeFileSync(s.signature, '{', 'utf8');
  assert.equal(s.verify().status, 3, 'not JSON');
  renameSync(s.signature, join(s.dir, 'moved.txt'));
  const gone = s.verify();
  assert.equal(gone.status, 3, 'not there');
  assert.match(gone.out, /detached signature/);
  assert.match(gone.out, /inputs=1 checked=0 skipped=1\n {2}skipped: driver-a06199bc3789f959\.json/);
  write(join(s.dir, 'elsewhere.json'), envelope);
  assert.equal(s.verify('--sig', join(s.dir, 'elsewhere.json')).status, 0, '--sig names it');
});

test('a misspelled option, an empty directory and --sig with a directory are exit 3', (t) => {
  const s = stage(t, 'argv');
  assert.equal(s.verify('--strcit').status, 3);
  assert.equal(s.verify('--sig').status, 3);
  mkdirSync(join(s.dir, 'empty'));
  const empty = (...extra) => node(TOOLS.verifySignature, ['--public-key', s.publicKey, '--dir', join(s.dir, 'empty'), ...extra]);
  assert.equal(empty().status, 3);
  assert.match(empty().out, /inputs=0 checked=0 skipped=0/);
  assert.equal(empty('--allow-empty').status, 0);
  assert.equal(node(TOOLS.verifySignature, ['--public-key', s.publicKey]).status, 3);
  assert.equal(node(TOOLS.verifySignature, ['--public-key', s.publicKey, '--dir', join(s.dir, 'nope')]).status, 3);
});

test('an argument nobody would read stops the run before anything is checked', (t) => {
  // `--record dir/*.json` reaches this as several names. The first was checked
  // and the rest were dropped, so an edited record on the same line was exit 0.
  const s = stage(t, 'args');
  const bad = join(s.dir, 'bad.json');
  write(bad, { ...json(s.record), exitCode: 2 });
  copyFileSync(s.signature, join(s.dir, 'bad.sig.json'));
  const forms = [
    [bad], ['--strict', bad], ['--json', bad], ['--allow-empty', bad], ['-strict'], ['--strict=false'],
    ['--record', ''], ['--record'], ['--dir'], ['--dir', ''], ['--public-key', s.publicKey], ['--sig', s.signature, '--sig', s.signature],
  ];
  for (const extra of forms) {
    const r = s.verify(...extra);
    assert.equal(r.status, 3, `${extra.join(' ')}: ${r.out}`);
    assert.doesNotMatch(r.out, /PRESENT|verdict=/, extra.join(' '));
  }
  // Named one by one, both are read and the edited one decides.
  const both = s.verify('--record', bad);
  assert.equal(both.status, 4, both.out);
  assert.match(both.out, /inputs=2 checked=2 skipped=0/);
});

test('--dir: a signature whose record is gone, and a record under a signature\'s name, are not passed over', (t) => {
  assert.equal(DETACHED_SIGNATURE_VERSION, SIG_VERSION, 'two copies of one word');
  const s = stage(t, 'orphan');
  const dir = join(s.dir, 'records');
  const add = (name, from) => copyFileSync(from, join(dir, name));
  const verify = () => node(TOOLS.verifySignature, ['--public-key', s.publicKey, '--dir', dir]);
  mkdirSync(join(dir, 'nested'), { recursive: true });
  add('a.json', s.record);
  add('a.sig.json', s.signature);
  assert.equal(verify().status, 0, verify().out);
  assert.match(verify().out, /not read, in the same directory: nested/);

  add('b.sig.json', s.signature);
  assert.equal(verify().status, 3, verify().out);
  assert.match(verify().out, /b\.sig\.json\n.*no record beside it[\s\S]*inputs=2 checked=1 skipped=1/);

  // A directory with the name, or a file with no ending, is not read by --dir. Each
  // of them used to count as the record, and the run was exit 0 (2026-12-23).
  mkdirSync(join(dir, 'b'));
  assert.equal(verify().status, 3, verify().out);
  rmSync(join(dir, 'b'), { recursive: true });
  add('b', s.record);
  assert.equal(verify().status, 3, verify().out);
  assert.equal(node(TOOLS.verifySignature, ['--public-key', s.publicKey, '--record', join(dir, 'b')]).status, 0, 'named, it is read');
  rmSync(join(dir, 'b'));

  rmSync(join(dir, 'b.sig.json'));
  add('b.sig.json', s.record);
  assert.equal(verify().status, 3, verify().out);
  assert.match(verify().out, /inputs=2 checked=1 skipped=1/);
});

test('a record or a signature reached through a link is not read, as in verify.mjs', (t) => {
  const s = stage(t, 'link');
  const far = join(s.dir, 'far');
  mkdirSync(join(s.dir, 'dir'));
  mkdirSync(far);
  copyFileSync(s.record, join(far, 'r.json'));
  copyFileSync(s.signature, join(far, 'r.sig.json'));
  // A directory link, which every platform here can make.
  const linked = join(s.dir, 'linked');
  symlinkSync(far, linked, process.platform === 'win32' ? 'junction' : 'dir');
  const verify = (...argv) => node(TOOLS.verifySignature, ['--public-key', s.publicKey, ...argv]);
  for (const argv of [['--dir', linked], ['--record', join(linked, 'r.json')], ['--record', s.record, '--sig', join(linked, 'r.sig.json')]]) {
    const r = verify(...argv);
    assert.equal(r.status, 3, r.out);
    assert.match(r.out, /was not read: linked, on the path to it, is a symbolic link/);
  }
  assert.equal(verify('--dir', far).status, 0, 'the control: the same files without the link');
  // The caller can say which link is expected, as with verify.mjs.
  mkdirSync(join(far, 'sub'));
  renameSync(join(far, 'r.json'), join(far, 'sub', 'r.json'));
  renameSync(join(far, 'r.sig.json'), join(far, 'sub', 'r.sig.json'));
  assert.equal(verify('--dir', join(linked, 'sub'), '--link-boundary', join(linked, 'sub')).status, 0);
});

test('--dir: one bad record among good ones decides the exit code', (t) => {
  const s = stage(t, 'dir');
  const dir = join(s.dir, 'records');
  mkdirSync(dir);
  for (const n of readdirSync(RECORDED).filter((f) => f.endsWith('.json'))) copyFileSync(join(RECORDED, n), join(dir, n));
  assert.equal(node(TOOLS.signEvidence, ['--key', s.privateKey, '--dir', dir]).status, 0);
  const all = () => node(TOOLS.verifySignature, ['--public-key', s.publicKey, '--dir', dir]);
  assert.equal(all().status, 0, all().out);
  assert.match(all().out, /inputs=3 checked=3/);

  write(join(dir, 'unsigned.json'), json(s.record));
  assert.equal(all().status, 3, 'a record with no signature');
  const edited = json(join(dir, DRIVER_RECORD));
  edited.mode = 'c++';
  write(join(dir, DRIVER_RECORD), edited);
  assert.equal(all().status, 4, 'integrity outranks incomplete');
});

// ── every kind sign-evidence can sign ───────────────────────────────────────

const driver = () => json(join(RECORDED, DRIVER_RECORD));
const manifest = () => {
  const binds = { evidenceDigest: 'a'.repeat(64) };
  const m = { schemaVersion: 'evidence-bundle-v0', evidenceDigest: binds.evidenceDigest, binds, files: [], context: { generatedAt: 'x' } };
  m.contextDigest = contextDigest(m.context);
  return { ...m, bundleDigest: evidenceDigest(m) };
};
const provenance = () => buildProvenanceRecord({
  statement: buildStatement({
    commitSha: fakeCommit('a'),
    environment: { arch: 'x64', platform: 'linux', sourceDateEpoch: 1700000000 },
    materials: [],
    parameters: { cflags: '-O2' },
    subjects: [{ name: 'app', sha256: 'b'.repeat(64) }],
    toolchainDigest: 'd'.repeat(64),
  }),
  toolchain: { clang: '18.1.3', digest: 'd'.repeat(64), packages: [] },
});
const KINDS = {
  'provenance record': provenance,
  'driver record': driver,
  'link record': () => sealed({ recordVersion: 'link-v0', component: 'link-wrapper', exitCode: 0, context: { at: 'x' } }),
  'evidence record': () => json(join(BUNDLE, 'evidence.json')),
  'measurement record': () => sealed({ schemaVersion: 'measurement-v0', observations: [], context: { at: 'x' } }),
  'wipe-pin record': () => sealed({ schemaVersion: 'wipe-pin-v3', component: 'WipePin', pinnedCount: 1, context: { at: 'x' } }),
  'bundle manifest': manifest,
};

// These two sign a digest of their context. Nothing else here does.
const COMMITS_TO_CONTEXT = ['provenance record', 'bundle manifest'];

for (const [name, make] of Object.entries(KINDS)) {
  const committed = COMMITS_TO_CONTEXT.includes(name);
  test(`${name}: signed and intact, tampered, and what its signature leaves out`, () => {
    const intact = check(make());
    assert.equal(intact.kind, name);
    assert.deepEqual(intact.ids, []);
    assert.equal(intact.incomplete, false);
    assert.equal(intact.state.signature, 'PRESENT');
    assert.equal(intact.state['self-digest'], 'PRESENT');
    assert.equal(intact.state.context, committed ? 'PRESENT' : 'NOT_OBSERVED');

    const tampered = check(make(), (r) => { r.added = 1; });
    assert.ok(tampered.ids.includes(ART.SIGNED_OTHER_BYTES) && tampered.ids.includes(ART.SIGNATURE_INVALID), tampered.ids.join());

    const context = check(make(), (r) => { r.context = { at: 'y' }; });
    assert.deepEqual(context.ids, committed ? [ART.CONTEXT_ALTERED] : []);

    const stripped = check(make(), (r) => { delete r.context; });
    assert.deepEqual(stripped.ids, committed ? [ART.CONTEXT_ALTERED] : []);
    assert.equal(stripped.state.context, committed ? 'ABSENT' : 'NOT_OBSERVED');
  });
}

test('the older versions of a kind are that kind', () => {
  const kindOf = (r) => check(r).kind;
  assert.equal(kindOf(sealed({ schemaVersion: 'wipe-pin-v2' })), 'wipe-pin record');
  assert.equal(kindOf(json(join(COMPILER, 'evidence', 'testdata', 'bundles', 'v0-complete', 'evidence.json'))), 'evidence record');
});

test('a manifest: the unsigned evidenceDigest is held against the signed copy', () => {
  assert.equal(check(manifest()).state['bound-record'], 'PRESENT');
  const swapped = check(manifest(), (m) => { m.evidenceDigest = 'b'.repeat(64); });
  assert.deepEqual(swapped.ids, [ART.EVIDENCE_DIGEST_MISMATCH]);
  assert.equal(swapped.state['bound-record'], 'ABSENT');
  // The toolchain-side bundles carry no `binds`. The signature then says nothing
  // about which record they hold, and that is what is reported.
  const bare = check({ schemaVersion: 'evidence-bundle-v0', evidenceDigest: 'a'.repeat(64) });
  assert.equal(bare.state['bound-record'], 'NOT_OBSERVED');
  assert.equal(bare.state['self-digest'], 'NOT_OBSERVED');
  // Its own digest is inside the signed bytes, unlike a record's. One that was
  // never there is a fact about the manifest, and one taken out breaks the signature.
  assert.equal(bare.incomplete, false);
  assert.deepEqual(check(manifest(), (m) => { delete m.bundleDigest; }).ids, [ART.SIGNED_OTHER_BYTES, ART.SIGNATURE_INVALID]);
});

test('a record signed with no context is not said to be whole; one that committed to it and dropped it is altered', () => {
  // The signature is the same whether the record had one or not, so the answer is too.
  const none = driver();
  delete none.context;
  assert.equal(check(none).state.context, 'NOT_OBSERVED');
  const dropped = check(manifest(), (m) => { delete m.context; });
  assert.deepEqual(dropped.ids, [ART.CONTEXT_ALTERED]);
});

test('a kind this does not know is incomplete, and tampering with it is still found', () => {
  const unknown = [
    { hello: 1 },
    { ...driver(), recordVersion: 'compiler-evidence-v1' },
    { ...driver(), schemaVersion: 'evidence-v0' },
    { schemaVersion: 'wipe-pin-v4' },
    { schemaVersion: 'evidence-bundle-v1' },
    { schemaVersion: 'evidence-v2' },
  ];
  for (const record of unknown) {
    const r = check(record);
    assert.equal(r.kind, null, JSON.stringify(record).slice(0, 60));
    assert.equal(r.incomplete, true);
    assert.equal(r.state['record-kind'], 'NOT_OBSERVED');
    assert.equal(r.state.signature, 'PRESENT');
    assert.ok(check(record, (x) => { x.added = 1; }).ids.includes(ART.SIGNATURE_INVALID));
  }
  for (const junk of [null, [], 'x']) assert.equal(recordKind(junk), null);
});

test('an unknown kind is exit 3 at the command line, and 4 when it was edited', (t) => {
  const s = stage(t, 'unknown');
  const path = join(s.dir, 'other.json');
  write(path, { hello: 1 });
  assert.equal(node(TOOLS.signEvidence, ['--key', s.privateKey, '--record', path]).status, 0);
  const verify = () => node(TOOLS.verifySignature, ['--public-key', s.publicKey, '--record', path]);
  assert.equal(verify().status, 3, verify().out);
  write(path, { hello: 2 });
  assert.equal(verify().status, 4);
});

test('a __proto__ key cannot be added to a signed record unnoticed', () => {
  const pair = generateSigningKeyPair();
  const record = driver();
  const envelope = signRecord({ record, privateKey: pair.privateKey, publicKey: pair.publicKey });
  const text = JSON.stringify(record).replace('"checks":{', '"checks":{"__proto__":{"complete":true},');
  const r = verifySigned({ record: JSON.parse(text), envelope, trustedPublicKey: pair.publicKey });
  assert.ok(r.findings.some((f) => f.id === ART.SIGNATURE_INVALID));
});

test('a bundle: sign the manifest beside the bundle, check it with --sig, and the bundle still verifies', (t) => {
  const s = stage(t, 'bundle');
  const dir = join(s.dir, 'bundle');
  cpSync(BUNDLE, dir, { recursive: true });
  const path = join(dir, 'manifest.json');
  assert.equal(node(TOOLS.signEvidence, ['--key', s.privateKey, '--record', path]).status, 0);
  renameSync(join(dir, 'manifest.sig.json'), join(s.dir, 'bundle.sig.json'));
  const r = node(TOOLS.verifySignature, ['--public-key', s.publicKey, '--record', path, '--sig', join(s.dir, 'bundle.sig.json')]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /PRESENT +record-kind - bundle manifest/);
  // The signature is outside the bundle, so the bundle is what it was: this one
  // has cells nobody observed (exit 3) and no finding. With the signature inside
  // it, the bundle holds a file that is not part of it.
  const bundle = () => { const v = node(VERIFY, ['--bundle', dir, '--json']); return { status: v.status, ids: JSON.parse(v.stdout)[0].findings.map((f) => f.id) }; };
  assert.deepEqual(bundle(), { status: 3, ids: [] });
  cpSync(join(s.dir, 'bundle.sig.json'), join(dir, 'manifest.sig.json'));
  assert.deepEqual(bundle(), { status: 2, ids: ['VG-ART-086'] });
});

// ── the chain ───────────────────────────────────────────────────────────────

function toolchainSkipReason() {
  if (process.platform !== 'linux') return `needs a linux toolchain; this is ${process.platform}`;
  // `undefined` and not `null`: node 18 skips on `{ skip: null }`.
  return spawnSync('clang-18', ['--version']).status === 0 ? undefined : 'clang-18 is not on PATH';
}

test('END TO END: a real build, its record signed, the signature checked, the record checked against its object', { skip: toolchainSkipReason() }, (t) => {
  const dir = makeTemp('chain');
  t.after(() => removeTemp(dir));
  const src = join(dir, 'src');
  mkdirSync(src);
  writeFileSync(join(src, 'wipe.c'), '#include <string.h>\nint use(char *);\nint f(void) { char b[32]; int r = use(b); memset(b, 0, sizeof b); return r; }\n', 'utf8');
  write(join(src, '.vgpolicy.json'), {
    policyVersion: 'policy-v0',
    failOn: 'high',
    verification: { failOnIncomplete: true },
    toolchain: { pin: 'toolchain.pin.json', requireDigestMatch: true, allowedPassPlugins: [], allowedFrontendPlugins: [] },
    flags: { optLevels: ['-O2'] },
    evidence: { out: '../evidence' },
  });
  // --cxx clang-18: by default the pin also names clang++-18 with a package
  // version, and the driver has no package of that name to ask.
  const pin = node(join(COMPILER, 'driver', 'tools', 'make-pin.mjs'), ['--cxx', 'clang-18', '--out', join(src, 'toolchain.pin.json')]);
  assert.equal(pin.status, 0, pin.out);

  // 1. Build.
  const build = node(join(COMPILER, 'driver', 'cli', 'vgcc.mjs'), ['-O2', '-c', 'wipe.c', '-o', 'wipe.o'], { cwd: src });
  assert.equal(build.status, 0, build.out);
  const records = join(dir, 'evidence', 'driver');
  const [name, ...rest] = readdirSync(records);
  assert.deepEqual(rest, []);
  // 2. Sign.
  const k = keys(dir);
  assert.equal(node(TOOLS.signEvidence, ['--key', k.privateKey, '--dir', records]).status, 0);
  // 3. Who asserted it. 4. Whether the files are the ones it names.
  const signature = () => node(TOOLS.verifySignature, ['--public-key', k.publicKey, '--dir', records]);
  const files = () => node(VERIFY, ['--driver-records', records, '--root', src]);
  assert.equal(signature().status, 0, signature().out);
  assert.equal(files().status, 0, files().out);
  assert.match(files().out, /VERIFIED_CLEAN .*artefacts=1\/1/);

  // The object changed after the build: the record is still the signed one, and
  // the file is not the one it describes. Each step sees its own half.
  const object = readFileSync(join(src, 'wipe.o'));
  writeFileSync(join(src, 'wipe.o'), Buffer.concat([object, Buffer.from([0])]));
  assert.equal(signature().status, 0);
  assert.equal(files().status, 2);

  // The record rewritten to match, sealed again and filed under its new digest:
  // now it is the files that agree, and only the signature objects.
  const path = join(records, name);
  const forged = json(path);
  forged.build.artifacts[0].bytes += 1;
  forged.build.artifacts[0].sha256 = execFileSync('sha256sum', [join(src, 'wipe.o')], { encoding: 'utf8' }).slice(0, 64);
  const resealed = sealed(forged);
  const renamed = `driver-${resealed.evidenceDigest.slice(0, 16)}`;
  write(path, resealed);
  renameSync(path, join(records, `${renamed}.json`));
  renameSync(path.replace(/\.json$/, '.sig.json'), join(records, `${renamed}.sig.json`));
  assert.equal(files().status, 0, files().out);
  assert.equal(signature().status, 4);
});
