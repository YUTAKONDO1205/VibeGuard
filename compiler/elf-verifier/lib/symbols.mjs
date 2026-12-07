// elf.symbol-table — two questions about names in a relocatable object or a
// linked image, both under required controls.
//
//   defined     Is a FUNCTION with this name DEFINED here? (notappear.debug-endpoint)
//   referenced  Does this file ASK for an external symbol with this name?
//               (notappear.forbidden-external-call)
//
// ── WHY A SYMBOL TABLE AND NOT A CALL SITE ──────────────────────────────────
//
// `ir.forbidden-callee` counts call sites in IR. For a debug endpoint that is
// the wrong oracle, and properties.json says so: an endpoint nobody calls is
// still an endpoint. What decides whether an entry point is in the artefact is
// whether a function of that name is defined in it. For a forbidden external
// call the IR is the wrong CHECKPOINT: a call can be renamed after IR (gcc-13
// with Ubuntu's default _FORTIFY_SOURCE turns `strcpy` into `__strcpy_chk`,
// measured) or arrive from a library, and what the object or the image asks the
// linker or the loader for is the record of it.
//
// ── defined ─────────────────────────────────────────────────────────────────
//
// Counts symbols with st_shndx != SHN_UNDEF and st_type FUNC or GNU_IFUNC,
// from .symtab and .dynsym, matched by name after stripping a version suffix
// (`@...`). A name followed by `.` also matches, because that is how gcc names
// the clones it makes of a function (`.part.0`, `.constprop.0`, `.isra.0`,
// `.cold`) and how LLVM names promoted locals (`.llvm.N`): a clone of the
// endpoint is still the endpoint's code under its name.
//
// A file with no .symtab is BROKEN, not clean: `strip` removes every local
// symbol, so a `static` endpoint whose code is still in the image has no name
// left to find. `exportedOnly` asks the narrower question that a stripped image
// CAN answer -- is the endpoint exported? -- from .dynsym alone.
//
// ── referenced ──────────────────────────────────────────────────────────────
//
// At `object` (ET_REL): relocations whose symbol is UNDEFINED and carries the
// name, plus undefined symbols of that name with no relocation (counted at
// image scope only, because they cannot be attributed to a function). With
// `within`, only relocations whose r_offset falls inside a FUNC symbol of that
// name in the section the relocation applies to are counted -- which is what
// lets the control be the SAME forbidden symbol in a co-resident function. If
// no function of the `within` name is defined in the object (inlined, removed),
// the reading is NOT_OBSERVED, never CLEAN.
//
// At `linked` (ET_EXEC / ET_DYN): undefined entries in .dynsym, i.e. the
// imports the loader will bind. The relocations naming them (JUMP_SLOT,
// GLOB_DAT, R_X86_64_64) are recorded beside them. This is IMAGE granularity:
// no attribution to a function is attempted, so `within` is refused here, and
// the control must be a different symbol imported the same way. Direct call
// targets are NOT decoded. A statically linked image has no import table and a
// symbol it defines is reached without one; both are NOT_OBSERVED.
//
// ── a table that is not all in the file ─────────────────────────────────────
//
// A symbol table or relocation section whose stated extent runs past the end
// of the file is read only up to the end. The entries that were not read are
// where a forbidden name could be, so such a file is BROKEN for `defined` and
// NOT_OBSERVED for `referenced`, never CLEAN.

import { ET, SHT, SHN, STT, STB, STV } from './elf.mjs';

export const EXTRACTOR_ID = 'elf.symbol-table';

export const SYMBOL_VERDICT = {
  CLEAN: 'CLEAN',
  HITS: 'HITS',
  BROKEN: 'BROKEN',
  NOT_OBSERVED: 'NOT_OBSERVED',
};

const FUNC_TYPES = new Set([STT.FUNC, STT.GNU_IFUNC]);

/** R_X86_64 types that bind a symbol in a linked image. */
const BINDING_RELOCS = new Map([[1, 'R_X86_64_64'], [6, 'R_X86_64_GLOB_DAT'], [7, 'R_X86_64_JUMP_SLOT']]);

export function baseName(name) {
  const at = name.indexOf('@');
  return at === -1 ? name : name.slice(0, at);
}

/** `name` itself, or a clone of it (`name.part.0`, `name.cold`, `name.llvm.123`). */
export function nameMatches(symbolName, wanted) {
  const b = baseName(symbolName);
  return b === wanted || b.startsWith(`${wanted}.`);
}

function checkpointOf(elf) {
  if (elf.ehdr.e_type === ET.REL) return 'object';
  if (elf.ehdr.e_type === ET.EXEC || elf.ehdr.e_type === ET.DYN) return 'linked';
  return null;
}

