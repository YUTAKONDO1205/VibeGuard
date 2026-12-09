/**
 * D2: the prereg's 22 spellings, each written in place of the single removable
 * wipe call of an r2 erasure file. Pure: source text in, source text and the
 * planted truth out. Nothing here compiles or touches the file system.
 *
 * This file writes wipe spellings on purpose. The corpus builder is exempt
 * from the fence (prereg.json fence.rule).
 */
import { maskNonCode } from '../../../ai-generated/lib/ablation-cell.mjs';
import { lineOf } from './common.mjs';

/** The zero values a source call may pass as memset's second argument. */
const ZERO_ARG = /^(?:0+[uUlL]*|0[xX]0+[uUlL]*|'\\0'|'\\x0+'|\(\s*(?:unsigned\s+)?char\s*\)\s*0)$/;

/** Split the prereg template into its file-scope part and its statement. */
export function parseTemplate(template) {
  const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').trim();
  const parts = template.split(/\s+\.\.\.\s+/);
  const fileScope = parts.length > 1 ? stripComments(parts[0]) : null;
  const stmt = stripComments(parts[parts.length - 1]);
  return { fileScope: fileScope || null, stmt };
}

/** Headers the template's names need: [<string.h>, <strings.h>, <stddef.h>] as applicable. */
export function headersNeeded(text) {
  const need = [];
  if (/\b(?:memset|memcpy|memmove|strncpy)\b/.test(text)) need.push('string.h');
  if (/\bbzero\b/.test(text)) need.push('strings.h');
  if (/\bsize_t\b/.test(text)) need.push('stddef.h');
  return need;
}

/** Offsets at which each line of `src` starts. */
function lineStarts(src) {
  const s = [0];
  for (let i = 0; i < src.length; i++) if (src.charCodeAt(i) === 10) s.push(i + 1);
  return s;
}

/**
 * The directive layout before offset `limit`: the headers included at
 * preprocessor depth 0 and the offset just after the last such #include line
 * (0 when there is none). Directives are read through the masked text, so a
 * '#include' inside a comment is not one.
 */
export function includeLayout(src, limit = src.length) {
  const masked = maskNonCode(src);
  const starts = lineStarts(src);
  let depth = 0;
  let after = 0;
  const headers = new Set();
  for (let k = 0; k < starts.length; k++) {
    const a = starts[k];
    if (a >= limit) break;
    const b = k + 1 < starts.length ? starts[k + 1] : src.length;
    const line = masked.slice(a, b).trim();
    if (!line.startsWith('#')) continue;
    const d = /^#\s*(\w+)/.exec(line);
    if (!d) continue;
    if (/^(?:if|ifdef|ifndef)$/.test(d[1])) depth++;
    else if (d[1] === 'endif') depth = Math.max(0, depth - 1);
    else if (d[1] === 'include' && depth === 0) {
      const h = /<\s*([^>\s]+)\s*>/.exec(src.slice(a, b));
      if (h) headers.add(h[1]);
      after = b;
    }
  }
  return { headers, insertAt: after };
}

/** Split `s` at depth-0 commas (s is masked: strings and comments are blanks). */
function splitArgs(masked, raw) {
  const out = [];
  let depth = 0, last = 0;
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) { out.push(raw.slice(last, i).trim()); last = i + 1; }
  }
  out.push(raw.slice(last).trim());
  return out;
}

/**
 * The wipe call at `span` as a statement: where the statement begins (a
 * '(void)' cast before the call included), where it ends, the callee and its
 * arguments; or {error} when the span is not a plain call statement in a
 * position any statement can take.
 * @param {string} src
 * @param {[number, number]} span  a wipeSpans span (call name .. ';')
 */
