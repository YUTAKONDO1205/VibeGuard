#!/usr/bin/env node
/**
 * Lane toggle-matrix (prereg.json experiments "idea6-toggle-matrix", labels L5).
 *
 * For a statement S that is NULLIFIED at stock -O2 (its knockout changes the -O0
 * body and leaves the -O2 body unchanged), S is RESTORED under toggle T when,
 * with T on BOTH sides, the knockout changes the -O2 body. The set of restoring
 * toggles is S's licensing assumption.
 *
 *   --phase spikes   the three second-vendor spikes; writes the per-compiler gate
 *   --phase l5       the 30 L5 injected plants, scored against expectedToggle
 *   --phase b        idea 1's NULLIFIED statements (LAB/gw-knockout/nullified-O2.json)
 *                    under every toggle, tabulated by statement kind x family
 *   --check          recompute 10 sampled toggle rows without the cache
 *
 * Every compile goes through base/lib/cells.mjs compileCell (shared cache keyed by
 * source bytes, compiler, version, level, FLAGS, toggle); every with/without
 * reading goes through cellVerdict (verdictOf of the erasure measurement).
 * Exit codes: 0 done / check held; 1 check mismatch; 2 finished with item
 * problems; 3 integrity failure (a pair not compiled under one toggle, or a
 * sentinel mismatch); 4 bad argument or LAB unset; 5 an input or a compiler is
 * missing, or the spike gate has not been run.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, renameSync, appendFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import {
  compileCell, knockout, cellVerdict, cellKey, withControl, compilerVersion, FLAGS, pool, sha256,
} from '../base/lib/cells.mjs';
import { enumerateStmts, stmtById } from '../base/lib/stmts.mjs';
import { REPO } from '../base/lib/corpus.mjs';
import { labPath } from '../../lib/lab.mjs';
import {
  parseToggleList, togglesFor, sensorToggleFrom, mapSpecFlags, normToggle, publicToggle, flagsFor, COMPILERS,
} from './lib/toggles.mjs';
import {
  stockClass, restoration, restoredFromVerdict, kind4, kind5, outermostAtLines, attribution, scoreOne,
  countOutcomes, plantReading,
} from './lib/classify.mjs';
import {
  TOGGLE_SCHEMA, STOCK_SCHEMA, SENTINEL_SCHEMA, sideOf, pairProblems, sentinelProblems, readNullified,
  selectManifestRows, resolveRowPath, sampleRows, checkDiff, tabulate, oneSidedDisagreements,
} from './lib/rows.mjs';
import { parseArgs, outName, USAGE } from './lib/args.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const GW = resolve(HERE, '..');
const PREREG = join(GW, 'prereg.json');
const SPEC = join(REPO, 'compiler/eval/second-vendor/spec.json');
const L5_MANIFEST = join(GW, 'corpus/data/l5-manifest.json');
const CORPUS_MANIFEST = join(GW, 'corpus/data/corpus-manifest.json');
const LABELS_DEV = join(GW, 'labels/data/labels-dev.json');
const DATA = join(HERE, 'data');
/** prereg labels.L5: the three second-vendor spikes, by fixture id. */
const SPIKES = Object.freeze(['erasure', 'nullcheck', 'signedovf']);
const SUPPLEMENTARY_PREFIX = '-U_FORTIFY_SOURCE';
/** Output directories --check samples by default (what the default --out of each phase writes). */
const CANONICAL_OUT = Object.freeze(['spikes', 'l5', 'b-dev', 'b-heldout']);

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
function writeAtomic(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  const t = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  writeFileSync(t, text);
  renameSync(t, path);
}
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
const die = (code, msg) => { const e = new Error(msg); e.exitCode = code; throw e; };

// ---- the measuring core ---------------------------------------------------------

