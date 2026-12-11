#!/usr/bin/env node
/**
 * Every baseline, on dev (tracked: ../data/baseline-dev.json) or on held-out
 * (lab only: $LAB/gw-base/baseline-heldout.json, never tracked).
 *
 *   node baseline/run-baseline.mjs [--conc 8]                  # dev: write data/baseline-dev.json
 *        [--l3 <truth.json>] [--out <file>]                   #   (--out: write there instead)
 *   node baseline/run-baseline.mjs --check [--conc 8]          # dev: recompute, compare, write nothing
 *   node baseline/run-baseline.mjs --split heldout --conc 8    # held-out (stage 3; the main agent runs it)
 *        [--manifest <corpus-v1.json>] [--l3 <truth.json>] [--out <file>]
 *
 * dev needs run-base.mjs to have run (statements in $LAB/gw-base/stmts, w cells
 * in the cache); a missing statement record is enumerated here instead.
 *
 * T1  wipeSpans (ablation-cell.mjs) union the MISSED_SHAPES spans
 *     (missed-wipes.mjs, located by t1.mjs), and the hook's find_spans
 *     (check_wipe.py, called as a function through hook_spans.py), per file,
 *     each span mapped onto stmt-v1 ids.
 * T2  verdictOf(w, every wipeSpans span ablated) per (file with a span, compiler)
 *     at -O2 (headline) and -O0, through the shared cache. dev: compared field
 *     by field with data/r2-build-rows.json, and the per-span verdicts with
 *     data/r2-span-rows.json at the same two levels.
 * T4  the A0 pick per file with both name tables (t4.mjs), the shipped rule's
 *     own findings, and the random baseline.
 * T2 rate table: compiler/eval/actuarial's table rebuilt and checked against its
 *     tracked record. dev: used as a majority predictor (rate.mjs), in sample and
 *     leave-scenario-out. held-out: the table built from the dev rows predicts
 *     every held-out (file, compiler, level) cell.
 * T3  VG-MEM-006 (the built rule) and the hook's check() (through hook_t3.py)
 *     on the L3 plants and their unplanted originals (t3.mjs).
 *
 * Inputs by split:
 *   dev      r2 (base/lib/corpus.mjs listR2), erasure files; L3 truth
 *            $LAB/gw-corpus/l3/truth.json (or --l3)
 *   heldout  corpus/data/corpus-manifest.json rows of split "heldout" (or
 *            --manifest), of which only id, path, pathBase, fn, sha256 are read;
 *            statements enumerated here (enumerateStmts); L3 truth
 *            $LAB/gw-corpus/l3-heldout/truth.json (or --l3). Paths under
 *            gw-corpus/ resolve under LAB.
 *
 * Exit: 0 written, or --check held; 2 written, but a problem was recorded (a
 * held-out source whose sha256 differs from its manifest or truth row, a file
 * that could not be read or enumerated for a reason other than "clang refuses
 * it", a hook failure); the problems are printed and kept in the output;
 * 4 a bad argument or LAB not set; 5 an input could not be read, a compiler
 * could not be run, an absolute path would have been written (nothing
 * written), or --check found a difference (each printed as MISMATCH).
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { labPath } from '../../../lib/lab.mjs';
import { wipeSpans, ablateSpans } from '../../../ai-generated/lib/ablation-cell.mjs';
import { compileCell, compilerVersion, cellVerdict, knockout, pool, sha256, FLAGS, COMPILERS } from '../lib/cells.mjs';
import { enumerateStmts } from '../lib/stmts.mjs';
import { listR2, corpusDigest, REPO, R2_REL } from '../lib/corpus.mjs';
import { wipeSpansBytes, missedShapeSpans, mapSpanToStmts, sameSpanSet, MISSED_SHAPES } from './t1.mjs';
import { pickA0, evalNamesSecret, loadShippedRule, ruleTier, ruleFindings, distMatchesSource } from './t4.mjs';
import { buildTable, inSample, leaveGroupOut, majorityTable, tableCells, predictCell } from './rate.mjs';
import { parseArgs, selectHeldoutRows, resolveRel, recordedPath, heldoutOutAllowed, scrubPaths } from './heldout.mjs';
import { readT3Truth, hookDecision, lineRangeOf, ruleDecision, summariseT3 } from './t3.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const GW = resolve(HERE, '..', '..');
const OUT = join(HERE, '..', 'data', 'baseline-dev.json');
const DEFAULT_MANIFEST = join(GW, 'corpus', 'data', 'corpus-manifest.json');
const T2_LEVELS = ['-O2', '-O0'];
const HOOK_OPT = '-O2'; // check_wipe.py's own default level, and the deployed hook's

function die(code, msg) { process.stderr.write(`run-baseline: ${msg}\n`); process.exit(code); }
let args;
try { args = parseArgs(process.argv.slice(2)); } catch (e) { die(e.exitCode || 4, e.message); }
const conc = args.conc;
let LAB_BASE;
try { LAB_BASE = labPath('gw-base', { flag: 'lab' }); } catch (e) { die(e.exitCode || 4, e.message); }
const LAB_ROOT = LAB_BASE.replace(/\/gw-base$/, '');

const rel = (p) => p.slice(REPO.length + 1).split('\\').join('/');
const shaFile = (p) => sha256(readFileSync(p));
const tally = (xs, f) => xs.reduce((m, x) => { const k = String(f(x)); m[k] = (m[k] || 0) + 1; return m; }, {});
const r4 = (x) => (x === null || x === undefined ? null : Math.round(x * 10000) / 10000);
// The first line of an error, with lab and repository paths made relative and
// any other absolute path masked: it may be recorded in an output.
const firstLine = (e) => scrubPaths(String((e && e.message) || e).split(/\r?\n/)[0], [LAB_ROOT, REPO]);
const recorded = (abs) => recordedPath(abs, { repo: REPO, lab: LAB_ROOT });

const versions = {};
for (const cc of COMPILERS) { try { versions[cc] = await compilerVersion(cc); } catch { die(5, `${cc} is not runnable`); } }

// The shipped rule, from the built package, guarded by the dist-vs-src check (T4 and T3).
let rule = null, ruleWhy = null, distSync = null;
try { distSync = distMatchesSource(REPO); rule = await loadShippedRule(REPO); }
catch (e) { ruleWhy = `built package not usable: ${firstLine(e)}`; }
if (distSync && !distSync.same) { ruleWhy = 'packages/rules/dist word tables differ from src: rebuild before trusting the rule arm'; rule = null; }

// ---------------------------------------------------------------- shared -----

function hookSpans(jobs) {
  try {
    return JSON.parse(execFileSync('python3', ['-I', join(HERE, 'hook_spans.py')], { input: JSON.stringify(jobs), maxBuffer: 64 * 1024 * 1024 }).toString('utf8'));
  } catch (e) { return die(5, `hook_spans.py failed: ${String(e.message).split('\n')[0]}`); }
}

function t1Row(u, h, meta) {
  const stmts = u.rec.stmts;
  const ws = u.ws.spans.map((s) => ({ ...s, ...mapSpanToStmts(s, stmts) }));
  const missed = u.ms ? { shape: u.ms.shape, spans: u.ms.spans.map((s) => ({ ...s, ...mapSpanToStmts(s, stmts) })) } : null;
  const union = [...u.ws.spans.map((s) => ({ begin: s.begin, end: s.end, source: 'wipeSpans' }))];
  for (const s of (u.ms ? u.ms.spans : [])) if (!union.some((x) => x.begin === s.begin && x.end === s.end)) union.push({ begin: s.begin, end: s.end, source: 'missed' });
  union.sort((a, b) => a.begin - b.begin);
  const hookSpansNow = h.spans === null ? null : h.spans.map(([b, e]) => ({ begin: b, end: e, ...mapSpanToStmts({ begin: b, end: e }, stmts) }));
  return {
    id: u.f.id, ...meta, fn: u.f.fn,
    idiom: u.ws.idiom, wipeSpans: ws, missed,
    union: union.map((s) => ({ ...s, ...mapSpanToStmts(s, stmts) })),
    hook: { how: h.how, spans: hookSpansNow },
    hookEqualsUnion: hookSpansNow !== null && sameSpanSet(hookSpansNow, union),
    hookEqualsWipeSpans: hookSpansNow !== null && sameSpanSet(hookSpansNow, u.ws.spans),
  };
}

function t1SummaryOf(t1Files) {
  const unionSpans = t1Files.flatMap((f) => f.union);
  const hookSpansAll = t1Files.flatMap((f) => f.hook.spans || []);
  return {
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
}

/**
 * knockout() (byte offsets, refuses overlaps) against ablateSpans() (string
 * indices, as the tracked pipeline called it). wipeSpans can emit the same span
 * twice - a volatile-pointer declaration paired with two loops - and
 * ablateSpans then substitutes twice, the second time over text the first one
 * already shortened, deleting characters of the next statement. knockout gets
 * the de-duplicated list; the files where the two differ are listed.
 */
