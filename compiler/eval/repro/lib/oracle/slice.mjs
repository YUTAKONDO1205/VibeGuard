// Function-level slicing of IR and assembly text.
//
// Every fixture follows the rule "one function = one property instance", so a
// measurement is always scoped to a named function before anything is counted.
// Slicing first is what keeps the subject/effect/control counts attributable:
// without it, a control function's zeroing instructions would leak into the
// subject's count and every cell would look preserved.

/**
 * Slice one function body out of LLVM IR text.
 * Matches `define ... @name(` and runs to the closing brace at column 0.
 */
export function sliceIrFunction(text, name) {
  const lines = text.split('\n');
  const open = new RegExp(`^define\\b.*@${escapeRe(name)}\\(`);
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (open.test(lines[i])) {
      start = i;
      break;
    }
  }
  if (start < 0) return null;
  for (let i = start; i < lines.length; i++) {
    if (lines[i] === '}') return lines.slice(start, i + 1).join('\n');
  }
  return null;
}

/**
 * Slice one function body out of x86-64 GAS assembly.
 * Runs from the `name:` label to the `.Lfunc_endN:` that closes it.
 */
export function sliceAsmFunction(text, name) {
  const lines = text.split('\n');
  const label = new RegExp(`^${escapeRe(name)}:`);
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (label.test(lines[i])) {
      start = i;
      break;
    }
  }
  if (start < 0) return null;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\.Lfunc_end\d+:/.test(lines[i])) return lines.slice(start, i).join('\n');
    // gcc does not emit .Lfunc_end; fall back to the .size directive.
    if (new RegExp(`^\\s*\\.size\\s+${escapeRe(name)}\\b`).test(lines[i])) {
      return lines.slice(start, i).join('\n');
    }
  }
  return lines.slice(start).join('\n');
}

/**
 * Slice one function out of `-ast-dump=json` output.
 *
 * Returns a synthetic text: every declaration name referenced anywhere in the
 * function's subtree, one per line. That keeps the AST layer on the same
 * counting interface as the other layers, and it is enough to answer the only
 * question we ask of the AST — is the call that carries the defence still in
 * the tree the front end built?
 */
export function sliceAstFunction(jsonText, name) {
  let root;
  try {
    root = JSON.parse(jsonText);
  } catch {
    return null;
  }
  const fn = findFunctionDecl(root, name);
  if (!fn) return null;
  const names = [];
  collectNames(fn, names);
  return names.join('\n');
}

function findFunctionDecl(node, name) {
  if (!node || typeof node !== 'object') return null;
  if (node.kind === 'FunctionDecl' && node.name === name && Array.isArray(node.inner)) {
    // A prototype has no body; only the definition carries a CompoundStmt.
    if (node.inner.some((c) => c && c.kind === 'CompoundStmt')) return node;
  }
  for (const child of node.inner || []) {
    const hit = findFunctionDecl(child, name);
    if (hit) return hit;
  }
  return null;
}

function collectNames(node, out) {
  if (!node || typeof node !== 'object') return;
  if (node.referencedDecl && node.referencedDecl.name) out.push(node.referencedDecl.name);
  else if (node.name && node.kind && node.kind.endsWith('Decl')) out.push(node.name);
  for (const child of node.inner || []) collectNames(child, out);
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
