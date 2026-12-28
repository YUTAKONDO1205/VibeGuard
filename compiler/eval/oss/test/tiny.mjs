/**
 * Makes checkouts of cases/tiny and the project list that describes them, for
 * the two suites that run the whole runner: this directory's with a stand-in for
 * the compiler, ../test-object with clang-18 and the real observer.
 *
 * Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const LANE = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CASE = join(LANE, 'cases', 'tiny');

export const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=tiny', '-c', 'user.email=nobody',
  '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', '-c', 'init.defaultBranch=main', ...args], { encoding: 'utf8' }).trim();

function checkout(dir) {
  mkdirSync(dir, { recursive: true });
  for (const f of readdirSync(CASE)) copyFileSync(join(CASE, f), join(dir, f));
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'tiny');
  return git(dir, 'rev-parse', 'HEAD');
}

/** The last wipe statement of a function of cases/tiny/tiny.c, as projects.json names one. */
export function lastWipe(fn, text = readFileSync(join(CASE, 'tiny.c'), 'utf8')) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l === `${fn}(void)`);
  const end = lines.indexOf('}', start);
  const line = lines.slice(0, end).findLastIndex((l) => /^\t(__builtin_memset|tiny_wipe|insecure_memzero)\(/.test(l));
  if (start < 0 || line < start) throw new Error(`${fn} has no wipe`);
  return { line: line + 1, call: lines[line].trim() };
}

/**
 * Checkouts of the one source, and a list that reads a different subject in each.
 * `more` adds a project with what only two of the eleven have: a dependency, a
 * wipe through a pointer, and a control that is a source of ours.
 */
export function makeTiny(lab, { more = false } = {}) {
  const src = join(lab, 'src');
  const entry = (id, subject) => ({
    id,
    name: id,
    upstream: 'cases/tiny',
    tag: 'none',
    commit: checkout(join(src, id)),
    unit: 'tiny.c',
    unitSha256: createHash('sha256').update(readFileSync(join(src, id, 'tiny.c'))).digest('hex'),
    subject: { function: subject, display: subject, wipes: [lastWipe(subject)] },
    control: { origin: 'upstream', function: 'tiny_control', display: 'tiny_control', wipes: [lastWipe('tiny_control')] },
    effect: { base: true, symbols: ['tiny_wipe'], pointers: [], asm: null },
    needs: [],
    configure: [{ cwd: '${SRC}', argv: ['sh', './configure.sh'] }],
    compile: { cwd: '${SRC}', unitArg: 'tiny.c', argv: ['clang-18', '-O2', `-DWHO_${id}`, '-I.', '-c', '${UNIT}', '-o', '${OUT}'] },
  });
  const doc = {
    schemaVersion: 'oss-projects-v1',
    baseEffectSymbols: ['llvm.memset', 'memset'],
    dependencies: [],
    projects: [entry('keeps', 'tiny_handle'), entry('forgets', 'tiny_forget')],
  };
  if (more) {
    const control = 'pointer-wipe-control.c';
    const at = readFileSync(join(LANE, 'controls', control), 'utf8').split('\n').findIndex((l) => l.startsWith('\tinsecure_memzero('));
    doc.dependencies.push({
      id: 'dep', upstream: 'cases/tiny', tag: 'none', commit: checkout(join(src, 'dep')),
      configure: [{ cwd: '${SRC}', argv: ['sh', './configure.sh'] }, { cwd: '${SRC}', argv: ['mkdir', '-p', '${DEPS}/include'] },
        { cwd: '${SRC}', argv: ['cp', 'tiny-config.h', '${DEPS}/include/dep.h'] }],
    });
    doc.projects.push({
      ...entry('borrows', 'tiny_pointer'),
      control: { origin: 'ours', source: control, function: 'oss_pointer_wipe_control', display: 'oss_pointer_wipe_control',
        wipes: [{ line: at + 1, call: 'insecure_memzero(secret, sizeof(secret));' }] },
      effect: { base: true, symbols: [], pointers: ['insecure_memzero_ptr'], asm: null },
      needs: ['dep'],
    });
    doc.projects.at(-1).compile.argv.splice(1, 0, '-I${DEPS}/include', '-include', 'dep.h');
  }
  const projects = join(lab, 'projects.json');
  const save = (d) => writeFileSync(projects, JSON.stringify(d, null, 2));
  save(doc);
  /** Commit what was changed in a checkout and pin that. */
  const repin = (i) => {
    const p = doc.projects[i];
    git(join(src, p.id), 'commit', '-qam', 'changed');
    p.commit = git(join(src, p.id), 'rev-parse', 'HEAD');
    p.unitSha256 = createHash('sha256').update(readFileSync(join(src, p.id, 'tiny.c'))).digest('hex');
  };
  return { lab, src, doc, projects, observed: join(lab, 'observed.json'), save, repin };
}

let builds = 0;
/** Run run-oss.mjs over a tiny lab. A new --build each time unless one is named; `null` passes none. */
export function runOss(tiny, { observer, env = {}, args = [], build } = {}) {
  const dir = build === undefined ? join(tiny.lab, `build-${builds++}`) : build;
  const r = spawnSync(process.execPath, [join(LANE, 'run-oss.mjs'), '--src', tiny.src, ...(dir === null ? [] : ['--build', dir]), '--observer', observer,
    '--projects', tiny.projects, '--observed', tiny.observed, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  return { status: r.status, out: r.stdout, err: r.stderr, build: dir };
}
