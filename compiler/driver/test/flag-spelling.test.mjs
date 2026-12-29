// One option in every spelling the compilers read, against ../lib/flag-spelling.mjs.
//
// The first half needs no compiler. The second half holds the tables against
// clang-18: which options exist, which of them take their value from the next
// token, and that two spellings give the same commands.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SEPARATE_VALUE_FLAGS, expandResponseFiles, normalise } from '../lib/cmdline.mjs';
import { CFG } from '../lib/findings.mjs';
import { checkFlags } from '../lib/flags.mjs';
import {
  FLAG_ALIASES, JOINED_OR_SEPARATE, LINKER_ALIASES, LINKER_VALUED, OTHER_SEPARATE, SAME_FLAG, VALUED_ALIASES, canonicalOption, macroEvents, macroOf, readLine,
  readPattern,
} from '../lib/flag-spelling.mjs';
import { CLANG, CLANGXX, liveBuildSkipReason, makeScratch, whichOrNull } from './helpers.mjs';

const line = (...argv) => readLine({ argv });
const texts = (...argv) => line(...argv).options.map((o) => o.text);

test('one option comes out in one spelling, with its value', () => {
  for (const [argv, want] of [
    [['-D', 'X'], '-DX'], [['-DX'], '-DX'], [['--define-macro', 'X'], '-DX'], [['--define-macro=X'], '-DX'], [['-Wp,-D,X'], '-DX'], [['-Wp,-DX'], '-DX'],
    [['-Xclang', '-D', '-Xclang', 'X'], '-DX'], [['-Xpreprocessor', '-DX'], '-DX'], [['-Wp,-D', '-Wp,X'], '-DX'],
    [['--undefine-macro=X'], '-UX'], [['-I', 'inc'], '-Iinc'], [['--include-directory=inc'], '-Iinc'], [['-include', 'a.h'], '-includea.h'],
    [['--include', 'a.h'], '-includea.h'], [['--include=a.h'], '-includea.h'], [['--std=c11'], '-std=c11'], [['--std', 'c11'], '-std=c11'],
    [['-target', 'x'], '--target=x'], [['--language=c'], '-xc'], [['--all-warnings'], '-Wall'], [['--extra-warnings'], '-Wextra'], [['-W'], '-Wextra'],
    [['--warn-shadow'], '-Wshadow'], [['--compile'], '-c'], [['--shared'], '-shared'], [['--no-standard-libraries'], '-nostdlib'],
    [['--optimize=3'], '-O3'], [['-O'], '-O1'], [['-fcf-protection'], '-fcf-protection=full'], [['-fsanitize-undefined-trap-on-error'], '-fsanitize-trap=undefined'],
    [['--def', 'X'], '-DX'], [['--define-m', 'X'], '-DX'], [['--un', 'X'], '-UX'],
    [['-fno-sanitize-blacklist'], '-fno-sanitize-ignorelist'], [['-fsanitize-blacklist=a'], '-fsanitize-ignorelist=a'], [['-no-integrated-as'], '-fno-integrated-as'],
    [['--save-temps'], '-save-temps=cwd'], [['-Qn'], '-fno-ident'], [['-g1'], '-gline-tables-only'],
    // An option of its own spelling, and one no table knows.
    [['-fPIE'], '-fPIE'], [['--version'], '--version'], [['-fsomething-new=1'], '-fsomething-new=1'], [['--something-new'], '--something-new'],
    [['--define'], '--define-macro'.slice(0, 8)], [['--de', 'X'], '--de'], [['-fsanitize-blacklistx'], '-fsanitize-blacklistx'],
  ]) assert.deepEqual(texts(...argv), [want], argv.join(' '));
});

test('the value of an option is no option', () => {
  assert.deepEqual(texts('-I', '-DX', 'a.c'), ['-I-DX']);
  assert.deepEqual(texts('-o', '-c', 'a.c'), ['-o-c']);
  assert.deepEqual(texts('--param', '-c'), ['--param=-c']);
  assert.deepEqual(texts('-mllvm', '-DX'), ['-mllvm=-DX']);
  assert.deepEqual(texts('--', '-DX'), [], 'a file name');
  assert.deepEqual(texts('a.c', '-'), [], 'standard input');
  assert.deepEqual(macroEvents(line('-Wl,-DX', '-Wa,-DX', '-Xlinker', '-DX', '-mllvm', '-DX'), 'X'), [], 'only the preprocessor defines');
});

