// The linker scripts of one link: what the command line calls a script, joined with
// what the linker read. Pure.
//
// Both readings are kept because each knows something the other does not. The command
// line has the option that named a script. The linker's list has the scripts that no
// option on the line names. One file seen by both is one script.

import { basename } from 'node:path';

import { makeRef, normalisePath } from './refs.mjs';

const WHY_OPEN = {
  partial: 'the linker read it, and it begins as a linker script and goes on in a way that is not known here',
  unknown: 'the linker read it, and it is neither an object, an archive, a list of symbols nor a linker script known here',
  changed: 'it changed after the linker read it, so what the linker read was not seen',
  missing: 'the linker read it and it is no longer there, so what it held was not seen',
  unreadable: 'the linker read it and it could not be read here',
  garbled: 'the linker read a file whose name is not UTF-8, so it was not looked at',
};
const GONE = new Set(['changed', 'missing', 'unreadable']);

/**
 * @param {object} a
 * @param {{file: string, spelling: string|null}[]} a.named  from parseLinkCommand()
 * @param {object|null} a.reads       from readLinkerReads(), null when nothing asked the linker
 * @param {string[]} a.inputs         the files the linker's own trace names as inputs, in a
 *   trace that is known to leave every script out. LLD's is (measured); GNU ld's is not
 * @param {string} a.root
 * @returns {{scripts: object[], unread: {what: string, why: string}[]}}
 */
export function joinScripts({ named, reads, inputs, root }) {
  const describe = (raw) => { const { ref } = makeRef(raw, root); return { ref, base: basename(raw) }; };
  if (reads === null) return { scripts: named.map((s) => describe(s.file)), unread: [] };

  const pathOf = (raw) => normalisePath(raw.startsWith('/') ? raw : `${root}/${raw}`);
  const isInput = new Set(inputs.map(pathOf));
  // An input that LLD traces was read as an object or, under --format=binary, as data.
  // So one that is gone is taken for that. One that is there is a text, or it would
  // not be asked about, and whether it was only data is in `as`.
  const judge = (at, f) => {
    if (f.asScript) return 'script';
    if (f.as !== undefined) return f.as === 'data' ? 'none' : 'open';
    if (f.kind === 'script') return 'script';
    return WHY_OPEN[f.kind] === undefined || (GONE.has(f.kind) && isInput.has(at)) ? 'none' : 'open';
  };
  // Two files can have one path here, because a backslash becomes a slash in it. The
  // one that says more is kept.
  const files = new Map();
  const weight = (at, f) => ['none', 'open', 'script'].indexOf(judge(at, f));
  for (const f of reads.files) {
    const at = pathOf(f.raw);
    if (!files.has(at) || weight(at, f) > weight(at, files.get(at))) files.set(at, f);
  }
  const scripts = [];
  const taken = new Set();

  for (const s of named) {
    // `-T x` is searched for in the `-L` directories as well, and then the list has
    // the place where it was found.
    const at = files.has(pathOf(s.file)) ? pathOf(s.file)
      : [...files.keys()].find((p) => p.endsWith(`/${s.file}`));
    const f = files.get(at);
    // The suffix is only a hint, so for an input the content decides.
    if (s.spelling === null && f !== undefined && judge(at, f) === 'none') continue;
    if (at !== undefined && taken.has(at)) continue;
    if (at !== undefined) taken.add(at);
    scripts.push({
      ...describe(f?.raw ?? s.file),
      seenBy: ['command-line', ...(f === undefined ? [] : [reads.from])],
      ...(s.spelling === null ? {} : { namedBy: s.spelling }),
      ...(f?.sha256 === undefined ? {} : { sha256: f.sha256 }),
    });
  }

  const unread = reads.open.map((why) => ({ what: 'files the linker read', why }));
  for (const [at, f] of files) {
    if (taken.has(at)) continue;
    const is = judge(at, f);
    if (is === 'script') {
      scripts.push({ ...describe(f.raw), seenBy: [reads.from], ...(f.sha256 === undefined ? {} : { sha256: f.sha256 }) });
    } else if (is === 'open') {
      const why = f.as === undefined ? WHY_OPEN[f.kind] : 'the linker read it as data, and whether it read it as a linker script as well could not be found out';
      unread.push({ what: describe(f.raw).ref, why: `${why}${f.error === undefined ? '' : ` (${f.error})`}` });
    }
  }
  return { scripts, unread };
}
