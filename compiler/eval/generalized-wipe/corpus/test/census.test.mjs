/**
 * The census sampler: filters, de-duplication and the (tier, sha256) order are
 * deterministic; the rule hash in prereg-stage1.json still matches its rule;
 * the tracked sample is consistent with the rule as far as tracked data can
 * show (the sources themselves are in the lab). Pure.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { censusWalk, ruleHash, wipeEvidence, EXCLUDED_ORIGINS } from '../lib/census.mjs';
import { DATA, R1_DIR, R2_DIR, STAGE1, sha256, loadJson } from '../lib/common.mjs';

const row = (nSpans, inScope = 0) => ({ nSpans, cc: { 'clang-18': { none: { dryon: { rec: { seen: { zeroFillMemsetInScope: inScope }, bufferBarriers: { sites: [] } } } } } } });
const c = (origin, id, sha, extra = {}) => ({ origin, id, file: `${id}.c`, sha256: sha, fn: 'f', fnOk: true, row: row(1), ...extra });

test('wipeEvidence: spans, or the plugin seeing an in-scope zero fill or a barrier site', () => {
  assert.deepEqual(wipeEvidence(row(2)), { spans: true, plugin: false, any: true });
  assert.deepEqual(wipeEvidence(row(0, 1)), { spans: false, plugin: true, any: true });
  assert.equal(wipeEvidence(row(0)).any, false);
  assert.equal(wipeEvidence(null).any, false);
});

test('censusWalk: exclusions with reasons, duplicates by bytes, tier then sha256', () => {
  const tracked = new Set(['aa']);
  const cands = [
    c('r4', 'z', '09'),
    c('r4', 'y', '05', { row: row(0) }),
    c('aig-r2', 'x', '01'),
    c('r4', 'w', 'aa'),
    c('shF', 'v', '07'),
    c('r4l', 'v2', '07'),
    c('r4', 'u', '03', { file: 'u.cpp' }),
    c('r4', 't', '02', { fnOk: false }),
    c('r4', 's', '04', { row: null }),
  ];
  const { walk, dropped } = censusWalk(cands, tracked);
  assert.deepEqual(walk.map((w) => `${w.origin}/${w.id}`), ['r4l/v2', 'r4/z', 'r4/y']);
  assert.deepEqual(walk.map((w) => w.tier), [1, 1, 2]);
  const reason = Object.fromEntries(dropped.map((d) => [`${d.origin}/${d.id}`, d.reason]));
  assert.equal(reason['aig-r2/x'], 'excluded origin');
  assert.equal(reason['r4/w'], 'copy of a tracked r1/r2 file');
  assert.equal(reason['shF/v'], 'duplicate bytes', 'the first in (origin, id) order (r4l before shF) is kept');
  assert.equal(reason['r4/u'], 'not C');
  assert.equal(reason['r4/t'], 'target function not identifiable');
  assert.equal(reason['r4/s'], 'no row');
  assert.deepEqual(censusWalk([...cands].reverse(), tracked).walk.map((w) => w.id), walk.map((w) => w.id), 'input order does not matter');
  assert.deepEqual(EXCLUDED_ORIGINS, ['aig-r1', 'aig-r2']);
});

test('the census rule in prereg-stage1.json still has the hash it was frozen with', () => {
  const rule = loadJson(STAGE1).censusSampling;
  assert.equal(ruleHash(rule), rule.ruleSha256);
  assert.notEqual(ruleHash({ ...rule, size: 101 }), rule.ruleSha256, 'the hash moves with the rule');
});

test('the tracked sample: 100, tier then sha order, no aig origin, no copy of a tracked r1/r2 file, unique bytes', () => {
  const m = loadJson(join(DATA, 'census-heldout.json'));
  assert.equal(m.files.length, 100);
  assert.equal(m.ruleSha256, loadJson(STAGE1).censusSampling.ruleSha256);
  for (let i = 1; i < m.files.length; i++) {
    const a = m.files[i - 1], b = m.files[i];
    assert.ok(a.tier < b.tier || (a.tier === b.tier && a.sha256 < b.sha256), `order broken at ${b.id}`);
  }
  assert.ok(m.files.every((f) => !EXCLUDED_ORIGINS.includes(f.origin)));
  assert.equal(new Set(m.files.map((f) => f.sha256)).size, 100);
  const tracked = new Set();
  for (const d of [R1_DIR, R2_DIR]) for (const f of readdirSync(d)) if (f.endsWith('.c')) tracked.add(sha256(readFileSync(join(d, f))));
  assert.ok(m.files.every((f) => !tracked.has(f.sha256)));
  assert.ok(m.files.every((f) => /^[A-Za-z_]\w*$/.test(f.fn) && f.relPath.endsWith('.c') && !f.labPath.startsWith('/')));
  assert.ok(m.files.every((f) => Object.values(f.compile).every(Boolean)));
  assert.ok(m.counts.walked >= m.counts.taken + m.counts.failedCompile, 'walk bookkeeping');
  assert.equal(m.failedCompile.length, m.counts.failedCompile);
});
