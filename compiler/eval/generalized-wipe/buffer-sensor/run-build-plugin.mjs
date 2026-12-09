#!/usr/bin/env node
/**
 * Build the buffer-sensor plugin (plugin/) outside the checkout and publish
 * the toggle another lane loads it with.
 *
 *   node run-build-plugin.mjs            # WSL; needs LAB, cmake, ninja, llvm-config-18, clang-18
 *
 * Build directory: $HOME/vg-build/gw-buffer-sensor/build (ninja -j2). The
 * module is then copied to $HOME/vg-build/gw-buffer-sensor/lib/
 * libGwBufferSensor-<sha256[0:12]>.so, so that the path (which is in every
 * cache key through the toggle) changes whenever the bytes do.
 *
 * Writes LAB/gw-buffer-sensor/toggle.json:
 *   {schema, toggle, fnPlaceholder, pluginPath, pluginSha256, sourceSha256,
 *    builtAt, llvm, clang, smoke}
 * `toggle` is the sensor toggle with the target function as "@FN@".
 *
 * Exit: 0 built and the smoke compile read as expected; 4 LAB not set;
 * 5 a tool is missing or the build / smoke failed.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { labPath } from '../../lib/lab.mjs';
import { FLAGS } from '../base/lib/cells.mjs';
import { sensorToggle, toggleTemplate, FN_PLACEHOLDER } from './lib/toggle.mjs';
import { compareBuilds } from './lib/ir-read.mjs';

const run = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const sha = (b) => createHash('sha256').update(b).digest('hex');
const die = (code, msg) => { process.stderr.write(`run-build-plugin: ${msg}\n`); process.exit(code); };

let LAB_OUT;
try { LAB_OUT = labPath('gw-buffer-sensor', { flag: 'lab' }); } catch (e) { die(e.exitCode || 4, e.message); }
const HOME = process.env.HOME;
if (!HOME) die(5, 'HOME is not set');
const BUILD_ROOT = join(HOME, 'vg-build', 'gw-buffer-sensor');
const BUILD = join(BUILD_ROOT, 'build');
const SRC = join(HERE, 'plugin');

async function tool(cmd, args, opts = {}) {
  try { return await run(cmd, args, { maxBuffer: 64 << 20, timeout: 600000, ...opts }); }
  catch (e) { die(5, `${cmd} ${args.join(' ')} failed: ${String(e.stderr || e.message).slice(0, 1500)}`); }
}

const llvmCmake = (await tool('llvm-config-18', ['--cmakedir'])).stdout.trim();
const llvmVersion = (await tool('llvm-config-18', ['--version'])).stdout.trim();
const clangVersion = (await tool('clang-18', ['--version'])).stdout.split('\n')[0].trim();
mkdirSync(BUILD_ROOT, { recursive: true });
await tool('cmake', ['-S', SRC, '-B', BUILD, '-G', 'Ninja', `-DLLVM_DIR=${llvmCmake}`, '-DCMAKE_BUILD_TYPE=Release']);
await tool('ninja', ['-C', BUILD, '-j2']);
const built = join(BUILD, 'libGwBufferSensor.so');
if (!existsSync(built)) die(5, 'the build produced no libGwBufferSensor.so');
const bytes = readFileSync(built);
const pluginSha256 = sha(bytes);
mkdirSync(join(BUILD_ROOT, 'lib'), { recursive: true });
const pluginPath = join(BUILD_ROOT, 'lib', `libGwBufferSensor-${pluginSha256.slice(0, 12)}.so`);
if (!existsSync(pluginPath) || sha(readFileSync(pluginPath)) !== pluginSha256) copyFileSync(built, pluginPath);

// Smoke: the probe in tag and sensor mode at -O2; the cleared-and-dead object
// must read delta > 0, the object cleared by a call nobody may delete delta 0.
const probe = join(HERE, 'probes', 'positive-control.c');
const tmp = mkdtempSync(join(tmpdir(), 'gwbs-smoke-'));
let smoke;
try {
  const ir = {};
  for (const mode of ['tag', 'sensor']) {
    const out = join(tmp, `${mode}.ll`);
    const t = sensorToggle(pluginPath, 'pc_target', { mode, names: true, ir: true }).split(' ');
    await tool('clang-18', [...FLAGS, '-O2', ...t, '-o', out, probe]);
    ir[mode] = readFileSync(out, 'utf8');
  }
  const cmp = compareBuilds(ir.tag, ir.sensor, 'pc_target');
  smoke = Object.fromEntries(cmp.objects.map((o) => [o.name, { delta: o.delta, stockWrites: o.stockWrites, sensorWrites: o.sensorWrites }]));
  if (!(cmp.objects.length === 3 && smoke.d && smoke.d.delta > 0 && smoke.k && smoke.k.delta === 0 && smoke.n && smoke.n.delta === 0)) {
    die(5, `smoke compile did not read as expected: ${JSON.stringify(smoke)}`);
  }
} finally { rmSync(tmp, { recursive: true, force: true }); }

mkdirSync(LAB_OUT, { recursive: true });
const rec = {
  schema: 'gw-buffer-sensor-toggle-v1',
  toggle: toggleTemplate(pluginPath),
  fnPlaceholder: FN_PLACEHOLDER,
  howTo: 'Replace fnPlaceholder with the target function name; append to compileCell as `toggle` (clang-18 only). '
    + 'Add "-mllvm -gwbs-mode=tag" for the census without barriers, "-mllvm -gwbs-objs=i,j" for barriers on those census indices only.',
  pluginPath,
  pluginSha256,
  sourceSha256: sha(readFileSync(join(SRC, 'BufferSensor.cpp'))),
  builtAt: new Date().toISOString(),
  llvm: llvmVersion,
  clang: clangVersion,
  smoke,
};
writeFileSync(join(LAB_OUT, 'toggle.json'), `${JSON.stringify(rec, null, 2)}\n`);
process.stdout.write(`built ${pluginPath}\nsha256 ${pluginSha256}\nsmoke ${JSON.stringify(smoke)}\n`);
