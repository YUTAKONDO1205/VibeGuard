// What an expected file was measured from.
//
// A digest per input directory, over the files that can move a result: tests,
// READMEs and expected/ itself are left out. Line endings are folded first, so
// a checkout with CRLF has the same digest as one without. The digests decide
// nothing. They are there so that a difference can be traced to the directory
// that changed, and so that a file recorded from an uncommitted tree says so.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

// ../test/inputs.test.mjs follows the imports of every program an experiment
// starts, and fails when one of them leaves these lists.
const ANALYSER = 'apps/cli/dist/index.js';
export const COMMON_INPUTS = ['compiler/eval/repro/cases', 'compiler/eval/repro/lib/oracle'];
/** What runs an experiment and decides which of its values are compared. */
const RUNNER = ['compiler/eval/repro/run-repro.mjs', 'compiler/eval/repro/lib/experiments.mjs'];
export const INPUTS = {
  ablation: [...COMMON_INPUTS, ...RUNNER, 'compiler/eval/ablation', 'compiler/pass-instrumentation/observer',
    'compiler/clang-plugin', 'compiler/evidence', ANALYSER],
  comparison: [...COMMON_INPUTS, ...RUNNER, 'compiler/eval/comparison', 'compiler/eval/lib', 'compiler/pass-instrumentation/observer',
    'compiler/driver', 'compiler/envelope', 'compiler/evidence', 'compiler/schema/policy.schema.json',
    'compiler/schema/properties.json', 'beyond', ANALYSER,
    // What the driver's own reading of a wipe is built from.
    'compiler/eval/repair-loop/tools/lib/asm-zero-writes.mjs', 'compiler/eval/ai-generated/lib/ablation-cell.mjs'],
  'second-vendor': [...COMMON_INPUTS, ...RUNNER, 'compiler/eval/repro/first-oracle.mjs', 'compiler/eval/second-vendor', 'compiler/eval/lib'],
  'negative-controls': [...RUNNER, 'compiler/eval/negative-controls', 'compiler/eval/lib', 'compiler/pass-instrumentation/introduction',
    'compiler/evidence/record-files.mjs'],
};

const LEFT_OUT = new Set(['test', 'expected', 'node_modules', '__pycache__']);

export function filesUnder(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return LEFT_OUT.has(e.name) ? [] : filesUnder(p);
    return e.isFile() && e.name !== 'README.md' ? [p] : [];
  });
}

export function digestOf(at) {
  if (!existsSync(at)) return null;
  const one = (p) => createHash('sha256').update(readFileSync(p, 'latin1').replace(/\r\n/g, '\n'), 'latin1').digest('hex');
  if (statSync(at).isFile()) return one(at);
  const h = createHash('sha256');
  for (const rel of filesUnder(at).map((p) => path.relative(at, p).split(path.sep).join('/')).sort()) {
    h.update(`${rel}\0${one(path.join(at, rel))}\n`);
  }
  return h.digest('hex');
}

/** `override` maps an input to where it really is, for an analyser given with --cli. */
export function digestInputs(repo, inputs, override = {}) {
  return Object.fromEntries(inputs.map((rel) => [rel, digestOf(override[rel] ?? path.join(repo, rel))]));
}

/**
 * The commit, how many input files are not as that commit has them, and the
 * inputs it does not hold at all. The last are named one by one because `git
 * status` says nothing about a file that git is told to ignore, and the
 * analyser is one: it is built, not committed.
 */
export function describeCommit(repo, inputs) {
  const git = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
  const head = git('rev-parse', 'HEAD');
  if (head.error || head.status !== 0) return { commit: null, note: 'not recorded in a git checkout; the digests under "inputs" are what identifies the tree' };
  const s = git('status', '--porcelain', '--untracked-files=all', '--', ...inputs);
  const changed = s.status === 0 ? s.stdout.split('\n').filter(Boolean).length : null;
  const notInCommit = inputs.filter((i) => git('ls-files', '--', i).stdout.trim() === '');
  return {
    commit: head.stdout.trim(),
    uncommittedInputFiles: changed,
    notInCommit,
    ...(changed === 0 && notInCommit.length === 0 ? {}
      : { note: 'recorded with inputs that this commit does not hold; the digests under "inputs" are what identifies them' }),
  };
}