test('the reader of an option decides when it is read', () => {
  // -Xclang behind -Wp, behind the rest, wherever they stand: measured on the object with -D and -U.
  assert.deepEqual(texts('-Xclang', '-UX', '-Wp,-DX', '-DX=2'), ['-DX=2', '-DX', '-UX']);
  assert.deepEqual(texts('-Xpreprocessor', '-UX', '-Wp,-DX'), ['-UX', '-DX']);
  const { options } = line('-Xarch_host', '-DX', '-Xarch_device', '-DY', '-Xarch_arm64', '-DZ', '-Wp,-DW');
  assert.deepEqual(options.filter((o) => macroOf(o.text)).map((o) => [o.text, o.plain, o.elsewhere]),
    [['-DX', true, false], ['-DY', true, true], ['-DZ', true, true], ['-DW', false, false]]);
  // -Xanalyzer carries nothing into a compile, and takes no word that another option carries.
  const beside = line('-Xanalyzer', '-D', '-Wp,-DX', '-Xanalyzer', '@f');
  assert.deepEqual(beside.options.map((o) => [o.text, o.elsewhere]), [['-DX', false], ['-D@f', true]]);
  assert.deepEqual(beside.files, []);
});

test('the environment puts its options around the line, and a file of options is named', () => {
  const read = readLine({ argv: ['-DX', '--', 'a.c'] }, { CCC_OVERRIDE_OPTIONS: '# ^-UX +-D +Y=1' });
  assert.deepEqual(read.options.map((o) => [o.text, o.fromEnv]), [['-UX', true], ['-DX', false], ['-DY=1', true]]);
  assert.deepEqual(line('-Wp,@a.rsp', '-Xclang', '@b.rsp', '-Wl,@c.rsp', '@d.rsp').files, ['@a.rsp', '@b.rsp']);
  assert.deepEqual(line('-Wp,@a.rsp', '-Wl,@c.rsp', '@d.rsp').linkerFiles, ['@c.rsp']);
});

test('a value that is handed on as a word of its own can name a file of options', () => {
  // -cc1 and the linker open these (measured): `-D@f` reaches them as `-D` and `@f`.
  for (const argv of [['-D@f'], ['-D', '@f'], ['--define-macro=@f'], ['-U@f'], ['-I@f'], ['-isystem@f'], ['-iquote', '@f'], ['-MT@f'], ['-Xarch_host', '-D@f']]) {
    assert.deepEqual([line(...argv).files, line(...argv).linkerFiles], [['@f'], []], argv.join(' '));
  }
  for (const argv of [['-T@f'], ['-u', '@f'], ['-u@f']]) assert.deepEqual([line(...argv).files, line(...argv).linkerFiles], [[], ['@f']], argv.join(' '));
  assert.deepEqual([line('-o@f').files, line('-o@f').linkerFiles], [['@f'], ['@f']], 'whichever runs is told the name of the output');
  for (const argv of [['-DX=@f'], ['-Dx@f'], ['-D@'], ['-Wl,-rpath,@loader_path/../lib'], ['-Xarch_device', '-D@f'], ['a@f.c'], ['-L@f']]) {
    assert.deepEqual(line(...argv).files, [], argv.join(' '));
  }
  assert.deepEqual(line('-Wl,-rpath,@loader_path/../lib').linkerFiles, ['@loader_path/../lib'], 'a file only where there is one: see checkFlags');
});

test('a linker word is the same word through every route', () => {
  const linker = (...argv) => line(...argv).linker.map((o) => o.text);
  for (const [want, ...lines] of [
    ['-zrelro', ['-Wl,-z,relro'], ['-Wl,-z', '-Wl,relro'], ['-z', 'relro'], ['-zrelro'], ['-Xlinker', '-z', '-Xlinker', 'relro'], ['-Wl,-zrelro'], ['--for-linker=-z', '--for-linker', 'relro']],
    ['--rpath=/x', ['-rpath', '/x'], ['-Wl,-rpath,/x'], ['-Wl,-rpath=/x'], ['-Wl,--rpath,/x'], ['-Wl,--rpath=/x'], ['-Wl,-R,/x'], ['-Wl,-R/x'], ['-Wl,-rpath', '-Wl,/x']],
    ['-lfoo', ['-lfoo'], ['-l', 'foo'], ['-Wl,-lfoo'], ['-Wl,-l,foo'], ['-Wl,--library=foo'], ['-Wl,--library,foo']],
    ['--undefined=x', ['-u', 'x'], ['-ux'], ['-Wl,-u,x'], ['-Wl,--undefined=x']],
    ['--entry=x', ['-e', 'x'], ['-Wl,-e,x'], ['-Wl,--entry=x']], ['-Tx.ld', ['-T', 'x.ld'], ['-Wl,-T,x.ld'], ['-Wl,--script=x.ld']],
    ['--export-dynamic', ['-rdynamic'], ['-Wl,-E'], ['-Wl,--export-dynamic'], ['-Wl,-export-dynamic']], ['--strip-all', ['-s'], ['-Wl,-s'], ['-Wl,--strip-all']],
    ['--shared', ['-shared'], ['--shared'], ['-Wl,-shared']], ['-zdefs', ['-Wl,-z,defs'], ['-Wl,--no-undefined']], ['-Ttext=0', ['-Wl,-Ttext=0'], ['-Wl,-Ttext,0']],
    ['--build-id=none', ['-Wl,--build-id=none'], ['-Wl,-build-id=none']],
  ]) for (const argv of lines) assert.deepEqual(linker(...argv), [want], argv.join(' '));
  assert.deepEqual(linker('-Wl,--as-needed', '-Wl,--omagic', '-Wl,-omagic'), ['--as-needed', '--omagic', '-omagic'], 'one dash and o is an output');
  assert.deepEqual(linker('-Wl,--build-id,m.o'), ['--build-id', 'm.o'], 'an option whose value is behind = alone');
  assert.deepEqual(linker('-Wl,-Bstatic', '-static'), ['--Bstatic', '--static'], 'for the libraries behind it, and for the link');
  assert.deepEqual(linker('-nostdlib', '-undefined', 'x', '-Xclang', '-s', '--', '-lfoo', '-Wl,-z,now'), [], 'no option of the linker');
  assert.deepEqual(line('-Wl,--as-needed,-rpath,/x').linker.map((o) => o.written), ['--as-needed', '-rpath,/x']);
});

