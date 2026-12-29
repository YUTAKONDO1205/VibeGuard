// The files a link read, asked of the linker, so that a linker script is found
// however it was brought in.
//
// WHY NOT FROM THE COMMAND LINE ALONE
//
// `-T x`, `-Xlinker --script=x`, `x` as an input, `-lfoo` where libfoo.so is a text,
// an INPUT or INCLUDE in another script, a config file, CCC_OVERRIDE_OPTIONS, a gcc
// specs file: each reaches the linker with a script (measured), and most of them are
// not on the line at all. The input trace does not help: LLD's and gold's leave a
// script out, and GNU ld's has only the ones given as an input.
//
// `--dependency-file=F` does. LLD 18.1.3, GNU ld 2.42 and gold list in F every file
// they read, by every one of those routes. The linked bytes are the same with and
// without it (measured with all three). The list also holds version scripts, dynamic
// lists and files of names, so each file is read to see what it is (input-kind.mjs).
//
// WHERE THE LIST IS NOT ENOUGH
//
// It does not say as what a file was read, and LLD does not write every name as it
// opened it. For those two questions, the command that the driver prints for `-###`
// is followed as well. That costs another run of the driver, so it is done only for a
// link where one of them comes up.

import { spawnSync } from 'node:child_process';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, relative } from 'node:path';

import { expandResponseFiles } from '../../driver/lib/cmdline.mjs';
import { filesOfLink, programKind } from '../../driver/lib/link-inputs.mjs';
import { pathAt } from '../../driver/lib/paths.mjs';
import { linkerView } from './cmdline.mjs';
import { REWRITTEN, contentKind } from './input-kind.mjs';
import { normalisePath } from './refs.mjs';

/**
 * The names in a dependency file, or null when it cannot be read for certain.
 *
 * The three linkers write one name on each line, and behind the list each name again
 * as a target of its own. LLD escapes a space and a `#` with a backslash and doubles
 * a `$`; GNU ld and gold write the name as it is, so splitting at spaces would be
 * wrong. A name can hold a newline, and the two halves then disagree.
 */
export function parseDependencyList(text) {
  const lines = String(text).split('\n');
  if (lines.pop() !== '' || !/:(?: \\)?$/.test(lines[0] ?? '')) return null;
  let more = lines.shift().endsWith(' \\');
  const names = [];
  while (more) {
    const entry = /^(?: {2}| (?! ))([^]+?)( \\)?$/.exec(lines.shift() ?? '');
    if (entry === null) return null;
    names.push(entry[1]);
    more = entry[2] !== undefined;
  }
  const targets = names.flatMap((n) => ['', `${n}:`]);
  if (lines.length > 0 && (lines.length !== targets.length || lines.some((l, i) => l !== targets[i]))) return null;
  return [...new Set(names)];
}

