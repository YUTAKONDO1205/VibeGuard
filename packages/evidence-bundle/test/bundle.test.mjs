import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  ARTIFACT_DIR,
  BUNDLE_SCHEMA_VERSION,
  BundleError,
  EVIDENCE_FILE,
  MANIFEST_FILE,
  contextDigestOf,
  sealRecord,
  writeBundle,
} from '../src/bundle.mjs';
import { canonicalTextRaw, digestExcludingSelf, evidenceDigest } from '../src/canon.mjs';
import { ARTIFACT_BYTES, FIXED_CONTEXT, buildFixtureBundle, demoRecord, scratchDir } from './_fixture.mjs';

const sha256 = (b) => createHash('sha256').update(b).digest('hex');

test('a bundle has the layout the verifier expects', () => {
  const built = buildFixtureBundle();
  try {
    assert.ok(existsSync(join(built.bundleDir, EVIDENCE_FILE)));
    assert.ok(existsSync(join(built.bundleDir, MANIFEST_FILE)));
    assert.ok(existsSync(join(built.bundleDir, ARTIFACT_DIR, 'wipe.o')));
  } finally {
    built.scratch.dispose();
  }
});

test('the record seals itself and names the artefact it describes', () => {
  const built = buildFixtureBundle();
  try {
    const record = JSON.parse(readFileSync(join(built.bundleDir, EVIDENCE_FILE), 'utf8'));
    assert.equal(record.evidenceDigest, evidenceDigest(record));
    assert.equal(record.artifact.path, 'artifact/wipe.o');
    assert.equal(record.artifact.sha256, sha256(ARTIFACT_BYTES));
  } finally {
    built.scratch.dispose();
  }
});

test('sealing keeps every member of the record, one called __proto__ included', () => {
  const record = JSON.parse(JSON.stringify(demoRecord()).replace('{', '{"__proto__":{"note":1},'));
  const sealed = JSON.parse(JSON.stringify(sealRecord(record, { context: FIXED_CONTEXT })));
  assert.deepEqual(Object.keys(sealed), Object.keys(record));
  assert.equal(sealed.evidenceDigest, evidenceDigest(sealed));
});

test('the manifest covers every file in the bundle except itself', () => {
  const built = buildFixtureBundle();
  try {
    const manifest = JSON.parse(readFileSync(join(built.bundleDir, MANIFEST_FILE), 'utf8'));
    assert.equal(manifest.schemaVersion, BUNDLE_SCHEMA_VERSION);
    const listed = manifest.files.map((f) => f.path).sort();
    assert.deepEqual(listed, ['artifact/wipe.o', 'evidence.json']);
    for (const entry of manifest.files) {
      const bytes = readFileSync(join(built.bundleDir, entry.path));
      assert.equal(entry.sha256, sha256(bytes), entry.path);
      assert.equal(entry.bytes, bytes.length, entry.path);
    }
    assert.ok(!listed.includes(MANIFEST_FILE), 'a file cannot commit to its own bytes');
  } finally {
    built.scratch.dispose();
  }
});

test('bundleDigest seals the manifest without sealing itself', () => {
  const built = buildFixtureBundle();
  try {
    const manifest = JSON.parse(readFileSync(join(built.bundleDir, MANIFEST_FILE), 'utf8'));
    assert.equal(manifest.bundleDigest, digestExcludingSelf(manifest, 'bundleDigest'));
    // Rule 1 keeps the top-level evidenceDigest out of the digest, which is
    // exactly why the same value is also carried one level down.
    assert.equal(manifest.binds.evidenceDigest, manifest.evidenceDigest);
    const moved = { ...manifest, evidenceDigest: 'f'.repeat(64) };
    assert.equal(
      digestExcludingSelf(moved, 'bundleDigest'),
      manifest.bundleDigest,
      'the outer copy is outside the digest; that is what binds.evidenceDigest is for',
    );
    const movedInner = { ...manifest, binds: { ...manifest.binds, evidenceDigest: 'f'.repeat(64) } };
    assert.notEqual(digestExcludingSelf(movedInner, 'bundleDigest'), manifest.bundleDigest);
  } finally {
    built.scratch.dispose();
  }
});

test('contextDigest commits to the subtree rule 1 excludes', () => {
  const built = buildFixtureBundle();
  try {
    const manifest = JSON.parse(readFileSync(join(built.bundleDir, MANIFEST_FILE), 'utf8'));
    assert.equal(
      manifest.contextDigest,
      sha256(Buffer.from(canonicalTextRaw(manifest.context), 'utf8')),
    );
    const edited = { ...manifest.context, generatedAt: '2031-12-31T23:59:59.000Z' };
    assert.notEqual(contextDigestOf(edited), manifest.contextDigest);
  } finally {
    built.scratch.dispose();
  }
});