function hasTable(elf, type) {
  return elf.sections.some((s) => s.sh_type === type);
}

/**
 * Symbol tables (and, with `relocations`, relocation sections) whose stated
 * extent runs past the end of the file. ./elf.mjs stops reading such a table
 * at the end of the file without saying so, and the entries it did not read
 * are exactly where a forbidden name could be: not a reading, never clean.
 */
function truncatedTables(elf, { relocations = false } = {}) {
  const types = new Set([SHT.SYMTAB, SHT.DYNSYM, ...(relocations ? [SHT.RELA, SHT.REL] : [])]);
  return elf.sections
    .filter((s) => types.has(s.sh_type) && s.sh_offset + s.sh_size > elf.buf.length)
    .map((s) => `${s.name} runs past the end of the file (offset ${s.sh_offset} + size ${s.sh_size} > ${elf.buf.length} bytes), so some of its entries were not read`);
}

function describe(s) {
  return {
    name: s.name,
    table: s.table,
    bind: { 0: 'LOCAL', 1: 'GLOBAL', 2: 'WEAK', 10: 'GNU_UNIQUE' }[s.bind] ?? `bind${s.bind}`,
    type: s.type === STT.GNU_IFUNC ? 'GNU_IFUNC' : 'FUNC',
    visibility: { 0: 'DEFAULT', 1: 'INTERNAL', 2: 'HIDDEN', 3: 'PROTECTED' }[s.visibility],
    size: s.st_size,
  };
}

/** Defined FUNC / GNU_IFUNC symbols. `exportedOnly` keeps those another module can bind to. */
export function definedFunctions(elf, { exportedOnly = false } = {}) {
  const pool = exportedOnly && elf.ehdr.e_type !== ET.REL ? elf.dynsym : [...elf.symtab, ...elf.dynsym];
  return pool.filter((s) => {
    if (s.st_shndx === SHN.UNDEF || !s.name || !FUNC_TYPES.has(s.type)) return false;
    if (!exportedOnly) return true;
    if (elf.ehdr.e_type !== ET.REL) return true; // .dynsym, defined
    return (s.bind === STB.GLOBAL || s.bind === STB.WEAK)
      && (s.visibility === STV.DEFAULT || s.visibility === STV.PROTECTED);
  });
}

/**
 * Is a function with this name defined here?
 *
 * @param {object} elf
 * @param {object} opts
 * @param {string[]} opts.forbid   endpoint names that must not be defined
 * @param {string[]} opts.expect   REQUIRED: endpoint names that must be defined
 * @param {boolean} [opts.exportedOnly]
 */
export function scanDefinedSymbols(elf, opts = {}) {
  const { forbid = [], expect, exportedOnly = false } = opts;
  if (!Array.isArray(expect)) {
    throw new TypeError('scanDefinedSymbols: `expect` is required and must be an array of endpoint names expected to be present');
  }
  for (const n of [...forbid, ...expect]) {
    if (typeof n !== 'string' || n.length === 0) throw new TypeError(`a symbol name must be a non-empty string, got ${JSON.stringify(n)}`);
  }
  const brokenReasons = [];
  const symtab = hasTable(elf, SHT.SYMTAB);
  if (!exportedOnly && !symtab) {
    brokenReasons.push(
      `${elf.path} has no .symtab. A stripped file keeps only exported names, so a static endpoint whose ` +
      'code is still here has no name left to find. Not clean: ask the exported-only question, or read the unstripped file.');
  }
  brokenReasons.push(...truncatedTables(elf));
  if (exportedOnly && elf.ehdr.e_type !== ET.REL && !hasTable(elf, SHT.DYNSYM)) {
    brokenReasons.push(`${elf.path} has no .dynsym, so nothing in it is exported and nothing could be found either way.`);
  }
  const fns = definedFunctions(elf, { exportedOnly });
  const find = (n) => fns.filter((s) => nameMatches(s.name, n)).map(describe);
  const controls = expect.map((n) => {
    const where = find(n);
    return { name: n, found: where.length > 0, symbols: where };
  });
  if (controls.length === 0) brokenReasons.push('no control endpoint was supplied; a reader that sees no symbols at all would report clean.');
  for (const c of controls) {
    if (!c.found) brokenReasons.push(`the control endpoint ${c.name} is not defined in ${elf.path}${exportedOnly ? ' (exported only)' : ''}.`);
  }
  const raw = forbid.flatMap((n) => find(n).map((s) => ({ name: n, symbol: s })));
  const broken = brokenReasons.length > 0;
  return {
    extractor: EXTRACTOR_ID,
    question: 'defined',
    reader: 'compiler/elf-verifier/lib/symbols.mjs',
    path: elf.path,
    checkpoint: checkpointOf(elf),
    exportedOnly,
    hasSymtab: symtab,
    verdict: broken ? SYMBOL_VERDICT.BROKEN : raw.length > 0 ? SYMBOL_VERDICT.HITS : SYMBOL_VERDICT.CLEAN,
    broken,
    brokenReasons,
    controls,
    hits: broken ? [] : raw,
    unverifiedHits: broken ? raw.length : 0,
    notObserved: [],
  };
}