/** The files a listed name can mean: with LLD's escapes taken out, and as it stands. */
const meanings = (name) => [...new Set([name.replace(/\\([# ])/g, '$1').replace(/\$\$/g, '$'), name])];

/**
 * Whether a file changed after the linker wrote its list, and so after it was read.
 * Two clocks are not compared: the list and the file have to be on one filesystem.
 */
function changedSince(path, list) {
  try {
    // A symbolic link that was set to another file has changed itself.
    return list !== null && [statSync(path), lstatSync(path)].some((st) => st.dev === list.dev && st.ctimeMs > list.mtimeMs);
  } catch {
    return false; // contentKind() says what is wrong with it
  }
}

/** @param {Map<string, string[]>} others  from renamedFiles() */
function filesOfList(names, root, list, others) {
  return names.flatMap((name) => {
    // Bytes that are no UTF-8 have become this character, and it could name another file.
    if (name.includes('\uFFFD')) return [{ raw: name, kind: 'garbled' }];
    const named = meanings(name);
    const read = [...named, ...named.flatMap((raw) => others.get(normalisePath(pathAt(root, raw))) ?? [])].map((raw) => {
      const path = pathAt(root, raw);
      const is = contentKind(path);
      return { raw, ...(is.kind !== 'script' && changedSince(path, list) ? { kind: 'changed' } : is) };
    });
    const there = read.filter((f) => f.kind !== 'missing');
    return there.length > 0 ? there : read.slice(0, 1);
  });
}

// What can bring in a name that is not on the line: a response file, and the options
// and the variables through which a driver takes more of them.
const ADDS_OPTIONS = /^(?:@|--?(?:config|specs)(?:=|$))/;
const addsOptions = (argv) => argv.some((t) => ADDS_OPTIONS.test(t)) || process.env.CCC_OVERRIDE_OPTIONS !== undefined;

/** Whether LLD may have opened a file under another name than the one it lists. */
const mayBeRewritten = (argv, files) => addsOptions(argv) || files.some((f) => f.rewritten)
  // `$ORIGIN/../lib` in a run path is for the loader, and an ordinary thing to have.
  || [...argv.map((t) => t.replace(/-rpath(?:-link)?[,=][^,]*/g, '')), process.env.LIBRARY_PATH ?? ''].some((t) => REWRITTEN.test(t));

// The native one: the other cuts `x/..` out of the text itself.
const realOrNull = (path) => { try { return realpathSync.native(path); } catch { return null; } };

/**
 * The files of the printed command that LLD lists under the name of another one, by
 * the path that the list has: `a\b` is written as `a/b`, and `x/../b` as `b`, which
 * is another file where x is a symbolic link (measured).
 */
function renamedFiles(files, root) {
  const others = new Map();
  const top = realOrNull(root);
  for (const { name } of files) {
    const listed = normalisePath(name);
    const real = realOrNull(name);
    if (real === null || real === realOrNull(listed)) continue;
    const inRoot = relative(top, real);
    others.set(listed, [...(others.get(listed) ?? []), inRoot.startsWith('..') ? real : inRoot]);
  }
  return others;
}

/**
 * Tells a text that was linked in as data from one that was read as a script. The
 * linker traced each of these as an input. LLD traces no script, so to it they were
 * data, and what is asked is whether they were a script as well.
 */
function markData(files, traced, root, link) {
  const inputs = new Set(traced.map((raw) => normalisePath(pathAt(root, raw))));
  const texts = files.filter((f) => /^(?:script|partial|unknown)$/.test(f.kind) && inputs.has(normalisePath(pathAt(root, f.raw))));
  if (texts.length === 0) return;
  // An input behind --format=binary is not among these.
  const read = new Set(link().files.map((f) => normalisePath(f.name)));
  for (const f of texts) if (!read.has(normalisePath(pathAt(root, f.raw)))) f.as = link().open.length === 0 ? 'data' : 'unclear';
}

/**
 * The caller's own `--dependency-file`, or null. All three linkers write only the
 * last one on the line (measured), which is the wrapper's, so the caller's is copied
 * from it afterwards. Response files are read for this one question, and where the
 * driver takes options from elsewhere, its printed command is.
 */
export function callersDependencyFile(argv, cwd) {
  const line = expandResponseFiles(argv.slice(1), { cwd }).argv;
  const printed = addsOptions(line) ? printedLink(argv, false, cwd) : null;
  const tokens = expandResponseFiles(printed?.command ?? linkerView([argv[0], ...line]).map((t) => t.text), { cwd }).argv;
  let file = null;
  tokens.forEach((t, i) => {
    const option = /^--?dependency-file(?:=([^]*))?$/.exec(t);
    if (option) file = option[1] ?? tokens[i + 1] ?? file;
  });
  // LLD writes no list for an empty name, and `-` to stdout, which the wrapper holds
  // for the trace.
  return file === '-' || file === '' ? null : file;
}

/** The commands a `-###` printed. clang quotes every token, gcc only the ones that need it. */
export function parsePrintedCommands(text) {
  const commands = [];
  for (const [line] of String(text).matchAll(/^(?: (?:"(?:[^"\\]|\\[^])*"|[^\s"]+))+ ?$/gm)) {
    commands.push([...line.matchAll(/ (?:"((?:[^"\\]|\\[^])*)"|([^\s"]+))/g)]
      .map(([, quoted, plain]) => plain ?? quoted.replace(/\\([^])/g, '$1')));
  }
  return commands;
}

