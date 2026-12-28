// The runner itself, on a machine that is made to have no tools: that it
// refuses, and that having measured nothing never reads as equal. What it does
// with tools is in wiring.test.mjs, over stand-ins. No test here measures
// anything; that is a run by hand (../README.md).

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNNER = path.join(HERE, '..', 'run-repro.mjs');
const REPO = path.resolve(HERE, '..', '..', '..', '..');

const repro = (...args) => {
  const r = spawnSync(process.execPath, [RUNNER, ...args], { encoding: 'utf8', env: { ...process.env, PATH: '', Path: '' } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const inTemp = (body) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'repro-run-'));
  try { body(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};

test('without tools every part is skipped and the exit code is 3', () => inTemp((dir) => {
  const r = repro('--work', path.join(dir, 'w'));
  assert.equal(r.code, 3, r.err);
  assert.doesNotMatch(r.out, /EQUAL/);
  const report = JSON.parse(readFileSync(path.join(dir, 'w', 'repro-report.json'), 'utf8'));
  assert.deepEqual(report.judgements.map((j) => j.id), ['ablation', 'comparison', 'second-vendor', 'negative-controls']);
  for (const j of report.judgements) {
    assert.equal(j.compared.length, 0);
    assert.ok(Object.keys(j.skipped).length > 0);
    assert.match(Object.values(j.skipped)[0], /^no clang-18/);
  }
}));

test('--record writes nothing when parts were skipped', () => inTemp((dir) => {
  const expected = path.join(HERE, '..', 'expected');
  const before = existsSync(expected) ? readdirSync(expected).map((f) => readFileSync(path.join(expected, f), 'utf8')) : [];
  const r = repro('--work', path.join(dir, 'w'), '--record');
  assert.equal(r.code, 3, r.err);
  assert.match(r.out, /NOT RECORDED/);
  assert.match(r.out, /recorded 0 of 4 experiments/);
  assert.deepEqual(existsSync(expected) ? readdirSync(expected).map((f) => readFileSync(path.join(expected, f), 'utf8')) : [], before);
}));

test('a part of the experiments is named as a part', () => inTemp((dir) => {
  const r = repro('--work', path.join(dir, 'w'), '--only', 'second-vendor');
  assert.match(r.out, /compared 0 of 4 experiments .*not asked for: ablation, comparison, negative-controls/);
}));

test('bad arguments are 4', () => inTemp((dir) => {
  const w = path.join(dir, 'w');
  assert.equal(repro().code, 4);
  assert.equal(repro('--work').code, 4);
  assert.equal(repro('--work', w, '--only', 'ablatoin').code, 4);
  assert.equal(repro('--work', w, '--only', '').code, 4);
  for (const inherited of ['toString', 'constructor']) assert.equal(repro('--work', w, '--only', inherited).code, 4);
  assert.equal(repro('--work', w, '--jobs', '0').code, 4);
  assert.equal(repro('--work', w, '--cli', path.join(dir, 'absent.js')).code, 4);
  for (const [flag, value] of [['--plugins', dir], ['--cli', fileURLToPath(import.meta.url)]]) {
    const r = repro('--work', w, '--record', flag, value);
    assert.equal(r.code, 4);
    assert.match(r.err, new RegExp(`it cannot be given ${flag}`));
  }
  assert.match(repro('--work', w, '--plugins', dir).err, /no libPropertyObserver\.so in/);
  assert.equal(existsSync(w), false, 'a refused run writes nothing');
}));

test('the work directory is outside the checkout, and is not somebody else\'s', () => inTemp((dir) => {
  const inside = path.join(REPO, 'compiler', 'eval', 'repro', 'work-of-the-test');
  try {
    assert.equal(repro('--work', inside).code, 4);
    assert.equal(existsSync(inside), false);
  } finally {
    rmSync(inside, { recursive: true, force: true });
  }
  writeFileSync(path.join(dir, 'mine.txt'), 'keep');
  assert.equal(repro('--work', dir).code, 4);
  assert.deepEqual(readdirSync(dir), ['mine.txt']);
  const file = repro('--work', path.join(dir, 'mine.txt'));
  assert.equal(file.code, 4);
  assert.match(file.err, /not a directory/);
  // One of its own is taken again, and what is in it is not taken for an input.
  const own = path.join(dir, 'w');
  assert.equal(repro('--work', own).code, 3);
  mkdirSync(path.join(own, 'build', 'observer'));
  const plugins = path.join(own, 'plugins');
  for (const so of ['libPropertyObserver.so', 'libIntentGate.so']) writeFileSync(path.join(plugins, so), '');
  assert.equal(repro('--work', own, '--plugins', plugins).code, 4);
  assert.equal(repro('--work', own).code, 3);
  assert.deepEqual([readdirSync(path.join(own, 'build')), readdirSync(plugins)], [[], []]);
}));

test('the checkout is found through a link and behind a name that starts with two dots', (t) => inTemp((dir) => {
  const dots = path.join(REPO, '..work-of-the-test');
  try {
    assert.equal(repro('--work', dots).code, 4);
    assert.equal(existsSync(dots), false);
  } finally {
    rmSync(dots, { recursive: true, force: true });
  }
  const link = path.join(dir, 'link');
  try {
    symlinkSync(path.join(REPO, 'compiler', 'eval', 'repro'), link, 'junction');
    symlinkSync(path.join(REPO, 'compiler', 'eval', 'repro', 'nowhere'), path.join(dir, 'dangling'), 'junction');
  } catch (e) {
    t.skip(`no links here: ${e.code}`);
    return;
  }
  const made = ['new', 'nowhere', '.repro-work'].map((f) => path.join(REPO, 'compiler', 'eval', 'repro', f));
  try {
    for (const p of [link, path.join(link, 'new'), path.join(dir, 'dangling')]) {
      const r = repro('--work', p);
      assert.equal(r.code, 4, `${p}: ${r.out}`);
    }
    assert.deepEqual(made.filter((f) => existsSync(f)), []);
  } finally {
    for (const f of made) rmSync(f, { recursive: true, force: true });
  }
}));
