#!/usr/bin/env node
/**
 * Writes data/repro-set-dev.json: the reproduction set (see repro-set.mjs) as
 * neutral rows {id, index, begin, end, match, stmtId, source}. Reads only
 * tracked files; needs neither LAB nor a compiler.
 *
 *   node baseline/run-repro-set.mjs           # write
 *   node baseline/run-repro-set.mjs --check   # recompute, exit 1 if the file differs
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { reproductionSet } from './repro-set.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const LANE = join(HERE, '..');
const GW = join(LANE, '..');
const REPO = join(GW, '..', '..', '..');
const sha = (b) => createHash('sha256').update(b).digest('hex');

const inputs = {
  baseline: join(GW, 'base', 'data', 'baseline-dev.json'),
  buildRows: join(REPO, 'compiler', 'eval', 'ai-generated', 'data', 'r2-build-rows.json'),
  spanRows: join(REPO, 'compiler', 'eval', 'ai-generated', 'data', 'r2-span-rows.json'),
};
const bytes = Object.fromEntries(Object.entries(inputs).map(([k, p]) => [k, readFileSync(p)]));
const set = reproductionSet({
  t1Files: JSON.parse(bytes.baseline).T1.files,
  buildRows: JSON.parse(bytes.buildRows),
  spanRows: JSON.parse(bytes.spanRows),
});
const out = {
  schema: 'ko-repro-set-v1',
  generatedBy: 'compiler/eval/generalized-wipe/knockout/baseline/run-repro-set.mjs',
  definition: 'removable spans of the tracked spelling-table finder whose span-alone verdict is WIPE_ELIMINATED at -O2 on clang-18 and gcc-13 (single-span files: r2-build-rows; multi-span files: r2-span-rows); stmtId is the statement base/baseline mapped the span to (exact byte range) or null',
  inputs: Object.fromEntries(Object.entries(inputs).map(([k, p]) => [k, { file: p.slice(REPO.length + 1).split('\\').join('/'), sha256: sha(bytes[k]) }])),
  removableSpans: set.removableSpans,
  bySource: set.rows.reduce((a, r) => ({ ...a, [r.source]: (a[r.source] || 0) + 1 }), {}),
  rows: set.rows,
};
const text = JSON.stringify(out, null, 1) + '\n';
const target = join(LANE, 'data', 'repro-set-dev.json');
if (process.argv.includes('--check')) {
  const same = existsSync(target) && readFileSync(target, 'utf8') === text;
  process.stderr.write(same ? 'repro-set-dev.json is current\n' : 'repro-set-dev.json differs from a recomputation\n');
  process.exit(same ? 0 : 1);
}
writeFileSync(target, text);
process.stderr.write(`reproduction set: ${set.rows.length} spans (of ${set.removableSpans} removable)\n`);
