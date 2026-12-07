// The files a link opened, according to the linker, and the bytes of each.
//
// WHY FROM THE TRACE AND NOT FROM THE COMMAND LINE
//
// `-lfoo -Lpinned` suggests pinned/libfoo.so. Which file the linker opened is
// decided by the search: an earlier -L, a directory the compiler driver added
// from LIBRARY_PATH (which never appears on the command line the wrapper sees),
// a linker script that redirects. Measured with clang-18 and LLD 18.1.3: with
// LIBRARY_PATH=rogue and a command line naming only -Lpinned-nofoo, the trace
// says `rogue/libfoo.so`. A digest of the file the command line points at would
// have digested a file that was not linked. So the list here is the trace's.
//
// WHAT "A FILE" IS
//
//   lld (and gold)  prints extracted archive members as `lib.a(member.o)`; the
//                   file opened is `lib.a`, and that is what is digested.
//   GNU ld (bfd)    prints the archive itself, `lib.a`, once per pass over it,
//                   whether or not a member was extracted.
//
// So an archive from which lld extracted nothing is not in lld's trace at all,
// and a pin on it reads as not opened. That is a difference between linkers,
// not between links, and it is reported rather than smoothed over.
//
// THE DIGEST IS TAKEN AFTER THE LINK
//
// The trace exists only once the linker has finished, so the bytes are read
// after it. A file replaced between the linker reading it and this reading it
// is digested as the replacement. Nothing here can close that window; it is
// written down in the README instead of being implied away.

import { isAbsolute, join } from 'node:path';

import { parseTrace, looksLikeSharedObject } from './trace-parse.mjs';
import { splitArchiveMember } from './refs.mjs';
import { sha256Hex } from './canonical.mjs';

/** `archive`, `shared-library`, `object`, or `other`, from the file name. */
export function fileKind(path) {
  if (/\.a$/.test(path)) return 'archive';
  if (looksLikeSharedObject(path)) return 'shared-library';
  if (/\.o$/.test(path) || /\.obj$/.test(path)) return 'object';
  return 'other';
}

/**
 * The distinct files named by a `-Wl,-t` capture, in first-seen order, as the
 * linker spelled them. An archive member contributes its archive.
 *
 * @returns {Array<{raw: string, kind: string, times: number}>}
 */
export function openedFiles(traceText) {
  const { entries } = parseTrace(traceText);
  const byRaw = new Map();
  for (const e of entries) {
    const arch = splitArchiveMember(e.raw);
    const raw = arch ? arch.archive : e.raw;
    if (raw === '<internal>') continue;
    const seen = byRaw.get(raw);
    if (seen) seen.times += e.times;
    else byRaw.set(raw, { raw, kind: arch ? 'archive' : fileKind(raw), times: e.times });
  }
  return [...byRaw.values()];
}

/**
 * Read and digest each file. The one impure function in this module: `readFile`
 * is injected so that a test can say what the disk holds.
 *
 * A file that cannot be read is recorded with `sha256: null` and the error CODE
 * only. The error message carries the absolute path, and a record may not
 * (interfaces.md §5) — including inside an explanation.
 *
 * @param {Array<{raw: string}>} files   from openedFiles()
 * @param {{linkRoot: string, readFile: (p: string) => Buffer}} io
 * @returns {Record<string, {sha256: string|null, size: number|null, error: string|null}>}
 */
export function digestFiles(files, { linkRoot, readFile }) {
  const out = {};
  for (const f of files) {
    const abs = isAbsolute(f.raw) ? f.raw : join(linkRoot, f.raw);
    try {
      const bytes = readFile(abs);
      out[f.raw] = { sha256: sha256Hex(bytes), size: bytes.length, error: null };
    } catch (err) {
      out[f.raw] = { sha256: null, size: null, error: typeof err?.code === 'string' ? err.code : 'unreadable' };
    }
  }
  return out;
}
