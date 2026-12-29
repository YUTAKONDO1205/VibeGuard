// What a link line hands to the linker, decided by reading the files.
//
// A link of native objects runs no pass pipeline, so there is nothing for the
// plugin check to capture and nothing left unchecked. A link of LLVM bitcode
// does run one, inside the linker, and that one was not read. The two command
// lines can be spelled identically — clang gives a bitcode object the name
// `a.o` too — so the names decide nothing here and the first bytes decide
// everything.
//
// `native-objects` is a claim about every input the linker will read, so what can
// add or replace an input unseen is either followed here or answered `unknown`. An
// input can add to the line itself: an object asks for libraries, and a script for
// gold can hold any option. Both are read as if the line had said them.
// Where the line leaves two readings open, both are taken: a file read for
// nothing costs a system call, and a file not read costs a missed pipeline. The
// caller treats `unknown` exactly as it treats `lto`: the check stays incomplete.
//
// This file also holds the two views of a driver line that the plugin check
// shares with it: the tokens the linker gets, and the tokens -cc1 gets.

import { closeSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative } from 'node:path';

import { SEPARATE_VALUE_FLAGS, expandResponseFiles, normalise } from './cmdline.mjs';
import { MAX_READ, identifyObject } from './object-files.mjs';
import { pathAt } from './paths.mjs';

// ---------------------------------------------------------------------------
// Tokens the driver forwards to the linker
// ---------------------------------------------------------------------------

// Flags that hand something on. One of these that stands where another flag wants
// a value is still looked at: which flags take a value is the compiler's to know,
// and a load behind a wrong guess would not be seen.
const FORWARDS = /^-W[lp],|^-X(?:linker|clang|preprocessor)(?:=|$)/;

/**
 * The linker's own view of a driver command line, in order: the parts of every
 * `-Wl,`, the value of every `-Xlinker`, the input files, and the few driver
 * flags that are linker flags too.
 *
 * In one list and in order, because an option and its value may arrive through
 * different spellings. `-Wl,-plugin P`, with the path as a bare argument,
 * reaches ld as `-plugin P` and loads P (measured with ld.bfd).
 *
 * @param {string[]} args  driver arguments, without the compiler, `@file` expanded
 * @returns {{text: string, via: string}[]} `via` is the spelling it came in by
 */
export function linkerBoundTokens(args) {
  const out = [];
  let positionalOnly = false;
  for (let i = 0; i < args.length; i += 1) {
    const t = args[i];
    const forwards = FORWARDS.test(t);
    if (!forwards && (positionalOnly || t === '-' || !t.startsWith('-'))) { out.push({ text: t, via: '' }); continue; }
    if (t === '--') { positionalOnly = true; continue; }
    if (t.startsWith('-Wl,')) {
      for (const part of t.slice(4).split(',')) if (part !== '') out.push({ text: part, via: '-Wl,' });
      continue;
    }
    const value = i + 1 < args.length && !FORWARDS.test(args[i + 1]) ? args[i + 1] : undefined;
    if (t === '-Xlinker') {
      if (value !== undefined) { out.push({ text: value, via: '-Xlinker ' }); i += 1; }
      continue;
    }
    if (t === '--sysroot') {
      if (value !== undefined) { out.push({ text: `--sysroot=${value}`, via: '' }); i += 1; }
      continue;
    }
    if (t === '-T' || t === '-L' || t === '-l' || t === '-u' || t === '-z' || t === '-e') {
      out.push({ text: t, via: '' });
      if (value !== undefined) { out.push({ text: value, via: '' }); i += 1; }
      continue;
    }
    if (SEPARATE_VALUE_FLAGS.has(t)) { if (value !== undefined) i += 1; continue; }
    if (/^-[TLl]./.test(t) || /^--(?:sysroot|library|library-path)=/.test(t) || t.startsWith('-static')) {
      out.push({ text: t, via: '' });
    }
  }
  return out;
}

/**
 * The same line as -cc1 gets it, for the flags that matter here: what `-Xclang`,
 * `-Xpreprocessor`, `-Xanalyzer` and `-Wp,` carry is unwrapped, and every other token
 * stays where it is. Nothing is left out, so nothing can be hidden behind a value.
 * -cc1 gets what `-Xanalyzer` carries only under `--analyze`.
 */
export function compilerBoundTokens(args) {
  const out = [];
  let via = '';
  for (const t of args) {
    if (t === '-Xclang' || t === '-Xpreprocessor' || t === '-Xanalyzer') { via = `${t} `; continue; }
    const joined = /^-Xclang=(.*)$/s.exec(t);
    if (joined) out.push({ text: joined[1], via: '-Xclang=' });
    else if (t.startsWith('-Wp,')) for (const part of t.slice(4).split(',')) out.push({ text: part, via: '-Wp,' });
    else out.push({ text: t, via });
    via = '';
  }
  return out;
}

// ---------------------------------------------------------------------------
// One file
// ---------------------------------------------------------------------------

const NATIVE = 'native';
const BITCODE = 'bitcode';
const UNKNOWN = 'unknown';

const MAX_NESTING = 8;
// A link map or a symbol list of a large program is some megabytes of text.
const MAX_SCRIPT_BYTES = 16 * 1024 * 1024;

const native = () => ({ kind: NATIVE, detail: null });
const unknown = (detail) => ({ kind: UNKNOWN, detail });
const bitcode = (detail) => ({ kind: BITCODE, detail });

