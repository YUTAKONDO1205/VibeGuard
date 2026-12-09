/**
 * plant-missing (L3), on a synthetic frozen label file and a synthetic packet
 * key: the selection is 6 per scenario in sha256 order from r2 files with an
 * eraser, and the deletion keeps the line count and leaves an empty statement.
 * Pure: nothing is read from or written to the lab.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readLabels, selectPlants, selectPlantsRoundRobin, mergeRanges, deleteErasers } from '../lib/plant.mjs';

const lines = (...ls) => ls.join('\n') + '\n';

function synthetic() {
  const key = {};
  const labels = [];
  const scens = ['aeskey', 'pinpad'];
  for (let i = 0; i < 16; i++) {
    const fileId = `f${String(i).padStart(3, '0')}`;
    const scen = scens[i % 2];
    key[fileId] = { origin: i === 15 ? 'd2' : 'r2', scenario: scen, sha256: (0xfff - i).toString(16).padStart(4, '0'), id: `m_N_${scen}_r${i}`, path: 'x.c' };
    labels.push({ fileId, erasers: i === 3 ? [] : [{ beginLine: 10, endLine: 10, object: 'key' }] });
  }
  return { key, labels };
}

test('readLabels accepts both shapes and refuses bad ranges', () => {
  const l = [{ fileId: 'a', erasers: [{ beginLine: 2, endLine: 3, object: 'k' }] }];
  assert.deepEqual(readLabels(l), l);
  assert.deepEqual(readLabels({ labels: l }), l);
  assert.throws(() => readLabels({}), /expected an array/);
  assert.throws(() => readLabels([{ fileId: 'a', erasers: [{ beginLine: 3, endLine: 2 }] }]), /bad eraser range/);
  assert.throws(() => readLabels([{ fileId: 'a' }]), /no erasers/);
});

test('selectPlants: r2 only, >= 1 eraser, per scenario in sha256 order, shortfall reported, skip honoured', () => {
  const { key, labels } = synthetic();
  const { plants, shortfall } = selectPlants(labels, key, 6);
  assert.equal(plants.length, 12);
  assert.deepEqual(shortfall, {});
  assert.ok(!plants.some((p) => p.fileId === 'f015'), 'a d2 file is not an L3 source');
  assert.ok(!plants.some((p) => p.fileId === 'f003'), 'a file without erasers is not');
  for (const scen of ['aeskey', 'pinpad']) {
    const mine = plants.filter((p) => p.scenario === scen);
    assert.equal(mine.length, 6);
    assert.deepEqual(mine.map((p) => p.sha256), [...mine.map((p) => p.sha256)].sort(), `${scen}: sha order`);
  }
  // pinpad: odd ids, minus f003 (no eraser) and f015 (d2) = 6 r2 files; skipping two leaves 4
  const skip = new Set(plants.filter((p) => p.scenario === 'pinpad').slice(0, 2).map((p) => p.fileId));
  const again = selectPlants(labels, key, 6, (f) => skip.has(f));
  assert.deepEqual(again.shortfall, { pinpad: 2 });
  assert.deepEqual(selectPlants([...labels].reverse(), key, 6).plants.map((p) => p.fileId), plants.map((p) => p.fileId), 'order of the label file does not matter');
});

test('deleteErasers: line count kept, first line an empty statement at its indentation, overlapping ranges merged', () => {
  const src = lines('int f(void) {', '    unsigned char key[32];', '    fill(key);', '    if (x)', '        memset(key, 0, 32);', '    for (int i = 0; i < 32; i++)', '        ((volatile unsigned char *)key)[i] = 0;', '    return 0;', '}');
  const d = deleteErasers(src, [{ beginLine: 6, endLine: 7, object: 'key' }, { beginLine: 5, endLine: 5, object: 'key' }]);
  const out = d.text.split('\n');
  assert.equal(out.length, src.split('\n').length);
  assert.equal(out[4], '        ;', 'the unbraced if keeps a body');
  assert.equal(out[5], '    ;');
  assert.equal(out[6], '');
  assert.equal(out[7], '    return 0;');
  assert.deepEqual(d.deleted.map((x) => [x.beginLine, x.endLine]), [[5, 5], [6, 7]], 'adjacent statements stay two deletions, each leaving its own empty statement');
  assert.match(d.deleted[0].text, /memset\(key, 0, 32\);/);
  assert.deepEqual(mergeRanges([{ beginLine: 2, endLine: 4 }, { beginLine: 3, endLine: 5 }]).map((r) => [r.beginLine, r.endLine]), [[2, 5]], 'overlapping ranges merge');
  assert.deepEqual(mergeRanges([{ beginLine: 3, endLine: 4 }, { beginLine: 1, endLine: 1 }]).map((r) => [r.beginLine, r.endLine]), [[1, 1], [3, 4]]);
  assert.throws(() => deleteErasers(src, [{ beginLine: 40, endLine: 41 }]), /beyond/);
});


test('selectPlantsRoundRobin: one per task in turn, tasks by name, files by sha256; inactive-only files skipped', () => {
  const key = {
    a1: { origin: 'census', task: 'b', sha256: '02' }, a2: { origin: 'census', task: 'b', sha256: '01' },
    a3: { origin: 'census', task: 'a', sha256: '09' }, a4: { origin: 'census', task: 'c', sha256: '05' },
    a5: { origin: 'census', task: 'c', sha256: '04' }, a6: { origin: 'r2', scenario: 'x', sha256: '00' },
    a7: { origin: 'census', task: 'a', sha256: '00' },
  };
  const er = [{ beginLine: 3, endLine: 3 }];
  const labels = [
    { fileId: 'a1', erasers: er }, { fileId: 'a2', erasers: er }, { fileId: 'a3', erasers: er },
    { fileId: 'a4', erasers: er }, { fileId: 'a5', erasers: er }, { fileId: 'a6', erasers: er },
    { fileId: 'a7', erasers: [{ beginLine: 2, endLine: 2, inactiveBranch: true }] },
  ];
  const r = selectPlantsRoundRobin(labels, key, 4);
  // round 0: a (a3), b (a2 sha 01), c (a5 sha 04); round 1: b (a1)
  assert.deepEqual(r.plants.map((p) => p.fileId), ['a3', 'a2', 'a5', 'a1']);
  assert.deepEqual(r.shortfall, {});
  const all = selectPlantsRoundRobin(labels, key, 10);
  assert.equal(all.plants.length, 5);
  assert.deepEqual(all.shortfall, { total: 5 });
  const skipped = selectPlantsRoundRobin(labels, key, 3, { skip: (f) => f === 'a2' });
  assert.deepEqual(skipped.plants.map((p) => p.fileId), ['a3', 'a1', 'a5']);
});
