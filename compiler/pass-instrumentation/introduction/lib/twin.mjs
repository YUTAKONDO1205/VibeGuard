// The assembly-free twin: what this compiler emits for this source when no
// assembler text reaches it.
//
// WHY A NAME CANNOT BE THE BASELINE. `_ZTV13pc04_Silencer` is spelled like a
// virtual table, so a rule about spelling explains it -- and an injected function
// can be called that. The same holds for every other shape the toolchain uses: a
// thunk, a template instantiation, `asan.module_ctor`, `OUTLINED_FUNCTION_0`.
// Checking the symbol type as well would not be enough, since most of those are
// functions anyway. What an injected symbol cannot have is a definition in the
// compiler's own output, and that can be measured.
//
// HOW. The object is compiled from the source. The twin is compiled from the
// optimised IR of the same compilation, by the same code generator with the same
// flags, after every piece of assembler text has been taken out of that IR
// (`withoutAssembly` in irsyms.mjs). Assembler text is the only thing LLVM carries
// from the source to the object without reading it. So what assembler text put into
// the object is not in the twin, and neither is the work of a tool the twin's
// compilation did not go through.
//
// The reverse does not hold: they differ in more than what the text put there. Around
// an `asm` whose text is gone the code generator can merge blocks, allocate registers
// or place padding differently. That is why sizes and offsets are not compared, and
// why a call made more often than in the twin is Unresolved and not a finding. Without
// assembler text the two come out byte-identical, given that the IR text carries the
// order of each value's uses. When it did not, the object had 47 loads of one address
// and the twin 21, for a file nobody had touched.
//
// This also covers, without a list, everything that appears after the front end
// and is normal: sanitizer instrumentation, a `malloc` and `memset` folded into
// `calloc`, `sin` and `cos` merged into `sincos`, unwind tables, constant pools,
// the group signatures a COMDAT leaves in the symbol table.
//
// Everything here is a pure comparison of two element lists; compile.mjs makes
// them.
//
// Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).

/** @param {object[]} elements  `objectElements` of the twin */
export function twinIndex(elements) {
  const symbols = new Map();
  const calls = new Map();
  const initialisers = new Map();
  // The executable ones, which are the ones that are elements.
  const sections = new Map();
  // Gap sizes: in front of a symbol, and at the end of a section.
  const gaps = { before: new Map(), trailing: new Map() };
  for (const el of elements) {
    if (el.kind === 'symbol') {
      symbols.set(el.name, { ...el.detail, where: el.where });
    } else if (el.kind === 'extcall' || el.kind === 'call') {
      const callers = new Map();
      for (const c of el.detail?.callers ?? []) {
        for (const name of c.names) callers.set(name, (callers.get(name) ?? 0) + c.sites);
      }
      calls.set(el.name, callers);
    } else if (el.kind === 'initialiser') {
      const key = `${el.where}\0${el.name}`;
      initialisers.set(key, (initialisers.get(key) ?? 0) + 1);
    } else if (el.kind === 'section') {
      const seen = sections.get(el.name) ?? { flags: [], align: 1 };
      sections.set(el.name, {
        flags: [...seen.flags, ...(el.detail?.flags ?? [])],
        align: Math.max(seen.align, el.detail?.align ?? 1),
      });
      for (const g of el.detail?.gaps ?? []) {
        if (g.before === null) gaps.trailing.set(el.name, Math.max(g.size, gaps.trailing.get(el.name) ?? 0));
        else gaps.before.set(g.before, g.size);
      }
    }
  }
  return { symbols, calls, initialisers, sections, gaps };
}

/** What is left of a gap once the padding that aligns its end has been taken off. */
const beyondPadding = (offset, size, align) => size - ((align - (offset % align)) % align);

