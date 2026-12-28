import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { verifyBundle } from '../src/verify-bundle.mjs';
import { scratchDir } from './_fixture.mjs';

// The same sealed bundles are read by the toolchain side with its own code, and
// check-contract-copies keeps the two files the same. A case that fails here
// says that the two verifiers would answer one bundle in two ways.

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, '..', 'bin', 'verify-bundle.mjs');
const doc = JSON.parse(readFileSync(join(HERE, 'data', 'bundle-vectors.json'), 'utf8'));
const scratch = scratchDir('eca-bundle-vectors-');
test.after(() => scratch.dispose());

function write(c, i) {
  const dir = join(scratch.dir, `case-${i}`);
  const files = [...Object.entries(c.files), ...Object.entries(c.base64 ?? {}).map(([rel, text]) => [rel, Buffer.from(text, 'base64')])];
  for (const [rel, bytes] of files) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), bytes);
  }
  return dir;
}

test('the vector file has not shrunk, and holds a clean, a refused and an unfinished bundle', () => {
  assert.equal(doc.schemaVersion, 'bundle-vectors-v1');
  assert.ok(doc.cases.length >= 68, `only ${doc.cases.length} cases`);
  assert.deepEqual([...new Set(doc.cases.map((c) => c.expect.exit))].sort(), [0, 2, 3]);
  assert.equal(new Set(doc.cases.map((c) => c.name)).size, doc.cases.length);
});

for (const [i, c] of doc.cases.entries()) {
  test(`bundle vector: ${c.name}`, () => {
    const dir = write(c, i);
    const { findings, unchecked, error } = verifyBundle(dir);
    const why = JSON.stringify({ findings, unchecked, error }, null, 1);
    assert.deepEqual([...new Set(findings.map((f) => f.id))].sort(), c.expect.ids, why);
    const shown = spawnSync(process.execPath, [CLI, '--bundle', dir], { encoding: 'utf8' });
    assert.equal(shown.status, c.expect.exit, `${why}\n${shown.stdout}${shown.stderr}`);
  });
}
