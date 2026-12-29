// The options of a command line, each in one spelling.
//
// `-DNDEBUG`, `-D NDEBUG`, `--define-macro=NDEBUG`, `-Wp,-D,NDEBUG` and
// `-Xclang -DNDEBUG` are one definition, and a policy that forbids `-DNDEBUG`
// means every one of them. flags.mjs compares tokens; this file is what it asks
// when the token as written does not match.
//
// The tables are from the option table of clang-18.1.3 (Options.inc), and the tests
// hold them against that table and against `clang -###`. The second names of offload
// options (CUDA, HIP) and of -m options are not in them. gcc-13 takes the same long
// spellings of -D and -U, `-Wp,` and `-Xpreprocessor`, with the same effect
// (measured on the object), and takes a long name cut short, see `uncut`.
//
// Only the command line is read here. A definition in a file the compiler opens
// (-include, a header, the source) is no option, and is not this file's question.

import { SEPARATE_VALUE_FLAGS, optLevel, parseOverrideEnv } from './cmdline.mjs';
import { compilerBoundTokens, linkerBoundTokens } from './link-inputs.mjs';

/** Options that take their value joined or as the next token. Here it is joined. */
export const JOINED_OR_SEPARATE = new Set([
  '-A', '-B', '-D', '-F', '-G', '-I', '-L', '-MF', '-MJ', '-MQ', '-MT', '-T', '-U', '-V', '-b', '-client_name', '-compatibility_version',
  '-current_version', '-cxx-isystem', '-dsym-dir', '-dylinker_install_name', '-iapinotes-modules', '-idirafter', '-iframework',
  '-iframeworkwithsysroot', '-imacros', '-include', '-iprefix', '-iquote', '-isysroot', '-isystem', '-isystem-after', '-ivfsoverlay',
  '-iwithprefix', '-iwithprefixbefore', '-iwithsysroot', '-l', '-o', '-pagezero_size', '-seg1addr', '-stdlib++-isystem', '-sub_library',
  '-sub_umbrella', '-u', '-undefined', '-vfsoverlay', '--vfsoverlay', '-x',
]);

/** Options with a value that have another name: what the value is joined to. A long one also takes it behind `=`. */
export const VALUED_ALIASES = new Map(Object.entries({
  '--CLASSPATH': '-fclasspath=', '--assert': '-A', '--bootclasspath': '-fbootclasspath=', '--classpath': '-fclasspath=', '--config': '--config=',
  '--define-macro': '-D', '--dyld-prefix': '--dyld-prefix=', '--encoding': '-fencoding=', '--extdirs': '-fextdirs=', '--force-link': '-u',
  '--imacros': '-imacros', '--include': '-include', '--include-directory': '-I', '--include-directory-after': '-idirafter',
  '--include-prefix': '-iprefix', '--include-with-prefix': '-iwithprefix', '--include-with-prefix-after': '-iwithprefix',
  '--include-with-prefix-before': '-iwithprefixbefore', '--language': '-x', '--library-directory': '-L', '--mhwdiv': '-mhwdiv=',
  '--no-system-header-prefix': '--no-system-header-prefix=', '--output': '-o', '--output-class-directory': '-foutput-class-dir=',
  '--param': '--param=', '--prefix': '-B', '--print-file-name': '-print-file-name=', '--print-prog-name': '-print-prog-name=',
  '--resource': '-fcompile-resource=', '--rtlib': '-rtlib=', '--specs': '-specs=', '--std': '-std=', '--stdlib': '-stdlib=',
  '--sysroot': '--sysroot=', '--system-header-prefix': '--system-header-prefix=', '--undefine-macro': '-U',
  '-fdebug-compilation-dir': '-fdebug-compilation-dir=', '-fmodule-implementation-of': '-fmodule-name=', '-fnew-alignment': '-fnew-alignment=',
  '-mllvm': '-mllvm=', '-object-file-name': '-object-file-name=', '-resource-dir': '-resource-dir=', '-specs': '-specs=',
  '-target': '--target=', '-working-directory': '-working-directory=',
}));

