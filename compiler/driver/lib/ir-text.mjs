// LLVM's textual IR, read by line, as clang writes it before any pass has run.
//
// Three questions are answered here for wipe-observation.mjs: what an instruction
// is, which instructions can run before another one, and which object a pointer
// points into. Everything works on the text, because nothing the driver may
// depend on can parse IR, and the caller edits the same text.
//
// Before any pass every variable of the source is an alloca that is stored to and
// loaded from. So a "slot" below is a pointer variable, and following a pointer
// means asking which stores to its slot reach the load.
//
// What cannot be followed is `unknown`. Nothing here guesses, and a line that is
// not in the expected form is an IrError where its meaning is needed.

const NAME = String.raw`(?:"[^"]*"|[-\w$.]+)`;
const LOCAL = String.raw`%${NAME}`;
const NAME_AT = new RegExp(`[%@]${NAME}`, 'y');
const LOCALS = new RegExp(LOCAL, 'g');
const RESULT = new RegExp(`^(${LOCAL}) = `);
const LABEL = new RegExp(`^(${NAME}):`);
const TARGETS = new RegExp(`label %(${NAME})`, 'g');
const LAST_VALUE = new RegExp(`([%@]${NAME}|[^\\s]+)$`);
const INSTRUCTION = new RegExp(`^(?:(${LOCAL}) = )?(?:(?:tail|musttail|notail) )?([a-z]+) ?(.*)$`);
const INCOMING = new RegExp(`\\[ (${LOCAL}|[^,\\s]+), ${LOCAL} \\]`, 'g');
const DEFINED = new RegExp(`@(${NAME})\\(`);
const GLOBAL = new RegExp(`^@(${NAME}) = (.*)$`);
const CALL_LINE = new RegExp(`\\b(?:call|invoke) .*?@(${NAME})\\(`);
const ADDRESS_USED = new RegExp(`\\bptr (?:\\w+ )*(@${NAME})(?![-\\w$.(])`, 'g');
const INDIRECT_LINE = new RegExp(`\\b(?:call|invoke) [^@(]*${LOCAL}\\(`);
const STORED_TO = new RegExp(`@(${NAME})`);
const MAX_DEPTH = 16;
// How deep a pointer to a function is followed, among how many values, and in how many
// steps for one question: with a call path each function on the way is asked again.
const MAX_GATHERING = 64;
const MAX_STEPS = 4096;
const NO_POINTER = /^(?:null|undef|poison)$/;

export class IrError extends Error {}

/** The bytes the IR writes as `\XX`, one character each, as in the assembly when it is read as latin1. */
const unescaped = (text) => (text.includes('\\') ? text.replace(/\\([0-9A-Fa-f]{2})/g, (_, x) => String.fromCharCode(parseInt(x, 16))) : text);
/** A symbol as the object file has it: without quotes and without the "do not mangle" mark. */
export const symbolOf = (token) => unescaped(token.replace(/^[@%]/, '').replace(/^"(.*)"$/, '$1').replace(/^\\01/, ''));
const bare = (value) => value.replace(/^[%@]/, '').replace(/^"(.*)"$/, '$1');
/** A global's name as the text spells it. */
export const globalToken = (symbol) => (/^[-\w$.]+$/.test(symbol) ? `@${symbol}` : `@"${symbol}"`);

// What a question has for an answer when it depends on who calls: {zero, other},
// is it so for some way in, and is it not for another. The names are those of the
// first such question, whether a byte is zero.
const YES = { zero: true, other: false };
const NO = { zero: false, other: true };
const eitherWay = (list) => ({ zero: list.some((x) => x.zero), other: list.length === 0 || list.some((x) => x.other) });

/** Allocation functions whose result holds nothing of the program's. Not realloc, which keeps the old contents. */
const FRESH_MEMORY = /^(?:malloc|calloc|valloc|pvalloc|memalign|aligned_alloc|_Zn[wa][mjy].*)$/;
const NEVER_WRITES = /^llvm\.(?:lifetime|dbg|objectsize|assume|expect|launder|strip|invariant|experimental\.noalias|prefetch|va_end|stacksave|stackrestore|donothing|trap)\b/;
const ONLY_READS = /\b(?:readnone|readonly|memory\((?:none|read|argmem: read)\))/;
const WRITES_TEXT = /^(?:__)?(?:w?mem(?:cpy|move|set)|st[rp]n?cpy|strn?cat)(?:_chk)?$/;
/** Library functions that are done with the memory they are given when they return, and write no other. */
const KEEPS_NO_ADDRESS = new RegExp(`^(?:${[
  '(?:__)?w?mem(?:p?cpy|move|set|cmp|r?chr|mem)(?:_chk)?', 'bcmp', 'bcopy', '(?:__|explicit_)?bzero', 'explicit_memset',
  '(?:__)?(?:st[rp]n?cpy|strn?cat|strl(?:cpy|cat))(?:_chk)?', 'str(?:n?len|n?(?:case)?cmp|r?chr|(?:case)?str|c?spn|pbrk|n?dup)',
  'f?(?:read|write)', 'p(?:read|write)', 'recv', 'send', 'getrandom', 'getentropy', 'arc4random_buf', '(?:__)?v?(?:[fd]|sn?)?printf(?:_chk)?', 'f?puts', 'perror',
].join('|')})$`);
/** An access that is there for something outside this code to see, or to have written: another thread, an interrupt. */
const SHARED = /^(?:atomic|volatile) /;
const COPIES = /^(?:llvm\.mem(?:cpy|move)\..*|(?:__)?mem(?:p?cpy|move|ccpy)(?:_chk)?)$/;
const COPIES_OR_SETS = /^(?:llvm\.mem(?:cpy|move|set)\..*|(?:__)?mem(?:cpy|move|set)(?:_chk)?)$/;
const RETURNS_ITS_ARGUMENT = /^(?:(?:__)?mem(?:set|cpy|move)(?:_chk)?|explicit_memset|memset_explicit|llvm\.(?:threadlocal\.address|(?:launder|strip)\.invariant\.group)\..*)$/;

/** `text` split on the commas outside brackets and quotes. */
function splitTop(text) {
  const out = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '"') { i = text.indexOf('"', i + 1); if (i === -1) break; } else if ('([{<'.includes(c)) depth += 1;
    else if (')]}>'.includes(c)) depth -= 1;
    else if (c === ',' && depth === 0) { out.push(text.slice(from, i).trim()); from = i + 1; }
  }
  const last = text.slice(from).trim();
  if (last !== '') out.push(last);
  return out;
}

/** {from, to} of a call that copies bytes from one place to another, or null. */
function copyOf(d) {
  if (d.op !== 'call' || d.args.length < 3) return null;
  if (d.callee === 'bcopy') return { from: d.args[0].value, to: d.args[1].value };
  return COPIES.test(d.callee ?? '') ? { from: d.args[1].value, to: d.args[0].value } : null;
}

/** The text inside the parenthesis at `at`, and the offset after it. */
function parenthesised(text, at) {
  let depth = 0;
  for (let i = at; i < text.length; i += 1) {
    if (text[i] === '"') { i = text.indexOf('"', i + 1); if (i === -1) break; } else if (text[i] === '(') depth += 1;
    else if (text[i] === ')') { depth -= 1; if (depth === 0) return { inside: text.slice(at + 1, i), end: i + 1 }; }
  }
  throw new IrError('an argument list that does not close');
}

/** `ptr noundef align 4 %x` -> {type, value}. A constant expression is kept whole as the value. */
function operand(text) {
  const expr = /\b(getelementptr|bitcast|addrspacecast|inttoptr)\b.*\)$/.exec(text);
  const value = expr ? text.slice(expr.index) : LAST_VALUE.exec(text)?.[1] ?? '';
  return { type: text.slice(0, text.length - value.length).trim(), value, text };
}

function decodeCall(rest) {
  const asm = /\basm (?:\w+ )*"[^"]*", "[^"]*"\(/.exec(rest);
  let at = asm ? asm.index + asm[0].length - 1 : -1;
  let callee = null;
  let depth = 0;
  for (let i = 0; at === -1 && i < rest.length; i += 1) {
    const c = rest[i];
    if ('([{<'.includes(c)) depth += 1;
    else if (')]}>'.includes(c)) depth -= 1;
    else if (c === '%' || c === '@') {
      NAME_AT.lastIndex = i;
      const m = NAME_AT.exec(rest);
      if (!m) continue;
      i += m[0].length - 1;
      if (depth === 0 && rest[i + 1] === '(') { callee = m[0]; at = i + 1; }
    }
  }
  if (at === -1) throw new IrError('a call whose callee is not in a form this reads');
  const { inside, end } = parenthesised(rest, at);
  return {
    op: 'call',
    asm: asm && /"([^"]*)"/.exec(asm[0])[1], // its text: what does not have any changes nothing
    clobbers: asm !== null && asm[0].includes('~{memory}'),
    callee: callee?.startsWith('@') ? symbolOf(callee) : null,
    through: callee?.startsWith('%') ? callee : null,
    type: rest.slice(0, at - (callee?.length ?? 0)).trim(),
    args: splitTop(inside).map(operand),
    after: rest.slice(end),
  };
}

function decodeText(text) {
  const m = INSTRUCTION.exec(text);
  if (!m) return { op: '?', result: null };
  const [, result = null, op, rest] = m;
  const plain = rest.replace(/^(?:(?:atomic|volatile|inbounds|nuw|nusw|inrange|inalloca|fast|nnan|ninf|nsz|arcp|contract|afn|reassoc|nneg|nsw|exact|disjoint) )+/, '');
  const parts = () => splitTop(plain);
  switch (op) {
    case 'call': case 'invoke': return { ...decodeCall(rest), result, invoke: op === 'invoke' };
    case 'store': {
      const [value, ptr] = parts().map(operand);
      return { op, result, value: value.value, type: value.type, ptr: ptr?.value ?? '', volatile: /^(?:atomic )?volatile /.test(rest), shared: SHARED.test(rest) };
    }
    case 'load': {
      const p = parts();
      return { op, result, type: p[0], ptr: operand(p[1] ?? '').value, volatile: /^(?:atomic )?volatile /.test(rest), shared: SHARED.test(rest) };
    }
    case 'alloca': {
      const [type, count] = parts();
      return { op, result, type, dynamic: /^i\d+ %/.test(count ?? '') };
    }
    case 'getelementptr': {
      const p = parts();
      return { op, result, type: p[0], base: operand(p[1] ?? '').value, indices: p.slice(2).filter((x) => /^i\d+ /.test(x)).map((x) => operand(x).value) };
    }
    case 'bitcast': case 'addrspacecast': case 'trunc': case 'zext': case 'sext': case 'inttoptr': case 'ptrtoint': {
      const from = operand(rest.replace(/ to .*$/, ''));
      return { op, result, base: from.value };
    }
    case 'shl': case 'lshr': case 'ashr': case 'and': return { op, result, base: operand(parts()[0] ?? '').value };
    case 'freeze': return { op, result, base: operand(plain).value };
    case 'phi': return { op, result, values: [...rest.matchAll(INCOMING)].map((x) => x[1]) };
    case 'select': return { op, result, values: parts().slice(1, 3).map((x) => operand(x).value) };
    case 'ret': return { op, result, value: rest.startsWith('void') ? null : operand(parts()[0] ?? '').value };
    default: return { op, result, text };
  }
}

/**
 * Roots, each object once. A pointer that moves on in a loop comes from one object
 * several ways, and the stack pointer of an interpreter from thousands of places
 * that are not known: they are one.
 */
function distinct(roots) {
  if (roots.length < 2) return roots;
  const objects = new Map();
  for (const r of roots) {
    const key = r.name || !r.of ? `${r.kind} ${r.name} ${r.vague}` : objects.size;
    if (!objects.has(key)) objects.set(key, { ...r, names: new Set() });
    for (const n of r.names) objects.get(key).names.add(n);
  }
  return [...objects.values()].map((r) => ({ ...r, names: [...r.names] }));
}

/** The types of arguments or parameters without their attributes, as one text. */
const shapeOf = (list) => list.map(({ type }) => /^(?:[[{<].*[\]}>]|\S+)/.exec(type)?.[0] ?? '').join(' ');

