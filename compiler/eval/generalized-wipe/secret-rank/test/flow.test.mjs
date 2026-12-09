// Pure: reads a recorded clang-18 AST (test/fixtures/flow-basic.*), runs no compiler.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  flowSummary, structFacts, copyEdgesFrom, functionDecls, calleeClass, paramKind, builtinSize, baseDecl, refsIn, FLOW_SCHEMA,
} from '../lib/ast-flow.mjs';
import { parseAstStream } from '../../base/lib/stmts.mjs';

const fx = (n) => fileURLToPath(new URL(`./fixtures/${n}`, import.meta.url));
const AST = readFileSync(fx('flow-basic.ast.json'), 'utf8');
const SRC = readFileSync(fx('flow-basic.c'));
const summary = flowSummary(AST, SRC, 'target', 'flow-basic.c');
const objId = (name) => summary.objects.find((o) => o.name === name).id;

test('callee class comes from where the callee is declared and whether it has a body', () => {
  const tu = parseAstStream(AST)[0];
  const decls = functionDecls(tu, 'flow-basic.c');
  const cls = Object.fromEntries([...decls.keys()].map((k) => [k, calleeClass(decls.get(k))]));
  assert.equal(cls.fill_secret, 'ext');
  assert.equal(cls.use_secret, 'ext');
  assert.equal(cls.scrub, 'def');
  assert.equal(cls.lib_copy, 'lib', 'declared in an included header');
  assert.equal(cls.target, 'def');
  assert.equal(calleeClass(undefined), 'lib');
});

test('the summary lists the stmt-v1 objects and every call of the target', () => {
  assert.equal(summary.schema, FLOW_SCHEMA);
  assert.deepEqual(summary.objects.map((o) => o.name).sort(), ['alias', 'copy', 'key', 'name', 'rc', 'result']);
  assert.deepEqual(summary.objects.filter((o) => o.candidate).map((o) => o.name).sort(), ['copy', 'key', 'name', 'result']);
  assert.deepEqual(summary.flow.calls.map((c) => `${c.callee}:${c.cls}`), [
    'fill_secret:ext', 'lib_copy:lib', 'use_secret:ext', 'scrub:def', 'scrub:def',
  ]);
  const uc = summary.flow.calls[2];
  assert.deepEqual(uc.args.map((a) => [a.base, a.kind]), [[objId('key'), 'in'], [objId('result'), 'out']]);
  assert.equal(summary.stmtCounts.call, 4, 'four call statements; the fifth call is inside an assignment');
  assert.ok(summary.flow.returns.some((r) => r.refs.includes(objId('rc'))));
});

test('structural facts: inflow and outflow by callee class and parameter kind', () => {
  const f = structFacts(summary);
  const key = f[objId('key')], copy = f[objId('copy')], result = f[objId('result')], name = f[objId('name')];
  assert.equal(key.inExtOut, 1);
  assert.equal(key.outExtIn, 1);
  assert.equal(key.outLibIn, 1);
  assert.equal(key.inDefOut, 1);
  assert.equal(key.upstreamOfLocal, 1, 'key feeds copy through a library call');
  assert.equal(key.downstreamOfLocal, 0);
  assert.equal(key.bytes, 32);
  assert.equal(key.elemByte, 1);
  assert.equal(copy.inLibOut, 1);
  assert.equal(copy.downstreamOfLocal, 1);
  assert.equal(result.isOutParam, 1);
  assert.equal(result.inExtOut, 1);
  assert.equal(result.role, 'param');
  assert.equal(name.constPointee, 1);
  assert.equal(name.inExtOut + name.outExtIn, 0);
  assert.equal(f[objId('alias')], undefined, 'a local pointer is not a candidate');
});

test('one-step copy edges out of an object', () => {
  const e = copyEdgesFrom(summary, objId('key'));
  assert.equal(e.get(objId('copy')), 2, 'library call with key in, copy out');
  assert.equal(e.get(objId('alias')), 2, 'initialiser');
  assert.equal(e.get(objId('result')), 1, 'extern call with key in, result out');
  assert.equal(e.has(objId('name')), false);
});

test('parameter kinds', () => {
  const cases = {
    'const unsigned char *': 'in', 'unsigned char *': 'out', 'void *': 'out', 'const void *': 'in',
    'char *const': 'out', 'const char **': 'out', 'const char *const *': 'in', 'int': 'val',
    'unsigned char [32]': 'out', 'const unsigned char [48]': 'in', 'void (*)(int)': 'val',
    'volatile unsigned char *': 'out', 'char *restrict': 'out', '': 'unk',
  };
  for (const [t, k] of Object.entries(cases)) assert.equal(paramKind(t), k, t);
});

test('builtin sizes', () => {
  assert.equal(builtinSize('unsigned char'), 1);
  assert.equal(builtinSize('const char'), 1);
  assert.equal(builtinSize('unsigned int'), 4);
  assert.equal(builtinSize('unsigned long'), 8);
  assert.equal(builtinSize('char *'), 8);
  assert.equal(builtinSize('struct ctx'), null);
});

test('baseDecl strips casts, address-of, subscripts and pointer arithmetic', () => {
  const ref = { kind: 'DeclRefExpr', referencedDecl: { id: 'd1', kind: 'VarDecl' }, type: { qualType: 'unsigned char[8]' } };
  const lit = { kind: 'IntegerLiteral', type: { qualType: 'int' } };
  assert.equal(baseDecl({ kind: 'CStyleCastExpr', inner: [{ kind: 'UnaryOperator', opcode: '&', inner: [{ kind: 'ArraySubscriptExpr', inner: [ref, lit] }] }] }), 'd1');
  assert.equal(baseDecl({ kind: 'BinaryOperator', opcode: '+', inner: [lit, ref] }), 'd1');
  assert.equal(baseDecl({ kind: 'DeclRefExpr', referencedDecl: { id: 'f', kind: 'FunctionDecl' } }), null);
  assert.equal(baseDecl(lit), null);
});

test('a sizeof operand is not a read', () => {
  const ref = { kind: 'DeclRefExpr', referencedDecl: { id: 'k', kind: 'VarDecl' } };
  assert.deepEqual([...refsIn({ kind: 'UnaryExprOrTypeTraitExpr', name: 'sizeof', inner: [ref] })], []);
  assert.deepEqual([...refsIn({ kind: 'BinaryOperator', opcode: '+', inner: [ref, { kind: 'UnaryExprOrTypeTraitExpr', inner: [ref] }] })], ['k']);
  const fill = summary.flow.calls[0];
  assert.deepEqual(fill.args.map((a) => [a.base, a.kind, a.refs.length]), [[objId('key'), 'out', 1], [null, 'val', 0]]);
});
