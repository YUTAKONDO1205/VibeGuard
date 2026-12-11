/**
 * lib/followupko.mjs (post-hoc: idea 3's knockout step for the originals it
 * never reached, REVIEW.md §12) on synthetic rows, and the argument refusal of
 * run-knockout-followup.mjs. Nothing here reads a lab directory.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { overlayFollowupKnockout, originalsReadout } from '../lib/followupko.mjs';
import { reclassNi } from '../lib/pinfloor.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const RUNNER = resolve(HERE, '../run-knockout-followup.mjs');

const stmt = (id) => { const [b, e] = id.split('-').map(Number); return { id, kind: 'expr', parentId: null, ablatable: true, beginOffset: b, endOffset: e, beginLine: 1, endLine: 1 }; };
const plan = (id, ids) => ({ id, all: true, stmtIds: ids, nStmts: ids.length, stmts: ids.map(stmt) });
const cell = (o) => ({ schema: 'ni-v1', id: 'o1', scenario: 'aeskey', variant: 'w', arm: 'stock', compiler: 'clang-18', level: '-O0', profile: 'success', stop: 'return', runLen: 0, class: 'NONE', windowClass: 'NONE', ...o });
const ko = (o) => cell({ variant: `ko:${o.stmtId}`, baseClass: 'NONE', reading: 'objectRegions', logFormat: 'fixed-width', ...o });

/** One file step 4 knocked out (s1), one original it never reached (o1). */
function world() {
  const ni = {
    cells: [cell({ id: 's1' }), cell({ id: 's1', compiler: 'gcc-13' }), cell({}), cell({ compiler: 'gcc-13' })],
    knockout: [cell({ id: 's1', variant: 'ko:10-20', stmtId: '10-20', baseClass: 'NONE', class: 'RESIDUE', runLen: 32 })],
    phenotype: null, l3: [],
  };
  const plans = new Map([['s1', plan('s1', ['10-20'])]]);
  const fKo = [
    ko({ stmtId: '100-120', class: 'RESIDUE', runLen: 32 }), ko({ stmtId: '100-120', compiler: 'gcc-13', class: 'RESIDUE', runLen: 32 }),
    ko({ stmtId: '130-150', class: 'NONE' }), ko({ stmtId: '130-150', compiler: 'gcc-13', class: 'NONE' }),
  ];
  const fPlans = [plan('o1', ['100-120', '130-150'])];
  return { ni, plans, fKo, fPlans };
}

test('overlayFollowupKnockout: appends the rows and plans; reclassNi derives the follow-up phenotypes and leaves the rest alone', () => {
  const { ni, plans, fKo, fPlans } = world();
  const before = reclassNi(ni, plans, 'prereg');
  const o = overlayFollowupKnockout(ni, plans, fKo, fPlans);
  assert.deepEqual(o.counts, { files: 1, rows: 4, ids: ['o1'] });
  assert.equal(o.ni.knockout.length, 5);
  assert.equal(o.plans.size, 2);
  const after = reclassNi(o.ni, o.plans, 'prereg');
  assert.deepEqual(after.phenotype.filter((p) => p.id === 's1'), before.phenotype);
  const mine = after.phenotype.filter((p) => p.id === 'o1').map((p) => [p.stmtId, p.phenotype, p.wipe]);
  assert.deepEqual(mine, [['100-120', 'wipe', true], ['130-150', 'no-effect', false]]);
});

test('overlayFollowupKnockout: refuses a file step 4 already has, an unmarked row, a statement outside the plan, a row twice', () => {
  const { ni, plans, fKo, fPlans } = world();
  assert.throws(() => overlayFollowupKnockout(ni, plans, fKo, [...fPlans, plan('s1', ['10-20'])]), /already has this file/);
  assert.throws(() => overlayFollowupKnockout(ni, plans, [{ ...fKo[0], logFormat: undefined }], fPlans), /fixed-width/);
  assert.throws(() => overlayFollowupKnockout(ni, plans, [{ ...fKo[0], reading: 'addedHarness' }], fPlans), /post-hoc/);
  assert.throws(() => overlayFollowupKnockout(ni, plans, [{ ...fKo[0], reading: 'other' }], fPlans), /unknown reading/);
  assert.throws(() => overlayFollowupKnockout(ni, plans, [ko({ stmtId: '999-1000' })], fPlans), /not in the plan/);
  assert.throws(() => overlayFollowupKnockout(ni, plans, [fKo[0], fKo[0]], fPlans), /twice/);
  assert.throws(() => overlayFollowupKnockout(ni, plans, [ko({ stmtId: '100-120', id: 'zz' })], fPlans), /no follow-up plan/);
});

test('originalsReadout: per eraser, unanswered before (never tried), found or missed after', () => {
  const { ni, plans, fKo, fPlans } = world();
  const o = overlayFollowupKnockout(ni, plans, fKo, fPlans);
  const before = reclassNi(ni, plans, 'prereg').phenotype;
  const after = reclassNi(o.ni, o.plans, 'prereg').phenotype;
  const labels = [{ id: 'o1', erasers: [{ stmtId: '100-120', object: 'key', beginLine: 3 }, { stmtId: '130-150', object: 'tmp', beginLine: 4 }] }];
  const r = originalsReadout(['o1', 'o2'], labels, before, after);
  assert.equal(r[0].statements, 2);
  assert.deepEqual(r[0].byPhenotype, { wipe: 1, 'no-effect': 1 });
  assert.deepEqual(r[0].l1a.map((e) => [e.object, e.before, e.after]), [['key', 'unanswered', 'found'], ['tmp', 'unanswered', 'missed']]);
  assert.equal(r[1].l1a, null);
  assert.equal(r[1].note, 'no L1a label for this file');
});

test('run-knockout-followup: an argument is refused with exit 4; LAB unset is refused with exit 4', () => {
  const a = spawnSync(process.execPath, [RUNNER, '--split', 'heldout'], { encoding: 'utf8', env: { ...process.env, LAB: '/nonexistent-lab-for-test' } });
  assert.equal(a.status, 4, a.stderr);
  const env = { ...process.env }; delete env.LAB;
  const b = spawnSync(process.execPath, [RUNNER], { encoding: 'utf8', env });
  assert.equal(b.status, 4, b.stderr);
});
