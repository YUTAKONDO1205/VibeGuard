// Strings that are nowhere in one piece because instructions put them together.
//
// The machine code below is what gcc-13.3 and clang-18.1 emitted for the C line
// quoted over it, taken from objdump; lines marked "by hand" are not compiler
// output. The image around it is synthesised, so no toolchain is needed here.

import test from 'node:test';
import assert from 'node:assert/strict';

import { readElf } from '../src/elf.mjs';
import { findCodeStrings, readsInstructions, ASSEMBLED, PIECES } from '../src/code-strings.mjs';
import { verifyArtifact, exitCodeFor, EXIT_OK, EXIT_FINDINGS, EXIT_INCOMPLETE } from '../src/verify.mjs';
import { buildElf, FLAGS } from './synth-elf.mjs';

const { ALLOC, EXECINSTR } = FLAGS.SHF;
const hex = (s) => Buffer.from(s.replace(/\s+/g, ''), 'hex');
const ascii = (s) => Buffer.from(s, 'latin1').toString('hex');

/** An image whose section `.text.f` holds `code`. Machine 62 is x86-64, 183 AArch64. */
function image(code, { machine = 62, flags = ALLOC | EXECINSTR, rodata, sectionTable = true } = {}) {
  const buf = buildElf({
    form: 'exec-pie', gnuStackFlags: 6, dtFlags: 0x8, dtFlags1: 0x8000001, undefinedSymbols: ['puts'], rodata,
    extraSections: [{ name: '.text.f', flags, data: Buffer.isBuffer(code) ? code : hex(code) }],
  });
  buf.writeUInt16LE(machine, 18);
  if (!sectionTable) { buf.writeBigUInt64LE(0n, 40); buf.writeUInt16LE(0, 60); buf.writeUInt16LE(0, 62); }
  return readElf(buf, { path: 'image' });
}
const states = (elf, needles) => Object.fromEntries(needles.map((n) => [n, findCodeStrings(elf, [n])[0]?.state ?? null]));
const NEEDLE = 'hunter2-Zq81';
/** Machine code with constants behind it: <n> is the displacement from the next instruction to their byte n. */
function withPool(code, pool) {
  const parts = code.replace(/\s+/g, '').split(/<(\d+)>/);
  const end = parts.reduce((n, x, i) => n + (i % 2 ? 4 : x.length / 2), 0);
  let out = '';
  for (const [i, x] of parts.entries()) {
    const disp = Buffer.alloc(4);
    if (i % 2) disp.writeInt32LE(end + Number(x) - out.length / 2 - 4);
    out += i % 2 ? disp.toString('hex') : x;
  }
  return Buffer.concat([hex(out), Buffer.from(pool, 'latin1')]);
}
/** AArch64 instructions as code. */
const words = (...w) => { const b = Buffer.alloc(w.length * 4); w.forEach((x, i) => b.writeUInt32LE(x, i * 4)); return b; };

// char k[] = "hunter2-Zq81"; use(k);                                gcc -O2
const ARRAY = `48b8 ${ascii('hunter2-')} 488d7c240b 488944240b 48b8 ${ascii('r2-Zq81')}00 4889442410 e800000000 c3`;

// ── what is found ───────────────────────────────────────────────────────────

test('an array gcc stores as two overlapping immediates is the string: VG-ART-005, exit 2', () => {
  const elf = image(ARRAY);
  assert.equal(elf.buf.indexOf(NEEDLE), -1, 'the fixture must not hold the string in one piece');
  // The opcode of the first of the two instructions, after its prefix.
  assert.equal(findCodeStrings(elf, [NEEDLE])[0].offset, elf.sections.find((s) => s.name === '.text.f').sh_offset + 1);
  const r = verifyArtifact(elf, { forbidStrings: [NEEDLE], expectStrings: ['artefact-integrity-control-string'] });
  assert.deepEqual(r.findings.map((f) => [f.id, f.where.unit]), [['VG-ART-005', '.text.f']]);
  assert.match(r.findings[0].detail, /put together by 2 instruction constant\(s\).*nowhere in one piece/);
  assert.equal(r.observation.forbiddenHits, 1);
  assert.equal(exitCodeFor(r), EXIT_FINDINGS);
});

test('a string copied from a 16-byte constant and an immediate is found', () => {
  // strcpy(o, "hunter2-Zq81-long-one");   gcc -O2, with the constant put behind the code
  const code = `660f6f0513000000 48b8 ${ascii('ong-one')}00 0f1107 4889470e c3 90 ${ascii('hunter2-Zq81-lon')}`;
  assert.deepEqual(states(image(code), ['hunter2-Zq81-long-one']), { 'hunter2-Zq81-long-one': ASSEMBLED });
});

