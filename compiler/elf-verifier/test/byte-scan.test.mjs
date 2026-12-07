// Tests for lib/byte-scan.mjs (elf.forbidden-bytes) over SYNTHETIC images.
//
//   node --test compiler/elf-verifier/test/byte-scan.test.mjs
//
// Every image here is assembled byte by byte by ./synth-elf64.mjs, so a pass
// proves the reader decides from the fields and streams it says it reads --
// the compression header, the GNU .zdebug header, the section bounds -- and
// nothing about what a toolchain emits. What clang-18 and gcc-13 emit is in
// ./scan-matrix.test.mjs, against real objects and images. These cases exist
// for the branches a real toolchain will not produce on demand: a section
// whose compression type is unknown, a stream that inflates to the wrong size,
// a section that runs past the end of the file, a runtime with no zstd
// decoder. Each of those must come out as something other than CLEAN.
//
// No toolchain is needed and nothing is skipped.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

import { readElf, ET, SHT, SHF } from '../lib/elf.mjs';
import {
  scanForbiddenBytes, decompressSections, parseNeedle, parseControl, pieceCover,
  checkpointOf, exitCodeForScan, isDebugSectionName, SHF_COMPRESSED, ELFCOMPRESS, VERDICT,
} from '../lib/byte-scan.mjs';
import { buildElf64 } from './synth-elf64.mjs';

let TMP;
before(() => { TMP = mkdtempSync(join(tmpdir(), 'vg-byte-scan-')); });
after(() => { if (TMP) rmSync(TMP, { recursive: true, force: true }); });

let n = 0;
function image(sections, type = ET.REL) {
  const p = join(TMP, `img-${n++}`);
  writeFileSync(p, buildElf64({ type, sections }));
  const elf = readElf(p);
  assert.ok(elf.supported, elf.reason);
  return elf;
}

const CONTROL = 'vg-synth-control-0001';
const NEEDLE = 'vgsynth-secret-Qa7Zr2Lm';

function chdr(type, size, stream) {
  const h = Buffer.alloc(24);
  h.writeUInt32LE(type, 0);
  h.writeBigUInt64LE(BigInt(size), 8);
  h.writeBigUInt64LE(1n, 16);
  return Buffer.concat([h, stream]);
}

const rodata = (text) => ({ name: '.rodata', type: SHT.PROGBITS, flags: SHF.ALLOC, data: Buffer.from(`${text}\0`) });
const zlibSection = (name, payload) => ({
  name, type: SHT.PROGBITS, flags: SHF_COMPRESSED, data: chdr(ELFCOMPRESS.ZLIB, payload.length, deflateSync(payload)),
});

describe('the reader underneath', () => {
  test('SHF_COMPRESSED is the gABI bit, ELFCOMPRESS the gABI values', () => {
    assert.equal(SHF_COMPRESSED, 0x800);
    assert.deepEqual(ELFCOMPRESS, { ZLIB: 1, ZSTD: 2 });
  });

  test('the checkpoint is read from e_type, not from a file name', () => {
    assert.equal(checkpointOf(image([rodata(CONTROL)], ET.REL)), 'object');
    assert.equal(checkpointOf(image([rodata(CONTROL)], ET.DYN)), 'linked');
    assert.equal(checkpointOf(image([rodata(CONTROL)], ET.EXEC)), 'linked');
    assert.equal(checkpointOf(image([rodata(CONTROL)], ET.CORE)), null);
  });

  test('debug sections are .debug_* and .zdebug_*, nothing else', () => {
    assert.equal(isDebugSectionName('.debug_str'), true);
    assert.equal(isDebugSectionName('.zdebug_info'), true);
    assert.equal(isDebugSectionName('.rodata'), false);
    assert.equal(isDebugSectionName('.rodata.debug_str'), false);
    assert.equal(isDebugSectionName(null), false);
  });
});

