import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs, setsOf, inputsOf, foldOk, manifestFiles, plantsOf, heldoutLabels, devLabels } from '../lib/args.mjs';
import {
  idiomById, denominatorChecks, unknownOnL4, exactlyOne, ledgerTallies, t2Tallies, t3Totals, idea7Verdicts, diffPaths,
} from '../lib/summary.mjs';

test('parseArgs: defaults and refusals', () => {
  assert.deepEqual(parseArgs([]), { split: 'dev', levels: null, manifest: null, check: false });
  assert.deepEqual(parseArgs(['--split', 'heldout']).levels, ['-O2']);
  assert.deepEqual(parseArgs(['--split', 'heldout', '--levels', '-O2,-O0']).levels, ['-O2', '-O0']);
  assert.equal(parseArgs(['--check']).check, true);
  for (const bad of [['--split', 'x'], ['--levels', '-O2'], ['--split', 'heldout', '--check'], ['--split', 'heldout', '--levels', '-O9'], ['--wat'], ['--split']]) {
    assert.throws(() => parseArgs(bad), (e) => e.exitCode === 4, bad.join(' '));
  }
});

test('sets and inputs: dev reads the sensor levels it has; held-out writes only under heldout/', () => {
  const dev = setsOf('dev');
  assert.deepEqual(dev.map((s) => [s.set, s.levels.join(','), s.fsDir('-O2'), s.bsDir]), [
    ['erasure', '-O2,-O0', 'gw-final-store/r2-O2', 'gw-buffer-sensor/dev/erasure'],
    ['negatives', '-O2', 'gw-final-store/r2-O2', 'gw-buffer-sensor/dev/negatives'],
    ['l3', '-O2', 'gw-final-store/l3-O2', 'gw-buffer-sensor/dev/l3'],
  ]);
  const ho = setsOf('heldout', ['-O2']);
  assert.deepEqual(ho.map((s) => [s.set, s.fsDir('-O2'), s.bsDir]), [
    ['heldout', 'gw-final-store/heldout-O2', 'gw-buffer-sensor/heldout/all'],
    ['l3h', 'gw-final-store/l3h-O2', 'gw-buffer-sensor/heldout/l3h'],
  ]);
  assert.equal(inputsOf('heldout').out, 'gw-fate-ledger/heldout');
  assert.equal(inputsOf('dev').out, 'gw-fate-ledger/dev');
  assert.equal(foldOk('dev')('LSO:aeskey'), true);
  assert.equal(foldOk('dev')('LMO:opus'), false);
  assert.equal(foldOk('dev')(null), false);
  assert.equal(foldOk('heldout')('heldout'), true);
  assert.equal(foldOk('heldout')('LSO:aeskey'), false);
});

test('manifestFiles: held-out rows reduced to id and fn', () => {
  const m = { rows: [
    { id: 'h2', fn: 'g', split: 'heldout', origin: 'census', plantedTruth: { secret: 1 } },
    { id: 'h1', fn: 'f', split: 'heldout', origin: 'd2', plantedTruth: { secret: 2 } },
    { id: 'r1', fn: 'e', split: 'dev', origin: 'r2', fam: 'erasure' },
    { id: 'r2', fn: 'e', split: 'dev', origin: 'r2', fam: 'authz' },
    { id: 'l5', fn: 'e', split: 'dev', origin: 'l5', fam: 'erasure' },
  ] };
  assert.deepEqual(manifestFiles(m, 'heldout', 'heldout'), [{ id: 'h1', fn: 'f' }, { id: 'h2', fn: 'g' }]);
  assert.deepEqual(manifestFiles(m, 'dev', 'erasure'), [{ id: 'r1', fn: 'e' }]);
  assert.deepEqual(manifestFiles(m, 'dev', 'negatives'), [{ id: 'r2', fn: 'e' }]);
  assert.throws(() => manifestFiles({ rows: [{ id: 'a', fn: 'f', split: 'heldout' }, { id: 'a', fn: 'f', split: 'heldout' }] }, 'heldout', 'heldout'));
});

