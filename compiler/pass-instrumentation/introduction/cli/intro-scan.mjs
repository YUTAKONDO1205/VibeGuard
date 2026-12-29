#!/usr/bin/env node
// intro-scan: compile a source file, subtract the toolchain baseline, and
// report what is left.
//
//   node cli/intro-scan.mjs <source>... [options]
//
//   --opt <level>          optimisation level to analyse at (default -O2)
//   --std <std>            language standard passed through
//   --cxx                  compile as C++ (inferred from the extension too)
//   --cflag <flag>         one more compiler flag, e.g. --cflag -fsanitize=address
//                          (repeatable; lib/compile.mjs lists what is accepted)
//   --intro-policy <path>  see lib/policy.mjs for why this is its own file
//   --work <dir>           Linux-side scratch (default $HOME/vg-lab/...)
//   --json <path>          write the full classified element list
//   --allow-empty          an empty input set is the expected result
//   --quiet                only the counting line and the verdict
//
// WHAT IT DOES, IN ORDER. The order is the argument this component makes.
//
//   1. Compile the object the ordinary way, and read it: defined symbols,
//      relocations in executable sections, .init_array slots, executable
//      sections.
//   2. Ask the compiler what it produces from this exact compilation when no
//      assembler text reaches it. lib/compile.mjs does both.
//   3. Subtract the second from the first.
//   4. Report only what is left.
//
// Steps 2 and 3 are most of the work and produce no findings of their own.
// Skipping them is how a detector ends up reporting a hundred and forty-nine
// vtables, thunks and template instantiations on a file that is entirely
// normal, on every build, for ever.
//
// Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).

import { writeFileSync } from 'node:fs';
import { basename, extname } from 'node:path';

import { subtractBaseline, subtractionReport } from '../lib/baseline.mjs';
import { measureCompilation, parseCompilerFlag } from '../lib/compile.mjs';
import { Tally } from '../lib/count.mjs';
import { EXIT_FINDINGS, EXIT_INCOMPLETE, EXIT_INTEGRITY, EXIT_OK, EXIT_TOOL_FAILED } from '../lib/exit.mjs';
import { buildFindings, failing } from '../lib/findings.mjs';
import { dependencyExportMap, loadIntroPolicy, PolicyError } from '../lib/policy.mjs';
import { labDir, requireTool, toLinuxPath } from '../lib/toolchain.mjs';

function parseArgs(argv) {
  const opts = {
    sources: [], opt: '-O2', std: null, cxx: false, cflags: [], introPolicy: null,
    work: null, json: null, allowEmpty: false, quiet: false,
    cc: 'clang-18', cxxBin: 'clang++-18', readelf: 'llvm-readelf-18',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    // An unset shell variable leaves "", or nothing. With --intro-policy the built-in one would run.
    if (['--opt', '--std', '--intro-policy', '--work', '--json', '--cc', '--cxx-bin', '--readelf'].includes(a) && !argv[i + 1]) {
      throw new Error(`${a} needs a value`);
    }
    if (a === '--allow-empty') opts.allowEmpty = true;
    else if (a === '--quiet') opts.quiet = true;
    else if (a === '--cxx') opts.cxx = true;
    else if (a === '--opt') opts.opt = argv[++i];
    else if (a === '--std') opts.std = argv[++i];
    else if (a === '--cflag') opts.cflags.push(argv[++i] ?? '');
    else if (a === '--intro-policy') opts.introPolicy = argv[++i];
    else if (a === '--work') opts.work = argv[++i];
    else if (a === '--json') opts.json = argv[++i];
    else if (a === '--cc') opts.cc = argv[++i];
    else if (a === '--cxx-bin') opts.cxxBin = argv[++i];
    else if (a === '--readelf') opts.readelf = argv[++i];
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else opts.sources.push(a);
  }
  opts.flags = [opts.opt, ...(opts.std ? [`-std=${opts.std}`] : []), ...opts.cflags]
    .map(parseCompilerFlag);
  return opts;
}

const CXX_EXT = new Set(['.cpp', '.cc', '.cxx', '.C', '.c++']);