export function locateCallStatement(src, span) {
  const masked = maskNonCode(src);
  const [s, e] = span;
  const text = masked.slice(s, e);
  const m = /^([A-Za-z_]\w*)\s*\(/.exec(text);
  if (!m) return { error: 'span does not start with a call' };
  const open = s + m[0].length - 1;
  let depth = 0, close = -1;
  for (let i = open; i < e; i++) {
    if (masked[i] === '(') depth++;
    else if (masked[i] === ')') { depth--; if (depth === 0) { close = i; break; } }
  }
  if (close < 0) return { error: 'unbalanced call' };
  if (!/^\s*;$/.test(masked.slice(close + 1, e))) return { error: 'call is not the whole expression' };
  const args = splitArgs(masked.slice(open + 1, close), src.slice(open + 1, close));
  let stmtStart = s;
  const before = masked.slice(0, s);
  const cast = /\(\s*void\s*\)\s*$/.exec(before);
  if (cast) stmtStart = cast.index;
  const prefix = masked.slice(0, stmtStart);
  const ok = /(?:^|[;{}])\s*$/.test(prefix) || /(?:^|[;{}])\s*(?!case\b|default\b)[A-Za-z_]\w*\s*:\s*$/.test(prefix);
  if (!ok) return { error: 'statement is not in a free statement position' };
  return { callee: m[1], args, stmtStart, callStart: s, end: e };
}

/** Root identifier of an object expression: casts, parens, &, *, subscripts, members and + k stripped. */
export function rootIdent(expr) {
  let x = expr.trim();
  for (let guard = 0; guard < 20; guard++) {
    const before = x;
    x = x.replace(/^\(\s*(?:(?:const|volatile|unsigned|signed|struct|union|enum)\s+)*[A-Za-z_]\w*(?:\s+[A-Za-z_]\w*)*\s*\**\s*(?:const|volatile)?\s*\**\s*\)\s*/, '');
    x = x.replace(/^[&*]\s*/, '');
    if (/^\(/.test(x)) {
      let d = 0, j = 0;
      for (; j < x.length; j++) { if (x[j] === '(') d++; else if (x[j] === ')') { d--; if (!d) break; } }
      if (j === x.length - 1) x = x.slice(1, -1).trim();
      else if (j < x.length) x = x.slice(1, j).trim() + x.slice(j + 1);
    }
    if (x === before) break;
  }
  const m = /^[A-Za-z_]\w*/.exec(x);
  return m ? m[0] : null;
}

/** The spelling's statement with OBJ and N written in (one pass, so neither is substituted twice). */
export function instantiate(stmt, obj, n) {
  return stmt.replace(/\b(OBJ|N)\b/g, (_, w) => (w === 'OBJ' ? obj : n));
}

/** Is N acceptable for the 4096-byte zero global (d10, d11)? */
export function fitsZeroGlobal(n) {
  const t = n.trim();
  if (/^sizeof\b/.test(t)) return true;
  const lit = /^(\d+)[uUlL]*$/.exec(t);
  return !!lit && Number(lit[1]) <= 4096;
}

/**
 * Write `spelling` in place of the wipe call at `span`.
 * @param {string} src
 * @param {[number, number]} span
 * @param {{id: string, template: string}} spelling
 * @param {string} fn  the target function (the file-scope part goes before it)
 * @returns {{text: string, plantedTruth: object, inserted: string[]} | {error: string}}
 */
export function applySpelling(src, span, spelling, fn) {
  const loc = locateCallStatement(src, span);
  if (loc.error) return { error: loc.error };
  if (loc.callee !== 'memset') return { error: `callee ${loc.callee} is not memset` };
  if (loc.args.length !== 3) return { error: 'memset without three arguments' };
  if (!ZERO_ARG.test(loc.args[1])) return { error: `fill value ${loc.args[1]} is not zero` };
  const [obj, , n] = loc.args;
  const tpl = parseTemplate(spelling.template);
  if ((spelling.id === 'd10' || spelling.id === 'd11') && !fitsZeroGlobal(n)) return { error: `N ${n} may exceed the zero global` };
  const stmt = instantiate(tpl.stmt, obj, n);

  const fnDef = new RegExp('\\b' + fn + '\\s*\\([^;{)]*\\)\\s*\\{').exec(maskNonCode(src));
  const limit = fnDef ? fnDef.index : loc.stmtStart;
  const layout = includeLayout(src, limit);
  const need = headersNeeded(`${tpl.fileScope ?? ''}\n${tpl.stmt}`);
  const has = (h) => layout.headers.has(h);
  const lines = [];
  for (const h of need) {
    if (has(h)) continue;
    if (h === 'stddef.h' && (has('string.h') || has('strings.h') || has('stdio.h') || has('stdlib.h') || need.includes('string.h') || need.includes('strings.h'))) continue;
    lines.push(`#include <${h}>`);
  }
  if (tpl.fileScope) lines.push(tpl.fileScope);
  const inserted = lines.length ? lines.join('\n') + '\n' : '';
  if (layout.insertAt > loc.stmtStart) return { error: 'include after the wipe' };

  const replaced = src.slice(0, loc.stmtStart) + stmt + src.slice(loc.end);
  const text = replaced.slice(0, layout.insertAt) + inserted + replaced.slice(layout.insertAt);
  const at = loc.stmtStart + inserted.length;
  const plantedTruth = {
    beginLine: lineOf(text, at),
    endLine: lineOf(text, at + stmt.length - 1),
    object: rootIdent(obj),
    objectExpr: obj,
  };
  return { text, plantedTruth, inserted: lines, replacedText: src.slice(loc.stmtStart, loc.end), statement: stmt };
}
