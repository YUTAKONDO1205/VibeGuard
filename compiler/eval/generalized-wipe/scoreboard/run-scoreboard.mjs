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
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

import { labPath } from '../../lib/lab.mjs';
import { parseArgs, layout, DEV_OUT, HELDOUT_OUT, absolutePathHits } from './lib/inputs.mjs';
import { l1aDev, l1aHeldout } from './lib/labels.mjs';
import { buildScoreboard } from './lib/scoreboard.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../../..');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function usage4(msg) {
  process.stderr.write(`run-scoreboard: ${msg}\n`);
  process.exit(4);
}

let args;
try { args = parseArgs(process.argv.slice(2)); } catch (e) { usage4(e.message); }

const lay = layout(args.split);
const record = [];
const problems = [];

function locate(name) {
  const spec = lay[name];
  if (args.inputs[name]) return { path: resolve(args.inputs[name]), shown: 'override', where: 'override' };
  if (spec.where === 'repo') return { path: resolve(REPO, spec.rel), shown: spec.rel, where: 'repo' };
  let p;
  try { p = labPath(spec.rel, { flag: `input ${name}=PATH` }); } catch (e) { usage4(e.message); }
  return { path: p, shown: `LAB/${spec.rel}`, where: 'lab' };
}

const parseJsonl = (text) => text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));

function readJsonFile(p) {
  const buf = readFileSync(p);
  return { value: JSON.parse(buf.toString('utf8')), sha: sha256(buf) };
}
function readJsonlFile(p) {
  const buf = readFileSync(p);
  return { value: parseJsonl(buf.toString('utf8')), sha: sha256(buf) };
}
const dirSha = (parts) => sha256(parts.map(([n, s]) => `${n}\t${s}\n`).join(''));

/** Read one input; null when it is missing (a problem, or exit 3 when required). */
function load(name, ids = null) {
  const spec = lay[name];
  const loc = locate(name);
  const rec = { name, where: loc.where, path: loc.shown, sha256: null };
  record.push(rec);
  try {
    if (!existsSync(loc.path)) throw Object.assign(new Error('not found'), { code: 'ENOENT' });
    if (spec.kind === 'json') { const r = readJsonFile(loc.path); rec.sha256 = r.sha; return r.value; }
    if (spec.kind === 'jsonl') { const r = readJsonlFile(loc.path); rec.sha256 = r.sha; return r.value; }
    if (spec.kind === 'jsondir' || spec.kind === 'jsondir-ids') {
      const names = spec.kind === 'jsondir' ? readdirSync(loc.path).filter((f) => f.endsWith('.json')).sort() : [...new Set(ids || [])].sort().map((id) => `${id}.json`).filter((f) => existsSync(join(loc.path, f)));
      const m = new Map();
      const parts = [];
      for (const f of names) { const r = readJsonFile(join(loc.path, f)); m.set(f.replace(/\.json$/, ''), r.value); parts.push([f, r.sha]); }
      rec.sha256 = dirSha(parts); rec.files = parts.length;
      return m;
    }
    const sub = { nidir: [['cells', 'cells.jsonl'], ['knockout', 'knockout.jsonl'], ['phenotype', 'phenotype.json'], ['l3', 'l3.jsonl']], bsdir: [['files', 'files.jsonl'], ['rows', 'rows.jsonl']], fatedir: [['ledger', 'ledger.jsonl'], ['t3', 't3.jsonl'], ['c5', 'c5.jsonl']] }[spec.kind];
    const out = {};
    const parts = [];
    for (const [k, f] of sub) {
      const p = join(loc.path, f);
      if (!existsSync(p)) { out[k] = null; problems.push(`input ${name}: ${f} missing`); continue; }
      const r = f.endsWith('.jsonl') ? readJsonlFile(p) : readJsonFile(p);
      out[k] = r.value; parts.push([f, r.sha]);
    }
    rec.sha256 = dirSha(parts); rec.files = parts.length;
    return out;
  } catch (e) {
    if (spec.required) { process.stderr.write(`run-scoreboard: required input ${name} (${loc.shown}) unreadable: ${e.message}\n`); process.exit(3); }
    problems.push(`input ${name} (${loc.shown}) ${e.code === 'ENOENT' ? 'missing' : `unreadable: ${e.message}`}`);
    rec.missing = true;
    return null;
  }
}

// ---- read ------------------------------------------------------------------------
const manifest = load('manifest');
let l1a;
if (args.split === 'dev') l1a = { labels: l1aDev(load('labelsDev')), problems: [] };
else l1a = l1aHeldout(load('labelsV1'), load('labelKey'));
problems.push(...l1a.problems);

const ni = load('niDir');
const wipeIds = ni && ni.phenotype ? ni.phenotype.filter((p) => p.wipe === true).map((p) => p.id) : [];
const bs = load('bsDir');
const fate = load('fateDir');
const inp = {
  manifest,
  l1a,
  l2pFile: args.split === 'heldout' ? load('l2prime') : null,
  labelsL4: load('labelsL4'),
  baseline: load('baseline'),
  koRows: load('koRows'),
  koF: load('koF', wipeIds),
  fsFiles: load('fsDir'),
  fsL3Files: load('fsL3Dir'),
  niCells: ni ? ni.cells : null,
  niKnockout: ni ? ni.knockout : null,
  niPhenotype: ni ? ni.phenotype : null,
  niL3: ni ? ni.l3 : null,
  rankRows: load('rankRows'),
  rows8b: load('rows8b'),
  bsFiles: bs ? bs.files : null,
  bsRows: bs ? bs.rows : null,
  ledger: fate ? fate.ledger : null,
  t3Rows: fate ? fate.t3 : null,
  c5Rows: fate ? fate.c5 : null,
  plantsTruth: load('plants'),
  spikes: load('spikes'),
  l5: load('l5'),
  problems,
};
if (args.split === 'heldout' && inp.baseline && Array.isArray(inp.baseline.problems)) {
  for (const p of inp.baseline.problems) problems.push(`baseline-heldout: ${p}`);
}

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
