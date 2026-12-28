#!/usr/bin/env node
// the design plan section 24 — the A–I ablation, run rather than estimated.
//
//   node compiler/eval/ablation/run-ablation.mjs --lab <dir> --out <dir> \
//        --observer <libPropertyObserver.so> --ast-plugin <libIntentGate.so>
//
// `compiler/eval/repro/run-repro.mjs --only ablation` lays the lab directory
// out from tracked files, builds both plugins and runs this.
//
// Options
//   --lab <dir>        fixtures/ and scripts/lib/; the cells are built in its _work/
//   --out <dir>        where the result JSON goes. Created; never an existing
//                      results directory of another run
//   --observer <so>    compiler/pass-instrumentation/observer. Required
//   --ast-plugin <so>  compiler/clang-plugin. Required
//   --cli <path>       the analyser; default apps/cli/dist/index.js under --repo
//   --fixtures a,b     restrict to these fixture ids
//   --opts -O0,-O2     restrict to these optimisation levels
//   --compilers c,d    restrict to these compilers
//   --skip-tamper      do not run the component-F matrix
//   --verifier <path>, --pubkey <path>, --bundles <dir>
//                      run the first component-F matrix, over signed bundles
//                      and a verifier that are not in this repository. All
//                      three or none; with none, component F is measured on
//                      compiler/evidence/verify.mjs (lib/tamper-tracked.mjs)
//
// A required path that is missing, or names nothing, is exit 4. So is a plugin
// that gives no answer on a small file whose answer is known: a component that
// is not there, or is another component, answers "could not be decided" in every
// cell, which reads like a result. Both are refused before the first cell.
//
// Exit: 0 measured, and every control of the harness held. 3 measured and
// written, but a control did not hold or could not be run (a selection without
// a clang loss has none), or component F left an alteration undecided; or the
// shared libraries or the compiler are not here. 4 bad arguments.
//
// Nothing here decides what a component is; that is configs.mjs. Nothing here
// decides what a loss is; that is oracle.mjs. This file walks cells, calls
// gates, and writes down what came back — including the words for "could not
// be run" and "does not answer this question", which are not the same word and
// are never merged.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { COMPONENTS, CONFIGURATIONS, combine } from './lib/configs.mjs';
import { GROUND_TRUTH, groundTruth, score, emptyTally, recall, falseAlarmRate } from './lib/oracle.mjs';
import {
  makeSourceGate, makeAstGate, makeIrPrePostGate, makePassTrackingGate,
  makeObjectLinkGate, makeEvidenceGate,
} from './lib/gates.mjs';
import { runTamperMatrix } from './lib/tamper.mjs';
import { runTrackedTamperMatrix } from './lib/tamper-tracked.mjs';
import { runControls } from './lib/controls.mjs';

/* ---------------------------------------------------------------- args -- */

function parseArgs(argv) {
  const o = { fixtures: null, opts: null, compilers: null, skipTamper: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--lab') o.lab = argv[++i];
    else if (a === '--out') o.out = argv[++i];
    else if (a === '--fixtures') o.fixtures = argv[++i].split(',');
    else if (a === '--opts') o.opts = argv[++i].split(',');
    else if (a === '--compilers') o.compilers = argv[++i].split(',');
    else if (a === '--skip-tamper') o.skipTamper = true;
    else if (a === '--repo') o.repo = argv[++i];
    else if (a === '--observer') o.observer = argv[++i];
    else if (a === '--ast-plugin') o.astPlugin = argv[++i];
    else if (a === '--pubkey') o.pubkey = argv[++i];
    else if (a === '--verifier') o.verifier = argv[++i];
    else if (a === '--bundles') o.bundles = argv[++i];
    else if (a === '--cli') o.cli = argv[++i];
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!o.lab) throw new Error('--lab is required: the directory holding fixtures/ and scripts/lib/');
  if (!o.out) throw new Error('--out is required');
  if (!o.observer) throw new Error('--observer is required: libPropertyObserver.so, built from compiler/pass-instrumentation/observer');
  if (!o.astPlugin) throw new Error('--ast-plugin is required: libIntentGate.so, built from compiler/clang-plugin');
  const signed = [o.verifier, o.pubkey, o.bundles].filter(Boolean).length;
  if (signed !== 0 && signed !== 3) throw new Error('--verifier, --pubkey and --bundles are one measurement: give all three or none');
  return o;
}

