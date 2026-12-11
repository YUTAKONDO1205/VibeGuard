#!/usr/bin/env node
/**
 * run-scoreboard.mjs -- the study's scoreboard (prereg.json adoption and
 * combinations). It scores, never measures: no compile, no plugin. It reads the
 * frozen outputs of every lane, the labels and the baselines (layout in
 * lib/inputs.mjs) and writes one table of rows, the combination tests, the
 * independence inventory, the refute verdicts, the costs and the adoption
 * decisions.
 *
 *   --split dev        (default) writes the tracked data/dev-scoreboard.json
 *   --check            dev only: recompute and compare with the tracked file
 *                      (rows, decisions and every input's sha256); write nothing
 *   --split heldout    stage 3, main agent only: writes
 *                      LAB/gw-scoreboard/heldout/scoreboard.json and nothing tracked
 *   --out PATH         held-out only: another output path (refused inside the repository)
 *   --manifest PATH    another corpus manifest (tests)
 *   --input NAME=PATH  replace one input (tests); recorded as "override"
 *
 * Exit: 0 done (or --check held); 2 written, but `problems` is not empty;
 * 3 a required input (manifest, L1a labels) is missing or unreadable; 4 bad
 * argument, LAB not set, or a held-out output path inside the repository;
 * 5 --check found a difference, or the output would carry an absolute path;
 * 1 anything else (an uncaught error, i.e. a bug in this lane).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

import { labPath } from '../../lib/lab.mjs';
import { parseArgs, ArgError, DEV_OUT, HELDOUT_OUT, absolutePathHits } from './lib/inputs.mjs';
import { loadInputs, InputError } from './lib/load.mjs';
import { buildScoreboard } from './lib/scoreboard.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../../..');

function usage4(msg) {
  process.stderr.write(`run-scoreboard: ${msg}\n`);
  process.exit(4);
}

let args;
try { args = parseArgs(process.argv.slice(2)); } catch (e) { usage4(e.message); }

let loaded;
try { loaded = loadInputs({ split: args.split, inputs: args.inputs, repo: REPO }); } catch (e) {
  if (e instanceof ArgError) usage4(e.message);
  if (e instanceof InputError) { process.stderr.write(`run-scoreboard: ${e.message}\n`); process.exit(3); }
  throw e;
}
const { inp, record } = loaded;

// ---- score -------------------------------------------------------------------------
const sb = buildScoreboard(inp, { split: args.split });
const out = {
  schema: sb.schema,
  generatedBy: `compiler/eval/generalized-wipe/scoreboard/run-scoreboard.mjs --split ${args.split}`,
  split: sb.split,
  inputs: record.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
  ...Object.fromEntries(Object.entries(sb).filter(([k]) => !['schema', 'split'].includes(k))),
};
const text = `${JSON.stringify(out, null, 1)}\n`;
const lab = typeof process.env.LAB === 'string' ? process.env.LAB.trim() : '';
const hits = absolutePathHits(text, [REPO, lab]);
if (hits.length) {
  process.stderr.write(`run-scoreboard: the output would carry an absolute path (${hits.join(', ')}); nothing written\n`);
  process.exit(5);
}

// ---- write / check ------------------------------------------------------------------
if (args.check) {
  const tracked = resolve(REPO, DEV_OUT);
  const prev = existsSync(tracked) ? readFileSync(tracked, 'utf8') : null;
  if (prev === text) { process.stdout.write(`check: ${DEV_OUT} reproduced exactly (${sb.rows.length} rows)\n`); process.exit(0); }
  const diff = [];
  if (prev === null) diff.push('tracked file missing');
  else {
    const a = prev.split('\n'), b = text.split('\n');
    for (let i = 0; i < Math.max(a.length, b.length) && diff.length < 20; i++) if (a[i] !== b[i]) diff.push(`line ${i + 1}: tracked ${JSON.stringify((a[i] || '').slice(0, 160))} / now ${JSON.stringify((b[i] || '').slice(0, 160))}`);
  }
  for (const d of diff) process.stdout.write(`MISMATCH ${d}\n`);
  process.exit(5);
}

let target;
if (args.split === 'dev') target = resolve(REPO, DEV_OUT);
else {
  if (args.out) {
    target = resolve(args.out);
    const rel = relative(REPO, target);
    if (!rel.startsWith('..') && !isAbsolute(rel)) usage4('--out inside the repository is refused for held-out output');
  } else {
    try { target = labPath(HELDOUT_OUT, { flag: 'out' }); } catch (e) { usage4(e.message); }
    const rel = relative(REPO, resolve(target));
    if (!rel.startsWith('..') && !isAbsolute(rel)) usage4('LAB resolves inside the repository; refusing to write held-out output there');
  }
}
mkdirSync(dirname(target), { recursive: true });
const tmp = `${target}.tmp-${process.pid}`;
writeFileSync(tmp, text);
renameSync(tmp, target);
const ad = sb.adoption.tasks.map((t) => `${t.task}:${t.adopted || 'none'}`).join(' ');
process.stdout.write(`scoreboard ${args.split}: ${sb.rows.length} rows, ${sb.absent.length} absent, ${sb.combinations.length} combination results; adoption ${ad}; problems ${sb.problems.length}\n`);
process.stdout.write(`wrote ${args.split === 'dev' ? DEV_OUT : (args.out ? 'the --out path' : `LAB/${HELDOUT_OUT}`)}\n`);
if (sb.problems.length) { for (const p of sb.problems) process.stdout.write(`problem: ${p}\n`); process.exit(2); }
process.exit(0);
