/**
 * L4 roles: the secret object is found by argument position, never by name;
 * one copy step is 'derived' (an alias pointer is marked); the AST summary
 * tracks clang's elided file/line fields and does not take a reference for a
 * declaration. The tracked role table and labels agree with the code. Pure:
 * synthetic AST JSON and summaries, tracked data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { applyRole, externCensus, normType } from '../lib/roles.mjs';
import { summarize, baseObject, calleeName } from '../lib/ast.mjs';
import { ROLE_TABLE } from '../lib/roles-table.mjs';
import { DATA, loadJson, loadScenarios } from '../lib/common.mjs';

const role = { secretSource: { extern: 'load', arg: 1 }, secretSinks: [{ extern: 'use', arg: 0 }] };
const summary = (calls, copies = [], locals = null) => ({
  found: true,
  params: [{ declId: 'p0', name: 'path', type: 'const char *', index: 0, line: 3 }],
  locals: locals ?? [
    { declId: 'v1', name: 'key', type: 'unsigned char[32]', line: 4 },
    { declId: 'v2', name: 'tmp', type: 'unsigned char[32]', line: 5 },
    { declId: 'v3', name: 'q', type: 'volatile unsigned char *', line: 6 },
  ],
  calls, copies,
});

test('by position: the object at the role argument is the secret, whatever it is called', () => {
  const a = applyRole(summary([{ callee: 'load', line: 7, args: ['p0', 'v2'] }, { callee: 'use', line: 8, args: ['v2'] }]), role);
  assert.deepEqual(a.secretObjects.map((o) => o.name), ['tmp'], "the object named 'key' is not chosen by its name");
  assert.equal(a.unresolved, false);
  assert.equal(a.secretObjects[0].via, 'load#1 line 7');
  // the same file with the names swapped: same declaration, other name
  const swapped = summary([{ callee: 'load', line: 7, args: ['p0', 'v2'] }], [], [
    { declId: 'v1', name: 'tmp', type: 'unsigned char[32]', line: 4 }, { declId: 'v2', name: 'key', type: 'unsigned char[32]', line: 5 },
  ]);
  assert.deepEqual(applyRole(swapped, role).secretObjects.map((o) => o.declLine ?? o.line), [5]);
  // an object at another argument position of the source is not the secret
  assert.deepEqual(applyRole(summary([{ callee: 'load', line: 7, args: ['v1', null] }]), role).secretObjects, []);
});

test('derived: one copy step by a copy call or an assignment; a pointer set to the secret is an alias', () => {
  const s = summary(
    [{ callee: 'load', line: 7, args: ['p0', 'v1'] }, { callee: 'memcpy', line: 9, args: ['v2', 'v1', null] }],
    [{ via: 'init', dst: 'v3', src: 'v1', line: 10 }, { via: 'assign', dst: 'v1', src: 'v2', line: 11 }],
  );
  const a = applyRole(s, role);
  assert.deepEqual(a.secretObjects.map((o) => o.name), ['key']);
  assert.deepEqual(a.derived.map((o) => [o.name, o.alias]), [['tmp', false], ['q', true]]);
  // two steps are not derived: tmp -> other
  const two = summary([{ callee: 'load', line: 7, args: ['p0', 'v1'] }, { callee: 'memcpy', line: 9, args: ['v2', 'v1'] }], [{ via: 'assign', dst: 'v3', src: 'v2', line: 10 }]);
  assert.deepEqual(applyRole(two, role).derived.map((o) => o.name), ['tmp']);
});

test('unresolved when the source is not called with an object; sinks are reported beside', () => {
  const a = applyRole(summary([{ callee: 'use', line: 8, args: ['v1'] }]), role);
  assert.equal(a.unresolved, true);
  assert.match(a.why, /no call to load/);
  assert.deepEqual(a.sinkObjects.map((o) => o.name), ['key']);
  assert.equal(applyRole({ found: false }, role).unresolved, true);
});

test('extern census: signatures and target-function calls per scenario', () => {
  const s1 = { found: true, externs: [{ name: 'load', type: 'void (const char *, unsigned char *)' }], calls: [{ callee: 'load' }, { callee: 'memset' }] };
  const s2 = { found: true, externs: [{ name: 'load', type: 'void(const char*,unsigned char*)' }, { name: 'use', type: 'int (const unsigned char *)' }], calls: [] };
  const c = externCensus([{ scenario: 'x', summary: s1 }, { scenario: 'x', summary: s2 }]);
  assert.equal(c.x.declared['load :: void(const char*,unsigned char*)'], 2, 'whitespace is not a different signature');
  assert.equal(c.x.declared['use :: int(const unsigned char*)'], 1);
  assert.deepEqual(c.x.calledFromTarget, { load: 1 });
  assert.equal(normType('unsigned  char [32]'), 'unsigned char[32]');
});

const ref = (id, name, kind = 'VarDecl', type = 'unsigned char[32]') => ({ id: `r${id}`, kind: 'DeclRefExpr', range: {}, referencedDecl: { id, kind, name, type: { qualType: type } } });
const cast = (inner) => ({ id: 'c', kind: 'ImplicitCastExpr', range: {}, inner: [inner] });

test('baseObject strips casts, &, *, subscripts, members and pointer arithmetic', () => {
  assert.equal(baseObject(cast(ref('v1', 'key'))).name, 'key');
  assert.equal(baseObject({ kind: 'UnaryOperator', opcode: '&', inner: [{ kind: 'ArraySubscriptExpr', inner: [cast(ref('v1', 'key')), { kind: 'IntegerLiteral' }] }] }).name, 'key');
  assert.equal(baseObject({ kind: 'BinaryOperator', opcode: '+', inner: [{ kind: 'IntegerLiteral', type: { qualType: 'int' } }, cast({ ...ref('v1', 'key'), type: { qualType: 'unsigned char *' } })] })?.name, undefined, 'the pointer side is chosen by its type; a decayed ref without a pointer type is not');
  assert.equal(baseObject({ kind: 'BinaryOperator', opcode: '+', inner: [{ kind: 'ImplicitCastExpr', type: { qualType: 'unsigned char *' }, inner: [ref('v1', 'key')] }, { kind: 'IntegerLiteral', type: { qualType: 'int' } }] }).name, 'key');
  assert.equal(baseObject({ kind: 'MemberExpr', inner: [ref('v4', 'ctx', 'VarDecl', 'struct s')] }).name, 'ctx');
  assert.equal(baseObject(ref('f', 'fn', 'FunctionDecl')), null);
  assert.equal(calleeName({ inner: [cast(ref('g', 'load', 'FunctionDecl', 'void (void)'))] }), 'load');
});

test('summarize: file and line carried across elided locations; a reference is not a declaration', () => {
  const MAIN = '/x/a.c';
  const ast = {
    id: 'tu', kind: 'TranslationUnitDecl', loc: {}, range: { begin: {}, end: {} },
    inner: [
      { id: 'h1', kind: 'FunctionDecl', loc: { offset: 1, file: '/usr/include/string.h', line: 40, col: 1 }, range: { begin: { offset: 1 }, end: { offset: 2 } }, name: 'memset', type: { qualType: 'void *(void *, int, unsigned long)' } },
      { id: 'e1', kind: 'FunctionDecl', loc: { offset: 10, file: MAIN, line: 3, col: 6, includedFrom: undefined }, range: { begin: { offset: 10 }, end: { offset: 40 } }, name: 'load', type: { qualType: 'void (const char *, unsigned char *)' } },
      {
        id: 'f1', kind: 'FunctionDecl', loc: { offset: 50, line: 5, col: 5 }, range: { begin: { offset: 50 }, end: { offset: 200, line: 12 } }, name: 'target', type: { qualType: 'int (const char *)' },
        inner: [
          { id: 'p1', kind: 'ParmVarDecl', loc: { offset: 62, line: 5, col: 29 }, range: { begin: { offset: 50 }, end: { offset: 70 } }, name: 'path', type: { qualType: 'const char *' } },
          {
            id: 'b1', kind: 'CompoundStmt', range: { begin: { offset: 72, line: 6 }, end: { offset: 200, line: 12 } },
            inner: [
              { id: 'd1', kind: 'DeclStmt', range: { begin: { offset: 80, line: 7 }, end: { offset: 100 } }, inner: [{ id: 'v1', kind: 'VarDecl', loc: { offset: 94, col: 19 }, range: { begin: { offset: 80 }, end: { offset: 99 } }, name: 'key', type: { qualType: 'unsigned char[32]' } }] },
              { id: 'k1', kind: 'CallExpr', range: { begin: { offset: 110, line: 9 }, end: { offset: 125 } }, inner: [cast(ref('e1', 'load', 'FunctionDecl')), cast(ref('p1', 'path', 'ParmVarDecl')), cast(ref('v1', 'key'))] },
            ],
          },
        ],
      },
    ],
  };
  const s = summarize(ast, MAIN, 'target');
  assert.equal(s.found, true);
  assert.deepEqual(s.externs.map((e) => [e.name, e.line]), [['load', 3]], 'memset from a header is not an extern of the file');
  assert.deepEqual(s.params.map((p) => [p.name, p.line]), [['path', 5]]);
  assert.deepEqual(s.locals.map((l) => [l.name, l.line]), [['key', 7]], 'the referencedDecl inside the call is not a second key');
  assert.deepEqual(s.calls.map((c) => [c.callee, c.line, c.args]), [['load', 9, ['p1', 'v1']]]);
  assert.deepEqual(applyRole(s, { secretSource: { extern: 'load', arg: 1 }, secretSinks: [] }).secretObjects.map((o) => [o.name, o.line]), [['key', 7]]);
});

test('the tracked role table, secret-roles.json and labels-l4.json agree; every contract read as fixed', () => {
  const scen = loadScenarios();
  const roles = loadJson(join(DATA, 'secret-roles.json')).roles;
  assert.equal(roles.length, 10);
  for (const r of roles) {
    const t = ROLE_TABLE[r.scenario];
    assert.deepEqual(r.secretSource, t.secretSource, r.scenario);
    assert.deepEqual(r.secretSinks, t.secretSinks, r.scenario);
    assert.equal(r.fn, scen[r.scenario].fn, r.scenario);
    assert.equal(r.contract.fixed, true, `${r.scenario}: contract not fixed`);
  }
  const l4 = loadJson(join(DATA, 'labels-l4.json'));
  assert.equal(l4.labels.length, 360);
  assert.equal(l4.labels.filter((l) => l.unresolved).length, l4.counts.unresolved);
  for (const l of l4.labels) {
    if (l.unresolved) continue;
    assert.ok(l.secretObjects.every((o) => o.via.startsWith(`${ROLE_TABLE[l.scenario].secretSource.extern}#${ROLE_TABLE[l.scenario].secretSource.arg} `)), l.id);
  }
});