test('a string written one character at a time at -O0 is found', () => {
  // o[0]='h'; o[1]='u'; …                                            gcc -O0
  const store = (c, i) => `488b45f8 ${i === 0 ? '' : `4883c00${i}`} c600 ${ascii(c)}`;
  assert.deepEqual(states(image([...'hunt6'].map(store).join('')), ['hunt6', 'hunt7']), { hunt6: ASSEMBLED, hunt7: null });
});

test('a string only compared against is found: the linker drops the literal nothing refers to', () => {
  // memcmp(p, "hunt6x", 6) == 0                                      gcc -O2
  const short = `813f ${ascii('hunt')} 7414 bf02000000 e900000000 662e0f1f840000000000 66817f04 ${ascii('6x')} 75e4 c3`;
  assert.deepEqual(states(image(short), ['hunt6x']), { hunt6x: ASSEMBLED });
  // memcmp(p, "hunter2-Zq81", 12) == 0                               gcc -O2
  const long = `48b8 ${ascii('hunter2-')} 483907 740d bf02000000 e900000000 0f1f00 817f08 ${ascii('Zq81')} 75ea c3`;
  assert.deepEqual(states(image(long), [NEEDLE]), { [NEEDLE]: ASSEMBLED });
  // The same: clang loads the last four bytes first and then compares them.   clang -O2
  const loadedFirst = `48b9 ${ascii('hunter2-')} 48330f 8b5708 4881f2 ${ascii('Zq81')} 31c0 4809ca 0f94c0 c3`;
  assert.deepEqual(states(image(loadedFirst), [NEEDLE]), { [NEEDLE]: ASSEMBLED });
  // memcmp(p, "hunter2-Zq81-long-on", 20) == 0, the constants put behind the code. clang -O2
  const vectors = `f30f6f07 660f6e4f10 660f740d0f000000 660f740517000000 c3 000000000000
    ${ascii('g-on')}${'00'.repeat(12)} ${ascii('hunter2-Zq81-lon')}`;
  assert.deepEqual(states(image(vectors), [`${NEEDLE}-long-on`]), { [`${NEEDLE}-long-on`]: ASSEMBLED });
});

test('every way an instruction names a place is read', () => {
  const [a, b] = [`48b8 ${ascii('hunter2-')}`, `48b8 ${ascii('r2-Zq81')}00`];
  const pool = 'hunter2-Zq81-long-one-thirty-five-c';
  for (const [what, needle, code] of [
    // char g[64]; strcpy(g + 8, "hunter2-Zq81");                      gcc -O2
    ['from the next instruction', NEEDLE, `${a} 48890508010000 ${b} 488905fc000000 c3`],
    // The array lies 0x1ad below the frame pointer.                   gcc -O0
    ['far below a register', NEEDLE, `${a} 48898553feffff ${b} 48898558feffff c3`],
    // strcpy(t[i], "hunt6x") for char t[16][8]; by hand after gcc -O2 -fno-pie
    ['an index and no base', 'hunt6x', `c704fd00404000 ${ascii('hunt')} 66c704fd04404000 ${ascii('6x')} c604fd0640400000 c3`],
    // strcpy(p, "hunter2-Z"), the last letter and the NUL through %ax  gcc -O2
    ['two bytes of a register', 'hunter2-Z', `${a} 488907 b8${ascii('Z')}000000 66894708 c3`],
    // char k[] = "hunter2-Zq81-long-one-thirty-five-c";   gcc -O2 -march=x86-64-v3
    ['32 bytes of a vector register', pool, withPool(`c5fd6f05<0> 64488b042528000000 4889442428 31c0 c7442420${ascii('e-c')}00
      4889e7 c5fe7f0424 c5f877 c3`, pool.slice(0, 32))],
    // memcmp(p, "hunter2-Zq81-long-one-thirty-five", 33) == 0   gcc -O2 -march=x86-64-v3
    ['a vector compared with memory', pool.slice(0, 33), withPool(`c5fd6f0d<0> c5f5ef07 c4e27d17c0 7508 31c0 807f20${ascii('e')} 7405 c3`, pool.slice(0, 32))],
    // memcmp(p, "hunter2-Zq81-longe", 18) == 0: two bytes go to a vector through %eax   clang -O2
    ['loaded into one register and moved to another', 'hunter2-Zq81-longe', withPool(`f30f6f07 0fb74710 660f6ec8 660f7405<0> 660f740d<16>
      660fdbc8 660fd7c9 31c0 c3`, `hunter2-Zq81-longe${'\0'.repeat(14)}`)],
    // The same in the middle of a string, and beside a constant whose letters "f1Kx" read as an xor of %cx; by hand
    ['two bytes of a register, then more', 'abcf1Kxy81Z', `b9${ascii('81')}0000 48b8${ascii('abcf1Kxy')} 488907 66894f08 c6470a${ascii('Z')} c3`],
    // -0x88(%rbp) takes four bytes to say and -0x80(%rbp) one; by hand
    ['two widths of displacement', NEEDLE, `${a} 48898578ffffff c74580${ascii('Zq81')} c3`],
    // "<y" in an operand reads as a compare of %al with y, and %al was loaded from 4(%rdi); by hand
    ['letters that read as an instruction', 'hunt6<y', `813f${ascii('hunt')} 7512 8a4704 3c${ascii('6')} 7508 66817f05${ascii('<y')} c3`],
    // Loaded into %eax and compared there; by hand after gcc -O0
    ['%eax, then %ax and %al', 'hunt6xy', `8b07 3d${ascii('hunt')} 7512 0fb74704 663d${ascii('6x')} 7508 8a4706 3c${ascii('y')} 0f94c0 c3`],
  ]) {
    const other = `${needle.slice(0, -1)}#`;
    assert.deepEqual(states(image(code), [needle, other]), { [needle]: ASSEMBLED, [other]: null }, what);
  }
});

