#!/usr/bin/env node
// Is the wipe of one function in the machine code this command line produces?
//
//   node observe-wipe.mjs --compiler <clang> --source <file> --function <name>
//                         [--expect-control <name>] -- <compiler flags>
//
// The reader is lib/wipe-observation.mjs, the one the driver uses. This is for a
// caller that has a source and flags but no policy: a script, a hook, a person.
// One JSON object is printed, for the named function only: its own code, that of
// the functions it was inlined into, that of what is written inside it, such as a
// lambda, and the clears that are gone in what it calls. The other functions of the
// file are read too and left out.
//
// `--expect-control` names a second function of the same file whose wipe is known
// to survive. When it does not read PRESENT the answer is NOT_OBSERVED: a reader
// that cannot see that one has nothing to say about the other.
//
// Exit codes are those of compiler/schema/interfaces.md section 7:
//   0  PRESENT
//   2  LOST
//   3  no answer: NOT_OBSERVED, or NOT_APPLICABLE for a function that was asked about
//   4  the arguments cannot be used

import { writeSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';

import { relativiseToken } from '../lib/paths.mjs';
import { observeWipes } from '../lib/wipe-observation.mjs';

function parseArgs(argv) {
  const out = { compiler: null, source: null, function: null, expectControl: null, flags: [] };
  const names = { '--compiler': 'compiler', '--source': 'source', '--function': 'function', '--expect-control': 'expectControl' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--') { out.flags = argv.slice(i + 1); break; }
    const key = Object.hasOwn(names, argv[i]) ? names[argv[i]] : null;
    if (key === null) return { error: `unknown argument ${argv[i]}; compiler flags go after --` };
    if (i + 1 >= argv.length || argv[i + 1] === '--') return { error: `${argv[i]} needs a value` };
    i += 1;
    out[key] = argv[i];
  }
  for (const [flag, key] of Object.entries(names)) {
    if (key !== 'expectControl' && out[key] === null) return { error: `${flag} is required` };
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.error) {
  writeSync(2, `observe-wipe: ${args.error}\n`);
  process.exit(4);
}

const read = observeWipes({
  compiler: args.compiler,
  compilerArgv: args.flags.includes(args.source) ? args.flags : [...args.flags, args.source],
  source: args.source,
  functions: [args.function, args.expectControl].filter((n) => n !== null),
});

// Without an answer of its own the function has that of the whole reading: nothing
// was compiled, or it could not be read.
const asked = read.byName?.[args.function];
let { state, reason } = asked ?? read;
if (!asked && read.units.length > 0) {
  state = 'NOT_OBSERVED';
  reason = `${args.function} is not defined in this file${read.controlHeld ? '' : `, or could not be read: ${read.reason}`}`;
}
let { controlHeld } = read;
if (args.expectControl !== null) {
  if (read.byName?.[args.expectControl]?.state !== 'PRESENT') {
    controlHeld = false;
    state = 'NOT_OBSERVED';
    reason = `the expected control ${args.expectControl} does not read PRESENT, so nothing read here counts`;
  }
}

writeSync(1, `${JSON.stringify({
  controlHeld,
  flags: args.flags.map((f) => relativiseToken(f, process.cwd())),
  function: args.function,
  observationBuilds: read.observationBuilds,
  reason,
  source: isAbsolute(args.source) ? basename(args.source) : args.source,
  spans: asked?.spans ?? [],
  state,
}, null, 2)}\n`);

if (state === 'PRESENT') process.exit(0);
if (state === 'LOST') process.exit(2);
process.exit(3);
