// Pure tests of lib/args.mjs: argument parsing of the runner, no compiler, no lab.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs, outName, PHASES } from '../lib/args.mjs';

const bad = (argv, re) => {
  try { parseArgs(argv); } catch (e) { assert.equal(e.exitCode, 4, `exit code for ${argv.join(' ')}`); if (re) assert.match(e.message, re); return; }
  assert.fail(`no refusal for ${argv.join(' ')}`);
};

test('phases and defaults', () => {
  assert.deepEqual(PHASES, ['spikes', 'l5', 'b']);
  const o = parseArgs(['--phase', 'spikes']);
  assert.equal(o.phase, 'spikes'); assert.equal(o.conc, 2); assert.equal(o.data, true); assert.equal(o.split, 'dev');
  assert.equal(outName(o), 'spikes');
  assert.equal(parseArgs(['--phase', 'b', '--conc', '4']).conc, 4);
  assert.equal(outName(parseArgs(['--phase', 'b'])), 'b-dev');
});

test('--split heldout: phase b only; held-out results never reach tracked data', () => {
  const o = parseArgs(['--phase', 'b', '--split', 'heldout', '--conc', '4']);
  assert.equal(o.split, 'heldout'); assert.equal(o.data, false);
  assert.equal(outName(o), 'b-heldout');
  bad(['--phase', 'l5', '--split', 'heldout'], /phase b only/);
  bad(['--phase', 'spikes', '--split', 'dev'], /phase b only/);
  bad(['--phase', 'b', '--split', 'test'], /unknown split/);
});

test('the fault arm never writes tracked data and has its own output name', () => {
  const o = parseArgs(['--phase', 'spikes', '--fault', 'one-sided']);
  assert.equal(o.fault, 'one-sided'); assert.equal(o.data, false);
  assert.equal(outName(o), 'spikes-fault-one-sided');
  bad(['--phase', 'spikes', '--fault', 'other'], /unknown fault/);
});

test('--check is its own mode', () => {
  const o = parseArgs(['--check', '--rows', 'x.jsonl', '--n', '5']);
  assert.equal(o.check, true); assert.equal(o.rows, 'x.jsonl'); assert.equal(o.n, 5);
  bad(['--check', '--phase', 'b'], /no --phase/);
  bad(['--phase', 'b', '--rows', 'x'], /--check only/);
});

test('refusals: missing phase, bad numbers, unknown or repeated flags, misplaced options', () => {
  bad([], /--phase is required/);
  bad(['--phase'], /needs a value/);
  bad(['--phase', 'c'], /unknown phase/);
  bad(['--phase', 'b', '--conc', '0'], /positive integer/);
  bad(['--phase', 'b', '--conc', 'two'], /positive integer/);
  bad(['--phase', 'b', '--conc', '--limit'], /needs a value/);
  bad(['--phase', 'b', '--frobnicate'], /unknown argument/);
  bad(['--phase', 'b', '--phase', 'b'], /given twice/);
  bad(['--phase', 'l5', '--nullified', 'x.json'], /phase b only/);
  bad(['--phase', 'l5', '--limit', '3'], /phase b only/);
});

test('--limit and --no-data', () => {
  const o = parseArgs(['--phase', 'b', '--limit', '7', '--no-data', '--nullified', 'n.json', '--sensor', 's.json', '--out', 'o']);
  assert.equal(o.limit, 7); assert.equal(o.data, false); assert.equal(o.nullified, 'n.json'); assert.equal(o.sensor, 's.json'); assert.equal(o.out, 'o');
  assert.equal(outName(o), 'b-dev-limit7');
  assert.equal(parseArgs(['--help']).help, true);
  assert.equal(parseArgs(['--phase', 'b', '--no-sensor']).noSensor, true);
  assert.equal(parseArgs(['--phase', 'b']).noSensor, false);
  bad(['--phase', 'b', '--no-sensor', '--sensor', 's.json'], /contradict/);
});
