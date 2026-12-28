/**
 * One project's reading: compile its unit with the recorded line, with and
 * without the observer, and read what the observer wrote.
 *
 * WHAT MAKES A READING ONE. A PRESENT is only worth as much as the same
 * instrument's ability to say something else under the same flags, so each
 * project's line is run several times, and all of this has to hold before its
 * subject's state counts:
 *
 *   - both functions were found, and the subject reads PRESENT or LOST: ABSENT is
 *     a reader that never saw anything to lose;
 *   - both functions are still there at the end, and the calls counted by name in
 *     the final IR (final-ir.mjs) are as many as the observer counted;
 *   - each function is read a second time with the wipes projects.json lists for it
 *     taken out of the source. That has to change what the observer reads, and
 *     every call that is then missing from the final IR has to be one that is
 *     counted. This is what notices a wipe the vocabulary leaves out or misspells:
 *     the observer says nothing about a name that matches no call;
 *   - the control is PRESENT, with more calls than it has without its wipes;
 *   - our dead wipe, compiled with the same line and read with the same
 *     vocabulary, is LOST while the kept one beside it is PRESENT;
 *   - the object is byte-identical with and without the observer, and a compile
 *     whose pass pipeline was switched off is not -- without the second half
 *     "identical" would also be what a broken comparison prints.
 *
 * `brokenGates` names the ones that failed. The subject's own state is not among
 * them: a LOST subject is a finding, and refusing it would be the lie. So is a
 * subject that reads PRESENT with no more calls than it has without its wipes;
 * record.mjs counts those.
 *
 * Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).
 */
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';

import { parseObserverLog } from '../../../pass-instrumentation/observer/lib/observer-log.mjs';
import { aggregateResolution } from '../../../pass-instrumentation/observer/lib/subject-resolution.mjs';
import { countedCalls, uncountedLoss } from './final-ir.mjs';
import { deadWipeForm, effectEnv, expand, vocabulary } from './projects.mjs';

export const DEAD = 'oss_dead_wipe';
export const KEPT = 'oss_kept_wipe';

/**
 * The environment of every process this lane starts: what is needed to find
 * programs, and nothing a shell may have set. CFLAGS would change what configure
 * decides, CPATH what the compiler includes, OBS_* what is observed.
 * GIT_ALLOW_PROTOCOL holds git to local paths, in our own calls and in any a
 * project's scripts make; the two settings keep the caller's own git
 * configuration from running a hook in the clone or changing its line ends.
 */
export function cleanEnv(extra = {}) {
  const env = {};
  for (const k of ['PATH', 'HOME', 'TMPDIR']) if (process.env[k] !== undefined) env[k] = process.env[k];
  return {
    ...env,
    LC_ALL: 'C',
    CC: 'clang-18',
    CXX: 'clang++-18',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: '/dev/null',
    GIT_CONFIG_KEY_1: 'core.autocrlf',
    GIT_CONFIG_VALUE_1: 'false',
    ...extra,
  };
}

/** Run argv, both streams into `log`. Resolves to the exit status, or null when it did not start or was killed. */
export function run(argv, { cwd, env, log, timeoutMs = 45 * 60 * 1000 }) {
  return new Promise((resolve) => {
    const fd = openSync(log, 'a');
    const c = spawn(argv[0], argv.slice(1), { cwd, env, stdio: ['ignore', fd, fd], timeout: timeoutMs });
    let done = false;
    const end = (status) => { if (!done) { done = true; closeSync(fd); resolve(status); } };
    c.on('error', () => end(null));
    c.on('close', (status) => end(status));
  });
}

/** EV, after the leading record-type field. pass-instrumentation/observer/History.h. */
const EV_FIELDS = Object.freeze([
  'seq', 'phase', 'pass', 'passUnitKind', 'unit', 'lineage', 'role', 'count', 'state', 'changed',
]);

function evRows(text) {
  return text.split('\n').filter((l) => l.startsWith('EV\t')).map((l) => {
    const f = l.split('\t').slice(1);
    if (f.length !== EV_FIELDS.length) throw new Error(`an EV record with ${f.length} fields instead of ${EV_FIELDS.length}`);
    return Object.fromEntries(EV_FIELDS.map((k, i) => [k, f[i]]));
  });
}

/**
 * What one log says about one function. `seq` is left out on purpose: it counts
 * every pass on every function of the unit, and has been seen to differ between
 * two runs whose observations were the same.
 */