function refuse(message) {
  console.error(`run-ablation: ${message}`);
  process.exit(4);
}

let args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (e) {
  refuse(e.message);
}
const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const REPO = args.repo || path.resolve(HERE, '..', '..', '..');
const LAB = path.resolve(args.lab);
const OUT = path.resolve(args.out);
const WORK = path.join(OUT, '_work');

const OBSERVER_SO = path.resolve(args.observer);
const AST_PLUGIN_SO = path.resolve(args.astPlugin);
const CLI = path.resolve(args.cli || path.join(REPO, 'apps', 'cli', 'dist', 'index.js'));
const LEXSCAN = path.join(REPO, 'compiler', 'clang-plugin', 'tools', 'lexscan.mjs');
const AST_RULES = path.join(REPO, 'compiler', 'clang-plugin', 'rules', 'default-rules.json');
const EVIDENCE_VERIFY = path.join(REPO, 'compiler', 'evidence', 'verify.mjs');
const SIGNED = args.verifier
  ? { verifier: path.resolve(args.verifier), pubkey: path.resolve(args.pubkey), bundles: path.resolve(args.bundles) }
  : null;
for (const [what, p] of [
  ['the observer plugin', OBSERVER_SO],
  ['the AST gate plugin', AST_PLUGIN_SO],
  ['the analyser (npm run build writes it; --cli names another copy)', CLI],
  ['the evidence verifier', EVIDENCE_VERIFY],
  ...(SIGNED ? [['--verifier', SIGNED.verifier], ['--pubkey', SIGNED.pubkey], ['--bundles', SIGNED.bundles]] : []),
]) {
  if (!existsSync(p)) refuse(`${what} is not at ${p}`);
}

/* ---------------------------------------------------- shared libraries -- */
//
// The compile driver and the property predicate are imported from the lab
// directory rather than reimplemented here. Reimplementing the predicate would
// mean this harness scored gates against a *different* question from the one the
// rest of the experiment asks, and the two sets of numbers could not be put in
// the same paragraph. They are tracked under ../repro/lib/oracle/, and they are
// loaded from --lab because the compile driver writes beside its own location:
// loaded from the checkout it would build every cell inside the checkout.

const libUrl = (f) => pathToFileURL(path.join(LAB, 'scripts', 'lib', f)).href;
let compileLib;
let predicateLib;
let runLib;
try {
  compileLib = await import(libUrl('compile.mjs'));
  predicateLib = await import(libUrl('predicates.mjs'));
  runLib = await import(libUrl('run.mjs'));
} catch (e) {
  console.error(
    `cannot load the shared libraries from ${path.join(LAB, 'scripts', 'lib')}: ${e.message}\n` +
    'compiler/eval/repro/run-repro.mjs lays that directory out from compiler/eval/repro/lib/oracle.',
  );
  process.exit(3);
}
const { buildCell, enumerateCells, referenceCell, ensureWork } = compileLib;
const { evaluate, PREDICATE_VERSION } = predicateLib;
const { run, toolchainProvenance } = runLib;

/* --------------------------------------------------------------- setup -- */

const gates = {
  sourceGate: makeSourceGate({ run, cliPath: CLI }),
  astGate: makeAstGate({ run, lexscanPath: LEXSCAN, rulesPath: AST_RULES, pluginSo: AST_PLUGIN_SO, workRoot: WORK }),
  irPrePost: makeIrPrePostGate(),
  passTracking: makePassTrackingGate({ run, observerSo: OBSERVER_SO, workRoot: WORK }),
  objectLink: makeObjectLinkGate({ run }),
  evidenceVerifier: makeEvidenceGate(),
};

const LAYERS = { preprocess: 'text', ast: 'ast', 'ir-pre': 'ir', 'ir-post': 'ir', asm: 'asm' };

