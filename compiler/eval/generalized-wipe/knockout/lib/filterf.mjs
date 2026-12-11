/**
 * Filter F of prereg.json experiments["idea1-knockout"], computed from clang's
 * AST JSON of the target function. Pure: no compiler, no file system.
 *
 * Nothing here looks at a callee's name, a literal value or the spelling of an
 * identifier. Variables are told apart by the AST's declaration id; what a
 * statement does to them is read from the shape of the expressions around each
 * reference (assignment side, dereference, address-of, call argument position).
 *
 * F(S) holds iff F1, F2 and F3 all hold (README "Filter F" restates this):
 *
 *   F1 object       W(S), the set of objects S writes, is non-empty, and every
 *                   member is a local aggregate (an automatic array, struct or
 *                   union declared in the target function) or a pointer
 *                   parameter (meaning the memory it designates). A write
 *                   through a local pointer variable is a write to O when every
 *                   value that pointer variable is given in the function derives
 *                   from O (transitively through other such pointers). A write
 *                   to memory of anything else (a global, a static, a pointer
 *                   that is not such an alias) fails F1.
 *   F2 only stores  every side effect of S is (a) a plain `=` whose left side
 *                   designates memory of a member of W, (b) a call whose FIRST
 *                   argument designates memory of a member of W (any callee), or
 *                   (c) a write to a scalar or pointer variable itself, or to a
 *                   parameter variable itself (loop counters, cursors). S has no
 *                   return / goto, no break / continue that leaves S, no asm, no
 *                   compound assignment or ++/-- on memory of W, and inside S the
 *                   members of W occur only as the left side of (a), the first
 *                   argument of (b), a pointer comparison / null test, sizeof, or
 *                   the source of a local pointer alias.
 *   F3 no later read  no expression that can execute after S completes reads
 *                   memory of a member of W. "Can execute after" is structured
 *                   reachability: the following siblings up to one that never
 *                   completes normally (return, goto, break, continue, a block or
 *                   if/else that always does), the whole of every loop enclosing
 *                   S (re-entry), and the continuations of goto / break /
 *                   continue targets met on the way. A read is a load of its
 *                   memory, a compound assignment or ++/-- on it, passing it (or
 *                   an address into it) to any call in any argument position,
 *                   returning it, or storing its address anywhere except into a
 *                   local pointer alias of it (whose own reads then count).
 *
 * The statement order is the base enumerator's (base/lib/stmts.mjs): the walk
 * below visits the same positions in the same order, and every node is checked
 * against the stmt-v1 record's offsets. A mismatch makes the whole file's F
 * unavailable (null), it is never guessed.
 */
import { parseAstStream, findFunction, fileOffset, stmtEnd, classifyType } from '../../base/lib/stmts.mjs';

export const F_SCHEMA = 'ko-f-v1';

const kids = (n) => (n && Array.isArray(n.inner) ? n.inner : []);
const realNode = (x) => !!x && typeof x === 'object' && typeof x.kind === 'string';
const TRANSPARENT = new Set(['ParenExpr', 'ExprWithCleanups', 'ConstantExpr', 'FullExpr', 'MaterializeTemporaryExpr']);
const LOOPS = new Set(['ForStmt', 'WhileStmt', 'DoStmt']);
const LABELLED = new Set(['LabelStmt', 'CaseStmt', 'DefaultStmt', 'AttributedStmt']);
const ASSIGN_LIKE = (n) => (n.kind === 'BinaryOperator' && n.opcode === '=')
  || n.kind === 'CompoundAssignOperator'
  || (n.kind === 'UnaryOperator' && (n.opcode === '++' || n.opcode === '--'));

function ifParts(node) {
  const k = kids(node);
  if (node.hasElse) return { then: k[k.length - 2], els: k[k.length - 1] };
  return { then: k[k.length - 1], els: null };
}
const subStmt = (node) => { const k = kids(node); return k[k.length - 1]; };

