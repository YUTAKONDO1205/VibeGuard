// elf.forbidden-bytes — forbidden byte sequences in a relocatable object or a
// linked image, with required controls, read through compressed sections.
//
// ── WHAT THIS IS, AND HOW IT DIFFERS FROM scanBytes ─────────────────────────
//
// `./artifact-policy.mjs` has `scanBytes`, which searches the raw bytes of a
// linked image. It is correct for what it reads and it reads too little for
// the four string-shaped catalogue entries:
//
//   1. It searches the file as stored. A section with SHF_COMPRESSED set (what
//      `-gz` produces) holds a zlib or zstd stream, and a path or a constant
//      inside it is not in the file as stored. Measured on clang-18 and gcc-13
//      with `-g -gz=zlib`: the build-machine path sits in .debug_str /
//      .debug_line_str, both compressed, and a raw scan sees only the one copy
//      `__FILE__` left in .rodata. Build with `-fmacro-prefix-map` as well and
//      that copy goes too, so a raw scan reads CLEAN on an object whose debug
//      info still names the build directory. Here every compressed section is
//      decompressed, or the scan says it could not read it (INCOMPLETE, exit
//      3). It never reads one as empty.
//   2. It searches UTF-8 only. `L"..."` is UTF-32LE on this target and
//      `u"..."` is UTF-16LE; both are searched here.
//   3. It has no reading for a secret that reaches the artefact in PIECES.
//      Measured: gcc-13 builds `char pw[] = "<23 bytes>";` on the stack out of
//      three `movabs` immediates at -O0 and out of a 16-byte .rodata.cst16
//      constant plus one `movabs` at -O2. The bytes are all in the object and
//      no contiguous search finds them. Here a needle with no contiguous hit is
//      also looked for as pieces of at least four bytes that together cover it;
//      if they do, the reading is FRAGMENTS, which is exit 3 and never CLEAN.
//      clang-18 keeps the same array contiguous in .rodata.str1.16 at every
//      level measured.
//   4. It accepts any file. This reads ET_REL as the `object` checkpoint and
//      ET_EXEC / ET_DYN as the `linked` checkpoint, and says which.
//
// It reads with `./elf.mjs` and parses nothing that another program printed.
//
// ── THE VERDICTS ────────────────────────────────────────────────────────────
//
//   CLEAN       every control found, no forbidden sequence, no piece cover,
//               every section read.                                   exit 0
//   HITS        every control found and at least one forbidden sequence
//               found whole. A hit stands even if some section could not be
//               read, because what was found was found; the unread sections
//               are recorded beside it.                               exit 2
//   BROKEN      a control is missing, or none was given, and every section was
//               read. Forbidden matches in a BROKEN scan are counted in
//               `unverifiedHits`, never reported: a file that may not be the
//               artefact under policy says nothing about it.          exit 3
//   INCOMPLETE  some section could not be read (an unknown compression type,
//               zstd on a runtime without a zstd decoder, a stream that does
//               not inflate to its declared size, a section that runs past the
//               end of the file), and either nothing was found whole or a
//               control is missing -- in which case it may be in the unread
//               section, and `broken` is set so the hits stay unverified.
//                                                                     exit 3
//   FRAGMENTS   controls found, nothing found whole, every section read, and
//               some forbidden needle is covered by pieces found elsewhere in
//               the file. The pieces are not shown to be the secret, so this is
//               not a finding; it is not clean either.                exit 3
//
// ── WHAT IT DOES NOT SEE ────────────────────────────────────────────────────
//
// Anything not stored as the needle's bytes in one of the encodings above, or
// as pieces of at least four bytes: a value built by arithmetic, XOR-masked,
// base64- or hex-encoded, split into pieces shorter than four bytes, or
// written by a store of a register computed at run time. Wide strings are not
// looked for as pieces. Split DWARF (.dwo files) and separate debug files are
// other files and are not opened. An archive (.a) is not ELF and is refused.

import * as zlib from 'node:zlib';

import { ET, SHT, SHF } from './elf.mjs';

export const EXTRACTOR_ID = 'elf.forbidden-bytes';

/** Elf64_Shdr.sh_flags bit; not in ./elf.mjs's SHF table. */
export const SHF_COMPRESSED = 0x800;

