/**
 * Statement enumerator (stmt-v1) for the target function of a C file.
 *
 * The statements are read from clang's own AST, not from the text: clang-18 is
 * run with `-Xclang -ast-dump=json -fsyntax-only` and the shared FLAGS minus
 * `-S`, filtered to the target function's name, and the JSON is walked by the
 * pure functions below. Nothing here recognises a call by its name or a store by
 * its value; it lists statements and where they are in the file.
 *
 * What is enumerated, nested ones included:
 *   expr   an expression in statement position (a child of a block, the body of
 *          a loop, a branch of an if, the statement after a label or case)
 *   for / while / do
 *   if     an if WITHOUT an else; an if with an else is not a unit, but the
 *          statements inside both of its branches are enumerated
 * Not enumerated: declarations, return / break / continue / goto, asm
 * statements, bare blocks, switch, labels themselves (their sub-statement is).
 *
 * Offsets are BYTE offsets into the file as written, half-open [begin, end).
 * The end includes the statement's terminating `;` where it has one (an
 * expression statement, a do-while, a loop or if whose last sub-statement is an
 * expression), so that replacing [begin, end) with `/* ablated *\/;` (the
 * ablateSpans substitution) leaves a well-formed statement in every position,
 * including the then-branch of an if that has an else.
 *
 * Macros. clang reports a location inside a macro expansion with a spelling and
 * an expansion location; the expansion location of every token of an expansion
 * is the macro NAME at the invocation. The rule used here:
 *   - a statement whose begin and end both lie in ONE expansion is mapped to the
 *     invocation in the file: from the macro name to the `)` closing its
 *     argument list (or the end of the name for an object-like macro), plus the
 *     `;` after it. Every enumerated statement of that expansion therefore has
 *     the same range. If exactly one of them is an ancestor of all the others it
 *     is the expansion's unit: macro 'whole', ablatable. The others are macro
 *     'body', ablatable: false (deleting the invocation deletes them all, so
 *     they cannot be knocked out on their own). If there is no single root (a
 *     macro expanding to two sibling statements), all are 'body' and none is
 *     ablatable - that expansion is NOT handled.
 *   - a statement with only its begin or only its end in an expansion (e.g.
 *     `x = ZERO;`) is macro 'partial': the macro end is widened to the
 *     invocation as above, and the statement is ablatable.
 *   - statements written inside a macro ARGUMENT are treated as part of the
 *     expansion (their spelling range is not used).
 * The invocation's `)` is found by bracket matching that skips comments and
 * string/char literals. An object-like macro followed by `(` would be widened
 * wrongly; none is known in the corpus, and the range check below would not
 * catch it - it is listed under "not handled" in the README.
 *
 * Statement id: `<beginOffset>-<endOffset>` of the range above. Where two
 * enumerated statements share a range (only the members of one macro expansion
 * can), the first in AST pre-order keeps the plain id and the rest get `~1`,
 * `~2`, ... in pre-order. The id therefore depends only on the file's bytes and
 * the range rule, not on the enumeration order or on which kinds are
 * enumerated, and it is stable for a given source sha256.
 *
 * Line numbers are computed from the byte offsets (1-based), never from the
 * JSON `line` field: clang omits that field when it equals the previous one, so
 * it is stateful in print order.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { FLAGS } from '../../../ai-generated/lib/ablation-cell.mjs';

const run = promisify(execFile);

export const STMT_SCHEMA = 'stmt-v1';
export const OBJ_SCHEMA = 'obj-v1';
export const AST_CC = 'clang-18';

/** The clang arguments for the AST dump of `fn` in `file`. FLAGS minus -S. */
export function astArgs(file, fn) {
  return [...FLAGS.filter((f) => f !== '-S'), '-fsyntax-only', '-Xclang', '-ast-dump=json',
    '-Xclang', `-ast-dump-filter=${fn}`, file];
}

/** Run clang and return the raw JSON text (one or more concatenated objects). */
export async function dumpAst(file, fn, { cc = AST_CC } = {}) {
  try {
    const { stdout } = await run(cc, astArgs(file, fn), { timeout: 120000, maxBuffer: 512 * 1024 * 1024 });
    return stdout;
  } catch (e) {
    // A file that does not compile gets no statements: clang still prints an
    // AST, but one with recovery nodes in it, and offsets read from that are
    // not offsets of anything the compiler would build.
    const err = new Error(`clang refused the file: ${String(e.stderr || e.message).split('\n')[0]}`);
    err.code = typeof e.code === 'number' ? 'COMPILE_ERROR' : 'CLANG_NOT_RUN';
    throw err;
  }
}

