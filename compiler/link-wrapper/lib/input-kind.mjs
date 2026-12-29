// What a file that the linker read is, from its bytes.
//
// A linker takes every input that is no object, archive or bitcode for a linker
// script, whatever the file is called and however it was reached. So the name says
// nothing, and neither does being text: on a glibc system `libc.so`, `libm.so` and
// `libgcc_s.so` are scripts that only say where the library is, and a version
// script, a dynamic list or a list of symbols is text and no linker script at all.
//
// This is asked after a link that succeeded, and that is what lets a text be ruled
// out: LLD 18.1.3, GNU ld 2.42 and gold were each given one text of every kind here
// as an input file. All three fail on a version script, on a dynamic list, on a
// list of names, on an assignment with no `;` or `,` behind it, and on a text that
// begins with a lower-case word it assigns nothing to. A file like that in a link
// that succeeded was therefore read as something else.
//
// The linkers do not match brackets as a pair: LLD takes the one word behind
// `SEARCH_DIR (` for the directory, and `(` is a word. So a text is a stub or a list
// by what stands between its brackets, and not because they close.

import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';

import { lexScript } from '../../driver/lib/link-inputs.mjs';
import { sha256Hex } from './canonical.mjs';

/**
 * The kinds a file can have:
 *   object   ELF, an archive or bitcode. No linker reads one as a script
 *   empty    no statement: nothing, comments, or `;`
 *   stub     only statements that name files, directories and formats
 *   list     no linker accepts it as a script (above)
 *   script   a linker script, and all of it could be read here
 *   partial  begins as a linker script and goes on in a way not known here
 *   unknown  text or bytes that are none of these
 *   missing, unreadable
 */
export const MAX_TEXT_BYTES = 16 * 1024 * 1024;

/** A name that LLD writes into its list as another one: `a\b` as `a/b`, and `x/../b` as `b` (18.1.3). */
export const REWRITTEN = /\\|(?:[^/.\s]\.*|\.{3})(?:\/+\.)*\/+\.\.(?![\w.-])/;

const MAGIC = ['\x7fELF', '!<arch>\n', '!<thin>\n', 'BC\xc0\xde', '\xde\xc0\x17\x0b'];

const STUB = new Set(['OUTPUT_FORMAT', 'OUTPUT_ARCH', 'TARGET', 'GROUP', 'INPUT', 'SEARCH_DIR']);
const WITH_BRACES = new Set(['SECTIONS', 'OVERWRITE_SECTIONS', 'MEMORY', 'PHDRS', 'VERSION']);
const ALONE = new Set(['FORCE_COMMON_ALLOCATION', 'FORCE_GROUP_ALLOCATION', 'INHIBIT_COMMON_ALLOCATION', 'FLOAT', 'NOFLOAT']);
// A command and its arguments. By its shape and not from a list of names: the three
// linkers know different ones.
const COMMAND = /^[A-Z][A-Z_]*$/;
const ASSIGNS = /^(?:[-+*/^]?=|[&|]=|<<=|>>=)/;
const CLOSES = new Map([['(', ')'], ['{', '}']]);

/** The index behind the group that opens at `at`, or -1 when it does not close. */
function behindGroup(toks, at) {
  const open = [];
  for (let i = at; i < toks.length; i += 1) {
    if (CLOSES.has(toks[i])) open.push(CLOSES.get(toks[i]));
    else if (toks[i] === ')' || toks[i] === '}') {
      if (open.pop() !== toks[i]) return -1;
      if (open.length === 0) return i + 1;
    }
  }
  return -1;
}

/** Whether these arguments are names, and `AS_NEEDED ( names )`. */
function onlyNames(args) {
  let inner = false;
  return args.every((t, i) => {
    if (t === '(' && args[i - 1] === 'AS_NEEDED') { inner = true; return true; }
    if (t === ')' && inner) { inner = false; return true; }
    return !/^[(){};]$/.test(t);
  });
}

