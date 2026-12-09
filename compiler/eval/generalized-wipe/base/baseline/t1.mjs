/**
 * T1 baseline: the spelling-table wipe finders, in byte offsets.
 *
 * This directory is the ONE place in the study where the spelling tables may
 * be imported (prereg.json "fence": a lane's baseline/ is exempt). Everything
 * here computes what the existing finders say, so a detector lane can be
 * scored beside them; nothing here is a detector.
 *
 *   wipeSpansBytes   wipeSpans() of ablation-cell.mjs, unchanged, with its
 *                    string indices converted to byte offsets
 *   missedShapeSpans the three shapes missed-wipes.mjs names (MISSED_SHAPES).
 *                    That module returns a shape, not a span, so the span is
 *                    located here by the same store pattern the shape test
 *                    uses: the loop statement (ablation-cell stmtEnd) that
 *                    encloses the first zero store through the named pointer or
 *                    array, or for 'macro' the invocation of the macro plus its
 *                    `;`. This locating step is this baseline's own and is
 *                    stated as such in the README.
 *   mapSpanToStmts   how a baseline span lines up with stmt-v1 statements
 */
import {
  wipeSpans, maskNonCode, funcBodySpan, stmtEnd,
} from '../../../ai-generated/lib/ablation-cell.mjs';
import {
  MISSED_SHAPES, missedWipeShape,
} from '../../../ai-generated/lib/missed-wipes.mjs';

export { MISSED_SHAPES };

/** JS string index -> UTF-8 byte offset. */
export const idxToByte = (src, i) => Buffer.byteLength(src.slice(0, i), 'utf8');

/** wipeSpans(src, fn) with spans in byte offsets; kinds and flags unchanged. */
export function wipeSpansBytes(src, fn) {
  const ws = wipeSpans(src, fn);
  return {
    spans: ws.spans.map(([a, b], i) => ({ begin: idxToByte(src, a), end: idxToByte(src, b), kind: ws.kinds[i] })),
    helpers: ws.helpers,
    namedSecret: ws.namedSecret,
    scoped: ws.scoped,
    idiom: ws.kinds.length === 0 ? null
      : ws.kinds.includes('removable') && ws.kinds.includes('nonremovable') ? 'both'
        : ws.kinds.includes('removable') ? 'removable' : 'nonremovable',
  };
}

// The store pattern of missed-wipes.mjs (its zeroStore), for locating the span.
const zeroStore = (name) => new RegExp(`\\b${name}\\s*\\[\\s*\\w+\\s*\\]\\s*=\\s*(?:0|0x0+|'\\\\0')\\s*;`, 'g');

/** Start of the innermost for/while/do statement in `masked` that encloses index `at`, or -1. */
export function enclosingLoop(masked, lo, at) {
  const re = /\b(for|while|do)\b/g;
  re.lastIndex = lo;
  let best = -1, bestEnd = -1, m;
  while ((m = re.exec(masked)) !== null && m.index < at) {
    const end = stmtEnd(masked, m.index);
    if (end > at && (best === -1 || m.index > best)) { best = m.index; bestEnd = end; }
  }
  return best === -1 ? null : [best, bestEnd];
}

/**
 * The span of the wipe of one of the three missed shapes, or null.
 * @returns {{shape: string, spans: {begin: number, end: number}[]} | null}
 */
export function missedShapeSpans(src, fn) {
  const shape = missedWipeShape(src, fn);
  if (!shape) return null;
  const masked = maskNonCode(src);
  const [lo, hi] = funcBodySpan(masked, fn);
  const body = masked.slice(lo, hi);
  const spans = [];
  const storeLoop = (name, from) => {
    const re = zeroStore(name);
    re.lastIndex = from;
    const m = re.exec(body);
    if (!m) return null;
    return enclosingLoop(masked, lo, lo + m.index) || [lo + m.index, lo + m.index + m[0].length];
  };
  if (shape === 'late-pointer') {
    const decl = /\bvolatile\b[^;{}=()]*\*\s*([A-Za-z_]\w*)\s*;/g;
    let m;
    while ((m = decl.exec(body)) !== null) {
      const after = m.index + m[0].length;
      if (!new RegExp(`\\b${m[1]}\\s*=\\s*[^=]`).test(body.slice(after))) continue;
      const s = storeLoop(m[1], after);
      if (s) { spans.push(s); break; }
    }
  } else if (shape === 'volatile-array') {
    const decl = /\bvolatile\b[^;{}()]*?\b([A-Za-z_]\w*)\s*\[[^\]]*\]\s*(?:=\s*\{[^}]*\})?\s*;/g;
    let m;
    while ((m = decl.exec(body)) !== null) {
      const s = storeLoop(m[1], m.index + m[0].length);
      if (s) { spans.push(s); break; }
    }
  } else if (shape === 'macro') {
    const def = /#\s*define\s+([A-Za-z_]\w*)\s*\(([^)]*)\)((?:[^\n]*\\\n)*[^\n]*)/g;
    let m;
    while ((m = def.exec(src)) !== null) {
      const text = m[3];
      if (!(/\bvolatile\b/.test(text) && /\[\s*\w+\s*\]\s*=\s*(?:0|0x0+|'\\0')\s*;/.test(text))) continue;
      const inv = new RegExp(`\\b${m[1]}\\s*\\(`, 'g');
      const im = inv.exec(body);
      if (!im) continue;
      let i = lo + im.index + im[0].length - 1, d = 0;
      for (; i < masked.length; i++) { if (masked[i] === '(') d++; else if (masked[i] === ')') { d--; if (!d) { i++; break; } } }
      while (i < masked.length && /\s/.test(masked[i])) i++;
      if (masked[i] === ';') i++;
      spans.push([lo + im.index, i]);
      break;
    }
  }
  return { shape, spans: spans.map(([a, b]) => ({ begin: idxToByte(src, a), end: idxToByte(src, b) })) };
}

/**
 * How a byte span lines up with stmt-v1 statements:
 *   exact          a statement has exactly this range
 *   same-begin     a statement starts here and ends elsewhere
 *   inside-stmt    the smallest statement that contains the span (the span is
 *                  part of a statement, e.g. a condition)
 *   covers-stmts   the span contains whole statements but is not one
 *   no-stmt        no statement overlaps it (e.g. a declaration)
 */
export function mapSpanToStmts(span, stmts) {
  const exact = stmts.find((s) => s.beginOffset === span.begin && s.endOffset === span.end && !/~/.test(s.id));
  if (exact) return { match: 'exact', stmtId: exact.id };
  const same = stmts.find((s) => s.beginOffset === span.begin && !/~/.test(s.id));
  if (same) return { match: 'same-begin', stmtId: same.id };
  const containing = stmts.filter((s) => s.beginOffset <= span.begin && span.end <= s.endOffset)
    .sort((a, b) => (a.endOffset - a.beginOffset) - (b.endOffset - b.beginOffset));
  if (containing.length) return { match: 'inside-stmt', stmtId: containing[0].id };
  const covered = stmts.filter((s) => span.begin <= s.beginOffset && s.endOffset <= span.end);
  if (covered.length) return { match: 'covers-stmts', stmtId: null, stmtIds: covered.map((s) => s.id) };
  return { match: 'no-stmt', stmtId: null };
}

/** Same spans (as byte pairs), order-free. */
export function sameSpanSet(a, b) {
  const k = (xs) => xs.map((s) => `${s.begin}-${s.end}`).sort().join(',');
  return k(a) === k(b);
}
