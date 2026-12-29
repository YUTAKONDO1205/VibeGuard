// Strings a program carries inside its instructions.
//
// `char k[] = "hunter2-Zq81"` need not leave the string anywhere in one piece:
// gcc-13.3 at -O2 stores it as two 8-byte immediates that overlap by three bytes.
// A search of the file for the whole string finds nothing.
//
// Measured on 83 ways to use a literal in C, C++ and Rust, 4 to 324 characters,
// with gcc 13.3 and clang 18.1 at -O0 to -O3 and -Os, with gcc 10, 12 and 14,
// clang 15 and 20 and rustc 1.75 at -O2, and with clang 18.1 for AArch64. Of a
// local array of 5 to 254 bytes (-Os: to 32) gcc keeps immediates of 8, 4, 2 and
// 1 bytes and, from 16 bytes up, constants of 16 in .rodata. clang does the same
// up to 14 bytes, and both do it for memcmp; there the unused literal is still in
// the object, and `ld.lld --gc-sections` drops it.
//
// Two answers, and they are kept apart:
//
//   ASSEMBLED  every byte of the string is a constant that an instruction
//              stores to, or compares with, memory, and the displacements put
//              the bytes next to each other in order. That is the string.
//   PIECES     constants that stand close together in the code cover the
//              string, but where some of them go was not read, or as close to
//              them another string is put at the same place; or one instruction
//              hands out its letters at equal distances, as an unrolled
//              putchar loop does. Not told apart from a coincidence.
//
// NOT SEEN, measured. On x86-64:
//   - a loop over the string that became vector code (gcc -O3 from 5 characters,
//     clang -O2 from 5 for an xor, rustc from 6);
//   - memcmp whose result is used as a number, 5, 6, 9 and 10 characters (clang);
//   - the AVX-512 compares of clang -march=x86-64-v4 for 41 to 63 characters;
//   - a structure of 5 characters passed in a register (gcc; -Oz also 9);
//   - a print loop of 4 to 6 characters unrolled at unequal distances (gcc -Oz);
//   - a string of more than 64 characters stored one at a time;
//   - letters compared one at a time at -O0 (gcc; clang from 15 characters);
//   - constants further apart than NEAR and PER_BYTE allow: 6 characters of a
//     std::map's initialiser list, 219 bytes apart (gcc 13.3 -O3);
//   - most strings of 16 or more characters under -mcmodel=large, where a
//     constant's address is itself in a register;
//   - under gcc's AddressSanitizer std::string objects, and letters stored one
//     at a time.
// On AArch64: a byte that eor takes as an immediate, as in a memcmp of 5
// characters; letters compared one at a time; and `*p++ = 'c'` at -O0. In a
// relocatable object only the immediates are read. A string that is computed,
// encoded or encrypted is not there to be seen, and no other machine's
// instructions are read at all.
//
// The x86-64 reader looks at each byte position as a possible opcode instead of
// walking the instructions, so it needs no length table; a wrong start is
// harmless because its displacement does not fit. AArch64 instructions are four
// aligned bytes and are read in order.
//
// This file exists twice, byte for byte: in the shipped package and beside the
// artefact reader on the toolchain side, which may not import each other.
// compiler/driver/test/policy-artifact-keys.test.mjs compares the two.

const EM_X86_64 = 62;
const EM_AARCH64 = 183;
const SHF_ALLOC = 2;
const SHF_EXECINSTR = 4;
const SHT_NOBITS = 8;
const PT_LOAD = 1;
const PF_X = 1;

/**
 * Bytes of code between a constant or an address put in a register and the
 * instruction that uses it. gcc 13.3 loads a constant 65 and 75 bytes before it
 * stores it in a std::string of an object; with -Os it lifts one out of a loop.
 */
const REACH = 256;
/**
 * Bytes of code a short string may take. With 256 here, 473,000 questions for
 * strings that are not in ordinary binaries gave four more PIECES by chance.
 */
const NEAR = 64;
/** Bytes of code a string may take for each of its own, besides NEAR: gcc -O0 spends 11 on o[i] = 'c'. */
const PER_BYTE = 16;
/** Bytes of the string a constant must hold to count without a displacement. */
const MIN_PIECE = 4;
/** Bytes of code between two instructions that work on one value. */
const BESIDE = 32;

