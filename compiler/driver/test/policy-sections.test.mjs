// What a policy asks for and `vgcc` does not look at. It says so on a line that
// links, on stderr and in the record, and nowhere else.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { POLICY_READERS, notReadHere, notReadLine } from '../lib/policy-readers.mjs';
import { DRIVER_DIR, evidenceRecords, liveBuildSkipReason, makeFixture, runClang, runDriver } from './helpers.mjs';

const skip = liveBuildSkipReason();
const REPO = resolve(DRIVER_DIR, '..', '..');
const OTHERS = { 'vg-link': 'compiler/link-wrapper', 'artefact-require': 'compiler/elf-verifier', 'vg-artefact-verify': 'packages/artifact-integrity' };

test('every key of the policy schema has a reader, and every reader has a key', () => {
  const schema = JSON.parse(readFileSync(resolve(DRIVER_DIR, '..', 'schema', 'policy.schema.json'), 'utf8'));
  const keys = Object.entries(schema.properties).flatMap(([key, value]) => (['link', 'artifact'].includes(key)
    ? Object.keys(value.properties).map((k) => `${key}.${k}`) : [key]));
  assert.ok(keys.length > 20);
  assert.deepEqual([...POLICY_READERS.keys()].sort(), keys.sort());
});

test('the tool named for a key is one whose source names that key', () => {
  const read = {
    'vg-link': ['link-wrapper/lib/policy-link.mjs'], 'artefact-require': ['elf-verifier/artefact-require.mjs', 'elf-verifier/lib/configured.mjs'],
  };
  for (const [key, tool] of POLICY_READERS) {
    if (tool === 'vgcc') continue;
    assert.ok(tool in OTHERS, tool);
    const files = read[tool]?.map((f) => resolve(DRIVER_DIR, '..', f)) ?? [resolve(REPO, OTHERS[tool], 'bin', `${tool}.mjs`)];
    assert.ok(files.some((f) => readFileSync(f, 'utf8').includes(key.split('.')[1])), `${tool} reads ${key}`);
  }
});

test('a key that asks for nothing is not listed', () => {
  const keys = (policy) => notReadHere(policy).map((u) => u.key);
  assert.deepEqual(keys({ policyVersion: 'policy-v0', failOn: 'high', flags: { required: ['-pie'] }, link: { allowedLinkers: ['lld'] } }), []);
  assert.deepEqual(keys({ link: { forbidLinkerScripts: false, symbolProviders: [] }, artifact: { require: [], forbidStrings: [], toolchain: {} } }), []);
  assert.deepEqual(keys({ link: { forbidLinkerScripts: true, allowedObjects: [] }, artifact: { toolchain: { lto: 'absent' }, allowedDynamicDependencies: [] } }),
    ['artifact.allowedDynamicDependencies', 'artifact.toolchain', 'link.allowedObjects', 'link.forbidLinkerScripts'], 'an empty allow-list allows nothing');
  assert.equal(notReadLine(notReadHere({ link: { forbidLinkerScripts: true }, artifact: { require: ['pie'], forbidStrings: ['x'] } })),
    'requested and not checked by this step: policy.artifact.forbidStrings, policy.artifact.require (artefact-require reads them); policy.link.forbidLinkerScripts (vg-link reads it)');
});

const SECTIONS = { artifact: { require: ['pie'], forbidStrings: ['SECRET-CANARY'], expectStrings: ['hello'] }, link: { allowedObjects: ['nothing.o'] }, flags: { optLevels: ['-O0', '-O2'] } };
const SAID = /^vgcc: requested and not checked by this step: policy\.artifact\.expectStrings, policy\.artifact\.forbidStrings, policy\.artifact\.require \(artefact-require reads them\); policy\.link\.allowedObjects \(vg-link reads it\)\n$/;
const records = (fx) => evidenceRecords(fx.evidence).map((r) => r.record);

test('a line that links says what it did not check, and exits 0 all the same', { skip }, (t) => {
  const fx = makeFixture('ps-link', SECTIONS);
  t.after(fx.cleanup);
  const compiled = runDriver(['-O2', '-c', 'hello.c', '-o', 'h.o'], { cwd: fx.src });
  assert.deepEqual([compiled.status, compiled.stderr], [0, ''], 'a compile leaves no artefact to ask about');
  assert.equal('notReadHere' in records(fx)[0].policy, false);
  for (const line of [['h.o', '-o', 'app'], ['-O2', 'hello.c', '-o', 'app']]) {
    const linked = runDriver(line, { cwd: fx.src });
    assert.equal(linked.status, 0, linked.stderr);
    assert.match(linked.stderr, SAID);
  }
  for (const r of records(fx).filter((x) => x.invocation.action === 'link')) {
    assert.deepEqual(r.policy.notReadHere, ['artifact.expectStrings', 'artifact.forbidStrings', 'artifact.require', 'link.allowedObjects']);
  }
  const asked = runDriver(['--version'], { cwd: fx.src });
  assert.deepEqual([asked.status, asked.stderr], [0, '']);
});

test('a link that fails has the compiler\'s stderr and nothing else', { skip }, (t) => {
  const fx = makeFixture('ps-fail', SECTIONS);
  t.after(fx.cleanup);
  writeFileSync(join(fx.src, 'undef.c'), 'int nowhere(void);\nint main(void) { return nowhere(); }\n');
  assert.equal(runClang(['-c', 'undef.c', '-o', 'u.o'], { cwd: fx.src }).status, 0);
  const mine = runDriver(['u.o', '-o', 'app'], { cwd: fx.src });
  const theirs = runClang(['u.o', '-o', 'app'], { cwd: fx.src });
  assert.equal(mine.status, 1);
  assert.equal(mine.stderr, theirs.stderr);
});

test('a policy without those sections has a silent link and no key in its record', { skip }, (t) => {
  const fx = makeFixture('ps-none');
  t.after(fx.cleanup);
  const r = runDriver(['-O2', 'hello.c', '-o', 'app'], { cwd: fx.src });
  assert.deepEqual([r.status, r.stderr], [0, '']);
  assert.deepEqual(Object.keys(records(fx)[0].policy).sort(), ['failOn', 'failOnIncomplete', 'path', 'policyVersion', 'requireDigestMatch', 'sha256']);
});
