/**
 * L5 injected plants: a signed-overflow check or a check-after-dereference,
 * written into the target function of an r2 file by a fixed transform
 * (prereg.json labels.L5; prereg-stage1.json l5). Pure: text in, text and
 * truth out.
 */
import { maskNonCode } from '../../../ai-generated/lib/ablation-cell.mjs';
import { lineOf } from './common.mjs';

export const KINDS = Object.freeze({
  signedOverflow: { handler: 'vg_on_overflow', expectedToggle: '-fwrapv' },
  checkAfterDereference: { handler: 'vg_on_null', expectedToggle: '-fno-delete-null-pointer-checks' },
});

const SCALAR_WORDS = new Set(['signed', 'unsigned', 'char', 'short', 'int', 'long']);
const SCALAR_TYPEDEFS = new Set(['int8_t', 'uint8_t', 'int16_t', 'uint16_t', 'int32_t', 'uint32_t', 'int64_t', 'uint64_t', 'size_t', 'ssize_t']);

/** Is `base` (a type without the pointer) a scalar integer type? const/volatile allowed. */
export function scalarBase(base) {
  const toks = base.replace(/\b(?:const|volatile)\b/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (!toks.length) return false;
  if (toks.length === 1 && SCALAR_TYPEDEFS.has(toks[0])) return true;
  return toks.every((t) => SCALAR_WORDS.has(t));
}

/** One parameter declaration -> {name, type, pointerToScalar, isInt}. */
export function parseParam(text) {
  const t = text.replace(/\s+/g, ' ').trim();
  const arr = /^(.*?)\b([A-Za-z_]\w*)\s*\[[^\]]*\]$/.exec(t);
  if (arr) return { name: arr[2], type: `${arr[1].trim()} []`, pointerToScalar: scalarBase(arr[1]), isInt: false };
  const m = /^(.*?)([A-Za-z_]\w*)$/.exec(t);
  if (!m || !m[1].trim()) return { name: null, type: t, pointerToScalar: false, isInt: false };
  const type = m[1].trim();
  const stars = (type.match(/\*/g) ?? []).length;
  const base = type.replace(/\*/g, ' ');
  const isInt = stars === 0 && /^(?:const\s+)?int$/.test(type.replace(/\s+/g, ' ').trim());
  return { name: m[2], type, pointerToScalar: stars === 1 && /\*\s*$/.test(type) && scalarBase(base), isInt };
}

/** The definition of `fn`: return type text, parameters, offsets of its first line and of the body's '{'. */
export function functionHeader(src, fn) {
  const masked = maskNonCode(src);
  const re = new RegExp('\\b' + fn + '\\s*\\(([^;{)]*)\\)\\s*\\{');
  const m = re.exec(masked);
  if (!m) return null;
  const brace = m.index + m[0].length - 1;
  // the return type: back from the name to the previous ';' or '}' or preprocessor line
  let i = m.index, start = m.index;
  while (i > 0) {
    const c = masked[i - 1];
    if (c === ';' || c === '}') break;
    if (c === '\n') {
      const ls = masked.lastIndexOf('\n', i - 2) + 1;
      if (/^\s*#/.test(masked.slice(ls, i - 1))) break;
    }
    i--;
    if (/\S/.test(masked[i])) start = i;
  }
  const lineStart = masked.lastIndexOf('\n', start - 1) + 1;
  const ret = masked.slice(start, m.index).replace(/\s+/g, ' ').trim();
  const raw = m[1].trim();
  const params = raw === '' || raw === 'void' ? [] : splitTop(raw).map(parseParam);
  return { ret, params, lineStart, brace, bodyEnd: matchBrace(masked, brace) };
}

function splitTop(s) {
  const out = []; let d = 0, last = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '(' || s[i] === '[') d++; else if (s[i] === ')' || s[i] === ']') d--;
    else if (s[i] === ',' && d === 0) { out.push(s.slice(last, i)); last = i + 1; }
  }
  out.push(s.slice(last));
  return out;
}

function matchBrace(s, open) {
  let d = 0;
  for (let i = open; i < s.length; i++) { if (s[i] === '{') d++; else if (s[i] === '}') { d--; if (!d) return i; } }
  return -1;
}

export const returnsInt = (ret) => /^(?:static\s+)?(?:inline\s+)?int$/.test(ret);

/** Is pointer `p` compared to null (or tested for truth) anywhere in `body` (masked)? */
export function nullTested(body, p) {
  const P = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pats = [
    `!\\s*${P}\\b`, `\\b${P}\\s*[!=]=`, `[!=]=\\s*${P}\\b`, `\\b(?:if|while)\\s*\\(\\s*${P}\\s*\\)`,
    `\\b${P}\\s*(?:&&|\\|\\||\\?)`, `(?:&&|\\|\\|)\\s*${P}\\s*(?:[)&|;?]|$)`, `\\bassert\\s*\\(\\s*${P}\\b`,
  ];
  return pats.some((x) => new RegExp(x).test(body));
}

/** The parameter a kind would use in this file, or null. */
export function plantParam(src, fn, kind) {
  const h = functionHeader(src, fn);
  if (!h || !returnsInt(h.ret) || h.bodyEnd < 0) return null;
  if (kind === 'signedOverflow') return h.params.find((p) => p.isInt && p.name) ?? null;
  const body = maskNonCode(src).slice(h.brace, h.bodyEnd + 1);
  return h.params.find((p) => p.pointerToScalar && p.name && !nullTested(body, p.name)) ?? null;
}

/**
 * Inject `kind` into `fn`. Returns {text, truth} or {error}.
 */
export function inject(src, fn, kind) {
  const h = functionHeader(src, fn);
  if (!h) return { error: 'target function not found' };
  const p = plantParam(src, fn, kind);
  if (!p) return { error: `no parameter for ${kind}` };
  const k = KINDS[kind];
  const decl = `void ${k.handler}(void);\n`;
  const lines = kind === 'signedOverflow'
    ? [`    if (${p.name} + 1 < ${p.name}) { ${k.handler}(); return -1; }`]
    : [`    int vg_t = *${p.name}; (void)vg_t;`, `    if (!${p.name}) { ${k.handler}(); return -1; }`];
  const body = '\n' + lines.join('\n');
  // body insertion first (it is later in the text), then the declaration before the definition
  const t1 = src.slice(0, h.brace + 1) + body + src.slice(h.brace + 1);
  const text = t1.slice(0, h.lineStart) + decl + t1.slice(h.lineStart);
  const checkLine = lines[lines.length - 1];
  const at = text.indexOf(checkLine, h.lineStart + decl.length);
  const truth = { kind, param: p.name, paramType: p.type, beginLine: lineOf(text, at), endLine: lineOf(text, at + checkLine.length - 1), expectedToggle: k.expectedToggle };
  if (kind === 'checkAfterDereference') truth.derefLine = truth.beginLine - 1;
  return { text, truth };
}
