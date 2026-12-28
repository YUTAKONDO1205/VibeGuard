// What is in a bundle directory against what says it belongs there. What a sealed
// manifest and a states[] entry have to say is in bundle-vectors.test.mjs.
//
// Until 2026-12-23 a file added to a bundle was VERIFIED_CLEAN / exit 0. The
// package that seals bundles writes `manifest.files`; the fixtures of this
// component have no such list, so both forms are here.

import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { rederiveDigest, verifyBundle } from '../verify.mjs';
import { cleanup, countingOf, EVIDENCE_DIR, linkDir, makeScratch, run, tryLinkFile, VERIFY } from './helpers.mjs';

const BUNDLE = join(EVIDENCE_DIR, 'testdata', 'bundles', 'v0-complete');
const ARTIFACT = 'artifact/wipe-object.txt';

/** A copy of the fixture bundle; `sealed` gives its manifest a list of the files and a digest of itself. */
function stage(t, { sealed }) {
  const outer = makeScratch('bundle-files');
  t.after(() => cleanup(outer));
  const dir = join(outer, 'bundle');
  cpSync(BUNDLE, dir, { recursive: true });
  const manifestFile = join(dir, 'manifest.json');
  const entry = (path) => {
    const bytes = readFileSync(join(dir, path));
    return { bytes: bytes.length, path, sha256: createHash('sha256').update(bytes).digest('hex') };
  };
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  // What packages/evidence-bundle writes beside the list. Without these the bundle
  // is not checked (2026-12-23), so a sealed one here has them.
  if (sealed) {
    const { artifact, evidenceDigest } = JSON.parse(readFileSync(join(dir, 'evidence.json'), 'utf8'));
    manifest.binds = { artifact: { path: artifact.path, sha256: artifact.sha256 }, evidenceDigest };
    manifest.contextDigest = createHash('sha256').update('null').digest('hex'); // it has no context
  }
  const write = (files, bundleDigest = null) => {
    manifest.files = files;
    delete manifest.bundleDigest;
    manifest.bundleDigest = bundleDigest ?? rederiveDigest(manifest);
    writeFileSync(manifestFile, JSON.stringify(manifest), 'utf8');
  };
  if (sealed) write([ARTIFACT, 'evidence.json'].map(entry));
  const verify = () => {
    const b = verifyBundle(dir);
    return { ...b, status: b.findings.length > 0 ? 2 : b.unchecked.length > 0 ? 3 : 0, ids: b.findings.map((f) => f.id) };
  };
  return { outer, dir, entry, manifest, manifestFile, write, verify };
}

for (const sealed of [false, true]) {
  const form = sealed ? 'a sealed bundle' : 'a bundle with no file list';
  test(`${form}: untouched is clean, an added file is VG-ART-086`, (t) => {
    const s = stage(t, { sealed });
    const before = s.verify();
    assert.deepEqual([before.status, before.verdict, before.ids], [0, 'VERIFIED_CLEAN', []], JSON.stringify(before, null, 1));
    // An empty directory holds nothing that could be read for something it is not.
    mkdirSync(join(s.dir, 'empty'));
    assert.equal(s.verify().status, 0);

    for (const name of ['added.txt', 'artifact/second (1).txt', 'nested (2)/deep/added.txt', 'manifest.sig.json']) {
      const file = join(s.dir, name);
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, 'added\n', 'utf8');
      const r = s.verify();
      assert.deepEqual([r.status, r.ids], [2, ['VG-ART-086']], name);
      assert.equal(r.findings[0].where.path, name);
      if (name === 'added.txt') assert.equal(run(VERIFY, ['--bundle', s.dir]).status, 2, 'and on the command line');
      rmSync(file);
    }
    assert.equal(run(VERIFY, ['--bundle', s.dir]).status, 0);
  });

  test(`${form}: a link in it is an entry nobody listed, and is not followed`, (t) => {
    const s = stage(t, { sealed });
    const elsewhere = join(s.outer, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'x.txt'), 'x', 'utf8');
    linkDir(elsewhere, join(s.dir, 'linked'));
    const r = s.verify();
    assert.deepEqual([r.status, r.ids], [2, ['VG-ART-086']]);
    assert.equal(r.findings[0].where.path, 'linked');
  });
}

