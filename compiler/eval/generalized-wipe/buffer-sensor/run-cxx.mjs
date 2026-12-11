#!/usr/bin/env node
/**
 * buffer-sensor on the C++ one-unit sources of compiler/eval/repair-reach/README.md
 * (section "C++"): the sensor reading, the two-pass repair, and its O4
 * confirmation by the residue observer.
 *
 *   node run-cxx.mjs [--conc 2] [--o4-runs 1]     # WSL; needs LAB, clang-18, clang++-18, gcc-13, objdump
 *
 * Sources. The fifteen cells of that section (thirteen sources; two of them
 * compiled a second time with extra flags) were assembled by the earlier lab
 * run as w.cpp / wo.cpp (the wipe written / replaced by ((void)0)) with the
 * extern "C" co-resident control appended. They are read from
 * LAB/final1111/CXX/run/main/<cell>/clang/O2/none/ and copied to
 * LAB/gw-buffer-sensor/cxx/src/<cell>/ before anything is compiled; their
 * sha256 go into the output. Single translation unit only: a function
 * template's repaired body can be dropped at link time in favour of another
 * unit's copy (repair-reach README, C++ section), which this run does not
 * model.
 *
 * Per cell, level (-O2, -O0) and variant (w, wo), compiled with clang++-18 and
 * the C++ flags of that run (-S -std=gnu++17 -w -fcf-protection=none, plus the
 * cell's extra flags): plain assembly, tag-mode assembly (+names; tagInert),
 * sensor assembly, tag-mode IR and sensor IR (+names). The reading is
 * lib/ir-read.mjs compareBuilds on the target function `handle`.
 *
 * Two-pass repair: the plugin again, barriers only on the census indices the
 * -O2 reading found delta-positive (-gwbs-objs). Confirmation is O4, never the
 * IR reading: the repaired listing is assembled, linked -no-pie with a -O0
 * harness that reads a random 32-byte tracer from a file into the object
 * (vg_fill), and run under a copy of compiler/eval/residue-tracer/observer/
 * residue-observer.c built in LAB/gw-buffer-sensor/cxx/o4/. The procedure is
 * the residue tracer's own (stop one instruction after `handle` returns, read
 * [rsp - below, rsp + above), longest run of the tracer, window grown to the
 * frame depth objdump gives), with these controls per cell:
 *   retain     the wo listing (no wipe): must read FULL
 *   o0-wiped   the w listing at -O0: must read NONE (the stop is after the wipe)
 *   nosecret   the stock w listing given a decoy tracer: must read NONE
 *   main-keep  every run: a second tracer K held unwiped in main's frame (the
 *              caller, -O0) must be read in full - the reader works and the
 *              window reaches the caller's frame. The shapes hold one buffer,
 *              so the residue tracer's in-frame co-resident needle is not
 *              available; the retain cell and the frame bound stand in for it.
 *
 * Output: LAB/gw-buffer-sensor/cxx/{rows.jsonl, cells.json, o4.json}.
 * Exit: 0 written; 4 LAB not set / bad argument; 5 an input or tool missing.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { labPath } from '../../lib/lab.mjs';
import { bodyOf, controlPresent, verdictOf, pool, CONTROL, toggleArgs } from '../base/lib/cells.mjs';
import { REPO } from '../base/lib/corpus.mjs';
import { longestRun, classify, needleSanity } from '../../residue-tracer/lib/scan.mjs';
import { parseFrame, requiredBelow, WINDOW_MAX_BYTES } from '../../residue-tracer/lib/frame.mjs';
import { sensorToggle } from './lib/toggle.mjs';
import { compareBuilds } from './lib/ir-read.mjs';
import { deltaPositive } from './lib/rows.mjs';

const run = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const sha = (b) => createHash('sha256').update(b).digest('hex');
const die = (code, msg) => { process.stderr.write(`run-cxx: ${msg}\n`); process.exit(code); };

let conc = 2, o4Runs = 1;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--conc') { conc = Number(argv[++i]); if (!Number.isInteger(conc) || conc < 1 || conc > 2) die(4, '--conc must be 1 or 2 (the lane worker budget)'); }
  else if (argv[i] === '--o4-runs') { o4Runs = Number(argv[++i]); if (!Number.isInteger(o4Runs) || o4Runs < 1) die(4, '--o4-runs must be a positive integer'); }
  else die(4, `unknown argument ${argv[i]}`);
}

let LAB, OUT;
try { LAB = labPath('', { flag: 'lab' }).replace(/\/+$/, ''); OUT = labPath('gw-buffer-sensor/cxx', { flag: 'lab' }); }
catch (e) { die(e.exitCode || 4, e.message); }
const T = JSON.parse(readFileSync(join(LAB, 'gw-buffer-sensor', 'toggle.json'), 'utf8'));
if (sha(readFileSync(T.pluginPath)) !== T.pluginSha256) die(5, 'plugin on disk does not match toggle.json');
const PLUGIN = T.pluginPath;

const FROM = join(LAB, 'final1111', 'CXX', 'run', 'main');
if (!existsSync(FROM)) die(5, 'LAB/final1111/CXX/run/main (the earlier C++ lab run) is missing');
// Extra flags of three cells, from the repair-reach README's C++ table.
const EXTRA = { s07_eh_memset_noexc: ['-fno-exceptions'], s08_eh_libcall: ['-fno-builtin'], s09_eh_libcall_noexc: ['-fno-builtin', '-fno-exceptions'] };
const FILL = ['s02_fill_int', 's02b_fill_uchar', 's03_fill_n', 's04_array_fill'];
const CXX = 'clang++-18';
const CXXFLAGS = ['-S', '-std=gnu++17', '-w', '-fcf-protection=none'];
const FN = 'handle';
const CTL_FN = /void\s+(\w+)\s*\(\s*void\s*\)\s*\{/.exec(CONTROL)[1];

// ---- sources ------------------------------------------------------------------------
const cellsIds = readdirSync(FROM).filter((d) => existsSync(join(FROM, d, 'clang', 'O2', 'none', 'w.cpp'))).sort();
if (cellsIds.length !== 15) die(5, `expected the 15 C++ cells, found ${cellsIds.length}`);
const SRC = join(OUT, 'src');
const sources = {};
for (const id of cellsIds) {
  mkdirSync(join(SRC, id), { recursive: true });
  sources[id] = {};
  for (const v of ['w', 'wo']) {
    const from = join(FROM, id, 'clang', 'O2', 'none', `${v}.cpp`);
    const to = join(SRC, id, `${v}.cpp`);
    copyFileSync(from, to);
    sources[id][v] = { path: to, sha256: sha(readFileSync(to)) };
  }
}

// ---- compile cache (C++: compileCell's FLAGS are C flags) ---------------------------------
const CACHE = join(OUT, 'cache');
mkdirSync(CACHE, { recursive: true });
const version = (await run(CXX, ['--version'])).stdout.split('\n')[0].trim();
async function cxx(srcPath, args) {
  const bytes = readFileSync(srcPath);
  const key = sha(Buffer.concat([bytes, Buffer.from(`\0${version}\0${JSON.stringify([...CXXFLAGS, ...args])}`)]));
  const s = join(CACHE, `${key}.s`), j = join(CACHE, `${key}.json`);
  if (existsSync(j)) { const e = JSON.parse(readFileSync(j, 'utf8')); return { key, exit: e.exit, text: e.exit === 0 ? readFileSync(s, 'utf8') : null, path: e.exit === 0 ? s : null }; }
  const tmp = `${s}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  let exit = 0, stderr = '';
  try { await run(CXX, [...CXXFLAGS, ...args, '-o', tmp, srcPath], { timeout: 120000, maxBuffer: 64 << 20 }); }
  catch (e) { exit = typeof e.code === 'number' ? e.code : String(e.code); stderr = String(e.stderr || '').slice(0, 2000); }
  if (exit === 0) renameSync(tmp, s); else rmSync(tmp, { force: true });
  writeFileSync(j, JSON.stringify({ exit, args: [...CXXFLAGS, ...args], stderr }));
  return { key, exit, text: exit === 0 ? readFileSync(s, 'utf8') : null, path: exit === 0 ? s : null };
}
const bsha = (text, fn) => { if (text === null) return null; const b = bodyOf(text, fn); return b === null ? null : sha(b); };

// ---- the reading -------------------------------------------------------------------------
const LEVELS = ['-O2', '-O0'];
const jobs = [];
for (const id of cellsIds) for (const level of LEVELS) jobs.push({ id, level });
const results = await pool(jobs, async ({ id, level }) => {
  const extra = EXTRA[id] ?? [];
  const tg = {
    plain: '',
    tagAsm: sensorToggle(PLUGIN, FN, { mode: 'tag', names: true }),
    sensorAsm: sensorToggle(PLUGIN, FN),
    tagIr: sensorToggle(PLUGIN, FN, { mode: 'tag', names: true, ir: true }),
    sensorIr: sensorToggle(PLUGIN, FN, { names: true, ir: true }),
  };
  const c = { w: {}, wo: {} };
  for (const v of ['w', 'wo']) for (const [k, t] of Object.entries(tg)) c[v][k] = await cxx(sources[id][v].path, [level, ...extra, ...toggleArgs(t)]);
  const cmp = {};
  for (const v of ['w', 'wo']) cmp[v] = c[v].tagIr.exit === 0 && c[v].sensorIr.exit === 0 ? compareBuilds(c[v].tagIr.text, c[v].sensorIr.text, FN) : null;
  const objsW = cmp.w ? deltaPositive(cmp.w.objects) : [];
  let repair = null;
  if (objsW.length) {
    const rt = sensorToggle(PLUGIN, FN, { objs: objsW });
    const rw = await cxx(sources[id].w.path, [level, ...extra, ...toggleArgs(rt)]);
    const rwo = await cxx(sources[id].wo.path, [level, ...extra, ...toggleArgs(rt)]);
    repair = { objs: objsW, exitW: rw.exit, exitWo: rwo.exit, verdict: verdictOf(rw.text, rwo.text, FN).verdict, asmPathW: rw.path };
  }
  const plainW = c.w.plain.text;
  return {
    id, level, extraFlags: extra,
    exits: Object.fromEntries(['w', 'wo'].flatMap((v) => Object.keys(tg).map((k) => [`${v}.${k}`, c[v][k].exit]))),
    stockVerdict: verdictOf(c.w.plain.text, c.wo.plain.text, FN).verdict,
    sensorVerdict: verdictOf(c.w.sensorAsm.text, c.wo.sensorAsm.text, FN).verdict,
    tagInert: bsha(c.w.tagAsm.text, FN) !== null && bsha(c.w.tagAsm.text, FN) === bsha(plainW, FN) && bsha(c.w.tagAsm.text, CTL_FN) === bsha(plainW, CTL_FN),
    controlHeld: plainW !== null && controlPresent(plainW).ok && bsha(c.w.sensorAsm.text, CTL_FN) === bsha(plainW, CTL_FN),
    objectsW: cmp.w ? cmp.w.objects.map(({ sensorOnly, ...r }) => ({ ...r, sensorOnly })) : null,
    objectsWo: cmp.wo ? cmp.wo.objects.map(({ sensorOnly, ...r }) => ({ ...r, sensorOnly })) : null,
    deltaW: cmp.w ? cmp.w.objects.reduce((s, o) => s + o.delta, 0) : null,
    deltaWo: cmp.wo ? cmp.wo.objects.reduce((s, o) => s + o.delta, 0) : null,
    untaggedAllocasW: cmp.w ? cmp.w.sensorUntaggedAllocas : null,
    repair: repair ? { objs: repair.objs, exitW: repair.exitW, exitWo: repair.exitWo, verdictO1: repair.verdict } : null,
    _paths: { stockW: c.w.plain.path, stockWo: c.wo.plain.path, repairW: repair ? repair.asmPathW : null },
  };
}, conc);

// ---- O4 ----------------------------------------------------------------------------------
const O4 = join(OUT, 'o4');
const BIN = join(O4, 'bin'), BUILD = join(O4, 'build'), OBS = join(O4, 'obs');
for (const d of [BIN, BUILD, OBS]) mkdirSync(d, { recursive: true });
const observerSrc = join(O4, 'residue-observer.c');
copyFileSync(join(REPO, 'compiler', 'eval', 'residue-tracer', 'observer', 'residue-observer.c'), observerSrc);
const observer = join(BIN, 'residue-observer');
try { await run('gcc-13', ['-O2', '-std=gnu11', '-Wall', '-Wextra', '-o', observer, observerSrc], { timeout: 120000 }); }
catch (e) { die(5, `observer did not build: ${String(e.stderr || e.message).slice(0, 600)}`); }

const OPAQUE = `#include <unistd.h>
int vg_fd = -1;
int vg_depth = 0;
void vg_may_throw(void) {}
void vg_fill(unsigned char *p, unsigned long n) {
  unsigned long got = 0;
  while (got < n) { long r = read(vg_fd, p + got, n - got); if (r <= 0) break; got += (unsigned long)r; }
}
void vg_use(const unsigned char *p, unsigned long n) {
  volatile unsigned char sink = 0;
  for (unsigned long i = 0; i < n; i++) sink ^= p[i];
  (void)sink;
}
void vgctl_fill(unsigned char *p, unsigned long n) { (void)p; (void)n; }
void vgctl_use(const unsigned char *p, unsigned long n) { (void)p; (void)n; }
`;
const MAIN = `#include <fcntl.h>
#include <unistd.h>
extern int vg_fd;
void handle(void);
void vg_use(const unsigned char *p, unsigned long n);
int main(int argc, char **argv) {
  unsigned char keep[32];
  if (argc < 2) return 2;
  vg_fd = open(argv[1], O_RDONLY);
  if (vg_fd < 0) return 3;
  if (pread(vg_fd, keep, sizeof keep, 32) != (long)sizeof keep) return 4;
  handle();
  vg_use(keep, sizeof keep);
  close(vg_fd);
  return 0;
}
`;
writeFileSync(join(BUILD, 'opaque.c'), OPAQUE);
writeFileSync(join(BUILD, 'main.c'), MAIN);
for (const u of ['opaque', 'main']) await run('clang-18', ['-O0', '-std=gnu11', '-w', '-fcf-protection=none', '-c', join(BUILD, `${u}.c`), '-o', join(BUILD, `${u}.o`)]);

const draw = () => { for (;;) { const b = randomBytes(32); if (needleSanity(new Uint8Array(b)).ok) return b; } };
const A = draw(), K = draw(), B = draw();
const needleA = join(O4, 'needle-a.bin'), needleK = join(O4, 'needle-k.bin');
const tracerMain = join(O4, 'tracer-main.bin'), tracerDecoy = join(O4, 'tracer-decoy.bin');
writeFileSync(needleA, A); writeFileSync(needleK, K);
writeFileSync(tracerMain, Buffer.concat([A, K])); writeFileSync(tracerDecoy, Buffer.concat([B, K]));

async function observe(tag, asmPath, decoy) {
  if (!asmPath) return { tag, measured: false, why: 'no-listing' };
  const obj = join(BUILD, `${tag}.o`), exe = join(BUILD, `${tag}.exe`);
  try { await run(CXX, ['-c', asmPath, '-o', obj]); } catch (e) { return { tag, measured: false, why: 'assemble-failed' }; }
  try { await run(CXX, ['-no-pie', obj, join(BUILD, 'opaque.o'), join(BUILD, 'main.o'), '-o', exe]); } catch (e) { return { tag, measured: false, why: `link-failed: ${String(e.stderr || '').slice(0, 200)}` }; }
  const { stdout } = await run('objdump', ['-d', '--no-show-raw-insn', exe], { maxBuffer: 64 << 20 });
  const frame = parseFrame(stdout, FN);
  const need = requiredBelow(frame);
  const above = 256;
  const below = Number.isInteger(need) ? Math.min(Math.max(4096, need), WINDOW_MAX_BYTES - above) : 4096;
  const reads = [];
  for (let r = 0; r < o4Runs; r++) {
    const oj = join(OBS, `${tag}.${r}.json`), win = join(OBS, `${tag}.${r}.win.bin`);
    try {
      await run(observer, ['--needle', needleA, '--control-needle', needleK, '--symbol', FN, '--out', oj, '--window', win,
        '--below', String(below), '--above', String(above), '--', exe, decoy ? tracerDecoy : tracerMain], { timeout: 60000 });
    } catch { /* the observer writes its own record on failure */ }
    let obs = null;
    try { obs = JSON.parse(readFileSync(oj, 'utf8')); } catch { obs = null; }
    let mine = null, mineK = null;
    if (obs && obs.ok && existsSync(win)) {
      const w = new Uint8Array(readFileSync(win));
      mine = longestRun(w, new Uint8Array(A)).len;
      mineK = longestRun(w, new Uint8Array(K)).len;
    }
    const measured = !!(obs && obs.ok && obs.stop && obs.stop.matched && obs.stop.rspMatched
      && frame.parsed && Number.isInteger(need) && below >= need
      && obs.stackControl && obs.stackControl.longestRunBytes === K.length
      && mine === obs.stack.longestRunBytes && mineK === obs.stackControl.longestRunBytes);
    reads.push({
      measured,
      why: measured ? null : (!obs ? 'no-record' : !obs.ok ? `observer: ${obs.error}` : !frame.parsed ? `frame: ${frame.why}` : 'a control or check failed'),
      stack: obs && obs.ok ? obs.stack.longestRunBytes : null,
      reading: obs && obs.ok ? classify(obs.stack.longestRunBytes, A.length) : 'NOT_OBSERVED',
      keepInMain: obs && obs.ok ? obs.stackControl.longestRunBytes : null,
      gpr: obs && obs.ok ? obs.gpr.longestRunBytes : null,
      xmm: obs && obs.ok ? obs.xmm.longestRunBytes : null,
      stop: obs && obs.ok ? { matched: obs.stop.matched, rspMatched: obs.stop.rspMatched } : null,
      scanAgrees: mine === null ? null : mine === obs.stack.longestRunBytes && mineK === obs.stackControl.longestRunBytes,
    });
  }
  return { tag, frameBytes: frame.parsed ? frame.subjectBytes : null, below, above, exeSha256: existsSync(exe) ? sha(readFileSync(exe)) : null, reads,
    measured: reads.every((x) => x.measured), reading: reads.every((x) => x.reading === reads[0].reading) ? reads[0].reading : 'UNSTABLE' };
}

