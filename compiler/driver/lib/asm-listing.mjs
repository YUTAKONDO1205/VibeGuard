// A function's machine code as assembly text, and what one listing of it has that
// another does not.
//
// Used by wipe-observation.mjs to compare a unit with and without one statement.
// What counts as evidence of a clear is decided here: a call to a function that
// performs one, or inline stores of zero.

import { labelsReferenced, zeroWritesInLines } from '../../eval/repair-loop/tools/lib/asm-zero-writes.mjs';

// Functions that clear memory, by exact name: [index of the length, index of the
// byte or null]. The pointer is always the first argument.
export const CLEARS = new Map(Object.entries({
  memset: [2, 1], __memset_chk: [2, 1], wmemset: [2, 1], explicit_memset: [2, 1], memset_explicit: [2, 1], gnutls_memset: [2, 1], memset_s: [3, 2],
  bzero: [1, null], __bzero: [1, null], explicit_bzero: [1, null], __explicit_bzero_chk: [1, null], freezero: [1, null], memzero_explicit: [1, null],
  OPENSSL_cleanse: [1, null], sodium_memzero: [1, null], hydro_memzero: [1, null], crypto_wipe: [1, null], mbedtls_platform_zeroize: [1, null], mbedtls_zeroize: [1, null],
  SecureZeroMemory: [1, null], SecureZeroMemory2: [1, null], RtlSecureZeroMemory: [1, null], RtlZeroMemory: [1, null], ZeroMemory: [1, null],
}));
/** What the copies wipe-observation.mjs makes of a function add to its name. */
export const CLONE = /\.vg\d+/g;

// Functions that perform a clear when called, as an object file names them.
const CLEARING_SYMBOLS = new Set([
  ...CLEARS.keys(), '__asan_memset', '__msan_memset', '__hwasan_memset', '__tsan_memset',
  '__aeabi_memclr', '__aeabi_memclr4', '__aeabi_memclr8', '__aeabi_memset', '__aeabi_memset4', '__aeabi_memset8',
]);
const INDIRECT_CALL = /^(?:callq?|calll|jmp[ql]?)\s+\*|^(?:blr|blx)\s+r?\w+$|^br\s+x\d|^jalr\s|^jr\s+(?!ra)/;
const CALL = /^(?:callq?|calll|rep\w*|jmp[ql]?|blx?|blr|br?|tail|jalr?|jr?)\b/;
// How many instructions before a call can set the length it is given, and which can:
// those that load a constant. What is added to a register is an offset or the size of
// the frame. Where there is a delay slot the instruction after the call counts too.
const LENGTH_WITHIN = 8;
const LOADS_CONSTANT = /^(?:mov|push|li|ori|d?addi)/;
const DELAY_SLOT = /^(?:mips|sparc)/;
const DATA = /^\.(?:quad|xword|long|word|short|hword|byte|zero|ascii|asciz|[248]byte)\b/;
const LOCAL_LABEL = /\.L[\w.$]+/g;
// A name LLVM had to make unique, such as those of the counters of --coverage.
const NUMBERED = /(?<![\w$.])[A-Za-z_$][\w$]*\.\d+(?![\w$.])/g;
// What it calls the versions of a function that it makes for one argument each. Which
// is the first is not the same in every build.
const VERSIONS = /\.specialized\.\d+/g;

/**
 * Zero stores in AArch64 code: the zero register, and a vector register between
 * the `movi #0` that clears it and the next label, call or write to it.
 */