/**
 * In a longer string only its ends may be shorter than that: a private key in
 * PEM form agrees with every one- and two-byte constant of an image somewhere.
 */
const LONG = 64;

export const ASSEMBLED = 'ASSEMBLED';
export const PIECES = 'PIECES';

// ── x86-64 ──────────────────────────────────────────────────────────────────

/** A ModRM byte at `m`: its register field, and the register or memory it names. */
function modrm(buf, m, rex) {
  const mod = buf[m] >> 6;
  const low = buf[m] & 7;
  const reg = ((buf[m] >> 3) & 7) | ((rex & 4) << 1);
  if (mod === 3) return { reg, rm: low | ((rex & 1) << 3), next: m + 1 };
  let next = m + 1;
  let base = `r${low | ((rex & 1) << 3)}`;
  let wide = mod === 2;
  if (low === 4) {
    // No index: rsp or r12 as any other base.
    base = (buf[next] & 0x38) === 0x20 && !(rex & 2) ? `r${(buf[next] & 7) | ((rex & 1) << 3)}` : `s${buf[next]}/${rex & 3}`;
    if (mod === 0 && (buf[next] & 7) === 5) wide = true;
    next += 1;
  } else if (low === 5 && mod === 0) {
    base = 'rip';
    wide = true;
  }
  if (next + 4 > buf.length) return null;
  const disp = wide ? buf.readInt32LE(next) : mod === 1 ? buf.readInt8(next) : 0;
  return { reg, base, disp, next: next + (wide ? 4 : mod) };
}

/** The REX readings of the byte before `p`; that byte may also end the instruction before. */
const rexes = (buf, p) => ((buf[p - 1] & 0xf0) === 0x40 ? [buf[p - 1] & 15, 0] : [0]);

const IMM_TO_MODRM = new Set([0xc6, 0xc7, 0x80, 0x81, 0x83]);
const IMM_TO_REG = new Set([0x34, 0x35, 0x3c, 0x3d, 0xb8, 0xb9, 0xba, 0xbb, 0xbc, 0xbd, 0xbe, 0xbf]);
/** Loads from an address: opcode -> bytes; null where the operand size says. */
const LOAD = new Map([[0x8b, null], [0xb7, 2]]);
/** Vector operands: moved into the register, or (true) compared or xored with it. */
const VECTOR_LOAD = new Map([[0x10, false], [0x28, false], [0x6f, false], [0x7e, false], [0x57, true], [0x74, true], [0xef, true]]);
const HAS_CONSTANT = new Uint8Array(256);
for (const op of [...IMM_TO_MODRM, ...IMM_TO_REG, ...LOAD.keys(), ...VECTOR_LOAD.keys()]) HAS_CONSTANT[op] = 1;

// What joins a register and memory, with the bytes it moves at most. After a
// constant was put in the register: mov, xor and cmp with memory. Before one is
// compared with it: the loads.
const GENERAL = {
  after: new Map([[0x31, 8], [0x33, 8], [0x39, 8], [0x3b, 8], [0x88, 1], [0x89, 8]]),
  before: new Map([[0x8a, 1], [0x8b, 8], [0xb6, 1], [0xb7, 2], [0xbe, 1], [0xbf, 2]]),
};
const VECTOR = {
  after: new Map([0x11, 0x13, 0x17, 0x29, 0x74, 0x7e, 0x7f, 0xd6, 0xef].map((op) => [op, 64])),
  before: new Map([0x10, 0x28, 0x6e, 0x6f, 0x7e].map((op) => [op, 64])),
};

/** Of the instructions with a memory operand, those that write it. */
const WRITES = new Set([0xc6, 0xc7, 0x88, 0x89, 0x11, 0x13, 0x17, 0x29, 0x7e, 0x7f, 0xd6]);

/** Is the byte at `p` the opcode of a VEX or EVEX instruction, or of any vector one? */
const isVex = (buf, p) => buf[p - 2] === 0xc5 || buf[p - 3] === 0xc4 || buf[p - 4] === 0x62;
const isVector = (buf, p) => buf[p - 1] === 0x0f || isVex(buf, p);

/**
 * The memory operand of the instruction with its opcode at `p`: a base and a
 * displacement from it. A base that was just made from another register is given
 * under that name too: g++ -O3 writes a string inside an object from make_unique
 * through a pointer to the object and, its last bytes, through one to the string.
 */
