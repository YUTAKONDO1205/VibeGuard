// Every command of this component, started through a link.
//
// Until 2026-12-23 each of them compared `process.argv[1]` with its own URL as
// text. Through a link the two differ, so `main` never ran, nothing was printed
// and the exit code was 0: "clean", from a verifier that had looked at nothing.
//
// The link is on the directory, because that one can also be made on Windows
// without privileges (a junction).

import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import test from 'node:test';

import { cleanup, EVIDENCE_DIR, linkDir, makeScratch, run, tryLinkFile, VERIFY } from './helpers.mjs';

const BUNDLE = join(EVIDENCE_DIR, 'testdata', 'bundles', 'v0-complete');
const FAILED = join(EVIDENCE_DIR, 'testdata', 'records', 'v0-finding.json');

test('every command runs when it is started through a linked directory', (t) => {
  const dir = makeScratch('entry');
  t.after(() => cleanup(dir));
  const link = linkDir(EVIDENCE_DIR, join(dir, 'evidence')).path;
  assert.equal(run(join(link, 'verify.mjs'), ['--record', FAILED]).status, 2);
  assert.equal(run(join(link, 'verify.mjs'), ['--bundle', BUNDLE]).status, 0);
  // With no arguments each of these three prints its usage and refuses, or asks
  // for the store. What matters is that something ran.
  for (const tool of ['validate-store.mjs', 'produce.mjs', 'record-run.mjs']) {
    const direct = run(join(EVIDENCE_DIR, tool), ['--record']);
    const linked = run(join(link, tool), ['--record']);
    assert.notEqual(direct.status, 0, tool);
    assert.equal(linked.status, direct.status, tool);
    assert.notEqual(`${linked.stdout}${linked.stderr}`, '', tool);
  }
});

test('and through a linked file', (t) => {
  const dir = makeScratch('entry-file');
  t.after(() => cleanup(dir));
  const link = tryLinkFile(VERIFY, join(dir, 'verify.mjs'));
  if (link === null) {
    t.skip('this platform refuses a file symlink; the directory form above ran');
    return;
  }
  assert.equal(run(link, ['--record', FAILED]).status, 2);
});

test('importing a command does not run it', () => {
  const r = run('-e', [`import(${JSON.stringify(new URL('../verify.mjs', import.meta.url).href)}).then(() => console.log('imported'))`, '--', '--record', FAILED]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'imported');
});
