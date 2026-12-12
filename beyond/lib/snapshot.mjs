// A picture of a build tree: every regular file, its digest, and whether it is
// an artifact.
//
// "Artifact" is decided by the file's first bytes, never by its name. A build
// that writes `app` and one that writes `app.bin` ship the same thing, and a
// post-build step that renames a file is exactly the kind of step this layer is
// here to see. The kinds are the ones a C/C++ build ships or links:
//
//   elf-relocatable   e_type 1, an object file
//   elf-executable    e_type 2
//   elf-shared        e_type 3, a shared object or a PIE executable
//   elf-core / elf-other   anything else that starts \x7fELF
//   archive           `!<arch>\n`, a static library
//
// Everything else is `other`, is counted, and is never judged: a build writes
// dependency files, caches and logs, and calling each of those "unexplained"
// would bury the one finding that matters under a thousand that do not.
//
// Symlinks are recorded as symlinks and not followed. A link that points out
// of the tree would otherwise put bytes the build never wrote into the
// picture, and a link loop would never finish.
//
// Licence: MIT (see LICENSE at the repository root).

import { createHash } from 'node:crypto';
import { lstatSync, openSync, readSync, closeSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

export const ARTIFACT_KINDS = Object.freeze([
  'elf-relocatable', 'elf-executable', 'elf-shared', 'elf-core', 'elf-other', 'archive',
]);

/** The kind a file's leading bytes say it is. */
export function kindOf(head) {
  if (head.length >= 18 && head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) {
    // e_ident[EI_DATA] picks the byte order of e_type.
    const little = head[5] !== 2;
    const eType = little ? head[16] | (head[17] << 8) : (head[16] << 8) | head[17];
    return ({ 1: 'elf-relocatable', 2: 'elf-executable', 3: 'elf-shared', 4: 'elf-core' })[eType] ?? 'elf-other';
  }
  if (head.length >= 8 && head.subarray(0, 8).toString('latin1') === '!<arch>\n') return 'archive';
  return 'other';
}

export function isArtifactKind(kind) {
  return ARTIFACT_KINDS.includes(kind);
}

function head(path) {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(32);
    const n = readSync(fd, buf, 0, 32, 0);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

export function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

const toPosix = (p) => p.split(sep).join('/');

/**
 * @param {string} root
 * @param {{exclude?: string[]}} opts  root-relative posix paths whose subtree is
 *   left out (the evidence directory, this tool's own output)
 * @returns {Map<string, {path, kind, sha256, bytes} | {path, kind: 'symlink'}>}
 *   keyed by root-relative posix path
 */
export function snapshot(root, opts = {}) {
  const exclude = new Set((opts.exclude ?? []).map((p) => p.replace(/\/+$/, '')));
  const out = new Map();
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, e.name);
      const rel = toPosix(relative(root, abs));
      if (e.name === '.git' || exclude.has(rel)) continue;
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) {
        out.set(rel, { path: rel, kind: 'symlink' });
      } else if (st.isDirectory()) {
        walk(abs);
      } else if (st.isFile()) {
        out.set(rel, { path: rel, kind: kindOf(head(abs)), sha256: sha256File(abs), bytes: st.size });
      }
    }
  };
  walk(root);
  return out;
}

/**
 * What changed between two pictures of the same tree. A file present in both
 * with the same digest is unchanged and does not appear.
 */
export function diffSnapshots(before, after) {
  const created = [];
  const modified = [];
  const deleted = [];
  for (const [p, a] of after) {
    const b = before.get(p);
    if (!b) created.push(a);
    else if (b.sha256 !== a.sha256 || b.kind !== a.kind) modified.push({ ...a, before: b.sha256 ?? null });
  }
  for (const [p, b] of before) if (!after.has(p)) deleted.push(b);
  const byPath = (x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0);
  return { created: created.sort(byPath), modified: modified.sort(byPath), deleted: deleted.sort(byPath) };
}