function memoryOf(code, m, p, next) {
  if (m.base === 'rip') return [{ base: 'abs', disp: code.addr(next) + m.disp }];
  const out = [{ base: m.base, disp: m.disp }];
  // gcc -O0 writes o[1] as: add $1,%rax; movb $0x68,(%rax)
  const { buf } = code;
  if (buf[p - 4] === 0x48 && buf[p - 3] === 0x83 && m.base === `r${buf[p - 2] ^ 0xc0}`) {
    out.push({ base: m.base, disp: m.disp + buf.readInt8(p - 1) });
  }
  let { base, disp } = m;
  if (!WRITES.has(buf[p])) return out; // a lexer's compares would give words that are not there
  for (let q = p - 2; q > p - REACH && q > code.start; q--) {
    if ((buf[q] !== 0x89 && buf[q] !== 0x8d) || (buf[q - 1] & 0xf8) !== 0x48) continue;
    const from = modrm(buf, q + 1, buf[q - 1] & 15); // mov %a,%b, or lea d(%a),%b
    if (from === null || (buf[q] === 0x89) !== (from.base === undefined) || base !== `r${from.base ? from.reg : from.rm}`) continue;
    if (from.base === 'rip') break;
    base = from.base ?? `r${from.reg}`;
    disp += from.disp ?? 0;
    out.push({ base, disp });
  }
  return out;
}

/**
 * The memory operands that `size` bytes of a constant in register `reg` meet. A
 * constant moved into the register meets memory after it (`step` 1), until the
 * register is given another; one the register is compared with was loaded just
 * before (`step` -1). A short constant is held to the nearest: next to a lexer's
 * one-character compares the second nearest is another character's place.
 */
function joined(code, from, step, reg, len, size) {
  const { buf } = code;
  const vector = reg[0] === 'v';
  const { after, before } = vector ? VECTOR : GENERAL;
  const joins = step > 0 ? after : before;
  const out = [];
  let used = false;
  for (let q = from; Math.abs(q - from) < REACH && q >= code.start && q < code.end; q += step) {
    if (step > 0 && (buf[q] & 0xf8) === 0xb8) { // a move of an immediate
      const rex = (buf[q - 1] & 0xf0) === 0x40 ? buf[q - 1] & 15 : 0;
      if (used && reg === `g${(buf[q] & 7) | ((rex & 1) << 3)}`) break;
      if (rex & 8) q += 8; // the digits 1, 3 and 9 in it read as xor and cmp
      continue;
    }
    if (used && step > 0 && before.has(buf[q]) && !after.has(buf[q]) && (!vector || isVector(buf, q))
      && rexes(buf, q).some((rex) => `${reg[0]}${modrm(buf, q + 1, vector ? 0 : rex)?.reg}` === reg)) break; // loaded again
    const width = joins.get(buf[q]);
    if (width === undefined || (vector && !isVector(buf, q))) continue;
    // 0x66 is the 16-bit prefix, and also the letter f at the end of an immediate.
    const word = !vector && (buf[q - 1] === 0x66 || ((buf[q - 1] & 0xf0) === 0x40 && buf[q - 2] === 0x66));
    const fits = Math.min(width, len) === size || (word && size === 2);
    for (const rex of vector ? [0] : rexes(buf, buf[q - 1] === 0x0f ? q - 1 : q)) {
      const m = modrm(buf, q + 1, rex);
      if (used && step > 0 && !vector && (buf[q] === 0x31 || buf[q] === 0x89) && m && !m.base && `g${m.rm}` === reg) return out; // xor or mov to it
      // vpxor (%rdi),%ymm1,%ymm0 names the constant's register before its opcode.
      const second = (buf[q] === 0xef || buf[q] === 0x74) && isVex(buf, q) ? (~buf[q - 1] >> 3) & 7 : -1;
      if (!m || (`${reg[0]}${m.reg}` !== reg && `v${second}` !== reg)) continue;
      if (!m.base) { // clang loads the last two bytes with movzwl and passes them on with movd
        if (vector && step < 0 && buf[q] === 0x6e) return joined(code, q - 1, -1, `g${m.rm}`, len, size);
        continue;
      }
      used = true;
      if (fits) out.push(...memoryOf(code, m, q, m.next));
    }
    if (out.length > 0 && (step < 0 || size < MIN_PIECE)) break;
  }
  return out;
}

