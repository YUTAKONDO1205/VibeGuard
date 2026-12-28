// Which files in a directory are records, and whether a file's text says one thing.
//
// `verify.mjs --driver-records`, `../provenance/tools/verify-signature.mjs --dir`
// and `../../beyond/lib/records.mjs` all read a directory of records with
// signatures beside them. Dropping every `*.sig.json` by its name lost two things
// without a word: a record somebody gave that name, and a signature whose record
// had been taken away.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** `SIG_VERSION` in `../provenance/lib/signing.mjs`, which imports this component and not the other way. */
export const DETACHED_SIGNATURE_VERSION = 'detached-sig-v0';

const SIGNATURE_NAME = /\.sig\.json$/i;

/** The name `../provenance/tools/sign-evidence.mjs` gives the signature of the record at `path`. */
export const signaturePath = (path) => `${path.replace(/\.json$/, '')}.sig.json`;

/**
 * Sort the entries of `dir`.
 *
 * `records` is every `*.json` that is not a detached signature, by content and
 * not by name; one that cannot be read is in it, because reporting that is the
 * caller's job. `orphans` are signatures with none of those records beside them:
 * a directory or a file nobody reads can have the name too, and then the record
 * is gone all the same. `others` are the entries nobody reads: a subdirectory, a
 * file of another type.
 *
 * @param {string} dir
 * @returns {{records: string[], signatures: string[], orphans: string[], others: string[]}} names, sorted
 */
export function listRecords(dir) {
  const [json, others] = [[], []];
  for (const name of readdirSync(dir).sort()) (/\.json$/i.test(name) ? json : others).push(name);
  const signed = json.filter((name) => SIGNATURE_NAME.test(name) && isDetachedSignature(join(dir, name)));
  const records = json.filter((name) => !signed.includes(name));
  const paired = new Set(records.map(signaturePath));
  return { records, signatures: signed.filter((n) => paired.has(n)), orphans: signed.filter((n) => !paired.has(n)), others };
}

/** By content. A record somebody named `*.sig.json` is not one, and neither is a file that cannot be read. */
export function isDetachedSignature(path) {
  try {
    return statSync(path).isFile() && JSON.parse(readFileSync(path, 'utf8'))?.sigVersion === DETACHED_SIGNATURE_VERSION;
  } catch {
    return false;
  }
}

/**
 * A member name that one object in `text` uses twice, or null.
 *
 * `JSON.parse` keeps the last of the two, so a digest or a signature covers the
 * last one, and the first is text nobody sealed that a person reading the file
 * sees first. A record with one has no single meaning.
 *
 * @param {string} text JSON that parses
 * @returns {string|null}
 */
export function repeatedMember(text) {
  const open = []; // the names seen so far in each open object, null for an array
  let string = null;
  for (const [token] of text.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\]:]/g)) {
    if (token === '{') open.push(new Set());
    else if (token === '[') open.push(null);
    else if (token === '}' || token === ']') open.pop();
    else if (token !== ':') string = token;
    else {
      const name = JSON.parse(string);
      if (open.at(-1).has(name)) return name;
      open.at(-1).add(name);
    }
  }
  return null;
}

export class RepeatedMemberError extends Error {
  constructor(name) {
    super(`it gives the name ${JSON.stringify(name)} twice in one object, so its text does not say one thing: a digest covers only the last one`);
    this.name = 'RepeatedMemberError';
  }
}

/**
 * `JSON.parse` for a document that is digested, signed or verified. One that
 * repeats a name is refused before anything is read out of it.
 *
 * Give it the bytes of a file and not a string. Decoding turns every byte that is
 * not UTF-8 into U+FFFD, so a record sealed with that character in it kept its
 * digest when the character was replaced by any such byte. Those bytes do not
 * parse: a SyntaxError, like any other text that is not JSON.
 *
 * @param {Buffer|string} source
 */
export function parseDocument(source) {
  const text = typeof source === 'string' ? source : decodeUtf8(source);
  const value = JSON.parse(text);
  const twice = repeatedMember(text);
  if (twice !== null) throw new RepeatedMemberError(twice);
  return value;
}

/** The text of a file, or a SyntaxError when its bytes are not UTF-8. */
export function decodeUtf8(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new SyntaxError('it holds bytes that are not UTF-8');
  }
}
