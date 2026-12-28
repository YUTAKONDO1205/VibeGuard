// The observer had a default that named one machine's build directory. It has to
// be given now, and a file that is not the observer is refused as well: arm 8
// answers "not observed" in every cell with one, which reads like a result.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNNER = path.join(HERE, '..', 'run-comparison.mjs');
const CASES = path.join(HERE, '..', '..', 'repro', 'cases');

function scratch(body) {
  const dir = mkdtempSync(path.join(tmpdir(), 'comparison-args-'));
  try {
    const there = path.join(dir, 'there');
    writeFileSync(there, '');
    const base = {
      '--fixtures': CASES, '--out': path.join(dir, 'out'), '--work': path.join(dir, 'work'), '--observer': there, '--cli': there,
    };
    const run = (change, env = { ...process.env, LAB: '' }) => {
      const args = Object.entries({ ...base, ...change }).filter(([, v]) => v !== null).flat();
      // A refusal that is gone would measure all 48 cells here before it failed.
      const r = spawnSync(process.execPath, [RUNNER, ...args], { encoding: 'utf8', env, timeout: 120_000 });
      assert.equal(existsSync(base['--out']) || existsSync(base['--work']), false, 'a refused run writes nothing');
      return { code: r.status, err: r.stderr };
    };
    body({ dir, run });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a missing or absent input is exit 4 and says which', () => scratch(({ dir, run }) => {
  const absent = path.join(dir, 'absent');
  for (const [change, says] of [
    [{ '--observer': null }, /--observer is required/],
    [{ '--observer': absent }, /no observer plugin at/],
    [{ '--cli': absent }, /no analyser at/],
    [{ '--out': null }, /--out was not given/],
  ]) {
    const r = run(change);
    assert.equal(r.code, 4, r.err);
    assert.match(r.err, says);
  }
}));

test('an argument or a level the runner does not know is exit 4', () => scratch(({ run }) => {
  for (const [change, says] of [
    [{ '--nonsense': 'x' }, /unknown argument: --nonsense/],
    [{ '--opt': '-O9' }, /--opt: -O9 is not one of/],
    [{ '--opt': '-O2,' }, /--opt: \(empty\)/],
  ]) {
    const r = run(change);
    assert.equal(r.code, 4, r.err);
    assert.match(r.err, says);
  }
}));

test('no compiler is exit 3', () => scratch(({ run }) => {
  const r = run({}, { PATH: '' });
  assert.equal(r.code, 3, r.err);
  assert.match(r.err, /clang-18 does not run here/);
}));

test('a file that exists and is not the observer is exit 4', { skip: process.platform === 'win32' ? 'the stand-in compiler is a shell script' : false }, () => scratch(({ dir, run }) => {
  // A compiler that takes any plugin and exits 0, as the real one does for an
  // observer that declines to install.
  const bin = path.join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'clang-18'), '#!/bin/sh\nexit 0\n');
  chmodSync(path.join(bin, 'clang-18'), 0o755);
  symlinkSync(process.execPath, path.join(bin, 'node'));
  const r = run({}, { PATH: bin });
  assert.equal(r.code, 4, r.err);
  assert.match(r.err, /is not a working observer.*no observer log was written/);
}));