export const FLAG_ALIASES = new Map(Object.entries({
  '--all-warnings': '-Wall', '--assemble': '-S', '--comments': '-C', '--comments-in-macros': '-CC', '--compile': '-c', '--debug': '-g',
  '--dependencies': '-M', '--extra-warnings': '-W', '--no-line-commands': '-P', '--no-standard-includes': '-nostdinc',
  '--no-standard-libraries': '-nostdlib', '--no-warnings': '-w', '--preprocess': '-E', '--print-missing-file-dependencies': '-MG',
  '--profile': '-p', '--signed-char': '-fsigned-char', '--trace-includes': '-H', '--unsigned-char': '-funsigned-char',
  '--user-dependencies': '-MM', '--verbose': '-v', '--write-dependencies': '-MD', '--write-user-dependencies': '-MMD',
}));

/** Options that take one dash or two. Here it is one. */
const EITHER_DASH = new RegExp(`^--((?:${[
  'ansi', 'combine', 'coverage', 'help', 'no-integrated-cpp', 'no-pedantic', 'pass-exit-codes', 'pedantic', 'pedantic-errors', 'pipe',
  'print-[a-z-]+', 'relocatable-pch', 'rtlib', 'save-stats', 'save-temps', 'shared', 'specs', 'static', 'std',
  'stdlib', 'traditional', 'traditional-cpp', 'trigraphs', 'unwindlib', 'via-file-asm',
].join('|')})(?:=.*)?)$`, 's');

/**
 * Flags that are another flag, with its usual argument where that one has an
 * argument. gcc-13 reads them the same way, where it has them.
 */
export const SAME_FLAG = new Map(Object.entries({
  '-W': '-Wextra', '-fcf-protection': '-fcf-protection=full', '-flto': '-flto=full', '-flto=auto': '-flto=full', '-flto=jobserver': '-flto=full',
  '-fsanitize-recover': '-fsanitize-recover=all', '-fno-sanitize-recover': '-fno-sanitize-recover=all',
  '-fsanitize-trap': '-fsanitize-trap=all', '-fno-sanitize-trap': '-fno-sanitize-trap=all',
  '-fsanitize-undefined-trap-on-error': '-fsanitize-trap=undefined', '-fno-sanitize-undefined-trap-on-error': '-fno-sanitize-trap=undefined',
  '-fno-sanitize-blacklist': '-fno-sanitize-ignorelist', '-fsanitize-memory-track-origins': '-fsanitize-memory-track-origins=2',
  '-shared-libasan': '-shared-libsan', '-integrated-as': '-fintegrated-as', '-no-integrated-as': '-fno-integrated-as',
  '-Qy': '-fident', '-Qn': '-fno-ident', '-EB': '-mbig-endian', '-EL': '-mlittle-endian', '-trigraphs': '-ftrigraphs', '-dA': '-fverbose-asm',
  '-g1': '-gline-tables-only', '-gmlt': '-gline-tables-only', '-gz': '-gz=zlib', '-grecord-gcc-switches': '-grecord-command-line',
  '-gno-record-gcc-switches': '-gno-record-command-line', '-frecord-gcc-switches': '-frecord-command-line', '-fno-record-gcc-switches': '-fno-record-command-line',
  '-flimit-debug-info': '-fno-standalone-debug', '-fno-limit-debug-info': '-fstandalone-debug',
  '-fprofile-use': '-fprofile-instr-use', '-fno-profile-use': '-fno-profile-instr-use', '-fauto-profile': '-fprofile-sample-use',
  '-fno-auto-profile': '-fno-profile-sample-use', '-fauto-profile-accurate': '-fprofile-sample-accurate', '-fno-auto-profile-accurate': '-fno-profile-sample-accurate',
  '-ftree-vectorize': '-fvectorize', '-fno-tree-vectorize': '-fno-vectorize', '-ftree-slp-vectorize': '-fslp-vectorize', '-fno-tree-slp-vectorize': '-fno-slp-vectorize',
  '-faligned-new': '-faligned-allocation', '-fno-aligned-new': '-fno-aligned-allocation', '-fexperimental-isel': '-fglobal-isel', '-fno-experimental-isel': '-fno-global-isel',
  '-fhonor-infinites': '-fhonor-infinities', '-fno-honor-infinites': '-fno-honor-infinities', '-flax-vector-conversions': '-flax-vector-conversions=integer',
  '-fno-lax-vector-conversions': '-flax-vector-conversions=none', '-fmodule-maps': '-fimplicit-module-maps', '-fno-module-maps': '-fno-implicit-module-maps',
  '-fembed-bitcode': '-fembed-bitcode=all', '-fembed-bitcode-marker': '-fembed-bitcode=marker', '-findirect-virtual-calls': '-fapple-kext', '-fterminated-vtables': '-fapple-kext',
  '-fdiagnostics-color': '-fcolor-diagnostics', '-fno-diagnostics-color': '-fno-color-diagnostics', '-fcrash-diagnostics': '-fcrash-diagnostics=compiler',
  '-fno-crash-diagnostics': '-gen-reproducer=off', '-gen-reproducer': '-gen-reproducer=always', '-save-stats': '-save-stats=cwd', '-save-temps': '-save-temps=cwd',
  '-whyload': '-why_load',
}));

