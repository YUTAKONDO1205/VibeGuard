#!/usr/bin/env node
// Sign sealed evidence records, detached.
//
//   node tools/sign-evidence.mjs --key <private.pem> --record <a.json> [--record <b.json>]
//   node tools/sign-evidence.mjs --key <private.pem> --dir <directory> [--allow-empty] [--skip-signed]
//
// Writes `<record>.sig.json` next to each record. The record itself is not
// touched: a detached signature is the only kind that can be added to an
// already-digested document without changing what the digest was taken over.
//
// COUNTING CONTRACT
//
//   Prints `inputs=N checked=N skipped=S`. Exits non-zero when N is 0 unless
//   `--allow-empty` was given. `--skip-signed` is the only way to produce a
//   skip, and every skip is named in the output.
//
// A record that cannot be signed is refused by name, and the ones after it are
// still signed. A record or a signature file reached through a symbolic link is
// refused, because verify-signature.mjs will not read it, and because writing
// through a link writes somewhere the caller did not name. `--link-boundary` stops
// that check at a directory, as it does there.
//
// EXIT CODES (interfaces.md section 7)
//
//   0  every record was signed, or with --skip-signed has a signature over it.
//   1  one could not be: it is not a JSON object, it has no canonical form, a link
//      is on the way to it, its signature would replace a file that is not one, or
//      with --skip-signed the signature there is not over the record as it is now.
//   3  nothing was tried: no key, an argument nobody would read, nothing to sign.
//   4  a record gives one name twice. A signature over it would cover the last
//      one only, and its text would still show the first.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { basename } from 'node:path';

import { EXIT_INCOMPLETE, EXIT_INTEGRITY, EXIT_OK, EXIT_TOOL_FAILED } from '../../driver/lib/exit.mjs';
import { findSymlinks } from '../../evidence/fsguard.mjs';
import { isDetachedSignature, parseDocument, RepeatedMemberError, signaturePath } from '../../evidence/record-files.mjs';
import { argumentProblem, collectRecords, parseArgv, reportCounts } from '../lib/cli.mjs';
import { loadPrivateKey } from '../lib/keys.mjs';
import { envelopeProblems, signRecord } from '../lib/signing.mjs';
import { createPublicKey } from 'node:crypto';

const args = parseArgv(process.argv.slice(2));

if (args.has('help') || args.has('h')) {
  process.stdout.write(
    'usage: sign-evidence.mjs --key <private.pem> (--record <file> | --dir <directory>)\n'
    + '                        [--link-boundary <dir>] [--allow-empty] [--skip-signed]\n',
  );
  process.exit(EXIT_OK);
}

const keyPath = args.get('key');
if (typeof keyPath !== 'string' || keyPath.length === 0) {
  process.stderr.write('--key <private.pem> is required.\n');
  process.exit(EXIT_INCOMPLETE);
}

const problem = argumentProblem(args, {
  values: ['key', 'record', 'dir', 'link-boundary'], repeatable: ['record', 'dir'], flags: ['allow-empty', 'skip-signed'],
});
if (problem !== null) {
  process.stderr.write(`${problem}\n`);
  process.exit(EXIT_INCOMPLETE);
}
let privateKey;
try {
  privateKey = loadPrivateKey(keyPath);
} catch (err) {
  process.stderr.write(`cannot use that signing key: ${err.message}\n`);
  process.exit(EXIT_INCOMPLETE);
}
const publicKey = createPublicKey(privateKey);

const { records: inputs, orphans, others, error: unlisted } = collectRecords(args);
if (unlisted !== null) {
  process.stderr.write(`${unlisted}\n`);
  process.exit(EXIT_INCOMPLETE);
}
const leftAlone = [...orphans.map((p) => `${basename(p)} (a signature with no record beside it)`), ...others];
if (leftAlone.length > 0) process.stdout.write(`not signed, in the same directory: ${leftAlone.join(', ')}\n`);
const skipSigned = args.has('skip-signed');
const skippedNames = [];
let checked = 0;
let failed = 0;
let ambiguous = 0;
const refuse = (path, why) => {
  process.stderr.write(`${basename(path)}: ${why}\n`);
  failed += 1;
  checked += 1;
};

for (const path of inputs) {
  const sigPath = signaturePath(path);
  const [link] = [path, sigPath].flatMap((p) => findSymlinks(p, { boundary: args.get('link-boundary') }));
  if (link !== undefined) {
    refuse(path, `not signed: ${basename(link)}, on the path to it or to its signature, is a symbolic link`);
    continue;
  }
  const already = existsSync(sigPath);
  if (already && !isDetachedSignature(sigPath)) {
    refuse(path, `not signed, because ${basename(sigPath)} is there and is not a detached signature`);
    continue;
  }
  let record;
  try {
    record = parseDocument(readFileSync(path));
  } catch (err) {
    if (err instanceof RepeatedMemberError) {
      ambiguous += 1;
      refuse(path, `not signed: ${err.message}`);
    } else {
      refuse(path, `not readable as JSON (${err.message})`);
    }
    continue;
  }
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    refuse(path, 'not signed: it does not hold a JSON object, so it is no record');
    continue;
  }
  let envelope;
  try {
    envelope = signRecord({ record, privateKey, publicKey, subjectFile: basename(path) });
  } catch (err) {
    refuse(path, `not signed: it has no canonical form (${err.message})`);
    continue;
  }
  if (skipSigned && already) {
    const there = JSON.parse(readFileSync(sigPath, 'utf8'));
    if (envelopeProblems(there).length === 0 && there.canonicalDigest === envelope.canonicalDigest) {
      skippedNames.push(`${basename(path)} (${basename(sigPath)} says it is over this record; it was not verified)`);
    } else {
      refuse(path, `not skipped: ${basename(sigPath)} is not a signature over this record as it is now. To sign it again, leave out --skip-signed`);
    }
    continue;
  }
  writeFileSync(sigPath, `${JSON.stringify(envelope, null, 2)}\n`, 'utf8');
  process.stdout.write(`signed ${basename(path)} -> ${basename(sigPath)} (${envelope.payload.bytes} B canonical)\n`);
  checked += 1;
}

const byCounts = reportCounts({
  inputs: inputs.length,
  checked,
  skipped: skippedNames.length,
  skippedNames,
  allowEmpty: args.has('allow-empty'),
  // Every skip this tool can emit means "this record already carries a
  // signature", which is the finished state, not a missing prerequisite: there
  // was nothing outstanding to sign. One whose signature is over something else is
  // refused above and counts as checked, so it never gets here. Signing is also
  // the one operation here that is genuinely idempotent, so a second run over the
  // same directory is expected to check nothing and is expected to succeed.
  //
  // This is the ONLY caller entitled to that reading. The reproducibility
  // runner skips because a compiler is absent, which measures nothing and must
  // stay at exit 3 — so it does not pass this.
  allSkippedMeans: args.has('skip-signed')
    ? 'every record already has a signature that says it is over that record, so there was nothing left to sign. No signature was verified'
    : null,
});
if (byCounts !== null) process.exit(byCounts);
if (ambiguous > 0) process.exit(EXIT_INTEGRITY);
process.exit(failed > 0 ? EXIT_TOOL_FAILED : EXIT_OK);
