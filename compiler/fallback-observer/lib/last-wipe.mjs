// Is a surviving wipe the last thing done to the buffer, on every path?
//
// Finding the declared call in optimised IR is not enough. The optimiser copies
// code, and then deletes one of the copies:
//
//     for (round < 2) { read_key(k); use_key(k); memset(k, 0, n); }
//
// is unrolled at -O2, the second memset is dead and goes, and the first stays
// because something reads the buffer after it. One call at the declared place,
// and the key is on the stack. A condition tested before and after the memset
// does the same without a loop: one path keeps its copy and the other loses it.
// Nothing in the finished IR says that a copy was there. What it does say is that
// there is a path on which the buffer is handed out and never cleared again.
//
// The same is true of a function that was written that way (an early `return`
// before the memset). The two cannot be told apart here, so both are refused.
//
// Only calls the optimiser may delete are asked this. `explicit_bzero` and a wipe
// defined in another file are in no danger of it: every copy of them stays.

import { OPERAND, attributesOf, calleeOf, isCall } from './ir-function.mjs';

const ZERO_STORE = /^store (?:(?:volatile|atomic) )*(?:<[^>]*>|\[[^\]]*\]|[\w.]+) (?:0|null|false|zeroinitializer|0\.0+e\+00), ptr /;
export const isZeroStore = (text) => ZERO_STORE.test(text);

/** The functions LLVM treats as the end of a heap object: a store before one of them is dead. */
const DEALLOCATES = /^(?:free|_Zd[la]Pv\w*)$/;

/** Split at the commas that are not inside brackets, braces, quotes or `<>`. */
function splitTop(text) {
  const out = [''];
  let depth = 0;
  let quoted = false;
  for (const c of text) {
    if (c === '"') quoted = !quoted;
    else if (!quoted && '([{<'.includes(c)) depth += 1;
    else if (!quoted && ')]}>'.includes(c)) depth -= 1;
    if (c === ',' && depth === 0 && !quoted) out.push('');
    else out[out.length - 1] += c;
  }
  return out.map((s) => s.trim());
}

/** The arguments between the first `(` at or after `from` and the `)` that closes it. */
function argumentsAt(text, from) {
  const open = text.indexOf('(', from);
  let depth = 0;
  for (let i = open; i >= 0 && i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    if (text[i] === ')') depth -= 1;
    if (depth === 0) return splitTop(text.slice(open + 1, i));
  }
  return [];
}

export function callArguments(text) {
  const callee = calleeOf(text);
  return callee === undefined ? [] : argumentsAt(text, text.search(new RegExp(`@"?${callee.replace(/[.$]/g, '\\$&')}"?\\(`)));
}
const valueOf = (argument) => argument?.split(/\s+/).at(-1);

/**
 * What a call to a memset fills with: `zero`, `other`, or null for a function
 * whose arguments this file does not know.
 */
export function fillOf({ callee, text }) {
  if (!/^(?:llvm\.memset\..*|memset|__memset_chk)$/.test(callee)) return null;
  return valueOf(callArguments(text)[1]) === '0' ? 'zero' : 'other';
}

/** How many bytes a memset clears. Infinity when that is not a constant, or for a function of any other name. */
export function lengthOf(site) {
  const length = fillOf(site) === null ? '' : valueOf(callArguments(site.text)[2]);
  return /^[1-9]\d*$/.test(length) ? Number(length) : Infinity;
}

/** May the optimiser delete this call when nothing reads what it writes? */
export function isRemovable(ir, { callee, text }) {
  if (callee.startsWith('llvm.')) return valueOf(callArguments(text).at(-1)) !== 'true';
  // LLVM deletes no call it does not know to return, and it knows that of a
  // library function it recognises and of one whose body it has read.
  const { attributes, defined } = attributesOf(ir, text);
  return defined || /\bwillreturn\b/.test(attributes);
}