describe('needles and controls', () => {
  test('text is looked for in UTF-8, UTF-16LE and UTF-32LE; hex: as raw bytes', () => {
    const t = parseNeedle('abcd');
    assert.deepEqual(t.forms.map((f) => f.encoding), ['utf8', 'utf16le', 'utf32le']);
    assert.deepEqual([...t.forms[1].bytes], [0x61, 0, 0x62, 0, 0x63, 0, 0x64, 0]);
    assert.equal(t.forms[2].bytes.length, 16);
    const h = parseNeedle('hex:deadbeef');
    assert.deepEqual(h.forms.map((f) => f.encoding), ['raw']);
    assert.deepEqual([...h.forms[0].bytes], [0xde, 0xad, 0xbe, 0xef]);
  });

  test('a needle shorter than four bytes is refused, not searched', () => {
    assert.throws(() => parseNeedle('abc'), /minimum is 4/);
    assert.throws(() => parseNeedle('hex:dead'), /minimum is 4/);
    assert.throws(() => parseNeedle('hex:xyz1'), /hex digits/);
    assert.throws(() => parseNeedle(''), /non-empty/);
  });

  test('utf8 cannot be dropped from the encodings', () => {
    assert.throws(() => parseNeedle('abcd', ['utf16le']), /utf8 cannot be left out/);
  });

  test('a control is UTF-8 only, so a stray wide copy cannot satisfy it', () => {
    assert.deepEqual(parseControl('abcdef').forms.map((f) => f.encoding), ['utf8']);
    assert.throws(() => parseControl({ needle: 'abcdef', within: 'alloc' }), /within must be/);
  });

  test('expect is required: a scan with no control array throws', () => {
    const elf = image([rodata(CONTROL)]);
    assert.throws(() => scanForbiddenBytes(elf, { forbid: [NEEDLE] }), /`expect` is required/);
  });
});

