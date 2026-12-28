// The one gate between a path somebody wrote down and a file this verifier
// opens.
//
// A bundle or a record is written by the party being checked, so every path in
// it is input. `join(dir, '../outside.txt')` is a valid path to a real file,
// its bytes hash to whatever the manifest says they hash to, and the report
// then counts a file from somewhere else as part of the bundle. Measured
// 2026-12-22: a manifest listing `../outside.txt` with the right digest
// answered VERIFIED_CLEAN.
//
// Two separate questions, and both have to be asked:
//
//   the SPELLING   asked of the string as written, before anything joins it.
//                  `join` normalises `..` away, so a check made on the joined
//                  path is a check on what is left after the evidence is gone.
//   the FILESYSTEM asked of every component on the way down. A containment
//                  test on the string passes `logs/x` when `logs` is a link to
//                  another directory, which is why the string test alone is not
//                  enough.
//
// The rules for the spelling are the same on every platform: a bundle that is
// fine on one machine and an escape on another has no single answer.
//
// NOT CLOSED HERE, and stated in the README: the file can be swapped between
// this check and the read, and a hard link to an outside file is
// indistinguishable from a file that was always there.

import { lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/** The path is not a plain relative path, or it resolves outside the root. */
export const PATH_ESCAPES = 'VG-ART-093';

/** The path is reached through a link. The toolchain-side id for that condition. */
export const PATH_THROUGH_LINK = 'VG-ART-063';

/**
 * True for a directory, and false for whatever cannot be asked. `throwIfNoEntry`
 * covers a name that is not there; a link to itself and a name below a file
 * throw all the same.
 */
export function isDirectory(p) {
  try {
    return statSync(p, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch {
    return false;
  }
}

/**
 * Why a string is not a plain relative path, or `null` when it is one.
 *
 * @param {unknown} rel
 * @returns {string|null}
 */
export function plainPathProblem(rel) {
  if (typeof rel !== 'string') return `it is ${rel === null ? 'null' : `a ${typeof rel}`}, not a string`;
  if (rel === '') return 'it is empty';
  if (rel.includes('\0')) return 'it contains a NUL';
  // A separator on one platform and an ordinary character on the other, so
  // `sub\..\x` is two different claims. It also covers `\\server\share`.
  if (rel.includes('\\')) return 'it contains a backslash';
  if (rel.startsWith('/')) return 'it is absolute';
  // With or without the slash: `C:x` is relative to drive C's own directory.
  if (/^[A-Za-z]:/.test(rel)) return 'it starts with a drive letter';
  const segments = rel.split('/');
  if (segments[0] === '~') return 'it starts at a home directory';
  if (segments.includes('..')) return 'it has a `..` segment';
  if (segments.includes('.')) return 'it has a `.` segment';
  if (segments.includes('')) return 'it has an empty segment';
  // Windows drops dots and spaces from the end of a name, so `...` and `.. ` are
  // names on one platform and `.` or `..` on another.
  if (segments.some((s) => /^[. ]+$/.test(s))) return 'it has a segment of nothing but dots and spaces';
  // Elsewhere a colon is an ordinary character. Here it opens another stream
  // of the same file, which no directory listing shows.
  if (process.platform === 'win32' && rel.includes(':')) return 'it names an alternate data stream';
  return null;
}

/**
 * The null device, as a writer of relative paths names it: `..` up to the top
 * and `dev/null` down again. A build system that only asks whether the compiler
 * accepts something writes there. No file is behind it and nothing it was given
 * can be read back, so such a path is neither an escape nor a missing file.
 *
 * @param {unknown} rel
 */
export const isNullDevice = (rel) => typeof rel === 'string' && /^(\.\.\/)+dev\/null$/.test(rel);

/**
 * Resolve a written path to a regular file inside `root`, without following a
 * link on the way.
 *
 * `ok: false` means the path was refused and nothing may be read from it.
 * `ok: true, present: false` means the path is acceptable and there is no
 * regular file at the end of it.
 *
 * @param {string} root
 * @param {unknown} rel
 * @returns {{ok: true, abs: string, present: boolean, why: string|null}
 *         | {ok: false, id: string, reason: string}}
 */
export function resolveInside(root, rel) {
  const problem = plainPathProblem(rel);
  if (problem !== null) return { ok: false, id: PATH_ESCAPES, reason: problem };

  let abs = root;
  let stat = null;
  for (const segment of rel.split('/')) {
    abs = join(abs, segment);
    try {
      stat = lstatSync(abs);
    } catch (e) {
      return { ok: true, abs: join(root, rel), present: false, why: e.code ?? e.message };
    }
    if (stat.isSymbolicLink()) {
      return {
        ok: false,
        id: PATH_THROUGH_LINK,
        reason: `${relative(root, abs).split(sep).join('/')} is a link`,
      };
    }
  }
  // Opening a FIFO blocks and opening a directory throws; neither has bytes
  // that a digest in a manifest could be about.
  if (!stat.isFile()) return { ok: true, abs, present: false, why: 'not a regular file' };

  const real = relative(realpathSync(root), realpathSync(abs));
  if (real === '' || isAbsolute(real) || real.split(sep)[0] === '..') {
    return { ok: false, id: PATH_ESCAPES, reason: 'it resolves outside' };
  }
  return { ok: true, abs, present: true, why: null };
}

/**
 * Resolve a path written relative to `base` to a regular file inside `root`:
 * `../build/x.o` out of `tree/src`, inside `tree`. Both directories are the
 * caller's; only `rel` is input.
 *
 * `..` is read at the front of the path and nowhere else, which is where a
 * writer of relative paths puts it. After a name it means one directory in the
 * text and another on the disk when that name is a link.
 *
 * @param {string} base  the directory `rel` is relative to
 * @param {string} root  the directory the file has to be in
 * @param {unknown} rel
 * @returns {ReturnType<typeof resolveInside>}
 */
export function resolveFrom(base, root, rel) {
  const below = typeof rel === 'string' ? rel.split('/') : [];
  let climb = 0;
  while (below[0] === '..') climb += below.splice(0, 1).length;
  if (climb === 0 || below.length > 0) {
    const problem = plainPathProblem(climb === 0 ? rel : below.join('/'));
    if (problem !== null) return { ok: false, id: PATH_ESCAPES, reason: problem };
  }

  let from = resolve(base);
  for (let left = climb; left > 0; left -= 1) {
    // The parent of a link and the parent of what it leads to are two places.
    if (lstatSync(from).isSymbolicLink()) {
      return { ok: false, id: PATH_THROUGH_LINK, reason: 'it climbs out of a directory that is a link' };
    }
    from = dirname(from);
  }
  const inside = relative(resolve(root), join(from, ...below));
  if (inside === '') return { ok: true, abs: resolve(root), present: false, why: 'it is the root itself' };
  if (isAbsolute(inside) || inside.split(sep)[0] === '..') {
    return { ok: false, id: PATH_ESCAPES, reason: 'it resolves outside the root' };
  }
  return resolveInside(root, inside.split(sep).join('/'));
}
