#!/usr/bin/env node
/**
 * run-report.mjs -- the small tracked dev summary of the final-store lane.
 *
 * Reads what run-final-store.mjs wrote to the lab for the dev split at two
 * levels (summary-dev-<level>.json and the per-file outputs) and writes
 * data/dev-summary.json: the headline numbers, the T1 strata, T3, the C++ shapes,
 * the candidate counts per family, the agreement of the candidate statements
 * between the two levels, and the extra candidates by file. No lab path, no
 * per-row output.
 *
 *   node run-report.mjs [--levels -O2,-O0]
 *
 * Exit: 0 written; 4 LAB not set or a bad argument; 5 an input is missing.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { labPath } from '../../lib/lab.mjs';
import { levelAgreement } from './lib/summary.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const die = (code, msg) => { process.stderr.write(`run-report: ${msg}\n`); process.exit(code); };

let levels = ['-O2', '-O0'];
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--levels' && argv[i + 1]) { levels = argv[++i].split(','); continue; }
  die(4, `unknown argument ${argv[i]}`);
}
if (levels.length !== 2) die(4, '--levels takes two levels');

let lab;
try { lab = labPath('', { flag: 'lab' }).replace(/\/+$/, ''); } catch (e) { die(4, e.message); }
const store = join(lab, 'gw-final-store');
const tag = (l) => l.replace(/^-/, '');
const readJson = (p) => { if (!existsSync(p)) die(5, `missing ${p.slice(lab.length + 1)} in LAB`); return JSON.parse(readFileSync(p, 'utf8')); };
const sums = levels.map((l) => readJson(join(store, `summary-dev-${tag(l)}.json`)));
const outs = levels.map((l) => {
  const d = join(store, `r2-${tag(l)}`);
  if (!existsSync(d)) die(5, `missing r2-${tag(l)} in LAB`);
  return readdirSync(d).filter((n) => n.endsWith('.json')).map((n) => JSON.parse(readFileSync(join(d, n), 'utf8')));
});
const stmtsOf = (id) => { const p = join(lab, 'gw-base', 'stmts', `${id}.json`); return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null; };

const agreement = {
  unfiltered: levelAgreement(outs[0], outs[1], stmtsOf),
  valueFilter: levelAgreement(outs[0], outs[1], stmtsOf, { filtered: true }),
};
for (const v of Object.values(agreement)) v.differ = v.differ.map((d) => d.id);

const s = sums[0];
const pick = (sum) => ({
  headline: sum.headline,
  t1: Object.fromEntries(Object.entries(sum.t1).map(([k, v]) => [k, v])),
  baselineRecallL1a: sum.baselineRecallL1a,
  initialiseOnly: { ...sum.initialiseOnly, detail: undefined },
  t3: sum.t3,
  cxx: sum.cxx,
  candidateCounts: sum.candidateCounts,
  rowTallies: sum.rowTallies,
  joinMismatches: sum.joinMismatches,
  meta: { ...sum.meta, pluginSha: sum.meta.pluginSha },
});

// Rows admitted by the pitfall rule, and rows that map to no statement, over all r2 files.
const pitfall = [], unmapped = [];
for (const r of outs[0]) {
  if (!r.ok) continue;
  for (const x of r.rows) {
    if (x.rule !== 'strict') pitfall.push({ id: r.id, object: x.object, line: x.line, rule: x.rule, kind: x.kind, op: x.op });
    if (!x.stmtId) unmapped.push({ id: r.id, object: x.object, line: x.line, kind: x.kind, op: x.op, valueConst: x.valueConst });
  }
}
const extrasByFile = Object.fromEntries(['unfiltered', 'valueFilter'].map((k) => [k, s.perFileT1[k].filter((x) => x.extras > 0).map((x) => ({ id: x.id, extras: x.extras, units: x.extraUnits }))]));
const missesByFile = s.perFileT1.unfiltered.filter((x) => x.hit < x.erasers).map((x) => ({ id: x.id, hit: x.hit, erasers: x.erasers }));

const report = {
  schema: 'final-store-dev-report-v1',
  generatedBy: 'compiler/eval/generalized-wipe/final-store/run-report.mjs',
  levels,
  primary: { level: levels[0], ...pick(sums[0]) },
  secondary: { level: levels[1], headline: sums[1].headline, t1: { unfiltered: sums[1].t1.unfiltered.all, valueFilter: sums[1].t1.valueFilter.all }, meta: sums[1].meta },
  levelAgreement: agreement,
  pitfallRows: pitfall,
  unmappedRows: unmapped,
  extrasByFile,
  missesByFile,
};
writeFileSync(join(HERE, 'data', 'dev-summary.json'), `${JSON.stringify(report, null, 1)}\n`);
process.stdout.write(`wrote data/dev-summary.json (levels ${levels.join(', ')}; identical files ${agreement.unfiltered.filesIdentical}/${agreement.unfiltered.files})\n`);
