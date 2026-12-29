// Plugin integrity check.
//
// Decides whether the plugins a compilation asked to load are ones the policy
// authorises, and records the pass pipeline that actually ran.
//
// Every non-obvious decision in here traces to a measurement, most of them in
// ~/vg-lab/plugin-integrity/probe.md. The six that shape the whole design:
//
//   * Loading is checked from the *command line*, not from whether clang
//     accepted the plugin. All three load spellings dlopen the object and run
//     its constructors, and -fpass-plugin= does so even on the path where it
//     then rejects the file as "entry point not found". By the time there is a
//     diagnostic, the code has run. (probe.md section 4b)
//
//   * -fpass-plugin= and -fplugin= are different slots. An LLVM pass plugin
//     handed to -fplugin= exits 0, prints nothing and does nothing, so a
//     checker that knows only one flag reports a clean build. (section 4)
//
//   * -mllvm -print-pipeline-passes works through the driver, but it
//     short-circuits codegen: the compiler exits 0 and writes a zero-byte
//     object. It can never be added to the build being checked. The pipeline
//     is captured by a separate shadow invocation with its output in a private
//     directory that is deleted. (section 3)
//
//   * A plugin can be loaded with nothing in argv at all, via
//     CCC_OVERRIDE_OPTIONS. That is why this function takes env. (section 5b)
//
//   * The linker loads plugins too. `-Wl,--load-pass-plugin=` and
//     `-Wl,-mllvm,-load=` run in lld, `-Wl,-plugin` runs in GNU ld and gold, and
//     none of them is a flag the compiler itself acts on. For gold, a linker
//     script can hold the same options.
//
//   * argv plus the environment is still not the whole command line: a config
//     file can add any of the above. `clang -###` prints the commands clang would
//     run and runs none of them, so it is read as a second source.
//
//   * Which token is the value of which option is the tools' business, and they
//     disagree. So no scan here steps over a token: each one is read where it
//     stands. A load reported that would not have run is a line to look at; a load
//     stepped over is a plugin that ran unseen.
//
// The contract is compiler/schema/interfaces.md. In particular: an observation
// that could not be made is never reported as an observation that came back
// clean. `complete: false` is the only honest answer to "the pipeline could not
// be captured", and callers turn it into exit 3.

