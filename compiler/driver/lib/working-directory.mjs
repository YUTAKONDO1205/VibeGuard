// The directories the names on a compiler line start from.
//
// `-working-directory DIR` makes clang change directory before it opens anything,
// so `./libX.so` on such a line is not the file of that name where the driver was
// started. Measured on clang-18 (18.1.3):
//
//   - DIR starts from the directory clang was started in. The last one counts, and
//     what a config file holds stands in front of the line.
//   - From DIR start the plugins, the assembler, the linker with every name on its
//     line, and an `@file` that -cc1 or a linker reads.
//   - clang hands the option on to -cc1, which puts it in front of the files it
//     compiles, includes and writes. A relative DIR counts twice there:
//     `-working-directory=d -c a.c -o a.o` reads d/d/a.c and writes d/d/a.o.
//   - `-Xclang -working-directory=DIR` moves those files and nothing else. So does the
//     option in an `@file` that -cc1 reads, as in `-Wp,@file`.
//   - The `@file` arguments of the line and the file of `--config` are read before
//     the change.
//
// The line is not parsed for the option, because the words do not show whether it
// acts. It can be in a config file or in CCC_OVERRIDE_OPTIONS, it can be the value of
// another option, --driver-mode=cl ignores it, and behind `-Xarch_host` clang prints it
// for -cc1 like the real one and does not move. So the compiler is asked. With
// --coverage, `-###` prints the path of the notes file in full, starting from the
// directory clang works in (measured on clang 15 to 20).

import { realpathSync } from 'node:fs';
import { basename, dirname } from 'node:path';

import { SEPARATE_VALUE_FLAGS, expandResponseFiles } from './cmdline.mjs';
import { pathAt } from './paths.mjs';

const OPTION = '-working-directory';

/** Is the option one of these words? A path can hold its name and moves nothing. */
export const mayMove = (words) => words.some((w) => w === OPTION || w.startsWith(`${OPTION}=`));

export const isCompile = (command) => command?.[1] === '-cc1';

/** A -cc1 command with each `@file` in it expanded, which -cc1 does itself, in `dir`. */
const asRead = (cc1, dir) => expandResponseFiles(cc1, { cwd: dir }).argv;

/**
 * Do the commands `-###` printed show that something moves? Null when none of them is a
 * -cc1, because a printed linker or assembler command does not say. When there is one,
 * some -cc1 shows the option (43 kinds of line on clang 15 to 20).
 */
export function movesSomething(commands, cwd) {
  const compiles = commands.filter(isCompile);
  return compiles.length === 0 ? null : compiles.some((c) => mayMove(asRead(c, cwd)));
}

/**
 * What to put, with `-o output`, on a line without its sources and outputs to make `-###`
 * print the directory. The first is enough for most lines. The second is for a config
 * file that adds a source, because clang 18 refuses the `-o` then, or a `-dumpdir`,
 * which gives the notes file another name; up to clang 16 it prints no notes file. The
 * third is for a target that has none (nvptx64, amdgcn). It is not in the second, because
 * clang refuses an option such as `-mcmodel=medany` for a target that does not know it.
 */
export const asksWhere = (output) => [
  [],
  ['-fsyntax-only', '-dumpdir', `${output}-`],
  ['-fsyntax-only', '-dumpdir', `${output}-`, '--target=x86_64-linux-gnu'],
].map((more) => [...more, '--coverage', '-x', 'c', '/dev/null']);

/** The path as the system has it, which is what a changed directory is reported as. */
export const realName = (path) => { try { return realpathSync(path); } catch { return path; } };

function notesFile(cc1) {
  const at = cc1.findIndex((t) => /^-coverage-notes-file(?:=|$)/.test(t));
  if (at < 0) return null;
  const joined = cc1[at].indexOf('=');
  return joined < 0 ? cc1[at + 1] ?? null : cc1[at].slice(joined + 1); // up to clang 17 in two words
}

/** The value of each `-working-directory` of a -cc1 command that is not itself a value. */
function given(cc1) {
  const values = [];
  for (let i = 2; i < cc1.length; i += 1) {
    if (cc1[i] === OPTION) { if (i + 1 < cc1.length) values.push(cc1[i + 1]); i += 1; }
    else if (cc1[i].startsWith(`${OPTION}=`)) values.push(cc1[i].slice(OPTION.length + 1));
    else if (SEPARATE_VALUE_FLAGS.has(cc1[i]) || cc1[i] === '-resource-dir' || cc1[i] === '-main-file-name') i += 1;
  }
  return values;
}

/**
 * What the compiler said about the directories, or null when it did not say.
 *
 * @param {object} o
 * @param {string[][]} o.commands what `-###` printed for the line with one of asksWhere(output)
 *   and `-o output`
 * @param {string} o.output a name nobody can know in advance. A `-dumpdir` that somebody
 *   else set puts a directory of its choice in front of the notes file, and drops this name.
 * @param {string} o.cwd the directory the compiler is started in
 * @returns {{dir: string, files: string, written?: {dir: string, files: string}}|null}
 *   `dir` is where the process works and `files` where -cc1 looks for the files it is
 *   given. Each is `cwd` itself, and not another name for it, when nothing moved.
 *   `written` has the same two by the names the line has for them, which are others when
 *   a symlink is on the way. For comparing names, not for opening files: `../x` behind a
 *   symlink is not what the text says.
 */
export function readDirectories({ commands, output, cwd }) {
  const cc1 = commands.find(isCompile);
  if (cc1 === undefined) return null;
  const notes = notesFile(cc1);
  const at = notes !== null && basename(notes).startsWith(output) ? dirname(notes) : null;
  const command = asRead(cc1, at ?? cwd);
  if (!mayMove(command)) return { dir: cwd, files: cwd };
  if (at === null) return null;
  const values = given(command);
  const from = (dir) => ({ dir, files: values.length === 0 ? dir : pathAt(dir, values.at(-1)) });
  const opened = (path) => (realName(path) === realName(cwd) ? cwd : realName(path));
  const { dir, files } = from(at);
  return {
    dir: opened(dir),
    files: opened(files),
    written: from(values.map((v) => pathAt(cwd, v)).findLast((d) => realName(d) === realName(at)) ?? at),
  };
}

/**
 * The directory that `name`, as the line spells it, starts from for the step that
 * writes it or, for an input, for the first step that reads it. Only -cc1 goes by
 * `files`: for a `.S`, or with `-fno-integrated-as`, the assembler writes the object.
 */
export function directoryOf(name, { dir, files }, commands) {
  const step = commands.find((c) => c.includes('-o') && c[c.indexOf('-o') + 1] === name)
    ?? commands.find((c) => c.includes(name));
  return isCompile(step) ? files : dir;
}
