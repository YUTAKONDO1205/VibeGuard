import { test } from 'node:test';
import assert from 'node:assert/strict';
import { labelSetsFor, scoreT2, IDEA3_FAMILY, combineErasers, idea1Reader, idea3Reader, idea5Reader, rateTableDevReader, universe, readCells } from '../lib/t2.mjs';
import { l2Labels, l2PrimeLabels } from '../lib/labels.mjs';

test('label rule: idea 3 and C6 are never scored on L2', () => {
  for (const m of ['idea3', 'C6-AND', 'C6-OR']) {
    assert.deepEqual(labelSetsFor(m), ['L2p']);
    assert.throws(() => scoreT2(m, 'L2', [], { split: 'heldout' }), /never scored on L2/);
    assert.doesNotThrow(() => scoreT2(m, 'L2p', [], { split: 'heldout' }));
  }
  for (const m of ['idea1', 'idea5', 'idea7', 'idea8b', 'base-verdictOf', 'base-rateTable']) assert.deepEqual(labelSetsFor(m), ['L2', 'L2p']);
  assert.deepEqual([...IDEA3_FAMILY].sort(), ['C6-AND', 'C6-OR', 'idea3']);
});

test('several erasers: any lost -> lost, all kept -> kept, else unanswered', () => {
  assert.equal(combineErasers(['kept', 'lost']), 'lost');
  assert.equal(combineErasers(['kept', 'kept']), 'kept');
  assert.equal(combineErasers(['kept', 'unanswered']), 'unanswered');
  assert.equal(combineErasers([]), 'unanswered');
});

test('idea 1 reads the knockout row changed per level; UNABLATABLE is unanswered', () => {
  const rows = [
    { id: 'f', stmtId: '1-2', compiler: 'clang-18', level: '-O0', class: 'NULLIFIED', changed: true },
    { id: 'f', stmtId: '1-2', compiler: 'clang-18', level: '-O2', class: 'NULLIFIED', changed: false },
    { id: 'f', stmtId: '3-4', compiler: 'clang-18', level: '-O2', class: 'UNABLATABLE', changed: null },
  ];
  const r = idea1Reader(rows);
  assert.equal(r('f', 'clang-18', '-O2', [{ stmtId: '1-2' }]), 'lost');
  assert.equal(r('f', 'clang-18', '-O0', [{ stmtId: '1-2' }]), 'kept');
  assert.equal(r('f', 'clang-18', '-O2', [{ stmtId: '3-4' }]), 'unanswered');
  assert.equal(r('f', 'gcc-13', '-O2', [{ stmtId: '1-2' }]), 'unanswered');
});

test('L2 and idea 3 read the success-profile class; L2\' drops no-label and toggled cells', () => {
  const cells = [
    { id: 'f', variant: 'w', arm: 'stock', compiler: 'clang-18', level: '-O2', profile: 'success', class: 'RESIDUE' },
    { id: 'f', variant: 'w', arm: 'stock', compiler: 'clang-18', level: '-O0', profile: 'success', class: 'FRAGMENT' },
    { id: 'f', variant: 'w', arm: 'stock', compiler: 'gcc-13', level: '-O2', profile: 'success', class: 'HARNESS_MISMATCH' },
    { id: 'f', variant: 'w', arm: 'stock', compiler: 'gcc-13', level: '-O0', profile: 'failure', class: 'RESIDUE' },
  ];
  const L2 = l2Labels(cells);
  assert.deepEqual([...L2.entries()].sort(), [['f|clang-18|-O0', 'kept'], ['f|clang-18|-O2', 'lost']]);
  const r = idea3Reader(cells);
  assert.equal(r('f', 'gcc-13', '-O2'), 'unanswered');
  assert.equal(r('f', 'gcc-13', '-O0'), 'unanswered', 'failure profile is not the T2 reading');
  const p = l2PrimeLabels({ labels: [
    { id: 'f', compiler: 'clang-18', level: '-O2', label: 'lost', toggle: '' },
    { id: 'f', compiler: 'clang-18', level: '-O2', label: 'lost', toggle: '-fno-builtin' },
    { id: 'g', compiler: 'gcc-13', level: '-O0', label: 'no-label', toggle: '' },
  ] });
  assert.equal(p.labels.size, 1);
  assert.deepEqual(p.counts, { total: 3, kept: 0, lost: 1, noLabel: 1, toggled: 1, duplicate: 0 });
});

test('idea 5 reads the eraser object by exact name, clang only, failed controls unanswered', () => {
  const ctl = { compiled: true, fnInStock: true, fnInSensor: true, censusAgrees: true, tagInert: true, namesInert: true, controlHeld: true };
  const files = [{ id: 'f', compiler: 'clang-18', level: '-O2', ...ctl }, { id: 'g', compiler: 'clang-18', level: '-O2', ...ctl, controlHeld: false }];
  const rows = [
    { id: 'f', compiler: 'clang-18', level: '-O2', name: 'key', state: 'sensor', refused: null, delta: 2 },
    { id: 'f', compiler: 'clang-18', level: '-O2', name: 'buf', state: 'sensor', refused: null, delta: 0 },
    { id: 'g', compiler: 'clang-18', level: '-O2', name: 'key', state: 'sensor', refused: null, delta: 2 },
  ];
  const r = idea5Reader(files, rows);
  assert.equal(r('f', 'clang-18', '-O2', [{ object: 'key' }]), 'lost');
  assert.equal(r('f', 'clang-18', '-O2', [{ object: 'buf' }]), 'kept');
  assert.equal(r('f', 'clang-18', '-O2', [{ object: 'ctx.key' }]), 'unanswered');
  assert.equal(r('g', 'clang-18', '-O2', [{ object: 'key' }]), 'unanswered');
});

test('the dev rate table leaves the file\'s own scenario out', () => {
  const clusterOf = new Map([['a1', 'A'], ['a2', 'A'], ['b1', 'B'], ['b2', 'B']]);
  const rows = [
    { id: 'a1', cc: 'clang-18', opt: '-O2', idiom: 'removable', verdict: 'WIPE_ELIMINATED' },
    { id: 'a2', cc: 'clang-18', opt: '-O2', idiom: 'removable', verdict: 'WIPE_ELIMINATED' },
    { id: 'b1', cc: 'clang-18', opt: '-O2', idiom: 'removable', verdict: 'WIPE_SURVIVED' },
    { id: 'b2', cc: 'clang-18', opt: '-O2', idiom: 'removable', verdict: 'WIPE_SURVIVED' },
  ];
  const r = rateTableDevReader(rows, clusterOf);
  assert.equal(r('a1', 'clang-18', '-O2'), 'kept', 'trained on B only');
  assert.equal(r('b1', 'clang-18', '-O2'), 'lost', 'trained on A only');
  assert.equal(r('a1', 'gcc-13', '-O2'), 'unanswered');
});

test('the T2 universe keeps labelled files with an active eraser only', () => {
  const lab = new Map([['f|clang-18|-O2', 'lost'], ['g|clang-18|-O2', 'kept']]);
  const l1a = [{ id: 'f', erasers: [{ stmtId: '1-2', object: 'k' }] }, { id: 'g', erasers: [] }];
  const u = universe(lab, l1a);
  assert.equal(u.cells.length, 1);
  assert.equal(u.excluded, 1);
  const o = readCells(u.cells, () => 'kept', new Map([['f', 'S']]));
  const rows = scoreT2('idea1', 'L2', o, { split: 'dev', B: 50 });
  const fst = rows.find((r) => r.metric === 'falseStillThere' && r.scope === 'all');
  assert.equal(fst.value, 1);
  assert.equal(fst.num, 1);
});
