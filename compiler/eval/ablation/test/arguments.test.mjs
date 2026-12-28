// The runner had defaults that named one machine's build directory. It has to
// be told now, and to say so before it writes anything.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNNER = path.join(HERE, '..', 'run-ablation.mjs');
const REPRO = path.join(HERE, '..', '..', 'repro');

test('a missing or wrong input is exit 4, names the flag, and writes nothing', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ablation-args-'));
  try {
    const there = path.join(dir, 'there');
    writeFileSync(there, '');
    const out = path.join(dir, 'out');
    const base = { '--lab': dir, '--out': out, '--observer': there, '--ast-plugin': there, '--cli': there };
    const run = (change) => {
      const args = Object.entries({ ...base, ...change }).filter(([, v]) => v !== null).flat();
      const r = spawnSync(process.execPath, [RUNNER, ...args], { encoding: 'utf8' });
      return { code: r.status, err: r.stderr };
    };
    for (const flag of ['--lab', '--out', '--observer', '--ast-plugin']) {
      const r = run({ [flag]: null });
      assert.equal(r.code, 4, `${flag}: ${r.err}`);
      assert.match(r.err, new RegExp(`${flag} is required`));
    }
    for (const flag of ['--observer', '--ast-plugin', '--cli']) {
      const r = run({ [flag]: path.join(dir, 'absent') });
      assert.equal(r.code, 4, `${flag}: ${r.err}`);
      assert.match(r.err, /is not at/);
    }
    // A verifier without its key is half of the older measurement.
    assert.equal(run({ '--verifier': there }).code, 4);
    assert.equal(run({ '--no-such-flag': 'x' }).code, 4);
    assert.equal(existsSync(out), false);
    // Complete arguments get as far as the library, which is not in this --lab.
    assert.equal(run({}).code, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a file that exists and is not the plugin is exit 4, before anything is written', { skip: process.platform === 'win32' ? 'the stand-in compiler is a shell script' : false }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ablation-plugin-'));
  try {
    const at = (...p) => path.join(dir, ...p);
    cpSync(path.join(REPRO, 'cases', 'erasure'), at('lab', 'fixtures', 'erasure'), { recursive: true });
    cpSync(path.join(REPRO, 'lib', 'oracle'), at('lab', 'scripts', 'lib'), { recursive: true });
    for (const f of ['cli', 'observer', 'ast']) writeFileSync(at(f), '');
    mkdirSync(at('bin'));
    symlinkSync(process.execPath, at('bin', 'node'));
    const run = (...more) => {
      const r = spawnSync(process.execPath, [RUNNER, '--lab', at('lab'), '--out', at('out'), '--observer', at('observer'),
        '--ast-plugin', at('ast'), '--cli', at('cli'), ...more], { encoding: 'utf8', env: { PATH: at('bin') } });
      return { code: r.status, err: r.stderr };
    };
    const none = run();
    assert.equal(none.code, 3, none.err);
    assert.match(none.err, /clang-18 does not run here/);

    // Takes any plugin and exits 0, as the real one does for a plugin that
    // declines to install. Given the observer, it writes a log that observed a loss.
    const clang = (script) => {
      writeFileSync(at('bin', 'clang-18'), `#!/bin/sh\n${script}\nexit 0\n`);
      chmodSync(at('bin', 'clang-18'), 0o755);
    };
    clang('');
    let r = run();
    assert.equal(r.code, 4, r.err);
    assert.match(r.err, /--observer: .* answered VERIFICATION_INCOMPLETE instead of DETECTED/);

    const log = ['HANDSHAKE\\tx\\tm\\tsubject\\tcontrol\\t\\tstandard', 'SUBJECTRES\\t1\\tm\\tsubject\\tsubject\\tresolved',
      'SUBJECTRES\\t1\\tm\\tcontrol\\tcontrol\\tresolved',
      ...['subject', 'control'].map((role) => `SUMMARY\\t${role}\\t1\\t${role}\\t0\\t7\\tDSEPass\\tp\\tp\\t1\\t${role === 'subject' ? 'ABSENT\\t1\\t1' : 'PRESENT\\t1\\t0'}\\t0\\t1\\talive\\t0\\t\\t1`)].join('\\n');
    clang(`[ -n "$OBS_OUT" ] && printf '${log}\\n' > "$OBS_OUT"`);
    r = run();
    assert.equal(r.code, 4, r.err);
    assert.match(r.err, /--ast-plugin: .* answered VERIFICATION_INCOMPLETE instead of NOT_DETECTED/);
    assert.equal(existsSync(at('out')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a name that no fixture has is exit 4, also beside one that is there', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ablation-names-'));
  try {
    const at = (...p) => path.join(dir, ...p);
    cpSync(path.join(REPRO, 'cases'), at('lab', 'fixtures'), { recursive: true });
    cpSync(path.join(REPRO, 'lib', 'oracle'), at('lab', 'scripts', 'lib'), { recursive: true });
    writeFileSync(at('there'), '');
    for (const [flag, value, says] of [
      ['--fixtures', 'erasure,erasrue', /--fixtures: no fixture has erasrue;/],
      ['--opts', '-O2,-O9', /--opts: no fixture has -O9;/],
      ['--compilers', 'clang-81', /--compilers: no fixture has clang-81;/],
    ]) {
      const r = spawnSync(process.execPath, [RUNNER, '--lab', at('lab'), '--out', at('out'), '--observer', at('there'),
        '--ast-plugin', at('there'), '--cli', at('there'), flag, value], { encoding: 'utf8' });
      assert.equal(r.status, 4, `${flag}: ${r.stderr}`);
      assert.match(r.stderr, says);
    }
    assert.equal(existsSync(at('out')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
