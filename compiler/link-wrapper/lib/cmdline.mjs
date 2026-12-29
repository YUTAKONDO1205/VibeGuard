// Reading the link command line, and refusing the ones that would let the
// caller choose what the wrapper gets to see.
//
// THE ONE RULE THAT MATTERS HERE
//
// The map must be produced BY the wrapper. If the caller may name it, the
// caller supplies it, and then the verdict is computed from the attacker's
// account of the link rather than from the link. So every flag that would let
// the caller redirect, suppress or pre-empt the map is refused BEFORE the
// linker is invoked — not filtered out, refused, because a wrapper that
// silently drops a flag has changed the build it claims to be observing.
//
// The refused set is written out in full rather than matched by prefix. `-M`
// and `-Map` differ by two characters and do completely different things; a
// prefix test that catches both also catches `-Machine` if a linker ever grows
// one, and a prefix test narrow enough to avoid that misses `--print-map`.

import { linkerBoundTokens } from '../../driver/lib/link-inputs.mjs';

/** Linker options that write, redirect or suppress the map. */
export const MAP_OPTIONS = Object.freeze([
  '-Map', '--Map', '-M', '--print-map', '--map', '--Map-file', '--map-file',
]);

function optionName(tok) {
  const eq = tok.indexOf('=');
  return eq < 0 ? tok : tok.slice(0, eq);
}

const SCRIPT_OPTIONS = new Set(['-T', '-dT', '--script', '-script', '--default-script', '-default-script', '-c', '--mri-script', '-mri-script']);
const SCRIPT_SUFFIX = /\.(?:ld|lds|x|ldscript)$/i;

// GNU ld spells its section-address options like a glued `-T`: `-Ttext=0x1000`.
// Read as scripts they would be a false finding at `high` on a build that merely
// placed a section. The text alone does not decide it: clang hands its own
// `-Ttext=0x1000` to the linker as `-T text=0x1000`, and lld takes
// `-Trodata-segment=1` for a script of that name (measured, 18.1.3). Then the
// file is in the list the linker writes, and that is where it is found.
const SECTION_ADDRESS = /^-T(?:text|data|bss|(?:text|rodata|ldata)-segment|rodata|ldata)(?:$|=)/;

/**
 * The script a linker option names.
 *   null  the token is not a script option
 *   ''    it is, and the file is the NEXT token
 *   other it is, and this is the file
 *
 * Only a long option takes `=`. For `-T=x` lld and gold open a file called `=x`,
 * and GNU ld fails (measured).
 */
function scriptArgument(tok) {
  if (SCRIPT_OPTIONS.has(tok)) return '';
  const eq = tok.indexOf('=');
  if (eq > 0 && /script$/.test(tok.slice(0, eq)) && SCRIPT_OPTIONS.has(tok.slice(0, eq))) return tok.slice(eq + 1);
  return /^-T./.test(tok) && !SECTION_ADDRESS.test(tok) ? tok.slice(2) : null;
}

// Driver flags that are linker flags too and whose value is the next token.
const DRIVER_VALUE = new Set(['-L', '-l', '-u', '-z', '-e']);

// Names the Darwin loader expands: `-rpath,@loader_path/../lib` is no response file.
const LOADER_NAME = /^@(?:loader_path|executable_path|rpath)(?:\/|$)/;

/** Whether the program IS a linker. Its own options are then not behind `-Wl,`. */
const isLinker = (program) => /(?:^|[\/\\])(?:ld|ld\.lld|ld\.gold|ld\.bfd|lld|lld-link|ld64\.lld)(?:-\d+)?$/.test(program);

/**
 * The tokens the linker gets from a link command, in order, each with the spelling
 * it came by. An option and its value can arrive through different ones:
 * `-Wl,-T -Wl,x`, `-Wl,-T x` and `-Xlinker -T -Xlinker x` are all `-T x` to it.
 * Left out are the output and the choice of the linker, which parseLinkCommand
 * reads for itself.
 */
export function linkerView(argv) {
  const rest = argv.slice(1);
  const direct = isLinker(argv[0] ?? '');
  const line = [];
  for (let i = 0; i < rest.length; i += 1) {
    // The long spelling of -Xlinker, which clang and gcc both take (measured).
    const joined = direct ? null : /^--for-linker=([^]*)$/.exec(rest[i]);
    if (joined) line.push('-Xlinker', joined[1]);
    else if (rest[i] === '--for-linker' && !direct) line.push('-Xlinker');
    else if (rest[i] === (direct ? '-o' : '--ld-path')) i += 1;
    else if (!direct || !/^(?:-o(?!bj).|-fuse-ld=)/.test(rest[i])) line.push(rest[i]);
  }
  return direct ? line.map((text) => ({ text, via: '' })) : linkerBoundTokens(line);
}

/**
 * @param {string[]} argv  the full link command, program first
 * @param {{scriptSuffixes?: RegExp}} [opts]
 * @returns {{
 *   program: string,
 *   linker: string|null,
 *   output: string|null,
 *   linkerOptions: string[],
 *   linkerScripts: string[],
 *   scripts: {file: string, spelling: string|null}[],
 *   positionalInputs: string[],
 *   mapOptions: string[],
 *   responseFiles: string[],
 *   traceAlreadyRequested: boolean,
 *   linkerUndecided: {what: string, why: string}[]
 * }}
 *   `scripts` holds the files of `linkerScripts` with the option that named each,
 *   or null for an input that only has the suffix of one.
 */
