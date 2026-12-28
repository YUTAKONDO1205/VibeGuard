// Which tools a run has, and whether they are the ones `expected/` was
// recorded with.
//
// Only the numeric version is compared, because a distribution patch release
// changes the banner and not the optimiser; the banner is recorded next to it.
// The operating system release is compared too: libc headers decide what
// `assert` and `memset` expand to, and the default link flags decide what
// checksec sees.

import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const VERSIONED = /(\d+\.\d+(?:\.\d+)?)/;
export const TOOLS = {
  'clang-18': { version: VERSIONED },
  'clang++-18': { version: VERSIONED },
  'gcc-13': { version: VERSIONED },
  objdump: { version: VERSIONED },
  'llvm-readelf-18': { version: VERSIONED },
  strings: { version: VERSIONED },
  checksec: { version: VERSIONED },
  // It has no version of its own to print; it comes with the clang-18 packages.
  'scan-build-18': { version: null },
  // The LLVM it was built on. That is what decides which IR it can read.
  'alive-tv': { version: /LLVM version (\S+)/ },
  // What the runners start other programs with. No verdict depends on which one.
  node: { version: null },
  sh: { version: null },
  dirname: { version: null },
  readlink: { version: null },
  tar: { version: null },
  mkdir: { version: null },
  cat: { version: null },
  rm: { version: null },
  tee: { version: null },
  test: { version: null },
  // Needed to build the plugins. Their versions do not reach a verdict.
  cmake: { version: null },
  ninja: { version: null },
  'llvm-config-18': { version: null },
};

/** The absolute path of `name`, searched for as a shell would, or null. */
export function which(name, env = process.env) {
  const candidates = name.includes('/')
    ? [path.resolve(name)]
    : (env.PATH ?? '').split(path.delimiter).filter(Boolean).map((d) => path.join(d, name));
  for (const c of candidates) {
    try {
      accessSync(c, constants.X_OK);
      if (statSync(c).isFile()) return c;
    } catch { /* not here */ }
  }
  return null;
}

/**
 * `{ path, version, banner }` for each tool, or null for one that is absent. A
 * tool that does not start, or that has a version and does not say it, counts as
 * absent.
 */
export function probeTools(names, { env = process.env, located = {} } = {}) {
  const out = {};
  for (const name of names) {
    const at = which(located[name] ?? name, env);
    if (!at) { out[name] = null; continue; }
    const spec = TOOLS[name];
    const r = spawnSync(at, ['--version'], { encoding: 'utf8', env });
    const text = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    // 126 and 127 are a shell's words for a program that cannot be run. Any other
    // code is an answer: scan-build-18 has no --version and exits 1.
    const starts = !r.error && r.status !== null && r.status !== 126 && r.status !== 127;
    const version = !starts ? undefined : spec.version ? spec.version.exec(text)?.[1] : 'not compared';
    out[name] = version === undefined ? null : {
      path: at,
      version,
      banner: spec.version ? text.split('\n').find((l) => VERSIONED.test(l))?.trim() ?? '' : '',
    };
  }
  return out;
}

export function readOs(osRelease = '/etc/os-release', arch = process.arch) {
  let text = '';
  try { text = readFileSync(osRelease, 'utf8'); } catch { /* reported as unknown below */ }
  const field = (k) => new RegExp(`^${k}="?([^"\\n]*)"?$`, 'm').exec(text)?.[1] ?? 'unknown';
  return { id: field('ID'), version: field('VERSION_ID'), arch };
}

/** What goes into an expected file: versions and banners, no paths. */
export function describeToolchain(os, tools) {
  return {
    os,
    tools: Object.fromEntries(Object.entries(tools).map(([n, t]) => [n, t && { version: t.version, banner: t.banner }])),
  };
}

/** One sentence for each way this toolchain is not the recorded one. */
export function toolchainDifferences(recorded, here) {
  const out = [];
  for (const k of ['id', 'version', 'arch']) {
    if (recorded.os[k] !== here.os[k]) out.push(`os ${k}: recorded ${recorded.os[k]}, here ${here.os[k]}`);
  }
  for (const [name, h] of Object.entries(here.tools)) {
    const version = recorded.tools[name]?.version ?? 'nothing';
    // An absent tool is not a different one: it has skipped its parts already.
    if (h && h.version !== version) out.push(`${name}: recorded ${version}, here ${h.version}`);
  }
  return out;
}
