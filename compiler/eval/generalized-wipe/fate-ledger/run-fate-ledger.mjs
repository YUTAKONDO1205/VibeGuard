#!/usr/bin/env node
/**
 * run-fate-ledger.mjs -- the fate-ledger lane (prereg.json experiments.idea7-fate-ledger)
 * and the C1 / C5 rows (prereg.json combinations.measured).
 *
 * No plugin, no compile. Reads other lanes' lab outputs and writes:
 *   ledger.jsonl   fate-v1, one row per (file, object, compiler, level), exit '*'
 *   t2.jsonl       fate-t2-v1, one row per labelled (file, compiler, level) cell:
 *                  the T2 reading for the file's L1a eraser objects
 *   t3.jsonl       fate-t3-v1, one row per (L3 plant or its original, given object)
 *   c1.json        the C1 summary (knockout restricted to final-store's statements)
 *   c5.jsonl       fate-c5-v1, one row per (plant or original, arm, variant)
 *   summary.json   everything counted
 * under LAB/gw-fate-ledger/<split>/. The dev run also writes the tracked
 * data/dev-summary.json (no lab path in it).
 *
 *   --split dev       (default) final-store r2-O2, r2-O0, l3-O2 (l3-O0 is not
 *                     read: the sensor read the dev plants at -O2 only);
 *                     buffer-sensor dev/{erasure, negatives, l3}; knockout
 *                     ko-rows.jsonl; secret-rank rank-rows.jsonl (leave-scenario-out
 *                     fold of each file); gw-corpus/l3/truth.json; labels-dev.json,
 *                     labels-l4.json (tracked)
 *   --split heldout   final-store heldout-<level>, l3h-<level>; buffer-sensor
 *                     heldout/{all, l3h}; knockout heldout/ko-rows.jsonl;
 *                     secret-rank heldout/rank-rows.jsonl; gw-corpus/l3-heldout/truth.json;
 *                     gw-labels/labels-v1.json via gw-corpus/label-packet-key.json.
 *                     Writes only under LAB/gw-fate-ledger/heldout/.
 *   --levels -O2      held-out only: the cells to read (default -O2)
 *   --manifest PATH   another corpus-v1 manifest (tests)
 *   --check           dev only: recompute everything, compare with
 *                     data/dev-summary.json and with the lab outputs' sha256;
 *                     write nothing
 *
 * Exit: 0 done, or --check held; 2 finished, but an invariant failed (listed
 * under `problems`); 3 a whole input is missing or unreadable; 4 bad argument or
 * LAB not set; 5 --check found a difference; 1 anything else (an uncaught error,
 * i.e. a bug in this lane).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

import { labPath } from '../../lib/lab.mjs';
import { parseArgs, setsOf, inputsOf, foldOk, manifestFiles, plantsOf, heldoutLabels, devLabels, COMPILER, ArgError } from './lib/args.mjs';
import { ledgerRowsForCell, ledgerInvariants } from './lib/fate.mjs';
import { indexByCell, cellKey, t2Reading, t3Reading, T2_SCHEMA, T3_SCHEMA } from './lib/readings.mjs';
import { c1Summary } from './lib/c1.mjs';
import { top1, c5Decide, c5Totals, C5_SCHEMA, C5_ARMS } from './lib/c5.mjs';
import {
  sha256, tally, idiomById, denominatorChecks, unknownOnL4, exactlyOne, ledgerTallies, t2Tallies, t3Totals,
  idea7Verdicts, diffPaths, jsonl,
} from './lib/summary.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const GW = resolve(HERE, '..');
const REPO = resolve(HERE, '../../../..');
const TRACKED = {
  manifest: 'compiler/eval/generalized-wipe/corpus/data/corpus-manifest.json',
  labelsDev: 'compiler/eval/generalized-wipe/labels/data/labels-dev.json',
  labelsL4: 'compiler/eval/generalized-wipe/corpus/data/labels-l4.json',
  buildRows: 'compiler/eval/ai-generated/data/r2-build-rows.json',
};
const DEV_SUMMARY = join(HERE, 'data', 'dev-summary.json');

class InputError extends Error { constructor(msg) { super(msg); this.exitCode = 3; } }
const die = (code, msg) => { process.stderr.write(`run-fate-ledger: ${msg}\n`); process.exit(code); };

function readText(p, what) {
  if (!existsSync(p)) throw new InputError(`${what} is missing`);
  try { return readFileSync(p, 'utf8'); } catch { throw new InputError(`${what} cannot be read`); }
}
const readJson = (p, what) => { try { return JSON.parse(readText(p, what)); } catch (e) { if (e instanceof InputError) throw e; throw new InputError(`${what} is not JSON`); } };
const readJsonl = (p, what) => readText(p, what).split('\n').filter(Boolean).map((l) => JSON.parse(l));

function writeAtomic(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const t = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  writeFileSync(t, data);
  renameSync(t, path);
}

/** A final-store per-file output reduced to what the ledger reads (and its digest). */
function readFsFile(p) {
  if (!existsSync(p)) return null;
  const j = JSON.parse(readFileSync(p, 'utf8'));
  return { id: j.id, ok: j.ok, fnFound: j.fnFound, fn: j.fn, level: j.level, objects: j.objects || [], rows: j.rows || [] };
}

