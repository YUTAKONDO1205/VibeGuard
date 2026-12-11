// Row selection (dev and the sealed held-out split, on synthetic manifests only),
// argument parsing, the structural knockout filter and phenotype normalisation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  selectRows, parseArgs, resolveRowPath, baseDecls, writeEvents, resolveAliases, structuralCandidates, normalisePhenotype,
} from '../lib/select.mjs';
import { scenarioOfFn, SCENARIOS } from '../lib/harness.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const RUNNER = join(HERE, '..', 'run-noninterference.mjs');

/** A synthetic corpus-v1 manifest. Held-out rows carry a field the runner must never pass on. */
function manifest() {
  return {
    schema: 'corpus-v1',
    rows: [
      { id: 'b_dev', split: 'dev', origin: 'r2', fam: 'erasure', path: 'compiler/x/b.c', fn: SCENARIOS.aeskey.fn, scenario: 'aeskey' },
      { id: 'a_dev', split: 'dev', origin: 'r2', fam: 'erasure', path: 'compiler/x/a.c', fn: SCENARIOS.token.fn },
      { id: 'c_dev_other', split: 'dev', origin: 'r2', fam: 'authz', path: 'compiler/x/c.c', fn: 'check' },
      { id: 'd_dev_plant', split: 'dev', origin: 'l5', fam: 'erasure', path: 'gw-corpus/l5/d.c', fn: SCENARIOS.token.fn },
      { id: 'h2', split: 'heldout', origin: 'synthetic', fam: 'erasure', path: 'gw-corpus/zz/h2.c', fn: SCENARIOS.pinpad.fn, plantedTruth: { secret: 'must-not-leak' } },
      { id: 'h1', split: 'heldout', path: 'compiler/x/h1.c', fn: 'unknown_fn', plantedTruth: [1, 2, 3] },
    ],
  };
}

test('selectRows dev: the r2 erasure rows only, sorted, with repo paths', () => {
  const rows = selectRows(manifest(), 'dev', scenarioOfFn);
  assert.deepEqual(rows.map((r) => r.id), ['a_dev', 'b_dev']);
  assert.deepEqual(rows[0], { id: 'a_dev', path: 'compiler/x/a.c', pathBase: 'repo', fn: SCENARIOS.token.fn, scenario: 'token' });
  // the scenario comes from the function, never from the manifest's own label
  assert.equal(rows[1].scenario, 'aeskey');
});

test('selectRows heldout: id, path and fn only; gw-corpus/ paths are lab paths; nothing else passes through', () => {
  const rows = selectRows(manifest(), 'heldout', scenarioOfFn);
  assert.deepEqual(rows.map((r) => r.id), ['h1', 'h2']);
  for (const r of rows) assert.deepEqual(Object.keys(r).sort(), ['fn', 'id', 'path', 'pathBase', 'scenario']);
  assert.ok(!JSON.stringify(rows).includes('must-not-leak'));
  assert.equal(rows.find((r) => r.id === 'h2').pathBase, 'lab');
  assert.equal(rows.find((r) => r.id === 'h2').scenario, 'pinpad');
  assert.equal(rows.find((r) => r.id === 'h1').pathBase, 'repo');
  assert.equal(rows.find((r) => r.id === 'h1').scenario, null);
  assert.throws(() => selectRows(manifest(), 'test', scenarioOfFn));
  assert.deepEqual(selectRows({}, 'heldout', scenarioOfFn), []);
});

test('resolveRowPath: lab rows under the lab, repo rows under the repo, no escapes', () => {
  const roots = { lab: (rel) => `/LAB/${rel}`, repo: '/REPO/' };
  assert.equal(resolveRowPath({ path: 'gw-corpus/zz/h2.c', pathBase: 'lab' }, roots), '/LAB/gw-corpus/zz/h2.c');
  assert.equal(resolveRowPath({ path: 'compiler/x/a.c', pathBase: 'repo' }, roots), '/REPO/compiler/x/a.c');
  assert.throws(() => resolveRowPath({ path: '../etc/passwd', pathBase: 'repo' }, roots));
  assert.throws(() => resolveRowPath({ path: '', pathBase: 'lab' }, roots));
});

