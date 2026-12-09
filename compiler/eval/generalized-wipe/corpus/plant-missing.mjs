#!/usr/bin/env node
/**
 * L3 tool: delete the eraser statements of the frozen L1a labels and write the
 * sources and the truth. Default: 60 r2 files, 6 per scenario (dev;
 * prereg-stage1.json l3). --origin census: 60 census held-out files, one per
 * task in turn (prereg-stage1.json l3heldout).
 *
 *   LAB=... node plant-missing.mjs --labels <labels-v1.json> [--origin r2|census] [--key <key.json>] [--out <dir>] [--per 6] [--total 60] [--check]
 *
 * labels-v1: [{fileId, erasers: [{beginLine, endLine, object}]}] or {labels: [...]}
 * --key defaults to LAB/gw-corpus/label-packet-key.json, --out to LAB/gw-corpus/l3
 * (l3-heldout with --origin census). A key path under gw-corpus/ is read from LAB.
 * --check compiles every plant (clang-18, gcc-13, -O0/-O2, FLAGS, concurrency 2)
 * and replaces a file that fails with the next one of its scenario.
 *
 * The deletion works on whole lines: an eraser label is assumed to cover its
 * statement's lines and nothing else on them. --check catches the case where
 * it did not and the file stops compiling; a deletion that still compiles but
 * took a neighbour statement with it is not caught (the truth records the
 * deleted text so it can be read).
 */
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { labPath } from '../../lib/lab.mjs';
import { readLabels, selectPlants, selectPlantsRoundRobin, deleteErasers } from './lib/plant.mjs';
import { REPO, sha256, jsonText } from './lib/common.mjs';

const argv = process.argv.slice(2);
const flag = (k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
if (!flag('labels')) { console.error('--labels <labels-v1.json> is required'); process.exit(4); }
const origin = flag('origin') ?? 'r2';
if (!['r2', 'census'].includes(origin)) { console.error(`--origin must be r2 or census, not ${origin}`); process.exit(4); }
const held = origin === 'census';
let keyPath, outDir;
try {
  keyPath = flag('key') ?? labPath('gw-corpus/label-packet-key.json', { flag: 'key' });
  outDir = flag('out') ?? labPath(held ? 'gw-corpus/l3-heldout' : 'gw-corpus/l3', { flag: 'out' });
} catch (e) { console.error(e.message); process.exit(e.exitCode ?? 4); }
const per = Number(flag('per') ?? 6);
const total = Number(flag('total') ?? 60);
const check = argv.includes('--check');

const labels = readLabels(JSON.parse(readFileSync(flag('labels'), 'utf8')));
const key = JSON.parse(readFileSync(keyPath, 'utf8'));
const entries = key.entries;

mkdirSync(outDir, { recursive: true });
for (const f of readdirSync(outDir)) if (f.endsWith('.c')) rmSync(join(outDir, f));

const failed = new Set();
const built = new Map();
const build = (p) => {
  if (built.has(p.fileId)) return built.get(p.fileId);
  const e = entries[p.fileId];
  const src = readFileSync(e.path.startsWith('gw-corpus/') ? labPath(e.path, { flag: 'key' }) : join(REPO, e.path), 'utf8');
  if (sha256(src) !== e.sha256) throw new Error(`${p.fileId}: source bytes changed since the packet was built`);
  const d = deleteErasers(src, p.erasers);
  const id = `${held ? 'l3h' : 'l3'}_${e.id}`;
  const rec = { id, fileId: p.fileId, sourceId: e.id, sourcePath: e.path, sourceSha256: e.sha256, scenario: e.scenario ?? e.task, origin: e.origin, fn: e.fn, labPath: `gw-corpus/${held ? 'l3-heldout' : 'l3'}/${id}.c`, sha256: sha256(d.text), deleted: d.deleted, text: d.text };
  built.set(p.fileId, rec);
  return rec;
};

let sel;
for (let round = 0; round < 50; round++) {
  sel = held
    ? selectPlantsRoundRobin(labels, entries, total, { origin, skip: (f) => failed.has(f) })
    : selectPlants(labels, entries, per, (f) => failed.has(f));
  const recs = sel.plants.map(build);
  for (const r of recs) writeFileSync(join(outDir, `${r.id}.c`), r.text);
  if (!check) break;
  const { compileCheck, CONCURRENCY, pool } = await import('./lib/cc.mjs');
  const todo = recs.filter((r) => r.compile === undefined);
  const res = await pool(todo, (r) => compileCheck(join(outDir, `${r.id}.c`), `${outDir}/../tmp/l3-cc`, r.id), CONCURRENCY);
  let bad = 0;
  todo.forEach((r, i) => { r.compile = res[i].cells; if (!res[i].ok) { failed.add(r.fileId); rmSync(join(outDir, `${r.id}.c`), { force: true }); bad++; } });
  if (!bad) break;
}
rmSync(`${outDir}/../tmp/l3-cc`, { recursive: true, force: true });
const plants = sel.plants.map((p) => { const { text, ...r } = built.get(p.fileId); return r; });
writeFileSync(join(outDir, 'truth.json'), jsonText({
  schema: 'gw-l3-truth-v1', builtAt: new Date().toISOString(), rule: held ? 'prereg-stage1.json l3heldout' : 'prereg-stage1.json l3', origin, ...(held ? { total } : { per }), compileChecked: check,
  counts: { plants: plants.length, shortfall: sel.shortfall, failedCompile: failed.size },
  plants, failedCompile: [...failed],
}));
console.log(`L3: ${plants.length} plants${Object.keys(sel.shortfall).length ? `, shortfall ${JSON.stringify(sel.shortfall)}` : ''}${check ? `, ${failed.size} failed to compile` : ' (not compile-checked)'}`);
