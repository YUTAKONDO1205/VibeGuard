#!/usr/bin/env node
/**
 * run-knockout-followup.mjs -- post-hoc, written after stage 4 (REVIEW.md §12):
 * the held-out scoreboard in the §9 configuration (object regions + added
 * harness, at the pre-registered floor and with the PIN floor), again with idea
 * 3's knockout step run on the originals it never reached (noninterference
 * `--phase followup-knockout`, LAB/gw-noninterference/heldout/followup-knockout/;
 * lib/followupko.mjs). It scores, never measures. Held-out only. The
 * pre-registered result and adoption are not replaced.
 *
 * Gates, in order:
 *   1. the heap validation and the added harness's validation held (as run-object-region.mjs);
 *   2. at the pre-registered floor every stored noninterference row and the stored
 *      phenotype.json come back unchanged (identity, as run-pin-floor.mjs);
 *   3. the §9 configuration rebuilt here gives back the stored §9 scoreboards
 *      (LAB/gw-scoreboard/object-region/heldout-objectRegion+addedHarness[+pin].json)
 *      row for row and decision for decision;
 *   4. the follow-up phenotype.json is what the lane's code derives from the
 *      follow-up rows and plans;
 *   5. adding the follow-up moves no phenotype of any other file.
 *
 * Writes LAB/gw-scoreboard/knockout-followup/heldout.json and the two full
 * scoreboards beside it; refuses when that directory exists.
 *
 * Exit: 0 done; 3 a required input is missing or unreadable; 4 an argument was
 * given or LAB is not set; 5 a gate failed, an overlay refused its rows, the
 * output directory exists, or the output would carry an absolute path (nothing
 * written); 1 anything else (a bug in this file).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { labPath } from '../../lib/lab.mjs';
import { ArgError, absolutePathHits } from './lib/inputs.mjs';
import { loadInputs, InputError } from './lib/load.mjs';
import { buildScoreboard } from './lib/scoreboard.mjs';
import { identityDiffs, reclassNi, rowDiffs, adoptionDiffs, combinationDiffs } from './lib/pinfloor.mjs';
import { overlayObjectRegions, overlayAddedHarness, validationHeld } from './lib/objregion.mjs';
import { overlayFollowupKnockout, originalsReadout } from './lib/followupko.mjs';
import { phenotypeRows } from '../noninterference/lib/phenotype.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../../..');
const OUT_DIR = 'gw-scoreboard/knockout-followup';
const STORED9 = 'gw-scoreboard/object-region';
const VALIDATION = 'gw-noninterference/rows/validate-heap.jsonl';
const VALIDATION_ADDED = 'gw-noninterference/rows/validate-added.jsonl';
const FOLLOWUP = 'gw-noninterference/heldout/followup-knockout';
const NI = 'gw-noninterference/heldout/rows';

function usage4(msg) { process.stderr.write(`run-knockout-followup: ${msg}\n`); process.exit(4); }
function refuse5(msg) { process.stderr.write(`run-knockout-followup: ${msg}\n`); process.exit(5); }
function missing3(msg) { process.stderr.write(`run-knockout-followup: ${msg}\n`); process.exit(3); }

if (process.argv.length > 2) usage4(`no arguments are taken (held-out only; got ${process.argv.slice(2).join(' ')})`);

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const jsonl = (text) => text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
const lab = (rel) => { try { return labPath(rel, { flag: 'LAB' }); } catch (e) { return usage4(e.message); } };
const readBuf = (rel) => { const p = lab(rel); if (!existsSync(p)) missing3(`LAB/${rel} missing`); return readFileSync(p); };

const outDir = lab(OUT_DIR);
if (existsSync(outDir)) refuse5(`LAB/${OUT_DIR} exists; a lab file is never overwritten (nothing written)`);

// ---- gate 1 ------------------------------------------------------------------------------
const validation = {};
{
  const a = readBuf(VALIDATION), b = readBuf(VALIDATION_ADDED);
  const v = validationHeld(jsonl(a.toString('utf8')));
  const w = validationHeld(jsonl(b.toString('utf8')), { requireFixedWidth: false });
  if (!v.held) refuse5(`gate 1: the heap validation did not hold (${JSON.stringify(v)})`);
  if (!w.held) refuse5(`gate 1: the added-harness validation did not hold (${JSON.stringify(w)})`);
  validation.heap = { path: `LAB/${VALIDATION}`, sha256: sha256(a), ...v };
  validation.addedHarness = { path: `LAB/${VALIDATION_ADDED}`, sha256: sha256(b), ...w };
}

// ---- inputs of the follow-up ---------------------------------------------------------------
const inputsRec = [];
const take = (rel, name) => { const buf = readBuf(rel); inputsRec.push({ name, where: 'lab', path: `LAB/${rel}`, sha256: sha256(buf) }); return buf.toString('utf8'); };
const heapRows = jsonl(take(`${NI}/heap.jsonl`, 'niHeap'));
const addedRows = jsonl(take(`${NI}/added-harness.jsonl`, 'niAddedHarness'));
const fKo = jsonl(take(`${FOLLOWUP}/knockout.jsonl`, 'followupKnockout'));
const fPlans = jsonl(take(`${FOLLOWUP}/knockout-plan.jsonl`, 'followupPlans'));
const fPhen = JSON.parse(take(`${FOLLOWUP}/phenotype.json`, 'followupPhenotype'));

// ---- gate 4 ------------------------------------------------------------------------------
{
  const again = phenotypeRows(fKo, new Map(fPlans.map((p) => [p.id, p])));
  if (JSON.stringify(again) !== JSON.stringify(fPhen)) refuse5('gate 4: the follow-up phenotype.json is not what the lane derives from its rows and plans');
}

// ---- gate 2 and the readings -------------------------------------------------------------
const gate = (msg) => Object.assign(new Error(msg), { gate: true });
function load(niTransform) {
  try { return loadInputs({ split: 'heldout', repo: REPO, niTransform }); } catch (e) {
    if (e instanceof ArgError) usage4(e.message);
    if (e instanceof InputError) missing3(e.message);
    if (e && e.gate) refuse5(e.message);
    throw e;
  }
}
let plans = null;
const base = load((ni, niPath) => {
  const pp = join(niPath, 'knockout-plan.jsonl');
  if (!existsSync(pp)) throw new InputError('noninterference knockout-plan.jsonl missing beside the held-out rows');
  plans = new Map(jsonl(readFileSync(pp, 'utf8')).map((x) => [x.id, x]));
  const d = identityDiffs(ni, plans);
  if (d.length) throw gate(`gate 2: identity check failed: ${d.slice(0, 5).join('; ')}`);
  return ni;
});
const overlay9 = (ni) => {
  try { return overlayAddedHarness(overlayObjectRegions(ni, heapRows).ni, addedRows).ni; } catch (e) { throw gate(`the §9 overlays refused their rows: ${e.message}`); }
};
let followCounts = null;
const steps = {
  'objectRegion+addedHarness': (ni) => reclassNi(overlay9(ni), plans, 'prereg'),
  'objectRegion+addedHarness+pin': (ni) => reclassNi(overlay9(ni), plans, 'pin'),
  'objectRegion+addedHarness+followup': (ni) => {
    let o;
    try { o = overlayFollowupKnockout(overlay9(ni), plans, fKo, fPlans); } catch (e) { throw gate(`the follow-up overlay refused its rows: ${e.message}`); }
    followCounts = o.counts;
    return reclassNi(o.ni, o.plans, 'prereg');
  },
  'objectRegion+addedHarness+followup+pin': (ni) => {
    let o;
    try { o = overlayFollowupKnockout(overlay9(ni), plans, fKo, fPlans); } catch (e) { throw gate(`the follow-up overlay refused its rows: ${e.message}`); }
    return reclassNi(o.ni, o.plans, 'pin');
  },
};
const read = {};
for (const [v, f] of Object.entries(steps)) {
  let after = null;
  const loaded = load((ni) => { after = f(ni); return after; });
  read[v] = { ni: after, inp: loaded.inp, sb: buildScoreboard(loaded.inp, { split: 'heldout' }) };
}

// ---- gate 3 ------------------------------------------------------------------------------
const stored9 = {};
for (const v of ['objectRegion+addedHarness', 'objectRegion+addedHarness+pin']) {
  const rel = `${STORED9}/heldout-${v}.json`;
  const buf = readBuf(rel);
  inputsRec.push({ name: `stored ${v}`, where: 'lab', path: `LAB/${rel}`, sha256: sha256(buf) });
  const s = JSON.parse(buf.toString('utf8'));
  stored9[v] = s;
  if (rowDiffs(s, read[v].sb).length) refuse5(`gate 3: the rebuilt ${v} rows differ from the stored §9 scoreboard (nothing written)`);
  if (adoptionDiffs(s, read[v].sb).some((a) => a.before !== a.after || a.candidatesMoved.length)) refuse5(`gate 3: the rebuilt ${v} adoption differs from the stored §9 scoreboard (nothing written)`);
}

// ---- gate 5 ------------------------------------------------------------------------------
const ids = followCounts ? followCounts.ids : [];
for (const [b, a] of [['objectRegion+addedHarness', 'objectRegion+addedHarness+followup'], ['objectRegion+addedHarness+pin', 'objectRegion+addedHarness+followup+pin']]) {
  const others = (ni) => JSON.stringify((ni.phenotype || []).filter((p) => !ids.includes(p.id)));
  if (others(read[b].ni) !== others(read[a].ni)) refuse5(`gate 5: adding the follow-up moved a phenotype of another file (${a})`);
}

// ---- the comparison ----------------------------------------------------------------------
const cmp = (b, a) => ({
  rows: rowDiffs(read[b].sb, read[a].sb),
  adoption: adoptionDiffs(read[b].sb, read[a].sb),
  combinations: combinationDiffs(read[b].sb, read[a].sb),
  costs: { idea3AtT1: { before: read[b].sb.costs['idea3@T1'] || null, after: read[a].sb.costs['idea3@T1'] || null } },
  problems: { before: read[b].sb.problems.length, after: read[a].sb.problems.length },
});
const out = {
  schema: 'gw-knockout-followup-v1',
  generatedBy: 'compiler/eval/generalized-wipe/scoreboard/run-knockout-followup.mjs',
  split: 'heldout',
  postHoc: 'written after stage 4 (REVIEW.md §12); diagnostics, never verdicts; the pre-registered reading never knocked these originals out and the pre-registered adoption stands',
  reading: "idea 3's step 4 on the held-out originals whose -O0 cells step 4 found refused, from their re-read -O0 cells (heap: object regions; load_pair: the added harness), every ablatable statement, -O0, both compilers, the base profiles; the follow-up rows are appended to the knockout rows and every phenotype is re-derived by the lane's code",
  validation,
  gates: {
    identity: 'held: at the pre-registered floor every stored row and the stored phenotype.json came back unchanged',
    stored9: 'held: the rebuilt §9 configuration gave back the stored §9 scoreboards (rows and adoption) at both floors',
    followupPhenotype: "held: the follow-up phenotype.json is what the lane's code derives from the follow-up rows and plans",
    otherFiles: 'held: adding the follow-up moved no phenotype of any other file, at either floor',
  },
  followup: followCounts,
  inputs: [...base.record, ...inputsRec].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
  originals: originalsReadout(ids, base.inp.l1a.labels, read['objectRegion+addedHarness'].ni.phenotype, read['objectRegion+addedHarness+followup'].ni.phenotype),
  versus9: cmp('objectRegion+addedHarness', 'objectRegion+addedHarness+followup'),
  versus9pin: cmp('objectRegion+addedHarness+pin', 'objectRegion+addedHarness+followup+pin'),
};

const text = `${JSON.stringify(out, null, 1)}\n`;
const labEnv = typeof process.env.LAB === 'string' ? process.env.LAB.trim() : '';
const hits = absolutePathHits(text, [REPO, labEnv]);
if (hits.length) refuse5(`the output would carry an absolute path (${hits.join(', ')}); nothing written`);

function writeAtomic(target, body) {
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}`;
  writeFileSync(tmp, body);
  renameSync(tmp, target);
}
for (const v of ['objectRegion+addedHarness+followup', 'objectRegion+addedHarness+followup+pin']) writeAtomic(join(outDir, `heldout-${v}.json`), `${JSON.stringify(read[v].sb, null, 1)}\n`);
writeAtomic(join(outDir, 'heldout.json'), text);

const line = (name, x) => {
  const ad = x.adoption.map((a) => `${a.task}:${a.before || 'none'}${a.before === a.after ? '' : `->${a.after || 'none'}`}${a.candidatesMoved.length ? `(${a.candidatesMoved.length} moved)` : ''}`).join(' ');
  return `${name}: rows moved ${x.rows.length}; adoption ${ad}; combinations moved ${x.combinations.length}`;
};
const orig = out.originals.map((o) => `${o.id}: ${o.statements} stmts ${JSON.stringify(o.byPhenotype)}; L1a ${o.l1a ? o.l1a.map((e) => `${e.before}->${e.after}`).join(',') : '-'}`).join('\n');
process.stdout.write(`knockout-followup: gates held; follow-up ${followCounts.files} files, ${followCounts.rows} rows\n${orig}\n${line('vs §9', out.versus9)}\n${line('vs §9+pin', out.versus9pin)}\nwrote LAB/${OUT_DIR}/heldout.json\n`);
process.exit(0);