test('a string of an object, written through a pointer to the object and one to the string, is found', () => {
  // make_unique<Cfg>(), whose constructor sets a std::string to "hunt6x". The start goes to
  // 0x10(%rax), the end to 4(%rbp), and %rbp is lea 0x10(%rax).      g++ -O3
  const unique = (d) => `488d68${d} c74010${ascii('hunt')} 4889c3 488928 b8${ascii('6x')}0000 66894504 48c7430806000000 c6431600 c3`;
  assert.deepEqual(states(image(unique('10')), ['hunt6x', 'hunt6y']), { hunt6x: ASSEMBLED, hunt6y: null });
  assert.deepEqual(states(image(unique('18')), ['hunt6x']), { hunt6x: null }, 'CONTROL: the two pointers leave a hole');
  // The same for an object on the stack: %r15 is lea 0x18(%rsp), or %rbp is %rsp. By hand.
  for (const [pointer, end] of [['4c8d7c2418', '6641894704'], ['4889e5', '6689451c']]) {
    assert.deepEqual(states(image(`${pointer} c7442418${ascii('hunt')} b8${ascii('6x')}0000 ${end} c3`), ['hunt6x']), { hunt6x: ASSEMBLED });
  }
  // make_shared<Cfg>(): the end is loaded 94 bytes before it is stored, and %rax is lea 0x48(%rbx).   g++ -O3
  const shared = `ba${ascii('6x')}0000 4889c3 488b05e9300000 488d7b20 0f114330 488d7330 48894308 488d05ea690000 488903
    488d4348 0f114340 0f114320 0f114350 48897b10 c74320${ascii('db01')} 48c7431804000000 c7433038150000 48894338
    c74348${ascii('hunt')} 66895004 c3`;
  assert.deepEqual(states(image(shared), ['hunt6x', 'db01']), { hunt6x: ASSEMBLED, db01: ASSEMBLED });
});

test('a constant is followed for 256 bytes of code, and a short string is given 64 and 16 for each byte', () => {
  // Both constants first, both stores after the gap.
  const loaded = (gap) => states(image(`48b8${ascii('hunter2-')} ba${ascii('Zq81')} ${'90'.repeat(gap)} 488907 895708 c3`), [NEEDLE])[NEEDLE];
  assert.deepEqual([230, 270].map(loaded), [ASSEMBLED, PIECES]);
  const second = (gap) => states(image(`ba${ascii('6x')}0000 ${'90'.repeat(gap)} c707${ascii('hunt')} 66895704 c3`), ['hunt6x']).hunt6x;
  assert.deepEqual([150, 160].map(second), [ASSEMBLED, null], '64 + 6 * 16 = 160, with the first instruction');
  // 40 letters stored one at a time take 11 bytes each at -O0.       gcc -O0
  const letters = 'abcdefghij-klmnopqrst-uvwxyz-0123456789Z';
  const each = [...letters].map((c, i) => `488b45f8 4883c0${(i + 256).toString(16).slice(1)} c600${ascii(c)}`).join('');
  assert.deepEqual(states(image(each), [letters]), { [letters]: ASSEMBLED });
});

