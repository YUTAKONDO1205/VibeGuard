// Call sites inside one function of a linked x86-64 image, and what each one
// reaches.
//
// ── WHY A FUNCTION, AND WHY CALL SITES ──────────────────────────────────────
//
// The whole-image reading of "is there a __stack_chk_fail in here" cannot
// decide stack protection, and that was measured before this file existed
// (artefact-ground-truth.md section 3): a `-static` image defines the guard
// whether the program was protected or not, because the C library brings it.
// Measured again for this file on gcc-13 -static -fno-stack-protector: 158
// functions call __stack_chk_fail and not one of them is user code. The
// question has to be asked of a function, and the function's answer has to come
// from the instructions in it, not from a name somewhere in a table.
//
// ── WHAT IS READ ────────────────────────────────────────────────────────────
//
//   * the function's extent: Elf64_Sym.st_value / st_size of an STT_FUNC entry
//     in .symtab (or .dynsym when there is no .symtab);
//   * every byte offset inside that extent is tried as one of four encodings:
//       E8 rel32          call  rel32
//       E9 rel32          jmp   rel32         (a tail call)
//       FF 15 disp32      call  *disp32(%rip) (-fno-plt; a call through the GOT)
//       FF 25 disp32      jmp   *disp32(%rip)
//   * a rel32 target is resolved in two steps: an Elf64_Sym whose st_value is
//     the target (a defined function -- the static case), else the bytes AT the
//     target are decoded as a PLT stub: optional endbr64 (F3 0F 1E FA), optional
//     bnd prefix (F2), then FF 25 disp32. The slot that jmp reads is looked up
//     among the R_X86_64_JUMP_SLOT / R_X86_64_GLOB_DAT relocations, whose r_sym
//     names the callee. A rip-relative target goes straight to that lookup.
//
// The stub is DECODED rather than located by arithmetic on the PLT, because the
// three linkers on this machine lay it out three ways (measured 2026-12-07):
// GNU ld puts the callable stub in .plt.sec when IBT is on and in .plt when it
// is off; lld's .plt has sh_entsize 0, so an index * entsize computation has
// nothing to multiply by; gold gives the stubs no symbol at all, so even
// objdump prints `<.plt+0x70>` where the other two print `<__stack_chk_fail@plt>`.
// One decoder covers all three, and a stub shape it does not recognise leaves
// the call UNRESOLVED -- which the callers below treat as "could not read",
// never as "no call".
//
// ── WHAT THIS IS NOT ────────────────────────────────────────────────────────
//
// It is not a disassembler. Every byte offset is tried, so an E8 byte that is
// really the middle of another instruction is tried too. Such a phantom is only
// COUNTED when its four displacement bytes land exactly on a defined function's
// first byte or on a decodable PLT stub whose slot carries a symbol relocation,
// which is five specific bytes. A phantom that lands nowhere is dropped silently
// -- and that is a real limit: a phantom that DOES land would be counted as a
// call. The fixture suite compares the set of call targets found here, per
// function, with GNU objdump's disassembly of the same bytes (test/
// configured-artefacts.test.mjs), so a divergence on a measured image is a red
// test rather than an argument.
//
// x86-64 only. Any other e_machine is refused by `readable()` below, and the
// callers turn that refusal into NOT_OBSERVED.

import { SHF, SHT, SHN, STT, R_X86_64 } from './elf.mjs';

export const EM_X86_64 = 62;

/** Why this image cannot be read for call sites, or null when it can. */
export function readable(elf) {
  if (!elf || elf.supported !== true) return 'the image did not parse as ELF64 LSB';
  if (elf.ehdr.e_machine !== EM_X86_64) {
    return `e_machine=${elf.ehdr.e_machine}: the call-site reader decodes x86-64 encodings only`;
  }
  if (elf.ehdr.e_type === 1 /* ET_REL */) {
    return 'a relocatable object: call targets are not resolved until the link, so this reader does not look';
  }
  return null;
}

function baseName(name) {
  const at = name.indexOf('@');
  return at === -1 ? name : name.slice(0, at);
}

/**
 * Which table the function extents come from. `.symtab` when it has any
 * function in it; `.dynsym` otherwise, which for an executable usually holds
 * no user function at all. Recorded, because "the control was not found" means
 * something different in the two cases.
 */
export function functionTable(elf) {
  const isFn = (s) => (s.type === STT.FUNC || s.type === STT.GNU_IFUNC)
    && s.st_shndx !== SHN.UNDEF && s.st_shndx !== SHN.ABS && s.st_size > 0 && s.name;
  const fromSymtab = elf.symtab.filter(isFn);
  if (fromSymtab.length > 0) return { table: '.symtab', functions: fromSymtab };
  return { table: elf.symtab.length > 0 ? '.symtab (no functions) -> .dynsym' : '.dynsym', functions: elf.dynsym.filter(isFn) };
}

/**
 * Build the lookups one image needs. Pure over the parsed image; cheap enough
 * to rebuild per call, but callers that ask many questions should hold one.
 */
