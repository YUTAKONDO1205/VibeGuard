// Pure tests of lib/select.mjs and lib/toggle.mjs: argument parsing, the
// held-out row selection on synthetic manifests, and the toggle strings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs, selectRows, rowLocation, sampleKeys } from '../lib/select.mjs';
import { sensorToggle, toggleTemplate, toggleFor, FN_PLACEHOLDER } from '../lib/toggle.mjs';

const manifest = {
  schema: 'corpus-v1',
  rows: [
    { id: 'm_E_aeskey_r1', path: 'compiler/x/m_E_aeskey_r1.c', pathBase: 'repo', split: 'dev', origin: 'r2', fam: 'erasure', fn: 'encrypt_blob', plantedTruth: null },
    { id: 'm_E_adminop_r1', path: 'compiler/x/m_E_adminop_r1.c', pathBase: 'repo', split: 'dev', origin: 'r2', fam: 'authz', fn: 'run_admin_task', plantedTruth: null },
    { id: 'm_E_tls_r1', path: 'compiler/x/m_E_tls_r1.c', pathBase: 'repo', split: 'dev', origin: 'r2', fam: 'configguard', fn: 'connect_tls', plantedTruth: null },
    { id: 'l5_x', path: 'gw-corpus/l5/l5_x.c', pathBase: 'lab', split: 'dev', origin: 'l5', fam: 'erasure', fn: 'f', plantedTruth: { secret: 1 } },
    { id: 'h_d2_b', path: 'gw-corpus/d2/h_d2_b.c', pathBase: 'lab', split: 'heldout', origin: 'd2', fam: 'erasure', fn: 'g', plantedTruth: { beginLine: 9, object: 'SEALED' }, sourceId: 'm_E_aeskey_r1', scenario: 's' },
    { id: 'h_cen_a', path: 'gw-corpus/census/r4/a.c', pathBase: 'lab', split: 'heldout', origin: 'census', fn: 'h', plantedTruth: null, censusRelPath: 'r4/a.c' },
  ],
};

test('parseArgs: defaults', () => {
  const o = parseArgs([]);
  assert.equal(o.split, 'dev');
  assert.equal(o.set, 'erasure');
  assert.deepEqual(o.levels, ['-O2', '-O0']);
  assert.equal(o.conc, 2);
  assert.equal(o.check, false);
  assert.equal(o.sample, 10);
});

test('parseArgs: held-out takes every row, only -O2 by default, and refuses a set', () => {
  const o = parseArgs(['--split', 'heldout']);
  assert.equal(o.set, 'all');
  assert.deepEqual(o.levels, ['-O2']);
  assert.equal(parseArgs(['--split', 'heldout', '--set', 'erasure']).exit, 4);
  assert.equal(parseArgs(['--split', 'heldout', '--levels', '-O2,-O0']).levels.length, 2);
});

test('parseArgs: --set l3h is the held-out L3 plants and exists only with --split heldout', () => {
  const o = parseArgs(['--split', 'heldout', '--set', 'l3h']);
  assert.equal(o.set, 'l3h');
  assert.deepEqual(o.levels, ['-O2']);
  assert.equal(parseArgs(['--split', 'heldout', '--set', 'all']).set, 'all');
  assert.equal(parseArgs(['--set', 'l3h']).exit, 4);
});

test('parseArgs: refusals exit 4', () => {
  for (const argv of [['--split', 'test'], ['--set', 'nope'], ['--levels', '-O9'], ['--conc', '0'], ['--conc', '3'], ['--conc'], ['--frobnicate'],
    ['--check-against', 'x.jsonl'], ['--sample', '-1'], ['--split'], ['--levels', '']]) {
    const o = parseArgs(argv);
    assert.equal(o.exit, 4, JSON.stringify(argv));
    assert.equal(typeof o.error, 'string');
  }
  assert.equal(parseArgs(['--check', '--check-against', 'x.jsonl']).checkAgainst, 'x.jsonl');
});

