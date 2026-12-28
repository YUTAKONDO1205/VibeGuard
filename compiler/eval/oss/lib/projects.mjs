/**
 * projects.json: which source, which unit, which two functions, which compile
 * line -- and the checks that keep it a recipe instead of a note about one
 * machine.
 *
 * Every path in it is a placeholder, stays inside one, or is under /usr. The five
 * placeholders the runner fills in:
 *
 *   ${SRC}    a clean copy of the project at the pinned commit
 *   ${BUILD}  the project's directory for what is built out of tree
 *   ${DEPS}   the prefix the dependencies are installed under
 *   ${UNIT}   the source argument: the project's unit, or one of our controls
 *   ${OUT}    the object file
 *
 * Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, posix } from 'node:path';

import { absolutePathHits } from '../../repair-loop/lib/provenance.mjs';

export const SCHEMA = 'oss-projects-v1';
export const COMPILERS = Object.freeze(['clang-18', 'clang++-18']);

const PATH_VARS = Object.freeze(['SRC', 'BUILD', 'DEPS']);
const COMPILE_VARS = Object.freeze([...PATH_VARS, 'UNIT', 'OUT']);

/** The placeholders of `s` that are not in `allowed`. */
const unknownVars = (s, allowed) => [...s.matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1]).filter((v) => !allowed.includes(v));

/** `s` with every `${NAME}` replaced. A name with no value is a bug, not an empty string. */
export function expand(s, vars) {
  return s.replace(/\$\{([^}]*)\}/g, (_, name) => {
    if (typeof vars[name] !== 'string') throw new Error(`no value for \${${name}}`);
    return vars[name];
  });
}