/**
 * The AST nodes of the enumerated statements, in the base enumerator's order
 * (same positions: block children, loop bodies, if branches, label sub-statements;
 * an if with an else is not a unit, its branches are visited).
 */
export function statementNodes(body) {
  const out = [];
  const visit = (node) => {
    if (!realNode(node)) return;
    switch (node.kind) {
      case 'CompoundStmt': for (const c of kids(node)) visit(c); return;
      case 'IfStmt': {
        const { then, els } = ifParts(node);
        if (!node.hasElse) { out.push({ node, kind: 'if' }); visit(then); } else { visit(then); visit(els); }
        return;
      }
      case 'ForStmt': case 'WhileStmt': {
        out.push({ node, kind: node.kind === 'ForStmt' ? 'for' : 'while' });
        const k = kids(node); visit(k[k.length - 1]); return;
      }
      case 'DoStmt': out.push({ node, kind: 'do' }); visit(kids(node)[0]); return;
      case 'SwitchStmt': { const k = kids(node); visit(k[k.length - 1]); return; }
      case 'LabelStmt': case 'CaseStmt': case 'DefaultStmt': case 'AttributedStmt': visit(subStmt(node)); return;
      default:
        if (/Stmt$/.test(node.kind)) return;
        out.push({ node, kind: 'expr' });
    }
  };
  for (const c of kids(body)) visit(c);
  return out;
}

/** Object class of a declaration (see F1). */
export function declClass(node, role) {
  const ty = node.type || {};
  const c = classifyType(ty.desugaredQualType || ty.qualType || '');
  if (role === 'param') return c.isPointer ? 'ptr-param' : 'scalar';
  const sc = node.storageClass || null;
  if (sc && sc !== 'auto' && sc !== 'register') return 'other';
  if (c.isArray || c.isRecord) return 'agg-local';
  if (c.isPointer) return 'ptr-local';
  return 'scalar';
}

const isPointerTyped = (e) => {
  const ty = (e && e.type) || {};
  const c = classifyType(ty.desugaredQualType || ty.qualType || '');
  return c.isPointer || c.isArray;
};

/** Strip parentheses and casts. */
function strip(e) {
  let n = e;
  while (realNode(n) && (TRANSPARENT.has(n.kind) || n.kind === 'ImplicitCastExpr' || n.kind === 'CStyleCastExpr')) n = kids(n)[0];
  return n;
}

/** Index of one function: parents, declarations, references, labels. */
export function indexFunction(fd) {
  const parent = new Map();
  const decls = new Map();
  const refs = [];
  const labels = new Map();
  const body = fd.inner.find((c) => c && c.kind === 'CompoundStmt');
  const addDecl = (n, role) => { if (n.id) decls.set(n.id, { id: n.id, name: n.name || null, role, cls: declClass(n, role), node: n }); };
  for (const c of fd.inner || []) if (realNode(c) && c.kind === 'ParmVarDecl') addDecl(c, 'param');
  const walk = (n, p) => {
    if (!realNode(n)) return;
    if (p) parent.set(n, p);
    if (n.kind === 'VarDecl') addDecl(n, 'local');
    if (n.kind === 'DeclRefExpr') refs.push(n);
    if (n.kind === 'LabelStmt' && n.declId) labels.set(n.declId, n);
    for (const c of kids(n)) walk(c, n);
  };
  walk(body, fd);
  return { fd, body, parent, decls, refs, labels };
}

const declOfRef = (ref, idx) => (ref.referencedDecl && ref.referencedDecl.id ? idx.decls.get(ref.referencedDecl.id) || null : null);

function lhsDecl(lhs, idx) {
  const s = strip(lhs);
  return realNode(s) && s.kind === 'DeclRefExpr' ? declOfRef(s, idx) : null;
}

/**
 * The uses one reference makes of the memory it can reach. Each use is
 * {use, top, ...}: store | read | callarg (argIndex, call) | ptrwrite | alias
 * (target decl id) | neutral | ignore | scalar.
 * State: 'mem' = an lvalue designating the object's memory, 'var' = the pointer
 * variable itself, 'ptr' = a pointer value into the object.
 */