test('a definition is read for its name and its value', () => {
  const of = (text) => { const m = macroOf(text); return m && [m.defines, m.name, m.value]; };
  assert.deepEqual(of('-DX'), [true, 'X', '1']);
  assert.deepEqual(of('-DX=1'), [true, 'X', '1']);
  assert.deepEqual(of('-DX='), [true, 'X', '']);
  assert.deepEqual(of('-DX=a=b'), [true, 'X', 'a=b']);
  assert.deepEqual(of('-UX'), [false, 'X', null]);
  assert.deepEqual(of('-D X'), [true, 'X', '1']);
  assert.deepEqual(of('-D/* a */X'), [true, 'X', '1']);
  assert.deepEqual(of('-DX(a)=a'), [true, 'X', '(a)=a']);
  for (const other of ['-D', '-DD', '-dX', '-fX', '-D1X', '-Wall']) assert.notEqual(macroOf(other)?.name, 'X', other);
  assert.equal(macroOf('-DXY').name, 'XY');
  assert.deepEqual(macroEvents(line('-DX', '-DXY', '-I', 'X', '-UX'), 'X').map((o) => o.text), ['-DX', '-UX']);
});

test('a long run of comments in a definition is read in one pass', () => {
  const started = Date.now();
  assert.equal(macroOf(`-D${'/**/'.repeat(50000)}`), null);
  assert.equal(macroOf(`-D${'/* *'.repeat(50000)}`), null);
  assert.ok(Date.now() - started < 2000);
});

test('a pattern of a policy may have any of these spellings', () => {
  assert.deepEqual(readPattern('-D NDEBUG').macros.map((m) => m.name), ['NDEBUG']);
  assert.deepEqual(readPattern('--define-macro=NDEBUG').macros.map((m) => m.name), ['NDEBUG']);
  assert.equal(readPattern('-DNDEBUG=*').macros, null, 'a wildcard is matched as text');
  assert.equal(readPattern('-DNDEBUG=').macros, null);
  assert.deepEqual(readPattern('-Wp,-UX,-DX=3').macros.map((m) => [m.name, m.value]), [['X', '3']], 'what it leaves');
  assert.deepEqual(readPattern('-Wp,-UX,-DY').macros.map((m) => [m.name, m.defines]), [['X', false], ['Y', true]]);
  assert.equal(readPattern('-Wp,-DX,-MD').macros, null);
  assert.equal(readPattern('--std=c11').text, '-std=c11');
  assert.equal(readPattern('-include a b.h').text, '-includea b.h');
  const linker = (pattern) => readPattern(pattern).linker?.map((o) => o.text) ?? null;
  for (const [pattern, want] of [
    ['-Wl,-z,relro', ['-zrelro']], ['-z now', ['-znow']], ['-znow', ['-znow']], ['-Wl,-z,relro,-z,now', ['-zrelro', '-znow']], ['-Wl,-rpath', ['--rpath=*']],
    ['-Wl,-rpath,*', ['--rpath=*']], ['-Wl,-z,*', ['-z*']], ['-Xlinker -z', ['-z*']], ['-rpath *', ['--rpath=*']], ['-L*', ['-L*']], ['-shared', ['--shared']], ['-pie', ['--pie']],
    // Not the linker's, or no option of it: null, because an empty list would match every line.
    ['-Wl,', null], ['-Wl,*', null], ['-DX', null], ['-undefined x', null], ['-static-pie', null], ['-save-temps', null], ['-std=c11', null], ['-Wl,-z,relro -DX', null],
  ]) assert.deepEqual(linker(pattern), want, pattern);
  for (const pattern of ['-Wl,-z,relro', '-Wl,-z,relro,-z,now', '-Xlinker -z', '-z now']) assert.equal(readPattern(pattern).several, false, pattern);
  assert.equal(readPattern('-pie -shared').several, true);
  assert.equal(readPattern('-Wp,-UX,-DX=1').several, false, 'one token of a line can be this');
  assert.equal(readPattern('-fno-pie -no-pie').several, true);
});

