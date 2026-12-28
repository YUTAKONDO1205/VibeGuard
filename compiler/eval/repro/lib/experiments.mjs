// The experiments run-repro.mjs knows: how each is run, and which of its
// results are compared.
//
// A projection keeps verdicts, attributions and counts that decide a table. It
// leaves out paths, times, host names and prose. An experiment is cut into
// parts so that one missing optional tool leaves out what that tool measured
// and nothing else; the part is then reported as skipped, and the run is not
// "equal".
//
//   tools    absent: the whole experiment is skipped
//   needs    (on a part) absent: that part is skipped
//   exits    the exit codes a step may end with and still have written a record
//
// `failedControls` names every control that did not hold. A run in which one did
// not is never recorded and never "equal": a detector that is dead agrees with
// itself. A list with no control in it is reported too, because it held nothing.

const sorted = (xs) => [...xs].sort();
const keyed = (rows, key, value) => {
  const out = {};
  for (const r of rows) {
    const k = key(r);
    if (k in out) throw new Error(`two rows project to the same key: ${k}`);
    out[k] = value(r);
  }
  return out;
};
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o?.[k] !== undefined).map((k) => [k, o[k]]));

const notHeld = (what, controls, held, name) => (
  controls.length ? controls.filter((c) => !held(c)).map((c) => `${what}: ${name(c)}`) : [`${what}: no control was run`]);

const ablation = {
  what: 'components A to I over the 88 cells, and the tamper matrix of component F',
  tools: ['clang-18', 'gcc-13', 'objdump', 'node'],
  plugins: ['observer', 'ast'],
  needsCli: true,
  outputs: { ablation: 'ablation.json' },
  steps: (c) => [{
    // 3 is a control that did not hold. It is in the record; see failedControls.
    exits: [0, 3],
    argv: [c.inEval('ablation/run-ablation.mjs'), '--lab', c.lab, '--out', c.out,
      '--observer', c.plugins.observer, '--ast-plugin', c.plugins.ast, '--cli', c.cli],
  }],
  parts: {
    cells: {
      project: ({ ablation: a }) => keyed(a.cells, (c) => `${c.fixtureId}/${c.cellId}`, (c) => ({
        truth: c.groundTruth.state,
        checkpoints: Object.fromEntries(Object.entries(c.checkpointVerdicts ?? {}).map(([k, v]) => [k, v.verdict])),
        gates: Object.fromEntries(Object.entries(c.gates).map(([k, g]) => [k, g.explanation ? `${g.result} at ${g.explanation}` : g.result])),
      })),
    },
    configurations: {
      project: ({ ablation: a }) => Object.fromEntries(Object.entries(a.perConfiguration).map(([id, r]) => [id, {
        ...r.tally, explained: r.lossesExplained, losses: r.lossesTotal,
      }])),
    },
    'harness controls': {
      project: ({ ablation: a }) => keyed(
        a.harnessControls.runs.flatMap((r) => r.controls.map((c) => ({ ...c, on: `${r.fixtureId}/${r.cell}` }))),
        (c) => `${c.on}: ${c.id}`, (c) => c.held,
      ),
    },
    'component F, tracked verifier': {
      project: ({ ablation: a }) => ({
        status: a.evidenceVerifierTamperMatrix.status,
        rows: keyed(a.evidenceVerifierTamperMatrix.rows, (r) => r.id, (r) => (
          pick(r, ['status', 'exitCode', 'verdict', 'findingCodes', 'detected']))),
      }),
    },
  },
  failedControls: ({ ablation: a }) => {
    const f = a.evidenceVerifierTamperMatrix;
    return [
      ...notHeld('ablation harness', a.harnessControls.runs.flatMap((r) => r.controls), (c) => c.held, (c) => c.id),
      ...(f.status === 'RAN' ? f.undecided.map((id) => `component F: the verifier did not answer on ${id}`)
        : [`component F: the untouched bundle, ${f.status}`]),
    ];
  },
};

