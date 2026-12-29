// Command-line normalisation.
//
// The flag checks downstream are only as good as this file. A check that reads
// the raw argv sees `-Xclang -load` as two unrelated tokens and `@build.rsp` as
// one, so a forbidden flag hidden behind either is a flag the policy never
// examined — which the driver would then report as a clean build. Everything
// here exists to make the set of tokens the policy is matched against the set
// of tokens clang will actually act on.
//
// Nothing here is passed to clang. The compiler is invoked with the caller's
// original argv (minus the driver's own flags) precisely so that normalisation
// bugs cannot change the emitted bytes; see invoke.mjs.

import { readFileSync, statSync } from 'node:fs';
import { basename, extname } from 'node:path';

import { pathAt } from './paths.mjs';

// Flags whose value is the *next* token. Getting this list wrong in the
// permissive direction turns a flag's value into a phantom source file; getting
// it wrong in the strict direction hides a real source. Both are visible in the
// recorded `sources` list, which is why it is recorded.
export const SEPARATE_VALUE_FLAGS = new Set([
  '-o', '-I', '-isystem', '-iquote', '-idirafter', '-include', '-imacros',
  '--include', '--imacros', '-include-pch',
  '-isysroot', '-D', '-U', '-L', '-l', '-MF', '-MT', '-MQ', '-MJ', '-x',
  '-target', '-Xclang', '-Xlinker', '-Xpreprocessor', '-Xassembler', '-Xarch',
  '-z', '-u', '-e', '-T', '-arch', '-mllvm', '-B', '-F', '-framework',
  '-install_name', '-rpath', '--sysroot', '-aux-info', '-iprefix',
  '-iwithprefix', '-iwithprefixbefore', '-isystem-after', '--config',
  '-serialize-diagnostics', '-dependency-file', '-index-store-path',
  '-bundle_loader', '-allowable_client', '-current_version',
  '-compatibility_version', '-filelist', '-weak_library', '-dylib_file',
  '--output', '-fmodule-file', '-fmodule-map-file', '-working-directory',
  // Long aliases of -D/-U. clang honours them; omitting them made the `ndebug`
  // axis misread a real command line in both directions (2026-08-17).
  '--define-macro', '--undefine-macro',
]);

// Inputs that are compiled, versus inputs that are only linked. Both are
// recorded; only the first are `sources`.
//
// The first are the names `clang-18 -###` compiles by themselves (measured for
// each). Left out are `.pch` and `.gch`, which on a real line are the value of
// `-include-pch`.
const SOURCE_EXTENSIONS = new Set([
  '.c', '.i', '.ii', '.m', '.mi', '.mii', '.mm', '.M', '.cc', '.CC', '.cp', '.cpp', '.CPP',
  '.c++', '.C++', '.cxx', '.CXX', '.C', '.cu', '.cui', '.hip', '.hipi', '.cl', '.clcpp', '.hlsl',
  '.cppm', '.ccm', '.cxxm', '.c++m', '.iim', '.iih', '.pcm',
  '.s', '.S', '.sx', '.asm', '.ll', '.bc', '.ast',
  '.h', '.H', '.hh', '.hpp', '.hxx',
]);
const LINK_INPUT_EXTENSIONS = new Set(['.o', '.obj', '.a', '.so', '.lo', '.dylib', '.dll']);

export const OPT_LEVELS = new Set(['-O0', '-O1', '-O2', '-O3', '-Os', '-Oz']);

/**
 * The level a token asks for, or null when it is no `-O` flag. Every one of them
 * has to be answered for: a level that is passed over leaves the line at `-O0` or
 * at an earlier flag, and both are levels it was not compiled at. clang and gcc
 * take a number above 3 as 3 (measured on clang-18 and gcc-13). What is no level
 * of OPT_LEVELS keeps its own name, so it equals no level a policy lists or an
 * envelope measured.
 */
export function optLevel(tok) {
  const given = /^(?:-O|--optimize(?:=|$))(.*)$/s.exec(tok)?.[1];
  if (given === undefined) return null;
  if (given === '') return '-O1';
  return /^\d+$/.test(given) ? `-O${Math.min(Number(given), 3)}` : `-O${given}`;
}