/**
 * Parse a stream of concatenated top-level JSON objects (what -ast-dump-filter
 * prints when more than one declaration matches the substring).
 */
export function parseAstStream(text) {
  const out = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    while (i < n && text[i] !== '{') i++;
    if (i >= n) break;
    let depth = 0, j = i, inStr = false;
    for (; j < n; j++) {
      const c = text[j];
      if (inStr) {
        if (c === '\\') j++;
        else if (c === '"') inStr = false;
      } else if (c === '"') inStr = true;
      else if (c === '{') depth++;
      else if (c === '}') { depth--; if (depth === 0) { j++; break; } }
    }
    out.push(JSON.parse(text.slice(i, j)));
    i = j;
  }
  return out;
}

/** The FunctionDecl named exactly `fn` that has a body, or null. */
export function findFunction(decls, fn) {
  const stack = [...decls];
  while (stack.length) {
    const d = stack.shift();
    if (!d || typeof d !== 'object') continue;
    if (d.kind === 'FunctionDecl' && d.name === fn && (d.inner || []).some((c) => c && c.kind === 'CompoundStmt')) return d;
    if (d.kind === 'TranslationUnitDecl' || d.kind === 'LinkageSpecDecl') stack.push(...(d.inner || []));
  }
  return null;
}

// ---- byte-level scanning of the source -------------------------------------

const isWs = (c) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x0b || c === 0x0c;

/** First byte at or after `i` that is not whitespace, a comment or a line continuation. */
export function skipWsComments(buf, i) {
  const n = buf.length;
  while (i < n) {
    const c = buf[i];
    if (isWs(c)) { i++; continue; }
    if (c === 0x5c && (buf[i + 1] === 0x0a || (buf[i + 1] === 0x0d && buf[i + 2] === 0x0a))) { i += buf[i + 1] === 0x0a ? 2 : 3; continue; }
    if (c === 0x2f && buf[i + 1] === 0x2a) { const j = buf.indexOf('*/', i + 2); i = j < 0 ? n : j + 2; continue; }
    if (c === 0x2f && buf[i + 1] === 0x2f) { const j = buf.indexOf(0x0a, i); i = j < 0 ? n : j + 1; continue; }
    break;
  }
  return i;
}

/** End (exclusive) of the bracket group opening at buf[i] === '(' ; -1 when unbalanced. */
export function matchParen(buf, i) {
  const n = buf.length;
  let depth = 0;
  for (; i < n; i++) {
    const c = buf[i];
    if (c === 0x2f && buf[i + 1] === 0x2a) { const j = buf.indexOf('*/', i + 2); if (j < 0) return -1; i = j + 1; continue; }
    if (c === 0x2f && buf[i + 1] === 0x2f) { const j = buf.indexOf(0x0a, i); if (j < 0) return -1; i = j; continue; }
    if (c === 0x22 || c === 0x27) {
      let j = i + 1;
      while (j < n && buf[j] !== c) { if (buf[j] === 0x5c) j++; j++; }
      i = j; continue;
    }
    if (c === 0x28) depth++;
    else if (c === 0x29) { depth--; if (depth === 0) return i + 1; }
  }
  return -1;
}

/** The `;` right after `end` (skipping whitespace and comments) is included, if there is one. */
export function extendSemi(buf, end) {
  const j = skipWsComments(buf, end);
  return buf[j] === 0x3b ? j + 1 : end;
}

/** End (exclusive) of a macro invocation whose name starts at `nameOff`. */
export function invocationEnd(buf, nameOff, tokLen) {
  const afterName = nameOff + tokLen;
  const j = skipWsComments(buf, afterName);
  if (buf[j] === 0x28) { const e = matchParen(buf, j); if (e > 0) return e; }
  return afterName;
}

/** 1-based line of a byte offset; `nl` is the sorted array of newline offsets. */
export function lineOf(nl, off) {
  let lo = 0, hi = nl.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (nl[mid] < off) lo = mid + 1; else hi = mid; }
  return lo + 1;
}

export function newlineOffsets(buf) {
  const nl = [];
  for (let i = 0; i < buf.length; i++) if (buf[i] === 0x0a) nl.push(i);
  return nl;
}

// ---- locations ---------------------------------------------------------------