const RANK = { [NATIVE]: 0, [UNKNOWN]: 1, [BITCODE]: 2 };
/** Bitcode anywhere outranks what could not be read, which outranks native code. */
const worst = (readings) => readings.reduce((a, b) => (RANK[b.kind] > RANK[a.kind] ? b : a), native());
// Tables hold bytes at byte offsets; the names in them are UTF-8.
const utf8 = (latin1) => Buffer.from(latin1, 'latin1').toString('utf8');
const inside = (label, r) => (r.kind === NATIVE ? r : { kind: r.kind, detail: `in ${label}, ${r.detail}` });

/** An open file, read where it is asked and never past its end. `keep` holds all of it. */
function bytesOf(fd, size) {
  let whole = null;
  const read = (offset, length) => {
    const n = Math.max(0, Math.min(length, size - offset, MAX_READ));
    if (whole !== null) return whole.subarray(offset, offset + n);
    const buf = Buffer.alloc(n);
    let got = 0;
    while (got < n) {
      const more = readSync(fd, buf, got, n - got, offset + got);
      if (more === 0) break;
      got += more;
    }
    return buf.subarray(0, got);
  };
  return { size, read, keep: () => { if (size <= MAX_READ) whole ??= read(0, size); } };
}
/** A file inside a file. */
const part = (bytes, offset, size) => ({
  size, read: (at, length) => bytes.read(offset + at, Math.min(length, size - at)), keep: bytes.keep,
});

/**
 * One input file, by content: an object, an archive (every member read), or a
 * linker script (every file it names read). Anything else is unknown.
 *
 * `isStatic` is the state the linker is in when it reaches the file. It decides
 * what an `-l` inside a script means. `isScript` is set for the file of a `-T`: gold
 * takes options from such a script, and from no other text file on the line.
 */
function inspectFile(path, ctx, isStatic, depth = 0, isScript = false) {
  const label = recordName(path, ctx.cwd);
  const unread = (detail) => { if (isScript) ctx.unread.add(label); return unknown(detail); };
  const lost = (detail) => { ctx.lost.add(detail); return unread(detail); };
  if (depth > MAX_NESTING) return lost(`${label} is nested too deeply to follow`);
  // Bytes that are no UTF-8, in an archive or a script, have become this character,
  // and a file with it in its name would be another one.
  if (path.includes('\uFFFD')) return lost(`${label} has a name that cannot be read`);
  if (path === '/dev/null') return native();
  const key = `${isStatic}\0${isScript}\0${path}`;
  const seen = ctx.seen.get(key);
  if (seen) return seen;
  // Placed before the read, so an archive or script that names itself ends here.
  ctx.seen.set(key, native());

  let result;
  let fd = null;
  try {
    // Asked before it is opened. Opening a pipe can wait for ever, and what is
    // read from one is no longer there for the linker.
    const st = statSync(path);
    if (!st.isFile()) result = unread(`${label} is not a regular file`);
    else {
      fd = openSync(path, 'r');
      const bytes = bytesOf(fd, st.size);
      const text = () => (st.size <= MAX_SCRIPT_BYTES ? bytes.read(0, st.size).toString('utf8') : '\0');
      result = inspectContent(bytes, path, label, ctx, depth)
        ?? inspectScript(text(), path, label, ctx, isStatic, depth, isScript)
        ?? lost(`${label} is not an object file, an archive, bitcode or a linker script`);
    }
  } catch (err) {
    const detail = `${label} could not be read (${err?.code ?? 'read failed'})`;
    result = err?.code === 'ENOENT' ? unknown(detail) : unread(detail);
  } finally {
    if (fd !== null) closeSync(fd);
  }
  ctx.seen.set(key, result);
  return result;
}

/** An archive or an object, or null when the bytes are neither. */
function inspectContent(bytes, path, label, ctx, depth, isSlice = false) {
  const magic = bytes.read(0, 8).toString('latin1');
  if (magic === '!<arch>\n' || magic === '!<thin>\n') return inspectArchive(bytes, path, label, magic === '!<thin>\n', ctx, depth);
  const object = identifyObject(bytes.read, bytes.size);
  if (object === null || (isSlice && object.slices)) return null;
  if (object.bitcode) return bitcode(`${label} is LLVM bitcode`);
  if (object.slices) {
    return worst(object.slices.map(({ offset, size }) => inspectContent(part(bytes, offset, size), path, label, ctx, depth, true)
      ?? unknown(`${label} holds a file that is not an object file, an archive or bitcode`)));
  }
  return inspectAsked(object, label, ctx, depth);
}

/** The libraries an object asks for. GNU ld and gold do not read that part of one. */
function inspectAsked(object, label, ctx, depth) {
  if (ctx.gnu) return native();
  return inside(label, worst(object.asks().map((lib) => inspectLibrary({ ...lib, isStatic: null, sure: true }, ctx, depth + 1))));
}

/** Every file among `paths` that is there, or null when none is. */
function inspectAll(paths, ctx, isStatic, depth = 0, isScript = false) {
  const found = [...new Set(paths)].filter(isFile);
  return found.length === 0 ? null : worst(found.map((p) => inspectFile(p, ctx, isStatic, depth, isScript)));
}

/**
 * A library in none of the directories searched. lld fails on it, unless it finds
 * the library by a way not followed here. GNU ld also searches directories of its
 * own, such as /usr/local/lib, and neither it nor gold compiles bitcode without a
 * plugin. For them, and for a line read without the linker's own command, it is
 * listed instead.
 */
function unresolved({ name, form }, ctx) {
  const shown = `${['elf', 'mingw', 'darwin'].includes(form) ? '-l' : ''}${name.includes('/') ? basename(name) : name}`;
  if (ctx.searchIsKnown) {
    return unknown(`the ${form === 'framework' ? 'framework' : 'library'} ${shown} is in none of the directories the linker searches`);
  }
  ctx.uninspected.add(name);
  return native();
}

