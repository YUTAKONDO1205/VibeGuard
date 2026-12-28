import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { linksUnavailable, makeLink, scratchDir } from './_fixture.mjs';

// A package manager puts a command on the PATH as a link. A command that runs
// `main` only when `process.argv[1]` is its own `import.meta.url` does nothing
// when it is started that way, and exits 0. For a verifier that is a clean
// answer nobody worked out. The commands here call `main` without asking; the
// list is read from the disk, so the next one is held to it as well.

const PACKAGES = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const COMMANDS = ['evidence-verifier', 'evidence-bundle'].flatMap((name) => {
  const bin = join(PACKAGES, name, 'bin');
  return readdirSync(bin).filter((f) => f.endsWith('.mjs')).map((file) => ({ bin, file }));
});

/** Started with an argument it refuses, or a question it answers: never silent. */
const start = (path) => spawnSync(process.execPath, [path, '--root', join(path, 'nowhere'), '--vectors', join(path, 'nowhere')], { encoding: 'utf8' });

test('every command is in the list', () => {
  assert.ok(COMMANDS.length >= 6, COMMANDS.map((c) => c.file).join(', '));
});

for (const kind of ['file', 'dir']) {
  test(`a command started through a link to its ${kind === 'file' ? 'file' : 'directory'} runs`, { skip: linksUnavailable(kind) }, () => {
    const scratch = scratchDir('eca-by-link-');
    try {
      for (const [i, { bin, file }] of COMMANDS.entries()) {
        const at = join(scratch.dir, `${kind}-${i}`);
        makeLink(kind === 'file' ? join(bin, file) : bin, at, kind);
        const linked = start(kind === 'file' ? at : join(at, file));
        assert.match(linked.stdout, /^inputs=0 checked=0 skipped=0$/m, `${file}: ${linked.stderr}`);
        assert.equal(linked.status, 3, `${file}: ${linked.stdout}${linked.stderr}`);
      }
    } finally {
      scratch.dispose();
    }
  });
}