export function usesOfRef(ref, idx) {
  const d = declOfRef(ref, idx);
  if (!d) return [{ use: 'other-decl' }];
  for (let p = idx.parent.get(ref); p; p = idx.parent.get(p)) {
    if (p.kind === 'UnaryExprOrTypeTraitExpr') return [{ use: 'ignore', top: p }];
    if (p === idx.body) break;
  }
  let state;
  if (d.cls === 'agg-local') state = 'mem';
  else if (d.cls === 'ptr-param' || d.cls === 'ptr-local') state = 'var';
  else return [{ use: 'scalar' }];
  const out = [];
  let cur = ref;
  for (;;) {
    const p = idx.parent.get(cur);
    if (!p) { out.push({ use: 'read', top: cur, why: 'no-parent' }); return out; }
    const k = p.kind;
    if (TRANSPARENT.has(k)) { cur = p; continue; }
    if (k === 'ImplicitCastExpr' || k === 'CStyleCastExpr') {
      const ck = p.castKind;
      if (ck === 'LValueToRValue') {
        if (state === 'var') { state = 'ptr'; cur = p; continue; }
        out.push({ use: 'read', top: p, why: 'load' }); return out;
      }
      if (ck === 'ArrayToPointerDecay') {
        if (state === 'mem') { state = 'ptr'; cur = p; continue; }
        out.push({ use: 'read', top: p, why: 'decay' }); return out;
      }
      if (ck === 'ToVoid') { out.push({ use: 'neutral', top: p, why: 'to-void' }); return out; }
      if (ck === 'PointerToBoolean' || ck === 'PointerToIntegral') {
        out.push(state === 'ptr' ? { use: 'neutral', top: p, why: 'pointer-test' } : { use: 'read', top: p, why: ck }); return out;
      }
      cur = p; continue; // NoOp, BitCast, LValueBitCast, ...: same state
    }
    if (k === 'UnaryOperator') {
      const op = p.opcode;
      if (op === '*') { if (state === 'ptr') { state = 'mem'; cur = p; continue; } out.push({ use: 'read', top: p, why: 'deref' }); return out; }
      if (op === '&') { if (state === 'mem') { state = 'ptr'; cur = p; continue; } out.push({ use: 'read', top: p, why: 'address-of-variable' }); return out; }
      if (op === '++' || op === '--') {
        if (state === 'var') { out.push({ use: 'ptrwrite', top: p }); state = 'ptr'; cur = p; continue; }
        out.push({ use: 'read', top: p, why: 'rmw' }); return out;
      }
      if (op === '!') { out.push(state === 'ptr' ? { use: 'neutral', top: p, why: 'pointer-test' } : { use: 'read', top: p, why: 'not' }); return out; }
      out.push({ use: 'read', top: p, why: `unary ${op}` }); return out;
    }
    if (k === 'ArraySubscriptExpr') {
      if (state === 'ptr') { state = 'mem'; cur = p; continue; }
      out.push({ use: 'read', top: p, why: 'subscript' }); return out;
    }
    if (k === 'MemberExpr') {
      if (p.isArrow) { if (state === 'ptr') { state = 'mem'; cur = p; continue; } }
      else if (state === 'mem') { cur = p; continue; }
      out.push({ use: 'read', top: p, why: 'member' }); return out;
    }
    if (k === 'BinaryOperator') {
      const op = p.opcode;
      const [lhs, rhs] = kids(p);
      if (op === '=') {
        if (cur === lhs) {
          out.push(state === 'mem' ? { use: 'store', top: p } : state === 'var' ? { use: 'ptrwrite', top: p } : { use: 'read', top: p, why: 'assign-to-value' });
          return out;
        }
        if (state === 'ptr') {
          const t = lhsDecl(lhs, idx);
          out.push(t && t.cls === 'ptr-local' ? { use: 'alias', top: p, target: t.id } : { use: 'read', top: p, why: 'escape' });
          return out;
        }
        out.push({ use: 'read', top: p, why: 'assign-rhs' }); return out;
      }
      if (op === '+' || op === '-') {
        if (state === 'ptr') {
          const other = cur === lhs ? rhs : lhs;
          if (isPointerTyped(other)) { out.push({ use: 'neutral', top: p, why: 'pointer-difference' }); return out; }
          cur = p; continue;
        }
        out.push({ use: 'read', top: p, why: `binary ${op}` }); return out;
      }
      if (['==', '!=', '<', '>', '<=', '>=', '&&', '||'].includes(op)) {
        out.push(state === 'ptr' ? { use: 'neutral', top: p, why: 'pointer-test' } : { use: 'read', top: p, why: `binary ${op}` }); return out;
      }
      if (op === ',') { if (cur === lhs) { out.push({ use: 'neutral', top: p, why: 'comma-discard' }); return out; } cur = p; continue; }
      out.push({ use: 'read', top: p, why: `binary ${op}` }); return out;
    }
    if (k === 'CompoundAssignOperator') {
      if (cur === kids(p)[0]) { out.push(state === 'var' ? { use: 'ptrwrite', top: p } : { use: 'read', top: p, why: 'rmw' }); return out; }
      out.push({ use: 'read', top: p, why: 'compound-rhs' }); return out;
    }
    if (k === 'CallExpr') {
      const i = kids(p).indexOf(cur);
      if (i <= 0) { out.push({ use: 'read', top: p, why: 'callee' }); return out; }
      out.push({ use: 'callarg', top: p, call: p, argIndex: i - 1 }); return out;
    }
    if (k === 'ConditionalOperator' || k === 'BinaryConditionalOperator') {
      if (cur === kids(p)[0]) { out.push(state === 'ptr' ? { use: 'neutral', top: p, why: 'pointer-test' } : { use: 'read', top: p, why: 'condition' }); return out; }
      cur = p; continue;
    }
    if (k === 'VarDecl') {
      if (state === 'ptr') {
        const t = idx.decls.get(p.id);
        out.push(t && t.cls === 'ptr-local' ? { use: 'alias', top: p, target: t.id } : { use: 'read', top: p, why: 'escape-init' });
        return out;
      }
      out.push({ use: 'read', top: p, why: 'init' }); return out;
    }
    if ((k === 'IfStmt' || LOOPS.has(k)) && state === 'ptr') { out.push({ use: 'neutral', top: p, why: 'pointer-test' }); return out; }
    out.push({ use: 'read', top: p, why: k }); return out;
  }
}