test('plants and labels', () => {
  const p = plantsOf({ plants: [{ id: 'p2', sourceId: 's2', fn: 'f', deleted: [{ objects: ['b', 'a'] }, { objects: ['a'] }] }, { id: 'p1', sourceId: 's1', fn: 'f', deleted: [] }] });
  assert.deepEqual(p.map((x) => [x.id, x.sourceId, x.deletedObjects.join(',')]), [['p1', 's1', ''], ['p2', 's2', 'a,b']]);
  const v1 = { labels: [
    { fileId: 'fa', origin: 'census', split: 'heldout', fn: 'f', erasers: [{ beginLine: 3, endLine: 3, object: 'k', stmtId: '10-20', inactiveBranch: false }, { beginLine: 9, endLine: 9, object: 'k', stmtId: null, inactiveBranch: true }] },
    { fileId: 'fb', origin: 'r2', split: 'dev', fn: 'f', erasers: [] },
    { fileId: 'fc', origin: 'd2', split: 'heldout', fn: 'f', erasers: [] },
  ] };
  const key = { entries: { fa: { id: 'census_x', origin: 'census' }, fb: { id: 'r2_y', origin: 'r2' } } };
  const h = heldoutLabels(v1, key);
  assert.deepEqual(h.labels, [{ id: 'census_x', origin: 'census', fn: 'f', erasers: [{ stmtId: '10-20', object: 'k' }], inactiveSkipped: 1 }]);
  assert.deepEqual(h.problems, ['label fc: not in the packet key']);
  const d = devLabels({ labels: [{ id: 'r', fn: 'f', erasers: [{ beginLine: 1, endLine: 1, object: 'k', stmtId: '1-2' }] }] });
  assert.deepEqual(d, [{ id: 'r', origin: 'r2', fn: 'f', erasers: [{ stmtId: '1-2', object: 'k' }], inactiveSkipped: 0 }]);
});

const row = (fileId, level, object, fate, extra = {}) => ({ set: 'erasure', fileId, compiler: 'clang-18', level, object, objectIdx: 0, exit: '*', fate, reason: null, predicates: [fate], byPrecedence: false, evidence: { finalClasses: ['W'], delta: 0, finalsUnfiltered: 0 }, ...extra });

test('denominators, unknown on L4, verdicts', () => {
  const idioms = idiomById([
    { id: 'n1', fam: 'erasure', idiom: '' }, { id: 'n1', fam: 'erasure', idiom: '' },
    { id: 'r1', fam: 'erasure', idiom: 'removable' }, { id: 'r2', fam: 'erasure', idiom: 'removable' },
    { id: 'k1', fam: 'erasure', idiom: 'nonremovable' }, { id: 'b1', fam: 'erasure', idiom: 'both' }, { id: 'z', fam: 'authz', idiom: '' },
  ]);
  assert.deepEqual([...idioms], [['n1', 'none'], ['r1', 'removable'], ['r2', 'removable'], ['k1', 'nonremovable'], ['b1', 'both']]);
  const l4 = new Map(['n1', 'r1', 'r2', 'k1', 'b1'].map((id) => [id, { id, secretObjects: [{ name: 's' }] }]));
  const rows = [
    row('n1', '-O2', 's', 'left'), row('n1', '-O0', 's', 'left'),
    row('r1', '-O2', 's', 'overwritten-deleted'), row('r1', '-O0', 's', 'overwritten-kept'),
    row('r2', '-O2', 's', 'overwritten-kept'), row('r2', '-O0', 's', 'overwritten-kept'),
    row('k1', '-O2', 's', 'overwritten-kept'), row('k1', '-O0', 's', 'unknown'),
    row('b1', '-O2', 's', 'overwritten-deleted'), row('b1', '-O0', 's', 'overwritten-kept'),
  ];
  const d = denominatorChecks(rows, idioms, l4);
  const by = Object.fromEntries(d.checks.map((c) => [`${c.idiom}${c.level}`, c]));
  assert.deepEqual([by['none-O2'].reproduced.n, by['none-O2'].met], [1, true]);
  assert.deepEqual([by['removable-O2'].reproduced.n, by['removable-O2'].reproduced.d, by['removable-O2'].met], [1, 2, false]);
  assert.deepEqual(by['removable-O2'].otherFiles, [{ id: 'r2', fates: ['overwritten-kept'] }]);
  assert.equal(by['nonremovable-O0'].met, false);
  assert.deepEqual(d.descriptive[0].fates, { 'overwritten-deleted': 1 });
  const u = unknownOnL4(rows, l4, ['-O2', '-O0']);
  assert.deepEqual([u.pooled.n, u.pooled.d], [1, 10]);
  const one = exactlyOne(rows);
  assert.equal(one.rowsWithoutExactlyOneFate.n, 0);
  assert.equal(exactlyOne([...rows, rows[0]]).rowsWithoutExactlyOneFate.n, 1);
  const v = idea7Verdicts({ unknownL4: u, one, denoms: d });
  assert.equal(v.successUnknownL4AtMost5pct, false, '1/10 unknown is above 5%');
  assert.equal(v.refuted, false);
  assert.equal(v.successDenominatorsReproduced, false);
});