/** Elf64_Chdr.ch_type values. */
export const ELFCOMPRESS = { ZLIB: 1, ZSTD: 2 };

export const VERDICT = {
  CLEAN: 'CLEAN',
  HITS: 'HITS',
  BROKEN: 'BROKEN',
  INCOMPLETE: 'INCOMPLETE',
  FRAGMENTS: 'FRAGMENTS',
};

export const ENCODINGS = ['utf8', 'utf16le', 'utf32le'];

/** The shortest needle accepted, in bytes. A three-byte needle is in most files. */
export const MIN_NEEDLE_BYTES = 4;

/** The shortest piece counted towards a FRAGMENTS cover. */
export const MIN_PIECE_BYTES = 4;

/** Needles longer than this are not looked for as pieces (cost is quadratic-ish). */
export const MAX_FRAGMENT_NEEDLE_BYTES = 256;

/** `.debug_*` and the GNU-compressed `.zdebug_*`. */
export function isDebugSectionName(name) {
  return typeof name === 'string' && /^\.z?debug/.test(name);
}

/** Which checkpoint this ELF file is, from its own header. */
export function checkpointOf(elf) {
  if (elf.ehdr.e_type === ET.REL) return 'object';
  if (elf.ehdr.e_type === ET.EXEC || elf.ehdr.e_type === ET.DYN) return 'linked';
  return null;
}

function utf32le(text) {
  const cps = [...text].map((c) => c.codePointAt(0));
  const b = Buffer.alloc(cps.length * 4);
  cps.forEach((cp, i) => b.writeUInt32LE(cp, i * 4));
  return b;
}

/**
 * One needle, as the byte sequences it is looked for as.
 *
 * `hex:<digits>` is a raw byte sequence and is looked for as written. Anything
 * else is text and is looked for in each of `encodings`.
 */
export function parseNeedle(spec, encodings = ENCODINGS) {
  if (typeof spec !== 'string' || spec.length === 0) {
    throw new TypeError(`a needle must be a non-empty string, got ${JSON.stringify(spec)}`);
  }
  if (spec.startsWith('hex:')) {
    const hex = spec.slice(4);
    if (!/^(?:[0-9a-fA-F]{2})+$/.test(hex)) {
      throw new TypeError(`${JSON.stringify(spec)} is not an even run of hex digits after "hex:"`);
    }
    const bytes = Buffer.from(hex, 'hex');
    if (bytes.length < MIN_NEEDLE_BYTES) {
      throw new TypeError(`${JSON.stringify(spec)} is ${bytes.length} byte(s); the minimum is ${MIN_NEEDLE_BYTES}`);
    }
    return { label: spec, forms: [{ encoding: 'raw', bytes }] };
  }
  const utf8 = Buffer.from(spec, 'utf8');
  if (utf8.length < MIN_NEEDLE_BYTES) {
    throw new TypeError(
      `${JSON.stringify(spec)} is ${utf8.length} byte(s); the minimum is ${MIN_NEEDLE_BYTES}. ` +
      'A needle that short is present in most files and decides nothing.');
  }
  const forms = [];
  for (const e of encodings) {
    if (e === 'utf8') forms.push({ encoding: 'utf8', bytes: utf8 });
    else if (e === 'utf16le') forms.push({ encoding: 'utf16le', bytes: Buffer.from(spec, 'utf16le') });
    else if (e === 'utf32le') forms.push({ encoding: 'utf32le', bytes: utf32le(spec) });
    else throw new TypeError(`unknown encoding ${JSON.stringify(e)}; known: ${ENCODINGS.join(', ')}`);
  }
  if (!forms.some((f) => f.encoding === 'utf8')) {
    throw new TypeError('utf8 cannot be left out of the encodings: it is the form a C string literal takes');
  }
  return { label: spec, forms };
}

/** A control: a string, or `{ needle, within: 'any' | 'debug' | 'nondebug' }`. */
export function parseControl(c) {
  const spec = typeof c === 'string' ? { needle: c, within: 'any' } : { within: 'any', ...c };
  if (!['any', 'debug', 'nondebug'].includes(spec.within)) {
    throw new TypeError(`control ${JSON.stringify(spec.needle)}: within must be any, debug or nondebug`);
  }
  // Controls are looked for in UTF-8 (or raw) only: a control exists to prove
  // the reader works, and widening it would let a stray wide copy satisfy it.
  const parsed = parseNeedle(spec.needle, ['utf8']);
  return { ...parsed, within: spec.within };
}