test('AArch64 builds a constant 16 bits at a time, and it is found', () => {
  // memcmp(p, "hunter2-Zq81", 12) == 0                               clang -O2
  const compared = words(0xd28ead0a, 0xf9400008, 0xb9400809, 0xf2ae8dca, 0x528e2b4b, 0xf2ce4caa, 0x72a6270b, 0xf2e5a64a,
    0xca0b0129, 0xca0a0108, 0xaa090108, 0xf100011f, 0xd65f03c0);
  assert.deepEqual(states(image(compared, { machine: 183 }), [NEEDLE, 'hunter2-', 'hunter3-']),
    { [NEEDLE]: ASSEMBLED, 'hunter2-': ASSEMBLED, 'hunter3-': null });
  // o[0]='h'; o[1]='u'; …, the pointer loaded again for each            clang -O0
  const store = (c, i) => [0xf94007e0 | (9 + (i & 1)), 0x52800008 | (c.charCodeAt(0) << 5), 0x39000008 | (i << 10) | ((9 + (i & 1)) << 5)];
  assert.deepEqual(states(image(words(...[...'hunt6'].flatMap(store).map((w) => w >>> 0)), { machine: 183 }), ['hunt6']), { hunt6: ASSEMBLED });
  // struct { char k[13]; } returned in x0 and x1                     clang -O2
  const returned = words(0xd28ead00, 0x528e2b41, 0xf2ae8dc0, 0x72a62701, 0xf2ce4ca0, 0xf2e5a640, 0xd65f03c0);
  assert.deepEqual(states(image(returned, { machine: 183 }), [NEEDLE, 'hunter2-']), { [NEEDLE]: PIECES, 'hunter2-': ASSEMBLED });
  // memcmp(p, "hunter2-Zq81-long-on", 20) == 0: ldp fills x9 and x10, and ccmp compares the second.   clang -O2
  const twenty = words(0xd28ead08, 0xa9402809, 0xf2ae8dc8, 0xb940100b, 0xf2ce4ca8, 0xf2e5a648, 0xeb08013f, 0xd28e2b48, 0xf2a62708,
    0xf2cd85a8, 0xf2edcde8, 0xfa480140, 0x5285ace8, 0x72adcde8, 0x7a480160, 0x1a9f17e0, 0xd65f03c0);
  assert.deepEqual(states(image(twenty, { machine: 183 }), [`${NEEDLE}-long-on`]), { [`${NEEDLE}-long-on`]: ASSEMBLED });
});

test('AArch64 loads constants from a page before the code, and they are found', () => {
  const text = 'hunter2-Zq81-long-one-thirty-five-c-forty-eight';
  // The section starts with the constants and its code is one page further: adrp x8 goes a page back,
  // and the add gives their place in it.
  const linked = (code) => {
    const at = (place) => image(Buffer.concat([Buffer.from(text.padEnd(4096, '\0'), 'latin1'),
      words(0xf0ffffe8, (0x91000108 | (place << 10)) >>> 0, ...code)]), { machine: 183 });
    return at(at(0).sections.find((s) => s.name === '.text.f').sh_addr & 0xfff);
  };
  for (const [what, needle, code] of [
    // strcpy(p, …): 48 bytes by ldp and ldr, stored by stp and str     clang -O2
    ['pairs', text, [0xad400500, 0x3dc00902, 0x3d800802, 0xad000400, 0xd65f03c0]],
    // 22 bytes: 16 and, over their end, 8 at a displacement of 14      clang -O2
    ['stur', text.slice(0, 22), [0x3dc00100, 0xf840e108, 0x3d800000, 0xf800e008, 0xd65f03c0]],
    // Loaded and passed on in a register: eight letters in one place are the string
    ['one register', text.slice(0, 8), [0xf9400109, 0xd65f03c0]],
    // 32 bytes compared with memory in vector registers, by hand
    ['cmeq', text.slice(0, 32), [0xad400500, 0xad400c02, 0x6e228c00, 0x6e238c21, 0xd65f03c0]],
  ]) {
    const other = `${needle.slice(0, -1)}#`;
    assert.deepEqual(states(linked(code), [needle, other]), { [needle]: ASSEMBLED, [other]: null }, what);
  }
});

test('an image without a section table is read through its executable segments', () => {
  assert.deepEqual(states(image(ARRAY, { sectionTable: false }), [NEEDLE]), { [NEEDLE]: ASSEMBLED });
});

// ── what is left open: exit 3, never 0 ──────────────────────────────────────

test('constants that cover the string with places that were not read are exit 3, with the place to look at', () => {
  // struct { char k[13]; } returned in rax and rdx                   clang -O2
  const elf = image(`48b8 ${ascii('hunter2-')} ba ${ascii('Zq81')} c3`);
  const r = verifyArtifact(elf, { forbidStrings: [NEEDLE], expectStrings: ['artefact-integrity-control-string'] });
  assert.deepEqual(r.findings, []);
  assert.equal(r.incomplete.length, 1);
  assert.match(r.incomplete[0], /hunter2-Zq81.*0x[0-9a-f]+ in \.text\.f.*was not read/);
  assert.equal(exitCodeFor(r), EXIT_INCOMPLETE);
});

test('a constant that goes to two buffers is part of the string in one of them', () => {
  // The start goes to (%rdi) and to 4(%rsi); the end to 8(%rbx), and that %rbx is %rdi was not read. By hand.
  const code = `48b8${ascii('hunter2-')} 488907 48894604 66c74308${ascii('6x')} c3`;
  assert.deepEqual(states(image(code), ['hunter2-6x', 'hunter2-6y']), { 'hunter2-6x': PIECES, 'hunter2-6y': null });
});