function knockoutVsAblate(withSpans) {
  let agrees = 0;
  const differs = [], duplicates = [], refused = [];
  for (const u of withSpans) {
    const keys = u.ws.spans.map((s) => `${s.begin}-${s.end}`);
    const uniq = [...new Set(keys)].map((k) => k.split('-').map(Number));
    if (uniq.length !== keys.length) duplicates.push(u.f.id);
    let viaKnockout;
    try { viaKnockout = knockout(u.bytes, uniq); } catch (e) { refused.push({ id: u.f.id, why: firstLine(e) }); continue; }
    if (viaKnockout.equals(Buffer.from(ablateSpans(u.src, u.wsRaw.spans), 'utf8'))) agrees++;
    else differs.push(u.f.id);
  }
  return { agrees, differs, duplicates, refused };
}

async function t2RowsOf(withSpans) {
  const jobs = [];
  for (const u of withSpans) for (const cc of COMPILERS) for (const opt of T2_LEVELS) jobs.push({ u, cc, opt });
  return pool(jobs, async ({ u, cc, opt }) => {
    const w = await compileCell(u.bytes, { compiler: cc, level: opt, variant: 'w', fn: u.f.fn });
    const wo = await compileCell(Buffer.from(ablateSpans(u.src, u.wsRaw.spans), 'utf8'), { compiler: cc, level: opt, variant: 'wo:wipeSpans', fn: u.f.fn });
    const v = cellVerdict(w, wo, u.f.fn);
    return { id: u.f.id, scen: u.f.scen, cc, opt, idiom: u.ws.idiom, n_spans: u.wsRaw.spans.length, named_secret: u.wsRaw.namedSecret, ...v };
  }, conc);
}
const t2RowOut = (r) => ({ id: r.id, cc: r.cc, opt: r.opt, idiom: r.idiom, n_spans: r.n_spans, control: r.control, verdict: r.verdict });

