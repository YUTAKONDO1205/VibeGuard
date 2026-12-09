#!/usr/bin/env node
/**
 * Sample the 100 census held-out files by prereg-stage1.json censusSampling.
 * Refuses (exit 2) when that rule's hash no longer matches its ruleSha256: the
 * rule may not move after it was written.
 *
 *   LAB=... node run-census.mjs     # reads LAB/final1111/CEN/main, writes LAB/gw-corpus/census/
 *                                   # and data/census-heldout.json
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { labPath } from '../../lib/lab.mjs';
import { censusWalk, ruleHash, wipeEvidence } from './lib/census.mjs';
import { fnIdentifiable } from './lib/r2-table.mjs';
import { compileCheckAll, FLAGS, CELLS, CONCURRENCY } from './lib/cc.mjs';
import { DATA, R1_DIR, R2_DIR, STAGE1, sha256, jsonText, loadJson } from './lib/common.mjs';

const CEN_REL = 'final1111/CEN/main';
let root, outDir;
try { root = labPath(CEN_REL, { flag: 'census' }); outDir = labPath('gw-corpus/census', { flag: 'out' }); }
catch (e) { console.error(e.message); process.exit(e.exitCode ?? 4); }

const stage1 = loadJson(STAGE1);
const rule = stage1.censusSampling;
if (ruleHash(rule) !== rule.ruleSha256) { console.error('censusSampling changed after its hash was fixed; refusing'); process.exit(2); }
const SIZE = rule.size;

const trackedShas = new Set();
for (const d of [R1_DIR, R2_DIR]) for (const f of readdirSync(d)) if (f.endsWith('.c')) trackedShas.add(sha256(readFileSync(join(d, f))));

const cands = [];
for (const origin of readdirSync(join(root, 's')).sort()) {
  const odir = join(root, 's', origin);
  if (!statSync(odir).isDirectory()) continue;
  for (const id of readdirSync(odir).sort()) {
    const dir = join(odir, id);
    if (!statSync(dir).isDirectory()) continue;
    const file = readdirSync(dir).find((f) => f.startsWith(`${id}.`) && /\.(c|cc|cpp|cxx)$/.test(f));
    if (!file) continue;
    const buf = readFileSync(join(dir, file));
    const rowPath = join(root, 'rows', origin, `${id}.json`);
    const row = existsSync(rowPath) ? JSON.parse(readFileSync(rowPath, 'utf8')) : null;
    const fn = row?.fn ?? null;
    cands.push({ origin, id, file, sha256: sha256(buf), fn, fnOk: fn ? fnIdentifiable(buf.toString('utf8'), fn) : false, row });
  }
}
const { walk, dropped } = censusWalk(cands, trackedShas);
console.log(`census candidates ${cands.length}; walk ${walk.length} (tier 1 ${walk.filter((w) => w.tier === 1).length}); dropped ${dropped.length}`);

mkdirSync(outDir, { recursive: true });
const workDir = `${outDir}/../tmp/census-cc`;
const taken = [];
const failedCompile = [];
let k = 0;
while (taken.length < SIZE && k < walk.length) {
  const chunk = walk.slice(k, k + Math.max(4, SIZE - taken.length));
  k += chunk.length;
  const res = await compileCheckAll(chunk.map((c) => ({ path: join(root, 's', c.origin, c.id, c.file), tag: `${c.origin}__${c.id}` })), workDir, CONCURRENCY);
  chunk.forEach((c, i) => {
    if (taken.length >= SIZE) return;
    if (res[i].ok) taken.push({ ...c, compile: res[i].cells });
    else failedCompile.push({ origin: c.origin, id: c.id, sha256: c.sha256, cells: res[i].cells });
  });
}
rmSync(workDir, { recursive: true, force: true });
if (taken.length < SIZE) { console.error(`only ${taken.length} census files compile`); process.exit(1); }

for (const f of readdirSync(outDir)) if (f.endsWith('.c')) rmSync(join(outDir, f));
const files = taken.map((c) => {
  const id = `cen_${c.origin}_${c.id}`;
  copyFileSync(join(root, 's', c.origin, c.id, c.file), join(outDir, `${id}.c`));
  const ev = wipeEvidence(c.row);
  return {
    id, origin: c.origin, sourceId: c.id, relPath: `s/${c.origin}/${c.id}/${c.file}`, labPath: `gw-corpus/census/${id}.c`,
    sha256: c.sha256, fn: c.fn, block: c.row.block ?? null, task: c.row.task ?? null, arm: c.row.arm ?? null, model: c.row.model ?? null,
    tier: c.tier, evidence: { spans: ev.spans, plugin: ev.plugin, nSpans: c.row.nSpans ?? 0, kinds: c.row.kinds ?? [] },
    compile: c.compile,
  };
});
const byReason = {};
for (const d of dropped) byReason[d.reason] = (byReason[d.reason] ?? 0) + 1;
const manifest = {
  schema: 'gw-census-heldout-v1',
  sampledAt: new Date().toISOString(),
  censusRoot: CEN_REL, rule: 'prereg-stage1.json censusSampling', ruleSha256: rule.ruleSha256,
  flags: FLAGS, cells: CELLS.map(([cc, opt]) => `${cc} ${opt}`), concurrency: CONCURRENCY,
  counts: {
    candidates: cands.length, walk: walk.length, walkTier1: walk.filter((w) => w.tier === 1).length,
    walked: k, failedCompile: failedCompile.length, taken: files.length, droppedByReason: byReason,
    byOrigin: files.reduce((a, f) => ((a[f.origin] = (a[f.origin] ?? 0) + 1), a), {}),
  },
  files,
  failedCompile,
};
writeFileSync(join(outDir, 'manifest.json'), jsonText(manifest));
mkdirSync(DATA, { recursive: true });
writeFileSync(join(DATA, 'census-heldout.json'), jsonText(manifest));
console.log(`census held-out: ${files.length} taken after walking ${k}; ${failedCompile.length} failed to compile; by origin ${JSON.stringify(manifest.counts.byOrigin)}`);