/**
 * Which candidate object each local pointer variable aliases (F1), or null.
 * A pointer variable P aliases O iff P is given at least one value, and every
 * value it is given (its initialiser, the right side of each `P = ...`) is a
 * pointer into O or into another alias of O. `P++`, `P += k` keep the alias.
 */
export function aliasMap(idx, uses) {
  const srcByTop = new Map(); // the node that gives a value -> [root decl id of each source reference]
  for (const [ref, us] of uses) for (const u of us) if (u.use === 'alias') {
    const a = srcByTop.get(u.top) || [];
    a.push(declOfRef(ref, idx).id);
    srcByTop.set(u.top, a);
  }
  // every value a ptr-local is given: its initialiser (the VarDecl node) and each `P = ...`
  const given = new Map();
  for (const d of idx.decls.values()) if (d.cls === 'ptr-local') given.set(d.id, kids(d.node).some(realNode) ? [d.node] : []);
  for (const [ref, us] of uses) for (const u of us) {
    if (u.use !== 'ptrwrite' || u.top.kind !== 'BinaryOperator' || u.top.opcode !== '=') continue;
    const d = declOfRef(ref, idx);
    if (d && given.has(d.id)) given.get(d.id).push(u.top);
  }
  const direct = new Map(); // id -> Set of root ids (self excluded) | null
  for (const [id, g] of given) {
    const roots = new Set();
    let ok = g.length > 0;
    for (const top of g) {
      const s = srcByTop.get(top) || [];
      if (s.length !== 1) { ok = false; break; }
      if (s[0] !== id) roots.add(s[0]);
    }
    direct.set(id, ok && roots.size ? roots : null);
  }
  const resolved = new Map();
  const resolve = (id, seen) => {
    if (resolved.has(id)) return resolved.get(id);
    if (seen.has(id)) return null;
    seen.add(id);
    const roots = direct.get(id);
    let out = null;
    if (roots) {
      const ends = [...roots].map((r) => {
        const rd = idx.decls.get(r);
        if (rd && (rd.cls === 'agg-local' || rd.cls === 'ptr-param')) return r;
        if (rd && rd.cls === 'ptr-local') return resolve(r, seen);
        return null;
      });
      if (ends.every((e) => e && e === ends[0])) out = ends[0];
    }
    resolved.set(id, out);
    return out;
  };
  for (const id of direct.keys()) resolve(id, new Set());
  return resolved;
}