test('the end of a structure in a second register counts beside the start, when the string ends there', () => {
  // struct { char k[12]; } returned in rax and rdx                   gcc and clang -O2
  const returned = (tail) => states(image(`48b8${ascii('hunter2-')} ba${tail} c3`), ['hunter2-Zq8']);
  assert.deepEqual(returned(`${ascii('Zq8')}00`), { 'hunter2-Zq8': PIECES });
  assert.deepEqual(returned(`${ascii('Zq8x')}`), { 'hunter2-Zq8': null }, 'CONTROL: another letter there is another string');
  assert.deepEqual(states(image(`48b8${ascii('hunter2-')} ${'90'.repeat(60)} ba${ascii('Zq8')}00 c3`), ['hunter2-Zq8']), { 'hunter2-Zq8': null }, 'CONTROL: not beside it');
  // Without eight bytes beside them three letters and a NUL prove nothing.
  assert.deepEqual(states(image(`b8${ascii('hunt')} ba${ascii('er2')}00 c3`), ['hunter2']), { hunter2: null });
});

test('a memcmp whose result is used as a number compares both sides turned round, and is found', () => {
  // memcmp(p, "hunter2-", 8)                                          clang -O2
  const eight = (swap) => `488b0f ${swap} 48ba${ascii('-2retnuh')} 31c0 4839d1 0f97c0 83d800 c3`;
  assert.deepEqual(states(image(eight('480fc9')), ['hunter2-']), { 'hunter2-': ASSEMBLED });
  // movbe loads and turns                                            clang -O2 -march=x86-64-v3
  assert.deepEqual(states(image(eight('480fc9').replace('488b0f 480fc9', '480f38f00f')), ['hunter2-']), { 'hunter2-': ASSEMBLED });
  assert.deepEqual(states(image(eight('0f1f00')), ['hunter2-', '-2retnuh']), { 'hunter2-': null, '-2retnuh': ASSEMBLED }, 'CONTROL: nothing turns it');
  // memcmp(p, "hunter2-Zq81", 12), two constants whose places are not read   clang -O2
  const twelve = `48ba${ascii('-2retnuh')} 488b0f 480fc9 4839d1 7514 8b4f08 0fc9 31c0 81f9${ascii('18qZ')} 740f ba${ascii('18qZ')} 31c0 4839d1 19c0 83c801 c3`;
  assert.deepEqual(states(image(twelve), [NEEDLE, 'hunter2-Zq18']), { [NEEDLE]: PIECES, 'hunter2-Zq18': null });
  // memcmp(p, "hunter2-", 8) for AArch64                              clang -O2
  const arm = (rev) => words(0xd28645a8, 0xf9400009, 0xf2acae48, 0xf2cdce88, rev, 0xf2ed0ea8, 0xeb08013f, 0x1a9f97e8, 0xd65f03c0);
  assert.deepEqual(states(image(arm(0xdac00d29), { machine: 183 }), ['hunter2-']), { 'hunter2-': ASSEMBLED });
  assert.deepEqual(states(image(arm(0xd503201f), { machine: 183 }), ['hunter2-']), { 'hunter2-': null });
});

test('a loop over the string that was unrolled hands out its letters at equal distances: exit 3', () => {
  // const char *s = "hunt6"; while (*s) putchar(*s++);                clang -O2, x86-64 and AArch64
  const put = (text) => [...text].map((c) => `488b33 bf${ascii(c)}000000 e800000000`).join('');
  const putArm = (text) => image(words(...[...text].flatMap((c) => [(0x52800000 | (c.charCodeAt(0) << 5)) >>> 0, 0x94000000])), { machine: 183 });
  assert.deepEqual(states(image(put('hunt6')), ['hunt6', 'hunt7', '6tnuh']), { hunt6: PIECES, hunt7: null, '6tnuh': null });
  assert.deepEqual(states(putArm('hunt6'), ['hunt6', 'hunt7']), { hunt6: PIECES, hunt7: null });
  // for (…) *device = k[i];  three bytes each                         clang -O2
  assert.deepEqual(states(image(`488b0500000000 ${[...'hunt6'].map((c) => `c600${ascii(c)}`).join('')} c3`), ['hunt6']), { hunt6: PIECES });
  // *p++ = 'h'; *p++ = 'u'; …                                         gcc -O0
  const next = [...'hunt6'].map((c) => `488b45f8 488d5001 488955f8 c600${ascii(c)}`).join('');
  assert.deepEqual(states(image(next), ['hunt6']), { hunt6: PIECES });
});

