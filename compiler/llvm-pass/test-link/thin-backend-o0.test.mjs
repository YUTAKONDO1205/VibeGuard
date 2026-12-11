// The IR observer in the one envelope pipeline that has no extension point:
// lld's ThinLTO backend at -O0.
//
// WHAT IS UNDER TEST. Until 2026-12-11 the three envelope cells
// `<subject>+opt=O0+...+lto=thin-backend+...` were declared BROKEN_MEASUREMENT:
// buildThinLTODefaultPipeline returns at -O0 before invoking any extension
// point, so neither checkpoint had anywhere to stand. The observer now takes
// both from the pass-instrumentation callbacks lld still runs there
// (IrCheckpoints.cpp, recordPreOptAtFirstPass / recordPostOptAtPass). Nothing
// else in the repository runs that code: the envelope itself needs an ARM
// sysroot and is run by hand, and every other suite either compiles one unit
// or never loads the plugin. This file links the three cells the way the
// envelope does, through observe-config.sh, and reads what they left.
//
// WHAT A PASS MEANS, per subject:
//   * the link exits 0 and writes a record, and the record names the bitcode
//     OBJECT of the subject (`target.o`). The subject's object is linked first
//     (observe-config.sh), so a module gate that stopped working would leave a
//     record about `main.o` -- the mutation that check exists for;
//   * the observer stepped through the backend (after-pass observations > 0)
//     and its control held;
//   * the backend's first checkpoint reads the effect count the thin-prelink
//     -O0 compile of the same source left in its bitcode, and its last
//     checkpoint reads it again: the -O0 backend has no pass that edits a
//     function body, and at -O0 the thin link imports nothing. That is the same
//     expectation check-envelope.py applies to the full envelope;
//   * the linked executable is byte-identical with and without the plugin. Two
//     plugin-free links must agree, and a perturbed plugin-free link must not,
//     so the identity is a comparison that could have failed.
//
// WHY IT IS NOT IN `../scripts/`. That glob is `run_suite llvm-pass` in ci.yml's
// native-toolchain job, which installs no linker and builds no plugin. This
// directory is named by a step in native-plugins, which has both -- the same
// arrangement as compiler/pass-instrumentation/observer/test-link.
//
// SKIP IS NOT PASS: without clang-18, an lld, bash, python3 and a built plugin
// these cases FAIL. VG_IRCK_LINK_ALLOW_SKIP=1 authorises the skip and names the
// case. The plugin is taken from IRCK_PLUGIN, defaulting to the path the
// llvm-pass README's cmake line builds.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SKIP_ENV = 'VG_IRCK_LINK_ALLOW_SKIP';
const PLUGIN = process.env.IRCK_PLUGIN
  || join(homedir(), 'vg-build', 'llvm-pass', 'libIrCheckpoints.so');
const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPTS = join(HERE, '..', 'scripts');
const TOOLS = join(HERE, '..', 'tools');

const WIPE_SYMS = 'llvm.memset,memset,explicit_bzero,bzero,__memset_chk,memset_s';

// The three subjects of run-envelope.sh's LTO sweep, as its subject_env and
// subject_dir describe them. Copied rather than parsed out of the shell file:
// if the envelope's definitions move, this still tests the observer on these.
const SUBJECTS = Object.freeze([
  {
    name: 'erasure', dir: 'erasure', control: 'wipe_kept',
    env: {
      OBS_EXTRACTOR: 'ir.wipe-effect', OBS_PROPERTY_ID: 'erasure.wipe',
      OBS_TARGET_FN: 'handle_request', OBS_CONTROL_FN: 'wipe_kept',
      OBS_EFFECT_SYMBOLS: WIPE_SYMS, OBS_FIXTURE_REL: 'erasure/target.c',
    },
  },
  {
    name: 'authz-folded', dir: 'authz', control: 'serve_control',
    env: {
      OBS_EXTRACTOR: 'ir.guarded-call', OBS_PROPERTY_ID: 'authz.failclosed',
      OBS_TARGET_FN: 'serve_folded', OBS_CONTROL_FN: 'serve_control',
      OBS_EFFECT_SYMBOLS: 'deny_and_abort', OBS_FIXTURE_REL: 'authz/target.c',
    },
  },
  {
    name: 'ndebug-guard', dir: 'ndebug', control: 'serve_control',
    env: {
      OBS_EXTRACTOR: 'ir.guarded-call', OBS_PROPERTY_ID: 'ndebug.failclosed',
      OBS_TARGET_FN: 'serve_asserted', OBS_CONTROL_FN: 'serve_control',
      OBS_EFFECT_SYMBOLS: 'deny_and_abort', OBS_FIXTURE_REL: 'ndebug/target.c',
    },
  },
]);

const cellId = (subject, lto) =>
  `${subject}+opt=O0+ndebug=0+lto=${lto}+target=host+free=0`;

