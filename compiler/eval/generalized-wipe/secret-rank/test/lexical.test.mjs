// Pure.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  commentsOf, commentsNear, identTokens, textTokens, namesIdentifier, declaredInComment, lexTokens, callsOf,
} from '../lib/lexical.mjs';
import { flowSummary } from '../lib/ast-flow.mjs';

test('comments: block and line, with line spans; literals are skipped', () => {
  const src = 'int a; /* one\n two */\nchar *s = "/* not a comment */"; // three\nchar c = \'/\';\n// four \\\n continued\nint b;\n';
  const c = commentsOf(Buffer.from(src));
  assert.deepEqual(c.map((x) => [x.beginLine, x.endLine, x.text.trim()]), [
    [1, 2, 'one\n two'], [3, 3, 'three'], [5, 6, 'four \\\n continued'],
  ]);
  assert.deepEqual(commentsNear(c, 4, 1).map((x) => x.beginLine), [3, 5]);
});

test('identifier tokens split at underscores, digits and camel humps', () => {
  assert.deepEqual(identTokens('hmac_key2'), ['hmac', 'key', '2']);
  assert.deepEqual(identTokens('sessionKeyBuf'), ['session', 'key', 'buf']);
  assert.deepEqual(identTokens('HTTPServer'), ['http', 'server']);
  assert.deepEqual(textTokens('Wipe the key_buf, 32 bytes.'), ['wipe', 'the', 'key', 'buf', 'bytes']);
});

test('naming an identifier is whole-word, case-sensitive unless asked', () => {
  assert.equal(namesIdentifier('wipe the key now', 'key'), true);
  assert.equal(namesIdentifier('wipe the keys now', 'key'), false);
  assert.equal(namesIdentifier('hkey', 'key'), false);
  assert.equal(namesIdentifier('Erase the PIN', 'pin'), false);
  assert.equal(namesIdentifier('Erase the PIN', 'pin', { ci: true }), true);
  assert.equal(namesIdentifier('a.b', 'a.b'), true, 'regex metacharacters are escaped');
});

test('spontaneous declaration: near the declaration, near a wipe, or unknown wipe lines', () => {
  const src = 'void f(void) {\n  char pw[8];\n  use(pw);\n\n\n\n  /* scrub pw */\n  clear(pw);\n}\n';
  const c = commentsOf(Buffer.from(src));
  const obj = { name: 'pw', declLine: 2 };
  assert.deepEqual(declaredInComment(c, obj, [{ beginLine: 8, endLine: 8 }]), { nearDecl: false, nearWipe: true, either: true });
  assert.deepEqual(declaredInComment(c, obj, null), { nearDecl: false, nearWipe: null, either: false });
  assert.deepEqual(declaredInComment(c, { name: 'pw', declLine: 6 }, []), { nearDecl: true, nearWipe: false, either: true });
});

test('A1 tokens of the fixture objects, with and without callee names', () => {
  const fx = (n) => fileURLToPath(new URL(`./fixtures/${n}`, import.meta.url));
  const src = readFileSync(fx('flow-basic.c'));
  const s = flowSummary(readFileSync(fx('flow-basic.ast.json'), 'utf8'), src, 'target', 'flow-basic.c');
  const key = s.objects.find((o) => o.name === 'key');
  const t = lexTokens(s, key, commentsOf(src));
  for (const tok of ['n:key', 'N:key', 't:unsigned', 't:char', 'r:local', 'k:array', 's:5', 'c:fill_secret', 'cs:fill', 'cs:secret', 'm:filled', 'm:extern']) assert.ok(t.has(tok), tok);
  const nc = lexTokens(s, key, commentsOf(src), { callee: false });
  assert.equal([...nc].some((x) => x.startsWith('c:') || x.startsWith('cs:')), false);
  assert.equal(callsOf(s, key.id).length, 4, "fill_secret, lib_copy, use_secret, scrub");
  const name = s.objects.find((o) => o.name === 'name');
  assert.ok(lexTokens(s, name, commentsOf(src)).has('k:const-pointee'));
});