const valuesOf = (command, option) => command.flatMap((t, i) => (t === option && command[i + 1] !== undefined ? [command[i + 1]] : []));

/** gcc hands its LTO plugin to every link. It reads no script, and LLD ignores it. */
const withoutPlugin = (command) => command.filter((t, i) => !/^-plugin(?:-opt=|$)/.test(t) && command[i - 1] !== '-plugin');

/** The link as the driver prints it: with what a config file, the environment and the specs add. */
function printedLink(argv, direct, cwd) {
  if (direct) return { command: argv, made: new Set() };
  const r = spawnSync(argv[0], [...argv.slice(1), '-###'], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) return null;
  const commands = parsePrintedCommands(r.stderr);
  const links = commands.filter((c) => c[1] !== '-cc1' && c[1] !== '-cc1as'
    && (basename(c[0]) === 'collect2' || ['linker', 'gnu'].includes(programKind(c[0]))));
  if (links.length !== 1) return null;
  // Objects of the steps in front of the link. A run that only prints makes none.
  return { command: withoutPlugin(links[0]), made: new Set(commands.filter((c) => c !== links[0]).flatMap((c) => valuesOf(c, '-o')).map((o) => pathAt(cwd, o))) };
}

/**
 * What the link read.
 *
 *   from 'dependency-file'   the linker listed it
 *        'printed-command'   it did not, and the command the driver prints was followed
 *                            instead: every input, library and script it names, and
 *                            what those name in turn
 *        'nothing'           neither could be read
 *
 * `open` says what is not known. A file has `asScript` when the printed command names
 * it with a script option. It has `as` when it is a text that was linked in as data:
 * `data` when it was nothing else, and `unclear` when that could not be found out.
 *
 * @param {{argv: string[], direct: boolean, root: string, listText: string|null, listStat?: object|null, traced?: string[]}} a
 *   `listText` is null when the linker wrote no list, `listStat` is the stat of the
 *   list, `traced` has the files that the trace names as inputs.
 */
export function readLinkerReads({ argv, direct, root, listText, listStat = null, traced = [] }) {
  let printed;
  let followed = null;
  /** The printed command, followed. Asked for only when something needs it, and once. */
  const link = () => {
    if (followed === null) {
      printed = printedLink(argv, direct, root);
      followed = printed === null ? { files: [], open: ['the driver did not print one link command to read'] } : filesOfLink({ command: printed.command, cwd: root });
    }
    return followed;
  };

  const names = listText === null ? null : parseDependencyList(listText);
  if (names !== null) {
    let files = filesOfList(names, root, listStat, new Map());
    let open = [];
    if (mayBeRewritten(argv, files)) {
      files = filesOfList(names, root, listStat, renamedFiles(link().files, root));
      open = link().open.map((why) => `whether the linker opened each file under the name it lists could not be checked: ${why}`);
    }
    markData(files, traced, root, link);
    return { from: 'dependency-file', files, open };
  }

  const why = listText === null ? 'the linker wrote no --dependency-file' : 'the --dependency-file of the linker could not be read';
  const { files, open } = link();
  if (printed === null) return { from: 'nothing', why, files, open: open.map((o) => `${why}, and ${o}`) };
  return {
    from: 'printed-command',
    why,
    files: files.filter((f) => !printed.made.has(f.name)).map((f) => ({
      raw: f.name, ...(f.isScript ? { asScript: true } : {}), ...contentKind(pathAt(root, f.name)),
    })),
    open,
  };
}
