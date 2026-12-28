#!/usr/bin/env node
// Verify evidence-carrying artefact bundles.
//
//   node bin/verify-bundle.mjs --bundle  <dir>   one bundle
//   node bin/verify-bundle.mjs --bundles <dir>   every bundle directory under <dir>
//
//   --declared <file>                      hold an evidence-v1 ledger against this
//                                          evidence-declaration-v1 document
//   --fail-on <low|medium|high|critical>   threshold for exit 2 (default low)
//   --allow-empty                          an input with no bundles is not a failure
//   --json                                 machine-readable output
//   --no-calibrate                         skip the vector calibration (see below)
//
// Exit 0 clean, 2 findings at or above the threshold, 3 the run could not be
// completed, 4 a record or manifest that cannot be canonicalised at all, or one of
// them or the declaration whose text gives a name twice in one object.
//
// ── CALIBRATION RUNS FIRST, AND ITS FAILURE IS NOT A VERDICT ────────────────
//
// Before any bundle is read, the re-derivation is checked against the digest
// vectors. An uncalibrated canonicaliser cannot distinguish a bad record from
// its own bug, and it will report the second as the first — with a critical
// severity attached. So a calibration failure exits 3 (could not complete)
// rather than 2 (findings), because there are no findings, only a broken tool.
//
// `--no-calibrate` exists for one purpose: measuring how long verification
// itself takes. It prints a line saying calibration did not run, on every
// invocation, so a log with that line in it cannot be mistaken for a full run.

import { readFileSync } from 'node:fs';

import { argProblem } from '../src/args.mjs';
import { calibrate } from '../src/calibrate.mjs';
import { EXIT, emptyScanVerdict, reportCounts } from '../src/counting.mjs';
import { RepeatedNameError, parseJsonText } from '../src/json-text.mjs';
import { SEVERITY_ORDER, VERDICT, scanForBundles, verifyBundle } from '../src/verify-bundle.mjs';

const OPTIONS = {
  values: ['--bundle', '--bundles', '--declared', '--fail-on'],
  flags: ['--allow-empty', '--json', '--no-calibrate'],
};

