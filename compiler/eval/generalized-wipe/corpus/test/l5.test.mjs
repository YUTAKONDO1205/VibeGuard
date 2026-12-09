/**
 * L5 transforms: parameters are classified by type, a pointer already tested
 * for null is not used, the injected check lands on the truth line, and the
 * tracked plants are rebuilt byte for byte from the tracked r2 sources. Pure.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseParam, scalarBase, functionHeader, nullTested, plantParam, inject, returnsInt, KINDS } from '../lib/l5.mjs';
import { r2Table } from '../lib/r2-table.mjs';
import { DATA, REPO, sha256, loadJson } from '../lib/common.mjs';

const lines = (...ls) => ls.join('\n') + '\n';

test('parameters: int, pointer to scalar, arrays, and what is neither', () => {
  assert.deepEqual(parseParam('int uid'), { name: 'uid', type: 'int', pointerToScalar: false, isInt: true });
  assert.equal(parseParam('const int n').isInt, true);
  assert.equal(parseParam('unsigned int n').isInt, false);
  assert.equal(parseParam('const char *host').pointerToScalar, true);
  assert.equal(parseParam('unsigned char out[32]').pointerToScalar, true);
  assert.equal(parseParam('uint8_t *buf').pointerToScalar, true);
  assert.equal(parseParam('struct session *s').pointerToScalar, false);
  assert.equal(parseParam('void *p').pointerToScalar, false);
  assert.equal(parseParam('char **argv').pointerToScalar, false);
  assert.equal(scalarBase('const unsigned long long'), true);
  assert.equal(scalarBase('double'), false);
  assert.equal(returnsInt('static int'), true);
  assert.equal(returnsInt('int *'), false);
});

test('functionHeader reads the return type back past comments and preprocessor lines', () => {
  const src = lines('#include <stddef.h>', '/* doc */', 'static int', 'f(const char *s, int n)', '{', '  return n;', '}');
  const h = functionHeader(src, 'f');
  assert.equal(h.ret, 'static int');
  assert.deepEqual(h.params.map((p) => p.name), ['s', 'n']);
  assert.equal(src.slice(h.lineStart).startsWith('static int'), true);
});

test('nullTested: every way the body can test the pointer', () => {
  for (const b of ['if (!p) return;', 'if (p == NULL)', 'if (NULL != p)', 'if (p) {', 'while (p)', 'x = p && *p;', 'y = q || p;', 'assert(p);', 'return p ? 1 : 0;']) {
    assert.equal(nullTested(b, 'p'), true, b);
  }
  for (const b of ['use(p);', 'x = *p;', 'if (!pp) return;', 'p2 == 0;']) assert.equal(nullTested(b, 'p'), false, b);
});

test('inject: the check is on the truth line, the handler is declared before the definition', () => {
  const src = lines('int use(const char *s);', '', 'int f(const char *s, int n)', '{', '    return use(s) + n;', '}');
  const o = inject(src, 'f', 'signedOverflow');
  const ol = o.text.split('\n');
  assert.equal(ol[o.truth.beginLine - 1], '    if (n + 1 < n) { vg_on_overflow(); return -1; }');
  assert.equal(ol[2], 'void vg_on_overflow(void);');
  assert.equal(o.truth.expectedToggle, KINDS.signedOverflow.expectedToggle);
  const z = inject(src, 'f', 'checkAfterDereference');
  const zl = z.text.split('\n');
  assert.equal(zl[z.truth.beginLine - 1], '    if (!s) { vg_on_null(); return -1; }');
  assert.equal(zl[z.truth.derefLine - 1], '    int vg_t = *s; (void)vg_t;');
  assert.equal(z.truth.expectedToggle, '-fno-delete-null-pointer-checks');
  // a tested pointer is not used, a void function is not used
  assert.equal(plantParam(src.replace('return use(s)', 'if (!s) return -1; return use(s)'), 'f', 'checkAfterDereference'), null);
  assert.match(inject(src.replace('int f(', 'void f('), 'f', 'signedOverflow').error, /no parameter/);
});

test('the tracked plants: 15 + 15, at most 2 per scenario and kind, distinct bytes, rebuilt byte for byte', () => {
  const m = loadJson(join(DATA, 'l5-manifest.json'));
  const table = r2Table();
  assert.equal(m.plants.length, 30);
  assert.deepEqual(m.counts.byKind, { signedOverflow: 15, checkAfterDereference: 15 });
  assert.equal(new Set(m.plants.map((p) => p.sourceSha256)).size, 30);
  const per = new Map();
  for (const p of m.plants) { const k = `${p.kind}|${p.scenario}`; per.set(k, (per.get(k) ?? 0) + 1); }
  assert.ok([...per.values()].every((n) => n <= 2));
  for (const p of m.plants) {
    const row = table.get(p.sourceId);
    const b = inject(readFileSync(join(REPO, row.path), 'utf8'), row.fn, p.kind);
    assert.equal(sha256(b.text), p.sha256, p.id);
    assert.deepEqual(b.truth, p.truth, p.id);
  }
});
