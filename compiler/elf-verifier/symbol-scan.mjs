#!/usr/bin/env node
// symbol-scan — the command line of elf.symbol-table (./lib/symbols.mjs).
//
//   node symbol-scan.mjs --artifact <file.o | image> --question defined \
//        --forbid vg_debug_shell --expect vg_control_endpoint [--exported-only]
//
//   node symbol-scan.mjs --artifact <file.o | image> --question referenced \
//        --forbid system --expect getenv
//   node symbol-scan.mjs --artifact file.o --question referenced \
//        --forbid system --within vg_subject --expect vg_control_caller::system
//
// `defined`: a FUNCTION of that name (or a clone of it) is defined here.
// `referenced`: the file asks for an external symbol of that name -- an
// undefined symbol and its relocations in an object, an import in .dynsym in a
// linked image. Function scoping (`--within`, `fn::symbol`) is object-only.
//
// AT LEAST ONE CONTROL IS REQUIRED, and a stripped file is BROKEN for the
// `defined` question unless `--exported-only` narrows it to what .dynsym holds.
//
// Exit codes (interfaces.md section 7, via ../driver/lib/exit.mjs):
//   0 CLEAN    controls found, nothing forbidden
//   2 HITS     a forbidden name is defined / referenced
//   3 BROKEN | NOT_OBSERVED | the file is not ELF64 LSB
//   4 the invocation is malformed, or --checkpoint disagrees with the file

import { writeFileSync } from 'node:fs';

import { readElf } from './lib/elf.mjs';
import { scanDefinedSymbols, scanSymbolReferences, SYMBOL_VERDICT } from './lib/symbols.mjs';
import { EXIT_OK, EXIT_FINDINGS, EXIT_INCOMPLETE, EXIT_INTEGRITY } from '../driver/lib/exit.mjs';

const USAGE = `usage: node symbol-scan.mjs --artifact <path> --question defined|referenced --forbid <name> --expect <name> [options]

  --artifact <path>     a relocatable object or a linked image, ELF64 LSB
  --question <q>        defined | referenced
  --forbid <name>       repeatable
  --expect <name>       a control, repeatable. For referenced at object it may be
                        scoped to a function as <function>::<symbol>
  --within <function>   referenced at object only: count forbidden references
                        inside this function only
  --exported-only       defined only: ask only about exported names (.dynsym in a
                        linked image; GLOBAL/WEAK non-hidden in an object)
  --checkpoint <cp>     object | linked: refuse (exit 4) if the file is not that
  --json <path>         write the full record here
`;

function main(argv) {
  let artifact = null;
  let question = null;
  let within = null;
  let exportedOnly = false;
  let checkpoint = null;
  let jsonOut = null;
  const forbid = [];
  const expect = [];
  try {
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      const next = () => {
        const v = argv[++i];
        if (v === undefined) throw new TypeError(`${a} needs a value`);
        return v;
      };
      if (a === '--artifact') artifact = next();
      else if (a === '--question') question = next();
      else if (a === '--forbid') forbid.push(next());
      else if (a === '--expect') expect.push(next());
      else if (a === '--within') within = next();
      else if (a === '--exported-only') exportedOnly = true;
      else if (a === '--checkpoint') checkpoint = next();
      else if (a === '--json') jsonOut = next();
      else if (a === '-h' || a === '--help') {
        process.stdout.write(USAGE);
        return EXIT_OK;
      } else throw new TypeError(`unknown option ${a}`);
    }
    if (!artifact) throw new TypeError('--artifact is required');
    if (question !== 'defined' && question !== 'referenced') throw new TypeError('--question must be defined or referenced');
    if (forbid.length === 0) throw new TypeError('nothing to look for: give --forbid');
    if (question === 'defined' && within) throw new TypeError('--within belongs to the referenced question');
    if (question === 'referenced' && exportedOnly) throw new TypeError('--exported-only belongs to the defined question');
    if (checkpoint !== null && checkpoint !== 'object' && checkpoint !== 'linked') throw new TypeError('--checkpoint must be object or linked');
  } catch (e) {
    process.stderr.write(`symbol-scan: ${e.message}\n${USAGE}`);
    return EXIT_INTEGRITY;
  }

  let elf;
  try {
    elf = readElf(artifact);
  } catch (e) {
    process.stdout.write(`artifact=${artifact}\nunreadable: ${e.message}\n`);
    return EXIT_INCOMPLETE;
  }
  if (!elf.supported) {
    process.stdout.write(`artifact=${artifact}\nunreadable: ${elf.reason}\n`);
    return EXIT_INCOMPLETE;
  }

  let result;
  try {
    result = question === 'defined'
      ? scanDefinedSymbols(elf, { forbid, expect, exportedOnly })
      : scanSymbolReferences(elf, { forbid, expect, within });
  } catch (e) {
    process.stderr.write(`symbol-scan: ${e.message}\n`);
    return EXIT_INTEGRITY;
  }
  if (checkpoint !== null && checkpoint !== result.checkpoint) {
    process.stderr.write(`symbol-scan: --checkpoint ${checkpoint} was asked for and ${artifact} reads as ${result.checkpoint}.\n`);
    return EXIT_INTEGRITY;
  }

  const found = result.controls.filter((c) => c.found).length;
  process.stdout.write(`artifact=${artifact}\n`);
  process.stdout.write(`question=${result.question} checkpoint=${result.checkpoint} verdict=${result.verdict} ` +
    `controls=${found}/${result.controls.length} hits=${result.hits.length} notObserved=${result.notObserved.length} ` +
    `unverified=${result.unverifiedHits}` + (result.granularity ? ` granularity=${result.granularity.replace(/ /g, ':')}` : '') + '\n');
  for (const h of result.hits) {
    if (result.question === 'defined') {
      process.stdout.write(`  DEFINED    ${h.name}: ${h.symbol.name} ${h.symbol.bind} ${h.symbol.type} in ${h.symbol.table}\n`);
    } else {
      process.stdout.write(`  REFERENCED ${h.name}: ${h.references.length} reference(s)` +
        (h.references[0]?.function ? ` in ${[...new Set(h.references.map((r) => r.function))].join(', ')}` : '') +
        (h.undefinedWithoutRelocation ? ' (undefined symbol, no relocation)' : '') + '\n');
    }
  }
  for (const n of result.notObserved) process.stdout.write(`  NOT_OBSERVED ${n.name ?? '(file)'}: ${n.why}\n`);
  for (const r of result.brokenReasons) process.stdout.write(`  BROKEN     ${r}\n`);

  if (jsonOut) writeFileSync(jsonOut, `${JSON.stringify(result, null, 2)}\n`);

  if (result.verdict === SYMBOL_VERDICT.HITS) return EXIT_FINDINGS;
  if (result.verdict === SYMBOL_VERDICT.CLEAN) return EXIT_OK;
  return EXIT_INCOMPLETE;
}

process.exitCode = main(process.argv.slice(2));