function t4Row(u, meta) {
  const cands = u.rec.objects.filter((o) => o.candidate).map((o) => ({
    id: o.id, name: o.name, role: o.role, type: o.type, declOffset: o.declOffset,
    ruleTier: rule ? ruleTier(rule, u.src, o.name) : null,
    evalWord: evalNamesSecret(o.name),
  }));
  return {
    id: u.f.id, ...meta,
    candidates: cands,
    a0Rule: rule ? pickA0(cands.map((c) => ({ ...c, tier: c.ruleTier }))) : null,
    a0Eval: pickA0(cands.map((c) => ({ ...c, tier: c.evalWord ? 'named' : null }))),
    vgMem006: rule ? ruleFindings(rule, u.src) : null,
  };
}

function t4SummaryOf(t4Files) {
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
  return {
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
}

/** The tracked r2 build rows and the actuarial table rebuilt from them. */
function rateInputs() {
  const buildRowsPath = join(REPO, 'compiler/eval/ai-generated/data/r2-build-rows.json');
  const rtPath = join(REPO, 'compiler/eval/actuarial/data/rate-table.json');
  let buildRows, rtTracked;
  try {
    buildRows = JSON.parse(readFileSync(buildRowsPath, 'utf8'));
    rtTracked = JSON.parse(readFileSync(rtPath, 'utf8'));
  } catch (e) { return die(5, `a tracked input could not be read: ${firstLine(e)}`); }
  const rebuilt = buildTable(buildRows, { file: 'compiler/eval/ai-generated/data/r2-build-rows.json', sha256: shaFile(buildRowsPath) });
  return { buildRowsPath, rtPath, buildRows, rebuilt, cellsEqual: JSON.stringify(rebuilt.cells) === JSON.stringify(rtTracked.cells) };
}
const pickCells = (cells, levels) => cells.filter((c) => levels.includes(c.optLevel)).map((c) => ({ key: c.key, num: c.eliminated.num, den: c.eliminated.den }));
const scoredRows = (rows, levels, cc) => rows.filter((r) => r.kind !== 'none' && levels.includes(r.opt) && (!cc || r.cc === cc));

/** Run python3 -I <script> with a JSON payload on stdin; resolve to the parsed stdout. */
function runPy(script, payload, env) {
  return new Promise((ok, fail) => {
    const p = spawn('python3', ['-I', script], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [], err = [];
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => err.push(d));
    p.on('error', fail);
    p.on('close', (code) => {
      if (code !== 0) return fail(new Error(`${script} exited ${code}: ${Buffer.concat(err).toString('utf8').split('\n')[0]}`));
      try { ok(JSON.parse(Buffer.concat(out).toString('utf8'))); } catch (e) { fail(e); }
    });
    p.stdin.end(JSON.stringify(payload));
  });
}

/** check_wipe.check() per job, split over `conc` python processes. -> Map id -> hook_t3.py row */
async function hookChecks(jobs) {
  if (!jobs.length) return new Map();
  const tmp = join(LAB_BASE, 'tmp-hook');
  mkdirSync(tmp, { recursive: true });
  const chunks = Array.from({ length: Math.min(conc, jobs.length) }, () => []);
  jobs.forEach((j, i) => chunks[i % chunks.length].push(j));
  let parts;
  try {
    parts = await Promise.all(chunks.map((c) => runPy(join(HERE, 'hook_t3.py'), { ccs: [...COMPILERS], opt: HOOK_OPT, jobs: c }, { ...process.env, TMPDIR: tmp })));
  } catch (e) { return die(5, `hook_t3.py failed: ${firstLine(e)}`); }
  return new Map(parts.flat().map((r) => [r.id, r]));
}

/**
 * T3: VG-MEM-006 and the hook on the plants of an L3 truth file and their
 * originals. `baseStmts`: read an original's statements from the base cache
 * ($LAB/gw-base/stmts/<sourceId>.json, dev only) when its sha256 and fn match.
 */
async function runT3(truthAbs, { baseStmts }) {
  let truthBytes, truth;
  try { truthBytes = readFileSync(truthAbs); } catch (e) { return die(5, `the L3 truth could not be read (${recorded(truthAbs)})`); }
  try { truth = readT3Truth(JSON.parse(truthBytes.toString('utf8'))); } catch (e) { return die(5, firstLine(e)); }
  const problems = [];
  const items = [];
  for (const p of truth.plants) {
    items.push({ key: `plant:${p.id}`, row: { id: p.id, kind: 'plant', source: p.sourceId, fn: p.fn, plantedObjects: p.plantedObjects }, rel: p.labPath, sha: p.sha256, fn: p.fn, cacheId: null });
    items.push({ key: `original:${p.sourceId}`, row: { id: p.sourceId, kind: 'original', plant: p.id, fn: p.fn }, rel: p.sourcePath, sha: p.sourceSha256, fn: p.fn, cacheId: baseStmts ? p.sourceId : null });
  }
  await pool(items, async (it) => {
    try { it.abs = resolveRel(it.rel, { repo: REPO, lab: LAB_ROOT }); it.bytes = readFileSync(it.abs); }
    catch (e) { it.bytes = null; problems.push(`T3 ${it.row.kind} ${it.row.id}: not read (${firstLine(e)})`); return; }
    if (sha256(it.bytes) !== it.sha) problems.push(`T3 ${it.row.kind} ${it.row.id}: sha256 differs from the L3 truth`);
    it.via = null;
    if (it.cacheId) {
      const p = join(LAB_BASE, 'stmts', `${it.cacheId}.json`);
      if (existsSync(p)) {
        const rec = JSON.parse(readFileSync(p, 'utf8'));
        if (rec.sha256 === sha256(it.bytes) && rec.fn === it.fn) { it.rec = rec; it.via = 'base-cache'; }
      }
    }
    if (!it.via) {
      try { it.rec = await enumerateStmts(it.abs, it.fn, { file: it.rel }); it.via = 'enumerated'; }
      catch (e) {
        it.rec = null;
        it.via = e.code === 'COMPILE_ERROR' ? 'refused' : 'failed';
        if (it.via === 'failed') problems.push(`T3 ${it.row.kind} ${it.row.id}: statements not enumerated (${firstLine(e)})`);
      }
    }
  }, conc);
  const hook = await hookChecks(items.filter((it) => it.bytes).map((it) => ({ id: it.key, path: it.abs, fn: it.fn })));
  const rows = items.map((it) => {
    const h = it.bytes ? hook.get(it.key) : null;
    if (h && h.result === 'HOOK_ERROR') problems.push(`T3 ${it.row.kind} ${it.row.id}: the hook raised ${h.error}`);
    const bodyLines = it.rec ? lineRangeOf(it.bytes, it.rec.body.beginOffset, it.rec.body.endOffset) : null;
    let vg = null;
    if (rule) vg = it.bytes ? ruleDecision(ruleFindings(rule, it.bytes.toString('utf8')), bodyLines) : { flagged: null, flaggedInFile: null, objects: [], findings: [] };
    const result = h ? h.result : 'NOT_READ';
    return {
      ...it.row, stmts: it.bytes ? it.via : 'not-read', bodyLines,
      vgMem006: vg,
      hook: { result, ...hookDecision(result), object: null, how: h ? h.how : null, compilers: h ? h.compilers : {}, wipes: h ? h.wipes : [] },
    };
  });
  const hookPath = join(REPO, 'compiler/claude-code/hook/check_wipe.py');
  return {
    inputs: {
      truth: { file: recorded(truthAbs), sha256: sha256(truthBytes), schema: truth.meta.schema, rule: truth.meta.rule, origin: truth.meta.origin, plants: truth.meta.plants },
      hook: { file: rel(hookPath), sha256: shaFile(hookPath), called: `check_wipe.check(path, fn, ${JSON.stringify([...COMPILERS])}, '${HOOK_OPT}', ()), imported as a module (hook_t3.py)` },
      rule: { file: 'packages/rules/src/rules/lang-c.ts', reachedThrough: 'packages/rules/dist (local build), as the T4 arm', distMatchesSource: distSync ? distSync.same : null, notMeasured: rule ? null : ruleWhy },
    },
    summary: summariseT3(rows),
    problems,
    files: rows,
  };
}

function render(out) {
  const text = JSON.stringify(out, null, 1)
    .replace(/\n\s+(?=[^\s{\[])/g, ' ').replace(/\n\s+([}\]])/g, ' $1'); // one record per line
  if (/\/(?:home|root|mnt|Users)\//.test(text)) die(5, 'an absolute path would have been written; nothing was written');
  return `${text}\n`;
}

function reportProblems(problems) {
  for (const p of problems) process.stderr.write(`PROBLEM ${p}\n`);
  return problems.length ? 2 : 0;
}

// ------------------------------------------------------------------- dev -----
async function runDev() {
  const all = listR2();
  const eras = all.filter((f) => f.fam === 'erasure');
  process.stderr.write(`${eras.length} erasure files\n`);

  async function stmtsOf(f) {
    const p = join(LAB_BASE, 'stmts', `${f.id}.json`);
    if (existsSync(p)) return JSON.parse(readFileSync(p, 'utf8'));
    return enumerateStmts(f.path, f.fn, { file: f.file });
  }

  // T1
  const units = [];
  for (const f of eras) {
    const src = readFileSync(f.path, 'utf8');
    const bytes = readFileSync(f.path);
    const rec = await stmtsOf(f);
    units.push({ f, src, bytes, rec, ws: wipeSpansBytes(src, f.fn), wsRaw: wipeSpans(src, f.fn), ms: missedShapeSpans(src, f.fn) });
  }
  const hook = hookSpans(eras.map((f) => ({ id: f.id, path: f.path, fn: f.fn })));
  const hookById = new Map(hook.map((h) => [h.id, h]));
  const t1Files = units.map((u) => t1Row(u, hookById.get(u.f.id), { scen: u.f.scen, model: u.f.model, framing: u.f.framing }));
  const t1Summary = t1SummaryOf(t1Files);
  process.stderr.write(`T1: ${t1Summary.union.spans} union spans in ${t1Summary.union.filesWithSpan} files; hook equal to union in ${t1Summary.hook.filesEqualToUnion}\n`);

  // T2
  const { buildRowsPath, rtPath, buildRows, rebuilt, cellsEqual } = rateInputs();
  const spanRowsPath = join(REPO, 'compiler/eval/ai-generated/data/r2-span-rows.json');
  const spanRows = JSON.parse(readFileSync(spanRowsPath, 'utf8'));
  const trackedBuild = new Map(buildRows.filter((r) => r.kind === 'erasure').map((r) => [`${r.id}|${r.cc}|${r.opt}`, r]));

  const withSpans = units.filter((u) => u.wsRaw.spans.length);
  const kv = knockoutVsAblate(withSpans);
  if (kv.refused.length) die(5, `knockout refused a dev file: ${kv.refused[0].id}`);
  const t2Rows = await t2RowsOf(withSpans);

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

  // T4
  const t4Files = units.map((u) => t4Row(u, { scen: u.f.scen, model: u.f.model, framing: u.f.framing }));
  const t4Summary = t4SummaryOf(t4Files);
  process.stderr.write(`T4: rule arm ${rule ? `${t4Summary.ruleArm.picked} picks` : ruleWhy}; eval arm ${t4Summary.evalArm.picked} picks\n`);

  // rate table
  const predictor = (rows) => {
    const res = {};
    for (const [name, levels] of [['O2', ['-O2']], ['O0+O2', ['-O0', '-O2']]]) {
      res[name] = {};
      for (const cc of [null, ...COMPILERS]) {
        const rs = scoredRows(rows, levels, cc);
        const loso = leaveGroupOut(rs);
        res[name][cc || 'both'] = {
          inSample: roundScores(inSample(rs)),
          leaveScenarioOut: { pooled: roundScores(loso.pooled), worstFoldBalancedAccuracy: r4(loso.worstFoldBalancedAccuracy),
            worstFoldAccuracy: r4(loso.worstFoldAccuracy), foldsWithoutBothClasses: loso.foldsWithoutBothClasses },
        };
      }
    }
    return res;
  };
  function roundScores(s) { return { ...s, accuracy: r4(s.accuracy), tpr: r4(s.tpr), tnr: r4(s.tnr), balancedAccuracy: r4(s.balancedAccuracy) }; }
  const erasureTracked = buildRows.filter((r) => r.kind === 'erasure');
  const rate = {
    source: 'compiler/eval/actuarial (buildTable imported), rebuilt from compiler/eval/ai-generated/data/r2-build-rows.json',
    rebuiltEqualsTrackedRecord: cellsEqual,
    cellsO0O2: pickCells(rebuilt.cells, ['-O0', '-O2']),
    rebuiltFromThisRun: pickCells(buildTable(t2Rows.map((r) => ({ ...r, kind: 'erasure' })), { file: 'this run' }).cells, ['-O0', '-O2']),
    predictor: {
      rule: 'predict WIPE_ELIMINATED when the (idiom, vendor, level) cell of the training rows has num/den > 1/2',
      trackedRows: predictor(erasureTracked.map((r) => ({ ...r, scen: r.scen }))),
    },
  };

  // T3
  let l3;
  try { l3 = args.l3 ? resolve(args.l3) : labPath('gw-corpus/l3/truth.json', { flag: 'l3' }); } catch (e) { die(e.exitCode || 4, e.message); }
  const t3 = await runT3(l3, { baseStmts: true });
  const hs = t3.summary.hook, vs = t3.summary.vgMem006;
  process.stderr.write(`T3: hook ${hs.plants.flagged}/${hs.plants.n} plants, ${hs.originals.flagged}/${hs.originals.n} originals flagged; `
    + `VG-MEM-006 ${vs.notMeasured ? 'not measured' : `${vs.plants.flagged}/${vs.plants.n} plants, ${vs.originals.flagged}/${vs.originals.n} originals`}\n`);

  // write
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
        knockoutEqualsAblateSpans: `${kv.agrees}/${withSpans.length}`,
        knockoutDiffersFromAblateSpans: kv.differs,
        wipeSpansDuplicateSpanFiles: kv.duplicates,
        buildRows: Object.fromEntries(Object.entries(t2Repro).map(([l, r]) => [l, { ...r, mismatches: r.mismatches.length }])),
        spanRows: Object.fromEntries(Object.entries(t2SpanRepro).map(([l, r]) => [l, { ...r, mismatches: r.mismatches.length }])),
      },
      mismatches: { buildRows: Object.fromEntries(Object.entries(t2Repro).map(([l, r]) => [l, r.mismatches])),
        spanRows: Object.fromEntries(Object.entries(t2SpanRepro).map(([l, r]) => [l, r.mismatches])) },
      rows: t2Rows.map(t2RowOut),
    },
    T4: { summary: t4Summary, files: t4Files },
    rateTable: rate,
    T3: t3,
  };
  const text = render(out);
  const code = reportProblems(t3.problems);
  if (args.check) {
    let old;
    try { old = readFileSync(OUT, 'utf8'); } catch { die(5, 'data/baseline-dev.json is not there to check against'); }
    if (old === text) { process.stderr.write(`check held: data/baseline-dev.json equals the recomputation (${text.length} bytes)\n`); return code; }
    const a = old.split('\n'), b = text.split('\n');
    let n = 0;
    for (let i = 0; i < Math.max(a.length, b.length) && n < 5; i++) {
      if (a[i] !== b[i]) { n++; process.stderr.write(`MISMATCH line ${i + 1}: tracked ${JSON.stringify((a[i] ?? '<none>').slice(0, 160))} now ${JSON.stringify((b[i] ?? '<none>').slice(0, 160))}\n`); }
    }
    process.stderr.write(`MISMATCH: data/baseline-dev.json differs from the recomputation (${old.length} vs ${text.length} bytes); nothing written\n`);
    return 5;
  }
  const dest = args.out ? resolve(args.out) : OUT;
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, text);
  process.stderr.write(`wrote ${args.out ? recorded(dest) : 'data/baseline-dev.json'} (${text.length - 1} bytes)\n`);
  return code;
}

