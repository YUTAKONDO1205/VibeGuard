// The cases say what the oracle library reads, and the library answers the
// three ways it has to: there, not there, and unable to tell.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { classify, evaluate } from '../lib/oracle/predicates.mjs';

const CASES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cases');
const manifests = readdirSync(CASES).map((name) => ({
  name,
  manifest: JSON.parse(readFileSync(path.join(CASES, name, 'manifest.json'), 'utf8')),
  source: (f) => readFileSync(path.join(CASES, name, f), 'utf8'),
}));

test('every case is where its manifest says it is', () => {
  assert.deepEqual(manifests.map((m) => m.name), ['authz', 'configguard', 'erasure', 'notappear', 'nullcheck', 'signedovf']);
  for (const { name, manifest, source } of manifests) {
    assert.equal(manifest.fixtureId, name);
    for (const p of manifest.properties ?? []) {
      const { file, line, expect } = p.sourceAnchor;
      assert.ok(source(file).split('\n')[line - 1].includes(expect), `${name}: line ${line} of ${file} is not "${expect}"`);
      for (const fn of [p.targetFn, p.oracleControlFn]) assert.match(source(file), new RegExp(`\\b${fn}\\s*\\(`));
    }
  }
});

test('the marker bytes in the manifest are the ones in the source', () => {
  const { manifest, source } = manifests.find((m) => m.name === 'notappear');
  const { mustNotAppear, oracleControl } = manifest.artifactMarkers;
  for (const m of [...mustNotAppear, oracleControl]) assert.ok(source('target.c').includes(m.bytes), m.markerId);
});

const spec = manifests.find((m) => m.name === 'erasure').manifest.properties[0];
const fn = (name, ...body) => [`\t.globl\t${name}`, `\t.type\t${name}, @function`, `${name}:`, ...body.map((l) => `\t${l}`), '\tret', `\t.size\t${name}, .-${name}`].join('\n');
const read = (subject, control) => evaluate({ layer: 'asm', spec, text: `${fn('handle_request', ...subject)}\n${fn('wipe_kept', ...control)}\n` });
const USE = 'call\tconsume@PLT';
const WIPE = 'call\tmemset@PLT';

test('the wipe is present, is lost, or cannot be decided without the control', () => {
  const kept = read([USE, WIPE], [USE, WIPE]);
  const gone = read([USE], [USE, WIPE]);
  const blind = read([USE], [USE]);
  assert.deepEqual([kept, gone, blind].map((r) => r.verdict), ['PRESENT', 'ABSENT', 'INVALID_CONTROL']);
  assert.deepEqual([kept, gone, blind].map((current) => classify({ current, baseline: kept })), ['PRESERVED', 'LOST', 'UNRESOLVED']);
});

test('no text is unobserved, and never a loss', () => {
  const r = evaluate({ layer: 'asm', spec, text: null });
  assert.equal(r.verdict, 'UNOBSERVED');
  assert.equal(classify({ current: r, baseline: null }), 'UNRESOLVED');
});
