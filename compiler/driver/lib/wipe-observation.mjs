// Is the wipe in the machine code this command line produces?
//
// The driver's other must-survive reader asks an observer that reads IR
// (fallback.mjs). A wipe can survive every IR checkpoint and be dropped by the
// backend, so this one reads the last text there is before the object: the
// assembly.
//
// THE METHOD
//
// The front end is run once and writes the unit as LLVM IR before any pass. That
// text is the compiler's own list of what the source does: macros, headers,
// inline functions, lambdas and constructors are in it as ordinary instructions,
// so nothing here reads C or C++. Every later build starts from it. The code
// generated from it has to be the code generated from the source, function by
// function, or nothing is said about that function; this also covers a flag that
// nobody thought of.
//
//   1. The zero writes that could be a wipe are listed from the IR (`inventory`).
//   2. A build with a comment beside each of them says in which function bodies
//      they end up after inlining. A verdict is about one statement in one body:
//      a function's own copy can keep the clear that its inlined copy lost.
//   3. Each statement is deleted from the IR, and the bodies it is in are compared
//      with and without it. Statements that share no body share a build. PRESENT
//      needs the zeros, or the call that writes them, to be in the difference.
//   4. The same is done with something in the code that reads each object where its
//      memory is given up: at the end of a local's lifetime, at a return, before a
//      free, before a call that never comes back, and in front of a loop nothing
//      leads out of. A clear that is only there then was deleted because nobody
//      looked at the memory again, and one that is longer then was cut short.
//   5. Two clears of one object cover for each other: taking either out changes
//      nothing. One that makes no difference in 3 and in 4 is therefore taken out
//      for good, and the others are measured again without it (`reduce`). It is
//      said to have been needless only when what made it so is found in the IR:
//      a write that comes after it, or a clear before it.
//   6. Zeros can be a value the program goes on with. Where the IR reads the object of
//      a clear that is gone again, a byte the compiler does not know is written there
//      in place of the zeros. When the code is the same with it, nothing read them.
//
// What a pointer points to is followed in the IR as far as it can be. Once the
// address of a pointer variable, of a struct that holds a pointer, or of the memory
// itself is somewhere else (a reference, a closure, a function that keeps it), what
// runs after that can have changed it, and what is not known never makes a clear
// needless. Nor does a barrier alone: the builds of 3 and 4 have to agree with it.
//
// Memory that outlives the function (a parameter's, a global's, what is found
// through them) and is not given up in it needs no step 4: there the compiler may
// leave out only what is written again.
//
// Every build here is separate from the shipped one and its output is deleted.
//
// WHAT A STATE MEANS HERE
//
//   PRESENT         the zero write, or the call that performs it, is there
//   LOST            the zero write was deleted, or cut short, because the memory
//                   was given up
//   NOT_APPLICABLE  there was nothing to wipe: the statement is not reached,
//                   initialises memory nothing was in, was replaced by a later
//                   write to the same bytes, clears a local that this build has in
//                   registers only, or writes zeros that the program works with
//   ABSENT          no zero write of a form that is looked for was generated
//   NOT_OBSERVED    none of the above could be established; never a pass
//
// WHAT IT DOES NOT SEE
//
//   - A clear the front end does not write as a zero write. A call to an external
//     function counts only when its exact name is a documented clearing function
//     (CLEARS in asm-listing.mjs); the names people give their own are no
//     evidence, so such a file is ABSENT. A call through a pointer is followed to what
//     this file gives the pointer. Where the IR does not say what that is, the call
//     counts when this file has the address of a clearing function and leaving the call
//     out takes zeros out of the machine code. What only another file gives a pointer
//     is not known, and a clear through it is not listed. Not listed either: anything
//     but zeros written over a secret (`memset(key, 0xff, 32)`, `key[i] ^= key[i]`,
//     which the front end does not write as a zero); `x = 0` on a scalar or a field,
//     also when that is all there is of a key; a loop that sets pointers to null; a
//     vector store of zeros (an intrinsic); a clear written in inline assembly; an
//     array inside a global struct that is cleared element by element without a loop;
//     and an assignment operator that copies zeros field by field, or a container that
//     is told to grow, as std::pair and std::vector have them.
//     When one of these is deleted, nothing here says so.
//   - A clear that is itself too short, such as memset(p, 0, sizeof p) with a
//     pointer. The bytes the statement names are looked for, and no others.
//   - Inline zero stores on anything but x86 and AArch64. Elsewhere the amount in
//     the difference is not read, only the calls and the instructions.
//   - Copies of a secret. A wipe that is there is PRESENT although the value is
//     also in a register that was saved, or in a buffer nobody clears.
//   - A deleted clear of something no name calls secret, in a function the policy does
//     not name, when the program works with one of its zeros: all of them are taken for a
//     value then (NOT_APPLICABLE). A loop that clears a whole struct is one when any
//     field is read after it. When a part of the clear is in the code the IR alone says
//     whether it is read again, and there a loop over an array of structs is a read of
//     all of it.
//   - A name in scope.functions that nothing in this file has: NOT_APPLICABLE, as one
//     file does not know whether another one has it.
//
// WHERE THE ANSWER IS NOT_OBSERVED ALTHOUGH A PERSON COULD GIVE ONE
//
//   - A second clear of an object, when something that is not seen here may have put
//     new contents in after the first: a function that is only declared, another
//     thread, a device. Its address was somewhere they could have it from.
//   - A clear that is gone in a function the named ones may call through a pointer.
//   - A deleted clear of something no name calls secret, which is what a variable
//     length array is in the IR. The policy can name the function.
//   - Zeros of a secret, or in a named function, that the program reads again itself,
//     and a clear that is followed by new contents, or by a constant that is then used,
//     on every way. Whether they end the life of a secret, or are a value (the padding
//     of a last block) or the start of the next round, is not in the code.
//   - A name in scope.functions that is an ifunc: which function runs is decided when
//     the program is loaded. The versions the compiler makes of one function have its
//     name, and are all read.
//   - A clear followed, or preceded, by one of the same object that may be shorter.
//   - Several calls of one function that was not inlined, some kept and some
//     deleted. The rounds of a loop that was unrolled can be such calls.
//   - Clears at the ends of several paths that are merged before they could be
//     deleted, when each alone would have been. Seen at -O1 before free().
//   - A clear before new contents of which only a part is there, in a function that
//     also gives the object up: cJSON's memset() before the memcpy() over it, or
//     the program's own calloc() on an allocator it only has a pointer to.
//   - A clear that some copies of a loop or of an inlined function have and others
//     do not, when it is not of one local: the others can be of an object that is
//     written again. The library's sorting and growing of a vector are such code.
//   - A clear in a function of a system header that comes to it by a call the IR does
//     not have as one: std::map drops a node it has just made.
//   - More clears in one function than MAX_BUILDS has builds for.

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';

import { SECRET_WORDS } from '../../eval/ai-generated/lib/ablation-cell.mjs';
import { CLEARS, CLONE, Listing, asMuchAs, compareBodies, hasAllOf, hasItsCall, hasNone, isShorter, sameCodeAs } from './asm-listing.mjs';
import { SEPARATE_VALUE_FLAGS, expandResponseFiles } from './cmdline.mjs';
import { IrError, IrModule, addressKey, globalToken, symbolOf } from './ir-text.mjs';

// One build of a very large file takes most of a minute of processor time (quickjs.c
// at -O2), and more on a machine that is busy.
const BUILD_TIMEOUT_MS = 600000;
// The number follows the clears of the function that has the most. The largest seen
// was 134, in monocypher-ed25519.c, where a block function is inlined everywhere and
// brings its clears along; in mbedtls, libsodium and QuickJS it was 36.
export const MAX_BUILDS = 160;
const SLOW_MS = 20000;
const COPIES = 200;

export const READ_AT_FUNCTION = 'function';

const UNNAMED = 'its target is not known to be secret; name the function in scope.functions';
export const UNATTRIBUTED_LOSS = `a zero write was deleted and ${UNNAMED}`;
const INITIALISES = 'initialises the object: nothing can have been in it before';
const NOT_REACHED = 'not reached in this configuration: the compiler generates no code at this place';
const IS_THERE = 'the zero write is in the machine code, and is not there when the statement is taken out';
const DELETED = 'the machine code is the same with and without this statement: the zero write was deleted';
const REPLACED = 'deleted because the bytes are written again afterwards, not because the memory was abandoned';
const NOT_IN_MEMORY = 'deleted with the memory it clears: the object is in registers, and the function has nothing on the stack but the registers it saves';
const NO_CANDIDATE = 'the compiler generated no zero write of a form that is looked for in this file';
const NOT_LEFT = 'no way left in this function comes to this statement, or what it clears is zero already: the compiler may not leave it out otherwise';
const NOT_SHOWN = 'a call through a pointer that this file does not say the value of, and nothing in the machine code shows that it writes zeros';
const NO_CONTROL = 'the control is not visible in one of the builds, so they cannot be compared';
const OVER_LIMIT = 'the limit on observation builds for one source was reached before this statement was read';

// ── the command line of an observation build ────────────────────────────────

// Flags with a separate value that cmdline.mjs does not list. Its list exists to
// find sources; here a missed one would drop the value of a flag that stays.
const MORE_VALUE_FLAGS = new Set([
  '-include-pch', '-ivfsoverlay', '-iframework', '--param', '-dumpdir', '-working-directory',
  '--serialize-diagnostics', '-Xopenmp-target', '-Xarch_host', '-Xarch_device', '-Xanalyzer',
]);
const takesValue = (tok) => SEPARATE_VALUE_FLAGS.has(tok) || MORE_VALUE_FLAGS.has(tok);

// What would write a file of the caller's: dependency files, saved
// intermediates, records, traces. None of them changes code generation.
const DROP_ALONE = new RegExp(`^(?:${[
  '-M(?:D|MD|P|G|V)', '-M[FTQJ].+', '-Wp,-MM?D,[^,]*',
  '--?save-(?:temps|stats)(?:=.*)?', '-ftime-trace(?:=.*|-.*)?', '-gsplit-dwarf(?:=.*)?', '-fstack-usage',
  '-fsave-optimization-record(?:=.*)?', '-foptimization-record-(?:file|passes)=.*', '-fmodule-output(?:=.*)?',
  '-fcrash-diagnostics-dir=.*', '-fproc-stat-report(?:=.*)?',
  // Of the compiler proper, after -Xclang, and of LLVM, after -mllvm.
  '-stats-file=.*', '-coverage-(?:data|notes)-file=.*', '--?(?:info-output-file|pass-remarks-output|time-trace-file)=.*',
].join('|')})$`);
const DROP_WITH_VALUE = new RegExp(`^(?:${[
  '-M[FTQJ]', '--?serialize-diagnostics', '-index-store-path', '--?gen-cdb-fragment-path',
  '-(?:dependency|opt-record|serialize-diagnostic|header-include|diagnostic-log|stack-usage|split-dwarf)-file', '-split-dwarf-output',
].join('|')})$`);

const LINK_INPUT = /\.(o|obj|a|so|lo|dylib|dll)$|\.so(\.\d+)+$/;
const ASSEMBLY_EXT = new Set(['.s', '.S', '.sx']);
const IR_EXT = new Set(['.ll', '.bc']);
const HEADER_EXT = new Set(['.h', '.hh', '.hpp', '.hxx']);

/**
 * What an input file is, as far as a wipe reading is concerned. `-x` decides
 * when it is given, as it does for clang.
 *
 * @returns {'code'|'assembly'|'ir'|'header'|'stdin'}
 */
export function sourceKind(source, xLang = null) {
  if (source === '-') return 'stdin';
  if (xLang && xLang !== 'none') {
    if (xLang.startsWith('assembler')) return 'assembly';
    if (xLang === 'ir') return 'ir';
    if (xLang.endsWith('-header')) return 'header';
    return 'code';
  }
  const ext = extname(source);
  if (ASSEMBLY_EXT.has(ext)) return 'assembly';
  if (IR_EXT.has(ext)) return 'ir';
  if (HEADER_EXT.has(ext)) return 'header';
  return 'code';
}