// Tokens that put link-time optimisation in play. Deliberately wider than the
// three spellings clang documents (`-flto`, `-flto=<mode>`, `-fno-lto`): any
// `-flto*` token — `-flto-jobs=`, `-flto-partition=` — is a command line whose
// LTO mode this file will not claim to know. The width is the safe direction,
// because a token in this set makes the `lto` axis UNREADABLE rather than
// setting it (see `ltoTokens` below), and refusing to read an axis costs a
// missed match, while reading it wrongly quotes the wrong measurement.
const LTO_TOKEN = (tok) => tok === '-fno-lto' || tok.startsWith('-flto');

/** Does this `-D`/`-U` operand name NDEBUG? `-DNDEBUG=0` still defines it. */
const IS_NDEBUG_MACRO = (operand) => /^NDEBUG($|=)/.test(operand);

// Tokens that reach the preprocessor or cc1 without this file being able to
// order them against the `-D`/`-U` it can see. `-Wp,-DNDEBUG`,
// `-Xpreprocessor -DNDEBUG` and `-Xclang -ffreestanding` all change what clang
// compiles, and all of them arrive as opaque payloads whose position relative
// to a plain `-UNDEBUG` this file does not model.
//
// Measured on clang-18 (2026-08-17): every spelling below really does take
// effect — checked by compiling `#ifdef NDEBUG` / `__STDC_HOSTED__` probes, not
// by reading the manual. The response is NOT to parse them into the axis but to
// mark the axis UNREADABLE, the same answer `-flto` already gets. An axis that
// is dropped costs a missed match; an axis that is read wrongly selects which
// measured row is quoted as the reason for a decision, which is the failure this
// whole file exists to prevent.
const MENTIONS_NDEBUG = (tok) => /(^|[^A-Za-z0-9_])[-]?[DU]?NDEBUG($|[^A-Za-z0-9_])/.test(tok) || tok.includes('NDEBUG');
// A file read before the source can define NDEBUG as well, and config.h often is one.
const READS_A_FILE_FIRST = (tok) => /^--?(?:include|imacros)/.test(tok);
const DECIDES_NDEBUG_UNSEEN = (tok) => MENTIONS_NDEBUG(tok) || READS_A_FILE_FIRST(tok);
const MENTIONS_HOSTEDNESS = (tok) => tok === '-ffreestanding' || tok === '-fhosted';

// `-m32`/`-m64` change the target triple's architecture without a `-target` on
// the line, so a build carrying one is not the `host` the envelope measured.
const CHANGES_TRIPLE_SILENTLY = (tok) => tok === '-m32' || tok === '-m64' || tok === '-mx32';

const RESPONSE_SPACE = /[ \t\n\r]/;

/**
 * Tokenise a response file the way llvm::cl::TokenizeGNUCommandLine and
 * libiberty's buildargv do. A backslash escapes the next character everywhere,
 * inside single quotes too, which is measured rather than assumed: clang-18
 * loads the plugin named by `'-fplugin=/p/rogue\.so'`.
 *
 * The two part ways over an empty quoted token. libiberty keeps it and LLVM drops
 * it, so `-mllvm "" -load=P` in a file given to lld loads P (measured). It is
 * kept here, and a reader that pairs an option with its value steps over it.
 */
export function tokenizeResponseFile(text) {
  const tokens = [];
  let cur = '';
  let has = false;
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) { cur += text[i + 1]; has = true; i += 1; continue; }
    if (quote !== null) {
      if (ch === quote) quote = null; else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; has = true; continue; }
    if (RESPONSE_SPACE.test(ch)) {
      if (has) { tokens.push(cur); cur = ''; has = false; }
      continue;
    }
    cur += ch;
    has = true;
  }
  if (has) tokens.push(cur);
  return tokens;
}

/**
 * The text of a response file. LLVM converts UTF-16 with a byte order mark, so
 * this does. A pipe is left alone: what is read from one is gone when the
 * compiler comes to read it. Bytes that are no text in the encoding are an error
 * and not a replacement character: the tools act on the bytes, and a path with
 * that character in it is another file.
 */
