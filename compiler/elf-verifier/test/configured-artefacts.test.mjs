// The artefact half of three must-be-configured properties: stack protection,
// sanitizers, and the toolchain identity of a linked image.
//
//   node --test compiler/elf-verifier/test/configured-artefacts.test.mjs
//
// THREE KINDS OF CASE, AND WHAT EACH IS WORTH.
//
//   SYNTH   images assembled byte by byte below. They show the deciders in
//           ../lib/configured.mjs and ../lib/call-sites.mjs read the fields and
//           encodings they say they read: E8/E9 rel32, FF 15 / FF 25 through a
//           GOT slot, a PLT stub behind endbr64 + bnd, a phantom E8 that lands
//           nowhere. They prove nothing about what a compiler emits.
//   REAL    rows of ../configured-fixtures.mjs, built here by the same
//           buildRow() the generator uses, read back with the same readRow(),
//           and compared with the same `expect`. The calls this reader finds
//           inside each named function are also compared with GNU objdump's
//           disassembly of the same bytes, so "the reader saw the call" does
//           not rest on the reader alone.
//   CLI     ../artefact-require.mjs, end to end, on synthetic and real images.
//
// SKIP IS NOT PASS, IN TWO TIERS.
//
//   tier A  rows that need gcc and nothing else (its libc.a and its sanitizer
//           runtimes are hard dependencies of the gcc-13 packages). Without gcc
//           these cases FAIL, as in ./artefact-scan-verdicts.test.mjs;
//           VG_ART_ALLOW_SKIP=1 turns the failure into a named skip.
//   tier B  rows that need clang-18, lld, gold or clang's sanitizer runtime
//           (libclang-rt-18-dev, which apt brings in only as a Recommends).
//           These skip by name when the piece is missing, as the real-matrix
//           cases in ./artifact-policy.test.mjs do; VG_CONF_REQUIRE_ALL=1 turns
//           the skip into a failure.
//
// Scratch goes to $VG_CONF_SCRATCH when set, else to a fresh directory under
// os.tmpdir(). Nothing is written in the repository.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { readElf, SHT, SHF, DT } from '../lib/elf.mjs';
import { applyArtifactPolicy, exitCodeFor, SUPPORTED_REQUIREMENTS, UNSUPPORTED_REQUIREMENTS } from '../lib/artifact-policy.mjs';
import { buildCallIndex, callsIn, functionsNamed, readable } from '../lib/call-sites.mjs';
import {
  decideStackProtector, decideSanitizers, decideToolchain, readIdentity, identifyLinker,
  ltoWitness, canonicalLinker, machineNumber, RUNTIME_CALLER,
} from '../lib/configured.mjs';
import { ROWS, buildRow, probe, missingFor, readRow } from '../configured-fixtures.mjs';
import { buildElf64 } from './synth-elf64.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, '..', 'artefact-require.mjs');
const GENERATOR = join(HERE, '..', 'configured-fixtures.mjs');

const ALLOW_SKIP = process.env.VG_ART_ALLOW_SKIP === '1';
const REQUIRE_ALL = process.env.VG_CONF_REQUIRE_ALL === '1';

const OWN_SCRATCH = !process.env.VG_CONF_SCRATCH;
const SCRATCH = process.env.VG_CONF_SCRATCH
  ? (mkdirSync(process.env.VG_CONF_SCRATCH, { recursive: true }), process.env.VG_CONF_SCRATCH)
  : mkdtempSync(join(tmpdir(), 'vg-conf-'));
after(() => { if (OWN_SCRATCH) rmSync(SCRATCH, { recursive: true, force: true }); });

function runCli(args) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

// ════════════════════════════════════════════════════════════════════════════
// SYNTH: a hand-assembled x86-64 image with known call sites
// ════════════════════════════════════════════════════════════════════════════

const TEXT = 0x1000;
const STB_GLOBAL = 1;
const STT_FUNC = 2;

function rel32(from, to, len = 5) {
  const b = Buffer.alloc(4);
  b.writeInt32LE(to - (from + len));
  return [...b];
}

function strtab(names) {
  const offsets = [];
  let acc = 1;
  const parts = [Buffer.from([0])];
  for (const n of names) {
    offsets.push(acc);
    parts.push(Buffer.from(`${n}\0`, 'latin1'));
    acc += n.length + 1;
  }
  return { data: Buffer.concat(parts), offsets };
}

function symtab(entries, offsets) {
  const buf = Buffer.alloc(24 * (entries.length + 1));
  entries.forEach((e, i) => {
    const o = 24 * (i + 1);
    buf.writeUInt32LE(offsets[i], o);
    buf[o + 4] = (STB_GLOBAL << 4) | STT_FUNC;
    buf.writeUInt16LE(e.shndx, o + 6);
    buf.writeBigUInt64LE(BigInt(e.value ?? 0), o + 8);
    buf.writeBigUInt64LE(BigInt(e.size ?? 0), o + 16);
  });
  return buf;
}