/**
 * The caller's argument list, reduced to one source and to what does not write
 * the caller's files. Everything else stays, in order: a `-fpass-plugin=` or an
 * `-mllvm` changes the code, and a reading without it is of another build.
 *
 * `--` is dropped because the observation appends flags, and after `--` they
 * would be file names.
 */
export function observationArgv(compilerArgv, source, { cwd = process.cwd() } = {}) {
  const expansion = compilerArgv.some((t) => typeof t === 'string' && t.length > 1 && t.startsWith('@'))
    ? expandResponseFiles(compilerArgv, { cwd })
    : { argv: compilerArgv, notes: [] };
  const tokens = expansion.argv;
  const argv = [];
  let xLang = null;
  let sourceLang = null;
  let sourceAt = -1;
  let onlyInputs = false;
  let lto = false;
  let workingDirectory = null;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!onlyInputs && tok === '--') { onlyInputs = true; continue; }
    if (onlyInputs || !tok.startsWith('-') || tok === '-') {
      if (tok === source && sourceAt === -1) {
        sourceAt = argv.length;
        sourceLang = xLang;
        argv.push(tok.startsWith('-') && tok !== '-' ? `./${tok}` : tok);
      } else if (!isOtherInput(tok, xLang, onlyInputs)) {
        argv.push(tok);
      }
      continue;
    }
    // `-Xclang -flag -Xclang value` is the flag and its value for the compiler proper.
    const handed = tok === '-Xclang' || tok === '-mllvm' ? 1 : 0;
    if (DROP_WITH_VALUE.test(tokens[i + handed])) { i += 1 + 2 * handed; continue; }
    if (DROP_ALONE.test(tokens[i + handed])) { i += handed; continue; }
    argv.push(tok);
    if (/^-flto/.test(tok) && !/^-flto-/.test(tok)) lto = true;
    if (tok === '-fno-lto') lto = false;
    if (tok.startsWith('-working-directory=')) workingDirectory = tok.slice('-working-directory='.length);
    if (tok.startsWith('-x') && tok.length > 2) xLang = tok.slice(2);
    if (takesValue(tok) && i + 1 < tokens.length) {
      i += 1;
      argv.push(tokens[i]);
      if (tok === '-x') xLang = tokens[i];
      if (tok === '-working-directory') workingDirectory = tokens[i];
    }
  }
  return {
    argv, complete: expansion.notes.length === 0, found: sourceAt !== -1, lto, sourceAt, workingDirectory, xLang: sourceLang,
  };
}

// A positional this function does not know is kept rather than dropped: it may
// be the value of a flag that is not in either list, and dropping it would make
// the build fail for a reason that has nothing to do with the source.
function isOtherInput(tok, xLang, onlyInputs) {
  if (onlyInputs || (xLang && xLang !== 'none')) return true;
  if (LINK_INPUT.test(tok)) return true;
  return /\.(c|i|ii|m|mi|mm|M|cc|cp|cpp|CPP|c\+\+|cxx|cppm|C|cu|hip|s|S|sx|ll|bc|h|hh|hpp|hxx)$/.test(tok);
}

/** An observation's argument list with `file`, a unit of LLVM IR, where the source was. */
const inputInstead = ({ argv, sourceAt }, file) => [...argv.slice(0, sourceAt), '-x', 'ir', file, '-x', 'none', ...argv.slice(sourceAt + 1)];

// ── which statements write zeros ────────────────────────────────────────────

// The ones LLVM knows, and may therefore delete.
const KNOWN_TO_LLVM = new Set(['memset', '__memset_chk', 'wmemset', 'bzero', '__bzero']);
// Copies as a fortified header writes them: `memcpy.inline` is the body it gives memcpy.
const COPY = /^(?:llvm\.mem(?:cpy|move)\..*|mem(?:cpy|move)(?:\.inline)?|__mem(?:cpy|move)_chk)$/;
const PADS = /^(?:__)?strncpy(?:_chk)?(?:\.inline)?$/;
const CANDIDATE = new RegExp(String.raw`@llvm\.mem(?:set|cpy|move)\.|\bstore (?:atomic )?(?:volatile )?(?:i(?:8|16|32|64|128)|float|double) (?:0|%)|@"?(?:__)?strncpy|@"?(?:_*mem(?:cpy|move)(?:_chk)?|${[...CLEARS.keys()].join('|')})(?:\.inline)?"?\(|\b(?:call|invoke) [^@(]*(?:\([^@()]*\) )?%[^@(]*\(`);
// Consecutive elements a pointer has to be cleared through before it is a clear
// rather than a few assignments. An array has to be cleared whole.
const ELEMENTS = 4;

/** `memset.inline` is what clang calls the body a fortified header gives memset. */
const clearName = (symbol) => { const n = symbol?.replace(/\.inline$/, '') ?? null; return CLEARS.has(n) ? n : null; };
/** A clearing or copying function that has a body here and no code of its own: its calls are the statements. */
const isWrapper = (fn) => (clearName(fn.symbol) !== null || COPY.test(fn.symbol) || PADS.test(fn.symbol)) && (fn.linkage === 'available_externally' || fn.symbol.endsWith('.inline'));
const secretWord = (w) => SECRET_WORDS.has(w.toLowerCase().replace(/\d+$/, ''));
/** The rule ablation-cell.mjs applies to a wipe's target; LLVM numbers names that repeat. */
const namesSecret = (names) => names.some((n) => n.split(/[^A-Za-z0-9]+/).some(secretWord));

/** An empty string constant, which `strncpy(key, "", 32)` pads with zeros. */
const isEmptyText = (ir, value) => /^@/.test(value ?? '') && /\bconstant \[1 x i8\] zeroinitializer/.test(ir.globals.get(symbolOf(value)) ?? '');