test('a missing secret object reads unknown in the denominators and the L4 count', () => {
  const l4 = new Map([['r1', { id: 'r1', secretObjects: [{ name: 'p' }] }]]);
  const u = unknownOnL4([row('r1', '-O2', 's', 'left')], l4, ['-O2']);
  assert.deepEqual([u.pooled.n, u.pooled.d], [1, 1]);
});

test('ledger, T2 and T3 tallies', () => {
  const rows = [row('a', '-O2', 'k', 'left', { evidence: { finalClasses: [], delta: 1, finalsUnfiltered: 1 } }), row('a', '-O2', 'm', 'overwritten-kept', { objectIdx: 1, evidence: { finalClasses: ['C'], delta: 0, finalsUnfiltered: 1 } }), row('b', '-O2', null, 'unknown', { reason: 'fs-record-missing' })];
  const t = ledgerTallies(rows).erasure['-O2'];
  assert.deepEqual([t.files, t.rows, t.fates.left, t.fates.unknown, t.keptOnUnknownEffectCallsOnly, t.leftWithDelta, t.leftWithUnfilteredFinal], [2, 3, 1, 1, 1, 1, 1]);
  assert.deepEqual(t.unknownReasons, { 'fs-record-missing': 1 });
  const t2 = t2Tallies([{ fileId: 'a', compiler: 'clang-18', level: '-O2', reading: 'lost' }, { fileId: 'b', compiler: 'clang-18', level: '-O2', reading: 'kept' }], (id) => (id === 'a' ? 'E' : null));
  assert.deepEqual(t2['-O2'].byReference, { 'E -> lost': 1, 'none -> kept': 1 });
  const t3 = t3Totals([
    { objectSource: 'deleted', kind: 'plant', unitId: 'p1', flagged: true, answered: true, fate: 'left' },
    { objectSource: 'deleted', kind: 'plant', unitId: 'p1', flagged: false, answered: false, fate: 'unknown' },
    { objectSource: 'deleted', kind: 'plant', unitId: 'p2', flagged: false, answered: true, fate: 'overwritten-kept' },
    { objectSource: 'deleted', kind: 'original', unitId: 's1', flagged: false, answered: true, fate: 'overwritten-kept' },
  ]).deleted;
  assert.deepEqual([t3.plantRecall.n, t3.plantRecall.d, t3.plantsAllAnswered.n, t3.falseAlarms.n, t3.falseAlarms.d], [1, 2, 1, 0, 1]);
});

test('diffPaths names the differing keys', () => {
  assert.deepEqual(diffPaths({ a: 1, b: { c: 2, d: 3 } }, { a: 1, b: { c: 2, d: 4 }, e: 0 }), ['b.d', 'e']);
  assert.deepEqual(diffPaths([1], [1]), []);
});