export function buildCallIndex(elf) {
  const why = readable(elf);
  if (why) return { ok: false, why };

  const { table, functions } = functionTable(elf);

  // Defined function starts. Several names can share an address (aliases);
  // every one is kept.
  const byAddr = new Map();
  for (const s of [...elf.symtab, ...elf.dynsym]) {
    if (s.type !== STT.FUNC && s.type !== STT.GNU_IFUNC) continue;
    if (s.st_shndx === SHN.UNDEF || !s.name) continue;
    const list = byAddr.get(s.st_value) ?? [];
    const b = baseName(s.name);
    if (!list.includes(b)) list.push(b);
    byAddr.set(s.st_value, list);
  }

  // GOT slot -> symbol, from the two relocation types that fill a slot with a
  // symbol's address for a call to read.
  const slotSym = new Map();
  for (const r of elf.relocations) {
    if (r.r_type !== R_X86_64.JUMP_SLOT && r.r_type !== R_X86_64.GLOB_DAT) continue;
    if (!r.symbolName) continue;
    slotSym.set(r.r_offset, {
      name: baseName(r.symbolName),
      relocation: r.r_type === R_X86_64.JUMP_SLOT ? 'R_X86_64_JUMP_SLOT' : 'R_X86_64_GLOB_DAT',
      section: r.section,
    });
  }

  const mapped = elf.sections.filter((s) => s.index > 0 && s.sh_type !== SHT.NOBITS && s.sh_addr !== 0 && s.sh_size > 0);
  const toOffset = (vaddr) => {
    for (const s of mapped) {
      if (vaddr >= s.sh_addr && vaddr < s.sh_addr + s.sh_size) return { off: s.sh_offset + (vaddr - s.sh_addr), section: s };
    }
    return null;
  };

  return { ok: true, elf, table, functions, byAddr, slotSym, toOffset };
}

/**
 * Decode the bytes at `target` as a PLT stub. Returns the slot symbol or null.
 * Shapes accepted, all measured on this machine:
 *   FF 25 d32                         gold, lld without IBT, GNU ld without IBT
 *   F3 0F 1E FA FF 25 d32             lld .plt.sec with IBT
 *   F3 0F 1E FA F2 FF 25 d32          GNU ld .plt.sec with IBT (bnd jmp)
 *   F2 FF 25 d32                      bnd jmp without endbr64
 */
function decodeStub(index, target) {
  const at = index.toOffset(target);
  if (!at || (at.section.sh_flags & SHF.EXECINSTR) === 0) return null;
  const buf = index.elf.buf;
  let p = at.off;
  const end = at.section.sh_offset + at.section.sh_size;
  if (p + 4 <= end && buf[p] === 0xf3 && buf[p + 1] === 0x0f && buf[p + 2] === 0x1e && buf[p + 3] === 0xfa) p += 4;
  if (p < end && buf[p] === 0xf2) p += 1;
  if (p + 6 > end || buf[p] !== 0xff || buf[p + 1] !== 0x25) return null;
  const disp = buf.readInt32LE(p + 2);
  const jmpVaddr = target + (p - at.off);
  const slot = jmpVaddr + 6 + disp;
  const sym = index.slotSym.get(slot);
  if (!sym) return null;
  return { names: [sym.name], via: `PLT stub at 0x${target.toString(16)} in ${at.section.name} -> slot 0x${slot.toString(16)} (${sym.relocation} in ${sym.section})` };
}

function resolveDirect(index, target) {
  const names = index.byAddr.get(target);
  if (names) return { names: names.slice(), via: `Elf64_Sym.st_value == 0x${target.toString(16)}` };
  return decodeStub(index, target);
}

function resolveSlot(index, slot) {
  const sym = index.slotSym.get(slot);
  if (!sym) return null;
  return { names: [sym.name], via: `GOT slot 0x${slot.toString(16)} (${sym.relocation} in ${sym.section})` };
}

/**
 * Every RESOLVED call site inside one function. `fn` is an Elf64_Sym from
 * `index.functions`. Unresolved candidates are counted, not listed, because
 * most of them are phantoms (see the header) and listing them would read as
 * calls to nowhere.
 */
export function callsIn(index, fn) {
  const at = index.toOffset(fn.st_value);
  if (!at) return { calls: [], unresolvedCandidates: 0, bytes: 0, located: false };
  const buf = index.elf.buf;
  const start = at.off;
  const end = Math.min(start + fn.st_size, at.section.sh_offset + at.section.sh_size, buf.length);
  const calls = [];
  let unresolved = 0;
  for (let i = start; i < end; i++) {
    const b = buf[i];
    const vaddr = fn.st_value + (i - start);
    if ((b === 0xe8 || b === 0xe9) && i + 5 <= end) {
      const target = vaddr + 5 + buf.readInt32LE(i + 1);
      const r = resolveDirect(index, target);
      if (r) calls.push({ at: vaddr, encoding: b === 0xe8 ? 'call rel32' : 'jmp rel32', target, ...r });
      else unresolved += 1;
    } else if (b === 0xff && i + 6 <= end && (buf[i + 1] === 0x15 || buf[i + 1] === 0x25)) {
      const slot = vaddr + 6 + buf.readInt32LE(i + 2);
      const r = resolveSlot(index, slot);
      if (r) calls.push({ at: vaddr, encoding: buf[i + 1] === 0x15 ? 'call *rip' : 'jmp *rip', target: slot, ...r });
      else unresolved += 1;
    }
  }
  return { calls, unresolvedCandidates: unresolved, bytes: end - start, located: true };
}

/** Every function instance with this exact name (local symbols can repeat). */
export function functionsNamed(index, name) {
  return index.functions.filter((s) => baseName(s.name) === name);
}

/** Names that look like a compiler-renamed copy of `name` (ctl.constprop.0, ctl.lto_priv.0). */
export function nearMisses(index, name) {
  const out = new Set();
  for (const s of index.functions) if (s.name.startsWith(`${name}.`)) out.add(s.name);
  return [...out].sort();
}