/**
 * Is there an instruction beside `at` that puts bytes in the opposite order?
 * clang -O2 turns both sides of a memcmp whose result is used as a number.
 */
function turnedNear(buf, at, isTurn, step) {
  for (let q = at - BESIDE; q < at + BESIDE; q += step) if (q >= 0 && q + 4 <= buf.length && isTurn(buf, q)) return true;
  return false;
}
/** bswap, or a load by movbe. */
const isBswap = (buf, q) => buf[q] === 0x0f && ((buf[q + 1] & 0xf8) === 0xc8 || (buf[q + 1] === 0x38 && buf[q + 2] === 0xf0));
/** rev of a general register. */
const isRev = (buf, q) => (buf.readUInt32LE(q) & 0x7ffff800) === 0x5ac00800;

/** Each constant an instruction may hold: its bytes, and how to find the memory operands it meets. */
function* x86Constants(code, from, to, wanted) {
  const { buf } = code;
  /** A constant in a register is as wide as the instruction that moves it. */
  const inRegister = function* (at, bytesAt, len, reg, next) {
    if (bytesAt === null) return;
    for (const size of new Set([len, 2, 1])) {
      if (!wanted(buf, bytesAt, size)) continue;
      const places = () => (next === null ? joined(code, at - 1, -1, reg, len, size) : joined(code, next, 1, reg, len, size));
      yield { at, bytes: buf, from: bytesAt, len: size, end: next ?? bytesAt + len, places };
    }
    if ((len !== 4 && len !== 8) || !turnedNear(buf, at, isBswap, 1)) return;
    const turned = Buffer.from(buf.subarray(bytesAt, bytesAt + len)).reverse();
    if (wanted(turned, 0, len)) yield { at, bytes: turned, from: 0, len, end: next ?? bytesAt + len, places: () => [] };
  };
  for (let p = from; p < to; p++) {
    const op = buf[p];
    if (HAS_CONSTANT[op] === 0) continue;
    if (IMM_TO_MODRM.has(op)) {
      for (const rex of rexes(buf, p)) {
        const m = modrm(buf, p + 1, rex);
        const digit = m ? m.reg & 7 : -1;
        if (op >= 0xc6 ? digit !== 0 : digit < 6) continue; // mov is /0, xor /6, cmp /7
        for (const len of op & 1 && op !== 0x83 ? [4, 2] : [1]) {
          if (m.base === undefined) yield* inRegister(p, m.next, len, `g${m.rm}`, digit === 0 ? m.next + len : null);
          else if (wanted(buf, m.next, len)) yield { at: p, bytes: buf, from: m.next, len, end: m.next + len, places: () => memoryOf(code, m, p, m.next + len) };
        }
      }
    } else if (IMM_TO_REG.has(op)) {
      for (const rex of op < 0xb8 ? [0] : rexes(buf, p)) {
        const len = rex & 8 ? 8 : op & 1 || op >= 0xb8 ? 4 : 1;
        yield* inRegister(p, p + 1, len, op < 0xb8 ? 'g0' : `g${(op & 7) | ((rex & 1) << 3)}`, op < 0xb8 ? null : p + 1 + len);
        if (len === 8 && isText(buf.subarray(p + 1, p + 9))) break; // the byte before is a REX prefix
      }
    } else if ((buf[p + 1] & 0xc7) === 5 && p + 6 <= buf.length) { // loaded from an address
      const pool = code.offsetOf(code.addr(p + 6) + buf.readInt32LE(p + 2));
      const reg = (buf[p + 1] >> 3) & 7;
      if (LOAD.has(op)) {
        for (const rex of rexes(buf, op === 0x8b ? p : p - 1)) {
          yield* inRegister(p, pool, LOAD.get(op) ?? (rex & 8 ? 8 : 4), `g${reg | ((rex & 4) << 1)}`, p + 6);
        }
      } else if (isVector(buf, p)) {
        for (const len of isVex(buf, p) ? [64, 32, 16, 8, 4] : [16, 8, 4]) yield* inRegister(p, pool, len, `v${reg}`, VECTOR_LOAD.get(op) ? null : p + 6);
      }
    }
  }
}

// ── AArch64 ─────────────────────────────────────────────────────────────────

