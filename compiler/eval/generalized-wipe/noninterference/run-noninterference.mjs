#!/usr/bin/env node
/**
 * Lane "noninterference" (prereg.json experiments "idea3-noninterference").
 *
 * Does the secret survive in a running process, read by a differential: the same
 * binary run with 6 random secrets and 6 runs of one fixed secret, the dead stack
 * window read by the residue observer after the target function returns. See
 * README.md for the method, the rows and the results; lib/ holds the pure parts.
 *
 *   node run-noninterference.mjs --phase census                  # step 1: signature fit
 *   node run-noninterference.mjs --phase validate --conc 2       # step 2: hand-written variants
 *   node run-noninterference.mjs --phase cells    --conc 2       # step 3: file x cc x level x profile
 *   node run-noninterference.mjs --phase knockout --conc 2       # step 4: phenotype at -O0
 *   node run-noninterference.mjs --phase xb       --conc 2       # step 5: WipePin / WipePinGcc on RESIDUE cells
 *   node run-noninterference.mjs --phase l3       --conc 2 [--plants gw-corpus/l3/truth.json]
 *   node run-noninterference.mjs --phase l3 --split heldout --plants gw-corpus/l3-heldout/truth.json
 *   node run-noninterference.mjs --phase summary                 # data/dev-summary.json
 *   node run-noninterference.mjs --check [--index <rows.jsonl>] [--sample 10]
 *   node run-noninterference.mjs --rows --split heldout          # print the selected rows, run nothing
 *
 * Post-hoc (stage-4 follow-up, README "Post-hoc / deviations"; never part of `all`):
 *   --phase validate-heap / heap             the cells whose object lies outside the window
 *   --phase validate-added / added-harness   the cells no scenario fitted, with a post-hoc scenario
 *   --phase followup-knockout --split heldout  step 4 for the originals those two re-read
 *                                            (REVIEW.md §12), into heldout/followup-knockout/
 *
 * --split heldout reads id/path/fn of the held-out rows of corpus/data/corpus-manifest.json
 * and nothing else; it writes under LAB/gw-noninterference/heldout/. The stage-2
 * agent never ran it.
 *
 * Exit: 0 done / --check held; 1 --check mismatch; 2 a validation expectation failed;
 * 4 bad argument or LAB not set; 5 a tool, input or plugin is missing.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

import { labPath } from '../../lib/lab.mjs';
import { compileCell, knockout, pool, sha256, withControl, FLAGS, compilerVersion } from '../base/lib/cells.mjs';
import { dumpAst, parseAstStream, findFunction, enumerateStmts } from '../base/lib/stmts.mjs';
import { compile, bodyOf } from '../../ai-generated/lib/ablation-cell.mjs';
import { parseFrame, requiredBelow, WINDOW_MAX_BYTES } from '../../residue-tracer/lib/frame.mjs';
import { longestRun as needleRun } from '../../residue-tracer/lib/scan.mjs';
import {
  SCENARIOS, SCENARIO_NAMES, SECRET_STREAM_BYTES, scenarioOfFn, earlyStopSymbol, stubsSource, mainSource,
  variantSource, signatureFit, drawSecret, secretFileBytes, deliveryFor, needleFor, parseLog, deliveryOf,
  HEAP_VARIANTS, heapVariantSource, regionsOf, POST_HOC_NAMES, scenarioDef, postHocScenarioOfFn,
} from './lib/harness.mjs';
import { readCell, readWithObjectRegions, cutAtExecSp } from './lib/differential.mjs';
import { selectRows, parseArgs, resolveRowPath, structuralCandidates } from './lib/select.mjs';
import { phenotypeRows } from './lib/phenotype.mjs';
import { summarise } from './lib/summary.mjs';
import { followupBases, validationHeld, phenotypeSummary } from './lib/followup.mjs';

const run = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const GW = resolve(HERE, '..');
const REPO = resolve(GW, '../../..');
const LANE = 'gw-noninterference';
export const ROW_SCHEMA = 'ni-v1';
const COMPILERS = ['clang-18', 'gcc-13'];
const LEVELS = ['-O0', '-O2'];
const N_RAND = 6, N_FIXED = 6;
const BELOW_FLOOR = 4096;
const ABOVE = 512;
// A run normally takes milliseconds. 20 s through the validation and cells phases
// (no run there came near it); 5 s from the knockout phase on, where a knocked-out
// loop exit makes the target spin. See README, post-hoc.
const RUN_TIMEOUT_MS = 5000;
const HARNESS_FLAGS = ['-O0', '-std=gnu11', '-w', '-fcf-protection=none'];
// -no-pie: the observer reads the symbol address from .symtab and refuses a load bias.
// -z now: every PLT slot is bound at load. With lazy binding the first call of each
// libc function goes through the resolver, which saves the vector registers on the
// stack in a form that depends on the CPU's register-state tracking; measured here,
// 17 of 30 twelve-run cells of one fixed binary read spurious "secret-dependent"
// positions in that save area, and 0 of 30 with -z now. See README, harness decisions.
const LINK_FLAGS = ['-no-pie', '-Wl,-z,now'];
// The xb arm of compiler/eval/repair-reach: ext (barrier calls + zero copy) plus the buffer barrier.
const XB_ENV = { WPIN_SCOPE: 'module', WPIN_BARRIER_CALLS: '1', WPIN_ZERO_COPY: '1', WPIN_BUFFER_BARRIER: '1' };
const PLUGIN_REL = { 'clang-18': 'main1110c/llvm-repair-18/libWipePin.so', 'gcc-13': 'main1110c/gcc-repair-13/libWipePinGcc.so' };

function die(code, msg) { process.stderr.write(`run-noninterference: ${msg}\n`); process.exit(code); }

// ---- lab -----------------------------------------------------------------------

let ROOT, OUT;
function setupLab(split) {
  try { ROOT = labPath(LANE, { flag: 'lab' }); } catch (e) { die(e.exitCode || 4, e.message); }
  OUT = split === 'heldout' ? join(ROOT, 'heldout') : ROOT;
  for (const d of ['bin', 'harness', 'exe', 'xbcache', 'tmp']) mkdirSync(join(ROOT, d), { recursive: true });
  for (const d of ['rows']) mkdirSync(join(OUT, d), { recursive: true });
}
const labFile = (rel) => labPath(rel, { flag: 'lab' });
// a post-hoc phase that writes under a directory of its own logs there too
let LOG_DIR = null;
const log = (msg) => { const line = `${new Date().toISOString()} ${msg}\n`; process.stdout.write(line); try { appendFileSync(join(LOG_DIR || OUT, 'progress.log'), line); } catch { /* */ } };

function readJsonl(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
const appendRow = (path, row) => appendFileSync(path, `${JSON.stringify(row)}\n`);
const cellKeyOf = (r) => [r.id, r.variant, r.arm, r.compiler, r.level, r.profile, r.stop || 'return'].join('|');

// ---- tools ----------------------------------------------------------------------

async function observerPath() {
  const src = join(REPO, 'compiler/eval/residue-tracer/observer/residue-observer.c');
  const bin = join(ROOT, 'bin', `residue-observer-${sha256(readFileSync(src)).slice(0, 12)}`);
  if (!existsSync(bin)) {
    await run('gcc-13', ['-O2', '-std=gnu11', '-Wall', '-Wextra', '-o', `${bin}.tmp`, src], { timeout: 120000 });
    renameSync(`${bin}.tmp`, bin);
  }
  return bin;
}

const harnessCache = new Map();
/** main.o and stubs.o of a scenario for one compiler, always -O0. */
async function harnessObjs(scen, cc, { fixedWidthLog = false } = {}) {
  const key = `${scen}|${cc}|${fixedWidthLog ? 'fixed' : 'stock'}`;
  if (harnessCache.has(key)) return harnessCache.get(key);
  const p = (async () => {
    const m = mainSource(scen), s = stubsSource(scen, { fixedWidthLog });
    const tag = sha256(`${m}\0${s}\0${cc}\0${HARNESS_FLAGS.join(' ')}`).slice(0, 16);
    const dir = join(ROOT, 'harness', scen, cc, tag);
    mkdirSync(dir, { recursive: true });
    const out = { main: join(dir, 'main.o'), stubs: join(dir, 'stubs.o'), tag };
    if (!existsSync(out.main) || !existsSync(out.stubs)) {
      writeFileSync(join(dir, 'main.c'), m);
      writeFileSync(join(dir, 'stubs.c'), s);
      await run(cc, [...HARNESS_FLAGS, '-c', join(dir, 'main.c'), '-o', `${out.main}.tmp`], { timeout: 90000 });
      await run(cc, [...HARNESS_FLAGS, '-c', join(dir, 'stubs.c'), '-o', `${out.stubs}.tmp`], { timeout: 90000 });
      renameSync(`${out.main}.tmp`, out.main);
      renameSync(`${out.stubs}.tmp`, out.stubs);
    }
    return out;
  })();
  harnessCache.set(key, p);
  return p;
}

function pluginPath(cc) {
  const home = process.env.HOME || '';
  const p = join(home, 'vg-build', PLUGIN_REL[cc]);
  return existsSync(p) ? p : null;
}
const pluginSha = new Map();
function pluginDigest(cc) {
  if (!pluginSha.has(cc)) pluginSha.set(cc, sha256(readFileSync(pluginPath(cc))));
  return pluginSha.get(cc);
}
function cleanEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('WPIN_')) env[k] = v;
  return env;
}