// ── the tables, against the compiler ────────────────────────────────────────

const skip = liveBuildSkipReason();

/**
 * Every option of this clang. Its option table is in the binary as strings, one
 * for each name with the dash; a name that is the tail of a longer string is not
 * there on its own. The compiler then says which of the candidates it knows.
 * `-Wfatal-errors` would end its answer at the first unknown one.
 */
function optionsOfClang() {
  const binary = realpathSync(CLANG);
  const library = /=> (\S*libclang-cpp\S*)/.exec(execFileSync('ldd', [binary], { encoding: 'utf8' }))?.[1] ?? binary;
  const names = new Set();
  for (const [, s] of readFileSync(library).toString('latin1').matchAll(/\0(-[-\w+#=.,]*)(?=\0)/g)) {
    for (let i = 0; i >= 0; i = s.indexOf('-', i + 1)) names.add(s.slice(i));
  }
  const candidates = [...names].filter((n) => /^--?[A-Za-z][-\w+.#]*[=,]?$/.test(n) && !/^-(?:cc1.*|Wfatal-errors)$/.test(n));
  const unknownIn = (args) => {
    const { stderr } = spawnSync(CLANG, ['-###', ...args], { encoding: 'utf8', maxBuffer: 1 << 28 });
    return new Set([...stderr.matchAll(/unknown argument:? '([^']*)'/g)].map((m) => m[1]));
  };
  const unknown = unknownIn(candidates.flatMap((n) => [n, 'x', 'x', 'x', 'x']));
  const one = candidates.filter((n) => !unknown.has(n));
  // Each is followed by an argument no compiler knows. Where that one is not
  // complained about, the option has taken it as its value.
  const twoDashes = one.filter((n) => /^-[^-]/.test(n)).map((n) => `-${n}`).filter((n) => !one.includes(n));
  const all = [...one, ...twoDashes];
  const left = unknownIn(all.flatMap((n, i) => [n, `-Zvg${i}`, 'x', 'x', 'x']));
  const known = all.filter((n) => !left.has(n));
  return { known, separate: known.filter((n) => !left.has(`-Zvg${all.indexOf(n)}`)) };
}

// Two or three values each, for a Mach-O link; and the ones that hand an option on.
const SEVERAL_VALUES = /^-(?:sect|seg(?:addr|create|prot)$)/;
const HANDS_ON = /^-X/;
// The long names that are the name itself, not another spelling of an option above.
const OWN_NAME = new RegExp(`^--(?:${[
  'analyze', 'analyzer-no-default-checks', 'autocomplete=', 'config-(?:system|user)-dir=', 'constant-cfstrings', 'driver-mode=', 'emit-static-lib', 'emit-symbol-graph=',
  'end-no-unused-arguments', 'entry', 'extract-api-ignores=', 'gcc-install-dir=', 'gcc-toolchain=', 'gcc-triple=', 'help-hidden', 'ld-path=', 'migrate',
  'no-default-config', 'no-undefined', 'precompile', 'product-name=', 'rsp-quoting=', 'start-no-unused-arguments', 'target-help', 'target=',
  'verify-debug-info', 'version', 'include-barrier', 'dependent-lib=', 'linker-option=', 'show-includes', 'E',
  // Compiling for a GPU or a shader. Their aliases are not in the tables.
  '(?:no-)?(?:cuda|gpu|hip|hipspv|hipstdpar|offload|rocm)(?:-.*)?=?', 'libomptarget-.*', '(?:amdgpu|nvptx)-arch-tool=', 'ptxas-path=', 'dxv-path=',
].join('|')})$`);

test('the tables hold every option of clang that takes its value from the next token, and every other name of one', { skip }, () => {
  const { known, separate } = optionsOfClang();
  // So few would mean that the option table was not found.
  assert.ok(known.length > 2000 && separate.length > 150, `${known.length} options, ${separate.length} with a separate value`);

  const tables = [SEPARATE_VALUE_FLAGS, JOINED_OR_SEPARATE, VALUED_ALIASES, OTHER_SEPARATE];
  const inTables = (n) => tables.some((t) => t.has(n));
  assert.deepEqual(separate.filter((n) => !inTables(n) && !SEVERAL_VALUES.test(n) && !HANDS_ON.test(n)), []);
  // And no more than that: a value taken by mistake hides the option it was.
  // What clang does not know it refuses, so only gcc's own are left.
  assert.deepEqual([...VALUED_ALIASES.keys(), ...JOINED_OR_SEPARATE].filter((n) => !separate.includes(n)), []);

  const respelled = (n) => (n.endsWith('=') ? canonicalOption(`${n}v`) !== `${n}v` : canonicalOption(n) !== n) || inTables(n.replace(/=$/, ''));
  assert.deepEqual(known.filter((n) => n.startsWith('--') && !respelled(n) && !OWN_NAME.test(n) && !/^--warn-/.test(n)), []);
});

// Names clang takes and does nothing with on this target, so that there is no command to compare.
const NO_EFFECT = new Set(['--CLASSPATH', '--assert', '--bootclasspath', '--classpath', '--encoding', '--extdirs', '--mhwdiv', '--output-class-directory',
  '--prefix', '--resource', '--specs', '--profile', '-specs', '-object-file-name']);
const VALUE = { '--std': 'c++17', '--language': 'c++', '--rtlib': 'compiler-rt', '--stdlib': 'libc++', '--param': 'ssp-buffer-size=7', '-target': 'aarch64-linux-gnu', '-fnew-alignment': '32' };

test('another name of an option gives the commands its own spelling gives', { skip }, (t) => {
  const dir = makeScratch('alias');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'v_working_directory'));
  for (const d of [dir, join(dir, 'v_working_directory')]) writeFileSync(join(d, 'a.cc'), 'int main() { return 0; }\n');
  writeFileSync(join(dir, 'v.cfg'), '-Dv_config\n');
  // The clang of Ubuntu 26.04 records the line as it was typed unless it is told not to,
  // and two spellings never share that.
  const ask = (...argv) => spawnSync(CLANGXX, ['-###', '-gno-record-command-line', ...argv, 'a.cc'], { cwd: dir, encoding: 'utf8' });
  const commands = (...argv) => {
    const { stderr } = ask(...argv);
    const found = stderr.split('\n').filter((l) => l.startsWith(' "')).join('\n');
    // Three options are handed on with the dashes they were written with.
    return found.replace(/\/tmp\/a-[0-9a-f]+/g, 'TMP').replace(/"--(?=(?:include|imacros)"|std=)/g, '"-');
  };
  const prints = ['--print-file-name', '--print-prog-name'];
  for (const n of prints) for (const argv of [[canonicalOption(n, 'v')], [n, 'v'], [`${n}=v`]]) assert.equal(ask(...argv).stdout, 'v\n', argv.join(' '));
  const valued = [...VALUED_ALIASES.keys()].filter((n) => !NO_EFFECT.has(n) && !prints.includes(n))
    .map((n) => [n, n === '--config' ? './v.cfg' : VALUE[n] ?? `v${n.replaceAll('-', '_')}`]);
  // All of them on one line: the options are read one by one, and a wrong row
  // changes the commands.
  const context = ['-fstack-protector-strong', '-fsanitize=undefined'];
  const own = commands(...context, ...valued.map(([n, v]) => canonicalOption(n, v)));
  for (const [n, v] of valued) {
    const shown = { '--config': 'v_config', '--language': '"-x" "c++"', '--param': '"7"', '--rtlib': 'builtins', '--stdlib': '-lc++', '-target': '"aarch64-' }[n] ?? v;
    assert.ok(own.includes(shown), `${n} ${v} shows in no command`);
  }
  assert.equal(commands(...context, ...valued.flatMap(([n, v]) => [n, v])), own);
  assert.equal(commands(...context, ...valued.flatMap(([n, v]) => (n.startsWith('--') ? [`${n}=${v}`] : [n, v]))), own);

  const changes = (plain, other, ...around) => {
    const want = commands(...around, ...plain);
    assert.notEqual(want, commands(...around), `${plain} changes nothing`);
    assert.equal(commands(...around, ...other), want, other.join(' '));
  };
  // One by one, because each would hide the others.
  const alone = ['--assemble', '--compile', '--dependencies', '--preprocess', '--user-dependencies', '--no-standard-libraries', '--signed-char', '--unsigned-char'];
  for (const n of alone) changes([FLAG_ALIASES.get(n)], [n], ...(n === '--signed-char' ? ['-funsigned-char'] : []));
  const flags = [...FLAG_ALIASES].filter(([n]) => !alone.includes(n) && !NO_EFFECT.has(n));
  changes(flags.map(([, own]) => own), flags.map(([n]) => n), '-E');
  const warnings = ['--warn-shadow', '--warn-=undef', '--debug=x', '--optimize=3', '--ansi', '--trigraphs', '--static', '--rtlib=libgcc'];
  changes(warnings.map((n) => canonicalOption(n)), warnings);
  // The rows for a flag that says what is said anyway show against its opposite.
  const isDefault = new Set(['-fsanitize-recover=all', '-fident', '-fintegrated-as', '-fhonor-infinities']);
  const opposite = (n) => (/^-[fg]no-(?!.*ignorelist)/.test(n) ? [n.replace('no-', '')] : isDefault.has(n) ? [n.replace('-f', '-fno-')] : []);
  const around = (own) => [...context, ...(/^-g|standalone/.test(own) ? ['-g'] : []), ...(own.includes('origins') ? ['-fsanitize=memory'] : []),
    ...(own.includes('ignorelist') ? ['-fsanitize=address'] : [])];
  const without = new Set(['-W', '-EB', '-EL', '-dA', '-fauto-profile', '-fno-auto-profile', '-fcrash-diagnostics', '-fno-crash-diagnostics', '-gen-reproducer', '-whyload']);
  for (const [short, own] of SAME_FLAG) if (!without.has(short)) changes([own], [short], ...around(own), ...opposite(own));
});

test('every other name of a flag in the option table of clang is in ours, and is what ours says', { skip }, (t) => {
  const table = join(realpathSync(CLANG), '..', '..', 'include', 'clang', 'Driver', 'Options.inc');
  if (!existsSync(table)) { t.diagnostic('the headers of clang are not installed: the names with one dash were not compared'); return; }
  const rows = [...readFileSync(table, 'latin1').matchAll(/^OPTION\(\w+, "([^"]+)", (\w+), (\w+), (\w+), (\w+), (nullptr|"[^"]*"), ([^,]*), ([^,]*),/gm)]
    .map(([, name, id, kind, group, alias, given, , seenBy]) => ({ name, id, kind, group, alias, given: given === 'nullptr' ? '' : given.slice(1, -1).replace(/\\0.*$/, ''), seenBy }));
  const byId = new Map(rows.map((r) => [r.id, r]));
  // An alias of an alias, up to the option itself.
  const end = (r) => { const to = byId.get(r.alias); return to === undefined ? null : to.alias === 'INVALID' ? { ...to, given: r.given } : end(to); };
  const named = (r) => canonicalOption(r.name + (r.kind === 'Flag' ? '' : 'v'));
  const asked = rows.filter((r) => r.alias !== 'INVALID' && /^-[^-]/.test(r.name) && /DefaultVis/.test(r.seenBy) && ['Flag', 'Joined'].includes(r.kind))
    // Not in the tables: the second names of offload and of -m options.
    .filter((r) => !/^-(?:m|cl-|O|no(?:gpu|cuda|hip)|f(?:no-)?(?:cuda|gpu|hip|offload))/.test(r.name))
    // `-X=v` for `-X v` is no other name, and a flag for `-X=` has nothing to put there.
    .filter((r) => { const to = end(r); return r.name !== `${to.name}=` && !(r.kind === 'Flag' && r.given === '' && to.name.endsWith('=')); });
  assert.ok(asked.length > 50, `${asked.length} names`);
  const wrong = asked.map((r) => { const to = end(r); return { r, want: `${to.name}${r.given}${r.kind === 'Flag' ? '' : 'v'}` }; })
    .filter(({ r, want }) => named(r) !== canonicalOption(want)).map(({ r, want }) => `${r.name} is ${want}, not ${named(r)}`);
  assert.deepEqual(wrong, []);
});

// ── the linker's names, against the linkers ─────────────────────────────────

const VALUE_FOR = {
  rpath: '/x/y', 'rpath-link': '/x', soname: 'so.1', 'dynamic-linker': '/lib/zz', 'version-script': 'v.map', 'dynamic-list': 'v.dyn', script: 'v.ld', entry: 'f2',
  undefined: 'nosuch', library: 'foo', 'library-path': '.', Map: 'out.map', init: 'f2', fini: 'f2', wrap: 'foo', defsym: 'abc=0x10', 'section-start': '.data=0x90000',
  'image-base': '0x900000', 'retain-symbols-file': 'v.sym', 'export-dynamic-symbol': 'f2', 'exclude-libs': 'ALL', 'hash-style': 'sysv', filter: 'fi', auxiliary: 'au',
  'just-symbols': 'f.o', 'unresolved-symbols': 'ignore-all', 'sort-section': 'name', output: 'zz', 'trace-symbol': 'foo', plugin: '/nosuch.so', 'plugin-opt': 'O1',
  Ttext: '0x7000', Tdata: '0x80000', Tbss: '0x90000', 'Ttext-segment': '0x600000', 'Trodata-segment': '0x700000', 'compress-debug-sections': 'zlib',
  'orphan-handling': 'warn', sysroot: '/', depaudit: 'da', audit: 'au',
};

test('every spelling of a linker option gives the image its long name gives', { skip }, (t) => {
  assert.deepEqual([...LINKER_VALUED].sort(), Object.keys(VALUE_FOR).sort());
  const dir = makeScratch('ld-names');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries({
    'm.c': 'int foo(void); int v; int _start(void) { v = foo(); return v; }\nint f2(void) { return 1; }\n', 'f.c': 'int foo(void) { return 2; }\n',
    'v.map': 'V1 { global: _start; local: *; };\n', 'v.dyn': '{ f2; };\n', 'v.ld': 'SECTIONS { .text 0x5000 : { *(.text*) } }\n', 'v.sym': 'f2\n',
  })) writeFileSync(join(dir, name), text);
  assert.equal(spawnSync(CLANG, ['-fPIC', '-c', 'm.c', 'f.c'], { cwd: dir }).status, 0);
  const { status, output } = spawnSync(whichOrNull('ar') ?? 'llvm-ar-18', ['rcs', 'libfoo.a', 'f.o'], { cwd: dir });
  assert.equal(status, 0, String(output));
  const names = ['out', 'zz', 'out.map'];
  const letters = new Map([...LINKER_ALIASES, ['l', 'library'], ['L', 'library-path'], ['T', 'script'], ['o', 'output']]);
  const linkers = ['ld.bfd', 'ld.gold', 'ld.lld-18'].map(whichOrNull).filter((ld) => ld !== null);
  assert.ok(linkers.length > 0);
  for (const ld of linkers) {
    const link = (...args) => {
      for (const n of names) rmSync(join(dir, n), { force: true });
      const r = spawnSync(ld, ['-shared', '-o', 'out', ...args, 'm.o', 'f.o'], { cwd: dir, encoding: 'latin1' });
      const said = (r.stdout + r.stderr).replace(/--?[\w-]+[= ]?/g, '');
      return { said, all: [r.status, said, ...names.map((n) => (existsSync(join(dir, n)) ? readFileSync(join(dir, n)).toString('latin1') : null))].join('\0') };
    };
    const has = (r) => !/unrecogni[sz]ed|unknown/.test(r.said);
    let compared = 0;
    const same = (long, ...others) => {
      const want = link(...long);
      if (!has(want)) return;
      for (const other of others) {
        const got = link(...other);
        if (!has(got)) continue;
        compared += 1;
        assert.equal(got.all === want.all, true, `${ld}: ${other.join(' ')} is not ${long.join(' ')}`);
      }
    };
    for (const name of LINKER_VALUED) {
      const value = VALUE_FOR[name];
      // One dash and `l` or `o` is the letter, with the rest for its value, and two names take two dashes alone.
      same([`--${name}=${value}`], [`--${name}`, value], ...(/^(?:[lo]|export-dynamic-symbol$|image-base$)/.test(name) ? [] : [[`-${name}`, value], [`-${name}=${value}`]]));
    }
    for (const [letter, name] of letters) {
      const value = VALUE_FOR[name];
      if (value === undefined) same([`--${name}`], [`-${letter}`]);
      else same([`--${name}=${value}`], [`-${letter}`, value], ...(/[lLToR]/.test(letter) ? [[`-${letter}${value}`]] : []));
    }
    for (const [long, word] of [['--no-undefined', 'defs'], ['--allow-multiple-definition', 'muldefs']]) same([long], ['-z', word], [`-z${word}`]);
    assert.ok(compared > 60, `${ld}: ${compared} spellings`);
  }
});

test('-W is -Wextra to clang', { skip }, (t) => {
  const dir = makeScratch('w');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'a.c'), 'int f(unsigned a, int b, int unused) { return a < b; }\n');
  const said = (...argv) => spawnSync(CLANG, ['-fsyntax-only', ...argv, 'a.c'], { cwd: dir, encoding: 'utf8' }).stderr;
  assert.match(said('-Wextra'), /sign-compare/);
  assert.equal(said('-W'), said('-Wextra'));
  assert.equal(said('--extra-warnings'), said('-Wextra'));
});

