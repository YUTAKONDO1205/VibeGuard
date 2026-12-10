/**
 * run-fate-ledger.mjs as a child process on a made-up LAB: the held-out path
 * end to end on synthetic inputs, and the refusals. No compiler, no real lab.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fsObj, fsRow, fsFile, bsFile, bsRow, koRows, rankRow } from './fixtures/synth.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const RUNNER = resolve(HERE, '..', 'run-fate-ledger.mjs');
const DEV_SUMMARY = resolve(HERE, '..', 'data', 'dev-summary.json');
const MARK = 'PLANTED-TRUTH-MUST-NOT-LEAK';

const put = (root, rel, data) => {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, typeof data === 'string' ? data : JSON.stringify(data));
};
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
const run = (args, env) => spawnSync(process.execPath, [RUNNER, ...args], { env: { ...process.env, ...env }, encoding: 'utf8' });
const shaOf = (p) => (existsSync(p) ? createHash('sha256').update(readFileSync(p)).digest('hex') : null);

function heldoutWorld() {
  const lab = mkdtempSync(join(tmpdir(), 'gw-fate-ho-'));
  const manifest = join(lab, 'manifest.json');
  writeFileSync(manifest, JSON.stringify({ rows: [
    { id: 'h1', fn: 'f', split: 'heldout', origin: 'd2', path: 'gw-corpus/d2/h1.c', pathBase: 'lab', plantedTruth: { note: MARK } },
    { id: 'h2', fn: 'g', split: 'heldout', origin: 'census', path: 'gw-corpus/census/h2.c', pathBase: 'lab', plantedTruth: { note: MARK } },
    { id: 'd1', fn: 'e', split: 'dev', origin: 'r2', fam: 'erasure', path: 'x.c', pathBase: 'repo' },
  ] }));
  // final-store
  put(lab, 'gw-final-store/heldout-O2/h1.json', fsFile('h1', 'f', '-O2', [fsObj(0, 'key', 32)], [fsRow(0, 'key', { stmtId: '100-160' })]));
  put(lab, 'gw-final-store/heldout-O2/h2.json', fsFile('h2', 'g', '-O2', [fsObj(0, 'buf', 64)], [fsRow(0, 'buf', { stmtId: '200-240' })]));
  put(lab, 'gw-final-store/l3h-O2/p1.json', fsFile('p1', 'g', '-O2', [fsObj(0, 'buf', 64)], []));
  // sensor
  put(lab, 'gw-buffer-sensor/heldout/all/files.jsonl', jsonl([bsFile('h1', 'f', '-O2'), bsFile('h2', 'g', '-O2')]));
  put(lab, 'gw-buffer-sensor/heldout/all/rows.jsonl', jsonl([bsRow('h1', '-O2', 0, 'key', 32, { delta: 1, sensorWrites: 4 }), bsRow('h2', '-O2', 0, 'buf', 64)]));
  put(lab, 'gw-buffer-sensor/heldout/l3h/files.jsonl', jsonl([bsFile('p1', 'g', '-O2')]));
  put(lab, 'gw-buffer-sensor/heldout/l3h/rows.jsonl', jsonl([bsRow('p1', '-O2', 0, 'buf', 64)]));
  // knockout, secret-rank, plants, labels
  put(lab, 'gw-knockout/heldout/ko-rows.jsonl', jsonl([
    ...koRows('h1', '100-160', { clang: 'NULLIFIED', gcc: 'NULLIFIED', filterF: true }),
    ...koRows('h1', '50-60'),
    ...koRows('h2', '200-240', { filterF: true }),
  ]));
  put(lab, 'gw-secret-rank/heldout/rank-rows.jsonl', jsonl([
    rankRow('h2', 'local:buf@30', 'A1', 1, 'heldout'), rankRow('h2', 'param:in@10', 'A1', 2, 'heldout'),
    rankRow('h2', 'local:buf@30', 'A2', 1, 'heldout'), rankRow('h2', 'local:buf@30', 'A2r', 1, 'heldout'),
    rankRow('h2', 'local:buf@30', 'A1', 1, 'LSO:x'),
  ]));
  put(lab, 'gw-corpus/l3-heldout/truth.json', { schema: 'gw-l3-truth-v1', plants: [
    { id: 'p1', sourceId: 'h2', fn: 'g', scenario: 'census-task', labPath: 'gw-corpus/l3-heldout/p1.c', deleted: [{ beginLine: 9, endLine: 9, objects: ['buf'], text: '' }] },
  ] });
  put(lab, 'gw-labels/labels-v1.json', { schema: 'labels-v1', labels: [
    { fileId: 'fa', origin: 'd2', split: 'heldout', fn: 'f', erasers: [{ beginLine: 5, endLine: 5, object: 'key', stmtId: '100-160', inactiveBranch: false }], uncertain: false, adjudicated: false },
    { fileId: 'fb', origin: 'census', split: 'heldout', fn: 'g', erasers: [{ beginLine: 8, endLine: 8, object: 'buf', stmtId: '200-240', inactiveBranch: false }, { beginLine: 12, endLine: 12, object: 'buf', stmtId: null, inactiveBranch: true }], uncertain: false, adjudicated: false },
    { fileId: 'fr', origin: 'r2', split: 'dev', fn: 'e', erasers: [], uncertain: false, adjudicated: false },
  ] });
  put(lab, 'gw-corpus/label-packet-key.json', { entries: { fa: { origin: 'd2', id: 'h1' }, fb: { origin: 'census', id: 'h2' }, fr: { origin: 'r2', id: 'd1' } } });
  return { lab, manifest };
}

test('held-out path on synthetic inputs: ledger, T2, T3, C1, C5, and nothing tracked written', () => {
  const { lab, manifest } = heldoutWorld();
  const before = shaOf(DEV_SUMMARY);
  try {
    const r = run(['--split', 'heldout', '--manifest', manifest], { LAB: lab });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const out = join(lab, 'gw-fate-ledger', 'heldout');
    for (const n of ['ledger.jsonl', 't2.jsonl', 't3.jsonl', 'c5.jsonl', 'c1.json', 'summary.json']) assert.ok(existsSync(join(out, n)), n);
    const ledger = readFileSync(join(out, 'ledger.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(ledger.map((x) => [x.set, x.fileId, x.object, x.fate]), [
      ['heldout', 'h1', 'key', 'overwritten-deleted'], ['heldout', 'h2', 'buf', 'overwritten-kept'], ['l3h', 'p1', 'buf', 'left'],
    ]);
    const t2 = readFileSync(join(out, 't2.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(t2.map((x) => [x.fileId, x.level, x.reading]), [['h1', '-O2', 'lost'], ['h2', '-O2', 'kept']]);
    const t3 = readFileSync(join(out, 't3.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(t3.map((x) => [x.kind, x.unitId, x.object, x.flagged]), [['plant', 'p1', 'buf', true], ['original', 'h2', 'buf', false]]);
    const c5 = readFileSync(join(out, 'c5.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(c5.length, 8, '2 arms x 2 variants x (1 plant + 1 original)');
    assert.ok(c5.every((x) => x.fold === 'heldout' && x.answered));
    assert.deepEqual([...new Set(c5.filter((x) => x.flagged).map((x) => x.unitId))], ['p1']);
    const s = JSON.parse(readFileSync(join(out, 'summary.json'), 'utf8'));
    assert.equal(s.t2.inactiveErasersSkipped, 1);
    assert.deepEqual(s.problems, []);
    assert.equal(s.c1.idea1.t1Labelled.recall.n, 1);
    assert.equal(s.c1.idea1.t1Labelled.recall.d, 2);
    assert.equal(s.c1.rowSets.valueFilter.modes.exact.restrictedUnits, 2);
    assert.equal(s.c1.rowSets.valueFilter.modes.exact.t1Labelled.recall.n, 1);
    assert.equal(s.c1.idea1.compiles.total, 3 * 4 + 2 * 4);
    assert.equal(s.c5.totals.A2.b.plantRecall.n, 1);
    assert.equal(s.c5.totals.A2.b.falseAlarms.n, 0);
    for (const n of ['ledger.jsonl', 't2.jsonl', 't3.jsonl', 'c5.jsonl', 'c1.json', 'summary.json']) {
      assert.ok(!readFileSync(join(out, n), 'utf8').includes(MARK), `${n} carries no planted truth`);
    }
    assert.equal(shaOf(DEV_SUMMARY), before, 'the tracked dev summary is not touched by a held-out run');
    assert.ok(!existsSync(join(lab, 'gw-fate-ledger', 'dev')));
  } finally { rmSync(lab, { recursive: true, force: true }); }
});

test('held-out: a missing input is exit 3, LAB unset is exit 4, a bad argument is exit 4', () => {
  const { lab, manifest } = heldoutWorld();
  try {
    rmSync(join(lab, 'gw-knockout'), { recursive: true, force: true });
    const r = run(['--split', 'heldout', '--manifest', manifest], { LAB: lab });
    assert.equal(r.status, 3, r.stderr);
    assert.match(r.stderr, /ko-rows\.jsonl is missing/);
    const env = { ...process.env };
    delete env.LAB;
    const u = spawnSync(process.execPath, [RUNNER, '--split', 'heldout'], { env, encoding: 'utf8' });
    assert.equal(u.status, 4, u.stderr);
    assert.equal(run(['--split', 'heldout', '--check'], { LAB: lab }).status, 4);
  } finally { rmSync(lab, { recursive: true, force: true }); }
});

test('dev --check on inputs that differ: exit 5, nothing written', () => {
  const lab = mkdtempSync(join(tmpdir(), 'gw-fate-dev-'));
  const manifest = join(lab, 'manifest.json');
  writeFileSync(manifest, JSON.stringify({ rows: [{ id: 'd1', fn: 'e', split: 'dev', origin: 'r2', fam: 'erasure' }] }));
  put(lab, 'gw-final-store/r2-O2/d1.json', fsFile('d1', 'e', '-O2', [fsObj(0, 'key', 32)], [fsRow(0, 'key', { stmtId: '10-20' })]));
  put(lab, 'gw-final-store/r2-O0/d1.json', fsFile('d1', 'e', '-O0', [fsObj(0, 'key', 32)], [fsRow(0, 'key', { stmtId: '10-20' })]));
  put(lab, 'gw-buffer-sensor/dev/erasure/files.jsonl', jsonl([bsFile('d1', 'e', '-O2'), bsFile('d1', 'e', '-O0')]));
  put(lab, 'gw-buffer-sensor/dev/erasure/rows.jsonl', jsonl([bsRow('d1', '-O2', 0, 'key', 32, { delta: 1 }), bsRow('d1', '-O0', 0, 'key', 32)]));
  for (const s of ['negatives', 'l3']) { put(lab, `gw-buffer-sensor/dev/${s}/files.jsonl`, ''); put(lab, `gw-buffer-sensor/dev/${s}/rows.jsonl`, ''); }
  put(lab, 'gw-knockout/ko-rows.jsonl', jsonl(koRows('d1', '10-20', { clang: 'NULLIFIED', filterF: true })));
  put(lab, 'gw-secret-rank/rank-rows.jsonl', '');
  put(lab, 'gw-corpus/l3/truth.json', { plants: [] });
  const before = shaOf(DEV_SUMMARY);
  try {
    const r = run(['--check', '--manifest', manifest], { LAB: lab });
    assert.equal(r.status, 5, r.stderr + r.stdout);
    assert.match(r.stdout, /MISMATCH/);
    assert.ok(!existsSync(join(lab, 'gw-fate-ledger')), '--check writes nothing to the lab');
    assert.equal(shaOf(DEV_SUMMARY), before, '--check writes nothing tracked');
  } finally { rmSync(lab, { recursive: true, force: true }); }
});