function run(cmd, args, env = {}) {
  const r = spawnSync(cmd, args, {
    encoding: 'utf8', env: { ...process.env, ...env }, maxBuffer: 32 * 1024 * 1024,
  });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function ok(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  return r.status === 0;
}

let missingNote = null;
function missing() {
  if (missingNote !== null) return missingNote;
  const m = [];
  if (!ok('clang-18', ['--version'])) m.push('clang-18');
  // observe-config.sh links with -fuse-ld=lld; clang-18 finds the lld-18
  // package's ld.lld in its own bin directory. Probed under both names.
  if (!ok('which', ['ld.lld-18']) && !ok('which', ['ld.lld'])) m.push('ld.lld-18 or ld.lld');
  if (!ok('bash', ['--version'])) m.push('bash');
  if (!ok('python3', ['--version'])) m.push('python3');
  if (!existsSync(PLUGIN)) m.push(`${PLUGIN} (build it, or set IRCK_PLUGIN)`);
  missingNote = m.join(', ');
  return missingNote;
}

function gate(caseName) {
  if (missing() === '') return undefined;
  if (process.env[SKIP_ENV] !== '1') return undefined;
  // eslint-disable-next-line no-console
  console.log(`SKIPPED CASE: ${caseName} -- ${missing()} (authorised by ${SKIP_ENV}=1)`);
  return `${caseName}: ${missing()}`;
}

function requireToolchain(caseName) {
  if (missing() === '') return;
  assert.fail(`${caseName}: ${missing()}. This is a failure, not a skip. `
    + `Set ${SKIP_ENV}=1 to authorise skipping it.`);
}

function readKv(path) {
  const kv = {};
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) kv[line.slice(0, i)] = line.slice(i + 1);
  }
  return kv;
}

let measured = null;

/** Fixtures, six cells, the assembled envelope and the plugin-free links: once. */
function measure() {
  if (measured) return measured;
  const lab = mkdtempSync(join(tmpdir(), 'vg-irck-thin-o0-'));
  const failures = [];
  const labEnv = { IRCK_LAB: lab };
  for (const script of [join(TOOLS, 'make-fixtures.sh'), join(SCRIPTS, 'envelope-fixtures.sh')]) {
    const r = run('bash', [script], labEnv);
    if (r.status !== 0) failures.push(`${script}: rc ${r.status}\n${r.stderr.slice(0, 2000)}`);
  }

  const cells = {};
  for (const s of SUBJECTS) {
    for (const lto of ['thin-prelink', 'thin-backend']) {
      const id = cellId(s.name, lto);
      // OBS_OUT / OBS_SNAPSHOT_DIR are set by the scripts; anything inherited
      // from the caller's shell is removed so it cannot reach the plugin.
      const env = {
        ...labEnv, IRCK_PLUGIN: PLUGIN, CELL_SUBJECT: s.name, ...s.env,
        OBS_OUT: '', OBS_SNAPSHOT_DIR: '', CELL_EXPECTED_BROKEN: '', CELL_EXPECTED_BROKEN_REASON: '',
      };
      const r = run('bash', [join(SCRIPTS, 'observe-config.sh'), id, join(lab, 'fixtures', s.dir),
        'target.c', '-O0', '0', lto, 'host', '0'], env);
      const recPath = join(lab, 'records', `${id}.json`);
      const errPath = join(lab, 'stderr', `${id}.txt`);
      cells[id] = {
        rc: r.status,
        kv: existsSync(join(lab, 'cells', `${id}.kv`)) ? readKv(join(lab, 'cells', `${id}.kv`)) : null,
        record: existsSync(recPath) ? JSON.parse(readFileSync(recPath, 'utf8')) : null,
        stderr: existsSync(errPath) ? readFileSync(errPath, 'utf8') : '',
      };
    }
  }

  // The same grader the envelope uses, over these six cells: it recomputes each
  // record's digest and applies the per-LTO-mode module rule.
  const out = join(lab, 'out');
  const b = run('python3', [join(SCRIPTS, 'build-envelope.py')],
    { IRCK_ENV_LAB: lab, IRCK_ENVELOPE_OUT: out });
  const envelope = b.status === 0 && existsSync(join(out, 'envelope.json'))
    ? JSON.parse(readFileSync(join(out, 'envelope.json'), 'utf8'))
    : null;

  // Plugin-free links of the very objects the observed link used, with the
  // observed link's arguments minus the plugin (observe-config.sh, LINK_ARGS),
  // subject object first.
  const links = {};
  for (const s of SUBJECTS) {
    const id = cellId(s.name, 'thin-backend');
    const d = join(lab, 'objects', `${id}.d`);
    const base = ['-O0', '-flto=thin', '-fuse-ld=lld', `-Wl,--export-dynamic-symbol=${s.control}`,
      '-Wl,--thinlto-jobs=1', join(d, 'target.o'), join(d, 'main.o'), join(d, 'opaque.o')];
    const link = (name, extra = []) => {
      const o = join(d, name);
      const r = run('clang-18', [...base, ...extra, '-o', o]);
      if (r.status !== 0) failures.push(`plugin-free link ${id}/${name}: rc ${r.status}\n${r.stderr.slice(0, 2000)}`);
      return existsSync(o) ? readFileSync(o) : null;
    };
    links[s.name] = {
      observed: existsSync(join(d, 'a.out')) ? readFileSync(join(d, 'a.out')) : null,
      stock1: link('stock1.out'),
      stock2: link('stock2.out'),
      // A dynamic-symbol export changes the executable whatever the plugin does.
      perturbed: link('perturbed.out', ['-Wl,--export-dynamic-symbol=main']),
    };
  }

  measured = { lab, failures, cells, envelope, buildStatus: b.status, buildStderr: b.stderr, links };
  return measured;
}