/** Root reference of an lvalue, and whether the path dereferences on the way. */
export function lvalueRoot(e) {
  let n = e;
  let deref = false;
  for (;;) {
    n = strip(n);
    if (!realNode(n)) return { node: null, deref };
    if (n.kind === 'DeclRefExpr') return { node: n, deref };
    if (n.kind === 'ArraySubscriptExpr') {
      const [a, b] = kids(n);
      n = isPointerTyped(strip(a)) || !isPointerTyped(strip(b)) ? a : b;
      deref = true; continue;
    }
    if (n.kind === 'MemberExpr') { if (n.isArrow) deref = true; n = kids(n)[0]; continue; }
    if (n.kind === 'UnaryOperator' && n.opcode === '*') { deref = true; n = kids(n)[0]; continue; }
    if (n.kind === 'UnaryOperator' && (n.opcode === '++' || n.opcode === '--')) { n = kids(n)[0]; continue; }
    if (n.kind === 'BinaryOperator' && (n.opcode === '+' || n.opcode === '-')) {
      const [a, b] = kids(n);
      n = isPointerTyped(a) ? a : b; continue;
    }
    return { node: null, deref };
  }
}

const isInside = (node, anc, parent) => { for (let n = node; n; n = parent.get(n)) if (n === anc) return true; return false; };

/** Does statement x always transfer control away (never complete normally)? */
export function neverCompletes(x) {
  if (!realNode(x)) return false;
  switch (x.kind) {
    case 'ReturnStmt': case 'GotoStmt': case 'IndirectGotoStmt': case 'BreakStmt': case 'ContinueStmt': return true;
    case 'CompoundStmt': return kids(x).some(neverCompletes);
    case 'IfStmt': { const { then, els } = ifParts(x); return !!els && neverCompletes(then) && neverCompletes(els); }
    default: return LABELLED.has(x.kind) ? neverCompletes(subStmt(x)) : false;
  }
}

function jumpTarget(j, parent) {
  const want = j.kind === 'ContinueStmt' ? LOOPS : new Set([...LOOPS, 'SwitchStmt']);
  for (let p = parent.get(j); p; p = parent.get(p)) if (want.has(p.kind)) return p;
  return null;
}