// The symbol and name tables of an archive, by their exact names. Windows has some
// of its own, such as `/<XFGHASHMAP>/`.
const ARCHIVE_TABLE = /^(?:\/|\/\/|\/SYM64\/|\/<[A-Z]+>\/|__\.SYMDEF(?:_64)?(?: SORTED)?)$/;

/**
 * Every member of an ar archive. A regular archive stores the members, so they are
 * read in place. A thin one stores only their names, relative to the archive, so
 * each named file is read.
 *
 * A table is skipped only where one can stand, in front of the members, and only
 * if it does not begin as bitcode. Further on, `/` is a member called `/`. A member
 * that is not known does not end the reading: bitcode can stand behind it.
 */
function inspectArchive(bytes, path, label, thin, ctx, depth) {
  // A static libc has about two thousand members, and one read is cheaper than
  // several for each of them.
  bytes.keep();
  const { size } = bytes;
  const readings = [];
  const damaged = (detail) => worst([...readings, unknown(`${label} ${detail}`)]);
  let off = 8;
  let longNames = null;
  let tables = true;
  while (off < size) {
    const hdr = bytes.read(off, 60);
    if (hdr.length < 60 || hdr[58] !== 0x60 || hdr[59] !== 0x0a) return damaged('has a member header that cannot be read');
    const raw = hdr.toString('latin1', 0, 16).trimEnd();
    const sizeText = hdr.toString('latin1', 48, 58).trim();
    if (!/^\d+$/.test(sizeText)) return damaged('has a member header that cannot be read');
    const stored = Number(sizeText);
    const data = off + 60;

    // BSD long names sit in front of the member's own bytes.
    const bsd = /^#1\/(\d+)$/.exec(raw);
    const skip = bsd ? Number(bsd[1]) : 0;
    const name = bsd ? bytes.read(data, Math.min(skip, 4096)).toString('latin1').replace(/\0+$/, '') : raw;
    const isTable = tables && ARCHIVE_TABLE.test(name);

    // The tables are stored in place in both kinds.
    if (thin && !isTable) {
      tables = false;
      const member = memberName(name, longNames);
      if (member === null) return damaged('has a member whose name cannot be read');
      readings.push(inside(label, inspectFile(pathAt(dirname(path), member), ctx, null, depth + 1)));
      off = data;
      continue;
    }

    if (data + stored > size) return damaged('is cut short');
    const member = part(bytes, data + skip, stored - skip);
    const shown = basename((bsd ? name : memberName(name, longNames)) ?? name) || name;
    const object = identifyObject(member.read, member.size);
    if (object?.bitcode) return bitcode(`${label} has the member ${shown}, which is LLVM bitcode`);
    if (isTable) {
      if (name === '//') longNames = bytes.read(data, stored).toString('latin1');
    } else {
      tables = false;
      readings.push(object === null || object.slices ? unknown(`${label} has the member ${shown}, which is not an object file`)
        : inspectAsked(object, label, ctx, depth));
    }
    off = data + stored + (stored % 2);
  }
  return worst(readings);
}

/** `name/`, or `/123` (GNU, `/123:456` for a nested thin archive) into the name table. */
function memberName(raw, longNames) {
  const ref = /^\/(\d+)(?::\d+)?$/.exec(raw);
  if (!ref) return utf8(raw.replace(/\/$/, '')) || null;
  if (longNames === null) return null;
  const at = Number(ref[1]);
  const end = longNames.indexOf('\n', at);
  if (at >= longNames.length || end < 0) return null;
  return utf8(longNames.slice(at, end).replace(/\/$/, '')) || null;
}

const PULLS_IN_FILES = /\b(?:INPUT|GROUP|STARTUP|INCLUDE|SEARCH_DIR)\b/;

/**
 * A linker script in tokens, by lld's lexical rules, because lld is the linker
 * that compiles bitcode by itself. Order matters: a quoted string can hold a
 * comment mark and a comment can hold a quote, so neither can be taken out
 * first. Null when a string or a comment is not closed.
 */
