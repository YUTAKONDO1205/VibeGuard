/**
 * A small summary of clang's -ast-dump=json for one file: the functions the
 * main file declares without a body (its externs), and for the target function
 * its locals, parameters, calls (callee + the object each argument designates)
 * and one-step copies (assignment, initialiser). Pure: JSON in, summary out.
 *
 * clang's JSON writes a location's "file" and "line" only when they change from
 * the previously written location, so both are tracked in document order
 * (key insertion order of the parsed JSON, which is the order clang wrote).
 */

/** Walk every object in document order; `enter(node, state)` is called for each AST node after its own loc is read. */
function walkDoc(root, enter) {
  const state = { file: null, line: null };
  const visitLoc = (o) => {
    if (!o || typeof o !== 'object') return;
    if (o.spellingLoc || o.expansionLoc) { visitLoc(o.spellingLoc); visitLoc(o.expansionLoc); return; }
    if (typeof o.file === 'string') state.file = o.file;
    if (typeof o.line === 'number') state.line = o.line;
  };
  // Only objects reached through "inner" are AST nodes. Other object-valued
  // keys (referencedDecl, type, decl, ...) are bare references: they carry a
  // kind and a name but no location, and must not be taken for declarations.
  const rec = (v, parents) => {
    if (Array.isArray(v)) { for (const x of v) rec(x, parents); return; }
    if (!v || typeof v !== 'object') return;
    // A declaration is entered at its own loc; an expression or statement (no
    // loc) at the beginning of its range.
    let entered = false;
    const go = () => { if (!entered) { entered = true; enter(v, { file: state.file, line: state.line }, parents); } };
    for (const k of Object.keys(v)) {
      if (k === 'loc') { visitLoc(v.loc); go(); }
      else if (k === 'range') { visitLoc(v.range?.begin); go(); visitLoc(v.range?.end); }
      else if (k === 'inner') { go(); rec(v.inner, [...parents, v]); }
    }
    go();
  };
  rec(root, []);
}

const STRIP = new Set(['ImplicitCastExpr', 'CStyleCastExpr', 'ParenExpr']);

/** The variable an expression designates as an object: casts, parens, &, subscripts, members and pointer +/- stripped. */
export function baseObject(n) {
  for (let guard = 0; n && guard < 64; guard++) {
    if (STRIP.has(n.kind)) { n = n.inner?.[0]; continue; }
    if (n.kind === 'UnaryOperator' && (n.opcode === '&' || n.opcode === '*')) { n = n.inner?.[0]; continue; }
    if (n.kind === 'ArraySubscriptExpr' || n.kind === 'MemberExpr') { n = n.inner?.[0]; continue; }
    if (n.kind === 'BinaryOperator' && (n.opcode === '+' || n.opcode === '-')) {
      const ptr = (n.inner ?? []).find((c) => /\*|\[/.test(c.type?.qualType ?? ''));
      n = ptr ?? null; continue;
    }
    if (n.kind === 'DeclRefExpr') {
      const d = n.referencedDecl;
      if (d && (d.kind === 'VarDecl' || d.kind === 'ParmVarDecl')) return { declId: d.id, name: d.name, declKind: d.kind, type: d.type?.qualType ?? null };
      return null;
    }
    return null;
  }
  return null;
}

/** Callee name of a CallExpr, or null for a call through an expression. */
export function calleeName(call) {
  let c = call.inner?.[0];
  for (let g = 0; c && g < 8 && STRIP.has(c.kind); g++) c = c.inner?.[0];
  if (c?.kind === 'DeclRefExpr' && c.referencedDecl?.kind === 'FunctionDecl') return c.referencedDecl.name;
  return null;
}

/**
 * @param {object} ast       parsed -ast-dump=json
 * @param {string} mainFile  the path clang was given
 * @param {string} fn        target function
 */
export function summarize(ast, mainFile, fn) {
  const externs = [];
  const defined = new Set();
  let target = null;
  const locals = [], params = [], calls = [], copies = [];
  walkDoc(ast, (node, loc, parents) => {
    const top = parents.length === 1 && parents[0].kind === 'TranslationUnitDecl';
    if (node.kind === 'FunctionDecl' && top) {
      const hasBody = (node.inner ?? []).some((c) => c.kind === 'CompoundStmt');
      if (loc.file === mainFile) {
        if (hasBody) defined.add(node.name);
        else if (node.storageClass !== 'static' && !node.isImplicit) externs.push({ name: node.name, type: node.type?.qualType ?? null, line: loc.line });
        if (node.name === fn && hasBody) target = { id: node.id, line: loc.line };
      }
      return;
    }
    if (!target) return;
    const inTarget = parents.some((p) => p.id === target.id);
    if (!inTarget) return;
    if (node.kind === 'ParmVarDecl' && parents[parents.length - 1].id === target.id) params.push({ declId: node.id, name: node.name, type: node.type?.qualType ?? null, index: params.length, line: loc.line });
    else if (node.kind === 'VarDecl') {
      locals.push({ declId: node.id, name: node.name, type: node.type?.qualType ?? null, storageClass: node.storageClass ?? null, line: loc.line });
      const init = (node.inner ?? []).find((c) => c.kind !== 'AlignedAttr');
      if (init && node.init) { const src = baseObject(init); if (src) copies.push({ via: 'init', dst: node.id, src: src.declId, line: loc.line }); }
    } else if (node.kind === 'CallExpr') {
      const callee = calleeName(node);
      const args = (node.inner ?? []).slice(1).map((a) => baseObject(a));
      calls.push({ callee, line: loc.line, args: args.map((a) => (a ? a.declId : null)), argNames: args.map((a) => (a ? a.name : null)) });
    } else if (node.kind === 'BinaryOperator' && node.opcode === '=') {
      const [l, r] = node.inner ?? [];
      const dst = baseObject(l), src = baseObject(r);
      if (dst && src && dst.declId !== src.declId) copies.push({ via: 'assign', dst: dst.declId, src: src.declId, line: loc.line });
    }
  });
  return { fn, found: !!target, externs, definedInTU: [...defined].sort(), params, locals, calls, copies };
}
