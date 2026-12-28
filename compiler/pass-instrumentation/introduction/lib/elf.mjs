// Reading an object file, and turning it into introduction elements.
//
// The object level exists because the IR level cannot see everything. Module-
// level inline assembly never enters LLVM's symbol table: there is no `define`
// and no `@global` for it, so a symbol, a section and an .init_array slot can
// all arrive in the object with the compiler's own model of the translation
// unit showing no trace of them. That is the shape an assembler wrapper or a
// pass plugin would use, and an IR-only detector is blind to it.
//
// THE ORACLE RULE, AT THIS LEVEL. interfaces.md §4 says to count the call site
// and never the symbol name. Here the call site is a *relocation at a code
// offset* -- an instruction that references the symbol -- not the presence of
// the symbol in the symbol table. An undefined symbol with no relocation in code
// against it is a reference that survived in the table, not a call, and this
// module does not report it as one.
//
// Parsing is split from running: `normaliseElf` takes the decoded JSON and is
// pure, so the shape work is tested without a toolchain, and only the thin
// `readObject` needs one.
//
// Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).

import { execFileSync } from 'node:child_process';

const TWO_64 = 1n << 64n;
const TWO_63 = 1n << 63n;

function signedAddend(v) {
  const b = BigInt(v);
  return b >= TWO_63 ? b - TWO_64 : b;
}

/**
 * There is no list of the relocation types that can carry a call. There was one,
 * and it missed R_X86_64_PC64 and R_X86_64_GOT64, which `movabs` uses: a call made
 * through either was in no element at all, so nothing could report it. An address
 * loaded into a register is the first half of an indirect call whatever the width
 * of the field, so every relocation in executable code counts, and the comparison
 * with the twin is what tells the compiler's references from added ones.
 *
 * A reference through the global offset table can be a plain address load.
 * `viaGot` records that one was, so a reader knows how much was seen.
 */
const VIA_GOT = /_(?:REX_)?(?:GOT|TLSGD)/;

/** What a call to an address written as a number is filed under. */
export const ABSOLUTE_TARGET = '(absolute address)';

/** What a start-up slot whose contents no relocation fills is filed under. */
export const SLOT_WITHOUT_RELOCATION = '(no relocation)';

/**
 * Sections holding pointers the C runtime calls before main, or after it. The
 * suffix is a priority (`.init_array.00101`), which the linker sorts into the
 * same array: a rule that knew only the bare names would miss a slot whose
 * author typed five more characters.
 */
const INIT_SECTION = /^\.(?:init_array|preinit_array|fini_array|ctors|dtors)(?:\.|$)/;

/**
 * Executable sections a normal build produces. Anything else with the X flag
 * has to be explained by what it contains.
 */
export const STANDARD_EXEC_SECTIONS = new Set([
  '.text', '.init', '.fini', '.plt', '.plt.sec', '.plt.got', '.iplt',
  '.text.startup', '.text.exit', '.text.hot', '.text.unlikely',
  '.gnu.warning', '.tdata',
]);

/**
 * Decode `llvm-readelf --elf-output-style=JSON --sections --symbols
 * --relocations` output into the flat shape the rest of this component uses.
 *
 * @param {object[]} raw  the parsed JSON array (one entry per input file)
 */