/** The options whose joined value stands behind another name as well. */
const JOINED_ALIASES = new Map(Object.entries({
  '-fsanitize-blacklist=': '-fsanitize-ignorelist=', '-fauto-profile=': '-fprofile-sample-use=', '-ftemplate-depth-': '-ftemplate-depth=',
  '-Wlarger-than-': '-Wlarger-than=', '-G=': '-G', '-objcmt-whitelist-dir-path=': '-objcmt-allowlist-dir-path=', '-objcmt-white-list-dir-path=': '-objcmt-allowlist-dir-path=',
}));

/**
 * The other options whose value is the next token, for this file alone: a value
 * read as an option would make `-c` out of the value of another one.
 */
export const OTHER_SEPARATE = new Set([
  '--analyzer-output', '--emit-symbol-graph=', '--for-linker', '--serialize-diagnostics', '-Xmicrosoft-visualc-tools-root', '-Xmicrosoft-visualc-tools-version',
  '-Xmicrosoft-windows-sdk-root', '-Xmicrosoft-windows-sdk-version', '-Zlinker-input', '-arch_only', '-arcmt-migrate-report-output',
  '-ccc-arcmt-migrate', '-ccc-gcc-name', '-ccc-install-dir', '-ccc-objcmt-migrate', '-darwin-target-variant',
  '-darwin-target-variant-triple', '-dependency-dot', '-dumpbase', '-dumpbase-ext', '-dumpdir', '-exported_symbols_list',
  '-fexperimental-openacc-macro-override', '-fmodules-user-build-path', '-force_load', '-ftrapv-handler', '-gen-cdb-fragment-path',
  '-hlsl-entry', '-image_base', '-imultilib', '-init', '-interface-stub-version=', '-lazy_framework', '-lazy_library', '-meabi', '-mmlir',
  '-module-dependency-dir', '-mthread-model', '-multiply_defined', '-multiply_defined_unused', '-read_only_relocs', '-seg_addr_table',
  '-seg_addr_table_filename', '-segs_read_only_addr', '-segs_read_write_addr', '-umbrella', '-unexported_symbols_list',
  '-weak_framework', '-weak_reference_mismatches', '-wrapper',
]);

/**
 * gcc takes a long option cut short while no other begins so, with its value as the
 * next token: `--def X`, `--un X` (gcc 10 to 14). clang refuses these.
 */
const uncut = (tok) => (/^--(?:def|un)/.test(tok) ? ['--define-macro', '--undefine-macro'].find((n) => n.startsWith(tok)) : null) ?? tok;

const takesValue = (tok) => SEPARATE_VALUE_FLAGS.has(tok) || JOINED_OR_SEPARATE.has(tok) || VALUED_ALIASES.has(uncut(tok)) || OTHER_SEPARATE.has(tok);

// Hands its value to another tool or to another compile than the one for this
// target. `-Xarch_host` hands it to this one, in its place (measured).
const ELSEWHERE = /^-X(?:arch_(?!host$)|openmp-target|offload-linker|cuda-|assembler$)/;
// What this carries is read under `--analyze` alone, which makes no code.
const TO_THE_ANALYZER = '-Xanalyzer ';

/** One option in the spelling used here. An option of its own spelling comes back as it is. */
export function canonicalOption(tok, value) {
  if (value !== undefined) {
    if (VALUED_ALIASES.has(uncut(tok))) return VALUED_ALIASES.get(uncut(tok)) + value;
    return JOINED_OR_SEPARATE.has(tok) ? tok + value : `${tok} ${value}`;
  }
  const level = optLevel(tok);
  if (level !== null) return level;
  const [, name, given] = /^(--[^=]+)=(.*)$/s.exec(tok) ?? [];
  if (VALUED_ALIASES.has(name)) return VALUED_ALIASES.get(name) + given;
  if (name === '--debug') return '-g';
  for (const [other, own] of JOINED_ALIASES) if (tok.startsWith(other)) return own + tok.slice(other.length);
  const warning = /^--warn-=?(.*)$/s.exec(tok);
  const either = EITHER_DASH.exec(tok);
  const short = FLAG_ALIASES.get(tok) ?? (warning ? `-W${warning[1]}` : either ? `-${either[1]}`
    : /^--(?:include|imacros)./.test(tok) ? tok.slice(1) : tok);
  return SAME_FLAG.get(short) ?? short;
}

