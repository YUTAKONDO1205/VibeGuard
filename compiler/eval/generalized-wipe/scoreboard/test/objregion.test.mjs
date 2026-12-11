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

import { overlayObjectRegions, overlayAddedHarness, validationHeld, idea3T3Summary, isRefusedOutside, isRefusedNoHarness, cellKeyOf } from '../lib/objregion.mjs';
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

// the rows refused for want of a harness (HARNESS_MISMATCH, no-harness-for-fn), and the added harness's rows
const noH = (o) => cell({ id: 'q1', scenario: null, class: 'HARNESS_MISMATCH', reason: 'no-harness-for-fn', ...o });
const addRow = (r, o) => ({ ...r, scenario: 'loadpair', class: 'NONE', reason: null, runLen: 0, windowClass: 'NONE', from: 'cells', replaces: cellKeyOf(r), harness: 'post-hoc', ...o });
function niNoHarness() {
  const n = ni();
  const cells = [noH({}), n.cells[2], noH({ level: '-O2' }), noH({ id: 'q2' })];
  const l3 = [n.l3[0], noH({ id: 'p2' })];
  return { ...n, cells, l3 };
}
function addedRows(n) {
  const fail = (r, o) => addRow({ ...r, profile: 'failure' }, { replaces: null, ...o });
  return [
    addRow(n.cells[0]), addRow(n.cells[2]), fail(n.cells[0]),
    addRow(n.l3[1], { from: 'l3', class: 'RESIDUE', runLen: 32 }), fail(n.l3[1], { from: 'l3', class: 'RESIDUE', runLen: 16 }),
  ];
}

test('isRefusedNoHarness: only the no-harness-for-fn refusal', () => {
  assert.equal(isRefusedNoHarness(noH({})), true);
  assert.equal(isRefusedNoHarness(noH({ reason: 'scenario-mismatch' })), false);
  assert.equal(isRefusedNoHarness(cell({})), false);
});

test('overlayAddedHarness: replaces what it names, appends the new profiles after the stored rows, leaves the rest', () => {
  const n = niNoHarness();
  const a = addedRows(n);
  const o = overlayAddedHarness(n, a);
  assert.equal(o.ni.cells.length, 5);
  assert.equal(o.ni.cells[0], a[0]);
  assert.equal(o.ni.cells[1], n.cells[1]);
  assert.equal(o.ni.cells[2], a[1]);
  assert.equal(o.ni.cells[3], n.cells[3]); // q2 has no added row: stays refused
  assert.equal(o.ni.cells[4], a[2]);
  assert.deepEqual(o.ni.l3, [n.l3[0], a[3], a[4]]);
  assert.equal(o.ni.knockout, n.knockout);
  assert.equal(o.ni.phenotype, n.phenotype);
  assert.deepEqual(o.counts, {
    cells: { refused: 3, replaced: 2, appended: 1, classes: { NONE: 2 }, appendedClasses: { NONE: 1 } },
    l3: { refused: 1, replaced: 1, appended: 1, classes: { RESIDUE: 1 }, appendedClasses: { RESIDUE: 1 } },
  });
  // composes with the heap overlay and the floor re-reading; knockout and phenotype untouched,
  // and the position-paired flips see exactly the replaced rows
  const after = reclassNi(overlayAddedHarness(overlayObjectRegions(n, []).ni, a).ni, n.plans, 'prereg');
  const f = rowFlips(n, after);
  assert.deepEqual(f.cells.byChange, { 'HARNESS_MISMATCH => NONE': 2 });
  assert.deepEqual(f.l3.byChange, { 'HARNESS_MISMATCH => RESIDUE': 1 });
  assert.equal(f.knockout.changed, 0);
  assert.equal(f.phenotype.changed, 0);
  // no rows, no change
  const e = overlayAddedHarness(n, []);
  assert.deepEqual(e.ni.cells, n.cells);
  assert.equal(e.counts.cells.replaced, 0);
});

test('overlayAddedHarness: refuses rows it cannot trust', () => {
  const n = niNoHarness();
  const a = addedRows(n);
  const without = (i) => a.filter((_, j) => j !== i);
  assert.throws(() => overlayAddedHarness(n, [{ ...a[0], harness: undefined }, ...a.slice(1)]), /post-hoc/);
  assert.throws(() => overlayAddedHarness(n, [{ ...a[0], from: 'knockout' }, ...a.slice(1)]), /cells or l3/);
  assert.throws(() => overlayAddedHarness(n, [{ ...a[0], scenario: null }, ...a.slice(1)]), /no scenario/);
  assert.throws(() => overlayAddedHarness(n, [...a, a[0]]), /twice/);
  assert.throws(() => overlayAddedHarness(n, [...a, a[2]]), /twice/);
  // names another cell than itself
  assert.throws(() => overlayAddedHarness(n, [{ ...a[0], level: '-O1' }, ...a.slice(1)]), /different cell/);
  // replaces a row that is not refused for want of a harness, or no row at all
  assert.throws(() => overlayAddedHarness(n, [...a, addRow(n.cells[1])]), /replace no refused row/);
  assert.throws(() => overlayAddedHarness(n, [...a, addRow(cell({ id: 'zz' }))]), /replace no refused row/);
  // a file is read whole or not at all
  assert.throws(() => overlayAddedHarness(n, without(1)), /replace 1 of the 2 refused cells rows of q1: a file is read whole/);
  // appends a cell the stored rows have, or to a file it did not replace
  assert.throws(() => overlayAddedHarness(n, [...a, addRow(n.cells[1], { replaces: null, scenario: 'pinpad' })]), /already have/);
  assert.throws(() => overlayAddedHarness(n, [...a, addRow({ ...n.cells[3], profile: 'failure' }, { replaces: null })]), /none of whose refused rows/);
  assert.throws(() => overlayAddedHarness(n, [...without(0).filter((r) => r !== a[1])]), /none of whose refused rows/);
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
  // the added harness's validation needs no fixed-width log, but still every expectation
  const plain = { expect: 'RESIDUE', pass: true };
  assert.equal(validationHeld([plain]).held, false);
  assert.equal(validationHeld([plain], { requireFixedWidth: false }).held, true);
  assert.equal(validationHeld([plain, { ...plain, pass: false }], { requireFixedWidth: false }).held, false);
  assert.equal(validationHeld([{ expect: null, pass: null }], { requireFixedWidth: false }).held, false);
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

test('run-object-region: argument refusals and LAB unset exit 4; a validation missing or failed exits 5', () => {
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
    assert.match(s.stderr, /heap validation did not hold/);
    // the heap validation holds; the added harness's validation is missing, then failed
    writeFileSync(join(lab, 'gw-noninterference', 'rows', 'validate-heap.jsonl'), `${JSON.stringify({ expect: 'NONE', pass: true, logFormat: 'fixed-width' })}\n`);
    const t = run(['--split', 'heldout'], { ...base, LAB: lab });
    assert.equal(t.status, 5, t.stderr);
    assert.match(t.stderr, /validate-added first/);
    writeFileSync(join(lab, 'gw-noninterference', 'rows', 'validate-added.jsonl'), `${JSON.stringify({ expect: 'RESIDUE', pass: false })}\n`);
    const u = run(['--split', 'heldout'], { ...base, LAB: lab });
    assert.equal(u.status, 5, u.stderr);
    assert.match(u.stderr, /added-harness validation did not hold/);
  } finally {
    rmSync(lab, { recursive: true, force: true });
  }
});