/**
 * One image, eight functions in .text:
 *
 *   0x1000 vg_ctl    call rel32 -> 0x1040 (guard)            ; the guarded control
 *   0x1010 vg_subj   call rel32 -> 0x1050 (puts)             ; calls, but no guard
 *   0x1020 vg_plain  B8 E8 11 22 33 = mov $imm, %eax         ; a phantom E8 that lands nowhere
 *   0x1030 vg_tail   jmp rel32 -> 0x1040 (guard)             ; a tail call
 *   0x1040 <guard>   ret                                     ; __stack_chk_fail by default
 *   0x1050 puts      ret
 *   0x1058 vg_plt    call rel32 -> 0x1060, a PLT stub
 *   0x1060 (stub)    endbr64; bnd jmp *slot(%rip) -> 0x3008  ; JUMP_SLOT -> <pltName>
 *   0x1070 vg_rip    call *slot(%rip) -> 0x3010              ; GLOB_DAT -> <gotName>
 *   0x1080 vg_mid    call rel32 -> 0x1002                    ; lands INSIDE vg_ctl, not at a start
 */
function synthCalls({ machine = 62, guard = '__stack_chk_fail', pltName = '__stack_chk_fail', gotName = '__stack_chk_fail', name = 'synth' } = {}) {
  const text = Buffer.alloc(0x90, 0xcc);
  const put = (at, bytes) => Buffer.from(bytes).copy(text, at - TEXT);
  put(0x1000, [0xe8, ...rel32(0x1000, 0x1040), 0xc3]);
  put(0x1010, [0xe8, ...rel32(0x1010, 0x1050), 0xc3]);
  put(0x1020, [0xb8, 0xe8, 0x11, 0x22, 0x33, 0xc3]);
  put(0x1030, [0xe9, ...rel32(0x1030, 0x1040)]);
  put(0x1040, [0xc3]);
  put(0x1050, [0xc3]);
  put(0x1058, [0xe8, ...rel32(0x1058, 0x1060), 0xc3]);
  put(0x1060, [0xf3, 0x0f, 0x1e, 0xfa, 0xf2, 0xff, 0x25, ...rel32(0x1065, 0x3008, 6)]);
  put(0x1070, [0xff, 0x15, ...rel32(0x1070, 0x3010, 6), 0xc3]);
  put(0x1080, [0xe8, ...rel32(0x1080, 0x1002), 0xc3]);

  const fns = [
    { n: 'vg_ctl', value: 0x1000, size: 16 },
    { n: 'vg_subj', value: 0x1010, size: 16 },
    { n: 'vg_plain', value: 0x1020, size: 16 },
    { n: 'vg_tail', value: 0x1030, size: 16 },
    { n: guard, value: 0x1040, size: 8 },
    { n: 'puts', value: 0x1050, size: 8 },
    { n: 'vg_plt', value: 0x1058, size: 8 },
    { n: 'vg_rip', value: 0x1070, size: 16 },
    { n: 'vg_mid', value: 0x1080, size: 16 },
  ];
  const ss = strtab(fns.map((f) => f.n));
  const dyn = strtab([pltName, gotName]);
  const rela = Buffer.alloc(48);
  rela.writeBigUInt64LE(0x3008n, 0); rela.writeBigUInt64LE((1n << 32n) | 7n, 8);
  rela.writeBigUInt64LE(0x3010n, 24); rela.writeBigUInt64LE((2n << 32n) | 6n, 32);

  const buf = buildElf64({
    machine,
    sections: [
      { name: '.text', type: SHT.PROGBITS, flags: SHF.ALLOC | SHF.EXECINSTR, addr: TEXT, data: text }, // 1
      { name: '.strtab', type: SHT.STRTAB, data: ss.data },                                            // 2
      { name: '.symtab', type: SHT.SYMTAB, data: symtab(fns.map((f) => ({ shndx: 1, value: f.value, size: f.size })), ss.offsets), link: 2, entsize: 24 },
      { name: '.dynstr', type: SHT.STRTAB, flags: SHF.ALLOC, data: dyn.data },                         // 4
      { name: '.dynsym', type: SHT.DYNSYM, flags: SHF.ALLOC, data: symtab([{ shndx: 0 }, { shndx: 0 }], dyn.offsets), link: 4, entsize: 24 },
      { name: '.rela.plt', type: SHT.RELA, flags: SHF.ALLOC, data: rela, link: 5, entsize: 24 },
      { name: '.got', type: SHT.PROGBITS, flags: SHF.ALLOC | SHF.WRITE, addr: 0x3000, data: Buffer.alloc(0x18) },
    ],
  });
  const p = join(SCRATCH, `${name}.elf`);
  writeFileSync(p, buf);
  const elf = readElf(p);
  assert.ok(elf.supported, 'the synthetic image must parse, or every case below is vacuous');
  return { elf, path: p };
}