const arm = (key, fields, needs = []) => ({
  needs,
  project: ({ comparison: r }) => keyed(r.cells, (c) => c.key, (c) => ({
    ...pick(c.arms[key], ['ran', 'propertyVerdict', 'attribution', ...fields.filter((f) => typeof f === 'string')]),
    ...Object.assign({}, ...fields.filter((f) => typeof f === 'function').map((f) => f(c.arms[key]))),
  })),
});
const controlGroup = (test, needs = []) => ({
  needs,
  project: ({ comparison: r }) => ({
    passed: keyed([...r.controls.positive, ...r.controls.negative, ...r.controls.red].filter((c) => test(c.id)), (c) => c.id, (c) => c.passed),
    observed: keyed(r.controls.scope.filter((c) => test(c.id)), (c) => c.id, (c) => c.observed),
  }),
});
// A control that needs an optional tool, by the start of its id.
const CONTROL_TOOL = { 'alive2-': 'alive-tv', 'checksec-': 'checksec', 'scan-build-': 'scan-build-18' };
const toolOf = (id) => CONTROL_TOOL[Object.keys(CONTROL_TOOL).find((prefix) => id.startsWith(prefix))];
const needing = (tool) => controlGroup((id) => toolOf(id) === tool, tool ? [tool] : []);
// Arms 2 and 3 count what a compiler said. One that fails says nothing, which
// is also what these cases get from one that works.
const unitExits = (a) => ({ exits: a.perTu && Object.fromEntries(Object.entries(a.perTu).map(([unit, u]) => [unit, u.rc])) });

const comparison = {
  what: 'the nine arms over 48 clang cells, with their controls',
  // The last four are arm 9's: the build script, the compiler driver's shell
  // wrapper, and the package.
  tools: ['clang-18', 'strings', 'node', 'sh', 'dirname', 'readlink', 'tar'],
  plugins: ['observer'],
  needsCli: true,
  outputs: { comparison: 'comparison.json' },
  steps: (c) => [{
    // 3 is a control that did not hold, or whose tool is not here.
    exits: [0, 3],
    argv: [c.inEval('comparison/run-comparison.mjs'), '--fixtures', `${c.lab}/fixtures`, '--out', c.out,
      '--work', `${c.scratch}/cells`, '--observer', c.plugins.observer, '--cli', c.cli,
      ...(c.tools['alive-tv'] ? ['--alive-tv', c.tools['alive-tv'].path] : [])],
  }],
  parts: {
    link: { project: ({ comparison: r }) => keyed(r.cells, (c) => c.key, (c) => c.link) },
    'arm 1 vibeguard-source': arm('vibeguard-source', ['findingCount', 'reportFingerprint']),
    'arm 1 does not vary with the configuration': {
      project: ({ comparison: r }) => Object.fromEntries(Object.entries(r.armOneConfigInvariance).map(([k, v]) => [k, v.invariant])),
    },
    'arm 2 clang-static-analyzer': arm('clang-static-analyzer', ['diagnosticCount', 'anchorHits', 'scanBuildRc', 'scanBuildHeadline', unitExits], ['scan-build-18']),
    'arm 3 clang-warnings': arm('clang-warnings', ['warningCount', unitExits]),
    'arm 4 strings-scan': arm('strings-scan', ['controlMarker', 'mustNotAppear']),
    'arm 5 checksec': arm('checksec', ['hardening'], ['checksec']),
    'arm 6 alive2': arm('alive2', ['refinement', 'summary', 'consistent', 'timedOut'], ['alive-tv']),
    'arm 7 cc-prepost': arm('cc-prepost', ['controlHeld', (a) => ({ counts: a.subject && [a.subject.preCount, a.subject.postCount] })]),
    'arm 8 cc-passlevel': arm('cc-passlevel', ['firstLossPass', 'firstLossSeq', 'subjectResolution', 'controlResolution', 'passesSeen']),
    'arm 9 beyond-integrated': arm('beyond-integrated', ['firstLossPass', 'rcs', 'chainVerified', 'records',
      (a) => ({ unified: a.unified && pick(a.unified, ['state', 'exitCode', 'layers', 'findings']) })]),
    controls: needing(undefined),
    'controls that need alive-tv': needing('alive-tv'),
    'controls that need checksec': needing('checksec'),
    'controls that need scan-build-18': needing('scan-build-18'),
  },
  failedControls: ({ comparison: r }, tools) => notHeld('comparison',
    [...r.controls.positive, ...r.controls.negative, ...r.controls.red].filter((c) => !toolOf(c.id) || tools[toolOf(c.id)]),
    (c) => c.passed, (c) => c.id),
};

