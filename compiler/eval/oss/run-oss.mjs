#!/usr/bin/env node
/**
 * run-oss -- observe one translation unit of each of the eleven projects again,
 * from source the reader fetched, and hold the result against data/observed.json.
 *
 *   node compiler/eval/oss/run-oss.mjs --src <dir> --observer <libPropertyObserver.so>
 *        [--build <dir>] [--only a,b] [--jobs n] [--reuse] [--record]
 *        [--projects <file>] [--observed <file>]
 *
 * --src holds one git checkout per project, named by the project's id, each at
 * the commit projects.json pins; the ids under "dependencies" are looked for
 * there too. The checkouts are read and never written: every project is cloned
 * into --build (a new directory under the system's temporary directory when not
 * given) and configured and compiled there. Nothing is fetched. git is held to
 * local paths, and the whole run works under `unshare -n`.
 *
 * --reuse takes a project already configured in --build instead of configuring it
 * again, when the marker left there says it is the same recipe and the files its
 * unit includes are still the ones that were there then.
 *
 * --record writes data/observed.json instead of comparing with it. It wants every
 * project, freshly configured, with every gate of lib/observe.mjs holding, and
 * writes nothing otherwise.
 *
 * EXIT CODES (interfaces.md section 7)
 *   0  every project asked for was measured and equals the record
 *   2  at least one measured project differs from the record
 *   3  a check could not be completed: a checkout is missing, a configure or
 *      compile step failed, a project's own controls did not hold, a file it was
 *      compiled from is not the commit's, or the compiler, its target or the
 *      recipe is not the one the record was made with. With --record: any project
 *      was not measured, and nothing was written
 *   4  a checkout is not at its pinned commit, its tag names another one, or its
 *      unit is not the pinned file (nothing is built), or an argument this cannot
 *      act on
 *   5  nothing could be measured: no compiler, no observer, an observer that
 *      cannot read our own two wipes, a project list with problems, a record that
 *      is not one. With --record: what would be written holds an absolute path. An
 *      uncaught failure lands here too
 *
 * Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { absolutePathHits } from '../repair-loop/lib/provenance.mjs';
import { checkInputs, prerequisites } from './lib/inputs.mjs';
import { cleanEnv, DEAD, KEPT, observeProject, readingOf, run } from './lib/observe.mjs';
import { COMPILERS, expand, loadProjects, recipeDigests } from './lib/projects.mjs';
import { buildRecord, compareRun, recordProblems, renderHeadline, renderReading } from './lib/record.mjs';

/** `path` with its links resolved, whether or not its end exists yet. */
function real(path) {
  try { return realpathSync(path); } catch { return dirname(path) === path ? path : join(real(dirname(path)), basename(path)); }
}

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = real(resolve(HERE, '../../..'));
const CONTROLS = join(HERE, 'controls');

/** A refusal with a section 7 code. `leave` spells the codes, so each is a literal somewhere. */
class Stop extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
function leave(code) {
  switch (code) {
    case 0: process.exit(0); break;
    case 2: process.exit(2); break;
    case 3: process.exit(3); break;
    case 4: process.exit(4); break;
    default: process.exit(5);
  }
}

const say = (s) => process.stdout.write(`${s}\n`);
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const inside = (dir, parent) => dir === parent || dir.startsWith(parent + sep);

function parseArgs(argv) {
  const a = {
    src: null, build: null, observer: null, only: null, jobs: 1, reuse: false, record: false,
    projects: join(HERE, 'projects.json'), observed: join(HERE, 'data', 'observed.json'),
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Stop(4, `${k} needs a value`);
      return v;
    };
    if (['--src', '--build', '--observer', '--projects', '--observed'].includes(k)) a[k.slice(2)] = resolve(next());
    else if (k === '--only') a.only = next().split(',').map((s) => s.trim()).filter(Boolean);
    else if (k === '--jobs') a.jobs = Number(next());
    else if (k === '--reuse') a.reuse = true;
    else if (k === '--record') a.record = true;
    else throw new Stop(4, `unknown option ${k}`);
  }
  if (!a.src) throw new Stop(4, '--src is required: a directory with one git checkout per project');
  if (!a.observer) throw new Stop(4, '--observer is required: the libPropertyObserver.so to load');
  if (!Number.isInteger(a.jobs) || a.jobs < 1) throw new Stop(4, '--jobs is not a positive number');
  if (a.only && !a.only.length) throw new Stop(4, '--only names no project');
  if (a.record && a.only) throw new Stop(4, '--record needs every project; it cannot be combined with --only');
  if (a.record && a.reuse) throw new Stop(4, '--record needs freshly configured trees; it cannot be combined with --reuse');
  if (a.build) a.build = real(a.build);
  else if (inside(real(tmpdir()), REPO)) throw new Stop(4, 'the temporary directory is inside the repository; name a --build outside it');
  if (a.build && inside(a.build, REPO)) throw new Stop(4, '--build is inside the repository');
  if (a.build && (inside(a.build, real(a.src)) || inside(real(a.src), a.build))) throw new Stop(4, '--build and --src are inside one another');
  return a;
}

