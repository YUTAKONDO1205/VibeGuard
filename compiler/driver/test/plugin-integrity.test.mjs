// The plugin allowlist, tested from the driver's side of the boundary.
//
// WHY THIS FILE EXISTS
//
// The integrity component had a passing suite of its own, and the driver had a
// passing suite of its own, and between them nothing checked that the driver's
// answer depends on the allowlist at all. An audit made that concrete: gut the
// allowlist comparison in plugin-integrity/integrity.mjs and the driver suite
// still reported every test passing, because no test in it named
// `-fpass-plugin`, `allowedPassPlugins` or any VG-PLG rule. The one test that
// mentions a plugin flag (`-Xclang -load` in driver-e2e) is asserting the
// FORBIDDEN-FLAG exit, and passes identically whether or not a plugin is ever
// examined.
//
// So the claim "an unauthorised plugin is refused" was, from this side, untested.
// These are the tests that fail when it stops being true.
//
// WHY THEY NEED NO COMPILER
//
// checkPlugins does two separable things: it decides about the plugins named on
// a command line (resolve, digest, compare against the policy), and it captures
// the pass pipeline by running a shadow invocation. Only the second needs a real
// clang. Every assertion here is about the first, so these run everywhere the
// driver's own code runs — including the Windows host, where the live-build
// tests skip. An invocation with no source input never reaches the shadow run.
// It does reach `argv[0] -###`, which prints a compiler's commands and runs none
// of them; where there is no compiler that reading is absent and the token scan
// decides alone. The tests at the end put a script in the compiler's place, to
// say what `-###` printed. linker-plugins-e2e.test.mjs asks the real one.
//
// The pipeline's absence is itself asserted, once, so that the day someone makes
// this file compile something the change is visible rather than silent.

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { checkPlugins, parseEffectiveCommands } from '../plugin-integrity/integrity.mjs';
import { posixFakeCompilerSkipReason } from './helpers.mjs';