function readResponseText(path) {
  if (!statSync(path).isFile()) throw Object.assign(new Error('not a regular file'), { code: 'not a regular file' });
  const buf = readFileSync(path);
  const mark = buf.length % 2 === 0 ? buf.toString('latin1', 0, 2) : '';
  const [encoding, bytes] = mark === '\xff\xfe' ? ['utf-16le', buf]
    : mark === '\xfe\xff' ? ['utf-16le', Buffer.from(buf).swap16()]
      : ['utf-8', buf];
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    throw Object.assign(new Error('not text'), { code: `not ${encoding.toUpperCase()} text` });
  }
}

// A form feed and a vertical tab separate arguments for GNU ld and gold and are
// part of one for LLVM. No file that a build writes has them.
const NO_RESPONSE_TEXT = /[\0\f\v]/;

// Names the Darwin loader expands at run time. `-rpath @loader_path/../lib` is
// not a response file, and every tool leaves it alone because no such file exists.
const LOADER_NAME = /^@(?:loader_path|executable_path|rpath)(?:\/|$)/;

const MAX_RESPONSE_DEPTH = 16;
const MAX_RESPONSE_TOKENS = 200000;

/**
 * Expand `@file` arguments recursively.
 *
 * The one expansion in this directory: for the driver's own argv, for a file the
 * linker or `-cc1` reads, and for a file inside the value of an option.
 *
 * @returns {{argv: string[], expanded: string[], notes: {kind: string, file: string, detail: string}[]}}
 *   `notes` is non-empty when an expansion could not be completed. The caller
 *   turns that into exit 3 — an unread response file is a part of the command
 *   line the policy was never matched against, and calling that clean is the
 *   failure mode this whole directory is about.
 */
export function expandResponseFiles(argv, { cwd, readFile = readResponseText } = {}) {
  const out = [];
  const expanded = [];
  const notes = [];

  const walk = (tokens, baseDir, depth, chain) => {
    for (const tok of tokens) {
      if (typeof tok !== 'string' || !tok.startsWith('@') || tok.length === 1) {
        out.push(tok);
        continue;
      }
      const target = pathAt(baseDir, tok.slice(1));
      if (depth >= MAX_RESPONSE_DEPTH) {
        notes.push({ kind: 'too-deep', file: tok, detail: `nesting exceeds ${MAX_RESPONSE_DEPTH}` });
        out.push(tok);
        continue;
      }
      if (chain.includes(target)) {
        notes.push({ kind: 'cycle', file: tok, detail: 'response file includes itself' });
        out.push(tok);
        continue;
      }
      let text;
      try {
        text = readFile(target);
      } catch (err) {
        if (err.code === 'ENOENT' && LOADER_NAME.test(tok)) { out.push(tok); continue; }
        // `err.message`, not `err.code`, is where an fs error keeps the
        // absolute path it failed on — and this note ends up in a finding, and
        // findings end up in the record, which may not carry one. The token as
        // the caller wrote it is already in `file`; the errno adds what the
        // token does not.
        notes.push({ kind: 'unreadable', file: tok, detail: err.code ?? 'read failed' });
        out.push(tok);
        continue;
      }
      if (NO_RESPONSE_TEXT.test(text)) {
        notes.push({ kind: 'unreadable', file: tok, detail: 'not a text file' });
        out.push(tok);
        continue;
      }
      expanded.push(tok);
      const inner = tokenizeResponseFile(text);
      if (out.length + inner.length > MAX_RESPONSE_TOKENS) {
        notes.push({ kind: 'too-large', file: tok, detail: `expansion exceeds ${MAX_RESPONSE_TOKENS} tokens` });
        out.push(tok);
        continue;
      }
      // From the same directory, not from the file's own: clang resolves a
      // nested @file against the working directory (measured). Resolving it
      // against `dirname(target)` matched the policy against one file while
      // clang compiled with another.
      walk(inner, baseDir, depth + 1, [...chain, target]);
    }
  };

  walk(argv, cwd, 0, []);
  return { argv: out, expanded, notes };
}

function splitCommaList(value) {
  return value.split(',').filter((s) => s.length > 0);
}

/**
 * Normalise an already-response-file-expanded argv.
 *
 * The returned `matchSpace` is what flag policy is evaluated against. It holds
 * the driver-level tokens *and* the cc1-level tokens hiding behind `-Xclang`
 * and the linker tokens hiding behind `-Wl,`/`-Xlinker`, because a policy that
 * forbids `-load` means it whether or not the caller spelled it
 * `-Xclang -load`.
 */
