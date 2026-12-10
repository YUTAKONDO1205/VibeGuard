#!/usr/bin/env node
/**
 * Build the L2' reader packet (prereg-stage1.json l2prime): 40 sampled
 * held-out cells and 12 plant cells, compiled with the lanes' own cell
 * compiler, dealt into 4 batches. Lab only.
 *
 *   LAB=... node build-l2prime.mjs [--check] [--conc 2]
 *
 * Reads LAB gw-labels/labels-v1.json, LAB gw-corpus/label-packet-key.json and
 * LAB gw-corpus/l3-heldout/truth.json. Writes LAB gw-corpus/l2p-packet/
 * (batch-<n>/<cellId>/{src.c, art.s, cell.json}) and LAB gw-corpus/l2p-key.json.
 * --check rebuilds everything in memory and compares it with the written key
 * (exit 5 on any difference); it writes nothing.
 * Refuses (exit 2) when the l2prime rule's hash moved.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { labPath } from '../../lib/lab.mjs';
import { compileCell, readAsm, pool } from '../base/lib/cells.mjs';
import { ruleHash } from './lib/census.mjs';
import { compileCheck } from './lib/cc.mjs';
import { REPO, STAGE1, sha256, jsonText, loadJson, byStr } from './lib/common.mjs';
import {
  KEY_SCHEMA, NO_BUILTIN_TOGGLE, NO_BUILTIN_SLOTS, BZERO_SLOTS, DELETED_SLOTS,
  activeErasers, population, sampleCells, eligibility, toExplicitBzero, cellId, dealBatches, shownErasers,
} from './lib/l2prime.mjs';

const argv = process.argv.slice(2);
const check = argv.includes('--check');
const ci = argv.indexOf('--conc');
const conc = ci >= 0 ? Number(argv[ci + 1]) : 2;
if (!(Number.isInteger(conc) && conc >= 1 && conc <= 4)) { console.error('--conc must be 1..4'); process.exit(4); }

const rule = loadJson(STAGE1).l2prime;
if (!rule || ruleHash(rule) !== rule.ruleSha256) { console.error('prereg-stage1.json l2prime changed after its hash was fixed (or is missing); refusing'); process.exit(2); }

let P;
try {
  P = {
    labels: labPath('gw-labels/labels-v1.json', { flag: 'labels' }),
    key: labPath('gw-corpus/label-packet-key.json', { flag: 'key' }),
    l3h: labPath('gw-corpus/l3-heldout/truth.json', { flag: 'l3h' }),
    packet: labPath('gw-corpus/l2p-packet', { flag: 'packet' }),
    out: labPath('gw-corpus/l2p-key.json', { flag: 'out' }),
    tmp: labPath('gw-corpus/tmp/l2p-cc', { flag: 'tmp' }),
  };
} catch (e) { console.error(e.message); process.exit(e.exitCode ?? 4); }

const labels = loadJson(P.labels).labels;
const entries = loadJson(P.key).entries;
const l3h = loadJson(P.l3h).plants;
const labelOf = new Map(labels.map((l) => [l.fileId, l]));

const resolveSrc = (p) => (p.startsWith('gw-corpus/') ? labPath(p, { flag: 'src' }) : join(REPO, p));
const srcCache = new Map();
function source(fileId) {
  if (!srcCache.has(fileId)) {
    const e = entries[fileId];
    const b = readFileSync(resolveSrc(e.path));
    if (sha256(b) !== e.sha256) throw new Error(`${fileId}: source bytes changed since the packet key was built`);
    srcCache.set(fileId, b);
  }
  return srcCache.get(fileId);
}

// ---- selection ------------------------------------------------------------
const pop = population(labels, entries);
const used = new Set();
const sampled = sampleCells(pop, used);
const cells = sampled.map((c) => {
  const src = source(c.file.fileId);
  return { ...c, compiled: src, shown: src, erasers: shownErasers(c.file.erasers, src), truth: null };
});

const rest = pop.filter((f) => !used.has(f.fileId)).sort((a, b) => byStr(a.sha256, b.sha256) || byStr(a.fileId, b.fileId));
let ri = 0;
const nextEligible = (pred) => {
  while (ri < rest.length) {
    const f = rest[ri++];
    if (used.has(f.fileId)) continue;
    const el = eligibility(f, source(f.fileId));
    if (el && pred(el)) return { f, el };
  }
  return null;
};

for (const [compiler, level] of NO_BUILTIN_SLOTS) {
  const got = nextEligible(() => true);
  if (!got) throw new Error('keptNoBuiltin: ran out of eligible files');
  used.add(got.f.fileId);
  const src = source(got.f.fileId);
  cells.push({ kind: 'keptNoBuiltin', file: got.f, compiler, level, toggle: NO_BUILTIN_TOGGLE[compiler], compiled: src, shown: src, erasers: shownErasers(got.f.erasers, src), truth: 'kept' });
}

mkdirSync(P.tmp, { recursive: true });
const bzeroSkipped = [];
for (const [compiler, level] of BZERO_SLOTS) {
  for (;;) {
    const got = nextEligible((el) => el.zero);
    if (!got) throw new Error('keptExplicitBzero: ran out of eligible files');
    used.add(got.f.fileId);
    const rep = toExplicitBzero(source(got.f.fileId), got.el.range, got.el.args);
    const tmpPath = join(P.tmp, `${got.f.fileId}.c`);
    writeFileSync(tmpPath, rep.bytes);
    const cc = await compileCheck(tmpPath, P.tmp, got.f.fileId);
    rmSync(tmpPath, { force: true });
    if (!cc.ok) { bzeroSkipped.push({ fileId: got.f.fileId, cells: cc.cells }); continue; }
    const er = got.f.erasers[0];
    cells.push({
      kind: 'keptExplicitBzero', file: got.f, compiler, level, toggle: '', compiled: rep.bytes, shown: rep.bytes,
      erasers: [{ n: 1, beginLine: rep.beginLine, endLine: rep.endLine, object: er.object, text: rep.text }], truth: 'kept',
    });
    break;
  }
}
rmSync(P.tmp, { recursive: true, force: true });

const delCands = l3h.filter((p) => !used.has(p.fileId)).sort((a, b) => byStr(a.sourceSha256, b.sourceSha256) || byStr(a.fileId, b.fileId));
if (delCands.length < DELETED_SLOTS.length) throw new Error('lostDeleted: not enough l3-heldout plants');
DELETED_SLOTS.forEach(([compiler, level], i) => {
  const p = delCands[i];
  used.add(p.fileId);
  const plantBytes = readFileSync(labPath(p.labPath, { flag: 'plant' }));
  if (sha256(plantBytes) !== p.sha256) throw new Error(`${p.id}: plant bytes changed`);
  const label = labelOf.get(p.fileId);
  const act = activeErasers(label);
  const src = source(p.fileId);
  const e = entries[p.fileId];
  cells.push({
    kind: 'lostDeleted', file: { fileId: p.fileId, origin: e.origin, id: e.id, sha256: e.sha256, fn: p.fn, group: e.task, erasers: act, plantId: p.id },
    compiler, level, toggle: '', compiled: plantBytes, shown: src, erasers: shownErasers(act, src), truth: 'lost',
  });
});

// ---- compile and assemble ------------------------------------------------
for (const c of cells) c.cellId = cellId({ kind: c.kind, fileId: c.file.fileId, compiler: c.compiler, level: c.level, toggle: c.toggle });
const dealt = dealBatches(cells);
const compiled = await pool(dealt, async (c) => {
  const cell = await compileCell(c.compiled, { compiler: c.compiler, level: c.level, toggle: c.toggle, fn: c.file.fn, control: true });
  const asm = readAsm(cell);
  if (asm === null) throw new Error(`${c.cellId} (${c.kind} ${c.file.fileId} ${c.compiler} ${c.level}) did not compile: exit ${cell.exit}`);
  return { asm, controlHeld: cell.controlHeld, version: cell.version };
}, conc);

const keyCells = {};
dealt.forEach((c, i) => {
  keyCells[c.cellId] = {
    kind: c.kind, batch: c.batch, fileId: c.file.fileId, id: c.file.id, origin: c.file.origin, group: c.file.group,
    ...(c.file.plantId ? { plantId: c.file.plantId } : {}),
    fn: c.file.fn, compiler: c.compiler, level: c.level, toggle: c.toggle, compilerVersion: compiled[i].version,
    shownSha256: sha256(c.shown), compiledSha256: sha256(c.compiled), artSha256: sha256(compiled[i].asm),
    controlHeld: compiled[i].controlHeld, erasers: c.erasers.map(({ text, ...r }) => r), truth: c.truth,
  };
});
const counts = {};
for (const c of dealt) counts[c.kind] = (counts[c.kind] ?? 0) + 1;
const key = {
  schema: KEY_SCHEMA, rule: 'prereg-stage1.json l2prime', ruleSha256: rule.ruleSha256,
  note: 'Lab only. cellId -> what the reader is NOT shown. truth is set for plant cells only.',
  counts, bzeroSkipped, cells: keyCells,
};

if (check) {
  if (!existsSync(P.out)) { console.error('no l2p-key.json to check against'); process.exit(5); }
  const old = loadJson(P.out);
  const strip = (k) => JSON.stringify({ ...k, builtAt: undefined });
  const same = strip(old) === strip(key);
  let filesSame = true;
  for (const c of dealt) {
    const d = join(P.packet, `batch-${c.batch}`, c.cellId);
    const art = existsSync(join(d, 'art.s')) ? sha256(readFileSync(join(d, 'art.s'))) : null;
    const src = existsSync(join(d, 'src.c')) ? sha256(readFileSync(join(d, 'src.c'))) : null;
    if (art !== keyCells[c.cellId].artSha256 || src !== keyCells[c.cellId].shownSha256) { filesSame = false; console.error(`${c.cellId}: packet files differ`); }
  }
  console.log(`l2p-key ${same ? 'matches' : 'DIFFERS'}; packet files ${filesSame ? 'match' : 'DIFFER'} (${dealt.length} cells)`);
  process.exit(same && filesSame ? 0 : 5);
}

rmSync(P.packet, { recursive: true, force: true });
dealt.forEach((c, i) => {
  const d = join(P.packet, `batch-${c.batch}`, c.cellId);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'src.c'), c.shown);
  writeFileSync(join(d, 'art.s'), compiled[i].asm);
  writeFileSync(join(d, 'cell.json'), jsonText({ cellId: c.cellId, fn: c.file.fn, erasers: c.erasers }));
});
writeFileSync(P.out, jsonText({ ...key, builtAt: new Date().toISOString() }));
console.log(`L2' packet: ${dealt.length} cells ${JSON.stringify(counts)} in 4 batches; bzero skipped ${bzeroSkipped.length}; control held ${compiled.filter((x) => x.controlHeld).length}/${compiled.length}`);
