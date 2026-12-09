// Filter F on recorded clang-18 AST JSON (test/fixtures/*.ast.json, re-recorded by
// tools/regen-fixtures.mjs). Pure: no compiler, no lab.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stmtsFromAst, parseAstStream, findFunction } from '../../base/lib/stmts.mjs';
import { filterF, declClass, neverCompletes, statementNodes } from '../lib/filterf.mjs';

const FX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const load = (name, fn) => {
  const ast = readFileSync(join(FX, `${name}.ast.json`), 'utf8');
  const src = readFileSync(join(FX, `${name}.c`));
  const rec = stmtsFromAst(ast, src, fn, { file: `${name}.c` });
  return { ast, src, rec, f: filterF(ast, src, rec) };
};
// [line, kind, depth, F, reason or null, objects]
const key = (s) => `${s.beginLine}/${s.kind}/${s.depth}`;
function expectAll(rec, f, table) {
  const seen = new Map();
  for (const s of rec.stmts) {
    const k = key(s);
    seen.set(k, (seen.get(k) || 0) + 1);
    const exp = table.filter(([l, kd, d]) => `${l}/${kd}/${d}` === k)[seen.get(k) - 1];
    assert.ok(exp, `no expectation for statement at ${k} (${s.id})`);
    const got = f.stmts[s.id];
    assert.equal(got.filterF, exp[3], `F at ${k}: ${JSON.stringify(got)}`);
    if (exp[4] !== undefined) assert.equal(got.reason, exp[4], `reason at ${k}`);
    if (exp[5] !== undefined) assert.deepEqual(got.objects, exp[5], `objects at ${k}`);
  }
  assert.equal(rec.stmts.length, table.length, 'every expectation used');
}

test('f-basic: each clause of F, statement by statement', () => {
  const { rec, f } = load('f-basic', 'target');
  assert.equal(f.ok, true, f.why);
  assert.deepEqual(f.aliases, { p: 'tmp' });
  expectAll(rec, f, [
    [23, 'expr', 0, false, 'later-read', ['key']],          // call on key, key read later
    [24, 'expr', 0, false, 'later-read', ['tmp']],          // initialisation, read on the next line
    [25, 'expr', 0, false, 'later-read', ['tmp']],
    [26, 'if', 0, false, 'return', ['key']],                // contains a return
    [27, 'expr', 1, true, null, ['key']],                   // error-path clear, return follows
    [30, 'expr', 0, false, 'later-read', ['key']],
    [31, 'for', 0, true, null, ['out']],                    // stores into a pointer parameter, reads key: allowed
    [31, 'expr', 1, true, null, ['out']],
    [32, 'expr', 0, false, 'later-read', ['c']],            // c.n read on the next line
    [33, 'expr', 0, false, 'no-candidate-write', []],       // scalar store only
    [34, 'for', 0, false, 'later-read', ['tmp']],
    [34, 'expr', 1, false, 'later-read', ['tmp']],
    [34, 'expr', 1, false, 'later-read', ['tmp']],          // loop-carried: the call at the top of the loop reads tmp
    [35, 'expr', 0, true, null, ['c']],                     // address of a record local, never read again
    [36, 'if', 0, true, null, ['pw']],                      // null test + call whose first argument is pw
    [36, 'expr', 1, true, null, ['pw']],
    [37, 'expr', 0, false, 'no-candidate-write', []],       // p = tmp: pointer variable only
    [38, 'while', 0, false, 'later-read', ['tmp']],         // through the alias p of tmp; tmp read on line 39
    [38, 'expr', 1, false, 'later-read', ['tmp']],
    [39, 'for', 0, false, 'reads-object-in-statement', ['tmp']], // the condition reads tmp
    [39, 'expr', 1, false, 'later-read', ['tmp']],          // loop re-entry reads tmp in the condition
    [40, 'expr', 0, false, 'store-to-non-local', []],       // a global
    [41, 'expr', 0, false, 'store-to-non-local', []],
    [42, 'if', 0, true, null, ['out']],
    [42, 'expr', 1, true, null, ['out']],
    [43, 'expr', 0, false, 'no-candidate-write', []],       // read-modify-write only
    [44, 'expr', 0, true, null, ['tmp']],                   // a call inside a comma expression
    [45, 'expr', 0, false, 'later-read', ['key']],          // a later call takes key
    [46, 'expr', 0, true, null, ['key']],
  ]);
});