export function normaliseElf(raw) {
  const doc = Array.isArray(raw) ? raw[0] : raw;
  if (!doc) throw new Error('normaliseElf: empty readelf output');

  const sections = (doc.Sections ?? []).map((s) => {
    const sec = s.Section ?? s;
    return {
      index: sec.Index,
      name: sec.Name?.Name ?? '',
      type: sec.Type?.Name ?? '',
      flags: (sec.Flags?.Flags ?? []).map((f) => (typeof f === 'string' ? f : f.Name)),
      link: sec.Link ?? 0,
      info: sec.Info ?? 0,
      size: sec.Size ?? 0,
      align: sec.AddressAlignment ?? 1,
      entrySize: sec.EntrySize ?? 0,
    };
  });
  const byIndex = new Map(sections.map((s) => [s.index, s]));

  const symbols = (doc.Symbols ?? []).map((s) => {
    const sym = s.Symbol ?? s;
    return {
      name: sym.Name?.Name ?? '',
      value: Number(sym.Value ?? 0),
      size: Number(sym.Size ?? 0),
      binding: sym.Binding?.Name ?? '',
      visibility: (sym.Other?.Flags ?? []).map((f) => (typeof f === 'string' ? f : f.Name))
        .find((f) => /^STV_/.test(f)) ?? 'STV_DEFAULT',
      type: sym.Type?.Name ?? '',
      sectionName: sym.Section?.Name ?? '',
      sectionIndex: typeof sym.Section?.Value === 'number' ? sym.Section.Value : -1,
    };
  });

  const relocs = [];
  for (const group of doc.Relocations ?? []) {
    // The index reported is the relocation section itself; its `Info` field
    // names the section the relocations apply to.
    const relaIndex = group.SectionIndex;
    const target = byIndex.get(relaIndex)?.info ?? relaIndex;
    for (const r of group.Relocs ?? []) {
      const rel = r.Relocation ?? r;
      relocs.push({
        targetSectionIndex: target,
        targetSectionName: byIndex.get(target)?.name ?? '',
        offset: Number(rel.Offset ?? 0),
        type: rel.Type?.Name ?? '',
        // Symbol index 0 is no symbol: the addend is the whole target.
        symbol: rel.Symbol?.Name === '-' && rel.Symbol?.Value === 0
          ? ABSOLUTE_TARGET : rel.Symbol?.Name ?? '',
        addend: signedAddend(rel.Addend ?? 0),
      });
    }
  }

  const pointerSize = doc.FileSummary?.AddressSize === '32bit' ? 4 : 8;
  return { sections, symbols, relocs, byIndex, pointerSize };
}

function isExecutable(section) {
  return Boolean(section) && section.flags.includes('SHF_EXECINSTR');
}

// By index and not by name: `Undefined` is how readelf prints index 0, and a
// section can be called that.
function isUndefined(sym) {
  return sym.sectionIndex === 0;
}

/**
 * Resolve what a relocation points at.
 *
 * A relocation against a *section* symbol names an offset, not a name: the
 * negative fixture's .init_array slot relocates against `.text.startup + 0`,
 * and the initialiser it actually runs is the local function that happens to
 * live at offset 0 of that section. Following that indirection is the
 * difference between "an initialiser this build cannot account for" and
 * "_GLOBAL__sub_I_normal_cxx.cpp, which every C++ file with a global object
 * has".
 */
export function resolveRelocTarget(elf, rel) {
  const named = elf.symbols.find((s) => s.name === rel.symbol && !isUndefined(s));
  if (named && named.type !== 'Section') {
    return { name: named.name, symbol: named, indirect: false };
  }
  const section = elf.sections.find((s) => s.name === rel.symbol);
  if (section) {
    const at = Number(rel.addend);
    const hit = elf.symbols.find(
      (s) => s.sectionIndex === section.index && s.value === at
        && s.type === 'Function' && s.name !== '',
    );
    if (hit) return { name: hit.name, symbol: hit, indirect: true };
    return { name: `${rel.symbol}+${at}`, symbol: null, indirect: true, unresolved: true };
  }
  // An undefined symbol: the name is all there is, and it is enough.
  return { name: rel.symbol, symbol: elf.symbols.find((s) => s.name === rel.symbol) ?? null, indirect: false };
}

/** The named, sized symbols of one section, which are what its bytes belong to. */
function ownersIn(elf, sectionIndex) {
  return elf.symbols.filter((s) => s.sectionIndex === sectionIndex && s.name && s.size > 0
    && s.type !== 'File' && s.type !== 'Section');
}

const isFunction = (s) => s.type === 'Function' || s.type === 'GNU_IFunc';

/**
 * What an instruction refers to, when that is something outside the object or a
 * function inside it: `[kind, name]`, or null for a reference to data here. An
 * `extcall` leaves the object and a `call` does not.
 *
 * A call to a function in this object is read too. Its relocation names the
 * function, or for a function with internal linkage the section and an offset, and
 * the offset of a pc-relative field is counted from the end of its four bytes. A
 * call to such a function in the caller's own section needs no relocation and
 * cannot be seen here.
 */
