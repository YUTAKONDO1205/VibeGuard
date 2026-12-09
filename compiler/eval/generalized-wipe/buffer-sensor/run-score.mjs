#!/usr/bin/env node
/**
 * buffer-sensor: score the dev runs against the prereg thresholds and write
 * the tracked summary data/dev-summary.json (counts only, no paths).
 *
 *   node run-score.mjs        # needs LAB and the outputs of run-sensor.mjs
 *                             # (sets erasure, negatives, l3, probe), run-cxx.mjs, run-cost.mjs
 *
 * Reads (dev only): LAB/gw-buffer-sensor/{dev/*, cxx/*, cost/cost.json},
 * labels/data/labels-dev.json, base/data/baseline-dev.json,
 * compiler/eval/ai-generated/data/r2-span-rows.json, LAB/gw-corpus/l3/truth.json,
 * and the r2 sources (to read the text of the baseline's T1 union spans).
 * Exit: 0 written; 4 LAB not set; 5 an input missing.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { labPath } from '../../lib/lab.mjs';
import { REPO } from '../base/lib/corpus.mjs';
import { lostCells, judgeDeltaObjects, per10, cellsWithDelta, crossTab, deltaOnErased, verdict } from './lib/score.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const die = (code, msg) => { process.stderr.write(`run-score: ${msg}\n`); process.exit(code); };
let LAB;
try { LAB = labPath('', { flag: 'lab' }).replace(/\/+$/, ''); } catch (e) { die(e.exitCode || 4, e.message); }
const OUT = join(LAB, 'gw-buffer-sensor');
const need = (p) => { if (!existsSync(p)) die(5, `missing input: ${p.replace(LAB, 'LAB').replace(REPO, '<repo>')}`); return p; };
const json = (p) => JSON.parse(readFileSync(need(p), 'utf8'));
const jsonl = (p) => readFileSync(need(p), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const set = (name) => ({ files: jsonl(join(OUT, 'dev', name, 'files.jsonl')), rows: jsonl(join(OUT, 'dev', name, 'rows.jsonl')) });
const keyed = (files) => new Map(files.map((f) => [`${f.id}\t${f.level}`, f]));

const er = set('erasure'), neg = set('negatives'), l3 = set('l3'), probe = set('probe');
const base = json(join(HERE, '..', 'base', 'data', 'baseline-dev.json'));
const labels = json(join(HERE, '..', 'labels', 'data', 'labels-dev.json'));
const spanRows = json(join(REPO, 'compiler', 'eval', 'ai-generated', 'data', 'r2-span-rows.json'));
const l3truth = json(join(LAB, 'gw-corpus', 'l3', 'truth.json'));
const cxxRows = jsonl(join(OUT, 'cxx', 'rows.jsonl'));
const o4 = json(join(OUT, 'cxx', 'o4.json'));
const cost = existsSync(join(OUT, 'cost', 'cost.json')) ? json(join(OUT, 'cost', 'cost.json')) : null;
const toggle = json(join(OUT, 'toggle.json'));

const labelsById = new Map(labels.labels.map((l) => [l.id, l]));
const erFiles = keyed(er.files);
const t2 = base.T2.rows;

// ---- controls of the instrument -------------------------------------------------------
const controls = {};
for (const [name, s] of [['erasure', er], ['negatives', neg], ['l3', l3], ['probe', probe]]) {
  for (const level of [...new Set(s.files.map((f) => f.level))].sort()) {
    const fs = s.files.filter((f) => f.level === level);
    controls[`${name} ${level}`] = {
      records: fs.length,
      compiled: fs.filter((f) => f.compiled).length,
      tagInert: fs.filter((f) => f.tagInert).length,
      namesInert: fs.filter((f) => f.namesInert).length,
      controlHeld: fs.filter((f) => f.controlHeld).length,
      censusAgrees: fs.filter((f) => f.censusAgrees).length,
      objects: fs.reduce((a, f) => a + f.objects, 0),
      sensed: fs.reduce((a, f) => a + f.sensed, 0),
      refused: fs.reduce((a, f) => a + f.refused, 0),
      filesWithDelta: fs.filter((f) => f.deltaObjects > 0).length,
      deltaObjects: fs.reduce((a, f) => a + f.deltaObjects, 0),
      onlyStockWrites: fs.reduce((a, f) => a + f.onlyStockWrites, 0),
      asmBodyChanged: fs.filter((f) => f.asmBodyChanged).length,
    };
  }
}

// ---- S2: removable-lost cells ----------------------------------------------------------
const lost = lostCells(t2);
const s2 = cellsWithDelta(lost, erFiles, '-O2');
const s2on = deltaOnErased(lost, er.rows, labelsById, '-O2');

// T2 view, per span: a cell with a removable span the tracked span rows read eliminated.
const spanLost = new Set(spanRows.filter((r) => r.cc === 'clang-18' && r.opt === '-O2' && r.measured
  && (r.spans || []).some((s) => s.kind === 'removable' && s.off === 'WIPE_ELIMINATED')).map((r) => r.id));
const spanMeasured = new Set(spanRows.filter((r) => r.cc === 'clang-18' && r.opt === '-O2' && r.measured).map((r) => r.id));
const t2span = { 'span-lost delta': 0, 'span-lost nodelta': 0, 'span-kept delta': 0, 'span-kept nodelta': 0 };
for (const id of spanMeasured) {
  const f = erFiles.get(`${id}\t-O2`);
  const d = f && f.deltaObjects > 0;
  t2span[`${spanLost.has(id) ? 'span-lost' : 'span-kept'} ${d ? 'delta' : 'nodelta'}`]++;
}
const t2spanMissed = [...spanLost].filter((id) => !(erFiles.get(`${id}\t-O2`)?.deltaObjects > 0)).sort();
const t2spanFalse = [...spanMeasured].filter((id) => !spanLost.has(id) && erFiles.get(`${id}\t-O2`)?.deltaObjects > 0).sort();

// T2 read as "delta-positive = the wipe is gone", against two references at clang -O2:
// verdictOf alone, and verdictOf OR the tracked span rows' hiddenElimination (a removable
// span lost inside a cell verdictOf reads as survived). Cells verdictOf could not answer
// (ablation did not compile) are left out of both.
const hidden = new Set(spanRows.filter((r) => r.cc === 'clang-18' && r.opt === '-O2' && r.hiddenElimination === true).map((r) => r.id));
function t2Agreement(lostOf) {
  const c = { lostDelta: 0, lostNoDelta: 0, keptDelta: 0, keptNoDelta: 0, noRecord: 0 };
  const missed = [], extra = [];
  for (const r of t2) {
    if (r.cc !== 'clang-18' || r.opt !== '-O2' || (r.verdict !== 'WIPE_ELIMINATED' && r.verdict !== 'WIPE_SURVIVED')) continue;
    const f = erFiles.get(`${r.id}\t-O2`);
    if (!f || !f.compiled) { c.noRecord++; continue; }
    const lost = lostOf(r), d = f.deltaObjects > 0;
    if (lost && d) c.lostDelta++; else if (lost) { c.lostNoDelta++; missed.push(r.id); } else if (d) { c.keptDelta++; extra.push(r.id); } else c.keptNoDelta++;
  }
  const n = c.lostDelta + c.lostNoDelta + c.keptDelta + c.keptNoDelta, lost = c.lostDelta + c.lostNoDelta;
  return { ...c, cells: n, agreement: `${c.lostDelta + c.keptNoDelta}/${n}`, falseStillThere: `${c.lostNoDelta}/${lost}`, falseGone: `${c.keptDelta}/${c.keptDelta + c.keptNoDelta}`, missed: missed.sort(), extra: extra.sort() };
}
const t2agree = {
  againstVerdictOf: t2Agreement((r) => r.verdict === 'WIPE_ELIMINATED'),
  againstVerdictOfOrHiddenElimination: t2Agreement((r) => r.verdict === 'WIPE_ELIMINATED' || hidden.has(r.id)),
};

// ---- S3: non-wipe delta objects ---------------------------------------------------------
const unionTextById = new Map();
for (const f of base.T1.files) {
  const path = join(REPO, 'compiler', 'eval', 'ai-generated', 'generated-corpus', 'r2', `${f.id}.c`);
  const bytes = readFileSync(need(path));
  unionTextById.set(f.id, (f.union || []).map((s) => bytes.subarray(s.begin, s.end).toString('utf8')));
}
const erRows2 = er.rows.filter((r) => r.level === '-O2');
const judged = judgeDeltaObjects(erRows2, { labelsById, unionTextById });
const labelledIds = new Set(labels.labels.map((l) => l.id));
const erIds = new Set(er.files.map((f) => f.id));
const nLabelled = [...erIds].filter((id) => labelledIds.has(id)).length;
const nUnion = erIds.size - nLabelled;
const s3label = per10(judged.filter((j) => j.judgedBy === 'label'), nLabelled);
const s3union = per10(judged.filter((j) => j.judgedBy === 'union'), nUnion);
const s3all = per10(judged, erIds.size);
// The secondary judgement checked against the labels, on the labelled files.
const unionOnLabelled = judgeDeltaObjects(erRows2.filter((r) => labelledIds.has(r.id)), { labelsById: new Map(), unionTextById });
const labelOnLabelled = judgeDeltaObjects(erRows2.filter((r) => labelledIds.has(r.id)), { labelsById, unionTextById });
const agreeUnionLabel = unionOnLabelled.filter((u, k) => u.wipe === labelOnLabelled[k].wipe).length;
const negRows2 = neg.rows.filter((r) => r.level === '-O2');
const negIds = new Set(neg.files.filter((f) => f.compiled).map((f) => f.id));
const negDelta = negRows2.filter((r) => r.delta > 0);
// Objects no label covers, read by hand in this session (data/read-judgements.json): descriptive only.
const reads = json(join(HERE, 'data', 'read-judgements.json')).judgements;
const readOf = (s, r) => reads.find((x) => x.set === s && x.id === r.id && x.name === r.name) || null;
const negRead = negDelta.map((r) => ({ r, j: readOf('negatives', r) }));
const unionNonWipeRead = judged.filter((j) => j.judgedBy === 'union' && !j.wipe).map((j) => ({ j, read: readOf('erasure-unlabelled', j) }));

// ---- -O0 ----------------------------------------------------------------------------------
const o0 = er.files.filter((f) => f.level === '-O0');
// Lens "is the sensor build just -O0 on the buffer?": per object (same census index and
// name at both levels), writes the -O0 build keeps against the -O2 stock and sensor builds.
// Confound, stated: -O2 inlines callees, so one call at -O0 can be several stores at -O2
// (sensorAboveO0 is mostly that); the counts are evidence, not an equivalence test.
const o0Obj = new Map(er.rows.filter((r) => r.level === '-O0').map((r) => [`${r.id}\t${r.object}`, r]));
const lensO0 = { objects: 0, matched: 0, sensorSameAsStock: 0, o0KeepsMoreThanStock: 0, o0KeepsMoreAndSensorRestoresNone: 0, deltaPositive: 0, deltaPositiveSensorStillBelowO0: 0, sensorAboveO0: 0 };
for (const r of erRows2) {
  lensO0.objects++;
  const z = o0Obj.get(`${r.id}\t${r.object}`);
  if (!z || z.name !== r.name) continue;
  lensO0.matched++;
  const same = r.delta === 0 && r.onlyStock === 0;
  if (same) lensO0.sensorSameAsStock++;
  if (z.stockWrites > r.stockWrites) { lensO0.o0KeepsMoreThanStock++; if (same) lensO0.o0KeepsMoreAndSensorRestoresNone++; }
  if (r.sensorWrites > z.stockWrites) lensO0.sensorAboveO0++;
  if (r.delta > 0) { lensO0.deltaPositive++; if (r.sensorWrites < z.stockWrites) lensO0.deltaPositiveSensorStillBelowO0++; }
}

// ---- L3 (T3 dev plants) ---------------------------------------------------------------------
const l3Files = keyed(l3.files);
const l3rows = l3truth.plants.map((p) => {
  const deleted = new Set(p.deleted.flatMap((d) => d.objects));
  const pf = l3Files.get(`${p.id}\t-O2`);
  const plantDeltaOnDeleted = l3.rows.some((r) => r.id === p.id && r.level === '-O2' && r.delta > 0 && deleted.has(r.name));
  const origDeltaOnDeleted = er.rows.some((r) => r.id === p.sourceId && r.level === '-O2' && r.delta > 0 && deleted.has(r.name));
  const deletedSensed = l3.rows.filter((r) => r.id === p.id && r.level === '-O2' && deleted.has(r.name)).length;
  return { id: p.id, plantDeltaObjects: pf ? pf.deltaObjects : null, plantDeltaOnDeleted, origDeltaOnDeleted, deletedObjectIsSensed: deletedSensed > 0 };
});
const l3sum = {
  plants: l3rows.length,
  deletedObjectSensed: l3rows.filter((r) => r.deletedObjectIsSensed).length,
  plantDeltaOnDeletedObject: l3rows.filter((r) => r.plantDeltaOnDeleted).length,
  originalDeltaOnDeletedObject: l3rows.filter((r) => r.origDeltaOnDeleted).length,
  plantsWithAnyDelta: l3rows.filter((r) => r.plantDeltaObjects > 0).length,
  plantDeltaRows: l3.rows.filter((r) => r.level === '-O2' && r.delta > 0).map((r) => ({ id: r.id, name: r.name, stockWrites: r.stockWrites, sensorWrites: r.sensorWrites, delta: r.delta, onlyStock: r.onlyStock })),
};

// ---- probe ------------------------------------------------------------------------------------
const pr = (lvl, name) => probe.rows.find((r) => r.level === lvl && r.name === name);
const probeSum = {
  presentInBoth: pr('-O2', 'k') && pr('-O2', 'k').delta === 0 && pr('-O2', 'k').onlyStock === 0 && pr('-O2', 'k').stockWrites === pr('-O2', 'k').sensorWrites,
  kWrites: pr('-O2', 'k') ? [pr('-O2', 'k').stockWrites, pr('-O2', 'k').sensorWrites] : null,
  deadClearDeltaO2: pr('-O2', 'd') ? pr('-O2', 'd').delta : null,
  deadClearDeltaO0: pr('-O0', 'd') ? pr('-O0', 'd').delta : null,
  untouchedDeltaO2: pr('-O2', 'n') ? pr('-O2', 'n').delta : null,
};

// ---- C++ --------------------------------------------------------------------------------------
const FILL = ['s02_fill_int', 's02b_fill_uchar', 's03_fill_n', 's04_array_fill'];
const o4By = new Map(o4.rows.map((r) => [r.id, r]));
const cxx = cxxRows.filter((r) => r.level === '-O2').map((r) => {
  const x = o4By.get(r.id);
  return {
    id: r.id, extraFlags: r.extraFlags, stockVerdict: r.stockVerdict, sensorVerdict: r.sensorVerdict,
    objects: (r.objectsW || []).map((o) => ({ object: o.object, name: o.name, bytes: o.bytes, stockPresent: o.stockPresent, stockWrites: o.stockWrites, sensorWrites: o.sensorWrites, delta: o.delta })),
    deltaW: r.deltaW, deltaWo: r.deltaWo, tagInert: r.tagInert, controlHeld: r.controlHeld,
    repairObjs: r.repair ? r.repair.objs : null, repairO1: r.repair ? r.repair.verdictO1 : null,
    o4: x ? { controlsHold: x.controlsHold, stock: x.stockReading, repair: x.repairReading, repairConfirmed: x.repairConfirmed, lossConfirmed: x.lossConfirmed, notMeasuredWhy: x.cells.stock.measured ? null : (x.cells.stock.reads || []).map((q) => q.why)[0] ?? x.cells.stock.why } : null,
  };
});
const cxxO0 = cxxRows.filter((r) => r.level === '-O0');
const fill = cxx.filter((r) => FILL.includes(r.id));
const fillDelta = fill.filter((r) => r.deltaW > 0).length;
const fillRepaired = fill.filter((r) => r.o4 && r.o4.repairConfirmed).length;

// ---- verdicts ------------------------------------------------------------------------------
const verdicts = [
  verdict('C++ fill 4 shapes: delta > 0 at -O2 (clang++-18, sensor scoped to handle)', '4/4', fillDelta, 4, fillDelta === 4),
  verdict('-O2 clang cells verdictOf reads as removable-lost that contain a delta', '>= 95%', s2.num, s2.den, s2.den > 0 && s2.num / s2.den >= 0.95),
  { ...verdict('non-wipe delta objects per 10 files, -O2, judged by labels-dev (161 labelled r2 files)', '<= 1 per 10 files', s3label.nonWipe, s3label.files, s3label.per10 <= 1), value: `${s3label.nonWipe} non-wipe objects / ${s3label.files} files = ${s3label.per10} per 10 files` },
  verdict('two-pass repair (sensor only on delta-positive objects) keeps the fill shapes, confirmed by O4 (residue observer, controls held)', '4/4', fillRepaired, 4, fillRepaired === 4),
];
const refuted = fillDelta < 3 || s3label.nonWipe / Math.max(1, s3label.files) > 1;

const out = {
  schema: 'gw-buffer-sensor-dev-summary-v1',
  experiment: 'idea5-buffer-sensor',
  split: 'dev',
  plugin: { sha256: toggle.pluginSha256, sourceSha256: toggle.sourceSha256, llvm: toggle.llvm, clang: toggle.clang },
  verdicts,
  refuted,
  s2: { ...s2, labelledCells: s2on.den, deltaOnErasedObject: s2on.num, deltaNotOnErasedObject: s2on.off },
  t2: { verdictOfCrossTabO2: crossTab(t2, erFiles, { level: '-O2' }), agreementO2: t2agree, perSpanO2: t2span, perSpanLostWithoutDelta: t2spanMissed, perSpanKeptWithDelta: t2spanFalse },
  s3: {
    labelled: s3label,
    unlabelledJudgedByUnionSpans: s3union,
    all360: s3all,
    nonWipeObjects: judged.filter((j) => !j.wipe).map(({ id, name, delta, judgedBy }) => ({ id, name, delta, judgedBy })),
    wipeObjects: judged.filter((j) => j.wipe).length,
    unionJudgementAgreesWithLabels: { num: agreeUnionLabel, den: unionOnLabelled.length, disagree: unionOnLabelled.filter((u, k) => u.wipe !== labelOnLabelled[k].wipe).map(({ id, name }) => ({ id, name })) },
    unionNonWipeOnReading: unionNonWipeRead.map(({ j, read }) => ({ id: j.id, name: j.name, readAsWipe: read ? read.wipe : 'not read' })),
    negativesAuthzConfigguard: {
      filesCompiled: negIds.size,
      filesNotCompiled: neg.files.filter((f) => !f.compiled).map((f) => ({ id: f.id, plainExit: f.exits ? f.exits.plain : null })),
      deltaObjects: negDelta.length,
      deltaObjectsPer10: Math.round((negDelta.length / Math.max(1, negIds.size)) * 10 * 1000) / 1000,
      nonWipeOnReading: negRead.filter(({ j }) => j && j.wipe === false).length,
      notRead: negRead.filter(({ j }) => !j).length,
      objects: negRead.map(({ r, j }) => ({ id: r.id, name: r.name, delta: r.delta, stockPresent: r.stockPresent, readAsWipe: j ? j.wipe : 'not read', deltaIsLostWipe: j ? j.deltaIsLostWipe : 'not read' })),
    },
  },
  o0: { records: o0.length, deltaObjects: o0.reduce((a, f) => a + f.deltaObjects, 0), cxxDeltaObjects: cxxO0.reduce((a, r) => a + (r.objectsW || []).filter((o) => o.delta > 0).length, 0), lensWritesPerObject: lensO0 },
  controls,
  probe: probeSum,
  l3: l3sum,
  cxx: { rows: cxx, fillDeltaO2: fillDelta, fillRepairConfirmedO4: fillRepaired, o4: { procedure: o4.procedure, needleLen: o4.needleLen, runsPerCell: o4.runsPerCell } },
  cost: cost ? cost.summary : 'not measured',
};
writeFileSync(join(HERE, 'data', 'dev-summary.json'), `${JSON.stringify(out, null, 2)}\n`);
process.stdout.write(`${JSON.stringify({ verdicts: verdicts.map((v) => [v.criterion.slice(0, 60), v.value, v.verdict]), refuted }, null, 1)}\n`);
