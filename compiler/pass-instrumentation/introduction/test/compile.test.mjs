// The flag grammar. Every compilation is part of the measurement, so what may be
// added to one is a list of what is known to be harmless and not of what is not.

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseCompilerFlag } from '../lib/compile.mjs';
import { main as scanMain } from '../cli/intro-scan.mjs';
import { EXIT_INTEGRITY } from '../lib/exit.mjs';
import { captureConsole } from './helpers.mjs';

const ACCEPTED = [
  '-O0', '-O2', '-Os', '-std=c++17', '-fsanitize=address,undefined', '-fno-sanitize=vptr',
  '-fno-omit-frame-pointer', '-ffunction-sections', '-fPIC', '-fno-plt', '-mavx2', '-mretpoline',
  '-DNAME=value with spaces', '-Iinclude',
];

const REFUSED = [
  '-fpass-plugin=x.so', '-fplugin=x.so', '-Xclang', '-load', '-mllvm', '-mllvm=-load=x.so',
  '-Wa,x', '-B/tmp', '-include', '-o', '-flto', '-x', '--config=x.cfg', '-fsanitize=address -fplugin=x',
  '@args', '', 'x.c', '-O2\n-fplugin=x', '-fno-integrated-as',
];

for (const f of ACCEPTED) test(`passed on: ${f}`, () => assert.equal(parseCompilerFlag(f), f));

for (const f of REFUSED) {
  test(`refused: ${JSON.stringify(f)}`, () => assert.throws(() => parseCompilerFlag(f), /not one this tool passes on/));
}

test('the CLI refuses such a flag with exit 4, by whichever option it arrives', () => {
  for (const argv of [
    ['x.c', '--cflag', '-fpass-plugin=x.so'],
    ['x.c', '--opt', '-fpass-plugin=x.so'],
    ['x.c', '--std', 'c++17 -fplugin=x.so'],
    ['x.c', '--cflag'],
  ]) {
    const cap = captureConsole();
    assert.equal(scanMain(argv, cap.out), EXIT_INTEGRITY, argv.join(' '));
    assert.match(cap.stderr, /not one this tool passes on/);
  }
});