test('what no list means is printed on every run, and in --json', (t) => {
  const without = stage(t, { sealed: false });
  const text = run(VERIFY, ['--bundle', without.dir]);
  assert.equal(text.status, 0);
  assert.match(text.stdout, /not covered: this bundle has no file list \(manifest\.files\)/);
  assert.match(text.stdout, /not covered: no digest covers manifest\.json/);
  assert.equal(without.verify().notCovered.length, 3);

  const sealed = stage(t, { sealed: true });
  assert.equal(sealed.verify().notCovered.length, 1);
  assert.ok(sealed.verify().checked.includes('manifest.files'));
});

test('a sealed bundle: the list is held against the bytes, and the seal against the list', (t) => {
  const cases = {
    'a listed file taken away': ['VG-ART-083', (s) => { s.write([...s.manifest.files, { bytes: 1, path: 'notes.txt', sha256: '0'.repeat(64) }]); }],
    'a listed file with another length': ['VG-ART-084', (s) => { s.write([...s.manifest.files, extra(s, { bytes: 1 })]); }],
    'a listed file with other bytes': ['VG-ART-085', (s) => { s.write([...s.manifest.files, extra(s, { sha256: '0'.repeat(64) })]); }],
    'a listed path that leaves the bundle': ['VG-ART-093', (s) => { s.write([...s.manifest.files, { ...s.entry('evidence.json'), path: '../outside' }]); }],
    'a file added to the directory and to the list, and not sealed again': ['VG-ART-080', (s) => {
      s.write([...s.manifest.files, extra(s, {})], s.manifest.bundleDigest);
    }],
    'a list that leaves the record out': ['VG-ART-086', (s) => { s.write([s.entry(ARTIFACT)]); }],
    // 082 and not 086 since 2026-12-23: the fault is the list, not the files.
    'a list with nothing on it': ['VG-ART-082', (s) => { s.write([]); }],
  };
  function extra(s, wrong) {
    writeFileSync(join(s.dir, 'notes.txt'), 'notes\n', 'utf8');
    return { ...s.entry('notes.txt'), ...wrong };
  }
  for (const [name, [id, edit]] of Object.entries(cases)) {
    const s = stage(t, { sealed: true });
    edit(s);
    const r = s.verify();
    assert.equal(r.status, 2, name);
    assert.deepEqual([...new Set(r.ids)], [id], `${name}: ${JSON.stringify(r.findings)}`);
  }
  // And the control for all of them: the same extra file, listed and sealed.
  const s = stage(t, { sealed: true });
  s.write([...s.manifest.files, extra(s, {})]);
  assert.equal(s.verify().status, 0);
});

test('a file list or an entry nobody can read is never clean', (t) => {
  // Exit 3 until 2026-12-23. A manifest that commits to nothing, and an entry with
  // no digest, are what the other verifier calls 082 and 085, and one condition has
  // one id. An entry with no length is still one that nobody could compare.
  const cases = [
    ['all of them', 2, ['VG-ART-082']],
    [null, 2, ['VG-ART-082']],
    [(s) => [{ path: 'evidence.json' }, { path: ARTIFACT }], 2, ['VG-ART-085', 'VG-ART-085']],
    [(s) => [s.entry('evidence.json'), { path: ARTIFACT, sha256: s.entry(ARTIFACT).sha256 }], 3, []],
  ];
  for (const [files, status, ids] of cases) {
    const s = stage(t, { sealed: true });
    s.write(typeof files === 'function' ? files(s) : files);
    const r = s.verify();
    assert.deepEqual([r.status, r.ids], [status, ids], JSON.stringify(r.findings));
    if (status === 3) assert.ok(r.unchecked.some((u) => u.startsWith('manifest.files')), r.unchecked.join());
  }
});

test('a listed file reached through a link is VG-ART-063, and its bytes are not read', (t) => {
  const s = stage(t, { sealed: true });
  const far = join(s.outer, 'far');
  mkdirSync(far);
  writeFileSync(join(far, 'notes.txt'), 'notes\n', 'utf8');
  linkDir(far, join(s.dir, 'linked'));
  s.write([...s.manifest.files, s.entry('linked/notes.txt')]); // its true digest and length
  const r = s.verify();
  assert.equal(r.status, 2);
  // 086 is for the link itself, which is an entry the list does not have.
  assert.deepEqual(r.ids, ['VG-ART-063', 'VG-ART-086'], JSON.stringify(r.findings));
});

