// What the plugin's record and the generated code say, and what may be concluded.
//
// Pure functions over text and parsed records: no compiler is run here.
//
// Two readings exist because the first one stops too early. `ir-checkpoints`
// reads IR, and a wipe of up to 256 bytes that is still in the IR at -O1 is
// deleted by clang 18's code generator (measured, README.md). Calling that
// PRESENT would have the driver record a "restored" candidate with no wipe in it.

import { detectCallLike, detectInlineZeroStore, extractFunctionBody } from '../../eval/second-vendor/lib/asm-oracle.mjs';
import {
  NotObserved, bodyRange, calleeOf, debugNodes, escapeRe, isCall, parseFunction, positionOf, ref, refuse, subprogramOf, subprogramRef,
} from './ir-function.mjs';
import { doubtAboutPaths, fillOf, isZeroStore, lengthOf, mayBeMerged } from './last-wipe.mjs';

export { NotObserved };

export const RECORD_SCHEMA_VERSION = 'ir-checkpoints-v0';

const count = (v, what) => (Number.isInteger(v) && v >= 0 ? v : refuse(`the plugin's record has no ${what}`));

// ── the plugin's record ─────────────────────────────────────────────────────

/**
 * Check a record against the binding it was asked for and return the counts of
 * the subject and of the control.
 *
 * The plugin was built to compare two points of one pipeline. Here it runs over
 * finished IR with a pass that changes nothing, so its two points are the same
 * point: only PRESENT and ABSENT can come back, and a record whose two readings
 * differ is not the reading this observer asked for.
 */
export function readRecord(text, b) {
  let r;
  try {
    r = JSON.parse(text);
  } catch {
    refuse('the plugin\'s record is not JSON');
  }
  if (r?.schemaVersion !== RECORD_SCHEMA_VERSION) {
    refuse(`the plugin's record is ${JSON.stringify(r?.schemaVersion ?? null)} and this observer reads ${RECORD_SCHEMA_VERSION}`);
  }
  const want = { propertyId: b.property, extractor: b.extractor, subjectUnit: b.function, controlUnit: b.control };
  for (const [key, value] of Object.entries(want)) {
    if (r[key] !== value) refuse(`the plugin's record is about ${key} ${JSON.stringify(r[key] ?? null)} and ${JSON.stringify(value)} was asked for`);
  }
  if (r.control?.held !== true) {
    refuse(`the control did not hold: ${b.control} is not in the module, has none of the effect symbols, or (for ir.dominating-call) `
      + 'the negative control read as dominated. A subject read next to a control that did not hold is not a reading');
  }
  const { preOptIr: first, postOptIr: last } = r.subject ?? {};
  if (first?.unitPresent !== true || last?.unitPresent !== true) refuse(`${b.function} is not a definition in the module`);
  const effect = count(last.effect, 'subject effect count');
  if (count(first.effect, 'subject effect count') !== effect) refuse('the plugin\'s two readings of the same IR differ');
  const state = r.verdict?.state;
  if (!['PRESENT', 'ABSENT'].includes(state) || (state === 'PRESENT') !== (effect > 0)) {
    refuse(`the plugin's verdict is ${JSON.stringify(state ?? null)} for an effect count of ${effect}`);
  }
  return {
    effect,
    effectCallSites: count(last.effectCallSites, 'effectCallSites'),
    llvm: r.toolchain?.clang ?? null,
    state,
    zeroStores: count(last.zeroStores, 'zeroStores'),
  };
}

// ── the IR text ─────────────────────────────────────────────────────────────

/** `clang version 18.1.3` out of `llvm.ident`, when the module names exactly one. */
export function producerVersion(ir) {
  const found = new Set([...ir.matchAll(/^![0-9]+ = !\{!"[^"]*\bclang version (\d+\.\d+\.\d+)[^"]*"\}$/gm)].map((m) => m[1]));
  return found.size === 1 ? [...found][0] : null;
}

