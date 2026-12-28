#!/usr/bin/env node
// Every copy of a shared contract in this repository must say the same thing:
// the digest vectors, and the ledger, driver record and bundle vectors.
//
//   node bin/check-contract-copies.mjs [--root <dir>] [--allow-empty] [--json]
//
// Exit 0 when, for EVERY contract, two or more copies were found and all of them
// agree; 2 when the copies of one disagree; 3 when fewer than two of one were
// found (nothing was compared), a copy could not be read, or git could not be
// asked.

import {
  CONTRACT_BASENAMES,
  COPY_FLOOR,
  ContractScanError,
  compareContractCopies,
} from '../src/contract-copies.mjs';
import { EXIT, emptyScanVerdict, reportCounts } from '../src/counting.mjs';

function main(argv) {
  const write = (s) => process.stdout.write(s);
  const err = (s) => process.stderr.write(s);
  const flag = (n) => argv.includes(n);
  const val = (n, d = null) => {
    const i = argv.indexOf(n);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d;
  };

  if (flag('--help') || flag('-h')) {
    write('usage: node bin/check-contract-copies.mjs [--root <dir>] [--allow-empty] [--json]\n');
    return EXIT.OK;
  }

  const codes = CONTRACT_BASENAMES.map((basename) => compareOne(basename, { write, err, flag, val }));
  // A disagreement outranks a comparison that did not happen, and both outrank
  // agreement: one contract that agrees says nothing about the other.
  for (const code of [EXIT.TOOL_FAILED, EXIT.FINDINGS, EXIT.INCOMPLETE]) if (codes.includes(code)) return code;
  return EXIT.OK;
}

/** Compare the copies of one contract and say what was compared. */
function compareOne(basename, { write, err, flag, val }) {
  write(`contract: ${basename}\n`);
  let result;
  try {
    result = compareContractCopies({ repoRoot: val('--root') ?? undefined, basename });
  } catch (e) {
    reportCounts(write, { inputs: 0, checked: 0, skipped: 0 });
    err(`${e.message}\n`);
    return e instanceof ContractScanError ? EXIT.INCOMPLETE : EXIT.TOOL_FAILED;
  }

  reportCounts(write, result);

  const empty = emptyScanVerdict({
    inputs: result.inputs,
    allowEmpty: flag('--allow-empty'),
    subject: `copies of ${basename}`,
    write: err,
  });
  if (empty !== null) return empty;

  if (flag('--json')) {
    write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    for (const group of result.groups) {
      write(`${group.fingerprint}\n`);
      for (const p of group.paths) write(`  ${p}\n`);
    }
  }

  if (result.belowFloor) {
    err(
      `only ${result.checked} copy/copies of the contract were compared, below the floor of ` +
        `${COPY_FLOOR}. "All copies agree" is trivially true of one copy and of none, so this is ` +
        'reported as an incomplete run rather than as agreement.\n',
    );
    return EXIT.INCOMPLETE;
  }
  if (!result.agree) {
    err(
      `${result.groups.length} different versions of ${basename} are in this repository. Every ` +
        'reader calibrated against one of them is calibrated against a different oracle, and their ' +
        'answers will disagree on the day it matters. Reconcile them, and raise the pinned ' +
        'fingerprint in every package that carries one, in the same commit.\n',
    );
    return EXIT.FINDINGS;
  }

  if (result.skipped > 0) {
    err(`${result.skipped} copy/copies of ${basename} could not be read, so the rest agreeing says nothing about them.\n`);
    return EXIT.INCOMPLETE;
  }

  write(`all ${result.checked} copies agree on ${result.groups[0].fingerprint}\n`);
  return EXIT.OK;
}

process.exit(main(process.argv.slice(2)));