/** The options in a list of tokens that all go to one reader, with the value of each joined to it. */
function optionsIn(items) {
  const out = [];
  let ended = false;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    // Behind `--` there are only file names. What the environment appends is kept all the same.
    if (item.text === '--' && item.via === '') { ended = true; continue; }
    if (!/^-./s.test(item.text) || (ended && !item.fromEnv)) continue;
    const before = items[i - 1];
    const elsewhere = item.via === TO_THE_ANALYZER || (before !== undefined && ELSEWHERE.test(before.text));
    if (ELSEWHERE.test(item.text)) continue;
    const next = takesValue(item.text) ? items[i + 1] : undefined;
    if (next !== undefined) i += 1;
    out.push({
      text: canonicalOption(item.text, next?.text),
      written: next === undefined ? item.via + item.text
        : `${item.via}${item.text}${item.via === '-Wp,' ? ',' : ` ${next.via}`}${next.text}`,
      plain: item.via === '',
      fromEnv: item.fromEnv,
      elsewhere,
    });
  }
  return out;
}

// Which reader a token goes to. The compilers put these behind one another:
// first the plain options, then what -Wp, and -Xpreprocessor carry, then what
// -Xclang does, wherever each stands on the line. Measured with -D and -U on
// clang 15 to 20 and gcc 10 to 14: `-Wp,-UX -DX` leaves X undefined.
const reader = ({ via }) => (via === '' ? 0 : via === TO_THE_ANALYZER ? 3 : via.startsWith('-Xclang') ? 2 : 1);

// ── the linker's options ────────────────────────────────────────────────────

/** Driver flags that the linker gets as an option of its own (`-###`, clang-18 and gcc-13). */
const SENT_ON = new Map([['-s', '-s'], ['-r', '-r'], ['-pie', '-pie'], ['-shared', '-shared'], ['-rdynamic', '-export-dynamic'], ['-rpath', '-rpath']]);

/** Linker options that take a value, behind `=` or as the next word (ld.bfd 2.42, gold, lld-18, each where it has the option). */
export const LINKER_VALUED = new Set([
  'audit', 'auxiliary', 'compress-debug-sections', 'defsym', 'depaudit', 'dynamic-linker', 'dynamic-list', 'entry', 'exclude-libs',
  'export-dynamic-symbol', 'filter', 'fini', 'hash-style', 'image-base', 'init', 'just-symbols', 'library', 'library-path', 'Map', 'orphan-handling', 'output',
  'plugin', 'plugin-opt', 'retain-symbols-file', 'rpath', 'rpath-link', 'script', 'section-start', 'soname', 'sort-section', 'sysroot',
  'Tbss', 'Tdata', 'trace-symbol', 'Trodata-segment', 'Ttext', 'Ttext-segment', 'undefined', 'unresolved-symbols', 'version-script', 'wrap',
]);

/** Another name of a linker option. `-R` is `-rpath` for a directory, joined to it or not, and `-I` is not lld's. */
export const LINKER_ALIASES = new Map(Object.entries({
  e: 'entry', E: 'export-dynamic', h: 'soname', I: 'dynamic-linker', n: 'nmagic', N: 'omagic', q: 'emit-relocs', r: 'relocatable', R: 'rpath',
  s: 'strip-all', S: 'strip-debug', u: 'undefined', x: 'discard-all', X: 'discard-locals',
}));
/** These have their value joined to the letter. */
const LINKER_LETTERS = new Map([['library', '-l'], ['library-path', '-L'], ['script', '-T'], ['output', '-o']]);
const LINKER_KEYWORDS = new Map([['--no-undefined', '-zdefs'], ['--allow-multiple-definition', '-zmuldefs']]);