export function readingOf(text, role, fn) {
  const log = parseObserverLog(text);
  if (log.summary.some((r) => !r._arityOk)) throw new Error('a SUMMARY record with the wrong number of fields');
  const rows = log.summary.filter((r) => r.role === role);
  const own = rows.find((r) => r.unit === fn) ?? null;
  const history = evRows(text).filter((e) => e.role === role && e.unit === fn);
  return {
    function: fn,
    state: own ? own.finalState : 'NOT_OBSERVED',
    count: history.length ? Number(history[history.length - 1].count) : null,
    firstLossPass: own && own.firstLossPass !== '-' ? own.firstLossPass : null,
    fate: own ? own.fate : null,
    history: history.map((e) => `${e.phase} ${e.pass}: ${e.count} ${e.state}`),
    clones: rows.filter((r) => r.unit !== fn).map((r) => `${r.unit}: ${r.finalState} ${r.fate}`).sort(),
  };
}

const digest = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

/** A compile of this project's recorded line into `out`, with the source argument left to the caller. */
function compiler({ doc, project, vars, plugin, out }) {
  const cwd = expand(project.compile.cwd, vars);
  mkdirSync(cwd, { recursive: true });
  return async (name, source, { observe = null, extra = [] } = {}) => {
    const object = join(out, `${name}.o`);
    const log = join(out, `${name}.tsv`);
    const argv = project.compile.argv.map((a) => expand(a, { ...vars, UNIT: source, OUT: object }));
    const env = observe ? { OBS_MODE: 'standard', OBS_OUT: log, ...effectEnv(doc, project), ...observe } : {};
    if (observe) argv.push(`-fpass-plugin=${plugin}`);
    const status = await run([...argv, ...extra], { cwd, env: cleanEnv(env), log: join(out, `${name}.stderr`) });
    if (status !== 0 || !existsSync(object)) throw new Error(`the compile \`${name}\` did not finish (status ${status}); see ${name}.stderr`);
    if (observe && !existsSync(log)) throw new Error(`the observer wrote no log for \`${name}\`; see ${name}.stderr`);
    return { object, log: observe ? readFileSync(log, 'utf8') : null };
  };
}

/**
 * A clang VFS overlay under which the listed wipe statements are not there. The
 * tree itself is not written to, so a run that stops here leaves nothing behind.
 * latin1, because it gives every byte back as it was.
 *
 * @param {{line: number, call: string, file?: string}[]} wipes
 * @param {(file?: string) => string} pathOf  absolute path of the file a wipe is in
 */
function withoutWipes(wipes, pathOf, out, name) {
  const files = new Map();
  for (const w of wipes) {
    const path = pathOf(w.file);
    if (!files.has(path)) files.set(path, readFileSync(path, 'latin1').split('\n'));
    const lines = files.get(path);
    const line = lines[w.line - 1] ?? '';
    if (line.split(w.call).length !== 2) throw new Error(`line ${w.line} of ${w.file ?? 'the source'} does not hold \`${w.call}\``);
    lines[w.line - 1] = line.replace(w.call, () => ';');
  }
  const roots = [...files].map(([path, lines], i) => {
    const copy = join(out, `${name}-${i}${extname(path)}`);
    writeFileSync(copy, lines.join('\n'), 'latin1');
    return { type: 'file', name: path, 'external-contents': copy };
  });
  const overlay = join(out, `${name}.overlay.json`);
  // Without use-external-names: false an #include beside the file would be looked
  // for beside the copy.
  writeFileSync(overlay, JSON.stringify({ version: 0, 'use-external-names': false, roots }));
  return ['-ivfsoverlay', overlay];
}

/**
 * Our two wipes, compiled with this project's line and read with its
 * vocabulary. Needs no checkout: the sources include nothing.
 */
export async function readDeadWipe({ doc, project, vars, plugin, controlsDir, out }) {
  const form = deadWipeForm(project);
  mkdirSync(out, { recursive: true });
  const { log } = await compiler({ doc, project, vars, plugin, out })('dead-wipe', join(controlsDir, `dead-wipe-${form}.c`),
    { observe: { OBS_TARGET_FN: DEAD, OBS_CONTROL_FN: KEPT } });
  const dead = readingOf(log, 'subject', DEAD);
  const kept = readingOf(log, 'control', KEPT);
  return {
    log,
    reading: { form, dead: { state: dead.state, firstLossPass: dead.firstLossPass }, kept: { state: kept.state } },
  };
}

/**
 * Compile and read one project.
 *
 * @param {object} a
 * @param {object} a.doc          the project list
 * @param {object} a.project      one entry of it
 * @param {object} a.vars         values for ${SRC}, ${BUILD} and ${DEPS}
 * @param {string} a.plugin       libPropertyObserver.so
 * @param {string} a.controlsDir  our own C sources
 * @param {string} a.out          scratch directory, emptied first
 * @returns {Promise<{result: object, broken: string[], inputs: string} | {failed: string}>}
 *          `inputs` is the dependency file of the unit, for inputs.mjs
 */
