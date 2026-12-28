// The canonical text this component digests, against the one the verifier derives.
//
//   node --test compiler/elf-verifier/test/
//
// The vectors are compiler/evidence/testdata/digest-vectors.json, shared by every
// canonicaliser in this directory. If they cannot be read this suite fails: a
// canonicaliser compared with nothing must not report green.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { evidenceDigest as verifierDigest } from '../../evidence/canon.mjs';
import { canonicalBytes, evidenceDigest, sha256OfJson } from '../lib/canonical.mjs';

const VECTORS = JSON.parse(readFileSync(new URL('../../evidence/testdata/digest-vectors.json', import.meta.url), 'utf8'));

test('the shared vectors: the same text and digest, and the same refusals', () => {
  assert.ok(VECTORS.vectors.length > 0 && VECTORS.mustFail.length > 0);
  for (const v of VECTORS.vectors) {
    assert.equal(canonicalBytes(v.input).toString('utf8'), v.canonicalText, v.name);
    assert.equal(evidenceDigest(v.input), v.digest, v.name);
  }
  for (const r of VECTORS.mustFail) assert.throws(() => canonicalBytes(r.input), undefined, r.name);
});

test('a __proto__ member is in the canonical text, at any depth', () => {
  // `JSON.parse` makes it an own property. Copied onto an ordinary object it became
  // the prototype, so a record with one and the same record without it had one digest.
  const record = JSON.parse('{"b":1,"__proto__":{"a":1},"inner":[{"__proto__":2}]}');
  assert.equal(canonicalBytes(record).toString(), '{"__proto__":{"a":1},"b":1,"inner":[{"__proto__":2}]}');
  assert.notEqual(evidenceDigest(record), evidenceDigest({ b: 1, inner: [{}] }));
  assert.equal(evidenceDigest(record), verifierDigest(record));
  assert.notEqual(sha256OfJson(record), sha256OfJson({ b: 1, inner: [{}] }));
  assert.throws(() => canonicalBytes(JSON.parse('{"__proto__":{"ratio":0.5}}')), /non-integer number/);
});
