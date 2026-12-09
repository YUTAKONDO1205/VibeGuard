/**
 * D2 transforms: the prereg templates parse, a spelling is written in place
 * of the wipe call with the planted truth on the right line, refusals are
 * refusals, and the tracked D2 manifest is reproduced byte for byte from the
 * tracked r2 sources. Pure: no compiler, no lab.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseTemplate, headersNeeded, applySpelling, locateCallStatement, rootIdent, instantiate, fitsZeroGlobal, includeLayout } from '../lib/d2.mjs';
import { r2Table } from '../lib/r2-table.mjs';
import { DATA, PREREG, REPO, sha256, loadJson } from '../lib/common.mjs';

const SPELLINGS = loadJson(PREREG).d2Spellings.spellings;
const spelling = (id) => SPELLINGS.find((s) => s.id === id);
const lines = (...ls) => ls.join('\n') + '\n';
const SRC = lines(
  '#include <string.h>',
  '',
  'void fill(unsigned char *k);',
  'void use(const unsigned char *k);',
  '',
  'int f(void)',
  '{',
  '    unsigned char key[32];',
  '    fill(key);',
  '    use(key);',
  '    memset(key, 0, sizeof key);',
  '    return 0;',
  '}',
);
const spanOf = (src, text) => { const a = src.indexOf(text); return [a, a + text.length]; };

test('all 22 prereg templates parse into a statement with OBJ and N; d07-d11 carry a file-scope part', () => {
  assert.equal(SPELLINGS.length, 22);
  for (const s of SPELLINGS) {
    const t = parseTemplate(s.template);
    assert.match(t.stmt, /\bOBJ\b/, s.id);
    assert.match(t.stmt, /\bN\b/, s.id);
    assert.doesNotMatch(t.stmt, /\/\*|\.\.\./, `${s.id}: comment or ellipsis left in the statement`);
    assert.equal(t.fileScope !== null, ['d07', 'd08', 'd09', 'd10', 'd11'].includes(s.id), s.id);
  }
  assert.equal(parseTemplate(spelling('d13').template).stmt, 'bzero(OBJ, N);');
  assert.deepEqual(headersNeeded('bzero(OBJ, N);'), ['strings.h']);
  assert.deepEqual(headersNeeded('static void vg_clear(void *p, size_t n) { memset(p, 0, n); }'), ['string.h', 'stddef.h']);
});

test('a spelling replaces the call statement; the truth names its line and object', () => {
  const span = spanOf(SRC, 'memset(key, 0, sizeof key);');
  const b = applySpelling(SRC, span, spelling('d03'), 'f');
  assert.equal(b.error, undefined);
  const out = b.text.split('\n');
  assert.equal(b.plantedTruth.beginLine, 11);
  assert.equal(b.plantedTruth.endLine, 11);
  assert.equal(out[10].trim(), 'for (size_t vg_i = 0; vg_i < (sizeof key); vg_i++) ((unsigned char *)(key))[vg_i] = 0;');
  assert.equal(b.plantedTruth.object, 'key');
  assert.ok(!b.text.includes('memset(key, 0, sizeof key)'));
  assert.equal(out.length, SRC.split('\n').length, 'no line added for a statement-only spelling');
});

test('a file-scope part goes after the last depth-0 include; the truth moves with it', () => {
  const span = spanOf(SRC, 'memset(key, 0, sizeof key);');
  const b = applySpelling(SRC, span, spelling('d13'), 'f');
  const out = b.text.split('\n');
  assert.equal(out[0], '#include <string.h>');
  assert.equal(out[1], '#include <strings.h>');
  assert.equal(b.plantedTruth.beginLine, 12);
  assert.equal(out[11].trim(), 'bzero(key, sizeof key);');
  const d08 = applySpelling(SRC, span, spelling('d08'), 'f');
  assert.deepEqual(d08.inserted, ['static void vg_clear(void *p, size_t n) { memset(p, 0, n); }'], 'string.h already there: no include added');
  // an include inside #if is not a place to insert
  const guarded = lines('#include <stdio.h>', '#if defined(X)', '#include <string.h>', '#endif', 'int f(void) { unsigned char k[4]; memset(k, 0, 4); return 0; }');
  const lay = includeLayout(guarded);
  assert.deepEqual([...lay.headers], ['stdio.h']);
  assert.equal(guarded.slice(0, lay.insertAt), '#include <stdio.h>\n');
  const g = applySpelling(guarded, spanOf(guarded, 'memset(k, 0, 4);'), spelling('d07'), 'f');
  assert.equal(g.text.split('\n')[1], '#include <string.h>');
  assert.equal(g.text.split('\n')[2], '#define VG_CLEAR(p, n) memset((p), 0, (n))');
});

test('a (void) cast is part of the statement; refusals: unbraced body, non-zero fill, other callee', () => {
  const cast = SRC.replace('memset(key, 0, sizeof key);', '(void)memset(key, 0, sizeof key);');
  const b = applySpelling(cast, spanOf(cast, 'memset(key, 0, sizeof key);'), spelling('d12'), 'f');
  assert.equal(b.text.split('\n')[10].trim(), 'memset(key, 0xA5, sizeof key);');
  const unbraced = SRC.replace('    memset(key, 0, sizeof key);', '    if (key[0]) memset(key, 0, sizeof key);');
  assert.match(locateCallStatement(unbraced, spanOf(unbraced, 'memset(key, 0, sizeof key);')).error, /statement position/);
  const labelled = SRC.replace('    memset(key, 0, sizeof key);', '  out: memset(key, 0, sizeof key);');
  assert.equal(locateCallStatement(labelled, spanOf(labelled, 'memset(key, 0, sizeof key);')).error, undefined, 'a label is a statement position');
  const nonzero = SRC.replace('memset(key, 0, sizeof key)', "memset(key, 'x', sizeof key)");
  assert.match(applySpelling(nonzero, spanOf(nonzero, "memset(key, 'x', sizeof key);"), spelling('d01'), 'f').error, /not zero/);
  const other = SRC.replace('memset(key, 0, sizeof key)', 'wipe(key, sizeof key)');
  assert.match(applySpelling(other, spanOf(other, 'wipe(key, sizeof key);'), spelling('d01'), 'f').error, /not memset/);
  const nul = SRC.replace('memset(key, 0, sizeof key)', "memset(key, '\\0', sizeof key)");
  assert.equal(applySpelling(nul, spanOf(nul, "memset(key, '\\0', sizeof key);"), spelling('d02'), 'f').error, undefined, "'\\0' is a zero fill");
});

test('OBJ and N are written once each; root identifiers; the zero-global guard', () => {
  assert.equal(instantiate('f(OBJ, N, N)', 'N', 'OBJ'), 'f(N, OBJ, OBJ)');
  assert.equal(instantiate('g(OBJ, N)', 'a$&b', '$1'), 'g(a$&b, $1)', 'replacement text is literal');
  assert.equal(rootIdent('(volatile unsigned char *)key'), 'key');
  assert.equal(rootIdent('&ctx->key[0]'), 'ctx');
  assert.equal(rootIdent('(void *)(buf + 16)'), 'buf');
  assert.equal(rootIdent('*pp'), 'pp');
  assert.equal(fitsZeroGlobal('sizeof(key)'), true);
  assert.equal(fitsZeroGlobal('4096'), true);
  assert.equal(fitsZeroGlobal('4097'), false);
  assert.equal(fitsZeroGlobal('len'), false);
  assert.match(applySpelling(SRC.replace('sizeof key', 'n'), spanOf(SRC.replace('sizeof key', 'n'), 'memset(key, 0, n);'), spelling('d10'), 'f').error, /zero global/);
});

test('the tracked D2 manifest: 22 x 3, distinct scenarios per spelling, distinct source bytes, rebuilt byte for byte', () => {
  const m = loadJson(join(DATA, 'd2-manifest.json'));
  assert.equal(m.files.length, 66);
  const table = r2Table();
  const bySp = new Map();
  for (const f of m.files) { if (!bySp.has(f.spelling)) bySp.set(f.spelling, []); bySp.get(f.spelling).push(f); }
  assert.deepEqual([...bySp.keys()].sort(), SPELLINGS.map((s) => s.id));
  for (const [sp, fs] of bySp) {
    assert.equal(fs.length, 3, sp);
    assert.equal(new Set(fs.map((f) => f.scenario)).size, 3, `${sp}: scenarios repeat`);
  }
  assert.equal(new Set(m.files.map((f) => f.sourceSha256)).size, 66, 'a source byte string used twice');
  for (const f of m.files) {
    const row = table.get(f.sourceId);
    assert.equal(row.sha256, f.sourceSha256, `${f.id}: source changed`);
    const src = readFileSync(join(REPO, row.path), 'utf8');
    const idx = row.initLabels.findIndex((l) => l === false);
    const b = applySpelling(src, row.spans[idx], spelling(f.spelling), row.fn);
    assert.equal(sha256(b.text), f.sha256, `${f.id}: rebuild differs`);
    assert.deepEqual(b.plantedTruth, f.plantedTruth, f.id);
    assert.ok(Object.values(f.compile).every(Boolean), `${f.id}: recorded as not compiling`);
  }
});