/** A file with known bytes, standing in for a compiled plugin. */
function makePlugin(dir, name, bytes) {
  const path = join(dir, name);
  writeFileSync(path, bytes);
  return { path, name, sha256: createHash('sha256').update(bytes).digest('hex') };
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'vg-plg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A policy that authorises exactly the given pass plugins. */
function policyAllowing(...plugins) {
  return {
    policyVersion: 'policy-v0',
    failOn: 'high',
    toolchain: {
      allowedPassPlugins: plugins.map((p) => ({ name: p.name, sha256: p.sha256 })),
      allowedFrontendPlugins: [],
    },
  };
}

const ids = (r) => r.findings.map((f) => f.id);

// ── The pair the audit found missing ────────────────────────────────────────
//
// Positive and negative control over the SAME fixture: the only difference
// between them is whether the policy lists the plugin. A mutant that drops the
// allowlist comparison, or that returns no findings at all, passes the first and
// fails the second. That asymmetry is the whole point of writing them together.

test('an authorised plugin produces no finding', async (t) => {
  const dir = fixture(t);
  const plug = makePlugin(dir, 'libObserver.so', 'authorised bytes');

  const r = await checkPlugins({
    policy: policyAllowing(plug),
    argv: ['clang-18', `-fpass-plugin=${plug.path}`, '-c'],
    env: {},
  });

  assert.deepEqual(ids(r), [], `expected a clean verdict, got ${JSON.stringify(r.findings, null, 1)}`);
});

test('a plugin the policy does not list is VG-PLG-002', async (t) => {
  const dir = fixture(t);
  const plug = makePlugin(dir, 'libMarker.so', 'unlisted bytes');

  const r = await checkPlugins({
    policy: policyAllowing(), // lists nothing
    argv: ['clang-18', `-fpass-plugin=${plug.path}`, '-c'],
    env: {},
  });

  assert.deepEqual(ids(r), ['VG-PLG-002']);
  assert.equal(r.findings[0].severity, 'high');
  // The digest is reported even though the plugin is refused: "we did not look"
  // and "we looked and it is not listed" are different answers.
  assert.match(r.findings[0].detail, new RegExp(plug.sha256));
  // interfaces.md section 5: no absolute path reaches a record.
  assert.ok(!r.findings[0].detail.includes(dir), 'the record must not carry the absolute path');
});

// ── The other two verdicts ─────────────────────────────────────────────────

test('a listed plugin whose bytes changed is VG-PLG-003, and critical', async (t) => {
  const dir = fixture(t);
  const plug = makePlugin(dir, 'libObserver.so', 'the bytes that were vouched for');
  const policy = policyAllowing(plug);

  // Same name, same path, different contents — the substitution the digest exists to catch.
  writeFileSync(plug.path, 'different bytes entirely');

  const r = await checkPlugins({ policy, argv: ['clang-18', `-fpass-plugin=${plug.path}`, '-c'], env: {} });

  assert.deepEqual(ids(r), ['VG-PLG-003']);
  assert.equal(r.findings[0].severity, 'critical', 'a substituted plugin outranks an unlisted one');
});

test('a plugin that cannot be read is VG-PLG-001 and makes the check incomplete', async (t) => {
  const dir = fixture(t);

  const r = await checkPlugins({
    policy: policyAllowing(),
    argv: ['clang-18', `-fpass-plugin=${join(dir, 'libNotThere.so')}`, '-c'],
    env: {},
  });

  assert.deepEqual(ids(r), ['VG-PLG-001']);
  assert.equal(r.complete, false, 'an unresolvable load is not a clean check');
});

// ── The spellings a one-flag checker walks past ────────────────────────────

test('-Xclang -fpass-plugin= is the same load as the bare spelling', async (t) => {
  const dir = fixture(t);
  const plug = makePlugin(dir, 'libMarker.so', 'unlisted bytes');

  const r = await checkPlugins({
    policy: policyAllowing(),
    argv: ['clang-18', '-Xclang', `-fpass-plugin=${plug.path}`, '-c'],
    env: {},
  });

  assert.deepEqual(ids(r), ['VG-PLG-002']);
  assert.match(r.findings[0].detail, /-Xclang/);
});

test('a frontend plugin is governed by the frontend list, not the pass list', async (t) => {
  const dir = fixture(t);
  const plug = makePlugin(dir, 'libFront.so', 'frontend bytes');

  // Listed as a PASS plugin, loaded into the FRONTEND slot: the two lists are
  // different slots, and crossing them must not authorise anything.
  const r = await checkPlugins({
    policy: policyAllowing(plug),
    argv: ['clang-18', '-Xclang', '-load', '-Xclang', plug.path, '-c'],
    env: {},
  });

  assert.deepEqual(ids(r), ['VG-PLG-002']);
  assert.match(r.findings[0].detail, /allowedFrontendPlugins/);
});

test('a plugin injected through the environment is still checked', async (t) => {
  const dir = fixture(t);
  const plug = makePlugin(dir, 'libMarker.so', 'unlisted bytes');

  // Nothing in argv names a plugin. CCC_OVERRIDE_OPTIONS appends one.
  const r = await checkPlugins({
    policy: policyAllowing(),
    argv: ['clang-18', '-c'],
    env: { CCC_OVERRIDE_OPTIONS: `+-fpass-plugin=${plug.path}` },
  });

  assert.deepEqual(ids(r), ['VG-PLG-002']);
  assert.match(r.findings[0].detail, /CCC_OVERRIDE_OPTIONS/);
});

test('an environment that rewrites arguments makes the check incomplete rather than clean', async (t) => {
  fixture(t);

  const r = await checkPlugins({
    policy: policyAllowing(),
    argv: ['clang-18', '-c'],
    // A substitution operator: what it produces cannot be known without
    // replaying the driver's own edit.
    env: { CCC_OVERRIDE_OPTIONS: 's/-O0/-O2/' },
  });

  assert.deepEqual(ids(r), [], 'an opaque edit is not itself a finding');
  assert.equal(r.complete, false, 'but it is not a clean check either');
  assert.ok(r.reasons.some((x) => /that edit is not replayed/.test(x)), r.reasons.join('; '));
});

// ── Loads the linker performs ──────────────────────────────────────────────
//
// Each spelling below was measured to execute the file it names (clang-18 with
// lld, GNU ld or gold; see linker-plugins-e2e.test.mjs). `P` is the plugin.

const LTO_PLUGIN_SPELLINGS = [
  ['-Wl,--load-pass-plugin=P'],
  ['-Wl,--load-pass-plugin,P'],
  ['-Xlinker', '--load-pass-plugin=P'],
  ['-Xlinker', '--load-pass-plugin', '-Xlinker', 'P'],
  ['-Wl,-mllvm,-load=P'],
  ['-Wl,-mllvm=-load=P'],
  ['-Wl,-mllvm,--load=P'],
  ['-Wl,--mllvm,-load=P'],
  ['-Wl,-plugin-opt=-load=P'],
  ['-Wl,--plugin-opt=-load=P'],
  ['-Wl,-plugin-opt,-load=P'],
  // One command line to LLVM, in the linkers for wasm, MinGW and Windows.
  ['-Wl,-mllvm,-load,-mllvm,P'],
  ['-Wl,-mllvm=-load,-mllvm=P'],
  ['-Wl,-mllvm,-load,-O2', '-Wl,-mllvm,P'],
  ['-Wl,-mllvm:-load', '-Wl,/mllvm:P'],
];
const GNU_PLUGIN_SPELLINGS = [
  ['-Wl,-plugin,P'], ['-Wl,--plugin,P'], ['-Wl,-plugin=P'], ['-Wl,--plugin=P'], ['-Wl,-plugin', 'P'],
  ['-Wl,---plugin=P'], ['-Wl,----plugin,P'],
];
const withPath = (spelling, path) => spelling.map((t) => t.replace('P', path));

for (const spelling of LTO_PLUGIN_SPELLINGS) {
  test(`${spelling.join(' ')} is one load, governed by the pass list`, async (t) => {
    const dir = fixture(t);
    const plug = makePlugin(dir, 'libLto.so', 'linker plugin bytes');
    const argv = ['clang-18', 'a.o', ...withPath(spelling, plug.path)];

    const refused = await checkPlugins({ policy: policyAllowing(), argv, env: {} });
    assert.deepEqual(ids(refused), ['VG-PLG-002']);
    assert.match(refused.findings[0].detail, /allowedPassPlugins/);
    assert.match(refused.findings[0].detail, new RegExp(plug.sha256));
    assert.ok(!refused.findings[0].detail.includes(dir), 'the record must not carry the absolute path');

    const listed = await checkPlugins({ policy: policyAllowing(plug), argv, env: {} });
    assert.deepEqual(ids(listed), []);

    writeFileSync(plug.path, 'other bytes');
    const swapped = await checkPlugins({ policy: policyAllowing(plug), argv, env: {} });
    assert.deepEqual(ids(swapped), ['VG-PLG-003']);
  });
}

for (const spelling of GNU_PLUGIN_SPELLINGS) {
  test(`${spelling.join(' ')} is refused, and no list authorises it`, async (t) => {
    const dir = fixture(t);
    const plug = makePlugin(dir, 'libGnu.so', 'gnu plugin bytes');
    const r = await checkPlugins({
      // Listed as a pass plugin, which it is not.
      policy: policyAllowing(plug),
      argv: ['clang-18', 'a.o', ...withPath(spelling, plug.path)],
      env: {},
    });
    assert.deepEqual(ids(r), ['VG-PLG-002']);
    assert.match(r.findings[0].detail, /linker plugin/);
  });
}

test('a linker script can hold the load, and one that is not read is not silence', async (t) => {
  const dir = fixture(t);
  const plug = makePlugin(dir, 'libGnu.so', 'gnu plugin bytes');
  const script = join(dir, 'o.ld');
  const check = (...line) => checkPlugins({ policy: policyAllowing(plug), argv: ['clang-18', 'a.o', ...line], env: {} });
  writeFileSync(script, `OPTION("--plugin=${plug.path.split('\\').join('/')}")\n`);
  for (const line of [['-T', script], [`-Wl,-T,${script}`], [`-Wl,--script=${script}`]]) {
    const r = await check(...line);
    assert.deepEqual(ids(r), ['VG-PLG-002'], line.join(' '));
    assert.match(r.findings[0].detail, /an OPTION of a linker script/);
  }
  // gold reads the options of a -T script only.
  assert.deepEqual(ids(await check(script)), []);
  writeFileSync(script, `OPTION("--plugin=${plug.path}") /* not closed`);
  const unread = await check('-T', script);
  assert.deepEqual(ids(unread), []);
  assert.ok(unread.reasons.includes('the linker script o.ld could not be read, and a script can load a plugin'), unread.reasons.join('; '));
});

test('the spellings the tools reject are not reported as loads', async (t) => {
  const dir = fixture(t);
  const plug = makePlugin(dir, 'libLto.so', 'linker plugin bytes');
  for (const spelling of [
    ['-Wl,-load-pass-plugin=P'], // `-l oad-pass-plugin=P`
    ['-mllvm', '-load=P'], // the compiler has no such option
    ['-Wl,-plugin-opt=O2'],
    ['-Wl,-rpath,P'],
  ]) {
    const r = await checkPlugins({
      policy: policyAllowing(), argv: ['clang-18', 'a.o', ...withPath(spelling, plug.path)], env: {},
    });
    assert.deepEqual(ids(r), [], spelling.join(' '));
  }
});

// Which token is whose value differs between the tools, so a load is read where
// it stands. The first group executes the plugin in clang-18 with some linker.
const HIDDEN_LOADS = [
  ['-Wl,-soname,-mllvm,--load-pass-plugin=P'],
  ['-Wl,-soname,-plugin-opt,-plugin=P'],
  ['-Wl,-soname,-mllvm,-mllvm,-load=P'],
  ['-Xclang', '-main-file-name', '-Xclang', '-mllvm', '-Xclang', '-load', '-Xclang', 'P'],
  ['-Xclang=-load', '-Xclang=P'],
  ['-Xpreprocessor', '-load', '-Xpreprocessor', 'P'],
  ['-Wp,-load,P'],
  ['-Wp,-fpass-plugin=P'],
  // Read all the same, whoever would take them.
  ['-o', '-fpass-plugin=P'],
  ['-MF', '-Wl,--load-pass-plugin=P'],
  ['-Xlinker', '-soname', '-Wl,-plugin-opt=-load=P'],
];
// lld-link has the option with a colon; ld.lld hands it over for a MinGW target.
const WINDOWS_LOADS = [
  ['-Wl,-mllvm:-load=P'], ['-Wl,/mllvm:-load=P'], ['-Wl,-MLLVM:--load=P'], ['-Wl,-?mllvm:-load=P'], ['-Wl,/?mllvm:-load=P'],
  ['-Xlinker', '/mllvm:-load=P'], ['-Wl,-Xlink=-mllvm:-load=P'], ['-Wl,--Xlink,-mllvm:-load=P'], ['-Wl,--Xlink=-mllvm:-load=P'],
];

test('no option hides a load that stands behind it', async (t) => {
  const dir = fixture(t);
  const plug = makePlugin(dir, 'libLto.so', 'bytes');
  for (const spelling of [...HIDDEN_LOADS, ...WINDOWS_LOADS]) {
    const r = await checkPlugins({ policy: policyAllowing(), argv: ['clang-18', 'a.o', ...withPath(spelling, plug.path)], env: {} });
    assert.deepEqual(ids(r), ['VG-PLG-002'], spelling.join(' '));
    assert.match(r.findings[0].detail, new RegExp(plug.sha256));
  }
});

test('an @file is read wherever a tool would read one', async (t) => {
  const dir = fixture(t);
  const plug = makePlugin(dir, 'libLto.so', 'bytes');
  const slashed = plug.path.split('\\').join('/');
  const file = join(dir, 'x.rsp');
  const outer = join(dir, 'outer.rsp');
  writeFileSync(outer, `@${file.split('\\').join('/')}\n`);
  const LLVM = [`-load=${slashed}`, `-O3 --load ${slashed}`, `-load "" ${slashed}`];
  for (const [place, contents] of [
    // As the value of the option that takes LLVM's own flags.
    ...['-Wl,-mllvm=@F', '-Wl,-plugin-opt=@F', '-Wl,-mllvm:@F'].map((p) => [p, LLVM]),
    // With the path in the next one.
    [`-Wl,-mllvm=@F,-mllvm=${slashed}`, ['-load']],
    // Handed to lld-link, and found in a file handed to ld.lld.
    ['-Wl,-Xlink=@F', [`-mllvm:-load=${slashed}`]], ['-Wl,@F', [`-Xlink=-mllvm:-load=${slashed}`]],
    // Among the linker's own, where -mllvm takes one token and an empty one is dropped.
    ['-Wl,-mllvm,@F', LLVM.slice(0, 1)], ['-Wl,-plugin-opt,@F', LLVM.slice(0, 1)],
    ['-Wl,@F', [`-mllvm "" -load=${slashed}`, `--load-pass-plugin ${slashed}`]],
    // Among those of -cc1.
    ['-Wp,@F', [`-load ${slashed}`, `-fplugin=${slashed}`, `-load "" ${slashed}`]],
    ['-Xclang=@F', [`-load ${slashed}`]],
  ]) {
    for (const text of contents) {
      writeFileSync(file, `${text}\n`);
      for (const f of [file, outer]) {
        const r = await checkPlugins({ policy: policyAllowing(), argv: ['clang-18', 'a.o', place.replace('F', f)], env: {} });
        assert.deepEqual(ids(r), ['VG-PLG-002'], `${place}: ${text}`);
      }
    }
    const gone = await checkPlugins({ policy: policyAllowing(), argv: ['clang-18', 'a.o', place.replace('F', join(dir, 'gone.rsp'))], env: {} });
    assert.ok(gone.reasons.some((x) => /@gone\.rsp could not be read/.test(x)), `${place}: ${gone.reasons.join('; ')}`);
  }
});

test('the file that is digested is the one a symlink leads to', { skip: process.platform === 'win32' ? 'Windows takes `..` out of the text itself' : undefined }, async (t) => {
  const dir = fixture(t);
  for (const d of ['here', 'far', 'far/sub']) mkdirSync(join(dir, d));
  symlinkSync(join(dir, 'far', 'sub'), join(dir, 'here', 'link'));
  const decoy = makePlugin(join(dir, 'here'), 'libX.so', 'the bytes the policy lists');
  const loaded = makePlugin(join(dir, 'far'), 'libX.so', 'the bytes the compiler loads');
  const through = `${dir}/here/link/../libX.so`;
  const check = (...argv) => checkPlugins({ policy: policyAllowing(decoy), argv: ['clang-18', 'a.o', ...argv], env: {} });
  const r = await check(`-fpass-plugin=${through}`);
  assert.deepEqual(ids(r), ['VG-PLG-003']);
  assert.match(r.findings[0].detail, new RegExp(loaded.sha256));
  // Nor are the two files one load.
  assert.deepEqual(ids(await check(`-fpass-plugin=${decoy.path}`, `-fpass-plugin=${through}`)), ['VG-PLG-003']);
  assert.deepEqual(ids(await check(`-fpass-plugin=${decoy.path}`)), []);
});

test('an empty plugin path is reported as empty', async (t) => {
  fixture(t);
  for (const flag of ['-fpass-plugin=', '-fplugin=', '-Wl,--load-pass-plugin=', '-Wl,-mllvm,-load=', '-Wl,-mllvm,-load', '-Wl,-plugin=']) {
    const r = await checkPlugins({ policy: policyAllowing(), argv: ['clang-18', 'a.o', flag], env: {} });
    assert.deepEqual(ids(r), ['VG-PLG-001'], flag);
    assert.match(r.findings[0].detail, /was given an empty path/);
    assert.ok(!r.findings[0].detail.includes(basename(process.cwd())), 'the working directory is not a plugin');
    assert.equal(r.complete, false);
  }
});

test('two spellings of one load are one finding, and two slots are two', async (t) => {
  const dir = fixture(t);
  const plug = makePlugin(dir, 'libLto.so', 'bytes');
  const r = await checkPlugins({
    policy: policyAllowing(),
    argv: ['clang-18', 'a.o', `-fpass-plugin=${plug.path}`, `-Wl,--load-pass-plugin=${plug.path}`, `-Wl,-mllvm,-load=${plug.path}`],
    env: {},
  });
  assert.deepEqual(ids(r), ['VG-PLG-002']);
  const both = await checkPlugins({
    policy: policyAllowing(), argv: ['clang-18', 'a.o', `-fpass-plugin=${plug.path}`, `-fplugin=${plug.path}`], env: {},
  });
  assert.deepEqual(ids(both), ['VG-PLG-002', 'VG-PLG-002']);
});

test('the environment can hand a plugin to the linker, with or without the quiet mark', async (t) => {
  const dir = fixture(t);
  const plug = makePlugin(dir, 'libLto.so', 'bytes');
  for (const edit of [
    `+-Wl,--load-pass-plugin=${plug.path}`,
    `+-Xlinker +--load-pass-plugin=${plug.path}`,
    // A leading # silences the driver's note about the edit. The edit happens.
    `#+-fpass-plugin=${plug.path}`,
    `# +-Wl,-mllvm,-load=${plug.path}`,
    // Each `^` puts its argument in front of the one before it.
    `^${plug.path} ^-Xclang ^-load ^-Xclang`,
  ]) {
    const r = await checkPlugins({ policy: policyAllowing(), argv: ['clang-18', 'a.o'], env: { CCC_OVERRIDE_OPTIONS: edit } });
    assert.deepEqual(ids(r), ['VG-PLG-002'], edit);
    assert.match(r.findings[0].detail, /CCC_OVERRIDE_OPTIONS/);
  }
});

test('a response file is read, for the driver and for the linker', async (t) => {
  const dir = fixture(t);
  const plug = makePlugin(dir, 'libLto.so', 'bytes');
  const slashed = plug.path.split('\\').join('/');
  writeFileSync(join(dir, 'driver.rsp'), `"-Wl,--load-pass-plugin=${slashed}"\n`);
  writeFileSync(join(dir, 'linker.rsp'), `--load-pass-plugin '${slashed}'\n`);
  writeFileSync(join(dir, 'outer.rsp'), `@${join(dir, 'linker.rsp').split('\\').join('/')}\n`);
  for (const arg of [`@${join(dir, 'driver.rsp')}`, `-Wl,@${join(dir, 'linker.rsp')}`, `-Wl,@${join(dir, 'outer.rsp')}`]) {
    const r = await checkPlugins({ policy: policyAllowing(), argv: ['clang-18', 'a.o', arg], env: {} });
    assert.deepEqual(ids(r), ['VG-PLG-002'], arg);
    assert.ok(!r.findings[0].detail.includes(dir) && !r.findings[0].detail.includes(slashed.slice(0, 12)));
  }
});

test('a response file that cannot be read is incomplete, with the reason', async (t) => {
  const dir = fixture(t);
  for (const arg of [`@${join(dir, 'gone.rsp')}`, `-Wl,@${join(dir, 'gone.rsp')}`]) {
    const r = await checkPlugins({ policy: policyAllowing(), argv: ['clang-18', 'a.o', arg], env: {} });
    assert.equal(r.complete, false);
    assert.ok(r.reasons.some((x) => /gone\.rsp could not be read/.test(x)), r.reasons.join('; '));
    assert.ok(!r.reasons.join().includes(dir), 'a reason carries no absolute path');
  }
});

test('a plugin named without a directory is not resolved here', async (t) => {
  // The dynamic loader searches for it. Digesting the file of that name in the
  // working directory would vouch for bytes that are not the ones loaded.
  const dir = fixture(t);
  const plug = makePlugin(dir, 'libObserver.so', 'the bytes the policy lists');
  const before = process.cwd();
  process.chdir(dir);
  try {
    const bare = await checkPlugins({ policy: policyAllowing(plug), argv: ['clang-18', '-fpass-plugin=libObserver.so', '-c'], env: {} });
    assert.deepEqual(ids(bare), ['VG-PLG-001']);
    assert.equal(bare.complete, false);
    const dotted = await checkPlugins({ policy: policyAllowing(plug), argv: ['clang-18', '-fpass-plugin=./libObserver.so', '-c'], env: {} });
    assert.deepEqual(ids(dotted), []);
    // `$LIB` and its like are replaced by the loader, so the file under the name
    // as it is written is not the one it opens.
    for (const d of ['$LIB', '${ORIGIN}']) {
      mkdirSync(join(dir, d));
      makePlugin(join(dir, d), 'libObserver.so', 'the bytes the policy lists');
      const r = await checkPlugins({ policy: policyAllowing(plug), argv: ['clang-18', `-fpass-plugin=./${d}/libObserver.so`, '-c'], env: {} });
      assert.deepEqual(ids(r), ['VG-PLG-001'], d);
      assert.match(r.findings[0].detail, /a path with a `\$` in it/);
      assert.ok(r.reasons.some((x) => /the file that was loaded is not known/.test(x)), r.reasons.join('; '));
    }
  } finally {
    process.chdir(before);
  }
});

// ── What the compiler says it would run ────────────────────────────────────

test('the -### printing is read token by token', () => {
  const out = [
    'clang version 18.1.3', 'InstalledDir: /usr/bin',
    ' "/usr/bin/clang" "-cc1" "-D" "X=a b\\"c\\\\d\\$e" "-D" "two', 'lines"',
    ' "/usr/bin/ld" "-o" ""', '',
  ].join('\n');
  const r = parseEffectiveCommands(out);
  assert.equal(r.malformed, false);
  assert.deepEqual(r.commands, [
    ['/usr/bin/clang', '-cc1', '-D', 'X=a b"c\\d$e', '-D', 'two\nlines'],
    ['/usr/bin/ld', '-o', ''],
  ]);
  // An escape clang does not print, an open quote, and a bare word.
  for (const bad of [' "a" "b\\n"\n', ' "a" "b\n', ' "a" b\n']) {
    assert.equal(parseEffectiveCommands(bad).malformed, true, JSON.stringify(bad));
  }
});

const noFake = posixFakeCompilerSkipReason();

/**
 * A compiler that answers `-###` with `printed` and records every other call.
 * It sits in <prefix>/bin the way an installed one does. A line that names `fails`
 * gets its pipeline printed and then an error.
 */
function fakeCompiler(dir, printed, { accepts = true, shadow = null, fails = null } = {}) {
  const prefix = join(dir, 'llvm');
  mkdirSync(join(prefix, 'bin'), { recursive: true });
  mkdirSync(join(prefix, 'lib'), { recursive: true });
  writeFileSync(join(dir, 'printed'), printed);
  const path = join(prefix, 'bin', 'clang');
  writeFileSync(path, [
    '#!/bin/sh',
    'if [ "$1" = "-###" ]; then',
    `  echo "$CCC_OVERRIDE_OPTIONS" >> '${join(dir, 'edits')}'`,
    `  cat '${join(dir, 'printed')}' >&2`,
    `  ${accepts}`, // the shell's own true or false, which is the script's status
    'else',
    `  echo "$*" >> '${join(dir, 'ran')}'`,
    `  echo "$CCC_OVERRIDE_OPTIONS" >> '${join(dir, 'shadow-edits')}'`,
    shadow === null ? '  echo "annotation2metadata,function(sroa)"' : `  echo "${shadow}" >&2; exit 1`,
    fails === null ? '' : `  case "$*" in *${fails}*) exit 1;; esac`,
    'fi', '',
  ].join('\n'));
  chmodSync(path, 0o755);
  return { path, prefix, ran: () => (existsSync(join(dir, 'ran')) ? readFileSync(join(dir, 'ran'), 'utf8') : '') };
}
const command = (...tokens) => ` ${tokens.map((x) => `"${x}"`).join(' ')}\n`;

test('a load only the effective command shows is found', { skip: noFake }, async (t) => {
  const dir = fixture(t);
  const plug = makePlugin(dir, 'libHidden.so', 'bytes from a config file');
  for (const printed of [
    command('/usr/bin/ld.lld', '-o', 'app', 'a.o', `--load-pass-plugin=${plug.path}`),
    command('/usr/bin/ld.lld', '-o', 'app', 'a.o', '-mllvm', `-load=${plug.path}`),
    command('/usr/bin/clang', '-cc1', `-fpass-plugin=${plug.path}`, 'a.c'),
  ]) {
    const cc = fakeCompiler(dir, printed);
    const r = await checkPlugins({ policy: policyAllowing(), argv: [cc.path, 'a.o'], env: {} });
    assert.deepEqual(ids(r), ['VG-PLG-002'], printed);
    assert.match(r.findings[0].detail, /not on the command line/);
    assert.deepEqual(ids(await checkPlugins({ policy: policyAllowing(plug), argv: [cc.path, 'a.o'], env: {} })), []);
  }
  // -cc1 has a `-plugin NAME` of its own, which names an action and loads nothing.
  const cc = fakeCompiler(dir, command('/usr/bin/clang', '-cc1', '-plugin', 'print-fns', 'a.c'));
  assert.deepEqual(ids(await checkPlugins({ policy: policyAllowing(), argv: [cc.path, 'a.o'], env: {} })), []);
});

test('the caller\'s own line reaches -### as it was written', { skip: noFake }, async (t) => {
  const dir = fixture(t);
  const path = join(dir, 'echo-args');
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$@" >> '${join(dir, 'args')}'\n`);
  chmodSync(path, 0o755);
  writeFileSync(join(dir, 'x.rsp'), 'a.o');
  await checkPlugins({ policy: policyAllowing(), argv: [path, `@${join(dir, 'x.rsp')}`, '--', 'b.o'], env: {} });
  // First, because everything after `--` is an input; and unexpanded.
  assert.deepEqual(readFileSync(join(dir, 'args'), 'utf8').trim().split('\n'), ['-###', '-###', `@${join(dir, 'x.rsp')}`, '--', 'b.o']);
});

test('where the compiler works is asked for only when something can move it', { skip: noFake }, async (t) => {
  const dir = fixture(t);
  const obj = join(dir, 'a.o');
  writeFileSync(obj, 'an object');
  const src = join(dir, 'a.c');
  const rsp = join(dir, 'x.rsp');
  writeFileSync(rsp, '-working-directory=d\n');
  const ld = command('/usr/bin/ld.lld', '-o', 'app', obj);
  const cc1 = command('/usr/bin/clang', '-cc1', '-emit-obj', src);
  const config = `Configuration file: ${join(dir, 'x.cfg')}\n`;
  for (const [asked, printed, argv, env] of [
    [false, ld, [obj], {}],
    [false, cc1, [obj], {}],
    [true, command('/usr/bin/clang', '-cc1', '-working-directory', 'd', src), [obj], {}],
    [true, command('/usr/bin/clang', '-cc1', `@${rsp}`, src), [obj], {}],
    // A linker command does not show the option, and a -cc1 command does.
    [true, config + ld, [obj], {}],
    [false, config + cc1, [obj], {}],
    [true, ld, ['-working-directory=d', obj], {}],
    [false, cc1, ['-working-directory=d', obj], {}],
    [true, ld, [obj], { CCC_OVERRIDE_OPTIONS: '+-working-directory=d' }],
    // An `@file` that is standard input is empty for `-###`. The build gets it.
    [true, cc1, [`@${rsp}`, obj], {}],
    // The name in a path is not the option.
    [false, ld, ['-L/src/my-working-directory-app', obj], {}],
    [false, command('/usr/bin/clang', '-cc1', '-I', '/src/my-working-directory-app', src), [obj], {}],
    // Nothing runs.
    [false, '', ['-working-directory=d', '--version'], {}],
  ]) {
    rmSync(join(dir, 'edits'), { force: true });
    await checkPlugins({ policy: policyAllowing(), argv: [fakeCompiler(dir, printed).path, ...argv], env });
    const [, ...edits] = readFileSync(join(dir, 'edits'), 'utf8').split('\n').slice(0, -1);
    assert.equal(edits.length > 0, asked, `${printed} ${argv}`);
    // The edits are on the line of the question already. An `x-###` would make it a build.
    assert.deepEqual(edits.filter(Boolean), []);
  }
});

test('the place is asked for in three ways, because no clang answers all lines to one', { skip: noFake }, async (t) => {
  const dir = fixture(t);
  const other = join(dir, 'other');
  mkdirSync(other);
  const plug = makePlugin(other, 'libObserver.so', 'the bytes in the other directory');
  const cc = join(dir, 'clang');
  const before = process.cwd();
  process.chdir(dir);
  try {
    // What the fake does with -fsyntax-only -dumpdir, with --target beside them, and with neither.
    for (const [like, syntaxOnly, target, plain, answers = true] of [
      ['clang 16, which has no notes file with -fsyntax-only', 'notes=', 'notes=', ':'],
      ['clang 18, which refuses the -o when a config file adds a source', ':', 'status=1', 'status=1'],
      ['a config file with a -dumpdir', 'notes="$at/$last-null.gcno"', 'status=1', 'notes="$at/side/null.gcno"'],
      ['a target without a notes file', 'notes=', 'notes="$at/$last-null.gcno"', 'notes='],
      ['a command that does not parse beside it', 'more=" \\"x"', 'more=" \\"x"', 'more=" \\"x"', false],
    ]) {
      writeFileSync(cc, [
        '#!/bin/sh',
        'for last; do :; done', // the output
        `status=0; more=; at="${other}"; notes="$at/$last.gcno"`,
        '[ "$1" = "-###" ] || { echo annotation2metadata; exit 0; }',
        'case "$*" in "-### -### "*) ;; '
          + `*"-fsyntax-only -dumpdir $last- --target=x86_64-linux-gnu "*) ${target}; echo "$last" >> names;; `
          + `*"-fsyntax-only -dumpdir $last- "*) ${syntaxOnly}; echo "$last" >> names;; `
          + `*) ${plain}; echo "$last" >> names;; esac`,
        'echo " \\"/usr/bin/clang\\" \\"-cc1\\" \\"-working-directory\\" \\"$at\\" \\"-coverage-notes-file=$notes\\" \\"a.c\\"" >&2',
        '[ -z "$more" ] || echo "$more" >&2',
        'exit $status', '',
      ].join('\n'));
      chmodSync(cc, 0o755);
      const r = await checkPlugins({ policy: policyAllowing(plug), argv: [cc, `-working-directory=${other}`, '-fpass-plugin=./libObserver.so', '-c', 'a.c'], env: { PATH: process.env.PATH } });
      assert.deepEqual([ids(r), r.workingDirectory?.dir], answers ? [[], realpathSync(other)] : [['VG-PLG-001'], undefined], like);
    }
    // One name for each time it is asked, that no config file can have in it.
    const names = readFileSync('names', 'utf8').trim().split('\n');
    assert.deepEqual([new Set(names).size, names.filter((n) => !/^vg-[0-9a-f]{16}$/.test(n))], [5, []]);
  } finally {
    process.chdir(before);
  }
});

test('a relative plugin is not judged by the file here when the compiler may be somewhere else', async (t) => {
  const dir = fixture(t);
  const plug = makePlugin(dir, 'libObserver.so', 'the bytes the policy lists');
  const compilers = [join(dir, 'no-such-compiler')];
  // It prints the option and not where that leads.
  if (!noFake) compilers.push(fakeCompiler(dir, command('/usr/bin/clang', '-cc1', '-working-directory', 'other', 'a.c')).path);
  const before = process.cwd();
  process.chdir(dir);
  try {
    for (const cc of compilers) {
      const check = (...argv) => checkPlugins({ policy: policyAllowing(plug), argv: [cc, ...argv, '-c'], env: {} });
      const relative = await check('-working-directory=other', '-fpass-plugin=./libObserver.so');
      assert.deepEqual(ids(relative), ['VG-PLG-001']);
      assert.ok(!relative.findings[0].detail.includes(plug.sha256));
      assert.equal(relative.complete, false);
      assert.ok(relative.reasons.some((x) => /did not report where it works/.test(x)), relative.reasons.join('; '));
      assert.equal(relative.effective.available, false, 'the printed names were not read as names here');
      // One name for the file wherever the compiler is. The check stays unfinished.
      const absolute = await check('-working-directory=other', `-fpass-plugin=${plug.path}`);
      assert.deepEqual([ids(absolute), absolute.complete], [[], false]);
    }
    const plain = await checkPlugins({ policy: policyAllowing(plug), argv: [compilers[0], '-fpass-plugin=./libObserver.so', '-c'], env: {} });
    assert.deepEqual(ids(plain), []);
  } finally {
    process.chdir(before);
  }
});

test('the last edit of the environment puts -### back in front', { skip: noFake }, async (t) => {
  // An edit such as `x-###` takes it out of argv, and `+-###` can be made the
  // value of an option added before it. linker-plugins-e2e asks the real clang.
  const dir = fixture(t);
  writeFileSync(join(dir, 'a.c'), 'int a;\n');
  const src = join(dir, 'a.c');
  const cc = fakeCompiler(dir, command('/usr/bin/clang', '-cc1', '-emit-obj', src));
  for (const [edit, ran] of [[undefined, true], ['x-### +-o', false], ['+-O1 ^-g', true]]) {
    rmSync(join(dir, 'edits'), { force: true }); rmSync(join(dir, 'ran'), { force: true });
    const env = { PATH: '/usr/bin:/bin', ...(edit === undefined ? {} : { CCC_OVERRIDE_OPTIONS: edit }) };
    const r = await checkPlugins({ policy: policyAllowing(), argv: [cc.path, '-c', src], env });
    assert.equal(readFileSync(join(dir, 'edits'), 'utf8').trim(), `${edit ?? ''} ^-###`.trim());
    // The shadow compile is not run under an edit nobody replayed, and the ones
    // that were are on its line.
    assert.equal(cc.ran() !== '', ran, String(edit));
    assert.equal(r.complete, ran, r.reasons.join('; '));
    if (edit?.includes('^')) assert.match(cc.ran(), /^-g -c .* -O1 -c -Qunused-arguments/);
  }
  // On its line, and so not in its environment as well.
  assert.equal(readFileSync(join(dir, 'shadow-edits'), 'utf8').trim(), '');
});

test('what a Windows linker reads and nobody here does is incomplete', { skip: noFake }, async (t) => {
  const dir = fixture(t);
  const obj = join(dir, 'a.o');
  writeFileSync(obj, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0]));
  writeFileSync(join(dir, 'x.rsp'), '-opt:ref\n');
  const check = (printed, env = {}) => {
    const cc = fakeCompiler(dir, printed);
    return checkPlugins({ policy: policyAllowing(), argv: [cc.path, obj], env: { PATH: '/usr/bin:/bin', ...env } });
  };
  for (const line of [['/usr/bin/lld-link', '-out:app', obj], ['/usr/bin/ld.lld', '-m', 'i386pep', '-o', 'app', obj]]) {
    assert.equal((await check(command(...line))).complete, true, line.join(' '));
    for (const env of [{ LINK: '-mllvm:-O1' }, { _LINK_: '-mllvm:-O1' }]) assert.equal((await check(command(...line), env)).complete, false);
    for (const at of ['@', '-Xlink=@']) assert.equal((await check(command(...line, `${at}${join(dir, 'x.rsp')}`))).complete, false, at);
  }
  // LIB names directories, and a library found in one is an input like any other.
  const asked = command('/usr/bin/lld-link', '-out:app', obj, '-defaultlib:h');
  for (const [bytes, complete] of [[[0x7f, 0x45, 0x4c, 0x46], true], [[0x42, 0x43, 0xc0, 0xde], false]]) {
    writeFileSync(join(dir, 'h.lib'), Buffer.from(bytes));
    const r = await check(asked, { LIB: dir });
    assert.equal(r.complete, complete, r.reasons.join('; '));
  }
  assert.equal((await check(asked)).complete, false, 'and in none of the directories it is not found');
  // The control: LINK is a common name in a makefile, and no ELF linker reads it.
  assert.equal((await check(command('/usr/bin/ld', '-m', 'elf_x86_64', '-o', 'app', obj), { LINK: 'cc' })).complete, true);
});