export async function observeProject(a) {
  const { doc, project, vars, controlsDir, out } = a;
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const compile = compiler(a);
  const unit = expand(project.compile.unitArg, vars);
  const names = { OBS_TARGET_FN: project.subject.function, OBS_CONTROL_FN: project.control.function };
  try {
    const plain = await compile('plain', unit);
    const observed = await compile('observed', unit, { observe: names });
    const noPasses = await compile('no-passes', unit, { extra: ['-Xclang', '-disable-llvm-passes'] });
    const inputs = join(out, 'inputs.d');
    const finalIr = await compile('final-ir', unit, { extra: ['-S', '-emit-llvm', '-MD', '-MF', inputs] });
    const source = project.control.origin === 'ours' ? join(controlsDir, project.control.source) : null;
    const ours = source && await compile('control', source, { observe: names });
    const oursIr = source && await compile('control-final-ir', source, { extra: ['-S', '-emit-llvm'] });
    const dead = await readDeadWipe(a);

    const words = vocabulary(doc, project);
    const reading = async (role, { log }, ir) => {
      const { function: fn, wipes } = project[role];
      const text = readFileSync(ir.object, 'utf8');
      const own = role === 'control' && source !== null;
      const overlay = withoutWipes(wipes, (file) => (own ? source : join(vars.SRC, file ?? project.unit)), out, `${role}-without`);
      const bare = await compile(`${role}-without`, own ? source : unit, { observe: names, extra: ['-S', '-emit-llvm', ...overlay] });
      const bareText = readFileSync(bare.object, 'utf8');
      const { state, count, history } = readingOf(bare.log, role, fn);
      return {
        ...readingOf(log, role, fn),
        counted: countedCalls(text, fn, words),
        without: { state, count, history, counted: countedCalls(bareText, fn, words), uncounted: uncountedLoss(text, bareText, fn, words) },
      };
    };

    const result = {
      id: project.id,
      commit: project.commit,
      unit: project.unit,
      unitSha256: project.unitSha256,
      subject: await reading('subject', observed, finalIr),
      control: { origin: project.control.origin, ...await reading('control', ours ?? observed, oursIr ?? finalIr) },
      deadWipe: dead.reading,
      object: {
        identicalWithObserver: digest(plain.object) === digest(observed.object),
        changesWithoutPasses: digest(plain.object) !== digest(noPasses.object),
      },
    };
    const unresolved = [
      aggregateResolution([observed, ...(ours ? [ours] : [])].map((c) => ({ text: c.log }))),
      aggregateResolution([{ text: dead.log }]),
    ].filter((r) => !r.ok).map((r) => `a configured name was not observed: ${r.reason}`);
    return { result, broken: [...unresolved, ...brokenGates(result)], inputs: readFileSync(inputs, 'utf8') };
  } catch (e) {
    return { failed: e.message };
  }
}

/** Whether a function ends with more counted calls than it has when its wipes are taken out of the source. */
export const wipeLeft = (x) => x.count > x.without.count;

/** Why a result is not evidence about its subject; empty when it is. */
export function brokenGates(r) {
  const out = [];
  for (const x of [r.subject, r.control]) {
    for (const [y, name] of [[x, x.function], [x.without, `${x.function} without its wipes`]]) {
      if (y.counted === null) { out.push(`${name} is not in the final IR, so its last state is not an end state`); continue; }
      const n = Object.values(y.counted).reduce((a, b) => a + b, 0);
      if (n !== y.count) out.push(`the observer counts ${y.count} in ${name} and the final IR holds ${n}`);
    }
    if (x.without.uncounted.length) out.push(`${x.function} also loses ${x.without.uncounted.join(', ')} with its wipes, and that is not counted`);
    if (JSON.stringify(x.history) === JSON.stringify(x.without.history)) out.push(`taking the wipes of ${x.function} out changes nothing the observer reads`);
  }
  if (!['PRESENT', 'LOST'].includes(r.subject.state)) out.push(`the subject reads ${r.subject.state}: nothing that counts as its wipe was ever seen`);
  if (r.control.state !== 'PRESENT') out.push(`the control reads ${r.control.state}, and nothing can remove its wipe`);
  else if (!wipeLeft(r.control)) out.push(`the control reads ${r.control.count} call(s) with its wipes and ${r.control.without.count} without, so its PRESENT is not about them`);
  if (r.deadWipe.dead.state !== 'LOST') out.push(`our dead wipe reads ${r.deadWipe.dead.state} under this project's flags, not LOST`);
  if (r.deadWipe.kept.state !== 'PRESENT') out.push(`our kept wipe reads ${r.deadWipe.kept.state} under this project's flags, not PRESENT`);
  if (!r.object.identicalWithObserver) out.push('the object is not the one an ordinary compile produces');
  if (!r.object.changesWithoutPasses) out.push('switching the pass pipeline off did not change the object, so comparing objects shows nothing');
  return out;
}
