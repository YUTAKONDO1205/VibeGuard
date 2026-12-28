// The projections, and what counts as a control that did not hold.
//
// Two mistakes are worth more than the rest here. A projection that leaves out
// what separates "found nothing" from "did not run" makes a dead arm equal to a
// working one, and a list of failed controls that misses one lets --record keep
// the output of a dead detector as the reference.

import test from 'node:test';
import assert from 'node:assert/strict';

import { exitCodeFor, judge } from '../lib/compare.mjs';
import { EXPERIMENTS, projectParts, toolsOf } from '../lib/experiments.mjs';
import { records } from './records.mjs';

const ids = Object.keys(EXPERIMENTS);
const everyTool = (id) => Object.fromEntries(toolsOf(EXPERIMENTS[id]).map((t) => [t, { path: t }]));
const project = (id, raw, tools = everyTool(id)) => projectParts(EXPERIMENTS[id], raw, tools);
const failed = (id, change = () => {}, tools = everyTool(id)) => {
  const raw = records()[id];
  change(raw);
  return EXPERIMENTS[id].failedControls(raw, tools);
};

test('a whole record projects to every part, and none of its controls failed', () => {
  for (const id of ids) {
    const { observed, skipped, problems } = project(id, records()[id]);
    assert.deepEqual(problems, [], id);
    assert.deepEqual(skipped, {}, id);
    assert.deepEqual(Object.keys(observed), Object.keys(EXPERIMENTS[id].parts), id);
    assert.deepEqual(failed(id), [], id);
  }
});

test('an ablation cell keeps its truth, its checkpoints and what every component answered', () => {
  const { observed } = project('ablation', records().ablation);
  assert.deepEqual(observed.cells, {
    'erasure/clang-18__O2__mit-off': {
      truth: 'LOST',
      checkpoints: { 'ir-pre': 'PRESENT', asm: 'ABSENT' },
      gates: { sourceGate: 'NOT_DETECTED', passTracking: 'DETECTED at DSEPass' },
    },
  });
  assert.deepEqual(observed.configurations, { D: { tp: 1, fn: 0, fp: 0, tn: 0, excluded: 0, explained: 1, losses: 1 } });
});

test('a part whose tool is absent is skipped by name, and the parts that need nothing are not', () => {
  const tools = everyTool('comparison');
  for (const t of ['checksec', 'alive-tv', 'scan-build-18']) tools[t] = null;
  const { observed, skipped } = project('comparison', records().comparison, tools);
  assert.deepEqual(skipped, {
    'arm 2 clang-static-analyzer': 'no scan-build-18',
    'arm 5 checksec': 'no checksec',
    'arm 6 alive2': 'no alive-tv',
    'controls that need alive-tv': 'no alive-tv',
    'controls that need checksec': 'no checksec',
    'controls that need scan-build-18': 'no scan-build-18',
  });
  assert.equal(Object.keys(observed).length + Object.keys(skipped).length, Object.keys(EXPERIMENTS.comparison.parts).length);
});

test('an arm that did not run is not equal to one that ran and found nothing', () => {
  const recorded = project('comparison', records().comparison).observed;
  const dead = {
    'a compiler that fails on --analyze': (a) => { a['clang-static-analyzer'].perTu['target.c'].rc = 70; },
    'a scan-build that exits 0 and says nothing': (a) => { a['clang-static-analyzer'].scanBuildHeadline = null; },
    'a compiler that fails on -Wall': (a) => { a['clang-warnings'].perTu['target.c'].rc = 70; },
  };
  for (const [what, change] of Object.entries(dead)) {
    const raw = records().comparison;
    change(raw.comparison.cells[0].arms);
    const { observed, skipped } = project('comparison', raw);
    const j = judge({ id: 'comparison', parts: Object.keys(EXPERIMENTS.comparison.parts), observed, skipped, expected: { parts: recorded } });
    assert.equal(exitCodeFor(['comparison'], [j]), 2, what);
  }
});