export const isMacroLoc = (loc) => !!loc && typeof loc === 'object' && ('expansionLoc' in loc || 'spellingLoc' in loc);
/** File offset of a location: the offset itself, or the expansion (invocation) offset. */
export const fileOffset = (loc) => (isMacroLoc(loc) ? loc.expansionLoc.offset : loc.offset);

function rawEnd(buf, loc) {
  if (isMacroLoc(loc)) return invocationEnd(buf, loc.expansionLoc.offset, loc.expansionLoc.tokLen);
  return loc.offset + loc.tokLen;
}

const isStmtKind = (k) => /Stmt$/.test(k);
const childList = (node) => (node && Array.isArray(node.inner) ? node.inner : []);
const realNode = (x) => !!x && typeof x === 'object' && typeof x.kind === 'string';

function ifParts(node) {
  const kids = childList(node);
  if (node.hasElse) return { then: kids[kids.length - 2], els: kids[kids.length - 1] };
  return { then: kids[kids.length - 1], els: null };
}

/** Sub-statement of a label / case / default / attributed statement: always the last child. */
const subStmt = (node) => { const k = childList(node); return k[k.length - 1]; };

/** End (exclusive) of a statement in the file, including its `;`. */
export function stmtEnd(buf, node) {
  if (!realNode(node) || !node.range) return -1;
  const end = node.range.end;
  if (isMacroLoc(end)) return extendSemi(buf, rawEnd(buf, end));
  switch (node.kind) {
    case 'CompoundStmt': case 'NullStmt': case 'DeclStmt':
      return rawEnd(buf, end);
    case 'IfStmt': { const { then, els } = ifParts(node); return stmtEndOr(buf, els || then, node); }
    case 'ForStmt': case 'WhileStmt': case 'SwitchStmt': { const k = childList(node); return stmtEndOr(buf, k[k.length - 1], node); }
    case 'LabelStmt': case 'CaseStmt': case 'DefaultStmt': case 'AttributedStmt':
      return stmtEndOr(buf, subStmt(node), node);
    default:
      return extendSemi(buf, rawEnd(buf, end));
  }
}
function stmtEndOr(buf, child, node) {
  const e = realNode(child) ? stmtEnd(buf, child) : -1;
  return e > 0 ? e : extendSemi(buf, rawEnd(buf, node.range.end));
}

/** Strip parentheses and casts to reach the expression a statement evaluates. */
function unwrapExpr(node) {
  let n = node;
  while (realNode(n) && ['ParenExpr', 'CStyleCastExpr', 'ImplicitCastExpr', 'ExprWithCleanups', 'ConstantExpr', 'FullExpr'].includes(n.kind)) {
    const k = childList(n).filter(realNode);
    if (k.length !== 1) break;
    n = k[0];
  }
  return n;
}

/** `{name, decl}` of a call's callee when it is a plain declaration reference, else null. */
export function calleeOf(node) {
  const call = unwrapExpr(node);
  if (!realNode(call) || call.kind !== 'CallExpr') return null;
  let c = childList(call)[0];
  while (realNode(c) && (c.kind === 'ImplicitCastExpr' || c.kind === 'ParenExpr')) c = childList(c)[0];
  if (!realNode(c) || c.kind !== 'DeclRefExpr' || !c.referencedDecl) return null;
  const rd = c.referencedDecl;
  return { name: rd.name, decl: rd.kind === 'FunctionDecl' ? 'function' : 'variable' };
}

// ---- the walk ----------------------------------------------------------------

/**
 * Pure: the stmt-v1 record of `fn` from clang's AST JSON text and the file's bytes.
 * @param {string|object[]} ast  the JSON text from dumpAst, or the parsed declarations
 * @param {Buffer} srcBytes      the file as written
 * @param {string} fn            the target function
 * @param {{file?: string}} opts file: the path to record (keep it repo-relative)
 */