/** The section a file offset falls inside, or null. NOBITS and empty sections hold no bytes. */
export function locate(elf, offset) {
  for (const s of elf.sections) {
    if (s.index === 0 || s.sh_type === SHT.NOBITS || s.sh_size === 0) continue;
    if (offset >= s.sh_offset && offset < s.sh_offset + s.sh_size) return s;
  }
  return null;
}

function defaultZstd() {
  return typeof zlib.zstdDecompressSync === 'function' ? zlib.zstdDecompressSync : null;
}

/**
 * Every compressed section, decompressed — or the reason it could not be.
 *
 * `decoders` is injectable so a test can take a decoder away and watch the
 * refusal happen; by default zlib is node's and zstd is node's when the runtime
 * has one (node >= 22.15 / 23.8). node 18 and 20 do not, and on them a
 * zstd-compressed section is unread, which makes the scan INCOMPLETE.
 */
export function decompressSections(elf, decoders = {}) {
  const inflate = decoders.zlib === undefined ? zlib.inflateSync : decoders.zlib;
  const zstd = decoders.zstd === undefined ? defaultZstd() : decoders.zstd;
  const payloads = [];
  const unread = [];
  for (const s of elf.sections) {
    if (s.index === 0 || s.sh_type === SHT.NOBITS || s.sh_size === 0) continue;
    const gnu = /^\.zdebug/.test(s.name ?? '');
    const elfCompressed = (s.sh_flags & SHF_COMPRESSED) !== 0;
    if (!gnu && !elfCompressed) continue;
    if (s.sh_offset + s.sh_size > elf.buf.length) {
      unread.push({ section: s.name, index: s.index, reason: 'the section runs past the end of the file' });
      continue;
    }
    const raw = elf.buf.subarray(s.sh_offset, s.sh_offset + s.sh_size);
    let compression;
    let declared;
    let stream;
    let decode;
    if (elfCompressed) {
      if (raw.length < 24) {
        unread.push({ section: s.name, index: s.index, reason: 'SHF_COMPRESSED but shorter than an Elf64_Chdr' });
        continue;
      }
      const chType = raw.readUInt32LE(0);
      declared = Number(raw.readBigUInt64LE(8));
      stream = raw.subarray(24);
      if (chType === ELFCOMPRESS.ZLIB) {
        compression = 'zlib';
        decode = inflate;
      } else if (chType === ELFCOMPRESS.ZSTD) {
        compression = 'zstd';
        decode = zstd;
      } else {
        unread.push({ section: s.name, index: s.index, reason: `Elf64_Chdr.ch_type=${chType} is not a compression this reader knows` });
        continue;
      }
    } else {
      // The GNU form that predates SHF_COMPRESSED: "ZLIB", a big-endian
      // 64-bit uncompressed size, then a zlib stream.
      if (raw.length < 12 || raw.toString('latin1', 0, 4) !== 'ZLIB') {
        unread.push({ section: s.name, index: s.index, reason: 'named .zdebug_* without the "ZLIB" header' });
        continue;
      }
      compression = 'zdebug';
      declared = Number(raw.readBigUInt64BE(4));
      stream = raw.subarray(12);
      decode = inflate;
    }
    if (typeof decode !== 'function') {
      unread.push({
        section: s.name, index: s.index,
        reason: `${compression}-compressed and this runtime has no ${compression} decoder (node ${process.versions.node})`,
      });
      continue;
    }
    let bytes;
    try {
      bytes = decode(stream);
    } catch (e) {
      unread.push({ section: s.name, index: s.index, reason: `${compression} stream did not decode: ${e.message}` });
      continue;
    }
    if (bytes.length !== declared) {
      unread.push({
        section: s.name, index: s.index,
        reason: `${compression} stream decoded to ${bytes.length} bytes, the header declares ${declared}`,
      });
      continue;
    }
    payloads.push({ section: s.name, index: s.index, compression, bytes, declared });
  }
  return { payloads, unread };
}

