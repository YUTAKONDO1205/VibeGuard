// The shared driver record vectors (data/driver-record-vectors.json), each run
// through the whole check with its files on disk.
//
// The package that verifies driver records without importing anything from here
// vendors the same file, byte for byte. The two readers were written separately,
// so the file is what says that they answer alike. Its expected answers were
// typed from the rules in its `what`, not copied out of a run.

import { strict as assert } from 'node:assert';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { evidenceDigest } from '../canon.mjs';
import { verifyDriverRecord } from '../driver-record.mjs';
import { parseDocument, RepeatedMemberError } from '../record-files.mjs';
import { cleanup, countingOf, EVIDENCE_DIR, makeScratch, run, VERIFY } from './helpers.mjs';

const FILE = join(EVIDENCE_DIR, 'test', 'data', 'driver-record-vectors.json');
const doc = JSON.parse(readFileSync(FILE, 'utf8'));

const nameOf = (c) => c.fileName ?? `driver-${c.record.evidenceDigest.slice(0, 16)}.json`;
/** The bytes of the record file. Some of them no string can say (`base64`). */
const textOf = (c) => (c.base64 ? Buffer.from(c.base64, 'base64') : (c.text ?? `${JSON.stringify(c.record, null, 2)}\n`));
const caseNamed = (name) => doc.cases.find((c) => c.name === name);

function put(dir, files) {
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

/** The files of one case on disk, and the directories the caller would name. */
function stage(t, c) {
  const dir = makeScratch('vector');
  t.after(() => cleanup(dir));
  put(join(dir, 'tree'), c.files ?? doc.defaults.files);
  put(join(dir, 'records'), { [nameOf(c)]: textOf(c) });
  const at = (d) => (d === null ? null : join(dir, 'tree', d));
  return {
    file: join(dir, 'records', nameOf(c)),
    root: at(c.root === undefined ? doc.defaults.root : c.root),
    recordRoot: at(c.recordRoot ?? doc.defaults.recordRoot),
  };
}

const exitOf = (r) => (r.malformed ? 4 : r.findings.length > 0 ? 2 : r.unchecked.length > 0 ? 3 : 0);
const idsOf = (findings) => [...new Set(findings.map((f) => f.id))].sort();

test('the vector file is the one this reader knows, and covers every answer', () => {
  assert.equal(doc.schemaVersion, 'driver-record-vectors-v1');
  assert.equal(new Set(doc.cases.map((c) => c.name)).size, doc.cases.length);
  assert.deepEqual([...new Set(doc.cases.map((c) => c.expect.exit))].sort(), [0, 2, 3, 4]);
  for (const id of ['VG-ART-050', 'VG-ART-060', 'VG-ART-061', 'VG-ART-093', 'VG-ART-094', 'VG-ART-095', 'VG-ART-096', 'VG-ART-097']) {
    assert.ok(doc.cases.some((c) => c.expect.ids.includes(id)), id);
  }
  // A case whose seal is wrong by accident would pass as "exit 4" for no reason.
  for (const c of doc.cases.filter((x) => x.record)) assert.equal(c.record.evidenceDigest, evidenceDigest(c.record), c.name);
});

for (const c of doc.cases) {
  test(`driver record vector: ${c.name}`, (t) => {
    const s = stage(t, c);
    let r;
    try {
      r = verifyDriverRecord(parseDocument(readFileSync(s.file)), { ...s, fileName: nameOf(c) });
    } catch (e) {
      if (!(e instanceof RepeatedMemberError) && !(e instanceof SyntaxError)) throw e;
      r = { malformed: e instanceof RepeatedMemberError, findings: [], unchecked: ['*'] };
    }
    const why = `${c.why}\n${JSON.stringify({ findings: r.findings, unchecked: r.unchecked }, null, 1)}`;
    assert.deepEqual({ exit: exitOf(r), ids: idsOf(r.findings) }, c.expect, why);
  });
}

// `exitOf` above is a copy of what the command does. One case for each answer goes
// through the command itself, and so does every directory.
for (const name of ['out-of-tree-record-root', 'observation-lost', 'observation-missing', 'observation-deferred', 'repeated-name', 'another-name', 'not-utf-8', 'null-device']) {
  test(`driver record vector on the command line: ${name}`, (t) => {
    const c = caseNamed(name);
    const s = stage(t, c);
    const r = run(VERIFY, ['--driver-record', s.file, '--root', s.root, '--json', ...(s.recordRoot ? ['--record-root', s.recordRoot] : [])]);
    assert.equal(r.status, c.expect.exit, `${r.stdout}${r.stderr}`);
    assert.deepEqual(idsOf(JSON.parse(r.stdout)[0].findings), c.expect.ids);
  });
}

for (const d of doc.directories) {
  test(`driver record vector, a directory: ${d.name}`, (t) => {
    const dir = makeScratch('vector-dir');
    t.after(() => cleanup(dir));
    const self = nameOf(caseNamed(d.records['@']));
    put(join(dir, 'tree'), doc.defaults.files);
    for (const [name, of] of Object.entries(d.records)) put(join(dir, 'records'), { [name === '@' ? self : name]: textOf(caseNamed(of)) });
    for (const [name, text] of Object.entries(d.others)) put(join(dir, 'records'), { [name === '@.sig' ? self.replace(/\.json$/, '.sig.json') : name]: text });
    const r = run(VERIFY, ['--driver-records', join(dir, 'records'), '--root', join(dir, 'tree')]);
    assert.equal(r.status, d.expect.exit, `${d.why}\n${r.stdout}${r.stderr}`);
    assert.equal(countingOf(r).inputs, d.expect.inputs);
  });
}