export function stmtsFromAst(ast, srcBytes, fn, { file = null } = {}) {
  const buf = Buffer.isBuffer(srcBytes) ? srcBytes : Buffer.from(srcBytes);
  const decls = typeof ast === 'string' ? parseAstStream(ast) : ast;
  const fd = findFunction(decls, fn);
  if (!fd) throw new Error(`function ${fn} with a body not found in the AST`);
  const body = fd.inner.find((c) => c && c.kind === 'CompoundStmt');
  const bodyBegin = fileOffset(body.range.begin);
  const bodyEnd = rawEnd(buf, body.range.end);
  const nl = newlineOffsets(buf);

  const raw = [];
  const visit = (node, parentIdx, loopIdx) => {
    if (!realNode(node)) return;
    const k = node.kind;
    const emit = (kind) => {
      const rb = node.range.begin, re = node.range.end;
      const beginMacro = isMacroLoc(rb), endMacro = isMacroLoc(re);
      const s = {
        idx: raw.length, kind, node, parentIdx, loopIdx,
        beginOffset: fileOffset(rb), endOffset: stmtEnd(buf, node),
        beginMacro, endMacro,
        expansionKey: beginMacro && endMacro && rb.expansionLoc.offset === re.expansionLoc.offset ? rb.expansionLoc.offset : null,
      };
      raw.push(s);
      return s.idx;
    };
    switch (k) {
      case 'CompoundStmt': for (const c of childList(node)) visit(c, parentIdx, loopIdx); return;
      case 'IfStmt': {
        const { then, els } = ifParts(node);
        if (!node.hasElse) { const me = emit('if'); visit(then, me, loopIdx); }
        else { visit(then, parentIdx, loopIdx); visit(els, parentIdx, loopIdx); }
        return;
      }
      case 'ForStmt': case 'WhileStmt': {
        const me = emit(k === 'ForStmt' ? 'for' : 'while');
        const kids = childList(node);
        visit(kids[kids.length - 1], me, me);
        return;
      }
      case 'DoStmt': { const me = emit('do'); visit(childList(node)[0], me, me); return; }
      case 'SwitchStmt': { const kids = childList(node); visit(kids[kids.length - 1], parentIdx, loopIdx); return; }
      case 'LabelStmt': case 'CaseStmt': case 'DefaultStmt': case 'AttributedStmt':
        visit(subStmt(node), parentIdx, loopIdx); return;
      default:
        if (isStmtKind(k)) return; // declarations, jumps, return, asm, null
        emit('expr');
    }
  };
  for (const c of childList(body)) visit(c, null, null);

  // macro classification per expansion
  const isAncestor = (a, b) => { // is raw[a] an ancestor of raw[b]?
    for (let p = raw[b].parentIdx; p !== null; p = raw[p].parentIdx) if (p === a) return true;
    return false;
  };
  const groups = new Map();
  for (const s of raw) if (s.expansionKey !== null) {
    if (!groups.has(s.expansionKey)) groups.set(s.expansionKey, []);
    groups.get(s.expansionKey).push(s.idx);
  }
  for (const s of raw) {
    s.macro = null; s.ablatable = true; s.unablatableReason = null;
    if (s.expansionKey !== null) {
      const g = groups.get(s.expansionKey);
      const roots = g.filter((i) => !g.some((j) => j !== i && isAncestor(j, i)));
      if (roots.length === 1 && roots[0] === s.idx) s.macro = 'whole';
      else { s.macro = 'body'; s.ablatable = false; s.unablatableReason = roots.length === 1 ? 'inside-macro-unit' : 'macro-without-single-root'; }
    } else if (s.beginMacro || s.endMacro) s.macro = 'partial';
    if (s.ablatable) {
      if (!(s.endOffset > s.beginOffset) || s.beginOffset <= bodyBegin || s.endOffset > bodyEnd - 1) {
        s.ablatable = false; s.unablatableReason = 'range-outside-body';
      } else if (s.macro === null && s.kind !== 'expr') {
        const kw = buf.subarray(s.beginOffset, s.beginOffset + s.kind.length).toString('latin1');
        if (kw !== s.kind) { s.ablatable = false; s.unablatableReason = 'keyword-mismatch'; }
      }
    }
  }

  // ids
  const seen = new Map();
  for (const s of raw) {
    const base = `${s.beginOffset}-${s.endOffset}`;
    const k = seen.get(base) || 0;
    s.id = k === 0 ? base : `${base}~${k}`;
    seen.set(base, k + 1);
  }

  const stmts = raw.map((s) => {
    const depth = (() => { let d = 0; for (let p = s.parentIdx; p !== null; p = raw[p].parentIdx) d++; return d; })();
    const out = {
      id: s.id,
      beginOffset: s.beginOffset,
      endOffset: s.endOffset,
      beginLine: lineOf(nl, s.beginOffset),
      endLine: lineOf(nl, Math.max(s.beginOffset, s.endOffset - 1)),
      kind: s.kind,
      enclosingLoopId: s.loopIdx === null ? null : raw[s.loopIdx].id,
      inMacro: s.macro !== null,
      macro: s.macro,
      ablatable: s.ablatable,
      unablatableReason: s.unablatableReason,
      parentId: s.parentIdx === null ? null : raw[s.parentIdx].id,
      depth,
    };
    if (s.kind === 'expr') { out.exprKind = s.node.kind; out.callee = calleeOf(s.node); }
    return out;
  });

  return {
    schema: STMT_SCHEMA,
    file,
    sha256: createHash('sha256').update(buf).digest('hex'),
    fn,
    bytes: buf.length,
    body: { beginOffset: bodyBegin, endOffset: bodyEnd },
    stmts,
    objects: objectsFromFunction(fd, buf, nl),
  };
}