/** Every offset at which `pat` occurs in `buf`. Capped so a pathological input cannot hang the scan. */
function allOffsets(buf, pat, cap = 10000) {
  const out = [];
  let from = 0;
  for (;;) {
    const at = buf.indexOf(pat, from);
    if (at === -1) break;
    out.push(at);
    from = at + 1;
    if (out.length >= cap) break;
  }
  return out;
}

/**
 * The buffers a scan reads: the file as stored, then each decompressed section.
 * Each carries how to name the section an offset inside it belongs to.
 */
function buffersOf(elf, decompressed) {
  return [
    {
      label: '(file)',
      bytes: elf.buf,
      where: (off) => {
        const s = locate(elf, off);
        return { section: s ? s.name : null, fileOffset: off, sectionOffset: s ? off - s.sh_offset : null, decompressed: false };
      },
    },
    ...decompressed.payloads.map((p) => ({
      label: p.section,
      bytes: p.bytes,
      where: (off) => ({ section: p.section, fileOffset: null, sectionOffset: off, decompressed: true, compression: p.compression }),
    })),
  ];
}

function occurrences(buffers, bytes) {
  const out = [];
  for (const b of buffers) for (const off of allOffsets(b.bytes, bytes)) out.push(b.where(off));
  return out;
}

function anyBufferHas(buffers, bytes) {
  return buffers.some((b) => b.bytes.indexOf(bytes) !== -1);
}

function firstWhere(buffers, bytes) {
  for (const b of buffers) {
    const at = b.bytes.indexOf(bytes);
    if (at !== -1) return b.where(at);
  }
  return null;
}

/**
 * Pieces of at least `minPiece` bytes, each found somewhere in the readable
 * buffers, that together cover `needle`. Returns the greedy cover or null.
 *
 * For every start position the longest piece present anywhere is found by
 * binary search (if a piece of length L occurs, every prefix of it does). The
 * cover is then the greedy interval cover over those maximal pieces.
 */
export function pieceCover(buffers, needle, minPiece = MIN_PIECE_BYTES) {
  const n = needle.length;
  if (n < 2 * minPiece || n > MAX_FRAGMENT_NEEDLE_BYTES) return null;
  const longest = new Array(n).fill(0);
  for (let i = 0; i + minPiece <= n; i++) {
    if (!anyBufferHas(buffers, needle.subarray(i, i + minPiece))) continue;
    let lo = minPiece;
    let hi = n - i;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (anyBufferHas(buffers, needle.subarray(i, i + mid))) lo = mid;
      else hi = mid - 1;
    }
    longest[i] = lo;
  }
  const pieces = [];
  let pos = 0;
  while (pos < n) {
    let bestStart = -1;
    let bestEnd = pos;
    for (let i = 0; i <= pos && i < n; i++) {
      if (longest[i] > 0 && i + longest[i] > bestEnd) {
        bestEnd = i + longest[i];
        bestStart = i;
      }
    }
    if (bestStart === -1) return null;
    const bytes = needle.subarray(bestStart, bestEnd);
    pieces.push({ start: bestStart, length: bestEnd - bestStart, where: firstWhere(buffers, bytes) });
    pos = bestEnd;
  }
  // A single piece that covers the whole needle would be a contiguous hit,
  // which the caller has already ruled out; this cannot happen, and if it did
  // the caller's contiguous search would be the thing that is broken.
  if (pieces.length < 2) return null;
  return pieces;
}

/**
 * Scan one ELF file for forbidden byte sequences, under required controls.
 *
 * @param {object} elf  `readElf(path)`, supported
 * @param {object} opts
 * @param {string[]} opts.forbid     needles that must not be present
 * @param {Array}    opts.expect     REQUIRED. Controls that must be present:
 *                                   strings, or `{ needle, within }`
 * @param {string[]} [opts.encodings] text encodings to look for forbidden
 *                                   needles in (default utf8, utf16le, utf32le)
 * @param {boolean}  [opts.fragments] look for piece covers (default true)
 * @param {object}   [opts.decoders] `{ zlib, zstd }` decoder overrides, for tests
 */
