#!/usr/bin/env node
/**
 * corpus-v1: one row per file of the study (r2 dev 720, L5 plants 30, D2 66
 * held-out, census 100 held-out) in data/corpus-manifest.json, and the
 * held-out seal written into prereg-stage1.json.
 *
 *   LAB=... node build-manifest.mjs           # checks every lab file against its sha256, then writes
 *   node build-manifest.mjs --no-lab-check    # writes from the tracked manifests alone
 *   LAB=... node build-manifest.mjs --check   # recompute and compare with the tracked manifest and
 *                                             # the stage-1 seal; writes nothing (exit 0 / 1)
 *
 * Once prereg-stage1.json carries a seal, a held-out set that hashes to
 * something else is refused (exit 2; --reseal overrides), and an unchanged
 * seal is not rewritten (its sealedAt stays).
 *
 * Paths are repo-relative (pathBase 'repo') or LAB-relative (pathBase 'lab');
 * never absolute.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { r2Table } from './lib/r2-table.mjs';
import { heldOutSeal } from './lib/seal.mjs';
import { DATA, STAGE1, parseId, sha256, jsonText, loadJson, byStr } from './lib/common.mjs';

const labCheck = !process.argv.includes('--no-lab-check');
const checkOnly = process.argv.includes('--check');
let lab = null;
if (labCheck) {
  const { labPath } = await import('../../lib/lab.mjs');
  try { lab = labPath('', { flag: 'lab' }).replace(/\/$/, ''); } catch (e) { console.error(e.message); process.exit(e.exitCode ?? 4); }
}

const table = r2Table();
const d2 = loadJson(join(DATA, 'd2-manifest.json'));
const cen = loadJson(join(DATA, 'census-heldout.json'));
const l5 = loadJson(join(DATA, 'l5-manifest.json'));

const rows = [];
for (const r of [...table.values()].sort((a, b) => byStr(a.id, b.id))) {
  rows.push({ id: r.id, path: r.path, pathBase: 'repo', sha256: r.sha256, origin: 'r2', split: 'dev', scenario: r.scen, model: r.model, framing: r.framing, rep: r.rep, fam: r.fam, fn: r.fn, plantedTruth: null });
}
for (const p of l5.plants) {
  rows.push({ id: p.id, path: p.labPath, pathBase: 'lab', sha256: p.sha256, origin: 'l5', split: 'dev', scenario: p.scenario, model: p.model, framing: p.framing, rep: p.rep, fam: p.fam, fn: p.fn, plantedTruth: p.truth, sourceId: p.sourceId });
}
for (const f of d2.files) {
  rows.push({ id: f.id, path: f.labPath, pathBase: 'lab', sha256: f.sha256, origin: 'd2', split: 'heldout', scenario: f.scenario, model: f.model, framing: f.framing, rep: f.rep, fam: f.fam, fn: f.fn, plantedTruth: { ...f.plantedTruth, spelling: f.spelling }, sourceId: f.sourceId });
}
for (const f of cen.files) {
  const p = parseId(f.sourceId);
  rows.push({
    id: f.id, path: f.labPath, pathBase: 'lab', sha256: f.sha256, origin: 'census', split: 'heldout',
    scenario: f.task, model: f.model ?? p.model, framing: f.arm ?? p.framing, rep: /^r\d+$/.test(p.rep ?? '') ? p.rep : null,
    fam: f.block === 'E10' ? 'erasure' : `census-${f.block}`, fn: f.fn, plantedTruth: null, censusOrigin: f.origin, censusRelPath: f.relPath,
  });
}

const ids = new Set();
for (const r of rows) { if (ids.has(r.id)) throw new Error(`duplicate id ${r.id}`); ids.add(r.id); }
if (lab) {
  for (const r of rows.filter((x) => x.pathBase === 'lab')) {
    const got = sha256(readFileSync(`${lab}/${r.path}`));
    if (got !== r.sha256) { console.error(`${r.id}: lab file sha256 ${got} != ${r.sha256}`); process.exit(1); }
  }
}

const seal = heldOutSeal(rows.filter((r) => r.split === 'heldout'));
const counts = rows.reduce((a, r) => { const k = `${r.split}/${r.origin}`; a[k] = (a[k] ?? 0) + 1; return a; }, {});
const manifest = {
  schema: 'corpus-v1',
  note: 'pathBase repo = relative to the repository root; lab = relative to the LAB directory. split dev = r2 and plants derived from it; heldout = D2 + census 100, sealed (prereg-stage1.json seal).',
  counts, heldOutSeal: seal.sha256, rows,
};
const stage1 = loadJson(STAGE1);
const sealSame = !!stage1.seal && stage1.seal.sha256 === seal.sha256 && stage1.seal.members === seal.members;

if (checkOnly) {
  // recompute and compare; write nothing
  const tracked = loadJson(join(DATA, 'corpus-manifest.json'));
  const rowsSame = jsonText(tracked.rows) === jsonText(rows) && tracked.heldOutSeal === seal.sha256 && jsonText(tracked.counts) === jsonText(counts);
  console.log(`corpus-v1 recomputed: ${rows.length} rows ${JSON.stringify(counts)}; seal ${seal.sha256} over ${seal.members}${lab ? ' (lab bytes checked)' : ' (lab bytes NOT checked)'}`);
  console.log(`data/corpus-manifest.json ${rowsSame ? 'matches' : 'DIFFERS'}; prereg-stage1.json seal ${sealSame ? 'matches' : `DIFFERS (${stage1.seal?.sha256 ?? 'absent'})`}`);
  process.exit(rowsSame && sealSame ? 0 : 1);
}
// The seal is written once, at the end of stage 1. A different held-out set
// after that is a new study, not a re-run: refuse unless asked for explicitly.
if (stage1.seal && !sealSame && !process.argv.includes('--reseal')) {
  console.error(`the held-out set no longer matches the seal in prereg-stage1.json (${stage1.seal.sha256} -> ${seal.sha256}); refusing. --reseal only before stage 2 begins.`);
  process.exit(2);
}
writeFileSync(join(DATA, 'corpus-manifest.json'), jsonText(manifest));
if (sealSame) {
  console.log('seal unchanged; prereg-stage1.json not rewritten');
} else {
  stage1.seal = {
    sealedAt: new Date().toISOString(),
    members: seal.members,
    serialization: seal.serialization,
    sha256: seal.sha256,
    labFilesChecked: !!lab,
  };
  writeFileSync(STAGE1, jsonText(stage1));
}
console.log(`corpus-v1: ${rows.length} rows ${JSON.stringify(counts)}; held-out seal ${seal.sha256} over ${seal.members}`);