function codeTargets(elf) {
  const undefinedNames = new Set(elf.symbols.filter(isUndefined).map((s) => s.name));
  const defined = new Map();
  for (const s of elf.symbols) if (!isUndefined(s) && !defined.has(s.name)) defined.set(s.name, s);
  const functions = new Map();
  for (const section of elf.sections) {
    if (isExecutable(section) && !functions.has(section.name)) {
      functions.set(section.name, ownersIn(elf, section.index).filter(isFunction)
        .sort((a, b) => (a.name < b.name ? -1 : 1)));
    }
  }
  return (rel) => {
    if (rel.symbol === ABSOLUTE_TARGET || undefinedNames.has(rel.symbol)) return ['extcall', rel.symbol];
    const named = defined.get(rel.symbol);
    if (named && named.type !== 'Section') return isFunction(named) ? ['call', named.name] : null;
    const at = Number(rel.addend) + (/_(?:PC|PLT)32$/.test(rel.type) ? 4 : 0);
    const hit = functions.get(rel.symbol)?.find((s) => s.value <= at && at < s.value + s.size);
    return hit ? ['call', hit.name] : null;
  };
}

/**
 * Stretches of a section that belong to no symbol, each with the symbol it comes
 * right before (null for the end of the section).
 *
 * The code generator names every function it emits and gives it a size, so what it
 * leaves outside a symbol is the padding that aligns the next one, and in some
 * configurations a few fixed bytes in front of each function (a type signature
 * under -fsanitize=function). Whether a gap is one of those is decided against the
 * twin, in twin.mjs; this only measures.
 *
 * A function with no bytes still ends a gap. One whose whole body is an inline
 * `asm` is empty in the twin, and two gaps must not become one there.
 */
export function gapsIn(elf, section) {
  const gaps = [];
  const owners = elf.symbols
    .filter((s) => s.sectionIndex === section.index && s.name && s.size === 0 && isFunction(s))
    .concat(ownersIn(elf, section.index))
    .sort((a, b) => a.value - b.value || (a.name < b.name ? -1 : 1));
  let end = 0;
  for (const s of owners) {
    if (s.value > end) gaps.push({ offset: end, size: s.value - end, before: s.name });
    end = Math.max(end, s.value + s.size);
  }
  if (section.size > end) gaps.push({ offset: end, size: section.size - end, before: null });
  return gaps;
}

/**
 * Every element of an object file that introduction analysis has an opinion
 * about. One flat list, each entry carrying the finding id it would produce if
 * it turned out to be Unexplained.
 */