/** The roots of the subtrees that can execute after statement n completes (F3). */
export function reachableAfter(n, idx) {
  const roots = new Set();
  const queue = [];
  const done = new Set();
  const add = (x) => { if (realNode(x) && !roots.has(x)) { roots.add(x); queue.push(x); } };
  const cont = (start) => {
    if (done.has(start)) return;
    done.add(start);
    let c = start;
    for (;;) {
      const p = idx.parent.get(c);
      if (!p || c === idx.body || p === idx.fd) return;
      if (p.kind === 'CompoundStmt') {
        const ks = kids(p);
        for (let j = ks.indexOf(c) + 1; j < ks.length; j++) {
          if (!realNode(ks[j])) continue;
          add(ks[j]);
          if (neverCompletes(ks[j])) return;
        }
        if (p === idx.body) return;
      } else if (LOOPS.has(p.kind)) add(p);
      c = p;
    }
  };
  cont(n);
  while (queue.length) {
    const x = queue.shift();
    const walk = (m) => {
      if (!realNode(m)) return;
      if (m.kind === 'GotoStmt') { const L = idx.labels.get(m.targetLabelDeclId); if (L) { add(L); cont(L); } }
      if (m.kind === 'IndirectGotoStmt') for (const L of idx.labels.values()) { add(L); cont(L); }
      if (m.kind === 'BreakStmt' || m.kind === 'ContinueStmt') {
        const t = jumpTarget(m, idx.parent);
        if (t && !isInside(t, x, idx.parent)) { if (m.kind === 'ContinueStmt') add(t); cont(t); }
      }
      for (const c of kids(m)) walk(c);
    };
    walk(x);
  }
  return roots;
}

/** F for one statement node. */
export function filterOne(n, idx, uses, alias) {
  const effective = (ref) => {
    const d = declOfRef(ref, idx);
    if (!d) return null;
    if (d.cls === 'agg-local' || d.cls === 'ptr-param') return d.id;
    if (d.cls === 'ptr-local') return alias.get(d.id) || null;
    return null;
  };
  const inN = (x) => isInside(x, n, idx.parent);
  const nRefs = [...uses.keys()].filter(inN);
  const W = new Set();
  const fails = [];
  let f1Bad = false;
  // F2 (and F1): side effects inside n
  const walk = (m) => {
    if (!realNode(m) || m.kind === 'UnaryExprOrTypeTraitExpr') return;
    if (m.kind === 'ReturnStmt') fails.push('return');
    if (m.kind === 'GotoStmt' || m.kind === 'IndirectGotoStmt') fails.push('goto');
    if (m.kind === 'GCCAsmStmt' || m.kind === 'MSAsmStmt') fails.push('asm');
    if ((m.kind === 'BreakStmt' || m.kind === 'ContinueStmt')) {
      const t = jumpTarget(m, idx.parent);
      if (!t || !inN(t)) fails.push('jump-out');
    }
    if (ASSIGN_LIKE(m)) {
      const lhs = kids(m)[0];
      const here = nRefs.filter((r) => isInside(r, lhs, idx.parent)).flatMap((r) => uses.get(r).filter((u) => u.top === m).map((u) => ({ r, u })));
      const store = here.find((x) => x.u.use === 'store');
      if (store) {
        const o = effective(store.r);
        if (o) W.add(o); else { f1Bad = true; fails.push('store-to-non-candidate'); }
      } else if (here.some((x) => x.u.use === 'ptrwrite')) {
        // bookkeeping on a pointer variable
      } else if (here.some((x) => x.u.use === 'read' && x.u.why === 'rmw')) {
        fails.push('read-modify-write');
      } else {
        const root = lvalueRoot(lhs);
        const d = root.node ? declOfRef(root.node, idx) : null;
        if (root.node && (!d || d.cls === 'other')) { f1Bad = true; fails.push('store-to-non-local'); }
        else if (!(d && !root.deref && (d.cls === 'scalar' || d.cls === 'ptr-local' || d.cls === 'ptr-param'))) { f1Bad = true; fails.push('store-unresolved'); }
        // else: bookkeeping on a scalar / pointer / parameter variable itself
      }
    }
    if (m.kind === 'CallExpr') {
      const first = kids(m)[1];
      const on = first ? nRefs.filter((r) => isInside(r, first, idx.parent)).filter((r) => uses.get(r).some((u) => u.use === 'callarg' && u.call === m && u.argIndex === 0)) : [];
      const objs = on.map(effective).filter(Boolean);
      if (objs.length && objs.length === on.length) for (const o of objs) W.add(o);
      else fails.push('call-not-on-candidate');
    }
    for (const c of kids(m)) walk(c);
  };
  walk(n);
  if (W.size === 0) { f1Bad = true; fails.push('no-candidate-write'); }
  // reads of W inside n
  for (const r of nRefs) {
    const o = effective(r);
    if (!o || !W.has(o)) continue;
    for (const u of uses.get(r)) {
      if (u.use === 'store' || u.use === 'ptrwrite' || u.use === 'neutral' || u.use === 'ignore') continue;
      if (u.use === 'alias' && alias.get(u.target) === o) continue;
      if (u.use === 'callarg' && u.argIndex === 0 && inN(u.call)) continue;
      fails.push('reads-object-in-statement');
    }
  }
  const f1 = !f1Bad;
  const f2 = !fails.some((f) => !['store-to-non-candidate', 'store-to-non-local', 'store-unresolved', 'no-candidate-write'].includes(f));
  // F3
  let f3 = null;
  let laterRead = null;
  if (W.size) {
    const roots = reachableAfter(n, idx);
    const reachable = (r) => { for (let x = r; x; x = idx.parent.get(x)) { if (x === n) return false; if (roots.has(x)) return true; } return false; };
    f3 = true;
    for (const [r, us] of uses) {
      const o = effective(r);
      if (!o || !W.has(o) || !reachable(r)) continue;
      for (const u of us) {
        const isRead = u.use === 'read' || u.use === 'callarg' || (u.use === 'alias' && alias.get(u.target) !== o);
        if (isRead) { f3 = false; laterRead = laterRead || { use: u.use, why: u.why || null, offset: r.range ? fileOffset(r.range.begin) : null }; }
      }
    }
  }
  const names = [...W].map((id) => idx.decls.get(id).name);
  const reason = !f1 ? fails.find((f) => ['store-to-non-candidate', 'store-to-non-local', 'store-unresolved', 'no-candidate-write'].includes(f)) || fails[0]
    : !f2 ? fails[0] : f3 === false ? 'later-read' : null;
  return { filterF: f1 && f2 && f3 === true, f1, f2, f3, objects: names.sort(), reason, fails: [...new Set(fails)], laterRead };
}