// Does the line define NDEBUG? What the compiler says, and what the check says.
const LINES = [
  // [arguments, does clang define it, does gcc (null: it has no such option)]
  [['-DNDEBUG'], true, true], [['-D', 'NDEBUG'], true, true], [['-DNDEBUG=1'], true, true], [['-D', 'NDEBUG=1'], true, true], [['-DNDEBUG='], true, true],
  [['-DNDEBUG=0'], true, true], [['-DNDEBUG(x)=x'], true, true], [['-D', ' NDEBUG'], true, true], [['-D/**/NDEBUG'], true, true],
  [['--define-macro=NDEBUG'], true, true], [['--define-macro', 'NDEBUG'], true, true], [['--define-macro=NDEBUG=1'], true, true],
  [['-Wp,-DNDEBUG'], true, true], [['-Wp,-D,NDEBUG'], true, true], [['-Wp,-D', '-Wp,NDEBUG'], true, true], [['-Wp,-UX,-DNDEBUG=1'], true, true],
  [['-Xpreprocessor', '-DNDEBUG'], true, true], [['-Xpreprocessor', '-D', '-Xpreprocessor', 'NDEBUG'], true, true],
  [['-Xclang', '-DNDEBUG'], true, null], [['-Xclang', '-D', '-Xclang', 'NDEBUG'], true, null], [['-Xclang', '-D', '-O2', '-Xclang', 'NDEBUG'], true, null],
  [['-Xclang=-DNDEBUG'], true, null], [['-Xarch_host', '-DNDEBUG'], true, null], [['@d.rsp'], true, true],
  [['--def', 'NDEBUG'], null, true], [['--define-macr', 'NDEBUG'], null, true],
  [['CCC=# +-DNDEBUG=1'], true, null], [['CCC=# +-D +NDEBUG'], true, null], [['CCC=# ^NDEBUG ^-D'], true, null],
  [[], false, false], [['-DNDEBUGGER'], false, false], [['-DFOO=NDEBUG'], false, false], [['-DFOO=-DNDEBUG'], false, false], [['-DDEBUG=1'], false, false],
  [['-DXNDEBUG'], false, false], [['-I', 'NDEBUG'], false, false], [['-I', '-DNDEBUG'], false, false], [['-o', '-DNDEBUG'], false, false], [['-UNDEBUG'], false, false],
  [['-MF', '-DNDEBUG', '-MD'], false, false], [['-Wl,-DNDEBUG'], false, false], [['--param', 'ssp-buffer-size=4'], false, false],
];