test('parseArgs: phases, the split, and refusals with exit code 4', () => {
  const a = parseArgs(['--phase', 'cells', '--split', 'heldout', '--conc', '2']);
  assert.equal(a.phase, 'cells');
  assert.equal(a.split, 'heldout');
  assert.equal(a.conc, 2);
  assert.equal(parseArgs(['--check']).check, true);
  assert.equal(parseArgs(['--check']).sample, 10);
  assert.equal(parseArgs(['--rows', '--split', 'heldout']).dryRows, true);
  assert.deepEqual(parseArgs(['--phase', 'all', '--only', 'a,b']).only, ['a', 'b']);
  for (const bad of [[], ['--phase', 'nope'], ['--phase', 'cells', '--split', 'test'], ['--phase', 'cells', '--conc', '0'],
    ['--phase', 'cells', '--limit', '-1'], ['--phase'], ['--frobnicate'], ['--check', '--sample', '0']]) {
    assert.throws(() => parseArgs(bad), (e) => e.exitCode === 4, JSON.stringify(bad));
  }
});

test('parseArgs: the object-region phases; held-out heap needs an explicit plants file', () => {
  assert.equal(parseArgs(['--phase', 'validate-heap']).phase, 'validate-heap');
  assert.equal(parseArgs(['--phase', 'heap']).phase, 'heap');
  assert.throws(() => parseArgs(['--phase', 'heap', '--split', 'heldout']), (e) => e.exitCode === 4);
  assert.equal(parseArgs(['--phase', 'heap', '--split', 'heldout', '--plants', 'gw-corpus/l3-heldout/truth.json']).plants, 'gw-corpus/l3-heldout/truth.json');
});

test('parseArgs: the post-hoc scenario phases; held-out added-harness needs an explicit plants file', () => {
  assert.equal(parseArgs(['--phase', 'validate-added']).phase, 'validate-added');
  assert.equal(parseArgs(['--phase', 'added-harness']).phase, 'added-harness');
  assert.equal(parseArgs(['--phase', 'validate-early']).phase, 'validate-early');
  assert.throws(() => parseArgs(['--phase', 'added-harness', '--split', 'heldout']), (e) => e.exitCode === 4);
  assert.equal(parseArgs(['--phase', 'added-harness', '--split', 'heldout', '--plants', 'gw-corpus/l3-heldout/truth.json']).split, 'heldout');
});

test('parseArgs: held-out L3 needs an explicit plants file', () => {
  assert.throws(() => parseArgs(['--phase', 'l3', '--split', 'heldout']), (e) => e.exitCode === 4);
  assert.equal(parseArgs(['--phase', 'l3', '--split', 'heldout', '--plants', 'gw-corpus/l3-heldout/truth.json']).plants, 'gw-corpus/l3-heldout/truth.json');
  assert.equal(parseArgs(['--phase', 'l3']).plants, null);
});

test('the runner: --rows --split heldout on a synthetic manifest lists id/path-base/fn only, without touching the lab', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gw-ni-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const m = join(dir, 'manifest.json');
  writeFileSync(m, JSON.stringify(manifest()));
  const env = { ...process.env };
  delete env.LAB;
  const r = spawnSync(process.execPath, [RUNNER, '--rows', '--split', 'heldout', '--manifest', m], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.deepEqual(lines, [`h1\trepo\tunknown_fn\t-`, `h2\tlab\t${SCENARIOS.pinpad.fn}\tpinpad`, '2 rows (heldout)']);
  assert.ok(!r.stdout.includes('must-not-leak'));
  const bad = spawnSync(process.execPath, [RUNNER, '--phase', 'cells', '--split', 'nope'], { encoding: 'utf8', env });
  assert.equal(bad.status, 4);
});

// ---- the structural filter on a hand-made clang AST ------------------------------

const ref = (id, name) => ({ kind: 'DeclRefExpr', referencedDecl: { id, name } });
const cast = (x) => ({ kind: 'ImplicitCastExpr', inner: [x] });
const at = (offset, node) => ({ ...node, range: { begin: { offset }, end: { offset: offset + 5 } } });
/*
 * void f(unsigned char *out) {
 *   unsigned char key[32];        // decl at 30, candidate
 *   unsigned char *p = key;       // decl at 60, a pointer set from key
 *   int n = 0;                    // decl at 90, not a candidate
 *   fill(key);                    // s1 [100,110): a call given a candidate
 *   p[0] = 1;                     // s2 [120,130): a store through an alias of key
 *   n++;                          // s3 [140,150): a store into a non-candidate
 *   use(n);                       // s4 [160,170): a call given a non-candidate
 *   out[0] = 2;                   // s5 [180,190): a store into a pointer parameter
 * }
 */
