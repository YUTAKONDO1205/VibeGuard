// Which files are records, and text that says two things.

import { strict as assert } from 'node:assert';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { listRecords, parseDocument, repeatedMember, RepeatedMemberError, signaturePath } from '../record-files.mjs';
import { cleanup, makeScratch } from './helpers.mjs';

test('signaturePath: the name sign-evidence.mjs writes', () => {
  assert.deepEqual(['a.json', 'd/a.json', 'a', 'a.JSON', 'a.sig.json'].map(signaturePath),
    ['a.sig.json', 'd/a.sig.json', 'a.sig.json', 'a.JSON.sig.json', 'a.sig.sig.json']);
});

test('listRecords: a signature is one by content, and one with no record beside it is an orphan', (t) => {
  const dir = makeScratch('record-files');
  t.after(() => cleanup(dir));
  const sig = '{"sigVersion":"detached-sig-v0"}';
  const files = {
    'a.json': '{}', 'a.sig.json': sig, // a record and its signature
    'gone.sig.json': sig, // the record was taken away
    'hidden.sig.json': '{"component":"driver"}', // a record under a signature's name
    'broken.sig.json': '{', // cannot be read, so it is not known to be a signature
    'LOUD.JSON': '{}', 'LOUD.JSON.sig.json': sig, // the name the signing tool gives
    // Nobody reads these two, so what they would be the signature of is not here.
    // Both counted as a pair until 2026-12-23.
    'plain': '{}', 'plain.sig.json': sig, 'nested.sig.json': sig,
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text, 'utf8');
  mkdirSync(join(dir, 'nested'));
  mkdirSync(join(dir, 'dir.sig.json'));
  assert.deepEqual(listRecords(dir), {
    records: ['LOUD.JSON', 'a.json', 'broken.sig.json', 'dir.sig.json', 'hidden.sig.json'],
    signatures: ['LOUD.JSON.sig.json', 'a.sig.json'],
    orphans: ['gone.sig.json', 'nested.sig.json', 'plain.sig.json'],
    others: ['nested', 'plain'],
  });
});

test('repeatedMember: one object, one name, twice', () => {
  const twice = {
    '{"a":1,"a":1}': 'a',
    '{"x":{"b":[1,{"c":1,"d":2,"c":3}]}}': 'c',
    '{"a":{"z":1},"b":2,"a":3}': 'a',
    '{"ab":1,"a\\u0062":2}': 'ab', // the same name, spelled differently
    '{"__proto__":1,"__proto__":2}': '__proto__',
    '{"a\\"b":1, "a\\"b" : 2}': 'a"b',
    '{"":1,"":2}': '',
  };
  for (const [text, name] of Object.entries(twice)) assert.equal(repeatedMember(text), name, text);
  const once = ['{}', '[]', '1', '"a"', '{"a":{"a":{"a":1}}}', '[{"a":1},{"a":2}]', '{"a":"b","b":"a"}',
    '{"a":"\\"a\\":1,{","b":"}"}', '{"a":["a","a"],"b":"a"}', '{"a":"\\\\","b":1}'];
  for (const text of once) {
    JSON.parse(text);
    assert.equal(repeatedMember(text), null, text);
  }
});

test('parseDocument: JSON.parse for text that says one thing', () => {
  assert.deepEqual(parseDocument('{"a":[1]}'), { a: [1] });
  assert.throws(() => parseDocument('{"a":1,"a":1}'), RepeatedMemberError);
  assert.throws(() => parseDocument('{"a":'), SyntaxError);
  // From the bytes of a file, one that is not UTF-8 is not text at all. A string of
  // the same file has U+FFFD there, which is a character a record can hold.
  const bytes = Buffer.from('{"a":"\ufffd"}');
  assert.deepEqual(parseDocument(bytes), { a: '\ufffd' });
  assert.throws(() => parseDocument(Buffer.concat([bytes.subarray(0, 6), Buffer.from([0xff]), Buffer.from('"}')])), SyntaxError);
  assert.throws(() => parseDocument(Buffer.from('\ufeff{}')), SyntaxError, 'a byte order mark is not JSON, as before');
});
