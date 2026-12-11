/**
 * The lexical side of an object: comments, identifier tokens, and the token set
 * the vocabulary arm (A1) learns from. Pure.
 *
 * No word list lives here. A1's tokens are whatever the training folds contain;
 * which of them matter is learned (model.mjs), and a token absent from the
 * training folds has no weight.
 */

/**
 * Every comment of a C source, with its line span (1-based, inclusive) and its
 * text without the delimiters. String and character literals are skipped.
 */
export function commentsOf(srcBytes) {
  const s = Buffer.isBuffer(srcBytes) ? srcBytes.toString('utf8') : String(srcBytes);
  const out = [];
  let line = 1;
  const n = s.length;
  let i = 0;
  while (i < n) {
    const c = s[i];
    if (c === '\n') { line++; i++; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && s[j] !== c && s[j] !== '\n') { if (s[j] === '\\') { if (s[j + 1] === '\n') line++; j++; } j++; }
      i = j + 1;
      continue;
    }
    if (c === '/' && s[i + 1] === '/') {
      let j = i + 2;
      const begin = line;
      // a backslash-newline continues a line comment
      while (j < n && !(s[j] === '\n' && s[j - 1] !== '\\')) { if (s[j] === '\n') line++; j++; }
      out.push({ beginLine: begin, endLine: line, text: s.slice(i + 2, j) });
      i = j;
      continue;
    }
    if (c === '/' && s[i + 1] === '*') {
      const e = s.indexOf('*/', i + 2);
      const end = e < 0 ? n : e;
      const text = s.slice(i + 2, end);
      const begin = line;
      for (const ch of text) if (ch === '\n') line++;
      out.push({ beginLine: begin, endLine: line, text });
      i = e < 0 ? n : e + 2;
      continue;
    }
    i++;
  }
  return out;
}

/** Comments whose line span meets [line - k, line + k]. */
export function commentsNear(comments, line, k = 2) {
  return comments.filter((c) => c.endLine >= line - k && c.beginLine <= line + k);
}

/** Comments whose line span meets [begin - k, end + k]. */
export function commentsNearSpan(comments, begin, end, k = 2) {
  return comments.filter((c) => c.endLine >= begin - k && c.beginLine <= end + k);
}

/** Identifier -> lower-case sub-tokens: split at non-alphanumerics, digit runs and camelCase humps. */
export function identTokens(name) {
  return String(name || '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([A-Za-z])([0-9])/g, '$1 $2')
    .replace(/([0-9])([A-Za-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((t) => t.toLowerCase());
}

/** Words of free text (a comment), as identifier sub-tokens of length >= 2, digits dropped. */
export function textTokens(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
    for (const t of identTokens(m[0])) if (t.length >= 2 && !/^[0-9]+$/.test(t)) out.push(t);
  }
  return out;
}

const escRe = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Does `text` name the identifier `name` as a whole C identifier? Case-sensitive unless ci. */
export function namesIdentifier(text, name, { ci = false } = {}) {
  if (!name) return false;
  return new RegExp(`(?<![A-Za-z0-9_])${escRe(name)}(?![A-Za-z0-9_])`, ci ? 'i' : '').test(String(text || ''));
}

/** The calls in which an object is an argument (as the designated object or read inside the argument). */
export function callsOf(summary, objId) {
  return summary.flow.calls.filter((c) => c.args.some((a) => a.base === objId || a.refs.includes(objId)));
}

/**
 * A1's token set for one object.
 * @param {object} summary   flowSummary() output
 * @param {object} obj       one of summary.objects
 * @param {object[]} comments commentsOf(src)
 * @param {{callee?: boolean}} opt  callee: false drops the callee-name tokens
 */
export function lexTokens(summary, obj, comments, { callee = true } = {}) {
  const t = new Set();
  for (const x of identTokens(obj.name)) t.add(`n:${x}`);
  t.add(`N:${String(obj.name).toLowerCase()}`);
  for (const w of String(obj.type || '').match(/[A-Za-z_][A-Za-z0-9_]*/g) || []) t.add(`t:${w}`);
  t.add(`r:${obj.role}`);
  t.add(`k:${obj.isArray ? 'array' : obj.isPointer ? 'pointer' : obj.isRecord ? 'record' : 'other'}`);
  if (obj.isPointer && /\bconst\b/.test(String(obj.desugaredType || obj.type || '').replace(/\*[^*]*$/, ''))) t.add('k:const-pointee');
  const dimsKnown = obj.isArray && obj.dims.length && obj.dims.every((d) => Number.isInteger(d) && d > 0);
  t.add(dimsKnown ? `s:${Math.ceil(Math.log2(obj.dims.reduce((a, b) => a * b, 1)))}` : 's:none');
  if (callee) {
    for (const c of callsOf(summary, obj.id)) {
      if (!c.callee) continue;
      t.add(`c:${c.callee}`);
      for (const x of identTokens(c.callee)) t.add(`cs:${x}`);
    }
  }
  for (const c of commentsNear(comments, obj.declLine, 2)) for (const w of textTokens(c.text)) t.add(`m:${w}`);
  return t;
}

/**
 * Spontaneous declaration, counted lexically: is there a comment naming the
 * object within 2 lines of its declaration, or of one of its wipe statements?
 * @param {object[]} comments
 * @param {{name: string, declLine: number}} obj
 * @param {{beginLine: number, endLine: number}[]|null} wipes  null = wipe lines unknown
 */
export function declaredInComment(comments, obj, wipes, { ci = false } = {}) {
  const names = (c) => namesIdentifier(c.text, obj.name, { ci });
  const nearDecl = commentsNear(comments, obj.declLine, 2).some(names);
  let nearWipe = null;
  if (Array.isArray(wipes)) nearWipe = wipes.some((w) => commentsNearSpan(comments, w.beginLine, w.endLine, 2).some(names));
  return { nearDecl, nearWipe, either: nearDecl || nearWipe === true };
}
