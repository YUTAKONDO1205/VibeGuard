// What is recorded in expected/, and that a changed row in it is seen.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { exitCodeFor, judge } from '../lib/compare.mjs';
import { EXPERIMENTS, toolsOf } from '../lib/experiments.mjs';
import { COMMON_INPUTS, INPUTS, describeCommit, digestOf, filesUnder } from '../lib/inputs.mjs';

const REPRO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = path.resolve(REPRO, '..', '..', '..');
const files = readdirSync(path.join(REPRO, 'expected')).filter((f) => f.endsWith('.json'));
const recorded = files.map((f) => ({
  id: path.basename(f, '.json'),
  text: readFileSync(path.join(REPRO, 'expected', f), 'utf8'),
  doc: JSON.parse(readFileSync(path.join(REPRO, 'expected', f), 'utf8')),
}));
const compare = (id, observed, expected) => {
  const j = judge({ id, parts: Object.keys(EXPERIMENTS[id].parts), observed, skipped: {}, expected });
  return exitCodeFor([id], [j]);
};

test('the three experiments of this package are recorded, whole, with their toolchain', () => {
  for (const id of ['ablation', 'comparison', 'second-vendor']) assert.ok(files.includes(`${id}.json`), `no expected/${id}.json`);
  for (const { id, doc } of recorded) {
    assert.ok(id in EXPERIMENTS, `expected/${id}.json belongs to no experiment`);
    assert.equal(doc.experiment, id);
    assert.deepEqual(Object.keys(doc.parts), Object.keys(EXPERIMENTS[id].parts));
    for (const [name, rows] of Object.entries(doc.parts)) assert.ok(Object.keys(rows).length > 0, `${id}: ${name} is empty`);
    for (const t of toolsOf(EXPERIMENTS[id])) assert.ok(doc.toolchain.tools[t]?.version, `${id}: ${t} has no version`);
    assert.deepEqual(Object.keys(doc.inputs), INPUTS[id]);
    assert.ok(Object.values(doc.inputs).every((d) => /^[0-9a-f]{64}$/.test(d)), `${id}: an input was not there when it was recorded`);
  }
});

test('the recorded cells came from the cases and the oracle library in this tree', () => {
  for (const { id, doc } of recorded.filter((r) => COMMON_INPUTS.every((k) => k in r.doc.inputs))) {
    for (const k of COMMON_INPUTS) {
      assert.equal(doc.inputs[k], digestOf(path.join(REPO, k)), `${k} changed after expected/${id}.json was recorded; run run-repro.mjs --record again`);
    }
  }
});

test('a recorded file equals itself, and any one changed row makes the exit code 2', () => {
  for (const { id, doc } of recorded) {
    assert.equal(compare(id, doc.parts, doc), 0);
    for (const [part, rows] of Object.entries(doc.parts)) {
      for (const key of Object.keys(rows)) {
        const changed = { ...doc, parts: { ...doc.parts, [part]: { ...rows, [key]: 'changed' } } };
        assert.equal(compare(id, doc.parts, changed), 2, `${id}: ${part} > ${key}`);
      }
      const { [part]: _, ...rest } = doc.parts;
      assert.equal(compare(id, doc.parts, { ...doc, parts: rest }), 2, `${id}: expected/ without ${part}`);
      assert.equal(compare(id, rest, doc), 5, `${id}: a run without ${part}`);
    }
  }
});

test('nothing here names a home directory, a user or a machine', () => {
  const texts = [
    ...recorded.map((r) => [`expected/${r.id}.json`, r.text]),
    ...['cases', path.join('lib', 'oracle')].flatMap((d) => filesUnder(path.join(REPRO, d))).map((f) => [path.relative(REPRO, f), readFileSync(f, 'utf8')]),
  ];
  assert.ok(texts.length > 25);
  for (const [name, text] of texts) {
    assert.doesNotMatch(text, /\/(?:root|home|Users|mnt|tmp)\/|[A-Za-z]:\\|DESKTOP-/, name);
  }
});

test('a file recorded from changed inputs says so, and the digest does not depend on line endings', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'repro-git-'));
  const git = (...a) => {
    const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t', '-c', 'core.autocrlf=false', ...a], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  try {
    mkdirSync(path.join(dir, 'in', 'test'), { recursive: true });
    writeFileSync(path.join(dir, 'in', 'a.mjs'), 'one\ntwo\n');
    const digest = digestOf(path.join(dir, 'in'));
    assert.equal(describeCommit(dir, ['in']).commit, null);
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'x');
    const clean = describeCommit(dir, ['in']);
    assert.match(clean.commit, /^[0-9a-f]{40}$/);
    assert.deepEqual([clean.uncommittedInputFiles, clean.notInCommit, clean.note], [0, [], undefined]);

    // A built file: git is told to ignore it, so `git status` does not count it.
    mkdirSync(path.join(dir, 'dist'));
    writeFileSync(path.join(dir, 'dist', 'index.js'), 'built');
    writeFileSync(path.join(dir, '.gitignore'), 'dist/\n');
    git('add', '.');
    git('commit', '-q', '-m', 'y');
    const built = describeCommit(dir, ['in', 'dist/index.js']);
    assert.deepEqual([built.uncommittedInputFiles, built.notInCommit], [0, ['dist/index.js']]);
    assert.match(built.note, /does not hold/);

    writeFileSync(path.join(dir, 'in', 'a.mjs'), 'one\r\ntwo\r\n');
    writeFileSync(path.join(dir, 'in', 'test', 'left-out.mjs'), '');
    assert.equal(digestOf(path.join(dir, 'in')), digest);
    writeFileSync(path.join(dir, 'in', 'b.mjs'), 'three\n');
    assert.notEqual(digestOf(path.join(dir, 'in')), digest);
    const dirty = describeCommit(dir, ['in']);
    assert.equal(dirty.uncommittedInputFiles, 3);
    assert.match(dirty.note, /does not hold/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
