// Where a measuring harness writes when it is not told.
//
// Four harnesses -- comparison/run-comparison.mjs,
// negative-controls/run-negative-controls.mjs, second-vendor/run-controls.mjs
// and second-vendor/run-crosscheck.mjs -- carried defaults spelled as the
// literal string '$LAB/...'. Nothing ever expanded it. Run without the flag,
// a harness made a directory named `$LAB` under whatever directory it was
// started in: inside the checkout when started from the repository root, the
// one place a measurement may not write. The two that only read (crosscheck's
// --prior and --mine) failed later with a "not found" that named the literal
// string and looked like a missing measurement rather than a missing argument.
//
// The prefix is now read from the LAB environment variable. With neither the
// flag nor LAB the harness refuses before it writes or reads anything, with
// exit 4: an argument it cannot act on (interfaces.md §7, row 4).

/**
 * The lab path for `rel`, or a thrown Error carrying `exitCode: 4` when LAB is
 * not set. `flag` names the command-line option that would have supplied the
 * path, so the refusal says what to pass.
 */
export function labPath(rel, { flag, env = process.env } = {}) {
  const lab = typeof env.LAB === 'string' ? env.LAB.trim() : '';
  if (!lab) {
    const err = new Error(
      `--${flag} was not given and LAB is not set; refusing to make up a path `
      + '(the old default created a directory literally named "$LAB")',
    );
    err.exitCode = 4;
    throw err;
  }
  return `${lab.replace(/\/+$/, '')}/${rel}`;
}