const byKey = new Map(results.map((r) => [`${r.id} ${r.level}`, r]));
const o4 = [];
for (const id of cellsIds) {   // ptrace: one run at a time
  const r2 = byKey.get(`${id} -O2`), r0 = byKey.get(`${id} -O0`);
  const cells = {
    stock: await observe(`${id}.stock-w-O2`, r2._paths.stockW, false),
    repair: r2._paths.repairW ? await observe(`${id}.repair-w-O2`, r2._paths.repairW, false) : { measured: false, why: 'no delta-positive object: nothing to repair', reading: null },
    retain: await observe(`${id}.retain-wo-O2`, r2._paths.stockWo, false),
    o0wiped: await observe(`${id}.stock-w-O0`, r0._paths.stockW, false),
    nosecret: await observe(`${id}.nosecret-w-O2`, r2._paths.stockW, true),
  };
  const controlsHold = cells.retain.measured && cells.retain.reading === 'FULL'
    && cells.o0wiped.measured && cells.o0wiped.reading === 'NONE'
    && cells.nosecret.measured && cells.nosecret.reading === 'NONE';
  o4.push({
    id,
    controlsHold,
    stockReading: cells.stock.measured ? cells.stock.reading : 'NOT_OBSERVED',
    repairReading: r2._paths.repairW ? (cells.repair.measured ? cells.repair.reading : 'NOT_OBSERVED') : 'NO_REPAIR',
    repairConfirmed: controlsHold && cells.repair.measured && cells.repair.reading === 'NONE',
    lossConfirmed: controlsHold && cells.stock.measured && cells.stock.reading !== 'NONE',
    cells,
  });
}