/** The xb listing: the same bytes compileCell compiles (source + control), the repair plugin loaded. */
async function xbAsm(src, cc, level, scratch) {
  const so = pluginPath(cc);
  if (!so) return { exit: 'plugin-absent' };
  const bytes = withControl(src);
  const version = await compilerVersion(cc);
  const key = sha256(Buffer.concat([bytes, Buffer.from(`\0${cc}\0${version}\0${level}\0${JSON.stringify(FLAGS)}\0${pluginDigest(cc)}\0${JSON.stringify(XB_ENV)}`)]));
  const dir = join(ROOT, 'xbcache', key.slice(0, 2));
  const s = join(dir, `${key}.s`), meta = join(dir, `${key}.json`);
  if (existsSync(meta) && existsSync(s)) return { exit: 0, asmPath: s, key, record: JSON.parse(readFileSync(meta, 'utf8')).record };
  mkdirSync(dir, { recursive: true });
  const c = join(scratch, 'xb.c'), o = join(scratch, 'xb.s'), rec = join(scratch, 'xb.pin.json');
  writeFileSync(c, bytes);
  rmSync(rec, { force: true });
  const flag = cc.startsWith('clang') ? `-fpass-plugin=${so}` : `-fplugin=${so}`;
  const asm = await compile(cc, [level, flag], c, o, { env: { ...cleanEnv(), ...XB_ENV, WPIN_OUT: rec } });
  if (asm === null) return { exit: 'compile-failed', key };
  let record = null;
  try {
    const r = JSON.parse(readFileSync(rec, 'utf8'));
    record = {
      pinnedCount: r.pinnedCount ?? null,
      barrierCalls: r.barrierCalls?.barrierCount ?? null,
      zeroCopy: r.zeroCopy?.repairedCount ?? null,
      bufferBarriers: r.bufferBarriers?.barrierCount ?? r.bufferBarriers?.count ?? null,
    };
  } catch { record = null; }
  writeFileSync(`${s}.tmp`, asm); renameSync(`${s}.tmp`, s);
  writeFileSync(`${meta}.tmp`, JSON.stringify({ key, cc, level, plugin: pluginDigest(cc), env: XB_ENV, record }));
  renameSync(`${meta}.tmp`, meta);
  return { exit: 0, asmPath: s, key, record };
}

/**
 * Build the executable of one cell: the listing compileCell judged (stock) or the
 * repair build (xb), assembled and linked with the scenario's -O0 harness, -no-pie.
 * The frame of `fn` is read from objdump of that executable.
 * @returns {{ok, why?, exe?, frame?, bodySha?, compileControlHeld?, asmSha?, exeKey?, xbRecord?}}
 */
async function buildExe({ src, scen, cc, level, fn, variant, arm, slot, noCache = false, fixedWidthLog = false }) {
  let asmPath, bodySha = null, compileControlHeld = null, xbRecord = null;
  let tmpAsmDir = null;
  if (arm === 'xb') {
    const x = await xbAsm(src, cc, level, slot);
    if (x.exit !== 0) return { ok: false, why: `xb-${x.exit}` };
    asmPath = x.asmPath; xbRecord = x.record;
  } else if (noCache) {
    tmpAsmDir = mkdtempSync(join(slot, 'chk-'));
    const c = join(tmpAsmDir, 'src.c'), o = join(tmpAsmDir, 'src.s');
    writeFileSync(c, withControl(src));
    const asm = await compile(cc, [level], c, o);
    if (asm === null) return { ok: false, why: 'compile-failed' };
    asmPath = o;
    // the listing's whole-file sha carries the source file's name (.file); the
    // target's body is the comparable part
    const b = bodyOf(asm, fn);
    bodySha = b === null ? null : sha256(b);
  } else {
    const cell = await compileCell(src, { compiler: cc, level, fn, variant });
    if (cell.exit !== 0) return { ok: false, why: `compile-failed:${cell.exit}` };
    asmPath = cell.asmPath; bodySha = cell.bodySha; compileControlHeld = cell.controlHeld;
  }
  const asmText = readFileSync(asmPath);
  const asmSha = sha256(asmText);
  const h = await harnessObjs(scen, cc, { fixedWidthLog });
  const exeKey = sha256(`${asmSha}\0${cc}\0${h.tag}\0${LINK_FLAGS.join(' ')}`);
  const exeDir = join(ROOT, 'exe', exeKey.slice(0, 2));
  const exe = join(exeDir, `${exeKey}.exe`), meta = join(exeDir, `${exeKey}.json`);
  // Two jobs with the same bytes link the same executable: the second waits for
  // the first instead of renaming a new file over one that is being run (the
  // observer then finds no mapping of the path in /proc/<pid>/maps).
  if (!noCache) while (INFLIGHT.has(exeKey)) await INFLIGHT.get(exeKey);
  if (!noCache && existsSync(exe) && existsSync(meta)) {
    const m = JSON.parse(readFileSync(meta, 'utf8'));
    if (tmpAsmDir) rmSync(tmpAsmDir, { recursive: true, force: true });
    return { ok: m.ok, why: m.why, exe, frame: m.frame, bodySha, compileControlHeld, asmSha, exeKey, xbRecord };
  }
  let release = () => {};
  if (!noCache) INFLIGHT.set(exeKey, new Promise((r) => { release = r; }));
  try {
    return await linkExe({ asmPath, h, cc, fn, exe, meta, exeDir, slot, noCache, tmpAsmDir, bodySha, compileControlHeld, asmSha, exeKey, xbRecord });
  } finally {
    if (!noCache) { INFLIGHT.delete(exeKey); release(); }
  }
}

const INFLIGHT = new Map();

