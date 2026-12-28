/**
 * run-oss.mjs from end to end over two checkouts of cases/tiny, with
 * stub-clang.mjs in place of the compiler and the observer.
 *
 * What is under test is what the runner decides: which source it accepts, when
 * two results are equal, and that nothing it did not measure is called equal.
 * The stand-in is a shell script named clang-18 on PATH, so on Windows every
 * case is skipped, by name.
 *
 * Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).
 */
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deflateSync } from 'node:zlib';

import { absolutePathHits } from '../../repair-loop/lib/provenance.mjs';
import { countsOf } from '../lib/record.mjs';
import { git, LANE, lastWipe, makeTiny, runOss } from './tiny.mjs';

const skip = process.platform === 'win32' ? 'a shell script cannot stand in for clang-18 on Windows' : false;
const root = mkdtempSync(join(tmpdir(), 'oss-run-'));
test.after(() => rmSync(root, { recursive: true, force: true }));

const observer = join(root, 'observer.so');
writeFileSync(observer, 'not a plugin; stub-clang.mjs does not load it\n');

let bins = 0;
/** PATH with the stand-in first. The runner passes no STUB_* on, so the script carries them. */
function stubPath(vars = {}) {
  const bin = join(root, `bin-${bins++}`);
  mkdirSync(bin);
  const sets = Object.entries(vars).map(([k, v]) => `${k}='${v}' `).join('');
  for (const c of ['clang-18', 'clang++-18']) {
    writeFileSync(join(bin, c), `#!/bin/sh\n${sets}exec '${process.execPath}' '${join(LANE, 'test', 'stub-clang.mjs')}' "$@"\n`);
    chmodSync(join(bin, c), 0o755);
  }
  return { PATH: `${bin}:${process.env.PATH}` };
}
const plain = skip ? null : stubPath();

let labs = 0;
const lab = (options) => makeTiny(join(root, `lab-${labs++}`), options);
const record = (t) => {
  const r = runOss(t, { observer, env: plain, args: ['--record'] });
  assert.equal(r.status, 0, r.err + r.out);
  return t;
};
/** A lab with a record already made. */
const recorded = (options) => record(lab(options));
const go = (t, o = {}) => runOss(t, { observer, env: plain, ...o });
const recordOf = (t) => JSON.parse(readFileSync(t.observed, 'utf8'));
const statuses = (r) => Object.fromEntries([...r.out.matchAll(/^(keeps|forgets|borrows) +([A-Z_]+)$/gm)].map((m) => [m[1], m[2]]));

test('a run equals its own record, and the record says a LOST subject is LOST', { skip }, () => {
  const t = recorded();
  const rec = recordOf(t);
  assert.deepEqual(rec.projects.map((p) => [p.id, p.subject.state, p.control.state, p.deadWipe.dead.state]),
    [['keeps', 'PRESENT', 'PRESENT', 'LOST'], ['forgets', 'LOST', 'PRESENT', 'LOST']]);
  assert.equal(rec.projects[1].subject.firstLossPass, 'DSEPass');
  assert.deepEqual(rec.projects.map((p) => p.subject.counted), [{ tiny_wipe: 1 }, {}]);
  assert.deepEqual(rec.projects.map((p) => p.subject.without), [0, 1].map(() => (
    { state: 'ABSENT', count: 0, history: ['before FirstPass: 0 ABSENT'], counted: {}, uncounted: [] })));
  assert.deepEqual(rec.counts, {
    projects: 2, subjectPresent: 1, subjectLost: 1, subjectWipeLeft: 1, controlPresent: 2, controlOurs: 0, deadWipeLost: 2, objectIdentical: 2,
    absentAtFirst: 0, presentWithoutWipes: 0, fell: 0,
  });
  assert.deepEqual(absolutePathHits(JSON.stringify(rec)), []);
  assert.ok(!JSON.stringify(rec).includes(root), 'the record names the directory it was made in');

  const r = go(t);
  assert.equal(r.status, 0, r.err + r.out);
  assert.deepEqual(statuses(r), { keeps: 'EQUAL', forgets: 'EQUAL' });
});

