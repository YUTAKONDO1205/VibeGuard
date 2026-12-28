#!/usr/bin/env node
// Verify the detached signature on any record sign-evidence.mjs signs: a build
// record, a link record, an evidence record, a wipe-pin record, a bundle
// manifest. For a provenance record use verify-provenance.mjs, which checks this
// and what the record says.
//
//   node tools/verify-signature.mjs --public-key <key.pub.pem> \
//        (--record <file> [--sig <file.sig.json>] | --dir <directory>) \
//        [--link-boundary <dir>] [--strict] [--allow-empty] [--json]
//
// `--public-key` is REQUIRED, for the reason verify-provenance.mjs gives: a
// signature checked against the key that came with it is a check every forgery
// passes.
//
// `--sig` is for a signature that cannot sit beside its record. A bundle's
// `manifest.json` is the case: a `manifest.sig.json` inside the bundle is a
// file the manifest does not list, and the bundle verifier says so.
//
// A record or a signature reached through a symbolic link is not read, as in
// `../../evidence/verify.mjs`: the report would name one file and describe
// another. `--link-boundary` stops that check at a directory, as it does there.
//
// EXIT CODES (interfaces.md section 7)
//
//   0  every record was signed by that key and is unchanged, apart from what the
//      output lists as not covered.
//   3  something could not be checked: no key, no signature, a signature with no
//      record, a record without the digest its kind carries, an unreadable or
//      linked file, an argument nobody would read, a kind of record this does not
//      know, or --strict with a part of a record its signature does not cover.
//   4  the signature, the key or a digest is wrong.
//
//   There is no 2. This tool reads nothing outside the record and its signature,
//   so it has nothing to disagree with.

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

import { findSymlinks } from '../../evidence/fsguard.mjs';
import { decodeUtf8, signaturePath } from '../../evidence/record-files.mjs';
import { argumentProblem, collectRecords, ORPHANED_SIGNATURE, parseArgv, reportCounts } from '../lib/cli.mjs';
import { loadPublicKey } from '../lib/keys.mjs';
import { exitCodeFor } from '../lib/verify-core.mjs';
import { verifySigned } from '../lib/verify-signed.mjs';

const args = parseArgv(process.argv.slice(2));
const asJson = args.has('json');
const say = (s) => (asJson ? process.stderr : process.stdout).write(s);
const stop = (s) => { process.stderr.write(s); process.exit(3); };

if (args.has('help')) {
  process.stdout.write(
    'usage: verify-signature.mjs --public-key <key.pub.pem>\n'
    + '                           (--record <file> [--sig <file.sig.json>] | --dir <dir>)\n'
    + '                           [--link-boundary <dir>] [--strict] [--allow-empty] [--json]\n',
  );
  process.exit(0);
}

const keyPath = args.get('public-key');
if (typeof keyPath !== 'string' || keyPath.length === 0) {
  stop('--public-key <file> is required. A signature checked against the key packaged with it\n'
    + 'proves only internal consistency; there is no check to run without a trust anchor.\n');
}
const problem = argumentProblem(args, {
  values: ['public-key', 'record', 'sig', 'dir', 'link-boundary'], repeatable: ['record', 'dir'], flags: ['strict', 'allow-empty', 'json'],
});
if (problem !== null) stop(`${problem}\n`);
let trustedPublicKey;
try {
  trustedPublicKey = loadPublicKey(keyPath);
} catch (err) {
  stop(`cannot use that public key: ${err.message}\n`);
}

const { records, orphans, others, error: unlisted } = collectRecords(args);
if (unlisted !== null) stop(`${unlisted}\n`);
const inputs = [...records, ...orphans];

const sigArg = args.get('sig');
if (args.has('sig') && (typeof sigArg !== 'string' || inputs.length !== 1)) {
  stop('--sig names one signature, so it needs a value and exactly one --record.\n');
}

/** One file as JSON, or the sentence that says why not. */
function read(path, what) {
  try {
    const [link] = findSymlinks(path, { boundary: args.get('link-boundary') });
    if (link !== undefined) return { error: `${what} ${basename(path)} was not read: ${basename(link)}, on the path to it, is a symbolic link` };
    const text = decodeUtf8(readFileSync(path));
    return { text, value: JSON.parse(text) };
  } catch (err) {
    return { error: `${what} ${basename(path)} is not readable as JSON: ${err.message}` };
  }
}

const skippedNames = [];
const results = inputs.map((path) => {
  const record = orphans.includes(path) ? { error: ORPHANED_SIGNATURE } : read(path, 'the record');
  const envelope = record.error === undefined
    ? read(sigArg ?? signaturePath(path), 'the detached signature')
    : {};
  const error = record.error ?? envelope.error;
  if (error !== undefined) {
    skippedNames.push(basename(path));
    return {
      label: basename(path), kind: null, checks: [{ detail: error, name: 'files-readable', state: 'NOT_OBSERVED' }], findings: [], exitCode: 3,
    };
  }
  const label = basename(path);
  const r = verifySigned({ record: record.value, text: record.text, envelope: envelope.value, envelopeText: envelope.text, file: label, trustedPublicKey, label });
  const exitCode = exitCodeFor({ ...r, strict: args.has('strict') });
  return { label, kind: r.kind, checks: r.checks, findings: r.findings, exitCode };
});

const notCovered = results.flatMap((r) => r.checks
  .filter((c) => c.state === 'NOT_OBSERVED')
  .map((c) => ({ record: r.label, check: c.name, why: c.detail })));

if (asJson) {
  process.stdout.write(`${JSON.stringify({ notCovered, results }, null, 2)}\n`);
} else {
  for (const r of results) {
    process.stdout.write(`${r.label}\n`);
    for (const c of r.checks) process.stdout.write(`  ${c.state.padEnd(15)} ${c.name} - ${c.detail}\n`);
    for (const f of r.findings) process.stdout.write(`  ${f.id} ${f.severity}: ${f.title}\n      ${f.detail.split('\n').join('\n      ')}\n`);
  }
}

if (others.length > 0) say(`not read, in the same directory: ${others.join(', ')}\n`);
const byCounts = reportCounts({
  inputs: inputs.length,
  checked: inputs.length - skippedNames.length,
  skipped: skippedNames.length,
  skippedNames,
  allowEmpty: args.has('allow-empty'),
  out: say,
});
if (byCounts === 0) process.exit(0);
if (byCounts !== null) process.exit(3);

if (notCovered.length > 0) say(`not covered or not checked: ${notCovered.length}, listed above as NOT_OBSERVED. --strict makes them exit 3.\n`);
say('A valid signature says who asserted a record. It does not say the record is true, and it does\n'
  + 'not check the files the record names.\n');

if (results.some((r) => r.exitCode === 4)) {
  say('verdict=integrity (4)\n');
  process.exit(4);
}
if (results.some((r) => r.exitCode !== 0)) {
  say('verdict=incomplete (3)\n');
  process.exit(3);
}
say('verdict=ok (0)\n');
process.exit(0);
