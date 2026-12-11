/**
 * Per-object facts of the target function, read from clang-18's FULL AST JSON
 * (no -ast-dump-filter: the callee declarations have to be visible). Pure:
 * JSON text (or parsed) + the file's bytes in, a summary out.
 *
 * The unit is the stmt-v1 object list of ../../base/lib/stmts.mjs (imported, not
 * copied): local aggregates and pointer parameters are `candidate: true`. This
 * module adds, per object, what the object does in the function:
 *
 *   calls      every call in the target function, with the callee's class and,
 *              per argument, the object it designates and the parameter kind
 *   assigns    every `=`, compound assignment and initialiser: the object the
 *              left side designates and the objects the right side reads
 *   returns    the objects a return expression reads
 *
 * Callee class, decided by where the callee is declared and whether it has a
 * body - never by its name:
 *   def   some declaration of the callee in the translation unit has a body
 *   ext   no body, declared (not implicitly) in the main file: the file's own
 *         externs, the same notion the study's role table uses
 *   lib   no body, declared only in an included header, or implicit
 *   ind   a call through an expression (no declaration to read)
 * The callee's name is used as the IDENTITY that joins its redeclarations, and
 * it is carried as a token for the vocabulary arm (A1). It is never compared to
 * a constant.
 *
 * Parameter kind, from the callee's declared parameter type:
 *   out   pointer (or array) to non-const: the callee may write through it
 *   in    pointer (or array) to const
 *   val   anything else
 *   var   an argument past the last declared parameter of a variadic callee
 *   unk   no prototype
 */
import { parseAstStream, stmtsFromAst, fileOffset, lineOf, newlineOffsets } from '../../base/lib/stmts.mjs';

export const FLOW_SCHEMA = 'sr-flow-v2'; // v2: sizeof operands are no longer reads (v1 counted them)

const realNode = (x) => !!x && typeof x === 'object' && typeof x.kind === 'string';
const kids = (n) => (n && Array.isArray(n.inner) ? n.inner : []);

/**
 * File attribution of every top-level FunctionDecl. clang writes a location's
 * "file" only when it differs from the previously written one, in print order,
 * so the current file is tracked over every location object in document order
 * (key order of the parsed JSON is the order clang wrote).
 * @returns {Map<string, {name, hasBody, inMain, implicit, storageClass, params: string[], variadic, type}[]>}
 */
export function functionDecls(tu, mainFile) {
  const out = new Map();
  let file = null;
  const seeLoc = (o) => {
    if (!o || typeof o !== 'object') return;
    if (o.spellingLoc || o.expansionLoc) { seeLoc(o.spellingLoc); seeLoc(o.expansionLoc); return; }
    if (typeof o.file === 'string') file = o.file;
  };
  const visit = (node, depth, topLevel) => {
    if (Array.isArray(node)) { for (const x of node) visit(x, depth, topLevel); return; }
    if (!node || typeof node !== 'object') return;
    let fileAtLoc = null;
    for (const k of Object.keys(node)) {
      if (k === 'loc') { seeLoc(node.loc); fileAtLoc = file; }
      else if (k === 'range') { seeLoc(node.range && node.range.begin); if (fileAtLoc === null) fileAtLoc = file; seeLoc(node.range && node.range.end); }
      else if (k === 'inner') {
        const isTop = node.kind === 'TranslationUnitDecl' || node.kind === 'LinkageSpecDecl';
        visit(node.inner, depth + 1, isTop);
      }
    }
    if (topLevel && node.kind === 'FunctionDecl' && node.name) {
      const params = kids(node).filter((c) => c.kind === 'ParmVarDecl').map((p) => (p.type && (p.type.desugaredQualType || p.type.qualType)) || '');
      const type = (node.type && node.type.qualType) || '';
      const rec = {
        name: node.name,
        hasBody: kids(node).some((c) => c.kind === 'CompoundStmt'),
        inMain: !node.isImplicit && fileAtLoc === mainFile,
        implicit: !!node.isImplicit,
        storageClass: node.storageClass || null,
        params,
        variadic: /\.\.\.\s*\)\s*$/.test(type),
        type,
      };
      if (!out.has(rec.name)) out.set(rec.name, []);
      out.get(rec.name).push(rec);
    }
  };
  visit(tu, 0, false);
  return out;
}

