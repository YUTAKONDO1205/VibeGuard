/**
 * lib/objregion.mjs (the post-hoc object-region overlay) on synthetic rows, and
 * the refusals of run-object-region.mjs. Only a temporary directory stands in
 * for the lab.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { overlayObjectRegions, validationHeld, idea3T3Summary, isRefusedOutside, cellKeyOf } from '../lib/objregion.mjs';
import { reclassNi, rowFlips } from '../lib/pinfloor.mjs';
import { phenotypeRows } from '../../noninterference/lib/phenotype.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const RUNNER = resolve(HERE, '../run-object-region.mjs');
const REPO = resolve(HERE, '../../../../..');

const cell = (o) => ({ schema: 'ni-v1', id: 'h1', scenario: 'aeskey', variant: 'w', arm: 'stock', compiler: 'gcc-13', level: '-O0', profile: 'success', stop: 'return', runLen: 0, class: 'UNOBSERVED_REGION', reason: 'object-outside-window', ...o });
const heapRow = (r, o) => ({ ...r, class: 'NONE', reason: null, runLen: 0, windowClass: 'NONE', objectRegion: { objects: 1, run: 0, secretBytes: 0, stackRun: 0 }, from: 'cells', replaces: cellKeyOf(r), logFormat: 'fixed-width', ...o });

function ni() {
  const cells = [
    cell({}), cell({ level: '-O2' }),
    cell({ id: 's1', scenario: 'pinpad', class: 'FRAGMENT', reason: null, runLen: 6 }),
    cell({ id: 'h2', reason: 'control-not-read', class: 'CONTROL_BROKEN' }),
  ];
  const l3 = [cell({ id: 'p1' })];
  const knockout = [{ id: 's1', scenario: 'pinpad', compiler: 'gcc-13', profile: 'success', stmtId: 'a', variant: 'k', arm: 'stock', level: '-O0', runLen: 9, class: 'RESIDUE', baseClass: 'FRAGMENT' }];
  const plans = new Map([['s1', { id: 's1', stmts: [{ stmtId: 'a', kind: 'store', line: 3 }] }]]);
  return { cells, l3, knockout, phenotype: phenotypeRows(knockout, plans), plans };
}

test('isRefusedOutside: only the object-outside-window refusal', () => {
  assert.equal(isRefusedOutside(cell({})), true);
  assert.equal(isRefusedOutside(cell({ reason: 'control-not-read', class: 'CONTROL_BROKEN' })), false);
  assert.equal(isRefusedOutside(cell({ class: 'NONE', reason: null })), false);
});

test('overlay: a heap row replaces the refused row it names; everything else is the same object', () => {
  const n = ni();
  const h = [heapRow(n.cells[0]), heapRow(n.cells[1], { class: 'RESIDUE', runLen: 16, windowClass: 'RESIDUE' }), heapRow(n.l3[0], { from: 'l3', class: 'RESIDUE', runLen: 16 })];
  const o = overlayObjectRegions(n, h);
  assert.equal(o.ni.cells[0], h[0]);
  assert.equal(o.ni.cells[1], h[1]);
  assert.equal(o.ni.cells[2], n.cells[2]);
  assert.equal(o.ni.cells[3], n.cells[3]);
  assert.equal(o.ni.l3[0], h[2]);
  assert.equal(o.ni.knockout, n.knockout);
  assert.equal(o.ni.phenotype, n.phenotype);
  assert.deepEqual(o.counts, { cells: { refused: 2, replaced: 2, classes: { NONE: 1, RESIDUE: 1 } }, l3: { refused: 1, replaced: 1, classes: { RESIDUE: 1 } } });
  // a refused row with no heap row stays refused
  const p = overlayObjectRegions(n, [h[0]]);
  assert.equal(p.ni.cells[1], n.cells[1]);
  assert.equal(p.counts.cells.replaced, 1);
  // and the overlay composes with the floor re-reading without touching knockout or phenotype
  const after = reclassNi(o.ni, n.plans, 'prereg');
  const f = rowFlips(n, after);
  assert.equal(f.cells.changed, 2);
  assert.equal(f.l3.changed, 1);
  assert.equal(f.knockout.changed, 0);
  assert.equal(f.phenotype.changed, 0);
});

test('overlay: refuses rows it cannot trust', () => {
  const n = ni();
  const h = heapRow(n.cells[0]);
  assert.throws(() => overlayObjectRegions(n, [{ ...h, logFormat: undefined }]), /fixed-width/);
  assert.throws(() => overlayObjectRegions(n, [h, h]), /twice/);
  assert.throws(() => overlayObjectRegions(n, [{ ...h, from: 'knockout' }]), /cells or l3/);
  // names a row that is not refused, or no row at all
  assert.throws(() => overlayObjectRegions(n, [heapRow(n.cells[2])]), /replace no refused row/);
  assert.throws(() => overlayObjectRegions(n, [{ ...h, replaces: 'nope|w|stock|gcc-13|-O0|success|return' }]), /replace no refused row/);
  // a cells row offered as a plant row replaces nothing
  assert.throws(() => overlayObjectRegions(n, [{ ...h, from: 'l3' }]), /replace no refused row/);
  // the row it names is another cell
  assert.throws(() => overlayObjectRegions(n, [{ ...h, level: '-O2' }]), /different cell/);
  assert.throws(() => overlayObjectRegions(n, [{ ...h, scenario: 'token' }]), /different cell/);
});

test('validationHeld: every expectation passed, every row fixed-width, at least one expectation', () => {
  const ok = { expect: 'NONE', pass: true, logFormat: 'fixed-width' };
  const info = { expect: null, pass: null, logFormat: 'fixed-width' };
  assert.equal(validationHeld([ok, ok, info]).held, true);
  assert.deepEqual(validationHeld([ok, info]), { rows: 2, expectations: 1, failed: 0, notFixedWidth: 0, held: true });
  assert.equal(validationHeld([ok, { ...ok, pass: false }]).held, false);
  assert.equal(validationHeld([ok, { ...ok, logFormat: undefined }]).held, false);
  assert.equal(validationHeld([info]).held, false);
  assert.equal(validationHeld([]).held, false);
  assert.equal(validationHeld(null).held, false);
});

test('idea3T3Summary: answered and flagged per kind; the unanswered with their -O0 classes', () => {
  const truth = { plants: [{ id: 'p1', sourceId: 'h1', fn: 'encrypt_blob', scenario: 'aeskey' }, { id: 'p2', sourceId: 'q1', fn: 'load_pair', scenario: 'loadpair' }] };
  const n = ni();
  const inp = (cells, l3) => ({ plantsTruth: truth, manifest: { rows: [] }, niCells: cells, niL3: l3 });
  const plants2 = [...n.l3, cell({ id: 'p2', scenario: 'loadpair', class: 'HARNESS_MISMATCH', reason: 'no-harness-for-fn' })];
  const cells2 = [...n.cells, cell({ id: 'q1', scenario: 'loadpair', class: 'HARNESS_MISMATCH', reason: 'no-harness-for-fn' })];
  const before = idea3T3Summary(inp(cells2, plants2));
  assert.deepEqual(before.plants, { n: 2, answered: 0, flagged: 0 });
  assert.deepEqual(before.originals, { n: 2, answered: 0, flagged: 0 });
  assert.deepEqual(before.unanswered.map((u) => u.id), ['h1', 'p1', 'p2', 'q1']);
  assert.deepEqual(before.unanswered.find((u) => u.id === 'p2').cellsAtO0, ['HARNESS_MISMATCH:no-harness-for-fn']);
  const o = overlayObjectRegions({ ...n, cells: cells2, l3: plants2 }, [heapRow(n.cells[0]), heapRow(n.l3[0], { from: 'l3', class: 'RESIDUE', runLen: 16 })]);
  const after = idea3T3Summary(inp(o.ni.cells, o.ni.l3));
  assert.deepEqual(after.plants, { n: 2, answered: 1, flagged: 1 });
  assert.deepEqual(after.originals, { n: 2, answered: 1, flagged: 0 });
  assert.deepEqual(after.unanswered.map((u) => u.id), ['p2', 'q1']);
  assert.equal(idea3T3Summary({ plantsTruth: null, niL3: [], niCells: [] }), null);
});

test('run-object-region: argument refusals and LAB unset exit 4; no validation, or one that failed, exit 5', () => {
  const run = (args, env) => spawnSync(process.execPath, [RUNNER, ...args], { encoding: 'utf8', cwd: REPO, env });
  const base = { ...process.env };
  delete base.LAB;
  assert.equal(run(['--check', '--split', 'heldout'], base).status, 4);
  assert.equal(run(['--split', 'both'], base).status, 4);
  assert.equal(run(['--frobnicate'], base).status, 4);
  assert.equal(run(['--split', 'heldout'], base).status, 4);
  const lab = mkdtempSync(join(tmpdir(), 'gw-objregion-'));
  try {
    const r = run(['--split', 'heldout'], { ...base, LAB: lab });
    assert.equal(r.status, 5, r.stderr);
    assert.match(r.stderr, /validate-heap first/);
    mkdirSync(join(lab, 'gw-noninterference', 'rows'), { recursive: true });
    writeFileSync(join(lab, 'gw-noninterference', 'rows', 'validate-heap.jsonl'), `${JSON.stringify({ expect: 'NONE', pass: false, logFormat: 'fixed-width' })}\n`);
    const s = run(['--split', 'heldout'], { ...base, LAB: lab });
    assert.equal(s.status, 5, s.stderr);
    assert.match(s.stderr, /did not hold/);
  } finally {
    rmSync(lab, { recursive: true, force: true });
  }
});