test('one changed verdict in the record: exit 2, and the field is named', { skip }, () => {
  const t = recorded();
  const rec = recordOf(t);
  rec.projects[1].subject.state = 'PRESENT';
  rec.counts = countsOf(rec.projects);
  writeFileSync(t.observed, JSON.stringify(rec));
  const r = go(t);
  assert.equal(r.status, 2, r.err + r.out);
  assert.deepEqual(statuses(r), { keeps: 'EQUAL', forgets: 'DIFFERS' });
  assert.match(r.out, /subject\.state: "PRESENT" -> "LOST"/);
});

test('a project missing from --src is not equal: exit 3', { skip }, () => {
  const t = recorded();
  rmSync(join(t.src, 'forgets'), { recursive: true });
  const r = go(t);
  assert.equal(r.status, 3, r.err + r.out);
  assert.deepEqual(statuses(r), { keeps: 'EQUAL', forgets: 'NOT_MEASURED' });
});

test('a project the record does not hold is not equal: exit 3', { skip }, () => {
  const t = recorded();
  const rec = recordOf(t);
  rec.projects.pop();
  rec.counts = countsOf(rec.projects);
  writeFileSync(t.observed, JSON.stringify(rec));
  const r = go(t);
  assert.equal(r.status, 3, r.err + r.out);
  assert.equal(statuses(r).forgets, 'NOT_RECORDED');
});

test('one byte more in the pinned unit, or another commit: exit 4 and nothing is built', { skip }, () => {
  const t = recorded();
  appendFileSync(join(t.src, 'keeps', 'tiny.c'), '\n');
  const a = go(t);
  assert.equal(a.status, 4, a.err + a.out);
  assert.match(a.err, /keeps: tiny\.c is [0-9a-f]{64}, pinned/);
  assert.ok(!existsSync(a.build));

  git(join(t.src, 'keeps'), 'checkout', '-q', '--', 'tiny.c');
  git(join(t.src, 'keeps'), 'commit', '-q', '--allow-empty', '-m', 'later');
  const b = go(t);
  assert.equal(b.status, 4, b.err + b.out);
  assert.match(b.err, /keeps: at [0-9a-f]{40}, pinned/);
});

test('a directory that is only inside some checkout is not the pinned one: exit 4', { skip }, () => {
  const t = recorded();
  rmSync(join(t.src, 'keeps', '.git'), { recursive: true });
  git(t.src, 'init', '-q');
  git(t.src, 'commit', '-q', '--allow-empty', '-m', 'outer');
  const r = go(t, { args: ['--only', 'keeps'] });
  assert.equal(r.status, 4, r.err + r.out);
  assert.match(r.err, /not the root of a checkout/);
});

test('a tag that names another commit: exit 4; a checkout without the tag says so', { skip }, () => {
  const t = lab();
  t.doc.projects[0].tag = 'v1';
  t.save(t.doc);
  const keeps = join(t.src, 'keeps');
  const none = go(t, { args: ['--record'] });
  assert.equal(none.status, 0, none.err + none.out);
  assert.match(none.out, /^keeps: the checkout has no tag v1; only its commit was checked$/m);
  git(keeps, 'tag', 'v1');
  const right = go(t);
  assert.equal(right.status, 0, right.err + right.out);
  assert.doesNotMatch(right.out, /keeps: the checkout has no tag/);
  git(keeps, 'commit', '-q', '--allow-empty', '-m', 'later');
  git(keeps, 'tag', '-f', 'v1');
  git(keeps, 'checkout', '-q', t.doc.projects[0].commit);
  const r = go(t);
  assert.equal(r.status, 4, r.err + r.out);
  assert.match(r.err, /keeps: the tag v1 is [0-9a-f]{40}, pinned/);
});