export function scanForbiddenBytes(elf, opts = {}) {
  const { forbid = [], expect, encodings = ENCODINGS, fragments = true, decoders = {} } = opts;
  if (!Array.isArray(expect)) {
    throw new TypeError(
      'scanForbiddenBytes: `expect` is required and must be an array. A scan with no control ' +
      'cannot tell "nothing is there" from "this reader read nothing", and the second one reports clean.');
  }
  if (!Array.isArray(forbid)) throw new TypeError('scanForbiddenBytes: `forbid` must be an array');

  const controls = expect.map(parseControl);
  const needles = forbid.map((f) => parseNeedle(f, encodings));
  const decompressed = decompressSections(elf, decoders);
  const buffers = buffersOf(elf, decompressed);

  // ── controls ────────────────────────────────────────────────────────────
  const controlRecords = controls.map((c) => {
    const where = occurrences(buffers, c.forms[0].bytes).filter((w) => {
      if (c.within === 'any') return true;
      const dbg = isDebugSectionName(w.section);
      return c.within === 'debug' ? dbg : !dbg && w.section !== null;
    });
    return { needle: c.label, within: c.within, found: where.length > 0, sections: [...new Set(where.map((w) => w.section))] };
  });
  const brokenReasons = [];
  if (controlRecords.length === 0) {
    brokenReasons.push('no control was supplied. A scan that cannot show it finds anything must not be allowed to report zero.');
  }
  for (const c of controlRecords) {
    if (!c.found) {
      brokenReasons.push(
        `the control ${JSON.stringify(c.needle)} is not in ${elf.path}` +
        (c.within === 'any' ? '' : ` within ${c.within} sections`) +
        '. Either this is not the artefact the policy is about, or the scan is not reading it. Not clean.');
    }
  }

  // ── forbidden, whole ────────────────────────────────────────────────────
  const raw = [];
  for (const n of needles) {
    for (const f of n.forms) {
      for (const w of occurrences(buffers, f.bytes)) raw.push({ needle: n.label, encoding: f.encoding, ...w });
    }
  }

  // ── forbidden, as pieces ────────────────────────────────────────────────
  const fragmentRecords = [];
  if (fragments) {
    for (const n of needles) {
      if (raw.some((h) => h.needle === n.label)) continue;
      const base = n.forms.find((f) => f.encoding === 'utf8' || f.encoding === 'raw');
      const cover = pieceCover(buffers, base.bytes);
      if (cover) fragmentRecords.push({ needle: n.label, pieces: cover });
    }
  }

  const broken = brokenReasons.length > 0;
  let verdict;
  // A missing control in a file with an unread section is INCOMPLETE rather
  // than BROKEN: the control may well be in the section that could not be
  // read, and saying "the reader is pointed at the wrong file" would name the
  // wrong cause. Both are exit 3, and in both the hits are unverified.
  if (broken) {
    verdict = controlRecords.length > 0 && decompressed.unread.length > 0 ? VERDICT.INCOMPLETE : VERDICT.BROKEN;
  }
  else if (raw.length > 0) verdict = VERDICT.HITS;
  else if (decompressed.unread.length > 0) verdict = VERDICT.INCOMPLETE;
  else if (fragmentRecords.length > 0) verdict = VERDICT.FRAGMENTS;
  else verdict = VERDICT.CLEAN;

  return {
    extractor: EXTRACTOR_ID,
    reader: 'compiler/elf-verifier/lib/byte-scan.mjs',
    path: elf.path,
    checkpoint: checkpointOf(elf),
    verdict,
    broken,
    brokenReasons,
    controls: controlRecords,
    hits: broken ? [] : raw,
    unverifiedHits: broken ? raw.length : 0,
    fragments: broken ? [] : fragmentRecords,
    unread: decompressed.unread,
    decompressed: decompressed.payloads.map((p) => ({ section: p.section, compression: p.compression, bytes: p.bytes.length })),
    sectionsWithBytes: elf.sections.filter((s) => s.index > 0 && s.sh_type !== SHT.NOBITS && s.sh_size > 0).length,
    bytesScanned: buffers.reduce((a, b) => a + b.bytes.length, 0),
    encodings: [...encodings],
  };
}

/** interfaces.md section 7, through ../../driver/lib/exit.mjs's numbers. */
export function exitCodeForScan(result) {
  if (result.verdict === VERDICT.HITS) return 2;
  if (result.verdict === VERDICT.CLEAN) return 0;
  return 3;
}

/** SHF bits, re-exported so a caller does not need two imports to name one. */
export { SHF };