function tool(argv, cwd, input) {
  const r = spawnSync(argv[0], argv.slice(1), { cwd, input, env: cleanEnv(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.error?.message ?? r.stderr ?? '').trim() };
}
function output(argv, cwd, input) {
  const r = tool(argv, cwd, input);
  return r.ok ? r.out : null;
}

/**
 * Whether a checkout is the pinned one. `missing` is a project that was not
 * fetched; `wrong` is one that was and is something else, which is not a gap in
 * the run but a run of a different experiment.
 */
function checkPin(entry, src) {
  const dir = join(src, entry.id);
  if (!existsSync(dir)) return { missing: `no checkout ${entry.id} under --src` };
  const head = tool(['git', '-C', dir, 'rev-parse', '--verify', 'HEAD'], src);
  if (!head.ok) return { wrong: `${entry.id}: git cannot name the commit of the checkout: ${head.err}` };
  // A directory without a repository of its own answers for the one around it.
  if (output(['git', '-C', dir, 'rev-parse', '--show-prefix'], src) !== '') {
    return { wrong: `${entry.id}: the directory is not the root of a checkout` };
  }
  if (head.out !== entry.commit) return { wrong: `${entry.id}: at ${head.out}, pinned ${entry.commit} (${entry.tag})` };
  // The commit is the pin. The tag is what a reader knows it by, so it may not
  // name something else; a checkout made without tags cannot say.
  const tagged = output(['git', '-C', dir, 'rev-parse', '--verify', '--quiet', `refs/tags/${entry.tag}^{commit}`], src);
  if (tagged !== null && tagged !== entry.commit) return { wrong: `${entry.id}: the tag ${entry.tag} is ${tagged}, pinned ${entry.commit}` };
  return { ...checkUnit(entry, dir), ...(tagged === null ? { note: `${entry.id}: the checkout has no tag ${entry.tag}; only its commit was checked` } : {}) };
}

function checkUnit(entry, dir) {
  if (!entry.unit) return {};
  const file = join(dir, entry.unit);
  if (!existsSync(file)) return { wrong: `${entry.id}: ${entry.unit} is not there` };
  const got = sha256(readFileSync(file));
  return got === entry.unitSha256 ? {} : { wrong: `${entry.id}: ${entry.unit} is ${got}, pinned ${entry.unitSha256}` };
}

/**
 * Clone a checkout into the build directory and run its configure steps.
 * Returns null, or the reason it did not finish.
 */
async function prepare(entry, { src, dir, vars, stamp, reuse }) {
  const marker = join(dir, 'configured.json');
  if (existsSync(dir)) {
    if (!reuse) return `${dir} already exists; name a new --build, or pass --reuse`;
    if (!existsSync(marker) || readFileSync(marker, 'utf8') !== stamp) return 'the tree in --build was not configured by this recipe';
    return checkUnit(entry, vars.SRC).wrong ?? null;
  }
  mkdirSync(dir, { recursive: true });
  const log = join(dir, 'configure.log');
  const step = async (argv, cwd) => {
    writeFileSync(log, `+ ${argv.join(' ')}\n`, { flag: 'a' });
    const status = await run(argv, { cwd, env: cleanEnv(), log });
    return status === 0 ? null : `\`${argv.join(' ')}\` ended with status ${status}; see ${log}`;
  };
  // --no-local: a local clone copies the object files unread, this one names every
  // object anew from what is in it.
  let why = await step(['git', 'clone', '--quiet', '--no-local', join(src, entry.id), vars.SRC], dir);
  if (why) return why;
  if (output(['git', '-C', vars.SRC, 'rev-parse', 'HEAD'], dir) !== entry.commit) return 'the clone is not at the pinned commit';
  // read-tree first: it forgets the file times the checkout left in the index, and
  // with them status does not look into a file.
  if (output(['git', '-C', vars.SRC, 'read-tree', 'HEAD'], dir) === null
    || output(['git', '-C', vars.SRC, 'status', '--porcelain'], dir) !== '') return 'the clone holds something else than the pinned commit';
  why = checkUnit(entry, vars.SRC).wrong ?? null;
  if (why) return why;
  mkdirSync(vars.BUILD, { recursive: true });
  for (const s of entry.configure) {
    why = await step(s.argv.map((a) => expand(a, vars)), expand(s.cwd, vars));
    if (why) return why;
  }
  // A configure step may rewrite tracked files (openssh tracks its configure). The
  // unit is the one file that may not change under us.
  why = checkUnit(entry, vars.SRC).wrong ?? null;
  if (why) return `after configuring: ${why}`;
  writeFileSync(marker, stamp);
  return null;
}

/**
 * Why the files the unit was compiled from cannot be trusted, or null. What a
 * configure step wrote is remembered on the first look and compared on a later
 * one, which is what --reuse is.
 */
function inputProblem(entry, { dir, vars, rule, first }) {
  const { wrong, generated } = checkInputs({
    files: prerequisites(rule, expand(entry.compile.cwd, vars)),
    src: vars.SRC,
    roots: [vars.BUILD, vars.DEPS],
    commit: entry.commit,
    git: (args, input) => output(['git', '-C', vars.SRC, ...args], dir, input),
  });
  if (wrong.length) return wrong.join('; ');
  const seen = join(dir, 'generated.json');
  const now = JSON.stringify(generated, null, 1);
  if (first) writeFileSync(seen, now);
  else if (!existsSync(seen)) return 'the tree in --build was never read to the end, so nothing says what its generated headers were';
  else if (readFileSync(seen, 'utf8') !== now) return 'a generated header the unit includes changed since the tree was configured';
  return null;
}

/** Our own two wipes, read with nothing but -O2. An observer that fails here is not one. */
async function preflight(observer, dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const log = join(dir, 'dead-wipe.tsv');
  const status = await run(['clang-18', '-O2', '-c', join(CONTROLS, 'dead-wipe-call.c'), '-o', join(dir, 'dead-wipe.o'), `-fpass-plugin=${observer}`], {
    cwd: dir,
    log: join(dir, 'dead-wipe.stderr'),
    env: cleanEnv({ OBS_TARGET_FN: DEAD, OBS_CONTROL_FN: KEPT, OBS_EFFECT_SYMBOLS: 'llvm.memset', OBS_OUT: log, OBS_MODE: 'standard' }),
  });
  if (status !== 0 || !existsSync(log)) throw new Stop(5, `the observer did not load; see ${dir}`);
  const text = readFileSync(log, 'utf8');
  const got = [readingOf(text, 'subject', DEAD).state, readingOf(text, 'control', KEPT).state];
  if (got[0] !== 'LOST' || got[1] !== 'PRESENT') {
    throw new Stop(5, `the observer reads our dead wipe as ${got[0]} and our kept one as ${got[1]}; expected LOST and PRESENT`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let doc;
  try { doc = loadProjects(args.projects); } catch (e) { throw new Stop(5, e.message); }
  const asked = args.only ?? doc.projects.map((p) => p.id);
  const unknown = asked.filter((id) => !doc.projects.some((p) => p.id === id));
  if (unknown.length) throw new Stop(4, `projects.json has no ${unknown.join(', ')}`);
  const projects = doc.projects.filter((p) => asked.includes(p.id));
  const needed = doc.dependencies.filter((d) => projects.some((p) => p.needs.includes(d.id)));

  if (!existsSync(args.src)) throw new Stop(4, '--src does not exist');
  let record = null;
  if (!args.record) {
    try { record = JSON.parse(readFileSync(args.observed, 'utf8')); } catch (e) {
      throw new Stop(5, `no record to compare with: ${e.message}`);
    }
    const bad = recordProblems(record);
    if (bad.length) throw new Stop(5, `the record is not one: ${bad.join('; ')}`);
  }

  if (output(['git', '--version'], args.src) === null) throw new Stop(5, 'git is not on PATH');
  const versions = COMPILERS.map((c) => {
    const v = output([c, '--version'], args.src);
    if (v === null) throw new Stop(5, `${c} is not on PATH`);
    // The target is on a line of its own: the same package on another
    // architecture has the same first line.
    return `${v.split('\n')[0]}, ${/^Target: .*$/m.exec(v)?.[0] ?? 'no target named'}`;
  });
  if (new Set(versions).size !== 1) throw new Stop(5, `${COMPILERS.join(' and ')} are different compilers: ${versions.join(' / ')}`);
  if (!existsSync(args.observer)) throw new Stop(5, 'the observer plugin does not exist');

  // Pins before anything is built, and all of them, so that one run names every
  // checkout that has to be put right.
  const pins = new Map([...needed, ...projects].map((e) => [e.id, checkPin(e, args.src)]));
  const wrong = [...pins.values()].map((p) => p.wrong).filter(Boolean);
  if (wrong.length) throw new Stop(4, `not the pinned source:\n  ${wrong.join('\n  ')}`);
  for (const { note } of pins.values()) if (note) say(note);

  const build = args.build ?? mkdtempSync(join(real(tmpdir()), 'oss-observe-'));
  mkdirSync(build, { recursive: true });
  say(`building in ${build}`);
  await preflight(args.observer, join(build, '_preflight'));

  const DEPS = join(build, '_deps', 'prefix');
  const varsFor = (dir) => ({ SRC: join(dir, 'src'), BUILD: join(dir, 'build'), DEPS });
  const stampFor = (e, more = []) => `${JSON.stringify({ compiler: versions[0], commit: e.commit, configure: e.configure, dependencies: more.map((d) => [d.commit, d.configure]) })}\n`;

  const depFailure = new Map();
  for (const d of needed) {
    const dir = join(build, '_deps', d.id);
    depFailure.set(d.id, pins.get(d.id).missing
      ?? await prepare(d, { src: args.src, dir, vars: varsFor(dir), stamp: stampFor(d), reuse: args.reuse }));
  }

  const results = new Map();
  const one = async (p) => {
    const t0 = Date.now();
    const dir = join(build, p.id);
    const vars = varsFor(dir);
    const failedDep = p.needs.map((n) => depFailure.get(n)).find(Boolean);
    const deps = doc.dependencies.filter((d) => p.needs.includes(d.id));
    const first = !existsSync(dir);
    const why = pins.get(p.id).missing ?? failedDep
      ?? await prepare(p, { src: args.src, dir, vars, stamp: stampFor(p, deps), reuse: args.reuse });
    if (why) {
      results.set(p.id, { notMeasured: why });
    } else {
      const got = await observeProject({ doc, project: p, vars, plugin: args.observer, controlsDir: CONTROLS, out: join(dir, 'observe') });
      const stray = got.failed ? null : inputProblem(p, { dir, vars, rule: got.inputs, first });
      if (got.failed) results.set(p.id, { notMeasured: `${got.failed} in ${join(dir, 'observe')}` });
      else if (stray) results.set(p.id, { notMeasured: stray });
      else if (got.broken.length) results.set(p.id, { notMeasured: `the measurement's own controls did not hold: ${got.broken.join('; ')}` });
      else results.set(p.id, { result: got.result });
    }
    const r = results.get(p.id);
    say(`${p.id.padEnd(10)} ${r.result
      ? `subject ${renderReading(r.result.subject)}, control ${renderReading(r.result.control)}, dead wipe ${r.result.deadWipe.dead.state}`
      : `NOT MEASURED: ${r.notMeasured}`}  [${Math.round((Date.now() - t0) / 1000)} s]`);
  };
  const queue = [...projects];
  await Promise.all(Array.from({ length: Math.min(args.jobs, queue.length) }, async () => {
    while (queue.length) await one(queue.shift());
  }));

  const recipe = recipeDigests(doc, CONTROLS);
  if (args.record) {
    const missing = projects.filter((p) => !results.get(p.id).result);
    if (missing.length) {
      process.stderr.write(`run-oss.mjs: nothing recorded: ${missing.length} of ${projects.length} project(s) were not measured\n`);
      return 3;
    }
    const now = new Date();
    const next = buildRecord({
      date: [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, '0')).join('-'),
      compiler: versions[0],
      libc: (output(['ldd', '--version'], build) ?? 'unknown').split('\n')[0],
      observerSha256: sha256(readFileSync(args.observer)),
      recipe,
      projects: projects.map((p) => results.get(p.id).result),
    });
    const text = `${JSON.stringify(next, null, 2)}\n`;
    const hits = absolutePathHits(text);
    if (hits.length) throw new Stop(5, `the record would carry an absolute path (${hits.join(', ')}); nothing was written`);
    mkdirSync(dirname(args.observed), { recursive: true });
    writeFileSync(args.observed, text);
    say(renderHeadline(next));
    return 0;
  }

  const incomparable = record.toolchain?.compiler !== versions[0]
    ? `the record was made with ${record.toolchain?.compiler}, this is ${versions[0]}`
    : JSON.stringify(record.recipe) !== JSON.stringify(recipe)
      ? 'the record was made from another version of projects.json or of our control sources'
      : null;
  const { rows, exit } = compareRun({ record, asked: projects.map((p) => p.id), run: results, incomparable });
  for (const r of rows) {
    say(`${r.id.padEnd(10)} ${r.status}`);
    for (const d of r.detail) say(`    ${d}`);
  }
  const n = (s) => rows.filter((r) => r.status === s).length;
  say(`${n('EQUAL')} equal, ${n('DIFFERS')} differ, ${rows.length - n('EQUAL') - n('DIFFERS')} not compared, `
    + `of ${rows.length} asked for; the list has ${doc.projects.length}. Record of ${record.date}.`);
  return exit;
}

try {
  leave(await main());
} catch (e) {
  process.stderr.write(`run-oss.mjs: ${e instanceof Stop ? e.message : e.stack}\n`);
  leave(e instanceof Stop ? e.code : 5);
}