test('f-flow: break, switch and goto reachability', () => {
  const { rec, f } = load('f-flow', 'flow');
  assert.equal(f.ok, true, f.why);
  expectAll(rec, f, [
    [14, 'expr', 0, false, 'later-read', ['k']],
    [15, 'if', 0, false],                                  // a call on nothing and a goto
    [18, 'expr', 0, true, null, ['s']],                    // break skips case 2, which reads s
    [21, 'expr', 0, true, null, ['s']],
    [26, 'expr', 0, false, 'later-read', ['k']],           // the call at the label takes k
    [27, 'expr', 0, false, 'no-candidate-write', []],
    [29, 'expr', 0, true, null, ['k']],                    // the label's statement, return follows
  ]);
  assert.deepEqual(f.stmts[rec.stmts.find((s) => s.beginLine === 15).id].fails.sort(), ['call-not-on-candidate', 'goto', 'no-candidate-write']);
});

test('a record that does not line up with the AST gives no F at all', () => {
  const { ast, src, rec } = load('f-flow', 'flow');
  const bad = { ...rec, stmts: rec.stmts.map((s, i) => (i === 2 ? { ...s, beginOffset: s.beginOffset + 1 } : s)) };
  const f = filterF(ast, src, bad);
  assert.equal(f.ok, false);
  assert.match(f.why, /does not line up/);
  assert.deepEqual(f.stmts, {});
  const short = { ...rec, stmts: rec.stmts.slice(1) };
  assert.equal(filterF(ast, src, short).ok, false);
});

test('statementNodes visits the positions the base enumerator lists, in its order', () => {
  const { ast, rec } = load('f-basic', 'target');
  const fd = findFunction(parseAstStream(ast), 'target');
  const body = fd.inner.find((c) => c.kind === 'CompoundStmt');
  assert.deepEqual(statementNodes(body).map((x) => x.kind), rec.stmts.map((s) => s.kind));
});

test('declClass: object classes by declared type, never by name', () => {
  const v = (qualType, role, extra = {}) => declClass({ type: { qualType }, ...extra }, role);
  assert.equal(v('unsigned char[32]', 'local'), 'agg-local');
  assert.equal(v('struct ctx', 'local'), 'agg-local');
  assert.equal(v('unsigned char[32]', 'local', { storageClass: 'static' }), 'other');
  assert.equal(v('unsigned char *', 'local'), 'ptr-local');
  assert.equal(v('int', 'local'), 'scalar');
  assert.equal(v('const char *', 'param'), 'ptr-param');
  assert.equal(v('size_t', 'param'), 'scalar');
  assert.equal(declClass({ type: { qualType: 'key_t', desugaredQualType: 'unsigned char[16]' } }, 'local'), 'agg-local');
});

test('neverCompletes: return / goto / break, blocks and if-else', () => {
  const R = { kind: 'ReturnStmt' };
  const E = { kind: 'CallExpr' };
  assert.equal(neverCompletes(R), true);
  assert.equal(neverCompletes({ kind: 'CompoundStmt', inner: [E, R] }), true);
  assert.equal(neverCompletes({ kind: 'CompoundStmt', inner: [E] }), false);
  assert.equal(neverCompletes({ kind: 'IfStmt', hasElse: true, inner: [E, R, { kind: 'GotoStmt' }] }), true);
  assert.equal(neverCompletes({ kind: 'IfStmt', hasElse: true, inner: [E, R, E] }), false);
  assert.equal(neverCompletes({ kind: 'IfStmt', inner: [E, R] }), false);
  assert.equal(neverCompletes({ kind: 'LabelStmt', inner: [R] }), true);
  assert.equal(neverCompletes({ kind: 'WhileStmt', inner: [E, R] }), false);
});