function makeCtx(o, outDir) {
  const ctx = {
    o, outDir, memo: new Map(), versions: {}, compiles: { fresh: 0, cached: 0 },
    problems: [], integrity: [], sentinelSeen: new Set(), progressFile: join(outDir, 'progress.log'),
    scratch: labPath('gw-toggle-matrix/tmp', { flag: 'out' }),
  };
  ctx.cell = (bytes, { compiler, level, toggle, fn, variant }) => {
    const k = `${sha256(bytes)}|${compiler}|${level}|${normToggle(toggle)}|${fn}`;
    if (!ctx.memo.has(k)) {
      ctx.memo.set(k, compileCell(bytes, { compiler, level, toggle: normToggle(toggle), fn, variant }).then((c) => {
        ctx.compiles[c.cached ? 'cached' : 'fresh']++;
        return c;
      }));
    }
    return ctx.memo.get(k);
  };
  // The knockout side. The fault arm drops the toggle here and nowhere else, while
  // the row still records the toggle: the integrity checks must catch it.
  ctx.koCell = (bytes, opts) => ctx.cell(bytes, { ...opts, toggle: o.fault === 'one-sided' ? '' : opts.toggle });
  return ctx;
}

async function expectedKey(ctx, bytes, compiler, level, toggle) {
  const version = ctx.versions[compiler] ||= await compilerVersion(compiler);
  return cellKey({ compiledBytes: withControl(bytes), compiler, version, level, flags: FLAGS, toggle: normToggle(toggle) });
}

/**
 * One statement on one compiler: stock class, then (if NULLIFIED) every list
 * toggle at -O2, the supplementary arms, and (if INVALID and o0Arm) every list
 * toggle at -O0. Returns {stock, toggleRows, sentinels}.
 */
async function measureStmt(job, ctx) {
  const { phase, id, file, pathBase, bytes, srcSha, fn, stmt, compiler, toggles, supplementary = [], o0Arm = false, inputClass = null } = job;
  const base = { phase, id, file, pathBase, sha256: srcSha, fn, stmtId: stmt ? stmt.id : job.stmtId, stmtSpan: stmt ? [stmt.beginOffset, stmt.endOffset] : null, compiler };
  const stock = { schema: STOCK_SCHEMA, ...base, class: null, reason: null, kind4: kind4(stmt), kind5: kind5(stmt), cells: null, input: inputClass };
  if (!stmt) { stock.class = 'NO_VERDICT'; stock.reason = 'stmt-not-found'; return { stock, toggleRows: [], sentinels: [] }; }
  let koBytes;
  try { koBytes = knockout(bytes, stmt); } catch (e) {
    stock.class = 'UNABLATABLE'; stock.reason = `knockout-refused: ${e.message}`;
    return { stock, toggleRows: [], sentinels: [] };
  }
  const c = {};
  for (const [name, b, level] of [['o0w', bytes, '-O0'], ['o0ko', koBytes, '-O0'], ['o2w', bytes, '-O2'], ['o2ko', koBytes, '-O2']]) {
    c[name] = await ctx.cell(b, { compiler, level, toggle: '', fn, variant: name.endsWith('w') ? 'w' : `ko:${stmt.id}` });
  }
  const sc = stockClass(c);
  Object.assign(stock, { class: sc.class, reason: sc.reason, cells: Object.fromEntries(Object.entries(c).map(([k, v]) => [k, v.bodySha])) });

  const arms = [];
  if (sc.class === 'NULLIFIED') {
    for (const t of toggles) arms.push({ arm: 'list', level: '-O2', t });
    for (const t of supplementary) arms.push({ arm: 'supplementary', level: '-O2', t });
  } else if (sc.class === 'INVALID' && o0Arm) {
    for (const t of toggles) arms.push({ arm: 'o0-invalid', level: '-O0', t });
  }
  const toggleRows = [], sentinels = [];
  for (const { arm, level, t } of arms) {
    // the same resolved flag string goes on both sides (the sensor's placeholder replaced by fn)
    const flags = flagsFor(t, fn);
    const w = await ctx.cell(bytes, { compiler, level, toggle: flags, fn, variant: 'w' });
    const ko = await ctx.koCell(koBytes, { compiler, level, toggle: flags, fn, variant: `ko:${stmt.id}` });
    const v = cellVerdict(w, ko, fn);
    const rs = restoration(w, ko);
    const rv = restoredFromVerdict(v.verdict);
    const row = {
      schema: TOGGLE_SCHEMA, ...base, level, toggleId: t.id, toggle: flags, arm,
      restored: rs.restored, reason: rs.reason, verdict: v.verdict, w: sideOf(w), ko: sideOf(ko),
    };
    // The fault arm also lies in the record: the knockout side claims the toggle it
    // was not compiled with, so only the recomputed key and the sentinel can tell.
    if (ctx.o.fault === 'one-sided') row.ko.toggle = flags;
    if (rv !== rs.restored && !(rv === null && rs.restored === null)) {
      ctx.integrity.push({ id, stmtId: stmt.id, compiler, toggleId: t.id, level, problem: `verdict-vs-body-hash (${v.verdict} vs ${rs.restored})` });
    }
    const exp = { wKey: await expectedKey(ctx, bytes, compiler, level, flags), koKey: await expectedKey(ctx, koBytes, compiler, level, flags) };
    for (const q of pairProblems(row, exp)) ctx.integrity.push({ id, stmtId: stmt.id, compiler, toggleId: t.id, level, problem: q });
    toggleRows.push(row);
    // the sentinel: the as-written bytes sent down the knockout path must be the w compile
    const sk = `${id}|${compiler}|${level}|${flags}`;
    if (!ctx.sentinelSeen.has(sk)) {
      ctx.sentinelSeen.add(sk);
      const s = await ctx.koCell(bytes, { compiler, level, toggle: flags, fn, variant: 'sentinel' });
      const srow = { schema: SENTINEL_SCHEMA, phase, id, compiler, level, toggleId: t.id, toggle: flags, wKey: w.key, sKey: s.key, wBodySha: w.bodySha, sBodySha: s.bodySha };
      for (const q of sentinelProblems(srow)) ctx.integrity.push({ id, compiler, toggleId: t.id, level, problem: q });
      sentinels.push(srow);
    }
  }
  return { stock, toggleRows, sentinels };
}

