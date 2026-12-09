/**
 * The label packet's pure parts and the held-out seal: entries merge by corpus
 * key, identical bytes under two keys stay two files, batches are dealt evenly
 * and mix origins, a batch entry carries nothing but its four fields, and the
 * seal recomputed from the tracked manifest equals the one in
 * prereg-stage1.json. Pure.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mergeEntries, dealBatches, publicEntry } from '../lib/packet.mjs';
import { heldOutSeal } from '../lib/seal.mjs';
import { packetFileId, DATA, STAGE1, loadJson } from '../lib/common.mjs';

const item = (origin, id, sha, membership, extra = {}) => ({ key: `${origin}:${id}`, origin, id, sha256: sha, fn: 'f', membership: [membership], ...extra });

test('packetFileId: opaque, not a prefix of the content hash, depends on the corpus key', () => {
  const sha = 'ab'.repeat(32);
  const a = packetFileId(sha, 'r2:x'), b = packetFileId(sha, 'r2:y');
  assert.match(a, /^f[0-9a-f]{12}$/);
  assert.notEqual(a, b);
  assert.ok(!sha.startsWith(a.slice(1)));
  assert.equal(packetFileId(sha, 'r2:x'), a, 'deterministic');
});

test('mergeEntries: memberships union per key; identical bytes under two keys stay two entries', () => {
  const es = mergeEntries([
    item('r2', 'a', '11', 'r2-stratified', { needSecretLabel: true }),
    item('r2', 'a', '11', 'r2-initialise-only'),
    item('r2', 'b', '11', 'r2-stratified'),
    item('d2', 'c', '22', 'd2'),
  ]);
  assert.equal(es.length, 3);
  const a = es.find((e) => e.id === 'a');
  assert.deepEqual(a.membership, ['r2-stratified', 'r2-initialise-only']);
  assert.equal(a.needSecretLabel, true);
  assert.notEqual(a.fileId, es.find((e) => e.id === 'b').fileId);
  assert.throws(() => mergeEntries([item('r2', 'a', '11', 'x'), item('r2', 'a', '12', 'y')]), /two different contents/);
});

test('dealBatches: sizes differ by at most one, every origin in every batch, deterministic', () => {
  const items = [];
  for (let i = 0; i < 31; i++) items.push(item('r2', `r${i}`, `a${i}`, 'r2-stratified'));
  for (let i = 0; i < 13; i++) items.push(item('d2', `d${i}`, `b${i}`, 'd2'));
  for (let i = 0; i < 20; i++) items.push(item('census', `c${i}`, `c${i}`, 'census'));
  const es = mergeEntries(items);
  const bs = dealBatches(es, 3);
  const sizes = bs.map((b) => b.length);
  assert.equal(sizes.reduce((x, y) => x + y, 0), 64);
  assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1);
  for (const b of bs) for (const o of ['r2', 'd2', 'census']) assert.ok(b.some((e) => e.origin === o), `${o} missing from a batch`);
  for (const b of bs) assert.deepEqual(b.map((e) => e.fileId), [...b.map((e) => e.fileId)].sort(), 'a batch is in fileId order, not origin order');
  assert.deepEqual(dealBatches([...es].reverse(), 3).map((b) => b.map((e) => e.fileId)), bs.map((b) => b.map((e) => e.fileId)));
});

test('publicEntry carries exactly fileId, wslPath, fn, needSecretLabel', () => {
  const [e] = mergeEntries([item('d2', 'd2_d01_x', '33', 'd2', { plantedTruth: { beginLine: 3 }, spelling: 'd01', scenario: 's' })]);
  const p = publicEntry(e, '/lab/packet/src');
  assert.deepEqual(Object.keys(p).sort(), ['fileId', 'fn', 'needSecretLabel', 'wslPath']);
  assert.equal(p.wslPath, `/lab/packet/src/${e.fileId}.c`);
  assert.ok(!JSON.stringify(p).includes('d2_d01'));
});

test('the held-out seal: order-independent, and equal to the tracked one', () => {
  const fs = [{ id: 'b', sha256: '2' }, { id: 'a', sha256: '1' }];
  assert.equal(heldOutSeal(fs).sha256, heldOutSeal([...fs].reverse()).sha256);
  assert.notEqual(heldOutSeal(fs).sha256, heldOutSeal([{ id: 'a', sha256: '1' }, { id: 'b', sha256: '3' }]).sha256);
  assert.throws(() => heldOutSeal([{ id: 'a', sha256: '1' }, { id: 'a', sha256: '1' }]), /duplicate/);
  const m = loadJson(join(DATA, 'corpus-manifest.json'));
  const held = m.rows.filter((r) => r.split === 'heldout');
  assert.equal(held.length, 166);
  assert.deepEqual(held.reduce((a, r) => ((a[r.origin] = (a[r.origin] ?? 0) + 1), a), {}), { d2: 66, census: 100 });
  const seal = heldOutSeal(held);
  assert.equal(seal.sha256, m.heldOutSeal);
  assert.equal(seal.sha256, loadJson(STAGE1).seal.sha256);
  assert.ok(m.rows.every((r) => !r.path.startsWith('/') && !/^[A-Za-z]:/.test(r.path)), 'an absolute path in the manifest');
  assert.equal(m.rows.filter((r) => r.split === 'dev' && r.origin === 'r2').length, 720);
});