test('what git said is in the refusal', { skip }, () => {
  const t = recorded();
  writeFileSync(join(t.src, 'keeps', '.git', 'HEAD'), 'ref: refs/heads/nothing\n');
  const r = go(t, { args: ['--only', 'keeps'] });
  assert.equal(r.status, 4, r.err + r.out);
  assert.match(r.err, /cannot name the commit of the checkout: fatal:/);
});

test('what is built is the commit, not what lies in the checkout around it', { skip }, () => {
  const t = recorded();
  writeFileSync(join(t.src, 'keeps', 'configure.sh'), 'exit 1\n');
  const r = go(t, { args: ['--only', 'keeps'] });
  assert.equal(r.status, 0, r.err + r.out);
  assert.equal(readFileSync(join(t.src, 'keeps', 'configure.sh'), 'utf8'), 'exit 1\n', 'the checkout was written to');
});

test('a header in the object store that is not what its name says does not reach the compiler: exit 3', { skip }, () => {
  const t = recorded();
  const keeps = join(t.src, 'keeps');
  const oid = git(keeps, 'rev-parse', 'HEAD:insecure_memzero.h');
  const object = join(keeps, '.git', 'objects', oid.slice(0, 2), oid.slice(2));
  const body = readFileSync(join(keeps, 'insecure_memzero.h'), 'utf8').replace('(p, n);', '(p, 0);');
  rmSync(object);
  writeFileSync(object, deflateSync(Buffer.from(`blob ${body.length}\0${body}`)));
  const r = go(t, { args: ['--only', 'keeps'] });
  assert.equal(r.status, 3, r.err + r.out);
  assert.match(r.out, /git .*clone.* ended with status/);
});

test('the caller\'s git configuration does not reach the clone: no hook, no line ends changed', { skip }, () => {
  const t = recorded();
  const home = join(t.lab, 'home');
  mkdirSync(join(home, 'hooks'), { recursive: true });
  writeFileSync(join(home, '.gitconfig'), `[core]\n\tautocrlf = true\n\thooksPath = ${home}/hooks\n`);
  writeFileSync(join(home, 'hooks', 'post-checkout'), '#!/bin/sh\necho changed > configure.sh\n');
  chmodSync(join(home, 'hooks', 'post-checkout'), 0o755);
  const r = go(t, { env: { ...plain, HOME: home }, args: ['--only', 'keeps'] });
  assert.equal(r.status, 0, r.err + r.out);
  assert.match(readFileSync(join(r.build, 'keeps', 'src', 'configure.sh'), 'utf8'), /TINY_LEN/);
});

test('a file the caller\'s git filters change on the way out is not the commit\'s: exit 3', { skip }, () => {
  const t = recorded();
  const home = join(t.lab, 'home');
  mkdirSync(home);
  const under = (attributes, config = '') => {
    writeFileSync(join(home, 'attributes'), attributes);
    writeFileSync(join(home, '.gitconfig'), `[core]\n\tattributesFile = ${home}/attributes\n${config}`);
    const r = go(t, { env: { ...plain, HOME: home }, args: ['--only', 'keeps'] });
    assert.equal(r.status, 3, r.err + r.out);
    return r.out;
  };
  // git finds the commit's file again when it reads this one back.
  assert.match(under('insecure_memzero.h text eol=crlf\n'), /insecure_memzero\.h is not the file the commit holds/);
  // The header is written a second after the script, so the index has no doubt about the script.
  assert.match(under('configure.sh filter=more\ninsecure_memzero.h filter=slow\n',
    '[filter "more"]\n\tsmudge = "cat; echo true"\n[filter "slow"]\n\tsmudge = "sleep 1.1; cat"\n'), /the clone holds something else than the pinned commit/);
});

