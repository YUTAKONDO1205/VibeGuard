#!/usr/bin/env node
/**
 * run-object-region.mjs -- post-hoc, written after stage 4 (REVIEW.md §8): the
 * scoreboard again with the cells and plants the stack window refused because
 * their object lies outside it (the heap-key files) read where the object lies
 * (lib/objregion.mjs over noninterference rows/heap.jsonl). It scores, never
 * measures: it reads exactly the inputs run-scoreboard.mjs reads (lib/load.mjs)
 * and changes nothing but those refused rows, in memory. The pre-registered
 * result is not replaced.
 *
 * Two gates come first. The heap validation (noninterference --phase
 * validate-heap, LAB/gw-noninterference/rows/validate-heap.jsonl) must have
 * held; and at the pre-registered floor every stored row and the stored
 * phenotype.json must come back unchanged (as run-pin-floor.mjs).
 *
 * Variants:
 *   objectRegion      the overlay at the pre-registered floor
 *   objectRegion+pin  the overlay with the PIN floor (lib/pinfloor.mjs `pin`);
 *                     also compared with the PIN floor alone
 *
 *   --split dev        (default) writes the tracked data/object-region-dev.json
 *   --check            dev only: recompute and compare with the tracked file
 *   --split heldout    main agent only: writes LAB/gw-scoreboard/object-region/heldout.json
 *   Both splits also write each variant's full scoreboard to
 *   LAB/gw-scoreboard/object-region/<split>-<variant>.json (never tracked).
 *
 * Exit: 0 done (or --check held); 3 a required input is missing or unreadable;
 * 4 bad argument or LAB not set; 5 a gate failed, the overlay refused the heap
 * rows, --check found a difference, or the output would carry an absolute path
 * (nothing written); 1 anything else (a bug in this file).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { labPath } from '../../lib/lab.mjs';
import { ArgError, absolutePathHits } from './lib/inputs.mjs';
import { loadInputs, InputError } from './lib/load.mjs';
import { buildScoreboard } from './lib/scoreboard.mjs';
import { identityDiffs, reclassNi, rowFlips, rowDiffs, adoptionDiffs, combinationDiffs, l2Moves } from './lib/pinfloor.mjs';
import { overlayObjectRegions, validationHeld, idea3T3Summary, isRefusedOutside } from './lib/objregion.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../../..');
const DEV_OUT = 'compiler/eval/generalized-wipe/scoreboard/data/object-region-dev.json';
const LAB_DIR = 'gw-scoreboard/object-region';
const VALIDATION = 'gw-noninterference/rows/validate-heap.jsonl';
const SHOWN = ['objectRegion', 'objectRegion+pin'];

function usage4(msg) {
  process.stderr.write(`run-object-region: ${msg}\n`);
  process.exit(4);
}
function refuse5(msg) {
  process.stderr.write(`run-object-region: ${msg}\n`);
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

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const jsonl = (text) => text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));

// ---- gate 1: the heap validation -----------------------------------------------------
let validation;
{
  let p;
  try { p = labPath(VALIDATION, { flag: 'LAB' }); } catch (e) { usage4(e.message); }
  if (!existsSync(p)) refuse5(`no heap validation (LAB/${VALIDATION}): run noninterference --phase validate-heap first`);
  const buf = readFileSync(p);
  const v = validationHeld(jsonl(buf.toString('utf8')));
  if (!v.held) refuse5(`the heap validation did not hold (${JSON.stringify(v)})`);
  validation = { path: `LAB/${VALIDATION}`, sha256: sha256(buf), ...v };
}

function load(niTransform) {
  try { return loadInputs({ split: args.split, repo: REPO, niTransform }); } catch (e) {
    if (e instanceof ArgError) usage4(e.message);
    if (e instanceof InputError) { process.stderr.write(`run-object-region: ${e.message}\n`); process.exit(3); }
    if (e && e.gate) refuse5(e.message);
    throw e;
  }
}
const gate = (msg) => Object.assign(new Error(msg), { gate: true });

// ---- gate 2: the stored reading, with the identity check -------------------------------
let stored = null, plans = null, heap = null;
const base = load((ni, niPath) => {
  const pp = join(niPath, 'knockout-plan.jsonl');
  if (!existsSync(pp)) throw new InputError(`noninterference knockout-plan.jsonl missing beside the rows (${args.split})`);
  plans = new Map(jsonl(readFileSync(pp, 'utf8')).map((x) => [x.id, x]));
  const d = identityDiffs(ni, plans);
  if (d.length) throw gate(`identity check failed: ${d.slice(0, 5).join('; ')}`);
  const refused = [...(ni.cells || []), ...(ni.l3 || [])].filter(isRefusedOutside).length;
  const hp = join(niPath, 'heap.jsonl');
  if (existsSync(hp)) {
    const buf = readFileSync(hp);
    heap = { rows: jsonl(buf.toString('utf8')), record: { name: 'niHeap', where: 'lab', path: `LAB/${args.split === 'heldout' ? 'gw-noninterference/heldout/rows' : 'gw-noninterference/rows'}/heap.jsonl`, sha256: sha256(buf) } };
  } else if (refused) {
    throw new InputError(`${refused} refused row(s) but no heap.jsonl beside the rows: run noninterference --phase heap first`);
  } else {
    heap = { rows: [], record: { name: 'niHeap', where: 'lab', path: null, sha256: null, missing: true, why: 'no refused rows in this split' } };
  }
  stored = ni;
  return ni;
});
if (!stored) refuse5('no noninterference rows: nothing to re-read');
const sb0 = buildScoreboard(base.inp, { split: args.split });

// ---- the variants ----------------------------------------------------------------------
let overlayCounts = null;
function overlaid(ni) {
  try {
    const o = overlayObjectRegions(ni, heap.rows);
    overlayCounts = o.counts;
    return o.ni;
  } catch (e) { throw gate(`overlay refused the heap rows: ${e.message}`); }
}
const steps = {
  objectRegion: (ni) => reclassNi(overlaid(ni), plans, 'prereg'),
  'objectRegion+pin': (ni) => reclassNi(overlaid(ni), plans, 'pin'),
  pin: (ni) => reclassNi(ni, plans, 'pin'),
};
const read = {};
for (const v of [...SHOWN, 'pin']) {
  let after = null;
  const loaded = load((ni) => { after = steps[v](ni); return after; });
  read[v] = { ni: after, inp: loaded.inp, sb: buildScoreboard(loaded.inp, { split: args.split }) };
}
// the overlay at the pre-registered floor moves no knockout row and no phenotype
{
  const f = rowFlips(stored, read.objectRegion.ni);
  if (f.knockout.changed || f.phenotype.changed) refuse5(`the overlay moved knockout rows (${f.knockout.changed}) or phenotypes (${f.phenotype.changed}); it must not`);
}

const variants = {};
for (const v of SHOWN) {
  const x = read[v];
  variants[v] = {
    flips: rowFlips(stored, x.ni),
    l2: l2Moves(stored, x.ni),
    t3idea3: { before: idea3T3Summary(base.inp), after: idea3T3Summary(x.inp) },
    rows: rowDiffs(sb0, x.sb),
    adoption: adoptionDiffs(sb0, x.sb),
    combinations: combinationDiffs(sb0, x.sb),
    problems: { before: sb0.problems.length, after: x.sb.problems.length },
  };
}
variants['objectRegion+pin'].versusPinAlone = {
  rows: rowDiffs(read.pin.sb, read['objectRegion+pin'].sb),
  adoption: adoptionDiffs(read.pin.sb, read['objectRegion+pin'].sb),
  combinations: combinationDiffs(read.pin.sb, read['objectRegion+pin'].sb),
};

const out = {
  schema: 'gw-object-region-v1',
  generatedBy: `compiler/eval/generalized-wipe/scoreboard/run-object-region.mjs --split ${args.split}`,
  split: args.split,
  postHoc: 'written after stage 4 (REVIEW.md §8); diagnostics, never verdicts; the pre-registered reading refused these cells and the pre-registered adoption stands',
  reading: 'a cell refused as UNOBSERVED_REGION / object-outside-window, read again with the bytes of its logged object (noninterference --phase heap); class = classOf(max(stack run, object run)); knockout rows untouched',
  validation,
  identity: 'held: at the pre-registered floor every stored row and the stored phenotype.json came back unchanged',
  overlay: overlayCounts,
  inputs: [...base.record, heap.record].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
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
for (const v of SHOWN) writeAtomic(join(labDir, `${args.split}-${v}.json`), `${JSON.stringify(read[v].sb, null, 1)}\n`);
writeAtomic(args.split === 'dev' ? resolve(REPO, DEV_OUT) : join(labDir, 'heldout.json'), text);

const line = (v) => {
  const x = variants[v];
  const ad = x.adoption.map((a) => `${a.task}:${a.before || 'none'}${a.before === a.after ? '' : `->${a.after || 'none'}`}`).join(' ');
  const t = x.t3idea3.after;
  const t3 = t ? `T3 idea3 plants answered ${t.plants.answered}/${t.plants.n} flagged ${t.plants.flagged}, originals answered ${t.originals.answered}/${t.originals.n} flagged ${t.originals.flagged}` : 'T3 idea3 -';
  return `${v}: cells ${x.flips.cells.changed}, l3 ${x.flips.l3.changed}; L2 ${JSON.stringify(x.l2.moved)}; ${t3}; rows moved ${x.rows.length}; adoption ${ad}`;
};
process.stdout.write(`object-region ${args.split}: validation held (${validation.expectations} expectations), identity held, overlay ${JSON.stringify(overlayCounts)}\n${SHOWN.map(line).join('\n')}\n`);
process.exit(0);