/** What the driver hands to the linker, as linkerBoundTokens() gives it, with the flags of the driver that are the linker's too. */
function linkerTokens(args) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const t = args[i];
    if (t === '--') break; // file names from here on
    const sent = SENT_ON.get(canonicalOption(t));
    const value = takesValue(t) ? args[i + 1] : undefined;
    if (value !== undefined) i += 1;
    if (sent !== undefined || t === '--for-linker') {
      out.push(...[...(sent === undefined ? [] : [sent]), ...(value === undefined ? [] : [value])].flatMap((word) => ['-Xlinker', word]));
    } else if (t.startsWith('--for-linker=')) out.push('-Xlinker', t.slice('--for-linker='.length));
    // `-ufoo`, and gcc's `-zrelro`, which clang refuses.
    else if (/^-(?:z|u(?!n)).+/s.test(t)) out.push('-Xlinker', t.slice(0, 2), '-Xlinker', t.slice(2));
    else if (value === undefined || SEPARATE_VALUE_FLAGS.has(t)) out.push(t, ...(value === undefined ? [] : [value]));
  }
  return linkerBoundTokens(out);
}

/**
 * The linker's options, each in one spelling with its value: `-z relro` is
 * `-zrelro`, `-rpath D`, `--rpath=D` and `-R D` are `--rpath=D`. A long option takes
 * one dash or two, but behind one dash `l`, `L`, `T`, `o` and `z` are letters with a value.
 * An option that lacks its value has `missing` for it.
 */
function linkerOptions(words, missing = '') {
  const out = [];
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    const letter = /^-([lLoz]|T(?!(?:bss|data|text|rodata-segment)(?:-segment)?(?:=|$)))(.*)$/s.exec(word);
    const [, given, joined] = letter ? [] : /^-(R)(.+)$/s.exec(word) ?? /^--?([^-=][^=]*)(?:=(.*))?$/s.exec(word) ?? [];
    const name = LINKER_ALIASES.get(given) ?? given;
    let value = letter ? letter[2] || undefined : joined;
    let written = word;
    if (value === undefined && (letter || LINKER_VALUED.has(name))) {
      value = words[i + 1] ?? missing;
      if (i + 1 < words.length) { i += 1; written += `,${value}`; }
    }
    const text = letter ? `-${letter[1]}${value}` : name === undefined ? word
      : LINKER_LETTERS.has(name) ? LINKER_LETTERS.get(name) + value : `${name.startsWith('T') ? '-' : '--'}${name}${value === undefined ? '' : `=${value}`}`;
    out.push({ text: LINKER_KEYWORDS.get(text) ?? text, written });
  }
  return out;
}

/**
 * The file that the next reader opens for an option `-D@file`, or null. The driver
 * hands these values on as a word of their own, and -cc1 and the linker take such
 * a word for a file of options (measured, clang-18 and gcc-13). `-DX=@file` and
 * `-L@dir` are one word.
 */
const OWN_WORD = /^-(?:[DIUTbuo]$|M[FQT]$|i|cxx-isystem$|vfsoverlay$)/;
function fileInValue(text) {
  const at = text.indexOf('@');
  const name = text.slice(0, Math.max(at, 0));
  return at < text.length - 1 && ((OWN_WORD.test(name) && JOINED_OR_SEPARATE.has(name)) || /^-(?![DUIW]).*=$/s.test(name)) ? text.slice(at) : null;
}
// Of these the linker is the reader. The name of the output goes to whichever runs.
const FOR_THE_LINKER = /^-[Tub]@/;

/**
 * The command line the compiler gets (argv as CCC_OVERRIDE_OPTIONS edits it).
 *
 * @returns {{options: {text: string, written: string, plain: boolean, fromEnv: boolean, elsewhere: boolean}[],
 *   linker: {text: string, written: string}[], files: string[], linkerFiles: string[]}}
 *   `options` in the order in which they take effect; `plain` for one the driver
 *   itself reads, `elsewhere` for one that this compile does not. `files` and
 *   `linkerFiles` are the `@file` arguments that -cc1 and the linker open for
 *   themselves, where there is such a file.
 */