test("a manifest context that cannot be canonicalised is refused, with the reason", () => {
  assert.throws(() => contextDigestOf({ elapsedSeconds: 41.9 }), BundleError);
  assert.throws(() => contextDigestOf({ elapsedSeconds: 41.9 }), /must be canonicalisable/);
  assert.doesNotThrow(() => contextDigestOf({ elapsed: { num: 419, den: 10 } }));
});

test('a bundle built twice from the same inputs is byte-identical', () => {
  const a = buildFixtureBundle();
  const b = buildFixtureBundle();
  try {
    for (const rel of [EVIDENCE_FILE, MANIFEST_FILE, `${ARTIFACT_DIR}/wipe.o`]) {
      assert.equal(
        sha256(readFileSync(join(a.bundleDir, rel))),
        sha256(readFileSync(join(b.bundleDir, rel))),
        rel,
      );
    }
  } finally {
    a.scratch.dispose();
    b.scratch.dispose();
  }
});

test('an artefact name with a path separator is refused', () => {
  const scratch = scratchDir('eca-bad-name-');
  try {
    assert.throws(
      () =>
        writeBundle(join(scratch.dir, 'bundle'), {
          record: demoRecord(),
          artifact: { name: '../escape.o', bytes: ARTIFACT_BYTES },
          context: FIXED_CONTEXT,
        }),
      BundleError,
    );
  } finally {
    scratch.dispose();
  }
});

test('extra files land in the manifest too', () => {
  const scratch = scratchDir('eca-extra-');
  try {
    const dir = join(scratch.dir, 'bundle');
    writeBundle(dir, {
      record: demoRecord(),
      artifact: { name: 'wipe.o', bytes: ARTIFACT_BYTES },
      extraFiles: [{ path: 'logs/pass-pipeline.txt', bytes: Buffer.from('AlwaysInlinerPass\n') }],
      context: FIXED_CONTEXT,
    });
    const manifest = JSON.parse(readFileSync(join(dir, MANIFEST_FILE), 'utf8'));
    assert.deepEqual(
      manifest.files.map((f) => f.path).sort(),
      ['artifact/wipe.o', 'evidence.json', 'logs/pass-pipeline.txt'],
    );
  } finally {
    scratch.dispose();
  }
});

// ── What is refused before a bundle exists ──────────────────────────────────

/** Try to write a bundle in a fresh directory; report the error and what it left. */
function attempt(args) {
  const scratch = scratchDir('eca-refuse-');
  const dir = join(scratch.dir, 'out', 'bundle');
  try {
    writeBundle(dir, {
      record: demoRecord(),
      artifact: { name: 'wipe.o', bytes: ARTIFACT_BYTES },
      context: FIXED_CONTEXT,
      ...args,
    });
    return { error: null, sealed: existsSync(join(dir, MANIFEST_FILE)), outside: [] };
  } catch (error) {
    const beside = [scratch.dir, join(scratch.dir, 'out')].filter(existsSync).flatMap((d) => readdirSync(d));
    return {
      error,
      sealed: existsSync(join(dir, MANIFEST_FILE)),
      made: existsSync(dir),
      outside: beside.filter((n) => n !== 'out' && n !== 'bundle'),
    };
  } finally {
    scratch.dispose();
  }
}

test('an extra file that would land outside the bundle is refused, and nothing is written there', () => {
  const bytes = Buffer.from('x');
  for (const path of [
    '../escape.txt', 'logs/../../escape.txt', '../../escape.txt', '/escape.txt', 'C:/escape.txt', 'C:escape.txt',
    'logs\\..\\..\\escape.txt', '\\\\server\\share\\x', '~/x', 'a//b', './a', 'a/', '', 'a\0b', '...', 'a/. /b', ' /b', undefined,
  ]) {
    const { error, sealed, outside } = attempt({ extraFiles: [{ path, bytes }] });
    assert.ok(error instanceof BundleError, `${JSON.stringify(path)}: ${error}`);
    assert.equal(sealed, false);
    assert.deepEqual(outside, [], JSON.stringify(path));
  }
  assert.equal(attempt({ extraFiles: [{ path: 'logs/..x/a b.txt', bytes }] }).error, null, 'an odd name is a name');
});

test('an extra file may not take the place of a file the bundle already has', () => {
  const bytes = Buffer.from('x');
  for (const paths of [['evidence.json'], ['manifest.json'], ['Evidence.json'], ['artifact/wipe.o'], ['a.txt', 'A.txt']]) {
    const { error } = attempt({ extraFiles: paths.map((path) => ({ path, bytes })) });
    assert.match(String(error), /would replace another file/, paths.join());
  }
});

