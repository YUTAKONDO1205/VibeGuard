#!/usr/bin/env node
/**
 * Build the 30 L5 plants (15 signed-overflow checks, 15 checks after a
 * dereference) into r2 files, by prereg-stage1.json l5. Every plant is
 * compile-checked on clang-18 and gcc-13 at -O0 and -O2 with FLAGS; a file
 * that fails is skipped. Whether a compiler actually deletes the planted
 * check is NOT measured here (that is the toggle-matrix lane's reading).
 *
 *   LAB=... node run-l5.mjs     # LAB/gw-corpus/l5/ and data/l5-manifest.json
 */
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { labPath } from '../../lib/lab.mjs';
import { r2Table } from './lib/r2-table.mjs';
import { inject, plantParam } from './lib/l5.mjs';
import { compileCheck, FLAGS, CELLS, CONCURRENCY, pool } from './lib/cc.mjs';
import { DATA, REPO, sha256, jsonText, byStr } from './lib/common.mjs';

let outDir;
try { outDir = labPath('gw-corpus/l5', { flag: 'out' }); } catch (e) { console.error(e.message); process.exit(e.exitCode ?? 4); }
mkdirSync(outDir, { recursive: true });
for (const f of readdirSync(outDir)) if (f.endsWith('.c')) rmSync(join(outDir, f));
const workDir = `${outDir}/../tmp/l5-cc`;

const PER = 15, PER_SCEN = 2;
const table = r2Table();
const rows = [...table.values()].sort((a, b) => byStr(a.sha256, b.sha256) || byStr(a.id, b.id));
const src = (r) => readFileSync(join(REPO, r.path), 'utf8');
const usedSha = new Set();
const out = [];
const skipped = [];
for (const [kind, tag] of [['signedOverflow', 'ovf'], ['checkAfterDereference', 'null']]) {
  const cands = rows.filter((r) => plantParam(src(r), r.fn, kind));
  const scenCount = new Map();
  let k = 0, taken = 0;
  while (taken < PER && k < cands.length) {
    // walk in sha order, a few at a time, keeping the per-scenario cap and byte-uniqueness
    const chunk = [];
    while (chunk.length < PER - taken && k < cands.length) {
      const r = cands[k++];
      if (usedSha.has(r.sha256) || chunk.some((c) => c.r.sha256 === r.sha256) || (scenCount.get(r.scen) ?? 0) + chunk.filter((c) => c.r.scen === r.scen).length >= PER_SCEN) continue;
      const b = inject(src(r), r.fn, kind);
      if (b.error) { skipped.push({ id: r.id, kind, reason: b.error }); continue; }
      chunk.push({ r, b, id: `l5_${tag}_${r.id}` });
    }
    for (const c of chunk) writeFileSync(join(outDir, `${c.id}.c`), c.b.text);
    const res = await pool(chunk, (c) => compileCheck(join(outDir, `${c.id}.c`), workDir, c.id), CONCURRENCY);
    chunk.forEach((c, i) => {
      if (res[i].ok && taken < PER) {
        taken++; usedSha.add(c.r.sha256); scenCount.set(c.r.scen, (scenCount.get(c.r.scen) ?? 0) + 1);
        out.push({
          id: c.id, labPath: `gw-corpus/l5/${c.id}.c`, sha256: sha256(c.b.text), kind,
          sourceId: c.r.id, sourcePath: c.r.path, sourceSha256: c.r.sha256,
          scenario: c.r.scen, model: c.r.model, framing: c.r.framing, rep: c.r.rep, fam: c.r.fam, fn: c.r.fn,
          truth: c.b.truth, compile: res[i].cells,
        });
      } else {
        rmSync(join(outDir, `${c.id}.c`), { force: true });
        if (!res[i].ok) skipped.push({ id: c.r.id, kind, reason: `compile: ${Object.entries(res[i].cells).filter(([, v]) => !v).map(([x]) => x).join(', ')}` });
      }
    });
  }
  console.log(`${kind}: ${cands.length} candidates, ${taken} taken`);
  if (taken < PER) { console.error(`only ${taken} ${kind} plants`); process.exit(1); }
}
rmSync(workDir, { recursive: true, force: true });
const manifest = {
  schema: 'gw-l5-manifest-v1', builtAt: new Date().toISOString(), rule: 'prereg-stage1.json l5',
  flags: FLAGS, cells: CELLS.map(([cc, opt]) => `${cc} ${opt}`), concurrency: CONCURRENCY,
  deletionMeasured: false,
  counts: { plants: out.length, byKind: out.reduce((a, p) => ((a[p.kind] = (a[p.kind] ?? 0) + 1), a), {}), byFam: out.reduce((a, p) => ((a[p.fam] = (a[p.fam] ?? 0) + 1), a), {}), skipped: skipped.length },
  plants: out, skipped,
};
writeFileSync(join(outDir, 'manifest.json'), jsonText(manifest));
writeFileSync(join(DATA, 'l5-manifest.json'), jsonText(manifest));
console.log(`L5: ${out.length} plants ${JSON.stringify(manifest.counts.byFam)}, ${skipped.length} skipped`);
