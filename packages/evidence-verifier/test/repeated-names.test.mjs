import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { RepeatedNameError, parseJsonText } from '../src/json-text.mjs';
import { rederiveCanonicalText } from '../src/rederive.mjs';
import { VERDICT, verifyBundle } from '../src/verify-bundle.mjs';
import { buildFixtureBundle, demoRecord, editManifest, entryFor } from './_fixture.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'verify-bundle.mjs');
const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });

test('a name given twice in one object is found, wherever it is and however it is spelled', () => {
  for (const [name, text] of [
    ['a', '{"a":1,"a":2}'],
    ['a', '{"a":1,"b":[{"x":{"a":1}}],"a":1}'],
    ['a', '{"\\u0061":1,"a":1}'],
    ['a', '{"a" \r\n\t:1,"b":"}{\\"","a":3}'],
    ['a', '[[],{"a":{"a":1},"a":0}]'],
    ['a"', '{"a\\"":1,"a\\u0022":2}'],
    ['', '{"":1,"":2}'],
    ['__proto__', '{"__proto__":1,"__proto__":2}'],
  ]) {
    assert.throws(() => parseJsonText(text), (e) => e instanceof RepeatedNameError && e.message.includes(JSON.stringify(name)), text);
  }
});

test('JSON in which nothing is said twice is read as JSON.parse reads it', () => {
  for (const text of [
    '{"a":1,"b":{"a":1}}', '[{"a":1},{"a":1}]', '{"a":"a","b":"a"}', '{"a":["a","a"],"b":"\\\\","c":"\\":"}', '{"a\\"":1,"a":2}',
    '{"a":"{\\"a\\":1,\\"a\\":2}"}', '{"A":1,"a":2}', '{}', '[]', '"a"', '3', 'null', JSON.stringify(demoRecord()),
  ]) {
    assert.deepEqual(parseJsonText(text), JSON.parse(text), text);
  }
  for (const text of ['', '{"a":1', '{"a":1,}', '{a:1}', '{"a":1}{"a":1}']) assert.throws(() => parseJsonText(text), SyntaxError, text);
});

test('bytes that are not UTF-8 are not JSON, in a manifest, a record and a declaration', () => {
  const sealed = '\ufffd';
  const spoil = (file) => {
    const bytes = readFileSync(file);
    const at = bytes.indexOf(sealed);
    assert.notEqual(at, -1);
    const edited = Buffer.concat([bytes.subarray(0, at), Buffer.from([0xff]), bytes.subarray(at + 3)]);
    assert.equal(edited.toString('utf8'), bytes.toString('utf8'));
    writeFileSync(file, edited);
    return edited;
  };
  const built = buildFixtureBundle({ prefix: 'eca-bytes-', record: demoRecord({ note: `a ${sealed} b` }) });
  try {
    const at = (name) => join(built.bundleDir, name);
    editManifest(built.bundleDir, (m) => { m.note = `c ${sealed} d`; });
    assert.equal(cli('--bundle', built.bundleDir).status, 0, 'the character itself is an ordinary one');

    const manifest = readFileSync(at('manifest.json'));
    spoil(at('manifest.json'));
    assert.match(verifyBundle(built.bundleDir).error, /manifest\.json does not parse: it holds bytes that are not UTF-8/);
    assert.equal(cli('--bundle', built.bundleDir).status, 3);
    writeFileSync(at('manifest.json'), manifest);

    // The manifest tells the truth about these bytes, so nothing else is wrong.
    const evidence = spoil(at('evidence.json'));
    editManifest(built.bundleDir, (m) => {
      Object.assign(m.files.find((f) => f.path === 'evidence.json'), entryFor('evidence.json', evidence));
    });
    assert.match(verifyBundle(built.bundleDir).error, /evidence\.json does not parse: it holds bytes that are not UTF-8/);
    assert.equal(cli('--bundle', built.bundleDir).status, 3);

    const plan = join(built.scratch.dir, 'plan.json');
    writeFileSync(plan, `{"schemaVersion":"${sealed}"}`);
    spoil(plan);
    const declared = cli('--bundle', built.bundleDir, '--declared', plan);
    assert.equal(declared.status, 3);
    assert.match(declared.stderr, /could not be read: it holds bytes that are not UTF-8/);
  } finally {
    built.scratch.dispose();
  }
});