async function runJobs(jobs, ctx) {
  let done = 0;
  const n = jobs.length;
  const t0 = Date.now();
  appendFileSync(ctx.progressFile, `${new Date().toISOString()} start ${n} jobs, conc ${ctx.o.conc}\n`);
  const res = await pool(jobs, async (j) => {
    const r = await measureStmt(j, ctx);
    done++;
    if (done % 25 === 0 || done === n) {
      appendFileSync(ctx.progressFile, `${new Date().toISOString()} ${done}/${n} jobs, compiles fresh ${ctx.compiles.fresh} cached ${ctx.compiles.cached}, ${Math.round((Date.now() - t0) / 1000)}s\n`);
    }
    return r;
  }, ctx.o.conc);
  return res;
}

function loadToggles(o) {
  const toggles = parseToggleList(readJson(PREREG).toggles.list);
  let sensor = null;
  if (!o.noSensor) {
    const sensorPath = o.sensor || labPath('gw-buffer-sensor/toggle.json', { flag: 'sensor' });
    if (existsSync(sensorPath)) sensor = sensorToggleFrom(readJson(sensorPath));
    else if (o.sensor) die(5, `--sensor ${o.sensor} not found`);
  }
  const per = Object.fromEntries(COMPILERS.map((c) => [c, togglesFor(c, toggles, { sensor })]));
  return { toggles, sensor, per };
}

/** The toggles as a tracked summary shows them (the sensor by its plugin sha256, never its path). */
function pubToggles(toggles, sensor) {
  return toggles.map((t) => publicToggle(t.kind === 'sensor' && sensor ? { ...t, pluginSha256: sensor.pluginSha256 } : t));
}

/** 'available' | 'unavailable' (no toggle.json) | 'excluded' (--no-sensor). */
const sensorState = (o, sensor) => (o.noSensor ? 'excluded' : sensor ? 'available' : 'unavailable');

async function compilerInfo(ctx) {
  for (const c of COMPILERS) {
    try { ctx.versions[c] = await compilerVersion(c); } catch (e) { die(5, `compiler ${c} could not be run: ${e.message}`); }
  }
  return { ...ctx.versions };
}

function readGate() {
  const p = labPath('gw-toggle-matrix/spikes/summary.json', { flag: 'out' });
  if (!existsSync(p)) die(5, 'the spike gate has not been run: run --phase spikes first');
  const s = readJson(p);
  return { gated: COMPILERS.filter((c) => s.gate && s.gate.perCompiler && s.gate.perCompiler[c] && s.gate.perCompiler[c].pass), gate: s.gate };
}

function writeOutputs(outDir, results) {
  const stock = results.map((r) => r.stock);
  const toggleRows = results.flatMap((r) => r.toggleRows);
  const sentinels = results.flatMap((r) => r.sentinels);
  writeAtomic(join(outDir, 'rows-stock.jsonl'), jsonl(stock));
  writeAtomic(join(outDir, 'rows-toggle.jsonl'), jsonl(toggleRows));
  writeAtomic(join(outDir, 'rows-sentinel.jsonl'), jsonl(sentinels));
  return { stock, toggleRows, sentinels };
}