describe('the five verdicts', () => {
  test('CLEAN: control found, needle absent, nothing unread -> exit 0', () => {
    const r = scanForbiddenBytes(image([rodata(CONTROL)]), { forbid: [NEEDLE], expect: [CONTROL] });
    assert.equal(r.verdict, VERDICT.CLEAN);
    assert.equal(exitCodeForScan(r), 0);
    assert.equal(r.controls[0].found, true);
  });

  test('HITS: the needle in a plain section -> exit 2, with the section named', () => {
    const r = scanForbiddenBytes(image([rodata(`${CONTROL}\0${NEEDLE}`)]), { forbid: [NEEDLE], expect: [CONTROL] });
    assert.equal(r.verdict, VERDICT.HITS);
    assert.equal(exitCodeForScan(r), 2);
    assert.equal(r.hits.length, 1);
    assert.equal(r.hits[0].section, '.rodata');
    assert.equal(r.hits[0].encoding, 'utf8');
  });

  test('BROKEN: no control in the file -> exit 3, and the hit is unverified, not reported', () => {
    const r = scanForbiddenBytes(image([rodata(NEEDLE)]), { forbid: [NEEDLE], expect: [CONTROL] });
    assert.equal(r.verdict, VERDICT.BROKEN);
    assert.equal(exitCodeForScan(r), 3);
    assert.deepEqual(r.hits, []);
    assert.equal(r.unverifiedHits, 1);
  });

  test('BROKEN: an empty control list -> exit 3 even when the needle is absent', () => {
    const r = scanForbiddenBytes(image([rodata(CONTROL)]), { forbid: [NEEDLE], expect: [] });
    assert.equal(r.verdict, VERDICT.BROKEN);
    assert.match(r.brokenReasons.join(' '), /no control was supplied/);
  });

  test('INCOMPLETE: a section in an unknown compression -> exit 3, never CLEAN', () => {
    const odd = { name: '.debug_str', type: SHT.PROGBITS, flags: SHF_COMPRESSED, data: chdr(7, 4, Buffer.from('xxxx')) };
    const r = scanForbiddenBytes(image([rodata(CONTROL), odd]), { forbid: [NEEDLE], expect: [CONTROL] });
    assert.equal(r.verdict, VERDICT.INCOMPLETE);
    assert.equal(exitCodeForScan(r), 3);
    assert.match(r.unread[0].reason, /ch_type=7/);
  });

  test('FRAGMENTS: every piece of the needle present, the whole absent -> exit 3', () => {
    // Two halves in two sections, the shape gcc-13 gives a stack array at -O2
    // (one half from .rodata.cst16, the other from an immediate in .text).
    const a = NEEDLE.slice(0, 12);
    const b = NEEDLE.slice(12);
    const r = scanForbiddenBytes(image([
      rodata(CONTROL),
      { name: '.rodata.cst16', type: SHT.PROGBITS, flags: SHF.ALLOC, data: Buffer.from(`${a}\0\0\0\0`) },
      { name: '.text', type: SHT.PROGBITS, flags: SHF.ALLOC | SHF.EXECINSTR, data: Buffer.concat([Buffer.from([0x48, 0xb8]), Buffer.from(b)]) },
    ]), { forbid: [NEEDLE], expect: [CONTROL] });
    assert.equal(r.verdict, VERDICT.FRAGMENTS);
    assert.equal(exitCodeForScan(r), 3);
    assert.deepEqual(r.fragments[0].pieces.map((p) => [p.start, p.length]), [[0, 12], [12, NEEDLE.length - 12]]);
    assert.deepEqual(r.fragments[0].pieces.map((p) => p.where.section), ['.rodata.cst16', '.text']);
  });

  test('FRAGMENTS is the piece search and nothing else: switching it off makes the same image CLEAN', () => {
    // This is the false CLEAN the piece search exists to prevent. Recorded as
    // an assertion so that removing the search is a visible change.
    const a = NEEDLE.slice(0, 12);
    const b = NEEDLE.slice(12);
    const elf = image([rodata(`${CONTROL}\0${a}\0junk\0${b}`)]);
    assert.equal(scanForbiddenBytes(elf, { forbid: [NEEDLE], expect: [CONTROL] }).verdict, VERDICT.FRAGMENTS);
    assert.equal(scanForbiddenBytes(elf, { forbid: [NEEDLE], expect: [CONTROL], fragments: false }).verdict, VERDICT.CLEAN);
  });

  test('a hit stands when some other section could not be read', () => {
    const odd = { name: '.debug_info', type: SHT.PROGBITS, flags: SHF_COMPRESSED, data: chdr(9, 4, Buffer.from('xxxx')) };
    const r = scanForbiddenBytes(image([rodata(`${CONTROL}\0${NEEDLE}`), odd]), { forbid: [NEEDLE], expect: [CONTROL] });
    assert.equal(r.verdict, VERDICT.HITS);
    assert.equal(r.unread.length, 1);
  });

  test('a missing control with an unread section is INCOMPLETE, still broken, hits still unverified', () => {
    const odd = { name: '.debug_str', type: SHT.PROGBITS, flags: SHF_COMPRESSED, data: chdr(9, 4, Buffer.from('xxxx')) };
    const r = scanForbiddenBytes(image([rodata(NEEDLE), odd]), { forbid: [NEEDLE], expect: [CONTROL] });
    assert.equal(r.verdict, VERDICT.INCOMPLETE);
    assert.equal(r.broken, true);
    assert.deepEqual(r.hits, []);
    assert.equal(r.unverifiedHits, 1);
  });
});