/**
 * Relocation entries with section INDICES, which ./elf.mjs's list does not
 * keep (it names sections, and section names repeat in a relocatable object).
 */
export function readRelocationsIndexed(elf) {
  const out = [];
  const unsupported = [];
  for (const sec of elf.sections) {
    if (sec.sh_type === SHT.REL) {
      unsupported.push(`${sec.name}: SHT_REL, which x86-64 does not use and this reader does not decode`);
      continue;
    }
    if (sec.sh_type !== SHT.RELA || !sec.sh_entsize) continue;
    const symSec = elf.sections[sec.sh_link];
    const table = symSec?.sh_type === SHT.DYNSYM ? elf.dynsym : symSec?.sh_type === SHT.SYMTAB ? elf.symtab : null;
    const n = Math.floor(sec.sh_size / sec.sh_entsize);
    for (let i = 0; i < n; i++) {
      const o = sec.sh_offset + i * sec.sh_entsize;
      if (o + 24 > elf.buf.length) break;
      const info = elf.buf.readBigUInt64LE(o + 8);
      const rSym = Number(info >> 32n);
      out.push({
        relSection: sec.index,
        targetIndex: sec.sh_info,
        r_offset: Number(elf.buf.readBigUInt64LE(o)),
        r_type: Number(info & 0xffffffffn),
        r_sym: rSym,
        symbol: table && rSym > 0 ? table[rSym] ?? null : null,
      });
    }
  }
  return { relocations: out, unsupported };
}

/** The FUNC symbol in section `shndx` whose [st_value, st_value + st_size) holds `offset`. */
function containingFunction(elf, shndx, offset) {
  for (const s of elf.symtab) {
    if (s.st_shndx !== shndx || !FUNC_TYPES.has(s.type) || !s.name) continue;
    const size = s.st_size > 0 ? s.st_size : 1;
    if (offset >= s.st_value && offset < s.st_value + size) return s.name;
  }
  return null;
}

function splitScoped(spec) {
  const i = spec.indexOf('::');
  return i === -1 ? { within: null, name: spec } : { within: spec.slice(0, i), name: spec.slice(i + 2) };
}

function objectReferences(elf, name, within, rels) {
  const relocs = rels
    .filter((r) => r.symbol && r.symbol.st_shndx === SHN.UNDEF && baseName(r.symbol.name) === name)
    .map((r) => ({
      r_type: r.r_type,
      appliesTo: elf.sections[r.targetIndex]?.name ?? null,
      offset: r.r_offset,
      function: containingFunction(elf, r.targetIndex, r.r_offset),
    }));
  if (within) {
    const scoped = definedFunctions(elf).some((s) => s.table === '.symtab' && nameMatches(s.name, within));
    if (!scoped) {
      return { observed: false, why: `no function named ${within} is defined in this object (inlined or removed), so a count inside it is not a reading`, references: [] };
    }
    return { observed: true, references: relocs.filter((r) => r.function !== null && nameMatches(r.function, within)) };
  }
  const undefinedOnly = elf.symtab.some((s) => s.st_shndx === SHN.UNDEF && baseName(s.name) === name) && relocs.length === 0;
  return { observed: true, references: relocs, undefinedWithoutRelocation: undefinedOnly };
}

function linkedReferences(elf, name, rels) {
  const imports = elf.dynsym.filter((s) => s.st_shndx === SHN.UNDEF && s.name && baseName(s.name) === name);
  const definedHere = [...elf.symtab, ...elf.dynsym].some((s) => s.st_shndx !== SHN.UNDEF && s.name && baseName(s.name) === name
    && s.type !== STT.SECTION && s.type !== STT.FILE);
  const relocs = rels
    .filter((r) => r.symbol && baseName(r.symbol.name) === name && BINDING_RELOCS.has(r.r_type))
    .map((r) => ({ r_type: BINDING_RELOCS.get(r.r_type), slot: r.r_offset }));
  if (imports.length === 0 && definedHere) {
    return { observed: false, why: `${name} is defined inside this image, so a call to it binds without an import and is not visible here (direct call targets are not decoded)`, references: [] };
  }
  return {
    observed: true,
    references: imports.map((s) => ({ import: s.name, table: '.dynsym', bind: s.bind === STB.WEAK ? 'WEAK' : 'GLOBAL' })),
    relocations: relocs,
  };
}

