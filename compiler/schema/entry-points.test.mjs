// A command reached through a link has to do what it does when it is started by its
// own name. When it compared the typed path with its own, it did nothing and
// exited 0, which from a check is "clean".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const at = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));

const COMMANDS = [
  'driver/tools/derive-fallback-table.mjs',
  'envelope/adapt-ir-checkpoints.mjs', 'envelope/derive-frontier-sidecar.mjs', 'envelope/envelope-pipeline.mjs',
  'envelope/fragility.mjs', 'envelope/frontier-match.mjs',
  'schema/emit-observation.mjs', 'schema/validate-observation.mjs',
];

test('a command started through a symlink answers like the command itself', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'vg-entry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const command of COMMANDS) {
    const link = join(dir, 'linked.mjs');
    try {
      symlinkSync(at(command), link, 'file');
    } catch (err) {
      if (err.code === 'EPERM') { t.skip('this host does not let this user make a symlink'); return; }
      throw err;
    }
    // Refused by every one of them, so the run is short and is never exit 0.
    const start = (path) => spawnSync(process.execPath, [path, '--no-such-option', 'no/such/file'], { cwd: dir, encoding: 'utf8' });
    const direct = start(at(command));
    const linked = start(link);
    assert.notEqual(direct.status, 0, `${command} accepts the line, so this test shows nothing`);
    assert.equal(linked.status, direct.status, `${command}: ${linked.stderr}`);
    rmSync(link);
  }
});