/** Pre-link IR of an LTO build. What ships is generated at the link, from other IR. */
export const isLtoModule = (ir) => /^![0-9]+ = !\{i32 \d+, !"(?:ThinLTO|EnableSplitLTOUnit)",/m.test(ir);

/** Position-independent code, as clang writes it down. `llc` does not read it from there. */
export const isPic = (ir) => /^![0-9]+ = !\{i32 \d+, !"PIC Level",/m.test(ir);

/** What clang asks its code generator for at each level the driver can report. */
const CODEGEN_LEVEL = new Map([['-O0', '0'], ['-O', '1'], ['-O1', '1'], ['-O2', '2'], ['-Os', '2'], ['-Oz', '2'], ['-O3', '3']]);

/** `undefined` for a level this observer does not know. */
export const codegenLevel = (profile) => CODEGEN_LEVEL.get(profile);

/** The options that make `llc` write what clang wrote. The live tests compare the two. */
export const codegenArgs = (ir, profile) => [`-O${codegenLevel(profile)}`, `-relocation-model=${isPic(ir) ? 'pic' : 'static'}`];

/** The source file the module says it was made from, or null. */
export function sourceFilename(ir) {
  const quoted = /^source_filename = "([^"]*)"$/m.exec(ir)?.[1];
  // Anything that is not plain ASCII is written as the bytes of its UTF-8 form.
  return quoted === undefined ? null
    : Buffer.from(quoted.replace(/\\([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))), 'latin1').toString('utf8');
}

/**
 * Clang marks every function of an -O0 build `optnone`. A body without it was not
 * compiled at -O0, whatever `--profile` says: the driver reads `-Ofast` as no
 * `-O` at all and reports `-O0` for it.
 */
export function isOptnone(ir, fn) {
  const lines = ir.split('\n');
  const group = /\s#(\d+)\b[^#]*\{\s*$/.exec(lines[bodyRange(lines, fn)[0]]);
  return group !== null && lines.some((l) => l.startsWith(`attributes #${group[1]} = {`) && /\boptnone\b/.test(l));
}

/**
 * Refuse a function whose IR does not say where its instructions came from.
 *
 * The plugin counts calls in a function after inlining. A `static` helper that
 * clears its own statistics leaves a memset in the caller at -O2, just as the
 * caller's own wipe is deleted there, and the count is one before and one after.
 * Only the line tables tell the two apart. They add no instruction (compared at
 * all six levels, README.md), so asking for them costs the build nothing.
 */
export function requireLineTables(ir, fn) {
  const lines = ir.split('\n');
  if (subprogramRef(lines[bodyRange(lines, fn)[0]]) === undefined) {
    refuse(`compile with -gline-tables-only (or -g): the IR has no line tables for ${fn}, so a call written in it cannot `
      + 'be told from one inlined into it');
  }
}

/**
 * Is there a copy of `fn` inside another function? The plugin reads the function
 * under its own name, and a copy is optimised for its caller: a check whose
 * argument is a constant there can be gone in the copy only.
 */
export function hasInlinedCopy(ir, fn) {
  const nodes = debugNodes(ir);
  const own = subprogramRef(ir.split('\n')[bodyRange(ir.split('\n'), fn)[0]]);
  return [...nodes.values()].some(({ kind, text }) => kind === 'DILocation' && ref(text, 'inlinedAt') !== undefined
    && subprogramOf(nodes, ref(text, 'scope'))?.id === own);
}

/**
 * The calls in `fn` to one of `symbols`, by the plugin's own matching rule
 * (`matchesSymbol`), each with its place in the source of `fn` (`positionOf`).
 * `place` is null when it has none.
 */
export function effectSites(ir, fn, symbols, f = parseFunction(ir, fn)) {
  const nodes = debugNodes(ir);
  const own = subprogramRef(f.define);
  return f.instructions.flatMap((instruction) => {
    const { text } = instruction;
    const callee = calleeOf(text);
    if (callee === undefined || !symbols.some((s) => callee === s || callee.startsWith(`${s}.`))) return [];
    const place = positionOf(nodes, own, text);
    return [{ callee, instruction, line: place?.line ?? 0, place, text }];
  });
}

/**
 * Was the call inlined through nothing but a header's wrapper of that very
 * function? With `-D_FORTIFY_SOURCE` glibc's `memset` is an inline function whose
 * one statement is the real call, so the call the user wrote is this one. A
 * helper of the project's own is not that: how many wipes it had does not show.
 */