export function lexScript(text) {
  const toks = [];
  const lexeme = /\s+|\/\*[\s\S]*?\*\/|#[^\n]*|"[^"]*"|[A-Za-z0-9_.$/\\~=+[\]*?\-!^:]+|[\s\S]/g;
  for (const [t] of text.matchAll(lexeme)) {
    if (t === '"') return null;
    if (/^\s|^#/.test(t)) continue;
    if (t.startsWith('/*')) { if (t.length < 4 || !t.endsWith('*/')) return null; continue; }
    toks.push(t);
  }
  return toks;
}

/**
 * A linker script, or null when the text is none. The linkers read every other
 * text file on the line as one, or fail, and `libc.so` is one on a glibc system.
 * INPUT, GROUP, STARTUP and INCLUDE pull in more files, so those are read too;
 * SEARCH_DIR adds a directory to every later lookup. A script with none of them,
 * such as a list of symbol assignments, adds nothing to the link.
 *
 * `OPTION("--plugin=P")` in a `-T` script is an option of gold's own command line,
 * and it loads P (measured). bfd and lld fail on the word.
 */
function inspectScript(text, path, label, ctx, isStatic, depth, isScript) {
  if (text.includes('\0')) return null;
  if (!PULLS_IN_FILES.test(text) && !(isScript && text.includes('OPTION'))) return native();
  const toks = lexScript(text);
  if (toks === null) {
    if (isScript) ctx.unread.add(label);
    return unknown(`${label} is a linker script that cannot be read`);
  }
  const readings = [];
  const plain = (t) => t.replace(/^"|"$/g, '');
  const follow = (n, included = false) => {
    if (n.startsWith('-l')) return inspectLibrary({ name: n.slice(2), form: 'elf', isStatic, sure: true }, ctx, depth + 1);
    // The linkers differ in which directory they try first, so every file the
    // name could mean is read rather than the one this would have picked.
    const rooted = /^(?:=|\$SYSROOT)(.*)$/s.exec(n);
    const paths = rooted ? [inSysroot(rooted[1], ctx)]
      : isAbsolute(n) ? [n, inSysroot(n, ctx)]
        : [dirname(path), ctx.cwd, ...ctx.libDirs.map((d) => d.dir)].map((d) => pathAt(d, n));
    if (included && !paths.some(isFile) && !paths.every(isNoInput)) ctx.unread.add(basename(n));
    const found = inspectAll(paths, ctx, isStatic, depth + 1, included);
    if (found === null) ctx.lost.add(`${label} names ${basename(n)}, which was not found`);
    return found ?? unknown(`it names ${basename(n)}, which was not found`);
  };
  for (let i = 0; i < toks.length; i += 1) {
    if (toks[i] === 'INCLUDE' && toks[i + 1]) { i += 1; readings.push(follow(plain(toks[i]), isScript)); continue; }
    if (toks[i + 1] !== '(') continue;
    if (isScript && toks[i].endsWith('OPTION') && toks[i + 2]) { ctx.options.push(plain(toks[i + 2])); continue; }
    if (toks[i] === 'SEARCH_DIR' && toks[i + 2]) { ctx.libDirs.push(searchDir(plain(toks[i + 2]), true, ctx)); continue; }
    if (!['INPUT', 'GROUP', 'STARTUP'].includes(toks[i])) continue;
    let open = 0;
    for (i += 1; i < toks.length; i += 1) {
      if (toks[i] === '(') open += 1;
      else if (toks[i] === ')') { open -= 1; if (open === 0) break; }
      else if (toks[i] !== ',' && toks[i] !== 'AS_NEEDED') readings.push(follow(plain(toks[i])));
    }
    if (open !== 0) return unknown(`${label} is a linker script whose file list cannot be read`);
  }
  return inside(label, worst(readings));
}

/** What `path` names, or null. Most lookups miss, and an exception for each is slow. */
function statOrNull(path) {
  try {
    return statSync(path, { throwIfNoEntry: false }) ?? null;
  } catch (err) {
    // Not a name at all: a component that is no directory, or too long to be one.
    if (err?.code === 'ENOTDIR' || err?.code === 'ENAMETOOLONG') return null;
    throw err;
  }
}

export const isFile = (path) => {
  try { return statOrNull(path)?.isFile() ?? false; } catch { return false; }
};

/** A path with nothing behind it to read, so where an option may want a value it is one. */
function isNoInput(path) {
  try {
    const st = statOrNull(path);
    return st === null || st.isDirectory() || st.isCharacterDevice();
  } catch {
    return false; // there, and not to be looked at
  }
}

const inSysroot = (p, ctx) => (ctx.sysroot === null ? pathAt(ctx.cwd, p) : `${ctx.sysroot}/${p}`);
/** A leading `=` stands for the sysroot. */
const searchDir = (d, sure, ctx) => ({ dir: d.startsWith('=') ? inSysroot(d.slice(1), ctx) : pathAt(ctx.cwd, d), sure });

// The files a library name can mean, for the lookups that are not ELF's `-l`, each
// measured with lld 18. Which one is taken depends on the directory, on the options
// and on the linker, so all that are there are read.
const LIBRARY_FILES = {
  mingw: (n) => [`lib${n}.dll.a`, `${n}.dll.a`, `lib${n}.a`, `${n}.lib`, `lib${n}.dll`, `${n}.dll`],
  // -defaultlib:NAME, for lld-link and inside a COFF object
  defaultlib: (n) => [n, `${n}.lib`, `${n}.obj`, `lib${n.replace(/\.[^.]*$/, '')}.a`],
  darwin: (n) => [`lib${n}.tbd`, `lib${n}.dylib`, `lib${n}.so`, `lib${n}.a`, n],
  // -framework NAME, and NAME,SUFFIX, which looks for the name with the suffix first
  framework: (n) => {
    const [base, suffix = ''] = n.split(',');
    return [base, base + suffix].flatMap((f) => [`${base}.framework/${f}`, `${base}.framework/${f}.tbd`]);
  },
  // `#pragma comment(lib, "NAME")` in an ELF object
  dependent: (n) => [`lib${n}.so`, `lib${n}.a`, n],
};

/**
 * One library. `-lNAME` for an ELF linker is looked up the way the linker does: the
 * first directory holding a match, the shared object before the archive unless
 * static linking is on. With `isStatic` null the state is not known, and both are
 * read. A directory that may be the value of another option does not end the search.
 */
function inspectLibrary(lib, ctx, depth = 0) {
  const { name, form, isStatic, sure } = lib;
  const exact = name.startsWith(':') ? [name.slice(1)] : null;
  if (form !== 'elf') {
    const files = exact ?? LIBRARY_FILES[form](name);
    const paths = (form === 'framework' ? ctx.frameworkDirs : ctx.libDirs).flatMap(({ dir }) => files.map((f) => pathAt(dir, f)));
    if (form === 'defaultlib') paths.push(...files.map((f) => pathAt(ctx.cwd, f)));
    if (form === 'dependent') paths.push(pathAt(ctx.cwd, name));
    return inspectAll(paths, ctx, isStatic, depth) ?? (sure ? unresolved(lib, ctx) : native());
  }
  const files = exact ?? (isStatic === true ? [`lib${name}.a`] : [`lib${name}.so`, `lib${name}.a`]);
  const found = [];
  for (const d of ctx.libDirs) {
    const here = files.map((f) => pathAt(d.dir, f)).filter(isFile);
    found.push(...(isStatic === null ? here : here.slice(0, 1)));
    if (here.length > 0 && d.sure) break;
  }
  if (found.length > 0) return worst(found.map((p) => inspectFile(p, ctx, isStatic, depth)));
  // `-mllvm -loop-something` is no library.
  return sure ? unresolved(lib, ctx) : native();
}

/** Relative inside the working directory, the basename outside it. */
function recordName(p, cwd) {
  const rel = relative(cwd, p);
  return rel && !/^\.\.(?:[\\/]|$)/.test(rel) && !isAbsolute(rel) ? rel.split('\\').join('/') : basename(p);
}

const atName = (token, cwd) => `@${recordName(pathAt(cwd, token.slice(1)), cwd)}`;

// ---------------------------------------------------------------------------
// The commands of a line
// ---------------------------------------------------------------------------

const TOOL = /^(?:.*-)?(?:as|ar|libtool|objcopy|dsymutil|lipo|ptxas|fatbinary|offload-(?:bundler|packager))$/;
const GNU_LINKER = /^(?:.*-)?ld\.(?:bfd|gold)$/;
const BARE_LD = /^(?:.*-)?ld$/;
const LINKER = /^(?:.*-)?(?:ld|ld\.\w+|ld64\.lld|lld|lld-link|mold)$|^link$/i;
// How GNU ld and gold print their version. lld says that it is compatible with GNU
// linkers, and has neither.
const GNU_VERSION = ['GNU ld %s', 'GNU ld version %s', 'GNU gold (%s)'];

/**
 * What a program in a printed command does here:
 *
 *   'tool'    links nothing and optimises nothing: it assembles, copies or packs
 *   'gnu'     GNU ld or gold. Neither compiles bitcode without a plugin
 *   'linker'  another linker, which may
 *   null      not known. gcc adds linker options of its own, and an offload wrapper
 *             starts a linker of its own, and neither is in the printed command
 *
 * A linker is usually behind a link, and what that leads to says more. Where it is
 * a file called `ld`, as in a toolchain built from source, only its content tells.
 */
export function programKind(path) {
  const bare = (p) => basename(p).replace(/\.exe$/i, '').replace(/-\d+(?:\.\d+)*$/, '');
  let real = path;
  try { real = realpathSync(path); } catch { /* the printed name alone */ }
  const names = [bare(real), bare(path)];
  if (names.some((n) => TOOL.test(n))) return 'tool';
  if (GNU_LINKER.test(names[0])) return 'gnu';
  if (BARE_LD.test(names[0])) {
    try {
      const content = readFileSync(real);
      if (GNU_VERSION.some((said) => content.includes(said))) return 'gnu';
    } catch { /* the name alone */ }
  }
  return names.some((n) => LINKER.test(n)) ? 'linker' : null;
}

/** Whose spelling a linker command is in. It decides what the options are and how a library is found. */
function flavourOf(command) {
  if (/^(?:lld-)?link(?:-\d+)?(?:\.exe)?$/i.test(basename(command[0]))) return 'msvc';
  // ld.lld hands a line with a PE emulation over to lld-link.
  if (command.some((t) => /^(?:i386|thumb2|arm64\w*)pep?$/.test(t))) return 'mingw';
  if (command.some((t) => /^-(?:platform_version|\w+_version_min)$/.test(t))) return 'darwin';
  return 'elf';
}
export const linksForWindows = (command) => ['msvc', 'mingw'].includes(flavourOf(command));

// What ld.lld for a MinGW target hands to lld-link as it is, an @file too.
export const TO_LLD_LINK = /^--?Xlink=/;

// `-N` and `-n` also turn shared libraries off, from where they stand.
const STATIC_ON = new Set(['static', 'Bstatic', 'dn', 'non_shared', 'static-pie', 'N', 'n', 'omagic', 'nmagic']);
const STATIC_OFF = new Set(['Bdynamic', 'dy', 'call_shared']);

// Written, not read. One left by an earlier build may hold anything.
const WRITES = new Set(['output', 'Map', 'map', 'dependency-file', 'dependency_info', 'object_path_lto']);

// Options that take no value from the next token. After any other option, the
// next token may be that option's value and not what it looks like. There is no
// list of the options that do take one, because lld and GNU ld disagree: to lld,
// `-oformat a.o` is `-o format` and the input a.o (measured). An option missing
// here costs nothing but a second reading.
const TAKES_NOTHING = new RegExp(`^(?:-[()]|-[lLO].+|-.*=.*|--?(?:${[
  '(?:no-)?(?:as-needed|whole-archive|pie|allow-shlib-undefined|export-dynamic|gc-sections)', 'no-undefined',
  'no-dynamic-linker', '(?:start|end)-(?:group|lib)', '(?:push|pop)-state', 'B?static', 'Bdynamic', 'd[ny]', 'non_shared', 'call_shared',
  '[Nn]', '[on]magic', 'shared', 'r', 'relocatable', 'nostdlib', 'eh-frame-hdr', 'build-id', 's', 'S', 'X', 'EL', 'EB',
].join('|')}))$`, 's');

/** Files, libraries and search directories in a linker token stream. */
function collectInputs(tokens, flavour) {
  const files = [];
  const libs = [];
  const libDirs = [];
  const frameworkDirs = [];
  const roots = [];
  const states = [];
  let sysroot = null;
  let refused = null;
  let isStatic = false; // null: not known, because the option may be a value
  let binary = false;
  const refuse = (reason) => { refused ??= { kind: 'unknown', reason }; };
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    // Whether this token is certain to be read as what it looks like.
    const before = i === 0 ? '' : tokens[i - 1];
    const sure = !before.startsWith('-') || TAKES_NOTHING.test(before);
    // TAKES_NOTHING has none of Darwin's own options, and none of those takes a `-l`.
    const asLibrary = sure || flavour === 'darwin';
    const next = tokens[i + 1];
    // A value is stepped over only when this option is certain to take it.
    const value = () => { if (sure) i += 1; return next; };

    if (flavour === 'msvc' || TO_LLD_LINK.test(t)) {
      // `-name:value` in any case, and with `/` for the dash as well.
      const own = t.replace(TO_LLD_LINK, '');
      const [, option, given = ''] = /^[-/]\??(\w+)(?::(.*))?$/s.exec(own) ?? [];
      const known = option?.toLowerCase();
      if (known === 'libpath') libDirs.push({ dir: given, sure: true });
      else if (known === 'defaultlib') libs.push({ name: given, form: 'defaultlib', isStatic: null, sure: true });
      else if (known === 'wholearchive' && given !== '') files.push({ name: given, isStatic: null, sure: true });
      else if (known === 'vfsoverlay') refuse(`${own.split(':')[0]} replaces the files the linker reads`);
      else if (!own.startsWith('-')) files.push({ name: own, isStatic: null, sure: !own.startsWith('/') });
      continue;
    }
    if (flavour === 'darwin') {
      if (/^-(?:\w+_)?framework$/.test(t)) { const name = value(); if (name !== undefined) libs.push({ name, form: 'framework', isStatic: null, sure: true }); continue; }
      if (t === '-syslibroot') { const dir = value(); if (dir !== undefined) roots.push(dir); continue; }
      if (t === '-F') { const dir = value(); if (dir !== undefined) frameworkDirs.push({ dir, sure }); continue; }
      if (/^-F./.test(t)) { frameworkDirs.push({ dir: t.slice(2), sure }); continue; }
      if (t === '-filelist') { refuse('-filelist names inputs in a file this does not read'); continue; }
      // The value is a file, and looked at as one.
      if (/^-l(?:to_library|oad_hidden|azy_library)$/.test(t)) continue;
      if (t === '-mllvm') { value(); continue; }
      const lib = /^-(?:needed|weak|hidden|reexport|upward|lazy|merge|delay)-l(.+)$/s.exec(t);
      if (lib) { libs.push({ name: lib[1], form: flavour, isStatic: null, sure: true }); continue; }
    }

    // `-b binary` makes the inputs after it data, whatever they hold. On Darwin,
    // options take up to three values, so any plain token can be one.
    if (!t.startsWith('-') || t === '-') { if (!binary) files.push({ name: t, isStatic, sure: sure && flavour !== 'darwin' }); continue; }
    // gold takes a long option with any number of dashes (measured).
    const name = t.replace(/^-+/, '');

    if (STATIC_ON.has(name)) { isStatic = sure ? true : null; continue; }
    if (STATIC_OFF.has(name)) { isStatic = sure ? false : null; continue; }
    if (name === 'push-state') { states.push(sure ? isStatic : null); continue; }
    if (name === 'pop-state') { const was = states.pop(); isStatic = sure && was !== undefined ? was : null; continue; }
    if (t === '-b' || name === 'format') { binary = value() === 'binary' && sure; continue; }
    if (name.startsWith('format=')) { binary = name === 'format=binary' && sure; continue; }
    // `-output` is `-o utput`, and what follows it is an input (measured).
    if (t === '-o' || (WRITES.has(name) && t !== '-output')) { value(); continue; }

    // LLD reads the bitcode inside a fat object instead of its machine code.
    if (name === 'fat-lto-objects') { refused = { kind: 'lto', reason: 'the linker was told to use the bitcode in fat objects' }; continue; }
    // A GNU linker plugin can claim an input and compile it, whatever it holds:
    // that is how gcc's own LTO objects, which are ELF, reach a pass pipeline.
    if (/^plugin(?:=|$)/.test(name)) { refuse('the linker loads a plugin, which may compile the inputs it claims'); continue; }
    // An MRI script names inputs in a language of its own.
    if (t === '-c' || /^mri-script(?:=|$)/.test(name)) { refuse('an MRI script names inputs this does not read'); continue; }
    if (/^(?:remap-inputs(?:-file)?|chroot)(?:=|$)/.test(name)) { refuse(`${t.split('=')[0]} replaces the files the linker reads`); continue; }

    if (t === '-L' || name === 'library-path') { const dir = value(); if (dir !== undefined) libDirs.push({ dir, sure }); continue; }
    if (name.startsWith('library-path=')) { libDirs.push({ dir: name.slice('library-path='.length), sure }); continue; }
    if (t === '-l' || name === 'library') { const lib = value(); if (lib !== undefined) libs.push({ name: lib, form: flavour, isStatic, sure: asLibrary }); continue; }
    if (name.startsWith('library=')) { libs.push({ name: name.slice('library='.length), form: flavour, isStatic, sure }); continue; }
    if (/^sysroot(?:=|$)/.test(name)) {
      const dir = name === 'sysroot' ? value() : name.slice('sysroot='.length);
      if (dir !== undefined) sysroot = dir;
      if (!sure) refuse('it is not certain which sysroot the linker searches');
      continue;
    }
    if (t === '-T' || name === 'script' || name === 'default-script' || t === '-dT') {
      const script = value();
      if (script !== undefined) files.push({ name: script, isStatic, sure, isScript: true });
      continue;
    }
    if (/^(?:default-)?script=/.test(name)) { files.push({ name: name.slice(name.indexOf('=') + 1), isStatic, sure, isScript: true }); continue; }
    if (/^-L./.test(t)) { libDirs.push({ dir: t.slice(2), sure }); continue; }
    if (/^-l./.test(t)) { libs.push({ name: t.slice(2), form: flavour, isStatic, sure: asLibrary }); continue; }
    if (/^-T(?!(?:text|data|bss|(?:text|rodata|ldata)-segment)(?:=|$))./.test(t)) files.push({ name: t.slice(2), isStatic, sure, isScript: true });
  }
  return { files, libs, libDirs, frameworkDirs, roots, sysroot, refused };
}