/**
 * Does this file ask for an external symbol the policy forbids?
 *
 * @param {object} elf
 * @param {object} opts
 * @param {string[]} opts.forbid   symbol names; a reference to any is the finding
 * @param {string[]} opts.expect   REQUIRED controls: names that must be referenced
 *                                 by the same criterion. At `object` an entry may
 *                                 be scoped to a function as `function::symbol`.
 * @param {string}  [opts.within]  object only: count forbidden references inside
 *                                 this function only
 */
export function scanSymbolReferences(elf, opts = {}) {
  const { forbid = [], expect, within = null } = opts;
  if (!Array.isArray(expect)) {
    throw new TypeError('scanSymbolReferences: `expect` is required and must be an array of control symbols that must be referenced');
  }
  const checkpoint = checkpointOf(elf);
  const scopedControl = expect.some((e) => typeof e === 'string' && e.includes('::'));
  if (checkpoint === 'linked' && (within || scopedControl)) {
    throw new TypeError('function scoping (`within` or `function::symbol`) is measured at the object checkpoint only; a linked image is read at image granularity');
  }
  for (const n of [...forbid, ...expect]) {
    if (typeof n !== 'string' || n.length === 0) throw new TypeError(`a symbol name must be a non-empty string, got ${JSON.stringify(n)}`);
  }
  const { relocations, unsupported } = readRelocationsIndexed(elf);
  const brokenReasons = [];
  const notObserved = [...unsupported, ...truncatedTables(elf, { relocations: true })].map((u) => ({ name: null, why: u }));

  if (checkpoint === null) {
    brokenReasons.push(`e_type=${elf.ehdr.e_type} is neither a relocatable object nor a linked image`);
  }
  const isStaticImage = checkpoint === 'linked' && !hasTable(elf, SHT.DYNSYM);
  if (isStaticImage) {
    notObserved.push({
      name: null,
      why: 'statically linked: there is no import table, calls are resolved inside the image, and direct call targets are not decoded',
    });
  }
  if (checkpoint === 'object' && !hasTable(elf, SHT.SYMTAB)) {
    brokenReasons.push(`${elf.path} is a relocatable object with no .symtab; its relocations name nothing`);
  }

  const ask = (name, scope) => (checkpoint === 'object'
    ? objectReferences(elf, name, scope, relocations)
    : linkedReferences(elf, name, relocations));

  const controls = [];
  if (checkpoint !== null && !isStaticImage) {
    for (const spec of expect) {
      const { within: scope, name } = splitScoped(spec);
      const r = ask(name, scope);
      const found = r.observed && (r.references.length > 0 || r.undefinedWithoutRelocation === true);
      controls.push({ name, within: scope, found, references: r.references.length, why: r.observed ? null : r.why });
    }
  }
  if (expect.length === 0) brokenReasons.push('no control symbol was supplied; a reader that sees no references at all would report clean.');
  for (const c of controls) {
    if (!c.found) {
      brokenReasons.push(`the control ${c.within ? `${c.within}::` : ''}${c.name} is not referenced in ${elf.path}${c.why ? ` (${c.why})` : ''}.`);
    }
  }

  const raw = [];
  if (checkpoint !== null && !isStaticImage) {
    for (const name of forbid) {
      const r = ask(name, within);
      if (!r.observed) {
        notObserved.push({ name, why: r.why });
        continue;
      }
      if (r.references.length > 0 || r.undefinedWithoutRelocation) {
        raw.push({ name, within, references: r.references, relocations: r.relocations ?? null, undefinedWithoutRelocation: r.undefinedWithoutRelocation ?? false });
      }
    }
  }

  const broken = brokenReasons.length > 0;
  let verdict;
  if (broken) verdict = SYMBOL_VERDICT.BROKEN;
  else if (raw.length > 0) verdict = SYMBOL_VERDICT.HITS;
  else if (notObserved.length > 0) verdict = SYMBOL_VERDICT.NOT_OBSERVED;
  else verdict = SYMBOL_VERDICT.CLEAN;

  return {
    extractor: EXTRACTOR_ID,
    question: 'referenced',
    reader: 'compiler/elf-verifier/lib/symbols.mjs',
    path: elf.path,
    checkpoint,
    granularity: checkpoint === 'object' ? (within ? `function ${within}` : 'object') : 'image',
    verdict,
    broken,
    brokenReasons,
    controls,
    hits: broken ? [] : raw,
    unverifiedHits: broken ? raw.length : 0,
    notObserved,
  };
}

export function exitCodeForSymbols(result) {
  if (result.verdict === SYMBOL_VERDICT.HITS) return 2;
  if (result.verdict === SYMBOL_VERDICT.CLEAN) return 0;
  return 3;
}
