// Was this module started as the command, or imported by another one?
//
// `process.argv[1]` is the path somebody typed and `import.meta.url` is the file
// node loaded, with every link resolved. Comparing the two as text made a command
// that was started through a link do nothing and exit 0, which from a verifier is
// "clean". Both sides are resolved here before they are compared.

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** @param {string} url the caller's `import.meta.url` */
export function isEntryPoint(url) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(url));
  } catch {
    // Not a file: under `node -e` and `node -` argv[1] is an ordinary argument.
    return false;
  }
}