/** Put a second copy of the first member of the top object in front of it. */
const sayTwice = (text) => text.replace(/^\{\s*("schemaVersion":)/, '{ "schemaVersion": "something else", $1');

test('a manifest or a record whose text says two things is exit 4, in both ways of naming a bundle', () => {
  const built = buildFixtureBundle({ prefix: 'eca-twice-' });
  try {
    const at = (name) => join(built.bundleDir, name);
    const manifest = readFileSync(at('manifest.json'), 'utf8');
    const spoiled = sayTwice(manifest);
    assert.deepEqual(JSON.parse(spoiled), JSON.parse(manifest));
    assert.notEqual(spoiled, manifest);
    const refused = () => {
      const result = verifyBundle(built.bundleDir);
      assert.deepEqual([result.verdict, result.malformed], [VERDICT.MALFORMED, true]);
      assert.match(result.error, /"schemaVersion" twice in one object/);
      for (const args of [['--bundle', built.bundleDir], ['--bundles', built.scratch.dir], ['--bundle', built.bundleDir, '--json', '--no-calibrate']]) {
        assert.equal(cli(...args).status, 4, args.join(' '));
      }
    };
    writeFileSync(at('manifest.json'), spoiled);
    refused();

    // The manifest tells the truth about these bytes, so nothing else is wrong.
    writeFileSync(at('manifest.json'), manifest);
    const evidence = Buffer.from(sayTwice(readFileSync(at('evidence.json'), 'utf8')));
    writeFileSync(at('evidence.json'), evidence);
    editManifest(built.bundleDir, (m) => {
      Object.assign(m.files.find((f) => f.path === 'evidence.json'), entryFor('evidence.json', evidence));
    });
    refused();
  } finally {
    built.scratch.dispose();
  }
});

test('a declaration whose text says two things is exit 4, and one that is not JSON is exit 3', () => {
  const declaration = { plannedCheckpoints: ['ir-pre', 'ir-post'], properties: [{ propertyId: 'demo.erasure' }] };
  const record = demoRecord({
    schemaVersion: 'evidence-v1',
    declaredProperties: declaration.properties,
    ledger: { plannedCheckpoints: declaration.plannedCheckpoints, entries: [
      { checkpoint: 'ir-pre', declared: 1, present: 1, absent: 0, unobserved: 0, unresolved: 0 },
      { checkpoint: 'ir-post', declared: 1, present: 0, absent: 1, unobserved: 0, unresolved: 0 },
    ] },
  });
  const built = buildFixtureBundle({ prefix: 'eca-twice-declared-', record });
  try {
    const plan = join(built.scratch.dir, 'plan.json');
    const text = JSON.stringify(declaration);
    writeFileSync(plan, text);
    const run = () => cli('--bundle', built.bundleDir, '--declared', plan);
    assert.equal(run().status, 0, run().stdout);
    writeFileSync(plan, text.replace('{', '{"properties":[{"propertyId":"demo.other"}],'));
    assert.equal(run().status, 4);
    assert.match(run().stderr, /"properties" twice in one object/);
    writeFileSync(plan, text.slice(1));
    assert.equal(run().status, 3);
  } finally {
    built.scratch.dispose();
  }
});

test('a __proto__ member of a record is in its canonical text', () => {
  const canonical = (text) => rederiveCanonicalText(JSON.parse(text));
  assert.equal(canonical('{"b":1,"__proto__":1,"context":{}}'), '{"__proto__":1,"b":1}');
  assert.equal(canonical('{"b":{"__proto__":{"c":1}},"__proto__":{"a":1}}'), '{"__proto__":{"a":1},"b":{"__proto__":{"c":1}}}');
});