export function objectElements(elf, { objectName = 'object' } = {}) {
  const elements = [];

  // --- defined symbols: VG-INTRO-001 --------------------------------------
  for (const sym of elf.symbols) {
    if (!sym.name) continue;                    // the null symbol
    if (sym.type === 'File' || sym.type === 'Section') continue;
    if (isUndefined(sym)) continue;
    elements.push({
      kind: 'symbol',
      name: sym.name,
      defined: true,
      finding: 'VG-INTRO-001',
      scope: objectName,
      where: sym.sectionName,
      detail: {
        binding: sym.binding, visibility: sym.visibility, type: sym.type, size: sym.size, value: sym.value,
      },
    });
  }

  // --- calls: VG-INTRO-002 ------------------------------------------------
  // Counted by relocation at a code offset, never by presence in the symbol
  // table. Two calls to the same target are two call sites.
  //
  // Each site is also filed under the function whose bytes it lies in. "This
  // object calls calloc" can be true of the compiler's code and of an injected
  // function at the same time; "this function calls calloc" cannot.
  const targetOf = codeTargets(elf);
  const ownersOf = new Map();
  const calls = new Map();
  for (const rel of elf.relocs) {
    const section = elf.byIndex.get(rel.targetSectionIndex);
    if (!isExecutable(section)) continue;
    const target = targetOf(rel);
    if (!target) continue;
    const prev = calls.get(target.join('\0'))
      ?? { kind: target[0], name: target[1], sites: 0, viaGot: false, from: new Set(), callers: new Map() };
    prev.sites += 1;
    if (VIA_GOT.test(rel.type)) prev.viaGot = true;
    prev.from.add(rel.targetSectionName);
    if (!ownersOf.has(section.index)) ownersOf.set(section.index, ownersIn(elf, section.index));
    // More than one name when a symbol has aliases, none when the code has no
    // name at all.
    const names = ownersOf.get(section.index)
      .filter((s) => s.value <= rel.offset && rel.offset < s.value + s.size)
      .map((s) => s.name).sort();
    const key = names.join('\0');
    const caller = prev.callers.get(key) ?? { names, section: section.name, sites: 0 };
    caller.sites += 1;
    prev.callers.set(key, caller);
    calls.set(target.join('\0'), prev);
  }
  for (const info of calls.values()) {
    elements.push({
      kind: info.kind,
      name: info.name,
      defined: info.kind === 'call',
      finding: 'VG-INTRO-002',
      scope: objectName,
      where: [...info.from].sort().join(','),
      detail: {
        callSites: info.sites, viaGot: info.viaGot, callers: [...info.callers.values()],
      },
    });
  }

  // --- static initialisers: VG-INTRO-003 ----------------------------------
  const slotsSeen = new Map();
  const slots = elf.relocs.filter((rel) => INIT_SECTION.test(rel.targetSectionName));
  for (const section of elf.sections) {
    if (!INIT_SECTION.test(section.name)) continue;
    // A slot can hold a number. An executable linked at a fixed address runs it like
    // any other, and it leaves no relocation to read.
    const filled = new Set(elf.relocs.filter((rel) => rel.targetSectionIndex === section.index)
      .map((rel) => rel.offset));
    for (let offset = 0; offset < section.size; offset += elf.pointerSize) {
      if (!filled.has(offset)) slots.push({ targetSectionName: section.name, offset, symbol: null });
    }
  }
  for (const rel of slots) {
    const resolved = rel.symbol === null
      ? { name: SLOT_WITHOUT_RELOCATION, symbol: null, unresolved: true } : resolveRelocTarget(elf, rel);
    const key = `${rel.targetSectionName}\0${resolved.name}`;
    slotsSeen.set(key, (slotsSeen.get(key) ?? 0) + 1);
    elements.push({
      kind: 'initialiser',
      name: resolved.name,
      defined: resolved.symbol ? !isUndefined(resolved.symbol) : false,
      finding: 'VG-INTRO-003',
      scope: objectName,
      where: rel.targetSectionName,
      detail: {
        slot: rel.offset,
        // Which slot for this target this is, counting from 1: registering a
        // legitimate function a second time is an introduction too.
        nth: slotsSeen.get(key),
        viaSectionSymbol: Boolean(resolved.indirect),
        unresolvedTarget: Boolean(resolved.unresolved),
      },
    });
  }

  // --- executable sections: VG-INTRO-004 ----------------------------------
  for (const section of elf.sections) {
    if (!isExecutable(section)) continue;
    if (section.name === '') continue;
    const contained = elf.symbols
      .filter((s) => s.sectionIndex === section.index && s.name && s.type !== 'Section')
      .map((s) => s.name);
    elements.push({
      kind: 'section',
      name: section.name,
      defined: true,
      finding: 'VG-INTRO-004',
      scope: objectName,
      where: section.name,
      detail: {
        contains: contained.sort(), size: section.size, align: section.align, flags: section.flags,
        gaps: gapsIn(elf, section),
      },
    });
  }

  return elements;
}

/** Run llvm-readelf and decode. The only part of this module that needs a tool. */
export function readObject(path, { readelf = 'llvm-readelf-18', run = execFileSync } = {}) {
  const out = run(readelf, [
    '--sections', '--symbols', '--relocations', '--elf-output-style=JSON', path,
  ], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return normaliseElf(JSON.parse(out));
}