function readsFor(toggleRows, id, stmtId, compiler, arm) {
  return toggleRows.filter((r) => r.id === id && r.stmtId === stmtId && r.compiler === compiler && r.arm === arm).map((r) => ({ toggleId: r.toggleId, restored: r.restored }));
}

// ---- phase spikes ------------------------------------------------------------------

async function phaseSpikes(o, outDir, ctx) {
  const spec = readJson(SPEC);
  const { toggles, sensor, per } = loadToggles(o);
  const jobs = [], meta = [];
  for (const fx of SPIKES) {
    const prop = spec.properties.find((p) => p.fixtureId === fx);
    if (!prop) die(5, `spec.json has no fixture ${fx}`);
    const rel = `second-vendor/fixtures/${fx}/target.c`;
    const path = labPath(rel, { flag: 'out' });
    if (!existsSync(path)) die(5, `spike fixture missing: LAB/${rel}`);
    const bytes = readFileSync(path);
    const rec = await enumerateStmts(path, prop.targetFn, { file: rel });
    const hits = outermostAtLines(rec, prop.sourceAnchor.line, null);
    const stmt = hits.length === 1 ? hits[0] : null;
    if (!stmt) ctx.problems.push({ id: fx, problem: `anchor line ${prop.sourceAnchor.line} maps to ${hits.length} outermost statements` });
    const specFlags = prop.mitigation.on;
    const expected = mapSpecFlags(specFlags, toggles);
    meta.push({ fixtureId: fx, targetFn: prop.targetFn, anchorLine: prop.sourceAnchor.line, stmtId: stmt ? stmt.id : null, kind4: kind4(stmt), specFlags, expected, sha256: sha256(bytes) });
    for (const compiler of COMPILERS) {
      const listT = per[compiler].applied;
      const supp = [];
      const specStr = normToggle(specFlags.join(' '));
      if (!listT.some((t) => t.flags === specStr)) supp.push({ id: `spec:${specStr}`, flags: specStr });
      for (const e of expected) {
        const t = listT.find((x) => x.id === e);
        if (t) supp.push({ id: `${SUPPLEMENTARY_PREFIX} ${t.flags}`, flags: normToggle(`${SUPPLEMENTARY_PREFIX} ${t.flags}`) });
      }
      jobs.push({ phase: 'spikes', id: fx, file: rel, pathBase: 'lab', bytes, srcSha: sha256(bytes), fn: prop.targetFn, stmt, stmtId: stmt ? stmt.id : null, compiler, toggles: listT, supplementary: supp, o0Arm: true });
    }
  }
  const results = await runJobs(jobs, ctx);
  const { stock, toggleRows } = writeOutputs(outDir, results);

  const spikes = meta.map((m) => {
    const perCompiler = {};
    for (const compiler of COMPILERS) {
      const st = stock.find((s) => s.id === m.fixtureId && s.compiler === compiler);
      const attr = attribution(readsFor(toggleRows, m.fixtureId, m.stmtId, compiler, 'list'));
      const sc = scoreOne(st.class, attr, m.expected);
      const supp = Object.fromEntries(toggleRows.filter((r) => r.id === m.fixtureId && r.compiler === compiler && r.arm === 'supplementary').map((r) => [r.toggleId, r.restored]));
      const o0 = attribution(readsFor(toggleRows, m.fixtureId, m.stmtId, compiler, 'o0-invalid'));
      perCompiler[compiler] = { stock: st.class, restoring: attr.restoring, unanswered: attr.unanswered, outcome: sc.outcome, unique: sc.unique, supplementary: supp, o0Restoring: st.class === 'INVALID' ? o0.restoring : null };
    }
    return { ...m, perCompiler };
  });
  const gate = { perCompiler: {}, rule: 'a compiler passes when all three spikes are NULLIFIED at stock -O2 and an expected toggle restores each (outcome correct)' };
  for (const compiler of COMPILERS) {
    const n = spikes.filter((s) => s.perCompiler[compiler].outcome === 'correct').length;
    gate.perCompiler[compiler] = { attributed: n, of: spikes.length, pass: n === spikes.length };
  }
  const bothN = spikes.filter((s) => COMPILERS.every((c) => s.perCompiler[c].outcome === 'correct')).length;
  const eitherN = spikes.filter((s) => COMPILERS.some((c) => s.perCompiler[c].outcome === 'correct')).length;
  gate.strictBothCompilers = { attributed: bothN, of: spikes.length, pass: bothN === spikes.length };
  gate.eitherCompiler = { attributed: eitherN, of: spikes.length };
  const summary = {
    schema: 'gw-toggle-spikes-v1', phase: 'spikes', versions: ctx.versions,
    toggles: pubToggles(toggles, sensor), sensor: sensorState(o, sensor),
    mapping: 'a list toggle covers a spec flag when the flags are equal, or the spec flag is a "-f<x>-<y>" narrowing of the single list flag "-f<x>"',
    spikes, gate, oneSided: oneSidedDisagreements(toggleRows, stock), compiles: ctx.compiles, problems: ctx.problems, integrity: ctx.integrity,
  };
  return summary;
}