async function linkExe({ asmPath, h, cc, fn, exe, meta, exeDir, slot, noCache, tmpAsmDir, bodySha, compileControlHeld, asmSha, exeKey, xbRecord }) {
  mkdirSync(exeDir, { recursive: true });
  const work = mkdtempSync(join(slot, 'ln-'));
  const obj = join(work, 'cell.o'), out = join(work, 'cell.exe');
  let res;
  try {
    try { await run(cc, ['-c', asmPath, '-o', obj], { timeout: 90000 }); }
    catch (e) { res = { ok: false, why: 'assemble-failed' }; }
    if (!res) {
      try { await run(cc, [...LINK_FLAGS, obj, h.main, h.stubs, '-o', out], { timeout: 90000 }); }
      catch (e) {
        const und = /undefined reference to `([^']+)'/.exec(String(e.stderr || ''));
        res = { ok: false, why: und ? `link-undefined:${und[1]}` : 'link-failed' };
      }
    }
    if (!res) {
      const { stdout } = await run('objdump', ['-d', '--no-show-raw-insn', out], { timeout: 60000, maxBuffer: 256 * 1024 * 1024 });
      const frame = parseFrame(stdout, fn);
      res = { ok: true, frame: { parsed: frame.parsed, subjectBytes: frame.subjectBytes, form: frame.form, why: frame.why, requiredBelow: requiredBelow(frame) } };
      if (noCache) { renameSync(out, join(work, 'keep.exe')); res.exe = join(work, 'keep.exe'); res.work = work; }
      else { renameSync(out, `${exe}.tmp-${process.pid}`); renameSync(`${exe}.tmp-${process.pid}`, exe); }
    }
    if (!noCache) { writeFileSync(`${meta}.tmp-${process.pid}`, JSON.stringify(res)); renameSync(`${meta}.tmp-${process.pid}`, meta); }
  } finally {
    if (!noCache || !res?.ok) rmSync(work, { recursive: true, force: true });
    if (tmpAsmDir) rmSync(tmpAsmDir, { recursive: true, force: true });
  }
  return { ...res, exe: res.ok ? (res.exe || exe) : null, bodySha, compileControlHeld, asmSha, exeKey, xbRecord };
}

// ---- observing --------------------------------------------------------------------

let OBSERVER = null;

function spawnObserver(args, { env, stdinPath }) {
  return new Promise((resolveP) => {
    const stdinFd = stdinPath ? openSync(stdinPath, 'r') : 'ignore';
    const child = spawn(OBSERVER, args, { env, stdio: [stdinFd, 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => { if (err.length < 2000) err += d; });
    const t = setTimeout(() => { child.kill('SIGKILL'); }, RUN_TIMEOUT_MS);
    child.on('close', (code, signal) => {
      clearTimeout(t);
      if (typeof stdinFd === 'number') closeSync(stdinFd);
      resolveP({ code, signal, stderr: err });
    });
  });
}

/** Classify an observer failure as the harness's (the file was not exercised) or the instrument's. */
function failureKind(error) {
  const e = String(error || '');
  if (/exited \(code \d+\) before returning/.test(e)) return { harness: 'target-did-not-return' };
  if (/stopped on signal/.test(e)) return { harness: 'target-crashed' };
  if (/exited \(code \d+\) before .* was reached/.test(e)) return { harness: 'target-not-called' };
  return { why: `observer: ${e.slice(0, 80)}` };
}

/**
 * Run one cell: 6 random + 6 fixed runs, interleaved, then the differential reading.
 */
async function observeCell({ exe, frame, scen, fn, profile, slot, symbol = null, aboveOverride = null, below: belowFixed = null, nosecret = false, region = 'dead', objectRegions = false, cutAtExec = false }) {
  const sc = scenarioDef(scen);
  const need = frame?.requiredBelow;
  if (!frame || !frame.parsed) return { reading: { class: 'NOT_OBSERVED', reason: `subject-frame-unparsed:${frame?.why || ''}` } };
  const above = aboveOverride ?? ABOVE;
  let below = belowFixed ?? Math.max(BELOW_FLOOR, need);
  if (below + above > WINDOW_MAX_BYTES) return { reading: { class: 'NOT_OBSERVED', reason: 'window-over-max' } };
  if (belowFixed !== null && need > belowFixed) {
    return { reading: { class: 'NOT_OBSERVED', reason: `window-shallower-than-subject-frame:${need}` }, window: { below, above, requiredBelow: need } };
  }
  const p = (n) => join(slot, n);
  const Kfix = randomBytes(32);
  const Sfix = drawSecret(sc.secret.kind, SECRET_STREAM_BYTES, randomBytes);
  const Sconst = nosecret ? drawSecret(sc.secret.kind, SECRET_STREAM_BYTES, randomBytes) : null;
  const runs = [];
  const needles = { R: [], F: [] };
  for (let i = 0; i < N_RAND + N_FIXED; i++) {
    const set = i % 2 === 0 ? 'R' : 'F';
    const K = set === 'R' ? randomBytes(32) : Kfix;
    const S = set === 'R' ? (nosecret ? Sconst : drawSecret(sc.secret.kind, SECRET_STREAM_BYTES, randomBytes)) : Sfix;
    const dlv = deliveryFor(scen, S, profile);
    writeFileSync(p('secret.bin'), secretFileBytes(K, S));
    writeFileSync(p('needle.bin'), needleFor(scen, S));
    writeFileSync(p('k.bin'), K);
    for (const f of ['obs.json', 'win.bin', 'log.txt', 'regions.json']) rmSync(p(f), { force: true });
    let stdinPath = null;
    if (dlv.stdin) { writeFileSync(p('stdin.txt'), dlv.stdin); stdinPath = p('stdin.txt'); }
    const env = { VGNI: '1', ...dlv.env };
    const args = ['--needle', p('needle.bin'), '--control-needle', p('k.bin'), '--symbol', symbol || fn,
      '--out', p('obs.json'), '--window', p('win.bin'), '--below', String(below), '--above', String(above),
      ...(objectRegions ? ['--regions-log', p('log.txt'), '--regions-out', p('regions.json')] : []),
      '--', exe, p('secret.bin'), p('log.txt'), profile === 'failure' ? 'f' : 's'];
    const sp = await spawnObserver(args, { env, stdinPath });
    let obs = null;
    try { obs = JSON.parse(readFileSync(p('obs.json'), 'utf8')); } catch { obs = null; }
    const logEntries = existsSync(p('log.txt')) ? parseLog(readFileSync(p('log.txt'), 'utf8')) : [];
    const dl = deliveryOf(scen, logEntries);
    const r = { set, ok: false, why: null, harness: null, win: null, lo: null, K: Uint8Array.from(K), objects: dl.objects,
      delivered: dl.delivered, sinkReached: dl.sinkReached, gprHex: null, xmmHex: null };
    if (!obs) r.why = sp.signal ? `observer-killed:${sp.signal}` : 'observer-no-record';
    else if (!obs.ok) Object.assign(r, failureKind(obs.error));
    else if (!obs.stop?.matched || !obs.stop?.rspMatched) r.why = 'stop-mismatch';
    else if (!obs.text?.restoredMatchesFile) r.why = 'text-not-restored';
    else if (obs.window?.bytesRead !== obs.window?.requested) r.why = 'short-window';
    else {
      const win = new Uint8Array(readFileSync(p('win.bin')));
      // the second scan: the observer's own needle counts, recounted in JS over its dump
      const nd = needleFor(scen, S);
      const a1 = needleRun(win, nd).len === obs.stack.longestRunBytes;
      const a2 = needleRun(win, Uint8Array.from(K)).len === obs.stackControl.longestRunBytes;
      if (!a1 || !a2) r.why = 'second-scan-disagrees';
      else {
        r.ok = true; r.win = win; r.lo = obs.window.lo; r.gprHex = obs.gprHex; r.xmmHex = obs.xmmHex; needles[set].push(obs.stack.longestRunBytes);
        if (cutAtExec) r.execOff = Number.isInteger(obs.exec?.rsp) ? obs.exec.rsp - obs.window.lo : null;
      }
    }
    if (objectRegions) {
      let rg = null;
      try { rg = JSON.parse(readFileSync(p('regions.json'), 'utf8')); } catch { rg = null; }
      r.regions = rg && rg.logRead ? regionsOf(scen, rg.regions, dl.objects) : null;
    }
    if (r.harness) r.delivered = true; // a harness failure is reported as such, not as non-delivery
    runs.push(r);
    // A run the target never finished (a knockout can turn a loop infinite) or a
    // harness failure decides the cell's refusal already: the remaining runs
    // cannot turn it into a reading, so they are not spent.
    if (r.harness || /^observer-killed/.test(r.why || '')) break;
  }
  const mm = (xs) => (xs.length ? [Math.min(...xs), Math.max(...xs)] : null);
  const window = { below, above, requiredBelow: need ?? null, frameForm: frame.form };
  let reading;
  if (cutAtExec) {
    // post-hoc (README "Post-hoc / deviations"): the window is cut at the exec
    // stack pointer; the reading of the whole window, from the same runs, is kept
    // beside it as `uncut`
    const whole = readCell({ runs, below, above, region });
    const c = cutAtExecSp(runs, below, above);
    reading = c.refused ? { class: 'NOT_OBSERVED', reason: c.refused } : readCell({ runs: c.runs, below, above: c.above, region });
    reading.uncut = { class: whole.class, reason: whole.reason, runLen: whole.runLen, runStart: whole.runStart, inObject: whole.inObject };
    Object.assign(window, { aboveRead: above, above: c.refused ? null : c.above, execAboveRsp: c.refused ? null : c.execAboveRsp, cut: c.refused ? null : c.cut });
  } else {
    reading = objectRegions ? readWithObjectRegions({ runs, below, above }) : readCell({ runs, below, above, region });
  }
  return { reading, window, needle: { rand: mm(needles.R), fixed: mm(needles.F) },
    sinkReached: runs.every((r) => r.sinkReached) };
}

function rowOf({ unit, scen, variant, arm, cc, level, profile, build, obs, split, stop = null }) {
  const rd = obs?.reading || { class: 'HARNESS_MISMATCH', reason: build?.why || 'build-failed' };
  return {
    schema: ROW_SCHEMA, id: unit.id, split, scenario: scen, variant, arm, compiler: cc, level, profile,
    stop: stop || 'return',
    runLen: rd.runLen ?? null, class: rd.class, regs: rd.regs ?? null,
    reason: rd.reason ?? null, runStart: rd.runStart ?? null, secretBytes: rd.secretBytes ?? null,
    windowClass: rd.windowClass ?? null, inObject: rd.inObject ?? null, objectOffset: rd.objectOffset ?? null,
    objectBytes: rd.objectBytes ?? null, secretBytesInObject: rd.secretBytesInObject ?? null,
    control: rd.control ?? null, needle: obs?.needle ?? null, window: obs?.window ?? null,
    sinkReached: obs?.sinkReached ?? null,
    bodySha: build?.bodySha ?? null, compileControlHeld: build?.compileControlHeld ?? null,
    asmSha: build?.asmSha ?? null, exeKey: build?.exeKey ?? null, xbRecord: build?.xbRecord ?? null,
    nRand: rd.nRand ?? null, nFixed: rd.nFixed ?? null,
    ...(rd.objectRegion !== undefined ? { objectRegion: rd.objectRegion } : {}),
    ...(rd.uncut !== undefined ? { uncut: rd.uncut } : {}),
  };
}

// ---- slots (one scratch directory per concurrent job) --------------------------------

function makeSlots(n) {
  const free = [];
  for (let i = 0; i < n; i++) { const d = join(ROOT, 'tmp', `slot-${process.pid}-${i}`); mkdirSync(d, { recursive: true }); free.push(d); }
  return {
    async with(fn) { const d = free.pop(); try { return await fn(d); } finally { free.push(d); } },
    cleanup() { for (const d of free) rmSync(d, { recursive: true, force: true }); },
  };
}

// ---- units ------------------------------------------------------------------------------

function loadManifest(args) {
  const p = args.manifest ? resolve(args.manifest) : join(GW, 'corpus/data/corpus-manifest.json');
  return JSON.parse(readFileSync(p, 'utf8'));
}
function unitsFor(args) {
  const rows = selectRows(loadManifest(args), args.split, scenarioOfFn);
  let units = rows.map((r) => ({ ...r, abs: resolveRowPath(r, { lab: labFile, repo: REPO }) }));
  if (args.only) units = units.filter((u) => args.only.includes(u.id));
  if (args.limit) units = units.slice(0, args.limit);
  return units;
}

// ---- phases -----------------------------------------------------------------------------

async function phaseCensus() {
  const census = JSON.parse(readFileSync(join(GW, 'corpus/data/extern-census.json'), 'utf8'));
  const fit = signatureFit(census);
  writeFileSync(join(OUT, 'census.json'), JSON.stringify(fit, null, 1));
  for (const f of fit) log(`census ${f.scenario.padEnd(10)} files ${f.files} fit ${f.fit} misfit ${f.misfit}${f.unaccepted.length ? ` (${f.unaccepted.map((u) => u.sig).join('; ')})` : ''}`);
  return fit;
}

/**
 * Step 2: the hand-written variants, per scenario and compiler. The options are
 * for the post-hoc phases (validate-added, validate-early); the defaults are step 2.
 * Post-hoc for every phase: the early stop's window is cut at the exec stack
 * pointer (README "Post-hoc / deviations"); rows/validate.jsonl predates that.
 */
async function phaseValidate(args, { scenarios = SCENARIO_NAMES, rowsName = 'validate.jsonl', tag = 'validate', variants = null } = {}) {
  const conc = args.conc || 2;
  const slots = makeSlots(conc);
  const path = join(OUT, 'rows', rowsName);
  rmSync(path, { force: true });
  const jobs = [];
  for (const scen of scenarios.filter((x) => !args.only || args.only.includes(x))) {
    for (const cc of COMPILERS) {
      const fn = scenarioDef(scen).fn;
      const profs = scenarioDef(scen).profiles;
      jobs.push({ scen, cc, fn, name: 'retain', kind: 'retain', level: '-O0', profiles: profs, expect: 'RESIDUE' });
      jobs.push({ scen, cc, fn, name: 'retain', kind: 'retain', level: '-O2', profiles: ['success'], expect: 'RESIDUE' });
      jobs.push({ scen, cc, fn, name: 'wiped', kind: 'wiped', level: '-O0', profiles: profs, expect: 'NONE' });
      jobs.push({ scen, cc, fn, name: 'wiped-volatile', kind: 'wiped-volatile', level: '-O2', profiles: ['success'], expect: 'NONE' });
      jobs.push({ scen, cc, fn, name: 'wiped-early-stop', kind: 'wiped', level: '-O0', profiles: ['success'], expect: 'RESIDUE', early: true });
      jobs.push({ scen, cc, fn, name: 'nosecret', kind: 'retain', level: '-O0', profiles: ['success'], expect: 'NONE', nosecret: true });
      jobs.push({ scen, cc, fn, name: 'padded', kind: 'retain', level: '-O0', profiles: ['success'], expect: 'RESIDUE', pad: true });
      jobs.push({ scen, cc, fn, name: 'padded-fixed-window', kind: 'retain', level: '-O0', profiles: ['success'], expect: 'NOT_OBSERVED', pad: true, fixedBelow: BELOW_FLOOR });
      jobs.push({ scen, cc, fn, name: 'wiped-plain-O2', kind: 'wiped', level: '-O2', profiles: ['success'], expect: null });
    }
  }
  if (variants) jobs.splice(0, jobs.length, ...jobs.filter((j) => variants.includes(j.name)));
  const results = await pool(jobs, (j) => slots.with(async (slot) => {
    const src = Buffer.from(variantSource(j.scen, j.kind, { pad: !!j.pad }));
    const build = await buildExe({ src, scen: j.scen, cc: j.cc, level: j.level, fn: j.fn, variant: `validate:${j.name}`, arm: 'stock', slot });
    const out = [];
    for (const profile of j.profiles) {
      let obs = null;
      if (build.ok) {
        if (j.early) {
          // stop at the return of the stub that delivered the secret: inside the
          // target, before its wipe. The target's own frame is then ABOVE rsp, so
          // the window is widened upward and the whole of it is read.
          const sym = earlyStopSymbol(j.scen);
          const up = (build.frame.requiredBelow || 0) + 1024;
          obs = await observeCell({ exe: build.exe, frame: build.frame, scen: j.scen, fn: j.fn, profile, slot, symbol: sym, aboveOverride: up, region: 'all', cutAtExec: true });
        } else {
          obs = await observeCell({ exe: build.exe, frame: build.frame, scen: j.scen, fn: j.fn, profile, slot, nosecret: !!j.nosecret, below: j.fixedBelow ?? null });
        }
      }
      const row = rowOf({ unit: { id: `validate:${j.scen}:${j.name}` }, scen: j.scen, variant: j.name, arm: 'stock', cc: j.cc, level: j.level, profile, build, obs, split: 'validate', stop: j.early ? 'early' : null });
      row.expect = j.expect;
      row.pass = j.expect === null ? null
        : j.expect === 'NOT_OBSERVED' ? row.class === 'NOT_OBSERVED' && /^window-shallower/.test(row.reason || '')
          : row.class === j.expect;
      out.push(row);
      appendRow(path, row);
    }
    return out;
  }), conc);
  slots.cleanup();
  const rows = results.flat();
  const failed = rows.filter((r) => r.pass === false);
  for (const r of rows) {
    log(`${tag} ${r.scenario.padEnd(10)} ${r.compiler.padEnd(8)} ${r.level} ${r.profile.padEnd(7)} ${String(r.variant).padEnd(20)} `
      + `${String(r.class).padEnd(17)} run=${r.runLen ?? '-'} ctl=${r.control?.len ?? '-'} expect=${r.expect ?? '-'} ${r.pass === null ? '' : r.pass ? 'ok' : 'FAIL'}${r.reason ? ` [${r.reason}]` : ''}`
      + `${r.uncut ? ` uncut=${r.uncut.class}/${r.uncut.runLen ?? '-'}${r.uncut.inObject === false ? '/outside' : ''} execAboveRsp=${(r.window?.execAboveRsp || []).join('..') || '-'}` : ''}`);
  }
  log(`${tag}: ${rows.filter((r) => r.pass === true).length} ok, ${failed.length} failed, ${rows.filter((r) => r.pass === null).length} informative`);
  return { rows, failed };
}

/** Step 3: the corpus cells. */
async function phaseCells(args, units, { variantOf = () => 'w', arm = 'stock', rowsName = 'cells.jsonl', levels = LEVELS } = {}) {
  const conc = args.conc || 2;
  const path = join(OUT, 'rows', rowsName);
  const done = new Set(readJsonl(path).map(cellKeyOf));
  const slots = makeSlots(conc);
  const jobs = [];
  for (const u of units) for (const cc of COMPILERS) for (const level of levels) jobs.push({ u, cc, level });
  let n = 0;
  const t0 = Date.now();
  await pool(jobs, (j) => slots.with(async (slot) => {
    const { u, cc, level } = j;
    const scen = u.scenario;
    const variant = variantOf(u);
    const profiles = scen ? SCENARIOS[scen].profiles : ['success'];
    const todo = profiles.filter((profile) => !done.has(cellKeyOf({ id: u.id, variant, arm, compiler: cc, level, profile })));
    if (!todo.length) return;
    let build = null;
    if (!scen) build = { ok: false, why: 'no-harness-for-fn' };
    else {
      const src = readFileSync(u.abs);
      build = await buildExe({ src, scen, cc, level, fn: u.fn, variant, arm, slot });
    }
    for (const profile of todo) {
      const obs = build.ok ? await observeCell({ exe: build.exe, frame: build.frame, scen, fn: u.fn, profile, slot }) : null;
      appendRow(path, rowOf({ unit: u, scen, variant, arm, cc, level, profile, build, obs, split: args.split }));
    }
    if (++n % 20 === 0) log(`${rowsName}: ${n}/${jobs.length} builds (${Math.round((Date.now() - t0) / 1000)}s)`);
  }), conc);
  slots.cleanup();
  log(`${rowsName}: ${jobs.length} builds done`);
}

/** Statements to knock out in one file. */
async function knockoutPlan(u, labelledIds, splitAll) {
  let rec = null;
  const cached = labFile(`gw-base/stmts/${u.id}.json`);
  const src = readFileSync(u.abs);
  if (existsSync(cached)) {
    rec = JSON.parse(readFileSync(cached, 'utf8'));
    if (rec.sha256 !== sha256(src)) rec = null;
  }
  if (!rec) rec = await enumerateStmts(u.abs, u.fn, { file: u.path });
  const all = labelledIds.has(u.id) || splitAll;
  let ids;
  if (all) ids = new Set(rec.stmts.filter((s) => s.ablatable).map((s) => s.id));
  else {
    const decls = parseAstStream(await dumpAst(u.abs, u.fn));
    const fd = findFunction(decls, u.fn);
    ids = fd ? structuralCandidates(rec, fd) : new Set();
  }
  return { rec, ids, all };
}

/** Step 4: knockout at -O0 on files the -O0 cells read NONE (or FRAGMENT, reported apart). */
async function phaseKnockout(args, units) {
  const conc = args.conc || 2;
  const base = readJsonl(join(OUT, 'rows', 'cells.jsonl')).filter((r) => r.variant === 'w' && r.arm === 'stock' && r.level === '-O0');
  const labelled = new Set(JSON.parse(readFileSync(join(GW, 'labels/data/labels-dev.json'), 'utf8')).labels.map((l) => l.id));
  const path = join(OUT, 'rows', 'knockout.jsonl');
  const planPath = join(OUT, 'rows', 'knockout-plan.jsonl');
  const done = new Set(readJsonl(path).map(cellKeyOf));
  const planned = new Map(readJsonl(planPath).map((p) => [p.id, p]));
  const slots = makeSlots(conc);
  const jobs = [];
  for (const u of units) {
    const mine = base.filter((r) => r.id === u.id && (r.class === 'NONE' || r.class === 'FRAGMENT'));
    if (!mine.length) continue;
    let plan = planned.get(u.id);
    if (!plan) {
      try {
        const kp = await knockoutPlan(u, labelled, args.split === 'heldout');
        plan = { id: u.id, all: kp.all, stmtIds: [...kp.ids], nStmts: kp.rec.stmts.length, stmts: kp.rec.stmts.map((s) => ({ id: s.id, kind: s.kind, parentId: s.parentId, ablatable: s.ablatable, beginOffset: s.beginOffset, endOffset: s.endOffset, beginLine: s.beginLine, endLine: s.endLine })) };
      } catch (e) { plan = { id: u.id, all: null, stmtIds: [], error: String(e.message).slice(0, 120), stmts: [] }; }
      appendRow(planPath, plan);
      planned.set(u.id, plan);
    }
    for (const sid of plan.stmtIds) {
      const st = plan.stmts.find((s) => s.id === sid);
      for (const cc of COMPILERS) {
        const profs = mine.filter((r) => r.compiler === cc).map((r) => ({ profile: r.profile, baseClass: r.class }));
        if (profs.length) jobs.push({ u, st, cc, profs });
      }
    }
  }
  log(`knockout: ${jobs.length} (file, statement, compiler) builds planned`);
  let n = 0;
  const t0 = Date.now();
  await pool(jobs, (j) => slots.with(async (slot) => {
    const { u, st, cc, profs } = j;
    const variant = `ko:${st.id}`;
    const todo = profs.filter((p) => !done.has(cellKeyOf({ id: u.id, variant, arm: 'stock', compiler: cc, level: '-O0', profile: p.profile })));
    if (!todo.length) return;
    let src, build;
    try { src = knockout(readFileSync(u.abs), [[st.beginOffset, st.endOffset]]); build = await buildExe({ src, scen: u.scenario, cc, level: '-O0', fn: u.fn, variant, arm: 'stock', slot }); }
    catch (e) { build = { ok: false, why: `knockout-refused:${String(e.message).slice(0, 60)}` }; }
    for (const p of todo) {
      const obs = build.ok ? await observeCell({ exe: build.exe, frame: build.frame, scen: u.scenario, fn: u.fn, profile: p.profile, slot }) : null;
      const row = rowOf({ unit: u, scen: u.scenario, variant, arm: 'stock', cc, level: '-O0', profile: p.profile, build, obs, split: args.split });
      row.stmtId = st.id; row.baseClass = p.baseClass;
      appendRow(path, row);
    }
    if (++n % 25 === 0) log(`knockout: ${n}/${jobs.length} (${Math.round((Date.now() - t0) / 1000)}s)`);
  }), conc);
  slots.cleanup();
  writePhenotype(units);
}

/** Phenotype rows {id, stmtId, phenotype} from the knockout rows (lib/phenotype.mjs). */
function writePhenotype() {
  const ko = readJsonl(join(OUT, 'rows', 'knockout.jsonl'));
  const plans = new Map(readJsonl(join(OUT, 'rows', 'knockout-plan.jsonl')).map((p) => [p.id, p]));
  const out = phenotypeRows(ko, plans);
  writeFileSync(join(OUT, 'rows', 'phenotype.json'), JSON.stringify(out));
  log(`phenotype: ${out.length} statement rows, ${out.filter((d) => d.wipe).length} wipes (strict), ${out.filter((d) => d.wipeExtended).length} (with FRAGMENT bases)`);
}

/** Step 5: the xb arm on RESIDUE cells. */
async function phaseXb(args, units) {
  for (const cc of COMPILERS) if (!pluginPath(cc)) die(5, `the ${cc} repair plugin is missing (${PLUGIN_REL[cc]} under $HOME/vg-build)`);
  const conc = args.conc || 2;
  const cells = readJsonl(join(OUT, 'rows', 'cells.jsonl')).filter((r) => r.variant === 'w' && r.arm === 'stock' && r.class === 'RESIDUE');
  const byKey = new Map(units.map((u) => [u.id, u]));
  const path = join(OUT, 'rows', 'xb.jsonl');
  const done = new Set(readJsonl(path).map(cellKeyOf));
  const slots = makeSlots(conc);
  const groups = new Map();
  for (const r of cells) {
    if (!byKey.has(r.id)) continue;
    const k = `${r.id}|${r.compiler}|${r.level}`;
    if (!groups.has(k)) groups.set(k, { u: byKey.get(r.id), cc: r.compiler, level: r.level, profiles: [] });
    groups.get(k).profiles.push(r.profile);
  }
  const jobs = [...groups.values()];
  log(`xb: ${jobs.length} builds`);
  await pool(jobs, (j) => slots.with(async (slot) => {
    const todo = j.profiles.filter((profile) => !done.has(cellKeyOf({ id: j.u.id, variant: 'w', arm: 'xb', compiler: j.cc, level: j.level, profile })));
    if (!todo.length) return;
    const build = await buildExe({ src: readFileSync(j.u.abs), scen: j.u.scenario, cc: j.cc, level: j.level, fn: j.u.fn, variant: 'w', arm: 'xb', slot });
    for (const profile of todo) {
      const obs = build.ok ? await observeCell({ exe: build.exe, frame: build.frame, scen: j.u.scenario, fn: j.u.fn, profile, slot }) : null;
      appendRow(path, rowOf({ unit: j.u, scen: j.u.scenario, variant: 'w', arm: 'xb', cc: j.cc, level: j.level, profile, build, obs, split: args.split }));
    }
  }), conc);
  slots.cleanup();
}

/** The L3 plants (dev: gw-corpus/l3/truth.json). Reads id, labPath, fn, sourceId only. */
async function phaseL3(args) {
  const rel = args.plants || 'gw-corpus/l3/truth.json';
  const truth = JSON.parse(readFileSync(labFile(rel), 'utf8'));
  const units = (truth.plants || []).map((p) => ({ id: p.id, path: p.labPath, abs: labFile(p.labPath), fn: p.fn, scenario: scenarioOfFn(p.fn), sourceId: p.sourceId }));
  const lim = args.only ? units.filter((u) => args.only.includes(u.id)) : units;
  await phaseCells({ ...args, split: args.split }, lim, { rowsName: 'l3.jsonl' });
  writeFileSync(join(OUT, 'rows', 'l3-plants.json'), JSON.stringify(lim.map((u) => ({ id: u.id, sourceId: u.sourceId, scenario: u.scenario }))));
}

// ---- object regions (post-hoc, stage-4 follow-up) -----------------------------------

/**
 * The hand-written heap variants, read with the object regions. Run before any
 * corpus cell is read this way; exit 2 if an expectation fails. The stack
 * variant rows check that an object inside the window reads as before.
 */
async function phaseValidateHeap(args) {
  const conc = args.conc || 2;
  const slots = makeSlots(conc);
  const path = join(OUT, 'rows', 'validate-heap.jsonl');
  rmSync(path, { force: true });
  const jobs = [];
  for (const scen of Object.keys(HEAP_VARIANTS).sort()) {
    const fn = SCENARIOS[scen].fn;
    const profs = SCENARIOS[scen].profiles;
    for (const cc of COMPILERS) {
      jobs.push({ scen, cc, fn, name: 'heap-retain', kind: 'retain', level: '-O0', profiles: profs, expect: 'RESIDUE', heap: true });
      jobs.push({ scen, cc, fn, name: 'heap-retain', kind: 'retain', level: '-O2', profiles: profs, expect: 'RESIDUE', heap: true });
      jobs.push({ scen, cc, fn, name: 'heap-wiped', kind: 'wiped', level: '-O0', profiles: profs, expect: 'NONE', heap: true });
      jobs.push({ scen, cc, fn, name: 'heap-wiped-volatile', kind: 'wiped-volatile', level: '-O0', profiles: profs, expect: 'NONE', heap: true });
      jobs.push({ scen, cc, fn, name: 'heap-wiped-volatile', kind: 'wiped-volatile', level: '-O2', profiles: profs, expect: 'NONE', heap: true });
      jobs.push({ scen, cc, fn, name: 'heap-nosecret', kind: 'retain', level: '-O0', profiles: ['success'], expect: 'NONE', heap: true, nosecret: true });
      jobs.push({ scen, cc, fn, name: 'heap-wiped-plain-O2', kind: 'wiped', level: '-O2', profiles: ['success'], expect: null, heap: true });
      jobs.push({ scen, cc, fn, name: 'stack-retain', kind: 'retain', level: '-O0', profiles: ['success'], expect: 'RESIDUE', heap: false });
      jobs.push({ scen, cc, fn, name: 'stack-wiped', kind: 'wiped', level: '-O0', profiles: ['success'], expect: 'NONE', heap: false });
    }
  }
  const results = await pool(jobs, (j) => slots.with(async (slot) => {
    const src = Buffer.from(j.heap ? heapVariantSource(j.scen, j.kind) : variantSource(j.scen, j.kind));
    const build = await buildExe({ src, scen: j.scen, cc: j.cc, level: j.level, fn: j.fn, variant: `validate-heap:${j.name}`, arm: 'stock', slot, fixedWidthLog: true });
    const out = [];
    for (const profile of j.profiles) {
      const obs = build.ok ? await observeCell({ exe: build.exe, frame: build.frame, scen: j.scen, fn: j.fn, profile, slot, nosecret: !!j.nosecret, objectRegions: true }) : null;
      const row = rowOf({ unit: { id: `validate-heap:${j.scen}:${j.name}` }, scen: j.scen, variant: j.name, arm: 'stock', cc: j.cc, level: j.level, profile, build, obs, split: 'validate' });
      row.expect = j.expect;
      row.logFormat = 'fixed-width';
      // a heap variant must have been read through its region; a stack variant must not
      const viaRegion = !!row.objectRegion;
      row.pass = j.expect === null ? null : row.class === j.expect && viaRegion === j.heap;
      out.push(row);
      appendRow(path, row);
    }
    return out;
  }), conc);
  slots.cleanup();
  const rows = results.flat();
  const failed = rows.filter((r) => r.pass === false);
  for (const r of rows) {
    log(`validate-heap ${r.scenario.padEnd(7)} ${r.compiler.padEnd(8)} ${r.level} ${r.profile.padEnd(7)} ${String(r.variant).padEnd(20)} `
      + `${String(r.class).padEnd(17)} run=${r.runLen ?? '-'} obj=${r.objectRegion ? r.objectRegion.run : '-'} ctl=${r.control?.len ?? '-'} expect=${r.expect ?? '-'} ${r.pass === null ? '' : r.pass ? 'ok' : 'FAIL'}${r.reason ? ` [${r.reason}]` : ''}`);
  }
  log(`validate-heap: ${rows.filter((r) => r.pass === true).length} ok, ${failed.length} failed, ${rows.filter((r) => r.pass === null).length} informative`);
  return { rows, failed };
}

/**
 * The cells and plants the window refused because their object lies outside it
 * (UNOBSERVED_REGION, object-outside-window), read again with the object
 * regions into rows/heap.jsonl. The stored rows are not touched; each new row
 * names the row it re-reads (`from`, `replaces`).
 */
async function phaseHeap(args) {
  const conc = args.conc || 2;
  const path = join(OUT, 'rows', 'heap.jsonl');
  const done = new Set(readJsonl(path).map(cellKeyOf));
  const refused = (r) => r.class === 'UNOBSERVED_REGION' && r.reason === 'object-outside-window';
  const fromCells = readJsonl(join(OUT, 'rows', 'cells.jsonl')).filter(refused).map((r) => ({ r, from: 'cells' }));
  const fromL3 = readJsonl(join(OUT, 'rows', 'l3.jsonl')).filter(refused).map((r) => ({ r, from: 'l3' }));
  const units = new Map(unitsFor({ ...args, only: null, limit: null }).map((u) => [u.id, u]));
  if (fromL3.length) {
    const rel = args.plants || 'gw-corpus/l3/truth.json';
    const truth = JSON.parse(readFileSync(labFile(rel), 'utf8'));
    for (const p of truth.plants || []) units.set(p.id, { id: p.id, abs: labFile(p.labPath), fn: p.fn, scenario: scenarioOfFn(p.fn) });
  }
  const groups = new Map();
  for (const x of [...fromCells, ...fromL3]) {
    const k = `${x.from}|${x.r.id}|${x.r.variant}|${x.r.compiler}|${x.r.level}`;
    if (!groups.has(k)) groups.set(k, { ...x, profiles: [] });
    groups.get(k).profiles.push(x.r);
  }
  log(`heap: ${fromCells.length} cell rows and ${fromL3.length} plant rows refused as object-outside-window, ${groups.size} builds`);
  const slots = makeSlots(conc);
  await pool([...groups.values()], (g) => slots.with(async (slot) => {
    const u = units.get(g.r.id);
    const todo = g.profiles.filter((r) => !done.has(cellKeyOf(r)));
    if (!todo.length) return;
    let build;
    if (!u || !u.scenario) build = { ok: false, why: 'unit-not-found' };
    else build = await buildExe({ src: readFileSync(u.abs), scen: u.scenario, cc: g.r.compiler, level: g.r.level, fn: u.fn, variant: g.r.variant, arm: g.r.arm, slot, fixedWidthLog: true });
    for (const r of todo) {
      const obs = build.ok ? await observeCell({ exe: build.exe, frame: build.frame, scen: u.scenario, fn: u.fn, profile: r.profile, slot, objectRegions: true }) : null;
      const row = rowOf({ unit: { id: r.id }, scen: r.scenario, variant: r.variant, arm: r.arm, cc: r.compiler, level: r.level, profile: r.profile, build, obs, split: args.split });
      row.from = g.from;
      row.replaces = cellKeyOf(r);
      row.logFormat = 'fixed-width';
      appendRow(path, row);
    }
  }), conc);
  slots.cleanup();
  const rows = readJsonl(path);
  const t = {};
  for (const r of rows) { const k = `${r.from} ${r.class}${r.reason ? `:${r.reason}` : ''}`; t[k] = (t[k] || 0) + 1; }
  log(`heap: ${rows.length} rows: ${JSON.stringify(t)}`);
}

// ---- post-hoc scenarios (stage-4 follow-up) ------------------------------------------

/** The post-hoc scenarios' hand-written variants: step 2's jobs, into rows/validate-added.jsonl. */
function phaseValidateAdded(args) {
  return phaseValidate(args, { scenarios: POST_HOC_NAMES, rowsName: 'validate-added.jsonl', tag: 'validate-added' });
}

/**
 * The early-stop variant alone, for the ten scenarios and the post-hoc ones, with
 * the window cut at the exec stack pointer, into rows/validate-early.jsonl. Each
 * row also carries the reading of the whole window from the same runs (`uncut`).
 * rows/validate.jsonl and rows/validate-added.jsonl are not touched.
 */
function phaseValidateEarly(args) {
  return phaseValidate(args, { scenarios: [...SCENARIO_NAMES, ...POST_HOC_NAMES], rowsName: 'validate-early.jsonl', tag: 'validate-early', variants: ['wiped-early-stop'] });
}

/**
 * The cells and plants refused because none of the ten scenarios fits their
 * function (HARNESS_MISMATCH, no-harness-for-fn), read with a post-hoc scenario
 * into rows/added-harness.jsonl. Runs only after validate-added held for every
 * post-hoc scenario. The stored rows are not touched. Each new row names the row
 * it re-reads (`from`, `replaces`); a profile the stored rows did not have (they
 * were written with `success` only) has `replaces: null`.
 */
async function phaseAddedHarness(args) {
  const vrows = readJsonl(join(ROOT, 'rows', 'validate-added.jsonl'));
  if (!vrows.length) die(5, 'no rows/validate-added.jsonl: run --phase validate-added first');
  const failedV = vrows.filter((r) => r.pass === false).length;
  const unvalidated = POST_HOC_NAMES.filter((sc) => !vrows.some((r) => r.scenario === sc && r.pass === true));
  if (failedV || unvalidated.length) die(2, `validate-added did not hold (${failedV} failed; without a passing row: ${unvalidated.join(',') || '-'})`);
  const conc = args.conc || 2;
  const path = join(OUT, 'rows', 'added-harness.jsonl');
  const done = new Set(readJsonl(path).map(cellKeyOf));
  const refused = (r) => r.class === 'HARNESS_MISMATCH' && r.reason === 'no-harness-for-fn';
  const stored = [
    ...readJsonl(join(OUT, 'rows', 'cells.jsonl')).filter(refused).map((r) => ({ r, from: 'cells' })),
    ...readJsonl(join(OUT, 'rows', 'l3.jsonl')).filter(refused).map((r) => ({ r, from: 'l3' })),
  ];
  const fileUnits = new Map(unitsFor({ ...args, only: null, limit: null }).map((u) => [u.id, u]));
  const plantUnits = new Map();
  if (stored.some((x) => x.from === 'l3')) {
    const truth = JSON.parse(readFileSync(labFile(args.plants || 'gw-corpus/l3/truth.json'), 'utf8'));
    for (const p of truth.plants || []) plantUnits.set(p.id, { id: p.id, abs: labFile(p.labPath), fn: p.fn });
  }
  const groups = new Map();
  for (const x of stored) {
    const u = (x.from === 'l3' ? plantUnits : fileUnits).get(x.r.id);
    const scen = u ? postHocScenarioOfFn(u.fn) : null;
    if (!scen) continue;
    const k = `${x.from}|${x.r.id}|${x.r.variant}|${x.r.arm}|${x.r.compiler}|${x.r.level}`;
    if (!groups.has(k)) groups.set(k, { from: x.from, u, scen, r: x.r, stored: [] });
    groups.get(k).stored.push(x.r);
  }
  const fitted = [...groups.values()].reduce((a, g) => a + g.stored.length, 0);
  log(`added-harness: ${stored.length} rows refused as no-harness-for-fn, ${fitted} of them with a post-hoc scenario, ${groups.size} builds`);
  const slots = makeSlots(conc);
  await pool([...groups.values()], (g) => slots.with(async (slot) => {
    const keyOf = (profile) => cellKeyOf({ ...g.r, profile, stop: 'return' });
    const todo = scenarioDef(g.scen).profiles.filter((pr) => !done.has(keyOf(pr)));
    if (!todo.length) return;
    const build = await buildExe({ src: readFileSync(g.u.abs), scen: g.scen, cc: g.r.compiler, level: g.r.level, fn: g.u.fn, variant: g.r.variant, arm: g.r.arm, slot });
    for (const profile of todo) {
      const obs = build.ok ? await observeCell({ exe: build.exe, frame: build.frame, scen: g.scen, fn: g.u.fn, profile, slot }) : null;
      const row = rowOf({ unit: { id: g.r.id }, scen: g.scen, variant: g.r.variant, arm: g.r.arm, cc: g.r.compiler, level: g.r.level, profile, build, obs, split: args.split });
      const prev = g.stored.find((r) => r.profile === profile);
      row.from = g.from;
      row.replaces = prev ? cellKeyOf(prev) : null;
      row.harness = 'post-hoc';
      appendRow(path, row);
    }
  }), conc);
  slots.cleanup();
  const rows = readJsonl(path);
  const t = {};
  for (const r of rows) { const k = `${r.from} ${r.profile} ${r.class}${r.reason ? `:${r.reason}` : ''}`; t[k] = (t[k] || 0) + 1; }
  log(`added-harness: ${rows.length} rows: ${JSON.stringify(t)}`);
}

/**
 * Post-hoc (REVIEW.md §12): step 4 for the held-out originals whose -O0 cells
 * step 4 found refused (lib/followup.mjs). Bases: the -O0 as-written stock cells
 * of rows/heap.jsonl and rows/added-harness.jsonl that read NONE or FRAGMENT.
 * Plan: every ablatable statement (step 4's held-out plan). Each knockout cell
 * is made with its base's reading. Runs only after validate-heap and
 * validate-added held. Writes knockout.jsonl, knockout-plan.jsonl,
 * phenotype.json and progress.log under heldout/followup-knockout/; nothing
 * outside it is written but the content-addressed build caches.
 */
async function phaseFollowupKnockout(args) {
  const vh = validationHeld(readJsonl(join(ROOT, 'rows', 'validate-heap.jsonl')));
  const va = validationHeld(readJsonl(join(ROOT, 'rows', 'validate-added.jsonl')), { requireFixedWidth: false });
  if (!vh.held || !va.held) die(2, `followup-knockout: a validation did not hold (heap ${JSON.stringify(vh)}; added ${JSON.stringify(va)})`);
  const dir = join(OUT, 'followup-knockout');
  mkdirSync(dir, { recursive: true });
  LOG_DIR = dir;
  const heapRows = readJsonl(join(OUT, 'rows', 'heap.jsonl'));
  const addedRows = readJsonl(join(OUT, 'rows', 'added-harness.jsonl'));
  if (!heapRows.length && !addedRows.length) die(5, 'followup-knockout: no rows/heap.jsonl or rows/added-harness.jsonl to take bases from');
  const knockedOut = new Set(readJsonl(join(OUT, 'rows', 'knockout.jsonl')).map((r) => r.id));
  let fb;
  try { fb = followupBases({ heapRows, addedRows, knockedOut }); } catch (e) { die(5, `followup-knockout: ${e.message}`); }
  log(`followup-knockout: validations held (heap ${vh.expectations}, added ${va.expectations} expectations); ${fb.bases.length} files with a NONE/FRAGMENT -O0 base, ${fb.skipped.length} without`);
  for (const s of fb.skipped) log(`followup-knockout: no base for ${s.id} (${s.classesAtO0.join(' ')})`);
  const units = new Map(unitsFor({ ...args, only: null, limit: null }).map((u) => [u.id, u]));
  const path = join(dir, 'knockout.jsonl');
  const planPath = join(dir, 'knockout-plan.jsonl');
  const done = new Set(readJsonl(path).map(cellKeyOf));
  const planned = new Map(readJsonl(planPath).map((p) => [p.id, p]));
  const conc = args.conc || 2;
  const slots = makeSlots(conc);
  const jobs = [];
  for (const b of fb.bases) {
    const u = units.get(b.id);
    if (!u) die(5, `followup-knockout: ${b.id} is not a held-out unit`);
    const scen = b.reading === 'addedHarness' ? postHocScenarioOfFn(u.fn) : u.scenario;
    if (scen !== b.scenario) die(5, `followup-knockout: ${b.id}: the unit's scenario ${scen} is not its base rows' ${b.scenario}`);
    let plan = planned.get(b.id);
    if (!plan) {
      try {
        const kp = await knockoutPlan(u, new Set(), true);
        plan = { id: b.id, all: kp.all, stmtIds: [...kp.ids], nStmts: kp.rec.stmts.length, stmts: kp.rec.stmts.map((s) => ({ id: s.id, kind: s.kind, parentId: s.parentId, ablatable: s.ablatable, beginOffset: s.beginOffset, endOffset: s.endOffset, beginLine: s.beginLine, endLine: s.endLine })), reading: b.reading, scenario: b.scenario };
      } catch (e) { plan = { id: b.id, all: null, stmtIds: [], error: String(e.message).slice(0, 120), stmts: [], reading: b.reading, scenario: b.scenario }; }
      appendRow(planPath, plan);
      planned.set(b.id, plan);
    }
    for (const sid of plan.stmtIds) {
      const st = plan.stmts.find((s) => s.id === sid);
      for (const cc of COMPILERS) {
        const profs = b.profiles.filter((p) => p.compiler === cc);
        if (profs.length) jobs.push({ u, b, st, cc, profs });
      }
    }
  }
  log(`followup-knockout: ${jobs.length} (file, statement, compiler) builds planned`);
  let n = 0;
  const t0 = Date.now();
  await pool(jobs, (j) => slots.with(async (slot) => {
    const { u, b, st, cc, profs } = j;
    const variant = `ko:${st.id}`;
    const regions = b.reading === 'objectRegions';
    const todo = profs.filter((p) => !done.has(cellKeyOf({ id: u.id, variant, arm: 'stock', compiler: cc, level: '-O0', profile: p.profile })));
    if (!todo.length) return;
    let build;
    try { build = await buildExe({ src: knockout(readFileSync(u.abs), [[st.beginOffset, st.endOffset]]), scen: b.scenario, cc, level: '-O0', fn: u.fn, variant, arm: 'stock', slot, fixedWidthLog: regions }); }
    catch (e) { build = { ok: false, why: `knockout-refused:${String(e.message).slice(0, 60)}` }; }
    for (const p of todo) {
      const obs = build.ok ? await observeCell({ exe: build.exe, frame: build.frame, scen: b.scenario, fn: u.fn, profile: p.profile, slot, objectRegions: regions }) : null;
      const row = rowOf({ unit: u, scen: b.scenario, variant, arm: 'stock', cc, level: '-O0', profile: p.profile, build, obs, split: args.split });
      row.stmtId = st.id; row.baseClass = p.baseClass; row.base = p.base; row.reading = b.reading;
      if (regions) row.logFormat = 'fixed-width'; else row.harness = 'post-hoc';
      appendRow(path, row);
    }
    if (++n % 25 === 0) log(`followup-knockout: ${n}/${jobs.length} (${Math.round((Date.now() - t0) / 1000)}s)`);
  }), conc);
  slots.cleanup();
  const ko = readJsonl(path);
  const plans = new Map(readJsonl(planPath).map((p) => [p.id, p]));
  const phen = phenotypeRows(ko, plans);
  writeFileSync(join(dir, 'phenotype.json'), JSON.stringify(phen));
  const t = {};
  for (const r of ko) { const k = `${r.reading} ${r.baseClass}->${r.class}${r.reason ? `:${r.reason}` : ''}`; t[k] = (t[k] || 0) + 1; }
  log(`followup-knockout: ${ko.length} rows: ${JSON.stringify(t)}`);
  log(`followup-knockout: phenotype ${JSON.stringify(phenotypeSummary(phen))}`);
}

// ---- --check ------------------------------------------------------------------------

function sampleRows(rows, n) {
  const groups = new Map();
  const scored = rows.filter((r) => r.arm === 'stock' && r.variant === 'w').sort((a, b) => (sha256(cellKeyOf(a)) < sha256(cellKeyOf(b)) ? -1 : 1));
  for (const r of scored) { const k = `${r.compiler} ${r.level}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
  const keys = [...groups.keys()].sort();
  const out = [];
  for (let i = 0; out.length < n; i++) {
    let added = false;
    for (const k of keys) { const g = groups.get(k); if (i < g.length && out.length < n) { out.push(g[i]); added = true; } }
    if (!added) break;
  }
  return out;
}

async function runCheck(args) {
  const idx = args.index ? resolve(args.index) : join(OUT, 'rows', 'cells.jsonl');
  const rows = readJsonl(idx);
  if (!rows.length) die(5, `no rows in ${args.index ? 'the given index' : 'rows/cells.jsonl'}`);
  const units = new Map(unitsFor({ ...args, only: null, limit: null }).map((u) => [u.id, u]));
  const sample = sampleRows(rows, args.sample);
  const slots = makeSlots(1);
  let bad = 0;
  for (const r of sample) {
    const u = units.get(r.id);
    if (!u) { console.log(`MISMATCH ${cellKeyOf(r)}: unit not in the ${args.split} split`); bad++; continue; }
    const res = await slots.with(async (slot) => {
      const build = await buildExe({ src: readFileSync(u.abs), scen: u.scenario, cc: r.compiler, level: r.level, fn: u.fn, variant: r.variant, arm: 'stock', slot, noCache: true });
      const obs = build.ok ? await observeCell({ exe: build.exe, frame: build.frame, scen: u.scenario, fn: u.fn, profile: r.profile, slot }) : null;
      if (build.work) rmSync(build.work, { recursive: true, force: true });
      return { build, obs };
    });
    const fresh = rowOf({ unit: u, scen: u.scenario, variant: r.variant, arm: 'stock', cc: r.compiler, level: r.level, profile: r.profile, build: res.build, obs: res.obs, split: args.split });
    const diffs = [];
    if (fresh.class !== r.class) diffs.push(`class ${r.class} -> ${fresh.class}`);
    if (fresh.runLen !== r.runLen) diffs.push(`runLen ${r.runLen} -> ${fresh.runLen}`);
    if (fresh.bodySha !== r.bodySha || !r.bodySha) diffs.push('target body differs');
    if ((fresh.window?.requiredBelow ?? null) !== (r.window?.requiredBelow ?? null)) diffs.push('frame bound differs');
    if ((fresh.control?.held ?? null) !== (r.control?.held ?? null)) diffs.push('control differs');
    if (diffs.length) { bad++; console.log(`MISMATCH ${cellKeyOf(r)}: ${diffs.join('; ')}`); }
    else console.log(`ok ${cellKeyOf(r)}: ${r.class} runLen ${r.runLen}`);
  }
  slots.cleanup();
  console.log(`check: ${sample.length - bad}/${sample.length} rows recomputed without the cache agree`);
  process.exit(bad ? 1 : 0);
}

// ---- main ----------------------------------------------------------------------------

async function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (e) { die(e.exitCode || 4, e.message); }
  if (args.dryRows) {
    const rows = selectRows(loadManifest(args), args.split, scenarioOfFn);
    for (const r of rows) console.log(`${r.id}\t${r.pathBase}\t${r.fn}\t${r.scenario ?? '-'}`);
    console.log(`${rows.length} rows (${args.split})`);
    return;
  }
  setupLab(args.split);
  for (const k of Object.keys(process.env)) if (k.startsWith('WPIN_')) delete process.env[k];
  try { await run('objdump', ['--version'], { timeout: 10000 }); } catch { die(5, 'objdump is not on PATH'); }
  for (const cc of COMPILERS) { try { await compilerVersion(cc); } catch { die(5, `${cc} is not on PATH`); } }
  OBSERVER = await observerPath();
  if (args.check) return runCheck(args);
  const units = ['census', 'validate', 'summary', 'validate-heap', 'heap', 'validate-added', 'added-harness', 'validate-early', 'followup-knockout'].includes(args.phase) ? [] : unitsFor(args);
  const ph = args.phase;
  if (ph === 'census' || ph === 'all') await phaseCensus();
  // post-hoc phases (stage-4 follow-up); never part of 'all'
  if (ph === 'validate-heap') { const v = await phaseValidateHeap(args); if (v.failed.length) process.exitCode = 2; return; }
  if (ph === 'heap') return phaseHeap(args);
  if (ph === 'validate-added') { const v = await phaseValidateAdded(args); if (v.failed.length) process.exitCode = 2; return; }
  if (ph === 'validate-early') { const v = await phaseValidateEarly(args); if (v.failed.length) process.exitCode = 2; return; }
  if (ph === 'added-harness') return phaseAddedHarness(args);
  if (ph === 'followup-knockout') return phaseFollowupKnockout(args);
  if (ph === 'validate' || ph === 'all') { const v = await phaseValidate(args); if (v.failed.length && ph === 'validate') process.exitCode = 2; }
  if (ph === 'cells' || ph === 'all') await phaseCells(args, units);
  if (ph === 'knockout' || ph === 'all') await phaseKnockout(args, units);
  if (ph === 'xb' || ph === 'all') await phaseXb(args, units);
  // held-out: only with an explicit --plants (the held-out L3 plants, added in stage 3; an input path only)
  if ((ph === 'l3' || ph === 'all') && (args.split === 'dev' || (ph === 'l3' && args.plants))) await phaseL3(args);
  if (ph === 'summary' || ph === 'all') {
    const R = (n) => readJsonl(join(OUT, 'rows', n));
    const J = (path, dflt) => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : dflt);
    const s = summarise({
      cells: R('cells.jsonl'),
      table: args.split === 'dev' ? J(join(GW, '..', 'ai-generated', 'data', 'r2-build-rows.json'), []) : [],
      baseline: args.split === 'dev' ? J(join(GW, 'base', 'data', 'baseline-dev.json'), { T1: { files: [] } }) : { T1: { files: [] } },
      labels: args.split === 'dev' ? J(join(GW, 'labels', 'data', 'labels-dev.json'), { labels: [] }).labels : [],
      phen: J(join(OUT, 'rows', 'phenotype.json'), null),
      plans: R('knockout-plan.jsonl'),
      xb: R('xb.jsonl'),
      l3: R('l3.jsonl'),
      plants: J(join(OUT, 'rows', 'l3-plants.json'), []),
      val: R('validate.jsonl'),
    });
    const target = args.split === 'dev' ? join(HERE, 'data', 'dev-summary.json') : join(OUT, 'heldout-summary.json');
    writeFileSync(target, `${JSON.stringify(s, null, 1)}\n`);
    log(`summary written (${args.split})`);
  }
}

main().catch((e) => { process.stderr.write(`${e.stack || e}\n`); process.exit(5); });