/** Analyse one translation unit. */
function analyseOne(source, opts, policy) {
  const isCxx = opts.cxx || CXX_EXT.has(extname(source));
  const compiler = isCxx ? opts.cxxBin : opts.cc;
  const m = measureCompilation({
    compiler,
    flags: opts.flags,
    src: toLinuxPath(source),
    stem: basename(source).replace(/[^A-Za-z0-9_.-]/g, '_'),
    work: opts.work ?? labDir(),
    readelf: opts.readelf,
    objectName: basename(source),
  });
  if (m.toolFailed) return m;

  const result = subtractBaseline(m.elements, {
    ...m.context,
    dependencyExports: dependencyExportMap(policy),
    haveDependencyExports: (policy.dependencies ?? []).length > 0,
    generatedSourceGlobs: policy.generatedSources ?? [],
    haveSourceAttribution: false,
  });
  const { findings, incomplete } = buildFindings(result.classified, {
    policy, path: basename(source),
  });
  return { result, findings, incomplete, baselineNote: m.baselineNote, compiler };
}

export function main(argv, out = console) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    out.error(`intro-scan: ${e.message}`);
    return EXIT_INTEGRITY;
  }

  let policy;
  try {
    policy = loadIntroPolicy(opts.introPolicy);
  } catch (e) {
    if (e instanceof PolicyError) {
      out.error(`intro-scan: ${e.message}`);
      return EXIT_INTEGRITY;
    }
    throw e;
  }

  const tally = new Tally('intro-scan', { allowEmpty: opts.allowEmpty });
  tally.input(opts.sources.length);

  // The empty case is decided before any tool is touched, so that an empty run
  // cannot be turned green by a later step reporting nothing wrong.
  if (tally.emptyAndUnauthorised) {
    out.log(tally.render());
    out.error(tally.emptyReason());
    return EXIT_INCOMPLETE;
  }

  // Only when there is something to read. A missing tool is a failure and never
  // a skip -- but with zero inputs and `--allow-empty` there is nothing the tool
  // would have been used for, and reporting a tool failure there would say the
  // run went wrong when the caller asked for exactly this. The distinction is
  // narrow and worth being exact about: `--allow-empty` authorises an empty
  // input set, it does not authorise skipping a check that had an input.
  if (opts.sources.length > 0) {
    try {
      requireTool(opts.readelf);
    } catch (e) {
      out.log(tally.render());
      out.error(`intro-scan: ${e.message}`);
      return EXIT_TOOL_FAILED;
    }
  }

  const allFindings = [];
  const allIncomplete = [];
  let toolFailed = false;

  for (const source of opts.sources) {
    let r;
    try {
      r = analyseOne(source, opts, policy);
    } catch (e) {
      out.error(`intro-scan: ${source}: ${e.message}`);
      toolFailed = true;
      continue;
    }
    if (r.toolFailed) {
      out.error(r.stderr);
      toolFailed = true;
      continue;
    }
    tally.counted();
    if (!opts.quiet) {
      out.log(`\n--- ${basename(source)} (${r.compiler} ${opts.opt}) ---`);
      out.log(subtractionReport(r.result));
    }
    if (r.baselineNote) {
      out.error(`intro-scan: ${basename(source)}: ${r.baselineNote}; with nothing to `
        + 'compare the object with, every element is Unresolved');
    }
    for (const f of r.findings) allFindings.push({ ...f, source: basename(source) });
    for (const i of r.incomplete) allIncomplete.push({ ...i, source: basename(source) });
    if (opts.json) {
      // Written on the caller's side of the mount on purpose: this is a report,
      // not a measurement intermediate.
      writeFileSync(opts.json, `${JSON.stringify(r.result.classified, null, 2)}\n`, 'utf8');
    }
  }

  out.log('');
  out.log(tally.render());

  for (const f of allFindings) {
    out.log(`${f.id} [${f.severity}] ${f.source}: ${f.detail}`);
  }
  for (const i of allIncomplete) {
    out.log(`INCOMPLETE ${i.source}: ${i.element} -- ${i.reason}`);
  }
  out.log(`findings=${allFindings.length} incomplete=${allIncomplete.length}`);

  if (toolFailed) return EXIT_TOOL_FAILED;
  const failed = failing(allFindings, policy);
  if (failed.length > 0) return tally.exitFor(EXIT_FINDINGS);
  if (allIncomplete.length > 0) return tally.exitFor(EXIT_INCOMPLETE);
  return tally.exitFor(EXIT_OK);
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('intro-scan.mjs')) {
  process.exit(main(process.argv.slice(2)));
}