const fnDecl = {
  kind: 'FunctionDecl', name: 'f',
  inner: [
    { kind: 'ParmVarDecl', id: 'out1', name: 'out', loc: { offset: 10 }, type: { qualType: 'unsigned char *' } },
    {
      kind: 'CompoundStmt',
      inner: [
        { kind: 'DeclStmt', inner: [{ kind: 'VarDecl', id: 'k1', name: 'key', loc: { offset: 30 }, type: { qualType: 'unsigned char[32]' } }] },
        { kind: 'DeclStmt', inner: [{ kind: 'VarDecl', id: 'p1', name: 'p', loc: { offset: 60 }, type: { qualType: 'unsigned char *' }, init: 'c', inner: [cast(ref('k1', 'key'))] }] },
        { kind: 'DeclStmt', inner: [{ kind: 'VarDecl', id: 'n1', name: 'n', loc: { offset: 90 }, type: { qualType: 'int' }, init: 'c', inner: [{ kind: 'IntegerLiteral' }] }] },
        at(100, { kind: 'CallExpr', inner: [cast(ref('fill', 'fill')), cast(ref('k1', 'key'))] }),
        at(120, { kind: 'BinaryOperator', opcode: '=', inner: [{ kind: 'ArraySubscriptExpr', inner: [cast(ref('p1', 'p')), { kind: 'IntegerLiteral' }] }, { kind: 'IntegerLiteral' }] }),
        at(140, { kind: 'UnaryOperator', opcode: '++', inner: [ref('n1', 'n')] }),
        at(160, { kind: 'CallExpr', inner: [cast(ref('use', 'use')), cast(ref('n1', 'n'))] }),
        at(180, { kind: 'BinaryOperator', opcode: '=', inner: [{ kind: 'ArraySubscriptExpr', inner: [cast(ref('out1', 'out')), { kind: 'IntegerLiteral' }] }, { kind: 'IntegerLiteral' }] }),
      ],
    },
  ],
};
const rec = {
  objects: [
    { name: 'out', declOffset: 10, candidate: true },
    { name: 'key', declOffset: 30, candidate: true },
    { name: 'n', declOffset: 90, candidate: false },
  ],
  stmts: [100, 120, 140, 160, 180].map((o, i) => ({ id: `s${i + 1}`, beginOffset: o, endOffset: o + 10, ablatable: true, kind: 'expr' })),
};

test('baseDecls / writeEvents / resolveAliases', () => {
  assert.deepEqual(baseDecls(cast(ref('k1', 'key'))), ['k1']);
  assert.deepEqual(baseDecls({ kind: 'IntegerLiteral' }), []);
  const { writes, alias, decls } = writeEvents(fnDecl);
  assert.equal(writes.length, 5);
  assert.deepEqual([...alias.get('p1')], ['k1']);
  assert.equal(decls.get('k1').offset, 30);
  assert.deepEqual([...resolveAliases(['p1'], alias)].sort(), ['k1', 'p1']);
});

test('structuralCandidates: stores and calls into candidates, directly or through an alias; nothing by name', () => {
  assert.deepEqual([...structuralCandidates(rec, fnDecl)].sort(), ['s1', 's2', 's5']);
  // a statement that is not ablatable is never offered
  const r2 = { ...rec, stmts: rec.stmts.map((s) => (s.id === 's2' ? { ...s, ablatable: false } : s)) };
  assert.deepEqual([...structuralCandidates(r2, fnDecl)].sort(), ['s1', 's5']);
  // renaming the callee changes nothing: the filter never reads it
  const renamed = JSON.parse(JSON.stringify(fnDecl).replaceAll('"fill"', '"zz_other"'));
  assert.deepEqual([...structuralCandidates(rec, renamed)].sort(), ['s1', 's2', 's5']);
  // no candidate objects: no candidates
  assert.deepEqual([...structuralCandidates({ ...rec, objects: [] }, fnDecl)], []);
});

test('normalisePhenotype: an if gives way to a flipping statement inside it; a loop absorbs its body', () => {
  const stmts = [
    { id: 'L', kind: 'for' }, { id: 'a', kind: 'expr', parentId: 'L' },
    { id: 'I', kind: 'if' }, { id: 'b', kind: 'expr', parentId: 'I' },
    { id: 'c', kind: 'expr' },
  ];
  assert.deepEqual([...normalisePhenotype(stmts, new Set(['L', 'a']))], ['L']);
  assert.deepEqual([...normalisePhenotype(stmts, new Set(['I', 'b']))], ['b']);
  assert.deepEqual([...normalisePhenotype(stmts, new Set(['I']))], ['I']);
  assert.deepEqual([...normalisePhenotype(stmts, new Set(['a', 'c']))].sort(), ['a', 'c']);
  assert.deepEqual([...normalisePhenotype(stmts, new Set())], []);
});