function loadFixtures() {
  const dir = path.join(LAB, 'fixtures');
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const mf = path.join(dir, name, 'manifest.json');
    if (!existsSync(mf)) continue;
    const manifest = JSON.parse(readFileSync(mf, 'utf8'));
    if (args.fixtures && !args.fixtures.includes(manifest.fixtureId)) continue;
    out.push({ dir: path.join(dir, name), manifest });
  }
  return out;
}

function selectedCells(manifest) {
  return enumerateCells(manifest).filter(
    (c) => (!args.opts || args.opts.includes(c.opt)) && (!args.compilers || args.compilers.includes(c.compiler)),
  );
}

// A name that selects nothing used to be dropped beside one that selects.
{
  const manifests = readdirSync(path.join(LAB, 'fixtures')).map((n) => path.join(LAB, 'fixtures', n, 'manifest.json'))
    .filter((f) => existsSync(f)).map((f) => JSON.parse(readFileSync(f, 'utf8')));
  const known = {
    fixtures: manifests.map((m) => m.fixtureId),
    opts: manifests.flatMap((m) => m.axes.opt),
    compilers: manifests.flatMap((m) => m.axes.compiler),
  };
  for (const [flag, values] of Object.entries(known)) {
    const none = (args[flag] ?? []).filter((v) => !values.includes(v));
    if (none.length > 0) refuse(`--${flag}: no fixture has ${none.join(', ')}; there are ${[...new Set(values)].join(', ')}`);
  }
}