export function normalise(argv, { mode = 'c' } = {}) {
  const tokens = [...argv];
  const driverTokens = [];
  const cc1Tokens = [];
  const linkerTokens = [];
  const sources = [];
  const linkInputs = [];
  const optLevels = [];
  // The driver puts these behind its own -O, so one of them decides.
  const cc1OptLevels = [];
  const passPlugins = [];
  const frontendPlugins = [];
  const legacyLoads = [];
  const unpairedXclang = [];

  const ltoTokens = [];

  let output = null;
  let outputForm = null;
  // The configuration axes below exist so that `fallback.mjs` can match a row of
  // the measured envelope against THIS command line instead of against `opt`
  // alone. Each is recovered from a token that is actually here; none of them is
  // a convention about what an absent flag probably meant. `target` is null
  // until `-target`/`--target=` says otherwise, and `fallback.mjs` — not this
  // file — is where "no -target" is turned into the envelope's `host`.
  let target = null;
  let targetForm = null;
  let ndebug = false;
  let freestanding = false;
  // Set when a token that could change one of these axes arrived in a form this
  // file cannot order or decode. The axis is then reported as unreadable
  // (`null`, or `targetOpaque`) instead of keeping the default, because
  // defaulting would state something about the build that was never read.
  let ndebugOpaque = false;
  let freestandingOpaque = false;
  let targetOpaque = false;
  // Options in a config file stand in front of the ones here and are not read.
  let configFile = false;
  let compileOnly = false;
  let assembleOnly = false;
  let preprocessOnly = false;
  let syntaxOnly = false;
  let xLang = null;
  let sawDashDash = false;

  const isFlag = (t) => t.length > 1 && t.startsWith('-') && !sawDashDash;
  const forCc1 = (value) => {
    if (DECIDES_NDEBUG_UNSEEN(value)) ndebugOpaque = true;
    if (MENTIONS_HOSTEDNESS(value)) freestandingOpaque = true;
    const level = optLevel(value);
    if (level !== null) cc1OptLevels.push(level);
    cc1Tokens.push(value);
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === '--') { sawDashDash = true; driverTokens.push(tok); continue; }

    if (!isFlag(tok)) {
      // A positional. `-` alone means stdin, which is a source.
      const ext = tok === '-' ? '.c' : extname(tok);
      if (xLang && xLang !== 'none') sources.push(tok);
      else if (SOURCE_EXTENSIONS.has(ext)) sources.push(tok);
      else if (LINK_INPUT_EXTENSIONS.has(ext) || /\.so(\.\d+)+$/.test(tok)) linkInputs.push(tok);
      else linkInputs.push(tok);
      continue;
    }

    driverTokens.push(tok);

    const level = optLevel(tok);
    if (level !== null) { optLevels.push(level); continue; }
    if (READS_A_FILE_FIRST(tok)) ndebugOpaque = true; // and its value is read below
    if (tok === '--config' || tok.startsWith('--config=')) configFile = true;
    if (tok === '-c') { compileOnly = true; continue; }
    if (tok === '-S') { assembleOnly = true; continue; }
    if (tok === '-E') { preprocessOnly = true; continue; }
    if (tok === '-fsyntax-only') { syntaxOnly = true; continue; }

    // `-ffreestanding` and its documented opposite `-fhosted`, last one wins.
    // Reading only the first would report `freestanding: true` for a line that
    // ends `-ffreestanding -fhosted`, which compiles hosted.
    if (tok === '-ffreestanding') { freestanding = true; continue; }
    if (tok === '-fhosted') { freestanding = false; continue; }
    if (LTO_TOKEN(tok)) { ltoTokens.push(tok); continue; }
    if (CHANGES_TRIPLE_SILENTLY(tok)) { targetOpaque = true; continue; }

    if (tok.startsWith('-fpass-plugin=')) { passPlugins.push(tok.slice('-fpass-plugin='.length)); continue; }
    if (tok.startsWith('-fplugin=')) { frontendPlugins.push(tok.slice('-fplugin='.length)); continue; }

    if (tok.startsWith('-Wl,')) {
      const parts = splitCommaList(tok.slice(4));
      linkerTokens.push(...parts);
      continue;
    }

    // `-Wp,` hands its comma list straight to the preprocessor, so a `-DNDEBUG`
    // hidden in one is a definition this file can see the text of but cannot
    // place in order against the plain `-D`/`-U` tokens around it.
    if (tok.startsWith('-Wp,')) {
      for (const part of splitCommaList(tok.slice(4))) {
        if (DECIDES_NDEBUG_UNSEEN(part)) ndebugOpaque = true;
        if (MENTIONS_HOSTEDNESS(part)) freestandingOpaque = true;
      }
      continue;
    }

    // Separate-value flags.
    if (SEPARATE_VALUE_FLAGS.has(tok)) {
      const value = i + 1 < tokens.length ? tokens[i + 1] : undefined;
      if (value === undefined) {
        if (tok === '-Xclang') unpairedXclang.push(tok);
        continue;
      }
      i += 1;
      driverTokens.push(value);
      switch (tok) {
        case '-o':
        case '--output':
          output = value; outputForm = 'separate'; break;
        case '-x':
          xLang = value; break;
        case '-target':
          // clang reads this with `getLastArgValue`, so the last `-target` or
          // `--target=` on the line wins whichever way it was spelled. Both
          // spellings assign to the same variable here, in argv order, so the
          // same one wins.
          target = value; targetForm = 'separate'; break;
        case '-D':
        case '--define-macro':
          // `--define-macro` is clang's documented long alias for `-D`, and it
          // really does define the macro — verified on clang-18 rather than
          // assumed. Reading only `-D` reported `ndebug: false` for a line that
          // compiles with NDEBUG defined.
          if (IS_NDEBUG_MACRO(value)) ndebug = true; break;
        case '-U':
        case '--undefine-macro':
          // `-D NDEBUG -U NDEBUG` leaves NDEBUG undefined; the preprocessor
          // applies these in order and so does this. Missing the long alias
          // here was the dangerous direction: `-DNDEBUG --undefine-macro=NDEBUG`
          // was reported as `ndebug: true` for a build that has it undefined.
          if (value === 'NDEBUG') ndebug = false; break;
        case '-Xpreprocessor':
          if (DECIDES_NDEBUG_UNSEEN(value)) ndebugOpaque = true;
          if (MENTIONS_HOSTEDNESS(value)) freestandingOpaque = true;
          break;
        case '-Xclang':
          forCc1(value);
          if (value === '-load') {
            // `-Xclang -load -Xclang <path>` — the legacy plugin mechanism.
            const nextIsXclang = tokens[i + 1] === '-Xclang';
            const path = nextIsXclang ? tokens[i + 2] : tokens[i + 1];
            if (typeof path === 'string') legacyLoads.push(path);
          }
          break;
        case '-Xlinker':
          linkerTokens.push(value); break;
        default:
          break;
      }
      continue;
    }

    // Joined forms.
    if (tok.startsWith('-Xclang=')) { forCc1(tok.slice('-Xclang='.length)); continue; }
    if (tok.startsWith('--target=')) { target = tok.slice('--target='.length); targetForm = 'joined'; continue; }
    if (tok.startsWith('--define-macro=')) { if (IS_NDEBUG_MACRO(tok.slice('--define-macro='.length))) ndebug = true; continue; }
    if (tok.startsWith('--undefine-macro=')) { if (tok.slice('--undefine-macro='.length) === 'NDEBUG') ndebug = false; continue; }
    if (tok.startsWith('-D') && tok.length > 2) { if (IS_NDEBUG_MACRO(tok.slice(2))) ndebug = true; continue; }
    if (tok.startsWith('-U') && tok.length > 2) { if (tok.slice(2) === 'NDEBUG') ndebug = false; continue; }
    if (tok.startsWith('--output=')) { output = tok.slice('--output='.length); outputForm = 'joined'; continue; }
    if (tok.startsWith('-o') && tok.length > 2 && !tok.startsWith('-o=')) { output = tok.slice(2); outputForm = 'joined'; continue; }
    if (tok.startsWith('-x') && tok.length > 2) { xLang = tok.slice(2); continue; }
  }

  const action = preprocessOnly ? 'preprocess'
    : syntaxOnly ? 'syntax-only'
      : assembleOnly ? 'assemble'
        : compileOnly ? 'compile'
          : 'link';

  const matchSpace = [...driverTokens, ...cc1Tokens, ...linkerTokens];

  return {
    mode,
    action,
    argv: tokens,
    driverTokens,
    cc1Tokens,
    linkerTokens,
    matchSpace,
    sources,
    linkInputs,
    optLevels: [...optLevels, ...cc1OptLevels],
    configFile,
    // Configuration axes recovered from this line. `ltoTokens` is the tokens
    // themselves rather than a mode, because `-flto=thin` does not say whether
    // the envelope's `thin-prelink` or `thin-backend` is the cell to compare
    // against — that difference is when the observation was taken, and it is
    // not on the command line. An empty array is the one case a mode CAN be
    // read off, and the reader in fallback.mjs is where that is said.
    ltoTokens,
    target,
    targetForm,
    // `null` means "a token on this line could have set this and it could not be
    // read", which is a different answer from `false`. `driverConfigAxes` drops
    // a null axis rather than matching on it, exactly as it drops `lto` when an
    // LTO token is present.
    ndebug: ndebugOpaque || configFile ? null : ndebug,
    freestanding: freestandingOpaque || configFile ? null : freestanding,
    targetOpaque: targetOpaque || configFile,
    output,
    outputForm,
    xLang,
    plugins: { pass: passPlugins, frontend: frontendPlugins, legacyLoad: legacyLoads },
    unpairedXclang,
    expectedArtifacts: expectedArtifacts({ action, output, sources }),
  };
}

