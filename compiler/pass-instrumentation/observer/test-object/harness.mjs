// Shared plumbing for the suites in this directory: compile a translation unit
// with `clang-18 -c` and the observer loaded, then read what it wrote.
//
// WHY THIS DIRECTORY. `../test/` is pure JS over recorded text and runs in a CI
// job that never builds the plugin; `../test-link/` needs a linker. These suites
// need the built `.so` and `clang-18` and nothing else -- no linker -- so they
// belong in the job that builds the plugin, beside test-link, and not in either
// existing directory.
//
// SKIP IS NOT PASS, as in test-link: without clang-18 and a built plugin every
// case FAILS. VG_OBS_COMPILE_ALLOW_SKIP=1 authorises the skip and names the case.
// The plugin is taken from OBS_PLUGIN, with the same default as
// scripts/noninvasive.mjs and test-link, so a run by hand after the README's
// cmake line needs no environment.
//
// Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SKIP_ENV = 'VG_OBS_COMPILE_ALLOW_SKIP';
export const PLUGIN = process.env.OBS_PLUGIN
  || join(homedir(), 'vg-build', 'pass-observer', 'libPropertyObserver.so');
export const CHECKER = join(dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'check-subject-resolution.mjs');

let missingNote = null;
export function missing() {
  if (missingNote !== null) return missingNote;
  const m = [];
  const r = spawnSync('clang-18', ['--version'], { encoding: 'utf8' });
  if (r.status !== 0) m.push('clang-18');
  if (!existsSync(PLUGIN)) m.push(`${PLUGIN} (build it, or set OBS_PLUGIN)`);
  missingNote = m.join(', ');
  return missingNote;
}

/** `skip:` value for a case: a reason only when skipping was authorised. */
export function gate(caseName) {
  if (missing() === '') return undefined;
  if (process.env[SKIP_ENV] !== '1') return undefined;
  // eslint-disable-next-line no-console
  console.log(`SKIPPED CASE: ${caseName} -- ${missing()} (authorised by ${SKIP_ENV}=1)`);
  return `${caseName}: ${missing()}`;
}

export function requireToolchain(caseName) {
  if (missing() === '') return;
  assert.fail(`${caseName}: ${missing()}. This is a failure, not a skip. Set ${SKIP_ENV}=1 to authorise skipping it.`);
}

/**
 * The parent's environment with every OBS_* variable removed, then `env` laid
 * over it. A developer shell that exports OBS_EFFECT_SYMBOLS from an earlier
 * experiment would otherwise leak into a case that is about leaving it unset.
 */
export function obsEnv(env) {
  const base = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('OBS_')) base[k] = v;
  return { ...base, ...env };
}

/** `clang-18 -O2 -c` with the observer loaded. */
export function compile({ cwd, args, env }) {
  const r = spawnSync('clang-18', [...args, `-fpass-plugin=${PLUGIN}`], {
    cwd, encoding: 'utf8', env: obsEnv(env), maxBuffer: 32 * 1024 * 1024,
  });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

/** The same, asynchronously, for the concurrency case. */
export function compileAsync({ cwd, args, env }) {
  return new Promise((resolve) => {
    const c = spawn('clang-18', [...args, `-fpass-plugin=${PLUGIN}`], { cwd, env: obsEnv(env) });
    let stderr = '';
    c.stderr.on('data', (d) => { stderr += d; });
    c.on('close', (status) => resolve({ status, stderr }));
  });
}

/**
 * Field counts of History.cpp's writers, for the "is this line torn" check.
 * A third copy, kept beside the other two for the reason test-link gives (this
 * suite must not import a lane under compiler/eval), and checked against the
 * writers by compiler/schema/record-arity.test.mjs like them.
 */
const RECORD_ARITY = Object.freeze({
  HANDSHAKE: 8, SUBJECTRES: 6, PASS: 6, EV: 11, UNIT: 6, SNAP: 6, SKIP: 4,
  SUMMARY: 19, HIST: 8, STATS: 7,
});
const ARITY = RECORD_ARITY;

/** One log, as records. */
export function readLog(path) {
  const text = readFileSync(path, 'utf8');
  const out = { text, handshakes: [], subjectRes: [], ev: [], summary: [], torn: [] };
  for (const raw of text.split('\n')) {
    if (raw === '') continue;
    const f = raw.split('\t');
    if (!(f[0] in ARITY) || f.length !== ARITY[f[0]]) { out.torn.push(raw.slice(0, 120)); continue; }
    if (f[0] === 'HANDSHAKE') out.handshakes.push({ moduleId: f[2], target: f[3], control: f[4], effectSymbols: f[5] });
    if (f[0] === 'SUBJECTRES') out.subjectRes.push({ moduleId: f[2], role: f[3], name: f[4], resolution: f[5] });
    if (f[0] === 'EV') out.ev.push({ pass: f[3], unit: f[5], role: f[7], count: Number(f[8]), state: f[9] });
    if (f[0] === 'SUMMARY') {
      out.summary.push({
        unit: f[1], role: f[3], firstLossPass: f[6], finalState: f[10], everPresent: f[11] === '1', fate: f[15],
      });
    }
  }
  return out;
}

/** The SUMMARY row of the unit named exactly `unit` (not a clone). */
export function summaryOf(log, unit) {
  return log.summary.find((s) => s.unit === unit) ?? null;
}

/** check-subject-resolution.mjs over some logs: its exit code and stdout. */
export function checker(paths, args = []) {
  const r = spawnSync(process.execPath, [CHECKER, ...args, ...paths], { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}
