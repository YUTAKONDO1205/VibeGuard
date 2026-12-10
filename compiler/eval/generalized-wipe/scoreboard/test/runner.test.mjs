/**
 * End to end, on the SYNTHETIC held-out tree of fixtures/heldout-synth.mjs: the
 * runner is spawned with LAB pointing at a temporary directory. Nothing here
 * reads a real lab directory.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeHeldoutTree, EXPECT } from './fixtures/heldout-synth.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const RUNNER = resolve(HERE, '../run-scoreboard.mjs');
const REPO = resolve(HERE, '../../../../..');

const run = (args, env) => spawnSync(process.execPath, [RUNNER, ...args], { encoding: 'utf8', env: { ...process.env, ...env }, cwd: REPO });

function withTree(fn) {
  const root = mkdtempSync(join(tmpdir(), 'gw-scoreboard-'));
  try { return fn(root, writeHeldoutTree(root)); } finally { rmSync(root, { recursive: true, force: true }); }
}

const find = (sb, q) => sb.rows.find((r) => Object.entries(q).every(([k, v]) => r[k] === v));

test('held-out end to end on synthetic inputs', () => withTree((root, t) => {
  const r = run(['--split', 'heldout', '--manifest', t.manifest, '--input', `labelsL4=${t.labelsL4}`], { LAB: t.lab });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const out = join(t.lab, 'gw-scoreboard/heldout/scoreboard.json');
  const text = readFileSync(out, 'utf8');
  const sb = JSON.parse(text);
  assert.equal(sb.schema, 'gw-scoreboard-v1');
  assert.equal(sb.split, 'heldout');
  assert.ok(!text.includes(root.replace(/\\/g, '\\\\')) && !text.includes(root), 'no absolute path in the output');
  // inputs: lab ones as LAB/..., replaced ones as override, every one hashed
  const inp = Object.fromEntries(sb.inputs.map((i) => [i.name, i]));
  assert.equal(inp.manifest.path, 'override');
  assert.equal(inp.labelsL4.path, 'override');
  assert.equal(inp.l2prime.path, 'LAB/gw-labels/l2prime-v1.json');
  for (const i of sb.inputs) assert.match(i.sha256, /^[0-9a-f]{64}$/, i.name);

  // T1
  const rec = find(sb, { method: 'idea1', task: 'T1', scope: 'all', metric: 'recall' });
  assert.deepEqual([rec.num, rec.den, rec.n], [EXPECT.idea1Recall.num, EXPECT.idea1Recall.den, 3]);
  const pre = find(sb, { method: 'idea1', task: 'T1', scope: 'all', metric: 'precision' });
  assert.deepEqual([pre.num, pre.den], [EXPECT.idea1Precision.num, EXPECT.idea1Precision.den]);
  const d2 = find(sb, { method: 'idea1', task: 'T1', scope: 'd2', metric: 'd2Recall' });
  assert.deepEqual([d2.num, d2.den], [EXPECT.idea1D2.num, EXPECT.idea1D2.den]);
  assert.ok(find(sb, { method: 'idea1', task: 'T1', scope: 'origin:census', metric: 'recall' }));
  const hook = find(sb, { method: 'base-hook', task: 'T1', scope: 'all', metric: 'recall' });
  assert.deepEqual([hook.answered, hook.n], [2, 3]);

  // T2: the label rule, L2' size, C6 AND / OR
  assert.ok(!sb.rows.some((x) => x.task === 'T2' && x.labelSet === 'L2' && ['idea3', 'C6-AND', 'C6-OR'].includes(x.method)), 'idea 3 never on L2');
  const i3 = find(sb, { method: 'idea3', task: 'T2', labelSet: 'L2p', scope: 'all', metric: 'agreement' });
  assert.deepEqual([i3.n, i3.answered, i3.num], [EXPECT.l2pCells, 3, 3]);
  const and = find(sb, { method: 'C6-AND', task: 'T2', labelSet: 'L2p', scope: 'all', metric: 'agreement' });
  const or = find(sb, { method: 'C6-OR', task: 'T2', labelSet: 'L2p', scope: 'all', metric: 'agreement' });
  assert.deepEqual([and.answered, and.num], [3, 3]);
  assert.deepEqual([or.answered, or.num], [4, 4]);
  const i1L2 = find(sb, { method: 'idea1', task: 'T2', labelSet: 'L2', scope: 'all', metric: 'agreement' });
  assert.deepEqual([i1L2.n, i1L2.num], [6, 6]);
  const v8 = find(sb, { method: 'idea8b', task: 'T2', labelSet: 'L2p', scope: 'all', metric: 'falseStillThere' });
  assert.deepEqual([v8.num, v8.den], [1, 2]);
  assert.equal(sb.counts.l2prime.toggled, 1);

  // T3: levels named, idea 7 unanswered on held-out, hook false alarm under D-T3FA
  const t3i7 = find(sb, { method: 'idea7', task: 'T3', metric: 'plantRecall' });
  assert.equal(t3i7.answered, 0);
  const h = find(sb, { method: 'base-hook', task: 'T3', metric: 'falseAlarm' });
  assert.deepEqual([h.num, h.den, h.level], [1, 2, '-O2']);
  assert.equal(find(sb, { method: 'base-hook', task: 'T3', metric: 'o2OnlyFlags' }).num, 1);
  assert.equal(find(sb, { method: 'idea3', task: 'T3', metric: 'plantRecall' }).level, '-O0');

  // T4: D2 files only
  const a2 = find(sb, { method: 'idea4-A2', task: 'T4', scope: 'all', metric: 'top1' });
  assert.deepEqual([a2.n, a2.num], [2, 2]);
  const a1 = find(sb, { method: 'idea8a-A1', task: 'T4', scope: 'all', metric: 'top1' });
  assert.equal(a1.num, 1);
  assert.equal(find(sb, { method: 'C2-A1-k2', task: 'T4', scope: 'all', metric: 'top1' }).num, 2, 'confirmation lifts key over iv');

  // combinations, refutes, adoption
  const c6 = sb.combinations.find((c) => c.method === 'C6-AND');
  assert.ok(c6.errorCorrelation && c6.inventory.twoInstruments === true);
  const ref = Object.fromEntries(sb.refutes.map((x) => [x.id, x]));
  assert.equal(ref['idea1.d2Capture'].hit, true);
  assert.equal(ref['idea3.R3'].hit, true);
  assert.equal(ref['idea7.unknown'].hit, true);
  assert.equal(ref['idea4.refuteIdea8a'].hit, false);
  const t2 = sb.adoption.tasks.find((x) => x.task === 'T2');
  const st = Object.fromEntries(t2.candidates.map((c) => [c.method, c.status]));
  assert.equal(st.idea1, 'notAdopted');
  assert.equal(st['C6-AND'], 'failsBars');
  assert.equal(t2.adopted, null);
  assert.equal(sb.problems.length, 0, sb.problems.join('; '));
}));

test('held-out output is deterministic', () => withTree((root, t) => {
  const args = ['--split', 'heldout', '--manifest', t.manifest, '--input', `labelsL4=${t.labelsL4}`];
  assert.equal(run([...args, '--out', join(root, 'a.json')], { LAB: t.lab }).status, 0);
  assert.equal(run([...args, '--out', join(root, 'b.json')], { LAB: t.lab }).status, 0);
  assert.equal(readFileSync(join(root, 'a.json'), 'utf8'), readFileSync(join(root, 'b.json'), 'utf8'));
}));

test('exit 4: LAB unset, --out inside the repository, --check on held-out, unknown input', () => withTree((root, t) => {
  const env = { LAB: '' };
  assert.equal(run(['--split', 'heldout', '--manifest', t.manifest], env).status, 4);
  const inside = join(REPO, 'compiler/eval/generalized-wipe/scoreboard/data/should-not-exist.json');
  const r = run(['--split', 'heldout', '--manifest', t.manifest, '--input', `labelsL4=${t.labelsL4}`, '--out', inside], { LAB: t.lab });
  assert.equal(r.status, 4);
  assert.equal(existsSync(inside), false);
  assert.equal(run(['--split', 'heldout', '--check'], { LAB: t.lab }).status, 4);
  assert.equal(run(['--split', 'heldout', '--input', 'nosuch=x'], { LAB: t.lab }).status, 4);
  assert.equal(run(['--out', join(root, 'x.json')], { LAB: t.lab }).status, 4, '--out is held-out only');
}));

test('exit 3: a required input is missing; exit 2: an optional one is', () => withTree((root, t) => {
  rmSync(join(t.lab, 'gw-labels/labels-v1.json'));
  assert.equal(run(['--split', 'heldout', '--manifest', t.manifest], { LAB: t.lab }).status, 3);
  writeHeldoutTree(root);
  rmSync(join(t.lab, 'gw-fate-ledger/heldout'), { recursive: true });
  const r = run(['--split', 'heldout', '--manifest', t.manifest, '--input', `labelsL4=${t.labelsL4}`], { LAB: t.lab });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  const sb = JSON.parse(readFileSync(join(t.lab, 'gw-scoreboard/heldout/scoreboard.json'), 'utf8'));
  assert.ok(sb.absent.some((a) => a.method === 'idea7' && /input missing/.test(a.why)));
}));

test('exit 5: --check against the tracked dev file with other inputs writes nothing', () => withTree((root, t) => {
  const tracked = join(REPO, 'compiler/eval/generalized-wipe/scoreboard/data/dev-scoreboard.json');
  const before = existsSync(tracked) ? readFileSync(tracked, 'utf8') : null;
  const r = run(['--check', '--manifest', t.manifest], { LAB: join(root, 'empty-lab') });
  assert.equal(r.status, 5, r.stdout + r.stderr);
  assert.match(r.stdout, /MISMATCH/);
  const after = existsSync(tracked) ? readFileSync(tracked, 'utf8') : null;
  assert.equal(after, before);
}));