test('--reuse with a header changed since, the commit\'s or a generated one: exit 3', { skip }, () => {
  const t = recorded();
  const { build } = go(t);
  const src = join(build, 'keeps', 'src');
  const again = (f, change) => {
    const was = readFileSync(join(src, f), 'utf8');
    writeFileSync(join(src, f), change(was));
    const r = go(t, { build, args: ['--reuse', '--only', 'keeps'] });
    writeFileSync(join(src, f), was);
    assert.equal(r.status, 3, r.err + r.out);
    return r.out;
  };
  assert.match(again('insecure_memzero.h', (s) => s.replace('(p, n);', '(p, 0);')), /insecure_memzero\.h is not the file the commit holds/);
  assert.match(again('tiny-config.h', () => '#define TINY_LEN 1\n'), /a generated header the unit includes changed/);
  const same = go(t, { build, args: ['--reuse'] });
  assert.equal(same.status, 0, same.err + same.out);
  rmSync(join(build, 'keeps', 'generated.json'));
  assert.match(go(t, { build, args: ['--reuse', '--only', 'keeps'] }).out, /nothing says what its generated headers were/);
});

test('a reader that never says LOST is refused before any project: exit 5', { skip }, () => {
  const t = recorded();
  const r = go(t, { env: stubPath({ STUB_BLIND: '1' }) });
  assert.equal(r.status, 5, r.err + r.out);
  assert.match(r.err, /reads our dead wipe as PRESENT/);

  // Not by what a good observer left in a --build that is used again.
  const { build } = go(t);
  const again = go(t, { build, env: stubPath({ STUB_BLIND: '1' }), args: ['--reuse'] });
  assert.equal(again.status, 5, again.err + again.out);
  const silent = go(t, { build, env: stubPath({ STUB_MUTE: '1' }), args: ['--reuse'] });
  assert.equal(silent.status, 5, silent.err + silent.out);
  assert.match(silent.err, /the observer did not load/);
});