export function readLine(normalised, env = {}) {
  const override = parseOverrideEnv(env.CCC_OVERRIDE_OPTIONS);
  const parts = [[override.prepend, true], [normalised.argv ?? [], false], [override.append, true]];
  const items = parts.flatMap(([args, fromEnv]) => compilerBoundTokens(args).map((t) => ({ ...t, fromEnv })));
  const forLinker = parts.flatMap(([args]) => linkerTokens(args));
  const options = [0, 1, 2, 3].flatMap((r) => optionsIn(items.filter((t) => reader(t) === r)));
  // One that stands on the line itself has been expanded, or is VG-CFG-006.
  const handedOn = (tokens) => tokens.filter((t) => t.via !== '' && t.via !== TO_THE_ANALYZER && /^@./.test(t.text)).map((t) => t.text);
  const inValues = (wanted) => options.filter((o) => o.plain && !o.elsewhere && wanted(o.text)).map((o) => fileInValue(o.text)).filter((f) => f !== null);
  return {
    options,
    linker: linkerOptions(forLinker.map((t) => t.text)),
    files: [...handedOn(items), ...inValues((text) => !FOR_THE_LINKER.test(text))],
    linkerFiles: [...new Set([...handedOn(forLinker), ...inValues((text) => FOR_THE_LINKER.test(text) || text.startsWith('-o@'))])],
  };
}

// The name in a definition stands behind white space and comments, and ends where
// the identifier does: `-D ' X'`, `-D/**/X` and `-D'X(a)=a'` define X (measured).
const MACRO = /^-([DU])(?:\s|\/\*(?:[^*]|\*(?!\/))*\*\/)*([A-Za-z_$][\w$]*)([^]*)$/;

/**
 * What a `-D` or `-U` does, or null for another option. `-DX` and `-DX=1` are one
 * definition; `bare` tells them apart where a pattern may mean any value.
 */
export function macroOf(text) {
  const [, letter, name, rest] = MACRO.exec(text) ?? [];
  if (name === undefined) return null;
  return { defines: letter === 'D', name, value: letter === 'U' ? null : rest === '' ? '1' : rest.replace(/^=/, ''), bare: rest === '' };
}

export const sameMacro = (a, b) => a.name === b.name && a.defines === b.defines && a.value === b.value;

/** Every `-D` and `-U` of `name` on the line, in the order the preprocessor reads them. */
export function macroEvents(line, name) {
  return line.options.map((o) => ({ ...o, macro: macroOf(o.text) })).filter((o) => o.macro?.name === name);
}

const HANDS_ON = /^(?:-Xclang|-Xpreprocessor|-Xlinker|--for-linker)$/;
const LINKER_IS_ASKED = /^-(?:Wl,|Xlinker |-for-linker|[zlLT]|[eu] |rpath |u(?!n)|(?:s|r|pie|shared|rdynamic|static)\*?$)/;

/**
 * A pattern of a policy, read as the options it names.
 *
 * It may be written in any spelling a command line has: `-D NDEBUG`,
 * `--std=c11`, `-Xclang -load`, `-Wl,-z,relro`.
 *
 * @returns {{options: object[], text: string|null, macros: object[]|null, linker: object[]|null, several: boolean}}
 *   `options` are what it names and `text` is the one option, if it is one. `macros`
 *   is what a pattern of -D and -U alone leaves, the last for each name:
 *   `-Wp,-UX,-DX=3` asks for `-DX=3`. `linker` holds the options of a pattern that is
 *   the linker's. `several` says that it names more than one thing, which no
 *   option of a line can match.
 */
export function readPattern(pattern) {
  const all = String(pattern).trim().split(/\s+/);
  const [first, ...rest] = all;
  const words = rest.length === 0 || HANDS_ON.test(first) || (!takesValue(first) && all.every((w) => w.startsWith('-'))) ? all
    : takesValue(first) ? [first, String(pattern).trim().slice(first.length).trim()] : [pattern];
  const { options } = readLine({ argv: words });
  // `-Wl,-rpath` alone is that option with any value.
  const named = options.length > 0 && options.every((o) => LINKER_IS_ASKED.test(o.text)) ? linkerOptions(linkerTokens(words).map((t) => t.text), '*') : [];
  const linker = named.length > 0 && named[0].text !== '*' ? named : null;
  // Behind `=` or `*` any value is meant, and that is matched as text.
  const read = /[=*]$/.test(pattern) ? [null] : options.map((o) => macroOf(o.text));
  const macros = read.length > 0 && !read.includes(null) ? [...new Map(read.map((m) => [m.name, m])).values()] : null;
  return {
    options,
    text: options.length === 1 ? options[0].text : null,
    macros,
    linker,
    several: rest.length > 0 && (linker ?? options).length > 1 && macros?.length !== 1,
  };
}
