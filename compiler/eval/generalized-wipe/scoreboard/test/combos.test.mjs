import { test } from 'node:test';
import assert from 'node:assert/strict';
import { andReading, orReading, errorCorrelation, pairedDifference, best, betterThanSingle, ERROR_CORRELATION_BAR } from '../lib/combos.mjs';
import { ratio } from '../lib/stats.mjs';

const R = ['lost', 'kept', 'unanswered'];

test('C6 AND: both lost -> lost, both kept -> kept, otherwise unanswered', () => {
  const want = { 'lost|lost': 'lost', 'kept|kept': 'kept', 'lost|kept': 'unanswered', 'kept|lost': 'unanswered', 'lost|unanswered': 'unanswered', 'unanswered|lost': 'unanswered', 'kept|unanswered': 'unanswered', 'unanswered|kept': 'unanswered', 'unanswered|unanswered': 'unanswered' };
  for (const a of R) for (const b of R) assert.equal(andReading(a, b), want[`${a}|${b}`], `${a} AND ${b}`);
});

test('C6 OR: either lost -> lost, both kept -> kept, otherwise unanswered', () => {
  const want = { 'lost|lost': 'lost', 'kept|kept': 'kept', 'lost|kept': 'lost', 'kept|lost': 'lost', 'lost|unanswered': 'lost', 'unanswered|lost': 'lost', 'kept|unanswered': 'unanswered', 'unanswered|kept': 'unanswered', 'unanswered|unanswered': 'unanswered' };
  for (const a of R) for (const b of R) assert.equal(orReading(a, b), want[`${a}|${b}`], `${a} OR ${b}`);
});

const u = (aA, aW, bA, bW) => ({ aAnswered: aA, aWrong: aW, bAnswered: bA, bWrong: bW });

test('error correlation: P(B wrong | A wrong) on units both answered; >= 0.8 is not independent', () => {
  const units = [u(true, true, true, true), u(true, true, true, true), u(true, true, true, true), u(true, true, true, true), u(true, true, true, false),
    u(true, false, true, false), u(true, true, false, false), u(false, false, true, true)];
  const e = errorCorrelation(units);
  assert.equal(e.bothAnswered, 6);
  assert.equal(e.aWrong, 5);
  assert.equal(e.bothWrong, 4);
  assert.equal(e.pBWrongGivenAWrong, 0.8);
  assert.equal(e.pAWrongGivenBWrong, 1);
  assert.equal(e.independent, false, '0.8 sits on the bar: not independent');
  assert.equal(ERROR_CORRELATION_BAR, 0.8);
});

test('error correlation: below the bar in both directions is independent; no error anywhere is not assessable', () => {
  const ind = errorCorrelation([u(true, true, true, false), u(true, false, true, true), u(true, true, true, true), u(true, true, true, false), u(true, false, true, true)]);
  assert.equal(ind.pBWrongGivenAWrong, 0.3333);
  assert.equal(ind.pAWrongGivenBWrong, 0.3333);
  assert.equal(ind.independent, true);
  const none = errorCorrelation([u(true, false, true, false), u(true, false, true, false)]);
  assert.equal(none.assessable, false);
  assert.equal(none.independent, null);
});

test('paired difference: sign, interval and missing units', () => {
  const A = [], B = [];
  for (let i = 0; i < 40; i++) {
    const c = `s${i % 8}`;
    A.push({ key: `k${i}`, cluster: c, v: [1, 1] });
    B.push({ key: `k${i}`, cluster: c, v: [i % 2, 1] });
  }
  const d = pairedDifference(A, B, ratio, { key: 'pd', B: 300 });
  assert.equal(d.diff, 0.5);
  assert.ok(d.ciLow <= 0.5 && d.ciHigh >= 0.5);
  assert.equal(d.missing, 0);
  const d2 = pairedDifference(A, B.slice(1), ratio, { key: 'pd', B: 50 });
  assert.equal(d2.missing, 1);
  assert.deepEqual(pairedDifference(A, B, ratio, { key: 'pd', B: 300 }), d, 'deterministic');
});

test('best single method by point statistic, ties by name', () => {
  const m = { b: [{ v: [1, 2] }], a: [{ v: [1, 2] }], c: [{ v: [0, 2] }] };
  assert.deepEqual(best(m, ratio), { method: 'a', value: 0.5 });
});

test('betterThanSingle needs all four conditions to hold positively', () => {
  const inv2 = { twoInstruments: true, labelShared: false, why: 'x' };
  const good = betterThanSingle({ vsBestMethod: { diff: 0.2, halfWidth: 0.1 }, inventory: inv2, errCorr: { assessable: true, independent: true } });
  assert.equal(good.claim, true);
  assert.equal(betterThanSingle({ vsBestMethod: { diff: 0.05, halfWidth: 0.1 }, inventory: inv2, errCorr: { assessable: true, independent: true } }).claim, false);
  assert.equal(betterThanSingle({ vsBestMethod: { diff: 0.2, halfWidth: 0.1 }, inventory: { ...inv2, twoInstruments: false }, errCorr: { assessable: true, independent: true } }).claim, false);
  assert.equal(betterThanSingle({ vsBestMethod: { diff: 0.2, halfWidth: 0.1 }, inventory: inv2, errCorr: { assessable: false, independent: null } }).claim, false, 'not assessable blocks');
  const shared = betterThanSingle({ vsBestMethod: { diff: 0.2, halfWidth: 0.1 }, inventory: { ...inv2, labelShared: true }, errCorr: { assessable: true, independent: true } });
  assert.equal(shared.claim, false);
  assert.equal(shared.conditions.labelNotFromMember.ok, false);
});
