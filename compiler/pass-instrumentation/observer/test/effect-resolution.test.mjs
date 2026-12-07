/**
 * The run-level verdict for the two opt-in effect roles, `effect-pointer` and
 * `effect-asm` (History.h note 4b).
 *
 * The rows below are transcribed from real `clang-18 -O2 -c` runs of the plugin
 * with OBS_EFFECT_POINTERS / OBS_EFFECT_ASM set, trimmed to the records each
 * case is about. Inline, like ../test/subject-resolution.test.mjs, because a
 * path segment named `fixtures` under compiler/ fails the packaging guard.
 *
 * What these protect: a misspelt effect name produces no error anywhere in the
 * compile. It produces a count of zero, so the subject and the control both read
 * ABSENT -- and a reader then chooses between "the control broke" and "the effect
 * is not there" with nothing to choose by. The plugin writes one SUBJECTRES row
 * per configured name; this file is the half that turns those rows into a
 * verdict over the run.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EFFECT_ROLES, RESOLUTIONS, STATUS, aggregateResolution, exitCodeFor,
  formatResolutionReport,
} from '../lib/subject-resolution.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, '..', 'tools', 'check-subject-resolution.mjs');

const res = (mod, role, name, resolution) => `SUBJECTRES\t1\t${mod}\t${role}\t${name}\t${resolution}`;
const hs = (mod, target) => `HANDSHAKE\tobs-log-v1\t${mod}\t${target}\twipe_kept\t-\tstandard\t0`;

/** ptr.c with OBS_EFFECT_POINTERS=wipe_ptr: subject and control PRESENT. */
const PTR_OK = [
  hs('ptr.c', 'handle_request'),
  res('ptr.c', 'subject', 'handle_request', 'resolved'),
  res('ptr.c', 'control', 'wipe_kept', 'resolved'),
  res('ptr.c', 'effect-pointer', 'wipe_ptr', 'resolved'),
  'SUMMARY\thandle_request\thandle_request\tsubject\t0\t-\t-\t-\t-\t-1\tPRESENT\t1\t0\t0\t0\tLIVE\t-\t-\t1',
  'SUMMARY\twipe_kept\twipe_kept\tcontrol\t0\t-\t-\t-\t-\t-1\tPRESENT\t1\t0\t0\t0\tLIVE\t-\t-\t1',
].join('\n') + '\n';

/** The same compile with OBS_EFFECT_POINTERS=wipe_pt: both roles ABSENT. */
const PTR_TYPO = [
  hs('ptr.c', 'handle_request'),
  res('ptr.c', 'subject', 'handle_request', 'resolved'),
  res('ptr.c', 'control', 'wipe_kept', 'resolved'),
  res('ptr.c', 'effect-pointer', 'wipe_pt', 'not-in-module'),
  'SUMMARY\thandle_request\thandle_request\tsubject\t0\t-\t-\t-\t-\t-1\tABSENT\t0\t0\t0\t0\tLIVE\t-\t-\t1',
  'SUMMARY\twipe_kept\twipe_kept\tcontrol\t0\t-\t-\t-\t-\t-1\tABSENT\t0\t0\t0\t0\tLIVE\t-\t-\t1',
].join('\n') + '\n';

/** asm.c with OBS_EFFECT_ASM='rep stosb'. */
const ASM_OK = [
  hs('asm.c', 'handle_request'),
  res('asm.c', 'subject', 'handle_request', 'resolved'),
  res('asm.c', 'control', 'wipe_kept', 'resolved'),
  res('asm.c', 'effect-asm', 'rep stosb', 'resolved'),
].join('\n') + '\n';

const ASM_TYPO = ASM_OK.replace('rep stosb\tresolved', 'rep stosx\tnot-in-module');

test('the two role names are the ones History.cpp writes', () => {
  assert.deepEqual([...EFFECT_ROLES], ['effect-pointer', 'effect-asm']);
});

test('a resolved effect pointer is judged, and passes', () => {
  const v = aggregateResolution([{ source: 'ptr.tsv', text: PTR_OK }]);
  assert.equal(v.ok, true, v.reason);
  assert.deepEqual(v.rolesJudged, ['subject', 'control', 'effect-pointer']);
  assert.equal(v.roles['effect-pointer'].status, STATUS.OK);
  assert.match(v.roles['effect-pointer'].reason, /named a global variable in 1 of 1/);
});

test('a misspelt effect pointer fails the run with exit 2, though subject and control resolved', () => {
  const v = aggregateResolution([{ source: 'typo.tsv', text: PTR_TYPO }]);
  assert.equal(v.ok, false);
  assert.equal(v.status, STATUS.UNRESOLVED);
  assert.equal(exitCodeFor(v), 2);
  assert.equal(v.roles.subject.ok, true);
  assert.equal(v.roles.control.ok, true);
  assert.match(v.reason, /'wipe_pt'/);
  assert.match(v.reason, /ABSENT subject or control in this run is not evidence/);
});

test('a misspelt asm pattern fails the run the same way', () => {
  const v = aggregateResolution([{ text: ASM_TYPO }]);
  assert.equal(v.status, STATUS.UNRESOLVED);
  assert.equal(exitCodeFor(v), 2);
  assert.match(v.reason, /effect asm pattern 'rep stosx'/);
  assert.equal(aggregateResolution([{ text: ASM_OK }]).ok, true);
});

