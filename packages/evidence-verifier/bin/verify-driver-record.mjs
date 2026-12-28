#!/usr/bin/env node
// Verify the records a compiler driver wrote beside a build.
//
//   node bin/verify-driver-record.mjs --record  <file> --root <dir>
//   node bin/verify-driver-record.mjs --records <dir>  --root <dir>
//
//   --root <dir>      the directory the record's paths are relative to, and the
//                     one no artefact may be outside of. Without it no artefact
//                     is looked at, and the answer is exit 3.
//   --record-root <dir>   when those are two directories, the one the paths are
//                     relative to. A build in `../build` is checked with the
//                     policy's directory here and the parent of both as --root.
//   --fail-on <low|medium|high|critical>   threshold for exit 2 (default low)
//   --allow-empty     a directory with no records is not a failure
//   --json            machine-readable output
//
// Exit 0 clean, 2 findings at or above the threshold, 3 something was not
// checked (no root, an unknown record version, a check the record itself says
// did not finish), 4 the record is not the one that was sealed: its digest or its
// file name disagrees with it, its text gives a name twice in one object, or it
// cannot be canonicalised at all.
//
// A detached signature beside its record is named and not checked: this command
// holds no key. One whose record is not there is exit 3, because what it signed
// is missing from the directory.
//
// The digest vectors are reproduced before any record is read, for the reason
// bin/verify-bundle.mjs gives: a canonicaliser with a bug reports it as somebody
// else's broken record.

import { lstatSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { argProblem } from '../src/args.mjs';
import { calibrate } from '../src/calibrate.mjs';
import { EXIT, emptyScanVerdict, reportCounts } from '../src/counting.mjs';
import { CATALOGUE_NOTE, DRIVER_LIMITS, verifyDriverRecordText } from '../src/driver-record.mjs';
import { isDirectory } from '../src/inside.mjs';
import { listRecordFiles } from '../src/record-files.mjs';
import { SEVERITY_ORDER, VERDICT, worstSeverity } from '../src/verify-bundle.mjs';

const USAGE = [
  'usage: node bin/verify-driver-record.mjs --record <file> --root <dir>',
  '       node bin/verify-driver-record.mjs --records <dir> --root <dir>',
  '',
  "  --root <dir>                          what the record's paths are relative to, and",
  '                                        where every artefact has to be; without it',
  '                                        no artefact is checked (exit 3)',
  '  --record-root <dir>                   what the paths are relative to, when that is',
  '                                        not --root: an output in ../build needs it',
  '  --fail-on <low|medium|high|critical>  threshold for exit 2 (default low)',
  '  --allow-empty                         no records found is not a failure',
  '  --json                                machine-readable output',
  '',
  'exit: 0 clean, 2 findings, 3 could not complete, 4 not the record that was sealed',
].join('\n');

const OPTIONS = {
  values: ['--record', '--records', '--root', '--record-root', '--fail-on'],
  flags: ['--allow-empty', '--json'],
};

const OBSERVATION = {
  NOT_IN_RECORD: 'not in the record',
  DRIVER_READING: "the driver's, above. This verifier did not read the artefact, so a PRESENT there is not its answer",
  NOT_READ: 'in the record, and not read by this verifier',
};

/** Who reads a deferred property, in the record's own words. */
function readersOf({ readBy }) {
  const named = (Array.isArray(readBy) ? readBy : []).map((r) => JSON.stringify([r?.path ?? r?.extractor ?? null, r?.checkpoint ?? null]));
  return named.length > 0 ? named.join(', ') : 'nobody the record names';
}

function main(argv) {
  const write = (s) => process.stdout.write(s);
  const err = (s) => process.stderr.write(s);
  const flag = (n) => argv.includes(n);
  const val = (n, d = null) => {
    const i = argv.indexOf(n);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d;
  };
  const stop = (message) => {
    reportCounts(write, { inputs: 0, checked: 0, skipped: 0 });
    err(`${message}\n`);
    return EXIT.INCOMPLETE;
  };

  if (argv.length === 0 || flag('--help') || flag('-h')) {
    write(`${USAGE}\n`);
    return EXIT.OK;
  }

  const threshold = val('--fail-on', 'low');
  const problem =
    argProblem(argv, OPTIONS) ??
    (flag('--record') && flag('--records') ? '--record and --records are two different scans; give one' : null) ??
    (flag('--record-root') && !flag('--root') ? '--record-root says where paths start; --root has to say where they may end' : null) ??
    (Object.hasOwn(SEVERITY_ORDER, threshold) ? null : `--fail-on is not a severity: ${JSON.stringify(threshold)}`);
  if (problem !== null) return stop(`${problem}. Nothing was checked.`);

  let cal;
  try {
    cal = calibrate();
  } catch (e) {
    return stop(`calibration could not run: ${e.message}`);
  }
  if (cal.failed.length > 0) return stop(`calibration failed on ${cal.failed.length} vector(s); no record was read.`);

  const root = val('--root');
  const recordRoot = val('--record-root');
  for (const name of ['--root', '--record-root']) {
    if (val(name) !== null && !isDirectory(val(name))) return stop(`${name} is not a directory: ${val(name)}`);
  }

  let files;
  let beside = { signatures: [], orphans: [], others: [] };
  const dir = val('--records');
  if (dir !== null) {
    if (!isDirectory(dir)) return stop(`not a directory: ${dir}`);
    beside = listRecordFiles(dir);
    files = beside.records.map((n) => join(dir, n));
  } else if (val('--record') !== null) {
    files = [val('--record')];
  } else {
    return stop('one of --record <file> or --records <dir> is required.');
  }

  const reports = [];
  const skippedNames = beside.orphans.map((n) => `${join(dir, n)}: a signature, and the record it signs is not beside it`);
  for (const file of files) {
    try {
      // The record is named by its content, so a link with the right name and
      // another file behind it is exactly the substitution the name is for.
      if (!lstatSync(file).isFile()) throw new Error('it is not a regular file');
      const report = verifyDriverRecordText(readFileSync(file), { root, recordRoot, fileName: basename(file) });
      reports.push({ file, ...report });
    } catch (e) {
      // Whatever went wrong with this one, the records after it have an answer.
      skippedNames.push(`${file}: ${e.message}`);
    }
  }
  if (beside.signatures.length > 0) write(`signature, not checked here: ${beside.signatures.join(', ')}\n`);
  if (beside.others.length > 0) write(`not a record, not looked at: ${beside.others.join(', ')}\n`);
  const inputs = files.length + beside.orphans.length;
  reportCounts(write, {
    inputs,
    checked: reports.length,
    skipped: skippedNames.length,
    skippedNames,
  });

  const empty = emptyScanVerdict({
    inputs,
    allowEmpty: flag('--allow-empty'),
    subject: 'driver records',
    write: err,
  });
  if (empty !== null) return empty;

  if (flag('--json')) write(`${JSON.stringify(reports, null, 2)}\n`);
  else {
    for (const r of reports) {
      write(
        `${r.verdict === VERDICT.CLEAN ? 'ok  ' : 'FAIL'} ${r.file}  ${r.verdict}  ` +
          `evidenceDigest=${(r.evidenceDigest ?? '-').slice(0, 16)} checked=${r.checked.length} ` +
          `unchecked=${r.unchecked.length}\n`,
      );
      if (r.error) write(`       ${r.error}\n`);
      for (const f of r.findings) write(`       [${f.severity}] ${f.id} ${f.title}\n         ${f.detail}\n`);
      // Nothing below was read out of a record that failed here.
      if (r.unchecked.includes('*')) continue;
      for (const u of r.unchecked) write(`       not checked: ${u}\n`);
      write(`       the record says: exitCode=${r.exitCode} (${r.exitReason})\n`);
      // Quoted, because the words are the record's: a line break in one would
      // otherwise write a line of this report.
      for (const f of r.recordFindings) {
        write(`       the record's own finding: [${JSON.stringify(f.severity)}] ${JSON.stringify(f.id)} ${JSON.stringify(f.title)}\n`);
      }
      if (r.fallback !== null) {
        write(`       the record's fallback check: ${JSON.stringify(r.fallback)}\n`);
      }
      write(`       properties: ${r.propertiesCheck.verdict ?? 'not in the record'}. ${CATALOGUE_NOTE}\n`);
      for (const p of r.propertyObservation?.properties ?? []) {
        const nothing = p.nothingToRead ? ` (${JSON.stringify(p.reason)}). Nothing was there to read, which is not a pass for the property` : '';
        write(`       the driver's reading of ${JSON.stringify(p.id)}: ${JSON.stringify(p.state)}, by ${JSON.stringify(p.reader)}${nothing}\n`);
      }
      for (const d of r.propertyObservation?.deferred ?? []) {
        write(
          `       the driver did not read ${JSON.stringify(d.id)}: it is left to ${readersOf(d)}, because ${JSON.stringify(d.reason)}. ` +
            'This record says nothing about it\n',
        );
      }
      write(`       observation: ${OBSERVATION[r.observation]}\n`);
      if (r.notRead.length > 0) write(`       not read: ${r.notRead.join(', ')}\n`);
    }
    write('\nlimits of this verification:\n');
    for (const limit of DRIVER_LIMITS) write(`  - ${limit}\n`);
  }

  if (reports.some((r) => r.malformed)) return EXIT.INTEGRITY;
  if (worstSeverity(reports.flatMap((r) => r.findings)) >= SEVERITY_ORDER[threshold]) return EXIT.FINDINGS;
  if (skippedNames.length > 0 || reports.some((r) => r.unchecked.length > 0)) return EXIT.INCOMPLETE;
  return EXIT.OK;
}

let code = EXIT.INCOMPLETE;
try {
  code = main(process.argv.slice(2));
} catch (e) {
  // Uncaught it would be exit 1, which is none of the answers above.
  process.stderr.write(`stopped before the end: ${e.message}\n`);
}
process.exit(code);