const isOwnWrapper = ({ callee, place }) => place.through
  .every((name) => callee === name || callee === `__${name}_chk` || callee.startsWith(`llvm.${name}.`));

/**
 * The IR half of the answer: PRESENT or ABSENT with the calls it rests on, or a
 * refusal.
 *
 * The binding names the calls by their place in the source, and each place has to
 * have one. Counting them is not enough: at -O2 a loop that clears an array of
 * its own becomes a memset, an unrolled one is there twice,
 * `-ftrivial-auto-var-init` adds one where the buffer is declared, and any of
 * these makes up the number when the wipe itself has gone.
 *
 * @param {{line: number, from: number, to: number}[]} declared the places, from
 *        `declaredPlaces`
 */
export function irState({ b, declared, facts, ir }) {
  if (b.extractor === 'ir.dominating-call') return { calls: [], state: facts.state };
  const f = parseFunction(ir, b.function);
  const sites = effectSites(ir, b.function, b.effectSymbols, f);
  if (sites.length !== facts.effectCallSites) {
    refuse(`the plugin counted ${facts.effectCallSites} effect call(s) in ${b.function} and ${sites.length} were found in the IR text`);
  }
  const absent = { calls: [], state: 'ABSENT' };
  const isWipe = b.extractor === 'ir.wipe-effect';
  // For ir.guarded-call the plugin's zero also covers a call that is still there
  // under a branch that no longer tests anything.
  if (!isWipe && facts.effect === 0) return absent;

  const untouched = isOptnone(ir, b.function);
  const at = (place, d) => place !== null && place.line === d.line && place.column >= d.from && place.column <= d.to;
  const calls = [];
  const missing = [];
  for (const d of declared) {
    const here = sites.filter((s) => at(s.place, d));
    if (here.length === 0) missing.push(d);
    const inlined = here.find((s) => !isOwnWrapper(s));
    if (inlined) {
      refuse(`the call on line ${d.line} of ${b.function} was inlined (${inlined.place.through.filter(Boolean).join(', ')}), and how many effect `
        + 'calls it had does not show. Mark that function noinline');
    }
    if (untouched && here.length > 1) {
      refuse(`line ${d.line} of ${b.function} has ${here.length} effect calls at one place, a macro for example. One of them could stand in for `
        + 'the other. Write them as separate calls and declare each');
    }
    calls.push(...here);
  }
  const lines = missing.map((d) => d.line).join(', ');

  if (missing.length > 0) {
    if (sites.some((s) => s.place === null)) {
      refuse(`${b.function} has no effect call left for line ${lines}, and has one the optimiser made out of several calls, which has no line. `
        + 'Whether the missing one is in it cannot be told');
    }
    const nodes = debugNodes(ir);
    const own = subprogramRef(f.define);
    const others = f.instructions.map(({ text }) => ({ place: positionOf(nodes, own, text), text }))
      .filter(({ place }) => place === null || missing.some((d) => at(place, d)));
    const checked = others.map(({ text }) => calleeOf(text)).find((c) => b.effectSymbols.some((s) => c === `__${s.replace(/^llvm\./, '')}_chk`));
    if (checked !== undefined) refuse(`line ${lines} of ${b.function} calls ${checked}, which is not among the effectSymbols. Add it`);
    if (!isWipe) return absent;
    if (untouched) {
      refuse(`${b.function} has no effect call for line ${lines} at -O0, where nothing is removed. Either that line is not a call to one of `
        + 'the effectSymbols or it was not compiled');
    }
    // A small memset becomes a plain store, with the position of the memset.
    if (others.some(({ text }) => isZeroStore(text))) {
      refuse(`${b.function} has no effect call left for line ${lines} and has a plain store of zero that may be what became of it`);
    }
    if (mayBeMerged(ir, f, sites.filter((s) => fillOf(s) !== 'other'), (s) => calls.includes(s))) {
      refuse(`${b.function} has no effect call left for line ${lines}, and one that is left may have been made out of both`);
    }
    return absent;
  }

  if (isWipe) {
    const other = calls.find((s) => fillOf(s) === 'other');
    if (other) refuse(`the call on line ${other.line} of ${b.function} does not fill with a constant zero`);
    if (!untouched) {
      const where = ({ text }) => {
        const line = positionOf(debugNodes(ir), subprogramRef(f.define), text)?.line;
        return `${isCall(text) ? `the call to ${calleeOf(text) ?? 'an unnamed function'}` : 'the store'}${line === undefined ? '' : ` on line ${line}`}`;
      };
      const doubt = doubtAboutPaths(ir, f, calls, where);
      if (doubt !== null) refuse(`in ${b.function}, ${doubt}`);
    }
  }
  return { calls, state: 'PRESENT' };
}