// ---- phase l5 ----------------------------------------------------------------------

async function phaseL5(o, outDir, ctx) {
  const man = readJson(L5_MANIFEST);
  const { toggles, sensor, per } = loadToggles(o);
  const { gated, gate } = readGate();
  const jobs = [], meta = [];
  for (const p of man.plants) {
    const path = labPath(p.labPath, { flag: 'out' });
    if (!existsSync(path)) die(5, `L5 plant missing: LAB/${p.labPath}`);
    const bytes = readFileSync(path);
    const srcSha = sha256(bytes);
    if (srcSha !== p.sha256) ctx.problems.push({ id: p.id, problem: 'sha256 differs from l5-manifest' });
    const rec = await enumerateStmts(path, p.fn, { file: p.labPath });
    const hits = outermostAtLines(rec, p.truth.beginLine, p.truth.endLine);
    const stmt = hits.length === 1 ? hits[0] : null;
    if (!stmt) ctx.problems.push({ id: p.id, problem: `truth lines ${p.truth.beginLine}-${p.truth.endLine} map to ${hits.length} outermost statements` });
    else if (stmt.kind !== 'if') ctx.problems.push({ id: p.id, problem: `truth maps to a ${stmt.kind}, not an if` });
    const expected = mapSpecFlags([p.truth.expectedToggle], toggles);
    if (!expected.length) ctx.problems.push({ id: p.id, problem: `expectedToggle ${p.truth.expectedToggle} is covered by no list toggle` });
    meta.push({ id: p.id, kind: p.kind, fam: p.fam, scenario: p.scenario, stmtId: stmt ? stmt.id : null, ablatable: stmt ? stmt.ablatable : null, expected });
    for (const compiler of COMPILERS) {
      jobs.push({ phase: 'l5', id: p.id, file: p.labPath, pathBase: 'lab', bytes, srcSha, fn: p.fn, stmt, stmtId: stmt ? stmt.id : null, compiler, toggles: per[compiler].applied, o0Arm: true });
    }
  }
  const results = await runJobs(jobs, ctx);
  const { stock, toggleRows } = writeOutputs(outDir, results);

  const plants = meta.map((m) => {
    const perCompiler = {};
    for (const compiler of COMPILERS) {
      const st = stock.find((s) => s.id === m.id && s.compiler === compiler);
      const attr = attribution(readsFor(toggleRows, m.id, m.stmtId, compiler, 'list'));
      const sc = scoreOne(st.class, attr, m.expected);
      const o0 = attribution(readsFor(toggleRows, m.id, m.stmtId, compiler, 'o0-invalid'));
      perCompiler[compiler] = { stock: st.class, restoring: attr.restoring, unanswered: attr.unanswered, outcome: sc.outcome, unique: sc.unique, o0Restoring: st.class === 'INVALID' ? o0.restoring : null };
    }
    const outcomes = Object.fromEntries(COMPILERS.map((c) => [c, perCompiler[c]]));
    return { ...m, perCompiler, plantGated: plantReading(outcomes, gated), plantAllCompilers: plantReading(outcomes, null) };
  });
  const counts = {};
  for (const compiler of COMPILERS) {
    counts[compiler] = { all: countOutcomes(plants.map((p) => p.perCompiler[compiler])) };
    for (const kind of [...new Set(plants.map((p) => p.kind))]) counts[compiler][kind] = countOutcomes(plants.filter((p) => p.kind === kind).map((p) => p.perCompiler[compiler]));
    const inv = plants.filter((p) => p.perCompiler[compiler].stock === 'INVALID');
    counts[compiler].invalidO0 = { n: inv.length, o0AttributedToExpected: inv.filter((p) => p.perCompiler[compiler].o0Restoring.some((t) => p.expected.includes(t))).length };
  }
  const tally = (key) => plants.reduce((a, p) => { a[p[key]] = (a[p[key]] || 0) + 1; return a; }, {});
  const summary = {
    schema: 'gw-toggle-l5-v1', phase: 'l5', versions: ctx.versions, toggles: pubToggles(toggles, sensor), sensor: sensorState(o, sensor),
    gate: { gated, perCompiler: gate.perCompiler },
    scoringRule: 'per (plant, compiler): correct = NULLIFIED at stock -O2 and an expected toggle restores; plant-level: attributed when >= 1 compiler deleted it (NULLIFIED) and every compiler that did attributes it correctly; not-deleted when no compiler deleted it at -O2 (LIVE, or INVALID = gone at -O0 already)',
    counts, plantGated: tally('plantGated'), plantAllCompilers: tally('plantAllCompilers'),
    plants, oneSided: oneSidedDisagreements(toggleRows, stock), compiles: ctx.compiles, problems: ctx.problems, integrity: ctx.integrity,
  };
  return summary;
}

