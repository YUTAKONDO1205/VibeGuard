// The shared bundle vectors (data/bundle-vectors.json), each written to a directory
// and verified there.
//
// ../../../packages/evidence-verifier reads sealed bundles too, and nothing of one
// is imported by the other. Until 2026-12-23 no file said that they had to answer
// alike, and this side was clean over a manifest with no seal, a manifest of an
// unknown version and a measurement that broke. The expected answers were typed
// from the rules in the file's `what`, not copied out of a run.

import { strict as assert } from 'node:assert';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { verifyBundle } from '../verify.mjs';
import { cleanup, EVIDENCE_DIR, makeScratch, run, VERIFY } from './helpers.mjs';

const doc = JSON.parse(readFileSync(join(EVIDENCE_DIR, 'test', 'data', 'bundle-vectors.json'), 'utf8'));

function stage(t, c) {
  const dir = makeScratch('bundle-vector');
  t.after(() => cleanup(dir));
  const files = [...Object.entries(c.files), ...Object.entries(c.base64 ?? {}).map(([p, b]) => [p, Buffer.from(b, 'base64')])];
  for (const [path, bytes] of files) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), bytes);
  }
  return dir;
}

const idsOf = (findings) => [...new Set(findings.map((f) => f.id))].sort();

test('the vector file is the one this reader knows, and covers what a sealed bundle can get', () => {
  assert.equal(doc.schemaVersion, 'bundle-vectors-v1');
  assert.equal(new Set(doc.cases.map((c) => c.name)).size, doc.cases.length);
  for (const id of ['060', '062', '080', '081', '082', '083', '085', '086', '087', '088', '089', '090', '091', '092', '093']) {
    assert.ok(doc.cases.some((c) => c.expect.ids.includes(`VG-ART-${id}`)), id);
  }
  assert.ok(doc.cases.some((c) => c.expect.exit === 0) && doc.cases.some((c) => c.expect.exit === 3));
});

for (const c of doc.cases) {
  test(`bundle vector: ${c.name}`, (t) => {
    const r = verifyBundle(stage(t, c));
    const exit = r.malformed ? 4 : r.findings.length > 0 ? 2 : r.unchecked.length > 0 ? 3 : 0;
    assert.deepEqual({ exit, ids: idsOf(r.findings) }, c.expect, JSON.stringify({ findings: r.findings, unchecked: r.unchecked, error: r.error }, null, 1));
  });
}

// `exit` above is a copy of what the command does. One case for each answer goes
// through the command itself.
for (const name of ['sealed', 'bundle-digest-deleted', 'manifest-version-unknown', 'record-taken-away', 'manifest-taken-away', 'measurement-unsupported']) {
  test(`bundle vector on the command line: ${name}`, (t) => {
    const c = doc.cases.find((x) => x.name === name);
    const dir = stage(t, c);
    for (const mode of ['--bundle', '--bundles']) {
      const r = run(VERIFY, [mode, dir, '--json']);
      assert.equal(r.status, c.expect.exit, `${mode}\n${r.stdout}${r.stderr}`);
      assert.deepEqual(idsOf(JSON.parse(r.stdout)[0].findings), c.expect.ids, mode);
    }
  });
}
