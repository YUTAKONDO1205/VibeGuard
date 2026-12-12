/**
 * lib/followup.mjs (post-hoc step 4 for the originals step 4 never reached,
 * REVIEW.md §12) on synthetic rows, and the phase's argument rule.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { followupBases, validationHeld, phenotypeSummary } from '../lib/followup.mjs';
import { parseArgs } from '../lib/select.mjs';

const heap = (o) => ({ from: 'cells', id: 'h1', scenario: 'aeskey', variant: 'w', arm: 'stock', compiler: 'clang-18', level: '-O0', profile: 'success', stop: 'return', class: 'NONE', logFormat: 'fixed-width', ...o });
const added = (o) => ({ from: 'cells', id: 'p1', scenario: 'loadpair', variant: 'w', arm: 'stock', compiler: 'clang-18', level: '-O0', profile: 'success', stop: 'return', class: 'NONE', harness: 'post-hoc', ...o });

test('followupBases: step 4 rule on the re-read -O0 stock cells, with the reading of each file', () => {
  const { bases, skipped } = followupBases({
    heapRows: [
      heap({}), heap({ compiler: 'gcc-13' }), heap({ level: '-O2', class: 'RESIDUE' }),
      heap({ from: 'l3', id: 'plant1' }), heap({ variant: 'ko:3' }),
      heap({ id: 'h2', class: 'RESIDUE' }), heap({ id: 'h2', compiler: 'gcc-13', class: 'UNOBSERVED_REGION' }),
      heap({ id: 'h3', class: 'FRAGMENT' }),
    ],
    addedRows: [added({}), added({ profile: 'failure' }), added({ compiler: 'gcc-13', class: 'HARNESS_MISMATCH' })],
  });
  assert.deepEqual(bases.map((b) => [b.id, b.reading, b.scenario, b.profiles.map((p) => `${p.compiler}/${p.profile}:${p.baseClass}`)]), [
    ['h1', 'objectRegions', 'aeskey', ['clang-18/success:NONE', 'gcc-13/success:NONE']],
    ['h3', 'objectRegions', 'aeskey', ['clang-18/success:FRAGMENT']],
    ['p1', 'addedHarness', 'loadpair', ['clang-18/failure:NONE', 'clang-18/success:NONE']],
  ]);
  assert.equal(bases[0].profiles[0].base, 'h1|w|stock|clang-18|-O0|success|return');
  assert.deepEqual(skipped, [{ id: 'h2', scenario: 'aeskey', reading: 'objectRegions', classesAtO0: ['clang-18/success:RESIDUE', 'gcc-13/success:UNOBSERVED_REGION'] }]);
});

test('followupBases: refuses a file step 4 already knocked out, a mixed reading, a duplicate cell, and an unmarked row', () => {
  assert.throws(() => followupBases({ heapRows: [heap({})], addedRows: [], knockedOut: new Set(['h1']) }), /already knocked it out/);
  assert.throws(() => followupBases({ heapRows: [heap({ id: 'x' })], addedRows: [added({ id: 'x', scenario: 'aeskey' })] }), /both/);
  assert.throws(() => followupBases({ heapRows: [heap({}), heap({})], addedRows: [] }), /two -O0 base cells/);
  assert.throws(() => followupBases({ heapRows: [heap({ logFormat: undefined })], addedRows: [] }), /fixed-width/);
  assert.throws(() => followupBases({ heapRows: [], addedRows: [added({ harness: undefined })] }), /post-hoc/);
  assert.throws(() => followupBases({ heapRows: [heap({}), heap({ compiler: 'gcc-13', scenario: 'token' })], addedRows: [] }), /two scenarios/);
});

test('validationHeld: needs an expectation, no failure, and (by default) the fixed-width log', () => {
  const ok = { expect: 'RESIDUE', pass: true, logFormat: 'fixed-width' };
  assert.equal(validationHeld([ok]).held, true);
  assert.equal(validationHeld([]).held, false);
  assert.equal(validationHeld([{ ...ok, pass: false }]).held, false);
  assert.equal(validationHeld([{ ...ok, logFormat: undefined }]).held, false);
  assert.equal(validationHeld([{ ...ok, logFormat: undefined }], { requireFixedWidth: false }).held, true);
  assert.equal(validationHeld([{ expect: null, pass: null, logFormat: 'fixed-width' }]).held, false);
});

test('phenotypeSummary: per file counts', () => {
  const s = phenotypeSummary([
    { id: 'a', phenotype: 'wipe', wipe: true, wipeExtended: true },
    { id: 'a', phenotype: 'no-effect', wipe: false, wipeExtended: false },
    { id: 'b', phenotype: 'no-answer', wipe: false, wipeExtended: false },
  ]);
  assert.deepEqual(s.a, { statements: 2, wipe: 1, wipeExtended: 1, byPhenotype: { wipe: 1, 'no-effect': 1 } });
  assert.deepEqual(s.b.byPhenotype, { 'no-answer': 1 });
});

test('parseArgs: followup-knockout is held-out only', () => {
  assert.equal(parseArgs(['--phase', 'followup-knockout', '--split', 'heldout']).phase, 'followup-knockout');
  assert.throws(() => parseArgs(['--phase', 'followup-knockout']), (e) => e.exitCode === 4);
});