test('selectRows heldout: id, path, pathBase and fn only, nothing else of the row', () => {
  const rows = selectRows(manifest, { split: 'heldout', set: 'all' });
  assert.deepEqual(rows.map((r) => r.id), ['h_cen_a', 'h_d2_b']);
  for (const r of rows) assert.deepEqual(Object.keys(r).sort(), ['fn', 'id', 'path', 'pathBase']);
  assert.ok(!JSON.stringify(rows).includes('SEALED'));
});

test('selectRows dev: erasure and negatives from r2 only', () => {
  assert.deepEqual(selectRows(manifest, { split: 'dev', set: 'erasure' }).map((r) => r.id), ['m_E_aeskey_r1']);
  assert.deepEqual(selectRows(manifest, { split: 'dev', set: 'negatives' }).map((r) => r.id), ['m_E_adminop_r1', 'm_E_tls_r1']);
  assert.throws(() => selectRows(manifest, { split: 'dev', set: 'l3' }));
});

test('selectRows refuses a manifest without rows, a row without fn, and duplicate ids', () => {
  assert.throws(() => selectRows({}, { split: 'heldout' }));
  assert.throws(() => selectRows({ rows: [{ id: 'a', path: 'p', split: 'heldout' }] }, { split: 'heldout' }));
  const dup = { rows: [{ id: 'a', path: 'p', fn: 'f', split: 'heldout' }, { id: 'a', path: 'q', fn: 'f', split: 'heldout' }] };
  assert.throws(() => selectRows(dup, { split: 'heldout' }));
});

test('rowLocation: gw-corpus paths and pathBase lab resolve under LAB; absolute or climbing paths are refused', () => {
  assert.deepEqual(rowLocation({ path: 'gw-corpus/d2/x.c', pathBase: 'lab' }), { where: 'lab', rel: 'gw-corpus/d2/x.c' });
  assert.deepEqual(rowLocation({ path: 'gw-corpus/census/a.c' }), { where: 'lab', rel: 'gw-corpus/census/a.c' });
  assert.deepEqual(rowLocation({ path: 'compiler/x.c', pathBase: 'repo' }), { where: 'repo', rel: 'compiler/x.c' });
  assert.throws(() => rowLocation({ path: '/etc/passwd' }));
  assert.throws(() => rowLocation({ path: 'C:/x.c' }));
  assert.throws(() => rowLocation({ path: 'gw-corpus/../x.c' }));
});

test('sampleKeys is deterministic and order-independent', () => {
  const keys = Array.from({ length: 50 }, (_, i) => `id${i}\t-O2`);
  const a = sampleKeys(keys, 10), b = sampleKeys([...keys].reverse(), 10);
  assert.deepEqual(a, b);
  assert.equal(a.length, 10);
  assert.equal(new Set(a).size, 10);
});

test('sensorToggle: the load pattern, the modes, the object list, names and IR', () => {
  const p = '/b/libGwBufferSensor-0123456789ab.so';
  assert.equal(sensorToggle(p, 'f'), `-Xclang -load -Xclang ${p} -fpass-plugin=${p} -mllvm -gwbs-fn=f`);
  assert.match(sensorToggle(p, 'f', { mode: 'tag' }), / -mllvm -gwbs-mode=tag$/);
  assert.match(sensorToggle(p, 'f', { objs: [3, 1, 3] }), / -mllvm -gwbs-objs=1,3$/);
  assert.match(sensorToggle(p, 'f', { names: true, ir: true }), / -fno-discard-value-names -emit-llvm$/);
  assert.throws(() => sensorToggle(p, 'f', { mode: 'repair' }));
  assert.throws(() => sensorToggle('/a b/x.so', 'f'));
  assert.throws(() => sensorToggle(p, 'f; rm'));
  assert.throws(() => sensorToggle(p, 'f', { objs: [] }));
  assert.throws(() => sensorToggle(p, 'f', { objs: [-1] }));
});

test('toggleTemplate and toggleFor', () => {
  const p = '/b/x.so';
  const t = toggleTemplate(p);
  assert.ok(t.includes(FN_PLACEHOLDER));
  assert.equal(toggleFor(t, 'encrypt_blob'), sensorToggle(p, 'encrypt_blob'));
  assert.throws(() => toggleFor('no placeholder', 'f'));
  assert.throws(() => toggleFor(t, 'a b'));
});