const DARWIN_LIBRARIES = ['/usr/lib', '/usr/local/lib'];
const DARWIN_FRAMEWORKS = ['/System/Library/Frameworks', '/Library/Frameworks'];

/** Every input of one linker command, read. */
function readLink({ tokens, flavour, kind, cwd, env, isPrinted, compiled, produced }) {
  const ctx = {
    cwd,
    sysroot: null,
    libDirs: [],
    frameworkDirs: [],
    gnu: kind === 'gnu',
    searchIsKnown: isPrinted && kind !== 'gnu',
    seen: new Map(),
    uninspected: new Set(),
    options: [],
    unread: new Set(),
    lost: new Set(), // why a file was not followed, for filesOfLink()
  };
  const readings = [];
  let refused = null;
  let inputs = 0;
  let pending = 0;

  const take = (given) => {
    const inner = expandResponseFiles(given, { cwd });
    // An `@name` that is no file stays a plain token, as it does for the linkers.
    const unread = inner.notes.find((n) => n.detail !== 'ENOENT');
    if (unread) refused ??= { kind: 'unknown', reason: `the linker response file ${atName(unread.file, cwd)} could not be read` };
    // lld drops an empty token of a response file; see tokenizeResponseFile.
    const c = collectInputs(inner.argv.filter((t) => t !== ''), flavour);
    refused ??= c.refused;
    if (c.sysroot) ctx.sysroot ??= pathAt(cwd, c.sysroot);
    if (flavour === 'darwin') {
      // Under a -syslibroot, an absolute directory may be meant inside it.
      const placed = (dirs, own) => [...dirs, ...own.map((dir) => ({ dir, sure: true }))]
        .flatMap(({ dir, sure }) => [...(isAbsolute(dir) ? c.roots.map((r) => `${pathAt(cwd, r)}/${dir}`) : []), pathAt(cwd, dir)].map((d) => ({ dir: d, sure })));
      ctx.libDirs.push(...placed(c.libDirs, DARWIN_LIBRARIES));
      ctx.frameworkDirs.push(...placed(c.frameworkDirs, DARWIN_FRAMEWORKS));
    } else ctx.libDirs.push(...c.libDirs.map((d) => searchDir(d.dir, d.sure, ctx)));

    // In order, and before the libraries: a SEARCH_DIR in a script applies to them.
    for (const f of c.files) {
      if (compiled.has(f.name)) { inputs += 1; pending += 1; continue; }
      const searched = f.isScript || flavour === 'msvc' ? ctx.libDirs.map((d) => d.dir) : [];
      const names = flavour === 'msvc' ? [f.name, `${f.name}.obj`] : [f.name];
      const paths = [cwd, ...searched].flatMap((d) => names.map((n) => pathAt(d, n)));
      if (!f.sure && paths.every(isNoInput)) continue;
      inputs += 1;
      readings.push(inspectAll(paths, ctx, f.isStatic, 0, f.isScript) ?? inspectFile(paths[0], ctx, f.isStatic, 0, f.isScript));
    }
    for (const l of c.libs) readings.push(inspectLibrary(l, ctx));
  };

  // link.exe and lld-link search the directories in LIB as well.
  if (flavour === 'msvc') ctx.libDirs.push(...String(env.LIB ?? '').split(';').filter(Boolean).map((dir) => ({ dir: pathAt(cwd, dir), sure: true })));
  take(tokens);
  readings.push(...produced.map((p) => inspectFile(p, ctx, null)));
  // A script can hold options, and one of those can name another script.
  for (let i = 0; i < ctx.options.length; i += 1) take([ctx.options[i]]);
  return { reading: worst(readings), refused, inputs, pending, uninspected: ctx.uninspected, options: ctx.options, unread: ctx.unread, seen: ctx.seen, lost: ctx.lost };
}