test('clang\'s own LLVMgold.so is exempt only where clang put it', { skip: noFake }, async (t) => {
  const dir = fixture(t);
  const cc = fakeCompiler(dir, '');
  const own = makePlugin(join(cc.prefix, 'lib'), 'LLVMgold.so', 'the toolchain\'s own');
  const other = makePlugin(dir, 'LLVMgold.so', 'same name, elsewhere');
  const added = `${cc.prefix}/bin/../lib/LLVMgold.so`;
  const linker = (p) => command('/usr/bin/ld.bfd', '-o', 'app', '-plugin', p, '-plugin-opt=mcpu=x86-64', 'a.o');

  fakeCompiler(dir, linker(added));
  assert.deepEqual(ids(await checkPlugins({ policy: policyAllowing(), argv: [cc.path, 'a.o'], env: {} })), []);
  // Found through PATH and a symlink, as `clang-18` is on Debian.
  mkdirSync(join(dir, 'path'));
  symlinkSync(cc.path, join(dir, 'path', 'clang-99'));
  assert.deepEqual(ids(await checkPlugins({
    policy: policyAllowing(), argv: ['clang-99', 'a.o'], env: { PATH: `${join(dir, 'path')}:/usr/bin:/bin` },
  })), []);

  // The same name from another directory, and the same file asked for by hand.
  fakeCompiler(dir, linker(other.path));
  assert.deepEqual(ids(await checkPlugins({ policy: policyAllowing(), argv: [cc.path, 'a.o'], env: {} })), ['VG-PLG-002']);
  fakeCompiler(dir, linker(added));
  assert.deepEqual(ids(await checkPlugins({
    policy: policyAllowing(), argv: [cc.path, 'a.o', `-Wl,-plugin,${own.path}`], env: {},
  })), ['VG-PLG-002']);

  // Inside the prefix by name only: the file it resolves to is elsewhere.
  rmSync(own.path);
  symlinkSync(other.path, own.path);
  assert.deepEqual(ids(await checkPlugins({ policy: policyAllowing(), argv: [cc.path, 'a.o'], env: {} })), ['VG-PLG-002']);
});

