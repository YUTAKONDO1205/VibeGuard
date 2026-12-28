// Which of the commands `clang -###` prints run an LLVM pass pipeline.
//
// "There was no pipeline" and "the pipeline was not captured" are different
// answers, and the second one stops the build. An assembly file, `-E`, `-M`, a
// precompiled header and `--version` all have the first answer, and a build that
// uses `CC` meets every one of them. The command line does not show which is
// which: `-c x.S` and `-c x.c` differ in one letter, and `-x` overrules the
// letter. The commands do show it, so they are what is read here.
//
// The rule is one-sided. A command counts as running no pipeline only when every
// action it carries is on the list below. An action this file does not know, or
// no action at all, counts as one that runs a pipeline, and the caller then has
// to capture it or say that it could not.

import { basename } from 'node:path';

import { SEPARATE_VALUE_FLAGS, normalise } from './cmdline.mjs';

// cc1 actions that end before LLVM IR exists, each read from `clang-18 -###`.
const ENDS_BEFORE_IR = new Set([
  '-E', '-Eonly', '-fsyntax-only', '-analyze', '-emit-interface-stubs',
  '-emit-pch', '-emit-header-unit', '-emit-module', '-emit-module-interface',
]);
const IS_ACTION = (t) => ENDS_BEFORE_IR.has(t) || t === '-S' || /^-emit-(?!interface-stubs|llvm-uselists)/.test(t);

const isFrontend = (command) => command[1] === '-cc1';
const isAssembler = (command) => command[1] === '-cc1as' || /(?:^|[-/\\])as(?:\.exe)?$/.test(String(command[0]));

/** Does this printed command run the optimiser? Never answers for a link. */
export function runsPipeline(command) {
  if (!isFrontend(command)) return false;
  // LLVM writes the object that holds a module or a precompiled header then.
  if (command.includes('-fmodule-format=obj')) return true;
  const actions = command.filter(IS_ACTION);
  return actions.length === 0 || !actions.every((a) => ENDS_BEFORE_IR.has(a));
}

/** Is this printed command a link (or anything that is not a compile or an assembler run)? */
export const isLinkCommand = (command) => !isFrontend(command) && !isAssembler(command);

const mainFileName = (command) => {
  const at = command.indexOf('-main-file-name');
  return at < 0 ? null : command[at + 1] ?? null;
};

/**
 * Split the sources of a line by whether the compiler reports a pipeline for them.
 *
 * `-main-file-name` ties a command to a source and stays the same through
 * `-save-temps`, where the later commands name temporary files instead. Two
 * sources with one basename cannot be told apart, so both are captured.
 *
 * @returns {{ optimised: string[], notOptimised: string[], unnamed: string[] }}
 *   `unnamed` holds the pipelines of files the command line does not name: a
 *   config file can add a source.
 */
export function splitSources(sources, commands) {
  const names = commands.filter(runsPipeline).map(mainFileName);
  // clang gives a bitcode step that follows `-fembed-bitcode` no name.
  const anonymous = names.includes(null) && names.every((n) => n === null);
  const has = (source) => anonymous || names.includes(basename(source));
  const known = new Set(sources.map((s) => basename(s)));
  return {
    optimised: sources.filter(has),
    notOptimised: sources.filter((s) => !has(s)),
    unnamed: [...new Set(names.filter((n) => n !== null && !known.has(n)))],
  };
}

// Options after which the driver answers and exits. clang takes `-print-` with
// one dash or two.
const ASKS_THE_COMPILER = /^(?:--version|--help(?:-hidden)?|-dump(?:machine|version|fullversion|specs)|--?print-.+)$/;

/**
 * Why this line compiles and links nothing, or null. The commands decide it and
 * the options only explain it: with no such option, a compiler that prints no
 * command has not said that it runs none.
 */
export function nothingRuns({ argv, commands }) {
  // `-o -###` is the name of an output, and that line is a build.
  if (argv.some((t, i) => t === '-###' && !SEPARATE_VALUE_FLAGS.has(argv[i - 1]) && !/^(?:-X.+|--param)$/.test(argv[i - 1] ?? ''))) return 'the command line only prints the commands it would run';
  if (commands.length > 0) return null;
  if (argv.some((t) => ASKS_THE_COMPILER.test(t))) return 'the command line asks the compiler about itself, and compiles and links nothing';
  const { sources, linkInputs } = normalise(argv);
  if (argv.includes('-v') && sources.length === 0 && linkInputs.length === 0) {
    return 'the command line asks the compiler about itself, and compiles and links nothing';
  }
  return null;
}
