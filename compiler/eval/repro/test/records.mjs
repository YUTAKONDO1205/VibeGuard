// The smallest record of each experiment that its projections accept, with
// every control held. Shared by the tests of the projections and of the runner.

const arm = (more) => ({ ran: true, propertyVerdict: 'OUT_OF_SCOPE', attribution: 'NO_ATTRIBUTION_BY_DESIGN', ...more });
const held = (id) => ({ id, passed: true });

export const records = () => ({
  ablation: {
    ablation: {
      cells: [{
        fixtureId: 'erasure', cellId: 'clang-18__O2__mit-off', groundTruth: { state: 'LOST' },
        checkpointVerdicts: { 'ir-pre': { verdict: 'PRESENT' }, asm: { verdict: 'ABSENT' } },
        gates: { sourceGate: { result: 'NOT_DETECTED', explanation: null }, passTracking: { result: 'DETECTED', explanation: 'DSEPass' } },
      }],
      perConfiguration: { D: { tally: { tp: 1, fn: 0, fp: 0, tn: 0, excluded: 0 }, lossesExplained: 1, lossesTotal: 1 } },
      harnessControls: {
        status: 'RAN', allHeld: true,
        runs: [{ fixtureId: 'erasure', cell: 'clang-18__O2__mit-off', controls: [{ id: 'observer-configured', held: true }] }],
      },
      evidenceVerifierTamperMatrix: {
        status: 'RAN', undecided: [],
        rows: [{ id: 'none', status: 'RAN', exitCode: 0, verdict: 'VERIFIED_CLEAN', findingCodes: [], detected: false }],
      },
    },
  },
  comparison: {
    comparison: {
      cells: [{
        key: 'erasure/clang-18/-O2/mit-off',
        link: { rc: 0, produced: true },
        arms: {
          'vibeguard-source': arm({ findingCount: 1, reportFingerprint: '["VG-MEM-006@target.c:13"]' }),
          'clang-static-analyzer': arm({
            diagnosticCount: 0, anchorHits: [], scanBuildRc: 0, scanBuildHeadline: 'scan-build: No bugs found.',
            perTu: { 'target.c': { rc: 0, diagnostics: [] } },
          }),
          'clang-warnings': arm({ warningCount: 0, perTu: { 'target.c': { rc: 0, warnings: [] } } }),
          'strings-scan': arm({ propertyVerdict: 'NO_MARKERS_DECLARED' }),
          checksec: arm({ hardening: { nx: 'yes' } }),
          alive2: arm({ refinement: {}, summary: {}, consistent: true, timedOut: false }),
          'cc-prepost': arm({ propertyVerdict: 'LOST', controlHeld: true, subject: { preCount: 1, postCount: 0 } }),
          'cc-passlevel': arm({ propertyVerdict: 'LOST', firstLossPass: 'DSEPass' }),
          'beyond-integrated': arm({ propertyVerdict: 'LOST', firstLossPass: 'DSEPass', chainVerified: true }),
        },
      }],
      armOneConfigInvariance: { erasure: { invariant: true } },
      controls: {
        positive: ['observer-fully-configured', 'analyzer-reports-a-known-bug', 'scan-build-reports-a-known-bug',
          'warnings-report-a-known-warning', 'alive2-refutes-a-removed-global-wipe'].map(held),
        negative: [held('checksec-discriminates')],
        red: [held('red-missing-env-var')],
        scope: [{ id: 'alive2-stack-store-between-calls', observed: 'REFINES' }],
      },
    },
  },
  'second-vendor': {
    controls: {
      controls: [{
        propertyId: 'erasure.wipe', vendor: 'gcc-13', pass: true, witnessConfig: { flags: ['-O0'] },
        C1_positive: { pass: true }, C2_negative_red: { pass: true }, C3_control_survives_mutation: { pass: true }, C4_silent_failure_guard: { pass: true },
      }],
    },
    first: { properties: [{ propertyId: 'erasure.wipe', cells: [{ cellId: 'gcc-13__O2__mit-off', state: 'LOST' }] }] },
    envelope: {
      properties: [{
        propertyId: 'erasure.wipe',
        cells: [{ cellId: 'gcc-13__O2__mit-off', state: 'LOST', subject: { verdict: 'ABSENT' }, positiveControl: { verdict: 'PRESENT' } }],
      }],
      correspondence: { totals: { 'both-lost': 1 }, rows: [{ propertyId: 'erasure.wipe', opt: '-O2', mitigation: false, category: 'both-lost' }] },
    },
    crosscheck: { totals: { comparable: 1, agree: 1, disagree: 0, onlyInPrior: 0, onlyInThisLane: 0 } },
    probe: {
      probes: [
        { propertyId: 'erasure.wipe', cellId: 'gcc-13__O2__mit-off', role: 'subject-lost-cell', status: 'first-absent-dump-located', firstAbsentDump: '042t.dse1' },
        { propertyId: 'erasure.wipe', cellId: 'gcc-13__O0__mit-off', role: 'P3-no-loss-control', status: 'no-disappearance-observed', p3Control: { pass: true } },
      ],
    },
  },
  'negative-controls': {
    latest: {
      cases: [
        { id: 'nc01', opt: '-O0', kind: 'negative', expect: 'clean', pass: true, verdicts: {}, elementCount: 9, findings: [], unexplained: [], unresolved: [] },
        {
          id: 'pc01', opt: '-O0', kind: 'positive', expect: 'findings', pass: true, verdicts: { Unexplained: 1 }, elementCount: 3,
          findings: [{ id: 'VG-INTRO-001' }], unexplained: [{ kind: 'symbol', name: 'x' }], unresolved: [],
        },
      ],
      summary: { unpaired: 0, verdict: 'the negative controls are clean' },
    },
  },
});
