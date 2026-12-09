#!/usr/bin/env node
/**
 * Write the L1a / L4-audit label packet (prereg-stage1.json packet).
 *
 *   LAB=... node build-packet.mjs           # refuses (exit 2) when a packet or key exists
 *   LAB=... node build-packet.mjs --force   # rebuild on purpose (never once labelling began)
 *
 * Writes LAB/gw-corpus/label-packet/{batch-1,batch-2,batch-3}.json and
 * label-packet/src/<fileId>.c (byte copies), and the key that maps fileIds back
 * to origin, membership and planted truth: LAB/gw-corpus/label-packet-key.json.
 * The key is outside label-packet/ on purpose; labellers must not read it, nor
 * this lane's data/ (whose manifests carry sha256 and plantedTruth).
 *
 * Needs run-d2.mjs and run-census.mjs to have run (it reads their manifests and
 * checks every lab copy against the recorded sha256).
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { labPath } from '../../lib/lab.mjs';
import { r2Table } from './lib/r2-table.mjs';
import { packetR2Sets, needSecretLabel } from './lib/select.mjs';
import { mergeEntries, dealBatches, publicEntry } from './lib/packet.mjs';
import { DATA, REPO, sha256, jsonText, loadJson } from './lib/common.mjs';

let pkt, keyPath, lab;
try { lab = labPath('', { flag: 'lab' }).replace(/\/$/, ''); pkt = `${lab}/gw-corpus/label-packet`; keyPath = `${lab}/gw-corpus/label-packet-key.json`; }
catch (e) { console.error(e.message); process.exit(e.exitCode ?? 4); }
// The packet is frozen once written: labellers read it, and the L1a labels are
// keyed by its fileIds. Rewriting it in place would remove the files under them.
if ((existsSync(keyPath) || existsSync(pkt)) && !process.argv.includes('--force')) {
  console.error('a label packet already exists (frozen); refusing to rewrite it. Use check-lab.mjs to verify it, or --force to rebuild on purpose.');
  process.exit(2);
}

const table = r2Table();
const sets = packetR2Sets(table);
const need = needSecretLabel(table, sets.stratified);
const d2 = loadJson(join(DATA, 'd2-manifest.json'));
const cen = loadJson(join(DATA, 'census-heldout.json'));

const items = [];
const addR2 = (ids, membership) => {
  for (const id of ids) {
    const r = table.get(id);
    items.push({
      key: `r2:${id}`, origin: 'r2', membership: [membership], id, sha256: r.sha256, fn: r.fn,
      readFrom: join(REPO, r.path), path: r.path, scenario: r.scen, model: r.model, framing: r.framing, rep: r.rep,
      needSecretLabel: membership === 'r2-stratified' && need.has(id),
    });
  }
};
addR2(sets.stratified, 'r2-stratified');
addR2(sets.missed, 'r2-missed-shape');
addR2(sets.initOnly, 'r2-initialise-only');
addR2(sets.noWipe20, 'r2-no-wipe');
for (const f of d2.files) {
  items.push({
    key: `d2:${f.id}`, origin: 'd2', membership: ['d2'], id: f.id, sha256: f.sha256, fn: f.fn,
    readFrom: `${lab}/${f.labPath}`, path: f.labPath, scenario: f.scenario, spelling: f.spelling,
    sourceId: f.sourceId, sourceTier: f.sourceTier, plantedTruth: f.plantedTruth,
  });
}
for (const f of cen.files) {
  items.push({
    key: `census:${f.id}`, origin: 'census', membership: ['census'], id: f.id, sha256: f.sha256, fn: f.fn,
    readFrom: `${lab}/${f.labPath}`, path: f.labPath, censusOrigin: f.origin, relPath: f.relPath, block: f.block, task: f.task,
  });
}

const entries = mergeEntries(items);
for (const e of entries) {
  const got = sha256(readFileSync(e.readFrom));
  if (got !== e.sha256) { console.error(`${e.key}: sha256 of ${e.path} is ${got}, manifest says ${e.sha256}`); process.exit(1); }
}
const batches = dealBatches(entries, 3);

rmSync(pkt, { recursive: true, force: true });
mkdirSync(`${pkt}/src`, { recursive: true });
for (const e of entries) writeFileSync(`${pkt}/src/${e.fileId}.c`, readFileSync(e.readFrom));
batches.forEach((b, i) => {
  writeFileSync(`${pkt}/batch-${i + 1}.json`, jsonText({ schema: 'gw-label-batch-v1', batch: i + 1, count: b.length, entries: b.map((e) => publicEntry(e, `${pkt}/src`)) }));
});

const batchOf = new Map();
batches.forEach((b, i) => b.forEach((e) => batchOf.set(e.fileId, i + 1)));
const key = {
  schema: 'gw-label-packet-key-v1',
  createdAt: new Date().toISOString(),
  note: 'LABELLERS MUST NOT READ THIS FILE. Maps packet fileIds to origin, memberships and planted truth.',
  fileIdRule: "'f' + sha256('gw-label-packet-v1' NUL contentSha256)[0:12]",
  counts: {
    files: entries.length,
    byOrigin: entries.reduce((a, e) => ((a[e.origin] = (a[e.origin] ?? 0) + 1), a), {}),
    byMembership: entries.reduce((a, e) => { for (const m of e.membership) a[m] = (a[m] ?? 0) + 1; return a; }, {}),
    needSecretLabel: entries.filter((e) => e.needSecretLabel).length,
    batches: batches.map((b) => b.length),
    overlaps: entries.filter((e) => e.membership.length > 1).map((e) => ({ id: e.id, membership: e.membership })),
  },
  entries: Object.fromEntries(entries.sort((a, b) => (a.fileId < b.fileId ? -1 : 1)).map((e) => {
    const { readFrom, key: _k, ...rest } = e;
    return [e.fileId, { ...rest, batch: batchOf.get(e.fileId) }];
  })),
};
writeFileSync(keyPath, jsonText(key));
for (const f of readdirSync(pkt)) if (!/^batch-\d\.json$/.test(f) && f !== 'src') throw new Error(`unexpected ${f} in packet`);
console.log(`packet: ${entries.length} files, batches ${batches.map((b) => b.length).join('/')}, needSecretLabel ${key.counts.needSecretLabel}`);
console.log(JSON.stringify(key.counts.byMembership), JSON.stringify(key.counts.byOrigin));
