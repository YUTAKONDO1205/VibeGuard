/**
 * The buffer-sensor reading: per aggregate object of the target function, the
 * writes into it that survive in the post-optimisation LLVM IR of two builds,
 * stock and sensor, and the writes present only in the sensor build.
 *
 * Pure functions over the text of clang's `-S -emit-llvm` output: nothing here
 * compiles or reads a file. Written in the style of
 * compiler/eval/repair-loop/tools/lib/ir-pin-reading.mjs, and, like the
 * study's fence requires, without any callee-name table and without looking
 * at a stored value:
 *
 *   - an OBJECT is an alloca the sensor plugin numbered at pipeline start: it
 *     carries `!gwbs.obj !N`, and node !N is listed in `!gwbs.census` as
 *     !{!"<fn>", i32 <index>, i64 <bytes>, !"<name>", !"<state>", i32 <barriers>, !"<refused>"}.
 *     Both builds load the plugin (stock in -gwbs-mode=tag, which adds the
 *     census and nothing else), so the index names the same object in both.
 *   - a WRITE into an object is
 *       * a `store` whose pointer operand derives from the object (through
 *         getelementptr, phi, select, bitcast, addrspacecast), or
 *       * a call or invoke that is handed a pointer deriving from the object,
 *         unless its declared effects say it cannot write through it: the
 *         parameter (at the declaration or the call) is `readonly`/`readnone`,
 *         or the function's `memory(...)` attribute allows no write to argument
 *         memory. An indirect call, or a callee with no such attribute, may
 *         write. `definite` = the parameter is `writeonly`, or memory(...)
 *         allows argument memory writes only.
 *       * an inline asm handed such a pointer, other than the sensor's own
 *         barrier (kind `asm`).
 *     The lifetime markers (llvm.lifetime.start/end) are not writes: the
 *     prereg lists lifetime markers among the effect descriptions a detector
 *     may use, and they are the only intrinsic recognised by name here.
 *   - the SENSOR BARRIER is the plugin's exact form,
 *       call void asm sideeffect "", "r,~{memory}"(ptr %obj)
 *     one operand, constraint string exactly "r,~{memory}" (an asm written in
 *     C carries clang's extra x86 clobbers, so it never prints this way).
 *     It is counted per object as a reader, never as a write.
 *
 * A write is described by {kind, bytes, off, vol, definite}: kind store / call
 * / asm; bytes = the stored type's size (a store) or the argument's
 * dereferenceable(N) (a call), null when unknown; off = the constant byte
 * offset into the object when every step is constant, else null; vol = a
 * volatile store. No value, no callee name. The writes "present only in the
 * sensor build" are the multiset difference sensor - stock over those keys,
 * and `delta` is its size: a final overwrite the optimiser removed in stock.
 */

/** Split on `sep` outside (), [], {}, <> and string quotes. */
export function splitTop(s, sep = ',') {
  const out = [];
  let depth = 0, cur = '', inStr = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"' && s[i - 1] !== '\\') inStr = !inStr;
    if (!inStr) {
      if ('([{<'.includes(ch)) depth++;
      else if (')]}>'.includes(ch)) depth--;
      if (ch === sep && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    }
    cur += ch;
  }
  if (cur.trim() !== '') out.push(cur.trim());
  return out;
}

/** The text between the bracket at `open` and its match (exclusive), or null. */
export function balanced(s, open) {
  const pairs = { '(': ')', '[': ']', '{': '}', '<': '>' };
  const o = s[open], c = pairs[o];
  if (!c) return null;
  let depth = 0, inStr = false;
  for (let i = open; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"' && s[i - 1] !== '\\') inStr = !inStr;
    if (inStr) continue;
    if ('([{<'.includes(ch)) depth++;
    else if (')]}>'.includes(ch)) { depth--; if (depth === 0) return ch === c ? s.slice(open + 1, i) : null; }
  }
  return null;
}