describe('SYNTH: call sites', () => {
  const { elf } = synthCalls();
  const index = buildCallIndex(elf);
  const callsOf = (n) => callsIn(index, functionsNamed(index, n)[0]).calls;

  test('every encoding resolves to the callee it encodes, and through the path it says', () => {
    assert.equal(index.ok, true);
    assert.equal(index.table, '.symtab');
    const ctl = callsOf('vg_ctl');
    assert.deepEqual(ctl.map((c) => [c.encoding, c.target, c.names.join()]), [['call rel32', 0x1040, '__stack_chk_fail']]);
    assert.match(ctl[0].via, /st_value == 0x1040/);
    assert.deepEqual(callsOf('vg_subj').map((c) => c.names.join()), ['puts']);
    assert.deepEqual(callsOf('vg_tail').map((c) => [c.encoding, c.names.join()]), [['jmp rel32', '__stack_chk_fail']]);
    const plt = callsOf('vg_plt');
    assert.deepEqual(plt.map((c) => [c.encoding, c.names.join()]), [['call rel32', '__stack_chk_fail']]);
    assert.match(plt[0].via, /PLT stub at 0x1060 .* slot 0x3008 \(R_X86_64_JUMP_SLOT in \.rela\.plt\)/);
    const rip = callsOf('vg_rip');
    assert.deepEqual(rip.map((c) => [c.encoding, c.target, c.names.join()]), [['call *rip', 0x3010, '__stack_chk_fail']]);
    assert.match(rip[0].via, /R_X86_64_GLOB_DAT/);
  });

  test('a phantom E8 whose displacement lands nowhere is counted as unresolved, never as a call', () => {
    const r = callsIn(index, functionsNamed(index, 'vg_plain')[0]);
    assert.equal(r.calls.length, 0);
    assert.equal(r.unresolvedCandidates, 1);
  });

  // Added after mutation E4 (accept a rel32 that lands inside a function as a
  // call to it) survived every tier-A case and was caught only by two clang
  // sanitizer rows -- which skip on a machine without clang's runtime.
  test('a rel32 that lands inside a function, not at its first byte, is not a call to it', () => {
    const r = callsIn(index, functionsNamed(index, 'vg_mid')[0]);
    assert.equal(r.calls.length, 0);
    assert.equal(r.unresolvedCandidates, 1);
  });

  test('a stub the decoder does not recognise leaves the call unresolved', () => {
    // Overwrite the stub's FF 25 with FF 24: not a shape decodeStub accepts.
    const { elf: e2 } = synthCalls({ name: 'synth-badstub' });
    const off = e2.sections.find((s) => s.name === '.text').sh_offset + (0x1060 - TEXT) + 5;
    e2.buf[off + 1] = 0x24;
    const i2 = buildCallIndex(e2);
    const r = callsIn(i2, functionsNamed(i2, 'vg_plt')[0]);
    assert.equal(r.calls.length, 0);
    assert.equal(r.unresolvedCandidates, 1);
  });

  test('only x86-64 is read, and a relocatable object is refused', () => {
    const { elf: arm } = synthCalls({ machine: 183, name: 'synth-arm' });
    assert.match(readable(arm), /e_machine=183/);
    assert.equal(buildCallIndex(arm).ok, false);
    const rel = readElf(join(SCRATCH, 'synth.elf'));
    rel.ehdr = { ...rel.ehdr, e_type: 1 };
    assert.match(readable(rel), /relocatable/);
  });
});

describe('SYNTH: stack-protector decider', () => {
  const { elf } = synthCalls({ name: 'synth-sp' });
  const decide = (controls, subjects = []) => decideStackProtector(elf, { controls, subjects });

  test('no control named -> NOT_OBSERVED, whatever the image holds', () => {
    const r = decide([]);
    assert.equal(r.state, 'NOT_OBSERVED');
    assert.match(r.note, /No control function was named/);
  });

  test('guarded control, guarded subjects (direct, tail, PLT, GOT) -> PRESENT, per function', () => {
    const r = decide(['vg_ctl'], ['vg_tail', 'vg_plt', 'vg_rip']);
    assert.equal(r.state, 'PRESENT');
    assert.equal(r.granularity, 'function');
    assert.deepEqual(r.decidedBy.map((d) => d.role), ['control', 'subject', 'subject', 'subject']);
    assert.ok(r.decidedBy.every((d) => /^Elf64_Sym \(\.symtab\) STT_FUNC /.test(d.field)), 'the deciding field is named');
  });

  test('guarded control, unguarded subject -> ABSENT, and the subject is named', () => {
    const r = decide(['vg_ctl'], ['vg_subj']);
    assert.equal(r.state, 'ABSENT');
    assert.deepEqual(r.unguarded, ['vg_subj@0x1010']);
  });

  test('a control that calls but carries no guard -> NOT_OBSERVED (BROKEN), not ABSENT', () => {
    const r = decide(['vg_subj'], ['vg_ctl']);
    assert.equal(r.state, 'NOT_OBSERVED');
    assert.match(r.note, /^BROKEN: control vg_subj .* no call to __stack_chk_fail/);
  });

  test('a control in which no call resolved -> NOT_OBSERVED: the reader cannot show it sees calls there', () => {
    const r = decide(['vg_plain']);
    assert.equal(r.state, 'NOT_OBSERVED');
    assert.match(r.note, /no call inside it resolved/);
  });

  test('a control or subject that is not in the table -> NOT_OBSERVED', () => {
    assert.match(decide(['nope']).note, /control nope is not an STT_FUNC/);
    const r = decide(['vg_ctl'], ['nope']);
    assert.equal(r.state, 'NOT_OBSERVED');
    assert.match(r.note, /subject nope is not in \.symtab/);
  });

  test('ABSENT outranks a missing subject, and the missing one is still reported', () => {
    const r = applyArtifactPolicy(elf, { require: ['stack-protector'], stackProtector: { controls: ['vg_ctl'], subjects: ['vg_subj', 'nope'] } });
    assert.equal(exitCodeFor(r), 2);
    assert.equal(r.findings[0].id, 'VG-ART-003');
    assert.match(r.incomplete.join(' '), /subject nope is not in/);
  });

  test('the guard is recognised by name only among GUARD_CALLEES: a renamed callee is not a guard', () => {
    const { elf: e2 } = synthCalls({ guard: 'vg_not_a_guard', pltName: 'memcpy', gotName: 'memcpy', name: 'synth-noguard' });
    const r = decideStackProtector(e2, { controls: ['vg_ctl'] });
    assert.equal(r.state, 'NOT_OBSERVED');
    assert.match(r.note, /BROKEN/);
  });

  test('stack-protector is in SUPPORTED_REQUIREMENTS and not in UNSUPPORTED_REQUIREMENTS', () => {
    assert.ok(SUPPORTED_REQUIREMENTS.includes('stack-protector'));
    assert.ok(!Object.prototype.hasOwnProperty.call(UNSUPPORTED_REQUIREMENTS, 'stack-protector'));
  });
});

