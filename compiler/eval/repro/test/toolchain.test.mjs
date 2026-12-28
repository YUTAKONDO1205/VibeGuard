import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { probeTools, readOs, toolchainDifferences, which } from '../lib/toolchain.mjs';

const recorded = () => ({
  os: { id: 'ubuntu', version: '24.04', arch: 'x64' },
  tools: { 'clang-18': { version: '18.1.3', banner: 'Ubuntu clang version 18.1.3 (1ubuntu1)' }, checksec: { version: '2.6.0', banner: '' } },
});

test('the same versions are the same toolchain, whatever the banner says', () => {
  const here = recorded();
  here.tools['clang-18'].banner = 'Ubuntu clang version 18.1.3 (1ubuntu1.1)';
  assert.deepEqual(toolchainDifferences(recorded(), here), []);
});

test('another tool version, or another system release, is named', () => {
  const here = recorded();
  here.tools['clang-18'].version = '18.1.8';
  here.os.version = '26.04';
  assert.deepEqual(toolchainDifferences(recorded(), here),
    ['os version: recorded 24.04, here 26.04', 'clang-18: recorded 18.1.3, here 18.1.8']);
});

test('a tool the recorded file does not name is not the same tool', () => {
  const file = recorded();
  delete file.tools['clang-18'];
  assert.deepEqual(toolchainDifferences(file, recorded()), ['clang-18: recorded nothing, here 18.1.3']);
});

test('an absent tool is left to the parts that need it', () => {
  const here = recorded();
  here.tools.checksec = null;
  assert.deepEqual(toolchainDifferences(recorded(), here), []);
});

test('a tool is looked for on PATH, and not found when it is not there', { skip: process.platform === 'win32' }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'repro-tools-'));
  try {
    const env = { PATH: `${dir}:/usr/bin:/bin` };
    assert.equal(which('clang-18', { PATH: dir }), null);
    writeFileSync(path.join(dir, 'clang-18'), '#!/bin/sh\necho "Ubuntu clang version 18.1.3 (1ubuntu1)"\n', { mode: 0o755 });
    // Not executable: a shell would not run it, so it is not there.
    writeFileSync(path.join(dir, 'checksec'), '', { mode: 0o644 });
    const t = probeTools(['clang-18', 'checksec'], { env: { PATH: dir } });
    assert.equal(t['clang-18'].version, '18.1.3');
    assert.equal(t.checksec, null);
    assert.equal(probeTools(['clang-18'], { env })['clang-18'].path, path.join(dir, 'clang-18'));
    writeFileSync(path.join(dir, 'clang-18'), '#!/bin/sh\necho "cannot open shared object file" >&2\nexit 127\n', { mode: 0o755 });
    assert.equal(probeTools(['clang-18'], { env: { PATH: dir } })['clang-18'], null, 'a tool that does not start');
    // One whose version nobody compares has to start as well. scan-build-18 has
    // no --version, and says so with exit 1.
    const scanBuild = (script) => {
      writeFileSync(path.join(dir, 'scan-build-18'), script, { mode: 0o755 });
      return probeTools(['scan-build-18'], { env: { PATH: dir } })['scan-build-18'];
    };
    assert.equal(scanBuild('#!/bin/sh\nexit 1\n').version, 'not compared');
    assert.equal(scanBuild('#!/no/such/interpreter\n'), null);
    assert.equal(scanBuild('#!/bin/sh\nexit 127\n'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the system release is read from os-release, and says unknown when it cannot be', () => {
  assert.deepEqual(readOs('/nonexistent/os-release', 'x64'), { id: 'unknown', version: 'unknown', arch: 'x64' });
});
