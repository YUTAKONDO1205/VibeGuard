// Command execution for the shared oracle library.
//
// Ported 2026-12-22 from the measurement workspace: `run`, `sha256File`,
// `evidencePath` and `toolchainProvenance`, which are what the runners here
// import, directly or through compile.mjs. `run` is unchanged.
//
// It pins the environment (LC_ALL/LANG/TZ) so that compiler output is
// byte-stable across re-runs, and every compile uses a relative path from a
// fixed cwd, because absolute paths are written into IR dumps in dozens of
// places.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Two levels above this file: `<ROOT>/scripts/lib/run.mjs` in the tree
// run-repro.mjs lays out. It is derived from the file's position and has no
// override: everything compile.mjs writes goes under ROOT, so a copy of the
// tree always writes into the copy.
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..', '..');

const FIXED_ENV = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  LC_ALL: 'C',
  LANG: 'C',
  TZ: 'UTC',
};

/**
 * Run a command with a pinned environment.
 * Returns { status, stdout, stderr, argv, cwd }.
 * Never throws on a non-zero exit; callers decide what a failure means.
 */
export function run(cmd, args, opts = {}) {
  const cwd = opts.cwd || ROOT;
  const env = { ...FIXED_ENV, ...(opts.env || {}) };
  const r = spawnSync(cmd, args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
  });
  if (r.error) {
    return {
      status: -1,
      stdout: '',
      stderr: String(r.error.message),
      argv: [cmd, ...args],
      cwd,
      spawnError: true,
    };
  }
  return {
    status: r.status,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    argv: [cmd, ...args],
    cwd,
  };
}

const forwardSlashes = (p) => String(p).split(path.sep).join('/');

/**
 * A path as a record may carry it: relative to ROOT when it is inside, and
 * unchanged otherwise. An unrecognised absolute path stays visible on purpose.
 */
export function evidencePath(p) {
  if (typeof p !== 'string' || p === '') return p;
  const s = forwardSlashes(p);
  const root = forwardSlashes(ROOT);
  if (s === root) return '.';
  return s.startsWith(root + '/') ? s.slice(root.length + 1) : s;
}

export function sha256File(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

/**
 * The toolchain record run-repro.mjs wrote into this tree, or the reason there
 * is none. Never a quietly empty field.
 */
export function toolchainProvenance() {
  const p = path.join(ROOT, 'toolchain.json');
  if (!existsSync(p)) return { toolchainDigest: null, unresolved: 'toolchain.json missing' };
  return JSON.parse(readFileSync(p, 'utf8'));
}
