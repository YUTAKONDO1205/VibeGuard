// Pure: the arms over the recorded fixture.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { flowSummary } from '../lib/ast-flow.mjs';
import {
  candidatesOf, structRow, STRUCT_COLUMNS, structRowNx, STRUCT_COLUMNS_NX, a2rScore, a3Scores, a3ScoresAll,
} from '../lib/arms.mjs';
import { rankBy } from '../lib/cv.mjs';

const fx = (n) => fileURLToPath(new URL(`./fixtures/${n}`, import.meta.url));
const s = flowSummary(readFileSync(fx('flow-basic.ast.json'), 'utf8'), readFileSync(fx('flow-basic.c')), 'target', 'flow-basic.c');
const cands = candidatesOf(s);
const by = (name) => cands.find((c) => c.name === name);
const col = (row, cols, k) => row[cols.indexOf(k)];

test('candidates in declaration order: parameters, then local aggregates', () => {
  assert.deepEqual(cands.map((c) => c.name), ['name', 'result', 'key', 'copy']);
});

test('A2 rows read no identifier and carry the structural columns', () => {
  const r = structRow(by('key').facts);
  assert.equal(r.length, STRUCT_COLUMNS.length);
  assert.equal(col(r, STRUCT_COLUMNS, 'local*outExtIn'), 1);
  assert.equal(col(r, STRUCT_COLUMNS, 'inExtOut*outExtIn'), 1);
  assert.equal(col(r, STRUCT_COLUMNS, 'log2Bytes'), 5);
  const facts = { ...by('key').facts };
  assert.deepEqual(structRow({ ...facts }), r, 'a function of the facts alone');
});

test('A2nx merges the extern and library classes', () => {
  const copy = structRowNx(by('copy').facts);
  assert.equal(copy.length, STRUCT_COLUMNS_NX.length);
  assert.equal(col(copy, STRUCT_COLUMNS_NX, 'inBodilessOut'), 1, 'copy is filled by the library call');
  const key = structRowNx(by('key').facts);
  assert.equal(col(key, STRUCT_COLUMNS_NX, 'outBodilessIn'), 1);
});

test('A2r picks the object an extern fills and an extern reads', () => {
  const r = rankBy(cands.map((c) => ({ id: c.id, declOffset: c.declOffset, score: a2rScore(c.facts) })));
  assert.equal(r[0].id, by('key').id);
  assert.equal(a2rScore(by('key').facts), 7);
});

test('A3 ranks the remaining candidates by copy edges out of the declared object', () => {
  const r = rankBy(a3Scores(s, by('key').id));
  assert.deepEqual(r.map((x) => [x.id.split('@')[0], x.score]), [['local:copy', 2], ['param:result', 1], ['param:name', 0]]);
  const all = rankBy(a3ScoresAll(s, by('key').id));
  assert.deepEqual(all.slice(0, 2).map((x) => x.id.split('@')[0]).sort(), ['local:alias', 'local:copy'], 'the alias is outside the prereg unit');
});