const KNOCKED_OUT = 'vibeguard_knocked_out_site';

/**
 * The module with one effect call taken out: an intrinsic is deleted
 * (`llvm.memset` returns nothing, so no value goes missing) and any other callee
 * is replaced by a function that is not on the list.
 */
export function knockOut(ir, { callee, instruction: { first, last } }) {
  const lines = ir.split('\n');
  if (callee.startsWith('llvm.')) {
    lines.splice(first, last - first + 1);
  } else {
    lines[first] = lines[first].replace(new RegExp(`@"?${escapeRe(callee)}"?\\(`), `@${KNOCKED_OUT}(`);
    lines.push(`declare void @${KNOCKED_OUT}()`, '');
  }
  return lines.join('\n');
}

// ── the generated code ──────────────────────────────────────────────────────

function codeOf(listing, fn) {
  const body = extractFunctionBody(listing, fn);
  return body === null ? refuse(`the generated code has no delimited body for ${fn}`) : body.lines;
}

/** Bytes written by one x86-64 instruction that `detectInlineZeroStore` reports; 0 when its width is not known here. */
const WIDTH = { b: 1, w: 2, l: 4, q: 8, x: 16, y: 32, z: 64 };
const widthOf = ({ form, line, reg }) => WIDTH[form === 'vector' ? reg[0] : /^mov([bwlq])\b/.exec(line)?.[1]] ?? 0;

/** What a listing has for the listed symbols in one function: calls, and bytes of zero written in line. */
export function codeEvidence(listing, fn, symbols) {
  const lines = codeOf(listing, fn);
  // No listing contains `llvm.memset`; the code generator calls `memset` for it.
  const names = [...new Set(symbols.map((s) => (s.startsWith('llvm.memset') ? 'memset' : s)))];
  return {
    bytes: detectInlineZeroStore(lines).reduce((sum, store) => sum + widthOf(store), 0),
    calls: detectCallLike(lines, names).length,
  };
}

const instructionsOf = (listing, fn) => codeOf(listing, fn)
  .filter((l) => /^\s+[a-z]/.test(l)).map((l) => l.replace(/#.*/, '').trim()).join('\n');

/**
 * What each of `sites` put into the generated code of `fn`.
 *
 *   kept     taking the call out takes out a call, or in-line zeroing of its whole length
 *   gone     taking it out changes no instruction: the code generator had deleted it
 *   unclear  the code changes, and not in a way this reader has a name for
 *
 * The length matters because a small wipe becomes several stores and the code
 * generator deletes them one by one. With two local buffers cleared at the end of
 * a function, clang 18 leaves three of the four stores of one of them at -O1.
 *
 * Reading the one listing on its own would not do: an unrelated `int found = 0;`
 * is a zero write too, and it would vouch for a wipe the code generator deleted.
 *
 * @param {(ir: string) => string} generate IR text to assembly listing
 */
export function codeStates({ ir, listing, fn, symbols, sites, generate }) {
  const whole = codeEvidence(listing, fn, symbols);
  return sites.map((site) => {
    const without = generate(knockOut(ir, site));
    const rest = codeEvidence(without, fn, symbols);
    if (rest.calls < whole.calls || whole.bytes - rest.bytes >= lengthOf(site)) return 'kept';
    return instructionsOf(without, fn) === instructionsOf(listing, fn) ? 'gone' : 'unclear';
  });
}