/** eor, subs and ccmp of two registers; eor and cmeq of two vectors: mask and value. */
const COMPARES = [
  [0x7fe0fc00, 0x4a000000], [0x7fe0fc00, 0x6b000000], [0x7fe00c10, 0x7a400000],
  [0xbfe0fc00, 0x2e201c00], [0xbfe0fc00, 0x2e208c00],
];

/**
 * A constant is built 16 bits at a time (movz, then movk) or loaded from a pool
 * whose address is adrp plus an offset; stores name the register and the
 * displacement. In a comparison the constant and what was loaded meet in eor,
 * subs, ccmp or cmeq. Registers are not cleared when another instruction writes
 * them: a stale value is stored at a displacement that does not fit.
 */
function* arm64Constants(code, from, to, wanted) {
  const { buf } = code;
  const general = { bytes: new Map(), loaded: new Map() }; // register -> its bytes, or where they came from
  const vector = { bytes: new Map(), loaded: new Map() };
  const address = new Map(); // general register -> a known address
  // At -O0 clang loads the same pointer into x9 and x10 in turn: name it by where it came from.
  const baseOf = (r) => { const l = general.loaded.get(r); return l ? `${l.base}+${l.disp}` : `r${r}`; };
  const constant = function* (at, bytes, places) {
    if (bytes && wanted(bytes, 0, bytes.length)) yield { at, bytes, from: 0, len: bytes.length, end: at + 4, places };
  };
  for (let p = from; p + 4 <= to; p += 4) {
    const w = buf.readUInt32LE(p);
    const rd = w & 31;
    const rn = (w >>> 5) & 31;
    if ((w & 0x1f800000) === 0x12800000) { // movn, movz, movk
      const bytes = Buffer.alloc(8, w & 0x40000000 ? 0 : 0xff);
      if (w & 0x20000000) general.bytes.get(rd)?.copy(bytes); // movk leaves the rest
      const imm = (w >>> 5) & 0xffff;
      bytes.writeUInt16LE(w & 0x40000000 ? imm : imm ^ 0xffff, ((w >>> 21) & 3) * 2);
      general.bytes.set(rd, bytes);
      general.loaded.delete(rd);
      const held = bytes.subarray(0, w >>> 31 ? 8 : 4);
      yield* constant(p, held, () => []);
      if (turnedNear(buf, p, isRev, 4)) yield* constant(p, Buffer.from(held).reverse(), () => []);
    } else if (((w & 0x9f000000) >>> 0) === 0x90000000) { // adrp
      const pages = ((((w >>> 5) & 0x7ffff) << 2) | ((w >>> 29) & 3)) << 11 >> 11;
      address.set(rd, Math.floor(code.addr(p) / 4096) * 4096 + pages * 4096);
    } else if (((w & 0xff800000) >>> 0) === 0x91000000) { // add xd, xn, #imm
      if (address.has(rn)) address.set(rd, address.get(rn) + (((w >>> 10) & 0xfff) << (w & 0x400000 ? 12 : 0)));
    } else if (COMPARES.some(([mask, op]) => ((w & mask) >>> 0) === op)) {
      const { bytes, loaded } = (w & 0x0e000000) === 0x0e000000 ? vector : general;
      const rm = (w >>> 16) & 31;
      for (const [k, m] of [[rn, rm], [rm, rn]]) {
        const from = loaded.get(m);
        if (from) yield* constant(p, bytes.get(k)?.subarray(0, from.size), () => [from]);
      }
    } else {
      const isVector = (w >>> 26) & 1;
      let scale = isVector && (w >>> 23) & 1 ? 4 : w >>> 30;
      let disp;
      const targets = [rd];
      if ((w & 0x3b000000) === 0x39000000) disp = ((w >>> 10) & 0xfff) << scale; // str, ldr
      else if ((w & 0x3b200c00) === 0x38000000) disp = (w << 11) >> 23; // stur, ldur
      else if ((w & 0x3b800000) === 0x29000000) { // stp, ldp
        scale = isVector ? 2 + (w >>> 30) : 2 + (w >>> 31);
        disp = ((w << 10) >> 25) << scale;
        targets.push((w >>> 10) & 31);
      } else continue;
      const { bytes, loaded } = isVector ? vector : general;
      const size = 1 << scale;
      for (const [i, r] of targets.entries()) {
        if (((w >>> 22) & 1) === 0) {
          const place = { base: baseOf(rn), disp: disp + i * size };
          yield* constant(p, bytes.get(r)?.subarray(0, size), () => [place]);
          continue;
        }
        // The address in xn may be left from the function before: both readings stay.
        loaded.set(r, { base: `r${rn}`, disp: disp + i * size, size });
        bytes.delete(r);
        const pool = address.has(rn) ? code.offsetOf(address.get(rn) + disp + i * size) : null;
        if (pool === null) continue;
        bytes.set(r, buf.subarray(pool, pool + size));
        yield* constant(p, bytes.get(r), () => []);
      }
    }
  }
}