describe('SYNTH: sanitizer decider', () => {
  // The same image with the guard renamed to an ASan report entry.
  const { elf } = synthCalls({ guard: '__asan_report_load4', pltName: '__asan_report_store8', gotName: '__asan_report_load1', name: 'synth-san' });

  test('required, control instrumented, subject not -> ABSENT, subject named', () => {
    const [r] = decideSanitizers(elf, { require: ['address'], controls: ['vg_ctl'], subjects: ['vg_subj'] });
    assert.equal(r.property, 'sanitizer:address');
    assert.equal(r.state, 'ABSENT');
    assert.deepEqual(r.unInstrumented, ['vg_subj@0x1010']);
  });

  test('required, no control named -> NOT_OBSERVED', () => {
    const [r] = decideSanitizers(elf, { require: ['address'] });
    assert.equal(r.state, 'NOT_OBSERVED');
  });

  test('forbidden, a non-runtime function calls __asan_* -> ABSENT', () => {
    const [r] = decideSanitizers(elf, { forbid: ['address'] });
    assert.equal(r.state, 'ABSENT');
    assert.ok(r.instrumentedFunctions >= 4, `instrumented=${r.instrumentedFunctions}`);
  });

  test('forbidden, only runtime-named functions call it -> PRESENT, and the exclusion is counted', () => {
    // Every caller renamed into the runtime's namespace.
    const { elf: e2 } = synthCalls({ guard: '__asan_report_load4', pltName: '__asan_x', gotName: '__asan_y', name: 'synth-san-rt' });
    for (const s of e2.symtab) if (s.name.startsWith('vg_')) s.name = `__asan_${s.name}`;
    const [r] = decideSanitizers(e2, { forbid: ['address'] });
    assert.equal(r.state, 'PRESENT');
    assert.ok(r.excludedRuntimeCallers >= 4);
    assert.ok(RUNTIME_CALLER.test('_ZN6__asanL23force_interface_symbolsEv'));
    assert.ok(!RUNTIME_CALLER.test('vg_san_control'));
  });

  test('forbidden, the runtime named only by DT_NEEDED -> ABSENT', () => {
    // Added 2026-12-07 after a mutation that skipped the DT_NEEDED half of
    // sanitizerRuntimeWitness left this whole suite green, the real rows
    // included: every measured image that links a runtime also carries its init
    // symbol, so the soname was never the witness that decided anything. An
    // image whose only trace of the runtime is the soname (a runtime linked by
    // name with no instrumented unit and no preinit object) was not built; this
    // is the synthetic stand-in for it.
    const { elf: e3 } = synthCalls({ guard: '__asan_report_load4', pltName: '__asan_x', gotName: '__asan_y', name: 'synth-san-needed' });
    for (const s of e3.symtab) if (s.name.startsWith('vg_')) s.name = `__asan_${s.name}`;
    assert.equal(decideSanitizers(e3, { forbid: ['address'] })[0].state, 'PRESENT',
      'precondition: before the soname is added there is no witness at all');
    e3.dynamic.push({ tag: DT.NEEDED, value: 0n, string: 'libasan.so.8' });
    const [r] = decideSanitizers(e3, { forbid: ['address'] });
    assert.equal(r.state, 'ABSENT');
    assert.match(JSON.stringify(r.decidedBy), /DT_NEEDED=libasan\.so\.8/);
  });

  test('forbidden undefined with no runtime and no handler call -> NOT_OBSERVED (the trap-mode hole)', () => {
    const [r] = decideSanitizers(elf, { forbid: ['undefined'] });
    assert.equal(r.state, 'NOT_OBSERVED');
    assert.match(r.note, /fsanitize-trap/);
  });

  test('one name both required and forbidden gives two records, required first', () => {
    const recs = decideSanitizers(elf, { require: ['address'], forbid: ['address'], controls: ['vg_ctl'] });
    assert.deepEqual(recs.map((r) => [r.property, r.polarity, r.state]),
      [['sanitizer:address', 'required', 'PRESENT'], ['sanitizer:address', 'forbidden', 'ABSENT']]);
  });

  test('an unknown sanitizer name is NOT_OBSERVED, not ignored', () => {
    const recs = decideSanitizers(elf, { require: ['wishful'], forbid: ['memroy'] });
    assert.deepEqual(recs.map((r) => [r.property, r.state, r.polarity]),
      [['sanitizer:wishful', 'NOT_OBSERVED', 'required'], ['sanitizer:memroy', 'NOT_OBSERVED', 'forbidden']]);
  });

  test('through the policy: forbidden -> VG-ART-010, exit 2', () => {
    const r = applyArtifactPolicy(elf, { sanitizers: { forbid: ['address'] } });
    assert.equal(exitCodeFor(r), 2);
    assert.equal(r.findings[0].id, 'VG-ART-010');
    assert.deepEqual(r.records.map((x) => x.property), ['sanitizer:address']);
  });
});