import { createHash, randomBytes } from 'node:crypto';
import { constants as FS, createReadStream, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { access, mkdir, realpath, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { expandResponseFiles, normalise, parseOverrideEnv } from '../lib/cmdline.mjs';
import { nothingRuns, runsPipeline, splitSources } from '../lib/effective-jobs.mjs';
import { atOrAboveThreshold } from '../lib/findings.mjs';
import {
  TO_LLD_LINK, classifyLink, compilerBoundTokens, isFile, linkerBoundTokens, linksForWindows, programKind,
} from '../lib/link-inputs.mjs';
import { pathAt } from '../lib/paths.mjs';
import { asksWhere, directoryOf, mayMove, movesSomething, readDirectories } from '../lib/working-directory.mjs';

// ---------------------------------------------------------------------------
// Finding construction
// ---------------------------------------------------------------------------

const SEVERITY = {
  'VG-PLG-001': 'high',
  // A listed-by-nobody plugin ran inside the compiler. The schema is explicit
  // that this is a finding "whatever its digest".
  'VG-PLG-002': 'high',
  // Worse than 002: the policy vouches for this name, and the bytes behind the
  // name are not the bytes that were vouched for.
  'VG-PLG-003': 'critical',
  'VG-PLG-004': 'medium',
};

const TITLE = {
  'VG-PLG-001': 'A plugin was loaded that could not be resolved',
  'VG-PLG-002': 'A plugin was loaded that the policy does not list',
  'VG-PLG-003': 'A listed plugin was loaded with unexpected contents',
  'VG-PLG-004': 'The pass pipeline differs from the one the policy allows',
};

function finding(id, detail, where) {
  return {
    id,
    severity: SEVERITY[id],
    title: TITLE[id],
    detail,
    where: { kind: 'invocation', path: where.path ?? null, unit: null, pass: where.pass ?? null },
  };
}

// interfaces.md section 5: absolute paths must not appear in a record. Paths
// inside the working tree become relative; anything outside it is reduced to
// its basename, which is also the only part the policy matches on. The full
// path is deliberately dropped rather than emitted. `from` is where a relative `p`
// starts, when that is not the working tree itself.
function recordPath(p, cwd, from = cwd) {
  if (p == null) return null;
  const abs = isAbsolute(p) ? p : resolve(from, p);
  const rel = relative(cwd, abs);
  if (rel && !/^\.\.(?:[\\/]|$)/.test(rel)) return rel.split('\\').join('/');
  return basename(abs);
}

/** A tool's own message, with every absolute path in it cut down to its last part. */
const withoutPaths = (text) => text.replace(/(^|[\s'"(=:,[])(?:[A-Za-z]:)?[\\/](?:[^\s'":(),]*[\\/])*/g, '$1');

// ---------------------------------------------------------------------------
// Command-line parsing
// ---------------------------------------------------------------------------

// Measured spellings (probe.md section 5). The space-separated form
// `-fpass-plugin PATH` is rejected by the driver as an unknown argument, so it
// is not accepted here either -- treating it as a load would invent a finding
// for a command line that cannot compile.
const PASS_PLUGIN_EQ = '-fpass-plugin=';
const FRONTEND_PLUGIN_EQ = '-fplugin=';

// A load is { slot, spec, spelling, origin }.
//   slot: 'pass' | 'frontend' | 'linker'  -- which policy list governs it;
//   'linker' (a GNU linker plugin) is governed by none, so it is never listed

/** Expand `@file` among `tokens`. What cannot be read is collected with the reason, never skipped. */
function expandTokens(tokens, cwd, unreadable) {
  const r = expandResponseFiles(tokens, { cwd });
  for (const note of r.notes) unreadable.set(note.file, note.detail);
  return r.argv;
}

// The linkers and -cc1 read `@file` themselves, so a token the driver forwarded
// as `-Wl,@x` or `-Wp,@x` can still hide a load. An empty token goes, because LLVM
// drops one it finds in such a file: `-mllvm "" -load=P` there loads P (measured).
function expandItems(items, cwd, unreadable) {
  return items
    .flatMap((item) => (item.text.startsWith('@')
      ? expandTokens([item.text], cwd, unreadable).map((text) => ({ text, via: `${item.via}@file ` }))
      : [item]))
    .filter((item) => item.text !== '');
}

/**
 * The loads the compiler itself performs. `-Xclang -load -Xclang P`, and the same
 * with a bare P, arrive here unwrapped as `-load P`. `-fplugin-arg-<name>-<arg>`
 * is a sibling flag that carries no path.
 */
function scanCompilerItems(items, origin) {
  const loads = [];
  items.forEach(({ text: t, via }, i) => {
    const push = (slot, spec, name) => loads.push({ slot, spec, spelling: via + name, origin });
    if (t.startsWith(PASS_PLUGIN_EQ)) push('pass', t.slice(PASS_PLUGIN_EQ.length), PASS_PLUGIN_EQ);
    else if (t.startsWith(FRONTEND_PLUGIN_EQ)) push('frontend', t.slice(FRONTEND_PLUGIN_EQ.length), FRONTEND_PLUGIN_EQ);
    else if (t === '-load' && i + 1 < items.length) push('frontend', items[i + 1].text, '-load');
  });
  return loads;
}

// The linker's spellings, each measured on clang-18 with a plugin whose
// constructor writes a marker file:
//
//   --load-pass-plugin=P, --load-pass-plugin P     lld, two dashes only
//   -mllvm -load=P, -mllvm=-load=P                 lld
//   -mllvm -load -mllvm P                          lld for wasm, MinGW and Windows
//   -plugin-opt=-load=P, -plugin-opt -load=P       lld
//   -mllvm:-load=P, /mllvm:-load=P                 lld-link, in any case, also -?mllvm:
//   -Xlink=-mllvm:-load=P                          ld.lld for a MinGW target
//   -plugin P, -plugin=P                           GNU ld, gold
//
// All but the first and the lld-link forms take one dash or two, and so does
// -load. gold takes any number in front of -plugin. With one dash,
// -load-pass-plugin=P is `-l oad-pass-plugin=P` and the link fails, so that is not a
// load.
//
// The values of every -mllvm are read as one command line, wherever they stand,
// with an @file among them expanded: so do the linkers for wasm, MinGW and
// Windows. The ones for ELF and Mach-O read each value alone and fail on a `-load`
// without its path, which is reported here all the same.
//
// lld accepts --load-pass-plugin for a link with no bitcode, and -plugin always,
// and executes neither. They are reported all the same: the line asked for the
// load, and which linker answers it is one flag away.
const LINKER_LOAD = /^(--load-pass-plugin|-+mllvm|-+plugin-opt|-+plugin)(?:=(.*))?$/s;
const LLD_LINK_MLLVM = /^[-/]\??mllvm:(.*)$/is;

function scanLinkerItems(tokens, origin, cwd, unreadable) {
  const given = expandItems(tokens, cwd, unreadable).map(({ text, via }) => ({ text: text.replace(TO_LLD_LINK, ''), via }));
  const items = expandItems(given, cwd, unreadable);
  const loads = [];
  const llvm = [];
  items.forEach(({ text: t, via }, i) => {
    const windows = LLD_LINK_MLLVM.exec(t);
    const option = windows ? [t, '-mllvm', windows[1]] : LINKER_LOAD.exec(t);
    const value = option?.[2] ?? items[i + 1]?.text;
    if (!option || value === undefined) return;
    const push = (slot, spec, name) => loads.push({ slot, spec, spelling: via + name, origin });
    const name = option[1].replace(/^-+/, '');
    if (name === 'load-pass-plugin') push('pass', value, `--${name}${option[2] === undefined ? '' : '='}`);
    else if (name === 'plugin') push('linker', value, '-plugin');
    else llvm.push(...expandItems([{ text: value, via: `${via}-${name} ` }], cwd, unreadable));
  });
  llvm.forEach(({ text, via }, i) => {
    const load = /^--?load(?:=(.*))?$/s.exec(text);
    if (load) loads.push({ slot: 'pass', spec: load[1] ?? llvm[i + 1]?.text ?? '', spelling: `${via}-load=`, origin });
  });
  return loads;
}

/** Every load a list of DRIVER arguments asks for, compiler and linker both. */
function scanDriverTokens(tokens, origin, cwd, unreadable) {
  return [
    ...scanCompilerItems(expandItems(compilerBoundTokens(tokens), cwd, unreadable), origin),
    ...scanLinkerItems(linkerBoundTokens(tokens), origin, cwd, unreadable),
  ];
}

// ---------------------------------------------------------------------------
// Digests
// ---------------------------------------------------------------------------

async function sha256File(path) {
  return new Promise((res, rej) => {
    const h = createHash('sha256');
    const s = createReadStream(path);
    s.on('error', rej);
    s.on('data', (d) => h.update(d));
    s.on('end', () => res(h.digest('hex')));
  });
}

// ---------------------------------------------------------------------------
// Pipeline capture
// ---------------------------------------------------------------------------

// Split a printed pipeline into its top-level elements. Nesting matters:
// `function<eager-inv>(a,b)` is one element, and splitting naively on commas
// turns it into three that match nothing.
function splitPipeline(text) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of text.trim()) {
    if (ch === '(' || ch === '<') depth++;
    else if (ch === ')' || ch === '>') depth--;
    if (ch === ',' && depth === 0) { if (cur.trim()) out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

// Synchronous, because no run here starts before the one before it has ended. The
// first asynchronous one costs node about 10 ms more (measured), on every
// invocation of the driver.
function run(file, args, cwd, env) {
  const r = spawnSync(file, args, {
    cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    code: r.status ?? -1,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    failed: Boolean(r.error) || r.status !== 0,
  };
}

// ---------------------------------------------------------------------------
// The effective command line
// ---------------------------------------------------------------------------

const ORIGIN_EFFECTIVE = 'effective-command';
const ORIGIN_SCRIPT = 'linker-script';

// One command from `clang -###`: space-separated tokens, each in double quotes,
// with a backslash before `"`, `\` and `$` and before nothing else. A newline
// inside an argument is printed as it is, so this reads tokens and not lines.
// Anything else is not a line this can vouch for.
function parseQuotedCommand(text, at) {
  const tokens = [];
  let i = at;
  while (i < text.length && text[i] !== '\n') {
    if (text[i] !== ' ' || text[i + 1] !== '"') return null;
    i += 2;
    let cur = '';
    for (;;) {
      if (i >= text.length) return null;
      const ch = text[i];
      if (ch === '"') { i += 1; break; }
      if (ch === '\\') {
        const escaped = text[i + 1];
        if (escaped !== '"' && escaped !== '\\' && escaped !== '$') return null;
        cur += escaped;
        i += 2;
        continue;
      }
      cur += ch;
      i += 1;
    }
    tokens.push(cur);
  }
  return { tokens, end: i };
}

/** The commands in `clang -###` output, and whether every one could be read. */
export function parseEffectiveCommands(text) {
  const commands = [];
  let malformed = false;
  let i = 0;
  while (i < text.length) {
    if (text.startsWith(' "', i)) {
      const c = parseQuotedCommand(text, i);
      if (c !== null) { commands.push(c.tokens); i = c.end + 1; continue; }
      malformed = true;
    }
    const nl = text.indexOf('\n', i);
    i = nl < 0 ? text.length : nl + 1;
  }
  return { commands, malformed };
}

const valueOf = (command, option) => (command.includes(option) ? command[command.indexOf(option) + 1] ?? null : null);
const isCc1 = (tokens) => tokens[1] === '-cc1' || tokens[1] === '-cc1as';

/**
 * Ask the compiler which commands this line amounts to. `-###` runs none of
 * them, and it applies what argv does not show: config files named or default,
 * and the environment's edits.
 *
 * Those edits can take `-###` away again, and then this would be the build itself,
 * run before the decision and with the caller's own `-o`. So the last edit puts it
 * back, at the front, where nothing before it can take it as a value. Appended, it
 * can be: `x-### +-o +-###` ran the build (measured). It is also in argv, for a
 * compiler that does not read the variable, and there twice, so that `X-###`,
 * which deletes the token after its match as well, deletes no token of the caller's.
 */
function effectiveCommands({ argv, env, cwd }) {
  if (!argv[0]) return { failed: true, malformed: false, commands: [] };
  const r = run(argv[0], ['-###', '-###', ...argv.slice(1)], cwd, {
    ...env, CCC_OVERRIDE_OPTIONS: `${env.CCC_OVERRIDE_OPTIONS ?? ''} ^-###`,
  });
  const read = parseEffectiveCommands(r.stderr);
  // Bytes that are no UTF-8 have become this character, so a path that holds it is
  // not the one the tools get.
  const garbled = read.commands.some((c) => c.some((t) => t.includes('\uFFFD')));
  // A default config file is on no command line, but clang names each one it reads.
  const configured = /^Configuration file: /m.test(r.stderr);
  return { failed: r.failed, commands: read.commands, malformed: read.malformed || garbled, configured };
}

/**
 * Where the names on the line start from, or null when the compiler does not say. See
 * lib/working-directory.mjs. Asked with one more `-###`, and only when a printed command
 * shows that something moves. Where the printed commands cannot show it, the option can
 * be on the line, or in a config file, or be made by an `s/…/…/` of the environment. An
 * `@file` can be standard input, which `-###` does not get and the build does.
 */
function directoriesOf({ line, hasResponseFile, override, env, shadowEnv, effective, cwd }) {
  const shown = effective.failed || effective.malformed ? null : movesSomething(effective.commands, cwd);
  const moves = shown === null
    ? effective.configured || mayMove(line) || /(?:^#?|\s)s\//.test(env.CCC_OVERRIDE_OPTIONS ?? '')
    : shown || (hasResponseFile && mayMove(line));
  if (!moves) return { dir: cwd, files: cwd };
  // The question would be about a line without the edit, and the edit can be of this option.
  if (override.opaque) return null;
  const output = `vg-${randomBytes(8).toString('hex')}`;
  const { sources } = normalise(line.slice(1));
  for (const extra of asksWhere(output)) {
    const r = run(line[0], ['-###', ...shadowArgs(line, null, sources, output, extra)], cwd, shadowEnv);
    const { commands, malformed } = parseEffectiveCommands(r.stderr);
    const said = r.failed || malformed ? null : readDirectories({ commands, output, cwd });
    if (said !== null) return said;
  }
  return null;
}

function scanEffectiveCommand(tokens, cwd, unreadable) {
  if (isCc1(tokens)) {
    return scanCompilerItems(expandItems(tokens.slice(1).map((text) => ({ text, via: '' })), cwd, unreadable), ORIGIN_EFFECTIVE);
  }
  // Not linkerBoundTokens: this already is the linker's own list. A target with
  // no linker of its own goes through gcc, which keeps the driver's spellings.
  const items = tokens.slice(1).filter((t) => t !== '-Xlinker')
    .flatMap((t) => (t.startsWith('-Wl,') ? t.slice(4).split(',').filter(Boolean) : [t]))
    .map((text) => ({ text, via: '' }));
  return scanLinkerItems(items, ORIGIN_EFFECTIVE, cwd, unreadable);
}

/**
 * The directory the compiler was installed in, symlinks resolved: the parent of
 * the `bin` that holds the real binary.
 */
async function toolchainPrefix(compiler, env, cwd) {
  const candidates = /[\\/]/.test(compiler)
    ? [pathAt(cwd, compiler)]
    : String(env.PATH ?? '').split(delimiter).filter(Boolean).map((d) => pathAt(pathAt(cwd, d), compiler));
  for (const c of candidates) {
    try { return dirname(dirname(await realpath(c))); } catch { /* not in this directory */ }
  }
  return null;
}

/**
 * clang adds `-plugin <llvm>/lib/LLVMgold.so` by itself when it links LTO with
 * GNU ld or gold. That is the toolchain's own file, and the only linker plugin
 * nobody asked for.
 */
async function isToolchainGoldPlugin(load, abs, { compiler, env, cwd }) {
  if (load.slot !== 'linker' || load.origin !== ORIGIN_EFFECTIVE || basename(abs) !== 'LLVMgold.so') return false;
  const prefix = await toolchainPrefix(compiler, env, cwd);
  if (prefix === null) return false;
  try {
    return /^lib[^/]*\/LLVMgold\.so$/.test(relative(prefix, await realpath(abs)).split('\\').join('/'));
  } catch {
    return false;
  }
}

// Build the shadow command line for ONE source file. Four edits, each of them
// load-bearing for a reason that was measured rather than assumed:
//
//   - every -o is dropped and replaced with one in a private directory. The
//     capture flag writes a zero-byte object, so it must never be allowed to land
//     on a real build output. (probe.md section 3) /dev/null is no substitute:
//     clang names its side files after the output, so -gsplit-dwarf asked for
//     /dev/null.dwo, which fails for an ordinary user and leaves a file in /dev
//     for root.
//
//   - the flags that name a side file themselves, or put it in the working
//     directory, are dropped. They choose no pass. The rest of what a compile
//     writes goes where the output goes, and is deleted with it.
//
//   - the other source files are dropped, so exactly one TU is compiled. This
//     is not tidiness: `-c a.c b.c -o x.o` is rejected outright with
//     "cannot specify -o when generating multiple output files", and leaving
//     the -o off instead would write zero-byte a.o and b.o into the working
//     directory — destroying the very build outputs being checked. Compiling
//     one unit per shadow run avoids both, and is also the only way to attribute
//     a pipeline to a source file, since the pass-manager stream never names
//     one. (probe.md sections 2 and 3)
//
//   - -c is forced, so the shadow run stops before the link. That leaves the
//     linker's flags unused, and under -Werror an unused flag is an error, so
//     -Qunused-arguments goes with it.
const NAMES_AN_OUTPUT = new RegExp(`^(?:${[
  // `-O1` and `-Os` are capital-O; the only lowercase `-o…` flags in clang are
  // debug-info cosmetics whose absence cannot change which passes run.
  '-o.+', '--output=.*', '-M[FJ].+', '-Wp,-MM?D,.*', '-foptimization-record-file=.*', '-ftime-trace=.*',
  '--?save-(?:temps|stats).*', '-fmodule-output=.*', '-fproc-stat-report=.*',
].join('|')})$`, 's');
const NAMES_AN_OUTPUT_NEXT = new Set([
  '-o', '--output', '-MF', '-MJ', '-dumpdir', '-serialize-diagnostics', '--serialize-diagnostics', '-index-store-path',
  '-gen-cdb-fragment-path',
]);

const PRINT_PIPELINE = ['-mllvm', '-print-pipeline-passes'];

function shadowArgs(line, keepSource, allSources, output, extra = []) {
  const others = new Set(allSources.filter((s) => s !== keepSource));
  const out = [];
  for (let i = 1; i < line.length; i++) {
    const t = line[i];
    if (NAMES_AN_OUTPUT_NEXT.has(t)) { i++; continue; }
    if (NAMES_AN_OUTPUT.test(t) || others.has(t)) continue;
    out.push(t);
  }
  // Last, because the last -o wins, but in front of a `--`: behind one, these
  // would be the names of input files.
  const end = out.includes('--') ? out.indexOf('--') : out.length;
  out.splice(end, 0, '-c', '-Qunused-arguments', ...extra, '-o', output);
  return out;
}

/** What `use` makes of a private directory, which is deleted behind it. `failed` gets the reason there is none. */
function inPrivateDirectory(use, failed) {
  let dir;
  try {
    dir = mkdtempSync(join(tmpdir(), 'vg-shadow-'));
  } catch (err) {
    return failed(`the shadow compile has no private directory to write to (${err?.code ?? 'mkdtemp failed'})`);
  }
  try {
    return use(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function capturePipeline({ line, env, cwd, link, commands, blocked, idle, named }) {
  const unavailable = (reason, applicable = true) => ({
    available: false, applicable, method: null, reason,
    units: [], unitCount: 0, passes: [], raw: null,
  });

  const compiler = line[0];
  if (!compiler) return unavailable('argv carried no compiler to invoke');
  if (idle !== null) return unavailable(idle, false);

  const allSources = normalise(line.slice(1)).sources;
  const split = commands === null ? { optimised: allSources, unnamed: [] } : splitSources(allSources, commands);
  if (split.unnamed.length > 0) {
    return unavailable(`the compiler reports a compilation the command line does not show: ${split.unnamed.join(', ')}`);
  }
  const sources = split.optimised;
  if (sources.length === 0) {
    // "There is no pipeline" and "the pipeline was not captured" are different
    // answers. A link is told apart by the content of its inputs, and a line that
    // neither compiles nor links by the commands the compiler lists for it.
    if (commands !== null && commands.some(runsPipeline)) return unavailable('the compiler reports a compilation the command line does not show');
    if (commands !== null && !link.links) return unavailable('no command the compiler reports for this line runs the optimiser', false);
    if (link.kind === 'native-objects') return unavailable(link.reason, false);
    if (link.kind === 'lto') return unavailable(`the pass pipeline the linker runs is not read here: ${link.reason}`);
    return unavailable(`the invocation has no recognisable source input, so there is no pipeline to capture (${link.reason})`);
  }
  if (blocked !== null) return unavailable(`the shadow compile was not run, because ${blocked}`);

  return inPrivateDirectory(
    (dir) => captureUnits({ line, env, cwd, sources, allSources, output: join(dir, 'unit.o'), unavailable, named }),
    unavailable,
  );
}

function captureUnits({ line, env, cwd, sources, allSources, output, unavailable, named }) {
  const units = [];
  const failures = [];
  for (const src of sources) {
    const r = run(line[0], shadowArgs(line, src, allSources, output, PRINT_PIPELINE), cwd, env);
    const text = r.stdout.trim();
    if (r.failed || text === '') {
      failures.push(
        `${named(src)} (exit ${r.code}` +
        `${r.stderr.trim() ? ': ' + withoutPaths(r.stderr.trim().split('\n')[0]) : ''})`,
      );
      continue;
    }
    // One complete pipeline per line; one source per shadow run, so one line.
    const raw = text.split('\n').filter((l) => l.trim())[0];
    units.push({ source: named(src), passes: splitPipeline(raw), raw });
  }

  // Partial capture is not capture. If any unit could not be observed, the
  // result is incomplete even though other units succeeded — otherwise a build
  // where the interesting TU failed to probe reports the boring ones as clean.
  if (failures.length > 0) {
    const p = unavailable(
      `the shadow invocation produced no pipeline for ${failures.length} of ` +
      `${sources.length} source input(s): ${failures.join('; ')}`,
    );
    p.units = units;
    p.unitCount = units.length;
    return p;
  }

  return {
    available: true,
    applicable: true,
    method: 'print-pipeline-passes',
    reason: null,
    units,
    unitCount: units.length,
    // Convenience view of the first unit; `units` is the authoritative record.
    // Guarded rather than indexed blindly: an unresolvable plugin makes every
    // shadow run fail, and a checker that throws on the way to reporting that
    // is a checker that reports nothing at all.
    passes: units.length > 0 ? units[0].passes : [],
    raw: units.map((u) => `${u.source}\t${u.raw}`).join('\n'),
  };
}

/**
 * What the linker is handed, from argv and from the commands the compiler
 * reports for it. The second source matters for the same reason it does above:
 * a config file can add an object, a source file or `-flto`. The linker is started
 * in `dir`.
 */
function classifyFromBoth({ argv, dir, env, commands, produced }) {
  if (commands === null) return classifyLink({ argv: argv.slice(1), cwd: dir, env });
  const link = classifyLink({
    argv: argv.slice(1),
    cwd: dir,
    env,
    linkCommands: commands.filter((c) => !isCc1(c)),
    // The linker is also handed what the steps in front of it have not written yet.
    compiled: new Set(commands.filter((c) => isCc1(c) || programKind(c[0]) === 'tool').map((c) => valueOf(c, '-o'))),
    produced,
  });
  if (link.kind !== 'lto' && commands.some((c) => isCc1(c) && c.some((t) => t.startsWith('-flto')))) {
    return { ...link, kind: 'lto', reason: 'the compiler reports that it hands bitcode to the linker' };
  }
  return link;
}

/**
 * The same, with the objects this line has still to compile read as well. lld adds
 * the libraries an object asks for, and one of them can hold bitcode; and with
 * `-Xclang -emit-llvm-bc` the object is bitcode itself. So each source is compiled
 * to the side first. The build that ships stays the caller's own.
 */
function classifyWithObjects({ line, link, blocked, shadowEnv, cwd, opens, named, ...both }) {
  const { sources } = normalise(line.slice(1));
  const cannot = (why) => ({ ...link, kind: 'unknown', reason: `an object can ask the linker for a library, and the objects of this line were not read: ${why}` });
  if (blocked !== null) return cannot(blocked);
  if (link.pending !== sources.length) return cannot('the compiler reports other steps than the command line shows');
  // What comes from a pipe is there once, and the build needs it.
  if (!sources.every((s) => isFile(pathAt(opens(s), s)))) return cannot('a source is not a regular file');
  return inPrivateDirectory((dir) => {
    const produced = [];
    for (const [i, src] of sources.entries()) {
      mkdirSync(join(dir, String(i)));
      const output = join(dir, String(i), `${basename(src)}.o`);
      const r = run(line[0], shadowArgs(line, src, sources, output), cwd, shadowEnv);
      if (r.failed) return cannot(`compiling ${named(src)} to the side ended with exit ${r.code}`);
      produced.push(output);
    }
    return classifyFromBoth({ ...both, produced });
  }, cannot);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * @param {object}   o
 * @param {object}   o.policy  parsed .vgpolicy.json (may be null/partial)
 * @param {string[]} o.argv    the full compiler command line; argv[0] is the compiler.
 *   Best given as the caller wrote it, with any `@file` left in place: it is
 *   expanded here for the scan, and handed unexpanded to `-###`.
 * @param {object}   o.env     environment the compiler would see
 * @param {string}   [o.labDir] where to drop raw capture artefacts; never under compiler/
 * @returns {Promise<{findings: object[], pipeline: object, complete: boolean, reasons: string[], effective: object,
 *            workingDirectory: {dir: string, of: (name: string, asWritten?: boolean) => string}|null}>}
 *   `reasons` says why `complete` is false, one line each, and is empty when it is true.
 *   `effective` says whether the `-###` reading was available.
 *   `workingDirectory` is null when nothing on the line moves its names. Otherwise `dir` is
 *   where the compiler works, and `of(name)` the directory a name on the line starts from.
 *   `of(name, true)` is the same directory by the name the line has for it.
 */
export async function checkPlugins({ policy, argv, env, labDir }) {
  const findings = [];
  const reasons = new Set();

  const cwd = process.cwd();
  const callerArgv = Array.isArray(argv) ? argv.map(String) : [];
  env = env && typeof env === 'object' ? env : {};

  const unreadable = new Map();
  argv = [...callerArgv.slice(0, 1), ...expandTokens(callerArgv.slice(1), cwd, unreadable)];
  const hasResponseFile = callerArgv.slice(1).some((t) => /^@./.test(t));

  const override = parseOverrideEnv(env.CCC_OVERRIDE_OPTIONS);
  const { CCC_OVERRIDE_OPTIONS: _applied, ...shadowEnv } = env;
  const line = [argv[0], ...override.prepend, ...argv.slice(1), ...override.append];
  const effective = effectiveCommands({ argv: callerArgv, env, cwd });
  const idle = effective.malformed || effective.failed ? null
    : nothingRuns({ argv: argv.slice(1), commands: effective.commands });

  // -- 0. where do its names start from? --------------------------------------
  //
  // `cwd` is where the compiler is started, for this check and for the build.
  // Everything a step of the compiler opens starts from `dir`.
  const directories = idle !== null ? { dir: cwd, files: cwd }
    : directoriesOf({ line, hasResponseFile, override, env, shadowEnv, effective, cwd });
  const dir = directories?.dir ?? cwd;
  if (dir !== cwd) effective.commands = effective.commands.map(([program, ...rest]) => [/[\\/]/.test(program) ? pathAt(dir, program) : program, ...rest]);
  const opens = (name, asWritten = false) => directoryOf(
    name, (asWritten && directories?.written) || directories || { dir, files: dir }, effective.commands,
  );
  const named = (name) => recordPath(name, cwd, name === '-' ? cwd : opens(name));
  const where = { path: named(normalise(argv.slice(1)).sources[0] ?? null) };

  // -- 1. what did the command line ask to load? ----------------------------
  //
  // Two readings. The token scan comes first because it knows the spelling the
  // caller used; the effective commands come second because they also hold what
  // the caller did not write. One load seen by both is one load.
  const requested = scanDriverTokens(argv.slice(1), 'argv', dir, unreadable);
  requested.push(...scanDriverTokens([...override.prepend, ...override.append], 'env:CCC_OVERRIDE_OPTIONS', dir, unreadable));
  if (override.opaque) {
    // The environment rewrites arguments in a way the token scan does not
    // replay. `-###` does, so a load it produces is found below; but the
    // other checks read argv, and this one does not vouch for them.
    reasons.add('CCC_OVERRIDE_OPTIONS rewrites or removes arguments, and that edit is not replayed');
  }

  // In a printed command an `@name` is often the value of an option, as in
  // `-I@scope`. When it is no file, every tool leaves it as it is, and so it hides
  // nothing. One the caller wrote as an argument of its own has been noted above.
  const inPrinted = new Map();
  for (const command of effective.commands) requested.push(...scanEffectiveCommand(command, dir, inPrinted));
  for (const [name, why] of inPrinted) if (why !== 'ENOENT') unreadable.set(name, why);

  const namesConfig = argv.slice(1).some((t) => /^--config(?:=|$|-(?:user|system)-dir=)/.test(t));
  if (effective.malformed) reasons.add('a command printed by the compiler under -### could not be parsed');
  if (directories === null) reasons.add('the line or a config file can move the compiler to another directory (-working-directory), and the compiler did not report where it works');
  if (namesConfig && (effective.failed || effective.commands.length === 0)) {
    reasons.add('the command line names a config file, and the compiler did not report what it adds under -###');
  } else if (effective.failed && hasResponseFile) {
    reasons.add('the command line names a response file, and the compiler did not accept the line under -###');
  }
  for (const name of unreadable.keys()) {
    reasons.add(`the response file @${recordPath(name.slice(1), cwd)} could not be read, so the options in it were not checked`);
  }
  if ([argv, ...effective.commands].some((line) => line.some((t) => /--rsp-quoting=windows/.test(t)))) {
    reasons.add('the linker was told to read response files with Windows quoting, which is not parsed here');
  }
  if (effective.commands.some((c) => !isCc1(c) && linksForWindows(c) && (env.LINK || env._LINK_ || c.some((t) => t.replace(TO_LLD_LINK, '').startsWith('@'))))) {
    // Measured: LINK=-mllvm:-load=P loads P with nothing on the line.
    reasons.add('the linker for this Windows target also takes options from LINK, _LINK_ and response files with Windows quoting, which are not parsed here');
  }

  // What the linker reads comes before the loads are judged: a script for gold can
  // load a plugin.
  const unread = idle !== null ? null : effective.malformed ? 'a printed command could not be parsed'
    : effective.failed ? 'the compiler did not accept the line under -###'
      : effective.commands.length === 0 ? 'the compiler printed no command under -###'
        : directories === null ? 'the compiler did not report the directory it works in'
          : null;
  const readable = unread === null;
  // Where nothing runs, no linker reads anything either.
  const commands = idle !== null ? [] : readable ? effective.commands : null;
  let link = classifyFromBoth({ argv, dir, env, commands });
  requested.push(...scanLinkerItems(link.options.map((text) => ({ text, via: '' })), ORIGIN_SCRIPT, dir, unreadable));
  for (const name of link.unread) reasons.add(`the linker script ${name} could not be read, and a script can load a plugin`);
  // gcc reads linker options from its specs, and an offload wrapper starts a linker
  // of its own, and neither is in the printed command. Measured: with
  // `-specs=FILE`, clang for x86_64-elf loads the linker plugin the file names.
  for (const name of link.strangers) {
    reasons.add(`${name} is not a linker known here, and what it hands to one is not in the command the compiler prints`);
  }

  // A name with no directory is searched for by the dynamic loader, and in any
  // name it puts directories of its own for `$ORIGIN`, `$LIB` and `$PLATFORM`.
  // Neither is decided by the working directory, so both keep their own identity.
  const loaderDecides = (spec) => !/[\\/]/.test(spec) || spec.includes('$');
  const isUnplaced = (spec) => directories === null && !isAbsolute(spec);
  const loads = [];
  const seen = new Set();
  for (const load of requested) {
    const key = `${load.slot}\0${loaderDecides(load.spec) || isUnplaced(load.spec) ? load.spec : pathAt(dir, load.spec)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    loads.push(load);
  }

  const tc = (policy && policy.toolchain) || {};
  const allowLists = {
    pass: Array.isArray(tc.allowedPassPlugins) ? tc.allowedPassPlugins : [],
    frontend: Array.isArray(tc.allowedFrontendPlugins) ? tc.allowedFrontendPlugins : [],
  };

  // -- 2. resolve, digest, compare ------------------------------------------
  const manifest = [];
  for (const load of loads) {
    const abs = pathAt(dir, load.spec);
    const name = basename(abs);
    const via = load.origin === 'argv' ? load.spelling
      : load.origin === ORIGIN_EFFECTIVE ? `${load.spelling} (not on the command line: read from the compiler's -### output)`
        : load.origin === ORIGIN_SCRIPT ? `${load.spelling} (not on the command line: an OPTION of a linker script)`
          : `${load.spelling} via ${load.origin}`;

    if (load.spec === '') {
      findings.push(finding('VG-PLG-001',
        `${via} was given an empty path, so it names no file whose contents could be checked against the policy.`,
        where));
      reasons.add('a plugin load names an empty path');
      manifest.push({ name: '', slot: load.slot, origin: load.origin, sha256: null, verdict: 'unresolved' });
      continue;
    }

    if (loaderDecides(load.spec)) {
      // Measured: with LD_LIBRARY_PATH set, `-fplugin=libX.so` loads the copy
      // found there while a different libX.so sits in the working directory, and
      // `/d/$LIB/p.so` loads /d/lib/x86_64-linux-gnu/p.so beside a file in `/d/$LIB`.
      const how = load.spec.includes('$') ? 'by a path with a `$` in it' : 'by name only';
      findings.push(finding('VG-PLG-001',
        `${name} was loaded with ${via} ${how}, so the dynamic loader chose the file and its contents were not checked against the policy.`,
        where));
      reasons.add(`${name} was named ${how}, so the file that was loaded is not known`);
      manifest.push({ name, slot: load.slot, origin: load.origin, sha256: null, verdict: 'unresolved' });
      continue;
    }

    if (isUnplaced(load.spec)) {
      findings.push(finding('VG-PLG-001',
        `${name} was loaded with ${via} by a relative path, and the directory it starts from is not known, so its contents were not checked against the policy.`,
        where));
      manifest.push({ name, slot: load.slot, origin: load.origin, sha256: null, verdict: 'unresolved' });
      continue;
    }

    let digest = null;
    try {
      await access(abs, FS.R_OK);
      digest = await sha256File(abs);
    } catch {
      // The load was requested. Whether clang went on to accept it does not
      // change that the driver tried to dlopen it (probe.md section 4b), and it
      // does change what we can say about it: nothing.
      findings.push(finding('VG-PLG-001',
        `${name} was loaded with ${via} but could not be resolved or read, so its contents were not checked against the policy.`,
        where));
      reasons.add(`${name} was loaded and could not be read`);
      manifest.push({ name, slot: load.slot, origin: load.origin, sha256: null, verdict: 'unresolved' });
      continue;
    }

    if (await isToolchainGoldPlugin(load, abs, { compiler: argv[0] ?? '', env, cwd })) {
      manifest.push({ name, slot: load.slot, origin: load.origin, sha256: digest, verdict: 'toolchain-own' });
      continue;
    }

    if (load.slot === 'linker') {
      findings.push(finding('VG-PLG-002',
        `${name} (sha256 ${digest}) was loaded with ${via} as a linker plugin, and the policy has no list that could authorise one.`,
        where));
      manifest.push({ name, slot: load.slot, origin: load.origin, sha256: digest, verdict: 'unlisted' });
      continue;
    }

    const listed = allowLists[load.slot].filter((e) => e && e.name === name);
    if (listed.length === 0) {
      const listName = load.slot === 'pass' ? 'toolchain.allowedPassPlugins' : 'toolchain.allowedFrontendPlugins';
      findings.push(finding('VG-PLG-002',
        `${name} (sha256 ${digest}) was loaded with ${via} and is not in ${listName}.`,
        where));
      manifest.push({ name, slot: load.slot, origin: load.origin, sha256: digest, verdict: 'unlisted' });
      continue;
    }

    if (!listed.some((e) => e.sha256 === digest)) {
      const expected = listed.map((e) => e.sha256).join(' or ');
      findings.push(finding('VG-PLG-003',
        `${name} is listed in the policy, but the file loaded with ${via} has sha256 ${digest} where the policy pins ${expected}.`,
        where));
      manifest.push({ name, slot: load.slot, origin: load.origin, sha256: digest, verdict: 'digest-mismatch' });
      continue;
    }

    manifest.push({ name, slot: load.slot, origin: load.origin, sha256: digest, verdict: 'authorised' });
  }

  // -- 3. pipeline ----------------------------------------------------------
  // The shadow compile keeps the caller's plugin flags and reads the same config
  // files, so it executes whatever the line loads (measured: exit 2 for an
  // unlisted plugin whose marker was already written). It is not run once a load
  // is refused, nor while the loads are not known: it drops `-o`, and with it the
  // error for which clang rejected the caller's own line.
  //
  // Nor does it run under an edit of CCC_OVERRIDE_OPTIONS that cannot be replayed:
  // `X-o` would take the private -o away and leave a zero-byte object with the
  // caller's. The edits that can be are applied here and not by clang, so that
  // `+-o` cannot come after it.
  const refused = atOrAboveThreshold(findings, policy?.failOn ?? 'high').length > 0;
  const blocked = refused ? 'this policy refuses a plugin the command line loads'
    : !readable ? `what the line loads could not be read: ${unread}`
      : override.opaque ? 'CCC_OVERRIDE_OPTIONS would edit it in a way that is not replayed'
        : null;
  const allowed = tc.allowedPassPipeline;
  // Only where it decides something. With a source that has a pipeline of its own
  // and no list of allowed passes, nothing is said about the linker's.
  if (link.kind === 'native-objects' && link.pending > 0 && (Array.isArray(allowed) || !commands.some(runsPipeline))) {
    link = classifyWithObjects({ line, link, blocked, shadowEnv, cwd, opens, named, argv, dir, env, commands });
  }
  const pipeline = capturePipeline({ line, env: shadowEnv, cwd, link, commands, blocked, idle, named });
  if (!pipeline.available && pipeline.applicable) {
    // interfaces.md section 7: "we did not look" is never reported as "clean".
    reasons.add(pipeline.reason);
  }

  if (pipeline.available && Array.isArray(allowed) && link.links && link.kind !== 'native-objects') {
    // The shadow run stops before the link, so it read the first of two
    // pipelines. The policy constrains the pipeline, not half of it.
    reasons.add(`toolchain.allowedPassPipeline is set and the pipeline ${link.kind === 'lto' ? 'the linker runs' : 'the linker may run'} was not captured: ${link.reason}`);
  }
  if (pipeline.available && Array.isArray(allowed)) {
    // Every unit is compared, and every difference is attributed to the source
    // file it was observed in. Comparing only the first unit would let a second
    // TU run anything it liked.
    for (const unit of pipeline.units) {
      const extra = unit.passes.filter((p) => !allowed.includes(p));
      const missing = allowed.filter((p) => !unit.passes.includes(p));
      for (const p of extra) {
        findings.push(finding('VG-PLG-004',
          `Compiling ${unit.source} ran ${p}, which toolchain.allowedPassPipeline does not list.`,
          { path: unit.source, pass: p }));
      }
      for (const p of missing) {
        findings.push(finding('VG-PLG-004',
          `toolchain.allowedPassPipeline lists ${p}, which compiling ${unit.source} did not run.`,
          { path: unit.source, pass: p }));
      }
    }
  } else if (!pipeline.available && pipeline.applicable && Array.isArray(allowed)) {
    // A pipeline the policy constrains, that could not be observed, is the
    // exact case that must not come back as agreement.
    findings.push(finding('VG-PLG-004',
      `toolchain.allowedPassPipeline is set but the pipeline could not be captured: ${pipeline.reason}.`,
      where));
  }

  const complete = reasons.size === 0;
  // Whether the second reading was there to be used. A compiler that prints no
  // command under -### leaves the token scan alone, and that is said here.
  const reading = { available: readable, commands: effective.commands.length, reason: unread };

  // -- 4. raw artefacts -----------------------------------------------------
  if (labDir) {
    try {
      await mkdir(labDir, { recursive: true });
      if (pipeline.raw != null) {
        await writeFile(resolve(labDir, 'pipeline.txt'), pipeline.raw + '\n', 'utf8');
      }
      await writeFile(resolve(labDir, 'plugins.json'),
        JSON.stringify({
          plugins: manifest, pipelineAvailable: pipeline.available, complete, reasons: [...reasons], effective: reading,
        }, null, 2) + '\n',
        'utf8');
    } catch {
      // Losing the artefact copy does not change the verdict, and must not be
      // allowed to turn a completed check into a failed one.
    }
  }

  const workingDirectory = directories?.written === undefined ? null : { dir, of: opens };
  return { findings, pipeline, complete, reasons: [...reasons], effective: reading, workingDirectory };
}

export default { checkPlugins };