test('every name in a list must resolve: one typo among good names still fails', () => {
  const text = PTR_OK + res('ptr.c', 'effect-pointer', 'log_pt', 'not-in-module') + '\n';
  const v = aggregateResolution([{ text }]);
  assert.equal(v.ok, false);
  assert.equal(v.roles['effect-pointer'].perName.wipe_ptr.ok, true);
  assert.equal(v.roles['effect-pointer'].perName.log_pt.ok, false);
  assert.match(v.reason, /'log_pt'/);
});

test('across a multi-TU run, a pointer resolved in one module only is fine', () => {
  const other = [
    hs('b.c', 'handle_request'),
    res('b.c', 'subject', 'handle_request', 'not-in-module'),
    res('b.c', 'control', 'wipe_kept', 'not-in-module'),
    res('b.c', 'effect-pointer', 'wipe_ptr', 'not-in-module'),
  ].join('\n') + '\n';
  const v = aggregateResolution([{ source: 'a.tsv', text: PTR_OK }, { source: 'b.tsv', text: other }]);
  assert.equal(v.ok, true, v.reason);
  assert.equal(v.roles['effect-pointer'].perName.wipe_ptr.counts[RESOLUTIONS.NOT_IN_MODULE], 1);
});

test('a log configured without the effect, mixed into a run with it, is not one run', () => {
  const plain = PTR_OK.split('\n').filter((l) => !l.includes('effect-pointer')).join('\n');
  const v = aggregateResolution([{ source: 'with.tsv', text: PTR_OK }, { source: 'without.tsv', text: plain }]);
  assert.equal(v.status, STATUS.INCONSISTENT_NAME);
  assert.equal(exitCodeFor(v), 2);
  assert.match(v.reason, /without\.tsv: \[\]/);
});

test('not-scanned effect rows are unjudgeable (3), not passing', () => {
  const text = [
    hs('-', 'handle_request'),
    'SUBJECTRES\t0\t-\tsubject\thandle_request\tnot-scanned',
    'SUBJECTRES\t0\t-\tcontrol\twipe_kept\tnot-scanned',
    'SUBJECTRES\t0\t-\teffect-pointer\twipe_ptr\tnot-scanned',
  ].join('\n');
  const v = aggregateResolution([{ text }]);
  assert.equal(v.ok, false);
  assert.equal(exitCodeFor(v), 3);
  assert.equal(v.roles['effect-pointer'].status, STATUS.NOT_SCANNED);
});

test('an unknown resolution word on an effect row is refused', () => {
  const v = aggregateResolution([{ text: PTR_OK.replace('wipe_ptr\tresolved', 'wipe_ptr\tprobably') }]);
  assert.equal(v.status, STATUS.UNKNOWN_WORD);
  assert.equal(exitCodeFor(v), 2);
});

test('logs with no effect rows are judged exactly as before', () => {
  const plain = PTR_OK.split('\n').filter((l) => !l.includes('effect-pointer')).join('\n');
  const v = aggregateResolution([{ text: plain }]);
  assert.equal(v.ok, true);
  assert.deepEqual(v.rolesJudged, ['subject', 'control']);
  assert.equal(v.roles['effect-pointer'], undefined);
});

test('asking for an effect role the logs never mention fails as no-record', () => {
  const plain = PTR_OK.split('\n').filter((l) => !l.includes('effect-pointer')).join('\n');
  const v = aggregateResolution([{ text: plain }], { roles: ['effect-pointer'] });
  assert.equal(v.ok, false);
  assert.equal(v.status, STATUS.NO_RECORD);
  assert.equal(exitCodeFor(v), 3);
});

test('the report lists each effect name with its counts', () => {
  const text = formatResolutionReport(aggregateResolution([{ text: PTR_TYPO }]));
  assert.match(text, /^FAIL/);
  assert.match(text, /effect-pointer: wipe_pt  not-in-module=1/);
});

function runCli(files, args = []) {
  try {
    return { code: 0, stdout: execFileSync(process.execPath, [CLI, ...args, ...files], { encoding: 'utf8' }) };
  } catch (err) {
    return { code: err.status, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}
const write = (name, text) => {
  const p = join(mkdtempSync(join(tmpdir(), 'vg-effectres-')), name);
  writeFileSync(p, text);
  return p;
};

test('CLI: 0 on a resolved pointer, 2 on a misspelt one, --role=effect-asm accepted', () => {
  assert.equal(runCli([write('ok.tsv', PTR_OK)]).code, 0);
  const bad = runCli([write('typo.tsv', PTR_TYPO)]);
  assert.equal(bad.code, 2);
  assert.match(bad.stdout, /wipe_pt/);
  assert.equal(runCli([write('asm.tsv', ASM_OK)], ['--role=effect-asm']).code, 0);
  // --role=both is subject and control only, as it always was.
  assert.equal(runCli([write('typo2.tsv', PTR_TYPO)], ['--role=both']).code, 0);
});

test('CLI --json carries rolesJudged from the verdict', () => {
  const r = runCli([write('typo3.tsv', PTR_TYPO)], ['--json']);
  assert.equal(r.code, 2);
  const j = JSON.parse(r.stdout);
  assert.deepEqual(j.rolesJudged, ['subject', 'control', 'effect-pointer']);
  assert.equal(j.schemaVersion, 'subject-resolution-v1');
});