// ---- objects (parameters and locals), for lanes that rank objects --------------

/** Classify a clang type string. Heuristic, on the printed (desugared) type. */
export function classifyType(t) {
  const s = String(t || '').trim();
  const isFnPtr = /\(\s*\*[^)]*\)\s*\(/.test(s);
  const isArray = !isFnPtr && /\]\s*$/.test(s);
  const isPointer = !isFnPtr && !isArray && /\*\s*(?:const|volatile|restrict|__restrict)?\s*$/.test(s);
  const isRecord = !isFnPtr && !isArray && !isPointer && /^(?:(?:const|volatile)\s+)*(?:struct|union)\b/.test(s);
  const dims = isArray ? [...s.matchAll(/\[\s*(\d*)\s*\]/g)].map((m) => (m[1] === '' ? null : Number(m[1]))) : [];
  const element = isArray ? s.replace(/\s*(\[[^\]]*\]\s*)+$/, '').trim() : null;
  return { isArray, isPointer, isRecord, isFnPtr, dims, element, volatileQualified: /\bvolatile\b/.test(s) };
}

function objectsFromFunction(fd, buf, nl) {
  const out = [];
  const add = (node, role) => {
    if (!node.name) return;
    const ty = node.type || {};
    const printed = ty.desugaredQualType || ty.qualType || '';
    const c = classifyType(printed);
    const off = fileOffset(node.loc);
    const aggregate = c.isArray || c.isRecord;
    out.push({
      id: `${role}:${node.name}@${off}`,
      name: node.name,
      role,
      type: ty.qualType || null,
      desugaredType: ty.desugaredQualType || null,
      storageClass: node.storageClass || null,
      declOffset: off,
      declLine: lineOf(nl, off),
      ...c,
      aggregate,
      candidate: (role === 'local' && aggregate) || (role === 'param' && c.isPointer),
    });
  };
  for (const c of fd.inner || []) if (c && c.kind === 'ParmVarDecl') add(c, 'param');
  const body = fd.inner.find((c) => c && c.kind === 'CompoundStmt');
  const walk = (n) => {
    if (!realNode(n)) return;
    if (n.kind === 'VarDecl') add(n, 'local');
    for (const c of childList(n)) walk(c);
  };
  walk(body);
  return out;
}

/** Enumerate the statements of `fn` in the file at `path` (runs clang-18). */
export async function enumerateStmts(path, fn, { file = null, cc = AST_CC } = {}) {
  const srcBytes = readFileSync(path);
  const text = await dumpAst(path, fn, { cc });
  return stmtsFromAst(text, srcBytes, fn, { file: file ?? path });
}

/** Laminar check: ablatable ranges are pairwise nested or disjoint; a child lies in its parent. */
export function stmtInvariantProblems(rec) {
  const out = [];
  const byId = new Map(rec.stmts.map((s) => [s.id, s]));
  for (const s of rec.stmts) {
    if (s.parentId) {
      const p = byId.get(s.parentId);
      if (!p || s.beginOffset < p.beginOffset || s.endOffset > p.endOffset) out.push(`${s.id} not inside parent ${s.parentId}`);
    }
  }
  const abl = rec.stmts.filter((s) => s.ablatable);
  for (let i = 0; i < abl.length; i++) for (let j = i + 1; j < abl.length; j++) {
    const a = abl[i], b = abl[j];
    const disjoint = a.endOffset <= b.beginOffset || b.endOffset <= a.beginOffset;
    const nested = (a.beginOffset <= b.beginOffset && b.endOffset <= a.endOffset) || (b.beginOffset <= a.beginOffset && a.endOffset <= b.endOffset);
    if (!disjoint && !nested) out.push(`${a.id} and ${b.id} overlap without nesting`);
  }
  return out;
}

/** The statement with id `id` in a stmt-v1 record, or null. */
export const stmtById = (rec, id) => rec.stmts.find((s) => s.id === id) || null;