/** The leading IR type of `s` and the rest: `<4 x i32> <...>` -> ['<4 x i32>', '<...>']. */
export function leadingType(s) {
  const t = s.trimStart();
  if (t.startsWith('<{')) {
    const b = balanced(t, 0);
    if (b === null) return [t, ''];
    return [t.slice(0, b.length + 2), t.slice(b.length + 2).trim()];
  }
  if ('<[{'.includes(t[0])) {
    const b = balanced(t, 0);
    if (b === null) return [t, ''];
    return [t.slice(0, b.length + 2), t.slice(b.length + 2).trim()];
  }
  const m = /^(\S+)(?:\s+(.*))?$/s.exec(t);
  if (!m) return ['', ''];
  // `ptr addrspace(1)` is one type.
  if (m[1] === 'ptr' && m[2] && /^addrspace\(\d+\)/.test(m[2])) {
    const a = /^addrspace\(\d+\)/.exec(m[2])[0];
    return [`ptr ${a}`, m[2].slice(a.length).trim()];
  }
  return [m[1], (m[2] || '').trim()];
}

/** Size in bytes of an IR type this reader knows (iN, ptr, float types, vectors and arrays of them); null otherwise. */
export function typeBytes(ty) {
  const t = String(ty).trim();
  let m = /^i(\d+)$/.exec(t);
  if (m) return Number(m[1]) % 8 === 0 ? Number(m[1]) / 8 : null;
  if (t === 'ptr' || /^ptr addrspace\(\d+\)$/.test(t)) return 8;
  if (t === 'float') return 4;
  if (t === 'double') return 8;
  if (t === 'half' || t === 'bfloat') return 2;
  if (t === 'x86_fp80') return 16;
  if (t === 'fp128') return 16;
  m = /^<\s*(\d+)\s+x\s+(.+)>$/.exec(t) ?? /^\[\s*(\d+)\s+x\s+(.+)\]$/.exec(t);
  if (m) { const e = typeBytes(m[2]); return e === null ? null : Number(m[1]) * e; }
  return null;
}

const LOCAL = /^%(?:[-a-zA-Z$._0-9]+|"(?:[^"\\]|\\.)*")$/;
const lastToken = (s) => String(s).trim().split(/\s+/).pop();
const isLocal = (tok) => LOCAL.test(tok);

/** `!N = !{...}` (and `distinct !{...}`) -> Map(N -> inner text). */
export function parseMetadata(text) {
  const out = new Map();
  const re = /^!(\d+) = (?:distinct )?!\{(.*)\}\s*$/gm;
  let m;
  while ((m = re.exec(text)) !== null) out.set(m[1], m[2]);
  return out;
}

const mdString = (op) => { const m = /^!"((?:[^"\\]|\\.)*)"$/.exec(op.trim()); return m ? m[1] : null; };
const mdInt = (op) => { const m = /^i\d+\s+(-?\d+)$/.exec(op.trim()); return m ? Number(m[1]) : null; };

/** The census nodes: [{md, fn, idx, bytes, name, state, barriers, refused}] in `!gwbs.census` order. */
export function readCensus(text) {
  const md = parseMetadata(text);
  const m = /^!gwbs\.census = !\{(.*)\}\s*$/m.exec(text);
  if (!m) return [];
  return splitTop(m[1]).map((ref) => {
    const id = ref.replace(/^!/, '');
    const ops = splitTop(md.get(id) ?? '');
    return {
      md: id,
      fn: mdString(ops[0] ?? ''),
      idx: mdInt(ops[1] ?? ''),
      bytes: mdInt(ops[2] ?? ''),
      name: mdString(ops[3] ?? ''),
      state: mdString(ops[4] ?? ''),
      barriers: mdInt(ops[5] ?? ''),
      refused: mdString(ops[6] ?? ''),
    };
  });
}