// ── identity: an ELF32 big-endian header, which ../lib/elf.mjs refuses ──────

function elf32msb({ machine = 20, comment = null } = {}) {
  // ehdr (52) + optional .comment + .shstrtab + 3 section headers (40 each).
  const shstr = Buffer.from('\0.comment\0.shstrtab\0', 'latin1');
  const com = comment ? Buffer.from(`${comment}\0`, 'latin1') : Buffer.alloc(0);
  const comOff = 52;
  const shstrOff = comOff + com.length;
  const shoff = (shstrOff + shstr.length + 3) & ~3;
  const buf = Buffer.alloc(shoff + 3 * 40);
  buf.set([0x7f, 0x45, 0x4c, 0x46, 1, 2, 1], 0);
  buf.writeUInt16BE(2, 16);           // ET_EXEC
  buf.writeUInt16BE(machine, 18);
  buf.writeUInt32BE(1, 20);
  buf.writeUInt32BE(shoff, 32);
  buf.writeUInt16BE(52, 40);
  buf.writeUInt16BE(40, 46);
  buf.writeUInt16BE(3, 48);           // shnum
  buf.writeUInt16BE(2, 50);           // shstrndx
  com.copy(buf, comOff);
  shstr.copy(buf, shstrOff);
  const sh = (i, name, type, off, size) => {
    const o = shoff + i * 40;
    buf.writeUInt32BE(name, o); buf.writeUInt32BE(type, o + 4);
    buf.writeUInt32BE(off, o + 16); buf.writeUInt32BE(size, o + 20);
  };
  sh(1, 1, SHT.PROGBITS, comOff, com.length);
  sh(2, 10, SHT.STRTAB, shstrOff, shstr.length);
  return buf;
}

describe('SYNTH: toolchain identity', () => {
  test('readIdentity reads class, byte order and e_machine from an ELF32 MSB header', () => {
    const id = readIdentity(elf32msb({ comment: 'Linker: Ubuntu LLD 18.1.3' }));
    assert.equal(id.supported, true);
    assert.deepEqual([id.elfClass, id.byteOrder, id.eMachine, id.machineName], [32, 'msb', 20, 'ppc']);
    assert.deepEqual(id.comment, ['Linker: Ubuntu LLD 18.1.3']);
    assert.equal(identifyLinker(id).name, 'lld');
  });

  test('target: each of the three fields can fail on its own', () => {
    const id = readIdentity(elf32msb());
    const t = (q) => decideToolchain(id, q).target.state;
    assert.equal(t({ machine: 'ppc', elfClass: 32, byteOrder: 'msb' }), 'PRESENT');
    assert.equal(t({ machine: 'x86_64' }), 'ABSENT');
    assert.equal(t({ elfClass: 64 }), 'ABSENT');
    assert.equal(t({ byteOrder: 'lsb' }), 'ABSENT');
    assert.equal(t({ machine: 'vax-9000' }), 'NOT_OBSERVED');
  });

  test('linker: no mark is NOT_OBSERVED, never PRESENT and never ABSENT', () => {
    const id = readIdentity(elf32msb());
    assert.equal(decideToolchain(id, { allowedLinkers: ['bfd'] }).linker.state, 'NOT_OBSERVED');
    assert.equal(decideToolchain(id, { allowedLinkers: ['lld'] }).linker.state, 'NOT_OBSERVED');
    const lld = readIdentity(elf32msb({ comment: 'Linker: Ubuntu LLD 18.1.3' }));
    assert.equal(decideToolchain(lld, { allowedLinkers: ['ld.lld-18'] }).linker.state, 'PRESENT');
    assert.equal(decideToolchain(lld, { allowedLinkers: ['gold', 'bfd'] }).linker.state, 'ABSENT');
  });

  test('lto: one-sided. No witness is NOT_OBSERVED in both directions', () => {
    const id = readIdentity(elf32msb());
    assert.deepEqual(ltoWitness(id), []);
    assert.equal(decideToolchain(id, { lto: 'present' }).lto.state, 'NOT_OBSERVED');
    assert.equal(decideToolchain(id, { lto: 'absent' }).lto.state, 'NOT_OBSERVED');
    const w = { ...id, fileSymbols: ['ld-temp.o'] };
    assert.equal(decideToolchain(w, { lto: 'present' }).lto.state, 'PRESENT');
    assert.equal(decideToolchain(w, { lto: 'absent' }).lto.state, 'ABSENT');
    assert.equal(decideToolchain({ ...id, commandLine: ['GNU GIMPLE 13.3.0 -O2 -fltrans'] }, { lto: 'present' }).lto.state, 'PRESENT');
    assert.equal(decideToolchain({ ...id, commandLine: ['GNU GIMPLE 13.3.0 -O2 -fltrans-output-list=x'] }, { lto: 'present' }).lto.state, 'NOT_OBSERVED');
  });

  test('names: linkers and machines as a policy or a command line spells them', () => {
    assert.deepEqual(['ld.lld', 'lld-18', '/usr/bin/ld.gold', 'bfd', 'ld', 'mold'].map(canonicalLinker), ['lld', 'lld', 'gold', 'bfd', 'bfd', 'mold']);
    assert.deepEqual(['x86_64', 'arm64', 'EM_243', '62', 3, 'nonsense'].map(machineNumber), [62, 183, 243, 62, 3, null]);
  });
});