const secondVendor = {
  what: 'clang-18 and gcc-13 over 80 cells with one assembly oracle, checked against the first oracle, and the gcc dump probe',
  tools: ['clang-18', 'gcc-13'],
  plugins: [],
  outputs: {
    controls: 'second-vendor-controls.json',
    first: 'first-oracle.json',
    envelope: 'second-vendor-envelope.json',
    crosscheck: 'second-vendor-crosscheck.json',
    probe: 'gcc-dump-probe.json',
  },
  steps: (c) => {
    const step = (script, ...rest) => [c.inEval(`second-vendor/${script}`), ...rest, '--out', c.out];
    const cases = ['--fixtures', `${c.lab}/fixtures`, '--work'];
    return [
      // 2 is a control that did not pass. The envelope runner then refuses, and
      // the parts below are reported as not produced.
      { exits: [0, 2], argv: step('run-controls.mjs', ...cases, `${c.scratch}/controls`) },
      { exits: [0], argv: [c.inEval('repro/first-oracle.mjs'), '--lab', c.lab, '--out', `${c.out}/first-oracle.json`] },
      { exits: [0], argv: step('run-second-vendor.mjs', ...cases, `${c.scratch}/envelope`) },
      { exits: [0], argv: step('run-crosscheck.mjs', '--prior', `${c.out}/first-oracle.json`, '--mine', `${c.out}/second-vendor-envelope.json`) },
      { exits: [0], argv: step('run-gcc-dump-probe.mjs', ...cases, `${c.scratch}/probe`) },
    ];
  },
  parts: {
    controls: {
      project: ({ controls: r }) => keyed(r.controls, (c) => `${c.propertyId}/${c.vendor}`, (c) => ({
        witness: c.witnessConfig?.flags ?? null,
        C1: c.C1_positive.pass, C2: c.C2_negative_red.pass, C3: c.C3_control_survives_mutation.pass, C4: c.C4_silent_failure_guard.pass,
      })),
    },
    'first oracle': {
      project: ({ first: r }) => Object.assign({}, ...r.properties.map((p) => keyed(p.cells, (c) => `${p.propertyId}/${c.cellId}`, (c) => c.state))),
    },
    'second oracle': {
      project: ({ envelope: r }) => Object.assign({}, ...r.properties.map((p) => keyed(p.cells, (c) => `${p.propertyId}/${c.cellId}`, (c) => ({
        state: c.state, subject: c.subject.verdict, control: c.positiveControl.verdict,
      })))),
    },
    'clang against gcc': {
      project: ({ envelope: r }) => ({
        totals: r.correspondence.totals,
        rows: keyed(r.correspondence.rows, (c) => `${c.propertyId}/${c.opt}/mit-${c.mitigation ? 'on' : 'off'}`, (c) => c.category),
      }),
    },
    'first against second oracle': { project: ({ crosscheck: r }) => r.totals },
    'gcc dump probe': {
      project: ({ probe: r }) => keyed(r.probes, (p) => `${p.propertyId}/${p.cellId}/${p.role}`, (p) => ({
        ...pick(p, ['status', 'lastPresentDump', 'firstAbsentDump', 'dumpCount']), p3: p.p3Control ? p.p3Control.pass : null,
      })),
    },
  },
  failedControls: ({ controls, probe, crosscheck: { totals } }) => {
    const at = (p) => `${p.propertyId}/${p.cellId}`;
    return [
      ...notHeld('second-vendor', controls.controls, (c) => c.pass, (c) => `${c.propertyId}/${c.vendor}`),
      ...notHeld('gcc dump probe, no-loss control', probe.probes.filter((p) => p.p3Control), (p) => p.p3Control.pass, at),
      ...probe.probes.filter((p) => p.status === 'VERIFICATION_INCOMPLETE').map((p) => `gcc dump probe: ${at(p)} could not be decided`),
      ...(totals.comparable > 0 && totals.agree === totals.comparable ? []
        : [`the two oracles agree in ${totals.agree} of ${totals.comparable} cells`]),
    ];
  },
};

