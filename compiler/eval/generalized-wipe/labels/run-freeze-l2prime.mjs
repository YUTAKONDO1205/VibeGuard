#!/usr/bin/env node
/**
 * Freeze the L2' labels (../corpus/prereg-stage1.json l2prime, readers).
 *
 *   LAB=... node run-freeze-l2prime.mjs            compute, then write the frozen labels and the tracked records
 *   LAB=... node run-freeze-l2prime.mjs --check    recompute and compare with the tracked records; write nothing
 *
 * Inputs (lab): gw-labels/l2p-raw/A.json and B.json (each {cells: [...]}, the
 * reader's 4 batch returns merged), gw-corpus/l2p-key.json. Tracked:
 * adjudication-l2prime.json.
 *
 * Outputs: lab gw-labels/l2prime-v1.json (the 40 sampled cells' labels; plant
 * cells are not labels). Tracked: data/l2prime-agreement.json (kappa, the
 * A x B confusion, plant accuracy, label counts per stratum; no per-cell truth)
 * and data/l2prime-freeze.json (sha256 of the label file, both raw returns,
 * the key and the adjudication file).
 *
 * Exit 0 ok; 3 a disagreement without an adjudication (nothing written);
 * 4 LAB missing; 5 --check mismatch; 6 a reader return does not cover the key.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { labPath } from '../../lib/lab.mjs';
import { LABELS, PLANT_BAR, VERDICTS, cellLabel, confusion, consensus, kappa, plantAccuracy, returnProblems } from './lib/l2prime.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA = join(HERE, 'data');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const json = (o) => `${JSON.stringify(o, null, 1)}\n`;
const check = process.argv.includes('--check');

let rawA, rawB, keyPath, outPath;
try {
  rawA = labPath('gw-labels/l2p-raw/A.json', { flag: 'raw' });
  rawB = labPath('gw-labels/l2p-raw/B.json', { flag: 'raw' });
  keyPath = labPath('gw-corpus/l2p-key.json', { flag: 'key' });
  outPath = labPath('gw-labels/l2prime-v1.json', { flag: 'out' });
} catch (e) { console.error(e.message); process.exit(e.exitCode ?? 4); }

const bytes = { A: readFileSync(rawA), B: readFileSync(rawB), key: readFileSync(keyPath), adj: readFileSync(join(HERE, 'adjudication-l2prime.json')) };
const A = JSON.parse(bytes.A).cells, B = JSON.parse(bytes.B).cells;
const key = JSON.parse(bytes.key);
const keyCells = key.cells;
const adj = JSON.parse(bytes.adj).adjudications;

const probs = [...returnProblems(A, keyCells).map((p) => `A ${p}`), ...returnProblems(B, keyCells).map((p) => `B ${p}`)];
if (probs.length) { console.error(probs.join('\n')); process.exit(6); }

const byA = new Map(A.map((c) => [c.cellId, c])), byB = new Map(B.map((c) => [c.cellId, c]));
const sampledIds = Object.keys(keyCells).filter((id) => keyCells[id].truth === null).sort();
const pairs = sampledIds.map((id) => [cellLabel(byA.get(id).erasers), cellLabel(byB.get(id).erasers)]);
const eraserPairs = sampledIds.flatMap((id) => {
  const vb = new Map(byB.get(id).erasers.map((e) => [e.n, e.verdict]));
  return byA.get(id).erasers.map((e) => [e.verdict, vb.get(e.n)]);
});
const accA = plantAccuracy(A, keyCells), accB = plantAccuracy(B, keyCells);
const underBar = { A: accA.correct < PLANT_BAR, B: accB.correct < PLANT_BAR };
const { labels, pending } = consensus(keyCells, A, B, adj, underBar);
if (pending.length) {
  console.error(`${pending.length} disagreement(s) without an adjudication:`);
  for (const p of pending) console.error(`  ${p.cellId}: A ${p.A}, B ${p.B}`);
  process.exit(3);
}

const k = keyCells;
const stratum = (id) => `${k[id].origin} ${k[id].compiler} ${k[id].level}`;
const counts = {};
for (const l of labels) {
  const s = (counts[stratum(l.cellId)] ??= Object.fromEntries(LABELS.map((x) => [x, 0])));
  s[l.label]++;
}
const sources = {};
for (const l of labels) sources[l.source] = (sources[l.source] ?? 0) + 1;
const kCell = kappa(pairs, LABELS);
const agreement = {
  schema: 'gw-l2prime-agreement-v1',
  rule: '../corpus/prereg-stage1.json l2prime',
  ruleSha256: key.ruleSha256,
  labeller: 'model-agent x2 (A, B), one fresh agent per reader per batch; independent, blind to each other and to the key',
  sampled: sampledIds.length,
  cellKappa: kCell === null ? null : Number(kCell.toFixed(4)),
  cellAgreement: `${pairs.filter(([a, b]) => a === b).length}/${pairs.length}`,
  kappaBar: 0.8,
  reachesBar: kCell !== null && kCell >= 0.8,
  confusionAxB: confusion(pairs, LABELS),
  eraserKappa: (() => { const v = kappa(eraserPairs, VERDICTS); return v === null ? null : Number(v.toFixed(4)); })(),
  eraserAgreement: `${eraserPairs.filter(([a, b]) => a === b).length}/${eraserPairs.length}`,
  plants: {
    bar: `${PLANT_BAR} of 12 per reader`,
    A: { correct: accA.correct, n: accA.n, byKind: accA.byKind, under: underBar.A },
    B: { correct: accB.correct, n: accB.n, byKind: accB.byKind, under: underBar.B },
  },
  consensusSources: sources,
  labelsPerStratum: counts,
};
const frozen = {
  schema: 'gw-l2prime-v1',
  rule: '../corpus/prereg-stage1.json l2prime; consensus of readers A and B, adjudication-l2prime.json for disagreements',
  labels: labels.map((l) => ({
    ...l,
    fileId: k[l.cellId].fileId, id: k[l.cellId].id, origin: k[l.cellId].origin, fn: k[l.cellId].fn,
    compiler: k[l.cellId].compiler, level: k[l.cellId].level, toggle: k[l.cellId].toggle,
    erasers: k[l.cellId].erasers.map((e) => ({
      ...e,
      A: byA.get(l.cellId).erasers.find((x) => x.n === e.n).verdict,
      B: byB.get(l.cellId).erasers.find((x) => x.n === e.n).verdict,
    })),
  })),
};
const frozenText = json(frozen);
const freeze = {
  schema: 'gw-l2prime-freeze-v1',
  labelsSha256: sha(frozenText),
  rawASha256: sha(bytes.A), rawBSha256: sha(bytes.B),
  keySha256: sha(bytes.key), adjudicationSha256: sha(bytes.adj),
  labels: labels.length,
};

const write = (p, text) => { mkdirSync(dirname(p), { recursive: true }); const t = `${p}.tmp`; writeFileSync(t, text); renameSync(t, p); };
if (check) {
  let ok = true;
  for (const [name, text] of [['l2prime-agreement.json', json(agreement)], ['l2prime-freeze.json', json(freeze)]]) {
    let old = null;
    try { old = readFileSync(join(DATA, name), 'utf8'); } catch { /* missing */ }
    if (old !== text) { ok = false; console.error(`data/${name} differs`); }
  }
  let labOld = null;
  try { labOld = readFileSync(outPath, 'utf8'); } catch { /* missing */ }
  if (labOld !== frozenText) { ok = false; console.error('lab l2prime-v1.json differs'); }
  console.log(`L2' check: ${ok ? 'matches' : 'MISMATCH'}; kappa ${agreement.cellKappa}, plants A ${accA.correct}/${accA.n} B ${accB.correct}/${accB.n}`);
  process.exit(ok ? 0 : 5);
}
write(outPath, frozenText);
write(join(DATA, 'l2prime-agreement.json'), json(agreement));
write(join(DATA, 'l2prime-freeze.json'), json(freeze));
console.log(`L2' frozen: ${labels.length} cells ${JSON.stringify(sources)}; kappa ${agreement.cellKappa} (${agreement.cellAgreement}); eraser kappa ${agreement.eraserKappa}; plants A ${accA.correct}/${accA.n} B ${accB.correct}/${accB.n}`);