/** `path`, read from `cwd`, with its `..` resolved as far as the placeholders allow. */
const settle = (path, cwd) => posix.normalize(/^(\/|\$\{)/.test(path) ? path : `${cwd}/${path}`);

/** Whether that is still in the tree, the build directory, the dependencies or /usr. */
const staysInside = (path, cwd) => !path.startsWith('~') && ['${SRC}', '${BUILD}', '${DEPS}', '/usr']
  .some((r) => settle(path, cwd) === r || settle(path, cwd).startsWith(`${r}/`));

/**
 * Why one argument of a compile line does not belong in it, or null. A path may
 * stand behind -I, -D and the prefix maps only: an option that takes one in some
 * other form (-isystem, -B, -include, a response file) could name a file outside
 * the pinned tree, and nothing here would notice.
 */
function argProblem(a, cwd) {
  if (/^-f(?:pass-)?plugin|^-load/.test(a)) return 'already loads a plugin';
  if (a.startsWith('@')) return `reads a response file (${a})`;
  if (a === '${UNIT}' || a === '${OUT}' || a.startsWith('-D')) return null;
  const path = /^-I(.+)$/.exec(a) ?? /^-f(?:debug|macro|file)-prefix-map=(.+)=[^=]*$/.exec(a);
  if (path) return staysInside(path[1], cwd) ? null : `names a path outside the tree (${a})`;
  return /[/~]/.test(a) ? `names a path in a form this list does not take (${a})` : null;
}

function stepProblems(where, steps) {
  if (!Array.isArray(steps)) return [`${where}: configure is not an array`];
  return steps.flatMap((s, i) => {
    const at = `${where}: configure[${i}]`;
    if (typeof s?.cwd !== 'string' || !Array.isArray(s.argv) || s.argv.length === 0
      || !s.argv.every((a) => typeof a === 'string')) return [`${at}: needs a cwd and an argv of strings`];
    const words = s.argv.flatMap((a) => a.split(/[="' ,]/)).filter((w) => w.startsWith('~') || w.split('/').includes('..'));
    return [
      ...[s.cwd, ...s.argv].flatMap((a) => unknownVars(a, PATH_VARS)).map((v) => `${at}: unknown placeholder ${v}`),
      ...words.filter((w) => !staysInside(w, s.cwd)).map((w) => `${at}: names a path outside the tree (${w})`),
    ];
  });
}

const insideProject = (f) => typeof f === 'string' && f !== '' && !f.startsWith('/') && !f.split('/').includes('..');

/** Whether `display` is what `fn` is called: the same name, or the parts of a mangled one in their order. */
const isNameOf = (display, fn) => display === fn
  || (fn.startsWith('_Z') && fn.includes(display.split('::').map((n) => `${n.length}${n}`).join('')));

function wipeProblems(at, wipes) {
  if (!Array.isArray(wipes) || !wipes.length) return [`${at}: names no wipe`];
  return wipes.filter((w) => !Number.isInteger(w?.line) || w.line < 1 || typeof w.call !== 'string' || !w.call
    || !(w.file === undefined || insideProject(w.file))).map(() => `${at}: a wipe needs a line and the call that stands on it`);
}

function sourceProblems(where, p) {
  const out = [];
  if (typeof p.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(p.id)) out.push(`${where}: id is not a plain name`);
  if (typeof p.tag !== 'string' || !p.tag) out.push(`${where}: no tag`);
  if (!/^[0-9a-f]{40}$/.test(p.commit ?? '')) out.push(`${where}: commit is not a full object name`);
  if (typeof p.upstream !== 'string' || !p.upstream) out.push(`${where}: no upstream`);
  return [...out, ...stepProblems(where, p.configure)];
}

/** What is wrong with a parsed projects.json, as sentences; empty when nothing is. */
export function problemsIn(doc) {
  const out = [];
  if (doc?.schemaVersion !== SCHEMA) out.push(`schemaVersion is not ${SCHEMA}`);
  for (const k of ['dependencies', 'projects', 'baseEffectSymbols']) {
    if (!Array.isArray(doc?.[k])) return [...out, `${k} is not an array`];
  }
  const ids = [...doc.dependencies, ...doc.projects].map((p) => p?.id);
  if (new Set(ids).size !== ids.length) out.push('two entries share an id');
  if (doc.projects.length === 0) out.push('projects is empty');

  for (const d of doc.dependencies) out.push(...sourceProblems(`dependency ${d?.id}`, d));

  for (const p of doc.projects) {
    const at = `project ${p?.id}`;
    out.push(...sourceProblems(at, p));
    if (!insideProject(p.unit)) out.push(`${at}: unit is not a path inside the project`);
    if (!/^[0-9a-f]{64}$/.test(p.unitSha256 ?? '')) out.push(`${at}: unitSha256 is not a sha256`);
    if (!Array.isArray(p.needs) || p.needs.some((n) => !doc.dependencies.some((d) => d.id === n))) {
      out.push(`${at}: needs names a dependency that is not declared`);
    }
    for (const role of ['subject', 'control']) {
      const r = p[role];
      if (typeof r?.function !== 'string' || !r.function || typeof r.display !== 'string' || !r.display) {
        out.push(`${at}: ${role} needs a function and a display name`);
      } else if (!isNameOf(r.display, r.function)) out.push(`${at}: ${role} is displayed as ${r.display}, which is not a name of ${r.function}`);
      out.push(...wipeProblems(`${at}: ${role}`, r?.wipes));
    }
    if (p.subject?.function === p.control?.function) out.push(`${at}: the subject is its own control`);
    if (!['upstream', 'ours'].includes(p.control?.origin)) out.push(`${at}: control.origin is neither upstream nor ours`);
    // `ours` needs a file and `upstream` must not have one: a control described as
    // the project's own while a file of ours is compiled is the misreading the
    // field exists to prevent.
    if ((p.control?.origin === 'ours') !== (typeof p.control?.source === 'string')) {
      out.push(`${at}: control.source must be present exactly when control.origin is ours`);
    }
    const e = p.effect;
    if (typeof e?.base !== 'boolean' || !Array.isArray(e.symbols) || !Array.isArray(e.pointers)
      || !(e.asm === null || (typeof e.asm === 'string' && e.asm))) {
      out.push(`${at}: effect needs base, symbols, pointers and asm`);
    } else if (!e.base && !e.symbols.length && !e.pointers.length && e.asm === null) {
      out.push(`${at}: effect counts nothing`);
    }
    const c = p.compile;
    if (typeof c?.cwd !== 'string' || typeof c.unitArg !== 'string' || !Array.isArray(c.argv)
      || !c.argv.every((a) => typeof a === 'string')) {
      out.push(`${at}: compile needs a cwd, a unitArg and an argv of strings`);
      continue;
    }
    for (const v of [c.cwd, c.unitArg].flatMap((a) => unknownVars(a, PATH_VARS))) out.push(`${at}: compile: unknown placeholder ${v}`);
    for (const v of c.argv.flatMap((a) => unknownVars(a, COMPILE_VARS))) out.push(`${at}: compile: unknown placeholder ${v}`);
    if (!COMPILERS.includes(c.argv[0])) out.push(`${at}: the compiler is not one of ${COMPILERS.join(', ')}`);
    if (c.argv.slice(-4).join(' ') !== '-c ${UNIT} -o ${OUT}') out.push(`${at}: compile argv must end in -c \${UNIT} -o \${OUT}`);
    if (settle(c.unitArg, c.cwd) !== `\${SRC}/${p.unit}`) out.push(`${at}: unitArg compiles ${settle(c.unitArg, c.cwd)}, and the pinned unit is ${p.unit}`);
    if (!staysInside(c.cwd, c.cwd)) out.push(`${at}: the compile runs outside the tree`);
    out.push(...c.argv.map((a) => argProblem(a, c.cwd)).filter(Boolean).map((w) => `${at}: the recorded line ${w}`));
  }

  const text = JSON.stringify(doc);
  for (const h of absolutePathHits(text)) out.push(`an absolute path of one machine (${h})`);
  // The projects' own defaults and the system headers live under /usr; openssh has
  // two defaults elsewhere. Anything else that starts at the root is a path of the
  // machine this was written on.
  for (const s of stringsIn({ d: doc.dependencies.map(steps), p: doc.projects.map(steps) })) {
    for (const m of s.matchAll(/(?:^|[="' ]|-[IL])(\/[^"' ]*)/g)) {
      if (!posix.normalize(m[1]).startsWith('/usr/') && !['/var/run', '/var/empty'].includes(m[1])) out.push(`an absolute path outside /usr: ${m[1]}`);
    }
  }
  return out;
}

const steps = (p) => ({ configure: p?.configure, compile: p?.compile });

function stringsIn(v, out = []) {
  if (typeof v === 'string') out.push(v);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) stringsIn(x, out);
  return out;
}

/** Read and check projects.json. Throws with every problem named. */
export function loadProjects(path) {
  const doc = JSON.parse(readFileSync(path, 'utf8'));
  const bad = problemsIn(doc);
  if (bad.length) throw new Error(`${bad.length} problem(s) in the project list:\n  ${bad.join('\n  ')}`);
  return doc;
}

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

/** What counts as the wipe in one project: the common spellings, if it takes them, and its own. */
export function vocabulary(doc, project) {
  const { base, symbols, pointers, asm } = project.effect;
  return { symbols: [...(base ? doc.baseEffectSymbols : []), ...symbols], pointers, asm };
}

/** The same as the observer's OBS_EFFECT_* variables. */
export function effectEnv(doc, project) {
  const { symbols, pointers, asm } = vocabulary(doc, project);
  return {
    ...(symbols.length ? { OBS_EFFECT_SYMBOLS: symbols.join(',') } : {}),
    ...(pointers.length ? { OBS_EFFECT_POINTERS: pointers.join(',') } : {}),
    ...(asm !== null ? { OBS_EFFECT_ASM: asm } : {}),
  };
}

/** Which of our dead-wipe sources speaks the vocabulary this project is read with. */
export function deadWipeForm(project) {
  if (project.effect.asm !== null) return 'asm';
  return project.effect.pointers.length ? 'pointer' : 'call';
}

/**
 * The parts of the list that decide a result, and the ones a result is shown
 * under: a tag is checked against the commit when the source is there, so one
 * that is changed afterwards has not been. The rest is prose, and correcting it
 * does not make a result stale.
 */
function operative(doc) {
  return {
    baseEffectSymbols: doc.baseEffectSymbols,
    dependencies: doc.dependencies.map(({ id, commit, configure }) => ({ id, commit, configure })),
    projects: doc.projects.map((p) => ({
      id: p.id,
      name: p.name,
      tag: p.tag,
      commit: p.commit,
      unit: p.unit,
      unitSha256: p.unitSha256,
      subject: [p.subject.function, p.subject.display, p.subject.wipes],
      control: [p.control.origin, p.control.function, p.control.display, p.control.wipes, p.control.source ?? null],
      effect: p.effect,
      needs: p.needs,
      configure: p.configure,
      compile: p.compile,
    })),
  };
}

/**
 * What a result was measured WITH, so that a result cannot outlive its recipe:
 * the operative part of the project list and every control source, line ends
 * normalised.
 */
export function recipeDigests(doc, controlsDir) {
  const controls = {};
  for (const f of readdirSync(controlsDir).sort()) {
    controls[f] = sha256(readFileSync(join(controlsDir, f), 'utf8').replace(/\r\n/g, '\n'));
  }
  return { projects: sha256(JSON.stringify(operative(doc))), controls };
}