const holdsNdebug = (argv) => {
  const env = argv[0]?.startsWith('CCC=') ? { CCC_OVERRIDE_OPTIONS: argv[0].slice(4) } : {};
  const args = [...(argv[0]?.startsWith('CCC=') ? argv.slice(1) : argv), '-c', 'a.c'];
  return { env, args };
};

test('every spelling that defines a forbidden macro is a finding, and nothing else is', (t) => {
  const dir = makeScratch('spelling');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'd.rsp'), '-DNDEBUG\n');
  for (const [argv, byClang, byGcc] of LINES) {
    const { env, args } = holdsNdebug(argv);
    const normalised = normalise(expandResponseFiles(args, { cwd: dir }).argv);
    for (const pattern of ['-DNDEBUG', '-D NDEBUG', '--define-macro=NDEBUG']) {
      const { findings, complete } = checkFlags(normalised, { failOn: 'high', flags: { forbidden: [pattern] } }, env);
      // `-I -DNDEBUG` and `-Wl,-DNDEBUG` hold the token as the policy writes it, and
      // that is a finding whatever reads it.
      const want = (byClang ?? byGcc) || normalised.matchSpace.includes(pattern);
      assert.deepEqual(findings.map((f) => f.id), want ? [CFG.FORBIDDEN_FLAG] : [], `${pattern} on ${argv.join(' ')}`);
      assert.equal(complete, true);
    }
  }
});

