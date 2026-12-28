// The command line, held to the options the runner has.
//
// A token nobody reads is a request nobody answered, and the exit code then
// answers a smaller question than the one that was asked. Measured 2026-12-22:
// `--record dir/*.json`, which the shell expands to several names, checked the
// first record and exited 0, and `--declared=plan.json` ran without the
// declaration and exited 0.

/**
 * Why a command line cannot be run as written, or `null` when it can.
 *
 * @param {string[]} argv
 * @param {{values: string[], flags: string[]}} known
 *   `values` are the options followed by a value, `flags` the ones that stand alone.
 * @returns {string|null}
 */
export function argProblem(argv, { values, flags }) {
  const isOption = (token) => values.includes(token) || flags.includes(token);
  const given = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!isOption(token)) return `unexpected argument ${JSON.stringify(token)}; an option takes one value, after a space`;
    if (!values.includes(token)) continue;
    if (given.has(token)) return `${token} is given twice, and only one of them would be used`;
    given.add(token);
    i += 1;
    if (argv[i] === undefined || isOption(argv[i])) return `${token} needs a value`;
  }
  return null;
}