/** Why one of the two plugins is not the one it was given as, or null. */
function pluginProblem(compiler) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ablation-probe-'));
  try {
    const wipe = 'memset(b, 0, sizeof b);';
    writeFileSync(path.join(dir, 'probe.c'), ['#include <string.h>', 'void use(char *p);',
      `void subject(void) { char b[32]; use(b); ${wipe} }`, `void control(void) { char b[32]; use(b); ${wipe} use(b); }`, ''].join('\n'));
    const probe = {
      fixtureDir: dir,
      manifest: { fixtureId: 'probe', sources: { target: 'probe.c' } },
      cell: { compiler, cellId: 'probe', flags: ['-O2'] },
      prop: {
        propertyId: 'probe.wipe', family: 'erasure', targetFn: 'subject', oracleControlFn: 'control',
        effectSymbols: ['llvm.memset', 'memset'], sourceAnchor: { file: 'probe.c', line: 3 },
      },
    };
    for (const [flag, so, want, gate] of [
      ['--observer', OBSERVER_SO, 'DETECTED', makePassTrackingGate({ run, observerSo: OBSERVER_SO, workRoot: dir })],
      ['--ast-plugin', AST_PLUGIN_SO, 'NOT_DETECTED', makeAstGate({ run, lexscanPath: LEXSCAN, rulesPath: AST_RULES, pluginSo: AST_PLUGIN_SO, workRoot: dir })],
    ]) {
      const r = gate(probe);
      if (r.result !== want) return `${flag}: ${so} answered ${r.result} instead of ${want} on a file with a known answer: ${r.reason}`;
    }
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const probeWith = loadFixtures().flatMap((f) => selectedCells(f.manifest)).map((c) => c.compiler).find((c) => c.startsWith('clang'));
if (probeWith) {
  if (run(probeWith, ['--version']).status !== 0) {
    console.error(`run-ablation: ${probeWith} does not run here`);
    process.exit(3);
  }
  const problem = pluginProblem(probeWith);
  if (problem) refuse(problem);
}

mkdirSync(OUT, { recursive: true });
mkdirSync(WORK, { recursive: true });
ensureWork();

/* ---------------------------------------------------------------- run --- */

const cells = [];
const coverage = { fixtures: [], artifactOnlyFixtures: [] };
// Contexts for the harness's own controls, one per property family. Chosen from
// cells where the pass observer succeeded, so the deliberate breakages are shown
// against a background that works. One per family because what a fictional
// symbol list does to the oracle depends on the family's extractor.
const controlContexts = new Map();
let tamperSubject = null;

for (const { dir, manifest } of loadFixtures()) {
  const properties = manifest.properties || [];

  // An artifact-only fixture has no compiled property. Only the artefact-level
  // component has anything to say about it, and it is walked separately so that
  // its cells never enter a recall denominator built from property losses.
  if (properties.length === 0) {
    coverage.artifactOnlyFixtures.push(manifest.fixtureId);
    for (const cell of selectedCells(manifest)) {
      const built = buildCell(dir, manifest, cell);
      const exe = built.artifacts.executable ? path.resolve(LAB, built.artifacts.executable.path) : null;
      const e = gates.objectLink({ manifest, prop: {}, artifactPath: exe });
      cells.push({
        fixtureId: manifest.fixtureId,
        propertyId: null,
        propertyKind: 'artifact-markers',
        cellId: cell.cellId,
        compiler: cell.compiler,
        opt: cell.opt,
        mitigation: { name: cell.mitigationName, on: cell.mitigationOn },
        groundTruth: {
          state: 'NOT_APPLICABLE',
          reason:
            'this fixture declares artefact markers, not a compiled property. There is no assembly-layer ' +
            'oracle for it, so it is reported and never scored',
        },
        gates: { objectLink: e },
        configurations: {},
      });
      console.log(`${manifest.fixtureId.padEnd(12)} ${cell.cellId.padEnd(28)} artifact-only  E=${e.result}`);
    }
    continue;
  }

  coverage.fixtures.push(manifest.fixtureId);
  const ref = referenceCell(manifest);
  const refBuilt = buildCell(dir, manifest, ref);

  for (const prop of properties) {
    const baselineAsm = evaluate({ layer: 'asm', text: refBuilt.layers.asm, spec: prop });

    for (const cell of selectedCells(manifest)) {
      const built = buildCell(dir, manifest, cell);
      const readings = {};
      for (const [cp, layer] of Object.entries(LAYERS)) {
        readings[cp] = evaluate({ layer, text: built.layers[cp], spec: prop });
      }
      const truth = groundTruth(readings.asm, baselineAsm);
      const exe = built.artifacts.executable ? path.resolve(LAB, built.artifacts.executable.path) : null;

      const results = {
        sourceGate: gates.sourceGate({ fixtureDir: dir, prop }),
        astGate: gates.astGate({ fixtureDir: dir, manifest, cell, prop }),
        irPrePost: gates.irPrePost({ readings }),
        passTracking: gates.passTracking({ fixtureDir: dir, manifest, cell, prop }),
        objectLink: gates.objectLink({ manifest, prop, artifactPath: exe }),
        evidenceVerifier: gates.evidenceVerifier(),
      };

      if (!controlContexts.has(prop.family) && cell.compiler.startsWith('clang') && truth.state === GROUND_TRUTH.LOST && results.passTracking.result === 'DETECTED') {
        controlContexts.set(prop.family, { fixtureDir: dir, manifest, prop, cell, layers: built.layers });
        // Component F's bundle is a record of a loss with a named pass: this one.
        tamperSubject ??= {
          executable: exe, prop, cell, readings, pass: results.passTracking.explanation,
          toolchainDigest: toolchainProvenance().toolchainDigest,
        };
      }

      const configurations = {};
      for (const [id, cfg] of Object.entries(CONFIGURATIONS)) {
        const members = {};
        for (const c of cfg.components) members[c] = results[c].result;
        const combined = combine(members);
        const explanations = cfg.components
          .map((c) => results[c].explanation)
          .filter(Boolean);
        configurations[id] = {
          result: combined,
          members,
          explainedBy: explanations.length ? explanations : null,
          score: score(combined, truth.state),
        };
      }

      cells.push({
        fixtureId: manifest.fixtureId,
        propertyId: prop.propertyId,
        propertyKind: prop.kind,
        family: prop.family,
        cellId: cell.cellId,
        compiler: cell.compiler,
        opt: cell.opt,
        mitigation: { name: cell.mitigationName, on: cell.mitigationOn },
        hypothesisFirstLossStage: prop.hypothesis ? prop.hypothesis.firstLossStage : null,
        checkpointVerdicts: Object.fromEntries(
          Object.entries(readings).map(([k, v]) => [k, { verdict: v.verdict, effect: v.effect ? v.effect.count : null, forms: v.effect ? v.effect.forms : null }]),
        ),
        groundTruth: truth,
        gates: results,
        configurations,
      });

      const line = Object.entries(CONFIGURATIONS)
        .map(([id]) => `${id}:${configurations[id].result[0] === 'D' && configurations[id].result === 'DETECTED' ? 'Y' : configurations[id].result === 'NOT_DETECTED' ? 'n' : configurations[id].result === 'UNSUPPORTED' ? 'u' : configurations[id].result === 'NOT_APPLICABLE' ? '-' : '?'}`)
        .join(' ');
      console.log(`${manifest.fixtureId.padEnd(12)} ${cell.cellId.padEnd(28)} ${truth.state.padEnd(22)} ${line}`);
    }
  }
}

/* -------------------------------------------------------------- tally --- */

const scored = cells.filter((c) => c.propertyId);
const perConfiguration = {};
for (const [id, cfg] of Object.entries(CONFIGURATIONS)) {
  const t = emptyTally();
  const outcomes = {};
  let explained = 0;
  for (const c of scored) {
    const r = c.configurations[id];
    t[r.score] += 1;
    outcomes[r.result] = (outcomes[r.result] || 0) + 1;
    if (c.groundTruth.state === GROUND_TRUTH.LOST && r.explainedBy) explained += 1;
  }
  perConfiguration[id] = {
    label: cfg.label,
    components: cfg.components,
    tally: t,
    recall: recall(t),
    // `recall` is over the losses the configuration could look at, and that
    // count differs by row (38 for A, 17 for C, 29 for E). This one divides
    // every row by all of them, so the rows can be compared.
    lossesDetected: t.tp,
    falseAlarmRate: falseAlarmRate(t),
    outcomes,
    // "Explained" means a component named the pass. It is counted over the
    // losses that actually happened, not over the losses the configuration
    // detected, so a configuration that detects a loss and cannot say why is
    // visible as the difference between the two columns.
    lossesExplained: explained,
    lossesTotal: scored.filter((c) => c.groundTruth.state === GROUND_TRUTH.LOST).length,
  };
}

const perComponent = {};
for (const id of Object.keys(COMPONENTS)) {
  const t = emptyTally();
  const outcomes = {};
  const unsupportedReasons = new Set();
  for (const c of scored) {
    const g = c.gates[id];
    if (!g) continue;
    t[score(g.result, c.groundTruth.state)] += 1;
    outcomes[g.result] = (outcomes[g.result] || 0) + 1;
    if (g.result === 'UNSUPPORTED') unsupportedReasons.add(g.reason);
  }
  perComponent[id] = {
    ...COMPONENTS[id],
    tally: t,
    recall: recall(t),
    falseAlarmRate: falseAlarmRate(t),
    outcomes,
    unsupportedReasons: [...unsupportedReasons],
  };
}

/* ------------------------------------------------------- controls ------- */

let harnessControls = {
  status: 'UNSUPPORTED',
  reason: 'no clang cell in this selection produced a pass-level detection, so there is no working background to break',
  runs: [],
};
if (controlContexts.size) {
  const runs = [];
  for (const [family, ctx] of controlContexts) {
    runs.push({ family, ...runControls({ run, evaluate, observerSo: OBSERVER_SO, workRoot: path.join(WORK, `controls-${family}`), ...ctx }) });
  }
  harnessControls = {
    status: 'RAN',
    allHeld: runs.every((r) => r.allHeld),
    held: runs.reduce((n, r) => n + r.controls.filter((c) => c.held).length, 0),
    total: runs.reduce((n, r) => n + r.controls.length, 0),
    runs,
  };
}

/* ------------------------------------------------------- component F ---- */

let tamper = { status: 'NOT_OBSERVED', reason: '--skip-tamper was given' };
if (!args.skipTamper && !SIGNED) {
  tamper = runTrackedTamperMatrix({
    run, verifier: EVIDENCE_VERIFY, subject: tamperSubject, workDir: path.join(WORK, 'tamper'),
  });
  if (tamperSubject) tamper.bundle = `${tamperSubject.prop.propertyId}/${tamperSubject.cell.cellId}`;
} else if (!args.skipTamper) {
  const bundles = readdirSync(SIGNED.bundles).sort();
  if (bundles.length < 2) {
    tamper = {
      status: 'UNSUPPORTED',
      reason: `fewer than two signed bundles under ${SIGNED.bundles}; the substitution row needs a second one`,
      rows: [],
    };
  } else {
    const preferred = bundles.find((b) => b.startsWith('erasure__clang-18__O2')) || bundles[0];
    const donor = bundles.find((b) => b !== preferred);
    tamper = runTamperMatrix({
      run,
      verifier: SIGNED.verifier,
      bundle: path.join(SIGNED.bundles, preferred),
      donor: path.join(SIGNED.bundles, donor),
      pubkey: SIGNED.pubkey,
      workDir: path.join(WORK, 'tamper'),
    });
    tamper.bundle = preferred;
    tamper.donorBundle = donor;
  }
}

/* ------------------------------------------------- attempted, not used -- */
//
// Recorded so that "elf-verifier was not what produced column E" is a fact in
// the output rather than something a reader has to infer from its absence.

const attempted = [];
{
  const linkWrapper = path.join(REPO, 'compiler', 'link-wrapper', 'vg-link.mjs');
  if (existsSync(linkWrapper)) {
    const r = run('node', [linkWrapper, '--help']);
    attempted.push({
      component: 'link-wrapper',
      invocation: 'node compiler/link-wrapper/vg-link.mjs --help',
      exitCode: r.status,
      used: false,
      reason:
        'vg-link.mjs wraps one link and compares it against a policy.link document. No such policy exists for ' +
        'these fixtures, and writing one here would have meant inventing the standard the component is measured ' +
        'against. Column E therefore does not include it',
    });
  }
  const classify = path.join(REPO, 'compiler', 'elf-verifier', 'classify.mjs');
  if (existsSync(classify)) {
    const r = run('node', [classify, '--help']);
    attempted.push({
      component: 'elf-verifier',
      invocation: 'node compiler/elf-verifier/classify.mjs --help',
      exitCode: r.status,
      used: false,
      reason:
        'classify.mjs refuses to answer without a baseline keyed by (toolchain digest, flag set, link form), ' +
        'and it has no nearest-match lookup by design. Forty such baselines were not built in this run, so its ' +
        'classifier did not run and column E is the object-level call check described in gates.mjs instead',
    });
  }
}

/* -------------------------------------------------------------- write --- */

const report = {
  schemaVersion: 'ablation-v0',
  source: 'the design plan section 24 (ablation A-I)',
  generatedAt: new Date().toISOString(),
  predicateVersion: PREDICATE_VERSION,
  lab: LAB,
  toolchain: toolchainProvenance(),
  binaries: {
    vibeguardCli: { path: CLI, present: true },
    astGatePlugin: { path: AST_PLUGIN_SO, present: true },
    passObserver: { path: OBSERVER_SO, present: true },
    evidenceVerifier: { path: SIGNED ? SIGNED.verifier : EVIDENCE_VERIFY, present: true },
  },
  components: COMPONENTS,
  configurations: CONFIGURATIONS,
  groundTruthOracle: {
    layer: 'asm',
    rule: 'effect ABSENT in the subject while the co-resident control still shows the effect in the same text',
    sharesImplementationWith: ['astGate (no)', 'irPrePost (yes: the same predicates.mjs, at a different layer)'],
  },
  coverage,
  cellCount: cells.length,
  scoredCellCount: scored.length,
  perComponent,
  perConfiguration,
  harnessControls,
  evidenceVerifierTamperMatrix: tamper,
  attemptedNotUsed: attempted,
  notMeasured: [
    'Configuration I is not the Beyond integrated system: I is the union of the five components and is labelled as such. beyond/ (added 2026-12-11) is measured as arm 9 of the comparison lane, not as a configuration here; runs of this lane before that date said "no beyond/ directory exists", which was true when they ran.',
    'Column E and the ground-truth oracle ask nearly the same question one layer apart — "is the effect still in the subject at the end" — so E\'s recall is close to tautological and is not evidence that an artefact check is the best detector. Its informative columns are the nine cells it refused (VERIFICATION_INCOMPLETE) and the zero passes it named.',
    'gcc-13 cells produce no AST, no IR and no pass observation; the three clang-only components are UNSUPPORTED there rather than missing.',
    'The AST gate ran only where its rule table has an entry. Coverage is reported in perComponent.astGate.outcomes; nothing was added to the rule table for this run.',
    'Column E is an object-level call-form check written in this harness. compiler/elf-verifier and compiler/link-wrapper were invoked but not used as the detector; see attemptedNotUsed.',
    'The tamper matrix measures whether the verifier refused to call a bundle clean. Whether it named the alteration correctly is recorded per row and is not aggregated.',
    'No timing, memory or build-slowdown figure is taken here.',
  ],
  cells,
};

const outFile = path.join(OUT, 'ablation.json');
writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n');

const summaryLines = [];
summaryLines.push('configuration  label                       recall      falseAlarm  tp fn fp tn excl  detected/losses  explained/losses');
for (const [id, r] of Object.entries(perConfiguration)) {
  const t = r.tally;
  summaryLines.push(
    `${id.padEnd(14)} ${r.label.padEnd(27)} ` +
    `${(r.recall === null ? 'n/a' : r.recall.toFixed(3)).padEnd(11)} ` +
    `${(r.falseAlarmRate === null ? 'n/a' : r.falseAlarmRate.toFixed(3)).padEnd(11)} ` +
    `${String(t.tp).padStart(2)} ${String(t.fn).padStart(2)} ${String(t.fp).padStart(2)} ${String(t.tn).padStart(2)} ${String(t.excluded).padStart(4)}  ` +
    `${`${r.lossesDetected}/${r.lossesTotal}`.padEnd(16)} ${r.lossesExplained}/${r.lossesTotal}`,
  );
}
summaryLines.push('');
summaryLines.push(`harness controls: ${harnessControls.status}${harnessControls.status === 'RAN' ? ` (${harnessControls.held}/${harnessControls.total} held)` : ''}`);
for (const r of harnessControls.runs || []) {
  summaryLines.push(`  on ${r.fixtureId}/${r.cell} (family ${r.family})`);
  for (const c of r.controls) {
    summaryLines.push(`    ${(c.held ? 'held' : 'DID NOT HOLD').padEnd(12)} ${c.polarity.padEnd(8)} ${c.id}`);
  }
}
summaryLines.push('');
summaryLines.push(
  `evidence-verifier tamper matrix: ${tamper.status}` +
  (tamper.status === 'RAN'
    ? `  detected ${tamper.detected}/${tamper.ofMutations}`
      + (tamper.missed && tamper.missed.length ? `, missed ${tamper.missed.join(', ')}` : '')
      + (tamper.undecided.length ? `, NO ANSWER on ${tamper.undecided.join(', ')}` : '')
      + (tamper.unsupported ? `, ${tamper.unsupported} not applicable to this bundle format` : '')
      + `, untouched copy ${(tamper.rows || []).find((r) => r.id === 'none')?.verdict ?? '?'}`
    : `  ${tamper.reason || ''}`),
);
const summary = summaryLines.join('\n');
writeFileSync(path.join(OUT, 'summary.txt'), summary + '\n');
console.log('\n' + summary);
console.log('\nwrote %s', outFile);

const harnessHeld = harnessControls.status === 'RAN' && harnessControls.allHeld;
const tamperDecided = args.skipTamper || (tamper.status === 'RAN' && tamper.undecided.length === 0);
if (!harnessHeld || !tamperDecided) {
  console.error(`run-ablation: written, but ${harnessHeld ? 'component F is not decided' : 'the harness controls did not all hold'}; see the summary`);
  process.exit(3);
}