test('the compilers agree on which of these lines define it', { skip }, (t) => {
  const dir = makeScratch('spelling-live');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'd.rsp'), '-DNDEBUG\n');
  writeFileSync(join(dir, 'a.c'), '#ifdef NDEBUG\nint defined;\n#else\nint absent;\n#endif\n');
  const answer = (cc, argv) => {
    const { env, args } = holdsNdebug(argv);
    const at = args.indexOf('-o');
    const out = join(dir, at < 0 ? 'a.o' : args[at + 1]);
    rmSync(out, { force: true });
    const r = spawnSync(cc, args, { cwd: dir, env: { ...process.env, ...env }, encoding: 'utf8' });
    assert.equal(r.status, 0, `${cc} ${argv.join(' ')}: ${r.stderr}`);
    const names = readFileSync(out).toString('latin1');
    assert.notEqual(names.includes('\0defined\0'), names.includes('\0absent\0'), 'one of the two is there');
    return names.includes('\0defined\0');
  };
  const gcc = whichOrNull('gcc-13') ?? whichOrNull('gcc');
  if (!gcc) t.diagnostic('no gcc here: only clang was asked');
  for (const [argv, byClang, byGcc] of LINES) {
    if (byClang !== null) assert.equal(answer(CLANG, argv), byClang, `clang ${argv.join(' ')}`);
    if (gcc && byGcc !== null) assert.equal(answer(gcc, argv), byGcc, `gcc ${argv.join(' ')}`);
  }
  if (gcc) assert.equal(answer(gcc, ['-DNDEBUG', '--undef', 'NDEBUG']), false, 'and an undefinition cut short');
});