// ── the string ──────────────────────────────────────────────────────────────

/** Do these bytes, laid over the needle from offset `o`, agree with it wherever the two overlap? */
function agrees(needle, o, bytes, from, len) {
  const stop = Math.min(len, needle.length - o);
  for (let i = Math.max(0, -o); i < stop; i++) if (bytes[from + i] !== needle[o + i]) return false;
  return true;
}

/** How many of the needle's `n` bytes these uses cover. */
function covered(uses, n) {
  const got = new Uint8Array(n);
  for (const u of uses) got.fill(1, Math.max(0, u.o), Math.max(0, u.o + u.len));
  return got.reduce((a, b) => a + b, 0);
}

/** Letters, with or without the end of a string. */
const isText = (bytes) => bytes.some((b) => b !== 0) && bytes.every((b) => b === 0 || (b >= 0x20 && b < 0x7f));

/**
 * Does an instruction among these uses put other text where the string would be,
 * or one beside them that is no further away than they are from each other? Then
 * they may be parts of different strings: Go compares one buffer with "trace" and
 * with "warning", which gives "trac", "ing"; a switch that copies
 * "admin-api-staging" or "guest-api-prod" to one buffer gives "i-staging", "guest-ap".
 */
function disturbed(code, uses, needle, base, start) {
  const sites = uses.map((u) => u.at).sort((a, b) => a - b);
  const apart = Math.max(...sites.map((at, i) => at - sites[Math.max(0, i - 1)]));
  const [first, last] = [sites[0] - apart, sites[sites.length - 1] + apart];
  const fits = new Map(); // where the instruction is -> does one of its readings leave the string whole
  for (const c of code.read(code, Math.max(code.start, first - REACH), Math.min(code.end, last + 4), () => true)) {
    // Inside an operand of the string itself there is no instruction, only letters.
    if (c.at < first || c.at > last || uses.some((u) => c.at > u.at && c.at < u.end)) continue;
    if (!isText(c.bytes.subarray(c.from, c.from + c.len))) continue;
    for (const m of c.places()) {
      if (base !== null && m.base !== base) continue;
      const o = m.disp - start; // clear of the string, it agrees
      fits.set(c.at, fits.get(c.at) || agrees(needle, o, c.bytes, c.from, c.len));
    }
  }
  return [...fits.values()].includes(false);
}

const startAt = (base, start) => `${base}|${start}`;

/**
 * The uses that agree on where the string starts, with the uses that complete it
 * last. `only` names the starts to look at.
 */
function groups(uses, n, keyOf, only = null) {
  const byStart = new Map();
  for (const u of uses) {
    for (const { base, disp } of u.places()) {
      const key = keyOf(base, disp - u.o);
      if (only !== null && !only.has(key)) continue;
      if (!byStart.has(key)) byStart.set(key, { base, start: disp - u.o, uses: [] });
      byStart.get(key).uses.push(u);
    }
  }
  for (const g of byStart.values()) {
    let k = g.uses.length;
    while (k > 0 && covered(g.uses.slice(k), n) < n) k -= 1;
    g.uses = g.uses.slice(k); // an earlier copy was judged when it was complete
    g.whole = covered(g.uses, n) === n;
  }
  return [...byStart.values()];
}

