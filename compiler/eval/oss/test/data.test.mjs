/**
 * The tracked recipe, the tracked results and the README, held against one
 * another. No compiler is used: what clang-18 did is recorded, and these are the
 * checks that the record is whole, still belongs to this recipe, and says what
 * the README says it says.
 *
 * Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { absolutePathHits } from '../../repair-loop/lib/provenance.mjs';
import { brokenGates } from '../lib/observe.mjs';
import { deadWipeForm, expand, loadProjects, problemsIn, recipeDigests } from '../lib/projects.mjs';
import { countsOf, fallsIn, recordProblems, renderFalls, renderHeadline, renderTable, renderWithout } from '../lib/record.mjs';

const LANE = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONTROLS = join(LANE, 'controls');
const ELEVEN = ['libsodium', 'libgcrypt', 'openssl', 'openssh', 'krb5', 'tor', 'openvpn', 'tarsnap', 'cryptopp', 'nss', 'bitcoin'];

const doc = loadProjects(join(LANE, 'projects.json'));
const record = JSON.parse(readFileSync(join(LANE, 'data', 'observed.json'), 'utf8'));
const readme = readFileSync(join(LANE, 'README.md'), 'utf8').replace(/\r\n/g, '\n');

test('the list is the eleven projects, and every control of ours is a file in controls/', () => {
  assert.deepEqual(doc.projects.map((p) => p.id), ELEVEN);
  const ours = doc.projects.filter((p) => p.control.origin === 'ours');
  assert.deepEqual(ours.map((p) => p.id), ['tarsnap']);
  for (const p of ours) {
    assert.ok(existsSync(join(CONTROLS, p.control.source)));
    assert.match(readFileSync(join(CONTROLS, p.control.source), 'utf8'), new RegExp(`^${p.control.function}\\(void\\)$`, 'm'));
  }
  for (const f of readdirSync(CONTROLS)) {
    assert.match(readFileSync(join(CONTROLS, f), 'utf8'), /Written for this repository\. NOT part of any observed project\./, f);
  }
});

test('the check on the list is able to fail', () => {
  const broken = (change) => {
    const d = structuredClone(doc);
    change(d.projects[0], d);
    return problemsIn(d).join('\n');
  };
  assert.equal(broken(() => {}), '');
  // Spelled in pieces: a tracked file may not hold one, and this is one.
  const home = ['', 'root', 'x'].join('/');
  assert.match(broken((p) => { p.compile.argv.splice(1, 0, `-I${home}`); }), /absolute path of one machine/);
  assert.match(broken((p) => { p.configure[0].cwd = '/opt/x'; }), /absolute path outside \/usr: \/opt\/x/);
  assert.match(broken((p) => { p.compile.argv.splice(1, 0, '-DDIR="/srv/y"'); }), /absolute path outside \/usr: \/srv\/y/);
  assert.match(broken((p) => { p.compile.cwd = '${HOME}/x'; }), /unknown placeholder HOME/);
  assert.match(broken((p) => { p.commit = p.commit.slice(0, 12); }), /not a full object name/);
  assert.match(broken((p) => { delete p.unitSha256; }), /unitSha256/);
  assert.match(broken((p) => { p.control.function = p.subject.function; }), /its own control/);
  assert.match(broken((p) => { p.control.origin = 'ours'; }), /control\.source/);
  assert.match(broken((p) => { p.control.source = 'pointer-wipe-control.c'; }), /control\.source/);
  assert.match(broken((p) => { p.effect = { base: false, symbols: [], pointers: [], asm: null }; }), /counts nothing/);
  assert.match(broken((p) => { p.needs = ['nothing']; }), /not declared/);
  assert.match(broken((p) => { p.compile.unitArg = 'crypto_box/crypto_box.c'; }), /and the pinned unit is src\/libsodium\/crypto_box\/crypto_box_easy\.c/);
  assert.match(broken((p) => { p.subject.display = 'crypto_box'; }), /not a name of crypto_box_detached/);
  assert.match(broken((p, d) => { d.projects.at(-1).subject.display = 'Strengthen'; }), /not a name of _ZN12/);
  assert.match(broken((p) => { p.subject.wipes = []; }), /names no wipe/);
  assert.match(broken((p) => { delete p.control.wipes[0].line; }), /needs a line/);
  assert.match(broken((p) => { p.subject.wipes[0].file = '../x.h'; }), /needs a line/);
  for (const [arg, why] of [
    ['-fpass-plugin=x.so', /already loads a plugin/], ['-fplugin=x.so', /already loads a plugin/],
    ['@args', /response file/], ['@/opt/args', /response file/],
    ['-I/usr/../opt/x', /outside the tree/], ['-I../../../../opt/x', /outside the tree/], ['-I${SRC}/../../elsewhere', /outside the tree/],
    ['-I~/x', /outside the tree/], ['-isystem/opt/x', /form this list does not take/], ['-iquote/opt/x', /form this list does not take/],
    ['-B/srv/x', /form this list does not take/], ['-include/opt/x.h', /form this list does not take/], ['--config=/opt/c', /form this list does not take/],
    ['-Wl,-rpath,/opt/x', /form this list does not take/], ['-DDIR="/usr/../opt"', /absolute path outside/],
  ]) assert.match(broken((p) => { p.compile.argv.splice(1, 0, arg); }), why, arg);
  assert.match(broken((p) => { p.configure[0].argv.push('--prefix=../../x/../../../y'); }), /outside the tree/);
  assert.match(broken((p) => { p.configure[0].argv.push('~/x'); }), /outside the tree/);
  assert.match(broken((p, d) => { d.projects.push(p); }), /share an id/);
  assert.throws(() => expand('${NAME}', {}), /no value for/);
});

test('the results are those eleven, from this recipe, at these pins', () => {
  assert.deepEqual(record.projects.map((p) => p.id), ELEVEN);
  for (const r of record.projects) {
    const p = doc.projects.find((x) => x.id === r.id);
    assert.deepEqual([r.commit, r.unit, r.unitSha256], [p.commit, p.unit, p.unitSha256], r.id);
    assert.deepEqual([r.subject.function, r.control.function, r.control.origin], [p.subject.function, p.control.function, p.control.origin], r.id);
    assert.equal(r.deadWipe.form, deadWipeForm(p), r.id);
  }
  assert.deepEqual(recordProblems(record), []);
  assert.deepEqual(record.recipe, recipeDigests(doc, CONTROLS),
    'projects.json or a control source changed after the results were recorded; run run-oss.mjs --record again');
});

test('every recorded reading passed its own gates, and the gates are able to fail', () => {
  for (const r of record.projects) assert.deepEqual(brokenGates(r), [], r.id);
  const broken = (change) => { const r = structuredClone(record.projects[0]); change(r); return brokenGates(r).length; };
  assert.equal(broken((r) => { r.control.state = 'LOST'; }), 1);
  assert.equal(broken((r) => { r.control.state = 'NOT_OBSERVED'; }), 1);
  assert.equal(broken((r) => { r.deadWipe.dead.state = 'PRESENT'; }), 1);
  assert.equal(broken((r) => { r.deadWipe.kept.state = 'LOST'; }), 1);
  assert.equal(broken((r) => { r.object.identicalWithObserver = false; }), 1);
  assert.equal(broken((r) => { r.object.changesWithoutPasses = false; }), 1);
  assert.equal(broken((r) => { r.subject.counted = null; }), 1);
  assert.equal(broken((r) => { r.subject.counted = {}; }), 1);
  assert.equal(broken((r) => { r.subject.state = 'LOST'; }), 0, 'a LOST subject is a finding, not a broken measurement');
  assert.equal(broken((r) => { r.subject.state = 'ABSENT'; }), 1);
  assert.equal(broken((r) => { r.subject.without.uncounted = ['buf_clear']; }), 1);
  assert.equal(broken((r) => { r.subject.without.counted = null; }), 1);
  assert.equal(broken((r) => { r.subject.without.count = 1; }), 1);
  assert.equal(broken((r) => { r.subject.without.history = r.subject.history; }), 1);
  assert.equal(broken((r) => { r.control.without = { ...r.control.without, count: 1, counted: { memset: 1 } }; }), 1, 'a control that is PRESENT without its wipe');
});

test('the counts are recomputed, and the last history line of each reading is its state', () => {
  assert.deepEqual(record.counts, countsOf(record.projects));
  for (const r of record.projects) {
    for (const x of [r.subject, r.control]) {
      assert.ok(x.history.at(-1).endsWith(`: ${x.count} ${x.state}`), `${r.id} ${x.function}`);
    }
  }
});

test('every fall of a count that left some calls is explained, and nothing else is', () => {
  for (const r of record.projects) {
    const p = doc.projects.find((x) => x.id === r.id);
    for (const role of ['subject', 'control']) {
      assert.equal(fallsIn(r[role].history).length > 0, typeof p[role].fall === 'string', `${r.id} ${role}`);
    }
  }
  assert.deepEqual(fallsIn(['before P: 0 ABSENT', 'after Q: 3 PRESENT', 'after R: 2 PRESENT', 'after S: 0 LOST']), [{ pass: 'R', from: 3, to: 2 }]);
});

test('nothing tracked here names a machine', () => {
  for (const f of ['projects.json', 'data/observed.json', 'README.md']) {
    assert.deepEqual(absolutePathHits(readFileSync(join(LANE, f), 'utf8')), [], f);
  }
});

test('the README\'s date, sentence and table are the record\'s', () => {
  assert.ok(readme.includes(`## Results, ${record.date}\n`), `the results are of ${record.date}`);
  assert.ok(readme.includes(renderHeadline(record)), `the README should say:\n${renderHeadline(record)}`);
  for (const text of [renderTable(record, doc), renderWithout(record, doc), renderFalls(record, doc)]) {
    assert.ok(readme.includes(text), `the README should hold:\n${text}`);
  }
  assert.ok(readme.includes(record.toolchain.compiler));
  assert.ok(readme.includes(`${record.counts.absentAtFirst} of the ${2 * record.counts.projects} functions read ABSENT at first`));
  assert.ok(readme.includes(`${record.counts.presentWithoutWipes} of the ${2 * record.counts.projects} functions still read PRESENT`));
  assert.ok(readme.includes(`${record.counts.fell} of the ${2 * record.counts.projects} functions had fewer`));
});