/**
 * What clang will write, so the record can digest it. Derived from the same
 * rules clang uses: `-o` wins; otherwise `-c`/`-S` name one output per input in
 * the working directory, and a link with no `-o` is `a.out`.
 */
/**
 * What `CCC_OVERRIDE_OPTIONS` adds to, or takes away from, the command line.
 *
 * clang edits its own argument list from this variable before it does anything
 * else, so a check that reads only argv is checking a command line that was not
 * the one compiled. Measured: `CCC_OVERRIDE_OPTIONS='+-O0'` on a `-O2`
 * invocation produces an object byte-identical to a plain `-O0` build, and a
 * flag check blind to it reports the level it was asked for rather than the one
 * that ran.
 *
 * `+X` appends and `^X` prepends, and both are recoverable: the token is right
 * there. `s/X/Y/`, `xX` and `XX` rewrite or delete arguments, and what they
 * leave behind cannot be known without replaying clang's own edit — so their
 * presence makes the parse **incomplete** rather than clean. The peer plugin
 * check reads the variable through this function too.
 *
 * `prepend` is in the order the edits leave behind: each `^X` goes in front of
 * the one before it. A leading `#` only silences clang's note about the edits,
 * and they still happen (both measured).
 */
export function parseOverrideEnv(value) {
  const out = { prepend: [], append: [], opaque: false, present: false };
  if (typeof value !== 'string' || value.trim() === '') return out;
  out.present = true;
  for (const tok of value.replace(/^#/, '').split(/\s+/).filter(Boolean)) {
    if (tok.startsWith('+')) { out.append.push(tok.slice(1)); continue; }
    if (tok.startsWith('^')) { out.prepend.unshift(tok.slice(1)); continue; }
    if (tok.startsWith('s/') || tok.startsWith('x') || tok.startsWith('X')) { out.opaque = true; continue; }
    // An unrecognised operator is not a token we can place, and guessing where
    // it lands is how a check goes quietly wrong.
    out.opaque = true;
  }
  return out;
}

export function expectedArtifacts({ action, output, sources }) {
  if (action === 'preprocess' || action === 'syntax-only') return output ? [output] : [];
  if (output) return [output];
  if (action === 'link') return ['a.out'];
  const ext = action === 'assemble' ? '.s' : '.o';
  return sources.map((s) => basename(s, extname(s)) + ext);
}

/** Tokens the driver consumes itself and never forwards to clang. */
export const DRIVER_FLAGS = {
  '--policy': 1,
  '--vg-clang': 1,
  // The ladder frontier measured for THIS invocation, as a path to a
  // `vibeguard.ladder-frontier/1` document. It arrives on the command line and
  // not in the policy because it is a reading of one build rather than a
  // standing configuration — the same split `--vg-observer` has against
  // `policy.fallback.enabled`. Consumed only when the policy also names a
  // sidecar to compare it against; on its own it changes nothing, and a policy
  // that names a sidecar and receives no frontier is refused rather than passed.
  // See lib/fallback.mjs.
  '--vg-exposure-frontier': 1,
  // The property observer `policy.fallback` needs. Consumed only when the policy
  // enables fallback; on its own it changes nothing. See lib/fallback.mjs.
  '--vg-observer': 1,
  '--vg-observe-pipeline': 0,
  '--vg-verbose': 0,
  '--vg-print-normalised': 0,
};

/**
 * Split the process argv into the driver's own options and the compiler's.
 * `compilerArgv` keeps the caller's original spelling — response files stay
 * unexpanded, joined forms stay joined — so that what clang sees is what the
 * caller wrote.
 */
export function splitDriverArgs(argv) {
  const own = {
    policy: null, clang: null, observer: null, exposureFrontier: null,
    observePipeline: false, verbose: false, printNormalised: false,
  };
  const compilerArgv = [];
  const errors = [];
  // Everything after a bare `--` belongs to the compiler, including tokens that
  // are spelled like this driver's own flags.
  //
  // Without this the split is position-blind, and since the last occurrence of
  // `--policy` wins, a caller could name a strict policy and then substitute a
  // permissive one from inside what is supposed to be the compiler's own
  // argument list. Measured before the fix, against a checkout of the released
  // tree: `--policy strict.json -- --policy weak.json -O2 -c hello.c` wrote its
  // evidence into the directory named by weak.json and none into the one named
  // by strict.json. The governing policy had been replaced by a token the
  // driver was told not to interpret.
  //
  // The consequence was not the one an audit had predicted — the run exited 1
  // and produced no artefact, because the tokens the driver consumed then went
  // missing from the compiler's line — but "the attack is currently clumsy" is
  // not a security property. What decides the policy must not be reachable from
  // the region the caller was promised would be passed through untouched.
  //
  // The lexer at the top of this file already treats `--` this way, so before
  // this change the two halves of the command line disagreed about where the
  // driver's own arguments stop.
  let sawDashDash = false;
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (sawDashDash) { compilerArgv.push(tok); continue; }
    if (tok === '--') { sawDashDash = true; compilerArgv.push(tok); continue; }
    if (!Object.prototype.hasOwnProperty.call(DRIVER_FLAGS, tok)) {
      // `--policy=$P` with P unset asks for a policy, and must not get the one that is found instead.
      if (tok.endsWith('=') && DRIVER_FLAGS[tok.slice(0, -1)] === 1) { errors.push(`${tok.slice(0, -1)} requires a value`); continue; }
      if (tok.startsWith('--policy=')) { own.policy = tok.slice('--policy='.length); continue; }
      if (tok.startsWith('--vg-clang=')) { own.clang = tok.slice('--vg-clang='.length); continue; }
      if (tok.startsWith('--vg-observer=')) { own.observer = tok.slice('--vg-observer='.length); continue; }
      if (tok.startsWith('--vg-exposure-frontier=')) {
        own.exposureFrontier = tok.slice('--vg-exposure-frontier='.length);
        continue;
      }
      compilerArgv.push(tok);
      continue;
    }
    const arity = DRIVER_FLAGS[tok];
    if (arity === 1) {
      const value = argv[i + 1];
      if (!value) { errors.push(`${tok} requires a value`); i += 1; continue; }
      i += 1;
      if (tok === '--policy') own.policy = value;
      if (tok === '--vg-clang') own.clang = value;
      if (tok === '--vg-observer') own.observer = value;
      if (tok === '--vg-exposure-frontier') own.exposureFrontier = value;
      continue;
    }
    if (tok === '--vg-observe-pipeline') own.observePipeline = true;
    if (tok === '--vg-verbose') own.verbose = true;
    if (tok === '--vg-print-normalised') own.printNormalised = true;
  }
  return { own, compilerArgv, errors };
}