const names = (xs) => sorted(xs.map((x) => `${x.kind}:${x.name}`));
const negativeControls = {
  what: 'ordinary compiler output that the pass-introduction rules must not report, and the positives that they must',
  // After the first three: how the introduction tooling handles its files.
  tools: ['clang-18', 'clang++-18', 'llvm-readelf-18', 'mkdir', 'cat', 'rm', 'tee', 'test'],
  plugins: [],
  outputs: { latest: 'latest.json' },
  steps: (c) => [{
    // 2 is a case that missed its expectation, and 3 a negative that no positive
    // was paired with. Both are in the record; see failedControls.
    exits: [0, 2, 3],
    argv: [c.inEval('negative-controls/run-negative-controls.mjs'), '--results', c.out, '--quiet'],
    env: { INTRO_LAB_DIR: c.scratch },
  }],
  parts: {
    cases: {
      project: ({ latest: r }) => keyed(r.cases, (c) => `${c.id} ${c.opt}`, (c) => ({
        ...pick(c, ['kind', 'expect', 'pass', 'verdicts', 'elementCount']),
        findings: sorted((c.findings ?? []).map((f) => f.id)),
        unexplained: names(c.unexplained ?? []),
        unresolved: names(c.unresolved ?? []),
      })),
    },
  },
  // Every case is a control here. A positive that stayed silent, and a negative
  // that was reported, both say that the detector was not what was measured.
  failedControls: ({ latest: r }) => [
    ...notHeld('negative-controls', r.cases, (c) => c.pass === true, (c) => `${c.id} ${c.opt}, ${c.error ?? c.problems?.join('; ')}`),
    ...(r.summary?.unpaired === 0 ? [] : [`negative-controls: negatives without a positive in their configuration: ${r.summary?.unpaired}`]),
  ],
};

export const EXPERIMENTS = {
  ablation, comparison, 'second-vendor': secondVendor, 'negative-controls': negativeControls,
};

/** Every tool an experiment asks for, optional ones included. */
export function toolsOf(experiment) {
  return [...new Set([...experiment.tools, ...Object.values(experiment.parts).flatMap((p) => p.needs ?? [])])];
}

/**
 * The parts this machine can measure, projected, and the reason for each one it
 * cannot. A part whose record is missing or unreadable is in neither, which
 * `judge` reports as not produced.
 */
export function projectParts(experiment, raw, tools) {
  const observed = {};
  const skipped = {};
  const problems = [];
  for (const [name, part] of Object.entries(experiment.parts)) {
    const absent = (part.needs ?? []).filter((t) => !tools[t]);
    if (absent.length) { skipped[name] = `no ${absent.join(', no ')}`; continue; }
    try {
      observed[name] = part.project(raw);
    } catch (e) {
      problems.push(`${name}: ${e.message}`);
    }
  }
  return { observed, skipped, problems };
}