/** The statement at `at`: where it ends and whether a stub may hold it. Null when it is none. */
function statementAt(toks, at) {
  const [t, next] = [toks[at], toks[at + 1]];
  if (t === ';') return { end: at + 1, stub: true };
  if (ALONE.has(t)) return { end: at + 1, stub: false };
  if (t === 'INCLUDE' && next !== undefined) return { end: at + 2, stub: false };
  if (t === 'INSERT' && /^(?:AFTER|BEFORE)$/.test(next) && toks[at + 2] !== undefined) return { end: at + 3, stub: false };
  if ((next === '(' && COMMAND.test(t)) || (next === '{' && WITH_BRACES.has(t))) {
    const end = behindGroup(toks, at + 1);
    return end < 0 ? null : { end, stub: STUB.has(t) && onlyNames(toks.slice(at + 2, end - 1)) };
  }
  if (!/^[(){},]$/.test(t) && ASSIGNS.test(toks.slice(at + 1, at + 4).join(''))) {
    for (let i = at + 2; i < toks.length; i += 1) {
      if (toks[i] === ';' || toks[i] === ',') return { end: i + 1, stub: false };
      if (CLOSES.has(toks[i])) { i = behindGroup(toks, i) - 1; if (i < 0) return null; }
    }
  }
  return null;
}

/** What a version holds has no arguments, and braces only behind `extern "C++"`. */
const onlySymbols = (toks) => toks.every((t, i) => !/^[()]$/.test(t) && (t !== '{' || toks[i - 2] === 'extern'));

/** `{ ... };` and `NAME { ... } NAME;`, as often as there are versions. */
function isSymbolList(toks) {
  let at = 0;
  while (at < toks.length) {
    if (toks[at] !== '{') at += 1;
    const from = at;
    at = toks[at] === '{' ? behindGroup(toks, at) : -1;
    if (at < 0 || !onlySymbols(toks.slice(from + 1, at - 1))) return false;
    while (at < toks.length && !/^[(){};,]$/.test(toks[at])) at += 1;
    if (toks[at] !== ';') return false;
    at += 1;
  }
  return true;
}

/** Without one of these, no statement ends and none has arguments. */
const holdsNoStatement = (toks) => !toks.some((t) => /^[(){};,]$/.test(t));

/** Every command is upper-case, so a first word that is not one has to be assigned to. */
const beginsOtherwise = ([first, ...rest]) => /^[a-z_][\w:.$]*$/.test(first) && !ASSIGNS.test(rest.slice(0, 3).join(''));

/** @returns {'empty'|'stub'|'list'|'script'|'partial'|'unknown'} */
export function textKind(text) {
  const toks = lexScript(text);
  if (toks === null) return 'unknown';
  if (toks.every((t) => t === ';')) return 'empty';
  let own = 0;
  let at = 0;
  while (at < toks.length) {
    const s = statementAt(toks, at);
    if (s === null) break;
    if (!s.stub) own += 1;
    at = s.end;
  }
  if (at === toks.length) return own > 0 ? 'script' : 'stub';
  if (own > 0) return 'partial';
  return isSymbolList(toks) || holdsNoStatement(toks) || beginsOtherwise(toks) ? 'list' : 'unknown';
}

/**
 * The kind of one file. The digest is taken of what a policy that permits scripts
 * would want to look at again: everything that is or may be one.
 *
 * `rewritten` is set on a stub that names a file in a way LLD does not keep
 * (linker-reads.mjs).
 *
 * @returns {{kind: string, sha256?: string, error?: string, rewritten?: true}}
 */
export function contentKind(path) {
  let fd = null;
  try {
    if (path === '/dev/null') return { kind: 'empty' };
    // Asked before it is opened: opening a pipe can wait for ever.
    const st = statSync(path);
    if (!st.isFile()) return { kind: 'unreadable', error: 'not a regular file' };
    fd = openSync(path, 'r');
    const head = Buffer.alloc(8);
    const got = readSync(fd, head, 0, 8, 0);
    const start = head.toString('latin1', 0, got);
    if (MAGIC.some((m) => start.startsWith(m))) return { kind: 'object' };
    if (st.size > MAX_TEXT_BYTES) return { kind: 'unknown', error: 'too large to be read as text' };
    const bytes = readFileSync(fd);
    const text = bytes.toString('latin1');
    const kind = textKind(text);
    if (kind === 'stub') return { kind, ...(REWRITTEN.test(text) ? { rewritten: true } : {}) };
    return /^(?:script|partial|unknown)$/.test(kind) ? { kind, sha256: sha256Hex(bytes) } : { kind };
  } catch (err) {
    return { kind: err?.code === 'ENOENT' ? 'missing' : 'unreadable', error: typeof err?.code === 'string' ? err.code : 'read failed' };
  } finally {
    if (fd !== null) closeSync(fd);
  }
}
