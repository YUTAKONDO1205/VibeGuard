#!/usr/bin/env node
/**
 * Post-hoc (written after stage 4; scoreboard/REVIEW.md §11): rank rows for
 * the census held-out files from the stored dev leave-scenario-out fold models.
 * Nothing is trained and nothing is scored here. A census file of scenario s is
 * ranked by each learned arm's model of fold LSO:s, the one trained without s
 * (lib/census-lso.mjs). A file whose census task is not one of the 10 scenarios
 * has no such fold and gets no row; run.json lists it.
 *
 *   LAB=... node run-census-lso.mjs    # writes LAB/gw-secret-rank/census-lso/{rank-rows.jsonl, run.json}
 *
 * Inputs: the census rows of ../corpus/data/corpus-manifest.json, the flow
 * summaries the held-out run cached (LAB/gw-secret-rank/heldout/flow/), the
 * stored models (LAB/gw-secret-rank/models/ and heldout/models/) and the
 * stored held-out rank rows.
 *
 * Gate, before any fold model is read: the stored final models, applied through
 * this file's code to the same summaries, must rebuild every stored held-out
 * rank row of the census files, in order. Otherwise exit 5 and nothing is
 * written. The output directory must not exist yet: a lab file is never
 * overwritten.
 *
 * Exit: 0 written; 4 bad argument or LAB not set; 5 an input is missing or
 * unreadable, a cached summary does not match its file, the gate failed, or
 * the output directory already exists.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { labPath } from '../../lib/lab.mjs';
import { compilerVersion } from '../base/lib/cells.mjs';
import { FLOW_SCHEMA } from './lib/ast-flow.mjs';
import { resolveRowPath } from './lib/manifest.mjs';
import { censusRows, foldFor, foldModelFile, identityDiffs } from './lib/census-lso.mjs';
import { itemOf, scorer, rankRows, LEARNED } from './run-secret-rank.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const GW = resolve(HERE, '..');
const REPO = resolve(GW, '../../..');
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
const say = (m) => process.stdout.write(`run-census-lso: ${m}\n`);
const refuse = (m) => { process.stderr.write(`run-census-lso: ${m}\n`); process.exit(5); };

if (process.argv.length > 2) { process.stderr.write(`run-census-lso: unknown argument ${process.argv[2]}\n`); process.exit(4); }
let ROOT;
try { ROOT = labPath('gw-secret-rank', { flag: 'lab' }); } catch (e) { process.stderr.write(`${e.message}\n`); process.exit(4); }
const OUT_DIR = join(ROOT, 'census-lso');
if (existsSync(OUT_DIR)) refuse('LAB/gw-secret-rank/census-lso exists; a lab file is never overwritten (move it aside first)');

const readJson = (p, what) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch (e) { return refuse(`cannot read ${what}: ${e.message}`); } };
const manifest = readJson(join(GW, 'corpus/data/corpus-manifest.json'), 'the corpus manifest');
const rows = censusRows(manifest);
let clang;
try { clang = await compilerVersion('clang-18'); } catch (e) { refuse(`clang-18 could not be run: ${e.message}`); }

// items from the summaries the held-out run cached, checked against the files
const items = [];
for (const row of rows) {
  const path = resolveRowPath(row, { lab: process.env.LAB, repo: REPO });
  let src;
  try { src = readFileSync(path); } catch (e) { refuse(`${row.id}: ${e.message}`); }
  if (sha256(src) !== row.sha256) refuse(`${row.id}: the file's sha256 differs from the manifest`);
  const c = readJson(join(ROOT, 'heldout', 'flow', `${row.id}.json`), `the cached flow summary of ${row.id}`);
  if (c.schema !== FLOW_SCHEMA || c.sha256 !== row.sha256 || c.clang !== clang || c.fn !== row.fn) refuse(`${row.id}: the cached flow summary does not match the file, fn or clang-18`);
  items.push({ row, it: itemOf({ id: row.id, path, fn: row.fn }, c.summary, src) });
}

// gate: the final models rebuild the stored held-out rows of these files
const finals = Object.fromEntries(LEARNED.map((arm) => [arm, readJson(join(ROOT, 'heldout', 'models', `${arm}__final.json`), `the final ${arm} model`)]));
const rebuilt = [];
for (const { it } of items) {
  for (const arm of LEARNED) rebuilt.push(...rankRows(it, arm, scorer(finals[arm]), 'heldout'));
  rebuilt.push(...rankRows(it, 'A2r', (c) => c.a2r, 'heldout'));
}
let stored;
try { stored = readFileSync(join(ROOT, 'heldout', 'rank-rows.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch (e) { refuse(`cannot read the stored held-out rank rows: ${e.message}`); }
const diffs = identityDiffs(stored, rebuilt, rows.map((r) => r.id));
if (diffs.length) refuse(`identity check failed: ${diffs.slice(0, 3).join('; ')}`);
say(`identity held: ${rebuilt.length} stored held-out rank rows of ${rows.length} census files rebuilt exactly`);

// the fold models
const foldScenarios = [...new Set(rows.map((r) => r.scenario))].filter((s) => LEARNED.every((arm) => existsSync(join(ROOT, 'models', foldModelFile(arm, s))))).sort();
const models = {}, modelSha = {};
for (const arm of LEARNED) {
  models[arm] = {}; modelSha[arm] = {};
  for (const s of foldScenarios) {
    const p = join(ROOT, 'models', foldModelFile(arm, s));
    const buf = readFileSync(p);
    const m = JSON.parse(buf.toString('utf8'));
    if (m.arm !== arm || m.scheme !== 'LSO' || m.fold !== s) refuse(`${foldModelFile(arm, s)} is not the ${arm} model of fold LSO:${s}`);
    models[arm][s] = m; modelSha[arm][s] = sha256(buf);
  }
}
const out = [];
const noFold = [];
let files = 0;
for (const { row, it } of items) {
  const fold = foldFor(row.scenario, foldScenarios);
  if (!fold) { noFold.push({ id: row.id, scenario: row.scenario }); continue; }
  files++;
  for (const arm of LEARNED) out.push(...rankRows(it, arm, scorer(models[arm][row.scenario]), fold));
}

mkdirSync(OUT_DIR, { recursive: true });
const write = (name, text) => { const p = join(OUT_DIR, name); writeFileSync(`${p}.tmp-${process.pid}`, text); renameSync(`${p}.tmp-${process.pid}`, p); };
write('rank-rows.jsonl', jsonl(out));
write('run.json', `${JSON.stringify({
  schema: 'sr-census-lso-v1',
  postHoc: 'written after stage 4 (scoreboard/REVIEW.md §11): census files ranked by the stored dev leave-scenario-out fold models; nothing retrained, nothing scored',
  identity: `held: the stored final models rebuilt all ${rebuilt.length} stored held-out rank rows of the ${rows.length} census files`,
  arms: LEARNED, foldScenarios, censusFiles: rows.length, filesRanked: files, rankRows: out.length, noFold,
  modelSha256: modelSha,
}, null, 1)}\n`);
say(`${files} census files ranked by their scenario's fold model (${out.length} rows); ${noFold.length} with no fold: ${noFold.map((x) => x.scenario).join(',') || '-'}`);
process.exit(0);