describe('CLI: synthetic', () => {
  const ppc = join(SCRATCH, 'ppc32msb.elf');
  writeFileSync(ppc, elf32msb());

  test('an image elf.mjs refuses still answers the toolchain questions: match -> exit 0', () => {
    const r = runCli(['--artifact', ppc, '--expect-machine', 'ppc', '--expect-class', '32', '--expect-byte-order', 'msb']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /toolchain:target=PRESENT/);
  });

  test('...mismatch -> exit 2, VG-ART-011', () => {
    const r = runCli(['--artifact', ppc, '--expect-machine', 'x86_64']);
    assert.equal(r.code, 2, r.stdout + r.stderr);
    assert.match(r.stdout, /VG-ART-011/);
  });

  test('...and anything else asked of it is NOT_OBSERVED, exit 3', () => {
    const r = runCli(['--artifact', ppc, '--expect-machine', 'ppc', '--require', 'pie']);
    assert.equal(r.code, 3, r.stdout + r.stderr);
    assert.match(r.stdout, /pie: NOT_OBSERVED/);
  });

  test('without a toolchain question an unreadable image is exit 3 as before', () => {
    const r = runCli(['--artifact', ppc, '--require', 'pie']);
    assert.equal(r.code, 3);
    assert.match(r.stdout, /unreadable/);
  });

  test('link.allowedLinkers is compared only when artifact.toolchain is present', () => {
    const p1 = join(SCRATCH, 'p-link-only.json');
    writeFileSync(p1, JSON.stringify({ artifact: { require: [] }, link: { allowedLinkers: ['lld'] } }));
    const r1 = runCli(['--artifact', ppc, '--policy', p1]);
    assert.doesNotMatch(r1.stdout, /toolchain:linker/);
    const p2 = join(SCRATCH, 'p-link-tc.json');
    writeFileSync(p2, JSON.stringify({ artifact: { toolchain: {} }, link: { allowedLinkers: ['lld'] } }));
    const r2 = runCli(['--artifact', ppc, '--policy', p2]);
    assert.equal(r2.code, 3, r2.stdout);
    assert.match(r2.stdout, /toolchain:linker=NOT_OBSERVED/);
  });

  for (const [label, artifact] of [
    ['stackProtector.controls as a string', { stackProtector: { controls: 'vg_sp_control' } }],
    ['sanitizers.forbid as a string', { sanitizers: { forbid: 'address' } }],
    ['sanitizers as an array', { sanitizers: ['address'] }],
    ['toolchain.elfClass as a string', { toolchain: { elfClass: '64' } }],
    ['toolchain.lto misspelt', { toolchain: { lto: 'yes' } }],
    ['toolchain.byteOrder misspelt', { toolchain: { byteOrder: 'little' } }],
  ]) {
    test(`a malformed policy is exit 4: ${label}`, () => {
      const p = join(SCRATCH, `bad-${label.replace(/\W+/g, '-')}.json`);
      writeFileSync(p, JSON.stringify({ artifact }));
      const r = runCli(['--artifact', ppc, '--policy', p]);
      assert.equal(r.code, 4, r.stdout + r.stderr);
    });
  }
});

// ════════════════════════════════════════════════════════════════════════════
// The generator's own promises
// ════════════════════════════════════════════════════════════════════════════

