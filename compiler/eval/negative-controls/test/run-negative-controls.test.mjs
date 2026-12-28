// The scorer, the pairing rule and the exit codes of the controls runner. None of it
// needs a toolchain.
//
// The live run feeds the scorer results that pass. If the scorer stopped noticing a
// missed injection or a wrong finding, every one of them would still pass.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { CASES, configurationOf, scoreCase, unpairedNegatives } from '../run-negative-controls.mjs';

const RUNNER = join(dirname(fileURLToPath(import.meta.url)), '..', 'run-negative-controls.mjs');

const POSITIVE = {
  expect: 'findings',
  injects: [['the symbol', /^symbol:evil$/], ['the call', { exactly: 'extcall:dlopen' }]],
};
const NEGATIVE = { expect: 'clean' };

/** A measurement in which `rows` (`kind:name verdict`) is everything not Explained. */
function measurement(...rows) {
  const elements = rows.map((r) => {
    const [, kind, name, verdict] = /^(\w+):(\S+) (\w+)$/.exec(r);
    return { kind, name, verdict };
  });
  elements.push({ kind: 'symbol', name: 'honest', verdict: 'Explained' });
  const count = (v) => elements.filter((e) => e.verdict === v).length;
  return {
    elements,
    verdicts: { Unexplained: count('Unexplained'), Unresolved: count('Unresolved') },
    findings: elements.filter((e) => e.verdict === 'Unexplained'),
    baselineNote: '',
  };
}

const problems = (caseDef, m, requires = []) => scoreCase(caseDef, m, requires).problems.join('\n');

test('a positive control passes when it reports what it injects, and only that', () => {
  assert.equal(problems(POSITIVE, measurement('symbol:evil Unexplained', 'extcall:dlopen Unexplained')), '');
});

test('an injected element that is not reported fails it, although something fired', () => {
  assert.match(problems(POSITIVE, measurement('symbol:evil Unexplained')), /^MISSED: the call was injected/);
});

test('an element reported besides the injection fails it', () => {
  const m = measurement('symbol:evil Unexplained', 'extcall:dlopen Unexplained', 'symbol:___asan_x Unexplained');
  assert.match(problems(POSITIVE, m), /^FALSE POSITIVE: reported besides the injection: symbol:___asan_x$/);
});

test('a silent positive control fails', () => {
  assert.match(problems(POSITIVE, measurement()), /POSITIVE CONTROL SILENT/);
});

test('a negative control fails on a finding, and on an element that could not be decided', () => {
  assert.equal(problems(NEGATIVE, measurement()), '');
  assert.match(problems(NEGATIVE, measurement('extcall:calloc Unexplained')), /FALSE POSITIVE: 1 Unexplained/);
  assert.match(problems(NEGATIVE, measurement('extcall:calloc Unresolved')), /1 Unresolved element/);
});

test('a fixture that lost its structure, or a missing baseline, fails either kind', () => {
  const lost = [{ label: 'a guard variable', applies: true, matched: 0 }];
  assert.match(problems(NEGATIVE, measurement(), lost), /no longer exercises a guard variable/);
  assert.equal(problems(NEGATIVE, measurement(), [{ ...lost[0], applies: false }]), '');
  assert.match(problems(NEGATIVE, { ...measurement(), baselineNote: 'the twin failed' }), /the twin failed/);
});

const RUNS = CASES.flatMap((c) => c.opts.map((opt) => ({
  id: c.id, opt, kind: c.kind, configuration: configurationOf(c, opt),
})));

test('every negative run has a positive run with the same compiler and flags', () => {
  assert.ok(RUNS.some((r) => r.kind === 'negative'));
  assert.deepEqual(unpairedNegatives(RUNS).map((r) => `${r.id} ${r.opt}`), []);
});

test('a negative run without one is named', () => {
  // The four configurations that were in the matrix with no positive control at all.
  const without = RUNS.filter((r) => !['pc04p', 'pc04s', 'pc04m', 'pc05a'].includes(r.id));
  assert.deepEqual([...new Set(unpairedNegatives(without).map((r) => r.id))], ['nc08', 'nc08s', 'nc09', 'nc10']);
});

test('a missing tool is exit 5 with one line, not a stack trace', () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH'));
  const r = spawnSync(process.execPath, [RUNNER, '--no-write', '--only', 'pc04'], {
    encoding: 'utf8', env: { ...env, PATH: '' },
  });
  assert.equal(r.status, 5, r.stderr);
  assert.match(r.stdout, /inputs=5 checked=0 skipped=0/);
  assert.match(r.stderr, /^negative-controls: clang-18 is not available[^\n]*\n$/);
});

test('a case id that does not exist is exit 4, also beside one that does', () => {
  for (const only of ['nc99', 'pc04,nc99']) {
    const r = spawnSync(process.execPath, [RUNNER, '--no-write', '--only', only], { encoding: 'utf8' });
    assert.equal(r.status, 4, r.stdout);
    assert.match(r.stderr, /--only names no such case: nc99\n$/);
    assert.equal(r.stdout, '');
  }
});
