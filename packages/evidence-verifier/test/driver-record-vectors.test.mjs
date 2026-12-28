import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { verifyDriverRecordText } from '../src/driver-record.mjs';
import { scratchDir } from './_fixture.mjs';

// The same file is run by the toolchain side against its own code, and
// check-contract-copies keeps the two files the same. A case that fails here
// says that the two verifiers would answer one record in two ways.

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, '..', 'bin', 'verify-driver-record.mjs');
const doc = JSON.parse(readFileSync(join(HERE, 'data', 'driver-record-vectors.json'), 'utf8'));
const scratch = scratchDir('eca-vectors-');
test.after(() => scratch.dispose());

const bytesOf = (c) => (c.base64 === undefined ? Buffer.from(c.text ?? JSON.stringify(c.record, null, 2)) : Buffer.from(c.base64, 'base64'));
const nameOf = (c) => c.fileName ?? `driver-${c.record.evidenceDigest.slice(0, 16)}.json`;

function write(dir, files) {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
}

function run(...args) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr };
}

test('the vector file has not shrunk, and holds every kind of answer', () => {
  assert.equal(doc.schemaVersion, 'driver-record-vectors-v1');
  assert.ok(doc.cases.length >= 153, `only ${doc.cases.length} cases`);
  assert.ok(doc.directories.length >= 6, `only ${doc.directories.length} directories`);
  assert.deepEqual([...new Set(doc.cases.map((c) => c.expect.exit))].sort(), [0, 2, 3, 4]);
  assert.equal(new Set(doc.cases.map((c) => c.name)).size, doc.cases.length);
});

for (const [i, c] of doc.cases.entries()) {
  test(`driver record vector: ${c.name}`, () => {
    const { files, root, recordRoot } = { ...doc.defaults, ...c };
    const dir = join(scratch.dir, `case-${i}`);
    const tree = join(dir, 'tree');
    write(tree, files);
    write(dir, { [nameOf(c)]: bytesOf(c) });
    const under = (rel) => (rel === null ? null : join(tree, rel));

    let said;
    try {
      const { findings, unchecked } = verifyDriverRecordText(bytesOf(c), { root: under(root), recordRoot: under(recordRoot), fileName: nameOf(c) });
      said = { findings, unchecked };
    } catch (e) {
      // A file that does not parse has no result, and the command an answer.
      assert.ok(e instanceof SyntaxError, e.stack);
      said = { findings: [], unchecked: [e.message] };
    }
    const why = `${c.why}\n${JSON.stringify(said, null, 1)}`;
    assert.deepEqual([...new Set(said.findings.map((f) => f.id))].sort(), c.expect.ids, why);

    const args = [
      ...(root === null ? [] : ['--root', under(root)]),
      ...(recordRoot === null ? [] : ['--record-root', under(recordRoot)]),
    ];
    const shown = run('--record', join(dir, nameOf(c)), ...args);
    assert.equal(shown.code, c.expect.exit, `${why}\n${shown.out}`);
  });
}

for (const [i, d] of doc.directories.entries()) {
  test(`driver record directory: ${d.name}`, () => {
    const dir = join(scratch.dir, `directory-${i}`);
    const tree = join(scratch.dir, `directory-${i}-tree`);
    write(tree, doc.defaults.files);
    let first;
    for (const [name, of] of Object.entries(d.records)) {
      const c = doc.cases.find((x) => x.name === of);
      if (name === '@') first = nameOf(c);
      write(dir, { [name === '@' ? nameOf(c) : name]: bytesOf(c) });
    }
    for (const [name, text] of Object.entries(d.others)) {
      write(dir, { [name === '@.sig' ? first.replace(/\.json$/, '.sig.json') : name]: text });
    }
    const shown = run('--records', dir, '--root', tree);
    assert.equal(shown.code, d.expect.exit, `${d.why}\n${shown.out}`);
    assert.match(shown.out, new RegExp(`^inputs=${d.expect.inputs} `, 'm'));
  });
}
