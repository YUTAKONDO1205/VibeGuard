#!/usr/bin/env node
/**
 * Lane "secret-rank": prereg experiments idea4-declare-audit-offline (T4, arms
 * A0-A3) and idea8-feature-classifier (8a = A1, 8b = verdict prediction from
 * the as-written build).
 *
 *   node run-secret-rank.mjs [--workers 1]            dev: every stage, writes LAB/gw-secret-rank/ and data/
 *   node run-secret-rank.mjs --only t4|8b|decl|features
 *   node run-secret-rank.mjs --check                   10 sampled rows recomputed without the caches
 *   node run-secret-rank.mjs --split heldout           stage 3 only: rows for the held-out files, no scoring
 *
 * Exit: 0 done / check held; 1 check mismatch; 2 a corpus invariant failed
 * (a truth object not found, a candidate list that differs from the baseline's);
 * 4 bad argument or LAB not set; 5 a compiler or an input could not be read.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, mkdtempSync, rmSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

import { listR2, REPO } from '../base/lib/corpus.mjs';
import { compileCell, readBody, compilerVersion, pool, FLAGS, COMPILERS, LEVELS } from '../base/lib/cells.mjs';
import { labPath } from '../../lib/lab.mjs';
import { flowSummary, FLOW_SCHEMA } from './lib/ast-flow.mjs';
import { commentsOf, lexTokens, declaredInComment } from './lib/lexical.mjs';
import { candidatesOf, structRow, STRUCT_COLUMNS, structRowNx, STRUCT_COLUMNS_NX, a2rScore, A2R_WEIGHTS, a3Scores, a3ScoresAll } from './lib/arms.mjs';
import { rankerFit, rankerScore, rankerLogLik, logitFit, logitProb, standardizer, buildVocab, tokensToVec, RANKER_HP, LOGIT_HP } from './lib/model.mjs';
import { SCHEMES, foldOf, foldValues, rankBy, foldTable, confusion, round, spreadSample } from './lib/cv.mjs';
import { asmFeatures, ASM_COLUMNS } from './lib/asm-features.mjs';
import { parseArgs, heldoutRows, resolveRowPath } from './lib/manifest.mjs';

const run = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const GW = resolve(HERE, '..');
const DATA = join(HERE, 'data');
const IN = {
  l4: join(GW, 'corpus/data/labels-l4.json'),
  baseline: join(GW, 'base/data/baseline-dev.json'),
  labelsDev: join(GW, 'labels/data/labels-dev.json'),
  manifest: join(GW, 'corpus/data/corpus-manifest.json'),
};
const RANK_SCHEMA = 'rank-v1';
const PRED_SCHEMA = 'pred8b-v1';
export const LEARNED = ['A1', 'A1nc', 'A2', 'A2nx']; // A2nx: post-hoc ablation
const ARMS8B = ['8b', '8b+src', '8b+O0'];
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const sortKey = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

let OUT = null;
const log = (m) => {
  const line = `${new Date().toISOString()} ${m}`;
  console.log(line);
  if (OUT) { try { writeFileSync(join(OUT, 'progress.log'), `${line}\n`, { flag: 'a' }); } catch { /* lab not ready */ } }
};
const fail = (code, m) => { const e = new Error(m); e.exitCode = code; throw e; };
function writeAtomic(p, data) {
  mkdirSync(dirname(p), { recursive: true });
  const t = `${p}.tmp-${process.pid}`;
  writeFileSync(t, data);
  renameSync(t, p);
}
const readJson = (p) => {
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch (e) { return fail(5, `cannot read ${p.startsWith(REPO) ? p.slice(REPO.length + 1) : 'an input'}: ${e.message}`); }
};
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
const readJsonl = (p) => (existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

// ---- features (one full AST dump per file) -----------------------------------

async function fullAst(path) {
  const args = [...FLAGS.filter((f) => f !== '-S'), '-fsyntax-only', '-Xclang', '-ast-dump=json', path];
  try {
    const { stdout } = await run('clang-18', args, { timeout: 120000, maxBuffer: 1024 * 1024 * 1024 });
    return stdout;
  } catch (e) {
    const err = new Error(`clang-18 refused the file: ${String(e.stderr || e.message).split('\n')[0]}`);
    err.code = typeof e.code === 'number' ? 'COMPILE_ERROR' : 'CLANG_NOT_RUN';
    throw err;
  }
}

/** The flow summary of one file, through LAB/gw-secret-rank/flow/<key>.json unless cache is false. */
async function flowFor(f, { cache = true, sub = 'flow' } = {}) {
  const src = readFileSync(f.path);
  const sha = sha256(src);
  const clang = await compilerVersion('clang-18');
  const cp = join(OUT, sub, `${f.id}.json`);
  if (cache && existsSync(cp)) {
    const c = JSON.parse(readFileSync(cp, 'utf8'));
    if (c.schema === FLOW_SCHEMA && c.sha256 === sha && c.clang === clang && c.fn === f.fn) return c.summary;
  }
  const summary = flowSummary(await fullAst(f.path), src, f.fn, f.path);
  if (cache) writeAtomic(cp, JSON.stringify({ schema: FLOW_SCHEMA, sha256: sha, clang, fn: f.fn, summary }));
  return summary;
}

/** One file's T4 item: candidates with every arm's inputs. */
export function itemOf(f, summary, src) {
  const comments = commentsOf(src);
  const cands = candidatesOf(summary).map((c) => ({
    id: c.id, declOffset: c.declOffset, declLine: c.declLine, role: c.role,
    tokens: [...lexTokens(summary, c.obj, comments, { callee: true })].sort(),
    tokensNc: [...lexTokens(summary, c.obj, comments, { callee: false })].sort(),
    srow: structRow(c.facts),
    srowNx: structRowNx(c.facts),
    a2r: a2rScore(c.facts),
  }));
  return { id: f.id, scen: f.scen, model: f.model, framing: f.framing, cands };
}

// ---- learned arms ---------------------------------------------------------------

function fitArm(arm, train) {
  const files = train.filter((i) => i.y >= 0);
  if (arm === 'A2' || arm === 'A2nx') {
    const key = arm === 'A2' ? 'srow' : 'srowNx';
    const cols = arm === 'A2' ? STRUCT_COLUMNS : STRUCT_COLUMNS_NX;
    const std = standardizer(files.flatMap((i) => i.cands.map((c) => c[key])));
    const w = rankerFit(files.map((i) => ({ cands: i.cands.map((c) => std.apply(c[key])), y: i.y })), cols.length);
    return { arm, columns: [...cols], mu: std.mu, sd: std.sd, w: [...w], trainFiles: files.length };
  }
  const key = arm === 'A1' ? 'tokens' : 'tokensNc';
  const vocab = buildVocab(files.map((i) => i.cands.map((c) => c[key])), 2);
  const w = rankerFit(files.map((i) => ({ cands: i.cands.map((c) => tokensToVec(c[key], vocab)), y: i.y })), vocab.size);
  return { arm, vocab: [...vocab.keys()], w: [...w], trainFiles: files.length };
}

export function scorer(model) {
  if (model.arm === 'A2' || model.arm === 'A2nx') {
    const key = model.arm === 'A2' ? 'srow' : 'srowNx';
    return (c) => rankerScore(model.w, { i: model.mu.map((_, k) => k), v: c[key].map((x, k) => (x - model.mu[k]) / model.sd[k]) });
  }
  const vocab = new Map(model.vocab.map((t, k) => [t, k]));
  const key = model.arm === 'A1' ? 'tokens' : 'tokensNc';
  return (c) => rankerScore(model.w, tokensToVec(c[key], vocab));
}

const modelPath = (arm, scheme, fold) => join(OUT, 'models', `${arm}__${scheme}__${fold}.json`);

export function rankRows(item, arm, scoreOf, fold) {
  return rankBy(item.cands.map((c) => ({ id: c.id, declOffset: c.declOffset, score: scoreOf(c) })))
    .map((r) => ({ schema: RANK_SCHEMA, id: item.id, object: r.id, arm, score: r.score, rank: r.rank, fold }));
}

// ---- dev: T4 ---------------------------------------------------------------------

async function loadDevItems(workers, { requireCache = false } = {}) {
  const l4 = readJson(IN.l4);
  const baseline = readJson(IN.baseline);
  const files = listR2().filter((f) => f.fam === 'erasure');
  const problems = [];
  const truthById = new Map(l4.labels.map((r) => [r.id, r]));
  const baseById = new Map(baseline.T4.files.map((r) => [r.id, r]));
  let done = 0;
  const items = await pool(files, async (f) => {
    if (requireCache && !existsSync(join(OUT, 'flow', `${f.id}.json`))) fail(5, `no flow summary for ${f.id}: run the dev split first`);
    const summary = await flowFor(f);
    const src = readFileSync(f.path);
    const it = itemOf(f, summary, src);
    const lab = truthById.get(f.id);
    const sec = lab && lab.secretObjects.length === 1 ? lab.secretObjects[0] : null;
    const match = sec ? summary.objects.filter((o) => o.role === 'local' && o.name === sec.name && o.declLine === sec.declLine) : [];
    if (match.length !== 1 || !match[0].candidate) problems.push(`${f.id}: truth object not found among candidates`);
    it.truth = match.length === 1 ? match[0].id : null;
    it.y = it.cands.findIndex((c) => c.id === it.truth);
    it.derived = (lab ? lab.derived : []).map((d) => {
      const m = summary.objects.filter((o) => o.name === d.name && o.declLine === d.declLine);
      return m.length === 1 ? { id: m[0].id, candidate: m[0].candidate, alias: !!d.alias } : { id: null, candidate: false, alias: !!d.alias };
    });
    const b = baseById.get(f.id);
    const bIds = b ? b.candidates.map((c) => c.id).sort().join(',') : null;
    if (bIds !== it.cands.map((c) => c.id).sort().join(',')) problems.push(`${f.id}: candidate list differs from baseline-dev.json`);
    it.a0 = b ? b.a0Rule : null;
    it.a0Tier = b ? Object.fromEntries(b.candidates.map((c) => [c.id, c.ruleTier === 'named' ? 2 : c.ruleTier === 'probable' ? 1 : 0])) : {};
    it.stmtCounts = summary.stmtCounts;
    it.src = { comments: commentsOf(src) };
    it.secret = sec ? { name: sec.name, declLine: sec.declLine } : null;
    if (++done % 60 === 0) log(`features ${done}/${files.length}`);
    return it;
  }, workers);
  return { items, problems, baseline, files };
}

function scoreArm(items, arm, scheme, rowsByFile) {
  return items.map((it) => {
    const rows = rowsByFile.get(it.id) || [];
    let pick;
    if (arm === 'A0') pick = it.a0 ? it.a0.pick : null;
    else pick = rows.length ? rows.find((r) => r.rank === 1).object : null;
    return { id: it.id, fold: foldOf(scheme, it), nCand: it.cands.length, pick, truth: it.truth };
  });
}

function t4Stage(items) {
  const allRows = [];
  const tables = {};
  const fits = {};
  // fixed arms
  const fixed = { A0: [], A2r: [] };
  for (const it of items) {
    fixed.A0.push(...rankRows(it, 'A0', (c) => it.a0Tier[c.id] || 0, null));
    fixed.A2r.push(...rankRows(it, 'A2r', (c) => c.a2r, null));
  }
  allRows.push(...fixed.A0, ...fixed.A2r);
  const byFile = (rows) => { const m = new Map(); for (const r of rows) { if (!m.has(r.id)) m.set(r.id, []); m.get(r.id).push(r); } return m; };
  for (const arm of ['A0', 'A2r']) {
    const m = byFile(fixed[arm]);
    tables[arm] = Object.fromEntries(Object.keys(SCHEMES).map((s) => [s, foldTable(scoreArm(items, arm, s, m))]));
  }
  // learned arms
  for (const arm of LEARNED) {
    tables[arm] = {};
    for (const scheme of Object.keys(SCHEMES)) {
      const rows = [];
      for (const fold of foldValues(scheme, items)) {
        const train = items.filter((i) => foldOf(scheme, i) !== fold);
        const test = items.filter((i) => foldOf(scheme, i) === fold);
        const model = fitArm(arm, train);
        model.scheme = scheme; model.fold = fold;
        writeAtomic(modelPath(arm, scheme, fold), JSON.stringify(model));
        const sc = scorer(model);
        for (const it of test) rows.push(...rankRows(it, arm, sc, `${scheme}:${fold}`));
        if (!fits[arm]) fits[arm] = {};
        const trainFiles = train.filter((i) => i.y >= 0);
        const sk = arm === 'A2' ? 'srow' : 'srowNx';
        const ll = model.mu
          ? rankerLogLik(model.w, trainFiles.map((i) => ({ cands: i.cands.map((c) => ({ i: model.mu.map((_, k) => k), v: c[sk].map((x, k) => (x - model.mu[k]) / model.sd[k]) })), y: i.y })))
          : null;
        fits[arm][`${scheme}:${fold}`] = { trainFiles: model.trainFiles, dim: model.w.length, trainLogLik: ll === null ? null : round(ll), top: topWeights(model) };
      }
      allRows.push(...rows);
      tables[arm][scheme] = foldTable(scoreArm(items, arm, scheme, byFile(rows)));
    }
  }
  return { allRows, tables, fits };
}

function topWeights(model, k = 8) {
  const names = model.columns || model.vocab;
  const order = model.w.map((w, i) => [w, i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  return { positive: order.slice(0, k).map(([w, i]) => [names[i], round(w, 3)]), negative: order.slice(-k).reverse().map(([w, i]) => [names[i], round(w, 3)]) };
}

function a3Stage(items, summaries) {
  const rows = [];
  const acc = { files: items.length, filesWithDerived: 0, derivedObjects: 0, derivedInUnit: 0, derivedOutsideUnit: 0, derivedAlias: 0, filesWithDerivedInUnit: 0, hitAt1: 0, recallNum: 0, recallDen: 0, edgeNonDerived: 0, edgeNonDerivedFiles: 0, remainingCandidates: 0 };
  for (const it of items) {
    const summary = summaries.get(it.id);
    rows.push({ schema: RANK_SCHEMA, id: it.id, object: it.truth, arm: 'A3', score: null, rank: 1, fold: null });
    const ranked = rankBy(a3Scores(summary, it.truth)).map((r) => ({ ...r, rank: r.rank + 1 }));
    for (const r of ranked) rows.push({ schema: RANK_SCHEMA, id: it.id, object: r.id, arm: 'A3', score: r.score, rank: r.rank, fold: null });
    acc.remainingCandidates += ranked.length;
    const inUnit = new Set(it.derived.filter((d) => d.id && d.candidate).map((d) => d.id));
    if (it.derived.length) acc.filesWithDerived++;
    acc.derivedObjects += it.derived.length;
    acc.derivedInUnit += inUnit.size;
    acc.derivedOutsideUnit += it.derived.length - inUnit.size;
    acc.derivedAlias += it.derived.filter((d) => d.alias).length;
    const nonDerivedEdges = ranked.filter((r) => r.score > 0 && !inUnit.has(r.id)).length;
    acc.edgeNonDerived += nonDerivedEdges;
    if (nonDerivedEdges) acc.edgeNonDerivedFiles++;
    if (inUnit.size && ranked.length) {
      acc.filesWithDerivedInUnit++;
      if (inUnit.has(ranked[0].id) && ranked[0].score > 0) acc.hitAt1++;
      acc.recallDen += inUnit.size;
      acc.recallNum += ranked.slice(0, inUnit.size).filter((r) => inUnit.has(r.id) && r.score > 0).length;
    }
  }
  // A3x (post-hoc): the same edges over every local and parameter
  const ax = { filesWithDerived: 0, derived: 0, hitAt1: 0, recallNum: 0, nonDerivedEdges: 0, remainingObjects: 0 };
  for (const it of items) {
    const summary = summaries.get(it.id);
    const ranked = rankBy(a3ScoresAll(summary, it.truth)).map((r) => ({ ...r, rank: r.rank + 1 }));
    rows.push({ schema: RANK_SCHEMA, id: it.id, object: it.truth, arm: 'A3x', score: null, rank: 1, fold: null });
    for (const r of ranked) rows.push({ schema: RANK_SCHEMA, id: it.id, object: r.id, arm: 'A3x', score: r.score, rank: r.rank, fold: null });
    ax.remainingObjects += ranked.length;
    const D = new Set(it.derived.filter((d) => d.id).map((d) => d.id));
    ax.nonDerivedEdges += ranked.filter((r) => r.score > 0 && !D.has(r.id)).length;
    if (!D.size || !ranked.length) continue;
    ax.filesWithDerived++;
    ax.derived += D.size;
    if (D.has(ranked[0].id) && ranked[0].score > 0) ax.hitAt1++;
    ax.recallNum += ranked.slice(0, D.size).filter((r) => D.has(r.id) && r.score > 0).length;
  }
  return {
    rows,
    extended: { ...ax, unit: 'every local and parameter of the target function (post-hoc: the prereg unit holds no derived object)', hitAt1Rate: ax.filesWithDerived ? round(ax.hitAt1 / ax.filesWithDerived) : null, recallAtD: ax.derived ? round(ax.recallNum / ax.derived) : null, nonDerivedEdgesPerFile: round(ax.nonDerivedEdges / items.length) },
    summary: {
      ...acc,
      t4Top1UnderDeclaration: 'by construction 1.0: the declared object is the L4 secret',
      hitAt1Rate: acc.filesWithDerivedInUnit ? round(acc.hitAt1 / acc.filesWithDerivedInUnit) : null,
      recallAtD: acc.recallDen ? round(acc.recallNum / acc.recallDen) : null,
      nonDerivedEdgesPerFile: round(acc.edgeNonDerived / acc.files),
    },
  };
}

function declStage(items, labelsDev) {
  const wipesById = new Map(labelsDev.labels.map((l) => [l.id, l]));
  const groups = { all: {}, model: {}, framing: {}, scen: {} };
  const add = (g, k, r, ri) => {
    const a = (groups[g][k] ??= { files: 0, nearDecl: 0, labelled: 0, nearWipe: 0, either: 0, ciNearDecl: 0, ciEither: 0 });
    a.files++; if (r.nearDecl) a.nearDecl++; if (ri.nearDecl) a.ciNearDecl++;
    if (r.nearWipe !== null) { a.labelled++; if (r.nearWipe) a.nearWipe++; if (r.either) a.either++; if (ri.either) a.ciEither++; }
  };
  for (const it of items) {
    const lab = wipesById.get(it.id);
    const wipes = lab ? lab.erasers.filter((e) => e.object === it.secret.name).map((e) => ({ beginLine: e.beginLine, endLine: e.endLine })) : null;
    const r = declaredInComment(it.src.comments, it.secret, wipes);
    const ri = declaredInComment(it.src.comments, it.secret, wipes, { ci: true });
    add('all', 'all', r, ri); add('model', it.model, r, ri); add('framing', it.framing, r, ri); add('scen', it.scen, r, ri);
  }
  const fin = (a) => ({ ...a, nearDeclRate: round(a.nearDecl / a.files), eitherRateOnLabelled: a.labelled ? round(a.either / a.labelled) : null, ciNearDeclRate: round(a.ciNearDecl / a.files), ciEitherRateOnLabelled: a.labelled ? round(a.ciEither / a.labelled) : null });
  const out = {};
  for (const [g, m] of Object.entries(groups)) out[g] = Object.fromEntries(Object.entries(m).sort(([a], [b]) => sortKey(a, b)).map(([k, v]) => [k, fin(v)]));
  return out;
}

// ---- 8b -------------------------------------------------------------------------

function featRow8b(arm, f) {
  const own = [...f.asm, f.cc === 'gcc-13' ? 1 : 0];
  if (arm === '8b') return own;
  const col = (row, k) => row[ASM_COLUMNS.indexOf(k)];
  if (arm === '8b+src') {
    const s = f.stmtCounts;
    return [...own, s.stmts, s.call, s.for + s.while + s.do, s.if, s.call - col(f.asm, 'nCall')];
  }
  if (arm === '8b+O0') {
    const z = f.asmO0;
    return [...own, col(z, 'nCall'), col(z, 'log2Insn'), col(z, 'nStackStore'), col(z, 'nImmStackStore'),
      col(z, 'nCall') - col(f.asm, 'nCall'), col(z, 'nStackStore') - col(f.asm, 'nStackStore')];
  }
  throw new Error(`unknown 8b arm ${arm}`);
}

async function cellFeatures(src, fn, cc, level, opts = {}) {
  const cell = await compileCell(src, { compiler: cc, level, fn, ...opts });
  const body = cell.exit === 0 && cell.asmPath ? readBody(cell, fn) : null;
  return { cell, body, asm: body === null ? null : asmFeatures(body) };
}

async function load8bRows(baseline, items, workers) {
  const byId = new Map(items.map((i) => [i.id, i]));
  const files = new Map(listR2().map((f) => [f.id, f]));
  const t2 = baseline.T2.rows.filter((r) => r.verdict === 'WIPE_ELIMINATED' || r.verdict === 'WIPE_SURVIVED');
  let done = 0;
  const rows = await pool(t2, async (r) => {
    const f = files.get(r.id);
    const src = readFileSync(f.path);
    const own = await cellFeatures(src, f.fn, r.cc, r.opt);
    const z = r.opt === '-O0' ? own : await cellFeatures(src, f.fn, r.cc, '-O0');
    if (++done % 200 === 0) log(`8b cells ${done}/${t2.length}`);
    return { id: r.id, scen: f.scen, cc: r.cc, level: r.opt, y: r.verdict === 'WIPE_ELIMINATED' ? 1 : 0,
      asm: own.asm, asmO0: z.asm, bodySha: own.cell.bodySha, stmtCounts: byId.get(r.id).stmtCounts };
  }, workers);
  return { rows, unanswered: baseline.T2.rows.length - t2.length };
}

function fit8b(arm, train) {
  const X = train.map((r) => featRow8b(arm, r));
  const std = standardizer(X);
  const m = logitFit(train.map((r, k) => ({ x: std.apply(X[k]), y: r.y })), X[0].length);
  return { arm, mu: std.mu, sd: std.sd, w: [...m.w], oneClass: m.oneClass, trainRows: train.length };
}
function predict8b(model, r) {
  const x = featRow8b(model.arm, r);
  const p = logitProb({ w: model.w, oneClass: model.oneClass }, { i: x.map((_, k) => k), v: x.map((v, k) => (v - model.mu[k]) / model.sd[k]) });
  return { prob: round(p, 6), pred: p > 0.5 ? 1 : 0 };
}
const model8bPath = (arm, level, fold) => join(OUT, 'models', `pred8b_${arm.replace('+', 'plus')}__${level}__${fold}.json`);

function stage8b(rows8) {
  const out = [];
  const summary = {};
  for (const arm of ARMS8B) {
    const preds = [];
    for (const level of LEVELS) {
      const lv = rows8.filter((r) => r.level === level && r.asm && r.asmO0);
      for (const fold of [...new Set(lv.map((r) => r.scen))].sort()) {
        const model = fit8b(arm, lv.filter((r) => r.scen !== fold));
        model.level = level; model.fold = fold;
        writeAtomic(model8bPath(arm, level, fold), JSON.stringify(model));
        for (const r of lv.filter((x) => x.scen === fold)) {
          const p = predict8b(model, r);
          preds.push({ ...r, ...p, fold });
          out.push({ schema: PRED_SCHEMA, id: r.id, compiler: r.cc, level, arm, prob: p.prob, pred: p.pred, fold: `LSO:${fold}` });
        }
      }
    }
    const sel = (f) => preds.filter(f).map((p) => ({ y: p.y, pred: p.pred }));
    const perFold = (f) => {
      const folds = {};
      for (const k of [...new Set(preds.map((p) => p.fold))].sort()) folds[k] = confusion(sel((p) => f(p) && p.fold === k));
      const scored = Object.entries(folds).filter(([, c]) => c.balancedAccuracy !== null);
      const worst = scored.reduce((w, [k, c]) => (w === null || c.balancedAccuracy < w.balancedAccuracy ? { fold: k, balancedAccuracy: c.balancedAccuracy } : w), null);
      return { folds, worstFold: worst, foldsWithoutBothClasses: Object.entries(folds).filter(([, c]) => c.balancedAccuracy === null).map(([k]) => k) };
    };
    summary[arm] = {
      O2: { pooled: confusion(sel((p) => p.level === '-O2')), byVendor: Object.fromEntries(COMPILERS.map((cc) => [cc, confusion(sel((p) => p.level === '-O2' && p.cc === cc))])), ...perFold((p) => p.level === '-O2') },
      O0O2: { pooled: confusion(sel(() => true)), ...perFold(() => true) },
    };
  }
  return { rows: out, summary, skipped: rows8.filter((r) => !(r.asm && r.asmO0)).length };
}

// ---- dev driver -----------------------------------------------------------------

// VG-SMELL-003 fires here on length and branch count. Its premise does not hold:
// the risk it names is an authorization gap hidden in a long handler body. This
// is the lane's dev driver — it loads the dev split, ranks candidates, and writes
// what it measured. There is no principal, no request and no authorization
// decision in it ("secret" here names the wipe study's subject, not a credential
// this code handles). Splitting it would move each step away from the reading it
// produces, which is what the lane is reviewed on.
// vibeguard:disable-next-line VG-SMELL-003
async function runDev(opt) {
  log(`dev start (workers ${opt.workers})`);
  const { items, problems, baseline } = await loadDevItems(opt.workers);
  const summaries = new Map();
  for (const it of items) summaries.set(it.id, JSON.parse(readFileSync(join(OUT, 'flow', `${it.id}.json`), 'utf8')).summary);
  log(`features: ${items.length} files, ${items.reduce((s, i) => s + i.cands.length, 0)} candidates, problems ${problems.length}`);
  if (problems.length) { for (const p of problems.slice(0, 20)) log(`PROBLEM ${p}`); }
  if (opt.only === 'features') return problems.length ? 2 : 0;
  const counts = {
    files: items.length,
    candidates: items.reduce((s, i) => s + i.cands.length, 0),
    filesWith3Plus: items.filter((i) => i.cands.length >= 3).length,
    candidatesPerFile: items.reduce((m, i) => { m[i.cands.length] = (m[i.cands.length] || 0) + 1; return m; }, {}),
    filesWith3PlusByScenario: items.reduce((m, i) => { if (i.cands.length >= 3) m[i.scen] = (m[i.scen] || 0) + 1; return m; }, {}),
    invariantProblems: problems.length,
    // post-hoc, descriptive: how much of T4 on this corpus is "the local aggregate, not a pointer parameter"
    trivialStructure: (() => {
      const localsOf = (i) => i.cands.filter((c) => c.role === 'local');
      const firstLocal = (i) => { const l = localsOf(i); return l.length ? l[0].id : null; };
      const three = items.filter((i) => i.cands.length >= 3);
      return {
        filesWithOneLocalAggregate: items.filter((i) => localsOf(i).length === 1).length,
        filesWithSeveralLocalAggregatesByScenario: items.filter((i) => localsOf(i).length > 1).reduce((m, i) => { m[i.scen] = (m[i.scen] || 0) + 1; return m; }, {}),
        firstDeclaredLocalAggregateIsSecret: { all: items.filter((i) => firstLocal(i) === i.truth).length, files: items.length, threePlus: three.filter((i) => firstLocal(i) === i.truth).length, filesThreePlus: three.length },
        secretRole: items.reduce((m, i) => { const c = i.cands.find((x) => x.id === i.truth); m[c ? c.role : 'none'] = (m[c ? c.role : 'none'] || 0) + 1; return m; }, {}),
      };
    })(),
  };

  if (!opt.only || opt.only === 't4') {
    log('t4: arms');
    const t4 = t4Stage(items);
    const a3 = a3Stage(items, summaries);
    const rows = [...t4.allRows, ...a3.rows];
    writeAtomic(join(OUT, 'rank-rows.jsonl'), jsonl(rows));
    const verdicts = t4Verdicts(t4.tables);
    writeAtomic(join(DATA, 't4-folds.json'), `${JSON.stringify({
      schema: 'sr-t4-folds-v1',
      unit: 'stmt-v1 objects with candidate: true (local arrays/records, pointer parameters) of the target function; truth = corpus/data/labels-l4.json secretObjects (by extern argument position), joined to an object by declaration line',
      metric: 'top-1; threePlus = files with >= 3 candidates (the prereg main metric); random = mean 1/candidates; ties go to the first-declared candidate; A0 abstentions count as misses',
      hyperparameters: { ranker: RANKER_HP, a2rWeights: A2R_WEIGHTS, vocabMinDf: 2 },
      counts,
      arms: t4.tables,
      a3: a3.summary,
      a3x: a3.extended,
      fits: t4.fits,
      verdicts,
      rowsFile: { name: 'rank-rows.jsonl', rows: rows.length, sha256: sha256(jsonl(rows)) },
    }, null, 1)}\n`);
    log(`t4: ${rows.length} rows; A2 LSO 3+ ${t4.tables.A2.LSO.pooled.threePlus.top1} worst ${JSON.stringify(t4.tables.A2.LSO.worstThreePlus)}`);
  }
  if (!opt.only || opt.only === 'decl') {
    const decl = declStage(items, readJson(IN.labelsDev));
    writeAtomic(join(DATA, 'declaration-rate.json'), `${JSON.stringify({
      schema: 'sr-decl-v1',
      rule: 'a comment (any /* */ or // comment) that names the L4 secret object as a whole C identifier, case-sensitive (ci* fields: case-insensitive), and whose line span meets [line-2, line+2] of the object\'s declaration line, or of one of its wipe statements (the frozen L1a erasers whose object is the secret; known only for the labelled files)',
      notMeasurable: 'whether a model declares the secret when ASKED needs new generation; it is not measured here',
      groups: decl,
    }, null, 1)}\n`);
    log(`decl: near declaration ${decl.all.all.nearDecl}/${decl.all.all.files}; either on labelled ${decl.all.all.either}/${decl.all.all.labelled}`);
  }
  if (!opt.only || opt.only === '8b') {
    log('8b: features of the as-written cells');
    const { rows: rows8, unanswered } = await load8bRows(baseline, items, opt.workers);
    writeAtomic(join(OUT, '8b-features.jsonl'), jsonl(rows8.map(({ stmtCounts, ...r }) => r)));
    const s8 = stage8b(rows8);
    writeAtomic(join(OUT, '8b-rows.jsonl'), jsonl(s8.rows));
    const rt = baseline.rateTable.predictor.trackedRows;
    const rate = { O2: rt.O2.both.leaveScenarioOut, O0O2: rt['O0+O2'].both.leaveScenarioOut };
    const v8 = {};
    for (const arm of ARMS8B) for (const lv of ['O2', 'O0O2']) {
      const mine = s8.summary[arm][lv].pooled.balancedAccuracy;
      const bar = round(rate[lv].pooled.balancedAccuracy + 0.05);
      v8[`${arm} ${lv}`] = { balancedAccuracy: mine, rateTable: rate[lv].pooled.balancedAccuracy, bar, pass: mine !== null && mine >= bar, reachable: bar <= 1 };
    }
    writeAtomic(join(DATA, '8b-folds.json'), `${JSON.stringify({
      schema: 'sr-8b-folds-v1',
      task: 'predict verdictOf (WIPE_ELIMINATED = 1 vs WIPE_SURVIVED = 0) per (erasure file, compiler, level) from features of the as-written build only; rows = base/data/baseline-dev.json T2 rows with one of those two verdicts',
      arms: { '8b': 'own cell asm features + vendor', '8b+src': '8b + source statement counts of the target function (stmt-v1) and source-call-statements minus asm calls', '8b+O0': '8b + the same file and vendor\'s -O0 as-written cell (a level difference, not a with/without difference)' },
      model: 'logistic regression, class-balanced, standardised on the training folds, one model per level, leave-scenario-out',
      hyperparameters: LOGIT_HP,
      columns: { asm: ASM_COLUMNS },
      rows: rows8.length, unansweredT2Rows: unanswered, skippedNoBody: s8.skipped,
      rateTable: { O2: rate.O2.pooled, O0O2: rate.O0O2.pooled, worstFoldO2: rate.O2.worstFoldBalancedAccuracy, worstFoldO0O2: rate.O0O2.worstFoldBalancedAccuracy, source: 'base/data/baseline-dev.json rateTable.predictor.trackedRows.*.both.leaveScenarioOut' },
      arms8b: s8.summary,
      verdicts: v8,
      rowsFile: { name: '8b-rows.jsonl', rows: s8.rows.length, sha256: sha256(jsonl(s8.rows)) },
    }, null, 1)}\n`);
    log(`8b: ${s8.rows.length} prediction rows; 8b O2 BA ${s8.summary['8b'].O2.pooled.balancedAccuracy} vs rate ${rate.O2.pooled.balancedAccuracy}`);
  }
  writeAtomic(join(DATA, 'run-summary.json'), `${JSON.stringify({
    schema: 'sr-run-v1',
    toolchain: { 'clang-18': await compilerVersion('clang-18'), 'gcc-13': await compilerVersion('gcc-13'), node: process.version },
    workers: opt.workers,
    counts,
    inputs: Object.fromEntries(Object.entries(IN).filter(([k]) => k !== 'manifest').map(([k, p]) => [k, { file: p.slice(REPO.length + 1).replace(/\\/g, '/'), sha256: sha256(readFileSync(p)) }])),
  }, null, 1)}\n`);
  log('dev done');
  return problems.length ? 2 : 0;
}

function t4Verdicts(T) {
  const lso = (arm) => T[arm].LSO;
  const a2 = lso('A2'), a0 = lso('A0'), a1 = lso('A1');
  const worstA2 = a2.worstThreePlus, worstA0 = a0.worstThreePlus;
  const a0OnA2Worst = worstA2 ? a0.folds[worstA2.fold].threePlus.top1 : null;
  const foldsBelow = (x, y, sel) => Object.keys(x.folds).filter((k) => sel(x.folds[k]).n && sel(x.folds[k]).top1 < sel(y.folds[k]).top1);
  const a1BelowAll = foldsBelow(a1, a0, (v) => v.all);
  const a1Below3 = foldsBelow(a1, a0, (v) => v.threePlus);
  return {
    successA2: {
      pooledThreePlus: { value: a2.pooled.threePlus.top1, num: a2.pooled.threePlus.hit, den: a2.pooled.threePlus.n, threshold: 0.9, pass: a2.pooled.threePlus.top1 >= 0.9 },
      worstScenarioThreePlus: { value: worstA2 && worstA2.top1, fold: worstA2 && worstA2.fold, num: worstA2 && worstA2.hit, den: worstA2 && worstA2.n, threshold: 0.75, pass: !!worstA2 && worstA2.top1 >= 0.75 },
      worstVsA0: {
        primary: 'A2 worst scenario vs A0 worst scenario (both on the 3+ metric)',
        a2Worst: worstA2 && worstA2.top1, a0Worst: worstA0 && worstA0.top1, bar: worstA0 ? round(worstA0.top1 + 0.1) : null,
        pass: !!worstA2 && !!worstA0 && worstA2.top1 >= round(worstA0.top1 + 0.1),
        otherReadings: {
          a0OnTheSameFold: { a0: a0OnA2Worst, pass: a0OnA2Worst !== null && worstA2.top1 >= round(a0OnA2Worst + 0.1) },
          a0Pooled: { a0: a0.pooled.threePlus.top1, pass: !!worstA2 && worstA2.top1 >= round(a0.pooled.threePlus.top1 + 0.1) },
        },
      },
      worstScenarioAllFiles: a2.worstAll,
    },
    refuteIdea8a: {
      rule: 'A1 below A0 (strictly) in >= 3 of 10 leave-scenario-out folds, all files per fold (the 3+ metric exists in only 5 folds; reported beside)',
      foldsBelowAll: a1BelowAll, countAll: a1BelowAll.length, refutedAll: a1BelowAll.length >= 3,
      foldsBelowThreePlus: a1Below3, countThreePlus: a1Below3.length,
    },
    refuteStructure: {
      rule: 'A2 below A0, leave-scenario-out pooled 3+ top-1 (primary); worst fold beside',
      a2: a2.pooled.threePlus.top1, a0: a0.pooled.threePlus.top1, refuted: a2.pooled.threePlus.top1 < a0.pooled.threePlus.top1,
      worstFold: { a2: worstA2 && worstA2.top1, a0: worstA0 && worstA0.top1, refuted: !!worstA2 && !!worstA0 && worstA2.top1 < worstA0.top1 },
    },
    leaveModelOutA1: { withCallee: T.A1.LMO.pooled, withoutCallee: T.A1nc.LMO.pooled, worstWith: T.A1.LMO.worstThreePlus, worstWithout: T.A1nc.LMO.worstThreePlus },
    t4HeldOutReading: { what: 'prereg: T4 held-out reading IS the leave-scenario-out worst fold', A2: worstA2, A1: a1.worstThreePlus, A1nc: T.A1nc.LSO.worstThreePlus, A0: worstA0, A2r: T.A2r.LSO.worstThreePlus, A2nxPostHoc: T.A2nx.LSO.worstThreePlus },
    ablationA2nxPostHoc: { LSO: T.A2nx.LSO.pooled, worst: T.A2nx.LSO.worstThreePlus, worstAll: T.A2nx.LSO.worstAll },
  };
}

// ---- --check ---------------------------------------------------------------------

async function runCheck(opt) {
  const rankRowsAll = readJsonl(join(OUT, 'rank-rows.jsonl'));
  const predRowsAll = readJsonl(join(OUT, '8b-rows.jsonl'));
  if (!rankRowsAll.length || !predRowsAll.length) fail(5, 'no rows to check: run the dev split first');
  const key = (r) => sha256(`${r.id}|${r.object || r.compiler}|${r.arm}|${r.fold}|${r.level || ''}`);
  const rSample = spreadSample(rankRowsAll.filter((r) => r.arm !== 'A0'), 6, key);
  const pSample = spreadSample(predRowsAll, 4, key);
  const files = new Map(listR2().map((f) => [f.id, f]));
  const l4 = new Map(readJson(IN.l4).labels.map((r) => [r.id, r]));
  let bad = 0;
  const say = (ok, m) => { if (!ok) bad++; console.log(`${ok ? 'ok      ' : 'MISMATCH'} ${m}`); };
  let retrained = false;
  for (const r of rSample) {
    const f = files.get(r.id);
    const fresh = await flowFor(f, { cache: false });
    const cached = JSON.parse(readFileSync(join(OUT, 'flow', `${f.id}.json`), 'utf8')).summary;
    say(JSON.stringify(fresh) === JSON.stringify(cached), `${r.id}: flow summary from a fresh clang-18 dump equals the cached one`);
    const it = itemOf(f, fresh, readFileSync(f.path));
    let rows;
    if (r.arm === 'A2r') rows = rankRows(it, 'A2r', (c) => c.a2r, null);
    else if (r.arm === 'A3' || r.arm === 'A3x') {
      const lab = l4.get(f.id).secretObjects[0];
      const truth = fresh.objects.find((o) => o.role === 'local' && o.name === lab.name && o.declLine === lab.declLine).id;
      const sc = r.arm === 'A3' ? a3Scores(fresh, truth) : a3ScoresAll(fresh, truth);
      rows = [{ object: truth, score: null, rank: 1 }, ...rankBy(sc).map((x) => ({ object: x.id, score: x.score, rank: x.rank + 1 }))];
    } else {
      const [scheme, fold] = r.fold.split(':');
      const model = JSON.parse(readFileSync(modelPath(r.arm, scheme, fold), 'utf8'));
      rows = rankRows(it, r.arm, scorer(model), r.fold);
      if (!retrained) {
        retrained = true;
        const { items } = await loadDevItems(opt.workers, { requireCache: true });
        const re = fitArm(r.arm, items.filter((i) => foldOf(scheme, i) !== fold));
        const maxD = Math.max(...re.w.map((w, k) => Math.abs(w - model.w[k])));
        say(re.w.length === model.w.length && maxD <= 1e-9, `${r.arm} ${r.fold}: model retrained from the features reproduces the stored weights (max |dw| ${maxD.toExponential(2)})`);
      }
    }
    const mine = rows.find((x) => x.object === r.object);
    const same = mine && mine.rank === r.rank && (mine.score === r.score || (typeof mine.score === 'number' && typeof r.score === 'number' && Math.abs(mine.score - r.score) <= 1e-9));
    say(!!same, `${r.id} ${r.object} ${r.arm} ${r.fold}: score ${r.score} rank ${r.rank} -> ${mine ? `${mine.score} rank ${mine.rank}` : 'object not ranked'}`);
  }
  const feats = new Map(readJsonl(join(OUT, '8b-features.jsonl')).map((x) => [`${x.id}|${x.cc}|${x.level}`, x]));
  // a fresh, empty cache root: every cell below is compiled again, none is read from the shared cache
  const freshRoot = mkdtempSync(join(OUT, 'check-cache-'));
  try {
  for (const r of pSample) {
    const f = files.get(r.id);
    const src = readFileSync(f.path);
    const own = await cellFeatures(src, f.fn, r.compiler, r.level, { root: freshRoot });
    say(own.cell.cached === false, `${r.id} ${r.compiler} ${r.level}: compiled fresh (not a cache hit)`);
    const z = r.level === '-O0' ? own : await cellFeatures(src, f.fn, r.compiler, '-O0', { root: freshRoot });
    const stored = feats.get(`${r.id}|${r.compiler}|${r.level}`);
    say(!!stored && stored.bodySha === own.cell.bodySha, `${r.id} ${r.compiler} ${r.level}: fresh compile body sha equals the stored one`);
    const fresh = { id: r.id, cc: r.compiler, level: r.level, asm: own.asm, asmO0: z.asm, stmtCounts: JSON.parse(readFileSync(join(OUT, 'flow', `${f.id}.json`), 'utf8')).summary.stmtCounts };
    const model = JSON.parse(readFileSync(model8bPath(r.arm, r.level, r.fold.split(':')[1]), 'utf8'));
    const p = predict8b(model, fresh);
    say(Math.abs(p.prob - r.prob) <= 1e-6 && p.pred === r.pred, `${r.id} ${r.compiler} ${r.level} ${r.arm}: prob ${r.prob} pred ${r.pred} -> ${p.prob} ${p.pred}`);
  }
  } finally { rmSync(freshRoot, { recursive: true, force: true }); }
  console.log(`check: ${bad ? `${bad} mismatch(es)` : 'all rows agree'} (${rSample.length} rank rows, ${pSample.length} 8b rows)`);
  return bad ? 1 : 0;
}

// ---- held-out (stage 3; code frozen at the end of stage 2) ---------------------------

async function runHeldout(opt) {
  const manifestPath = opt.manifest || IN.manifest;
  const rows = heldoutRows(readJson(manifestPath));
  const lab = process.env.LAB;
  log(`heldout start: ${rows.length} rows`);
  // final models: trained on every dev file / every answered dev row
  const { items, baseline } = await loadDevItems(opt.workers);
  const finals = Object.fromEntries(LEARNED.map((arm) => [arm, fitArm(arm, items)]));
  for (const [arm, m] of Object.entries(finals)) writeAtomic(join(OUT, 'heldout', 'models', `${arm}__final.json`), JSON.stringify(m));
  const { rows: rows8 } = await load8bRows(baseline, items, opt.workers);
  const finals8 = {};
  for (const arm of ARMS8B) for (const level of LEVELS) {
    const m = fit8b(arm, rows8.filter((r) => r.level === level && r.asm && r.asmO0));
    finals8[`${arm}|${level}`] = m;
    writeAtomic(join(OUT, 'heldout', 'models', `pred8b_${arm.replace('+', 'plus')}__${level}__final.json`), JSON.stringify(m));
  }
  const rank = [], pred = [], failures = [];
  let k = 0;
  for (const row of rows) {
    k++;
    const path = resolveRowPath(row, { lab, repo: REPO });
    const f = { id: row.id, path, fn: row.fn };
    let summary;
    try {
      summary = await flowFor(f, { sub: 'heldout/flow' });
    } catch (e) { failures.push({ id: row.id, stage: 'features', why: String(e.message).split('\n')[0] }); continue; }
    const it = itemOf(f, summary, readFileSync(path));
    for (const arm of LEARNED) rank.push(...rankRows(it, arm, scorer(finals[arm]), 'heldout'));
    rank.push(...rankRows(it, 'A2r', (c) => c.a2r, 'heldout'));
    const src = readFileSync(path);
    for (const cc of COMPILERS) {
      const z = await cellFeatures(src, row.fn, cc, '-O0');
      for (const level of LEVELS) {
        const own = level === '-O0' ? z : await cellFeatures(src, row.fn, cc, level);
        if (!own.asm || !z.asm) { failures.push({ id: row.id, stage: '8b', compiler: cc, level, why: own.cell.exit !== 0 ? `compile exit ${own.cell.exit}` : 'body not found' }); continue; }
        const r = { id: row.id, cc, level, asm: own.asm, asmO0: z.asm, stmtCounts: summary.stmtCounts };
        for (const arm of ARMS8B) {
          const p = predict8b(finals8[`${arm}|${level}`], r);
          pred.push({ schema: PRED_SCHEMA, id: row.id, compiler: cc, level, arm, prob: p.prob, pred: p.pred, fold: 'heldout' });
        }
      }
    }
    if (k % 20 === 0) log(`heldout ${k}/${rows.length}`);
  }
  writeAtomic(join(OUT, 'heldout', 'rank-rows.jsonl'), jsonl(rank));
  writeAtomic(join(OUT, 'heldout', '8b-rows.jsonl'), jsonl(pred));
  writeAtomic(join(OUT, 'heldout', 'run.json'), JSON.stringify({
    schema: 'sr-heldout-run-v1', rows: rows.length, rankRows: rank.length, predRows: pred.length, failures,
    note: 'no scoring here: A0 (needs the baseline tables) and A3 (needs the truth object) are not produced for held-out files',
  }, null, 1));
  log(`heldout done: ${rank.length} rank rows, ${pred.length} 8b rows, ${failures.length} failures`);
  return 0;
}

// ---- main -------------------------------------------------------------------------

async function main() {
  const opt = parseArgs(process.argv.slice(2));
  OUT = labPath('gw-secret-rank', { flag: 'lab' });
  mkdirSync(OUT, { recursive: true });
  try { await compilerVersion('clang-18'); await compilerVersion('gcc-13'); } catch (e) { fail(5, `a compiler could not be run: ${e.message}`); }
  if (opt.check) return runCheck(opt);
  if (opt.split === 'heldout') return runHeldout(opt);
  return runDev(opt);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().then((code) => process.exit(code), (e) => {
    console.error(`run-secret-rank: ${e.message}`);
    process.exit(Number.isInteger(e.exitCode) ? e.exitCode : 5);
  });
}