test('an artefact name or a record path that leaves the bundle is refused', () => {
  for (const name of ['..', '.', '', '../x', 'a\\b']) {
    const { error, made } = attempt({ artifact: { name, bytes: ARTIFACT_BYTES } });
    assert.ok(error instanceof BundleError, name);
    assert.equal(made, false, `${name}: refused before the bundle directory exists`);
  }
  const record = demoRecord();
  record.artifact.path = '../elsewhere/wipe.o';
  assert.match(String(attempt({ record, artifact: null }).error), /artifact\.path/);
});

test('a link already in the bundle directory is neither written through nor sealed', () => {
  // A junction on Windows, which needs no privilege, so this runs everywhere.
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  for (const extraFiles of [[{ path: 'logs/x.txt', bytes: Buffer.from('x') }], []]) {
    const scratch = scratchDir('eca-link-');
    try {
      const dir = join(scratch.dir, 'bundle');
      const outside = join(scratch.dir, 'outside');
      mkdirSync(dir);
      mkdirSync(outside);
      symlinkSync(outside, join(dir, 'logs'), kind);
      assert.throws(
        () => writeBundle(dir, { record: demoRecord(), artifact: { name: 'wipe.o', bytes: ARTIFACT_BYTES }, extraFiles, context: FIXED_CONTEXT }),
        BundleError,
      );
      assert.deepEqual(readdirSync(outside), []);
      assert.ok(!existsSync(join(dir, MANIFEST_FILE)));
    } finally {
      scratch.dispose();
    }
  }
});

test('a record version nobody can verify is refused before anything is written', () => {
  for (const [record, why] of [
    [demoRecord({ schemaVersion: 'evidence-v2' }), /evidence-v2/],
    [demoRecord({ schemaVersion: undefined }), /undefined/],
    [{ ...demoRecord({ schemaVersion: undefined }), recordVersion: 'compiler-evidence-v0', component: 'driver' }, /cannot carry it unchanged/],
    [demoRecord({ recordVersion: 'compiler-evidence-v0' }), /cannot carry it unchanged/],
  ]) {
    const { error } = attempt({ record });
    assert.ok(error instanceof BundleError, String(error));
    assert.match(error.message, why);
    assert.throws(() => sealRecord(record, { context: FIXED_CONTEXT }), BundleError);
  }
  assert.equal(attempt({ record: demoRecord({ schemaVersion: 'evidence-v1' }) }).error, null);
});

// ── The declaration ─────────────────────────────────────────────────────────

const DECLARATION = Object.freeze({
  schemaVersion: 'evidence-declaration-v1',
  plannedCheckpoints: ['ir-pre', 'ir-post'],
  properties: [{ propertyId: 'demo.erasure' }, { propertyId: 'demo.authz' }],
});

test('a declaration goes into the manifest, inside bundleDigest', () => {
  const scratch = scratchDir('eca-declares-');
  try {
    const dir = join(scratch.dir, 'bundle');
    writeBundle(dir, {
      record: demoRecord({ schemaVersion: 'evidence-v1' }),
      artifact: { name: 'wipe.o', bytes: ARTIFACT_BYTES },
      context: FIXED_CONTEXT,
      declares: DECLARATION,
    });
    const manifest = JSON.parse(readFileSync(join(dir, MANIFEST_FILE), 'utf8'));
    assert.deepEqual(manifest.declares, DECLARATION);
    const shrunk = { ...manifest, declares: { ...DECLARATION, properties: DECLARATION.properties.slice(1) } };
    assert.notEqual(digestExcludingSelf(shrunk, 'bundleDigest'), manifest.bundleDigest);
  } finally {
    scratch.dispose();
  }
});

test('without a declaration the manifest has no `declares` key at all', () => {
  const built = buildFixtureBundle();
  try {
    assert.ok(!('declares' in JSON.parse(readFileSync(join(built.bundleDir, MANIFEST_FILE), 'utf8'))));
  } finally {
    built.scratch.dispose();
  }
});

test('a declaration nothing could be held against is refused', () => {
  const v1 = demoRecord({ schemaVersion: 'evidence-v1' });
  assert.match(String(attempt({ declares: DECLARATION }).error), /only evidence-v1 has a ledger/);
  for (const declares of [null, {}, { ...DECLARATION, properties: [] }, { ...DECLARATION, plannedCheckpoints: [] }]) {
    assert.match(String(attempt({ record: v1, declares }).error), /neither may be empty/, JSON.stringify(declares));
  }
});