/**
 * Every file one linker command reads, as the reading above followed them, for a
 * caller that wants the files and not what they hold: the inputs, the libraries found
 * for `-l`, the scripts, and what those and the archives name in turn.
 *
 * @param {{command: string[], cwd: string}} o  the linker's command, program first
 * @returns {{files: {name: string, isScript: boolean}[], open: string[]}} `isScript`:
 *   named by `-T` or an option like it. `open`: why more may have been read, for every
 *   reason that the files themselves do not show.
 */
export function filesOfLink({ command, cwd }) {
  const { seen, refused, uninspected, lost } = readLink({
    tokens: command.slice(1), flavour: flavourOf(command), kind: programKind(command[0]), cwd, env: {}, isPrinted: false, compiled: new Set(), produced: [],
  });
  const files = new Map();
  for (const key of seen.keys()) {
    const [, isScript, ...name] = key.split('\0');
    files.set(name.join('\0'), files.get(name.join('\0')) === true || isScript === 'true');
  }
  return {
    files: [...files].map(([name, isScript]) => ({ name, isScript })),
    open: [
      ...(refused === null ? [] : [refused.reason]),
      ...[...uninspected].map((n) => `the library -l${n} is in none of the directories of the command`),
      ...lost,
    ],
  };
}

/** The last of `-flto*` and `-fno-lto` decides, as it does in clang. */
function asksForLto(args) {
  const said = args.filter((t) => t === '-fno-lto' || t.startsWith('-flto'));
  return said.length > 0 && said[said.length - 1] !== '-fno-lto';
}