/**
 * F for every statement of a stmt-v1 record.
 * @returns {{schema, file, sha256, fn, ok, why?, stmts: {[stmtId]: {...}}}}
 */
export function filterF(ast, srcBytes, rec) {
  const buf = Buffer.isBuffer(srcBytes) ? srcBytes : Buffer.from(srcBytes);
  const decls = typeof ast === 'string' ? parseAstStream(ast) : ast;
  const fd = findFunction(decls, rec.fn);
  const head = { schema: F_SCHEMA, file: rec.file, sha256: rec.sha256, fn: rec.fn };
  if (!fd) return { ...head, ok: false, why: 'function not found in the AST', stmts: {} };
  const idx = indexFunction(fd);
  const nodes = statementNodes(idx.body);
  if (nodes.length !== rec.stmts.length) return { ...head, ok: false, why: `statement count ${nodes.length} != record ${rec.stmts.length}`, stmts: {} };
  for (let i = 0; i < nodes.length; i++) {
    const s = rec.stmts[i], x = nodes[i];
    if (x.kind !== s.kind || fileOffset(x.node.range.begin) !== s.beginOffset || stmtEnd(buf, x.node) !== s.endOffset) {
      return { ...head, ok: false, why: `statement ${i} (${s.id}) does not line up with the AST walk`, stmts: {} };
    }
  }
  const uses = new Map(idx.refs.map((r) => [r, usesOfRef(r, idx)]));
  const alias = aliasMap(idx, uses);
  const stmts = {};
  for (let i = 0; i < nodes.length; i++) stmts[rec.stmts[i].id] = filterOne(nodes[i].node, idx, uses, alias);
  const aliases = {};
  for (const [id, o] of alias) if (o) aliases[idx.decls.get(id).name] = idx.decls.get(o).name;
  return { ...head, ok: true, aliases, stmts };
}
