#!/usr/bin/env node
/**
 * run-census-t4.mjs -- post-hoc, written after stage 4 (REVIEW.md §11): T4 on
 * the census held-out files, scored with the census L4 labels that were frozen
 * and committed before this file existed (../corpus/data/labels-l4-census.json).
 * It scores, never measures, and retrains nothing: the dev-trained models' rank
 * rows only (lib/censust4.mjs). The pre-registered held-out T4 (D2 files) and
 * its adoption stand; this is never a verdict.
 *
 * Gate first: the held-out scoreboard rebuilt from the inputs run-scoreboard.mjs
 * reads (lib/load.mjs) must give back the stored held-out T4 rows and T4 adoption
 * (LAB/gw-scoreboard/heldout.json) exactly.
 *
 * Readings of the learned arms:
 *   final  the stored held-out rank rows (fold 'heldout', models on all 360 dev files)
 *   lso    LAB/gw-secret-rank/census-lso/rank-rows.jsonl (../secret-rank/run-census-lso.mjs):
 *          each census file ranked by the dev fold model that left its scenario out
 *
 * Writes LAB/gw-scoreboard/census-t4/heldout.json; refuses when the directory
 * exists (a lab file is never overwritten).
 *
 * Exit: 0 done; 3 a required input is missing or unreadable; 4 bad argument or
 * LAB not set; 5 the gate failed, the output directory exists, or the output
 * would carry an absolute path (nothing written); 1 anything else.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { labPath } from '../../lib/lab.mjs';
import { ArgError, absolutePathHits, HELDOUT_OUT } from './lib/inputs.mjs';
import { loadInputs, InputError } from './lib/load.mjs';
import { buildScoreboard } from './lib/scoreboard.mjs';
import { censusT4, READINGS } from './lib/censust4.mjs';
import { B_DEFAULT } from './lib/stats.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../../..');
const LABELS = 'compiler/eval/generalized-wipe/corpus/data/labels-l4-census.json';
const LSO_ROWS = 'gw-secret-rank/census-lso/rank-rows.jsonl';
const LSO_RUN = 'gw-secret-rank/census-lso/run.json';
const OUT_DIR = 'gw-scoreboard/census-t4';

function usage4(msg) { process.stderr.write(`run-census-t4: ${msg}\n`); process.exit(4); }
function refuse5(msg) { process.stderr.write(`run-census-t4: ${msg}\n`); process.exit(5); }
function missing3(msg) { process.stderr.write(`run-census-t4: ${msg}\n`); process.exit(3); }

if (process.argv.length > 2) usage4(`no arguments are taken (got ${process.argv.slice(2).join(' ')})`);

const sha = (text) => createHash('sha256').update(text).digest('hex');
const readText = (p, what) => { try { return readFileSync(p, 'utf8'); } catch (e) { return missing3(`${what} unreadable: ${e.message}`); } };
const jsonl = (text) => text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));

let outDir, storedPath, lsoPath, lsoRunPath;
try {
  outDir = labPath(OUT_DIR, { flag: 'LAB' });
  storedPath = labPath(HELDOUT_OUT, { flag: 'LAB' });
  lsoPath = labPath(LSO_ROWS, { flag: 'LAB' });
  lsoRunPath = labPath(LSO_RUN, { flag: 'LAB' });
} catch (e) { usage4(e.message); }
if (existsSync(outDir)) refuse5(`LAB/${OUT_DIR} exists; a lab file is never overwritten (nothing written)`);

let loaded;
try { loaded = loadInputs({ split: 'heldout', repo: REPO }); } catch (e) {
  if (e instanceof ArgError) usage4(e.message);
  if (e instanceof InputError) missing3(e.message);
  throw e;
}
const { inp, record } = loaded;
if (!inp.baseline || !inp.baseline.T4) missing3('the held-out baseline has no T4 section');
if (!inp.rankRows) missing3('the held-out rank rows are missing');

// ---- gate: the stored held-out T4 comes back --------------------------------------------
const sb = buildScoreboard(inp, { split: 'heldout' });
const storedText = readText(storedPath, `LAB/${HELDOUT_OUT}`);
const stored = JSON.parse(storedText);
const t4Of = (rows) => JSON.stringify((rows || []).filter((r) => r.task === 'T4'));
const adOf = (s) => JSON.stringify(((s.adoption && s.adoption.tasks) || []).find((t) => t.task === 'T4') || null);
if (t4Of(stored.rows) !== t4Of(sb.rows)) refuse5('gate: the rebuilt held-out T4 rows differ from the stored ones (nothing written)');
if (adOf(stored) !== adOf(sb)) refuse5('gate: the rebuilt held-out T4 adoption differs from the stored one (nothing written)');
const nT4Rows = (sb.rows || []).filter((r) => r.task === 'T4').length;

// ---- inputs of the census reading -------------------------------------------------------
const labelsText = readText(resolve(REPO, LABELS), LABELS);
const labels = JSON.parse(labelsText);
if (labels.schema !== 'gw-labels-l4-census-v1') refuse5(`${LABELS}: unexpected schema ${labels.schema}`);
const lsoText = readText(lsoPath, `LAB/${LSO_ROWS}`);
const lsoRows = jsonl(lsoText);
const lsoRun = JSON.parse(readText(lsoRunPath, `LAB/${LSO_RUN}`));
if (lsoRows.some((r) => !(typeof r.fold === 'string' && r.fold.startsWith('LSO:')))) refuse5('census-lso rows carry a fold that is not LSO:<scenario>');

const res = censusT4(inp, labels, lsoRows, sb, { B: B_DEFAULT });

const brief = (reading) => {
  const r = res.readings[reading];
  const pick = (m, scope, metric) => r.rows.find((x) => x.method === m && x.scope === scope && x.metric === metric) || null;
  const methods = [...new Set(r.rows.map((x) => x.method))];
  return Object.fromEntries(methods.map((m) => {
    const t = pick(m, 'all', 'top1'), w = pick(m, 'all', 'worstScenarioTop1');
    const t3 = pick(m, '3plus', 'top1'), w3 = pick(m, '3plus', 'worstScenarioTop1');
    return [m, {
      top1: t ? { value: t.value, num: t.num, den: t.den, n: t.n, answered: t.answered, ciLow: t.ciLow, ciHigh: t.ciHigh } : null,
      worst: w ? { value: w.value, num: w.num, den: w.den, note: w.note } : null,
      top1_3plus: t3 ? { value: t3.value, num: t3.num, den: t3.den, n: t3.n } : null,
      worst_3plus: w3 ? { value: w3.value, num: w3.num, den: w3.den } : null,
    }];
  }));
};

const out = {
  schema: 'gw-census-t4-v1',
  generatedBy: 'compiler/eval/generalized-wipe/scoreboard/run-census-t4.mjs',
  postHoc: 'written after stage 4 (REVIEW.md §11), with the census L4 labels frozen and committed before this scorer existed; diagnostics, never verdicts; the pre-registered held-out T4 (D2 files) and its adoption stand',
  gate: `held: the rebuilt held-out scoreboard gave back the stored ${nT4Rows} T4 rows and the T4 adoption exactly`,
  readings: Object.fromEntries(Object.entries(READINGS).map(([k, v]) => [k, v.what])),
  inputs: [
    ...record.slice().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    { name: 'storedHeldoutScoreboard', where: 'lab', path: `LAB/${HELDOUT_OUT}`, sha256: sha(storedText) },
    { name: 'labelsL4Census', where: 'repo', path: LABELS, sha256: sha(labelsText) },
    { name: 'censusLsoRankRows', where: 'lab', path: `LAB/${LSO_ROWS}`, sha256: sha(lsoText), rows: lsoRows.length, identity: lsoRun.identity ?? null },
  ],
  counts: res.counts,
  unresolved: res.unresolved,
  l1aConsistency: res.l1aConsistency,
  summary: { final: brief('final'), lso: res.readings.lso ? brief('lso') : null },
  adoption: Object.fromEntries(Object.entries(res.readings).map(([k, v]) => [k, v.adoption])),
  refutes: Object.fromEntries(Object.entries(res.readings).map(([k, v]) => [k, v.refutes])),
  worst: Object.fromEntries(Object.entries(res.readings).map(([k, v]) => [k, v.worst])),
  rows: Object.fromEntries(Object.entries(res.readings).map(([k, v]) => [k, v.rows])),
};

const text = `${JSON.stringify(out, null, 1)}\n`;
const labEnv = typeof process.env.LAB === 'string' ? process.env.LAB.trim() : '';
const hits = absolutePathHits(text, [REPO, labEnv]);
if (hits.length) refuse5(`the output would carry an absolute path (${hits.join(', ')}); nothing written`);

mkdirSync(outDir, { recursive: true });
const target = join(outDir, 'heldout.json');
const tmp = `${target}.tmp-${process.pid}`;
writeFileSync(tmp, text);
renameSync(tmp, target);

const fmt = (m, s) => {
  const x = s[m];
  if (!x || !x.top1) return `${m}: -`;
  return `${m}: top1 ${x.top1.num}/${x.top1.den} (n ${x.top1.n}) worst ${x.worst && x.worst.value !== null ? `${x.worst.num}/${x.worst.den}` : '-'}`;
};
const ad = (a) => `adopted ${a.adopted || 'none'}; ${a.candidates.map((c) => `${c.method}=${c.status}`).join(' ')}`;
process.stdout.write([
  `census-t4: gate held (${nT4Rows} T4 rows); scored ${res.counts.scored} of ${res.counts.censusFiles} census files (unresolved ${res.counts.unresolved}; truth not a candidate ${res.counts.truthNotACandidate.length}; ambiguous ${res.counts.truthAmbiguous.length})`,
  `final: ${Object.keys(out.summary.final).map((m) => fmt(m, out.summary.final)).join(' | ')}`,
  `final adoption: ${ad(out.adoption.final)}`,
  out.summary.lso ? `lso: ${Object.keys(out.summary.lso).map((m) => fmt(m, out.summary.lso)).join(' | ')}` : 'lso: absent',
  out.adoption.lso ? `lso adoption: ${ad(out.adoption.lso)}` : '',
  `wrote LAB/${OUT_DIR}/heldout.json`,
].filter(Boolean).join('\n') + '\n');
process.exit(0);