const fieldOf = (step) => /^([%{<].*) (\d+)$/.exec(step ?? '');
/** The step at which two ways into an object part at two different fields of one struct, or -1. */
function partsAt(a, b) {
  if (!a || !b) return -1;
  const k = a.findIndex((step, i) => step !== b[i]);
  const [x, y] = [fieldOf(a[k]), fieldOf(b[k])];
  return x !== null && y !== null && x[1] === y[1] ? k : -1;
}
const apart = (a, b) => partsAt(a, b) !== -1;

/** Do two ways into an object lead to different fields or elements? Null is a way that is not known. */
function areDistinct(a, b) {
  if (!a || !b) return false;
  for (let k = 0; k < Math.min(a.length, b.length); k += 1) {
    if (a[k] === b[k]) continue;
    const [x, y] = [a[k], b[k]].map((step) => /^(|.* )(%?[^ ]+)$/.exec(step));
    // From an element pointer arithmetic can go on to the next one.
    if (!x || !y || x[1] !== y[1] || [...a.slice(k), ...b.slice(k)].some((step) => step.startsWith('+'))) return false;
    if (/^\d+$/.test(x[2]) && /^\d+$/.test(y[2])) return true;
  }
  return false;
}

/** One spelling for the ways the IR reaches one address. */
export function addressKey(fn, value, depth = 0) {
  const k = fn.defs.get(value);
  const d = k === undefined || depth > 8 ? null : fn.at(k);
  if (d?.op === 'load') return `*${addressKey(fn, d.ptr, depth + 1)}`;
  if (d?.op === 'getelementptr') return `${addressKey(fn, d.base, depth + 1)}[${d.indices.map((x) => addressKey(fn, x, depth + 1)).join(' ')}]`;
  if (d?.op === 'zext' || d?.op === 'sext') return addressKey(fn, d.base, depth + 1);
  return value;
}

// A step is '+N' for pointer arithmetic, 'TYPE N' for an element or a field.
const isField = (step) => /^[%{<].* \d+$/.test(step);
const isVariable = (step) => step.split(/[ +]/).pop().startsWith('%');

/** The step to the element `more` after the one `step` leads to: to any of them, with '%' for its number, when that is not known. */
const movedOn = (step, more) => {
  const [, before, n] = /^(.* |\+|)(\S+)$/.exec(step);
  return `${before}${/^-?\d+$/.test(n) && /^-?\d+$/.test(more) ? Number(n) + Number(more) : '%'}`;
};

const below = (a, b) => a < b;
const above = (a, b) => a > b;
const HOLDS = { ne: (a, b) => a !== b, slt: below, ult: below, sgt: above, ugt: above, sle: (a, b) => a <= b, ule: (a, b) => a <= b, sge: (a, b) => a >= b, uge: (a, b) => a >= b };

/** One function definition. Its body is read when something asks for it. */
class IrFunction {
  constructor(module, symbol, header, start, end) {
    Object.assign(this, { module, symbol, header, start, end });
    const m = new RegExp(`^define (.*?)@${NAME}\\(`).exec(header);
    this.linkage = /\b(?:internal|private|available_externally|linkonce(?:_odr)?|weak(?:_odr)?)\b/.exec(m[1])?.[0] ?? 'external';
    const { inside, end: after } = parenthesised(header, m[0].length - 1);
    this.params = splitTop(inside).filter((p) => p !== '...').map((p) => {
      const o = operand(p);
      return { name: o.value, type: o.type, byval: /\bbyval\(/.test(p), pointer: /^ptr\b/.test(p) };
    });
    this.dbg = /!dbg (!\d+)/.exec(header.slice(after))?.[1] ?? null;
    this.memo = new Map();
  }

  #read() {
    if (this.insts) return;
    const { lines } = this.module;
    this.insts = [];
    this.blocks = [];
    const names = new Map();
    const open = (name) => { names.set(name, this.blocks.length); this.blocks.push({ first: this.insts.length, last: -1, succ: [], pred: [] }); };
    for (let i = this.start + 1; i < this.end; i += 1) {
      const l = lines[i];
      if (l === '' || l[0] === ';') continue;
      if (l[0] !== ' ') {
        const m = LABEL.exec(l);
        if (!m) throw new IrError('a line that is neither a label nor an instruction');
        open(bare(m[1]));
        continue;
      }
      if (this.blocks.length === 0) open('');
      const more = l[2] === ' ' || l[2] === ']';
      if (!more) this.insts.push({ line: i, last: i, text: l.slice(2), block: this.blocks.length - 1, decoded: null });
      else if (!l.trimStart().startsWith('#dbg_')) {
        const inst = this.insts[this.insts.length - 1];
        inst.text += ` ${l.trim()}`;
        inst.last = i;
      }
    }
    this.defs = new Map();
    this.insts.forEach((inst, i) => {
      const m = RESULT.exec(inst.text);
      if (m) this.defs.set(m[1], i);
      this.blocks[inst.block].last = i;
    });
    this.blocks.forEach((b, k) => {
      if (b.last === -1) throw new IrError('a block without instructions');
      for (const m of this.insts[b.last].text.matchAll(TARGETS)) {
        const to = names.get(bare(m[1]));
        if (to === undefined) throw new IrError('a branch to a label that is not there');
        if (!b.succ.includes(to)) { b.succ.push(to); this.blocks[to].pred.push(k); }
      }
    });
  }

  get body() { this.#read(); return this.insts; }

  at(i) {
    this.#read();
    this.insts[i].decoded ??= decodeText(this.insts[i].text);
    return this.insts[i].decoded;
  }

  /** `make`, once per key. `meanwhile` is the answer when making it asks for itself. */
  once(key, make, meanwhile) {
    if (!this.memo.has(key)) {
      if (meanwhile !== undefined) this.memo.set(key, meanwhile);
      this.memo.set(key, make());
    }
    return this.memo.get(key);
  }

  indexOfLine(line) { return this.once('lines', () => new Map(this.body.map((x, i) => [x.line, i]))).get(line) ?? -1; }

  /** The blocks control can get to from the end of block `from` without entering one `avoid` holds for. */
  reach(from, avoid = () => false) {
    this.#read();
    const seen = new Set();
    const work = [from];
    while (work.length > 0) for (const s of this.blocks[work.pop()].succ) if (!seen.has(s) && !avoid(s)) { seen.add(s); work.push(s); }
    return seen;
  }

  sameLoop(a, b) {
    const from = (x) => this.once(`reach ${x}`, () => this.reach(x));
    return from(a).has(b) && from(b).has(a);
  }

  /**
   * Visit what can run before instruction `from`, nearest first. `visit` returns
   * true to end that path. Returns whether a path reached the function's entry.
   */
  before(from, visit) {
    this.#read();
    const seen = new Set();
    const work = [];
    let entry = false;
    // Behind a loop that runs at least once is a round of it, and not what is before it.
    const behind = (p, b) => this.blocks[p].pred.length > 1 && this.runs(p) && !this.loopFrom(p).has(b);
    const walk = (b, i, after = false) => {
      for (let k = i; k >= this.blocks[b].first; k -= 1) if (visit(k)) return;
      if (b === 0) entry = true;
      for (const p of this.blocks[b].pred) {
        const next = behind(p, b) ? -p : p;
        if (!seen.has(next) && !(after && !this.loopFrom(b).has(p))) { seen.add(next); work.push(next); }
      }
    };
    walk(this.insts[from].block, from - 1);
    while (work.length > 0) { const b = work.pop(); walk(Math.abs(b), this.blocks[Math.abs(b)].last, b < 0); }
    return entry;
  }

  /** Is the loop that block `b` is the way into certain to run once, as `for (i = 0; i < 4; i++)` is? */
  runs(b) {
    return this.once(`runs ${b}`, () => {
      const { first, last, succ, pred } = this.blocks[b];
      const tested = /^br i1 (%\S+), /.exec(this.insts[last].text)?.[1];
      const [, how, value, limit] = /= icmp (\w+) \w+ (%\S+), (\d+)$/.exec(this.insts[this.defs.get(tested) ?? first].text.replace(/, !dbg.*$/, '')) ?? [];
      const slot = this.at(this.defs.get(value) ?? first).ptr;
      const variable = this.slots.get(slot);
      if (!HOLDS[how] || !variable || variable.other.length > 0) return false;
      const loop = this.loopFrom(b);
      return loop.has(succ[0]) && !loop.has(succ[1]) && pred.filter((p) => !loop.has(p)).every((p) => {
        for (let k = this.blocks[p].last; k >= this.blocks[p].first; k -= 1) {
          const d = this.at(k);
          if (variable.calls.includes(k)) return false;
          if (d.op === 'store' && d.ptr === slot) return /^\d+$/.test(d.value) && HOLDS[how](Number(d.value), Number(limit));
        }
        return false;
      });
    });
  }

  /** The blocks of the loop that block `b` is the way into; none when it is not one. */
  loopFrom(b) {
    return this.once(`loop from ${b}`, () => {
      const without = this.reach(0, (k) => k === b);
      const loop = new Set(this.blocks[b].pred.filter((p) => p !== 0 && !without.has(p)));
      for (const k of loop) if (k !== b) for (const p of this.blocks[k].pred) loop.add(p);
      return loop;
    });
  }

  /**
   * What every way on from instruction `from` comes to first. `look` says of an
   * instruction true when it is what is looked for, false when the way ends there.
   * A way that comes to a loop with one in it has met it: whether the loop runs at
   * all is not asked. 'always' when each way meets one, 'returns' when some leave
   * the function without, and null when one ends before, or can go round for ever.
   */
  meets(from, look) {
    this.#read();
    const [met, passed, seen, work] = [new Set(), new Set(), new Set(), []];
    let returns = false;
    const start = this.insts[from]?.block ?? 0;
    const inLoop = (b) => {
      const loop = this.loopFrom(b);
      if (loop.has(start)) return false;
      const found = [...loop].flatMap((k) => { const out = []; for (let j = this.blocks[k].first; j <= this.blocks[k].last; j += 1) out.push(look(j)); return out; });
      return found.includes(true) && !found.includes(false);
    };
    const walk = (b, i) => {
      for (let k = i; k <= this.blocks[b].last; k += 1) {
        const found = look(k);
        if (found === true) return met;
        if (found === false) return null;
        if (['ret', 'resume'].includes(this.at(k).op)) returns = true;
      }
      for (const s of this.blocks[b].succ) if (!seen.has(s)) { seen.add(s); work.push(s); }
      return passed;
    };
    // The block it starts in is come to again when it is in a loop.
    if (walk(start, from + 1) === null) return null;
    while (work.length > 0) {
      const b = work.pop();
      const to = inLoop(b) ? met : walk(b, this.blocks[b].first);
      if (to === null) return null;
      to.add(b);
    }
    const leaves = new Set([...passed].filter((b) => this.blocks[b].succ.length === 0 || this.blocks[b].succ.some((s) => met.has(s))));
    for (const b of leaves) for (const p of this.blocks[b].pred) if (passed.has(p)) leaves.add(p);
    if ([...passed].some((b) => !leaves.has(b))) return null;
    return returns ? 'returns' : 'always';
  }

  /** Is one of these lines on every way through the function? */
  alwaysRuns(lines) { return this.meets(-1, (i) => lines.includes(this.insts[i].line) || null) === 'always'; }

  /** The loops nothing leads out of, each as {blocks, entries}: the entries are the blocks it is come to by. */
  get endless() {
    return this.once('endless', () => {
      this.#read();
      const ending = new Set(this.blocks.flatMap((b, k) => (b.succ.length === 0 ? [k] : [])));
      for (const b of ending) for (const p of this.blocks[b].pred) ending.add(p);
      const out = [];
      const done = new Set();
      this.blocks.forEach((_, k) => {
        if (ending.has(k) || done.has(k)) return;
        const blocks = this.reach(k);
        if (!blocks.has(k) || [...blocks].some((b) => !this.reach(b).has(k))) return;
        for (const b of blocks) done.add(b);
        out.push({ blocks, entries: [...blocks].filter((b) => this.blocks[b].pred.some((p) => !blocks.has(p))) });
      });
      return out;
    });
  }

  /** Is block `b` reached only through the block of instruction `i`? */
  dominated(b, i) {
    const by = this.body[i].block;
    return by === 0 || by === b || !this.once(`past ${by}`, () => this.reach(0, (k) => k === by)).has(b);
  }

  /** The instructions that use each alloca's address directly: {stores, calls, other}. */
  get slots() {
    return this.once('slots', () => {
      const out = new Map();
      this.body.forEach((inst, i) => { if (this.at(i).op === 'alloca') out.set(this.at(i).result, { at: i, type: this.at(i).type, dynamic: this.at(i).dynamic, stores: [], calls: [], other: [] }); });
      this.body.forEach((inst, i) => {
        const d = this.at(i);
        if (d.op === 'call' && d.callee?.startsWith('llvm.dbg.')) return;
        for (const [name] of inst.text.matchAll(LOCALS)) {
          const s = out.get(name);
          if (!s || name === d.result) continue;
          if (d.op === 'store' && d.ptr === name && d.value !== name) s.stores.push(i);
          else if (d.op === 'load' && d.ptr === name) continue;
          else if (d.op === 'call') s.calls.push(i);
          else s.other.push(i);
        }
      });
      return out;
    });
  }

  /** Can control get from instruction `i` to instruction `to`? */
  comesTo(i, to) {
    const [a, b] = [this.body[i].block, this.body[to].block];
    return (a === b && i < to) || this.once(`reach ${a}`, () => this.reach(a)).has(b);
  }

  /** The value an address is a fixed number of steps from, and those steps, written as in IrModule. */
  place(value) {
    this.#read();
    const steps = [];
    let base = value;
    for (let k = 0; k < 32; k += 1) {
      const d = this.defs.has(base) ? this.at(this.defs.get(base)) : {};
      if (d.op === 'getelementptr') {
        const [first, ...rest] = d.indices;
        steps.unshift(...(first === '0' ? [] : [`+${first}`]), ...rest.map((x, n) => (n === 0 ? `${d.type} ${x}` : x)));
      } else if (!['bitcast', 'addrspacecast', 'freeze'].includes(d.op)) break;
      base = d.base;
    }
    return { base, steps };
  }

  /** The instructions that put the address of a variable where something else can use it afterwards. */
  givenAway(slot) {
    const { calls, other } = this.slots.get(slot);
    return this.once(`given away ${slot}`, () => [...other, ...calls].filter((i) => this.module.keeps(this, i, slot)), [...other, ...calls]);
  }

  /** Can `value` be the address of `slot`, once that was given away? Not one of another variable or a global, nor what the caller handed over. */
  #canPointTo(value, slot, depth = 0) {
    const { base } = this.place(value);
    if (base === slot) return true;
    if (!base.startsWith('%') || this.slots.has(base) || this.params.some((p) => p.name === base)) return false;
    const d = this.defs.has(base) && depth < 4 ? this.at(this.defs.get(base)) : {};
    if (d.op === 'phi' || d.op === 'select') return d.values.some((v) => this.#canPointTo(v, slot, depth + 1));
    if (d.op === 'call') return !FRESH_MEMORY.test(d.callee ?? '');
    if (d.op !== 'load' || !this.slots.has(d.ptr) || this.givenAway(d.ptr).length > 0) return true;
    return this.slots.get(d.ptr).stores.some((i) => this.#canPointTo(this.at(i).value, slot, depth + 1));
  }

  /** Can instruction `i` write to a variable without naming it? */
  #writesThrough(i, slot) {
    const d = this.at(i);
    if (d.op === 'store') return this.#canPointTo(d.ptr, slot);
    if (d.op !== 'call') return d.op === 'cmpxchg' || d.op === 'atomicrmw';
    if (d.asm === '' || NEVER_WRITES.test(d.callee ?? '')) return false;
    if (/^llvm\.mem/.test(d.callee ?? '')) return this.#canPointTo(d.args[0].value, slot);
    return !ONLY_READS.test(this.module.attributesOf(d.callee, d.after));
  }

  /**
   * The values a load of `slot` at `at` can see: [{value, at}], with value null, once,
   * for all that are not known. Once the address of the variable is somewhere else (a
   * reference, a closure, a function that was given it), what runs after that can
   * have changed it.
   */
  stored(slot, at) {
    const s = this.slots.get(slot);
    if (!s) return [{ value: null, at }];
    const out = [];
    const calls = new Set(s.calls);
    const stores = new Set(s.stores);
    const isElsewhere = this.givenAway(slot).some((i) => this.comesTo(i, at));
    let unknown = false;
    const look = (i) => {
      if (stores.has(i)) { out.push({ value: this.at(i).value, at: i }); return true; }
      if (calls.has(i)) {
        const { callee } = this.at(i);
        if (callee?.startsWith('llvm.lifetime.')) return callee.startsWith('llvm.lifetime.start');
      } else if (!isElsewhere || !this.#writesThrough(i, slot)) return false;
      if (!unknown) out.push({ value: null, at: i });
      unknown = true;
      return true;
    };
    const { block } = this.body[at];
    const { first } = this.blocks[block];
    for (let i = at - 1; i >= first; i -= 1) if (look(i)) return out;
    const enter = () => { this.before(first, look); return out; };
    // What comes into the block is the same for every load that nothing is stored before.
    return isElsewhere ? enter() : this.once(`stored ${slot} ${block}`, enter);
  }
}

/** The IR of one translation unit. */
export class IrModule {
  constructor(text) {
    this.lines = text.split('\n');
    this.functions = new Map();
    this.declared = new Map();
    this.globals = new Map();
    this.aliases = new Map();
    this.asm = []; // written outside of functions
    this.types = new Map(); // of the structs that have a name
    this.attributes = new Map();
    this.metadata = new Map();
    this.memo = {};
    this.gathering = { depth: 0, steps: 0 };
    const { lines } = this;
    for (let i = 0; i < lines.length; i += 1) {
      const l = lines[i];
      const c = l[0];
      if (c === '!') {
        const m = /^(!\d+) = (.*)$/.exec(l);
        if (m) this.metadata.set(m[1], m[2]);
      } else if (c === 'd' && l.startsWith('define ')) {
        const name = DEFINED.exec(l);
        const end = lines.indexOf('}', i);
        if (!name || end === -1) throw new IrError('a function definition that does not close');
        this.functions.set(symbolOf(name[1]), new IrFunction(this, symbolOf(name[1]), l, i, end));
        i = end;
      } else if (c === 'd' && l.startsWith('declare ')) {
        const name = DEFINED.exec(l);
        if (name) this.declared.set(symbolOf(name[1]), l);
      } else if (c === '@') {
        const m = GLOBAL.exec(l);
        if (!m) continue;
        const alias = /\balias\b.*@([^,\s]+)/.exec(m[2]);
        if (alias) this.aliases.set(symbolOf(m[1]), symbolOf(alias[1]));
        else this.globals.set(symbolOf(m[1]), m[2]);
      } else if (c === '%') {
        const m = /^(%(?:"[^"]*"|[-\w$.]+)) = type (.*)$/.exec(l);
        if (m) this.types.set(m[1], m[2]);
      } else if (c === 'm' && l.startsWith('module asm "')) {
        this.asm.push(unescaped(l.slice(12, l.lastIndexOf('"'))));
      } else if (c === 'a' && l.startsWith('attributes #')) {
        const m = /^attributes (#\d+) = \{(.*)\}/.exec(l);
        if (m) this.attributes.set(m[1], m[2]);
      }
    }
    for (const [name, to] of this.aliases) for (let next = to, k = 0; next !== undefined && k < 8; k += 1) { this.aliases.set(name, next); next = this.aliases.get(next); }
    if (!lines.some((l) => l.startsWith('target '))) throw new IrError('not a module');
    this.triple = /^target triple = "([^"]*)"/m.exec(text)?.[1] ?? '';
  }

  /** The function a call to `symbol` runs, when it is defined here. */
  defined(symbol) { return symbol === null ? null : this.functions.get(this.aliases.get(symbol) ?? symbol) ?? null; }

  /** The names that assembly outside of functions gives to symbols of this unit, [name, symbol]: `.symver f, name@V1` and `.set name, f`. */
  get namedInAsm() {
    return this.asm.join('\n').split(/[\n;]/).flatMap((l) => {
      const [, of, version] = /^\s*\.symver\s+([\w.$]+)\s*,\s*([\w.$]+)@/.exec(l) ?? [];
      const [, set, named, to] = /^\s*(?:\.(?:set|equ|equiv)\s+([\w.$]+)\s*,|([\w.$]+)\s*==?)\s*([\w.$]+)\s*$/.exec(l) ?? [];
      return of ? [[version, of]] : to ? [[set ?? named, to]] : [];
    });
  }

  /** The attributes of a function or of one call to it, as one text. */
  attributesOf(symbol, after = '') {
    const line = this.declared.get(symbol) ?? this.defined(symbol)?.header ?? '';
    const expand = (s) => s.replace(/#\d+/g, (g) => this.attributes.get(g) ?? '');
    return expand(line.slice(line.indexOf(')') + 1)) + expand(after);
  }

  // ---- calls ----------------------------------------------------------------

  /**
   * Calls between functions defined here: symbol -> [{fn, line}] by callee, and by
   * caller. A call through a pointer is one when the unit says where it points: the
   * optimiser makes a direct call of it, and may then delete it. The others are in
   * `open`, by caller, each as the types of its arguments.
   */
  get calls() {
    if (this.memo.calls) return this.memo.calls;
    const [to, from, open] = [new Map(), new Map(), new Map()];
    this.memo.calls = { to, from, open };
    const add = (fn, line, symbol) => {
      const callee = this.defined(symbol);
      if (!callee) return;
      if (!to.has(callee.symbol)) to.set(callee.symbol, []);
      to.get(callee.symbol).push({ fn, line });
      if (!from.has(fn.symbol)) from.set(fn.symbol, []);
      from.get(fn.symbol).push({ callee: callee.symbol, line });
    };
    const through = [];
    for (const fn of this.functions.values()) {
      for (let i = fn.start + 1; i < fn.end; i += 1) {
        const m = CALL_LINE.exec(this.lines[i]);
        if (m) add(fn, i, symbolOf(m[1])); else if (INDIRECT_LINE.test(this.lines[i])) through.push([fn, i]);
      }
    }
    for (const [fn, line] of through) {
      const i = fn.indexOfLine(line);
      const callee = this.calleeOf(fn, i);
      if (callee === null) open.set(fn.symbol, [...(open.get(fn.symbol) ?? []), shapeOf(fn.at(i).args)]);
      add(fn, line, callee);
    }
    return this.memo.calls;
  }

  /** The function a call runs, by name: the one it is written with, or the only one its pointer is given in this unit. Null when that is not known. */
  calleeOf(fn, i) {
    const [callee, second] = this.mayRun(fn, i);
    return second === undefined ? callee ?? null : null;
  }

  /** The functions a call can run, by name, with null among them for what this unit does not say: by the calls of `path`, or by any call when that is null. */
  mayRun(fn, i, path = null) {
    const { callee, through } = fn.at(i);
    if (callee !== null || through === null) return [callee];
    const names = this.#valuesOf(fn, through, i, path).filter(({ value }) => value === null || !NO_POINTER.test(value)).map(({ value }) => (value?.startsWith('@') ? symbolOf(value) : null));
    return [...new Set(names.map((s) => (s !== null && (this.defined(s) || this.declared.has(s)) ? s : null)))];
  }

  /**
   * What a pointer can be, followed through variables, parameters, structs and what a
   * function here returns: [{fn, value, at, path}], each a constant or the address an
   * instruction makes, with value null for what this unit does not say.
   */
  #valuesOf(fn, value, at, path) {
    const index = fn.params.findIndex((p) => p.name === value);
    const i = fn.body && fn.defs.get(value);
    const d = index !== -1 || i === undefined ? {} : fn.at(i);
    if (!value?.startsWith('%') || ['alloca', 'getelementptr'].includes(d.op)) return [{ fn, value, at, path }];
    return this.#gather(`values of ${value}`, fn, at, path, () => {
      const next = (f, v, k, p) => this.#valuesOf(f, v, k, p);
      if (index !== -1) return this.#above(fn, path, index, next).flat();
      if (d.op === 'phi' || d.op === 'select') return d.values.flatMap((v) => next(fn, v, i, path));
      if (d.op === 'load') return this.#loadedFrom(fn, d.ptr, i, [], path).flatMap((x) => next(x.fn, x.value, x.at, x.path));
      const callee = d.op === 'call' ? this.defined(this.calleeOf(fn, i)) : null;
      return (callee?.body ?? []).flatMap((_, k) => (callee.at(k).op === 'ret' ? next(callee, callee.at(k).value, k, path && [...path, { fn, line: fn.body[i].line }]) : []));
    });
  }

  /** The pointers that can be in memory at `steps` from where `ptr` points, in the same form. */
  #loadedFrom(fn, ptr, at, steps, path) {
    return this.#gather(`loaded from ${ptr} ${at} ${steps}`, fn, at, path, () => this.#valuesOf(fn, ptr, at, path).flatMap((x) => {
      const unknown = [{ ...x, value: null }];
      if (x.value === null) return unknown;
      if (/^@(?:"[^"]*"|[-\w$.]+)$/.test(x.value)) {
        const name = symbolOf(x.value);
        const text = this.globals.get(name) ?? '';
        const first = this.#pointersIn(splitTop(text)[0] ?? '', steps).map((value) => ({ ...x, value }));
        return /^(?:\w+ )*constant /.test(text) || (/^(?:internal|private) /.test(text) && !this.#storedTo.has(name)) ? first : [...first, ...unknown];
      }
      const d = x.value.startsWith('%') ? x.fn.at(x.fn.defs.get(x.value)) : this.constantAddress(x.value);
      if (d.op === 'getelementptr') {
        const [first, ...rest] = d.indices.map((n) => String(this.constantAt(x.fn, n, x.at, x.path) ?? n));
        const on = rest.map((n, k) => (k === 0 ? `${d.type} ${n}` : n));
        if (first !== '0') on.unshift(`+${first}`);
        // A pointer that is moved on is to another element of the array it was into.
        const moved = steps[0]?.startsWith('+') && on.length > 0;
        if ((moved && isField(on[on.length - 1])) || (first !== '0' && d.type === 'i8')) return unknown;
        return this.#loadedFrom(x.fn, d.base, x.at, moved ? [...on.slice(0, -1), movedOn(on[on.length - 1], steps[0].slice(1)), ...steps.slice(1)] : [...on, ...steps], x.path);
      }
      if (d.op !== 'alloca') return unknown;
      if (d.type === 'ptr') return steps.length === 0 ? x.fn.stored(x.value, x.at).map((s) => ({ ...x, ...s })) : unknown;
      return this.#keptAt(x.fn, x.value, steps).map((k) => ({ ...x, value: k.value, at: k.at }));
    }));
  }

  /** What `find` finds, each once: asked once, unknown while it asks for itself, and when there is nothing or more than anyone can tell apart. */
  #gather(key, fn, at, path, find) {
    const unknown = [{ fn, value: null, at, path }];
    const { gathering } = this;
    if (gathering.depth === 0) gathering.steps = 0;
    if (gathering.depth > MAX_GATHERING || gathering.steps > MAX_STEPS) return unknown;
    gathering.depth += 1;
    gathering.steps += 1;
    try {
      return fn.once(`${key} ${path === null ? 'any' : path.map((c) => `${c.fn.symbol} ${c.line}`)}`, () => {
        const all = new Map(find().map((x) => [`${x.fn.symbol} ${x.value} ${x.at}`, x]));
        return all.size === 0 || all.size > MAX_GATHERING ? unknown : [...all.values()];
      }, unknown);
    } finally { gathering.depth -= 1; }
  }

  /** The pointers at `steps` in an initialiser, `TYPE VALUE`: the first in what is there when the steps end before, and all when it is not known which element is asked for. */
  #pointersIn(text, [step = '0', ...rest]) {
    const name = /\bptr (@\S+|null)$/.exec(text);
    if (name && !/[}\]>]$/.test(text)) return [name[1]];
    let depth = 0;
    let i = text.length - 1;
    for (; i >= 0; i -= 1) {
      if (text[i] === '"') i = text.lastIndexOf('"', i - 1);
      else if (')]}>'.includes(text[i])) depth += 1;
      else if ('([{<'.includes(text[i])) { depth -= 1; if (depth === 0) break; }
    }
    if (i < 0 || !/[}\]>]$/.test(text)) return [null];
    // The address of an array is that of its first element.
    if (text[i] === '[' && isField(step)) return this.#pointersIn(text, ['0', step, ...rest]);
    const inside = splitTop(text.slice(i + 1, -1).replace(/^\{(.*)\}$/s, '$1'));
    const n = Number(step.split(/[ +]/).pop());
    const isElement = step.startsWith('+') || Number.isNaN(n);
    const asked = isElement && text[i] !== '[' ? [undefined] : Number.isNaN(n) ? inside : [inside[n]];
    return asked.flatMap((x) => (x === undefined ? [null] : this.#pointersIn(x, rest)));
  }

  /** The globals some instruction here stores to. */
  get #storedTo() {
    this.memo.storedTo ??= new Set(this.lines.filter((l) => l.startsWith('  store ')).map((l) => STORED_TO.exec(l.slice(l.lastIndexOf(', ptr ')))?.[1]).filter(Boolean).map(symbolOf));
    return this.memo.storedTo;
  }

  /** An address in a global, as the step from it that it is. The first element of an array has the global's own name. */
  constantAddress(text) {
    const m = /^getelementptr (?:inbounds |nuw |nusw )*\((\[[^\]]*\]|\S+), ptr (@[^,]+), (.*)\)$/.exec(text);
    if (m) return { op: 'getelementptr', type: m[1], base: m[2], indices: m[3].split(', ').map((x) => x.replace(/^i\d+ /, '')) };
    const array = /\bglobal (\[\d+ x i\d+\])/.exec(this.globals.get(symbolOf(text)) ?? '');
    return array ? { op: 'getelementptr', type: array[1], base: text, indices: ['0', '0'] } : { op: '?' };
  }

  /** What `look` says of argument `index` where `fn` is called: by the last call of `path`, or by every caller here when that is null. */
  #above(fn, path, index, look) {
    return (path === null ? this.callersOf(fn.symbol) : path.slice(-1))
      .map((c) => { const i = c.fn.indexOfLine(c.line); return look(c.fn, c.fn.at(i).args[index]?.value ?? null, i, path === null ? null : path.slice(0, -1)); });
  }

  /**
   * Is instruction `i` a call that never comes back: by its attributes, or because
   * the function it runs has no way to a return? An `unreachable` is no sign of one:
   * clang writes none after a trap, and one of its own where the source says so.
   */
  isLast(fn, i) {
    const d = fn.at(i);
    if (d.op !== 'call' || d.invoke) return false;
    if (/\bnoreturn\b/.test(this.attributesOf(d.callee, d.after))) return true;
    const callee = this.defined(this.calleeOf(fn, i));
    // Another definition of a weak function can be the one that runs.
    return callee !== null && !/^(?:weak|linkonce)$/.test(callee.linkage) && this.#neverReturns(callee);
  }

  #neverReturns(fn) {
    return fn.once('never returns', () => {
      let ends = fn.body.length > 0 && fn.endless.length > 0;
      const work = [0];
      for (const seen = new Set(work); work.length > 0;) {
        const { first, last, succ } = fn.blocks[work.pop()];
        let k = first;
        while (k <= last && !this.isLast(fn, k)) k += 1;
        const { op } = fn.at(last);
        if (k > last && op === 'ret') return false;
        if (k <= last || op === 'resume') { ends = true; continue; }
        for (const s of succ) if (!seen.has(s)) { seen.add(s); work.push(s); }
      }
      return ends;
    }, false);
  }

  /** Compute `make()` once for this module, and keep it by name. */
  once(key, make) {
    this.memo.kept ??= new Map();
    if (!this.memo.kept.has(key)) this.memo.kept.set(key, make());
    return this.memo.kept.get(key);
  }

  callersOf(symbol) { return this.calls.to.get(symbol) ?? []; }

  /** Every name a function defined here has. */
  symbolsOf(symbol) {
    this.memo.symbols ??= new Map();
    if (!this.memo.symbols.has(symbol)) this.memo.symbols.set(symbol, [symbol, ...[...this.aliases].filter(([, to]) => to === symbol).map(([from]) => from)]);
    return this.memo.symbols.get(symbol);
  }

  /**
   * The ways control gets from function `from` to function `to` by calls: lists of
   * {fn, line}, outermost call first. At most `limit`, and `limit`
   * itself means there may be more.
   */
  paths(from, to, limit = 64) {
    if (from === to) return [[]];
    const reaching = new Set([to]);
    for (const f of reaching) for (const c of this.callersOf(f)) reaching.add(c.fn.symbol);
    const out = [];
    const go = (symbol, path) => {
      for (const c of this.calls.from.get(symbol) ?? []) {
        if (out.length >= limit) return;
        if (!reaching.has(c.callee) || path.length >= 8 || c.callee === from || path.some((p) => p.fn.symbol === c.callee)) continue;
        const next = [...path, { fn: this.functions.get(symbol), line: c.line }];
        if (c.callee === to) out.push(next); else go(c.callee, next);
      }
    };
    if (reaching.has(from)) go(from, []);
    return out;
  }

  /** Every function that calls lead to from `symbols`, those included. */
  closure(symbols) {
    const out = new Set(symbols);
    for (const s of out) for (const c of this.calls.from.get(s) ?? []) out.add(c.callee);
    return out;
  }

  /** The same with every function that a call through a pointer could lead to: one whose address is used, and that takes such arguments. */
  widestClosure(symbols) {
    const out = this.closure(symbols);
    for (const s of out) {
      for (const shape of this.calls.open.get(s) ?? []) for (const f of this.#used) if (shapeOf(this.functions.get(f).params) === shape) out.add(f);
      for (const c of this.calls.from.get(s) ?? []) out.add(c.callee);
    }
    return out;
  }

  /** The names whose address is used other than to call them. */
  get addressed() {
    this.memo.addressed ??= new Set(this.lines.flatMap((l) => (/^(?:define|declare) /.test(l) ? [] : [...l.matchAll(ADDRESS_USED)].map((m) => symbolOf(m[1])))));
    return this.memo.addressed;
  }

  /** The functions defined here that are among them. */
  get #used() {
    this.memo.used ??= new Set([...this.addressed].map((s) => this.defined(s)?.symbol).filter(Boolean));
    return this.memo.used;
  }

  // ---- where a value comes from ----------------------------------------------

  /**
   * What a pointer points into: [{kind, names, ...}], one per way it can have
   * been set. `kind` is alloca, alloc (a fresh allocation), global, param, memory
   * (a pointer that was itself loaded from memory) or unknown. `names` are the
   * names it goes through: variables, struct fields, the function it came from. `of`,
   * where a function returned it, is what that function was given first.
   */
  roots(fn, value, at, depth = 0, seen = null) {
    if (seen === null) return fn.once(`roots ${value} ${depth}`, () => this.roots(fn, value, at, depth, new Set()));
    const unknown = (names = []) => [{ kind: 'unknown', names }];
    if (value === null || depth > MAX_DEPTH) return unknown();
    if (NO_POINTER.test(value)) return [];
    const global = /@("[^"]*"|[-\w$.]+)/.exec(value);
    if (global && !value.startsWith('%')) return [{ kind: 'global', name: symbolOf(global[1]), names: [bare(global[0]).replace(/\.\d+$/, '').split('.').pop()] }];
    if (!value.startsWith('%')) return unknown();
    const index = fn.params.findIndex((p) => p.name === value);
    if (index !== -1) return [{ kind: 'param', index, byval: fn.params[index].byval, name: value, names: [bare(value)] }];
    if (seen.has(value)) return [];
    seen.add(value);
    const i = fn.body && fn.defs.get(value);
    if (i === undefined) return unknown();
    const d = fn.at(i);
    const own = /^%\d+$/.test(value) ? [] : [bare(value)]; // a number is no name
    const through = (v, from, extra = []) => this.roots(fn, v, from, depth + 1, seen).map((r) => ({ ...r, names: [...own, ...extra, ...r.names] }));
    switch (d.op) {
      case 'alloca': return [{ kind: 'alloca', name: value, at: i, names: [bare(value)] }];
      case 'getelementptr': case 'bitcast': case 'addrspacecast': case 'freeze': return through(d.base, i);
      case 'phi': case 'select': return distinct(d.values.flatMap((v) => through(v, i)));
      case 'load': {
        if (fn.slots.has(d.ptr)) return distinct(fn.stored(d.ptr, i).flatMap((s) => (s.value === null ? unknown([bare(d.ptr)]) : depth < MAX_DEPTH && seen.has(s.value) ? [] : through(s.value, s.at, [bare(d.ptr)]))));
        const container = this.roots(fn, d.ptr, i, depth + 1, seen);
        const names = container.flatMap((r) => r.names);
        if (!container.some((r) => r.kind === 'alloca')) return [{ kind: 'memory', name: value, names, from: { ptr: d.ptr, at: i } }];
        // A pointer kept in a local struct: whichever this function put there.
        const kept = container.length === 1 ? this.#keptIn(fn, d.ptr, container[0].name) : [];
        return kept.length > 0 ? distinct(kept.flatMap((k) => (k.value === null ? [{ kind: 'unknown', name: value, names }] : through(k.value, k.at, names)))) : [{ kind: 'unknown', name: value, names }];
      }
      case 'call': {
        const name = this.calleeOf(fn, i);
        if (name === null) return [{ kind: 'unknown', name: value, names: [] }];
        if (FRESH_MEMORY.test(name)) return [{ kind: 'alloc', name: value, at: i, names: [] }];
        if (RETURNS_ITS_ARGUMENT.test(name) && d.args[0]) return through(d.args[0].value, i);
        const callee = this.defined(name);
        if (!callee) return [{ kind: 'unknown', name: value, names: [name] }];
        // What `key.data()` returns is of `key`, wherever it points.
        const of = this.roots(fn, d.args[0]?.value ?? null, i, depth + 1, new Set(seen));
        return distinct(callee.body.flatMap((_, k) => {
          const r = callee.at(k);
          if (r.op !== 'ret' || r.value === null) return [];
          return this.roots(callee, r.value, k, depth + 1).flatMap((x) => (x.kind === 'param' && d.args[x.index] ? through(d.args[x.index].value, i) : [{ kind: 'unknown', names: [name, ...x.names], of, vague: x.kind === 'unknown' && (x.vague ?? !x.of) }]));
        }));
      }
      default: return unknown();
    }
  }

  /**
   * The pointers that can be where `ptr` points in `object`, a local struct or array:
   * [{value, at}], with value null for one that is not known. A copy has what the
   * original has. Once a function is given the address, anything can be there.
   */
  #keptIn(fn, ptr, object) {
    const { base, steps } = fn.place(ptr);
    return fn.slots.has(base) ? this.#keptAt(fn, base, steps) : this.#keptAt(fn, object, null);
  }

  /** The same at `steps` in a variable. */
  #keptAt(fn, of, steps, copies = 0) {
    const kept = fn.once('kept', () => {
      const out = [];
      fn.body.forEach((_, i) => {
        const d = fn.at(i);
        const put = (to, more) => { const { base, steps } = fn.place(to); if (fn.slots.has(base)) out.push({ of: base, steps, at: i, value: null, ...more }); };
        const giveAway = (value) => put(value, { steps: null });
        if (d.op === 'store') {
          giveAway(d.value);
          put(d.ptr, d.type === 'ptr' ? { value: d.value } : {});
        } else if (d.op === 'call' && /^llvm\.mem(?:cpy|move)\./.test(d.callee ?? '')) {
          const { base, steps } = fn.place(d.args[1].value);
          if (fn.slots.has(base)) put(d.args[0].value, { copyOf: base, from: steps });
          else if (!base.startsWith('@') || /\bptr @/.test(this.globals.get(symbolOf(base)) ?? 'ptr @')) put(d.args[0].value, {});
        } else if (d.op === 'call') {
          if (d.asm !== '' && !d.callee?.startsWith('llvm.')) for (const x of d.args) giveAway(x.value);
        } else if (!['load', 'getelementptr', 'bitcast', 'addrspacecast', 'freeze', 'icmp', 'alloca', 'ret', 'br'].includes(d.op)) {
          for (const [v] of fn.body[i].text.matchAll(LOCALS)) if (v !== d.result) giveAway(v);
        }
      });
      return out;
    });
    return kept.filter((k) => k.of === of && !areDistinct(k.steps, steps)).flatMap((k) => {
      if (!k.copyOf) return [k];
      if (copies > 4) return [{ value: null, at: k.at }];
      return this.#keptAt(fn, k.copyOf, steps && k.steps?.every((step, n) => step === steps[n]) ? [...k.from, ...steps.slice(k.steps.length)] : null, copies + 1);
    });
  }

  /**
   * Does the memory a pointer points to live on after the outermost function of
   * the calls `path`? What a parameter points to does, and so does what is found
   * through memory that does, unless a function of `within` puts the address of a
   * local there.
   */
  outlives(fn, value, at, path, within, seen = new Set()) {
    const key = `${fn.symbol} ${value}`;
    if (seen.has(key)) return true; // `p = p->next` in a loop: what the other ways there say decides
    seen.add(key);
    const roots = this.roots(fn, value, at);
    return roots.length > 0 && roots.every((r) => {
      if (r.kind === 'global') return !this.isStaticScalar(r);
      if (r.kind === 'memory') return this.outlives(fn, r.from.ptr, r.from.at, path, within, seen) && ![...within].some((f) => this.lendsLocals(this.functions.get(f)));
      if (r.kind !== 'param' || r.byval) return false;
      const site = path[path.length - 1];
      if (!site) return true;
      const i = site.fn.indexOfLine(site.line);
      return this.outlives(site.fn, site.fn.at(i).args[r.index]?.value ?? null, i, path.slice(0, -1), within, seen);
    });
  }

  /** A static variable of a simple type. LLVM makes a local of one that a single function uses. */
  isStaticScalar(root) { return root.kind === 'global' && /\binternal (?:\w+ )*global (?:i\d+|ptr|float|double)\b/.test(this.globals.get(root.name) ?? ''); }

  /** Does a function put the address of a local of its own in memory, itself or by a function it hands it to, such as a setter or a constructor? */
  lendsLocals(fn) { return fn.once('lends', () => [...fn.slots].some(([name, s]) => (s.calls.length > 0 || s.other.length > 0) && this.lends(fn, name))); }

  /**
   * Is an integer value always zero for some way into the function, and is it
   * something else for another? {zero, other}. A parameter is what its callers
   * here pass: those of `path` when one is given.
   */
  zeroness(fn, value, at, path = null, depth = 0) {
    // Of several values one variable can have, all have to be zero.
    const all = (list) => ({ zero: list.length > 0 && list.every((x) => x.zero), other: list.length === 0 || list.some((x) => x.other) });
    // Through every caller the question fans out, and most ways ask it again. The
    // answer is kept, so it must not depend on how deep it was asked.
    const ask = (f, key, p, make) => (p === null ? f.once(key, make, NO) : make());
    const deeper = (p, n) => (p === null ? 0 : n + 1);
    if (value === null || depth > MAX_DEPTH) return NO;
    if (!value.startsWith('%')) return /^(?:0|0\.0+e\+00|zeroinitializer)$/.test(value) ? YES : NO;
    const index = fn.params.findIndex((p) => p.name === value);
    if (index !== -1) return ask(fn, `zero ${value}`, path, () => eitherWay(this.#above(fn, path, index, (f, v, i, p) => this.zeroness(f, v, i, p, deeper(path, depth)))));
    const i = fn.body && fn.defs.get(value);
    if (i === undefined) return NO;
    const d = fn.at(i);
    if (['trunc', 'zext', 'sext', 'freeze', 'bitcast', 'shl', 'lshr', 'ashr', 'and'].includes(d.op)) return this.zeroness(fn, d.base, i, path, depth + 1);
    if (d.op === 'call') {
      const callee = this.defined(this.calleeOf(fn, i));
      if (callee === null) return NO;
      const inside = path === null ? null : [...path, { fn, line: fn.body[i].line }];
      return ask(fn, `zero of ${i}`, path, () => all(callee.body.flatMap((_, k) => (callee.at(k).op === 'ret' ? [this.zeroness(callee, callee.at(k).value, k, inside, deeper(path, depth))] : []))));
    }
    if (d.op !== 'load') return NO;
    const read = (f, ptr, k, p, n) => (ptr === null || n > MAX_DEPTH ? NO : ask(f, `zero at ${ptr} ${k}`, p, () => {
      if (f.slots.has(ptr)) return all(f.stored(ptr, k).map((s) => this.zeroness(f, s.value, s.at, p, deeper(p, n))));
      return all(this.roots(f, ptr, k).map((r) => {
        if (r.kind === 'alloca') return read(f, r.name, k, p, deeper(p, n));
        if (r.kind === 'global') return this.isZeroConstant(r.name) ? YES : NO;
        if (r.kind !== 'param') return NO;
        return eitherWay(this.#above(f, p, r.index, (up, v, i, q) => read(up, v, i, q, deeper(p, n))));
      }));
    }));
    return read(fn, d.ptr, i, path, deeper(path, depth));
  }

  /** The number a value is for every call that leads here, those of `path` when one is given, or null. */
  constantAt(fn, value, at, path = null, depth = 0) {
    if (/^\d+$/.test(value ?? '')) return Number(value);
    if (!value?.startsWith('%') || depth > 8) return null;
    const one = (list) => (new Set(list).size === 1 ? list[0] : null);
    const index = fn.params.findIndex((p) => p.name === value);
    if (index !== -1) return one(this.#above(fn, path, index, (f, v, i, p) => this.constantAt(f, v, i, p, depth + 1)));
    const i = fn.body && fn.defs.get(value);
    const d = i === undefined ? {} : fn.at(i);
    if (['trunc', 'zext', 'sext', 'freeze'].includes(d.op)) return this.constantAt(fn, d.base, i, path, depth + 1);
    return d.op === 'load' && fn.slots.has(d.ptr) ? one(fn.stored(d.ptr, i).map((s) => this.constantAt(fn, s.value, s.at, path, depth + 1))) : null;
  }

  /**
   * The same question about all of the memory `value` points to, the source of a
   * copy, or, with `part`, about an array in it: `s = (struct s){ .fd = -1 };`
   * clears the key in `s`.
   */
  zerosAt(fn, value, at, path = null, part = false, depth = 0) {
    const [root, second] = depth > 4 ? [] : this.roots(fn, value, at);
    if (!root || second) return NO;
    if (root.kind === 'param' && !root.byval) return eitherWay(this.#above(fn, path, root.index, (f, v, i, p) => this.zerosAt(f, v, i, p, part, depth + 1)));
    if (root.kind === 'global') return (part ? this.#hasZeroPart(root.name) : this.isZeroConstant(root.name)) ? YES : NO;
    return root.kind === 'alloca' && (part ? this.#setsUp(fn, root.name) === 'zeros' : this.holdsOnlyZeros(fn, root.name)) ? YES : NO;
  }

  /**
   * How a function sets up an object, itself or by one it calls: 'zeros' when it
   * clears eight bytes or more and otherwise stores single values to its fields,
   * 'values' without such a clear, and null when it does anything else to it.
   */
  #setsUp(fn, name, depth = 0) {
    return fn.once(`sets up ${name}`, () => {
      const { into, holders } = this.#pointersInto(fn, name);
      let zeros = false;
      const plain = fn.body.every((_, i) => {
        const d = fn.at(i);
        if (d.op === 'store' && into.has(d.ptr) && d.value === '0') { zeros ||= this.#movesInLoop(fn, d.ptr, i); return true; }
        if (d.op === 'store' && into.has(d.ptr)) return !into.has(d.value) && !(into.get(d.ptr) ?? ['+%']).some((step) => /^\[|^\+/.test(step));
        if (d.op === 'call' && into.has(d.args[0]?.value) && /^llvm\.mem(?:set|cpy|move)\./.test(d.callee ?? '')) {
          const zero = d.callee.startsWith('llvm.memset') ? d.args[1].value === '0' : this.roots(fn, d.args[1].value, i).every((r) => r.kind === 'global' && (this.isZeroConstant(r.name) || this.#hasZeroPart(r.name)));
          zeros ||= zero && Number(d.args[2].value) >= 8;
          return zero;
        }
        if (this.#onlyReads(fn, i, name, 0)) return true;
        const callee = d.op === 'call' && depth < 4 && !holders.has(d.args[0]?.value) ? this.defined(d.callee) : null;
        if (!callee) return false;
        return d.args.every((x, k) => {
          if (!into.has(x.value)) return true;
          const made = callee.params[k] ? this.#setsUp(callee, callee.params[k].name, depth + 1) : null;
          zeros ||= made === 'zeros';
          return made !== null;
        });
      });
      return plain ? (zeros ? 'zeros' : 'values') : null;
    }, null);
  }

  /**
   * The same question about where a store goes: is it another place each time round
   * a loop, of this function or of one that calls it?
   */
  moves(fn, ptr, at, path = null, depth = 0) {
    if (this.#movesInLoop(fn, ptr, at)) return YES;
    // The parameter it is, or an element of. A field of one is a field.
    let value = ptr;
    let i = at;
    for (let k = 0; k < 8 && !fn.params.some((p) => p.name === value); k += 1) {
      i = fn.defs.get(value);
      const d = i === undefined ? {} : fn.at(i);
      const stores = d.op === 'load' ? fn.slots.get(d.ptr)?.stores ?? [] : [];
      if (stores.length === 1) value = fn.at(stores[0]).value;
      else if (d.op === 'getelementptr' && /^(?:i\d+$|\[)/.test(d.type)) value = d.base;
      else return NO;
    }
    const index = fn.params.findIndex((p) => p.name === value);
    return index === -1 || depth > 4 ? NO : eitherWay(this.#above(fn, path, index, (f, v, j, p) => this.moves(f, v, j, p, depth + 1)));
  }

  #movesInLoop(fn, ptr, i) {
    const inLoop = (k) => fn.sameLoop(fn.body[i].block, fn.body[k].block);
    if (ptr === null || !inLoop(i)) return false;
    const moves = (value, depth) => {
      const k = fn.defs.get(value);
      if (k === undefined || depth > 4) return false;
      const d = fn.at(k);
      if (d.op === 'load' && !fn.slots.has(d.ptr)) {
        // `*c->p++ = 0`: the pointer that moves is itself in a struct.
        const key = addressKey(fn, d.ptr);
        return fn.body.some((_, j) => {
          const s = inLoop(j) ? fn.at(j) : {};
          const step = s.op === 'store' && s.type === 'ptr' && fn.defs.has(s.value) ? fn.at(fn.defs.get(s.value)) : {};
          return step.op === 'getelementptr' && step.indices.length === 1 && /^-?\d+$/.test(step.indices[0]) && addressKey(fn, s.ptr) === key && addressKey(fn, step.base) === `*${key}`;
        });
      }
      if (d.op === 'load') {
        return fn.stored(d.ptr, k).some((s) => {
          if (s.value === null || !inLoop(s.at)) return false;
          const step = fn.at(fn.defs.get(s.value) ?? s.at);
          // A step whose size varies (`p += strlen(p)`) walks a text; it does not clear one.
          if (step.op === 'getelementptr' && fn.at(fn.defs.get(step.base) ?? s.at).ptr === d.ptr) return !step.indices.some((x) => x.startsWith('%'));
          return moves(s.value, depth + 1);
        });
      }
      if (d.op === 'phi' || d.op === 'call') return inLoop(k) && !found(value, 0);
      if (d.op !== 'getelementptr') return false;
      // The last step decides: a field of an element is a field.
      if (/^(?:%|\{|<\{)/.test(d.type) && d.indices.length > 1) return false;
      return d.indices.some((x) => x.startsWith('%') && !found(x, 0)) || moves(d.base, depth + 1);
    };
    // Where a function outside the unit says a text ends (`strchr`, `read`) is one place.
    const found = (value, depth) => {
      const k = fn.defs.get(value);
      const d = k === undefined || depth > 4 ? {} : fn.at(k);
      if (d.op === 'call') return this.defined(this.calleeOf(fn, k)) === null;
      if (['trunc', 'zext', 'sext', 'freeze'].includes(d.op)) return found(d.base, depth + 1);
      return d.op === 'load' && fn.stored(d.ptr, k).every((s) => found(s.value, depth + 1));
    };
    return moves(ptr, 0);
  }

  /** The value of a global that keeps it: a constant, or a static variable that is only copied from. */
  #valueOf(symbol) {
    const [, kind, value] = /\b(constant|internal (?:\w+ )*global) (.*)/.exec(this.globals.get(symbol) ?? '') ?? [];
    return value !== undefined && (kind === 'constant' || this.#onlyCopied.has(symbol)) ? splitTop(value)[0] : null;
  }

  /** The globals that no instruction or initialiser here names other than as the source of a copy. */
  get #onlyCopied() {
    if (this.memo.onlyCopied) return this.memo.onlyCopied;
    const copied = new Set();
    const other = new Set();
    for (const l of this.lines) {
      if (!l.includes('@')) continue;
      const source = /^  call void @llvm\.mem(?:cpy|move)\.[^(]*\(.*, ptr [^@]*(@(?:"[^"]*"|[-\w$.]+)), i\d+ [^,]+, i1 \w+\)/.exec(l)?.[1];
      const own = /^(@(?:"[^"]*"|[-\w$.]+)) = /.exec(l)?.[1];
      for (const [name] of l.matchAll(/@(?:"[^"]*"|[-\w$.]+)/g)) if (name === source) copied.add(symbolOf(name)); else if (name !== own) other.add(symbolOf(name));
    }
    this.memo.onlyCopied = new Set([...copied].filter((s) => !other.has(s)));
    return this.memo.onlyCopied;
  }

  /** A global that is all zeros. An array of one is the end of an empty string. */
  isZeroConstant(symbol) { return /^(?!\[1 x )(?:.* zeroinitializer|i\d+ 0)$/.test(this.#valueOf(symbol) ?? ''); }

  /** A global of which an array of eight bytes or more is zeros. The end of an array that is not full, a struct without a name in the text, is not one. */
  #hasZeroPart(symbol) {
    return [...(this.#valueOf(symbol) ?? '').replace(/<\{[^{}<>]*\}> <\{[^{}<>]*\}>/g, '').matchAll(/(\[\d+ x [^{}\]]*\]) zeroinitializer/g)].some((m) => this.#sizeOf(m[1]) >= 8);
  }

  // ---- what an object holds ----------------------------------------------------

  /**
   * The values that point into an object, each with the steps that lead there
   * (null when it is not one place), and the variables that hold such a pointer.
   * `p = key; ...; p = salt; wipe(p);`: what is loaded from a variable points to what
   * was stored there last.
   */
  #pointersInto(fn, name) {
    return fn.once(`into ${name}`, () => {
      const into = new Map([[name, []]]);
      const holders = new Map();
      for (let grew = true; grew;) {
        grew = false;
        const add = (map, v, steps) => {
          if (v === null) return;
          if (!map.has(v)) { map.set(v, steps); grew = true; } else if (map.get(v) !== null && String(map.get(v)) !== String(steps)) { map.set(v, null); grew = true; }
        };
        fn.body.forEach((_, i) => {
          const d = fn.at(i);
          if (d.op === 'getelementptr' && into.has(d.base)) {
            const from = into.get(d.base);
            const [first, ...rest] = d.indices;
            add(into, d.result, from && [...from, ...(first === '0' ? [] : [`+${first}`]), ...rest.map((x, k) => (k === 0 ? `${d.type} ${x}` : x))]);
          } else if (['bitcast', 'addrspacecast', 'freeze'].includes(d.op) && into.has(d.base)) add(into, d.result, into.get(d.base));
          else if ((d.op === 'phi' || d.op === 'select') && d.values.some((v) => into.has(v))) add(into, d.result, null);
          else if (d.op === 'store' && into.has(d.value)) add(holders, this.#localOf(fn, d.ptr), into.get(d.value));
          else if (d.op === 'load' && d.type === 'ptr' && this.#isHolder(fn, holders, d.ptr) && (!fn.slots.has(d.ptr) || fn.stored(d.ptr, i).some((s) => s.value === null || into.has(s.value)))) add(into, d.result, fn.slots.has(d.ptr) ? holders.get(d.ptr) : null);
          else if (copyOf(d) && this.#isHolder(fn, holders, copyOf(d).from)) add(holders, this.#localOf(fn, copyOf(d).to), null);
          else if (d.op === 'call' && d.result !== null && /\bptr\b/.test(d.type) && d.args.some((x) => into.has(x.value)) && this.#returnsInto(fn, i, name)) add(into, d.result, RETURNS_ITS_ARGUMENT.test(d.callee ?? '') ? into.get(d.args[0].value) ?? null : null);
        });
      }
      return { into, holders };
    });
  }

  /** The local variable a pointer is into, or null. */
  #localOf(fn, ptr) { return fn.slots.has(ptr) ? ptr : this.roots(fn, ptr, 0).find((r) => r.kind === 'alloca')?.name ?? null; }

  /** Is a pointer into one of the variables that hold a pointer to an object? */
  #isHolder(fn, holders, ptr) {
    if (fn.slots.has(ptr)) return holders.has(ptr);
    const asked = fn.once('asked', () => new Set());
    return [...holders.keys()].some((h) => {
      // One that is only stored to and loaded from has no other pointer to it.
      const { calls, other } = fn.slots.get(h);
      if (other.length === 0 && calls.every((i) => fn.at(i).callee?.startsWith('llvm.lifetime.'))) return false;
      // Two variables can hold the address of each other.
      if (asked.has(h)) return this.#localOf(fn, ptr) === h;
      asked.add(h);
      try { return this.#pointersInto(fn, h).into.has(ptr); } finally { asked.delete(h); }
    });
  }

  /**
   * Does the address of an object leave the pointers of a function in instruction
   * `i` by another way than a store of it: as a number (`atomic_store(&g, key)` loads
   * it from its variable as an i64), by a copy of the bytes of a variable that holds
   * it, by an exchange, or in a value of several parts?
   */
  #slipsOut(fn, i, name) {
    const { into, holders } = this.#pointersInto(fn, name);
    const d = fn.at(i);
    if (d.op === 'ptrtoint') return into.has(d.base) && this.#keepsNumber(fn, i);
    if (d.op === 'load') return d.type !== 'ptr' && this.#isHolder(fn, holders, d.ptr) && this.#keepsNumber(fn, i);
    if (['cmpxchg', 'atomicrmw', 'insertvalue', 'insertelement'].includes(d.op)) return (d.text.slice(d.text.indexOf(',')).match(LOCALS) ?? []).some((v) => into.has(v));
    if (d.op !== 'call') return false;
    if (d.asm === '') return d.result !== null && !/\bptr\b/.test(d.type) && d.args.some((x) => into.has(x.value)) && this.#keepsNumber(fn, i);
    const copy = copyOf(d);
    return copy !== null && this.#isHolder(fn, holders, copy.from) && this.#localOf(fn, copy.to) === null;
  }

  /** Can what a call returns point into an object it is given? What a function here only found in the object was put there by a store, and that is seen. */
  #returnsInto(fn, i, name) {
    return this.defined(this.calleeOf(fn, i)) === null
      || this.roots(fn, fn.at(i).result, i).some((r) => r.vague || (r.name && [r.name, globalToken(r.name)].includes(name)));
  }

  /** The pointers a function keeps in one of its local structs, each as its roots. */
  kept(fn, name) { return this.#keptIn(fn, name, name).map((k) => this.roots(fn, k.value, k.at)); }

  /** Does a function, or one it calls, put the address of an object anywhere but in a pointer variable? What a pointer found in memory points to can then be this object. */
  lends(fn, name) {
    return fn.once(`lends ${name}`, () => {
      const { into, holders } = this.#pointersInto(fn, name);
      return fn.body.some((_, i) => {
        const d = fn.at(i);
        if (d.op === 'store') return into.has(d.value) && fn.slots.get(d.ptr)?.type !== 'ptr';
        if (this.#slipsOut(fn, i, name)) return true;
        if (d.op !== 'call' || NEVER_WRITES.test(d.callee ?? '') || COPIES_OR_SETS.test(d.callee ?? '')) return false;
        const callee = this.defined(this.calleeOf(fn, i));
        return d.args.some((x, k) => holders.has(x.value) || (callee?.params[k] && into.has(x.value) && this.lends(callee, callee.params[k].name)));
      });
    }, false);
  }

  /**
   * Is the number a `ptrtoint` gives an address that goes somewhere: back to a
   * pointer, into memory, to a function? Compared, subtracted from another, or
   * reduced to its low bits it is not.
   */
  #keepsNumber(fn, i) {
    return fn.once(`number ${i}`, () => {
      const numbers = new Set([fn.at(i).result]);
      const isAddress = (v) => numbers.has(v) || (fn.defs.has(v) && fn.at(fn.defs.get(v)).op === 'ptrtoint');
      for (const n of numbers) {
        for (let k = 0; k < fn.body.length; k += 1) {
          const { text } = fn.body[k];
          const uses = text.includes(n) ? (text.match(LOCALS) ?? []) : [];
          const d = uses.includes(n) ? fn.at(k) : {};
          if (d.op === undefined || d.result === n || ['icmp', 'urem'].includes(d.op)) continue;
          if (d.op === 'call' && /^(?:llvm\.dbg\.|__\w*san_)/.test(d.callee ?? '')) continue;
          const operands = uses.filter((v) => v !== d.result);
          if (d.op === 'sub' && operands.length === 2 && operands.every(isAddress)) continue;
          if (d.op === 'and' && /, \d{1,4}(?:,|$)/.test(text)) continue;
          if (['sub', 'add', 'or', 'xor', 'and', 'mul', 'shl', 'lshr', 'ashr', 'trunc', 'zext', 'sext', 'freeze', 'phi', 'select'].includes(d.op)) numbers.add(d.result);
          else if (d.op === 'store' && d.value === n && fn.slots.get(d.ptr)?.other.length === 0 && fn.slots.get(d.ptr).calls.every((c) => fn.at(c).callee?.startsWith('llvm.'))) {
            for (const [v, at] of fn.defs) if (fn.at(at).op === 'load' && fn.at(at).ptr === d.ptr) numbers.add(v);
          } else return true;
        }
      }
      return false;
    });
  }

  /** How many fields a struct type has, or null when it is not one. */
  fieldsOf(type) {
    const inside = /^<?\{(.*)\}>?$/s.exec((this.types.get(type) ?? type).trim())?.[1];
    return inside === undefined ? null : splitTop(inside).length;
  }

  /** The bytes of a type made of arrays and numbers, or null. */
  #sizeOf(type) {
    const array = /^\[(\d+) x (.*)\]$/.exec(type);
    if (array) { const one = this.#sizeOf(array[2]); return one && one * Number(array[1]); }
    const int = /^i(\d+)$/.exec(type);
    return int ? Math.ceil(Number(int[1]) / 8) : { float: 4, double: 8 }[type] ?? null;
  }

  /**
   * Does a write at `to` keep out of the place `steps` lead to? Not when it is
   * longer than the field it starts in, or goes through a pointer that was moved
   * on from there. `length` is null when it is not known, and undefined for the
   * write of one value.
   */
  #keepsOut(to, steps, length) {
    const k = partsAt(to, steps);
    if (k === -1 || to.slice(k + 1).some((step) => step.startsWith('+'))) return false;
    if (length === undefined) return true;
    const [, struct, field] = fieldOf(to[k]);
    const size = this.#sizeOf(splitTop((this.types.get(struct) ?? struct).trim().replace(/^<?\{(.*)\}>?$/s, '$1'))[Number(field)] ?? '');
    const at = to.slice(k + 1).reduce((n, step) => { const m = /^\[\d+ x (.*)\] (\d+)$/.exec(step); return m ? n + (this.#sizeOf(m[1]) ?? 0) * Number(m[2]) : n; }, 0);
    return size !== null && length !== null && at + length <= size;
  }

  /**
   * Can instruction `i` put something other than zero bytes or a constant into the
   * part of the object that `steps` lead to? `lent` is the answer where it puts the
   * address of the object somewhere, and where it may write past the part it names.
   */
  #fills(fn, i, name, steps, depth, lent = true) {
    const { into, holders } = this.#pointersInto(fn, name);
    const d = fn.at(i);
    const touches = (value, length) => into.has(value) && !(lent ? this.#keepsOut(into.get(value), steps, length) : apart(into.get(value), steps));
    if (d.op === 'store') {
      // Once the address is anywhere but in a pointer variable, whatever runs next
      // can write through it, and which call that is is not followed.
      if (into.has(d.value)) return lent && fn.slots.get(d.ptr)?.type !== 'ptr';
      return touches(d.ptr) && d.value.startsWith('%');
    }
    if (lent && this.#slipsOut(fn, i, name)) return true;
    if (d.op === 'cmpxchg' || d.op === 'atomicrmw') return [...into.keys()].some((v) => d.text.includes(`${v},`));
    if (d.op !== 'call') return false;
    // What is handed one part of a struct can reach the others.
    const passed = d.args.flatMap((x, k) => (into.has(x.value) || holders.has(x.value) ? [k] : []));
    if (passed.length === 0) return false;
    const symbol = this.calleeOf(fn, i);
    if (symbol === null) return d.asm !== '';
    if (NEVER_WRITES.test(symbol)) return false;
    if (/^llvm\.memset\./.test(symbol)) return d.args[1].value.startsWith('%') && this.zeroness(fn, d.args[1].value, i).other;
    if (/^llvm\.mem(?:cpy|move)\./.test(symbol)) return touches(d.args[0].value, this.constantAt(fn, d.args[2].value, i)) && !this.roots(fn, d.args[1].value, i).every((r) => r.kind === 'global' && this.isZeroConstant(r.name));
    if (ONLY_READS.test(this.attributesOf(symbol, d.after))) return false;
    const callee = this.defined(symbol);
    if (!callee || depth > 4) return true;
    return passed.some((k) => {
      if (holders.has(d.args[k].value) || !callee.params[k]) return true;
      const to = into.get(d.args[k].value);
      const inside = steps && to?.every((step, n) => step === steps[n]) ? steps.slice(to.length) : null;
      return callee.once(`fills ${k} ${inside} ${lent}`, () => callee.body.some((_, j) => this.#fills(callee, j, callee.params[k].name, inside, depth + 1, lent)));
    });
  }

  /**
   * What instruction `i` does with the object a place is in: {writes, fills, sets,
   * guards}. It writes what it stores to or hands to a function known to; it fills
   * what it gives contents that are not constants, and sets what it gives one that
   * is not zero. It guards an object by handing it to inline assembly that may read
   * all memory: what is in it has to be there at that point.
   */
  does(fn, i, { roots: [root, second], steps }) {
    const none = { writes: false, fills: false, sets: false, guards: false };
    if (!root?.name || second) return none;
    const names = root.kind === 'global' ? [globalToken(root.name)] : root.kind === 'memory' ? this.#sameAddress(fn, root) : [root.name];
    const d = fn.at(i);
    return names.map((name) => {
      const { into, holders } = this.#pointersInto(fn, name);
      const at = (value) => into.has(value) && !apart(into.get(value), steps);
      const fills = this.#fills(fn, i, name, steps, 0, false);
      if (d.op === 'store') return { ...none, writes: at(d.ptr), fills, sets: at(d.ptr) && /^-?[1-9]/.test(d.value) };
      if (d.op !== 'call' || NEVER_WRITES.test(d.callee ?? '') || !d.args.some((x) => into.has(x.value) || holders.has(x.value))) return none;
      if (/^llvm\.mem/.test(d.callee ?? '')) {
        const constant = this.roots(fn, d.args[1].value, i).every((r) => r.kind === 'global' && /\bconstant\b/.test(this.globals.get(r.name) ?? ''));
        return { ...none, writes: at(d.args[0].value), fills: fills && !constant };
      }
      const guards = this.hasBarriers && this.#guards(fn, i, name);
      if (d.asm !== null) return { ...none, fills, guards };
      // A function that is not known would have made the compiler keep what is there.
      const callee = this.defined(this.calleeOf(fn, i));
      const known = callee !== null && d.args.some((x, k) => into.has(x.value) && callee.params[k] && !callee.body.every((_, j) => this.#onlyReads(callee, j, callee.params[k].name, 1)));
      return { ...none, writes: known || WRITES_TEXT.test(d.callee ?? ''), fills, guards };
    }).reduce((a, b) => Object.fromEntries(Object.keys(none).map((k) => [k, a[k] || b[k]])), none);
  }

  /** Is a pointer that instruction `i` uses certain to be to this object, whichever way led there? */
  #isTo(fn, value, i, name) {
    const roots = this.roots(fn, value, i);
    return value === name || (roots.length > 0 && roots.every((r) => r.name === name || (r.kind === 'global' && globalToken(r.name) === name)));
  }

  /** Does instruction `i` hand an object to such assembly, itself or in a function that does so whenever it is called? */
  #guards(fn, i, name, depth = 0) {
    const d = fn.at(i);
    if (d.op !== 'call' || (d.asm !== null && !d.clobbers)) return false;
    const passed = d.args.map((x) => x.value !== null && this.#isTo(fn, x.value, i, name));
    if (d.asm !== null) return passed.includes(true);
    const callee = depth < 4 ? this.defined(this.calleeOf(fn, i)) : null;
    return callee !== null && passed.some((is, k) => is && callee.params[k] && callee.once(`guards ${k}`, () => (
      callee.body.some(({ line }, j) => this.#guards(callee, j, callee.params[k].name, depth + 1) && callee.alwaysRuns([line])))));
  }

  /** Is there inline assembly here that may read all memory? */
  get hasBarriers() { this.memo.barriers ??= this.lines.some((l) => l.includes('~{memory}')); return this.memo.barriers; }

  /** Can anything that runs after instruction `i` read from the object `root` is, or be handed it? */
  usedAfter(fn, i, root) {
    const { into, holders } = this.#pointersInto(fn, root.kind === 'global' ? globalToken(root.name) : root.name);
    const { block } = fn.body[i];
    const later = fn.reach(block);
    return fn.body.some((inst, k) => {
      if (!(inst.block === block && k > i) && !later.has(inst.block)) return false;
      const d = fn.at(k);
      if (d.op === 'load') return into.has(d.ptr);
      return d.op === 'call' && !NEVER_WRITES.test(d.callee ?? '') && !/^(?:llvm\.memset\.|free$|_Zd[la]Pv)/.test(d.callee ?? '') && d.args.some((x) => into.has(x.value) || holders.has(x.value));
    });
  }

  /** The lines of the loop that instruction `i` clears an object in: what goes round to it without putting something there. */
  loopOf(fn, i, name) {
    const filling = new Set(fn.body.flatMap(({ block }, k) => (this.#fills(fn, k, name, null, 0) ? [block] : [])));
    const { block } = fn.body[i];
    const loop = new Set([block, ...[...fn.reach(block, (b) => filling.has(b))].filter((b) => fn.reach(b, (k) => filling.has(k)).has(block))]);
    return fn.body.filter((inst) => loop.has(inst.block)).map((inst) => inst.line);
  }

  /** Is an object used in any of these blocks, through a pointer that can be followed? */
  usedIn(fn, name, blocks) {
    const { into, holders } = this.#pointersInto(fn, name);
    return fn.body.some(({ block, text }) => blocks.has(block) && (text.match(LOCALS) ?? []).some((v) => into.has(v) || holders.has(v)));
  }

  /** The loads of a function that give the pointer `root` is: the same variables and fields, none of them set more than once. */
  #sameAddress(fn, root) {
    const key = addressKey(fn, root.name);
    if ((key.match(LOCALS) ?? []).some((v) => (fn.slots.get(v)?.stores.length ?? 0) > 1)) return [root.name];
    return [...fn.defs.keys()].filter((v) => fn.at(fn.defs.get(v)).op === 'load' && addressKey(fn, v) === key);
  }

  /**
   * Does every way on from instruction `at` meet one `look` holds for before the
   * outermost function of the calls `path` ends? `look(fn, i, inner)` is asked in
   * each function on the way out, `inner` being the calls left behind, and says
   * true, false where the object ends, or null.
   */
  onEveryWay(fn, at, path, look) {
    let [f, i] = [fn, at];
    for (let k = path.length; ; k -= 1) {
      const [inner, here] = [path.slice(k), f];
      const met = here.meets(i, (j) => look(here, j, inner));
      if (met !== 'returns' || k === 0) return met === 'always';
      f = path[k - 1].fn;
      i = f.indexOfLine(path[k - 1].line);
    }
  }

  /** Has the address of an object been put, on a way to instruction `at`, where a function that is not given it can find it? */
  #isLentBefore(fn, name, at) {
    return this.#lendings(fn, name).some((i) => fn.comesTo(i, at));
  }

  /** Can the address of the variable `slot` be somewhere else once instruction `i`, which uses it, has run? A function only uses what it does not put away. */
  keeps(fn, i, slot) {
    const d = fn.at(i);
    if (d.op !== 'call') return d.op !== 'icmp';
    if (d.callee?.startsWith('llvm.') || KEEPS_NO_ADDRESS.test(d.callee ?? '')) return false;
    const callee = this.defined(this.calleeOf(fn, i));
    return d.args.some((x, k) => x.value === slot && (!callee?.params[k] || this.#lendings(callee, callee.params[k].name).length > 0));
  }

  /** The instructions of a function that put the address of an object somewhere. */
  #lendings(fn, name) {
    return fn.once(`lendings ${name}`, () => {
      const { into, holders } = this.#pointersInto(fn, name);
      return fn.body.flatMap((_, i) => {
        const d = fn.at(i);
        const isAway = () => {
          if (d.op === 'store') return into.has(d.value) && (fn.slots.get(d.ptr)?.type !== 'ptr' || fn.givenAway(d.ptr).length > 0);
          if (this.#slipsOut(fn, i, name)) return true;
          if (d.op !== 'call' || d.asm === '' || NEVER_WRITES.test(d.callee ?? '') || KEEPS_NO_ADDRESS.test(d.callee ?? '') || COPIES_OR_SETS.test(d.callee ?? '')) return false;
          const callee = this.defined(this.calleeOf(fn, i));
          return d.args.some((x, k) => holders.has(x.value) || (into.has(x.value) && (!callee?.params[k] || this.#lendings(callee, callee.params[k].name).length > 0)));
        };
        return isAway() ? [i] : [];
      });
    }, []);
  }

  /** The same up the calls of `path`, for what a parameter points to. */
  #isLentAbove(fn, root, at, path) {
    if (!root.name || root.kind === 'memory' || root.kind === 'unknown' || this.#isLentBefore(fn, root.name, at)) return true;
    if (root.kind !== 'param' || root.byval) return false;
    const site = path[path.length - 1];
    if (!site) return true;
    const i = site.fn.indexOfLine(site.line);
    return this.roots(site.fn, site.fn.at(i).args[root.index]?.value ?? null, i).some((r) => this.#isLentAbove(site.fn, r, i, path.slice(0, -1)));
  }

  /**
   * Can instruction `i` write to memory that is found somewhere, and not named here?
   * `given` says that what a parameter points to counts as found, and `strangers`
   * that a function that is only declared here can, or what a volatile or an atomic
   * access waits for.
   */
  #writesWhatItFinds(fn, i, given, strangers = true) {
    const d = fn.at(i);
    const isFound = (value) => this.roots(fn, value, i).some((r) => !r.name || r.kind === 'memory' || r.kind === 'unknown' || (given && r.kind === 'param' && !r.byval));
    if (d.op === 'store') return isFound(d.ptr) || (strangers && d.shared);
    if (d.op === 'load') return strangers && d.shared;
    if (d.op !== 'call') return d.op === 'cmpxchg' || d.op === 'atomicrmw';
    if (d.asm !== null) return d.asm !== '' && d.clobbers;
    if (NEVER_WRITES.test(d.callee ?? '')) return false;
    if (COPIES_OR_SETS.test(d.callee ?? '')) return isFound(d.args[0].value);
    if (ONLY_READS.test(this.attributesOf(d.callee, d.after))) return false;
    const callee = this.defined(this.calleeOf(fn, i));
    const onlyThat = callee === null ? !strangers || KEEPS_NO_ADDRESS.test(d.callee ?? '')
      : callee.once(`writes what it finds ${strangers}`, () => !callee.body.some((_, k) => this.#writesWhatItFinds(callee, k, false, strangers)), false);
    return !onlyThat || d.args.some((x) => /^ptr\b/.test(x.type) && isFound(x.value));
  }

  /**
   * Is the memory `value` points to certain to be untouched when instruction
   * `at` runs? True for a local or a fresh allocation, or a field of one, that
   * nothing has written to on any way there. For a parameter the question goes up
   * the call `path`; `more` are the steps already taken from it. `cleared` says of
   * an instruction that it clears this very place, which makes it new again. What
   * runs after that can write to it without being given it when its address was put
   * somewhere before; `strangers` says whether that counts for what is not seen here,
   * too: a function that is only declared, another thread.
   */
  untouched(fn, value, at, path, cleared = () => false, { more = [], strangers = true, written = false } = {}) {
    const roots = this.roots(fn, value, at);
    if (roots.length !== 1) return false;
    const [root] = roots;
    if (!['alloca', 'alloc', 'param'].includes(root.kind) || root.byval) return false;
    // What a second return of setjmp() finds was written on a way that is not in the graph.
    if (fn.once('returns twice', () => fn.body.some((_, i) => fn.at(i).op === 'call' && /\breturns_twice\b/.test(this.attributesOf(fn.at(i).callee, fn.at(i).after))))) return false;
    const here = this.#pointersInto(fn, root.name).into.get(value);
    const steps = here && more && [...here, ...more];
    let filled = false;
    const entry = fn.before(at, (i) => {
      const d = fn.at(i);
      if (root.kind === 'alloc' && i === root.at) return true;
      if (d.op === 'call' && d.callee?.startsWith('llvm.lifetime.start') && d.args.some((x) => x.value === root.name)) return true;
      if (cleared(fn, i)) return true;
      filled ||= this.#fills(fn, i, root.name, steps ?? null, 0);
      written ||= this.#writesWhatItFinds(fn, i, root.kind === 'param', strangers);
      return filled;
    });
    if (filled || (written && this.#isLentAbove(fn, root, at, path))) return false;
    if (!entry || root.kind !== 'param') return true;
    const site = path[path.length - 1];
    if (!site) return false;
    const i = site.fn.indexOfLine(site.line);
    return this.untouched(site.fn, site.fn.at(i).args[root.index]?.value ?? null, i, path.slice(0, -1), cleared, { more: steps ?? null, strangers, written });
  }

  /**
   * Where a pointer points, followed up the calls of `path`: {fn, at, roots,
   * steps}. `steps` lead from the single root to the place, or are null.
   */
  placeOf(fn, value, at, path) {
    let here = { fn, at, roots: this.roots(fn, value, at), steps: [] };
    const stepsIn = (to) => (here.roots.length === 1 && here.roots[0].name ? this.#pointersInto(here.fn, here.roots[0].name).into.get(to) ?? null : null);
    here.steps = stepsIn(value);
    for (const c of [...path].reverse()) {
      const [root, second] = here.roots;
      if (root?.kind !== 'param' || root.byval || second) break;
      const inside = here.steps;
      const i = c.fn.indexOfLine(c.line);
      const passed = c.fn.at(i).args[root.index]?.value ?? null;
      here = { fn: c.fn, at: i, roots: this.roots(c.fn, passed, i), steps: null };
      const outside = stepsIn(passed);
      here.steps = outside && inside && [...outside, ...inside];
    }
    return here;
  }

  /**
   * Does the program itself read the zeros that are written at a place? Then they
   * are a value it goes on with, such as the padding of a last block, and not the
   * end of what was there. Fewer than `few` elements or fields are not all of them
   * and do not count.
   */
  readBack({ fn, at, roots: [root, second], steps }, few = 4) {
    if (!root?.name || second || at + 1 >= fn.body.length) return false;
    const place = steps && [...steps];
    while (place?.length > 0 && !isField(place[place.length - 1]) && (isVariable(place[place.length - 1]) || place[place.length - 1].endsWith(' 0'))) place.pop();
    return this.#readsZeros(fn, root.name, place, at + 1, few, 0);
  }

  #readsZeros(fn, name, place, from, few, depth) {
    const { into, holders } = this.#pointersInto(fn, name);
    const [elements, fields] = [new Set(), new Set()];
    // The steps from the place on; null when it is not known where they lead, and
    // undefined when they lead somewhere else.
    const rest = (v) => {
      const steps = into.get(v);
      if (steps === undefined || !steps || !place) return steps && null;
      const k = steps.findIndex((step, n) => step !== place[n]);
      if (k === -1) return [];
      return k >= place.length || (!isField(steps[k]) && (isVariable(steps[k]) || isVariable(place[k]))) ? steps.slice(k) : undefined;
    };
    // true: it reads them; false: other contents can be there from here on; null: go on.
    const look = (i) => {
      const d = fn.at(i);
      const whole = (v) => rest(v) === null || (rest(v) !== undefined && !rest(v).some(isField));
      const moving = (v) => rest(v) === null || (rest(v)?.some(isVariable) ?? false);
      if (d.op === 'load') {
        if (rest(d.ptr) === undefined || !this.#isTo(fn, d.ptr, i, name)) return null;
        if (d.type.startsWith('<')) return true;
        if (!whole(d.ptr)) { fields.add(String(rest(d.ptr))); return fields.size >= few || null; }
        elements.add(String(rest(d.ptr)));
        return moving(d.ptr) || elements.size >= few ? true : null;
      }
      if (d.op === 'store') return moving(d.ptr) ? false : null;
      if (d.op !== 'call') return null;
      if (d.callee?.startsWith('llvm.lifetime.')) return d.args.some((x) => x.value === name) ? false : null;
      if (d.callee !== null && NEVER_WRITES.test(d.callee)) return null;
      const given = d.args.flatMap((x, k) => (rest(x.value) !== undefined || holders.has(x.value) ? [k] : []));
      const passed = given.filter((k) => holders.has(d.args[k].value) || this.#isTo(fn, d.args[k].value, i, name));
      if (passed.length === 0) return given.length > 0 && this.#fills(fn, i, name, place, depth) ? false : null;
      if (COPIES_OR_SETS.test(d.callee ?? '')) {
        const known = !d.args[2].value.startsWith('%');
        // A copy of a length that is not known, from before the place, may end before it.
        if (passed.includes(1)) return whole(d.args[1].value) && (known || String(into.get(d.args[1].value)) === String(place)) ? true : null;
        return known ? false : null;
      }
      const callee = this.defined(d.callee);
      if (!callee || depth > 4) return false;
      if (passed.some((k) => whole(d.args[k].value) && callee.params[k] && callee.once(`reads ${k}`, () => this.#readsZeros(callee, callee.params[k].name, [], 0, few, depth + 1)))) return true;
      return this.#fills(fn, i, name, place, depth) ? false : null;
    };
    const seen = new Set();
    const walk = (block, first) => {
      for (let i = first; i <= fn.blocks[block].last; i += 1) { const r = look(i); if (r !== null) return r; }
      return fn.blocks[block].succ.some((b) => !seen.has(b) && seen.add(b) && walk(b, fn.blocks[b].first));
    };
    return walk(fn.body[from].block, from);
  }

  /** Does nothing in the function put anything but zeros into an alloca, and something them? */
  holdsOnlyZeros(fn, name) {
    return fn.once(`zeros ${name}`, () => {
      const { into } = this.#pointersInto(fn, name);
      let zeroed = false;
      const clean = fn.body.every((_, i) => {
        const d = fn.at(i);
        if (d.op === 'store' && into.has(d.ptr)) { zeroed ||= d.value === '0'; return d.value === '0'; }
        if (/^llvm\.memset\./.test(d.callee ?? '') && into.has(d.args[0].value)) { zeroed ||= d.args[1].value === '0'; return d.args[1].value === '0'; }
        return this.#onlyReads(fn, i, name, 0);
      });
      return clean && zeroed;
    });
  }

  /** Does instruction `i` leave an object as it is, and keep its address to itself? */
  #onlyReads(fn, i, name, depth) {
    const { into, holders } = this.#pointersInto(fn, name);
    const d = fn.at(i);
    if (d.op === 'store') return !into.has(d.ptr) && (!into.has(d.value) || holders.has(d.ptr));
    if (d.op !== 'call') return true;
    if (NEVER_WRITES.test(d.callee ?? '') || d.asm === '') return true;
    if (/^llvm\.mem(?:cpy|move)\./.test(d.callee ?? '')) return !into.has(d.args[0].value);
    const passed = d.args.flatMap((x, k) => (into.has(x.value) || holders.has(x.value) ? [k] : []));
    const callee = this.defined(this.calleeOf(fn, i));
    return passed.length === 0 || (callee !== null && depth < 4 && passed.every((k) => callee.params[k] && callee.once(`only reads ${k}`, () => callee.body.every((_, j) => this.#onlyReads(callee, j, callee.params[k].name, depth + 1)))));
  }

  // ---- the source ----------------------------------------------------------------

  #field(id, name) { return new RegExp(`\\b${name}: (?:"([^"]*)"|([^,)]+))`).exec(this.metadata.get(id) ?? '')?.slice(1).find((x) => x !== undefined) ?? null; }

  #path(id) {
    const file = this.#field(id, 'filename');
    if (file === null) return null;
    return file.startsWith('/') ? file : `${this.#field(id, 'directory') ?? ''}/${file}`.replace(/\/\.\//g, '/');
  }

  /** The file this unit was made from. */
  get source() {
    this.memo.source ??= this.#path([...this.metadata].find(([, v]) => v.includes('!DICompileUnit('))?.[1].match(/\bfile: (!\d+)/)?.[1]);
    return this.memo.source;
  }

  /** {line, file} of the source instruction `i` comes from. */
  locate(fn, i) {
    const text = this.metadata.get(/!dbg (!\d+)/.exec(fn.body[i].text)?.[1]) ?? '';
    let scope = /\bscope: (!\d+)/.exec(text)?.[1] ?? fn.dbg;
    let file = null;
    for (let k = 0; k < 32 && scope && file === null; k += 1) {
      file = /\bfile: (!\d+)/.exec(this.metadata.get(scope) ?? '')?.[1] ?? null;
      scope = /\bscope: (!\d+)/.exec(this.metadata.get(scope) ?? '')?.[1];
    }
    const at = Number(/\bline: (\d+)/.exec(text)?.[1] ?? this.#field(fn.dbg, 'line') ?? 0);
    return { line: at, file: this.#path(file) };
  }

  /** The lines a function goes over, {file, from, to}, or null. */
  extentOf(fn) {
    return fn.once('extent', () => {
      const [file, from] = [this.fileOf(fn), Number(this.#field(fn.dbg, 'line') ?? 0)];
      if (file === null || from === 0) return null;
      return { file, from, to: fn.body.reduce((to, _, i) => { const at = this.locate(fn, i); return at.file === file ? Math.max(to, at.line) : to; }, from) };
    });
  }

  /** Is `inner` written inside `outer`: a lambda, a method of a local class, the body of a parallel region? */
  isInside(inner, outer) {
    if (inner.symbol.startsWith(`${outer.symbol}.`)) return true;
    const [file, line, all] = [this.fileOf(inner), Number(this.#field(inner.dbg, 'line') ?? 0), this.extentOf(outer)];
    if (all === null || line === 0 || file !== all.file || line < all.from || line > all.to) return false;
    // Another function can start on the line where this one does, or where it ends.
    const name = this.nameOf(outer.symbol);
    return (line > all.from && line < all.to) || [`${Buffer.byteLength(name)}${name}`, `_${name}_`, ...(outer.symbol.startsWith('_Z') ? [outer.symbol.slice(2)] : [])].some((x) => inner.symbol.includes(x));
  }

  /** The file a function is written in. */
  fileOf(fn) { return this.#path(/\bfile: (!\d+)/.exec(this.metadata.get(fn.dbg) ?? '')?.[1]); }

  /** What the source calls a function, without its template arguments. */
  nameOf(symbol) { return Buffer.from(unescaped(this.#field(this.functions.get(symbol)?.dbg, 'name') ?? symbol), 'latin1').toString('utf8').replace(/<.*>$/s, ''); }
}