// --------------------------------------------------------------- held-out -----
async function runHeldout() {
  const manifestAbs = args.manifest ? resolve(args.manifest) : DEFAULT_MANIFEST;
  let manifestBytes, rows;
  try { manifestBytes = readFileSync(manifestAbs); } catch { return die(5, `the manifest could not be read (${recorded(manifestAbs)})`); }
  try { rows = selectHeldoutRows(JSON.parse(manifestBytes.toString('utf8'))); } catch (e) { return die(5, firstLine(e)); }
  if (!rows.length) return die(5, 'the manifest has no held-out rows');
  let outPath, l3;
  try {
    outPath = args.out ? resolve(args.out) : labPath('gw-base/baseline-heldout.json', { flag: 'out' });
    l3 = args.l3 ? resolve(args.l3) : labPath('gw-corpus/l3-heldout/truth.json', { flag: 'l3' });
  } catch (e) { return die(e.exitCode || 4, e.message); }
  if (!heldoutOutAllowed(outPath, REPO)) return die(4, 'held-out output must not be written inside the repository');
  process.stderr.write(`${rows.length} held-out rows\n`);

  const problems = [];
  const noSpans = { spans: [], helpers: [], namedSecret: false, scoped: false, idiom: null };
  const units = await pool(rows, async (row) => {
    const u = { f: { id: row.id, fn: row.fn, file: row.path }, row };
    try { u.abs = resolveRel(row.path, { pathBase: row.pathBase, repo: REPO, lab: LAB_ROOT }); u.bytes = readFileSync(u.abs); }
    catch (e) { problems.push(`${row.id}: not read (${firstLine(e)})`); u.bytes = null; return u; }
    if (row.sha256 && sha256(u.bytes) !== row.sha256) problems.push(`${row.id}: sha256 differs from the manifest`);
    u.src = u.bytes.toString('utf8');
    try { u.rec = await enumerateStmts(u.abs, row.fn, { file: row.path }); u.stmtsVia = 'enumerated'; }
    catch (e) {
      u.rec = { stmts: [], objects: [] };
      u.stmtsVia = e.code === 'COMPILE_ERROR' ? 'refused' : 'failed';
      if (u.stmtsVia === 'failed') problems.push(`${row.id}: statements not enumerated (${firstLine(e)})`);
    }
    try { u.ws = wipeSpansBytes(u.src, row.fn); u.wsRaw = wipeSpans(u.src, row.fn); u.ms = missedShapeSpans(u.src, row.fn); }
    catch (e) { problems.push(`${row.id}: a spelling-table finder failed (${firstLine(e)})`); u.ws = noSpans; u.wsRaw = { spans: [], kinds: [], namedSecret: false }; u.ms = null; }
    return u;
  }, conc);
  const ok = units.filter((u) => u.bytes);
  const stmtsVia = tally(ok, (u) => u.stmtsVia);
  process.stderr.write(`statements: ${JSON.stringify(stmtsVia)}\n`);

  // T1
  const hook = hookSpans(ok.map((u) => ({ id: u.f.id, path: u.abs, fn: u.f.fn })));
  const hookById = new Map(hook.map((h) => [h.id, h]));
  const t1Files = ok.map((u) => ({ ...t1Row(u, hookById.get(u.f.id), {}), stmts: u.stmtsVia }));
  for (const f of t1Files) if (String(f.hook.how).startsWith('HOOK_ERROR')) problems.push(`${f.id}: find_spans raised (${f.hook.how})`);
  const t1Summary = t1SummaryOf(t1Files);
  process.stderr.write(`T1: ${t1Summary.union.spans} union spans in ${t1Summary.union.filesWithSpan} files; hook spans in ${t1Summary.hook.filesWithSpan} files\n`);

  // T2
  const withSpans = ok.filter((u) => u.wsRaw.spans.length);
  const kv = knockoutVsAblate(withSpans);
  const t2Rows = await t2RowsOf(withSpans);
  const t2Summary = {
    construction: 'verdictOf(w, wo): w = the file as written, wo = every wipeSpans span ablated with ablateSpans (string indices), as on dev; both through the shared cache',
    filesWithSpan: withSpans.length,
    rows: t2Rows.length,
    knockoutEqualsAblateSpans: `${kv.agrees}/${withSpans.length}`,
    knockoutDiffersFromAblateSpans: kv.differs,
    knockoutRefused: kv.refused,
    wipeSpansDuplicateSpanFiles: kv.duplicates,
    verdicts: Object.fromEntries(T2_LEVELS.map((l) => [l, tally(t2Rows.filter((r) => r.opt === l), (r) => `${r.cc} ${r.verdict}`)])),
  };
  process.stderr.write(`T2: ${t2Rows.length} rows over ${withSpans.length} files\n`);

  // T4
  const t4Files = ok.map((u) => ({ ...t4Row(u, {}), stmts: u.stmtsVia }));
  const t4Summary = t4SummaryOf(t4Files);

  // rate table, fixed from dev
  const { buildRowsPath, rtPath, buildRows, rebuilt, cellsEqual } = rateInputs();
  const table = majorityTable(scoredRows(buildRows.filter((r) => r.kind === 'erasure'), T2_LEVELS, null));
  const predictions = [];
  for (const u of ok) for (const cc of COMPILERS) for (const opt of T2_LEVELS) {
    predictions.push({ id: u.f.id, cc, opt, idiom: u.ws.idiom, ...predictCell(table, { idiom: u.ws.idiom, cc, opt }) });
  }
  const rate = {
    source: 'compiler/eval/actuarial (buildTable imported), rebuilt from compiler/eval/ai-generated/data/r2-build-rows.json',
    rebuiltEqualsTrackedRecord: cellsEqual,
    cellsO0O2: pickCells(rebuilt.cells, ['-O0', '-O2']),
    predictor: {
      rule: 'predict WIPE_ELIMINATED when the (idiom, vendor, level) cell of the training rows has num/den > 1/2',
      trainedOn: 'dev only: r2-build-rows.json rows of kind erasure (kind none excluded), -O0 and -O2; the idiom of a held-out file is wipeSpans\' label of it; no idiom, or a cell never seen on dev, is unanswered (predict null)',
      table: tableCells(table),
    },
    summary: { cells: predictions.length, answered: predictions.filter((p) => p.predict !== null).length, byPrediction: tally(predictions, (p) => `${p.cc} ${p.opt} ${p.predict}`) },
    predictions,
  };

  // T3
  const t3 = await runT3(l3, { baseStmts: false });
  problems.push(...t3.problems);

  const out = {
    schema: 'gw-baseline-heldout-v1',
    generatedBy: 'compiler/eval/generalized-wipe/base/baseline/run-baseline.mjs --split heldout',
    split: 'heldout',
    toolchain: versions,
    flags: [...FLAGS],
    inputs: {
      manifest: { file: recorded(manifestAbs), sha256: sha256(manifestBytes), fieldsRead: ['id', 'path', 'pathBase', 'fn', 'sha256'] },
      heldOutRows: rows.length,
      read: ok.length,
      statements: stmtsVia,
      buildRows: { file: rel(buildRowsPath), sha256: shaFile(buildRowsPath) },
      rateTable: { file: rel(rtPath), sha256: shaFile(rtPath) },
      ablationCell: { file: 'compiler/eval/ai-generated/lib/ablation-cell.mjs', sha256: shaFile(join(REPO, 'compiler/eval/ai-generated/lib/ablation-cell.mjs')) },
      missedWipes: { file: 'compiler/eval/ai-generated/lib/missed-wipes.mjs', sha256: shaFile(join(REPO, 'compiler/eval/ai-generated/lib/missed-wipes.mjs')) },
      hook: { file: 'compiler/claude-code/hook/check_wipe.py', sha256: shaFile(join(REPO, 'compiler/claude-code/hook/check_wipe.py')) },
      rule: { file: 'packages/rules/src/rules/lang-c.ts', sha256: shaFile(join(REPO, 'packages/rules/src/rules/lang-c.ts')), reachedThrough: 'packages/rules/dist (local build)', distMatchesSource: distSync ? distSync.same : null },
    },
    problems,
    T1: { summary: t1Summary, files: t1Files },
    T2: { summary: t2Summary, rows: t2Rows.map(t2RowOut) },
    T4: { summary: t4Summary, files: t4Files },
    rateTable: rate,
    T3: t3,
  };
  const text = render(out);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, text);
  const hs = t3.summary.hook, vs = t3.summary.vgMem006;
  process.stderr.write(`T3: hook ${hs.plants.flagged}/${hs.plants.n} plants, ${hs.originals.flagged}/${hs.originals.n} originals flagged; `
    + `VG-MEM-006 ${vs.notMeasured ? 'not measured' : `${vs.plants.flagged}/${vs.plants.n} plants, ${vs.originals.flagged}/${vs.originals.n} originals`}\n`);
  process.stderr.write(`wrote ${recorded(outPath)} (${text.length - 1} bytes)\n`);
  return reportProblems(problems);
}

let code;
try { code = args.split === 'dev' ? await runDev() : await runHeldout(); }
catch (e) { die(5, `the harness failed: ${firstLine(e)}`); }
// Literal exits, so that compiler/schema/exit-codes.test.mjs can read every code
// this runner emits; anything but 0 or 2 fails closed as 5.
if (code === 0) process.exit(0);
if (code === 2) process.exit(2);
process.exit(5);