/** Can the result of this call be a pointer, or something with one in it? */
function returnsPointer(rhs) {
  const callee = rhs.search(/ [@%](?:"[^"]+"|[-\w$.]+)\(/);
  if (callee < 0) return true;
  // The type of the callee and attributes such as `dereferenceable(32)` have brackets of their own.
  let head = rhs.slice(0, callee);
  for (let before = null; before !== head;) { before = head; head = head.replace(/\([^()]*\)/g, ''); }
  return /\bptr\b|[{%<[]/.test(head);
}

/** Which object each pointer in the function is into, as far as the text says. */
function pointers(f) {
  const defs = new Map();
  for (const { text } of f.instructions) {
    const m = /^(%(?:"[^"]+"|[-\w$.]+)) = (?:(?:tail|musttail|notail) )?(.*)$/.exec(text);
    if (m) defs.set(m[1], m[2]);
  }
  const params = new Map(argumentsAt(f.define, f.define.search(/@(?:"[^"]+"|[-\w$.]+)\(/))
    .map((p) => [valueOf(p), /\b(?:byval|inalloca|preallocated|dead_on_return)\b/.test(p) ? 'copy' : 'pointer']));

  const operation = (rhs) => rhs.split(' ', 1)[0];
  const operands = (rhs) => rhs.match(OPERAND) ?? [];
  const isRoot = (v) => v.startsWith('@') || params.has(v) || !defs.has(v);
  const indices = (rhs) => splitTop(rhs).slice(2).filter((s) => !s.startsWith('!'));
  const base = (rhs) => /\bptr (?:[^%@,]*\()?([%@](?:"[^"]+"|[-\w$.]+))/.exec(rhs)?.[1];

  /** The pointer itself as a string, so that two loads of one field are one object. */
  const address = (v) => {
    const rhs = defs.get(v);
    if (isRoot(v)) return v;
    if (operation(rhs) === 'getelementptr') return `${address(base(rhs) ?? '?')}+${indices(rhs).join(',')}`;
    return operation(rhs) === 'load' ? `*${address(base(rhs) ?? '?')}` : v;
  };

  /** The one object `v` points into, and whether it points at its start. `object` is null when there can be several. */
  const target = (v) => {
    let whole = true;
    let at = v;
    while (at !== undefined) {
      if (isRoot(at)) return { kind: params.get(at) ?? 'global', object: at, whole };
      const rhs = defs.get(at);
      switch (operation(rhs)) {
        case 'alloca': return { kind: 'local', object: at, whole };
        case 'call': case 'invoke': return { kind: 'result', object: at, whole };
        case 'load': return { kind: 'loaded', object: address(at), whole };
        case 'getelementptr':
          whole &&= indices(rhs).every((index) => /^i\d+ 0$/.test(index));
          at = base(rhs);
          break;
        case 'bitcast': case 'addrspacecast': case 'freeze': at = operands(rhs).at(-1); break;
        default: return { kind: 'several', object: null, whole: false };
      }
    }
    return { kind: 'several', object: null, whole: false };
  };

  // object -> the objects whose address has been stored in it
  const contents = new Map();

  /** Every object `v` may point into, or may have been computed from. */
  const reach = (v) => {
    const out = new Set();
    const seen = new Set();
    const todo = [v];
    while (todo.length > 0) {
      const at = todo.pop();
      if (at === undefined || seen.has(at)) continue;
      seen.add(at);
      const rhs = defs.get(at);
      if (at.startsWith('@') || params.has(at)) out.add(at);
      if (isRoot(at)) continue;
      const op = operation(rhs);
      if (op === 'alloca') {
        out.add(at);
      } else if (op === 'call' || op === 'invoke') {
        // `strchr(key, …)` is a way to the key. A status code is not.
        if (returnsPointer(rhs)) {
          out.add(at);
          todo.push(...operands(rhs));
        }
      } else if (op === 'load') {
        const from = base(rhs);
        if (!/^load (?:(?:volatile|atomic) )*(?:i\d+|half|float|double|x86_fp80|fp128)\b/.test(rhs)) out.add(address(at));
        for (const object of from === undefined ? [] : reach(from)) for (const held of contents.get(object) ?? []) out.add(held);
      } else if (op === 'getelementptr') {
        todo.push(base(rhs));
      } else if (op !== 'icmp' && op !== 'fcmp') {
        todo.push(...operands(rhs));
      }
    }
    return out;
  };

  const stores = f.instructions.flatMap(({ text }) => {
    const m = /^store (.*), ptr ([%@](?:"[^"]+"|[-\w$.]+))(?:,|$)/.exec(text);
    return m ? [{ into: m[2], values: m[1].match(OPERAND) ?? [] }] : [];
  });
  for (let grew = true; grew;) {
    grew = false;
    for (const { into, values } of stores) {
      const held = values.flatMap((v) => [...reach(v)]);
      for (const object of held.length > 0 ? reach(into) : []) {
        const known = contents.get(object) ?? contents.set(object, new Set()).get(object);
        for (const h of held) if (h !== object && !known.has(h)) { known.add(h); grew = true; }
      }
    }
  }

  /** The object and everything its address was stored in, directly or through another. */
  const holders = (object) => {
    const out = new Set([object]);
    for (let size = 0; size !== out.size;) {
      size = out.size;
      for (const [holder, held] of contents) if ([...held].some((h) => out.has(h))) out.add(holder);
    }
    return out;
  };

  return { address, contents, defs, holders, operands, params, reach, target };
}

const intersects = (a, b) => [...a].some((x) => b.has(x));
const ENTRY = Object.freeze({ text: 'entry' });
const WIPED = Object.freeze({ text: 'wiped' });
const isEmptyAssembly = (text) => /\basm (?:\w+ )*""/.test(text);

/**
 * The calls outside every loop that may have had a wipe after them and lost it: the
 * ones that stand in the function twice, as an unrolled loop leaves them, and the
 * ones from which one way leads to a wipe.
 */
function callsBeforeWipes(f, wipes) {
  const byLabel = new Map(f.blocks.map((block) => [block.label, block]));
  const after = (block) => {
    const out = new Set();
    const todo = [...block.successors];
    while (todo.length > 0) {
      const label = todo.pop();
      if (out.has(label)) continue;
      out.add(label);
      todo.push(...(byLabel.get(label)?.successors ?? []));
    }
    return out;
  };
  const isUnknown = ({ text }) => isCall(text) && !isEmptyAssembly(text) && !calleeOf(text)?.startsWith('llvm.');
  const place = ({ text }) => `${calleeOf(text)} ${/, !dbg (!\d+)/.exec(text)?.[1]}`;
  const times = new Map();
  for (const i of f.instructions.filter(isUnknown)) times.set(place(i), (times.get(place(i)) ?? 0) + 1);
  return new Set(f.blocks.flatMap((block) => {
    const calls = block.instructions.filter(isUnknown);
    const next = calls.length > 0 ? after(block) : new Set();
    if (next.has(block.label)) return [];
    const wiped = [...next].some((label) => byLabel.get(label)?.instructions.some((i) => wipes.has(i)));
    return calls.filter((i) => wiped || times.get(place(i)) > 1);
  }));
}

/**
 * Follow `object` from the entry of the function. Anything that may put bytes
 * into it makes it dirty and one of `wipes` makes it clean.
 *
 * A function that was given the address once can keep it and fill the buffer again
 * without being given it. Any call after a wipe could be that, and refusing them
 * all would refuse `memset(key, 0, n); unlock();`. So only `callsBeforeWipes` are
 * held to it. That leaves a call in a loop: `while (next()) { … memset(…); }` looks
 * the same with and without a deleted copy, and is taken to be without.
 *
 * @returns {object|null} the instruction that left it dirty at an end of the
 *   function (or, for a heap object, at the call that frees it), `ENTRY` when it
 *   came in dirty, or null when nothing does
 */
function leftDirty(ir, f, p, object, wipes) {
  const holders = p.holders(object);
  // Once its address is in memory another function can find, any call can write to it.
  const anyCall = [...holders].some((h) => h !== object && !/^alloca\b/.test(p.defs.get(h) ?? ''));

  const callee = (text) => calleeOf(text) ?? '';
  const frees = (text) => isCall(text) && DEALLOCATES.test(callee(text));
  const writes = (text) => {
    if (isCall(text)) {
      if (/^llvm\.(?:lifetime|dbg|assume)\b/.test(callee(text)) || frees(text) || isEmptyAssembly(text)) return false;
      if (fillOf({ callee: callee(text), text }) === 'zero') return false;
      if (anyCall && !callee(text).startsWith('llvm.')) return true;
      return p.operands(text.replace(/^%\S+ = /, '')).some((v) => intersects(p.reach(v), holders));
    }
    if (isZeroStore(text)) return false;
    const into = /^(?:store .*|(?:%\S+ = )?(?:atomicrmw|cmpxchg)[^%@]*?)\bptr ([%@](?:"[^"]+"|[-\w$.]+))/.exec(text)?.[1];
    return into !== undefined && p.reach(into).has(object);
  };
  const ends = (block) => {
    const { text } = block.instructions.at(-1);
    if (/^(?:ret|resume)\b/.test(text) || /\bunwind to caller\b/.test(text)) return true;
    if (!text.startsWith('unreachable')) return false;
    // `abort()` ends the process. A function that throws ends only this one.
    const call = block.instructions.findLast((i) => isCall(i.text));
    return call !== undefined && !/\bnounwind\b/.test(attributesOf(ir, call.text).attributes);
  };

  const suspects = callsBeforeWipes(f, wipes);
  // null: nothing has touched it yet. WIPED: something had the address, and it was cleared.
  const rank = (state) => (state === null ? 0 : state === WIPED ? 1 : 2);
  const entered = new Map([[f.blocks[0], p.params.get(object) === 'copy' ? ENTRY : null]]);
  const todo = [f.blocks[0]];
  while (todo.length > 0) {
    const block = todo.pop();
    let state = entered.get(block);
    for (const instruction of block.instructions) {
      const { text } = instruction;
      if (wipes.has(instruction)) state = WIPED;
      else if (writes(text) || (state === WIPED && suspects.has(instruction))) state = instruction;
      if (rank(state) === 2 && frees(text) && p.operands(text).some((v) => p.reach(v).has(object))) return state;
    }
    if (rank(state) === 2 && ends(block)) return state;
    for (const next of f.blocks.filter((b) => b.label !== null && block.successors.includes(b.label))) {
      // Once dirty at its entry, a block stays so: another way in cannot clean it.
      if (entered.has(next) && rank(entered.get(next)) >= rank(state)) continue;
      entered.set(next, state);
      todo.push(next);
    }
  }
  return null;
}

/** The size of an object of this function in bytes, as the IR writes it, or null. */
function sizeOf(f, p, { kind, object }) {
  if (kind !== 'local') return null;
  for (const { text } of f.instructions) {
    const m = /\bcall void @llvm\.lifetime\.start\.\w+\(i64 (?:immarg )?(\d+), /.exec(text);
    if (m && p.target(valueOf(callArguments(text)[1])).object === object) return m[1];
  }
  const text = p.defs.get(object);
  const array = /^alloca \[(\d+) x i(\d+)\]/.exec(text);
  if (array) return String(Number(array[1]) * Number(array[2]) / 8);
  return /^alloca i8, i\d+ ([%\w."]+)/.exec(text)?.[1] ?? null;
}

/**
 * Why the surviving wipes do not show that every wipe survived, or null when they
 * do.
 *
 * @param {object[]} wipes the calls found at the declared places (`effectSites`)
 * @param {(instruction: object) => string} where a name for an instruction in a message
 */
export function doubtAboutPaths(ir, f, wipes, where) {
  const p = pointers(f);
  const targetOf = (site) => p.target(valueOf(callArguments(site.text)[0]));
  const lengthsOf = (site) => callArguments(site.text).slice(1).map(valueOf);
  // Every call that clears, declared or not.
  const clearing = f.instructions.filter(({ text }) => isCall(text)).map((instruction) => ({ callee: calleeOf(instruction.text) ?? '', instruction, text: instruction.text }))
    .filter((site) => fillOf(site) === 'zero').concat(wipes);
  const locals = [...p.defs].filter(([, rhs]) => /^alloca\b/.test(rhs)).map(([object]) => ({ kind: 'local', object }));
  for (const wipe of wipes.filter((w) => isRemovable(ir, w))) {
    const target = targetOf(wipe);
    const at = `the ${wipe.callee} on line ${wipe.line}`;
    if (target.object === null) return `${at} does not clear one particular object`;
    // `for (i < 2) memset(all[i], 0, n)` is one call in the source and clears two
    // buffers. Unrolled, the copy for the caller's buffer stays and the one for a
    // buffer of this function is dead. Copies of one call mostly have one length.
    const twin = target.kind === 'local' ? undefined : locals.find((local) => {
      const size = sizeOf(f, p, local);
      return size !== null && lengthsOf(wipe).includes(size) && leftDirty(ir, f, p, local.object, new Set(clearing
        .filter((w) => targetOf(w).object === local.object && targetOf(w).whole && lengthsOf(w).includes(size)).map((w) => w.instruction))) !== null;
    });
    if (twin) return `${at} is there, and a buffer of the function itself with the same size is left as it was. If that call clears more than one buffer, the wipe of that one was deleted`;
    if (['pointer', 'loaded', 'global'].includes(target.kind)) {
      // The caller, or somebody else, can still read it, so no copy of the call was
      // dead. The exception is an object this function frees.
      const freed = f.instructions.some(({ text }) => isCall(text) && DEALLOCATES.test(calleeOf(text) ?? '')
        && p.operands(text).some((v) => p.target(v).object === target.object || p.reach(v).has(target.object)));
      if (freed) return `${at} clears an object the function did not allocate and does free, and how big it is does not show`;
      if (target.kind === 'loaded' && p.contents.size > 0) return `${at} clears through a pointer that was read back from memory`;
      continue;
    }
    // A wipe of a part says nothing about the other parts, and `for (i < 2)
    // memset(k[i], …)` is two wipes at one place.
    const size = sizeOf(f, p, target);
    const lengths = lengthsOf(wipe);
    const allocated = target.kind === 'result' ? callArguments(f.instructions.find(({ text }) => text.startsWith(`${target.object} = `)).text).map(valueOf) : [];
    if (!target.whole || !(size === null ? lengths.some((l) => allocated.includes(l) && l !== '0') : lengths.includes(size))) {
      return `${at} is not seen to clear the whole of its buffer, and the rest of it may have had a wipe of its own`;
    }
    const cleaners = new Set(wipes.filter((w) => {
      const t = targetOf(w);
      return t.object === target.object && t.whole && lengthsOf(w).some((l) => lengths.includes(l) && (l === size || allocated.includes(l)));
    }).map((w) => w.instruction));
    const dirty = leftDirty(ir, f, p, target.object, cleaners);
    if (dirty !== null) {
      return `after ${dirty === ENTRY ? 'the entry' : where(dirty)} there is a way to the end of the function with no declared wipe on it. Either the source has none there, or `
        + 'the optimiser copied one and deleted the copy';
    }
  }
  return null;
}

/**
 * With a declared wipe missing: may it have been merged into one that is left?
 *
 * LLVM turns two wipes of neighbouring fields into one call with the position of
 * one of them. A merged wipe is the last thing done to its object. A wipe that
 * was deleted leaves some local object dirty.
 *
 * @param {object[]} left every zero-filling call still in the function
 * @param {(site: object) => boolean} declared
 */
export function mayBeMerged(ir, f, left, declared) {
  if (left.length === 0) return false;
  const p = pointers(f);
  const wipes = new Set(left.map((s) => s.instruction));
  const dirty = (object) => leftDirty(ir, f, p, object, wipes) !== null;
  const last = left.filter((site) => {
    const { object } = p.target(valueOf(callArguments(site.text)[0]));
    return object === null || !dirty(object);
  });
  if (last.some(declared)) return true;
  const locals = [...p.defs].filter(([, rhs]) => /^alloca\b/.test(rhs)).map(([v]) => v);
  return last.length > 0 && !locals.some(dirty);
}
