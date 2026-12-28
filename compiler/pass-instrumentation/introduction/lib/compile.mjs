// One measurement: a source file compiled, and the compiler's own account of it.
//
// Four compilations, all with the same compiler and the same flags:
//
//   1. the front end alone, as IR      -> which names the source gave rise to
//   2. the whole pipeline, as IR       -> which names the optimiser added
//   3. the object, the ordinary way    -> what is being judged
//   4. (2) with the assembler text removed, through the code generator
//                                      -> the twin (3) is compared with
//
// Every argv is built here and nothing is passed through unread. A flag that
// loads code into the compiler (`-fpass-plugin`, `-fplugin`, `-Xclang -load`) would
// put its work into (2) and (4) as well as (3), and an introduction would then be
// its own explanation; `parseCompilerFlag` therefore accepts what it knows and
// refuses the rest, instead of refusing what it knows.
//
// Every intermediate is written on the Linux side and read back over the pipe,
// so nothing lands under compiler/ and no absolute path from this machine ends
// up in a record.
//
// Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).

import { normaliseElf, objectElements } from './elf.mjs';
import { irSymbolSets, withoutAssembly, withoutUseLists } from './irsyms.mjs';
import { emptyContext } from './origins.mjs';
import { runTool } from './toolchain.mjs';
import { twinIndex } from './twin.mjs';

const FLAG_GRAMMAR = [
  /^-O(?:[0-3]|s|z|g)$/,
  /^-std=[a-z0-9+:]+$/,
  /^-f(?:no-)?sanitize=[a-z0-9,-]+$/,
  /^-f(?:no-)?(?:omit-frame-pointer|function-sections|data-sections|exceptions|rtti|plt|math-errno|jump-tables|stack-protector(?:-strong|-all)?)$/,
  /^-f(?:no-)?(?:pic|PIC|pie|PIE)$/,
  // Not `-mllvm`, which hands its argument to LLVM's own option parser.
  /^-m(?!llvm)[a-z0-9][a-z0-9.=+_-]*$/,
  /^-[DU][A-Za-z_][A-Za-z0-9_]*(?:=.*)?$/s,
  /^-I.+$/s,
];

/** The flag itself, or an error when it is not one this tool forwards. */
export function parseCompilerFlag(flag) {
  if (FLAG_GRAMMAR.some((re) => re.test(flag))) return flag;
  throw new Error(`compiler flag ${JSON.stringify(flag)} is not one this tool passes on. `
    + 'Every compilation here is part of the measurement, and a flag that loads code into '
    + 'the compiler or redirects its output would make the baseline agree with whatever it '
    + 'is supposed to be compared with');
}

/**
 * @param {{compiler: string, flags: string[], src: string, stem: string,
 *          work: string, readelf: string, objectName: string}} job
 *   `src` and `work` are paths on the Linux side.
 * @returns {{toolFailed: true, stderr: string} | {objPath: string, elements: object[],
 *   context: object, baselineNote: string}}
 *   `context` is what `subtractBaseline` wants, less the policy. When a baseline
 *   compilation failed, `baselineNote` says which, and `context.haveBaseline` is
 *   false.
 */
export function measureCompilation({ compiler, flags, src, stem, work, readelf, objectName }) {
  const at = (suffix) => `${work}/${stem}${suffix}`;
  const compile = (args) => runTool(compiler, [...flags, ...args], { allowFail: true });
  const elementsOf = (path) => objectElements(normaliseElf(JSON.parse(runTool(readelf, [
    '--sections', '--symbols', '--relocations', '--elf-output-style=JSON', path,
  ]).stdout)), { objectName });

  runTool('mkdir', ['-p', work]);

  const objPath = at('.o');
  // An earlier run's files must not stand in for one that is not written this time.
  runTool('rm', ['-f', ...['.o', '.entry.ll', '.pipeline.ll', '.twin.ll', '.twin.o'].map(at)]);
  const obj = compile(['-c', src, '-o', objPath]);
  if (obj.status !== 0) return { toolFailed: true, stderr: obj.stderr };
  // rc=0 is not evidence that an object exists. Ask for it.
  if (runTool('test', ['-s', objPath], { allowFail: true }).status !== 0) {
    return { toolFailed: true, stderr: `${compiler} exited 0 but left no non-empty object` };
  }
  const elements = elementsOf(objPath);

  const failed = (what, r) => ({
    objPath,
    elements,
    context: emptyContext(),
    baselineNote: `${what} failed (${(r.stderr || '').split('\n')[0]})`,
  });

  const entry = compile(['-Xclang', '-disable-llvm-passes', '-emit-llvm', '-S', src, '-o', at('.entry.ll')]);
  if (entry.status !== 0) return failed('the front-end dump', entry);
  const pipeline = compile(['-emit-llvm', '-Xclang', '-emit-llvm-uselists', '-S', src, '-o', at('.pipeline.ll')]);
  if (pipeline.status !== 0) return failed('the pipeline dump', pipeline);

  const pipelineIr = runTool('cat', [at('.pipeline.ll')]).stdout;
  const generate = (ir) => {
    runTool('tee', [at('.twin.ll')], { input: ir });
    // `-disable-llvm-passes` because the pipeline has run already. It does not
    // reach the code generator, which is the part being asked.
    return compile(['-Xclang', '-disable-llvm-passes', '-x', 'ir', '-c', at('.twin.ll'), '-o', at('.twin.o')]);
  };
  const twinIr = withoutAssembly(pipelineIr);
  let twin = generate(twinIr);
  if (twin.status !== 0) twin = generate(withoutUseLists(twinIr));
  if (twin.status !== 0) return failed('the compilation without assembler text', twin);

  return {
    objPath,
    elements,
    context: emptyContext({
      haveBaseline: true,
      twin: twinIndex(elementsOf(at('.twin.o'))),
      frontEnd: irSymbolSets(runTool('cat', [at('.entry.ll')]).stdout),
      pipeline: irSymbolSets(pipelineIr),
    }),
    baselineNote: '',
  };
}
