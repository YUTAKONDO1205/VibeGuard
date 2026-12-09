#!/usr/bin/env node
/**
 * buffer-sensor: what "a barrier on every aggregate" costs (code size and
 * compile time), on a deterministic sample of dev erasure files, clang-18 -O2.
 *
 *   node run-cost.mjs [--sample 20] [--repeats 3]
 *
 * Variants, each compiled afresh (no cache) --repeats times, two at a time:
 *   plain    stock
 *   tag      plugin loaded, census only, no barrier (the cost of loading it)
 *   sensor   a barrier on every aggregate of the target function
 *   repair   barriers only on the objects the dev run found delta-positive
 *            (files without one have no repair cell)
 * Code size = instructions in the target function's assembly body.
 * Times are wall-clock milliseconds of one compiler process; the host is shared,
 * so read them as ratios, not absolutes.
 * Output: LAB/gw-buffer-sensor/cost/cost.json. Exit: 0; 4 bad args or LAB unset; 5 input missing.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { labPath } from '../../lib/lab.mjs';
import { bodyOf, pool, FLAGS, withControl, toggleArgs } from '../base/lib/cells.mjs';
import { compile } from '../../ai-generated/lib/ablation-cell.mjs';
import { REPO } from '../base/lib/corpus.mjs';
import { selectRows, rowLocation, sampleKeys } from './lib/select.mjs';
import { sensorToggle } from './lib/toggle.mjs';
import { instructionCount, summariseCost } from './lib/cost.mjs';

const COMPILER = 'clang-18', LEVEL = '-O2', CONC = 2;
const VARIANTS = ['plain', 'tag', 'sensor', 'repair'];
const die = (code, msg) => { process.stderr.write(`run-cost: ${msg}\n`); process.exit(code); };
const sha = (b) => createHash('sha256').update(b).digest('hex');

let sample = 20, repeats = 3;
const argv = process.argv.slice(2);
for (let k = 0; k < argv.length; k++) {
  const a = argv[k], v = argv[k + 1];
  if (a === '--sample' && /^\d+$/.test(v || '')) { sample = Number(v); k++; }
  else if (a === '--repeats' && /^\d+$/.test(v || '')) { repeats = Number(v); k++; }
  else die(4, `unknown or malformed argument: ${a}`);
}
if (sample < 1 || repeats < 1) die(4, '--sample and --repeats must be >= 1');

let LAB, OUT;
try { LAB = labPath('', { flag: 'lab' }).replace(/\/+$/, ''); OUT = labPath('gw-buffer-sensor/cost', { flag: 'lab' }); }
catch (e) { die(e.exitCode || 4, e.message); }
const T = JSON.parse(readFileSync(join(LAB, 'gw-buffer-sensor', 'toggle.json'), 'utf8'));
if (!existsSync(T.pluginPath) || sha(readFileSync(T.pluginPath)) !== T.pluginSha256) die(5, 'the plugin does not match toggle.json');
const rowsPath = join(LAB, 'gw-buffer-sensor', 'dev', 'erasure', 'rows.jsonl');
if (!existsSync(rowsPath)) die(5, 'run run-sensor.mjs --set erasure first');

const manifest = JSON.parse(readFileSync(join(REPO, 'compiler', 'eval', 'generalized-wipe', 'corpus', 'data', 'corpus-manifest.json'), 'utf8'));
const all = selectRows(manifest, { split: 'dev', set: 'erasure' });
const pick = new Set(sampleKeys(all.map((r) => r.id), sample));
const rows = all.filter((r) => pick.has(r.id));
const objsById = new Map();
for (const l of readFileSync(rowsPath, 'utf8').split('\n').filter(Boolean)) {
  const r = JSON.parse(l);
  if (r.level === LEVEL && r.delta > 0) objsById.set(r.id, [...(objsById.get(r.id) || []), r.object]);
}

const toggleOf = (row, v) => {
  if (v === 'plain') return '';
  if (v === 'tag') return sensorToggle(T.pluginPath, row.fn, { mode: 'tag' });
  if (v === 'sensor') return sensorToggle(T.pluginPath, row.fn);
  const objs = objsById.get(row.id);
  return objs ? sensorToggle(T.pluginPath, row.fn, { objs: [...objs].sort((a, b) => a - b) }) : null;
};

mkdirSync(OUT, { recursive: true });
const scratch = mkdtempSync(join(OUT, 'tmp-'));
const jobs = [];
for (let rep = 0; rep < repeats; rep++) {
  for (const row of rows) for (const v of VARIANTS) { const tg = toggleOf(row, v); if (tg !== null) jobs.push({ row, v, tg, rep }); }
}
const t0 = Date.now();
let results;
try {
  results = await pool(jobs, async (j) => {
    const loc = rowLocation(j.row);
    const src = withControl(readFileSync(join(loc.where === 'lab' ? LAB : REPO, loc.rel)));
    const dir = mkdtempSync(join(scratch, 'c-'));
    try {
      const s = join(dir, 'src.c'), out = join(dir, 'src.s');
      writeFileSync(s, src);
      const h = process.hrtime.bigint();
      const text = await compile(COMPILER, [LEVEL, ...toggleArgs(j.tg)], s, out);
      const ms = Number(process.hrtime.bigint() - h) / 1e6;
      return { ...j, ms, insns: text === null ? null : instructionCount(bodyOf(text, j.row.fn)) };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, CONC);
} finally { rmSync(scratch, { recursive: true, force: true }); }

const perFile = rows.map((row) => {
  const cells = {};
  for (const v of VARIANTS) {
    const rs = results.filter((r) => r.row.id === row.id && r.v === v);
    if (!rs.length) continue;
    cells[v] = { ms: rs.map((r) => Math.round(r.ms * 10) / 10), insns: rs[0].insns };
  }
  return { id: row.id, objs: objsById.get(row.id) || [], cells };
});
const summary = { compiler: COMPILER, level: LEVEL, files: rows.length, repeats, conc: CONC, flags: FLAGS.join(' '), ...summariseCost(perFile, VARIANTS) };
writeFileSync(join(OUT, 'cost.json'), `${JSON.stringify({ schema: 'gw-buffer-sensor-cost-v1', builtAt: new Date().toISOString(), wallSeconds: Math.round((Date.now() - t0) / 100) / 10, summary, rows: perFile }, null, 1)}\n`);
process.stdout.write(`${JSON.stringify(summary, null, 1)}\n`);
