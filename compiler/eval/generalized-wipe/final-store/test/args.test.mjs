// Argument parsing and held-out row selection on synthetic manifests (no compiler,
// no lab, and never the real held-out files).
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { parseArgs, pluginPath, heldOutRows, resolveRowPath, narrow, ArgError, DEV_SETS } from '../lib/args.mjs';

test('defaults', () => {
  const o = parseArgs([]);
  assert.equal(o.split, 'dev');
  assert.deepEqual(o.sets, [...DEV_SETS]);
  assert.equal(o.level, '-O2');
  assert.equal(o.conc, 1);
  assert.equal(o.check, false);
  assert.equal(o.checkN, 10);
});

test('--split heldout selects the held-out set only', () => {
  const o = parseArgs(['--split', 'heldout', '--conc', '1', '--plugin', 'p.so']);
  assert.deepEqual(o.sets, ['heldout']);
  assert.equal(o.plugin, 'p.so');
  assert.throws(() => parseArgs(['--split', 'heldout', '--set', 'r2']), ArgError);
  const m = parseArgs(['--split', 'heldout', '--manifest', 'm.json', '--labels', 'l.json']);
  assert.equal(m.manifest, 'm.json');
  assert.equal(m.labels, 'l.json');
  assert.throws(() => parseArgs(['--manifest', 'm.json']), ArgError, '--manifest needs --split heldout');
  assert.throws(() => parseArgs(['--labels', 'l.json']), ArgError, '--labels needs --split heldout');
  assert.throws(() => parseArgs(['--split', 'heldout', '--check']), ArgError, '--check is dev only');
});

test('--split heldout --set l3h selects the held-out L3 plants, alone, without labels or manifest', () => {
  assert.deepEqual(parseArgs(['--split', 'heldout', '--set', 'l3h']).sets, ['l3h']);
  assert.deepEqual(parseArgs(['--split', 'heldout', '--set', 'heldout']).sets, ['heldout']);
  for (const argv of [['--set', 'l3h,heldout'], ['--set', 'l3'], ['--set', 'l3h', '--labels', 'l.json'], ['--set', 'l3h', '--manifest', 'm.json']]) {
    assert.throws(() => parseArgs(['--split', 'heldout', ...argv]), ArgError, argv.join(' '));
  }
  assert.throws(() => parseArgs(['--set', 'l3h']), ArgError, 'l3h is a held-out set');
});

test('bad arguments are exit-4 errors', () => {
  for (const argv of [['--split', 'test'], ['--level', '-O9'], ['--conc', '0'], ['--conc', 'x'], ['--set', 'd2'], ['--bogus'], ['--plugin'], ['--limit', '-1'], ['--check-n', '0']]) {
    assert.throws(() => parseArgs(argv), (e) => e instanceof ArgError && e.exitCode === 4, argv.join(' '));
  }
});

test('--set, --ids, --limit, --check', () => {
  const o = parseArgs(['--set', 'r2,cxx', '--ids', 'a,b', '--limit', '3', '--check', '--check-n', '4']);
  assert.deepEqual(o.sets, ['r2', 'cxx']);
  assert.deepEqual(o.ids, ['a', 'b']);
  assert.equal(o.limit, 3);
  assert.equal(o.check, true);
  assert.equal(o.checkN, 4);
});

test('pluginPath: flag, then FS_PLUGIN, else refuse', () => {
  assert.equal(pluginPath({ plugin: 'a.so' }, { FS_PLUGIN: 'b.so' }), 'a.so');
  assert.equal(pluginPath({ plugin: null }, { FS_PLUGIN: 'b.so' }), 'b.so');
  assert.throws(() => pluginPath({ plugin: null }, {}), ArgError);
});

const MANIFEST = {
  schema: 'corpus-v1',
  rows: [
    { id: 'r2_a', path: 'compiler/x/a.c', pathBase: 'repo', split: 'dev', fn: 'f', plantedTruth: null },
    { id: 'z_held', path: 'gw-corpus/d2/z.c', pathBase: 'lab', split: 'heldout', fn: 'g', sha256: 'aa', plantedTruth: { beginLine: 1, endLine: 2 }, scenario: 's' },
    { id: 'c_held', path: 'gw-corpus/census/c.c', pathBase: 'lab', split: 'heldout', fn: 'h', sha256: 'bb', plantedTruth: null },
  ],
};

test('heldOutRows: only held-out rows, sorted by id, reduced to id/path/pathBase/fn/sha256', () => {
  const rows = heldOutRows(MANIFEST);
  assert.deepEqual(rows.map((r) => r.id), ['c_held', 'z_held']);
  for (const r of rows) assert.deepEqual(Object.keys(r).sort(), ['fn', 'id', 'path', 'pathBase', 'sha256']);
  assert.ok(!JSON.stringify(rows).includes('beginLine'), 'planted truth is not passed on');
});

test('heldOutRows refuses a manifest without held-out rows or with an incomplete row', () => {
  assert.throws(() => heldOutRows({ rows: [MANIFEST.rows[0]] }), ArgError);
  assert.throws(() => heldOutRows({}), ArgError);
  assert.throws(() => heldOutRows({ rows: [{ id: 'q', split: 'heldout', path: 'gw-corpus/q.c' }] }), ArgError);
});

test('resolveRowPath: lab rows under LAB, repo rows under the repo; absolute and .. refused', () => {
  assert.equal(resolveRowPath({ id: 'z', path: 'gw-corpus/d2/z.c', pathBase: 'lab' }, { repo: '/r', lab: '/L' }), join('/L', 'gw-corpus/d2/z.c'));
  assert.equal(resolveRowPath({ id: 'z', path: 'gw-corpus/d2/z.c', pathBase: null }, { repo: '/r', lab: '/L' }), join('/L', 'gw-corpus/d2/z.c'));
  assert.equal(resolveRowPath({ id: 'a', path: 'compiler/x/a.c', pathBase: 'repo' }, { repo: '/r', lab: '/L' }), join('/r', 'compiler/x/a.c'));
  assert.throws(() => resolveRowPath({ id: 'z', path: 'gw-corpus/d2/z.c', pathBase: 'lab' }, { repo: '/r', lab: null }), ArgError);
  assert.throws(() => resolveRowPath({ id: 'z', path: '/abs/z.c', pathBase: 'lab' }, { repo: '/r', lab: '/L' }), ArgError);
  assert.throws(() => resolveRowPath({ id: 'z', path: 'gw-corpus/../z.c', pathBase: 'lab' }, { repo: '/r', lab: '/L' }), ArgError);
});

test('narrow applies --ids then --limit', () => {
  const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.deepEqual(narrow(rows, { ids: ['c', 'a'] }).map((r) => r.id), ['a', 'c']);
  assert.deepEqual(narrow(rows, { limit: 2 }).map((r) => r.id), ['a', 'b']);
  assert.deepEqual(narrow(rows).length, 3);
});