/**
 * Whether a driver command line is a link of native code only.
 *
 * `native-objects` means every input the line names is machine code, an archive
 * holding nothing but that, or a linker script naming nothing but those; so no pass
 * pipeline runs and there is none to have missed. `lto` means bitcode reaches the
 * linker, or LTO was asked for. `unknown` is everything else, including a line that
 * compiles, a line with no input, and a file that could not be read.
 *
 * @param {object}   o
 * @param {string[]} o.argv  driver arguments WITHOUT the compiler
 * @param {string}   o.cwd
 * @param {object}   [o.env]
 * @param {string[][]} [o.linkCommands] the commands the driver would run that are no
 *   compile step, each with the program in front, when the caller has read them. They
 *   replace the inputs found in `argv`: they also hold what a config file or the
 *   environment added, the startup files, and the system directories.
 * @param {Set<string>} [o.compiled] files in those commands that the steps in front of
 *   the link will write, and that hold machine code
 * @param {string[]} [o.produced] files to read in the place of those
 * @returns {{kind: 'native-objects'|'lto'|'unknown', reason: string, uninspected: string[],
 *   links: boolean, pending: number, options: string[], unread: string[], strangers: string[]}}
 *   `uninspected`: the `-l` libraries that were in none of the directories the line
 *   names. They do not change the kind, because every ordinary link has some, and a
 *   reader has to be able to see that they were not opened.
 *   `links`: whether a linker runs at all.
 *   `pending`: how many files of `compiled` one of the linkers takes that also adds
 *   the libraries an object asks for, so that their content still matters.
 *   `options`: linker options that a linker script holds.
 *   `unread`: linker scripts that are there and could not be read for any.
 *   `strangers`: the programs that may link and are not known here.
 */
