/**
 * The same runner with clang-18 and the real observer, and our three dead wipes
 * under the eleven recorded compile lines.
 *
 * The second half needs no checkout of anything: those sources include nothing,
 * so a runner that has clang-18 and the built plugin measures again, for each
 * project, whether this reader can say LOST under that project's flags. What it
 * cannot measure without the source is the projects themselves.
 *
 * Like the observer's own test-object suite, whose harness this uses, a missing
 * compiler or plugin is a failure unless VG_OBS_COMPILE_ALLOW_SKIP=1.
 *
 * Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { gate, PLUGIN, requireToolchain } from '../../../pass-instrumentation/observer/test-object/harness.mjs';
import { readDeadWipe } from '../lib/observe.mjs';
import { loadProjects } from '../lib/projects.mjs';
import { LANE, lastWipe, makeTiny, runOss } from '../test/tiny.mjs';

const lab = mkdtempSync(join(tmpdir(), 'oss-object-'));
test.after(() => rmSync(lab, { recursive: true, force: true }));

const doc = loadProjects(join(LANE, 'projects.json'));
const recorded = JSON.parse(readFileSync(join(LANE, 'data', 'observed.json'), 'utf8'));

test('tiny: a kept wipe reads PRESENT, a dead one LOST at DSEPass, and a second run agrees', { skip: gate('tiny') }, () => {
  requireToolchain('tiny');
  const t = makeTiny(join(lab, 'tiny'), { more: true });
  const w = runOss(t, { observer: PLUGIN, args: ['--record'] });
  assert.equal(w.status, 0, w.err + w.out);
  const [keeps, forgets, borrows] = JSON.parse(readFileSync(t.observed, 'utf8')).projects;
  assert.deepEqual([keeps.subject.state, keeps.subject.count, keeps.subject.without.state], ['PRESENT', 1, 'ABSENT']);
  assert.deepEqual([forgets.subject.state, forgets.subject.firstLossPass], ['LOST', 'DSEPass']);
  for (const x of [borrows.subject, borrows.control]) {
    assert.deepEqual([x.state, x.counted, x.without.count], ['PRESENT', { '*insecure_memzero_ptr': 1 }, 0]);
  }
  const r = runOss(t, { observer: PLUGIN });
  assert.equal(r.status, 0, r.err + r.out);
});

test('tiny: a wipe the list misspells is not measured, and one deleted beside a memset that stays is seen', { skip: gate('tiny') }, () => {
  requireToolchain('tiny');
  const t = makeTiny(join(lab, 'blind'));
  t.doc.projects[0].effect.symbols = ['tiny_wipX'];
  t.doc.projects[1].subject = { function: 'tiny_both', display: 'tiny_both', wipes: [lastWipe('tiny_both')] };
  t.save(t.doc);
  const r = runOss(t, { observer: PLUGIN, args: ['--record'] });
  assert.equal(r.status, 3, r.err + r.out);
  assert.match(r.out, /tiny_handle also loses tiny_wipe with its wipes, and that is not counted/);
  assert.match(r.out, /^forgets +subject PRESENT \(1, 1 without its wipes: NO WIPE LEFT; fell from 2 to 1 at DSEPass\)/m);
});

for (const project of doc.projects) {
  const name = `our dead wipe under the line of ${project.id}`;
  test(`${name}: LOST, with the kept one PRESENT, as recorded`, { skip: gate(name) }, async () => {
    requireToolchain(name);
    const dir = join(lab, project.id);
    const { reading } = await readDeadWipe({
      doc, project, plugin: PLUGIN, controlsDir: join(LANE, 'controls'), out: join(dir, 'observe'),
      vars: { SRC: join(dir, 'src'), BUILD: join(dir, 'build'), DEPS: join(dir, 'deps') },
    });
    assert.equal(reading.dead.state, 'LOST');
    assert.equal(reading.kept.state, 'PRESENT');
    assert.deepEqual(reading, recorded.projects.find((p) => p.id === project.id).deadWipe);
  });
}
