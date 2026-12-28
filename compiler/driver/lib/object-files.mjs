// The object formats a linker takes, told apart by their first bytes.
//
// Machine code runs no pass pipeline, but it can still bring one in: a compiler
// leaves the names of libraries in an object, from `#pragma comment(lib, "m")` or
// from a module, and the linker adds each of them to the link. So for every format
// this knows, it also says which libraries the object asks for.
//
// A file is one of these formats only when its header holds together. What does
// not, and every format that is not here, is null: not known.

const starts = (buf, bytes) => buf.length >= bytes.length && bytes.every((b, i) => buf[i] === b);

// Also the bound for a length read from a damaged file.
export const MAX_READ = 1 << 26;

const strings = (buf) => buf.toString('utf8').split('\0').filter(Boolean);
const NOTHING = () => [];

// ---------------------------------------------------------------------------
// ELF
// ---------------------------------------------------------------------------

const SHT_LLVM_DEPENDENT_LIBRARIES = 0x6fff4c04;

/** A section of this type holds the names, and lld adds each one to the link. */
function elfAsks(read) {
  const h = read(0, 64);
  if (h.length < 52) return [];
  const wide = h[4] === 2;
  const little = h[5] !== 2;
  const u16 = (b, at) => (little ? b.readUInt16LE(at) : b.readUInt16BE(at));
  const u32 = (b, at) => (little ? b.readUInt32LE(at) : b.readUInt32BE(at));
  const word = (b, at) => (wide ? Number(little ? b.readBigUInt64LE(at) : b.readBigUInt64BE(at)) : u32(b, at));
  // Only a relocatable object is asked: a shared one has been linked already.
  if (u16(h, 16) !== 1 || h.length < (wide ? 64 : 52)) return [];
  const tableAt = word(h, wide ? 40 : 32);
  const entry = u16(h, wide ? 58 : 46);
  if (tableAt === 0 || entry < (wide ? 64 : 40)) return [];
  // With too many sections for the header, the count is in the first section.
  const count = u16(h, wide ? 60 : 48) || word(read(tableAt, entry), wide ? 32 : 20);
  const table = read(tableAt, entry * count);
  const names = [];
  for (let at = 0; at + entry <= table.length; at += entry) {
    if (u32(table, at + 4) !== SHT_LLVM_DEPENDENT_LIBRARIES) continue;
    names.push(...strings(read(word(table, at + (wide ? 24 : 16)), word(table, at + (wide ? 32 : 20)))));
  }
  return names.map((name) => ({ name, form: 'dependent' }));
}

// ---------------------------------------------------------------------------
// COFF
// ---------------------------------------------------------------------------

// i386, ARM, x86-64, ARM64, ARM64EC and ARM64X. These two bytes are all the magic
// a COFF object has, so its section table has to fit in the file as well.
const COFF_MACHINES = new Set([0x014c, 0x01c4, 0x8664, 0xaa64, 0xa641, 0xa64e]);
const BIGOBJ = [0xc7, 0xa1, 0xba, 0xd1, 0xee, 0xba, 0xa9, 0x4b, 0xaf, 0x20, 0xfa, 0xf6, 0x6a, 0xa4, 0xdc, 0xb8];

function coff(read, size) {
  const h = read(0, 56);
  let sections;
  let table;
  if (starts(h, [0, 0, 0xff, 0xff])) {
    // An import, which names one symbol of a DLL, or an object with a wide header.
    if (h.length >= 20 && h.readUInt16LE(4) === 0) return COFF_MACHINES.has(h.readUInt16LE(6)) ? { asks: NOTHING } : null;
    if (h.length < 56 || !starts(h.subarray(12), BIGOBJ)) return null;
    sections = h.readUInt32LE(44);
    table = 56;
  } else {
    if (h.length < 20 || !COFF_MACHINES.has(h.readUInt16LE(0))) return null;
    sections = h.readUInt16LE(2);
    table = 20 + h.readUInt16LE(16);
  }
  if (table + sections * 40 > size) return null;
  return { asks: () => coffAsks(read, read(table, sections * 40)) };
}

