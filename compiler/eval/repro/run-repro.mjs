#!/usr/bin/env node
// Re-measure the evaluation experiments from tracked files, and compare what
// comes out with `expected/`.
//
//   node compiler/eval/repro/run-repro.mjs --work DIR [--only a,b]
//        [--plugins DIR] [--cli FILE] [--alive-tv FILE] [--jobs N] [--record]
//
//   --work DIR      where everything is built and written. Outside the checkout,
//                   and empty or left by an earlier run of this script, which is
//                   deleted first.
//   --only a,b      a subset of: ablation, comparison, second-vendor,
//                   negative-controls
//   --plugins DIR   a directory holding libPropertyObserver.so and
//                   libIntentGate.so. Without it they are built from the tree.
//   --cli FILE      the analyser. Default: apps/cli/dist/index.js, which
//                   `npm ci && npm run build` writes. Nothing here fetches it.
//   --alive-tv FILE for arm 6 of the comparison. Default: alive-tv on PATH.
//   --record        write expected/ from this run, and compare nothing. Not with
//                   --plugins or --cli: what is recorded comes from this tree.
//
// Exit: 0 every selected experiment was measured in full, on the recorded
//         toolchain, and equals expected/ (with --record: every one was written)
//       2 something differs from expected/
//       3 not decided: a part was skipped for want of a tool, a control did not
//         hold, the toolchain is not the recorded one, or nothing has been
//         recorded
//       4 bad arguments
//       5 a plugin did not build, an experiment wrote no record or one that
//         --record refuses, or a file in expected/ cannot be read
//
// A difference on another toolchain is 3 and not 2: the differences are printed
// either way, but they say something about that toolchain and not about this
// tree.

