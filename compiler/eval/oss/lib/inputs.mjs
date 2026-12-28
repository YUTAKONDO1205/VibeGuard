/**
 * The files a compile read, held against what they should be.
 *
 * The pin names a commit and the sha256 of one file. For several of these
 * projects the wipe is defined in a header, so the unit alone being the pinned
 * one says little. Of the files the compiler really opened, the ones the commit
 * holds have to be what the commit says; the ones a configure step wrote have no
 * such reference, and are held against what they were when that step had run.
 *
 * Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

/** The prerequisites of a make rule as the compiler writes one, as absolute paths. */
export function prerequisites(rule, cwd) {
  const list = rule.slice(rule.search(/:\s/) + 1).replace(/\\\r?\n/g, ' ');
  return (list.match(/(?:\\[ #]|\$\$|\S)+/g) ?? []).map((w) => resolve(cwd, w.replace(/\\([ #])/g, '$1').replace(/\$\$/g, '$')));
}

const within = (dir, file) => {
  const r = relative(dir, file);
  return r !== '' && !r.startsWith(`..${sep}`) && r !== '..' && !isAbsolute(r) ? r : null;
};

/**
 * @param {object} a
 * @param {string[]} a.files  what the compile read
 * @param {string} a.src      the clone
 * @param {string[]} a.roots  the other directories a configure step may write to
 * @param {string} a.commit
 * @param {(args: string[], input?: string) => string|null} a.git  in the clone; null when it failed
 * @returns {{wrong: string[], generated: Record<string, string>}}
 */
export function checkInputs({ files, src, roots, commit, git }) {
  const listed = git(['ls-tree', '-r', '-z', '--full-tree', commit]);
  if (listed === null) return { wrong: ['git cannot list the pinned commit'], generated: {} };
  const held = new Map(listed.split('\0').filter(Boolean).map((l) => [l.slice(l.indexOf('\t') + 1), l.split(/[ \t]/)[2]]));
  const tracked = [];
  const generated = {};
  for (const f of [...new Set(files)].sort()) {
    const inTree = within(src, f);
    if (inTree !== null && held.has(inTree)) tracked.push(inTree);
    else if (inTree !== null || roots.some((r) => within(r, f) !== null)) {
      generated[relative(src, f)] = createHash('sha256').update(readFileSync(f)).digest('hex');
    }
  }
  // hash-object, not status or diff: those ask the index, which records what was
  // checked out and not whether it was what the object's name says. Without
  // filters, because the compiler reads the bytes and not what they were made from.
  const got = tracked.length ? git(['hash-object', '--no-filters', '--stdin-paths'], `${tracked.join('\n')}\n`) : '';
  if (got === null) return { wrong: ['git cannot hash the files the compile read'], generated };
  const oids = got.split('\n');
  return { wrong: tracked.filter((f, i) => oids[i] !== held.get(f)).map((f) => `${f} is not the file the commit holds`), generated };
}
