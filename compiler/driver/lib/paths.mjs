// Paths in records. interfaces.md §5: "Absolute paths must not appear anywhere
// in a record. Write paths relative to the fixture root. A component that
// cannot avoid one reports the problem instead of emitting it."
//
// The second sentence is the load-bearing one, and it is why the guard here
// runs over the finished record rather than over the places the driver
// remembered to call a helper. A record is only as portable as its worst
// string, and the strings that leak are the ones nobody routed through the
// helper: a peer component's finding detail, a clang diagnostic quoted into a
// field, an `-I/opt/...` that arrived joined.

import { createHash } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';

/**
 * The path the system opens for `p` in the directory `dir`, for a file whose
 * content decides something. Not `resolve`, which cuts `x/..` out of the text:
 * where `x` is a symlink or is not there, that names another file.
 */
export function pathAt(dir, p) {
  return isAbsolute(p) ? p : `${dir}/${p}`;
}

/** Make `p` relative to `root`, in POSIX form. Returns null if p is not a path-ish string. */
export function toRecordPath(p, root) {
  if (typeof p !== 'string' || p.length === 0) return p;
  const abs = isAbsolute(p) ? p : resolve(root, p);
  const rel = relative(root, abs);
  // The root itself is `.`, not the empty string. An empty string in a record
  // reads as "no value", and the root is a value.
  return rel === '' ? '.' : rel.split(sep).join('/');
}

// ---------------------------------------------------------------------------
// Where an absolute path begins inside a string
// ---------------------------------------------------------------------------
//
// One description for the two users of it: `relativiseToken` replaces what it
// finds, and the gate over the finished record refuses what it finds. So a token
// that was rewritten is never the reason a record is refused.
//
// By what stands in front of it and not by a list of top-level directories: a
// build in /workspace or /builds names its own just as one in /home does.

// What separates one thing from the next in a flag, a list or a sentence.
const SEPARATOR = String.raw`[\s:=,;"'\x60@!|&<>({\[]`;
const NAME = String.raw`[^\s:=,;"'\x60@!|&<>(){}\[\]\\/]`;
const DRIVE = String.raw`[A-Za-z]:[\\/]`;
// Behind a separator, `/` alone is a string and `://` belongs to a URL.
const BEHIND = String.raw`(?:~\/|(?:\/|(?<!:)\/{2,})(?=${NAME}))`;

const BEGINS = [
  String.raw`^(?:~?\/|\\\\|${DRIVE})`,
  String.raw`(?<=${SEPARATOR})${BEHIND}`,
  String.raw`(?<![A-Za-z0-9_])${DRIVE}`,
  String.raw`(?<=\bfile:\/\/)\/`,
  // The evidence module refuses these behind any character that is not part of a
  // plain name, as in `${DESTDIR}/home/x`.
  String.raw`(?<![A-Za-z0-9_.-])\/(?=(?:root|home|Users|mnt|media|srv|tmp|var\/folders|private\/var)(?:\/|$))`,
];

// The flags that take a path without `=` or a space. What stands behind the name
// of one is its value, so `-I/abs` holds an absolute path and `-Iinc/sub` does
// not. Behind any other flag, the first `/` begins one.
const JOINED = String.raw`-{1,2}(?:[BFILTo]|M[FJQT]|include|imacros|iquote|idirafter|iprefix|isysroot|iwithprefix(?:before)?|iwithsysroot|iframework(?:withsysroot)?|ivfsoverlay|(?:cxx-|stdlib\+\+-)?isystem(?:-after)?)`;
const BEGINS_IN_TOKEN = [
  ...BEGINS,
  String.raw`(?<=(?:^|${SEPARATOR})${JOINED})(?:~?\/|${DRIVE})`,
  String.raw`(?<=^(?!${JOINED})-{1,2}[A-Za-z0-9_+?-]+)\/`,
];