/** Everything one split computes, in memory. */
function compute(o, lab) {
  const split = o.split;
  const L = (rel) => join(lab, rel);
  const problems = [];
  const manifest = readJson(o.manifest || join(REPO, TRACKED.manifest), 'the corpus manifest');
  const inp = inputsOf(split);
  const plants = plantsOf(readJson(L(inp.plants), `${inp.plants} (the L3 plants)`));
  const sets = setsOf(split, o.levels);
  const digests = {};

  // ---- the ledger -------------------------------------------------------------------
  const ledger = [];
  const fsByCell = new Map();   // set|id|level -> fs file (reduced)
  const fileSets = {};
  const filesOf = {};
  for (const s of sets) {
    const files = s.set === 'l3' || s.set === 'l3h' ? plants.map((p) => ({ id: p.id, fn: p.fn })) : manifestFiles(manifest, split, s.set);
    filesOf[s.set] = files;
    fileSets[s.set] = { files: files.length, levels: s.levels, filesWithoutRows: {} };
    const bsFiles = readJsonl(L(`${s.bsDir}/files.jsonl`), `${s.bsDir}/files.jsonl`);
    const bsRowsAll = readJsonl(L(`${s.bsDir}/rows.jsonl`), `${s.bsDir}/rows.jsonl`);
    digests[`${s.bsDir}/files.jsonl`] = sha256(jsonl(bsFiles));
    digests[`${s.bsDir}/rows.jsonl`] = sha256(jsonl(bsRowsAll));
    const bsFileBy = new Map(bsFiles.filter((f) => f.compiler === COMPILER).map((f) => [`${f.id}|${f.level}`, f]));
    const bsRowsBy = new Map();
    for (const r of bsRowsAll) {
      if (r.compiler !== COMPILER) continue;
      const k = `${r.id}|${r.level}`;
      if (!bsRowsBy.has(k)) bsRowsBy.set(k, []);
      bsRowsBy.get(k).push(r);
    }
    for (const level of s.levels) {
      const dir = s.fsDir(level);
      const parts = [];
      let empty = 0;
      for (const f of files) {
        const fsFile = readFsFile(L(`${dir}/${f.id}.json`));
        fsByCell.set(`${s.set}|${f.id}|${level}`, fsFile);
        parts.push(`${f.id}\t${fsFile ? sha256(JSON.stringify(fsFile)) : '-'}`);
        const rows = ledgerRowsForCell({
          fileId: f.id, set: s.set, fn: f.fn, compiler: COMPILER, level,
          fsFile, bsFile: bsFileBy.get(`${f.id}|${level}`) || null, bsRows: bsRowsBy.get(`${f.id}|${level}`) || [],
        });
        if (rows.length === 0) empty++;
        ledger.push(...rows);
      }
      fileSets[s.set].filesWithoutRows[level] = empty;
      digests[`${dir} (${s.set})`] = sha256(parts.join('\n'));
    }
  }
  problems.push(...ledgerInvariants(ledger));
  const byCell = indexByCell(ledger);

  // ---- labels -------------------------------------------------------------------------
  let labels;
  if (split === 'dev') {
    labels = devLabels(readJson(join(REPO, TRACKED.labelsDev), 'labels-dev.json'));
  } else {
    const hl = heldoutLabels(readJson(L(inp.labels), inp.labels), readJson(L(inp.labelKey), inp.labelKey));
    problems.push(...hl.problems);
    labels = hl.labels;
  }
  const labelSet = split === 'dev' ? sets.find((s) => s.set === 'erasure') : sets.find((s) => s.set === 'heldout');

  // ---- T2 rows: the L1a eraser objects of each labelled file ---------------------------
  const t2 = [];
  for (const l of labels) {
    const names = [...new Set(l.erasers.map((e) => e.object).filter((x) => x != null))].sort();
    for (const level of labelSet.levels) {
      const r = t2Reading(byCell.get(cellKey(l.id, COMPILER, level)) || [], names);
      t2.push({ schema: T2_SCHEMA, fileId: l.id, origin: l.origin, compiler: COMPILER, level, objects: names, reading: r.reading, fates: r.fates });
    }
  }

  // ---- T3 rows: plants and their originals, given objects ------------------------------
  const T3_LEVEL = '-O2';
  const hasT3Level = sets.every((s) => s.levels.includes(T3_LEVEL));
  const l4 = split === 'dev' ? new Map(readJson(join(REPO, TRACKED.labelsL4), 'labels-l4.json').labels.map((x) => [x.id, x])) : null;
  const t3 = [];
  const origBy = new Map();
  for (const p of plants) {
    const prev = origBy.get(p.sourceId);
    origBy.set(p.sourceId, { id: p.sourceId, sourceId: p.sourceId, fn: p.fn, deletedObjects: [...new Set([...(prev ? prev.deletedObjects : []), ...p.deletedObjects])].sort() });
  }
  const originals = [...origBy.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (hasT3Level) {
    const given = (p) => {
      const g = [['deleted', p.deletedObjects]];
      if (l4) g.push(['l4', (l4.get(p.sourceId)?.secretObjects || []).map((x) => x.name)]);
      return g;
    };
    const push = (kind, unitId, p, src, names) => {
      for (const n of names) {
        const r = t3Reading(byCell.get(cellKey(unitId, COMPILER, T3_LEVEL)) || [], n);
        t3.push({ schema: T3_SCHEMA, unitId, kind, plantId: kind === 'plant' ? p.id : null, sourceId: p.sourceId, objectSource: src, object: n, compiler: COMPILER, level: T3_LEVEL, fate: r.fate, flagged: r.flagged, answered: r.answered });
      }
    };
    for (const p of plants) for (const [src, names] of given(p)) push('plant', p.id, p, src, names);
    for (const p of originals) for (const [src, names] of given(p)) push('original', p.sourceId, p, src, names);
  }

  // ---- C1 --------------------------------------------------------------------------------
  const koRows = readJsonl(L(inp.koRows), inp.koRows);
  digests[inp.koRows] = sha256(jsonl(koRows));
  const c1FsDir = split === 'dev' ? 'gw-final-store/r2-O2' : 'gw-final-store/heldout-O2';
  const c1Sets = split === 'dev' ? ['erasure', 'negatives'] : ['heldout'];
  const c1Fs = new Map();
  const c1Ids = new Set(koRows.map((r) => r.id));
  for (const s of c1Sets) for (const f of filesOf[s] || []) c1Ids.add(f.id);
  for (const id of [...c1Ids].sort()) {
    const hit = c1Sets.map((s) => fsByCell.get(`${s}|${id}|-O2`)).find((x) => x !== undefined);
    const f = hit !== undefined ? hit : readFsFile(L(`${c1FsDir}/${id}.json`));
    if (f) c1Fs.set(id, f);
  }
  const c1 = c1Summary({ koRows, fsFiles: c1Fs, labels });

  // ---- C5 --------------------------------------------------------------------------------
  const rankAll = readJsonl(L(inp.rankRows), inp.rankRows);
  digests[inp.rankRows] = sha256(jsonl(rankAll));
  const okFold = foldOk(split);
  const rankBy = new Map();
  for (const r of rankAll) {
    if (!C5_ARMS.includes(r.arm) || !okFold(r.fold)) continue;
    const k = `${r.id}|${r.arm}`;
    if (!rankBy.has(k)) rankBy.set(k, []);
    rankBy.get(k).push(r);
  }
  const c5 = [];
  if (hasT3Level) {
    const plantSet = split === 'dev' ? 'l3' : 'l3h';
    const origSet = split === 'dev' ? 'erasure' : 'heldout';
    const unit = (kind, unitId, p, set, arm) => {
      const rows = rankBy.get(`${p.sourceId}|${arm}`) || [];
      const folds = [...new Set(rows.map((r) => r.fold))];
      if (folds.length > 1) problems.push(`${p.sourceId} ${arm}: rank rows from ${folds.length} folds`);
      const t = folds.length > 1 ? { object: null, problem: 'several-folds' } : top1(rows);
      const d = c5Decide({ top1Object: t.object, top1Problem: t.problem, fsFile: fsByCell.get(`${set}|${unitId}|${T3_LEVEL}`) || null, fn: p.fn, cellRows: byCell.get(cellKey(unitId, COMPILER, T3_LEVEL)) || [] });
      for (const v of ['a', 'b']) {
        c5.push({ schema: C5_SCHEMA, unitId, kind, plantId: kind === 'plant' ? p.id : null, sourceId: p.sourceId, arm, fold: folds[0] || null, variant: v, top1: t.object, object: d.name, top1IsDeletedObject: d.name != null && p.deletedObjects.includes(d.name), top1IsL4Secret: l4 ? d.name != null && (l4.get(p.sourceId)?.secretObjects || []).some((x) => x.name === d.name) : null, flagged: d[v].flagged, answered: d[v].answered, reason: d[v].reason, fate: d.b.fate });
      }
    };
    for (const arm of C5_ARMS) {
      for (const p of plants) unit('plant', p.id, p, plantSet, arm);
      for (const p of originals) unit('original', p.sourceId, p, origSet, arm);
    }
  }
  digests[inp.plants] = sha256(JSON.stringify(plants));

  // ---- summary ---------------------------------------------------------------------------
  const summary = {
    schema: split === 'dev' ? 'fate-ledger-dev-summary-v1' : 'fate-ledger-heldout-summary-v1',
    prereg: ['experiments.idea7-fate-ledger', 'combinations.measured.C1', 'combinations.measured.C5'],
    split,
    compiler: COMPILER,
    exit: '* (every row pools all exits: neither input gives a per-exit reading)',
    inputs: { lab: Object.fromEntries(Object.entries(digests).sort()) },
    sets: fileSets,
    ledger: { tallies: ledgerTallies(ledger), exactlyOne: exactlyOne(ledger) },
    t2: { labelledFiles: labels.length, erasers: labels.reduce((n, l) => n + l.erasers.length, 0), inactiveErasersSkipped: labels.reduce((n, l) => n + l.inactiveSkipped, 0) },
    t3: hasT3Level ? { plants: plants.length, originals: originals.length, level: T3_LEVEL, totals: t3Totals(t3) } : { skipped: `${T3_LEVEL} is not among the levels read` },
    c1,
    c5: hasT3Level ? { arms: C5_ARMS, level: T3_LEVEL, plants: plants.length, originals: originals.length, totals: c5Totals(c5) } : { skipped: `${T3_LEVEL} is not among the levels read` },
  };

  if (split === 'dev') {
    const trackedText = Object.fromEntries(Object.entries(TRACKED).map(([k, p]) => [p, sha256(readFileSync(join(REPO, p)))]));
    summary.inputs.tracked = trackedText;
    const buildRows = readJson(join(REPO, TRACKED.buildRows), 'r2-build-rows.json');
    const idioms = idiomById(buildRows);
    const erasureRows = ledger.filter((r) => r.set === 'erasure');
    const unknownL4 = unknownOnL4(erasureRows, l4, ['-O2', '-O0']);
    const one = exactlyOne(ledger);
    const denoms = denominatorChecks(erasureRows, idioms, l4);
    const verdictOf = new Map(buildRows.filter((r) => r.fam === 'erasure' && r.cc).map((r) => [`${r.id}|${r.cc}|${r.opt}`, r.verdict]));
    summary.idea7 = {
      unit: '(file, object, clang-18, level); exit pooled',
      unknownOnL4SecretObjects: unknownL4,
      exactlyOneFate: one,
      denominators: denoms,
      idioms: tally([...idioms.values()], (x) => x),
      verdicts: idea7Verdicts({ unknownL4, one, denoms }),
    };
    summary.t2.tallies = t2Tallies(t2, (id, cc, level) => verdictOf.get(`${id}|${cc}|${level}`));
  } else {
    const eraserFates = t2.flatMap((r) => Object.values(r.fates));
    summary.t2.tallies = t2Tallies(t2);
    summary.unknownOnEraserObjects = { n: eraserFates.filter((f) => f === 'unknown').length, d: eraserFates.length, value: eraserFates.length ? eraserFates.filter((f) => f === 'unknown').length / eraserFates.length : null };
    summary.t2.byOrigin = Object.fromEntries([...new Set(t2.map((r) => r.origin))].sort().map((og) => [og, t2Tallies(t2.filter((r) => r.origin === og))]));
  }

  const outputs = {
    'ledger.jsonl': jsonl(ledger),
    't2.jsonl': jsonl(t2),
    't3.jsonl': jsonl(t3),
    'c5.jsonl': jsonl(c5),
    'c1.json': `${JSON.stringify(c1, null, 1)}\n`,
  };
  summary.outputs = Object.fromEntries(Object.entries(outputs).map(([k, v]) => [k, { rows: k.endsWith('.jsonl') ? v.split('\n').filter(Boolean).length : null, sha256: sha256(v) }]));
  summary.problems = problems;
  return { summary, outputs, out: inp.out };
}

function main() {
  let o, lab;
  try {
    o = parseArgs(process.argv.slice(2));
    lab = labPath('', { flag: 'lab' }).replace(/\/+$/, '');
  } catch (e) { die(e.exitCode || 4, e.message); }

  let res;
  try { res = compute(o, lab); } catch (e) {
    if (e instanceof InputError) die(3, e.message);
    throw e;
  }
  const { summary, outputs, out } = res;
  const outDir = join(lab, out);

  if (o.check) {
    const diffs = [];
    if (!existsSync(DEV_SUMMARY)) diffs.push('data/dev-summary.json is missing');
    else {
      const stored = JSON.parse(readFileSync(DEV_SUMMARY, 'utf8'));
      for (const p of diffPaths(stored, summary)) diffs.push(`data/dev-summary.json differs at ${p}`);
    }
    for (const [name, v] of Object.entries(outputs)) {
      const p = join(outDir, name);
      if (!existsSync(p)) diffs.push(`${out}/${name} is missing`);
      else if (sha256(readFileSync(p, 'utf8')) !== sha256(v)) diffs.push(`${out}/${name} differs from the recomputation`);
    }
    for (const d of diffs) process.stdout.write(`MISMATCH ${d}\n`);
    process.stdout.write(`check: ${diffs.length ? `${diffs.length} difference(s)` : 'recomputed summary and lab outputs agree'}\n`);
    process.exit(diffs.length ? 5 : 0);
  }

  for (const [name, v] of Object.entries(outputs)) writeAtomic(join(outDir, name), v);
  writeAtomic(join(outDir, 'summary.json'), `${JSON.stringify(summary, null, 1)}\n`);
  if (o.split === 'dev') writeAtomic(DEV_SUMMARY, `${JSON.stringify(summary, null, 1)}\n`);
  const head = { split: o.split, ledgerRows: summary.outputs['ledger.jsonl'].rows, problems: summary.problems.length };
  if (summary.idea7) head.idea7 = summary.idea7.verdicts;
  process.stdout.write(`${JSON.stringify(head)}\n`);
  process.exit(summary.problems.length ? 2 : 0);
}

try { main(); } catch (e) {
  if (e instanceof ArgError) die(4, e.message);
  die(e.exitCode || 1, e.stack || String(e));
}
