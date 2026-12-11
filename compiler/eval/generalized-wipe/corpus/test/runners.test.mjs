/**
 * The runners' refusals, run as child processes: without LAB every runner
 * stops with exit 4 before it reads or writes anything; build-packet refuses
 * (exit 2) to rewrite a packet that exists; build-manifest --check recomputes
 * corpus-v1 and the seal from tracked data and writes nothing. Pure: no
 * compiler is started (every refusal comes before the first compile), and the
 * only LAB ever given is a fresh temporary directory, never the real lab.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LANE, DATA, STAGE1, sha256 } from '../lib/common.mjs';

const run = (script, args = [], env = {}) => spawnSync(process.execPath, [join(LANE, script), ...args], {
  cwd: LANE, encoding: 'utf8', timeout: 120000, env: { ...process.env, LAB: '', ...env },
});
const trackedState = () => sha256(['prereg-stage1.json', ...readdirSync(DATA).sort().map((f) => `data/${f}`)].map((f) => readFileSync(join(LANE, f))).join('\u0000'));

test('without LAB every runner refuses with exit 4 and writes nothing tracked', () => {
  const before = trackedState();
  const cases = [
    ['run-d2.mjs'], ['run-census.mjs'], ['run-roles.mjs'], ['run-l5.mjs'], ['build-packet.mjs'],
    ['build-manifest.mjs'], ['check-lab.mjs'], ['plant-missing.mjs', ['--labels', 'unused.json']],
  ];
  for (const [script, args] of cases) {
    const r = run(script, args);
    assert.equal(r.status, 4, `${script}: exit ${r.status}\n${r.stderr}`);
    assert.match(r.stderr, /LAB is not set/, script);
  }
  const noLabels = run('plant-missing.mjs');
  assert.equal(noLabels.status, 4);
  assert.match(noLabels.stderr, /--labels/);
  assert.equal(trackedState(), before, 'a refusing runner changed a tracked file');
});

test('build-packet refuses to rewrite an existing packet (exit 2) and touches nothing', () => {
  const lab = mkdtempSync(join(tmpdir(), 'gw-corpus-test-'));
  try {
    mkdirSync(join(lab, 'gw-corpus'), { recursive: true });
    const keyPath = join(lab, 'gw-corpus', 'label-packet-key.json');
    writeFileSync(keyPath, '{"frozen":true}\n');
    const r = run('build-packet.mjs', [], { LAB: lab });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /frozen/);
    assert.equal(readFileSync(keyPath, 'utf8'), '{"frozen":true}\n');
    assert.deepEqual(readdirSync(join(lab, 'gw-corpus')), ['label-packet-key.json'], 'no packet directory was made');
    // a packet directory alone is enough to refuse
    rmSync(keyPath);
    mkdirSync(join(lab, 'gw-corpus', 'label-packet'));
    assert.equal(run('build-packet.mjs', [], { LAB: lab }).status, 2);
  } finally {
    rmSync(lab, { recursive: true, force: true });
  }
});

test('plant-missing end to end on a synthetic label file and key: one plant per scenario, lines kept, truth written', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gw-corpus-l3-'));
  try {
    // two tracked r2 erasure files of different scenarios, each with a one-line call to label
    const R2 = join(LANE, '..', '..', 'ai-generated', 'generated-corpus', 'r2');
    const picks = ['haiku_N_aeskey_r1', 'fable_N_hmackey_r1'];
    const key = { entries: {} };
    const labels = [];
    picks.forEach((id, i) => {
      const src = readFileSync(join(R2, `${id}.c`), 'utf8');
      const line = src.split('\n').findIndex((l) => /^\s+memset\(\w+, 0, [^;]+\);\s*$/.test(l)) + 1;
      assert.ok(line > 0, `${id}: no one-line call found`);
      const fileId = `fsynthetic${i}`;
      key.entries[fileId] = { origin: 'r2', id, scenario: id.split('_')[2], sha256: sha256(src), fn: 'f', path: `compiler/eval/ai-generated/generated-corpus/r2/${id}.c` };
      labels.push({ fileId, erasers: [{ beginLine: line, endLine: line, object: 'k' }] });
    });
    labels.push({ fileId: 'fnotinkey', erasers: [{ beginLine: 1, endLine: 1 }] });
    writeFileSync(join(dir, 'key.json'), JSON.stringify(key));
    writeFileSync(join(dir, 'labels.json'), JSON.stringify({ labels }));
    const out = join(dir, 'l3');
    const r = run('plant-missing.mjs', ['--labels', join(dir, 'labels.json'), '--key', join(dir, 'key.json'), '--out', out, '--per', '1']);
    assert.equal(r.status, 0, r.stderr);
    const truth = JSON.parse(readFileSync(join(out, 'truth.json'), 'utf8'));
    assert.equal(truth.compileChecked, false);
    assert.equal(truth.plants.length, 2);
    assert.deepEqual(truth.counts.shortfall, {});
    for (const p of truth.plants) {
      const src = readFileSync(join(R2, `${p.sourceId}.c`), 'utf8');
      const got = readFileSync(join(out, `${p.id}.c`), 'utf8');
      assert.equal(sha256(got), p.sha256);
      assert.equal(got.split('\n').length, src.split('\n').length, 'line count kept');
      const [d] = p.deleted;
      assert.match(d.text, /memset\(/);
      assert.match(got.split('\n')[d.beginLine - 1], /^\s*;$/);
      assert.ok(!('text' in p), 'the plant text is not repeated in truth.json');
    }
    // a key whose source bytes moved is refused
    const moved = { entries: { ...key.entries, fsynthetic0: { ...key.entries.fsynthetic0, sha256: '0'.repeat(64) } } };
    writeFileSync(join(dir, 'key.json'), JSON.stringify(moved));
    const bad = run('plant-missing.mjs', ['--labels', join(dir, 'labels.json'), '--key', join(dir, 'key.json'), '--out', out, '--per', '1']);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /source bytes changed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('build-manifest --check --no-lab-check: corpus-v1 and the stage-1 seal recompute from tracked data; nothing written', () => {
  const before = trackedState();
  const stage1Before = readFileSync(STAGE1, 'utf8');
  const r = run('build-manifest.mjs', ['--check', '--no-lab-check']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /corpus-manifest\.json matches; prereg-stage1\.json seal matches/);
  assert.equal(readFileSync(STAGE1, 'utf8'), stage1Before);
  assert.equal(trackedState(), before);
});