// It ends at a quote that closes, and where the next one begins: names hold spaces,
// commas and colons, and half of a directory name must not stay behind.
const ENDS = String.raw`"|'(?=$|${SEPARATOR})|${SEPARATOR}+(?:${JOINED})?(?:${BEHIND}|${DRIVE})`;

const PATH_IN_RECORD = new RegExp(BEGINS.join('|'));
const STARTS_APART = new RegExp(`^${SEPARATOR}`);
const PATHS_IN_TOKEN = new RegExp(`(?:${BEGINS_IN_TOKEN.join('|')})(?:(?!${ENDS})[^])*`, 'g');

/**
 * Rewrite a command-line token so that every absolute path inside it becomes
 * relative to `root`: a bare path, one that a flag carries (`-I/abs`,
 * `--sysroot=/abs`), each of a list (`-Wl,-rpath,/a:/b`), and one in quotes
 * (`-DLOCALEDIR="/usr/share/locale"`, which every configure script writes).
 *
 * A path that resolves outside `root` cannot be written relatively without
 * leaking the shape of the machine above the root, so it is replaced by a
 * stable content-addressed placeholder: deterministic across runs on the same
 * machine, meaningless off it, and — the point — not an absolute path.
 */
export function relativiseToken(token, root) {
  if (typeof token !== 'string') return token;

  // The parts of `-Wl,a,b` are arguments of their own.
  const list = /^-W[alp],/.exec(token);
  if (list) return list[0] + token.slice(4).split(',').map((part) => relativiseToken(part, root)).join(',');

  return token.replace(PATHS_IN_TOKEN, (p, at) => {
    // `-ffile-prefix-map=/root=.`: the root itself ends where its name does.
    const behind = p.startsWith(root) ? p.slice(root.length) : '';
    if (STARTS_APART.test(behind)) return `.${relativiseToken(behind, root)}`;
    // A path of another system, such as C:\x on Linux, is relative to nothing here.
    const abs = isAbsolute(p) ? resolve(p) : p;
    const rel = isAbsolute(p) ? relative(root, abs).split(sep).join('/') : p;
    if (rel === '') return '.';
    // Behind `file://`, a bare name would be the name of a host.
    if (rel !== '..' && !rel.startsWith('../') && !PATH_IN_RECORD.test(rel)) return token[at - 1] === '/' ? `./${rel}` : rel;
    return `<outside:${createHash('sha256').update(abs).digest('hex').slice(0, 12)}>`;
  });
}

export function looksAbsolute(s) {
  if (typeof s !== 'string' || s.length === 0) return false;
  if (s.startsWith('/')) return true;
  if (/^[A-Za-z]:[\\/]/.test(s)) return true;
  if (s.startsWith('\\\\')) return true;
  return false;
}

/**
 * Walk a finished record and return JSON-pointer locations of every string that
 * still holds an absolute path. A false hit costs a loud exit 3; a missed one
 * costs a record that is wrong on another machine and nobody notices until it is
 * quoted in a paper.
 */
export function findAbsolutePaths(value, pointer = '', out = []) {
  if (typeof value === 'string') {
    if (PATH_IN_RECORD.test(value)) out.push({ pointer: pointer || '(root)', value });
    return out;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => findAbsolutePaths(v, `${pointer}/${i}`, out));
    return out;
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      findAbsolutePaths(v, `${pointer}/${k.replace(/~/g, '~0').replace(/\//g, '~1')}`, out);
    }
  }
  return out;
}

/**
 * Every number in a record must be an integer (interfaces.md §5 rule 4). The
 * canonicaliser is specified to fail rather than round, so the driver finds its
 * own violations first and says which field, instead of handing the
 * canonicaliser a record and relaying whatever it says.
 */
export function findNonIntegerNumbers(value, pointer = '', out = []) {
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) out.push({ pointer: pointer || '(root)', value });
    return out;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => findNonIntegerNumbers(v, `${pointer}/${i}`, out));
    return out;
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      findNonIntegerNumbers(v, `${pointer}/${k.replace(/~/g, '~0').replace(/\//g, '~1')}`, out);
    }
  }
  return out;
}
