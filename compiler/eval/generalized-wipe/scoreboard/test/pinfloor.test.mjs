/**
 * lib/pinfloor.mjs (the post-hoc PIN floor) on synthetic rows, and the argument
 * refusals of run-pin-floor.mjs. Nothing here reads a lab directory.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { classAt, reclassRow, reclassNi, identityDiffs, rowFlips, rowDiffs, adoptionDiffs, VARIANTS, PIN_DIGITS } from '../lib/pinfloor.mjs';
import { l2Labels } from '../lib/labels.mjs';
import { phenotypeRows } from '../../noninterference/lib/phenotype.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const RUNNER = resolve(HERE, '../run-pin-floor.mjs');
const REPO = resolve(HERE, '../../../../..');

const cls = (len) => (len >= 8 ? 'RESIDUE' : len >= 1 ? 'FRAGMENT' : 'NONE');
const row = (o) => {
  const r = { schema: 'ni-v1', id: 'f1', scenario: 'pinpad', variant: 'w', arm: 'stock', compiler: 'clang-18', level: '-O2', profile: 'success', runLen: 0, inObject: null, objectBytes: 7, ...o };
  if (!('class' in o)) r.class = cls(r.runLen);
  r.windowClass = r.class;
  return r;
};

test('classAt: the floor is inclusive', () => {
  assert.equal(classAt(6, 6), 'RESIDUE');
  assert.equal(classAt(5, 6), 'FRAGMENT');
  assert.equal(classAt(0, 6), 'NONE');
  assert.equal(classAt(7, 8), 'FRAGMENT');
  assert.throws(() => classAt(-1, 8));
  assert.throws(() => classAt(3, 0));
  assert.equal(PIN_DIGITS, 6);
});

test('pin: a whole PIN becomes RESIDUE; shorter runs, other scenarios and refusals do not move', () => {
  const pin = VARIANTS.pin;
  assert.equal(reclassRow(row({ runLen: 6, inObject: true }), pin).class, 'RESIDUE');
  assert.equal(reclassRow(row({ runLen: 7, inObject: true }), pin).class, 'RESIDUE');
  assert.equal(reclassRow(row({ runLen: 5, inObject: true }), pin).class, 'FRAGMENT');
  assert.equal(reclassRow(row({ scenario: 'aeskey', runLen: 7, inObject: true }), pin).class, 'FRAGMENT');
  const refused = row({ runLen: 6, class: 'UNOBSERVED_REGION' });
  assert.equal(reclassRow(refused, pin), refused);
  const same = row({ runLen: 0 });
  assert.equal(reclassRow(same, pin), same, 'an unchanged row is the same object');
  const moved = reclassRow(row({ runLen: 6, inObject: true }), pin);
  assert.equal(moved.windowClass, 'RESIDUE');
});

test('pinInObject: a 6-byte run outside the PIN buffer stays FRAGMENT', () => {
  const v = VARIANTS.pinInObject;
  assert.equal(reclassRow(row({ runLen: 6, inObject: false }), v).class, 'FRAGMENT');
  assert.equal(reclassRow(row({ runLen: 6, inObject: true }), v).class, 'RESIDUE');
  assert.equal(reclassRow(row({ runLen: 6, inObject: false }), VARIANTS.pin).class, 'RESIDUE');
});

test('delivered: the floor is the keypad byte count, so 6 of 7 bytes stays FRAGMENT', () => {
  const v = VARIANTS.delivered;
  assert.equal(reclassRow(row({ runLen: 6, objectBytes: 7, inObject: true }), v).class, 'FRAGMENT');
  assert.equal(reclassRow(row({ runLen: 7, objectBytes: 7, inObject: true }), v).class, 'RESIDUE');
  assert.equal(reclassRow(row({ runLen: 6, objectBytes: 6, inObject: true }), v).class, 'RESIDUE');
  assert.throws(() => reclassRow(row({ runLen: 6, objectBytes: null }), v), /objectBytes/);
});

test('a stored class that the pre-registered floor does not give is refused', () => {
  assert.throws(() => reclassRow(row({ runLen: 6, class: 'RESIDUE' }), VARIANTS.pin), /class RESIDUE with runLen 6/);
});

function synthNi() {
  // f1: the -O0 stock cells read NONE (the wipe works); knocking out s2 (the wipe)
  // leaves the whole PIN (run 6), knocking out s1 changes nothing.
  const cells = [];
  for (const cc of ['clang-18', 'gcc-13']) for (const level of ['-O0', '-O2']) for (const profile of ['success', 'failure']) {
    cells.push(row({ compiler: cc, level, profile, runLen: level === '-O2' ? 6 : 0, inObject: level === '-O2' ? true : null }));
  }
  const ko = [];
  for (const cc of ['clang-18', 'gcc-13']) for (const profile of ['success', 'failure']) {
    ko.push(row({ variant: 'ko:s1', stmtId: 's1', baseClass: 'NONE', compiler: cc, level: '-O0', profile, runLen: 0 }));
    ko.push(row({ variant: 'ko:s2', stmtId: 's2', baseClass: 'NONE', compiler: cc, level: '-O0', profile, runLen: 6, inObject: true }));
  }
  const plans = new Map([['f1', { id: 'f1', stmts: [{ id: 's1', kind: 'expr', parentId: null }, { id: 's2', kind: 'expr', parentId: null }] }]]);
  const l3 = [row({ id: 'l3_f1', level: '-O0', runLen: 6, inObject: true })];
  return { ni: { cells, knockout: ko, phenotype: phenotypeRows(ko, plans), l3 }, plans };
}

test('reclassNi: L2, the phenotype and the plants move together; identity holds at the pre-registered floor', () => {
  const { ni, plans } = synthNi();
  assert.deepEqual(identityDiffs(ni, plans), []);
  const before = ni.phenotype.find((p) => p.stmtId === 's2');
  assert.equal(before.phenotype, 'partial');
  assert.equal(before.wipe, false);

  const after = reclassNi(ni, plans, 'pin');
  const s2 = after.phenotype.find((p) => p.stmtId === 's2');
  assert.equal(s2.phenotype, 'wipe');
  assert.equal(s2.wipe, true);
  assert.equal(after.phenotype.find((p) => p.stmtId === 's1').wipe, false);
  assert.equal(after.l3[0].class, 'RESIDUE');

  const l2a = l2Labels(ni.cells), l2b = l2Labels(after.cells);
  assert.equal(l2a.get('f1|clang-18|-O2'), 'kept');
  assert.equal(l2b.get('f1|clang-18|-O2'), 'lost');
  assert.equal(l2b.get('f1|clang-18|-O0'), 'kept');

  const flips = rowFlips(ni, after);
  assert.equal(flips.cells.changed, 4);
  assert.equal(flips.l3.changed, 1);
  assert.equal(flips.knockout.changed, 4);
  assert.deepEqual(flips.phenotype.wipeFlips, [{ id: 'f1', stmtId: 's2', wipe: true }]);
});

test('reclassNi: a knockout base re-read as RESIDUE stops counting as a flip', () => {
  const { ni, plans } = synthNi();
  // make the -O0 bases a whole PIN (no wipe written): the knockout base becomes RESIDUE
  const cells = ni.cells.map((r) => (r.level === '-O0' ? row({ compiler: r.compiler, level: r.level, profile: r.profile, runLen: 6, inObject: true }) : r));
  const ko = ni.knockout.map((r) => ({ ...r, baseClass: 'FRAGMENT' }));
  const ni2 = { cells, knockout: ko, phenotype: phenotypeRows(ko, plans), l3: ni.l3 };
  assert.deepEqual(identityDiffs(ni2, plans), []);
  const after = reclassNi(ni2, plans, 'pin');
  for (const r of after.knockout) assert.equal(r.baseClass, 'RESIDUE');
  assert.ok(after.phenotype.every((p) => p.wipe === false && p.phenotype === 'no-effect'));
});

test('identityDiffs: a stored phenotype the rows do not give is reported', () => {
  const { ni, plans } = synthNi();
  const bad = { ...ni, phenotype: ni.phenotype.map((p) => ({ ...p, wipe: true })) };
  assert.ok(identityDiffs(bad, plans).some((d) => /phenotype/.test(d)));
  const badKo = { ...ni, knockout: ni.knockout.map((r) => ({ ...r, baseClass: 'FRAGMENT' })) };
  assert.ok(identityDiffs(badKo, plans).length > 0, 'a baseClass that is not the stock -O0 class is reported');
});

test('reclassNi: a knockout row with no stock -O0 cell is refused', () => {
  const { ni, plans } = synthNi();
  const orphan = { ...ni, knockout: [...ni.knockout, row({ id: 'f9', variant: 'ko:s1', stmtId: 's1', baseClass: 'NONE', level: '-O0', runLen: 0 })] };
  assert.throws(() => reclassNi(orphan, plans, 'pin'), /no stock -O0 cell/);
  assert.throws(() => reclassNi(ni, plans, 'nope'), /unknown variant/);
});

test('rowDiffs / adoptionDiffs report only what moved', () => {
  const r = (value, num) => ({ method: 'idea1', task: 'T2', labelSet: 'L2', scope: 'all', metric: 'agreement', n: 10, answered: 10, answerRate: 1, value, num, den: 10, ciLow: 0, ciHigh: 1 });
  const keep = { method: 'idea2', task: 'T1', labelSet: 'L1a', scope: 'all', metric: 'recall', n: 1, answered: 1, answerRate: 1, value: 1, num: 1, den: 1, ciLow: 1, ciHigh: 1 };
  const a = { rows: [r(0.9, 9), keep], adoption: { tasks: [{ task: 'T2', adopted: null, candidates: [{ method: 'idea1', status: 'failsBars', bars: [{ name: 'agreement', value: 0.9, ok: false }] }] }] } };
  const b = { rows: [r(1, 10), keep], adoption: { tasks: [{ task: 'T2', adopted: 'idea1', candidates: [{ method: 'idea1', status: 'adopted', bars: [{ name: 'agreement', value: 1, ok: true }] }] }] } };
  const d = rowDiffs(a, b);
  assert.equal(d.length, 1);
  assert.equal(d[0].row, 'idea1|T2|L2|all|agreement');
  assert.deepEqual([d[0].before.num, d[0].after.num], [9, 10]);
  const ad = adoptionDiffs(a, b);
  assert.deepEqual([ad[0].before, ad[0].after], [null, 'idea1']);
  assert.equal(ad[0].candidatesMoved[0].after.status, 'adopted');
});

test('run-pin-floor: argument refusals and LAB unset exit 4', () => {
  const run = (args, env = {}) => spawnSync(process.execPath, [RUNNER, ...args], { encoding: 'utf8', cwd: REPO, env: { ...process.env, ...env } });
  assert.equal(run(['--check', '--split', 'heldout']).status, 4);
  assert.equal(run(['--split', 'both']).status, 4);
  assert.equal(run(['--frobnicate']).status, 4);
  const env = { ...process.env };
  delete env.LAB;
  const r = spawnSync(process.execPath, [RUNNER, '--split', 'heldout'], { encoding: 'utf8', cwd: REPO, env });
  assert.equal(r.status, 4, r.stderr);
});