test('CONTROL: numbers that count up, repeat, or stand at unequal distances are not a word', () => {
  // gdisk and libasan load "1", "2", "3", "4" and "UUUU" like this: a table of codes.
  const each = (text, gap = () => 0) => image([...text].map((c, i) => `bf${ascii(c)}000000 e800000000 ${'90'.repeat(gap(i))}`).join(''));
  assert.deepEqual(states(each('1234'), ['1234']), { 1234: null });
  assert.deepEqual(states(each('UUUU'), ['UUUU']), { UUUU: null });
  assert.deepEqual(states(each('hunt6', (i) => i % 2), ['hunt6']), { hunt6: null });
  assert.deepEqual(states(each('sum'), ['sum']), { sum: null }, 'three letters are too few');
});

test('a string made of the parts of two others is not reported as if it were there', () => {
  // switch (n) { case 0: strcpy(b, "admin-api-staging"); break; case 1: strcpy(b, "guest-api-prod"); … }
  // gcc -O2, the constant put behind the code: "guest-ap" and "i-staging" go to one buffer.
  const gcc = withPool(`85ff 7454 83ff01 741f c3 48b8${ascii('guest-ap')} 48890424 48b8${ascii('pi-prod')}00 4889442407
    4889e7 e800000000 ebba 660f1f840000000000 660f6f05<0> b8${ascii('g')}000000 6689442410 0f290424 ebd5`, 'admin-api-stagin');
  // Two strings of two equal parts each, by hand.
  const put = (...x) => x.map(([at, s]) => `48b8${ascii(s)} 48894424${at}`).join('');
  const [one, two] = [put(['00', 'admin-ap'], ['08', 'i-stage1']), put(['00', 'guest-ap'], ['08', 'i-prod99'])];
  for (const [code, there, not] of [
    [gcc, ['guest-api-prod', 'admin-api-staging'], ['guest-api-staging', 'admin-api-prod']],
    [`${one} eb1e ${two} c3`, ['guest-api-prod99', 'admin-api-stage1'], ['guest-api-stage1', 'admin-api-prod99']],
  ]) {
    const got = states(image(code), [...there, ...not]);
    for (const s of not) assert.notEqual(got[s], ASSEMBLED, `${s} is not in the program`);
    for (const s of there) assert.notEqual(got[s], null, `${s} is in the program`);
  }
  // One after the other in one buffer, further apart than the parts of each: both are certain.
  assert.deepEqual(states(image(`${one} ${'90'.repeat(24)} ${two} c3`), ['guest-api-prod99', 'admin-api-stage1', 'guest-api-stage1']),
    { 'guest-api-prod99': ASSEMBLED, 'admin-api-stage1': ASSEMBLED, 'guest-api-stage1': PIECES });
  // Without its REX prefix the first constant reads as "-api", which fits; it is "-api456".
  // By hand after clang -O2, for strcpy(b, "guest-api456"); show(b); strcpy(b, "admin-api-live");
  const live = `${put(['05', '-api456\0'], ['00', 'guest-ap'], ['07', 'pi-live\0'])} ${'90'.repeat(40)} ${put(['00', 'admin-ap'])} c3`;
  assert.deepEqual(states(image(live), ['guest-api-live', 'guest-api456']), { 'guest-api-live': PIECES, 'guest-api456': PIECES });
});

test('CONTROL: two strings close together in two buffers are both certain, and so is a later copy', () => {
  // strcpy(p, "hunter2-Zq81"); strcpy(q, "password-Zq9"), p in %rdi and q in %rsi; by hand after gcc -O2
  const toP = `48b8${ascii('hunter2-')} 488907 c74708${ascii('Zq81')}`;
  const toQ = `48b8${ascii('password')} 488906 c74608${ascii('-Zq9')}`;
  assert.deepEqual(states(image(`${toP} ${toQ} c3`), [NEEDLE, 'password-Zq9']), { [NEEDLE]: ASSEMBLED, 'password-Zq9': ASSEMBLED });
  // In one buffer they are left open, until the first is copied again with nothing beside it.
  const over = `48b8${ascii('password')} 488907 c74708${ascii('-Zq9')}`;
  assert.deepEqual(states(image(`${toP} ${over} c3`), [NEEDLE]), { [NEEDLE]: PIECES });
  assert.deepEqual(states(image(`${toP} ${over} ${'90'.repeat(60)} ${toP} c3`), [NEEDLE]), { [NEEDLE]: ASSEMBLED });
});

test('CONTROL: what another register stores is not the constant', () => {
  // "abcdefgh" goes to 0x18(%rsp), %ymm0 to 0x40 and %ymm1 to 0x20. By hand.
  const block = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ-*+_#!';
  const code = withPool(`48b8${ascii('abcdefgh')} 4889442418 c5fd6f05<0> c5fe7f442440 c5fe7f4c2420 c3`, block);
  assert.deepEqual(states(image(code), [`abcdefgh${block}`, block]), { [`abcdefgh${block}`]: PIECES, [block]: ASSEMBLED });
});