/** What the constants of one stretch of code say about a needle, or null. `added` are the ones not asked about yet. */
function judge(code, uses, added, needle) {
  const n = needle.length;
  const one = added.find((u) => u.o <= 0 && u.o + u.len >= n); // AArch64: eight bytes in one register
  if (one) return { state: ASSEMBLED, uses: [one] };
  const starts = new Set(added.flatMap((u) => u.places().map(({ base, disp }) => startAt(base, disp - u.o))));
  for (const g of groups(uses, n, startAt, starts)) {
    if (g.whole) return { state: disturbed(code, g.uses, needle, g.base, g.start) ? PIECES : ASSEMBLED, uses: g.uses };
  }
  // Shorter constants count only at a displacement that continues a piece, also
  // from another register: gcc writes to malloc's result through %rax and its
  // copy in %rbx. Alone they prove nothing: a lexer that compares one character
  // at a time (re2c) holds the letters of most words.
  const isPiece = (u) => Math.min(u.o + u.len, n) - Math.max(u.o, 0) >= MIN_PIECE;
  const pieces = uses.filter(isPiece);
  if (pieces.length === 0) return null;
  for (const g of groups(uses, n, (base, start) => start)) {
    if (g.uses.some(isPiece) && !disturbed(code, g.uses, needle, null, g.start)) pieces.push(...g.uses);
  }
  // Its last bytes and the NUL may go where no displacement was read: a structure in
  // two registers. Beside eight bytes of the string they are not there by chance.
  if (covered(pieces, n) >= 8) {
    pieces.push(...uses.filter((u) => u.ends && n - u.o < MIN_PIECE && pieces.some((p) => Math.abs(p.at - u.at) < BESIDE)));
  }
  // One constant that repeats itself ("ffff") fits at several offsets and is there once.
  const sites = new Map();
  for (const u of pieces) sites.set(u.at, Math.max(u.len, sites.get(u.at) ?? 0));
  if (covered(pieces, n) < n || [...sites.values()].reduce((a, b) => a + b, 0) < n) return null;
  return { state: PIECES, uses: pieces };
}

/** The letter the instruction `back` bytes before `u` moves, if it is the same instruction, or -1. */
const LETTER = {
  [EM_X86_64]: (buf, u, back) => (buf[u.at] >= 0xb8 && buf[u.at - back] === buf[u.at] ? buf[u.from - back] : -1),
  [EM_AARCH64]: (buf, u, back) => { // movz wd, #imm
    const [w, v] = [buf.readUInt32LE(u.at), buf.readUInt32LE(u.at - back)];
    return ((w & 0xffe00000) >>> 0) === 0x52800000 && ((w ^ v) & 0xffe00000) === 0 ? (v >>> 5) & 0xffff : -1;
  },
};

/**
 * Is the string handed out letter by letter, by one instruction at equal
 * distances, the last letter by one of `added`? clang -O2 unrolls
 * `while (*s) putchar(*s++)` into that, and at -O0 `*p++ = 'c'` is that.
 */
function spelled(code, needle, added) {
  const n = needle.length;
  const u = added.find(({ o }) => o === n - 1);
  // Letters that count up ("1234") or repeat are what an enumeration looks like, too.
  if (u === undefined || needle.every((b, i) => i < 2 || b - needle[i - 1] === needle[1] - needle[0])) return null;
  const letter = LETTER[code.machine];
  for (let step = 3; step <= BESIDE && n >= MIN_PIECE; step++) {
    if (u.at - (n - 1) * step < code.start) return null;
    let k = 1;
    while (k < n && letter(code.buf, u, k * step) === needle[n - 1 - k]) k += 1;
    if (k === n) return { state: PIECES, uses: Array.from(needle, (_, i) => ({ at: u.at - i * step })) };
  }
  return null;
}

const READERS = { [EM_X86_64]: x86Constants, [EM_AARCH64]: arm64Constants };

/** Are the instructions of this image read at all? */
export const readsInstructions = (elf) => elf.ehdr.e_machine in READERS;

/** One result as a sentence: a finding for ASSEMBLED, an open question for PIECES. */
export function describeCodeString({ needle, state, offset, section, constants }) {
  const where = `at file offset 0x${offset.toString(16)}${section ? ` in ${section}` : ''}`;
  return state === ASSEMBLED
    ? `${JSON.stringify(needle)} is put together by ${constants} instruction constant(s), the first ${where}. ` +
      'It is nowhere in one piece.'
    : `forbidden string ${JSON.stringify(needle)}: ${constants} constants of nearby instructions cover it, the first ${where}, ` +
      'but where all of them go was not read, or another string is beside them, so it may be there in pieces or not at all. ' +
      'Disassemble that place to decide.';
}

