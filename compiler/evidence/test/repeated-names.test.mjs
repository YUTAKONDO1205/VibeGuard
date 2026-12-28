// A document that gives one member name twice, in every mode that reads one.
//
// `JSON.parse` keeps the last of the two and a digest covers that one, so the
// first is text nobody sealed. Until 2026-12-23 only `--driver-record` looked:
// `--record` and `--bundle` were exit 0 over the files made here, with
// `"schemaVersion":"evidence-v9"` written above the real one.

import { strict as assert } from 'node:assert';
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { cleanup, EVIDENCE_DIR, goodRecord, makeScratch, putRecord, run, VALIDATE, VERIFY } from './helpers.mjs';

const TD = join(EVIDENCE_DIR, 'testdata');
const BUNDLE = join(TD, 'bundles', 'v0-complete');
const V1 = join(TD, 'bundles', 'v1-balanced', 'evidence.json');

function scratch(t) {
  const dir = makeScratch('repeated');
  t.after(() => cleanup(dir));
  return dir;
}

/** `from`, with its first member written once more in front of it. */
function repeatFirst(from, to) {
  const text = readFileSync(from, 'utf8');
  const [, name] = /^\s*\{\s*"([^"]+)"/.exec(text);
  writeFileSync(to, text.replace('{', `{ "${name}": "something else",`), 'utf8');
  assert.deepEqual(JSON.parse(readFileSync(to, 'utf8')), JSON.parse(text), 'the two files parse to the same document');
  return to;
}

test('--record, --digest and --paths: exit 4', (t) => {
  const dir = scratch(t);
  const twice = repeatFirst(join(BUNDLE, 'evidence.json'), join(dir, 'evidence.json'));
  for (const mode of ['--record', '--digest', '--paths']) {
    assert.equal(run(VERIFY, [mode, join(BUNDLE, 'evidence.json')]).status, 0, `${mode}: the harness`);
    const r = run(VERIFY, [mode, twice]);
    assert.equal(r.status, 4, `${mode}\n${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /gives the name "schemaVersion" twice in one object/, mode);
  }
});

test('--declared: exit 4, and the record is not judged by it', (t) => {
  const given = join(TD, 'declarations', 'four-properties.json');
  const twice = repeatFirst(given, join(scratch(t), 'declaration.json'));
  assert.equal(run(VERIFY, ['--record', V1, '--declared', given]).status, 3, 'the harness: read, and three cells were not observed');
  const r = run(VERIFY, ['--record', V1, '--declared', twice]);
  assert.equal(r.status, 4, `${r.stdout}${r.stderr}`);
  assert.equal(r.stdout.includes('ledger:'), false);
});

for (const file of ['evidence.json', 'manifest.json']) {
  test(`--bundle and --bundles: ${file} that repeats a name is exit 4`, (t) => {
    const dir = scratch(t);
    cpSync(BUNDLE, join(dir, 'b'), { recursive: true });
    assert.equal(run(VERIFY, ['--bundle', join(dir, 'b')]).status, 0, 'the harness');
    repeatFirst(join(BUNDLE, file), join(dir, 'b', file));
    for (const args of [['--bundle', join(dir, 'b')], ['--bundles', dir]]) {
      const r = run(VERIFY, [...args, '--json']);
      assert.equal(r.status, 4, `${r.stdout}${r.stderr}`);
      const [b] = JSON.parse(r.stdout);
      assert.equal(b.verdict, 'EVIDENCE_MISMATCH');
      assert.ok(b.error.startsWith(`${file}: `), b.error);
    }
  });
}

test('validate-store: one record and a whole store, exit 4', async (t) => {
  const store = scratch(t);
  const clean = join(scratch(t), 'clean.json');
  writeFileSync(clean, JSON.stringify(await goodRecord()), 'utf8');
  const twice = repeatFirst(clean, join(scratch(t), 'twice.json'));
  const notFour = run(VALIDATE, ['--record', clean, '--no-delegate']);
  assert.notEqual(notFour.status, 4, notFour.stderr);
  assert.equal(run(VALIDATE, ['--record', twice, '--no-delegate']).status, 4);

  await putRecord(store, 'pair', 1);
  await putRecord(store, 'pair', 2);
  assert.notEqual(run(VALIDATE, ['--store', store, '--no-delegate']).status, 4);
  cpSync(twice, join(store, 'twice.json'));
  const r = run(VALIDATE, ['--store', store, '--no-delegate']);
  assert.equal(r.status, 4, `${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /VG-ART-072.*A record gives one name twice/);
});

test('the two writers refuse an input that repeats a name, and write nothing', (t) => {
  const dir = scratch(t);
  const policy = join(dir, 'policy.json');
  writeFileSync(policy, JSON.stringify({ policyVersion: 'policy-v0', properties: [{ id: 'survive.demo-wipe', kind: 'must-survive', observeAt: ['pre-opt-ir'] }] }), 'utf8');
  const out = join(dir, 'declaration.json');
  const declare = (from) => run(join(EVIDENCE_DIR, 'produce.mjs'), ['--declare', '--policy', from, '--out', out]);
  const refused = declare(repeatFirst(policy, join(dir, 'twice.json')));
  assert.equal(refused.status, 4, `${refused.stdout}${refused.stderr}`);
  assert.match(refused.stderr, /gives the name "policyVersion" twice in one object/);
  assert.equal(existsSync(out), false);
  assert.equal(declare(policy).status, 0, declare(policy).stderr);

  // record-run.mjs has one answer for observations it cannot use, and it is 3.
  const observations = join(dir, 'observations.json');
  writeFileSync(observations, '{"observations":[]}', 'utf8');
  const r = run(join(EVIDENCE_DIR, 'record-run.mjs'), ['--observations', repeatFirst(observations, join(dir, 'o2.json')), '--pair-id', 'p', '--run', '1', '--store', dir]);
  assert.equal(r.status, 3, `${r.stdout}${r.stderr}`);
  assert.match(r.stderr, /gives the name "observations" twice in one object/);
});
