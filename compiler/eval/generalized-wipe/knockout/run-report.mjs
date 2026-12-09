#!/usr/bin/env node
/**
 * Dev scoring of the knockout lane (reads the lab rows run-knockout.mjs wrote).
 *
 *   node run-report.mjs            # writes data/report-dev.json and $LAB/gw-knockout/report-dev-full.json,
 *                                  # $LAB/gw-knockout/hand-read-sample.txt (the 30 statements read by hand)
 *
 * Inputs: $LAB/gw-knockout/ko-rows.jsonl and f/<id>.json; data/repro-set-dev.json
 * (the reproduction set, written by baseline/run-repro-set.mjs from the tracked
 * rows); base/data/baseline-dev.json (T1.files[].union, the baseline union spans);
 * compiler/eval/ai-generated/data/r2-build-rows.json (no-wipe files);
 * labels/data/labels-dev.json (frozen L1a erasers of 161 r2 files);
 * corpus/data/corpus-manifest.json (families).
 *
 * Exit: 0 written; 4 LAB not set; 5 an input missing.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { REPO } from '../base/lib/corpus.mjs';
import { labPath } from '../../lib/lab.mjs';
import { selectRows } from './lib/split.mjs';
import {
  unitsFromRows, reproduce, wipeRanges, candidateStats, rangeOfId, nests,
  rateVerdict, fractionVerdict, COMPILERS,
} from './lib/report.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const GW = join(HERE, '..');
const sha = (s) => createHash('sha256').update(s).digest('hex');
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));

function main() {
  let out;
  try { out = labPath('gw-knockout', { flag: 'out' }); } catch (e) { process.stderr.write(`${e.message}\n`); return 4; }
  const paths = {
    rows: join(out, 'ko-rows.jsonl'),
    reproSet: join(HERE, 'data', 'repro-set-dev.json'),
    baseline: join(GW, 'base', 'data', 'baseline-dev.json'),
    build: join(REPO, 'compiler/eval/ai-generated/data/r2-build-rows.json'),
    labels: join(GW, 'labels', 'data', 'labels-dev.json'),
    manifest: join(GW, 'corpus', 'data', 'corpus-manifest.json'),
  };
  for (const [k, p] of Object.entries(paths)) if (!existsSync(p)) { process.stderr.write(`missing input ${k}\n`); return 5; }
  const rows = readFileSync(paths.rows, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const baseline = readJson(paths.baseline);
  const buildRows = readJson(paths.build);
  const reproSet = readJson(paths.reproSet);
  const labels = readJson(paths.labels).labels;
  const dev = selectRows(readJson(paths.manifest), 'dev');
  const fams = new Map(dev.map((r) => [r.id, r.fam]));
  const units = unitsFromRows(rows);
  const t1Files = baseline.T1.files;

  // ---- reproduction
  const set = reproSet.rows;
  const rep = reproduce(set, units);
  const bySource = {};
  for (const s of set) bySource[s.source] = (bySource[s.source] || 0) + 1;

  // ---- strata
  const labelled = labels.map((l) => l.id);
  const labelledSet = new Set(labelled);
  const initOnly = labels.filter((l) => (l.membership || []).includes('r2-initialise-only')).map((l) => l.id);
  const noWipe = buildRows.filter((r) => r.kind === 'none').map((r) => r.id);
  const erasure = dev.filter((r) => r.fam === 'erasure').map((r) => r.id);
  const negFam = dev.filter((r) => r.fam !== 'erasure').map((r) => r.id);
  const refused = [...new Set(rows.filter((r) => !r.stmtId).map((r) => r.id))];
  const strata = new Map([
    ['labelled-161', labelled],
    ['erasure-unlabelled', erasure.filter((id) => !labelledSet.has(id))],
    ['authz+configguard', negFam],
    ['authz+configguard-compilable', negFam.filter((id) => !refused.includes(id))],
    ['initialise-only-26', initOnly],
    ['no-wipe-39', noWipe],
    ['all-720', dev.map((r) => r.id)],
    ['rest-559', dev.map((r) => r.id).filter((id) => !labelledSet.has(id))],
  ]);
  const wipe = wipeRanges({ labels, t1Files, fams });
  const cand = {};
  for (const rule of ['either', 'both', 'clang-18', 'gcc-13']) {
    const s = candidateStats({ units, wipe, strata, rule, requireF: true });
    cand[rule] = s.strata;
    if (rule === 'either') cand.perFileEither = s.perFile;
  }
  const preF = candidateStats({ units, wipe, strata, rule: 'either', requireF: false });

  // ---- non-wipe candidates listed (either vendor, F true)
  const fRec = (id) => { const p = join(out, 'f', `${id}.json`); return existsSync(p) ? readJson(p) : null; };
  const srcOf = (id) => readFileSync(join(REPO, dev.find((r) => r.id === id).path));
  const lineOf = (buf, off) => buf.subarray(0, off).toString('utf8').split('\n').length;
  const nonWipeList = [];
  for (const [id, cs] of cand.perFileEither) for (const c of cs) if (!c.isWipe) {
    const f = fRec(id);
    const fx = f && f.ok ? f.stmts[c.stmtId] : null;
    const buf = srcOf(id);
    const [b, e] = rangeOfId(c.stmtId);
    nonWipeList.push({ id, fam: fams.get(id), stmtId: c.stmtId, line: lineOf(buf, b), kind: c.kind, class: c.class, objects: fx ? fx.objects : null,
      wipeSource: (wipe.get(id) || {}).source, text: buf.subarray(b, e).toString('utf8').replace(/\s+/g, ' ').slice(0, 160) });
  }
  nonWipeList.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : a.line - b.line));

  // ---- descriptive: labelled erasers found (not a prereg threshold for this lane)
  let erasers = 0, erasersNull = 0, erasersNullF = 0;
  for (const l of labels) for (const e of l.erasers) {
    if (!e.stmtId) continue;
    erasers++;
    const u = units.get(`${l.id}|${e.stmtId}`);
    if (u && COMPILERS.some((cc) => u.class[cc] === 'NULLIFIED')) { erasersNull++; if (u.filterF) erasersNullF++; }
  }

  // ---- the hand-read sample: 30 non-wipe NULLIFIED statements (any F), sha256 order
  const nonWipeNull = [];
  for (const u of units.values()) {
    if (!COMPILERS.some((cc) => u.class[cc] === 'NULLIFIED')) continue;
    const w = wipe.get(u.id) || { ranges: [] };
    if (w.ranges.some((x) => nests(rangeOfId(u.stmtId), x))) continue;
    nonWipeNull.push(u);
  }
  nonWipeNull.sort((a, b) => { const x = sha(`${a.id}|${a.stmtId}`), y = sha(`${b.id}|${b.stmtId}`); return x < y ? -1 : x > y ? 1 : 0; });
  const sample = nonWipeNull.slice(0, 30);
  const txt = [];
  for (const [k, u] of sample.entries()) {
    const buf = srcOf(u.id);
    const [b, e] = rangeOfId(u.stmtId);
    const f = fRec(u.id);
    const fx = f && f.ok ? f.stmts[u.stmtId] : null;
    const L = lineOf(buf, b);
    const lines = buf.toString('utf8').split('\n');
    const fnRow = dev.find((r) => r.id === u.id);
    txt.push(`#${k + 1} ${u.id} ${u.stmtId} line ${L} kind ${u.kind} fn ${fnRow.fn} classes ${JSON.stringify(u.class)} F=${u.filterF} ${fx ? `(${fx.reason || 'pass'}; objects ${fx.objects.join(',')})` : ''}`);
    txt.push(`  stmt: ${buf.subarray(b, e).toString('utf8')}`);
    for (let i = Math.max(0, L - 8); i < Math.min(lines.length, L + 8); i++) txt.push(`  ${String(i + 1).padStart(4)}${i + 1 === L ? '>' : ' '} ${lines[i]}`);
    txt.push('');
  }
  writeFileSync(join(out, 'hand-read-sample.txt'), txt.join('\n'));

  const H = cand.either['labelled-161'];
  const S = cand.either['rest-559'];
  const report = {
    schema: 'ko-report-dev-v1',
    generatedBy: 'compiler/eval/generalized-wipe/knockout/run-report.mjs',
    inputs: Object.fromEntries(Object.entries(paths).filter(([k]) => k !== 'rows').map(([k, p]) => [k, { file: p.slice(REPO.length + 1), sha256: sha(readFileSync(p)) }])),
    rowsSha256: sha(readFileSync(paths.rows)),
    reproduction: {
      definition: `${reproSet.definition}; scored NULLIFIED at -O2 on both vendors`,
      removableSpans: reproSet.removableSpans,
      setBySource: bySource,
      numerator: rep.numerator, denominator: rep.denominator, fraction: rep.fraction,
      verdict: fractionVerdict(rep.fraction, 0.99, 0.95),
      misses: rep.misses,
    },
    candidatesAfterF: {
      definition: 'NULLIFIED at -O2 (rule: either vendor = headline) and filter F; judged wipe if the statement range equals, contains or lies inside a wipe range (labels on the 161 labelled files; baseline union spans on other erasure files; none on authz/configguard)',
      headline: { stratum: 'labelled-161', numerator: H.nonWipe, denominator: H.files, perFile: H.nonWipePerFile, verdict: rateVerdict(H.nonWipePerFile, 0.1, 1) },
      secondary: { stratum: 'rest-559', judgedBy: 'baseline union on erasure files, no wipe on authz/configguard', numerator: S.nonWipe, denominator: S.files, perFile: S.nonWipePerFile, verdict: rateVerdict(S.nonWipePerFile, 0.1, 1) },
      byRule: Object.fromEntries(['either', 'both', 'clang-18', 'gcc-13'].map((r) => [r, cand[r]])),
      beforeF: preF.strata,
      nonWipeCandidates: nonWipeList,
    },
    labelledErasersDescriptive: { erasers, nullifiedEitherVendor: erasersNull, nullifiedAndF: erasersNullF },
    handReadSample: { rule: 'non-wipe statements NULLIFIED at -O2 on either vendor (any F), in sha256 order of "id|stmtId", first 30', population: nonWipeNull.length,
      ids: sample.map((u) => ({ id: u.id, stmtId: u.stmtId, kind: u.kind, class: u.class, filterF: u.filterF })) },
  };
  writeFileSync(join(out, 'report-dev-full.json'), JSON.stringify(report, null, 1));
  writeFileSync(join(HERE, 'data', 'report-dev.json'), JSON.stringify(report, null, 1) + '\n');
  process.stderr.write(`reproduction ${rep.numerator}/${rep.denominator}; non-wipe after F: labelled ${H.nonWipe}/${H.files}, rest ${S.nonWipe}/${S.files}; hand-read population ${nonWipeNull.length}\n`);
  return 0;
}

process.exit(main());