export function classifyLink({ argv, cwd, env = {}, linkCommands = null, compiled = new Set(), produced = [] }) {
  const said = { uninspected: [], links: false, pending: 0, options: [], unread: [], strangers: [] };
  const answer = (kind, reason) => ({ kind, reason, ...said });

  const at = expandResponseFiles(argv, { cwd });
  if (at.notes.length > 0) return answer('unknown', `the response file ${atName(at.notes[0].file, cwd)} could not be read`);
  const args = at.argv;
  const line = normalise(args);

  let commands;
  if (linkCommands === null) {
    if (line.action !== 'link') return answer('unknown', `the invocation stops at ${line.action} and links nothing`);
    if (args.some((t) => /^(?:-MM?|--precompile|--analyze|-emit-ast)$/.test(t))) return answer('unknown', 'the invocation does not link');
    commands = [{ kind: 'linker', flavour: 'elf', tokens: linkerBoundTokens(args).map((x) => x.text) }];
  } else {
    commands = linkCommands.map((c) => ({ name: basename(c[0]), kind: programKind(c[0]), flavour: flavourOf(c), tokens: c.slice(1) }))
      .filter((c) => c.kind !== 'tool');
    if (commands.length === 0) return answer('unknown', 'no command on the line links anything');
  }

  const links = commands.map((c) => ({
    ...c,
    ...readLink({
      ...c,
      // A program that is no linker is given the driver's spellings.
      tokens: c.kind === null ? linkerBoundTokens(c.tokens).map((x) => x.text) : c.tokens,
      cwd, env, compiled, produced, isPrinted: linkCommands !== null,
    }),
  }));
  const uninspected = [...new Set(links.flatMap((l) => [...l.uninspected]))].sort();
  Object.assign(said, {
    links: true,
    pending: links.filter((l) => l.kind !== 'gnu').reduce((n, l) => n + l.pending, 0),
    options: links.flatMap((l) => l.options),
    unread: [...new Set(links.flatMap((l) => [...l.unread]))].sort(),
    strangers: links.filter((l) => l.kind === null).map((l) => l.name),
  });

  if (asksForLto(args)) return answer('lto', 'the invocation asks for link-time optimisation');
  const refused = links.find((l) => l.refused)?.refused;
  if (refused) return answer(refused.kind, refused.reason);
  if (said.strangers.length > 0) return answer('unknown', `${said.strangers[0]} is not a linker this can speak for`);

  // Bitcode before the source test: a line that compiles one source and links one
  // bitcode object still optimises at link time, and that is worth knowing.
  const reading = worst(links.map((l) => l.reading));
  if (reading.kind === BITCODE) return answer('lto', reading.detail);
  if (linkCommands === null && line.sources.length > 0) return answer('unknown', 'the invocation also compiles a source file');
  if (links.some((l) => l.inputs === 0)) return answer('unknown', 'the invocation names no input file');
  if (reading.kind === UNKNOWN) return answer('unknown', reading.detail);

  said.uninspected = uninspected;
  return answer(
    'native-objects',
    'every input the linker reads is native code, so no pass pipeline runs'
      + (uninspected.length > 0 ? ` (not opened, because no directory on the line holds them: ${uninspected.map((n) => `-l${n}`).join(', ')})` : ''),
  );
}
