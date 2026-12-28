// Read JSON whose text says one thing.
//
// `JSON.parse` keeps the last of two members with one name and says nothing
// about the first. A digest is taken over the parsed value, so it covers the
// last one; the first is text nobody sealed, and it is the one a person reading
// the file meets first. Measured 2026-12-23: a sealed record with
// `"exitCode": 2,` written in front of its `"exitCode": 0` verified clean.
//
// Bytes that are not UTF-8 are the same hole one step earlier. Each of them is
// decoded to U+FFFD, so a record sealed with that character in it can have the
// character replaced by any such byte and keep its digest. JSON is UTF-8, so
// such a file is one that does not parse.

export class RepeatedNameError extends Error {
  constructor(name) {
    super(`it gives the member ${JSON.stringify(name)} twice in one object, and a digest covers only the last one`);
    this.name = 'RepeatedNameError';
  }
}

/**
 * The value of a JSON text, or a throw: a SyntaxError when it is not JSON, a
 * {@link RepeatedNameError} when an object in it repeats a name. That it is not
 * UTF-8 can only be seen in the bytes, so a caller that has the file passes those.
 *
 * @param {string|Buffer} source
 * @returns {unknown}
 */
export function parseJsonText(source) {
  const text = String(source);
  if (typeof source !== 'string' && !Buffer.from(text, 'utf8').equals(source)) throw new SyntaxError('it holds bytes that are not UTF-8');
  const value = JSON.parse(text);
  // From here on the text is known to be JSON, so a string in front of a colon
  // is a member name and every bracket outside a string has its pair.
  const objects = [];
  let i = 0;
  while (i < text.length) {
    const start = i;
    const c = text[i];
    i += 1;
    if (c === '{') objects.push(new Set());
    else if (c === '}') objects.pop();
    else if (c === '"') {
      while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      i += 1;
      let next = i;
      while (/\s/.test(text[next] ?? '')) next += 1;
      if (text[next] !== ':') continue;
      // Decoded, because `"a"` and `"\u0061"` are one name.
      const name = JSON.parse(text.slice(start, i));
      const names = objects.at(-1);
      if (names.has(name)) throw new RepeatedNameError(name);
      names.add(name);
    }
  }
  return value;
}