// ---- phase b -----------------------------------------------------------------------

async function phaseB(o, outDir, ctx) {
  const { toggles, sensor, per } = loadToggles(o);
  const { gated, gate } = readGate();
  // the knockout lane writes the dev set to gw-knockout/ and the held-out set to gw-knockout/heldout/
  const defRel = o.split === 'dev' ? 'gw-knockout/nullified-O2.json' : 'gw-knockout/heldout/nullified-O2.json';
  const nullPath = o.nullified || labPath(defRel, { flag: 'nullified' });
  if (!existsSync(nullPath)) die(5, `phase b input not found: ${o.nullified ? o.nullified : `LAB/${defRel}`} (written by the knockout lane)`);
  const nullText = readFileSync(nullPath);
  const input = readNullified(JSON.parse(nullText.toString('utf8')));
  const rows = selectManifestRows(readJson(CORPUS_MANIFEST), o.split);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const labels = new Map();
  if (o.split === 'dev' && existsSync(LABELS_DEV)) for (const l of readJson(LABELS_DEV).labels) labels.set(l.id, new Set(l.erasers.map((e) => e.stmtId).filter(Boolean)));
  const skipped = { ...input.skipped };
  let entries = input.entries.filter((e) => { if (byId.has(e.id) && COMPILERS.includes(e.compiler)) return true; const k = byId.has(e.id) ? `compiler:${e.compiler}` : 'not-in-split'; skipped[k] = (skipped[k] || 0) + 1; return false; });
  entries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : a.compiler < b.compiler ? -1 : a.compiler > b.compiler ? 1 : a.stmtId < b.stmtId ? -1 : 1));
  if (o.limit) entries = entries.slice(0, o.limit);

  const lab = labPath('', { flag: 'out' }).replace(/\/$/, '');
  const fileMemo = new Map();
  const fileOf = (id) => {
    if (!fileMemo.has(id)) fileMemo.set(id, (async () => {
      const row = byId.get(id);
      const path = resolveRowPath(row, { repo: REPO, lab });
      const bytes = readFileSync(path);
      const srcSha = sha256(bytes);
      let rec = null;
      const cached = labPath(`gw-base/stmts/${id}.json`, { flag: 'out' });
      if (existsSync(cached)) { const r = readJson(cached); if (r.sha256 === srcSha && r.fn === row.fn) rec = r; }
      if (!rec) rec = await enumerateStmts(path, row.fn, { file: row.path });
      return { row, bytes, srcSha, rec };
    })());
    return fileMemo.get(id);
  };
  const jobs = entries.map((e) => ({ e }));
  const ctxJobs = await pool(jobs, async ({ e }) => {
    try {
      const f = await fileOf(e.id);
      if (e.sha256 && e.sha256 !== f.srcSha) ctx.problems.push({ id: e.id, problem: 'input sha256 differs from the file' });
      if (e.fn && e.fn !== f.row.fn) ctx.problems.push({ id: e.id, problem: `input fn ${e.fn} differs from the manifest's ${f.row.fn}` });
      const stmt = stmtById(f.rec, e.stmtId);
      if (!stmt) ctx.problems.push({ id: e.id, stmtId: e.stmtId, problem: 'stmtId not in the stmt-v1 record' });
      else if (e.inputSpan && (e.inputSpan[0] !== stmt.beginOffset || e.inputSpan[1] !== stmt.endOffset)) ctx.problems.push({ id: e.id, stmtId: e.stmtId, problem: 'input stmt range differs from the stmt-v1 record' });
      return { phase: 'b', id: e.id, file: f.row.path, pathBase: f.row.pathBase, bytes: f.bytes, srcSha: f.srcSha, fn: f.row.fn, stmt, stmtId: e.stmtId, compiler: e.compiler, toggles: per[e.compiler].applied, inputClass: e.inputClass, entry: e };
    } catch (err) {
      ctx.problems.push({ id: e.id, stmtId: e.stmtId, problem: `cannot prepare: ${err.message}` });
      return null;
    }
  }, o.conc);
  const ready = ctxJobs.filter(Boolean);
  const results = await runJobs(ready, ctx);
  const { stock, toggleRows } = writeOutputs(outDir, results);

  const stockAgreement = {};
  for (const s of stock) stockAgreement[s.class] = (stockAgreement[s.class] || 0) + 1;
  const attrs = [];
  for (const [i, s] of stock.entries()) {
    if (s.class !== 'NULLIFIED') continue;
    const job = ready[i];
    const a = attribution(readsFor(toggleRows, s.id, s.stmtId, s.compiler, 'list'));
    const lab1 = labels.get(s.id);
    const wipe = lab1 ? (lab1.has(s.stmtId) ? 'wipe' : 'non-wipe') : 'unlabelled';
    attrs.push({ id: s.id, stmtId: s.stmtId, compiler: s.compiler, fam: byId.get(s.id).fam, kind4: s.kind4, kind5: s.kind5, wipe, filterF: job.entry.filterF, ...a, gated: gated.includes(s.compiler) });
  }
  writeAtomic(join(outDir, 'attributions.jsonl'), jsonl(attrs));
  const tab = tabulate(attrs, { toggleIds: toggles.map((t) => t.id) });
  const summary = {
    schema: 'gw-toggle-b-v1', phase: 'b', split: o.split, versions: ctx.versions, toggles: pubToggles(toggles, sensor),
    sensor: sensorState(o, sensor), gate: { gated, perCompiler: gate.perCompiler },
    input: { sha256: sha256(nullText), total: input.total, kept: input.entries.length, skipped, measured: ready.length, limit: o.limit },
    stockRecomputed: stockAgreement, statementsNullified: attrs.length,
    ...tab, oneSided: oneSidedDisagreements(toggleRows, stock), compiles: ctx.compiles, problems: ctx.problems, integrity: ctx.integrity,
  };
  return summary;
}