describe('compressed sections are read, or refused', () => {
  test('zlib under SHF_COMPRESSED: the needle inside is found, and only after decompression', () => {
    const payload = Buffer.from(`\0${NEEDLE}\0`);
    const elf = image([rodata(CONTROL), zlibSection('.debug_str', payload)]);
    const r = scanForbiddenBytes(elf, { forbid: [NEEDLE], expect: [CONTROL] });
    assert.equal(r.verdict, VERDICT.HITS);
    assert.equal(r.hits[0].section, '.debug_str');
    assert.equal(r.hits[0].decompressed, true);
    assert.equal(r.hits[0].compression, 'zlib');
    // The point of the decompression, as an assertion: the raw bytes of the
    // file do not contain the needle at all.
    assert.equal(elf.buf.indexOf(Buffer.from(NEEDLE)), -1);
  });

  test('take the zlib decoder away and the same image is INCOMPLETE, not CLEAN', () => {
    const elf = image([rodata(CONTROL), zlibSection('.debug_str', Buffer.from(`\0${NEEDLE}\0`))]);
    const r = scanForbiddenBytes(elf, { forbid: [NEEDLE], expect: [CONTROL], decoders: { zlib: null } });
    assert.equal(r.verdict, VERDICT.INCOMPLETE);
    assert.match(r.unread[0].reason, /no zlib decoder/);
  });

  test('zstd with no decoder is INCOMPLETE, on every node version', () => {
    const sec = { name: '.debug_line_str', type: SHT.PROGBITS, flags: SHF_COMPRESSED, data: chdr(ELFCOMPRESS.ZSTD, 8, Buffer.from('notzstd!')) };
    const r = scanForbiddenBytes(image([rodata(CONTROL), sec]), { forbid: [NEEDLE], expect: [CONTROL], decoders: { zstd: null } });
    assert.equal(r.verdict, VERDICT.INCOMPLETE);
    assert.match(r.unread[0].reason, /no zstd decoder/);
  });

  test('a zstd stream that does not decode is INCOMPLETE where a decoder exists', () => {
    const sec = { name: '.debug_info', type: SHT.PROGBITS, flags: SHF_COMPRESSED, data: chdr(ELFCOMPRESS.ZSTD, 8, Buffer.from('notzstd!')) };
    const thrower = () => { throw new Error('bad magic'); };
    const r = scanForbiddenBytes(image([rodata(CONTROL), sec]), { forbid: [NEEDLE], expect: [CONTROL], decoders: { zstd: thrower } });
    assert.equal(r.verdict, VERDICT.INCOMPLETE);
    assert.match(r.unread[0].reason, /did not decode: bad magic/);
  });

  test('a stream that inflates to a size other than the header declares is refused', () => {
    const payload = Buffer.from(`\0${NEEDLE}\0`);
    const sec = { name: '.debug_str', type: SHT.PROGBITS, flags: SHF_COMPRESSED, data: chdr(ELFCOMPRESS.ZLIB, payload.length + 5, deflateSync(payload)) };
    const r = scanForbiddenBytes(image([rodata(CONTROL), sec]), { forbid: [NEEDLE], expect: [CONTROL] });
    assert.equal(r.verdict, VERDICT.INCOMPLETE);
    assert.match(r.unread[0].reason, /declares/);
  });

  test('the GNU .zdebug_ form ("ZLIB" + big-endian size) is decompressed', () => {
    const payload = Buffer.from(`\0${NEEDLE}\0`);
    const hdr = Buffer.alloc(12);
    hdr.write('ZLIB', 0, 'latin1');
    hdr.writeBigUInt64BE(BigInt(payload.length), 4);
    const sec = { name: '.zdebug_str', type: SHT.PROGBITS, flags: 0, data: Buffer.concat([hdr, deflateSync(payload)]) };
    const r = scanForbiddenBytes(image([rodata(CONTROL), sec]), { forbid: [NEEDLE], expect: [CONTROL] });
    assert.equal(r.verdict, VERDICT.HITS);
    assert.equal(r.hits[0].compression, 'zdebug');
  });

  test('a .zdebug_ section without the "ZLIB" header is refused, not read as plain', () => {
    const sec = { name: '.zdebug_info', type: SHT.PROGBITS, flags: 0, data: Buffer.from('not compressed at all') };
    const r = scanForbiddenBytes(image([rodata(CONTROL), sec]), { forbid: [NEEDLE], expect: [CONTROL] });
    assert.equal(r.verdict, VERDICT.INCOMPLETE);
  });

  test('a compressed section that runs past the end of the file is refused', () => {
    const p = join(TMP, `trunc-${n++}`);
    const buf = buildElf64({ type: ET.REL, sections: [rodata(CONTROL), zlibSection('.debug_str', Buffer.from('payload-bytes'))] });
    writeFileSync(p, buf);
    const elf = readElf(p);
    const sec = elf.sections.find((s) => s.name === '.debug_str');
    sec.sh_size = elf.buf.length; // the header now claims more than the file holds
    const { unread } = decompressSections(elf);
    assert.equal(unread.length, 1);
    assert.match(unread[0].reason, /past the end/);
  });
});

