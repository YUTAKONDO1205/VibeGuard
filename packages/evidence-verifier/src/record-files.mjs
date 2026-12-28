// Which files of a directory are records.
//
// A signed directory holds a detached signature beside each record, and read as
// a record it is an unknown document: every signed directory was exit 3. Going
// by the name alone would be the opposite mistake. A record that somebody called
// `x.sig.json` would leave the scan without a word, so a signature is told by
// what it says it is.

import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/** What a detached signature declares itself to be. */
export const SIGNATURE_VERSION = 'detached-sig-v0';

const SIGNATURE_NAME = /\.sig\.json$/i;

function saysItIsASignature(file) {
  try {
    return lstatSync(file).isFile() && JSON.parse(readFileSync(file, 'utf8'))?.sigVersion === SIGNATURE_VERSION;
  } catch {
    // Left among the records, where a file that cannot be read has an answer.
    return false;
  }
}

/**
 * @param {string} dir
 * @returns {{records: string[], signatures: string[], orphans: string[], others: string[]}}
 *   names in `dir`, sorted. `orphans` are signatures with no record beside them;
 *   `others` is what is not JSON by its name.
 */
export function listRecordFiles(dir) {
  const names = readdirSync(dir).sort();
  const json = names.filter((n) => /\.json$/i.test(n));
  const signatures = json.filter((n) => SIGNATURE_NAME.test(n) && saysItIsASignature(join(dir, n)));
  const records = json.filter((n) => !signatures.includes(n));
  const signed = (n) => records.some((r) => r.replace(/\.json$/i, '') === n.replace(SIGNATURE_NAME, ''));
  return {
    records,
    signatures: signatures.filter(signed),
    orphans: signatures.filter((n) => !signed(n)),
    others: names.filter((n) => !json.includes(n)),
  };
}
