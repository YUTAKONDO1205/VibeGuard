// Argument parsing and row selection of run-knockout.mjs, on synthetic manifests.
// Pure: no compiler, no lab (the dry-run child gets a made-up LAB it never reads).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, selectRows, resolveRowPath, isLabPath, sampleUnits } from '../lib/split.mjs';

const RUNNER = join(dirname(fileURLToPath(import.meta.url)), '..', 'run-knockout.mjs');

const manifest = {
  rows: [
    { id: 'm_E_a_r1', path: 'compiler/x/m_E_a_r1.c', pathBase: 'repo', sha256: 's1', origin: 'r2', split: 'dev', scenario: 'a', fam: 'erasure', fn: 'fa' },
    { id: 'm_E_b_r1', path: 'compiler/x/m_E_b_r1.c', pathBase: 'repo', sha256: 's2', origin: 'r2', split: 'dev', scenario: 'b', fam: 'authz', fn: 'fb' },
    { id: 'l5_x', path: 'gw-corpus/l5/l5_x.c', pathBase: 'lab', sha256: 's3', origin: 'l5', split: 'dev', fam: 'erasure', fn: 'fx' },
    { id: 'd2_d01_y', path: 'gw-corpus/d2/d2_d01_y.c', pathBase: 'lab', sha256: 's4', origin: 'd2', split: 'heldout', fam: 'erasure', fn: 'fy', plantedTruth: { beginLine: 7, endLine: 7, object: 'k' }, sourceId: 'src' },
    { id: 'census_z', path: 'gw-corpus/census/z.c', sha256: 's5', origin: 'census', split: 'heldout', fam: 'erasure', fn: 'fz', plantedTruth: null },
  ],
};

test('parseArgs: defaults, values, and refusals with exit code 4', () => {
  const a = parseArgs(['--conc', '4']);
  assert.equal(a.split, 'dev'); assert.equal(a.conc, 4); assert.equal(a.check, false); assert.equal(a.n, 10);
  const h = parseArgs(['--split', 'heldout', '--conc', '4', '--ids', 'a,b', '--limit', '3']);
  assert.equal(h.split, 'heldout'); assert.deepEqual(h.ids, ['a', 'b']); assert.equal(h.limit, 3);
  assert.equal(parseArgs(['--check']).check, true);
  assert.equal(parseArgs(['--check', '--n', '5', '--rows', 'r.jsonl']).rows, 'r.jsonl');
  assert.equal(parseArgs(['--split', 'heldout', '--dry-run']).dryRun, true);
  for (const bad of [[], ['--split', 'test', '--conc', '4'], ['--conc', '0'], ['--conc'], ['--conc', 'x'], ['--frob'],
    ['--check', '--split', 'heldout'], ['--conc', '4', '--n', '0'], ['--conc', '4', '--limit', '-1']]) {
    assert.throws(() => parseArgs(bad), (e) => e.exitCode === 4, JSON.stringify(bad));
  }
});

test('selectRows dev: the r2 rows only, sorted', () => {
  const d = selectRows(manifest, 'dev');
  assert.deepEqual(d.map((r) => r.id), ['m_E_a_r1', 'm_E_b_r1']);
  assert.equal(d[1].fam, 'authz');
  assert.deepEqual(selectRows(manifest, 'dev', { ids: ['m_E_b_r1'] }).map((r) => r.id), ['m_E_b_r1']);
  assert.deepEqual(selectRows(manifest, 'dev', { limit: 1 }).map((r) => r.id), ['m_E_a_r1']);
});

test('selectRows heldout: id, path, pathBase, fn and nothing else (no planted truth)', () => {
  const h = selectRows(manifest, 'heldout');
  assert.deepEqual(h.map((r) => r.id), ['census_z', 'd2_d01_y']);
  for (const r of h) assert.deepEqual(Object.keys(r).sort(), ['fn', 'id', 'path', 'pathBase']);
  assert.ok(!JSON.stringify(h).includes('plantedTruth') && !JSON.stringify(h).includes('object'));
});

test('selectRows refuses duplicates and rows without a function', () => {
  assert.throws(() => selectRows({ rows: [manifest.rows[0], manifest.rows[0]] }, 'dev'), /duplicate/);
  assert.throws(() => selectRows({ rows: [{ ...manifest.rows[3], fn: '' }] }, 'heldout'), /lacks/);
  assert.throws(() => selectRows({}, 'dev'), /no rows/);
});

test('resolveRowPath: gw-corpus/ paths under LAB, the rest under the repo', () => {
  const [census, d2] = selectRows(manifest, 'heldout');
  assert.equal(isLabPath(census), true);
  assert.equal(resolveRowPath(d2, { repo: '/r', lab: '/L/' }), '/L/gw-corpus/d2/d2_d01_y.c');
  assert.equal(resolveRowPath(census, { repo: '/r', lab: '/L' }), '/L/gw-corpus/census/z.c');
  assert.equal(resolveRowPath(selectRows(manifest, 'dev')[0], { repo: '/r', lab: null }), '/r/compiler/x/m_E_a_r1.c');
  assert.throws(() => resolveRowPath(d2, { repo: '/r', lab: null }), (e) => e.exitCode === 4);
});

test('sampleUnits: deterministic, every class present is sampled', () => {
  const units = [];
  for (let i = 0; i < 40; i++) units.push({ id: `f${i}`, stmtId: `${i}-${i + 5}`, compiler: i % 2 ? 'gcc-13' : 'clang-18', class: ['LIVE', 'LIVE', 'INVALID', 'NULLIFIED'][i % 4] });
  const s = sampleUnits(units, 10);
  assert.equal(s.length, 10);
  assert.deepEqual(new Set(s.map((u) => u.class)), new Set(['LIVE', 'INVALID', 'NULLIFIED']));
  assert.deepEqual(sampleUnits([...units].reverse(), 10), s);
  assert.equal(sampleUnits(units.slice(0, 3), 10).length, 3);
});

test('run-knockout.mjs --split heldout --dry-run selects from a synthetic manifest without reading any file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ko-split-'));
  try {
    const m = join(dir, 'manifest.json');
    writeFileSync(m, JSON.stringify(manifest));
    const env = { ...process.env, LAB: '/nonexistent-lab-for-test' };
    const r = spawnSync(process.execPath, [RUNNER, '--split', 'heldout', '--dry-run', '--manifest', m], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.split, 'heldout');
    assert.deepEqual(out.rows.map((x) => [x.id, x.fn, x.path]), [
      ['census_z', 'fz', '/nonexistent-lab-for-test/gw-corpus/census/z.c'],
      ['d2_d01_y', 'fy', '/nonexistent-lab-for-test/gw-corpus/d2/d2_d01_y.c'],
    ]);
    const noLab = { ...process.env }; delete noLab.LAB;
    const r2 = spawnSync(process.execPath, [RUNNER, '--split', 'heldout', '--dry-run', '--manifest', m], { env: noLab, encoding: 'utf8' });
    assert.equal(r2.status, 4, 'a lab path without LAB is refused');
    const r3 = spawnSync(process.execPath, [RUNNER, '--split', 'heldout', '--manifest', m], { env, encoding: 'utf8' });
    assert.equal(r3.status, 4, '--conc is required for a real run');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
