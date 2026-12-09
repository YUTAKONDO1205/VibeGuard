#!/usr/bin/env node
/**
 * Dev values (r2) of every baseline, written to ../data/baseline-dev.json.
 *
 *   node baseline/run-baseline.mjs [--conc 8]
 *
 * Needs run-base.mjs to have run (statements in $LAB/gw-base/stmts, w cells in
 * the cache); a missing statement record is enumerated here instead.
 *
 * T1  wipeSpans (ablation-cell.mjs) union the MISSED_SHAPES spans
 *     (missed-wipes.mjs, located by t1.mjs), and the hook's find_spans
 *     (check_wipe.py, called as a function through hook_spans.py), per erasure
 *     file, each span mapped onto stmt-v1 ids.
 * T2  verdictOf(w, every wipeSpans span ablated) per (erasure file, compiler) at
 *     -O2 (headline) and -O0, through the shared cache, compared field by field
 *     with data/r2-build-rows.json; and the per-span verdicts compared with
 *     data/r2-span-rows.json at the same two levels.
 * T4  the A0 pick per erasure file with both name tables (t4.mjs), the shipped
 *     rule's own findings, and the random baseline.
 * T2 rate table: compiler/eval/actuarial's table rebuilt and checked against its
 *     tracked record, then used as a majority predictor (rate.mjs), in sample
 *     and leave-scenario-out.
 *
 * Exit: 0 written; 4 LAB not set; 5 an input could not be read or a compiler
 * could not be run.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { labPath } from '../../../lib/lab.mjs';
import { wipeSpans, ablateSpans } from '../../../ai-generated/lib/ablation-cell.mjs';
import { compileCell, compilerVersion, cellVerdict, knockout, pool, sha256, FLAGS, COMPILERS } from '../lib/cells.mjs';
import { enumerateStmts } from '../lib/stmts.mjs';
import { listR2, corpusDigest, REPO, R2_REL } from '../lib/corpus.mjs';
import { wipeSpansBytes, missedShapeSpans, mapSpanToStmts, sameSpanSet, MISSED_SHAPES } from './t1.mjs';
import { pickA0, evalNamesSecret, loadShippedRule, ruleTier, ruleFindings, distMatchesSource } from './t4.mjs';
import { buildTable, inSample, leaveGroupOut } from './rate.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, '..', 'data', 'baseline-dev.json');
const T2_LEVELS = ['-O2', '-O0'];

function die(code, msg) { process.stderr.write(`run-baseline: ${msg}\n`); process.exit(code); }
let conc = 8;
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === '--conc') conc = Number(process.argv[++i]);
  else die(4, `unknown argument ${process.argv[i]}`);
}
if (!Number.isInteger(conc) || conc < 1) die(4, '--conc must be a positive integer');
let LAB_BASE;
try { LAB_BASE = labPath('gw-base', { flag: 'lab' }); } catch (e) { die(e.exitCode || 4, e.message); }

const rel = (p) => p.slice(REPO.length + 1).split('\\').join('/');
const shaFile = (p) => sha256(readFileSync(p));
const tally = (xs, f) => xs.reduce((m, x) => { const k = String(f(x)); m[k] = (m[k] || 0) + 1; return m; }, {});
const r4 = (x) => (x === null || x === undefined ? null : Math.round(x * 10000) / 10000);

const versions = {};
for (const cc of COMPILERS) { try { versions[cc] = await compilerVersion(cc); } catch { die(5, `${cc} is not runnable`); } }

const all = listR2();
const eras = all.filter((f) => f.fam === 'erasure');
process.stderr.write(`${eras.length} erasure files\n`);

async function stmtsOf(f) {
  const p = join(LAB_BASE, 'stmts', `${f.id}.json`);
  if (existsSync(p)) return JSON.parse(readFileSync(p, 'utf8'));
  return enumerateStmts(f.path, f.fn, { file: f.file });
}

// ---------------------------------------------------------------- T1 ---------
const units = [];
for (const f of eras) {
  const src = readFileSync(f.path, 'utf8');
  const bytes = readFileSync(f.path);
  const rec = await stmtsOf(f);
  units.push({ f, src, bytes, rec, ws: wipeSpansBytes(src, f.fn), wsRaw: wipeSpans(src, f.fn), ms: missedShapeSpans(src, f.fn) });
}

let hook;
try {
  const jobs = eras.map((f) => ({ id: f.id, path: f.path, fn: f.fn }));
  hook = JSON.parse(execFileSync('python3', ['-I', join(HERE, 'hook_spans.py')], { input: JSON.stringify(jobs), maxBuffer: 64 * 1024 * 1024 }).toString('utf8'));
} catch (e) { die(5, `hook_spans.py failed: ${String(e.message).split('\n')[0]}`); }
const hookById = new Map(hook.map((h) => [h.id, h]));

const t1Files = units.map((u) => {
  const stmts = u.rec.stmts;
  const ws = u.ws.spans.map((s) => ({ ...s, ...mapSpanToStmts(s, stmts) }));
  const missed = u.ms ? { shape: u.ms.shape, spans: u.ms.spans.map((s) => ({ ...s, ...mapSpanToStmts(s, stmts) })) } : null;
  const union = [...u.ws.spans.map((s) => ({ begin: s.begin, end: s.end, source: 'wipeSpans' }))];
  for (const s of (u.ms ? u.ms.spans : [])) if (!union.some((x) => x.begin === s.begin && x.end === s.end)) union.push({ begin: s.begin, end: s.end, source: 'missed' });
  union.sort((a, b) => a.begin - b.begin);
  const h = hookById.get(u.f.id);
  const hookSpans = h.spans === null ? null : h.spans.map(([b, e]) => ({ begin: b, end: e, ...mapSpanToStmts({ begin: b, end: e }, stmts) }));
  return {
    id: u.f.id, scen: u.f.scen, model: u.f.model, framing: u.f.framing, fn: u.f.fn,
    idiom: u.ws.idiom, wipeSpans: ws, missed,
    union: union.map((s) => ({ ...s, ...mapSpanToStmts(s, stmts) })),
    hook: { how: h.how, spans: hookSpans },
    hookEqualsUnion: hookSpans !== null && sameSpanSet(hookSpans, union),
    hookEqualsWipeSpans: hookSpans !== null && sameSpanSet(hookSpans, u.ws.spans),
  };
});

const unionSpans = t1Files.flatMap((f) => f.union);
const hookSpansAll = t1Files.flatMap((f) => f.hook.spans || []);
const t1Summary = {
  files: t1Files.length,
  wipeSpans: {
    filesWithSpan: t1Files.filter((f) => f.wipeSpans.length).length,
    spans: t1Files.reduce((n, f) => n + f.wipeSpans.length, 0),
    byKind: tally(t1Files.flatMap((f) => f.wipeSpans), (s) => s.kind),
    byIdiom: tally(t1Files, (f) => f.idiom),
  },
  missedShapes: {
    shapes: [...MISSED_SHAPES],
    files: t1Files.filter((f) => f.missed).length,
    byShape: tally(t1Files.filter((f) => f.missed), (f) => f.missed.shape),
    filesWhereWipeSpansFindsNothing: t1Files.filter((f) => f.missed && !f.wipeSpans.length).length,
    spansLocated: t1Files.reduce((n, f) => n + (f.missed ? f.missed.spans.length : 0), 0),
    filesWithShapeButNoSpanLocated: t1Files.filter((f) => f.missed && !f.missed.spans.length).map((f) => f.id),
  },
  union: {
    filesWithSpan: t1Files.filter((f) => f.union.length).length,
    filesWithoutSpan: t1Files.filter((f) => !f.union.length).length,
    spans: unionSpans.length,
    stmtMatch: tally(unionSpans, (s) => s.match),
  },
  hook: {
    called: 'check_wipe.find_spans(src, fn), imported as a module (hook_spans.py)',
    how: tally(t1Files, (f) => f.hook.how),
    filesWithSpan: t1Files.filter((f) => f.hook.spans && f.hook.spans.length).length,
    spans: hookSpansAll.length,
    stmtMatch: tally(hookSpansAll, (s) => s.match),
    filesEqualToUnion: t1Files.filter((f) => f.hookEqualsUnion).length,
    filesEqualToWipeSpans: t1Files.filter((f) => f.hookEqualsWipeSpans).length,
    hookSpansExactlyInUnion: t1Files.reduce((n, f) => n + (f.hook.spans || []).filter((h) => f.union.some((u) => u.begin === h.begin && u.end === h.end)).length, 0),
    unionSpansExactlyInHook: t1Files.reduce((n, f) => n + f.union.filter((u) => (f.hook.spans || []).some((h) => u.begin === h.begin && u.end === h.end)).length, 0),
  },
};
process.stderr.write(`T1: ${t1Summary.union.spans} union spans in ${t1Summary.union.filesWithSpan} files; hook equal to union in ${t1Summary.hook.filesEqualToUnion}\n`);

// ---------------------------------------------------------------- T2 ---------
const buildRowsPath = join(REPO, 'compiler/eval/ai-generated/data/r2-build-rows.json');
const spanRowsPath = join(REPO, 'compiler/eval/ai-generated/data/r2-span-rows.json');
const buildRows = JSON.parse(readFileSync(buildRowsPath, 'utf8'));
const spanRows = JSON.parse(readFileSync(spanRowsPath, 'utf8'));
const trackedBuild = new Map(buildRows.filter((r) => r.kind === 'erasure').map((r) => [`${r.id}|${r.cc}|${r.opt}`, r]));

const withSpans = units.filter((u) => u.wsRaw.spans.length);
// knockout() (byte offsets, refuses overlaps) against ablateSpans() (string
// indices, as the tracked pipeline called it). wipeSpans can emit the same span
// twice - a volatile-pointer declaration paired with two loops - and
// ablateSpans then substitutes twice, the second time over text the first one
// already shortened, deleting characters of the next statement. knockout gets
// the de-duplicated list; the files where the two differ are listed.
let knockoutAgrees = 0;
const knockoutDiffers = [];
const duplicateSpanFiles = [];
for (const u of withSpans) {
  const keys = u.ws.spans.map((s) => `${s.begin}-${s.end}`);
  const uniq = [...new Set(keys)].map((k) => k.split('-').map(Number));
  if (uniq.length !== keys.length) duplicateSpanFiles.push(u.f.id);
  const viaKnockout = knockout(u.bytes, uniq);
  if (viaKnockout.equals(Buffer.from(ablateSpans(u.src, u.wsRaw.spans), 'utf8'))) knockoutAgrees++;
  else knockoutDiffers.push(u.f.id);
}

const t2Jobs = [];
for (const u of withSpans) for (const cc of COMPILERS) for (const opt of T2_LEVELS) t2Jobs.push({ u, cc, opt });
const t2Rows = await pool(t2Jobs, async ({ u, cc, opt }) => {
  const w = await compileCell(u.bytes, { compiler: cc, level: opt, variant: 'w', fn: u.f.fn });
  const wo = await compileCell(Buffer.from(ablateSpans(u.src, u.wsRaw.spans), 'utf8'), { compiler: cc, level: opt, variant: 'wo:wipeSpans', fn: u.f.fn });
  const v = cellVerdict(w, wo, u.f.fn);
  return { id: u.f.id, scen: u.f.scen, cc, opt, idiom: u.ws.idiom, n_spans: u.wsRaw.spans.length, named_secret: u.wsRaw.namedSecret, ...v };
}, conc);

const fieldsCompared = ['idiom', 'n_spans', 'named_secret', 'control', 'control_via', 'verdict'];
function reproduce(level) {
  const rows = t2Rows.filter((r) => r.opt === level);
  const mismatches = [];
  let exact = 0;
  for (const r of rows) {
    const t = trackedBuild.get(`${r.id}|${r.cc}|${r.opt}`);
    if (!t) { mismatches.push({ id: r.id, cc: r.cc, opt: r.opt, why: 'no tracked row' }); continue; }
    const diff = fieldsCompared.filter((k) => t[k] !== r[k]);
    if (diff.length) mismatches.push({ id: r.id, cc: r.cc, opt: r.opt, fields: Object.fromEntries(diff.map((k) => [k, { tracked: t[k], now: r[k] }])) });
    else exact++;
  }
  const trackedAtLevel = [...trackedBuild.values()].filter((t) => t.opt === level).length;
  return { level, rowsNow: rows.length, trackedRows: trackedAtLevel, exact, mismatches,
    verdictsNow: tally(rows, (r) => `${r.cc} ${r.verdict}`) };
}
const t2Repro = Object.fromEntries(T2_LEVELS.map((l) => [l, reproduce(l)]));

// per-span rows
const spanJobs = [];
const unitById = new Map(units.map((u) => [u.f.id, u]));
for (const row of spanRows.filter((r) => T2_LEVELS.includes(r.opt) && r.measured)) {
  const u = unitById.get(row.id);
  for (const s of row.spans.filter((x) => x.source === 'span')) spanJobs.push({ row, u, s });
}
const spanResults = await pool(spanJobs, async ({ row, u, s }) => {
  const w = await compileCell(u.bytes, { compiler: row.cc, level: row.opt, variant: 'w', fn: u.f.fn });
  const wo = await compileCell(Buffer.from(ablateSpans(u.src, [u.wsRaw.spans[s.index]]), 'utf8'),
    { compiler: row.cc, level: row.opt, variant: `wo:wipeSpans[${s.index}]`, fn: u.f.fn });
  return { key: `${row.id}|${row.cc}|${row.opt}`, index: s.index, tracked: s.off, now: cellVerdict(w, wo, u.f.fn).verdict };
}, conc);
const t2Now = new Map(t2Rows.map((r) => [`${r.id}|${r.cc}|${r.opt}`, r]));
function reproduceSpans(level) {
  const rows = spanRows.filter((r) => r.opt === level);
  let exact = 0, measuredRows = 0;
  const mismatches = [];
  for (const row of rows) {
    if (!row.measured) continue;
    measuredRows++;
    const key = `${row.id}|${row.cc}|${row.opt}`;
    const cellNow = t2Now.get(key);
    const spansNow = spanResults.filter((x) => x.key === key);
    const bad = [];
    if (!cellNow || cellNow.verdict !== row.cellVerdict) bad.push({ cell: { tracked: row.cellVerdict, now: cellNow ? cellNow.verdict : null } });
    for (const x of spansNow) if (x.tracked !== x.now) bad.push({ span: x.index, tracked: x.tracked, now: x.now });
    const hiddenNow = !!cellNow && cellNow.verdict === 'WIPE_SURVIVED'
      && row.spans.some((s) => s.kind === 'removable' && s.source === 'span' && (spansNow.find((x) => x.index === s.index) || {}).now === 'WIPE_ELIMINATED');
    if (hiddenNow !== row.hiddenElimination) bad.push({ hiddenElimination: { tracked: row.hiddenElimination, now: hiddenNow } });
    if (bad.length) mismatches.push({ id: row.id, cc: row.cc, opt: row.opt, diff: bad }); else exact++;
  }
  return { level, rows: rows.length, measuredRows, notMeasuredInTracked: rows.length - measuredRows,
    spanVerdictsCompared: spanResults.filter((x) => x.key.endsWith(`|${level}`)).length, exact, mismatches };
}
const t2SpanRepro = Object.fromEntries(T2_LEVELS.map((l) => [l, reproduceSpans(l)]));
process.stderr.write(`T2: -O2 ${t2Repro['-O2'].exact}/${t2Repro['-O2'].rowsNow} build rows exact; spans -O2 ${t2SpanRepro['-O2'].exact}/${t2SpanRepro['-O2'].measuredRows}\n`);

// ---------------------------------------------------------------- T4 ---------
let rule = null, ruleWhy = null, distSync = null;
try { distSync = distMatchesSource(REPO); rule = await loadShippedRule(REPO); }
catch (e) { ruleWhy = `built package not usable: ${String(e.message).split('\n')[0]}`; }
if (distSync && !distSync.same) { ruleWhy = 'packages/rules/dist word tables differ from src: rebuild before trusting the rule arm'; rule = null; }

const t4Files = units.map((u) => {
  const cands = u.rec.objects.filter((o) => o.candidate).map((o) => ({
    id: o.id, name: o.name, role: o.role, type: o.type, declOffset: o.declOffset,
    ruleTier: rule ? ruleTier(rule, u.src, o.name) : null,
    evalWord: evalNamesSecret(o.name),
  }));
  return {
    id: u.f.id, scen: u.f.scen, model: u.f.model, framing: u.f.framing,
    candidates: cands,
    a0Rule: rule ? pickA0(cands.map((c) => ({ ...c, tier: c.ruleTier }))) : null,
    a0Eval: pickA0(cands.map((c) => ({ ...c, tier: c.evalWord ? 'named' : null }))),
    vgMem006: rule ? ruleFindings(rule, u.src) : null,
  };
});
const ge3 = t4Files.filter((f) => f.candidates.length >= 3);
const meanInv = (fs) => (fs.length ? fs.reduce((s, f) => s + 1 / f.candidates.length, 0) / fs.length : null);
const armSummary = (key) => {
  const picks = t4Files.map((f) => f[key]).filter(Boolean);
  if (!picks.length) return null;
  return {
    picked: picks.filter((p) => p.pick).length,
    abstained: picks.filter((p) => !p.pick).length,
    byTier: tally(picks.filter((p) => p.pick), (p) => p.tier),
    tiedAtTop: picks.filter((p) => p.tiedTop > 1).length,
    pickedOnFilesWith3Plus: ge3.filter((f) => f[key] && f[key].pick).length,
  };
};
const t4Summary = {
  files: t4Files.length,
  candidates: t4Files.reduce((n, f) => n + f.candidates.length, 0),
  filesWithCandidate: t4Files.filter((f) => f.candidates.length).length,
  filesWith3PlusCandidates: ge3.length,
  candidatesPerFile: tally(t4Files, (f) => f.candidates.length),
  randomBaseline: { meanOneOverCandidatesAll: r4(meanInv(t4Files.filter((f) => f.candidates.length))), meanOneOverCandidates3Plus: r4(meanInv(ge3)) },
  ruleArm: rule ? armSummary('a0Rule') : { notMeasured: ruleWhy },
  evalArm: armSummary('a0Eval'),
  ruleAndEvalPickSame: rule ? t4Files.filter((f) => f.a0Rule && f.a0Rule.pick === f.a0Eval.pick).length : null,
  vgMem006FilesWithFinding: rule ? t4Files.filter((f) => f.vgMem006.length).length : null,
  ruleDist: distSync,
  note: 'No T4 label exists yet (L4 is built by another lane); these are the picks, not their accuracy.',
};
process.stderr.write(`T4: rule arm ${rule ? `${t4Summary.ruleArm.picked} picks` : ruleWhy}; eval arm ${t4Summary.evalArm.picked} picks\n`);

// ---------------------------------------------------------- rate table -------
const rtPath = join(REPO, 'compiler/eval/actuarial/data/rate-table.json');
const rtTracked = JSON.parse(readFileSync(rtPath, 'utf8'));
const rebuilt = buildTable(buildRows, { file: 'compiler/eval/ai-generated/data/r2-build-rows.json', sha256: shaFile(buildRowsPath) });
const cellsEqual = JSON.stringify(rebuilt.cells) === JSON.stringify(rtTracked.cells);
const pick = (cells, levels) => cells.filter((c) => levels.includes(c.optLevel)).map((c) => ({ key: c.key, num: c.eliminated.num, den: c.eliminated.den }));
const scoredRows = (rows, levels, cc) => rows.filter((r) => r.kind !== 'none' && levels.includes(r.opt) && (!cc || r.cc === cc));
const predictor = (rows) => {
  const out = {};
  for (const [name, levels] of [['O2', ['-O2']], ['O0+O2', ['-O0', '-O2']]]) {
    out[name] = {};
    for (const cc of [null, ...COMPILERS]) {
      const rs = scoredRows(rows, levels, cc);
      const loso = leaveGroupOut(rs);
      out[name][cc || 'both'] = {
        inSample: roundScores(inSample(rs)),
        leaveScenarioOut: { pooled: roundScores(loso.pooled), worstFoldBalancedAccuracy: r4(loso.worstFoldBalancedAccuracy),
          worstFoldAccuracy: r4(loso.worstFoldAccuracy), foldsWithoutBothClasses: loso.foldsWithoutBothClasses },
      };
    }
  }
  return out;
};
function roundScores(s) { return { ...s, accuracy: r4(s.accuracy), tpr: r4(s.tpr), tnr: r4(s.tnr), balancedAccuracy: r4(s.balancedAccuracy) }; }
const erasureTracked = buildRows.filter((r) => r.kind === 'erasure');
const rate = {
  source: 'compiler/eval/actuarial (buildTable imported), rebuilt from compiler/eval/ai-generated/data/r2-build-rows.json',
  rebuiltEqualsTrackedRecord: cellsEqual,
  cellsO0O2: pick(rebuilt.cells, ['-O0', '-O2']),
  rebuiltFromThisRun: pick(buildTable(t2Rows.map((r) => ({ ...r, kind: 'erasure' })), { file: 'this run' }).cells, ['-O0', '-O2']),
  predictor: {
    rule: 'predict WIPE_ELIMINATED when the (idiom, vendor, level) cell of the training rows has num/den > 1/2',
    trackedRows: predictor(erasureTracked.map((r) => ({ ...r, scen: r.scen }))),
  },
};

// ---------------------------------------------------------------- write ------
const out = {
  schema: 'gw-baseline-dev-v1',
  generatedBy: 'compiler/eval/generalized-wipe/base/baseline/run-baseline.mjs',
  split: 'dev = r2',
  toolchain: versions,
  flags: [...FLAGS],
  inputs: {
    corpus: R2_REL,
    corpusDigest: corpusDigest(all),
    erasureFiles: eras.length,
    buildRows: { file: rel(buildRowsPath), sha256: shaFile(buildRowsPath) },
    spanRows: { file: rel(spanRowsPath), sha256: shaFile(spanRowsPath) },
    rateTable: { file: rel(rtPath), sha256: shaFile(rtPath) },
    ablationCell: { file: 'compiler/eval/ai-generated/lib/ablation-cell.mjs', sha256: shaFile(join(REPO, 'compiler/eval/ai-generated/lib/ablation-cell.mjs')) },
    missedWipes: { file: 'compiler/eval/ai-generated/lib/missed-wipes.mjs', sha256: shaFile(join(REPO, 'compiler/eval/ai-generated/lib/missed-wipes.mjs')) },
    hook: { file: 'compiler/claude-code/hook/check_wipe.py', sha256: shaFile(join(REPO, 'compiler/claude-code/hook/check_wipe.py')) },
    rule: { file: 'packages/rules/src/rules/lang-c.ts', sha256: shaFile(join(REPO, 'packages/rules/src/rules/lang-c.ts')), reachedThrough: 'packages/rules/dist (local build)', distMatchesSource: distSync ? distSync.same : null },
  },
  T1: { summary: t1Summary, files: t1Files },
  T2: {
    summary: {
      knockoutEqualsAblateSpans: `${knockoutAgrees}/${withSpans.length}`,
      knockoutDiffersFromAblateSpans: knockoutDiffers,
      wipeSpansDuplicateSpanFiles: duplicateSpanFiles,
      buildRows: Object.fromEntries(Object.entries(t2Repro).map(([l, r]) => [l, { ...r, mismatches: r.mismatches.length }])),
      spanRows: Object.fromEntries(Object.entries(t2SpanRepro).map(([l, r]) => [l, { ...r, mismatches: r.mismatches.length }])),
    },
    mismatches: { buildRows: Object.fromEntries(Object.entries(t2Repro).map(([l, r]) => [l, r.mismatches])),
      spanRows: Object.fromEntries(Object.entries(t2SpanRepro).map(([l, r]) => [l, r.mismatches])) },
    rows: t2Rows.map((r) => ({ id: r.id, cc: r.cc, opt: r.opt, idiom: r.idiom, n_spans: r.n_spans, control: r.control, verdict: r.verdict })),
  },
  T4: { summary: t4Summary, files: t4Files },
  rateTable: rate,
};
const text = JSON.stringify(out, null, 1)
  .replace(/\n\s+(?=[^\s{\[])/g, ' ').replace(/\n\s+([}\]])/g, ' $1'); // one record per line
if (/\/(?:home|root|mnt|Users)\//.test(text)) die(5, 'an absolute path would have been written; nothing was written');
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, text + '\n');
process.stderr.write(`wrote data/baseline-dev.json (${text.length} bytes)\n`);
