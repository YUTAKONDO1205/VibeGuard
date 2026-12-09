// Pure: synthetic manifests, no compiler, no lab. The runner is spawned only for
// argument refusals, which happen before it reads LAB or runs a compiler.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { heldoutRows, heldoutRow, resolveRowPath, parseArgs } from '../lib/manifest.mjs';

const synthetic = {
  schema: 'corpus-v1',
  rows: [
    { id: 'z_census_1', path: 'gw-corpus/census/x/z.c', pathBase: 'lab', split: 'heldout', fn: 'f1', origin: 'census', plantedTruth: { secret: 'S1' }, sha256: 'aa' },
    { id: 'dev_1', path: 'compiler/eval/x.c', pathBase: 'repo', split: 'dev', fn: 'g', plantedTruth: null },
    { id: 'a_d2_1', path: 'gw-corpus/d2/a.c', pathBase: 'lab', split: 'heldout', fn: 'f2', origin: 'd2', plantedTruth: { beginLine: 3 }, scenario: 'aeskey' },
  ],
};

test('held-out selection keeps id, path, pathBase and fn only, sorted by id', () => {
  const rows = heldoutRows(synthetic);
  assert.deepEqual(rows, [
    { id: 'a_d2_1', path: 'gw-corpus/d2/a.c', pathBase: 'lab', fn: 'f2' },
    { id: 'z_census_1', path: 'gw-corpus/census/x/z.c', pathBase: 'lab', fn: 'f1' },
  ]);
  for (const r of rows) assert.deepEqual(Object.keys(r).sort(), ['fn', 'id', 'path', 'pathBase']);
  assert.equal(JSON.stringify(rows).includes('S1'), false, 'planted truth never leaves the selector');
  assert.deepEqual(Object.keys(heldoutRow(synthetic.rows[0])).sort(), ['fn', 'id', 'path', 'pathBase']);
});

test('held-out selection refuses malformed rows', () => {
  assert.throws(() => heldoutRows({}), /no rows/);
  assert.throws(() => heldoutRows({ rows: [{ id: 'x', path: 'p', pathBase: 'lab', split: 'heldout' }] }), /without id\/path\/fn/);
  assert.throws(() => heldoutRows({ rows: [{ id: 'x', path: 'p', pathBase: 'web', split: 'heldout', fn: 'f' }] }), /unknown pathBase/);
  assert.throws(() => heldoutRows({ rows: [{ id: 'x', path: 'elsewhere/p.c', pathBase: 'lab', split: 'heldout', fn: 'f' }] }), /outside gw-corpus/);
  assert.deepEqual(heldoutRows({ rows: [{ id: 'd', split: 'dev' }] }), []);
});

test('paths: gw-corpus/ under LAB, repo paths under the repository', () => {
  assert.equal(resolveRowPath({ path: 'gw-corpus/d2/a.c', pathBase: 'lab' }, { lab: '/L/', repo: '/R' }), '/L/gw-corpus/d2/a.c');
  assert.equal(resolveRowPath({ path: 'gw-corpus/x.c', pathBase: 'repo' }, { lab: '/L', repo: '/R' }), '/L/gw-corpus/x.c');
  assert.equal(resolveRowPath({ path: 'compiler/x.c', pathBase: 'repo' }, { lab: null, repo: '/R/' }), '/R/compiler/x.c');
  assert.throws(() => resolveRowPath({ path: 'gw-corpus/a.c', pathBase: 'lab' }, { lab: '', repo: '/R' }), (e) => e.exitCode === 4);
});

test('arguments', () => {
  assert.deepEqual(parseArgs([]), { split: 'dev', check: false, workers: 1, only: null, manifest: null });
  assert.deepEqual(parseArgs(['--split', 'heldout', '--workers', '1', '--manifest', 'm.json']), { split: 'heldout', check: false, workers: 1, only: null, manifest: 'm.json' });
  assert.equal(parseArgs(['--check']).check, true);
  assert.equal(parseArgs(['--only', 't4']).only, 't4');
  for (const bad of [['--split', 'test'], ['--workers', '0'], ['--workers'], ['--only', 'x'], ['--frob'], ['--split', 'heldout', '--check'], ['--split', 'heldout', '--only', 't4']]) {
    assert.throws(() => parseArgs(bad), (e) => e.exitCode === 4, bad.join(' '));
  }
});

test('the runner refuses a bad argument, and a missing LAB, with exit 4', () => {
  const runner = fileURLToPath(new URL('../run-secret-rank.mjs', import.meta.url));
  const env = { ...process.env };
  delete env.LAB;
  const a = spawnSync(process.execPath, [runner, '--split', 'nowhere'], { env, encoding: 'utf8' });
  assert.equal(a.status, 4, a.stderr);
  const b = spawnSync(process.execPath, [runner, '--split', 'heldout'], { env, encoding: 'utf8' });
  assert.equal(b.status, 4, b.stderr);
  assert.match(b.stderr, /LAB is not set/);
});