/** The array a store goes into, whichever of its elements: the address without its last steps from element to element. */
function arrayOf(fn, ptr) {
  let value = ptr;
  for (let d = fn.at(fn.defs.get(value) ?? 0); fn.defs.has(value) && d.op === 'getelementptr' && /^(?:i\d+$|\[)/.test(d.type); d = fn.at(fn.defs.get(value) ?? 0)) value = d.base;
  return addressKey(fn, value);
}

/**
 * Every statement of the unit that writes zeros over memory, from the compiler's
 * own list of what the source does: a memset, a call to a clearing function, a
 * store of zero that a loop moves through memory or that is one of a row of
 * elements, and a copy of zeros. `x = 0` on a scalar or a field is not one.
 *
 * A byte, an address, a source or a function that a parameter decides can make it one
 * for some calls only: `clears(way)` says {zero, other} for the calls that come one way.
 */
function inventory(ir) {
  const out = [];
  const ofOwn = []; // calls to clearing functions defined here
  const given = [...ir.addressed].filter((n) => clearName(n) !== null);
  for (const fn of ir.functions.values()) {
    if (fn.symbol.startsWith('vgctl_') || isWrapper(fn)) continue;
    const add = (kind, insts, ptr, clears, more) => {
      const all = clears(null);
      if (all.zero) out.push({ id: out.length, kind, fn, insts, ptr, clears, unsure: all.other, length: null, volatile: false, callee: null, indirect: false, fixed: false, part: false, guess: false, ...ir.locate(fn, insts[0]), ...more });
    };
    const isZero = (value, i) => (way) => ir.zeroness(fn, value, i, way);
    // Through a pointer it is a clear when the pointer can be to a function that does
    // one: the compiler can delete the call only where it knows which function it is.
    // `does` are those of them that take the same arguments.
    const through = (i, does, clears) => (fn.at(i).callee !== null ? clears : (way) => {
      const here = ir.mayRun(fn, i, way);
      const { zero, other } = clears(way);
      return { zero: zero && here.some((n) => n === null || does.includes(n)), other: other || here.some((n) => n !== null && !does.includes(n)) };
    });
    const always = () => ({ zero: true, other: false });
    // This file has the address of such a function, and not where it goes: a pointer that
    // an initialiser or a constructor sets. Every call that could be one is measured.
    const guess = ({ args }) => given.find((n) => {
      const [length, byte] = CLEARS.get(clearName(n));
      return args.length === Math.max(length, byte ?? 0) + 1 && /^ptr\b/.test(args[0].type) && /^i\d/.test(args[length].type)
        && (byte === null || /^i\d/.test(args[byte].type));
    }) ?? null;
    const moving = new Map();
    const elements = new Map();
    const fields = new Map(); // of the elements of an array of structs
    for (let line = fn.start + 1; line < fn.end; line += 1) {
      if (!CANDIDATE.test(ir.lines[line])) continue;
      const i = fn.indexOfLine(line);
      if (i === -1) throw new IrError('a line that writes zeros and is not an instruction');
      const d = fn.at(i);
      if (d.op !== 'call' && d.op !== 'store') throw new IrError('a line that writes zeros and is neither a call nor a store');
      const runs = d.op === 'call' && d.args.length > 0 ? ir.mayRun(fn, i) : [];
      const known = runs.find((n) => clearName(n) !== null) ?? runs.find((n) => COPY.test(n ?? '') || PADS.test(n ?? '')) ?? null;
      const callee = known ?? (runs.includes(null) ? guess(d) : null);
      if (d.op === 'call' && /^llvm\.memset\./.test(d.callee ?? '')) {
        if (d.args.length !== 4) throw new IrError('a memset with other arguments than expected');
        add('memset', [i], d.args[0].value, isZero(d.args[1].value, i), { size: d.args[2].value, volatile: d.args[3].value === 'true' });
      } else if (COPY.test(callee ?? '')) {
        const zeros = (part) => (way) => ir.zerosAt(fn, d.args[1]?.value ?? null, i, way, part);
        // Of a copy that has zeros in a part of it, the size says nothing about them.
        const part = !zeros(false)(null).zero;
        add('copy', [i], d.args[0].value, through(i, runs.filter((n) => COPY.test(n ?? '')), zeros(part)), { part, size: part ? null : d.args[2]?.value, callee: 'memcpy', indirect: d.callee === null });
      } else if (PADS.test(callee ?? '')) {
        if (isEmptyText(ir, d.args[1]?.value)) add('call', [i], d.args[0].value, through(i, runs.filter((n) => PADS.test(n ?? '')), always), { size: d.args[2]?.value, callee: 'strncpy', indirect: d.callee === null });
      } else if (d.op === 'call') {
        const name = clearName(callee);
        if (name === null) continue;
        const [length, byte] = CLEARS.get(name);
        const own = ir.defined(callee);
        const held = d.through && fn.at(fn.defs.get(d.through) ?? i);
        const opaque = d.callee === null ? held.volatile === true : !own && !KNOWN_TO_LLVM.has(name) && !/\b(?:readnone|readonly|memory\((?:none|read))/.test(ir.attributesOf(d.callee, d.after));
        const does = runs.filter((n) => String(CLEARS.get(clearName(n))) === String(CLEARS.get(name)));
        const call = [add, 'call', [i], d.args[0].value, through(i, does, byte === null ? always : isZero(d.args[byte]?.value ?? null, i)), { size: d.args[length]?.value, callee: d.callee ?? name, indirect: d.callee === null, fixed: opaque && known !== null, guess: known === null }];
        if (own && !isWrapper(own)) ofOwn.push([own.symbol, call]); else call[0](...call.slice(1));
      } else if (/^(?:i\d|float$|double$)/.test(d.type)) {
        const zero = isZero(d.value, i);
        if (ir.moves(fn, d.ptr, i).zero && zero(null).zero) {
          const key = `${fn.body[i].block} ${arrayOf(fn, d.ptr)}`;
          const run = moving.get(key) ?? { insts: [], ptr: d.ptr, volatile: d.volatile };
          moving.set(key, run);
          run.insts.push(i);
          run.volatile &&= d.volatile;
          run.zero ??= zero;
          continue;
        }
        if (!zero(null).zero || !/^0/.test(d.value)) continue;
        const g = d.ptr.startsWith('%') ? fn.at(fn.defs.get(d.ptr) ?? i) : ir.constantAddress(d.ptr);
        if (g.op !== 'getelementptr' || !g.indices.every((x) => /^\d+$/.test(x))) continue;
        const count = g.indices.length === 2 && g.indices[0] === '0' ? ir.fieldsOf(g.type) : null;
        if (count !== null && ir.moves(fn, g.base, i).zero) {
          const key = `${fn.body[i].block} ${addressKey(fn, g.base)}`;
          const run = fields.get(key) ?? { insts: [], base: g.base, need: count, at: new Set(), volatile: true };
          fields.set(key, run);
          run.insts.push(i);
          run.volatile &&= d.volatile;
          run.at.add(g.indices[1]);
          continue;
        }
        const array = /^\[(\d+) x i\d+\]$/.exec(g.type);
        if (array ? g.indices.length !== 2 : !/^i\d+$/.test(g.type) || g.indices.length !== 1) continue;
        const key = `${fn.body[i].block} ${addressKey(fn, g.base)} ${g.type}`;
        const run = elements.get(key) ?? { insts: [], base: g.base, need: array ? Number(array[1]) : null, at: new Set(), size: Number(d.type.slice(1)) / 8, volatile: d.volatile };
        elements.set(key, run);
        run.insts.push(i);
        run.volatile &&= d.volatile;
        run.at.add(Number(g.indices[g.indices.length - 1]));
      }
    }
    for (const { insts, ptr, zero, volatile } of moving.values()) {
      add('loop', insts, ptr, (way) => { const [a, b] = [zero(way), ir.moves(fn, ptr, insts[0], way)]; return { zero: a.zero && b.zero, other: a.other || b.other }; }, { volatile });
    }
    // A loop that clears every field of each element clears the array.
    for (const { insts, base, need, at, volatile } of fields.values()) if (at.size === need) add('loop', insts, base, (way) => ir.moves(fn, base, insts[0], way), { volatile });
    for (const run of elements.values()) {
      const row = run.at.has(0) && Math.max(...run.at) === run.at.size - 1;
      if (row && (run.need === null ? run.at.size >= ELEMENTS : run.at.size === run.need && run.need > 1)) {
        add('elements', run.insts, run.base, always, { size: String(run.at.size * run.size), volatile: run.volatile });
      }
    }
  }
  // What a clearing function defined here does is in its body, like that of any
  // other. Its calls are listed only when nothing in there is.
  for (const [symbol, call] of ofOwn) {
    const inside = ir.closure([symbol]);
    if (!out.some((s) => inside.has(s.fn.symbol))) call[0](...call.slice(1));
  }
  for (const s of out) s.length = ir.constantAt(s.fn, s.size, s.insts[0], []);
  return out;
}

// ── changing the IR ─────────────────────────────────────────────────────────

// Reads the object it is given and no other. With a clobber of all memory the
// compiler would also forget what it knows about the rest, and keep zero writes
// it deletes for other reasons.
const reads = (value) => `  call void asm sideeffect "", "r"(ptr ${value}) inaccessiblemem_or_argmemonly`;
const FREES = /^(?:free|cfree|realloc|reallocf|reallocarray|_Zd[la]Pv.*)$/;
const isFree = (ir, fn, i) => {
  const d = fn.at(i);
  return d.op === 'call' && /^[%@]/.test(d.args[0]?.value ?? '') && (FREES.test(ir.calleeOf(fn, i) ?? '') || /allockind\("(?:free|realloc)/.test(ir.attributesOf(d.callee, d.after)));
};
/** Does a function, or one it calls, free what it is given? */
const freesWhatItIsGiven = (ir, symbol) => ir.defined(symbol) !== null && [...ir.closure([symbol])].some((f) => {
  const fn = ir.functions.get(f);
  return fn.once('frees what it is given', () => fn.body.some((_, i) => isFree(ir, fn, i) && ir.roots(fn, fn.at(i).args[0].value, i).some((r) => r.kind === 'param')));
});
/** A call through a pointer the unit does not say the value of. The optimiser may know it all the same. */
const isUnknown = (ir, fn, i) => { const d = fn.at(i); return d.op === 'call' && d.asm === null && ir.calleeOf(fn, i) === null; };
/** Can memory that outlives a function be given up in it, or in what it calls? */
const givesUp = (ir, symbols) => [...ir.closure(symbols)].some((f) => {
  const fn = ir.functions.get(f);
  return fn.once('gives up', () => fn.endless.length > 0 || fn.body.some((_, i) => ir.isLast(fn, i) || isFree(ir, fn, i) || isUnknown(ir, fn, i)));
});

// Changes to a unit: line -> {before: [lines], text: replacement or undefined}.
class Edits extends Map {
  copy() { const out = new Edits(); for (const [line, e] of this) out.set(line, { before: [...e.before], text: e.text }); return out; }

  of(line) { if (!this.has(line)) this.set(line, { before: [], text: undefined }); return this.get(line); }

  /** The unit without a statement. A value something uses stays defined, as its first argument or as zero. */
  remove(s) {
    for (const i of s.insts) {
      const inst = s.fn.body[i];
      const d = s.fn.at(i);
      const text = [];
      if (d.result !== null) {
        const type = /(ptr|void|i\d+|[%{[<].*)(?: \(.*\))?$/.exec(d.type)?.[1];
        if (!type) throw new IrError('a call whose result has a type this cannot replace');
        text.push(type === 'ptr' ? `  ${d.result} = getelementptr i8, ptr ${d.args[0].value}, i64 0` : `  ${d.result} = select i1 true, ${type} zeroinitializer, ${type} zeroinitializer`);
      }
      if (d.invoke) text.push(`  invoke void @llvm.donothing() ${/to label .* unwind label (?:%"[^"]*"|[^\s,]+)/.exec(inst.text)[0]}`);
      for (let l = inst.line; l <= inst.last; l += 1) this.of(l).text = l === inst.line ? text.join('\n') : '';
    }
  }

  /**
   * The statement with a byte that the compiler does not know in place of each zero:
   * one byte for all of the function, as LLVM makes a memset of a loop, and then deletes
   * it, only when it can tell that every round stores the same.
   */
  blur(s) {
    const byte = `%vgu${s.id}`;
    this.of(s.fn.body[0].line).before.push(`  ${byte} = call i8 asm "", "=r"() readnone nounwind willreturn`);
    this.remove(s);
    for (const i of s.insts) {
      const { op, type, ptr = s.ptr, args } = s.fn.at(i);
      const { before } = this.of(s.fn.body[i].line);
      const size = op === 'call' ? args.find((x, k) => k > 0 && x.value === s.size) ?? args[2] : null;
      const bits = Number(/\bi(\d+)/.exec(size?.type ?? '')?.[1] ?? 64);
      if (bits < 64) before.push(`  ${byte}.n = zext i${bits} ${size.value} to i64`);
      const bytes = size === null ? ({ float: 32, double: 64 }[type] ?? Number(type.slice(1))) / 8 : bits < 64 ? `${byte}.n` : size.value;
      before.push(`  call void @llvm.memset.p0.i64(ptr ${ptr}, i8 ${byte}, i64 ${bytes}, i1 false)`);
    }
  }

  mark(s) { this.of(s.fn.body[s.insts[0]].line).before.push(`  call void asm sideeffect "\${:comment}VGW${s.id}.", ""()`); }

  /** Has the compiler inline this call, whatever it thinks of its size. */
  inline({ fn, line }) {
    const { text } = fn.body[fn.indexOfLine(line)];
    const at = 2 + text.length - fn.at(fn.indexOfLine(line)).after.length;
    const raw = fn.module.lines[line];
    this.of(line).text = `${raw.slice(0, at)} alwaysinline${raw.slice(at)}`;
  }

  /** Makes a memset one that LLVM may not delete or shorten. */
  force(s) {
    const { line } = s.fn.body[s.insts[0]];
    this.of(line).text = s.fn.module.lines[line].replace(/, i1 false\)/, ', i1 true)');
  }

  /** A volatile clear as an ordinary one, so that LLVM can see what it covers. */
  relax(s) {
    for (const i of s.insts) {
      const { line } = s.fn.body[i];
      this.of(line).text ??= s.fn.module.lines[line].replace('store volatile ', 'store ');
    }
  }
}

/**
 * Something that reads an object at every point where its memory is given up: the
 * end of a local's lifetime, a return, a call that never comes back, a loop nothing
 * leads out of, the call that frees it. A clear that was deleted because nobody
 * looked at the memory again comes back; one whose bytes are written again does not.
 *
 * Only the objects `wanted(fn, name)` holds for are read. A reader makes the
 * compiler keep an object in memory, and code that has nothing to do with the clear
 * in question then looks different.
 *
 * A pointer parameter gets no reader at a return: the object lives on in the
 * caller, whose own local has one. `statics` are the static variables LLVM can
 * make a local of; they are read where a function nothing here calls returns. With
 * `frees`, so is what a call through an unknown pointer is given.
 */
function readersFor(ir, symbols, { wanted, statements, statics, frees }) {
  const edits = new Edits();
  let n = 0;
  for (const symbol of symbols) {
    const fn = ir.functions.get(symbol);
    const objects = [];
    for (const [name, s] of fn.slots) {
      if (s.type !== 'ptr' && !wanted(fn, name)) continue;
      const passed = s.other.length > 0 || s.calls.some((i) => !fn.at(i).callee?.startsWith('llvm.lifetime.'));
      const ends = s.calls.some((i) => fn.at(i).callee?.startsWith('llvm.lifetime.end'));
      const read = [];
      if (passed || !/^(?:ptr|i\d+|float|double)$/.test(s.type)) read.push(() => reads(name));
      // Memory this function allocated and only this variable points to.
      if (s.type === 'ptr' && s.stores.some((i) => ir.roots(fn, fn.at(i).value, i).some((r) => r.kind === 'alloc'))) {
        read.push(() => { n += 1; return `  %vgr${n} = load ptr, ptr ${name}\n${reads(`%vgr${n}`)}`; });
      }
      if (read.length > 0) objects.push({ name, at: s.at, dynamic: s.dynamic, ends, read });
    }
    const given = fn.params.filter((p) => p.pointer && wanted(fn, p.name)).map((p) => ({ name: p.name, at: 0, byval: p.byval, read: [() => reads(p.name)] }));
    objects.push(...given.filter((p) => p.byval));
    const all = [...objects, ...given.filter((p) => !p.byval)];
    const put = (i, list) => {
      const { line, block } = fn.body[i];
      for (const o of list) if (fn.dominated(block, o.at) && !(fn.body[o.at].block === block && o.at > i)) edits.of(line).before.push(...o.read.map((f) => f()));
    };
    fn.body.forEach((inst, i) => {
      const d = fn.at(i);
      if (d.op === 'call' && d.callee?.startsWith('llvm.lifetime.end')) put(i, objects.filter((o) => d.args.some((a) => a.value === o.name)));
      else if (d.op === 'call' && d.callee?.startsWith('llvm.stackrestore')) put(i, objects.filter((o) => o.dynamic));
      else if (isFree(ir, fn, i)) edits.of(inst.line).before.push(reads(d.args[0].value));
      else if (frees && isUnknown(ir, fn, i)) edits.of(inst.line).before.push(...d.args.filter((a) => /^ptr\b/.test(a.type) && /^[%@]/.test(a.value)).map((a) => reads(a.value)));
      else if (d.op === 'ret' || d.op === 'resume') {
        const at = i > 0 && /^(?:%\S+ = )?musttail /.test(fn.body[i - 1].text) ? i - 1 : i;
        put(at, objects.filter((o) => !o.ends));
        if (ir.callersOf(symbol).length === 0) for (const g of statics) edits.of(fn.body[at].line).before.push(reads(globalToken(g)));
      } else if (ir.isLast(fn, i)) put(i, all);
    });
    for (const { blocks, entries } of fn.endless) {
      const left = all.filter((o) => !ir.usedIn(fn, o.name, blocks));
      for (const b of entries) put(fn.body.findIndex((inst, i) => inst.block === b && fn.at(i).op !== 'phi'), left);
    }
  }
  for (const s of statements) if (s.volatile) edits.relax(s);
  return edits;
}

/**
 * The unit with a copy of a function for each way into it from `bodies`, so that
 * `wipe(key, 32); wipe(tag, 16);` in one function are two statements and not one.
 * The copies are removed again by inlining, and whether the code stayed the same
 * is checked like everything else. Null when there would be too many.
 */
function withOneCopyPerCall(ir, bodies, holding, limit) {
  const lines = [...ir.lines];
  const copies = [];
  const reaching = new Set(holding);
  for (const f of reaching) for (const c of ir.callersOf(f)) reaching.add(c.fn.symbol);
  let n = 0;
  const redirect = (symbol, into, offset, path) => {
    for (const c of ir.calls.from.get(symbol) ?? []) {
      if (!reaching.has(c.callee) || path.includes(c.callee)) continue;
      n += 1;
      if (n > limit) return;
      const name = `${c.callee}.vg${n}`;
      const { start, end, header } = ir.functions.get(c.callee);
      const copy = ir.lines.slice(start, end + 1);
      copy[0] = header.replace(/^define (?:(?:internal|private|available_externally|linkonce(?:_odr)?|weak(?:_odr)?) )?/, 'define linkonce_odr ')
        .replace(/ comdat(?:\(\S+\))?/, '').replace(/@(?:"[^"]*"|[-\w$.]+)\(/, () => `@"${name}"(`);
      redirect(c.callee, copy, start, [...path, c.callee]);
      copies.push(copy.join('\n'));
      into[c.line - offset] = into[c.line - offset].replace(/[@%](?:"[^"]*"|[-\w$.]+)\(/, () => `@"${name}"(`);
    }
  };
  for (const b of bodies) redirect(b, lines, 0, [b]);
  return n > limit ? null : `${lines.join('\n')}\n${copies.join('\n\n')}\n`;
}

// ── the builds ──────────────────────────────────────────────────────────────

// Clears that cannot be deleted. The large one is a call on every target; of the
// other the memset is one at -O0, and the volatile stores are inline everywhere.
const controlText = (ir) => {
  const one = (name, bytes, more) => `define void @${name}() {
  %vgctl_secret = alloca [${bytes} x i8], align 16
  call void @vgctl_use(ptr %vgctl_secret)
  call void @llvm.memset.p0.i64(ptr %vgctl_secret, i8 0, i64 ${bytes}, i1 false)
  call void @vgctl_use(ptr %vgctl_secret)
${more}  ret void
}
`;
  const stores = [0, 8, 16, 24].map((at) => `  %vgctl_${at} = getelementptr i8, ptr %vgctl_secret, i64 ${at}\n  store volatile i64 0, ptr %vgctl_${at}\n`).join('');
  const need = [
    ['llvm.memset.p0.i64', 'declare void @llvm.memset.p0.i64(ptr nocapture writeonly, i8, i64, i1 immarg)'],
    ['llvm.donothing', 'declare void @llvm.donothing()'],
  ].filter(([name]) => !ir.declared.has(name)).map(([, line]) => line);
  return `\n${one('vgctl_control', 32, stores)}\n${one('vgctl_control_call', 65536, '')}\ndeclare void @vgctl_use(ptr)\n${need.join('\n')}\n`;
};

/** The builds of one observation: one scratch directory, one counter. */
class Session {
  constructor({ compiler, line, extraFlags, cwd, env, scratchRoot, maxBuilds, onSlow, slowMs }) {
    Object.assign(this, { compiler, line, extraFlags, cwd, maxBuilds, onSlow, slowMs, builds: 0, dir: null, started: Date.now() });
    this.root = scratchRoot ?? tmpdir();
    // The logs clang keeps for these variables are about the shipped build, and two
    // builds of one file in different seconds must not differ in __TIME__.
    this.env = Object.fromEntries(Object.entries(env ?? {}).filter(([k]) => !/^CC_(?:PRINT|LOG)_/.test(k)));
    this.env.SOURCE_DATE_EPOCH ??= '0';
    // Debug information can change the code: where two calls have different lines,
    // the blocks they end are not merged. So the caller's is kept, and what is
    // added here for the line numbers is taken out again before code generation.
    const asked = [...line.argv, ...extraFlags].filter((f) => /^-g(?:[0-3]?$|gdb|dwarf|lldb|line-|mlt|full|used|codeview)/.test(f)).pop();
    this.debug = asked !== undefined && asked !== '-g0';
    this.modules = [...line.argv, ...extraFlags].some((f) => /^-f(?:cxx-)?modules/.test(f));
  }

  get exhausted() { return this.builds >= this.maxBuilds; }

  /** The source as IR, before any pass: {text} or {error}. */
  frontEnd() {
    return this.#run(this.line.argv, ['-w', ...(this.debug ? [] : ['-gline-tables-only']), '-fno-discard-value-names', '-Xclang', '-disable-llvm-passes', '-S', '-emit-llvm'], 'll');
  }

  /** The source as assembly, as the shipped build compiles it: {text} or {error}. */
  fromSource() { return this.#run(this.line.argv, ['-w', '-S', '-fno-verbose-asm'], 's'); }

  /** A unit of IR as assembly: a Listing, or {error}. */
  assemble(ir, edits = new Edits()) {
    const lines = [];
    let keep = this.debug;
    ir.lines.forEach((l, i) => {
      // With no compile unit there is no line table, not even an empty one: that
      // alone changes how some targets write their code.
      if (!this.debug && l.startsWith('!llvm.dbg.cu = ')) return;
      // A copied function cannot share the debug information of the original.
      if (l.startsWith('define ')) keep = this.debug && !/@"[^"]*\.vg\d+"\(/.test(l);
      const e = edits.get(i);
      if (e) lines.push(...e.before);
      const text = e?.text ?? l;
      if (text !== '' || !e) lines.push(keep || !text.includes('!dbg') ? text : text.replace(/,? !dbg !\d+/, ''));
    });
    const file = this.#scratch(`${this.builds}.ir.ll`);
    if (file.error) return file;
    try { writeFileSync(file.path, `${lines.join('\n')}${controlText(ir)}`, 'latin1'); } catch (err) { return { error: `the observation build could not be set up (${err.code ?? 'write failed'})` }; }
    const out = this.#run(inputInstead(this.line, file.path), ['-w', '-S', '-fno-verbose-asm'], 's');
    rmSync(file.path, { force: true });
    return out.error ? out : new Listing(out.text, ir);
  }

  #scratch(name) {
    try {
      if (this.dir === null) {
        mkdirSync(this.root, { recursive: true });
        removeStale(this.root);
        this.dir = mkdtempSync(join(this.root, `vg-wipe-${process.pid}-`));
      }
      return { path: join(this.dir, name) };
    } catch (err) {
      return { error: `the observation build could not be set up (${err.code ?? 'write failed'})` };
    }
  }

  #run(argv, flags, ext) {
    const out = this.#scratch(`${this.builds}.${ext}`);
    if (out.error) return out;
    this.builds += 1;
    const cache = this.modules ? [`-fmodules-cache-path=${this.#scratch('modules').path}`] : [];
    const res = spawnSync(this.compiler, [...argv, ...this.extraFlags, ...cache, ...flags, '-o', out.path], {
      cwd: this.cwd, env: this.env, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'], timeout: BUILD_TIMEOUT_MS, maxBuffer: 1 << 26,
    });
    if (this.onSlow && Date.now() - this.started > this.slowMs) { this.onSlow(this.builds); this.onSlow = null; }
    if (res.error?.code === 'ETIMEDOUT') return { error: `the observation build took longer than ${BUILD_TIMEOUT_MS / 1000} s` };
    if (res.error) return { error: `the observation build could not be run (${res.error.code ?? 'spawn failed'})` };
    if (res.status !== 0) return { error: `the observation build exited ${res.status ?? `on ${res.signal}`}` };
    let text;
    try { text = readFileSync(out.path, 'latin1'); } catch { return { error: 'the observation build left no output behind' }; }
    rmSync(out.path, { force: true });
    return { text };
  }

  close() { if (this.dir !== null) rmSync(this.dir, { recursive: true, force: true }); }
}

/** Scratch of a run that was interrupted: no process of that number is seen, and no build takes that long. A run in another container has a number that means nothing here. */
function removeStale(root) {
  const old = (path) => Date.now() - statSync(path).mtimeMs > BUILD_TIMEOUT_MS;
  for (const name of readdirSync(root)) {
    const pid = Number(/^vg-wipe-(\d+)-/.exec(name)?.[1] ?? 0);
    if (pid === 0 || pid === process.pid) continue;
    try { process.kill(pid, 0); } catch (err) { if (err.code === 'ESRCH' && old(join(root, name))) rmSync(join(root, name), { recursive: true, force: true }); }
  }
}

// ── judging ─────────────────────────────────────────────────────────────────

const FREEING_CALL = /^(?:call|jmp|bl?|tail|jalr?)\w*\s.*\b(?:c?free|realloc\w*|_Zd[la]Pv\w*)\b/m;
const byBody = (list) => [...new Set(list.map((x) => x.body))].map((b) => list.filter((x) => x.body === b));
const settle = (x, state, reason) => Object.assign(x, { state, reason });
const worstOf = (units) => ['LOST', 'NOT_OBSERVED', 'PRESENT'].map((state) => units.find((u) => u.state === state)).find(Boolean) ?? units[0];
const nameIn = (ir, symbol) => ir.nameOf(symbol.replace(CLONE, ''));
/** A name of the policy in the characters the IR is read in. */
const inIr = (name) => Buffer.from(name, 'utf8').toString('latin1');
/** `app::Session<32>::rekey` as its parts, without the arguments of templates. */
const partsOf = (name) => {
  let plain = name;
  while (!name.includes('operator') && /<[^<>]*>/.test(plain)) plain = plain.replace(/<[^<>]*>/g, '');
  return plain.split('::');
};
/** Is `symbol`, of which the IR has no source name, what `name` is compiled to? `_ZN3app5rekeyEv` is app::rekey; a constructor or a destructor ends in no name. What is of a class template, or an instance of a function template, is not taken for one. */
const isSymbolOf = (symbol, name) => {
  if (symbol === inIr(name)) return true;
  const [start, nested] = /^_Z(N[KVRO]*)?/.exec(symbol) ?? [];
  if (start === undefined) return false;
  const names = [];
  let at = start.length;
  for (let n; (n = /^L?(\d+)/.exec(symbol.slice(at))) && (nested || names.length === 0); at += n[0].length + Number(n[1])) names.push(symbol.substr(at + n[0].length, Number(n[1])));
  const parts = partsOf(name).map(inIr);
  return (!nested || /[EB]/.test(symbol[at])) && String(names.slice(-parts.length)) === String(parts);
};
const isSystemHeader = (file) => /(?:^|\/)(?:usr\/(?:local\/)?(?:include|lib\w*)|lib\/clang\/[\d.]+\/include|include\/c\+\+)\//.test(file ?? '');

/**
 * Observe every wipe of one source under one command line. Synchronous.
 *
 * @param {object} o
 * @param {string} o.compiler
 * @param {string[]} o.compilerArgv the caller's arguments, as evaluateFallback receives them
 * @param {string} o.source the source as the command line spells it
 * @param {string|null} o.scratchRoot where the scratch directory of this call is made and removed
 * @param {string[]} [o.extraFlags] appended after the caller's flags
 * @param {string[]|null} [o.functions] properties[].scope.functions
 * @param {number} [o.maxBuilds] what is not settled by then is not observed
 * @param {(builds: number) => void} [o.onSlow] called once when the observation takes longer than `slowMs`
 * @returns {{state: string, reason: string, controlHeld: boolean|null, observationBuilds: number,
 *            units: {function: string, state: string, readAt: string|null,
 *                    spans: {line: number, state: string, reason: string, attributed: boolean, from: string[]}[]}[]}}
 *   One unit per function whose code was read, of those `functions` names when it is given. `from` are the functions a clear was
 *   inlined from: the one it is written in, then those every way to it leads
 *   through. Empty when it is written here. With `functions` there is also
 *   `byName`: {state, reason, spans} for each of those names that is defined here.
 */
export function observeWipes({
  compiler, compilerArgv, source, cwd = process.cwd(), env = process.env, scratchRoot = null, extraFlags = [], functions = null,
  maxBuilds = MAX_BUILDS, onSlow = null, slowMs = SLOW_MS,
}) {
  const line = observationArgv(compilerArgv, source, { cwd });
  const kind = sourceKind(source, line.xLang);
  const answer = (state, reason, observationBuilds = 0) => ({ state, reason, controlHeld: null, observationBuilds, units: [] });
  if (kind === 'assembly') return answer('NOT_APPLICABLE', 'an assembly source: no optimiser reads it, so nothing in it can be deleted');
  if (kind === 'header') return answer('NOT_APPLICABLE', 'a header compiled on its own produces no machine code');
  if (kind === 'stdin') return answer('NOT_OBSERVED', 'the source is standard input, which can be read once and belongs to the shipped build');
  if (kind === 'ir') return answer('NOT_OBSERVED', 'the input is LLVM IR, not a source; which of its instructions a source statement made is not known');
  if (!line.found) return answer('NOT_OBSERVED', 'the source could not be located on the command line');
  if (!line.complete) return answer('NOT_OBSERVED', 'a response file on the command line could not be read');
  if (line.lto) return answer('NOT_OBSERVED', 'this command line uses -flto: code generation happens at link, and no machine code exists yet to read');
  if (line.argv.includes('-emit-llvm')) return answer('NOT_OBSERVED', 'this command line emits LLVM IR, not machine code: code generation happens later');

  const session = new Session({ compiler, line, extraFlags, cwd, env, scratchRoot, maxBuilds, onSlow, slowMs });
  try {
    return new Observation(session, functions?.length > 0 ? functions : null).run();
  } catch (err) {
    // Whatever this reader did not expect in the IR is no answer about the build.
    return answer('NOT_OBSERVED', `the compiler's IR could not be read: ${err instanceof IrError ? err.message : err.name}`, session.builds);
  } finally {
    session.close();
  }
}

/**
 * One reading. An instance is one statement in one function body of the machine
 * code: {s, body, ways, ...}, with `ways` the calls it was inlined through, one
 * list per way in. It is settled when it has a `state`.
 */
class Observation {
  constructor(session, named) { Object.assign(this, { session, named, instances: [] }); }

  /**
   * The functions of this file that one of `names` is the name of: in the source, as a
   * symbol, or as an alias, also one that assembly outside of functions makes. An
   * `extern "C"` function has no namespace in its symbol, and no instance of a template is
   * told from another.
   */
  definedAs(names) {
    const { ir } = this;
    return ir.once(`defined as ${names.join(' ')}`, () => {
      const aliased = new Set([...ir.aliases, ...ir.namedInAsm].filter(([alias]) => names.some((n) => isSymbolOf(alias, n))).map(([, to]) => to));
      return [...ir.functions.keys()].filter((symbol) => aliased.has(symbol.replace(CLONE, '')) || names.some((n) => {
        const parts = partsOf(n);
        return symbol.replace(CLONE, '') === inIr(n)
          || (parts.pop() === nameIn(ir, symbol) && (!symbol.startsWith('_Z') || parts.map(inIr).every((p) => symbol.includes(`${p.length}${p}`))));
      }));
    });
  }

  /** Those of `names` that are an ifunc here and no function: which one runs is decided when the program is loaded. The versions of a multiversioned function have its name, and are read. */
  decidedAtLoad(names) {
    const { ir } = this;
    return ir.once(`decided at load ${names.join(' ')}`, () => {
      const ifuncs = new Set([...ir.globals].filter(([, text]) => /^(?:\w+ )*ifunc /.test(text)).map(([symbol]) => symbol));
      return names.filter((n) => this.definedAs([n]).length === 0
        && ([...ifuncs].some((symbol) => isSymbolOf(symbol, n)) || [...ir.aliases].some(([alias, to]) => ifuncs.has(to) && isSymbolOf(alias, n))));
    });
  }

  run() {
    const { session } = this;
    const result = (state, reason, controlHeld = null, units = [], byName = {}) => ({
      state, reason, controlHeld, observationBuilds: session.builds, units: units.map(({ reason: _, ...u }) => u), ...(this.named ? { byName } : {}),
    });
    const front = session.frontEnd();
    if (front.error) return result('NOT_OBSERVED', `writing this unit's IR: ${front.error}`);
    this.ir = new IrModule(front.text);
    const statements = inventory(this.ir);

    if (this.named && this.definedAs(this.named).length === 0) {
      const n = statements.length;
      const units = this.units(this.named);
      if (units.length > 0) return result('NOT_OBSERVED', units[0].reason, null, units, this.byName());
      // Says how much was left alone, so that a scope is never a quiet way past a file.
      return result('NOT_APPLICABLE', `scope.functions names nothing defined in this file${n > 0 ? `; it has ${n} zero write${n === 1 ? '' : 's'}, not examined` : ''}`);
    }

    // Settled by the source alone, wherever the code ends up.
    const [first, open] = this.initialisers(statements);
    this.instances.push(...first.map((s) => ({ ...this.at(s), state: 'NOT_APPLICABLE', reason: INITIALISES, settled: true })));
    let controlHeld = null;
    if (open.length > 0) {
      const failed = this.observe(open);
      controlHeld = failed ? failed.controlHeld : true;
      if (failed) this.instances = [...this.instances.filter((x) => x.settled), ...open.map((s) => ({ ...this.at(s), state: 'NOT_OBSERVED', reason: failed.reason }))];
      if (failed) return result('NOT_OBSERVED', failed.reason, controlHeld, this.units(this.named));
    }
    const units = this.units(this.named);
    const top = worstOf(units);
    // Read as well, for what it says about the others, and no part of the answer.
    const others = this.instances.filter((x) => !this.isPartOf(x, this.named));
    const n = others.length;
    const gone = [...new Set(others.filter((x) => x.state === 'LOST' || x.state === 'NOT_OBSERVED').map((x) => nameIn(this.ir, x.body)))].sort();
    const left = n === 0 ? '' : `; ${n} zero write${n === 1 ? '' : 's'} in functions scope.functions does not name ${n === 1 ? 'is' : 'are'} not part of this answer${gone.length > 0 ? ` (not all known to be there: ${gone.slice(0, 5).join(', ')}${gone.length > 5 ? ` and ${gone.length - 5} more` : ''})` : ''}`;
    return top ? result(top.state, `${top.reason}${left}`, controlHeld, units, this.byName()) : result('ABSENT', NO_CANDIDATE, controlHeld);
  }

  /** The same answer for each function name that was given, of those that are defined here: {name: {state, reason, spans}}. */
  byName() {
    return Object.fromEntries((this.named ?? []).filter((n) => this.definedAs([n]).length > 0 || this.decidedAtLoad([n]).length > 0).map((n) => {
      const units = this.units([n]);
      const { state, reason } = worstOf(units);
      return [n, { state, reason, spans: units.flatMap((u) => u.spans) }];
    }));
  }

  /**
   * Is this instance about one of the functions `names` are the names of? It is when
   * it is in one, from one, or on the way through one, or in a function that is
   * written inside one: a lambda, a method of a local class, a parallel region. One
   * that came by a call that is not known can be about any function that leads to it.
   */
  isAbout(x, names) {
    const { ir } = this;
    const fns = this.definedAs(names).map((f) => ir.functions.get(f));
    const its = [x.body, x.s.fn.symbol, ...x.ways.flatMap((w) => w.map((c) => c.fn.symbol))].map((f) => f.replace(CLONE, ''));
    return its.some((f) => ir.once(`${f} is in ${names.join(' ')}`, () => fns.some((g) => g.symbol.replace(CLONE, '') === f || (ir.functions.has(f) && ir.isInside(ir.functions.get(f), g)))))
      || (x.apart === true && this.calledFrom(names).has(x.s.fn.symbol.replace(CLONE, '')));
  }

  /**
   * The functions that `names` name, those written inside them, and all that they
   * call; with `widest` also those they may call through a pointer that is not known.
   */
  calledFrom(names, widest = false) {
    const { ir } = this;
    return ir.once(`called from ${names.join(' ')} ${widest}`, () => {
      const fns = this.definedAs(names).map((f) => ir.functions.get(f));
      const inside = [...ir.functions.values()].filter((f) => fns.some((g) => f === g || ir.isInside(f, g))).map((f) => f.symbol);
      return new Set([...(widest ? ir.widestClosure(inside) : ir.closure(inside))].map((f) => f.replace(CLONE, '')));
    });
  }

  /**
   * Is it part of the answer? A clear of a secret that is gone, or may be, counts in
   * what the named functions call as well: whether that was inlined is the compiler's
   * choice. In what they may call it counts when it is gone.
   */
  isPartOf(x, names) {
    return names === null || this.isAbout(x, names) || this.isCalled(x, names) || (x.state === 'LOST' && this.calledFrom(names, true).has(x.body.replace(CLONE, '')));
  }

  /** Is it a clear of a secret that is not known to be there, in a function that the named ones call? */
  isCalled(x, names) {
    return (x.state === 'LOST' || (x.state === 'NOT_OBSERVED' && x.attributed)) && this.calledFrom(names).has(x.body.replace(CLONE, ''));
  }

  /** A statement where it is written, for an answer that is not about a body it ends up in. */
  at(s) { return { s, body: s.fn.symbol, ways: [[]], attributed: false, like: s }; }

  /** The statements that write to untouched memory whatever calls them, and the others. */
  initialisers(statements, ir = this.ir) {
    const fresh = new Set(statements.filter((s) => ir.untouched(s.fn, s.ptr, s.insts[0], [])));
    return [[...fresh], statements.filter((s) => !fresh.has(s))];
  }

  /** Build, compare, and settle every instance. Returns {reason, controlHeld} when nothing can be read. */
  observe(statements) {
    const { session } = this;
    const source = session.fromSource();
    if (source.error) return { reason: source.error, controlHeld: null };
    if (/^(?:; ModuleID|source_filename|target datalayout)/m.test(source.text.slice(0, 4096))) return { reason: 'this command line emits LLVM IR, not machine code: code generation happens at link', controlHeld: null };
    this.shipped = new Listing(source.text, this.ir);

    const failed = this.locate(this.ir, statements);
    if (failed) return failed;
    const attempt = (ready) => {
      const plain = { ...this };
      const bodies = this.instances.map((x) => x.body);
      if (!ready() || !this.sameCode(bodies)) { Object.assign(this, plain); return false; }
      return true;
    };
    // Some passes write what the line table says into the code: the counters of
    // --coverage, a sampled profile. There the line table has to stay.
    if (!session.debug && !this.sameCode(this.instances.map((x) => x.body))) {
      session.debug = true;
      session.debug = attempt(() => !this.locate(this.ir, statements));
    }
    // `wipe(key); wipe(tag);` is one statement of wipe() twice in one body. With a
    // copy of wipe() for each call it is two, and each has its own answer. An
    // opaque call has the same answer however it is reached.
    const several = this.instances.filter((x) => !x.state && !x.s.fixed && x.shared);
    if (several.length > 0) {
      const text = withOneCopyPerCall(this.ir, new Set(several.map((x) => x.body)), several.map((x) => x.s.fn.symbol), COPIES);
      const split = text === null ? null : new IrModule(text);
      if (split) attempt(() => !this.locate(split, this.initialisers(inventory(split), split)[1]));
    }
    this.judge();
    // What was only looked at because it could be a clear is one when that is seen.
    this.instances = this.instances.filter((x) => x.reason !== NOT_SHOWN);
    // `s = (struct s){ .fd = -1 };` is no wipe to rely on. What counts is when it is gone.
    for (const x of this.instances) if (x.s.part && x.state === 'PRESENT') settle(x, 'NOT_APPLICABLE', 'gives the object contents that have zeros in them, and that is in the machine code');
    return null;
  }

  // ---- where the statements end up ----------------------------------------------

  /** Build a unit and find the bodies its statements are in. Returns {reason, controlHeld} when that fails. */
  locate(ir, open) {
    const edits = new Edits();
    for (const s of open) edits.mark(s);
    const marked = this.session.assemble(ir, edits);
    const whole = marked.error ? marked : this.session.assemble(ir);
    if (whole.error) return { reason: whole.error, controlHeld: null };
    if (!whole.control) return { reason: 'the control, a clear that cannot be deleted, is not visible in this build\'s assembly, so nothing read from it counts', controlHeld: false };
    Object.assign(this, { ir, open, whole, instances: this.instances.filter((x) => x.settled) });
    // A copy that is not reached says nothing when another copy is.
    const origin = (s) => `${s.fn.symbol.replace(CLONE, '')} ${s.insts[0]}`;
    const reached = new Set(open.filter((s) => this.bodiesIn(marked, s).length > 0).map(origin));
    for (const s of open) {
      const found = this.instancesOf(s, marked);
      this.instances.push(...found);
      if (marked.strays.has(s.id) || (found.length === 0 && this.bodiesIn(marked, s).length > 0)) this.instances.push({ ...this.at(s), state: 'NOT_OBSERVED', reason: 'which functions the code of this statement ends up in could not be established' });
      else if (found.length === 0 && !reached.has(origin(s))) this.instances.push({ ...this.at(s), state: 'NOT_APPLICABLE', reason: NOT_REACHED });
    }
    return null;
  }

  /** Is the code of these bodies the shipped code, under their own names or as copies that were not inlined? */
  sameCode(bodies) {
    return [...new Set(bodies)].every((b) => {
      const emitted = [...this.whole.functions.keys()].filter((f) => f.replace(CLONE, '') === b);
      return emitted.length > 0 ? emitted.every((f) => this.whole.text(f) === this.shipped.text(b)) : !this.shipped.functions.has(b);
    });
  }

  /** The bodies that show the marker of a statement. */
  bodiesIn(marked, s) {
    return [...marked.functions.keys()].filter((b) => this.ir.functions.has(b)
      && marked.marks(b).has(s.id));
  }

  /** The call paths by which `s` was inlined into `body`: those that do not start with a call that is still there. */
  waysIn(listing, body, s) {
    return this.ir.paths(body, s.fn.symbol).filter(([first]) => {
      if (!first) return true;
      const callee = this.calleeAt(first);
      return this.callsTo(listing, body, callee) < this.ir.calls.from.get(body).filter((c) => c.callee === callee).length;
    });
  }

  calleeAt({ fn, line }) { return this.ir.calls.from.get(fn.symbol).find((c) => c.line === line).callee; }

  callsTo(listing, body, callee) {
    const names = this.ir.symbolsOf(callee);
    return names.reduce((n, name) => n + listing.mentions(body, name.replace(CLONE, '')), 0);
  }

  /**
   * The functions with fewer calls to `callee` than in the marked build. There a
   * call was inlined, or deleted as a whole, and only the marker kept it. Any
   * function can be one, by a call through a pointer that the IR does not name.
   */
  without(callee, marked) {
    return marked.once(`fewer calls of ${callee}`, () => {
      const above = new Set([callee]);
      if (callee === callee.replace(CLONE, '')) for (const f of marked.functions.keys()) above.add(f);
      else for (const f of above) for (const c of this.ir.callersOf(f)) above.add(c.fn.symbol);
      return [...above].filter((f) => f !== callee && this.ir.functions.has(f) && this.callsTo(this.whole, f, callee) < this.callsTo(marked, f, callee));
    });
  }

  /** One instance for each body the statement ends up in: those that show the marker, and those that lost a call to one of them. */
  instancesOf(s, marked) {
    const { ir, whole } = this;
    const bodies = new Map(this.bodiesIn(marked, s).map((b) => [b, null])); // body -> the call it lost
    for (const b of bodies.keys()) for (const f of this.without(b, marked)) if (!bodies.has(f)) bodies.set(f, b);
    return [...bodies].filter(([b]) => whole.functions.has(b)).map(([body, lost]) => {
      let known = this.waysIn(whole, body, s);
      // An unrolled loop has more calls than the source: enough are left although some are gone.
      if (known.length === 0 && lost !== null) known = ir.paths(body, s.fn.symbol).filter(([first]) => first && this.calleeAt(first) === lost);
      // It came by a call that is not in the IR as one: from where is not known.
      const apart = known.length === 0;
      const all = apart ? [[]] : known;
      const clears = all.map((w) => (s.unsure ? s.clears(apart ? null : w) : { zero: true, other: false }));
      const ways = all.filter((_, i) => clears[i].zero);
      if (ways.length === 0) return { ...this.at(s), body, ways: all, state: 'NOT_APPLICABLE', reason: 'what it writes here is not known to be zeros, or not to go over more than one element' };
      const fresh = ways.filter((w) => ir.untouched(s.fn, s.ptr, s.insts[0], w)).length;
      const secret = ways.filter((w) => namesSecret(this.namesOf(s, w))).length;
      const lengths = new Set(ways.map((w) => s.length ?? ir.constantAt(s.fn, s.size, s.insts[0], w)));
      return {
        s, body, ways, apart,
        attributed: secret > 0,
        // Memory the function was handed lives on after it. A local's, or that of an
        // allocation made here, can be given up with the clear, while the zeros go on
        // to what was copied out of it.
        outlives: !apart && ways.every((w) => ir.outlives(s.fn, s.ptr, s.insts[0], w, ir.closure([body]))),
        // Whether what is found is about one kind of way in, or about several at once.
        clear: fresh === 0 && !clears.some((c) => c.other) && [0, ways.length].includes(secret),
        mixed: clears.some((c) => c.other),
        shared: all.length > 1,
        like: Object.create(s, { length: { value: lengths.size === 1 ? [...lengths][0] : null } }),
        ...(fresh === ways.length ? { state: 'NOT_APPLICABLE', reason: INITIALISES } : {}),
      };
    });
  }

  /** The names a statement's pointer goes by, and those of what it was found through, up the calls of `way` and then through every caller. */
  namesOf(s, way) {
    const seen = new Set();
    const up = (fn, roots, path, depth) => roots.flatMap((r) => {
      const container = r.from && !seen.has(r.from.ptr + fn.symbol) ? this.ir.roots(fn, r.from.ptr, r.from.at) : [];
      if (r.from) seen.add(r.from.ptr + fn.symbol);
      // An iterator is a local that holds a pointer into what it goes over.
      const held = (r.of ?? []).filter((o) => o.kind === 'alloca' && !seen.has(o.name + fn.symbol)).flatMap((o) => { seen.add(o.name + fn.symbol); return this.ir.kept(fn, o.name).flat(); });
      const names = [...r.names, ...up(fn, [...container, ...(r.of ?? []), ...held], path, depth)];
      if (r.kind !== 'param' || depth > way.length + 3) return names;
      return [...names, ...(path.length > 0 ? path.slice(-1) : this.ir.callersOf(fn.symbol)).flatMap((c) => {
        const i = c.fn.indexOfLine(c.line);
        return up(c.fn, this.ir.roots(c.fn, c.fn.at(i).args[r.index]?.value ?? null, i), path.slice(0, -1), depth + 1);
      })];
    });
    return up(s.fn, this.ir.roots(s.fn, s.ptr, s.insts[0]), way, 0);
  }

  /** The place a statement clears, in the outermost function of `way` that knows the object. */
  placeOf(s, way) { return this.ir.placeOf(s.fn, s.ptr, s.insts[0], way); }

  /**
   * Which objects have to be read for a verdict on these instances: what each of
   * them clears, in every function on the way there. A pointer that was found in
   * memory can point to any local whose address is kept in memory.
   */
  objectsOf(list) {
    const { ir } = this;
    const cleared = new Set();
    const apart = list.some((x) => x.apart); // cleared by a call that is not known: what is given to one can be it
    let found = apart;
    for (const { s, ways } of list) {
      for (const w of ways) {
        for (let k = 0; k <= w.length; k += 1) {
          const { fn, roots } = this.placeOf(s, w.slice(k));
          found ||= roots.some((r) => r.kind === 'memory' || r.kind === 'unknown');
          for (const r of roots) cleared.add(`${fn.symbol} ${r.name}`);
        }
      }
    }
    return (fn, name) => cleared.has(`${fn.symbol} ${name}`) || (found && ir.lends(fn, name)) || (apart && (fn.slots.get(name)?.calls.some((i) => isUnknown(ir, fn, i)) ?? false));
  }

  // ---- the comparisons -----------------------------------------------------------

  judge() {
    const { session, whole } = this;
    // A function the policy names is about its wipe. When none of its targets has
    // a name that says so, all of them count.
    const secretIn = new Set(this.instances.filter((x) => x.attributed).map((x) => x.body));
    for (const x of this.instances) if (!x.state && !secretIn.has(x.body) && this.named && this.isAbout(x, this.named)) x.attributed = true;

    for (const x of this.instances) {
      if (x.state) continue;
      if (this.shipped.text(x.body.replace(CLONE, '')) !== whole.text(x.body)) settle(x, 'NOT_OBSERVED', 'the code of this function is not the same when it is generated from the compiler\'s own IR, so nothing about its statements can be read that way');
      else if (x.s.fixed && whole.reads.call && (x.s.indirect ? whole.clears(x.body).indirect : whole.mentions(x.body, x.s.callee)) > 0) settle(x, 'PRESENT', `the call to ${x.s.callee}${x.s.indirect ? ' through a volatile pointer' : ''} is in the machine code, and the compiler does not know what it does, so it cannot have removed it`);
    }
    const left = () => this.instances.filter((x) => !x.state);
    this.taken = new Map(); // body -> the statements that are out on both sides of its comparisons
    this.texts = { shipped: { listing: whole, edits: new Edits() }, read: null };

    this.measure(left(), 'shipped', (x) => {
      // Of memory that outlives the function and is not given up in it, the compiler
      // may leave out only what is written again.
      x.safe = x.outlives && !givesUp(this.ir, [x.body]);
      // Neither a volatile write nor one that inline assembly is then shown can be
      // deleted. That it is shown is only known as far as the pointers here are.
      x.guarded = this.ir.hasBarriers && x.ways.every((w) => this.meets(x, w, (does) => does.guards));
      // A call that is still there says nothing of the function it runs.
      if (x.s.guess && !hasNone(x.gain) && whole.clears(x.body).indirect > 0) settle(x, 'NOT_APPLICABLE', NOT_SHOWN);
      else if (x.s.volatile) settle(x, ...(x.gain.same ? ['NOT_APPLICABLE', NOT_LEFT] : ['PRESENT', IS_THERE]));
      else if (!x.gain.same && (x.safe || (x.guarded && hasAllOf(x.gain, x.like)))) settle(x, 'PRESENT', IS_THERE);
    });
    if (left().length === 0) return;

    const edits = readersFor(this.ir, this.ir.closure(left().flatMap((x) => [x.body, x.s.fn.symbol])), {
      wanted: this.objectsOf(left()),
      statements: this.open,
      statics: new Set(left().flatMap((x) => x.ways.flatMap((w) => this.placeOf(x.s, w).roots)).filter((r) => this.ir.isStaticScalar(r)).map((r) => r.name)),
      frees: left().some((x) => FREEING_CALL.test(whole.text(x.body))),
    });
    // The question is about the code the shipped build has, so what it inlined is
    // inlined here too, although the readers make every function longer.
    for (const x of left()) for (const c of x.ways.flat()) if (this.callsTo(whole, x.body, this.calleeAt(c)) === 0) edits.inline(c);
    const listing = session.exhausted ? { error: OVER_LIMIT } : session.assemble(this.ir, edits);
    if (listing.error || !listing.control) { for (const x of left()) settle(x, 'NOT_OBSERVED', listing.error ?? NO_CONTROL); return; }
    this.texts.read = { listing, edits };
    this.measure(left(), 'read', (x) => {
      if (x.ways.some((w) => w.some((c) => this.callsTo(listing, x.body, this.calleeAt(c)) > this.callsTo(whole, x.body, this.calleeAt(c))))) settle(x, 'NOT_OBSERVED', 'why the clear is gone could not be read: with something that reads the memory in place there are more calls of the function it is in');
    });

    const spare = this.reduce(left);
    for (const x of left()) if ((x.s.guess || (x.s.indirect && x.mixed)) && hasNone(x.kept)) settle(x, 'NOT_APPLICABLE', NOT_SHOWN);
    const open = () => left().filter((x) => !spare.includes(x));
    for (const x of open()) if (asMuchAs(x.gain, x.kept, x.like) || (x.ways.length === 1 && !x.apart && hasItsCall(x.gain, x.kept, x.like))) settle(x, 'PRESENT', IS_THERE);
    this.findValues(left());
    // What is gone is judged last: what is found to be there can have done its work.
    this.judgeParts(open().filter((x) => !x.gain.same));
    for (const x of open()) this.lose(x, DELETED);
    for (const x of spare.filter((s) => !s.state)) this.explain(x);
    this.reached(spare.filter((x) => !x.state));
  }

  /**
   * Which clears that are gone wrote a value the program goes on with, such as the
   * padding of a last block? The IR says where it reads the object again, but not
   * always which part of it. When that is not where the zeros were, the code is the
   * same with a byte in their place that the compiler does not know.
   */
  findValues(list) {
    for (const x of list) x.isValue = !x.safe && !x.apart && x.ways.every((w) => this.ir.readBack(this.placeOf(x.s, w)));
    this.measure(list.filter((x) => x.isValue && hasNone(x.gain)), 'shipped', (x) => { x.isValue = !x.blurred.same; }, 'blur');
  }

  /**
   * What is left of the clears that make no difference anywhere. A function that
   * is inlined whole and then loses most of its code gives none of them a marker:
   * it can be that this place is not reached at all.
   */
  reached(list) {
    if (list.length === 0) return;
    const edits = this.texts.read.edits.copy();
    for (const x of list) edits.mark(x.s);
    const marked = this.session.exhausted ? { error: OVER_LIMIT } : this.session.assemble(this.ir, edits);
    for (const x of list) {
      if (marked.error) settle(x, 'NOT_OBSERVED', marked.error);
      else if (!this.bodiesIn(marked, x.s).includes(x.body)) settle(x, 'NOT_APPLICABLE', NOT_REACHED);
      else this.lose(x, 'the zero write was deleted, and nothing was found that writes to the memory again', false);
    }
  }

  /** What each instance contributes to its body: `gain` in the shipped code, `kept` where something reads the memory. With `blur`, what its zeros contribute there. */
  measure(list, side, look = () => {}, change = 'remove') {
    const items = list.map((x) => ({ about: [x], out: [x.s], also: this.takenFrom(x.body) }));
    // Instances of one statement that go with the same others are read in one build.
    const by = new Map();
    for (const i of items) {
      const key = [i.out[0].id, ...i.also.map((s) => s.id)].join(' ');
      if (by.has(key)) by.get(key).about.push(...i.about); else by.set(key, i);
    }
    const as = change === 'blur' ? 'blurred' : { shipped: 'gain', read: 'kept', forced: 'forced' }[side];
    this.compare([...by.values()], side, (x, difference) => { x[as] = difference; look(x); }, change);
  }

  /**
   * Of two clears of one object either can go, and taking one out changes nothing:
   * each covers for the other, and what both have lost is seen in neither. So a
   * clear that makes no difference is taken out for good, on both sides, and the
   * others are measured again without it. Returns those that were taken out.
   */
  reduce(left) {
    const spare = [];
    const others = () => left().filter((x) => !spare.includes(x));
    for (;;) {
      const picks = byBody(others()).map((list) => this.needless(list)).filter((l) => l.length > 0);
      if (picks.length === 0) return spare;
      // Do they make no difference either when all of them are gone at once?
      const apart = new Set();
      const items = picks.filter((l) => l.length > 1).map((l) => ({ about: l, out: l.map((x) => x.s), also: this.takenFrom(l[0].body) }));
      for (const side of ['shipped', 'read']) this.compare(items, side, (x, difference) => { if (!difference.same) apart.add(x.body); });
      const rest = [];
      for (const list of picks) {
        const { body } = list[0];
        const out = list.filter((x) => !x.state).slice(0, apart.has(body) ? 1 : undefined);
        spare.push(...out);
        this.taken.set(body, [...this.takenFrom(body), ...out.map((x) => x.s)]);
        rest.push(...others().filter((x) => x.body === body && out.some((o) => this.mayShare(x, o))));
      }
      this.measure(rest, 'shipped');
      this.measure(rest.filter((x) => !x.state), 'read');
    }
  }

  takenFrom(body) { return this.taken.get(body) ?? []; }

  /** Of the open instances of one body, those to take out next. */
  needless(list) {
    const idle = list.filter((x) => x.gain.same && x.kept.same);
    // Of clears in a row the last is the one that counts.
    const before = idle.filter((x) => this.after(x, idle).length > 0);
    if (idle.length > 0) return before.length > 0 ? before : idle;
    // The compiler does not see that a clear is needless when it does not know what cleared the memory before.
    return list.filter((x) => x.gain.same && this.clearedBefore(x, this.instances.filter((o) => o.body === x.body), true)).slice(0, 1);
  }

  /** Can two instances of one body clear the same memory? Two locals, or two allocations, are never one. */
  mayShare(a, b) {
    const own = (x) => (x.ways.length === 1 ? this.placeOf(x.s, x.ways[0]) : null);
    const [p, q] = [own(a), own(b)];
    if (!p || !q || p.fn !== q.fn) return true;
    const known = ({ roots }) => roots.length > 0 && roots.every((r) => r.kind === 'alloca' || r.kind === 'alloc');
    return !known(p) || !known(q) || p.roots.some((r) => q.roots.some((o) => o.name === r.name));
  }

  /**
   * Clears that are in the code in part. Several of those in one body are at the
   * ends of different paths, where clears become one piece of code, or are all
   * deleted while each would be kept without the others. So the body's are read
   * together, and one of them counts as merged only if all of their zeros are there.
   */
  judgeParts(list) {
    // How much of it is there is seen best next to the same code in which it cannot be deleted.
    const { listing, edits } = this.texts.shipped;
    const forced = edits.copy();
    const held = list.filter((x) => !x.state && x.s.kind === 'memset' && !hasNone(x.gain));
    for (const x of held) forced.force(x.s);
    if (held.length > 0 && !this.session.exhausted) {
      this.texts.forced = { listing: this.session.assemble(this.ir, forced), edits: forced };
      if (!this.texts.forced.listing.error) this.measure(held, 'forced', (x) => { if (!hasNone(x.forced) && asMuchAs(x.gain, x.forced, x.like)) settle(x, 'PRESENT', IS_THERE); });
    }
    const parts = list.filter((x) => !x.state);
    const several = byBody(parts).filter((l) => l.length > 1).map((l) => ({ about: l, out: l.map((x) => x.s), also: this.takenFrom(l[0].body) }));
    this.compare(several, 'shipped', (x, gain) => { x.all = gain; });
    this.compare(several, 'read', (x, kept) => {
      if (x.state) return;
      if (hasNone(x.all) && !hasNone(kept)) this.lose(x, 'the zero writes of this statement and of others at the ends of this function were deleted');
      else Object.assign(x, { merged: asMuchAs(x.all, kept, x.like), together: !hasNone(kept) || !hasNone(x.all) });
    });
    const others = (x) => [...new Set(this.instances.filter((o) => o.body === x.body && o.s !== x.s).map((o) => o.s))];
    this.compare(parts.filter((x) => !x.state && x.merged).map((x) => ({ about: [x], out: [x.s], also: others(x) })), 'shipped', (x, gain) => {
      if (!hasNone(gain)) settle(x, 'PRESENT', 'this zero write is in the machine code as one with that of another statement');
    });
    for (const x of parts) {
      if (x.state) continue;
      const { gain, kept, like } = x;
      const had = Math.max(gain.bytes, 0);
      // Where several objects can be cleared, more bytes than the statement has are
      // of several copies of it, and one that is gone can be of an object that is
      // written again. How many bytes the stores of a loop have says nothing there.
      const roots = x.ways.flatMap((w) => this.placeOf(x.s, w).roots);
      const ofOne = !x.apart && roots.length > 0 && roots.every((r) => (r.kind === 'alloca' || r.kind === 'alloc') && r.name === roots[0].name)
        || (x.s.kind !== 'loop' && like.length !== null && kept.bytes <= like.length && kept.calls <= 1);
      if (!x.together && gain.calls <= 0 && kept.calls <= 0 && kept.bytes > had) this.lose(x, had === 0 ? 'the zero write was deleted: what is left of the statement in the machine code writes no zeros' : `the clear was cut short: ${had} bytes of it are written, ${kept.bytes} when something reads the memory afterwards`, gain.calls === 0 && kept.calls === 0 && (had === 0 || ofOne));
      else if (!x.together && isShorter(gain, kept, like)) this.lose(x, `the clear was cut short: it does not have its ${like.length} bytes, and has them when something reads the memory afterwards`, gain.calls >= 0 && ofOne);
      else if (!x.together && !x.apart && roots.every((r) => r.kind !== 'unknown') && sameCodeAs(gain, kept)) settle(x, 'PRESENT', 'the statement adds the same instructions to the function as when something reads the memory afterwards');
      else this.lose(x, 'the machine code changes when the statement is taken out, but how much of the zero write goes with it could not be read', false);
    }
  }

  /**
   * Take statements out and look at the bodies they are in. Each item is {about:
   * instances, out: statements, also: statements that are gone from both sides}.
   * With another `change` the statements `out` are not removed but changed that way.
   * Items that share no body share a build, so the number of builds is about the
   * most statements one body has.
   */
  compare(items, side, look, change = 'remove') {
    const { listing, edits } = this.texts[side];
    const groups = [];
    for (const item of items) {
      const all = new Set([...item.out, ...item.also]);
      const bodies = this.instances.filter((x) => all.has(x.s)).map((x) => x.body);
      let g = groups.find((y) => y.also === item.also.length > 0 && !bodies.some((b) => y.bodies.has(b)));
      if (!g) { g = { also: item.also.length > 0, bodies: new Set(), items: [] }; groups.push(g); }
      for (const b of bodies) g.bodies.add(b);
      g.items.push(item);
    }
    const without = (gone, changed = []) => {
      if (this.session.exhausted) return { error: OVER_LIMIT };
      const all = edits.copy();
      for (const s of new Set(gone)) all.remove(s);
      for (const s of new Set(changed)) all[change](s);
      const out = this.session.assemble(this.ir, all);
      return out.error || out.control ? out : { error: NO_CONTROL };
    };
    // Several groups in a row are often measured against the same base.
    const baseOf = (statements) => {
      const key = [...new Set(statements.map((s) => s.id))].sort().join(' ');
      if (this.texts[side].key !== key) Object.assign(this.texts[side], { key, base: without(statements) });
      return this.texts[side].base;
    };
    for (const g of groups) {
      const also = g.items.flatMap((i) => i.also);
      const base = g.also ? baseOf(also) : listing;
      const bare = base.error ? base : without(also, g.items.flatMap((i) => i.out));
      for (const x of g.items.flatMap((i) => i.about)) {
        const difference = bare.error ? bare : compareBodies(base, bare, x.body, x.like);
        if (difference.error) settle(x, 'NOT_OBSERVED', difference.error); else look(x, difference);
      }
    }
  }

  // ---- what a deleted clear means -------------------------------------------------

  /** A clear that makes no difference even where something reads the memory: it was not needed, if what made it needless is found. */
  explain(x) {
    const seen = x.kept.same; // the compiler found it needless too
    const before = this.clearedBefore(x, this.instances.filter((o) => o.body === x.body && (seen || o.state === 'PRESENT')), !seen);
    if (x.safe || (seen && x.ways.every((w) => this.meets(x, w, (does) => does.writes)))) settle(x, 'NOT_APPLICABLE', REPLACED);
    else if (before) settle(x, 'NOT_APPLICABLE', `deleted because line ${this.lineOf(before)} clears the memory before it, and nothing was written there since`);
    else if (seen && x.guarded) settle(x, 'NOT_APPLICABLE', NOT_LEFT);
    else if (!seen) this.lose(x, DELETED);
  }

  /**
   * Does every way on from a clear come to an instruction `is` holds for before the
   * object is given up? `is` is given what the instruction does with the object, its
   * number, and the place that is cleared.
   */
  meets({ s }, way, is) {
    const places = [];
    return this.ir.onEveryWay(s.fn, s.insts[s.insts.length - 1], way, (fn, i, inner) => {
      places[inner.length] ??= this.placeOf(s, inner);
      const place = places[inner.length];
      const [root] = place.roots;
      // The statement itself, met again round a loop.
      if (inner.length > 0 ? fn.body[i].line === inner[0].line : s.insts.includes(i)) return null;
      if (this.ir.isLast(fn, i)) return false;
      if (place.fn !== fn) return null;
      const d = fn.at(i);
      if (d.op === 'call' && d.callee?.startsWith('llvm.lifetime.end') && d.args.some((a) => a.value === root?.name)) return false;
      const does = this.ir.does(fn, i, place);
      if (does.fills && (isFree(this.ir, fn, i) || freesWhatItIsGiven(this.ir, this.ir.calleeOf(fn, i)))) return false;
      return is(does, i, place) || null;
    });
  }

  /**
   * The instance of `list` by which the memory `x` clears is certain to have been
   * cleared before, with nothing written to it since, or null. `whole` asks for one
   * that is known to clear as much. With `strangers` false, what is not seen here (a
   * function that is only declared, another thread) is taken not to have written to it
   * without being given it, even where it may know the address.
   */
  clearedBefore(x, list, whole, strangers = true) {
    let by = null;
    const cleared = x.ways.every((w) => {
      const lines = new Map(); // a function on the way -> the lines there that clear the place, and by what
      for (let k = 0; k <= w.length; k += 1) {
        const place = this.placeOf(x.s, w.slice(k));
        if (place.fn !== (w[k]?.fn ?? x.s.fn)) continue;
        lines.set(place.fn, new Map(list.filter((o) => o !== x).flatMap((o) => this.linesOf(o, place, whole ? x : null).map((l) => [l, o]))));
      }
      return this.ir.untouched(x.s.fn, x.s.ptr, x.s.insts[0], w, (fn, i) => {
        const found = lines.get(fn)?.get(fn.body[i].line);
        by ??= found ?? null;
        return found !== undefined;
      }, { strangers });
    });
    return cleared ? by : null;
  }

  /** What is there in the functions called on the way to `x` that were not inlined, seen from the call. */
  inCalled(x) {
    const { ir, whole } = this;
    const own = this.instances.filter((o) => o.state === 'PRESENT' && o.ways.length === 1 && o.body !== x.body);
    const fns = new Set([x.s.fn, ...x.ways.flatMap((w) => w.map((c) => c.fn))]);
    return [...fns].flatMap((fn) => (ir.calls.from.get(fn.symbol) ?? []).flatMap((c, _, calls) => (
      this.callsTo(whole, x.body, c.callee) < calls.filter((o) => o.callee === c.callee).length ? [] : own.filter((o) => o.body === c.callee).map((o) => {
        const way = [{ fn, line: c.line }, ...o.ways[0]];
        return { ...o, ways: [way], like: Object.create(o.s, { length: { value: o.s.length ?? ir.constantAt(o.s.fn, o.s.size, o.s.insts[0], way) } }) };
      }))));
  }

  /** The lines of the function `place` is in by which an instance clears it, all of it when `x` is given. */
  linesOf({ s, ways, like }, place, x) {
    if (ways.length !== 1) return [];
    const [way] = ways;
    const fns = [...way.map((c) => c.fn), s.fn];
    const k = fns.indexOf(place.fn);
    const its = k === -1 ? null : this.placeOf(s, way.slice(k));
    if (its?.fn !== place.fn || its.roots.length !== 1 || place.roots.length !== 1 || !its.roots[0].name || its.roots[0].name !== place.roots[0].name) return [];
    if (x && !(its.steps && place.steps && String(its.steps) === String(place.steps) && like.length !== null && x.like.length !== null && like.length >= x.like.length)) return [];
    // A function that clears only on some ways through it is no clear at its call.
    if (!fns.slice(k + 1).every((fn, n) => fn.alwaysRuns(k + 1 + n < way.length ? [way[k + 1 + n].line] : s.insts.map((i) => fn.body[i].line)))) return [];
    if (k < way.length) return [way[k].line];
    return s.kind === 'loop' ? this.ir.loopOf(s.fn, s.insts[0], its.roots[0].name) : s.insts.map((i) => s.fn.body[i].line);
  }

  /**
   * Can what `x` clears be in memory in the shipped code? A small local can be in
   * registers for all of its life. There is no memory to clear then, and the clear
   * goes with it. Its name is no evidence: when it is gone from the optimised IR, its
   * bytes can still be in a temporary, in a copy made for a call, or where the code
   * generator puts a vector to get at its elements. A function that uses no stack at
   * all has none of these.
   */
  inMemory({ s, ways, body, apart }) {
    // What is passed by value to a function that was inlined is a local of its caller.
    const isLocal = ({ fn, roots }) => roots.length > 0 && roots.every((r) => r.kind === 'alloca' || (r.byval && fn.symbol !== body));
    // The locals of a coroutine are in a frame that is not on the stack.
    return apart || this.ir.declared.has('llvm.coro.begin') || this.whole.usesStack(body) || !ways.every((w) => isLocal(this.placeOf(s, w)));
  }

  /** A statement whose zero write is not there, or (`sure` false) not known to be. */
  lose(x, reason, sure = true) {
    // As far as the pointers can be followed a barrier is shown what is left of it.
    const certain = sure && (!x.guarded || hasNone(x.gain));
    if (x.safe) settle(x, 'NOT_APPLICABLE', REPLACED);
    else if (certain && hasNone(x.gain) && !this.inMemory(x)) settle(x, 'NOT_APPLICABLE', NOT_IN_MEMORY);
    else if (!x.attributed) {
      if (x.isValue) settle(x, 'NOT_APPLICABLE', 'the program reads the zeros again: they are a value it works with, and not the end of what was there');
      else if (this.isTheLibrarys(x)) settle(x, 'NOT_APPLICABLE', `${reason}; a library clears an object of its own, and its target is not known to be secret`);
      else settle(x, 'NOT_OBSERVED', certain && hasNone(x.gain) ? UNATTRIBUTED_LOSS : `${reason}; ${UNNAMED}`);
    } else settle(x, ...this.verdict(x, reason, certain));
  }

  /** What to say of a clear of a secret that is gone: LOST, unless something says that it may not have been a wipe, or that another did its work. */
  verdict(x, reason, certain) {
    const there = this.instances.filter((o) => o.state === 'PRESENT' && o.body === x.body);
    const [later] = this.after(x, there);
    const earlier = [...there, ...this.inCalled(x)].filter((o) => o.attributed);
    const before = this.clearedBefore(x, earlier, false);
    const maybe = before ?? this.clearedBefore(x, earlier, false, false);
    if (x.isValue) return ['NOT_OBSERVED', `${reason}; the program reads the zeros again, so whether they are a wipe or a value could not be established`];
    if (later) return ['NOT_OBSERVED', `${reason}; line ${this.lineOf(later)} clears the same object after it, but that it clears as much could not be established`];
    if (before) return ['NOT_OBSERVED', `${reason}; line ${this.lineOf(before)} clears the same object before it, but that it clears as much could not be established`];
    if (maybe) return ['NOT_OBSERVED', `${reason}; line ${this.lineOf(maybe)} clears the same object before it, but whether something that may know the address, a function called since then or another thread, wrote to it could not be established`];
    // `map[1]` makes a node, and drops it again when there is one: nothing was in it.
    if (x.apart && isSystemHeader(this.ir.fileOf(this.ir.functions.get(x.body)))) return ['NOT_OBSERVED', `${reason}; how the library function it is in comes to it could not be established`];
    if (!x.clear) return ['NOT_OBSERVED', `${reason}; which of the calls that lead to it this is about could not be established`];
    // `memset(&key, 0, sizeof key); key.proto = 6; look_up(&key);` starts a new use.
    const isNew = (does, i, { fn, roots: [root] }) => does.fills || (does.sets && this.ir.usedAfter(fn, i, root));
    if (!x.apart && x.ways.every((w) => this.meets(x, w, isNew))) return ['NOT_OBSERVED', `${reason}; the object is given new contents on every way on from here, so whether this is the end of one use or the start of the next could not be established`];
    // A swap clears one object that is written next, and one whose own clear stays.
    if (!x.apart && this.ir.hasBarriers && x.ways.every((w) => this.meets(x, w, (...on) => isNew(...on) || on[0].guards))) return ['NOT_OBSERVED', `${reason}; which of the calls that lead to it this is about could not be established`];
    return [certain ? 'LOST' : 'NOT_OBSERVED', reason];
  }

  /**
   * Is this a clear that a system header makes of an object of its own, such as the
   * buckets of a hash table? It is the program's when the program names the object
   * or passes the zero.
   */
  isTheLibrarys({ s, ways }) {
    if (!isSystemHeader(s.file)) return false;
    return ways.every((w) => {
      const { fn, roots } = this.placeOf(s, w);
      const mine = (f) => !isSystemHeader(this.ir.fileOf(f));
      if (mine(fn) && roots.some((r) => r.kind !== 'unknown')) return false;
      return !w.some((c, k) => mine(c.fn) && s.clears(w.slice(k + 1)).zero === false);
    });
  }

  /** Of `list`, the instances that clear the same object as `x` on every way on from it. */
  after(x, list) {
    return list.filter((o) => o !== x && o.body === x.body && x.ways.length === 1 && !x.apart
      && this.meets(x, x.ways[0], (_, i, place) => this.linesOf(o, place, null).includes(place.fn.body[i].line)));
  }

  // ---- the answer -------------------------------------------------------------------

  /** The line to show: the innermost place in the file itself on the way to the statement. */
  lineOf({ s, ways }) {
    if (s.file === this.ir.source || !ways[0]) return s.line;
    const inFile = [...ways[0]].reverse().map((c) => this.ir.locate(c.fn, c.fn.indexOfLine(c.line))).find((at) => at.file === this.ir.source);
    return inFile?.line ?? s.line;
  }

  /** The answer by function: of all instances, or of those that are part of the one about `names`. */
  units(names) {
    const by = new Map();
    const spansOf = (name) => { if (!by.has(name)) by.set(name, []); return by.get(name); };
    const read = new Set(); // functions some wipe of which was read, wherever its code is
    for (const x of this.instances) {
      if (!this.isPartOf(x, names)) continue;
      const name = nameIn(this.ir, x.body);
      const ways = x.ways.map((w) => w.map((c) => nameIn(this.ir, c.fn.symbol)).reverse());
      const through = [nameIn(this.ir, x.s.fn.symbol), ...ways.flat()];
      const [state, reason] = names === null || this.isAbout(x, names) || this.isCalled(x, names) ? [x.state, x.reason]
        : ['NOT_OBSERVED', `${x.reason}; whether ${names.join(', ')} calls ${name}, whose address is used, could not be established`];
      const span = { line: this.lineOf(x), state, reason, attributed: x.attributed, from: [...new Set(through)].filter((f, i) => f !== name && (i === 0 || ways.every((w) => w.includes(f)))) };
      if (!spansOf(name).some((o) => JSON.stringify(o) === JSON.stringify(span))) spansOf(name).push(span);
      if (x.state === 'NOT_APPLICABLE') continue;
      for (const f of [name, ...through]) read.add(f);
      for (const n of names ?? []) if (this.isAbout(x, [n])) for (const f of this.definedAs([n])) read.add(nameIn(this.ir, f));
    }
    const asked = new Set(names === null ? [] : this.definedAs(names).map((f) => nameIn(this.ir, f)));
    for (const name of asked) if (!read.has(name)) spansOf(name);

    const open = (names === null ? [] : this.decidedAtLoad(names)).map((n) => ({
      function: n, state: 'NOT_OBSERVED', readAt: null, spans: [], reason: `${n} is an ifunc: which function runs is decided when the program is loaded; name the functions it can be in scope.functions`,
    }));
    return [...by].map(([name, spans]) => {
      spans.sort((a, b) => a.line - b.line);
      const at = (s) => `line ${s.line} (${name}${s.from.length > 0 ? `, inlined from ${s.from[0]}` : ''}): ${s.reason}`;
      const first = (state) => spans.find((s) => s.state === state && s.attributed) ?? spans.find((s) => s.state === state);
      const worst = first('LOST') ?? first('NOT_OBSERVED') ?? first('PRESENT');
      const readAt = spans.some((s) => s.state !== 'NOT_APPLICABLE') ? READ_AT_FUNCTION : null;
      if (worst) return { function: name, state: worst.state, readAt, spans, reason: at(worst) };
      if (!asked.has(name) || read.has(name)) return { function: name, state: 'NOT_APPLICABLE', readAt, spans, reason: at(spans[0]) };
      return { function: name, state: 'NOT_OBSERVED', readAt, spans, reason: `${name} is named in scope.functions and ${spans.length === 0 ? 'has no zero write that could be a wipe' : `none of its zero writes is a wipe: ${at(spans[0])}`}` };
    }).concat(open);
  }
}