test('blind under one project\'s flags only: that project is not measured, and --record writes nothing', { skip }, () => {
  const t = recorded();
  const env = stubPath({ STUB_BLIND: '-DWHO_keeps' });
  const r = go(t, { env });
  assert.equal(r.status, 3, r.err + r.out);
  assert.deepEqual(statuses(r), { keeps: 'NOT_MEASURED', forgets: 'EQUAL' });
  assert.match(r.out, /our dead wipe reads PRESENT under this project's flags/);

  const before = readFileSync(t.observed, 'utf8');
  const w = go(t, { env, args: ['--record'] });
  assert.equal(w.status, 3, w.err + w.out);
  assert.match(w.err, /nothing recorded/);
  assert.equal(readFileSync(t.observed, 'utf8'), before);
});

test('an observer that changes the object is not a reading: exit 3', { skip }, () => {
  const t = recorded();
  const r = go(t, { env: stubPath({ STUB_INVASIVE: '1' }) });
  assert.equal(r.status, 3, r.err + r.out);
  assert.match(r.out, /the object is not the one an ordinary compile produces/);
});

test('a comparison of objects that the pass pipeline does not change shows nothing: exit 3', { skip }, () => {
  const t = recorded();
  const r = go(t, { env: stubPath({ STUB_NO_PASSES: '1' }) });
  assert.equal(r.status, 3, r.err + r.out);
  assert.match(r.out, /switching the pass pipeline off did not change the object/);
});

test('--record does not write an absolute path: exit 5', { skip }, () => {
  const t = lab();
  // Spelled in pieces: a tracked file may not hold one, and this is one.
  const r = go(t, { env: stubPath({ STUB_CLONE: ['', 'root', 'x'].join('/') }), args: ['--record'] });
  assert.equal(r.status, 5, r.err + r.out);
  assert.match(r.err, /would carry an absolute path/);
  assert.ok(!existsSync(t.observed));
});

test('a count the final IR does not bear out is not a reading: exit 3', { skip }, () => {
  const t = recorded();
  const r = go(t, { env: stubPath({ STUB_MISCOUNT: '1' }) });
  assert.equal(r.status, 3, r.err + r.out);
  assert.deepEqual(statuses(r), { keeps: 'NOT_MEASURED', forgets: 'EQUAL' });
  assert.match(r.out, /the observer counts 1 in tiny_handle and the final IR holds 0/);
});

test('a subject name that resolves to nothing is not measured, not absent: exit 3', { skip }, () => {
  const t = recorded();
  t.doc.projects[0].subject.function = 'tiny_handleX';
  t.save(t.doc);
  t.doc.projects[0].subject.display = 'tiny_handleX';
  t.save(t.doc);
  const r = go(t, { args: ['--only', 'keeps'] });
  assert.equal(r.status, 3, r.err + r.out);
  assert.match(r.out, /a configured name was not observed/);
});

test('a wipe whose name is misspelt or left out is not measured, not ABSENT: exit 3 and no record', { skip }, () => {
  for (const symbols of [['tiny_wipX'], []]) {
    const t = lab();
    t.doc.projects[0].effect.symbols = symbols;
    t.save(t.doc);
    const r = go(t, { args: ['--record'] });
    assert.equal(r.status, 3, r.err + r.out);
    assert.match(r.out, /the subject reads ABSENT/);
    assert.match(r.out, /tiny_handle also loses tiny_wipe with its wipes, and that is not counted/);
    assert.ok(!existsSync(t.observed));
  }
});

test('a wipe that is not counted beside one that is: exit 3', { skip }, () => {
  // Without the check this reads PRESENT 1, and 1 again when tiny_wipe is gone.
  const t = lab();
  const unit = join(t.src, 'keeps', 'tiny.c');
  const text = readFileSync(unit, 'utf8').replace('\ttiny_wipe(secret, sizeof(secret));\n', (m) => `${m}\ttiny_other_wipe(secret);\n`);
  writeFileSync(unit, text);
  t.repin(0);
  const [p] = t.doc.projects;
  p.subject.wipes = [lastWipe('tiny_handle', text), { line: lastWipe('tiny_handle', text).line + 1, call: 'tiny_other_wipe(secret);' }];
  p.control.wipes = [lastWipe('tiny_control', text)];
  t.save(t.doc);
  const r = go(t, { args: ['--record'] });
  assert.equal(r.status, 3, r.err + r.out);
  assert.match(r.out, /tiny_handle also loses tiny_other_wipe with its wipes, and that is not counted/);
});

test('a deleted wipe beside a memset that stays reads PRESENT, and is recorded as no wipe left', { skip }, () => {
  const t = lab();
  t.doc.projects[0].subject = { function: 'tiny_both', display: 'tiny_both', wipes: [lastWipe('tiny_both')] };
  t.save(t.doc);
  const w = go(t, { args: ['--record'] });
  assert.equal(w.status, 0, w.err + w.out);
  assert.match(w.out, /^keeps +subject PRESENT \(1, 1 without its wipes: NO WIPE LEFT; fell from 2 to 1 at DSEPass\)/m);
  const { counts } = recordOf(t);
  assert.deepEqual([counts.subjectPresent, counts.subjectWipeLeft, counts.fell, counts.presentWithoutWipes], [1, 0, 1, 1]);
});

test('a control that would read PRESENT without its wipe is not a control: exit 3', { skip }, () => {
  const t = lab();
  t.doc.projects[0].control = { ...t.doc.projects[0].control, function: 'tiny_both', display: 'tiny_both', wipes: [lastWipe('tiny_both')] };
  t.save(t.doc);
  const r = go(t, { args: ['--record'] });
  assert.equal(r.status, 3, r.err + r.out);
  assert.match(r.out, /the control reads 1 call\(s\) with its wipes and 1 without/);
});

test('a line that does not hold the wipe, or holds one of another function, is not measured: exit 3', { skip }, () => {
  const t = lab();
  const [p] = t.doc.projects;
  p.subject.wipes = [{ ...p.subject.wipes[0], line: p.subject.wipes[0].line + 1 }];
  t.save(t.doc);
  const a = go(t, { args: ['--record'] });
  assert.equal(a.status, 3, a.err + a.out);
  assert.match(a.out, /does not hold `tiny_wipe/);
  p.subject.wipes = p.control.wipes;
  t.save(t.doc);
  const b = go(t, { args: ['--record'] });
  assert.equal(b.status, 3, b.err + b.out);
  assert.match(b.out, /taking the wipes of tiny_handle out changes nothing the observer reads/);
});

test('a dependency and a control of ours: measured, and only with the dependency at its pin', { skip }, () => {
  const t = recorded({ more: true });
  const own = recordOf(t).projects[2];
  assert.deepEqual([own.control.origin, own.control.function, own.control.state, own.control.counted],
    ['ours', 'oss_pointer_wipe_control', 'PRESENT', { '*insecure_memzero_ptr': 1 }]);
  assert.equal(own.deadWipe.form, 'pointer');
  const first = go(t);
  assert.equal(first.status, 0, first.err + first.out);

  // The project was configured against the old dependency; that there is a new one now does not help it.
  t.doc.dependencies[0].configure.push({ cwd: '${SRC}', argv: ['true'] });
  t.save(t.doc);
  rmSync(join(first.build, '_deps', 'dep'), { recursive: true });
  const stale = go(t, { build: first.build, args: ['--reuse', '--only', 'borrows'] });
  assert.equal(stale.status, 3, stale.err + stale.out);
  assert.match(stale.out, /^borrows +NOT MEASURED: the tree in --build was not configured by this recipe/m);

  t.doc.dependencies[0].configure.push({ cwd: '${SRC}', argv: ['false'] });
  t.save(t.doc);
  const failed = go(t);
  assert.equal(failed.status, 3, failed.err + failed.out);
  assert.match(failed.out, /^borrows +NOT MEASURED: `false` ended with status 1/m);

  const dep = join(t.src, 'dep');
  git(dep, 'commit', '-q', '--allow-empty', '-m', 'later');
  const moved = go(t);
  assert.equal(moved.status, 4, moved.err + moved.out);
  assert.match(moved.err, /dep: at [0-9a-f]{40}, pinned/);
  rmSync(dep, { recursive: true });
  const gone = go(t);
  assert.equal(gone.status, 3, gone.err + gone.out);
  assert.match(gone.out, /^borrows +NOT MEASURED: no checkout dep under --src/m);
});

test('another compiler, target or recipe is not comparable even when every reading agrees: exit 3', { skip }, () => {
  const t = recorded();
  for (const banner of [{ STUB_VERSION: 'stub clang version 18, rebuilt' }, { STUB_TARGET: 'aarch64-unknown-linux-gnu' }]) {
    const other = go(t, { env: stubPath(banner) });
    assert.equal(other.status, 3, other.err + other.out);
    assert.deepEqual(statuses(other), { keeps: 'NOT_COMPARABLE', forgets: 'NOT_COMPARABLE' });
  }

  t.doc.projects[0].note = 'a word';
  t.save(t.doc);
  assert.equal(go(t).status, 0, 'a note is not part of the recipe');
  t.doc.projects[0].compile.argv.splice(1, 0, '-g');
  t.save(t.doc);
  const recipe = go(t);
  assert.equal(recipe.status, 3, recipe.err + recipe.out);
  assert.match(recipe.out, /another version of projects\.json/);
});

test('a configure step that fails leaves its project unmeasured and the others alone: exit 3', { skip }, () => {
  const t = recorded();
  t.doc.projects[0].configure = [{ cwd: '${SRC}', argv: ['sh', './no-such-script.sh'] }];
  t.save(t.doc);
  const r = go(t);
  assert.equal(r.status, 3, r.err + r.out);
  assert.equal(statuses(r).keeps, 'NOT_MEASURED');
  assert.match(r.out, /no-such-script\.sh` ended with status/);
});

test('git in a configure step is held to local paths', { skip }, () => {
  const t = lab();
  t.doc.projects[0].configure = [{ cwd: '${SRC}', argv: ['git', 'ls-remote', 'https://nothing.invalid/x'] }];
  t.save(t.doc);
  const r = go(t, { args: ['--record'] });
  assert.equal(r.status, 3, r.err + r.out);
  assert.match(readFileSync(join(r.build, 'keeps', 'configure.log'), 'utf8'), /transport 'https' not allowed/);
});

test('a configure step that rewrites the unit leaves it unmeasured: exit 3', { skip }, () => {
  const t = recorded();
  t.doc.projects[0].configure.push({ cwd: '${SRC}', argv: ['cp', 'tiny-config.h', 'tiny.c'] });
  t.save(t.doc);
  const r = go(t, { args: ['--only', 'keeps'] });
  assert.equal(r.status, 3, r.err + r.out);
  assert.match(r.out, /after configuring: keeps: tiny\.c is/);
});

test('a record that is not one is not compared with: exit 5', { skip }, () => {
  const t = recorded();
  const rec = recordOf(t);
  for (const [change, why] of [
    [(r) => { r.schemaVersion = 'something-else'; }, /schemaVersion is something-else/],
    [(r) => { r.projects.push(r.projects[0]); }, /names a project twice/],
    [(r) => { r.counts.subjectPresent = 2; }, /counts are not those of its projects/],
    [(r) => { delete r.projects[0].subject; }, /is not whole/],
  ]) {
    const bad = structuredClone(rec);
    change(bad);
    writeFileSync(t.observed, JSON.stringify(bad));
    const r = go(t);
    assert.equal(r.status, 5, r.err + r.out);
    assert.match(r.err, why);
  }
});

test('--reuse takes a tree configured by the same recipe, and only that', { skip }, () => {
  const t = recorded();
  const first = go(t);
  assert.equal(go(t, { build: first.build }).status, 3, 'an existing tree is taken without --reuse');
  const again = go(t, { build: first.build, args: ['--reuse'] });
  assert.equal(again.status, 0, again.err + again.out);
  t.doc.projects[0].configure.push({ cwd: '${SRC}', argv: ['true'] });
  t.save(t.doc);
  const r = go(t, { build: first.build, args: ['--reuse', '--only', 'keeps'] });
  assert.equal(r.status, 3, r.err + r.out);
  assert.match(r.out, /was not configured by this recipe/);
});

test('the caller\'s CFLAGS, CPATH and OBS_* do not reach the compiler', { skip }, () => {
  const t = recorded();
  const r = go(t, { env: { ...plain, CFLAGS: '-O0', CPATH: '/nowhere', OBS_EFFECT_SYMBOLS: 'nothing', OBS_EFFECT_ASM: 'x', OBS_MODE: 'other' } });
  assert.equal(r.status, 0, r.err + r.out);
});

test('arguments it cannot act on: exit 4', { skip }, () => {
  const t = recorded();
  for (const [args, why] of [
    [['--only', 'nobody'], /has no nobody/],
    [['--only', 'keeps', '--record'], /needs every project/],
    [['--record', '--reuse'], /freshly configured/],
    [['--build', LANE], /inside the repository/],
    [['--build', join(t.src, 'x')], /inside one another/],
    [['--jobs', '0'], /not a positive number/],
    [['--what'], /unknown option/],
  ]) {
    const r = go(t, { args });
    assert.equal(r.status, 4, `${args}: ${r.err}${r.out}`);
    assert.match(r.err, why);
  }
});

test('a build directory that is inside the repository by another name: exit 4 and nothing is written there', { skip }, () => {
  const t = recorded();
  const before = readdirSync(LANE);
  const link = join(t.lab, 'link');
  symlinkSync(LANE, link);
  const a = go(t, { build: join(link, 'built') });
  assert.equal(a.status, 4, a.err + a.out);
  assert.match(a.err, /--build is inside the repository/);
  const b = go(t, { build: null, env: { ...plain, TMPDIR: LANE } });
  assert.equal(b.status, 4, b.err + b.out);
  assert.match(b.err, /the temporary directory is inside the repository/);
  assert.deepEqual(readdirSync(LANE), before);
});