function zeroStoresAArch64(lines) {
  const width = { b: 1, h: 2, w: 4, x: 8, s: 4, d: 8, q: 16 };
  let zero = new Set();
  let bytes = 0;
  for (const raw of lines) {
    const line = raw.trim();
    const m = /^(\w+)\s+(.*)$/.exec(line);
    if (/^[^\s]+:/.test(raw) || /^blr?\s/.test(line)) { zero = new Set(); continue; }
    if (!m) continue;
    const [, op, rest] = m;
    const regs = rest.replace(/\[.*$/, '').split(',').map((r) => r.trim()).filter(Boolean);
    if (/^st(?:u?r[bh]?|n?p)$/.test(op)) {
      const isZero = (r) => /^[wx]zr$/.test(r) || (/^[bhsdq]\d+$/.test(r) && zero.has(r.slice(1)));
      const size = (r) => (op.endsWith('b') ? 1 : op.endsWith('h') ? 2 : width[r[0]]);
      if (regs.every(isZero)) bytes += regs.reduce((n, r) => n + size(r), 0);
      continue;
    }
    const to = /^[vbhsdqz](\d+)/.exec(regs[0] ?? '')?.[1];
    if (to === undefined) continue;
    if (op === 'movi' && /#0(?:x0+|0*)$/.test(rest)) zero.add(to); else zero.delete(to);
  }
  return bytes;
}

/** One assembly listing, by function. */
export class Listing {
  constructor(text, ir) {
    this.ir = ir;
    this.functions = new Map();
    this.constants = new Map();
    this.memo = new Map();
    this.refs = new Set(); // labels a table outside the code refers to
    const names = new Set();
    let open = null;
    let name = null;
    let constant = null;
    for (const l of text.split('\n')) {
      if (open) {
        // A part that has a section of its own has a size of its own, and ends nothing.
        if (/^\.Lfunc_end\d+:/.test(l) || (l.includes('.size') && /^\s*\.size\s+"?([^",\s]+)/.exec(l)?.[1] === name)) open = null; else open.push(l);
        continue;
      }
      const type = l.includes('.type') && /^\s*\.type\s+(?:"([^"]+)"|([^,\s]+))\s*,\s*[@%]function/.exec(l);
      if (type) { names.add(type[1] ?? type[2]); continue; }
      const label = /^(?:"([^"]+)"|([^\s:"#]+)):/.exec(l);
      if (label) {
        name = label[1] ?? label[2];
        constant = null;
        if (names.has(name)) { open = []; this.functions.set(name, open); } else if (name.startsWith('.LCPI')) { constant = []; this.constants.set(name, constant); }
        continue;
      }
      if (!DATA.test(l.trimStart())) { if (constant?.length) constant = null; continue; }
      if (constant) constant.push(l.trim().replace(/\s+/g, ' '));
      if (l.includes('.L')) for (const [ref] of l.matchAll(LOCAL_LABEL)) this.refs.add(ref);
    }
    // LLVM gives a static function that only an alias names the name of the alias.
    for (const [alias, to] of ir.aliases) {
      if (this.functions.has(to) || !this.functions.has(alias)) continue;
      for (const n of [...this.functions.keys()]) if (n === alias || (n.startsWith(`${alias}.`) && !ir.functions.has(n))) { this.functions.set(to + n.slice(alias.length), this.functions.get(n)); this.functions.delete(n); }
    }
    // A function can be there in parts alone: of `f`, only `f.specialized.1`, made
    // for the one argument it is called with.
    for (const n of [...this.functions.keys()]) {
      if (ir.functions.has(n)) continue;
      let at = n.lastIndexOf('.');
      while (at > 0 && !ir.functions.has(n.slice(0, at))) at = n.lastIndexOf('.', at - 1);
      if (at > 0 && !this.functions.has(n.slice(0, at))) this.functions.set(n.slice(0, at), []);
    }
    this.arch = /^(x86_64|i[3-6]86)/.test(ir.triple) ? 'x86' : /^(?:aarch64|arm64)/.test(ir.triple) ? 'aarch64' : null;
    const inline = this.clears('vgctl_control');
    this.reads = { inline: inline.bytes >= (inline.calls > 0 ? 32 : 64), call: this.clears('vgctl_control_call').calls > 0 };
    // On x86-64 a clear is read in either form once it is read in one of them.
    if (this.arch === 'x86' && this.reads.inline) this.reads.call = true;
    this.control = this.reads.inline || this.reads.call;
  }

  once(key, make) { if (!this.memo.has(key)) this.memo.set(key, make()); return this.memo.get(key); }

  /** The markers of wipe-observation.mjs in a function. */
  marks(symbol) { return this.once(`marks ${symbol}`, () => new Set(this.lines(symbol).flatMap((l) => [...l.matchAll(/VGW(\d+)\./g)].map((m) => Number(m[1]))))); }

  /** The markers in code that belongs to no function the IR has. */
  get strays() {
    return this.once('strays', () => {
      const known = (n) => { for (let at = n.length; at > 0; at = n.lastIndexOf('.', at - 1)) if (this.ir.functions.has(n.slice(0, at))) return true; return false; };
      return new Set([...this.functions.keys()].filter((n) => !known(n)).flatMap((n) => [...this.marks(n)]));
    });
  }

  /** The lines of a function, of the parts the compiler split off it, and of its versions, in the order of what is in them. */
  lines(symbol) {
    return this.once(`lines ${symbol}`, () => {
      const orderOf = (n) => {
        const version = /^.*\.specialized\.\d+/.exec(n)?.[0];
        return version === undefined ? n : (this.functions.get(version) ?? []).join('\n').replace(LOCAL_LABEL, '').replace(VERSIONS, '') + n.slice(version.length);
      };
      const parts = [...this.functions.keys()].filter((n) => n.startsWith(`${symbol}.`) && !this.ir.functions.has(n))
        .map((n) => [orderOf(n), n]).sort(([a], [b]) => (a < b ? -1 : Number(a > b))).map(([, n]) => n);
      return [symbol, ...parts].flatMap((n) => this.functions.get(n) ?? []);
    });
  }

  /**
   * The code as compared text: no directives, local labels numbered by first
   * appearance, a constant replaced by its bytes, a copied function under the
   * name of the original, and the number of a name the passes made up left out.
   */
  text(symbol) {
    return this.once(`text ${symbol}`, () => {
      const seen = new Map();
      const name = (l) => {
        if (l.startsWith('.LCPI') && this.constants.has(l)) return `{${this.constants.get(l).join(' ')}}`;
        if (!seen.has(l)) seen.set(l, `.L#${seen.size}`);
        return seen.get(l);
      };
      return this.lines(symbol).map((l) => l.trim().replace(/\s+/g, ' ')).filter((l) => (
        l !== '' && !/^\.L(?:tmp|func_)\w+:$/.test(l) && (l[0] !== '.' || DATA.test(l) || l.endsWith(':')) && !/^\W{1,2}(?:NO_)?APP$/.test(l)))
        .map((l) => l.replace(CLONE, '').replace(LOCAL_LABEL, name).replace(VERSIONS, '.specialized').replace(NUMBERED, (n) => (this.ir.functions.has(n) || this.ir.globals?.has(n) ? n : n.replace(/\d+$/, '#')))).join('\n');
    });
  }

  /** How many lines of a function name each symbol. */
  mentions(symbol, name) {
    return this.once(`mentions ${symbol}`, () => {
      const out = new Map();
      for (const l of this.lines(symbol)) {
        if (/^\s*\./.test(l) || !/^\s/.test(l)) continue;
        // A name is quoted when it has characters outside ASCII.
        for (const t of new Set(l.replace(CLONE, '').replace(VERSIONS, '').match(/(?<=")[^"]+(?=")|[A-Za-z_$][\w$.]*/g))) out.set(t, (out.get(t) ?? 0) + 1);
      }
      return out;
    }).get(name) ?? 0;
  }

  /**
   * Has this function anything on the stack but the registers its prologue saves,
   * which are its caller's? Any other use of the stack pointer counts: what the
   * function stores there or loads, an address it takes and hands on, an argument it
   * pushes, and more room than it takes to align the stack. So does thread-local
   * memory, where a sanitizer can put locals. Read in AT&T syntax on x86 only;
   * elsewhere the answer is yes.
   */
  usesStack(symbol) {
    if (this.arch !== 'x86') return true;
    const code = this.lines(symbol).map((l) => l.replace(/\s+#.*$/, '').trim()).filter((l) => l !== '' && !/^[.#]|^[^\s"]+:/.test(l));
    const saved = /^push[lq]\s+%(?:[re]?[ab]x|[re]bp|r1[2-5]|e[sd]i)$/;
    const first = code.findIndex((l) => !saved.test(l) && !/^endbr|^mov[lq]\s+%([er])sp, %\1bp$/.test(l));
    return first === -1 || code.slice(first).some((l) => (
      !/^(?:(?:sub|add)[lq]\s+\$-?(?:\d|1[0-5]), %[er]sp|mov[lq]\s+%([er])(?:sp, %\1bp|bp, %\1sp))$/.test(l)
      && /^(?:push|enter)|%[er]?spl?\b|\(%[er]bp\b|%[fg]s:|\[|OUTLINED_FUNCTION/.test(l)));
  }

  /** What in a function can perform a clear: calls that do, bytes of inline zero stores, indirect calls. */
  clears(symbol) {
    return this.once(`clears ${symbol}`, () => {
      const lines = this.lines(symbol);
      let bytes = 0;
      let error = null;
      let calls = [...CLEARING_SYMBOLS].reduce((n, s) => n + this.mentions(symbol, s), 0);
      if (this.arch === 'x86') {
        const refs = new Set([...this.refs, ...labelsReferenced(lines)]);
        // `rep stos` with a count that is not known clears an unknown amount, as a call does.
        let writes = [];
        try { writes = zeroWritesInLines(lines, { scope: 'function', externalRefs: refs }); } catch { error = 'the zero stores in the machine code of this function could not be read'; }
        for (const w of writes) if (w.bytes === null) calls += 1; else bytes += w.bytes;
      } else if (this.arch === 'aarch64') bytes = zeroStoresAArch64(lines);
      const [numbers, ops] = [new Map(), new Map()];
      const count = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
      let before = []; // the instructions since the last call or label
      this.text(symbol).split('\n').forEach((l, i, all) => {
        if (/^\.|:$/.test(l)) { before = []; return; }
        count(ops, l.split(' ')[0]);
        if (!CALL.test(l)) { before.push(l); return; }
        if (l.startsWith('rep') || INDIRECT_CALL.test(l) || l.match(/[A-Za-z_]\w*/g).some((t) => CLEARING_SYMBOLS.has(t))) {
          const setUp = [...before.slice(-LENGTH_WITHIN), ...(DELAY_SLOT.test(this.ir.triple) ? all.slice(i + 1, i + 2) : [])];
          for (const x of setUp) if (LOADS_CONSTANT.test(x)) for (const [, n] of x.matchAll(/(?<!\.L)[\s$#,](\d{2,})\b(?![(\]])/g)) count(numbers, Number(n));
        }
        before = [];
      });
      return { error, calls, bytes, numbers, ops, indirect: lines.filter((l) => INDIRECT_CALL.test(l.trim())).length };
    });
  }
}

/**
 * What a listing has over the one without the statement. The amounts decide, not
 * the text of a line: when the frame moves by eight bytes every `N(%rsp)` in the
 * body differs. `numbers` are the constants set up for a call that clears, its
 * length among them, and `ops` the instructions, by name.
 */
export function compareBodies(w, wo, symbol, s) {
  if (w.text(symbol) === wo.text(symbol)) return { same: true, calls: 0, bytes: 0, numbers: [], ops: new Map() };
  const a = w.clears(symbol);
  const b = wo.clears(symbol);
  const own = s.callee && !CLEARING_SYMBOLS.has(s.callee) ? w.mentions(symbol, s.callee) - wo.mentions(symbol, s.callee) : 0;
  const more = (x, y) => [...x].filter(([k, n]) => n > (y.get(k) ?? 0)).map(([k, n]) => [k, n - (y.get(k) ?? 0)]);
  if (a.error ?? b.error) return { error: a.error ?? b.error };
  return {
    same: false,
    calls: w.reads.call ? a.calls - b.calls + own + (s.indirect ? a.indirect - b.indirect : 0) : 0,
    bytes: w.reads.inline ? a.bytes - b.bytes : 0,
    numbers: more(a.numbers, b.numbers).map(([n]) => n),
    ops: new Map(more(a.ops, b.ops)),
  };
}

/** Is the call that clears all of it in the shipped code, whatever inline stores there are beside it where something reads the memory? */
export const hasItsCall = (gain, kept, s) => s.length !== null && gain.calls > 0 && gain.calls >= kept.calls && gain.numbers.includes(s.length);

/** Is a clear of a known length there from end to end? */
export const hasAllOf = (gain, s) => s.length !== null && (gain.bytes >= s.length || (gain.calls > 0 && gain.numbers.includes(s.length)));

/** Is there no part of a clear in a difference? Fewer zero bytes and one more call is a clear that became a call. */
export const hasNone = (gain) => gain.same || Math.max(gain.calls, gain.bytes) <= 0;

/** Has the shipped code as much of the clear as the code in which something reads the memory afterwards? */
export const asMuchAs = (gain, kept, s) => !hasNone(gain) && gain.calls >= kept.calls && gain.bytes >= kept.bytes
  && (s.length !== null ? gain.numbers.includes(s.length) || !kept.numbers.includes(s.length) : Math.max(0, ...gain.numbers) >= Math.max(0, ...kept.numbers));

/** Has the shipped code a call that clears less than the one there is when something reads the memory, or no call? */
export const isShorter = (gain, kept, s) => s.length !== null && gain.bytes < s.length && kept.calls > 0 && (gain.calls < kept.calls || gain.numbers.some((n) => n < s.length));

/** The same for a form whose zeros are not read: does the statement add every instruction it adds there? */
export const sameCodeAs = (gain, kept) => kept.ops.size > 0 && [...kept.ops].every(([op, n]) => (gain.ops.get(op) ?? 0) >= n);