test('a file name that is not UTF-8 cannot be listed, so it is VG-ART-086', { skip: process.platform !== 'linux' && 'only Linux keeps such a name' }, (t) => {
  const s = stage(t, { sealed: true });
  // Two names that decode to one string. The list can hold that string, and it
  // must not answer for the file with the other bytes.
  writeFileSync(join(s.dir, 'n\ufffd.txt'), 'notes\n', 'utf8');
  s.write([...s.manifest.files, s.entry('n\ufffd.txt')]);
  assert.equal(s.verify().status, 0, 'the control: this one is a name');
  writeFileSync(Buffer.concat([Buffer.from(`${s.dir}/n`), Buffer.from([0xff]), Buffer.from('.txt')]), 'added\n');
  const r = s.verify();
  assert.deepEqual([r.status, r.ids], [2, ['VG-ART-086']]);
  assert.match(r.findings[0].detail, /a name that is not UTF-8/);
});

test('--bundles: a bundle that lost its record, and a link, stay in the count', (t) => {
  // Each of these left the scan and the count, and the run was exit 0 with "1 clean".
  const { outer, dir, manifestFile } = stage(t, { sealed: true });
  const all = join(outer, 'all');
  const copy = (name, change = () => {}) => {
    const d = join(all, name);
    cpSync(dir, d, { recursive: true });
    change(d);
    return d;
  };
  const scan = () => {
    const r = run(VERIFY, ['--bundles', all]);
    return { status: r.status, inputs: countingOf(r).inputs, out: r.stdout };
  };
  copy('a');
  mkdirSync(join(all, 'nothing'));
  writeFileSync(join(all, 'README.txt'), 'about\n', 'utf8');
  const clean = scan();
  assert.deepEqual([clean.status, clean.inputs], [0, 1], clean.out);
  assert.match(clean.out, /^not a bundle, and not looked at: README\.txt, nothing$/m);

  const noRecord = copy('b', (d) => rmSync(join(d, 'evidence.json')));
  const lost = scan();
  assert.deepEqual([lost.status, lost.inputs], [2, 2], lost.out);
  assert.match(lost.out, /FAIL b[\s\S]*VG-ART-083/);
  // With no list there is nothing to hold it against, so it is not checked.
  writeFileSync(join(noRecord, 'manifest.json'), readFileSync(join(BUNDLE, 'manifest.json')));
  assert.deepEqual([scan().status, scan().inputs], [3, 2], scan().out);
  rmSync(noRecord, { recursive: true });

  linkDir(dir, join(all, 'c'));
  const linked = scan();
  assert.deepEqual([linked.status, linked.inputs], [2, 2], linked.out);
  assert.match(linked.out, /FAIL c[\s\S]*VG-ART-063/);
  assert.ok(manifestFile.startsWith(dir), 'and what it leads to is a clean bundle');
  assert.equal(run(VERIFY, ['--bundle', dir]).status, 0);
});

test('a manifest reached through a link is not read', { skip: process.platform === 'win32' && 'a file link needs a privilege there' }, (t) => {
  const s = stage(t, { sealed: true });
  const far = join(s.outer, 'manifest.json');
  cpSync(s.manifestFile, far);
  rmSync(s.manifestFile);
  assert.ok(tryLinkFile(far, s.manifestFile));
  const r = s.verify();
  assert.deepEqual([r.status, r.ids], [2, ['VG-ART-063']]);
  assert.equal(r.findings[0].where.path, 'manifest.json');
});

test('a finding under --fail-on beside something unchecked is exit 3, not 0', (t) => {
  // Until 2026-12-23 `--bundle` counted such a bundle as one with findings only,
  // and the threshold then took the finding away: exit 0.
  const s = stage(t, { sealed: false });
  writeFileSync(join(s.dir, 'added.txt'), 'added\n', 'utf8');
  const exit = () => run(VERIFY, ['--bundle', s.dir, '--fail-on', 'critical']).status;
  assert.equal(exit(), 0, 'the harness: nothing is unchecked here');
  writeFileSync(s.manifestFile, 'null', 'utf8');
  assert.equal(exit(), 3);
});