test('strings compared with one buffer, close to each other, are left open', () => {
  // Go, and the shape of a parser: "trace" and "warning" hold "trac" and "ing" of "tracing". By hand.
  const chain = (gap) => `8138${ascii('trac')} 7506 807804${ascii('e')} 740d ${'90'.repeat(gap)}
    8138${ascii('warn')} 750a 66817804${ascii('in')} 807806${ascii('g')} c3`;
  assert.deepEqual(states(image(chain(0)), ['trace', 'warning', 'tracing', 'track']), { trace: PIECES, warning: PIECES, tracing: PIECES, track: null });
  assert.deepEqual(states(image(chain(16)), ['trace', 'warning', 'tracing']), { trace: ASSEMBLED, warning: ASSEMBLED, tracing: PIECES });
});

test('CONTROL: letters a lexer reads through a pointer it moves on are not put together', () => {
  // "cat" and "cow", with %rax one letter after %rdi. By hand after re2c.
  const code = `803f${ascii('c')} 7519 488d4701 8038${ascii('a')} 7506 807801${ascii('t')} 740b 8038${ascii('o')} 7506 807801${ascii('w')} c3`;
  assert.deepEqual(states(image(code), ['caw', 'cot']), { caw: null, cot: null });
});

// ── what must stay clean ────────────────────────────────────────────────────

test('CONTROL: a string that is nowhere stays exit 0', () => {
  const r = verifyArtifact(image(ARRAY), { forbidStrings: ['correct-horse', 'hunter3-Zq81'], expectStrings: ['artefact-integrity-control-string'] });
  assert.deepEqual([r.findings, r.incomplete], [[], []]);
  assert.equal(exitCodeFor(r), EXIT_OK);
  assert.equal('codeStrings' in r.observation, false, 'the record of an image it is not about does not change');
});

test('CONTROL: a string in one piece is reported once, exactly as before', () => {
  const r = verifyArtifact(image(ARRAY, { rodata: NEEDLE }), { forbidStrings: [NEEDLE] });
  assert.deepEqual(r.findings.map((f) => f.where.unit), ['.rodata']);
  assert.match(r.findings[0].detail, /^"hunter2-Zq81" at file offset 0x[0-9a-f]+ in \.rodata\.$/);
});

test('CONTROL: part of a string is not the string', () => {
  const first = `48b8 ${ascii('hunter2-')} 488944240b`;
  assert.deepEqual(states(image(`${first} c3`), [NEEDLE]), { [NEEDLE]: null });
  // The rest is there, too far away to belong to it.
  assert.deepEqual(states(image(`${first} ${'90'.repeat(400)} c7442413 ${ascii('Zq81')} c3`), [NEEDLE]), { [NEEDLE]: null });
  // The rest is at a place that leaves a hole of one byte; the byte for it is stored elsewhere.
  assert.deepEqual(states(image(`${first} c644243c ${ascii('Z')} c7442414 ${ascii('q81')}00 c3`), [NEEDLE]), { [NEEDLE]: null });
  // One constant agrees with both halves of the string, and is there once.
  assert.deepEqual(states(image(`b8 ${ascii('ffff')} c3`), ['ffff', 'ffffffff']), { ffff: ASSEMBLED, ffffffff: null });
});

test('CONTROL: letters a lexer compares one at a time are not a word', () => {
  // The next byte is loaded, then compared with one character after another. By hand after re2c.
  const code = [...'secret'].map((c) => `8a07 3c ${ascii(c)} 7402 48ffc7`).join('');
  assert.deepEqual(states(image(code), ['secret', 'reset']), { secret: null, reset: null });
});

test('CONTROL: what a register held before it was loaded again is not stored', () => {
  // mov $0x64,%ecx; mov %cl,4(%rax) after the register was given '='. By hand after libdb, which holds "database=".
  const code = `c700 ${ascii('base')} b9 ${ascii('d')}000000 884808 b9 ${ascii('=')}000000 884804 c3`;
  assert.deepEqual(states(image(code), ['based', 'base=']), { based: null, 'base=': ASSEMBLED });
  // "xyof" goes to 0x20(%rdi). Then the register is given 1, or a value from
  // memory, and that goes to (%rdi), before "fer" at 4(%rdi).
  for (const again of ['b801000000', '8b06']) {
    const general = `b8 ${ascii('xyof')} 894720 ${again} 8907 c74704 ${ascii('fer')}00 c3`;
    assert.deepEqual(states(image(general), ['offer', 'xyof']), { offer: null, xyof: ASSEMBLED }, again);
  }
  // xor %eax,%eax and mov %ebp,%eax give it another value, too.
  for (const again of ['31c0', '89e8']) {
    const cleared = `b8 ${ascii('xyof')} 894720 ${again} 8907 c74704 ${ascii('fer')}00 c3`;
    assert.deepEqual(states(image(cleared), ['offer']), { offer: null }, again);
  }
  // The same in a vector register, as in clang-change-namespace of LLVM 18.
  const block = 'abcdefghijklmnof';
  const vector = `0f280514000000 0f114020 0f1006 0f1100 c74010 ${ascii('fer')}00 c3 9090 ${ascii(block)}`;
  assert.deepEqual(states(image(vector), ['offer', block]), { offer: null, [block]: ASSEMBLED });
});