test('a config file or a response file the compiler would not report is incomplete', { skip: noFake }, async (t) => {
  const dir = fixture(t);
  writeFileSync(join(dir, 'a.o'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0]));
  writeFileSync(join(dir, 'x.rsp'), '-O2');
  const a = join(dir, 'a.o');
  const check = (cc, ...argv) => checkPlugins({ policy: policyAllowing(), argv: [cc.path, a, ...argv], env: {} });

  // Refused by the compiler.
  const failing = fakeCompiler(dir, 'error: no\n', { accepts: false });
  for (const extra of [['--config=x.cfg'], ['--config', 'x.cfg'], ['--config-user-dir=x'], [`@${join(dir, 'x.rsp')}`]]) {
    const r = await check(failing, ...extra);
    assert.equal(r.complete, false, extra.join(' '));
    assert.ok(r.reasons.some((x) => /-###/.test(x)), r.reasons.join('; '));
  }
  assert.equal((await check(failing)).complete, true, 'nothing on this line needed the second reading');

  // Accepted, and nothing printed: a compiler that is not clang.
  const silent = fakeCompiler(dir, '');
  assert.equal((await check(silent, '--config=x.cfg')).complete, false);
  const alone = await check(silent);
  assert.equal(alone.complete, true);
  assert.equal(alone.effective.available, false, 'the missing reading is on record');
  assert.match(alone.effective.reason, /printed no command/);

  // Printed, and not readable.
  const garbled = fakeCompiler(dir, ' "/usr/bin/ld" "a\\n"\n');
  assert.equal((await check(garbled)).complete, false);

  // Printed with an @file that is not there.
  const hiding = fakeCompiler(dir, command('/usr/bin/ld', '-o', 'app', a, '@gone.rsp'));
  const h = await check(hiding);
  assert.equal(h.complete, false);
  assert.ok(h.reasons.some((x) => /@gone\.rsp could not be read/.test(x)));
});

test('an @name in a printed command is a file only if there is one', { skip: noFake }, async (t) => {
  // clang prints `-I@scope` as two tokens, and -cc1 opens a file of that name if it can.
  const dir = fixture(t);
  writeFileSync(join(dir, 'a.c'), 'int a;\n'); mkdirSync(join(dir, 'd'));
  const plug = makePlugin(dir, 'libX.so', 'bytes');
  writeFileSync(join(dir, 'flags'), `-fplugin=${plug.path}`);
  const src = join(dir, 'a.c');
  const check = (name) => {
    const cc = fakeCompiler(dir, command('/usr/bin/clang', '-cc1', '-emit-obj', '-I', name, src));
    return checkPlugins({ policy: policyAllowing(), argv: [cc.path, '-c', src, `-I${name}`], env: { PATH: '/usr/bin:/bin' } });
  };
  const absent = await check(`@${dir}/scope`);
  assert.equal(absent.complete, true, absent.reasons.join('; '));
  const directory = await check(`@${dir}/d`);
  assert.ok(directory.reasons.some((x) => /@d could not be read/.test(x)), directory.reasons.join('; '));
  assert.deepEqual(ids(await check(`@${dir}/flags`)), ['VG-PLG-002']);
});

test('a program that links and is no linker is not vouched for', { skip: noFake }, async (t) => {
  // gcc takes linker options from its specs, and an offload wrapper starts a
  // linker of its own. linker-plugins-e2e runs a plugin by both.
  const dir = fixture(t);
  writeFileSync(join(dir, 'a.c'), 'int a;\n');
  const src = join(dir, 'a.c');
  const check = async (printed, ...argv) => {
    const cc = fakeCompiler(dir, command('/usr/bin/clang', '-cc1', '-emit-obj', '-o', '/tmp/a-1.o', src) + printed);
    return checkPlugins({ policy: policyAllowing(), argv: [cc.path, src, ...argv], env: { PATH: '/usr/bin:/bin' } });
  };
  for (const name of ['gcc', 'clang-linker-wrapper']) {
    const r = await check(command(`/opt/${name}`, '-o', 'app', '/tmp/a-1.o'));
    assert.equal(r.complete, false, name);
    assert.ok(r.reasons.some((x) => x.startsWith(`${name} is not a linker known here`)), r.reasons.join('; '));
    assert.equal(r.pipeline.available, true, 'the source is still read');
    // Beside one that is known, and on a line where `-c` is the value of an option.
    const link = command(`/opt/${name}`, '-o', 'app', '/tmp/a-1.o');
    assert.equal((await check(command('/opt/lld', '-flavor', 'gnu', '-o', 'x', '/tmp/a-1.o') + link)).complete, false, `lld and ${name}`);
    assert.equal((await check(link, '--param', '-c')).complete, false, `${name} --param -c`);
  }
  // The controls: linkers, an archiver, an assembler in front of a linker, and a
  // line that links nothing.
  for (const name of ['ld', 'x86_64-w64-mingw32-ld', 'ld.lld-18', 'wasm-ld', 'ld64.lld', 'mold', 'ld.bfd', 'llvm-ar']) {
    const r = await check(command(`/opt/${name}`, '-o', 'app', '/tmp/a-1.o'));
    assert.equal(r.complete, true, `${name}: ${r.reasons.join('; ')}`);
  }
  // A linker of another name behind a link that clang found as `ld.next`.
  writeFileSync(join(dir, 'next'), ''); symlinkSync('next', join(dir, 'ld.next'));
  assert.equal((await check(command(join(dir, 'ld.next'), '-o', 'app', '/tmp/a-1.o'))).complete, true);
  assert.equal((await check(command('/opt/as', '-o', '/tmp/a-1.o') + command('/opt/ld', '-o', 'app', '/tmp/a-1.o'), '-fno-integrated-as')).complete, true);
  // Programs that assemble, pack or copy, on a line that stops there.
  for (const name of ['as', 'llvm-ar', 'objcopy', 'ptxas', 'clang-offload-packager']) {
    const r = await check(command(`/opt/${name}`, '-o', 'a.o', '/tmp/a-1.o'), '-c');
    assert.equal(r.complete, true, `${name}: ${r.reasons.join('; ')}`);
  }
});

test('a printed command that is not text is not read as one', { skip: noFake }, async (t) => {
  const dir = fixture(t);
  writeFileSync(join(dir, 'a.c'), 'int a;\n');
  const src = join(dir, 'a.c');
  const cc1 = Buffer.from(command('/usr/bin/clang', '-cc1', '-emit-obj', '-I', '?', src));
  const check = (byte) => {
    const cc = fakeCompiler(dir, Buffer.from(cc1.map((b) => (b === 0x3f ? byte : b))));
    return checkPlugins({ policy: policyAllowing(), argv: [cc.path, '-c', src], env: { PATH: '/usr/bin:/bin' } });
  };
  assert.equal((await check(0x61)).complete, true, 'control');
  const r = await check(0xff);
  assert.equal(r.complete, false);
  assert.ok(r.reasons.includes('a command printed by the compiler under -### could not be parsed'), r.reasons.join('; '));
});

test('what a config file adds to a link decides whether it has a pipeline', { skip: noFake }, async (t) => {
  const dir = fixture(t);
  const at = (name, bytes) => { writeFileSync(join(dir, name), Buffer.from([...bytes, 0, 0, 0, 0])); return join(dir, name); };
  const obj = at('a.o', [0x7f, 0x45, 0x4c, 0x46]);
  const bc = at('added.o', [0x42, 0x43, 0xc0, 0xde]);
  writeFileSync(join(dir, 'a.c'), 'int a;\n');
  const src = join(dir, 'a.c');
  const policy = { ...policyAllowing(), toolchain: { allowedPassPipeline: ['annotation2metadata', 'function(sroa)'] } };
  const check = (printed, ...argv) => {
    const cc = fakeCompiler(dir, printed);
    return checkPlugins({ policy, argv: [cc.path, ...argv], env: { PATH: '/usr/bin:/bin' } });
  };
  const ld = (...inputs) => command('/usr/bin/ld', '-o', 'app', ...inputs);
  const cc1 = (...extra) => command('/usr/bin/clang', '-cc1', '-emit-obj', ...extra, '-o', '/tmp/a-1.o', src);
  // The temporary object is not there: nothing has been compiled yet.

  // Objects only, on the command line.
  assert.equal((await check(ld(obj), obj)).pipeline.applicable, false);
  assert.equal((await check(ld(obj, bc), obj)).complete, false, 'an added bitcode object');
  const added = await check(cc1('-main-file-name', 'more.c') + ld(obj, '/tmp/a-1.o'), obj);
  assert.ok(added.reasons.includes('the compiler reports a compilation the command line does not show: more.c'), added.reasons.join('; '));
  assert.ok(!(await check(cc1() + ld(obj, '/tmp/a-1.o'), obj)).reasons.join().includes('/'), 'a command with no name for its source');

  // One step. The policy constrains the pipeline, so a second one is a question.
  const plain = await check(cc1() + ld('/tmp/a-1.o'), src, '-o', 'app');
  assert.equal(plain.complete, true, plain.reasons.join('; '));
  assert.deepEqual(ids(plain), []);
  assert.equal((await check(cc1('-flto=full') + ld('/tmp/a-1.o'), src, '-o', 'app')).complete, false, 'an added -flto');
  assert.equal((await check(cc1() + ld('/tmp/a-1.o', bc), src, '-o', 'app')).complete, false, 'an added bitcode object');
  assert.equal((await check(cc1('-flto=full'), '-c', src)).complete, true, 'nothing is linked by -c');
});

// ── A refused plugin is not run on the way to being refused ────────────────

test('the shadow compile is not run once a load is refused', { skip: noFake }, async (t) => {
  const dir = fixture(t);
  const plug = makePlugin(dir, 'libMarker.so', 'unlisted bytes');
  writeFileSync(join(dir, 'a.c'), 'int a;\n');
  const src = join(dir, 'a.c');
  const cc = fakeCompiler(dir, command('/usr/bin/clang', '-cc1', `-fpass-plugin=${plug.path}`, src));
  const argv = [cc.path, '-c', src, `-fpass-plugin=${plug.path}`];

  const refused = await checkPlugins({ policy: policyAllowing(), argv, env: { PATH: '/usr/bin:/bin' } });
  assert.deepEqual(ids(refused), ['VG-PLG-002']);
  assert.equal(cc.ran(), '', 'the plugin would have run inside this invocation');
  assert.equal(refused.complete, false);
  assert.match(refused.pipeline.reason, /shadow compile was not run/);

  // Controls. An authorised plugin is still observed, and so is one whose
  // finding the policy's own threshold lets through: the build runs it anyway.
  const listed = await checkPlugins({ policy: policyAllowing(plug), argv, env: { PATH: '/usr/bin:/bin' } });
  assert.equal(listed.pipeline.available, true, listed.pipeline.reason);
  assert.match(cc.ran(), /-print-pipeline-passes/);
  const tolerant = await checkPlugins({ policy: { ...policyAllowing(), failOn: 'critical' }, argv, env: { PATH: '/usr/bin:/bin' } });
  assert.equal(tolerant.pipeline.available, true);
});

test('the shadow compile is not run when the compiler would not say what the line loads', { skip: noFake }, async (t) => {
  // The shadow command drops `-o`, so it can be a line clang accepts where the
  // caller's was not. What a config file adds to it is then unread.
  const dir = fixture(t);
  writeFileSync(join(dir, 'a.c'), 'int a;\n');
  const src = join(dir, 'a.c');
  const env = { PATH: '/usr/bin:/bin' };
  const cc1 = command('/usr/bin/clang', '-cc1', src);
  for (const [name, printed, accepts] of [
    ['refused', 'clang: error: argument to \'-o\' is missing\n', false],
    ['nothing printed', '', true],
    ['not readable', cc1 + ' "/usr/bin/ld" "a\\n"\n', true],
  ]) {
    const cc = fakeCompiler(dir, printed, { accepts });
    const r = await checkPlugins({ policy: policyAllowing(), argv: [cc.path, '-c', src, '-o'], env });
    assert.equal(cc.ran(), '', name);
    assert.equal(r.complete, false, name);
    assert.match(r.pipeline.reason, /shadow compile was not run/, name);
  }
  const cc = fakeCompiler(dir, cc1);
  await checkPlugins({ policy: policyAllowing(), argv: [cc.path, '-c', src], env });
  assert.match(cc.ran(), /-print-pipeline-passes/, 'control');
});

test('the shadow compile writes to a directory of its own, and to nothing the line names', { skip: noFake }, async (t) => {
  const dir = fixture(t);
  writeFileSync(join(dir, 'a.c'), 'int a;\n'); writeFileSync(join(dir, 'b.c'), 'int b;\n');
  const src = join(dir, 'a.c');
  const other = join(dir, 'b.c');
  const cc1 = (f) => command('/usr/bin/clang', '-cc1', '-emit-obj', f);
  const cc = fakeCompiler(dir, cc1(src) + cc1(other));
  await checkPlugins({
    policy: policyAllowing(),
    argv: [cc.path, '-c', src, '-O2', '-MMD', '-MF', 'a.d', '-MFb.d', '-MTa.o', '-MJ', 'db.json', '-MJdb2.json', '-dumpdir', 'pre-', '-DM=-MF', '-oout', '-o', 'out',
      '-foptimization-record-file=r', '-ftime-trace=t', '-save-temps', '-Wp,-MMD,c.d', '--serialize-diagnostics', 'd',
      '-gen-cdb-fragment-path', 'cdb', '-fproc-stat-report=s', '-march=x86-64', '--', other],
    env: { PATH: '/usr/bin:/bin' },
  });
  const lines = cc.ran().trim().split('\n');
  assert.equal(lines.length, 2, 'one compile per source');
  lines.forEach((line, k) => {
    const m = /^(.*) -o (\S+)\/unit\.o --(.*)$/.exec(line);
    assert.ok(m, line);
    assert.equal(m[1], `-c ${k === 0 ? `${src} ` : ''}-O2 -MMD -MTa.o -DM=-MF -march=x86-64 -c -Qunused-arguments -mllvm -print-pipeline-passes`);
    assert.equal(m[3], k === 0 ? '' : ` ${other}`);
    assert.ok(m[2].startsWith(join(tmpdir(), 'vg-shadow-')), m[2]);
    assert.equal(existsSync(m[2]), false, 'and the directory is gone');
  });
});

test('only a source the compiler would run passes over is waited for', { skip: noFake }, async (t) => {
  const dir = fixture(t);
  for (const f of ['a.c', 'q.S', 'b.c']) writeFileSync(join(dir, f), '\n');
  const [a, q, b] = ['a.c', 'q.S', 'b.c'].map((f) => join(dir, f));
  const check = async (printed, ...argv) => {
    rmSync(join(dir, 'ran'), { force: true });
    const cc = fakeCompiler(dir, printed);
    const r = await checkPlugins({ policy: policyAllowing(), argv: [cc.path, ...argv], env: { PATH: '/usr/bin:/bin' } });
    return [r.complete, r.pipeline.applicable, r.pipeline.units.map((u) => basename(u.source))];
  };
  const cc1 = (...x) => command('/usr/bin/clang', '-cc1', ...x);
  const as = command('/usr/bin/clang', '-cc1as', '-o', 'q.o', '/tmp/q-1.s');
  for (const action of ['-E', '-Eonly', '-fsyntax-only', '-analyze', '-emit-pch', '-emit-header-unit', '-emit-module', '-emit-module-interface']) {
    assert.deepEqual(await check(cc1(action, a), '-E', a), [true, false, []], action);
    assert.deepEqual(await check(cc1(action, '-emit-obj', a), '-E', a), [true, true, ['a.c']], `${action}, overruled`);
  }
  assert.deepEqual(await check(cc1('-emit-pch', '-fmodule-format=obj', a), a), [true, true, ['a.c']]);
  assert.deepEqual(await check(cc1('-E', q) + as, '-c', q), [true, false, []]);
  assert.deepEqual(await check(cc1('-E', '-main-file-name', 'q.S', q) + as + cc1('-emit-obj', '-main-file-name', 'a.c', a), '-c', q, a), [true, true, ['a.c']]);
  // The object of a separate assembler is machine code, and not there yet.
  const linked = command('/usr/bin/as', '-o', '/tmp/q-1.o', '/tmp/q-1.s') + command('/usr/bin/ld.bfd', '-o', 'app', '/tmp/q-1.o');
  assert.deepEqual(await check(cc1('-E', '-main-file-name', 'q.S', q) + linked, '-fno-integrated-as', q), [true, false, []]);
  // An action this has not heard of runs passes, until it is known not to.
  assert.deepEqual(await check(cc1('-of-next-year', a), '-c', a), [true, true, ['a.c']]);
  // A command over a file the line does not name: nothing is left out.
  assert.deepEqual(await check(cc1('-emit-obj', '/tmp/a-1.i'), '-c', a, b), [true, true, ['a.c', 'b.c']]);
  // One with a suffix not known here: there is a pipeline, and it was not read.
  assert.deepEqual(await check(cc1('-emit-obj', join(dir, 'a.next')), '-c', join(dir, 'a.next')), [false, true, []]);
});

test('a pipeline from a compile that failed is not one, and part of the sources is not all', { skip: noFake }, async (t) => {
  const dir = fixture(t);
  for (const f of ['a.c', 'b.c']) writeFileSync(join(dir, f), 'int x;\n');
  const [a, b] = ['a.c', 'b.c'].map((f) => join(dir, f));
  const cc1 = (f) => command('/usr/bin/clang', '-cc1', '-emit-obj', f);
  const policy = { ...policyAllowing(), toolchain: { allowedPassPipeline: ['annotation2metadata', 'function(sroa)'] } };
  const check = (options) => {
    const cc = fakeCompiler(dir, cc1(a) + cc1(b), options);
    return checkPlugins({ policy, argv: [cc.path, '-c', a, b], env: { PATH: '/usr/bin:/bin' } });
  };
  const all = await check({});
  assert.deepEqual([all.complete, all.pipeline.unitCount, ids(all)], [true, 2, []]);
  const part = await check({ fails: 'b.c' });
  assert.deepEqual([part.complete, part.pipeline.available, part.pipeline.unitCount], [false, false, 1]);
  assert.match(part.pipeline.reason, /no pipeline for 1 of 2 source input\(s\): b\.c \(exit 1\)/);
  assert.deepEqual(ids(part), ['VG-PLG-004'], 'a constrained pipeline that was not seen is not agreement');
});

test('a source is compiled once more only where the answer needs its object', { skip: noFake }, async (t) => {
  const dir = fixture(t);
  const src = join(dir, 'a.c');
  writeFileSync(src, 'int a;\n');
  const runs = async (linker, toolchain, ...more) => {
    rmSync(join(dir, 'ran'), { force: true });
    const cc = fakeCompiler(dir, command('/usr/bin/clang', '-cc1', '-emit-obj', '-main-file-name', 'a.c', '-o', '/tmp/a-1.o', src)
      + command(linker, '-o', 'app', '/tmp/a-1.o'));
    await checkPlugins({ policy: { ...policyAllowing(), toolchain }, argv: [cc.path, src, ...more], env: { PATH: '/usr/bin:/bin' } });
    return cc.ran().split('\n').filter(Boolean).length;
  };
  const allowedPassPipeline = ['annotation2metadata', 'function(sroa)'];
  assert.equal(await runs('/usr/bin/ld.lld', {}), 1);
  assert.equal(await runs('/usr/bin/ld.lld', { allowedPassPipeline }), 2);
  // GNU ld does not read what an object asks for.
  assert.equal(await runs('/usr/bin/ld.bfd', { allowedPassPipeline }), 1);
  // Either run would execute a plugin that is about to be refused.
  assert.equal(await runs('/usr/bin/ld.lld', { allowedPassPipeline }, '-fpass-plugin=./unlisted.so'), 0);
});

test('the compiler\'s own message reaches a reason without its paths', { skip: noFake }, async (t) => {
  const dir = fixture(t);
  writeFileSync(join(dir, 'a.c'), 'int a;\n');
  const src = join(dir, 'a.c');
  const cc = fakeCompiler(dir, command('/usr/bin/clang', '-cc1', '-emit-obj', src), { shadow: `error: cannot read '${dir}/x.h' (${dir}/y.h)` });
  const r = await checkPlugins({ policy: policyAllowing(), argv: [cc.path, '-c', src], env: { PATH: '/usr/bin:/bin' } });
  assert.equal(r.complete, false);
  assert.match(r.reasons.join(), /cannot read 'x\.h' \(y\.h\)/);
  assert.ok(!r.reasons.join().includes(dir));
});

// ── The boundary this file deliberately does not cross ─────────────────────

test('no pipeline is captured here, and that is reported rather than assumed', async (t) => {
  const dir = fixture(t);
  const plug = makePlugin(dir, 'libObserver.so', 'authorised bytes');

  const r = await checkPlugins({
    policy: policyAllowing(plug),
    argv: ['clang-18', `-fpass-plugin=${plug.path}`, '-c'],
    env: {},
  });

  assert.equal(r.pipeline.available, false);
  assert.match(r.pipeline.reason, /source input/);
  assert.equal(r.complete, false, 'a pipeline that was not captured is not a pipeline that agreed');
});