/** `attributes #N = { ... }` -> Map('#N' -> text). */
export function parseAttributeGroups(text) {
  const out = new Map();
  const re = /^attributes (#\d+) = \{(.*)\}\s*$/gm;
  let m;
  while ((m = re.exec(text)) !== null) out.set(m[1], m[2]);
  return out;
}

/** The callee token of a call or invoke line (after the keyword), with the index of its `(`. */
function calleeOf(line, from) {
  const re = /(@(?:[-a-zA-Z$._0-9]+|"(?:[^"\\]|\\.)*")|%(?:[-a-zA-Z$._0-9]+|"(?:[^"\\]|\\.)*"))\s*\(/g;
  re.lastIndex = from;
  const m = re.exec(line);
  if (!m) return null;
  return { callee: m[1], open: m.index + m[0].length - 1 };
}

/** Text after the argument list's `)`: the function attributes of a call or a declaration. */
function afterArgs(line, open) {
  const inner = balanced(line, open);
  if (inner === null) return '';
  return line.slice(open + inner.length + 2);
}

/** Function and parameter attributes of every `declare` / `define`: Map(callee -> {params:[text], fnAttrs:text}). */
export function parseDeclarations(text) {
  const groups = parseAttributeGroups(text);
  const out = new Map();
  for (const line of text.split('\n')) {
    if (!/^(declare|define)\b/.test(line)) continue;
    const c = calleeOf(line, 0);
    if (!c) continue;
    const inner = balanced(line, c.open) ?? '';
    const tail = afterArgs(line, c.open);
    let fnAttrs = tail;
    for (const g of tail.match(/#\d+/g) ?? []) fnAttrs += ` ${groups.get(g) ?? ''}`;
    out.set(c.callee.replace(/^@/, ''), { params: splitTop(inner), fnAttrs });
  }
  return out;
}

/**
 * What a `memory(...)` attribute allows on argument memory: 'write' (writes
 * only), 'readwrite', 'read', 'none', or null when there is no memory
 * attribute (unknown: may write).
 */
export function argmemEffect(attrs) {
  const m = /\bmemory\(([^)]*)\)/.exec(attrs ?? '');
  if (!m) return null;
  let dflt = null, arg = null;
  for (const part of m[1].split(',').map((x) => x.trim()).filter(Boolean)) {
    const kv = /^(\w+)\s*:\s*(\w+)$/.exec(part);
    if (kv) { if (kv[1] === 'argmem') arg = kv[2]; }
    else dflt = part;
  }
  return arg ?? dflt ?? 'none';
}

const NO_WRITE_PARAM = /(^|\s)(readonly|readnone)(\s|$)/;
const WRITEONLY_PARAM = /(^|\s)writeonly(\s|$)/;

/** Is the call able to write through argument `i`? -> {may, definite}. Pure over the strings. */
export function callWrites({ argText, declParam, declFnAttrs, siteFnAttrs }) {
  if (NO_WRITE_PARAM.test(argText ?? '') || NO_WRITE_PARAM.test(declParam ?? '')) return { may: false, definite: false };
  const site = argmemEffect(siteFnAttrs);
  const decl = argmemEffect(declFnAttrs);
  const eff = site ?? decl;
  if (eff !== null && !/write/.test(eff)) return { may: false, definite: false };
  const definite = WRITEONLY_PARAM.test(declParam ?? '') || WRITEONLY_PARAM.test(argText ?? '') || eff === 'write';
  return { may: true, definite };
}

/** The sensor plugin's barrier, exactly: an empty side-effecting asm, constraint "r,~{memory}", one operand. */
export function isSensorBarrier(line) {
  const m = /\bcall void asm sideeffect "", "r,~\{memory\}"\(/.exec(line);
  if (!m) return false;
  const args = balanced(line, m.index + m[0].length - 1);
  return args !== null && splitTop(args).length === 1;
}

/** The body lines of `define ... @fn(` up to the closing `}` at column 0, or null. */
export function functionLines(text, fn) {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!/^define\b/.test(lines[i])) continue;
    const c = calleeOf(lines[i], 0);
    if (!c || c.callee.replace(/^@/, '').replace(/^"|"$/g, '') !== fn) continue;
    let j = i + 1;
    while (j < lines.length && lines[j] !== '}') j++;
    if (j >= lines.length) return null;
    return lines.slice(i + 1, j);
  }
  return null;
}

/** Constant byte offset of a getelementptr's indices over its source type, or null. */
export function gepOffset(srcTy, idxParts) {
  const consts = [];
  for (const p of idxParts) {
    const [, v] = leadingType(p);
    const t = lastToken(v || p);
    if (!/^-?\d+$/.test(t)) return null;
    consts.push(Number(t));
  }
  if (consts.length === 0) return 0;
  let ty = srcTy.trim();
  const sz = typeBytes(ty);
  if (sz === null) return null;
  let off = consts[0] * sz;
  for (let k = 1; k < consts.length; k++) {
    const m = /^\[\s*(\d+)\s+x\s+(.+)\]$/.exec(ty) ?? /^<\s*(\d+)\s+x\s+(.+)>$/.exec(ty);
    if (!m) return null; // a struct step: no layout here
    ty = m[2].trim();
    const e = typeBytes(ty);
    if (e === null) return null;
    off += consts[k] * e;
  }
  return off;
}

/**
 * Read one function of one build: the tagged objects present, and every
 * write and barrier attributed to an object.
 * -> { present, objects: Map(idx -> {allocas, writes: [desc], barriers}),
 *      untaggedAllocas, untaggedWrites, unknownWrites, otherBarriers }
 */
// VG-SMELL-003 fires here on length and branch count. Its premise, an
// authorization gap hidden in a long handler body, does not hold: this parses
// the LLVM IR text of one built function and attributes writes to objects. No
// principal, request or authorization decision is involved.
// vibeguard:disable-next-line VG-SMELL-003
export function readFunction(text, fn) {
  const body = functionLines(text, fn);
  if (body === null) return { present: false, objects: new Map(), untaggedAllocas: 0, untaggedWrites: 0, unknownWrites: 0, otherBarriers: 0 };
  const census = readCensus(text);
  const byMd = new Map(census.filter((c) => c.fn === fn).map((c) => [c.md, c]));
  const decls = parseDeclarations(text);
  const groups = parseAttributeGroups(text);

  // Definitions: value -> {op, ...}
  const defs = new Map();
  for (const line of body) {
    const m = /^\s*(%(?:[-a-zA-Z$._0-9]+|"(?:[^"\\]|\\.)*")) = (.*)$/.exec(line);
    if (!m) continue;
    const v = m[1], rhs = m[2];
    let k;
    if ((k = /^alloca\b/.exec(rhs))) {
      const t = /!gwbs\.obj !(\d+)/.exec(rhs);
      const c = t ? byMd.get(t[1]) : null;
      defs.set(v, { op: 'alloca', idx: c ? c.idx : null });
    } else if ((k = /^getelementptr\s+(?:(?:inbounds|nuw|nusw|inrange\(\S+\))\s+)*(.*)$/.exec(rhs))) {
      const parts = splitTop(k[1]);
      const srcTy = parts[0];
      const base = lastToken(parts[1] ?? '');
      defs.set(v, { op: 'gep', base, off: gepOffset(srcTy, parts.slice(2)) });
    } else if ((k = /^phi\s+(?:\S+\s+)*?ptr\s+(.*)$/.exec(rhs))) {
      const ins = [...k[1].matchAll(/\[\s*([^,\]]+?)\s*,/g)].map((x) => x[1].trim());
      defs.set(v, { op: 'merge', from: ins });
    } else if ((k = /^select\s+(?:\S+\s+)*?i1\s+\S+,\s*(.*)$/.exec(rhs))) {
      const parts = splitTop(k[1]);
      defs.set(v, { op: 'merge', from: parts.map(lastToken) });
    } else if ((k = /^(?:bitcast|addrspacecast)\s+ptr(?:\s+addrspace\(\d+\))?\s+(\S+)\s+to\b/.exec(rhs))) {
      defs.set(v, { op: 'gep', base: k[1], off: 0 });
    }
  }

  // Underlying object of a value: {obj: idx | 'untagged' | null(unknown), off}.
  const memo = new Map();
  const resolve = (v, stack = new Set()) => {
    if (memo.has(v)) return memo.get(v);
    if (stack.has(v)) return { cycle: true };
    const d = defs.get(v);
    let r = { obj: null, off: null };
    if (d && d.op === 'alloca') r = d.idx === null ? { obj: 'untagged', off: 0 } : { obj: d.idx, off: 0 };
    else if (d && d.op === 'gep') {
      stack.add(v);
      const b = isLocal(d.base) ? resolve(d.base, stack) : { obj: null, off: null };
      stack.delete(v);
      r = b.cycle ? b : { obj: b.obj, off: b.off === null || d.off === null ? null : b.off + d.off };
    } else if (d && d.op === 'merge') {
      stack.add(v);
      const all = d.from.map((x) => (isLocal(x) ? resolve(x, stack) : { obj: null, off: null }));
      const rs = all.filter((x) => !x.cycle);
      const looped = rs.length < all.length; // a loop-carried incoming: the offset moves
      stack.delete(v);
      if (rs.length === 0) r = { cycle: true };
      else if (rs.every((x) => x.obj !== null && x.obj === rs[0].obj)) {
        r = { obj: rs[0].obj, off: !looped && rs.every((x) => x.off !== null && x.off === rs[0].off) ? rs[0].off : null };
      } else r = { obj: null, off: null };
    }
    if (!r.cycle) memo.set(v, r);
    return r;
  };

  const objects = new Map();
  const obj = (idx) => {
    if (!objects.has(idx)) objects.set(idx, { allocas: 0, writes: [], barriers: 0 });
    return objects.get(idx);
  };
  for (const d of defs.values()) if (d.op === 'alloca' && d.idx !== null) obj(d.idx).allocas++;
  let untaggedAllocas = 0, untaggedWrites = 0, unknownWrites = 0, otherBarriers = 0;
  for (const d of defs.values()) if (d.op === 'alloca' && d.idx === null) untaggedAllocas++;

  const attribute = (ptrTok, desc) => {
    if (!isLocal(ptrTok)) { unknownWrites++; return; }
    const r = resolve(ptrTok);
    if (r.cycle || r.obj === null) { unknownWrites++; return; }
    if (r.obj === 'untagged') { untaggedWrites++; return; }
    obj(r.obj).writes.push({ ...desc, off: desc.off === undefined ? r.off : desc.off });
  };

  for (const line of body) {
    let m;
    if ((m = /^\s*store\s+(.*)$/.exec(line))) {
      let rest = m[1];
      let vol = false;
      for (;;) {
        const w = /^(atomic|volatile)\s+/.exec(rest);
        if (!w) break;
        if (w[1] === 'volatile') vol = true;
        rest = rest.slice(w[0].length);
      }
      const parts = splitTop(rest);
      const [ty] = leadingType(parts[0] ?? '');
      const ptr = lastToken(parts[1] ?? '');
      attribute(ptr, { kind: 'store', bytes: typeBytes(ty), vol, definite: true });
      continue;
    }
    const call = /(?:^|\s)(call|invoke)\s/.exec(line);
    if (!call) continue;
    const from = call.index + call[0].length;
    if (/^\s*(?:\S+\s+)*?asm\b/.test(line.slice(from)) && /\basm\s+(sideeffect\s+)?(alignstack\s+)?(inteldialect\s+)?(unwind\s+)?"/.test(line)) {
      const am = /\basm\b[^"]*"(?:[^"\\]|\\.)*"\s*,\s*"(?:[^"\\]|\\.)*"\s*\(/.exec(line);
      if (!am) continue;
      const args = splitTop(balanced(line, am.index + am[0].length - 1) ?? '');
      const barrier = isSensorBarrier(line);
      for (const a of args) {
        const [ty, rest] = leadingType(a);
        if (!/^ptr\b/.test(ty)) continue;
        const tok = lastToken(rest);
        if (!isLocal(tok)) continue;
        const r = resolve(tok);
        if (barrier) {
          if (!r.cycle && r.obj !== null && r.obj !== 'untagged') obj(r.obj).barriers++;
          else otherBarriers++;
        } else if (!r.cycle && r.obj !== null) {
          if (r.obj === 'untagged') untaggedWrites++;
          else obj(r.obj).writes.push({ kind: 'asm', bytes: null, off: r.off, vol: false, definite: false });
        }
      }
      continue;
    }
    const c = calleeOf(line, from);
    if (!c) continue;
    const name = c.callee.replace(/^@/, '').replace(/^"|"$/g, '');
    if (c.callee.startsWith('@') && /^llvm\.lifetime\.(start|end)\b/.test(name)) continue;
    const inner = balanced(line, c.open);
    if (inner === null) continue;
    const args = splitTop(inner);
    const decl = c.callee.startsWith('@') ? decls.get(name) : null;
    let siteFnAttrs = afterArgs(line, c.open);
    for (const g of siteFnAttrs.match(/#\d+/g) ?? []) siteFnAttrs += ` ${groups.get(g) ?? ''}`;
    args.forEach((a, i) => {
      const [ty, rest] = leadingType(a);
      if (!/^ptr\b/.test(ty)) return;
      const tok = lastToken(rest);
      if (!isLocal(tok)) return;
      const w = callWrites({ argText: rest, declParam: decl ? decl.params[i] : null, declFnAttrs: decl ? decl.fnAttrs : null, siteFnAttrs });
      if (!w.may) return;
      const dm = /\bdereferenceable\((\d+)\)/.exec(rest);
      attribute(tok, { kind: 'call', bytes: dm ? Number(dm[1]) : null, vol: false, definite: w.definite });
    });
  }
  return { present: true, objects, untaggedAllocas, untaggedWrites, unknownWrites, otherBarriers };
}

/** The multiset key of a write. */
export const writeKey = (w) => `${w.kind}|${w.bytes ?? '?'}|${w.off ?? '?'}|${w.vol ? 'v' : '-'}|${w.definite ? 'd' : '-'}`;

/** Multiset difference a - b over writeKey, as the list of keys left. */
export function multisetMinus(a, b) {
  const count = new Map();
  for (const w of b) { const k = writeKey(w); count.set(k, (count.get(k) ?? 0) + 1); }
  const out = [];
  for (const w of a) {
    const k = writeKey(w);
    const n = count.get(k) ?? 0;
    if (n > 0) count.set(k, n - 1);
    else out.push(k);
  }
  return out.sort();
}

/**
 * Compare the stock and the sensor build of one target function.
 * -> { fn, stockPresent, sensorPresent, censusAgrees, objects: [row], untagged..., unknown... }
 * One row per census object of `fn` (the sensor build's census):
 *   { object, bytes, name, state, barriersPlaced, barriersSeen, stockPresent,
 *     sensorPresent, stockWrites, sensorWrites, delta, onlyStock, sensorOnly: [key] }
 * `name` is carried for the scorer's join with the labels only.
 */
export function compareBuilds(stockText, sensorText, fn) {
  const cs = readCensus(stockText).filter((c) => c.fn === fn);
  const cz = readCensus(sensorText).filter((c) => c.fn === fn);
  const censusAgrees = cs.length === cz.length
    && cs.every((c, k) => c.idx === cz[k].idx && c.bytes === cz[k].bytes && c.name === cz[k].name);
  const st = readFunction(stockText, fn);
  const sz = readFunction(sensorText, fn);
  const objects = cz.map((c) => {
    const a = st.objects.get(c.idx) ?? { allocas: 0, writes: [], barriers: 0 };
    const b = sz.objects.get(c.idx) ?? { allocas: 0, writes: [], barriers: 0 };
    const sensorOnly = multisetMinus(b.writes, a.writes);
    const stockOnly = multisetMinus(a.writes, b.writes);
    return {
      object: c.idx,
      bytes: c.bytes,
      name: c.name,
      state: c.state,
      refused: c.refused || null,
      barriersPlaced: c.barriers,
      barriersSeen: b.barriers,
      stockPresent: a.allocas > 0,
      sensorPresent: b.allocas > 0,
      stockWrites: a.writes.length,
      sensorWrites: b.writes.length,
      delta: sensorOnly.length,
      onlyStock: stockOnly.length,
      sensorOnly,
    };
  });
  return {
    fn,
    stockPresent: st.present,
    sensorPresent: sz.present,
    censusAgrees,
    censusStock: cs.length,
    censusSensor: cz.length,
    objects,
    stockUntaggedAllocas: st.untaggedAllocas,
    sensorUntaggedAllocas: sz.untaggedAllocas,
    stockUntaggedWrites: st.untaggedWrites,
    sensorUntaggedWrites: sz.untaggedWrites,
    stockUnknownWrites: st.unknownWrites,
    sensorUnknownWrites: sz.unknownWrites,
    stockStrayBarriers: st.otherBarriers + [...st.objects.values()].reduce((s, o) => s + o.barriers, 0),
  };
}