describe('controls scoped to debug or non-debug sections', () => {
  test('a debug-scoped control is satisfied only inside a debug section, decompressed or not', () => {
    const payload = Buffer.from('\0unit_name.c\0');
    const withDebug = image([rodata(CONTROL), zlibSection('.debug_line_str', payload)]);
    const r1 = scanForbiddenBytes(withDebug, { forbid: [NEEDLE], expect: [CONTROL, { needle: 'unit_name.c', within: 'debug' }] });
    assert.equal(r1.verdict, VERDICT.CLEAN);
    // The same string outside the debug sections does not satisfy it: a
    // reader that never opened the debug sections cannot pass.
    const noDebug = image([rodata(`${CONTROL}\0unit_name.c`)]);
    const r2 = scanForbiddenBytes(noDebug, { forbid: [NEEDLE], expect: [CONTROL, { needle: 'unit_name.c', within: 'debug' }] });
    assert.equal(r2.verdict, VERDICT.BROKEN);
  });

  test('a nondebug-scoped control is not satisfied by a debug section', () => {
    const elf = image([zlibSection('.debug_str', Buffer.from(`\0${CONTROL}\0`))]);
    const r = scanForbiddenBytes(elf, { forbid: [NEEDLE], expect: [{ needle: CONTROL, within: 'nondebug' }] });
    assert.equal(r.verdict, VERDICT.BROKEN);
  });
});

describe('encodings', () => {
  test('a UTF-32LE copy is a hit; with utf8 alone it is not', () => {
    const wide = Buffer.alloc(NEEDLE.length * 4);
    [...NEEDLE].forEach((c, i) => wide.writeUInt32LE(c.codePointAt(0), i * 4));
    const elf = image([rodata(CONTROL), { name: '.rodata.str4.4', type: SHT.PROGBITS, flags: SHF.ALLOC, data: wide }]);
    const all = scanForbiddenBytes(elf, { forbid: [NEEDLE], expect: [CONTROL] });
    assert.equal(all.verdict, VERDICT.HITS);
    assert.equal(all.hits[0].encoding, 'utf32le');
    const narrow = scanForbiddenBytes(elf, { forbid: [NEEDLE], expect: [CONTROL], encodings: ['utf8'], fragments: false });
    assert.equal(narrow.verdict, VERDICT.CLEAN);
  });

  test('a UTF-16LE copy is a hit', () => {
    const elf = image([rodata(CONTROL), { name: '.rodata.str2.2', type: SHT.PROGBITS, flags: SHF.ALLOC, data: Buffer.from(NEEDLE, 'utf16le') }]);
    const r = scanForbiddenBytes(elf, { forbid: [NEEDLE], expect: [CONTROL] });
    assert.equal(r.verdict, VERDICT.HITS);
    assert.equal(r.hits[0].encoding, 'utf16le');
  });

  test('a raw byte needle is found as raw bytes', () => {
    const elf = image([rodata(CONTROL), { name: '.rodata', type: SHT.PROGBITS, flags: SHF.ALLOC, data: Buffer.from([0x9c, 0x41, 0x07, 0xe2, 0x5b]) }]);
    const r = scanForbiddenBytes(elf, { forbid: ['hex:9c4107e25b'], expect: [CONTROL] });
    assert.equal(r.verdict, VERDICT.HITS);
    assert.equal(r.hits[0].encoding, 'raw');
  });
});

describe('pieceCover', () => {
  const bufs = (...xs) => xs.map((x) => ({ bytes: Buffer.from(x), where: (off) => ({ section: 's', sectionOffset: off }) }));

  test('overlapping pieces cover; a gap does not', () => {
    const needle = Buffer.from('ABCDEFGHIJKLMNOP');
    assert.ok(pieceCover(bufs('xxABCDEFGHxx', 'yyGHIJKLMNOPyy'), needle));
    assert.equal(pieceCover(bufs('ABCDEFGH', 'JKLMNOP'), needle), null, 'I is in no piece');
  });

  test('pieces shorter than four bytes do not count', () => {
    const needle = Buffer.from('ABCDEFGHIJKL');
    assert.equal(pieceCover(bufs('ABC', 'DEF', 'GHI', 'JKL'), needle), null);
    assert.ok(pieceCover(bufs('ABCD', 'EFGH', 'IJKL'), needle));
  });

  test('a needle shorter than two pieces is not looked for as pieces', () => {
    assert.equal(pieceCover(bufs('ABCD', 'EFG'), Buffer.from('ABCDEFG')), null);
  });
});