test.after(() => { if (measured) rmSync(measured.lab, { recursive: true, force: true }); });

test('the fixtures, the six cells and the assembly all ran', { skip: gate('setup') }, () => {
  requireToolchain('setup');
  const m = measure();
  assert.deepEqual(m.failures, [], m.failures.join('\n'));
  assert.equal(m.buildStatus, 0, m.buildStderr);
  assert.ok(m.envelope, 'build-envelope.py wrote no envelope');
  assert.equal(m.envelope.cells.length, 6);
});

for (const s of SUBJECTS) {
  const be = cellId(s.name, 'thin-backend');
  const pl = cellId(s.name, 'thin-prelink');

  test(`${s.name}: the -O0 ThinLTO backend writes a record of the subject's own module`, {
    skip: gate(`${s.name} record`),
  }, () => {
    requireToolchain(`${s.name} record`);
    const c = measure().cells[be];
    assert.equal(c.rc, 0, c.stderr.slice(0, 2000));
    assert.ok(c.kv, 'no cell manifest');
    assert.equal(c.kv.stage, 'link');
    assert.equal(c.kv.lto, 'thin-backend');
    assert.equal(c.kv.expectedBroken, '0');
    assert.ok(c.record, 'the link succeeded and no record was written: the -O0 backend was not observed');
    assert.equal(c.record.component, 'IrCheckpoints');
    // Subject linked first: a gate that let main.o's session write would leave
    // main.o's record here, and the plugin would also say on stderr that the
    // subject is only a declaration in it.
    assert.equal(c.record.module, 'target.o');
    assert.doesNotMatch(c.stderr, /IrCheckpoints:/, 'the plugin complained on the link');
    assert.ok(c.record.oracleDivergence.totalAfterPassObservations > 0,
      'a record with no after-pass observation did not step through the backend');
    assert.equal(c.record.control.held, true);
    assert.equal(c.record.verdict.completesTheCheck, true);
  });

  test(`${s.name}: the backend reads what the -O0 prelink left, and keeps it`, {
    skip: gate(`${s.name} effect`),
  }, () => {
    requireToolchain(`${s.name} effect`);
    const m = measure();
    const b = m.cells[be].record;
    const p = m.cells[pl].record;
    assert.ok(b && p, 'a record is missing');
    assert.equal(p.module, 'target.c', 'the prelink cell is a compile and names its source');
    assert.ok(p.subject.postOptIr.effect > 0, 'the prelink -O0 compile left no effect to compare');
    assert.equal(b.subject.preOptIr.effect, p.subject.postOptIr.effect,
      'the backend\'s first checkpoint did not read the bitcode the prelink wrote');
    assert.equal(b.subject.postOptIr.effect, b.subject.preOptIr.effect,
      'the effect count moved inside a backend with no body-editing pass');
    assert.equal(b.verdict.state, p.verdict.state);
    assert.equal(b.verdict.state, 'PRESENT');
  });

  test(`${s.name}: the assembled cell is graded, with the backend module rule applied`, {
    skip: gate(`${s.name} assembled`),
  }, () => {
    requireToolchain(`${s.name} assembled`);
    const env = measure().envelope;
    assert.ok(env, 'no envelope');
    const c = env.cells.find((x) => x.cellId === be);
    assert.ok(c, `${be} is not in the envelope`);
    assert.equal(c.measurement, 'OK');
    assert.equal(c.handshake.ok, true, JSON.stringify(c.handshake));
    assert.equal(c.handshake.digestVerified, true);
    assert.equal(c.handshake.moduleId, 'target.o');
    assert.equal(c.expectedBroken, false);
    assert.equal(c.state, 'PRESENT');
  });

  test(`${s.name}: the linked executable is the same with and without the plugin`, {
    skip: gate(`${s.name} noninvasive`),
  }, () => {
    requireToolchain(`${s.name} noninvasive`);
    const l = measure().links[s.name];
    assert.ok(l.observed && l.stock1 && l.stock2 && l.perturbed, 'an executable is missing');
    assert.ok(l.stock1.equals(l.stock2), 'two plugin-free links disagree, so identity says nothing');
    assert.ok(!l.perturbed.equals(l.stock1), 'the perturbed link matched, so the comparison cannot fail');
    assert.ok(l.observed.equals(l.stock1), 'the plugin changed the linked executable');
  });
}