/** The options in `.drectve`. Of those, only /DEFAULTLIB adds an input. */
function coffAsks(read, headers) {
  const names = [];
  for (let at = 0; at + 40 <= headers.length; at += 40) {
    if (headers.toString('latin1', at, at + 8) !== '.drectve') continue;
    const text = read(headers.readUInt32LE(at + 20), headers.readUInt32LE(at + 16)).toString('utf8');
    for (const [option] of text.matchAll(/(?:[^\s\0"]|"[^"]*(?:"|$))+/g)) {
      const lib = /^[-/]\??defaultlib:(.+)$/is.exec(option.replace(/"/g, ''));
      if (lib) names.push(lib[1]);
    }
  }
  return names.map((name) => ({ name, form: 'defaultlib' }));
}

/** A DLL or a program. ld.lld for MinGW links against a DLL directly. */
function pe(read) {
  const h = read(0, 64);
  return h.length === 64 && starts(read(h.readUInt32LE(60), 4), [0x50, 0x45, 0, 0]) ? { asks: NOTHING } : null;
}

// ---------------------------------------------------------------------------
// Mach-O
// ---------------------------------------------------------------------------

const MH_OBJECT = 1;
const LC_LINKER_OPTION = 0x2d;

/** A load command holds `-lNAME`, or `-framework` and a name. */
function machO(read) {
  const wide = read(0, 4)[0] === 0xcf;
  const h = read(0, wide ? 32 : 28);
  if (h.length < (wide ? 32 : 28)) return null;
  const count = h.readUInt32LE(16);
  const commands = read(h.length, h.readUInt32LE(20));
  const asks = [];
  let at = 0;
  for (let i = 0; i < count; i += 1) {
    if (at + 8 > commands.length) return null;
    const bytes = commands.readUInt32LE(at + 4);
    if (bytes < 8 || at + bytes > commands.length) return null;
    if (commands.readUInt32LE(at) === LC_LINKER_OPTION && h.readUInt32LE(12) === MH_OBJECT) {
      const [first = '', name] = strings(commands.subarray(at + 12, at + bytes));
      if (first.startsWith('-l')) asks.push({ name: first.slice(2), form: 'darwin' });
      else if (first === '-framework' && name !== undefined) asks.push({ name, form: 'framework' });
    }
    at += bytes;
  }
  return { asks: () => asks };
}

/** One file for several processors. A Java class starts with the same four bytes, and what it then seems to hold is none of these formats. */
function universal(read) {
  const count = read(0, 8).length === 8 ? read(4, 4).readUInt32BE(0) : 0;
  const table = read(8, 20 * count);
  if (count === 0 || table.length < 20 * count) return null;
  const slices = [];
  for (let at = 0; at < table.length; at += 20) slices.push({ offset: table.readUInt32BE(at + 8), size: table.readUInt32BE(at + 12) });
  return { asks: NOTHING, slices };
}

/**
 * What the `size` bytes behind `read(offset, length)` are: LLVM bitcode, machine
 * code, several such files in one, or null. `asks` reads the libraries it names.
 *
 * @returns {{bitcode?: true, asks: () => {name: string, form: string}[], slices?: {offset: number, size: number}[]} | null}
 */
export function identifyObject(read, size) {
  const head = read(0, 8);
  // Raw bitcode, and the wrapper Darwin-style producers put around it.
  if (starts(head, [0x42, 0x43, 0xc0, 0xde]) || starts(head, [0xde, 0xc0, 0x17, 0x0b])) return { bitcode: true, asks: NOTHING };
  if (starts(head, [0x7f, 0x45, 0x4c, 0x46])) return { asks: () => elfAsks(read) };
  // WebAssembly: neither a pragma nor a linker option in it adds a library (measured).
  if (starts(head, [0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0])) return { asks: NOTHING };
  if (starts(head, [0xcf, 0xfa, 0xed, 0xfe]) || starts(head, [0xce, 0xfa, 0xed, 0xfe])) return machO(read);
  if (starts(head, [0xca, 0xfe, 0xba, 0xbe])) return universal(read);
  if (starts(head, [0x4d, 0x5a])) return pe(read);
  return coff(read, size);
}