/** The parts of the file that are loaded: sections or, when the section table was removed, segments. */
function loadedParts(elf) {
  const inFile = (parts) => parts.filter((x) => x.size > 0 && x.from + x.size <= elf.buf.length);
  const sections = inFile(elf.sections.filter((s) => (s.sh_flags & SHF_ALLOC) !== 0 && s.sh_type !== SHT_NOBITS)
    .map((s) => ({ name: s.name, from: s.sh_offset, size: s.sh_size, addr: s.sh_addr, code: (s.sh_flags & SHF_EXECINSTR) !== 0 })));
  if (sections.some((x) => x.code)) return sections;
  return inFile(elf.phdrs.filter((p) => p.p_type === PT_LOAD)
    .map((p) => ({ name: null, from: p.p_offset, size: p.p_filesz, addr: p.p_vaddr, code: (p.p_flags & PF_X) !== 0 })));
}

/**
 * Look for each needle among the constants of the image's instructions.
 *
 * @param {object} elf        a parsed ELF64 LSB image: `buf`, `ehdr`, `sections`, `phdrs`
 * @param {string[]} needles  those a search for the whole string did not find
 * @returns {{needle: string, state: string, offset: number, section: string|null, constants: number}[]}
 *          one entry for each needle found, at the first place it was
 */
export function findCodeStrings(elf, needles) {
  const read = READERS[elf.ehdr.e_machine];
  if (!read) return [];
  const asked = [...new Set(needles)].map((needle) => {
    const bytes = Buffer.from(needle, 'utf8');
    return { needle, bytes, hit: null, recent: [], seen: new Float64Array(bytes.length) };
  });
  if (asked.length === 0) return [];

  // Two neighbouring bytes of some needle, or a needle's edge at the edge of the
  // constant: nothing else can agree with one. Keeps a large image cheap.
  const pair = new Uint8Array(65536);
  const [any, first, last] = [new Uint8Array(256), new Uint8Array(256), new Uint8Array(256)];
  for (const { bytes } of asked) {
    first[bytes[0]] = 1;
    last[bytes[bytes.length - 1]] = 1;
    bytes.forEach((b, i) => { any[b] = 1; if (i > 0) pair[bytes[i - 1] * 256 + b] = 1; });
  }
  const wanted = (buf, from, len) => {
    if (len === 1) return any[buf[from]] === 1;
    if (last[buf[from]] === 1 || first[buf[from + len - 1]] === 1) return true;
    for (let i = from + 1; i < from + len; i++) if (pair[buf[i - 1] * 256 + buf[i]] === 1) return true;
    return false;
  };

  const loaded = loadedParts(elf);
  const offsetOf = (addr) => {
    const x = loaded.find((l) => addr >= l.addr && addr < l.addr + l.size);
    return x ? addr - x.addr + x.from : null;
  };
  for (const x of loaded.filter((l) => l.code)) {
    const code = { read, machine: elf.ehdr.e_machine, buf: elf.buf, start: x.from, end: x.from + x.size, offsetOf, addr: (p) => p - x.from + x.addr };
    for (const a of asked) { a.recent = []; a.seen.fill(-Infinity); }
    for (const { at, end, bytes, from, len, places: find } of read(code, code.start, code.end, wanted)) {
      let found = null;
      const places = () => (found ??= find());
      for (const a of asked) {
        if (a.hit?.state === ASSEMBLED) continue;
        const n = a.bytes.length;
        const oldest = at - NEAR - PER_BYTE * n;
        const added = [];
        for (let o = 1 - len; o < n; o++) {
          if (n > LONG && len < MIN_PIECE && o > 0 && o + len < n) continue;
          if (!agrees(a.bytes, o, bytes, from, len)) continue;
          added.push({ at, from, end, o, len, places, ends: o + len > n && bytes[from + n - o] === 0 });
          a.seen.fill(at, Math.max(0, o), o + len);
        }
        if (added.length === 0) continue;
        a.recent.push(...added);
        let r = null;
        if (!a.seen.some((where) => where < oldest)) {
          a.recent = a.recent.filter((u) => u.at >= oldest);
          r = judge(code, a.recent, added, a.bytes);
        }
        r ??= spelled(code, a.bytes, added);
        if (r === null || (a.hit !== null && r.state !== ASSEMBLED)) continue;
        const sites = new Set(r.uses.map((u) => u.at));
        a.hit = { needle: a.needle, state: r.state, offset: Math.min(...sites), section: x.name, constants: sites.size };
      }
    }
  }
  return asked.filter((a) => a.hit !== null).map((a) => a.hit);
}