import {
  closeSync, copyFileSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync,
  statSync, writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { exitCodeFor, judge } from './lib/compare.mjs';
import { EXPERIMENTS, projectParts, toolsOf } from './lib/experiments.mjs';
import { INPUTS, describeCommit, digestInputs } from './lib/inputs.mjs';
import { describeToolchain, probeTools, readOs, toolchainDifferences } from './lib/toolchain.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const EXPECTED = path.join(HERE, 'expected');
const MARKER = '.repro-work';

const PLUGINS = {
  observer: { source: 'compiler/pass-instrumentation/observer', so: 'libPropertyObserver.so' },
  ast: { source: 'compiler/clang-plugin', so: 'libIntentGate.so' },
};
const BUILD_TOOLS = ['cmake', 'ninja', 'llvm-config-18', 'clang++-18'];

function refuse(message) {
  console.error(`run-repro: ${message}`);
  process.exit(4);
}

function parseArgs(argv) {
  const o = { only: Object.keys(EXPERIMENTS), jobs: 2, record: false };
  const valued = { '--work': 'work', '--only': 'only', '--plugins': 'plugins', '--cli': 'cli', '--alive-tv': 'aliveTv', '--jobs': 'jobs' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--record') { o.record = true; continue; }
    const key = valued[argv[i]];
    if (!key) refuse(`unknown argument: ${argv[i]}`);
    const v = argv[++i];
    if (!v || v.startsWith('--')) refuse(`${argv[i - 1]} needs a value`);
    o[key] = v;
  }
  if (typeof o.only === 'string') o.only = [...new Set(o.only.split(',').filter(Boolean))];
  const unknown = o.only.filter((id) => !Object.hasOwn(EXPERIMENTS, id));
  if (unknown.length || o.only.length === 0) refuse(`--only takes ${Object.keys(EXPERIMENTS).join(', ')}; got ${unknown.join(', ') || 'nothing'}`);
  if (!/^[1-9]\d*$/.test(String(o.jobs))) refuse('--jobs takes a positive number');
  if (!o.work) refuse('--work DIR is required');
  // expected/ names the plugin sources and the analyser of this tree, so neither
  // may come from somewhere else.
  if (o.record && o.plugins) refuse('--record builds the plugins itself; it cannot be given --plugins');
  if (o.record && o.cli) refuse('--record measures the analyser of this tree, apps/cli/dist/index.js; it cannot be given --cli');
  for (const [flag, key] of [['--plugins', 'plugins'], ['--cli', 'cli'], ['--alive-tv', 'aliveTv']]) {
    if (!o[key]) continue;
    if (!existsSync(o[key])) refuse(`${flag}: nothing at ${o[key]}`);
    o[key] = realpathSync(o[key]);
    if (isInside(followLinks(path.resolve(o.work)), o[key])) refuse(`${flag}: ${o[key]} is inside --work, which is emptied first`);
  }
  if (o.plugins) {
    for (const name of new Set(o.only.flatMap((id) => EXPERIMENTS[id].plugins))) {
      if (!existsSync(path.join(o.plugins, PLUGINS[name].so))) refuse(`--plugins: no ${PLUGINS[name].so} in ${o.plugins}`);
    }
  }
  return o;
}

/** `p` with the links in the part of it that exists followed. */
function followLinks(p) {
  if (existsSync(p)) return realpathSync(p);
  const up = path.dirname(p);
  return up === p ? p : path.join(followLinks(up), path.basename(p));
}

function isInside(dir, p) {
  const rel = path.relative(dir, p);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function prepareWork(given) {
  const work = followLinks(path.resolve(given));
  if (isInside(followLinks(REPO), work)) refuse(`--work must be outside the checkout: ${work}`);
  if (existsSync(work)) {
    if (!statSync(work).isDirectory()) refuse(`--work is not a directory: ${work}`);
    if (readdirSync(work).length && !existsSync(path.join(work, MARKER))) {
      refuse(`--work is not empty and was not made by this script: ${work}`);
    }
  }
  try {
    mkdirSync(work, { recursive: true });
    writeFileSync(path.join(work, MARKER), 'compiler/eval/repro/run-repro.mjs writes here and deletes what an earlier run left.\n');
  } catch (e) {
    refuse(`cannot write to --work: ${e.message}`);
  }
  rmSync(path.join(work, 'repro-report.json'), { force: true });
  // build/ too: ninja goes by modification times, and a source that changed and
  // kept an old one would leave the plugin of the earlier run in place.
  for (const d of ['build', 'plugins', 'lab', 'home', 'tmp', 'logs', 'out', 'scratch']) {
    rmSync(path.join(work, d), { recursive: true, force: true });
    mkdirSync(path.join(work, d));
  }
  return work;
}

/**
 * What is recorded for an experiment, or null when nothing is. A file that is
 * there and is not a record of it is exit 5: read as "nothing recorded", or
 * found after ten minutes of measuring, it would only be a puzzle.
 */
function readExpected(id) {
  const file = path.join(EXPECTED, `${id}.json`);
  if (!existsSync(file)) return null;
  let doc = null;
  try { doc = JSON.parse(readFileSync(file, 'utf8')); } catch { /* reported below */ }
  const objects = [doc?.parts, doc?.inputs, doc?.toolchain?.os, doc?.toolchain?.tools];
  if (doc?.experiment !== id || objects.some((o) => o === null || typeof o !== 'object')) {
    console.error(`run-repro: ${file} is not a record of ${id}. Restore it, or write it again with --record.`);
    process.exit(5);
  }
  return doc;
}

/** Run one command with its output in a log file. Returns null, or why it failed. */
function logged(work, name, cmd, argv, { env, exits = [0] }) {
  const log = path.join(work, 'logs', `${name}.log`);
  const fd = openSync(log, 'a');
  const r = spawnSync(cmd, argv, { cwd: work, env, stdio: ['ignore', fd, fd] });
  closeSync(fd);
  if (!r.error && exits.includes(r.status)) return null;
  const tail = readFileSync(log, 'utf8').trimEnd().split('\n').slice(-5).map((l) => `      ${l}`).join('\n');
  return `${cmd === process.execPath ? path.basename(argv[0]) : cmd} ${r.error ? r.error.message : `exited ${r.status ?? r.signal}`}; the end of ${log}:\n${tail}`;
}

function getPlugins(work, names, { given, jobs, env }) {
  const at = {};
  const dir = given ?? path.join(work, 'plugins');
  for (const name of names) {
    const { source, so } = PLUGINS[name];
    at[name] = path.join(dir, so);
    if (given) continue;
    const build = path.join(work, 'build', name);
    const cmakedir = spawnSync('llvm-config-18', ['--cmakedir'], { encoding: 'utf8', env }).stdout.trim();
    const failed = logged(work, `build-${name}`, 'cmake', ['-S', path.join(REPO, source), '-B', build, '-G', 'Ninja',
      '-DCMAKE_CXX_COMPILER=clang++-18', `-DLLVM_DIR=${cmakedir}`, `-DClang_DIR=${path.join(cmakedir, '..', 'clang')}`], { env })
      ?? logged(work, `build-${name}`, 'ninja', [`-j${jobs}`, '-C', build], { env });
    if (failed) at[name] = { failed };
    else copyFileSync(path.join(build, so), at[name]);
  }
  return at;
}

/** Lay the cases and the oracle library out the way the runners look for them. */
function layOutLab(work, toolchain) {
  const lab = path.join(work, 'lab');
  cpSync(path.join(HERE, 'cases'), path.join(lab, 'fixtures'), { recursive: true });
  cpSync(path.join(HERE, 'lib', 'oracle'), path.join(lab, 'scripts', 'lib'), { recursive: true });
  const text = JSON.stringify(toolchain);
  writeFileSync(path.join(lab, 'toolchain.json'), `${JSON.stringify({
    toolchainDigest: createHash('sha256').update(text).digest('hex'), ...toolchain,
  }, null, 2)}\n`);
  return lab;
}

/** One line per row, so that a changed verdict is a one-line diff. */
function formatExpected({ parts, ...head }) {
  const body = Object.entries(parts).map(([name, value]) => {
    const rows = Object.entries(value).map(([k, v]) => `      ${JSON.stringify(k)}: ${JSON.stringify(v)}`);
    return `    ${JSON.stringify(name)}: {\n${rows.join(',\n')}\n    }`;
  });
  return `${JSON.stringify(head, null, 2).slice(0, -2)},\n  "parts": {\n${body.join(',\n')}\n  }\n}\n`;
}

const started = Date.now();
const opts = parseArgs(process.argv.slice(2));
const selected = opts.only;
const recorded = Object.fromEntries(selected.map((id) => [id, opts.record ? null : readExpected(id)]));
const work = prepareWork(opts.work);
const cli = opts.cli ?? path.join(REPO, 'apps', 'cli', 'dist', 'index.js');
// Nothing else of the caller's environment. HOME is a new empty directory, so
// that a default under it finds nothing, and a variable that the compilers or
// the observer read (CPATH, CCC_OVERRIDE_OPTIONS, OBS_*) cannot move a result.
const env = { PATH: process.env.PATH ?? '', HOME: path.join(work, 'home'), TMPDIR: path.join(work, 'tmp') };

const tools = probeTools([...new Set(selected.flatMap((id) => toolsOf(EXPERIMENTS[id])))], { env, located: { 'alive-tv': opts.aliveTv } });
const os = readOs();
const lab = layOutLab(work, describeToolchain(os, tools));

// An analyser that is there and does not start would come out as a column of
// incomplete readings, in every cell of two experiments, with nothing else wrong.
const analyser = !tools.node || !selected.some((id) => EXPERIMENTS[id].needsCli) ? null
  : !existsSync(cli) ? `no analyser at ${cli} (npm ci && npm run build writes it; --cli names another copy)`
    : spawnSync(tools.node.path, [cli, '--version'], { env }).status !== 0 ? `the analyser at ${cli} does not start` : null;
const buildTools = opts.plugins ? {} : probeTools(BUILD_TOOLS, { env });

/** Why an experiment cannot start here, or null. */
function cannotStart(experiment) {
  const absent = experiment.tools.filter((t) => !tools[t]);
  if (experiment.plugins.length && !opts.plugins) absent.push(...BUILD_TOOLS.filter((t) => !buildTools[t]));
  if (absent.length) return `no ${[...new Set(absent)].join(', no ')}`;
  if (experiment.needsCli) return analyser;
  return null;
}

const startable = selected.filter((id) => !cannotStart(EXPERIMENTS[id]));
const wanted = [...new Set(startable.flatMap((id) => EXPERIMENTS[id].plugins))];
if (wanted.length) console.log(opts.plugins ? `plugins: ${opts.plugins}` : `plugins: building ${wanted.join(', ')} from the tree`);
const plugins = getPlugins(work, wanted, { given: opts.plugins, jobs: opts.jobs, env });

function measure(id) {
  const experiment = EXPERIMENTS[id];
  const partNames = Object.keys(experiment.parts);
  const reason = cannotStart(experiment);
  if (reason) return { observed: {}, skipped: Object.fromEntries(partNames.map((p) => [p, reason])), failed: null, controls: [] };

  const out = path.join(work, 'out', id);
  const scratch = path.join(work, 'scratch', id);
  mkdirSync(out);
  mkdirSync(scratch);
  let failed = experiment.plugins.map((p) => plugins[p].failed).find(Boolean) ?? null;
  const steps = failed ? [] : experiment.steps({ lab, out, scratch, cli, plugins, tools, inEval: (p) => path.join(HERE, '..', p) });
  for (const s of steps) {
    failed = logged(work, id, process.execPath, s.argv, { env: { ...env, ...s.env }, exits: s.exits });
    if (failed) break;
  }
  const raw = {};
  for (const [name, file] of Object.entries(experiment.outputs)) {
    const p = path.join(out, file);
    try {
      raw[name] = JSON.parse(readFileSync(p, 'utf8'));
    } catch (e) {
      failed ??= `cannot read ${p}: ${e.message}`;
    }
  }
  const { observed, skipped, problems } = projectParts(experiment, raw, tools);
  if (!failed && problems.length) failed = `cannot read the record: ${problems.join('; ')}`;
  let controls = [];
  try {
    if (!failed) controls = experiment.failedControls(raw, tools);
  } catch (e) {
    failed = `cannot read the controls in the record: ${e.message}`;
  }
  return { observed, skipped, failed, controls };
}

const judgements = [];
const refusals = [];
for (const id of selected) {
  const t0 = Date.now();
  console.log(`\n${id}: ${EXPERIMENTS[id].what}`);
  const m = measure(id);
  const file = path.join(EXPECTED, `${id}.json`);
  const expected = recorded[id];
  const here = describeToolchain(os, Object.fromEntries(toolsOf(EXPERIMENTS[id]).map((t) => [t, tools[t]])));
  const inputs = digestInputs(REPO, INPUTS[id], { 'apps/cli/dist/index.js': cli });
  const j = judge({
    id, parts: Object.keys(EXPERIMENTS[id].parts), ...m, expected,
    toolchain: expected ? toolchainDifferences(expected.toolchain, here) : [],
  });
  j.seconds = Math.round((Date.now() - t0) / 1000);
  j.inputsChanged = expected ? Object.keys(inputs).filter((k) => expected.inputs[k] !== inputs[k]) : [];
  judgements.push(j);
  writeFileSync(path.join(work, 'out', `${id}.observed.json`), `${JSON.stringify(m.observed, null, 2)}\n`);

  const reasons = Object.values(j.skipped);
  if (j.compared.length === 0 && reasons.length && new Set(reasons).size === 1) console.log(`  skipped      all of it: ${reasons[0]}`);
  else for (const [p, why] of Object.entries(j.skipped)) console.log(`  skipped      ${p}: ${why}`);
  for (const p of j.notProduced) console.log(`  not produced ${p}`);
  if (j.failed) console.log(`  failed       ${j.failed}`);
  for (const c of m.controls) console.log(`  control      did not hold: ${c}`);

  if (opts.record) {
    const why = j.failed || j.notProduced.length ? 'it wrote no complete record'
      : Object.keys(j.skipped).length ? 'a part was skipped'
        : m.controls.length ? 'a control did not hold' : null;
    if (why) {
      refusals.push({ id, code: Object.keys(j.skipped).length && !j.failed ? 3 : 5 });
      console.log(`  NOT RECORDED: ${why}`);
    } else {
      mkdirSync(EXPECTED, { recursive: true });
      writeFileSync(file, formatExpected({
        schemaVersion: 'repro-expected-v0',
        experiment: id,
        recorded: new Date().toISOString().slice(0, 10),
        recordedFrom: describeCommit(REPO, INPUTS[id]),
        toolchain: here,
        inputs,
        parts: m.observed,
      }));
      console.log(`  RECORDED ${path.relative(REPO, file)}. Nothing was compared.  (${j.seconds} s)`);
    }
    continue;
  }

  for (const d of j.toolchain) console.log(`  toolchain    ${d}`);
  if (j.inputsChanged.length) console.log(`  inputs changed since expected/ was recorded: ${j.inputsChanged.join(', ')}`);
  for (const d of j.differences.slice(0, 40)) {
    console.log(`  differs      ${d.at}\n               expected ${JSON.stringify(d.expected)}\n               observed ${JSON.stringify(d.observed)}`);
  }
  if (j.differences.length > 40) console.log(`  ... and ${j.differences.length - 40} more, in repro-report.json`);
  console.log(`  ${j.status}: ${j.compared.length} of ${Object.keys(EXPERIMENTS[id].parts).length} parts measured, differences: ${j.differences.length}  (${j.seconds} s)`);
}

const seconds = Math.round((Date.now() - started) / 1000);
writeFileSync(path.join(work, 'repro-report.json'), `${JSON.stringify({
  schemaVersion: 'repro-report-v0', selected, recorded: opts.record, seconds, toolchain: describeToolchain(os, tools), judgements,
}, null, 2)}\n`);

const code = opts.record
  ? [5, 3].find((c) => refusals.some((r) => r.code === c)) ?? 0
  : exitCodeFor(selected, judgements);
const left = Object.keys(EXPERIMENTS).filter((id) => !selected.includes(id));
const done = opts.record ? selected.length - refusals.length
  : judgements.filter((j) => j.compared.length && recorded[j.id]).length;
console.log(`\n${opts.record ? 'recorded' : 'compared'} ${done} of ${Object.keys(EXPERIMENTS).length} experiments in ${seconds} s`
  + `${left.length ? `; not asked for: ${left.join(', ')}` : ''}. Exit ${code}.`);
// Written out one by one so that ../../schema/exit-codes.test.mjs can read them.
if (code === 5) process.exit(5);
if (code === 3) process.exit(3);
if (code === 2) process.exit(2);
process.exit(0);