/**
 * The gaps of an executable section that the compiler's own output does not
 * account for.
 *
 * In front of a symbol the compiler leaves the padding that aligns it, and under
 * some mitigations a fixed number of bytes after that. The padding depends on where
 * the function before it ends, so it differs between the two objects; the fixed
 * bytes do not. A gap is accounted for when one alignment gives both objects the
 * same number of fixed bytes, or none for a symbol the twin does not have.
 *
 * The alignment is one the twin's section has. The object's own is no bound: a
 * `.p2align 14` in assembler text raises it, and sixteen kilobytes of code would
 * then have been padding.
 *
 * What stays unseen is code that fits where padding could be: shorter than the
 * alignment, and in front of it a function that also changed its size.
 */
export function unaccountedGaps(section, twin) {
  const limit = twin.sections.get(section.name)?.align ?? 1;
  return (section.detail?.gaps ?? []).filter((g) => {
    if (g.before === null) return g.size > (twin.gaps.trailing.get(section.name) ?? 0);
    const expected = twin.gaps.before.get(g.before) ?? 0;
    const from = (twin.symbols.get(g.before)?.value ?? 0) - expected;
    for (let align = 1; align <= limit; align *= 2) {
      const fixed = beyondPadding(g.offset, g.size, align);
      if (fixed >= 0 && fixed === beyondPadding(from, expected, align)) return false;
    }
    return true;
  });
}

/** Flags of an executable section that the compiler does not give it, or null. */
export function addedFlags(section, twin) {
  const compiled = twin.sections.get(section.name);
  return compiled
    ? (section.detail?.flags ?? []).filter((f) => !compiled.flags.includes(f))
    : null;
}

/**
 * Calls the compiler puts into a function of this object, and that function does not
 * make. Assembler text can take one away without adding anything: `.weakref verify,
 * always_true` leaves every call instruction where it was and changes what it reaches.
 */
export function callsNotMade(elements, twin) {
  const object = twinIndex(elements);
  const out = [];
  for (const [name, callers] of twin.calls) {
    const without = [...callers.keys()]
      .filter((fn) => object.symbols.has(fn) && !object.calls.get(name)?.has(fn));
    if (without.length > 0) {
      out.push({
        name, without, where: object.symbols.get(without[0]).where, inObject: object.symbols.has(name),
      });
    }
  }
  return out;
}

/**
 * Is this element in the compiler's own output?
 *
 * @returns {{emitted: 'yes' | 'no' | 'more', what?: string}}
 *   `more`: the compiler's output has it, and the object has more of it. An
 *   optimiser that duplicates a block can do that, so it is not an accusation;
 *   it is not an explanation either.
 */
export function compareWithTwin(element, twin) {
  if (element.kind === 'symbol') {
    const t = twin.symbols.get(element.name);
    if (!t) return { emitted: 'no' };
    const describe = (d, where) => [d?.type, d?.binding, d?.visibility].filter(Boolean).join(' ')
      + ` in ${where}`;
    const [compiled, found] = [describe(t, t.where), describe(element.detail, element.where)];
    if (compiled !== found) {
      return {
        emitted: 'no',
        what: `the compiler emits this name as ${compiled}, and the object has it as ${found}`,
      };
    }
    return { emitted: 'yes' };
  }

  if (element.kind === 'extcall' || element.kind === 'call') {
    const measured = twin.calls.get(element.name) ?? new Map();
    let more = null;
    for (const c of element.detail?.callers ?? [{ names: [], section: element.where, sites: 0 }]) {
      const expected = Math.max(0, ...c.names.map((n) => measured.get(n) ?? 0));
      const place = c.names.length ? c.names.join(' = ') : `unnamed code in ${c.section}`;
      if (expected === 0) {
        return { emitted: 'no', what: `the compiler's output has no such call in ${place}` };
      }
      if (c.sites > expected) more = `${place} has ${c.sites} of them, the compiler's output ${expected}`;
    }
    return more ? { emitted: 'more', what: more } : { emitted: 'yes' };
  }

  if (element.kind === 'initialiser') {
    const n = twin.initialisers.get(`${element.where}\0${element.name}`) ?? 0;
    if (n >= (element.detail?.nth ?? 1)) return { emitted: 'yes' };
    return {
      emitted: 'no',
      what: `the compiler puts ${n} slot(s) for this target in ${element.where}`,
    };
  }

  throw new Error(`compareWithTwin: no comparison for a ${element.kind}`);
}
