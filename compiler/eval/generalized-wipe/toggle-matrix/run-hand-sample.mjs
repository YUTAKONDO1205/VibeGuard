#!/usr/bin/env node
/**
 * Prints the phase-B hand-reading sample (lib/hand.mjs) with source excerpts, for
 * a reader. Reads LAB/gw-toggle-matrix/b-dev/attributions.jsonl, the dev rows of
 * corpus/data/corpus-manifest.json and the base stmt-v1 records; writes
 * LAB/gw-toggle-matrix/b-dev/hand-sample.txt and prints the chosen ids. Dev only:
 * the held-out attributions are never read by this script.
 *   --context <n>   lines of context around the statement (default 8)
 * Exit: 0 written; 4 LAB unset or bad argument; 5 an input missing.
 */
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO } from '../base/lib/corpus.mjs';
import { labPath } from '../../lib/lab.mjs';
import { handSample } from './lib/hand.mjs';
import { selectManifestRows, resolveRowPath } from './lib/rows.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MANIFEST = resolve(HERE, '../corpus/data/corpus-manifest.json');

function main(argv) {
  let context = 8;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--context' && /^\d+$/.test(argv[i + 1] || '')) { context = Number(argv[++i]); continue; }
    console.error(`unknown argument ${argv[i]}`); return 4;
  }
  let dir;
  try { dir = labPath('gw-toggle-matrix/b-dev', { flag: 'out' }); } catch (e) { console.error(e.message); return 4; }
  const attrPath = join(dir, 'attributions.jsonl');
  if (!existsSync(attrPath)) { console.error('no phase-B dev attributions: run --phase b first'); return 5; }
  const attrs = readFileSync(attrPath, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  const rows = new Map(selectManifestRows(JSON.parse(readFileSync(MANIFEST, 'utf8')), 'dev').map((r) => [r.id, r]));
  const lab = labPath('', { flag: 'out' }).replace(/\/$/, '');
  const sample = handSample(attrs);
  const out = [];
  for (const [i, s] of sample.entries()) {
    const row = rows.get(s.id);
    const src = readFileSync(resolveRowPath(row, { repo: REPO, lab }), 'utf8').split('\n');
    const recPath = labPath(`gw-base/stmts/${s.id}.json`, { flag: 'out' });
    const rec = JSON.parse(readFileSync(recPath, 'utf8'));
    const st = rec.stmts.find((x) => x.id === s.stmtId);
    const sets = Object.entries(s.byCompiler).map(([c, r]) => `${c}: {${r.join(', ') || 'none'}}`).join('; ');
    out.push(`=== ${i + 1}. [${s.stratum}] ${s.id} stmt ${s.stmtId} lines ${st.beginLine}-${st.endLine} kind ${s.kind4} fam ${s.fam} label ${s.wipe} fn ${row.fn}`);
    out.push(`    restoring: ${sets}`);
    const a = Math.max(1, st.beginLine - context), b = Math.min(src.length, st.endLine + context);
    for (let n = a; n <= b; n++) out.push(`${n >= st.beginLine && n <= st.endLine ? '>>' : '  '} ${String(n).padStart(4)}  ${src[n - 1]}`);
    out.push('');
    console.log(`${i + 1}\t${s.stratum}\t${s.id}\t${s.stmtId}\t${sets}`);
  }
  writeFileSync(join(dir, 'hand-sample.txt'), out.join('\n') + '\n');
  console.log(`hand sample: ${sample.length} statements (A ${sample.filter((s) => s.stratum === 'A').length}, B ${sample.filter((s) => s.stratum === 'B').length}) -> LAB/gw-toggle-matrix/b-dev/hand-sample.txt`);
  return 0;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) process.exitCode = main(process.argv.slice(2));
