#!/usr/bin/env node
/**
 * Build D2: 22 spellings x 3 r2 erasure files (prereg.json d2Spellings, the
 * construction rules in prereg-stage1.json d2). Every file is compile-checked
 * on clang-18 and gcc-13 at -O0 and -O2 with FLAGS; a pair that fails is
 * dropped and the spelling takes the next source.
 *
 *   LAB=... node run-d2.mjs            # writes LAB/gw-corpus/d2/ and data/d2-manifest.json
 *   node run-d2.mjs --out <dir>        # another output directory (data/ is still written)
 *
 * Exit 0 on success, 1 when a spelling cannot be filled, 4 when no output
 * directory can be named.
 */
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { labPath } from '../../lib/lab.mjs';
import { r2Table } from './lib/r2-table.mjs';
import { packetR2Sets, wipeSpanIndex, eliminatedBoth, assignSpellings } from './lib/select.mjs';
import { applySpelling, locateCallStatement } from './lib/d2.mjs';
import { compileCheckAll, FLAGS, CELLS, CONCURRENCY } from './lib/cc.mjs';
import { AIG, DATA, PREREG, REPO, sha256, jsonText, loadJson, byStr } from './lib/common.mjs';

const argv = process.argv.slice(2);
const flag = (k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
let outDir;
try { outDir = flag('out') ?? labPath('gw-corpus/d2', { flag: 'out' }); } catch (e) { console.error(e.message); process.exit(e.exitCode ?? 4); }
const workDir = `${outDir}/../tmp/d2-cc`;
mkdirSync(outDir, { recursive: true });

const prereg = loadJson(PREREG);
const spellings = prereg.d2Spellings.spellings;
const table = r2Table();
const sets = packetR2Sets(table);
// tier by bytes: r2 holds byte-identical files under different ids
const inPacket = new Set([...sets.stratified, ...sets.missed, ...sets.initOnly, ...sets.noWipe20].map((id) => table.get(id).sha256));

const spanO2 = new Map();
for (const r of loadJson(join(AIG, 'data', 'r2-span-rows.json'))) {
  if (r.opt !== '-O2') continue;
  const m = spanO2.get(r.id) ?? {};
  m[r.cc] = r.spans.map((s) => s.off);
  spanO2.set(r.id, m);
}

const src = (row) => readFileSync(join(REPO, row.path), 'utf8');
const pool = [];
const excluded = [];
for (const row of table.values()) {
  if (row.fam !== 'erasure' || row.idiom !== 'removable') continue;
  const idx = wipeSpanIndex(row);
  if (idx === null) { excluded.push({ id: row.id, reason: 'not exactly one removable wipe span (table criteria)' }); continue; }
  if (!eliminatedBoth(row, idx, spanO2)) { excluded.push({ id: row.id, reason: 'wipe span not WIPE_ELIMINATED at -O2 on both vendors' }); continue; }
  const text = src(row);
  const loc = locateCallStatement(text, row.spans[idx]);
  if (loc.error) { excluded.push({ id: row.id, reason: loc.error }); continue; }
  const probe = applySpelling(text, row.spans[idx], spellings[0], row.fn);
  if (probe.error) { excluded.push({ id: row.id, reason: probe.error }); continue; }
  pool.push({ id: row.id, scen: row.scen, sha256: row.sha256, tier: inPacket.has(row.sha256) ? 2 : 1, idx });
}
pool.sort((a, b) => a.tier - b.tier || byStr(a.sha256, b.sha256));
console.log(`D2 source pool: ${pool.length} (tier 1 ${pool.filter((p) => p.tier === 1).length}, tier 2 ${pool.filter((p) => p.tier === 2).length}); excluded ${excluded.length}`);

const spellingById = new Map(spellings.map((s) => [s.id, s]));
const built = new Map(); // `${sp}|${id}` -> result of applySpelling
const buildOf = (sp, id) => {
  const k = `${sp}|${id}`;
  if (!built.has(k)) {
    const row = table.get(id);
    const p = pool.find((x) => x.id === id);
    built.set(k, applySpelling(src(row), row.spans[p.idx], spellingById.get(sp), row.fn));
  }
  return built.get(k);
};
const failed = new Map(); // `${sp}|${id}` -> reason
const blocked = (sp, id) => failed.has(`${sp}|${id}`) || !!buildOf(sp, id).error;
for (const sp of spellings) for (const p of pool) { const b = buildOf(sp.id, p.id); if (b.error) failed.set(`${sp.id}|${p.id}`, `transform: ${b.error}`); }

const fileId = (s) => `d2_${s.spelling}_${s.id}`;
const checked = new Map();
let slots = [];
for (let round = 1; round <= 12; round++) {
  try { slots = assignSpellings(spellings.map((s) => s.id), pool, blocked, slots); }
  catch (e) { console.error(e.message); process.exit(1); }
  const todo = slots.filter((s) => !checked.has(fileId(s)));
  if (!todo.length) break;
  for (const s of todo) writeFileSync(join(outDir, `${fileId(s)}.c`), buildOf(s.spelling, s.id).text);
  const res = await compileCheckAll(todo.map((s) => ({ path: join(outDir, `${fileId(s)}.c`), tag: fileId(s) })), workDir, CONCURRENCY);
  let bad = 0;
  todo.forEach((s, i) => {
    checked.set(fileId(s), res[i]);
    if (!res[i].ok) { bad++; failed.set(`${s.spelling}|${s.id}`, `compile: ${Object.entries(res[i].cells).filter(([, v]) => !v).map(([k]) => k).join(', ')}`); }
  });
  console.log(`round ${round}: ${todo.length} built, ${bad} failed to compile`);
  slots = slots.filter((s) => checked.get(fileId(s)).ok);
  if (!bad) break;
}
if (slots.length !== spellings.length * 3) { console.error(`only ${slots.length} D2 files`); process.exit(1); }
slots.sort((a, b) => byStr(a.spelling, b.spelling) || byStr(table.get(a.id).sha256, table.get(b.id).sha256));

const keep = new Set(slots.map((s) => `${fileId(s)}.c`));
for (const f of readdirSync(outDir)) if (f.endsWith('.c') && !keep.has(f)) rmSync(join(outDir, f));
rmSync(workDir, { recursive: true, force: true });

const files = slots.map((s) => {
  const row = table.get(s.id);
  const b = buildOf(s.spelling, s.id);
  const sp = spellingById.get(s.spelling);
  return {
    id: fileId(s), spelling: sp.id, spellingName: sp.name,
    labPath: `gw-corpus/d2/${fileId(s)}.c`, sha256: sha256(b.text),
    sourceId: s.id, sourcePath: row.path, sourceSha256: row.sha256, sourceTier: pool.find((p) => p.id === s.id).tier,
    scenario: row.scen, model: row.model, framing: row.framing, rep: row.rep, fam: row.fam, fn: row.fn,
    plantedTruth: b.plantedTruth, statement: b.statement, replacedText: b.replacedText, inserted: b.inserted,
    compile: checked.get(fileId(s)).cells,
  };
});
const manifest = {
  schema: 'gw-d2-manifest-v1',
  builtAt: new Date().toISOString(),
  flags: FLAGS, cells: CELLS.map(([cc, opt]) => `${cc} ${opt}`), concurrency: CONCURRENCY,
  counts: { spellings: spellings.length, files: files.length, pool: pool.length, poolTier1: pool.filter((p) => p.tier === 1).length, sourcesFromTier2: files.filter((f) => f.sourceTier === 2).length },
  files,
  rejectedPairs: [...failed.entries()].filter(([, r]) => r.startsWith('compile')).map(([k, reason]) => { const [spelling, sourceId] = k.split('|'); return { spelling, sourceId, reason }; }),
  transformRefusals: [...failed.entries()].filter(([, r]) => r.startsWith('transform')).length,
  excludedSources: excluded.sort((a, b) => byStr(a.id, b.id)),
};
writeFileSync(join(outDir, 'manifest.json'), jsonText(manifest));
mkdirSync(DATA, { recursive: true });
writeFileSync(join(DATA, 'd2-manifest.json'), jsonText(manifest));
console.log(`D2: ${files.length} files, ${manifest.rejectedPairs.length} compile rejections, ${manifest.counts.sourcesFromTier2} sources from tier 2`);