export function parseLinkCommand(argv, opts = {}) {
  const suffix = opts.scriptSuffixes ?? SCRIPT_SUFFIX;
  const args = Array.isArray(argv) ? argv.map(String) : [];
  const program = args[0] ?? '';
  const rest = args.slice(1);

  const out = {
    program,
    direct: false,
    linker: null,
    output: null,
    linkerOptions: [],
    linkerScripts: [],
    scripts: [],
    positionalInputs: [],
    mapOptions: [],
    responseFiles: [],
    traceAlreadyRequested: false,
    // Tokens that select the linker in a way this parser cannot turn into a
    // name. While any is present the linker is UNDECIDED, and verdict.mjs
    // makes the allowedLinkers question incomplete (exit 3) instead of
    // comparing `linker` with the policy.
    linkerUndecided: [],
  };

  const directLinker = isLinker(program);
  out.direct = directLinker;
  if (directLinker) out.linker = program.replace(/^.*[\\/]/, '');

  // What the driver itself decides.
  for (let i = 0; i < rest.length; i += 1) {
    const tok = rest[i];

    if (tok.startsWith('@')) {
      out.responseFiles.push(tok);
      continue;
    }

    if (tok === '-o') {
      out.output = rest[i + 1] ?? null;
      i += 1;
      continue;
    }
    if (tok.startsWith('-o') && tok.length > 2 && !tok.startsWith('-obj')) {
      out.output = tok.slice(2);
      continue;
    }

    // clang's --ld-path names the linker BINARY and wins over -fuse-ld=,
    // whatever their order. Measured 2026-12-07 with clang-18:
    // `-fuse-ld=lld --ld-path=/usr/bin/ld.gold` and the reverse order both
    // linked with gold, while this parser used to report `lld` for the first.
    // A path is not a linker name (it can be a symlink to anything), so the
    // linker is undecided rather than guessed from the basename.
    if (!directLinker && (tok === '--ld-path' || tok.startsWith('--ld-path='))) {
      const value = tok === '--ld-path' ? (rest[i + 1] ?? '') : tok.slice('--ld-path='.length);
      if (tok === '--ld-path') i += 1;
      out.linkerUndecided.push({
        what: tok === '--ld-path' ? `--ld-path ${value}` : tok,
        why: '--ld-path names the linker binary and overrides -fuse-ld= in either order (measured with clang-18), and a path does not say which linker it is',
      });
      continue;
    }

    if (tok.startsWith('-fuse-ld=')) out.linker = tok.slice('-fuse-ld='.length);
  }

  // What the linker gets.
  const view = linkerView(args);
  for (let i = 0; i < view.length; i += 1) {
    const { text, via } = view[i];
    const isOption = via !== '' || (directLinker && text.startsWith('-'));
    if (isOption) {
      const name = optionName(text);
      out.linkerOptions.push(text);
      if (MAP_OPTIONS.includes(name)) out.mapOptions.push(text);
      if (name === '-t' || name === '--trace') out.traceAlreadyRequested = true;
      // gcc hands -Wl,-fuse-ld= to collect2, which picks the linker from it
      // over the driver's own -fuse-ld=. Measured 2026-12-07:
      // `gcc-13 -fuse-ld=gold -Wl,-fuse-ld=lld` linked with lld while this
      // parser reported gold. clang passes it on to the linker instead. The
      // two compilers disagree about what it does, so it decides nothing here.
      if (name === '-fuse-ld' && !directLinker) {
        out.linkerUndecided.push({
          what: `${via}${text}`,
          why: '-Wl,-fuse-ld= selects the linker under gcc (collect2 reads it; measured with gcc-13) and is passed to the linker under clang, so the linker it implies depends on the driver',
        });
      }
    }
    if (text.startsWith('@') && !LOADER_NAME.test(text)) {
      // The driver expands an `@file` of its own line, behind -Xlinker too, and the
      // loop above has it. One inside -Wl, reaches the linker, which expands it.
      if (via === '-Wl,') out.responseFiles.push(`${via}${text}`);
      continue;
    }
    const named = scriptArgument(text);
    if (named !== null) {
      const file = named === '' ? view[i + 1]?.text : named;
      if (named === '') i += 1;
      if (file !== undefined) out.scripts.push({ file, spelling: `${via}${named === '' ? text : text.slice(0, -named.length).replace(/=$/, '')}` });
      continue;
    }
    if (!directLinker && via === '' && DRIVER_VALUE.has(text)) { if (view[i + 1]?.via === '') i += 1; continue; }
    if (isOption || text.startsWith('-')) continue;
    out.positionalInputs.push(text);
    if (suffix.test(text)) out.scripts.push({ file: text, spelling: null });
  }
  out.linkerScripts = out.scripts.map((s) => s.file);

  return out;
}

/**
 * Whether this command line may be run under the wrapper at all.
 *
 * Two separate answers, because they have different exit codes:
 *   `refusals`  the caller tried to control the observation -> integrity, exit 4
 *   `opaque`    the command line could not be fully read   -> incomplete, exit 3
 */
export function screenLinkCommand(parsed) {
  const refusals = [];
  const opaque = [];
  for (const m of parsed.mapOptions) {
    refusals.push({
      what: m,
      why: 'the map is produced by the wrapper; a caller that names it supplies it, and a verdict computed from a supplied map is an attacker-chosen account of the link',
    });
  }
  for (const r of parsed.responseFiles) {
    opaque.push({
      what: r,
      why: 'a response file can carry any linker option, including one that redirects the map; the command line is therefore not fully observed',
    });
  }
  return { refusals, opaque };
}