describe('the generator', () => {
  test('refuses a workdir under compiler/ (exit 5) and writes nothing there', () => {
    const target = join(HERE, '..', 'vg-conf-refused-workdir');
    const r = spawnSync(process.execPath, [GENERATOR, target], { encoding: 'utf8' });
    assert.equal(r.status, 5, r.stderr);
    assert.equal(existsSync(target), false);
  });

  test('every group has rows in both directions, and the undecidable case, on both compilers where both can build it', () => {
    const states = (group, cc) => new Set(ROWS.filter((r) => r.group === group && (!cc || r.cc === cc))
      .flatMap((r) => Object.values(r.expect).flat()));
    for (const cc of ['clang', 'gcc']) {
      for (const g of ['stack-protector', 'sanitizer']) {
        assert.deepEqual([...states(g, cc)].sort(), ['ABSENT', 'NOT_OBSERVED', 'PRESENT'], `${g} on ${cc}`);
      }
    }
    for (const k of ['toolchain:target', 'toolchain:linker', 'toolchain:lto']) {
      const s = new Set(ROWS.filter((r) => k in r.expect).map((r) => r.expect[k]));
      assert.ok(s.has('PRESENT') && s.has('ABSENT'), `${k}: ${[...s]}`);
    }
    // The sanitizer disagreement case: two TUs, only one with the flag.
    const mixed = ROWS.filter((r) => /^san-mixed-asan-/.test(r.name));
    assert.equal(mixed.length, 2);
    for (const r of mixed) {
      assert.ok(r.units[0].flags.includes('-fsanitize=address'));
      assert.ok(!r.units[1].flags.some((f) => f.startsWith('-fsanitize')));
    }
  });

  test('row names are unique', () => {
    assert.equal(new Set(ROWS.map((r) => r.name)).size, ROWS.length);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// REAL: the rows, built and read back
// ════════════════════════════════════════════════════════════════════════════

const HAVE = probe(join(SCRATCH, 'probe'));
HAVE.objdump = spawnSync('objdump', ['--version'], { encoding: 'utf8' }).status === 0;

const tierA = (row) => row.cc === 'gcc' && row.needs.every((n) => n === 'static-libc');

function gate(row, extra = []) {
  const miss = [...missingFor(row, HAVE), ...extra.filter((n) => !HAVE[n])];
  if (miss.length === 0) return { skip: false, fail: null };
  const what = `${row.name} needs ${miss.join(', ')}`;
  if (tierA(row)) {
    return ALLOW_SKIP ? { skip: `${what} (VG_ART_ALLOW_SKIP=1). A skip is NOT a pass.`, fail: null }
      : { skip: false, fail: `${what}. Install it, or set VG_ART_ALLOW_SKIP=1 to name the skip.` };
  }
  return REQUIRE_ALL ? { skip: false, fail: `${what} and VG_CONF_REQUIRE_ALL=1.` }
    : { skip: `${what}. A skip is NOT a pass; VG_CONF_REQUIRE_ALL=1 makes it a failure.`, fail: null };
}

function expectedExit(row) {
  const all = Object.values(row.expect).flat();
  if (all.includes('ABSENT')) return 2;
  if (all.includes('NOT_OBSERVED')) return 3;
  return 0;
}

/**
 * Call and tail-call targets objdump prints inside [start, start+size):
 * `call <hex>`, `call *disp(%rip) # <hex>`, and `jmp` to an address outside
 * the function (a jump inside it is a branch, not a call).
 */
function objdumpTargets(path, start, size) {
  const r = spawnSync('objdump', ['-d', '--no-show-raw-insn', '-w',
    `--start-address=0x${start.toString(16)}`, `--stop-address=0x${(start + size).toString(16)}`, path],
  { encoding: 'utf8', maxBuffer: 64 << 20 });
  assert.equal(r.status, 0, r.stderr);
  const out = new Set();
  for (const line of r.stdout.split('\n')) {
    // Prefixes objdump prints before the mnemonic. `addr32` is what GNU ld
    // leaves when it relaxes a -fno-plt `call *f@GOTPCREL(%rip)` to a local
    // function into 67 E8 rel32 (measured on sp-strong-gcc-noplt: the first
    // version of this parser missed all three calls in main and the reader
    // did not).
    const m = line.match(/^\s*[0-9a-f]+:\s+(?:(?:bnd|notrack|addr32|data16|cs|ds)\s+)*(call|jmp)[a-z]*\s+(.*)$/);
    if (!m) continue;
    const operand = m[2];
    const direct = operand.match(/^([0-9a-f]+)\s+</);
    const slot = operand.match(/^\*0x[0-9a-f]+\(%rip\)\s+#\s+([0-9a-f]+)/);
    if (direct) {
      const t = parseInt(direct[1], 16);
      if (m[1] === 'jmp' && t > start && t < start + size) continue;
      if (m[1] === 'call' && t > start && t < start + size) continue;
      out.add(`direct:${t}`);
    } else if (slot) {
      out.add(`slot:${parseInt(slot[1], 16)}`);
    }
  }
  return out;
}

function readerTargets(index, fn) {
  return new Set(callsIn(index, fn).calls.map((c) => `${c.encoding.endsWith('*rip') ? 'slot' : 'direct'}:${c.target}`));
}

const NAMED = {
  'stack-protector': ['vg_sp_control', 'vg_sp_subject', 'vg_sp_plain', 'main'],
  sanitizer: ['vg_san_control', 'vg_san_subject', 'main'],
};

const BUILT = new Map();

describe('REAL: configured-fixtures rows', () => {
  test('the toolchain this run found', () => {
    // Recorded rather than asserted: the tiers below assert what each row needs.
    process.stdout.write(`# clang=${HAVE['clang-version'] ?? 'absent'} gcc=${HAVE['gcc-version'] ?? 'absent'} ` +
      `lld=${HAVE.lld} gold=${HAVE.gold} static-libc=${HAVE['static-libc']} clang-rt=${HAVE['clang-rt']} objdump=${HAVE.objdump}\n`);
  });

  for (const row of ROWS) {
    const g = gate(row, row.group === 'toolchain' ? [] : ['objdump']);
    test(`${tierA(row) ? 'A' : 'B'} ${row.name}`, { skip: g.skip }, () => {
      if (g.fail) assert.fail(g.fail);
      const b = buildRow(row, join(SCRATCH, 'rows', row.name));
      assert.ok(b.ok, `build failed:\n${b.log.map((l) => `${l.cmd}\n  ${l.stderr.join('\n  ')}`).join('\n')}`);
      BUILT.set(row.name, b.path);
      const r = readRow(row, b.path);
      assert.deepEqual(r.disagreements, [], JSON.stringify(r.got));
      assert.equal(r.exit, expectedExit(row), `exit ${r.exit}; got ${JSON.stringify(r.got)}`);

      // The reader's calls against objdump's, per named function.
      if (row.group === 'toolchain' || row.post === 'strip') return;
      const elf = readElf(b.path);
      const index = buildCallIndex(elf);
      assert.ok(index.ok, index.why);
      let compared = 0;
      for (const name of NAMED[row.group]) {
        for (const fn of functionsNamed(index, name)) {
          const mine = readerTargets(index, fn);
          const theirs = objdumpTargets(b.path, fn.st_value, fn.st_size);
          assert.deepEqual([...mine].sort(), [...theirs].sort(), `${row.name} ${name}@0x${fn.st_value.toString(16)}`);
          compared += 1;
        }
      }
      assert.ok(compared >= 2, `${row.name}: only ${compared} function(s) compared with objdump`);
    });
  }
});

describe('CLI: real', () => {
  const need = (rowName) => {
    const row = ROWS.find((r) => r.name === rowName);
    const g = gate(row);
    return { row, g };
  };
  const pathFor = (row) => {
    if (BUILT.has(row.name)) return BUILT.get(row.name);
    const b = buildRow(row, join(SCRATCH, 'rows', row.name));
    assert.ok(b.ok, JSON.stringify(b.log));
    BUILT.set(row.name, b.path);
    return b.path;
  };

  {
    const { row, g } = need('sp-mixed-gcc');
    test('A stack-protector, two TUs with different flags -> exit 2, VG-ART-003, the subject named', { skip: g.skip }, () => {
      if (g.fail) assert.fail(g.fail);
      const r = runCli(['--artifact', pathFor(row), '--require', 'stack-protector',
        '--sp-control', 'vg_sp_control', '--sp-subject', 'vg_sp_subject']);
      assert.equal(r.code, 2, r.stdout + r.stderr);
      assert.match(r.stdout, /stack-protector=ABSENT granularity=function table=\.symtab/);
      assert.match(r.stdout, /VG-ART-003/);
      assert.match(r.stdout, /vg_sp_subject@0x[0-9a-f]+ do not/);
    });
    test('A the same image, control only -> exit 0: the subject was not asked about', { skip: g.skip }, () => {
      if (g.fail) assert.fail(g.fail);
      const r = runCli(['--artifact', pathFor(row), '--require', 'stack-protector', '--sp-control', 'vg_sp_control']);
      assert.equal(r.code, 0, r.stdout + r.stderr);
    });
  }
  {
    const { row, g } = need('sp-off-gcc');
    test('A protection off everywhere -> exit 3 (the control is unguarded: BROKEN), never 0', { skip: g.skip }, () => {
      if (g.fail) assert.fail(g.fail);
      const r = runCli(['--artifact', pathFor(row), '--require', 'stack-protector',
        '--sp-control', 'vg_sp_control', '--sp-subject', 'vg_sp_subject']);
      assert.equal(r.code, 3, r.stdout + r.stderr);
      assert.match(r.stdout, /stack-protector: NOT_OBSERVED — BROKEN: control vg_sp_control/);
    });
  }
  {
    const { row, g } = need('san-mixed-asan-gcc');
    test('A sanitizer disagreement: control instrumented, subject not -> exit 2, VG-ART-010', { skip: g.skip }, () => {
      if (g.fail) assert.fail(g.fail);
      const r = runCli(['--artifact', pathFor(row), '--require-sanitizer', 'address',
        '--san-control', 'vg_san_control', '--san-subject', 'vg_san_subject']);
      assert.equal(r.code, 2, r.stdout + r.stderr);
      assert.match(r.stdout, /sanitizer:address\(required\)=ABSENT/);
      assert.match(r.stdout, /VG-ART-010/);
    });
  }
  {
    const { row, g } = need('san-asan-gcc');
    test('A forbidding the sanitizer the image carries -> exit 2; forbidding one it lacks -> exit 0', { skip: g.skip }, () => {
      if (g.fail) assert.fail(g.fail);
      const bad = runCli(['--artifact', pathFor(row), '--forbid-sanitizer', 'address']);
      assert.equal(bad.code, 2, bad.stdout);
      const ok = runCli(['--artifact', pathFor(row), '--forbid-sanitizer', 'thread']);
      assert.equal(ok.code, 0, ok.stdout);
    });
    test('A a target question on an x86-64 image -> exit 2 for aarch64, exit 0 for x86_64', { skip: g.skip }, () => {
      if (g.fail) assert.fail(g.fail);
      assert.equal(runCli(['--artifact', pathFor(row), '--expect-machine', 'aarch64']).code, 2);
      assert.equal(runCli(['--artifact', pathFor(row), '--expect-machine', 'x86_64', '--expect-class', '64', '--expect-byte-order', 'lsb']).code, 0);
    });
  }
});
