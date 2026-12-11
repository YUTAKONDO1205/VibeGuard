import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addTables, cohenKappa, consensus, mapEraser, nameSet, sameSet, unitTable } from '../lib/agree.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA = join(HERE, '..', 'data');

// a loop on 10-12 whose body is 11; an if on 14-16 holding 15; a bare statement on 18
const S = [
  { id: 'L', beginLine: 10, endLine: 12, parentId: null },
  { id: 'Lb', beginLine: 11, endLine: 11, parentId: 'L' },
  { id: 'I', beginLine: 14, endLine: 16, parentId: null },
  { id: 'Ib', beginLine: 15, endLine: 15, parentId: 'I' },
  { id: 'X', beginLine: 18, endLine: 18, parentId: null },
];

test('mapEraser: exact, inside (a labelled block), containing, unmapped', () => {
  assert.deepEqual(mapEraser(S, { beginLine: 10, endLine: 12 }), { ids: ['L'], how: 'exact' });
  assert.deepEqual(mapEraser(S, { beginLine: 15, endLine: 15 }), { ids: ['Ib'], how: 'exact' });
  assert.deepEqual(mapEraser(S, { beginLine: 9, endLine: 13 }), { ids: ['L'], how: 'inside' });
  assert.deepEqual(mapEraser(S, { beginLine: 13, endLine: 19 }), { ids: ['I', 'X'], how: 'inside' });
  assert.deepEqual(mapEraser(S, { beginLine: 11, endLine: 12 }), { ids: ['Lb'], how: 'inside' });
  assert.deepEqual(mapEraser(S, { beginLine: 12, endLine: 12 }), { ids: ['L'], how: 'containing' });
  assert.deepEqual(mapEraser(S, { beginLine: 30, endLine: 30 }), { ids: [], how: 'unmapped' });
});

test('mapEraser: a loop and its one-line body on the same line -> the outermost', () => {
  const s = [{ id: 'L', beginLine: 5, endLine: 5, parentId: null }, { id: 'B', beginLine: 5, endLine: 5, parentId: 'L' }];
  assert.deepEqual(mapEraser(s, { beginLine: 5, endLine: 5 }), { ids: ['L'], how: 'exact' });
});

test('unitTable counts every statement once and lists the disagreements', () => {
  const t = unitTable(S, new Set(['L', 'X']), new Set(['L', 'Ib']));
  assert.deepEqual({ a11: t.a11, a10: t.a10, a01: t.a01, a00: t.a00 }, { a11: 1, a10: 1, a01: 1, a00: 2 });
  assert.deepEqual(t.disagreements.map((d) => [d.stmtId, d.A, d.B]), [['Ib', 0, 1], ['X', 1, 0]]);
});

test('cohenKappa: perfect, chance-level, undefined', () => {
  assert.equal(cohenKappa({ a11: 5, a10: 0, a01: 0, a00: 5 }), 1);
  assert.equal(cohenKappa({ a11: 25, a10: 25, a01: 25, a00: 25 }), 0);
  assert.equal(cohenKappa({ a11: 0, a10: 0, a01: 0, a00: 7 }), null);
  assert.equal(cohenKappa({ a11: 0, a10: 0, a01: 0, a00: 0 }), null);
  // textbook: po=0.7, pA=pB=0.5 -> pe=0.5 -> 0.4
  assert.ok(Math.abs(cohenKappa({ a11: 35, a10: 15, a01: 15, a00: 35 }) - 0.4) < 1e-12);
  assert.deepEqual(addTables([{ a11: 1, a10: 2, a01: 3, a00: 4 }, { a11: 1, a10: 1, a01: 1, a00: 1 }]), { a11: 2, a10: 3, a01: 4, a00: 5 });
});

test('consensus: agreed units take the statement lines; a disagreement without an adjudication is pending', () => {
  const A = { erasers: [{ beginLine: 9, endLine: 13, object: 'k' }, { beginLine: 14, endLine: 16, object: 's' }] };
  const B = { erasers: [{ beginLine: 10, endLine: 12, object: 'k' }, { beginLine: 15, endLine: 15, object: 's' }] };
  const c = consensus(S, A, B);
  assert.deepEqual(c.erasers.map((e) => [e.stmtId, e.beginLine, e.endLine, e.object]), [['L', 10, 12, 'k']]);
  assert.deepEqual(c.pending, [{ stmtId: 'I' }, { stmtId: 'Ib' }]);
});

test('consensus: adjudications decide, and are recorded', () => {
  const A = { erasers: [{ beginLine: 14, endLine: 16, object: 's' }] };
  const B = { erasers: [{ beginLine: 15, endLine: 15, object: 's' }] };
  const adj = [{ stmtId: 'I', decision: 0, reason: 'guard' }, { stmtId: 'Ib', decision: 1, reason: 'inner' }];
  const c = consensus(S, A, B, adj);
  assert.deepEqual(c.pending, []);
  assert.deepEqual(c.erasers.map((e) => e.stmtId), ['Ib']);
  assert.deepEqual(c.applied.map((x) => [x.stmtId, x.decision]), [['I', 0], ['Ib', 1]]);
});

test('consensus: an agreed range outside the AST is kept as inactiveBranch; a one-sided one is pending', () => {
  const A = { erasers: [{ beginLine: 30, endLine: 30, object: 't' }, { beginLine: 40, endLine: 41, object: 'u' }] };
  const B = { erasers: [{ beginLine: 30, endLine: 30, object: 't' }] };
  const c = consensus(S, A, B);
  assert.deepEqual(c.erasers, [{ beginLine: 30, endLine: 30, object: 't', stmtId: null, inactiveBranch: true }]);
  assert.deepEqual(c.pending, [{ range: '40-41' }]);
});

test('nameSet / sameSet accept strings and {name} objects', () => {
  assert.deepEqual(nameSet(['key', { name: 'key' }, 'vk ey']), ['key', 'vkey']);
  assert.ok(sameSet(['a', 'b'], [{ name: 'b' }, 'a']));
  assert.ok(!sameSet(['a'], []));
});

test('tracked agreement record is consistent and meets the prereg threshold', () => {
  const a = JSON.parse(readFileSync(join(DATA, 'agreement.json'), 'utf8'));
  assert.equal(a.units, a.a11 + a.a10 + a.a01 + a.a00);
  assert.ok(Math.abs(cohenKappa(a) - a.kappa) < 1e-12);
  assert.ok(a.kappa >= a.threshold, `kappa ${a.kappa} below ${a.threshold}`);
  for (const d of a.disagreements) assert.equal(d.adjudicated.length, d.units.length, 'every disagreeing unit adjudicated');
  const strataFiles = Object.values(a.strata).reduce((n, s) => n + s.files, 0);
  assert.equal(strataFiles, a.files);
});

test('tracked dev labels hold r2 files only, each eraser with a statement id', () => {
  const d = JSON.parse(readFileSync(join(DATA, 'labels-dev.json'), 'utf8'));
  assert.ok(d.labels.length > 0);
  for (const l of d.labels) {
    assert.match(l.id, /^(fable|haiku|opus|sonnet)_[NSE]_[a-z]+_r[123]$/);
    for (const e of l.erasers) assert.equal(typeof e.stmtId, 'string', `${l.id}: eraser without stmtId`);
  }
  const f = JSON.parse(readFileSync(join(DATA, 'freeze.json'), 'utf8'));
  assert.match(f.labelsV1Sha256, /^[0-9a-f]{64}$/);
  assert.match(f.heldoutLabelsSha256, /^[0-9a-f]{64}$/);
});