function main(argv) {
  const write = (s) => process.stdout.write(s);
  const err = (s) => process.stderr.write(s);
  const flag = (n) => argv.includes(n);
  const val = (n, d = null) => {
    const i = argv.indexOf(n);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d;
  };

  if (argv.length === 0 || flag('--help') || flag('-h')) {
    write(
      [
        'usage: node bin/verify-bundle.mjs --bundle <dir>',
        '       node bin/verify-bundle.mjs --bundles <dir>',
        '',
        '  --declared <file>                     hold an evidence-v1 ledger against this',
        '                                        evidence-declaration-v1 document, which',
        '                                        outranks what the bundle says of itself',
        '  --fail-on <low|medium|high|critical>  threshold for exit 2 (default low)',
        '  --allow-empty                         no bundles found is not a failure',
        '  --json                                machine-readable output',
        '  --no-calibrate                        do not check the vectors first',
        '',
        'exit: 0 clean, 2 findings, 3 could not complete, 4 malformed evidence',
      ].join('\n') + '\n',
    );
    return EXIT.OK;
  }

  const asJson = flag('--json');
  const threshold = val('--fail-on', 'low');
  const problem =
    argProblem(argv, OPTIONS) ??
    (flag('--bundle') && flag('--bundles') ? '--bundle and --bundles are two different scans; give one' : null) ??
    (Object.hasOwn(SEVERITY_ORDER, threshold) ? null : `--fail-on is not a severity: ${JSON.stringify(threshold)}`);
  if (problem !== null) {
    reportCounts(write, { inputs: 0, checked: 0, skipped: 0 });
    err(`${problem}. Nothing was checked.\n`);
    return EXIT.INCOMPLETE;
  }
  const failOn = SEVERITY_ORDER[threshold];

  if (flag('--no-calibrate')) {
    write('calibration: NOT RUN (--no-calibrate). This run cannot tell a bad record from a bug\n');
    write('             in its own canonicaliser, so its verdicts are provisional.\n');
  } else {
    let cal;
    try {
      cal = calibrate();
    } catch (e) {
      reportCounts(write, { inputs: 0, checked: 0, skipped: 0 });
      err(`calibration could not run: ${e.message}\n`);
      return EXIT.INCOMPLETE;
    }
    if (cal.failed.length > 0) {
      reportCounts(write, { inputs: 0, checked: 0, skipped: 0 });
      err(`calibration failed on ${cal.failed.length} vector(s); no bundle was read.\n`);
      for (const f of cal.failed) err(`  FAIL ${f.name}: ${f.reason}\n`);
      return EXIT.INCOMPLETE;
    }
    write(`calibration: ${cal.passed}/${cal.inputs} vectors reproduced\n`);
  }

  const root = val('--bundle') ?? val('--bundles');
  if (root === null) {
    reportCounts(write, { inputs: 0, checked: 0, skipped: 0 });
    err('one of --bundle <dir> or --bundles <dir> is required.\n');
    return EXIT.INCOMPLETE;
  }
  const { bundles: dirs, others } = flag('--bundle') ? { bundles: [root], others: [] } : scanForBundles(root);
  if (others.length > 0) write(`not a bundle, not looked at: ${others.join(', ')}\n`);

  // A declaration that was asked for and could not be read is not "no
  // declaration": falling back to the bundle's own would answer a weaker
  // question than the one on the command line.
  let declared;
  if (flag('--declared')) {
    try {
      declared = parseJsonText(readFileSync(val('--declared')));
    } catch (e) {
      reportCounts(write, { inputs: dirs.length, checked: 0, skipped: dirs.length, skippedNames: dirs });
      err(`the declaration named by --declared could not be read: ${e.message}\n`);
      return e instanceof RepeatedNameError ? EXIT.INTEGRITY : EXIT.INCOMPLETE;
    }
  }

  const reports = [];
  const skippedNames = [];
  for (const dir of dirs) {
    try {
      reports.push(verifyBundle(dir, { declared }));
    } catch (e) {
      // Whatever went wrong with this one, the bundles after it have an answer.
      skippedNames.push(`${dir}: ${e.message}`);
    }
  }
  const counts = {
    inputs: dirs.length,
    checked: reports.length,
    skipped: skippedNames.length,
    skippedNames,
  };
  reportCounts(write, counts);

  const empty = emptyScanVerdict({
    inputs: dirs.length,
    allowEmpty: flag('--allow-empty'),
    subject: 'bundles',
    write: err,
  });
  if (empty !== null) return empty;

  if (asJson) {
    write(`${JSON.stringify(reports, null, 2)}\n`);
  } else {
    for (const r of reports) {
      const mark = r.verdict === VERDICT.CLEAN ? 'ok  ' : 'FAIL';
      write(
        `${mark} ${r.dir}  ${r.verdict}  evidenceDigest=${(r.evidenceDigest ?? '-').slice(0, 16)} ` +
          `checked=${r.checked.length} unchecked=${r.unchecked.length}\n`,
      );
      for (const f of r.findings) {
        write(`       [${f.severity}] ${f.id} ${f.title}\n         ${f.detail}\n`);
      }
      if (r.error) write(`       ${r.error}\n`);
      if (r.ledger) {
        const cells = r.ledger.rows.map(
          (w) =>
            `${w.checkpoint} present=${w.present} absent=${w.absent} unobserved=${w.unobserved} ` +
            `unresolved=${w.unresolved} of ${w.declared}`,
        );
        write(
          r.ledger.why === null
            ? `       ledger: against the ${r.ledger.source} declaration; ${cells.join('; ')}\n`
            : `       ledger: NOT CHECKED, ${r.ledger.why}\n`,
        );
      }
      if (r.unchecked.length > 0) write(`       unchecked: ${r.unchecked.join(', ')}\n`);
    }
    write('\nlimits of this verification:\n');
    for (const limit of reports[0]?.limits ?? []) write(`  - ${limit}\n`);
  }

  let worst = -1;
  let incomplete = skippedNames.length;
  let malformed = 0;
  for (const r of reports) {
    if (r.malformed) malformed += 1;
    // Asked of the list and not only of the verdict: a finding below --fail-on
    // outranks "not checked" in the verdict, and must not turn it into exit 0.
    else if (r.unchecked.length > 0) incomplete += 1;
    for (const f of r.findings) worst = Math.max(worst, SEVERITY_ORDER[f.severity] ?? 0);
  }

  if (malformed > 0) return EXIT.INTEGRITY;
  if (worst >= failOn) return EXIT.FINDINGS;
  if (incomplete > 0) return EXIT.INCOMPLETE;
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