// ---- --check -------------------------------------------------------------------------

async function runCheck(o) {
  const root = labPath('gw-toggle-matrix', { flag: 'rows' });
  let files;
  if (o.rows) files = [o.rows];
  else {
    if (!existsSync(root)) die(5, 'no toggle rows in LAB/gw-toggle-matrix yet');
    // the canonical outputs only: not the fault arms, smoke runs or supplementary runs
    files = readdirSync(root).filter((d) => CANONICAL_OUT.includes(d) && existsSync(join(root, d, 'rows-toggle.jsonl'))).sort().map((d) => join(root, d, 'rows-toggle.jsonl'));
  }
  const rows = [];
  for (const f of files) {
    if (!existsSync(f)) die(5, `rows file not found: ${f}`);
    for (const line of readFileSync(f, 'utf8').split('\n')) if (line.trim()) rows.push(JSON.parse(line));
  }
  if (!rows.length) die(5, 'no toggle rows to check');
  const sample = sampleRows(rows, o.n);
  const lab = labPath('', { flag: 'rows' }).replace(/\/$/, '');
  const scratch = labPath('gw-toggle-matrix/tmp', { flag: 'rows' });
  mkdirSync(scratch, { recursive: true });
  let bad = 0;
  for (const r of sample) {
    const label = `${r.phase} ${r.id} ${r.stmtId} ${r.compiler} ${r.level} [${r.toggleId}] ${r.arm}`;
    const path = resolveRowPath({ id: r.id, path: r.file, pathBase: r.pathBase }, { repo: REPO, lab });
    const bytes = readFileSync(path);
    if (sha256(bytes) !== r.sha256) { console.log(`MISMATCH ${label}: source sha256 changed`); bad++; continue; }
    const ko = knockout(bytes, r.stmtSpan);
    const opts = { compiler: r.compiler, level: r.level, toggle: r.toggle, fn: r.fn, cache: false, scratch };
    const w = await compileCell(bytes, { ...opts, variant: 'w' });
    const k = await compileCell(ko, { ...opts, variant: 'ko' });
    const fresh = { w, ko: k, restored: restoration(w, k).restored };
    const d = checkDiff(r, fresh);
    const pp = pairProblems(r);
    if (d.length || pp.length) { console.log(`MISMATCH ${label}: ${[...d, ...pp].join(', ')}`); bad++; } else console.log(`ok       ${label}: restored=${r.restored}`);
  }
  console.log(`check: ${sample.length - bad}/${sample.length} sampled rows agree (from ${rows.length} rows in ${files.length} file(s))`);
  return bad ? 1 : 0;
}

