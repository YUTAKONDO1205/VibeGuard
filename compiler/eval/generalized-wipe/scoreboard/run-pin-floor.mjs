#!/usr/bin/env node
/**
 * run-pin-floor.mjs -- post-hoc, written after stage 4 (REVIEW.md F1): the
 * scoreboard again with idea 3's RESIDUE floor matched to the PIN
 * (lib/pinfloor.mjs). It scores, never measures: it reads exactly the inputs
 * run-scoreboard.mjs reads (lib/load.mjs) and changes nothing but the
 * noninterference classes, in memory. The pre-registered result is not replaced.
 *
 * Before any variant is read, the identity is checked: at the pre-registered
 * floor every stored row and the stored phenotype.json must come back unchanged.
 *
 *   --split dev        (default) writes the tracked data/pin-floor-dev.json
 *   --check            dev only: recompute and compare with the tracked file
 *   --split heldout    main agent only: writes LAB/gw-scoreboard/pin-floor/heldout.json
 *   Both splits also write each variant's full scoreboard to
 *   LAB/gw-scoreboard/pin-floor/<split>-<variant>.json (never tracked).
 *
 * Exit: 0 done (or --check held); 3 a required input is missing or unreadable;
 * 4 bad argument or LAB not set; 5 the identity check failed, --check found a
 * difference, or the output would carry an absolute path (nothing written);
 * 1 anything else (a bug in this file).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { labPath } from '../../lib/lab.mjs';
import { ArgError, absolutePathHits } from './lib/inputs.mjs';
import { loadInputs, InputError } from './lib/load.mjs';
import { buildScoreboard } from './lib/scoreboard.mjs';
import { l2Labels, stockCells } from './lib/labels.mjs';
import { PIN_DIGITS, PIN_SCENARIO, identityDiffs, reclassNi, rowFlips, rowDiffs, adoptionDiffs, combinationDiffs } from './lib/pinfloor.mjs';
import { RESIDUE_FLOOR } from '../noninterference/lib/differential.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../../..');
const DEV_OUT = 'compiler/eval/generalized-wipe/scoreboard/data/pin-floor-dev.json';
const LAB_DIR = 'gw-scoreboard/pin-floor';
const SHOWN = ['pin', 'pinInObject', 'delivered'];

function usage4(msg) {
  process.stderr.write(`run-pin-floor: ${msg}\n`);
  process.exit(4);
}
function refuse5(msg) {
  process.stderr.write(`run-pin-floor: ${msg}\n`);
  process.exit(5);
}

const args = { split: 'dev', check: false };
{
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--split') { if (i + 1 >= argv.length) usage4('--split needs a value'); args.split = argv[++i]; }
    else if (k === '--check') args.check = true;
    else usage4(`unknown argument ${k}`);
  }
  if (!['dev', 'heldout'].includes(args.split)) usage4('--split must be dev or heldout');
  if (args.check && args.split !== 'dev') usage4('--check is dev-only');
}

const jsonl = (p) => readFileSync(p, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));

function load(niTransform) {
  try { return loadInputs({ split: args.split, repo: REPO, niTransform }); } catch (e) {
    if (e instanceof ArgError) usage4(e.message);
    if (e instanceof InputError) { process.stderr.write(`run-pin-floor: ${e.message}\n`); process.exit(3); }
    if (e && e.identity) refuse5(e.message);
    throw e;
  }
}

function plansAt(niPath) {
  const p = join(niPath, 'knockout-plan.jsonl');
  if (!existsSync(p)) throw new InputError(`noninterference knockout-plan.jsonl missing beside the rows (${args.split})`);
  return new Map(jsonl(p).map((x) => [x.id, x]));
}

// ---- the stored reading, with the identity check -------------------------------------
let stored = null;
let plans = null;
const base = load((ni, niPath) => {
  plans = plansAt(niPath);
  const d = identityDiffs(ni, plans);
  if (d.length) throw Object.assign(new Error(`identity check failed: ${d.slice(0, 5).join('; ')}`), { identity: true });
  stored = ni;
  return ni;
});
if (!stored) refuse5('no noninterference rows: nothing to re-read');
const sb0 = buildScoreboard(base.inp, { split: args.split });

// ---- each variant --------------------------------------------------------------------
function l2Moves(before, after) {
  const a = l2Labels(before.cells), b = l2Labels(after.cells);
  const t = {};
  for (const [k, v] of a) { const w = b.get(k); if (w !== v) t[`${v}->${w ?? 'none'}`] = (t[`${v}->${w ?? 'none'}`] || 0) + 1; }
  const byConfig = {};
  const stock = new Set(stockCells(before.cells, 'success'));
  const after1 = after.cells;
  before.cells.forEach((r, i) => {
    if (!stock.has(r) || r.class === after1[i].class) return;
    const c = `${r.compiler} ${r.level}`;
    byConfig[c] = (byConfig[c] || 0) + 1;
  });
  return { labelsBefore: a.size, labelsAfter: b.size, moved: t, stockSuccessCellsMovedByConfig: byConfig };
}

const variants = {};
const full = {};
for (const v of SHOWN) {
  let after = null;
  const loaded = load((ni) => { after = reclassNi(ni, plans, v); return after; });
  const sb = buildScoreboard(loaded.inp, { split: args.split });
  full[v] = sb;
  const flips = rowFlips(stored, after);
  variants[v] = {
    flips,
    l2: l2Moves(stored, after),
    rows: rowDiffs(sb0, sb),
    adoption: adoptionDiffs(sb0, sb),
    combinations: combinationDiffs(sb0, sb),
    problems: { before: sb0.problems.length, after: sb.problems.length },
  };
}

const out = {
  schema: 'gw-pin-floor-v1',
  generatedBy: `compiler/eval/generalized-wipe/scoreboard/run-pin-floor.mjs --split ${args.split}`,
  split: args.split,
  postHoc: 'written after stage 4 (REVIEW.md F1); diagnostics, never verdicts; the pre-registered floor (8) and adoption stand',
  floors: {
    prereg: RESIDUE_FLOOR,
    pin: `${PIN_SCENARIO} ${PIN_DIGITS} (the PIN's digit count), every other scenario ${RESIDUE_FLOOR}`,
    pinInObject: `${PIN_SCENARIO} ${PIN_DIGITS} when the longest run lies in the PIN buffer (inObject), otherwise ${RESIDUE_FLOOR}`,
    delivered: `${PIN_SCENARIO} min(${RESIDUE_FLOOR}, objectBytes) (the keypad's delivered bytes, 6 or 7), every other scenario ${RESIDUE_FLOOR}`,
  },
  identity: 'held: at the pre-registered floor every stored row and the stored phenotype.json came back unchanged',
  inputs: base.record.slice().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
  variants,
};

const text = `${JSON.stringify(out, null, 1)}\n`;
const labEnv = typeof process.env.LAB === 'string' ? process.env.LAB.trim() : '';
const hits = absolutePathHits(text, [REPO, labEnv]);
if (hits.length) refuse5(`the output would carry an absolute path (${hits.join(', ')}); nothing written`);

if (args.check) {
  const tracked = resolve(REPO, DEV_OUT);
  const prev = existsSync(tracked) ? readFileSync(tracked, 'utf8') : null;
  if (prev === text) { process.stdout.write(`check: ${DEV_OUT} reproduced exactly\n`); process.exit(0); }
  refuse5(prev === null ? `check: ${DEV_OUT} is missing` : `check: ${DEV_OUT} differs from a fresh run`);
}

function writeAtomic(target, body) {
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}`;
  writeFileSync(tmp, body);
  renameSync(tmp, target);
}

let labDir;
try { labDir = labPath(LAB_DIR, { flag: 'LAB' }); } catch (e) { usage4(e.message); }
for (const v of SHOWN) writeAtomic(join(labDir, `${args.split}-${v}.json`), `${JSON.stringify(full[v], null, 1)}\n`);
writeAtomic(args.split === 'dev' ? resolve(REPO, DEV_OUT) : join(labDir, 'heldout.json'), text);

const line = (v) => {
  const x = variants[v];
  const ad = x.adoption.map((a) => `${a.task}:${a.before || 'none'}${a.before === a.after ? '' : `->${a.after || 'none'}`}`).join(' ');
  return `${v}: cells ${x.flips.cells.changed}, knockout ${x.flips.knockout.changed}, l3 ${x.flips.l3.changed}, phenotype ${x.flips.phenotype.changed}; L2 ${JSON.stringify(x.l2.moved)}; rows moved ${x.rows.length}; adoption ${ad}`;
};
process.stdout.write(`pin-floor ${args.split}: identity held\n${SHOWN.map(line).join('\n')}\n`);
process.exit(0);
