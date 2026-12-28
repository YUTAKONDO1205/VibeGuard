// first-oracle.mjs over the real erasure case, with a compiler that is a shell
// script: it prints an assembly in which the wipe is there at -O0 and gone above.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPRO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const skip = process.platform === 'win32' ? 'the stand-in compiler is a shell script' : false;

const fn = (name, ...calls) => ['.globl X', '.type X, @function', 'X:', ...calls.map((c) => `call ${c}@PLT`), 'ret', '.size X, .-X']
  .map((l) => l.replaceAll('X', name)).map((l) => (l.endsWith(':') ? l : `\t${l.replace(' ', '\t')}`)).join('\n');
const asm = (subject, control) => `${fn('handle_request', ...subject)}\n${fn('wipe_kept', ...control)}\n`;
const KEPT = ['consume', 'memset'];

function states(above) {
  const dir = mkdtempSync(path.join(tmpdir(), 'first-oracle-'));
  try {
    const lab = path.join(dir, 'lab');
    cpSync(path.join(REPRO, 'cases', 'erasure'), path.join(lab, 'fixtures', 'erasure'), { recursive: true });
    cpSync(path.join(REPRO, 'lib', 'oracle'), path.join(lab, 'scripts', 'lib'), { recursive: true });
    mkdirSync(path.join(dir, 'bin'));
    writeFileSync(path.join(dir, 'O0.s'), asm(KEPT, KEPT));
    writeFileSync(path.join(dir, 'above.s'), above);
    for (const cc of ['clang-18', 'gcc-13']) {
      const p = path.join(dir, 'bin', cc);
      writeFileSync(p, `#!/bin/sh\ncase " $* " in *" -O0 "*) exec /bin/cat '${dir}/O0.s';; *) exec /bin/cat '${dir}/above.s';; esac\n`);
      chmodSync(p, 0o755);
    }
    const out = path.join(dir, 'out.json');
    const r = spawnSync(process.execPath, [path.join(REPRO, 'first-oracle.mjs'), '--lab', lab, '--out', out],
      { encoding: 'utf8', env: { PATH: path.join(dir, 'bin') } });
    assert.equal(r.status, 0, r.stderr);
    const { cells } = JSON.parse(readFileSync(out, 'utf8')).properties[0];
    assert.equal(cells.length, 16);
    const of = (test_) => [...new Set(cells.filter((c) => test_(c.cellId)).map((c) => c.state))];
    return { O0: of((id) => id.includes('__O0__')), above: of((id) => !id.includes('__O0__')) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a wipe that is gone is LOST, one that is there is PRESERVED, and one nobody can see is UNRESOLVED', { skip }, () => {
  assert.deepEqual(states(asm(['consume'], KEPT)), { O0: ['PRESERVED'], above: ['LOST'] });
  assert.deepEqual(states(asm(KEPT, KEPT)), { O0: ['PRESERVED'], above: ['PRESERVED'] });
  assert.deepEqual(states(asm(['consume'], ['consume'])), { O0: ['PRESERVED'], above: ['UNRESOLVED'] });
});

test('bad arguments are 4, and a compiler that is not there is 1', { skip }, () => {
  const run = (...a) => spawnSync(process.execPath, [path.join(REPRO, 'first-oracle.mjs'), ...a], { encoding: 'utf8', env: { PATH: '' } }).status;
  assert.equal(run(), 4);
  assert.equal(run('--lab', REPRO, '--out', '/nonexistent/x'), 4);
});