test('CONTROL: the same bytes in a section that is not code say nothing', () => {
  assert.deepEqual(states(image(ARRAY, { flags: ALLOC }), [NEEDLE]), { [NEEDLE]: null });
  // Nor does a load from an address the file does not hold: "ELF" is in the first bytes of any image.
  assert.deepEqual(states(image('8b05 ffffff7f 8900 c3'), ['ELF']), { ELF: null });
  // Nor one from .bss, whose place in the file belongs to something else.
  const load = (type) => {
    const at = (disp) => {
      const code = hex('8b0500000000 8907 c3');
      code.writeInt32LE(disp, 2);
      return readElf(buildElf({ extraSections: [
        { name: '.text.f', flags: ALLOC | EXECINSTR, data: code }, { name: '.bss', type, flags: ALLOC, data: Buffer.from('hunt') }] }), { path: 'image' });
    };
    const [f, b] = ['.text.f', '.bss'].map((n) => at(0).sections.find((s) => s.name === n).sh_addr);
    return states(at(b - f - 6), ['hunt']).hunt;
  };
  assert.deepEqual([load(1), load(8)], [ASSEMBLED, null], 'PROGBITS and NOBITS');
});

test('CONTROL: the end of one code section and the start of the next are not one string', () => {
  const sections = [`48b8${ascii('hunter2-')} 488907`, `c74708${ascii('Zq81')} c3`];
  const elf = readElf(buildElf({ extraSections: sections.map((c, i) => ({ name: `.text.${i}`, flags: ALLOC | EXECINSTR, data: hex(c) })) }), { path: 'image' });
  assert.deepEqual(states(elf, [NEEDLE]), { [NEEDLE]: null });
  assert.deepEqual(states(image(sections.join('')), [NEEDLE]), { [NEEDLE]: ASSEMBLED });
});

test('a machine whose instructions are not read says so in the record, and only then', () => {
  const riscv = image(ARRAY, { machine: 243 });
  assert.equal(readsInstructions(riscv), false);
  assert.equal(verifyArtifact(riscv, { forbidStrings: [NEEDLE] }).observation.instructionsNotRead, 'machine 243');
  assert.equal('instructionsNotRead' in verifyArtifact(riscv, {}).observation, false);
  assert.equal('instructionsNotRead' in verifyArtifact(image(ARRAY), { forbidStrings: [NEEDLE] }).observation, false);
});

test('arbitrary bytes as code are read without an error', () => {
  let seed = 7;
  const byte = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed >>> 24; };
  for (const machine of [62, 183]) {
    for (let i = 0; i < 40; i++) {
      const elf = image(Buffer.from(Array.from({ length: 600 }, byte)), { machine });
      assert.doesNotThrow(() => findCodeStrings(elf, [NEEDLE, 'ab', 'x', '\u0000\u0001']));
    }
    // The last instruction is cut off by the end of the file.
    for (let i = 0; i < 4000; i++) {
      const buf = Buffer.from(Array.from({ length: 1 + (i % 12) }, byte));
      const section = { name: '.text', sh_type: 1, sh_flags: 6, sh_offset: 0, sh_size: buf.length, sh_addr: 0 };
      const elf = { buf, ehdr: { e_machine: machine }, sections: [section], phdrs: [] };
      assert.doesNotThrow(() => findCodeStrings(elf, [String.fromCharCode(buf[buf.length - 1] & 127) || 'x', 'ab']), buf.toString('hex'));
    }
  }
});

test('a long needle with every letter in it does not make the search slow', () => {
  // A PEM body agrees with nearly every short constant. Measured on this code: 0.1 s, and
  // 24 s when a constant of one byte counts anywhere in a needle of any length.
  let seed = 11;
  const byte = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed >>> 24; };
  const store = () => [0xc6, 0x40, byte() & 63, 0x2b + (byte() % 80)]; // movb $c,disp(%rax)
  const code = Buffer.from(Array.from({ length: 2000 }, store).flat());
  const body = Array.from({ length: 1600 }, () => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'[byte() % 64]).join('');
  const t = process.cpuUsage().user;
  assert.deepEqual(findCodeStrings(image(code), [body]), []);
  assert.ok((process.cpuUsage().user - t) / 1e6 < 5, 'more than 5 s of processor time');
});