test('negative controls: a silent positive, a reported negative and an unpaired one all count', () => {
  assert.match(failed('negative-controls', ({ latest }) => {
    Object.assign(latest.cases[1], { pass: false, findings: [], problems: ['POSITIVE CONTROL SILENT'] });
  })[0], /pc01 -O0, POSITIVE CONTROL SILENT/);
  assert.match(failed('negative-controls', ({ latest }) => {
    Object.assign(latest.cases[0], { pass: false, problems: ['FALSE POSITIVE: 1'] });
  })[0], /nc01 -O0, FALSE POSITIVE/);
  assert.match(failed('negative-controls', ({ latest }) => { latest.cases[0] = { id: 'nc01', opt: '-O0', error: 'compilation failed' }; })[0], /compilation failed/);
  assert.match(failed('negative-controls', ({ latest }) => { latest.summary.unpaired = 2; })[0], /without a positive/);
  assert.equal(failed('negative-controls', ({ latest }) => { delete latest.summary; }).length, 1, 'no summary is not a good one');
});

test('ablation: a harness control, a void matrix and an alteration without an answer all count', () => {
  assert.match(failed('ablation', ({ ablation: a }) => { a.harnessControls.runs[0].controls[0].held = false; })[0], /observer-configured/);
  assert.match(failed('ablation', ({ ablation: a }) => { a.evidenceVerifierTamperMatrix.status = 'VOID'; })[0], /VOID/);
  assert.match(failed('ablation', ({ ablation: a }) => { a.evidenceVerifierTamperMatrix.undecided = ['file-added']; })[0], /did not answer on file-added/);
});

test('comparison: a control counts when it did not pass, unless its tool is not here', () => {
  for (const [kind, i, id] of [['positive', 0, 'observer-fully-configured'], ['positive', 3, 'warnings-report-a-known-warning'], ['negative', 0, 'checksec-discriminates'], ['red', 0, 'red-missing-env-var']]) {
    assert.deepEqual(failed('comparison', ({ comparison: r }) => { r.controls[kind][i].passed = false; }), [`comparison: ${id}`]);
  }
  const without = (tool) => ({ ...everyTool('comparison'), [tool]: null });
  assert.deepEqual(failed('comparison', ({ comparison: r }) => { r.controls.negative[0].passed = false; }, without('checksec')), []);
  assert.deepEqual(failed('comparison', ({ comparison: r }) => { r.controls.positive[2].passed = false; }, without('scan-build-18')), []);
});

test('second-vendor: the probe\'s own controls and a disagreement of the two oracles count', () => {
  assert.equal(failed('second-vendor', ({ controls: r }) => { r.controls[0].pass = false; }).length, 1);
  assert.match(failed('second-vendor', ({ probe }) => { probe.probes[1].p3Control.pass = false; })[0], /no-loss control/);
  assert.match(failed('second-vendor', ({ probe }) => { probe.probes[0].status = 'VERIFICATION_INCOMPLETE'; })[0], /could not be decided/);
  assert.match(failed('second-vendor', ({ crosscheck: { totals } }) => { totals.agree = 0; totals.disagree = 1; })[0], /agree in 0 of 1/);
  assert.match(failed('second-vendor', ({ crosscheck: { totals } }) => { totals.comparable = 0; totals.agree = 0; })[0], /agree in 0 of 0/);
});

test('a list of controls with nothing in it held nothing', () => {
  assert.match(failed('ablation', ({ ablation: a }) => { a.harnessControls = { status: 'RAN', allHeld: true, runs: [] }; })[0], /no control was run/);
  assert.match(failed('comparison', ({ comparison: r }) => { r.controls = { positive: [], negative: [], red: [], scope: [] }; })[0], /no control was run/);
  assert.match(failed('second-vendor', ({ controls: r }) => { r.controls = []; })[0], /no control was run/);
  assert.match(failed('negative-controls', ({ latest }) => { latest.cases = []; })[0], /no control was run/);
});