// ---- main ----------------------------------------------------------------------------

async function main(argv) {
  const o = parseArgs(argv);
  if (o.help) { console.log(USAGE); return 0; }
  if (o.check) return runCheck(o);
  const outDir = o.out || labPath(`gw-toggle-matrix/${outName(o)}`, { flag: 'out' });
  mkdirSync(outDir, { recursive: true });
  const ctx = makeCtx(o, outDir);
  mkdirSync(ctx.scratch, { recursive: true });
  await compilerInfo(ctx);
  const t0 = Date.now();
  const summary = o.phase === 'spikes' ? await phaseSpikes(o, outDir, ctx)
    : o.phase === 'l5' ? await phaseL5(o, outDir, ctx) : await phaseB(o, outDir, ctx);
  summary.fault = o.fault;
  summary.seconds = Math.round((Date.now() - t0) / 1000);
  writeAtomic(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  if (o.data && !o.limit) {
    const name = o.phase === 'b' ? `b-${o.split}.json` : `${o.phase}-dev.json`;
    writeAtomic(join(DATA, name), JSON.stringify(publicSummary(summary), null, 2) + '\n');
  }
  console.log(`phase ${o.phase}${o.phase === 'b' ? ` (${o.split})` : ''}: ${summary.seconds}s, compiles fresh ${ctx.compiles.fresh} cached ${ctx.compiles.cached}; problems ${ctx.problems.length}, integrity ${ctx.integrity.length}`);
  if (summary.gate && summary.gate.perCompiler) for (const [c, g] of Object.entries(summary.gate.perCompiler)) console.log(`  gate ${c}: ${g.attributed}/${g.of} ${g.pass ? 'pass' : 'FAIL'}`);
  if (ctx.integrity.length) {
    const by = {};
    for (const q of ctx.integrity) by[q.problem] = (by[q.problem] || 0) + 1;
    console.log(`INTEGRITY: ${JSON.stringify(by)}`);
    return 3;
  }
  return ctx.problems.length ? 2 : 0;
}

/**
 * The tracked form of a summary: no file paths, no run-dependent counters
 * (compiles, seconds: they differ between a cold and a warm cache, and the
 * tracked file should come out byte-identical on a rerun), and any absolute lab,
 * repository or home path inside a message replaced by a placeholder. The
 * sensor's flag string never reaches a summary (toggles go through publicToggle).
 */
function publicSummary(s) {
  const drop = new Set(['file', 'path', 'asmPath', 'compiles', 'seconds']);
  let text = JSON.stringify(s, (k, v) => (drop.has(k) ? undefined : v));
  const subs = [];
  if (process.env.LAB && process.env.LAB.trim()) subs.push([process.env.LAB.trim().replace(/\/+$/, ''), '<LAB>']);
  subs.push([REPO, '<repo>']);
  if (process.env.HOME && process.env.HOME.length > 1) subs.push([process.env.HOME, '<home>']);
  for (const [from, to] of subs) text = text.split(JSON.stringify(from).slice(1, -1)).join(to);
  return JSON.parse(text);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((e) => {
    console.error(e.message);
    process.exitCode = e.exitCode || 2;
  });
}

export { main };
