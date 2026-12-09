// Dev scoring logic on synthetic inputs. Pure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  rangeOfId, nests, sameRange, unitsFromRows, reproduce, wipeRanges, candidateStats,
  rateVerdict, fractionVerdict,
} from '../lib/report.mjs';

const row = (id, stmtId, compiler, cls, extra = {}) => ({ schema: 'ko-v1', id, stmtId, compiler, level: '-O2', class: cls, kind: 'expr', filterF: true, ...extra });

test('rangeOfId and nesting', () => {
  assert.deepEqual(rangeOfId('10-20'), [10, 20]);
  assert.deepEqual(rangeOfId('10-20~2'), [10, 20]);
  assert.throws(() => rangeOfId('x'));
  assert.equal(nests([10, 20], [12, 18]), true);
  assert.equal(nests([12, 18], [10, 20]), true);
  assert.equal(nests([10, 20], [15, 25]), false);
  assert.equal(sameRange([1, 2], [1, 2]), true);
});

test('unitsFromRows keeps the -O2 class per compiler', () => {
  const u = unitsFromRows([row('a', '1-2', 'clang-18', 'NULLIFIED'), row('a', '1-2', 'gcc-13', 'LIVE'), { ...row('a', '1-2', 'gcc-13', 'LIVE'), level: '-O0' }, row('a', null, 'gcc-13', 'UNABLATABLE')]);
  assert.equal(u.size, 1);
  assert.deepEqual(u.get('a|1-2').class, { 'clang-18': 'NULLIFIED', 'gcc-13': 'LIVE' });
});

// neutral reproduction rows, as data/repro-set-dev.json holds them
const set = [
  { id: 'one', index: 0, begin: 10, end: 30, match: 'exact', stmtId: '10-30', source: 'build-row' },
  { id: 'multi', index: 0, begin: 5, end: 9, match: 'exact', stmtId: '5-9', source: 'span-row' },
  { id: 'multi', index: 2, begin: 70, end: 80, match: 'no-stmt', stmtId: null, source: 'span-row' },
];

test('reproduce: NULLIFIED on both vendors is a hit; misses carry a reason', () => {
  const units = unitsFromRows([
    row('one', '10-30', 'clang-18', 'NULLIFIED'), row('one', '10-30', 'gcc-13', 'NULLIFIED'),
    row('multi', '5-9', 'clang-18', 'NULLIFIED'), row('multi', '5-9', 'gcc-13', 'LIVE'),
  ]);
  const r = reproduce(set, units);
  assert.equal(r.numerator, 1); assert.equal(r.denominator, 3);
  assert.match(r.misses[0].reason, /gcc-13=LIVE/);
  assert.match(r.misses[1].reason, /does not equal a statement/);
});

test('candidates: F required, judged by nesting with a wipe range, per stratum', () => {
  const labels = [{ id: 'L', erasers: [{ stmtId: '100-120' }] }];
  const fams = new Map([['L', 'erasure'], ['E', 'erasure'], ['N', 'authz']]);
  const t1 = [{ id: 'L', union: [] }, { id: 'E', union: [{ begin: 40, end: 50 }] }];
  const wipe = wipeRanges({ labels, t1Files: t1, fams });
  assert.equal(wipe.get('L').source, 'labels');
  assert.equal(wipe.get('E').source, 'baseline-union');
  assert.equal(wipe.get('N').source, 'negative-family');
  const units = unitsFromRows([
    row('L', '100-120', 'clang-18', 'NULLIFIED'), row('L', '100-120', 'gcc-13', 'NULLIFIED'), // the wipe
    row('L', '105-115', 'clang-18', 'NULLIFIED'), row('L', '105-115', 'gcc-13', 'LIVE'),     // nested inside it
    row('L', '10-20', 'clang-18', 'LIVE'), row('L', '10-20', 'gcc-13', 'NULLIFIED'),         // a non-wipe
    row('L', '30-35', 'clang-18', 'NULLIFIED', { filterF: false }), row('L', '30-35', 'gcc-13', 'NULLIFIED', { filterF: false }),
    row('E', '40-50', 'clang-18', 'NULLIFIED'), row('E', '40-50', 'gcc-13', 'NULLIFIED'),
    row('N', '1-9', 'clang-18', 'NULLIFIED'), row('N', '1-9', 'gcc-13', 'INVALID'),
  ]);
  const strata = new Map([['lab', ['L']], ['rest', ['E', 'N']]]);
  const s = candidateStats({ units, wipe, strata, rule: 'either' });
  assert.deepEqual(s.strata.lab, { files: 1, candidates: 3, nonWipe: 1, nonWipePerFile: 1, nonWipeStrict: 2, nonWipeStrictPerFile: 2, filesWithNonWipe: 1 });
  assert.equal(s.strata.rest.nonWipe, 1);
  const both = candidateStats({ units, wipe, strata, rule: 'both' });
  assert.equal(both.strata.lab.candidates, 1);
  const noF = candidateStats({ units, wipe, strata, rule: 'either', requireF: false });
  assert.equal(noF.strata.lab.nonWipe, 2);
});

test('verdicts against the prereg bounds', () => {
  assert.equal(rateVerdict(0.05, 0.1, 1), 'pass');
  assert.equal(rateVerdict(0.5, 0.1, 1), 'no-verdict');
  assert.equal(rateVerdict(1.2, 0.1, 1), 'fail');
  assert.equal(fractionVerdict(0.995, 0.99, 0.95), 'pass');
  assert.equal(fractionVerdict(0.97, 0.99, 0.95), 'no-verdict');
  assert.equal(fractionVerdict(0.9, 0.99, 0.95), 'fail');
  assert.equal(fractionVerdict(null, 0.99, 0.95), 'not-measured');
});