// ---- write -------------------------------------------------------------------------------
const clean = results.map(({ _paths, ...r }) => r);
writeFileSync(join(OUT, 'rows.jsonl'), clean.map((r) => JSON.stringify(r)).join('\n') + '\n');
writeFileSync(join(OUT, 'o4.json'), `${JSON.stringify({ schema: 'gw-buffer-sensor-o4-v1', procedure: 'residue-tracer', needleLen: 32, runsPerCell: o4Runs, observerSha256: sha(readFileSync(observer)), rows: o4 }, null, 2)}\n`);
writeFileSync(join(OUT, 'cells.json'), `${JSON.stringify({ schema: 'gw-buffer-sensor-cxx-v1', compiler: version, flags: CXXFLAGS, fn: FN, plugin: T.pluginSha256, sources: Object.fromEntries(cellsIds.map((id) => [id, { w: sources[id].w.sha256, wo: sources[id].wo.sha256, extra: EXTRA[id] ?? [] }])) }, null, 2)}\n`);
const fill = FILL.map((id) => {
  const r = byKey.get(`${id} -O2`);
  const x = o4.find((y) => y.id === id);
  return { id, stockVerdict: r.stockVerdict, deltaW: r.deltaW, deltaWo: r.deltaWo, repairObjs: r.repair ? r.repair.objs : null, repairO1: r.repair ? r.repair.verdictO1 : null, stockO4: x.stockReading, repairO4: x.repairReading, controlsHold: x.controlsHold, repairConfirmed: x.repairConfirmed };
});
process.stdout.write(`${JSON.stringify({ fill, deltaPositiveO2: FILL.filter((id) => byKey.get(`${id} -O2`).deltaW > 0).length, repairConfirmed: fill.filter((f) => f.repairConfirmed).length }, null, 1)}\n`);
