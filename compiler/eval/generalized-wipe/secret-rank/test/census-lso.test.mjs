/**
 * lib/census-lso.mjs (post-hoc: census files ranked by the stored dev
 * leave-scenario-out fold models, scoreboard/REVIEW.md §11) on synthetic rows,
 * and the argument refusals of run-census-lso.mjs. Nothing here reads a lab
 * directory.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { censusRows, foldFor, foldModelFile, identityDiffs } from '../lib/census-lso.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const RUNNER = resolve(HERE, '../run-census-lso.mjs');

test('censusRows: held-out census rows only, the fields this reading uses, sorted by id', () => {
  const manifest = { rows: [
    { id: 'c2', split: 'heldout', origin: 'census', path: 'p2', pathBase: 'lab', fn: 'f', sha256: 's2', scenario: 'token', extra: 1 },
    { id: 'd1', split: 'heldout', origin: 'd2', path: 'p', fn: 'f', scenario: 'aeskey' },
    { id: 'r1', split: 'dev', origin: 'r2', path: 'p', fn: 'f', scenario: 'aeskey' },
    { id: 'c1', split: 'heldout', origin: 'census', path: 'p1', pathBase: 'lab', fn: 'g', sha256: 's1', scenario: 'heapkey' },
  ] };
  assert.deepEqual(censusRows(manifest), [
    { id: 'c1', path: 'p1', pathBase: 'lab', fn: 'g', sha256: 's1', scenario: 'heapkey' },
    { id: 'c2', path: 'p2', pathBase: 'lab', fn: 'f', sha256: 's2', scenario: 'token' },
  ]);
  assert.throws(() => censusRows({}), /no rows/);
});

test('foldFor / foldModelFile: the fold that left the scenario out, none for a task outside the folds', () => {
  const folds = ['aeskey', 'token'];
  assert.equal(foldFor('token', folds), 'LSO:token');
  assert.equal(foldFor('heapkey', folds), null);
  assert.equal(foldModelFile('A2nx', 'token'), 'A2nx__LSO__token.json');
});

test('identityDiffs: the stored rows of the given files, in order, against the rebuilt ones', () => {
  const r = (id, rank) => ({ id, arm: 'A2', fold: 'heldout', object: `local:x@${rank}`, rank });
  const stored = [r('a', 1), r('z', 1), r('b', 1), r('b', 2)];
  assert.deepEqual(identityDiffs(stored, [r('a', 1), r('b', 1), r('b', 2)], ['a', 'b']), []);
  assert.match(identityDiffs(stored, [r('a', 1), r('b', 1)], ['a', 'b'])[0], /3 stored rows, 2 rebuilt/);
  assert.match(identityDiffs(stored, [r('a', 1), r('b', 2), r('b', 1)], ['a', 'b'])[0], /^row 1:/);
});

test('run-census-lso: an argument is refused with exit 4; LAB unset is refused with exit 4', () => {
  const a = spawnSync(process.execPath, [RUNNER, '--split', 'heldout'], { encoding: 'utf8', env: { ...process.env, LAB: '/nonexistent-lab-for-test' } });
  assert.equal(a.status, 4, a.stderr);
  const env = { ...process.env }; delete env.LAB;
  const b = spawnSync(process.execPath, [RUNNER], { encoding: 'utf8', env });
  assert.equal(b.status, 4, b.stderr);
});