/** 'def' | 'ext' | 'lib' for a callee name, from all its declarations. */
export function calleeClass(decls) {
  if (!decls || decls.length === 0) return 'lib';
  if (decls.some((d) => d.hasBody)) return 'def';
  if (decls.some((d) => d.inMain)) return 'ext';
  return 'lib';
}

/** Parameter kind of a declared parameter type string (see header). */
export function paramKind(t) {
  let s = String(t || '').trim();
  if (!s) return 'unk';
  if (/\(\s*\*/.test(s)) return 'val'; // function pointer
  const arr = /^(.*?)\s*\[[^\]]*\]\s*$/.exec(s);
  let pointee;
  if (arr) pointee = arr[1];
  else {
    s = s.replace(/(\s*\b(?:const|volatile|restrict|__restrict|__restrict__)\b)+\s*$/, '');
    const i = s.lastIndexOf('*');
    if (i < 0) return 'val';
    pointee = s.slice(0, i).trim();
  }
  const pointeeConst = pointee.includes('*') ? /\*\s*const\s*$/.test(pointee) : /\bconst\b/.test(pointee);
  return pointeeConst ? 'in' : 'out';
}

const STRIP = new Set(['ImplicitCastExpr', 'CStyleCastExpr', 'ParenExpr', 'ConstantExpr', 'ExprWithCleanups', 'FullExpr']);
const isPtrOrArrType = (n) => /\*|\[/.test((n && n.type && (n.type.desugaredQualType || n.type.qualType)) || '');

/** The variable an expression designates as an object (decl id), or null. */
export function baseDecl(n) {
  for (let g = 0; realNode(n) && g < 64; g++) {
    if (STRIP.has(n.kind)) { n = kids(n)[0]; continue; }
    if (n.kind === 'UnaryOperator' && (n.opcode === '&' || n.opcode === '*' || n.opcode === '++' || n.opcode === '--')) { n = kids(n)[0]; continue; }
    if (n.kind === 'ArraySubscriptExpr') { const k = kids(n); n = isPtrOrArrType(k[0]) || !isPtrOrArrType(k[1]) ? k[0] : k[1]; continue; }
    if (n.kind === 'MemberExpr') { n = kids(n)[0]; continue; }
    if (n.kind === 'BinaryOperator' && (n.opcode === '+' || n.opcode === '-')) { n = kids(n).find(isPtrOrArrType) || null; continue; }
    if (n.kind === 'DeclRefExpr') {
      const d = n.referencedDecl;
      return d && (d.kind === 'VarDecl' || d.kind === 'ParmVarDecl') ? d.id : null;
    }
    return null;
  }
  return null;
}

/**
 * Decl ids of every variable the expression reads or names. The operand of
 * sizeof / alignof is not evaluated and is skipped: `f(key, sizeof key)` does
 * not read key's contents in its second argument.
 */
export function refsIn(n, acc = new Set()) {
  if (!realNode(n)) return acc;
  if (n.kind === 'UnaryExprOrTypeTraitExpr') return acc;
  if (n.kind === 'DeclRefExpr') {
    const d = n.referencedDecl;
    if (d && (d.kind === 'VarDecl' || d.kind === 'ParmVarDecl')) acc.add(d.id);
  }
  for (const c of kids(n)) refsIn(c, acc);
  return acc;
}

export function hasCall(n) {
  if (!realNode(n)) return false;
  if (n.kind === 'CallExpr') return true;
  return kids(n).some(hasCall);
}

function calleeNameOf(call) {
  let c = kids(call)[0];
  for (let g = 0; realNode(c) && g < 8 && STRIP.has(c.kind); g++) c = kids(c)[0];
  if (realNode(c) && c.kind === 'DeclRefExpr' && c.referencedDecl && c.referencedDecl.kind === 'FunctionDecl') return c.referencedDecl.name;
  return null;
}

function findTarget(tu, fn) {
  const stack = [tu];
  while (stack.length) {
    const d = stack.shift();
    if (!realNode(d)) continue;
    if (d.kind === 'FunctionDecl' && d.name === fn && kids(d).some((c) => c.kind === 'CompoundStmt')) return d;
    if (d.kind === 'TranslationUnitDecl' || d.kind === 'LinkageSpecDecl') stack.push(...kids(d));
  }
  return null;
}

/** Byte size of a builtin C type string, or null. */
export function builtinSize(t) {
  const s = String(t || '').replace(/\b(const|volatile|signed|restrict)\b/g, ' ').replace(/\s+/g, ' ').trim();
  if (/\*/.test(s)) return 8;
  const table = [
    [/^(unsigned )?char$/, 1], [/^_Bool$/, 1], [/^(unsigned )?short( int)?$/, 2], [/^(unsigned )?int$/, 4], [/^unsigned$/, 4],
    [/^(unsigned )?long( int)?$/, 8], [/^(unsigned )?long long( int)?$/, 8], [/^float$/, 4], [/^double$/, 8], [/^long double$/, 16],
    [/^__int128$/, 16], [/^unsigned __int128$/, 16],
  ];
  for (const [re, n] of table) if (re.test(s)) return n;
  return null;
}

const ONE_BYTE = (t) => builtinSize(t) === 1 && !/\*/.test(String(t || ''));

/**
 * The summary of one file.
 * @param {string|object[]} ast      full -ast-dump=json text, or parsed declarations
 * @param {Buffer} srcBytes
 * @param {string} fn                target function
 * @param {string} mainFile          the path clang was given (as clang prints it)
 */
// VG-SMELL-003 fires here on length and branch count. Its premise, an
// authorization gap hidden in a long handler body, does not hold: this reads a
// clang AST dump of a test function and summarises its data flow. No principal,
// request or authorization decision is involved.
// vibeguard:disable-next-line VG-SMELL-003
export function flowSummary(ast, srcBytes, fn, mainFile) {
  const decls = typeof ast === 'string' ? parseAstStream(ast) : ast;
  const tu = decls.find((d) => d && d.kind === 'TranslationUnitDecl') || { kind: 'TranslationUnitDecl', inner: decls };
  const buf = Buffer.isBuffer(srcBytes) ? srcBytes : Buffer.from(srcBytes);
  const rec = stmtsFromAst([tu], buf, fn, { file: null });
  const fnDecls = functionDecls(tu, mainFile);
  const target = findTarget(tu, fn);
  const nl = newlineOffsets(buf);

  // decl id -> stmt-v1 object id (same id rule as stmts.mjs: role:name@offset)
  const declToObj = new Map();
  const roleOf = new Map();
  for (const p of kids(target).filter((c) => c.kind === 'ParmVarDecl')) {
    if (!p.name) continue;
    declToObj.set(p.id, `param:${p.name}@${fileOffset(p.loc)}`);
    roleOf.set(p.id, 'param');
  }
  const body = kids(target).find((c) => c.kind === 'CompoundStmt');

  const calls = [], assigns = [], returns = [];
  const uses = new Map();
  const lineAt = (node) => {
    const r = node && node.range && node.range.begin;
    return r ? lineOf(nl, fileOffset(r)) : null;
  };
  const walk = (n) => {
    if (!realNode(n)) return;
    switch (n.kind) {
      case 'VarDecl': {
        if (n.name) { declToObj.set(n.id, `local:${n.name}@${fileOffset(n.loc)}`); roleOf.set(n.id, 'local'); }
        const init = kids(n).filter((c) => realNode(c) && !/Attr$/.test(c.kind)).pop();
        if (init && n.init) assigns.push({ dst: n.id, srcRefs: [...refsIn(init)], call: hasCall(init), via: 'init', line: lineAt(n) || (n.loc ? lineOf(nl, fileOffset(n.loc)) : null) });
        break;
      }
      case 'CallExpr': {
        const name = calleeNameOf(n);
        const ds = name ? fnDecls.get(name) : null;
        const cls = name ? calleeClass(ds) : 'ind';
        const proto = ds && ds.find((d) => d.params.length > 0) || (ds && ds[0]) || null;
        const args = kids(n).slice(1).map((a, i) => {
          let kind;
          if (!proto) kind = 'unk';
          else if (i < proto.params.length) kind = paramKind(proto.params[i]);
          else kind = proto.variadic ? 'var' : 'unk';
          return { base: baseDecl(a), refs: [...refsIn(a)], kind };
        });
        calls.push({ callee: name, cls, args, line: lineAt(n) });
        break;
      }
      case 'BinaryOperator':
        if (n.opcode === '=') {
          const [l, r] = kids(n);
          assigns.push({ dst: baseDecl(l), srcRefs: [...refsIn(r)], call: hasCall(r), via: 'assign', line: lineAt(n) });
        }
        break;
      case 'CompoundAssignOperator': {
        const [l, r] = kids(n);
        assigns.push({ dst: baseDecl(l), srcRefs: [...refsIn(r)], call: hasCall(r), via: 'compound', line: lineAt(n) });
        break;
      }
      case 'ReturnStmt':
        returns.push({ refs: [...refsIn(kids(n)[0])] });
        break;
      case 'DeclRefExpr': {
        const d = n.referencedDecl;
        if (d && (d.kind === 'VarDecl' || d.kind === 'ParmVarDecl')) uses.set(d.id, (uses.get(d.id) || 0) + 1);
        break;
      }
      default: break;
    }
    for (const c of kids(n)) walk(c);
  };
  walk(body);

  const objOf = (declId) => (declId && declToObj.has(declId) ? declToObj.get(declId) : null);
  const mapRefs = (xs) => [...new Set(xs.map(objOf).filter(Boolean))];
  const flow = {
    calls: calls.map((c) => ({ callee: c.callee, cls: c.cls, line: c.line, args: c.args.map((a) => ({ base: objOf(a.base), refs: mapRefs(a.refs), kind: a.kind })) })),
    assigns: assigns.map((a) => ({ dst: objOf(a.dst), srcRefs: mapRefs(a.srcRefs), call: a.call, via: a.via, line: a.line })),
    returns: returns.map((r) => ({ refs: mapRefs(r.refs) })),
  };
  const useCount = {};
  for (const [d, k] of uses) { const o = objOf(d); if (o) useCount[o] = (useCount[o] || 0) + k; }

  const objects = rec.objects.map((o) => ({ ...o, uses: useCount[o.id] || 0 }));
  return { schema: FLOW_SCHEMA, fn, sha256: rec.sha256, objects, flow, stmtCounts: stmtCounts(rec) };
}

/** Counts of the target function's statements by kind (for 8b's source-informed arm). */
export function stmtCounts(rec) {
  const c = { stmts: rec.stmts.length, expr: 0, call: 0, if: 0, for: 0, while: 0, do: 0 };
  for (const s of rec.stmts) {
    c[s.kind] = (c[s.kind] || 0) + 1;
    if (s.kind === 'expr' && s.exprKind === 'CallExpr') c.call++;
  }
  return c;
}

/**
 * Structural facts of each object (A2's inputs). No identifier is read: an
 * object is its role, its type class, its size and where its contents come
 * from and go to.
 */
export function structFacts(summary) {
  const { objects, flow } = summary;
  const byId = new Map(objects.map((o) => [o.id, o]));
  const cand = new Set(objects.filter((o) => o.candidate).map((o) => o.id));
  const ptrParams = new Set(objects.filter((o) => o.role === 'param' && o.isPointer).map((o) => o.id));
  const inputKinds = new Set(['in', 'val', 'var']);
  const out = {};
  // scalar locals whose value comes from a call (one step), for "content comes from a call's result"
  const fromCall = new Set(flow.assigns.filter((a) => a.dst && a.call).map((a) => a.dst));
  for (const o of objects) {
    if (!o.candidate) continue;
    const f = {
      inExtOut: 0, inLibOut: 0, inDefOut: 0, outExtIn: 0, outLibIn: 0, outDefIn: 0, passedInd: 0,
      inCallRet: 0, returned: 0, toOutParam: 0, toOutParamBodiless: 0, isOutParam: 0, upstreamOfLocal: 0, downstreamOfLocal: 0,
    };
    for (const c of flow.calls) {
      const mine = c.args.map((a, i) => ({ a, i })).filter(({ a }) => a.base === o.id || (inputKinds.has(a.kind) && a.refs.includes(o.id)));
      if (mine.length === 0) continue;
      for (const { a } of mine) {
        const asOut = a.base === o.id && (a.kind === 'out' || a.kind === 'unk');
        const asIn = !asOut;
        if (c.cls === 'ind') { f.passedInd++; continue; }
        const key = c.cls === 'ext' ? 'Ext' : c.cls === 'lib' ? 'Lib' : 'Def';
        if (asOut) f[`in${key}Out`]++;
        if (asIn) f[`out${key}In`]++;
        const others = c.args.filter((b) => b !== a);
        if (asIn && others.some((b) => b.base && b.base !== o.id && cand.has(b.base) && byId.get(b.base).role === 'local' && b.kind === 'out')) f.upstreamOfLocal = 1;
        if (asOut && others.some((b) => inputKinds.has(b.kind) && (b.base ? [b.base] : b.refs).some((r) => r !== o.id && cand.has(r) && byId.get(r).role === 'local'))) f.downstreamOfLocal = 1;
        const outParamOther = others.some((b) => b.base && b.base !== o.id && ptrParams.has(b.base) && b.kind === 'out');
        if (asIn && c.cls === 'lib' && outParamOther) f.toOutParam = 1;
        if (asIn && (c.cls === 'lib' || c.cls === 'ext') && outParamOther) f.toOutParamBodiless = 1;
        if (asOut && o.role === 'param') f.isOutParam = 1;
      }
    }
    for (const a of flow.assigns) {
      if (a.dst === o.id) {
        if (a.call || a.srcRefs.some((r) => fromCall.has(r))) f.inCallRet = 1;
        if (a.srcRefs.some((r) => r !== o.id && cand.has(r) && byId.get(r).role === 'local')) f.downstreamOfLocal = 1;
        if (o.role === 'param' && a.via !== 'init') f.isOutParam = 1;
      }
      if (a.dst && a.dst !== o.id && ptrParams.has(a.dst) && a.srcRefs.includes(o.id)) { f.toOutParam = 1; f.toOutParamBodiless = 1; }
    }
    for (const r of flow.returns) if (r.refs.includes(o.id)) f.returned = 1;
    const elem = o.isArray ? o.element : o.isPointer ? String(o.desugaredType || o.type || '').replace(/\*\s*(const|volatile|restrict|__restrict)?\s*$/, '') : null;
    const esz = elem ? builtinSize(elem) : null;
    const n = o.isArray && o.dims.length && o.dims.every((d) => Number.isInteger(d)) ? o.dims.reduce((x, y) => x * y, 1) : null;
    const bytes = o.isArray && esz && n ? esz * n : null;
    out[o.id] = {
      ...f,
      role: o.role,
      isArray: o.isArray ? 1 : 0,
      isRecord: o.isRecord ? 1 : 0,
      isPointer: o.isPointer ? 1 : 0,
      elemByte: elem && ONE_BYTE(elem) ? 1 : 0,
      constPointee: o.isPointer && /\bconst\b/.test(String(o.desugaredType || o.type || '').replace(/\*[^*]*$/, '')) ? 1 : 0,
      bytes,
      uses: o.uses,
    };
  }
  return out;
}

/** One-step copy edges out of an object (A3): assignment / initialiser, or a call taking it as input and another object as output. */
export function copyEdgesFrom(summary, srcId) {
  const out = new Map(); // dst -> strongest edge: 2 assignment/initialiser or a library call, 1 another call
  const put = (d, s) => { if (d && d !== srcId) out.set(d, Math.max(out.get(d) || 0, s)); };
  for (const a of summary.flow.assigns) if (a.srcRefs.includes(srcId)) put(a.dst, 2);
  const inputKinds = new Set(['in', 'val', 'var']);
  for (const c of summary.flow.calls) {
    const takesIn = c.args.some((a) => (a.base === srcId && inputKinds.has(a.kind)) || (inputKinds.has(a.kind) && a.refs.includes(srcId)));
    if (!takesIn) continue;
    for (const a of c.args) if (a.base && a.base !== srcId && (a.kind === 'out' || a.kind === 'unk')) put(a.base, c.cls === 'lib' ? 2 : 1);
  }
  return out;
}
