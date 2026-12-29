import test from 'node:test';
import assert from 'node:assert/strict';

import { normalise } from '../lib/cmdline.mjs';
import { checkFlags, tokenMatches } from '../lib/flags.mjs';
import { CFG } from '../lib/findings.mjs';

const base = { policyVersion: 'policy-v0', failOn: 'high' };

test('matching is exact unless the pattern asks for more', () => {
  assert.equal(tokenMatches('-O2', '-O2'), true);
  // The failure a substring check makes: a different flag that shares a prefix.
  assert.equal(tokenMatches('-fstack-protector-strong', '-fstack-protector'), false);
  assert.equal(tokenMatches('-fstack-protector-strong', '-fstack-protector*'), true);
  assert.equal(tokenMatches('-fsanitize=address', '-fsanitize='), true);
  assert.equal(tokenMatches('-fsanitize', '-fsanitize='), false);
  // And the failure it makes in the other direction: a longer flag matching a shorter pattern.
  assert.equal(tokenMatches('-O2x', '-O2'), false);
});

test('a forbidden flag is VG-CFG-002', () => {
  const n = normalise(['a.c', '-fno-stack-protector']);
  const { findings } = checkFlags(n, { ...base, flags: { forbidden: ['-fno-stack-protector'] } });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].id, CFG.FORBIDDEN_FLAG);
  assert.equal(findings[0].severity, 'high');
  assert.equal(findings[0].where.kind, 'invocation');
});

test('a forbidden flag hidden behind -Xclang is still found, and the finding says so', () => {
  const n = normalise(['a.c', '-Xclang', '-load', '-Xclang', 'libEvil.so']);
  const { findings } = checkFlags(n, { ...base, flags: { forbidden: ['-load'] } });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].id, CFG.FORBIDDEN_FLAG);
  assert.match(findings[0].detail, /-Xclang/);
});

test('a missing required flag is VG-CFG-004', () => {
  const n = normalise(['a.c']);
  const { findings } = checkFlags(n, { ...base, flags: { required: ['-fstack-protector-strong'] } });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].id, CFG.REQUIRED_FLAG_MISSING);
});

test('a required flag that is present produces nothing', () => {
  const n = normalise(['a.c', '-fstack-protector-strong']);
  const { findings, detail } = checkFlags(n, { ...base, flags: { required: ['-fstack-protector-strong'] } });
  assert.equal(findings.length, 0);
  assert.deepEqual(detail.required, [{ pattern: '-fstack-protector-strong', present: true }]);
});

test('an optimisation level outside the evaluated set is VG-CFG-003', () => {
  const n = normalise(['a.c', '-O3']);
  const { findings } = checkFlags(n, { ...base, flags: { optLevels: ['-O1', '-O2'] } });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].id, CFG.OPT_LEVEL_NOT_EVALUATED);
  assert.equal(findings[0].severity, 'medium');
});

test('no -O at all means -O0, which a policy that lists only -O2 has not evaluated', () => {
  const n = normalise(['a.c']);
  const { findings, detail } = checkFlags(n, { ...base, flags: { optLevels: ['-O2'] } });
  assert.equal(detail.optLevel.effective, '-O0');
  assert.equal(findings.length, 1);
  assert.equal(findings[0].id, CFG.OPT_LEVEL_NOT_EVALUATED);
});

test('an absent flags block constrains nothing', () => {
  const n = normalise(['a.c', '-O3', '-fno-stack-protector']);
  const { findings } = checkFlags(n, base);
  assert.equal(findings.length, 0);
});

// ── The command line is argv edited by the environment ─────────────────────
//
// clang rewrites its own argument list from CCC_OVERRIDE_OPTIONS before it does
// anything else. A flag check that reads argv alone answers about a command
// line that was not compiled — measured: `CCC_OVERRIDE_OPTIONS='+-O0'` on a
// `-O2` invocation produced an object byte-identical to a plain `-O0` build
// while the record said `-O2` and filed no finding at all. These cases exist so
// that regression is visible as a red test rather than as a quiet pass.

test('a forbidden flag appended from the environment is still forbidden', () => {
  const n = normalise(['a.c', '-O2']);
  const policy = { ...base, flags: { forbidden: ['-fno-stack-protector'] } };
  assert.equal(checkFlags(n, policy).findings.length, 0, 'argv alone is clean');
  const { findings, complete } = checkFlags(n, policy, {
    CCC_OVERRIDE_OPTIONS: '+-fno-stack-protector',
  });
  assert.equal(complete, true);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].id, CFG.FORBIDDEN_FLAG);
});

test('the prepend operator is covered too, not just append', () => {
  const n = normalise(['a.c', '-O2']);
  const { findings } = checkFlags(n, { ...base, flags: { forbidden: ['-load'] } }, {
    CCC_OVERRIDE_OPTIONS: '^-load',
  });
  assert.equal(findings.length, 1);
});

test('an appended -O beats the one in argv, because clang takes the last', () => {
  const n = normalise(['a.c', '-O2']);
  const policy = { ...base, flags: { optLevels: ['-O2'] } };
  assert.equal(checkFlags(n, policy).detail.optLevel.effective, '-O2');

  const { findings, detail } = checkFlags(n, policy, { CCC_OVERRIDE_OPTIONS: '+-O0' });
  assert.equal(detail.optLevel.effective, '-O0');
  assert.equal(detail.optLevel.fromEnvironment, true);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].id, CFG.OPT_LEVEL_NOT_EVALUATED);
});

test('a prepended -O loses to argv, for the same reason', () => {
  const n = normalise(['a.c', '-O2']);
  const { detail } = checkFlags(n, { ...base, flags: { optLevels: ['-O2'] } }, {
    CCC_OVERRIDE_OPTIONS: '^-O0',
  });
  assert.equal(detail.optLevel.effective, '-O2');
});

test('a rewrite operator makes the check incomplete, not a finding about the build', () => {
  const n = normalise(['a.c', '-O2']);
  const { findings, complete, detail } = checkFlags(n, { ...base, flags: { forbidden: ['-load'] } }, {
    CCC_OVERRIDE_OPTIONS: 's/-O2/-O0/',
  });
  assert.equal(complete, false, 'an unreplayable edit is not a completed check');
  assert.equal(detail.environmentOverride.recoverable, false);
  // Reported, but below any threshold that would call it a violation: we did
  // not find something wrong, we found that we cannot tell.
  assert.equal(findings.length, 1);
  assert.equal(findings[0].id, CFG.COMMAND_LINE_UNRECOVERABLE);
  assert.equal(findings[0].severity, 'low');
});

test('every -O spelling is a level, so none of them passes for -O0 or for an earlier one', () => {
  const policy = { ...base, flags: { optLevels: ['-O0', '-O2'] } };
  for (const [line, effective] of [
    [['-Ofast'], '-Ofast'], [['-O2', '-Ofast'], '-Ofast'], [['-Og'], '-Og'], [['-O4'], '-O3'], [['-O2', '--optimize=3'], '-O3'],
    [['-O2', '-Xclang', '-O1'], '-O1'], [['-Xclang=-O3', '-O2'], '-O3'],
  ]) {
    const { findings, detail } = checkFlags(normalise(['a.c', ...line]), policy);
    assert.equal(detail.optLevel.effective, effective, line.join(' '));
    assert.deepEqual(findings.map((f) => f.id), [CFG.OPT_LEVEL_NOT_EVALUATED], line.join(' '));
  }
  assert.equal(checkFlags(normalise(['a.c', '-O2']), policy, { CCC_OVERRIDE_OPTIONS: '+-Ofast' }).detail.optLevel.effective, '-Ofast');
});

test('a config file can hold the flag the policy asks about, so the check is not complete', () => {
  const n = normalise(['a.c', '--config=x.cfg', '-O2']);
  for (const flags of [{ forbidden: ['-fno-stack-protector'] }, { required: ['-fPIE'] }]) {
    const { findings, complete } = checkFlags(n, { ...base, flags });
    assert.equal(complete, false);
    assert.ok(findings.some((f) => f.id === CFG.COMMAND_LINE_UNRECOVERABLE && f.severity === 'low'));
  }
  // The line's own -O comes last, so it decides. Without one, the file may.
  assert.equal(checkFlags(n, { ...base, flags: { optLevels: ['-O2'] } }).complete, true);
  assert.equal(checkFlags(normalise(['a.c', '--config', 'x.cfg']), { ...base, flags: { optLevels: ['-O0'] } }).complete, false);
  assert.equal(checkFlags(n, base).complete, true, 'a policy that asks nothing about flags');
});

test('an unrecognised operator is unrecoverable rather than ignored', () => {
  const n = normalise(['a.c']);
  const { complete } = checkFlags(n, base, { CCC_OVERRIDE_OPTIONS: '!-O0' });
  assert.equal(complete, false);
});

test('an empty or absent override changes nothing', () => {
  const n = normalise(['a.c', '-O2']);
  for (const env of [{}, { CCC_OVERRIDE_OPTIONS: '' }, { CCC_OVERRIDE_OPTIONS: '   ' }]) {
    const { findings, complete, detail } = checkFlags(n, { ...base, flags: { optLevels: ['-O2'] } }, env);
    assert.equal(complete, true);
    assert.equal(findings.length, 0);
    assert.equal(detail.environmentOverride.present, false);
  }
});

// ── The same option in another spelling (./flag-spelling.test.mjs has the tables) ──

const required = (pattern, ...argv) => checkFlags(normalise(['a.c', ...argv]), { ...base, flags: { required: [pattern] } });
const forbidden = (pattern, ...argv) => checkFlags(normalise(['a.c', ...argv]), { ...base, flags: { forbidden: [pattern] } });

test('a finding quotes the option as it was written, and says why it counts', () => {
  for (const [argv, written] of [
    [['-D', 'NDEBUG'], '-D NDEBUG'], [['-Wp,-D,NDEBUG'], '-Wp,-D,NDEBUG'], [['-Xclang', '-D', '-Xclang', 'NDEBUG'], '-Xclang -D -Xclang NDEBUG'], [['-DNDEBUG=1'], '-DNDEBUG=1'],
  ]) {
    const { findings, detail } = forbidden('-DNDEBUG', ...argv);
    assert.equal(findings[0].detail, `flags.forbidden lists \`-DNDEBUG\`; the command line has \`${written}\`, which defines NDEBUG.`);
    assert.deepEqual(detail.forbidden, [{ pattern: '-DNDEBUG', present: true, token: written }]);
  }
  const env = checkFlags(normalise(['a.c']), { ...base, flags: { forbidden: ['-DNDEBUG'] } }, { CCC_OVERRIDE_OPTIONS: '+-DNDEBUG=1' });
  assert.match(env.findings[0].detail, /`-DNDEBUG=1`, which defines NDEBUG \(from CCC_OVERRIDE_OPTIONS\)/);
  // The token as the policy writes it: what was recorded before.
  assert.equal(forbidden('-DNDEBUG', '-DNDEBUG').findings[0].detail, 'flags.forbidden lists `-DNDEBUG`; the command line has `-DNDEBUG`.');
});

test('a forbidden definition with a value is that value, and a forbidden undefinition is one', () => {
  assert.equal(forbidden('-DLEVEL=0', '-D', 'LEVEL=0').findings.length, 1);
  assert.equal(forbidden('-DLEVEL=0', '-DLEVEL=1').findings.length, 0);
  assert.equal(forbidden('-DLEVEL=1', '-DLEVEL').findings.length, 1, '-DLEVEL is -DLEVEL=1');
  assert.equal(forbidden('-DLEVEL=*', '-D', 'LEVEL=7').findings.length, 1);
  assert.equal(forbidden('-DLEVEL=*', '-D', 'LEVELS=7').findings.length, 0);
  assert.equal(forbidden('-U_FORTIFY_SOURCE', '-Wp,-U_FORTIFY_SOURCE').findings.length, 1);
  assert.equal(forbidden('-U_FORTIFY_SOURCE', '-D_FORTIFY_SOURCE=2').findings.length, 0);
});

test('a required definition is met in every spelling', () => {
  for (const argv of [
    ['-DHARDEN=1'], ['-D', 'HARDEN=1'], ['-DHARDEN'], ['--define-macro=HARDEN=1'], ['--define-macro', 'HARDEN'], ['-Wp,-DHARDEN=1'], ['-Wp,-UHARDEN,-DHARDEN=1'],
    ['-UHARDEN', '-DHARDEN=1'], ['-DHARDEN=2', '-UHARDEN', '-DHARDEN'],
    // -Wp, is read behind the plain options, wherever it stands.
    ['-Wp,-DHARDEN=1', '-UHARDEN'],
  ]) assert.deepEqual(required('-DHARDEN=1', ...argv).findings, [], argv.join(' '));
});

test('a required definition that is undone, changed or for another compile is missing', () => {
  const level = '-D_FORTIFY_SOURCE=2';
  for (const [pattern, ...argv] of [
    [level], [level, '-D_FORTIFY_SOURCE=0'], [level, '-D_FORTIFY_SOURCE'], [level, level, '-U_FORTIFY_SOURCE'], [level, level, '-D_FORTIFY_SOURCE=0'],
    [level, '-D', '_FORTIFY_SOURCE=2', '-Wp,-U_FORTIFY_SOURCE'], [level, '-Wp,-U_FORTIFY_SOURCE', level], [level, '-I', level], [level, '-Xarch_device', level],
    // The name alone is -D…=1. Any value would let the one that switches it off pass.
    ['-D_FORTIFY_SOURCE', '-D_FORTIFY_SOURCE=0'],
  ]) assert.deepEqual(required(pattern, ...argv).findings.map((f) => f.id), [CFG.REQUIRED_FLAG_MISSING], argv.join(' '));
  assert.match(required(level, level, '-Wp,-U_FORTIFY_SOURCE').findings[0].detail, /the line has `-D_FORTIFY_SOURCE=2`, but `-Wp,-U_FORTIFY_SOURCE` is read after it and replaces it/);
});

test('any option is found under its other names, and not under a longer one', () => {
  for (const [pattern, ...argv] of [
    ['-w', '--no-warnings'], ['-nostdlib', '--no-standard-libraries'], ['-std=c89', '--std=c89'], ['--std=c89', '-std=c89'], ['-static', '--static'],
    ['-fcf-protection=none', '-fcf-protection=none'], ['-include x.h', '-include', 'x.h'], ['-includex.h', '--include=x.h'], ['-I*', '-I', 'x'],
    ['-fsanitize=address', '-Wp,-fsanitize=address'], ['-flto', '-flto=full'],
  ]) assert.equal(forbidden(pattern, ...argv).findings.length, 1, `${pattern} ${argv.join(' ')}`);
  for (const [pattern, ...argv] of [['-w', '--warn-shadow'], ['-static', '--static-pie'], ['-I*', '-include', 'x'], ['-flto', '-flto=thin'], ['-W', '-Wall']]) {
    assert.equal(forbidden(pattern, ...argv).findings.length, 0, `${pattern} ${argv.join(' ')}`);
  }
  assert.deepEqual(required('-fcf-protection=full', '-fcf-protection').findings, []);
  assert.deepEqual(required('-std=c11', '--std', 'c11').findings, []);
  assert.equal(required('-fcf-protection=full', '-fcf-protection=branch').findings.length, 1);
  // gcc-13 raises the level on `-Wp,-O2`, clang-18 does not (measured).
  assert.equal(required('-O2', '-Wp,-O2').findings.length, 1);
});

test('a linker option is found through every route to the linker', () => {
  for (const argv of [['-Wl,-z,relro'], ['-Wl,-z,relro,-z,now'], ['-Wl,--as-needed,-z,relro'], ['-Wl,-z', '-Wl,relro'], ['-Wl,-zrelro'], ['-z', 'relro'], ['-Xlinker', '-z', '-Xlinker', 'relro']]) {
    assert.deepEqual(required('-Wl,-z,relro', ...argv).findings, [], argv.join(' '));
    assert.equal(forbidden('-z relro', ...argv).findings.length, 1, argv.join(' '));
  }
  for (const argv of [['-Wl,-z,now'], ['-Wl,relro,-z'], ['-Wl,-z,norelro'], ['-Wl,-z,relrox']]) assert.equal(required('-Wl,-z,relro', ...argv).findings.length, 1, argv.join(' '));
});

test('a linker option with a wildcard value is found through every route, and written in any way', () => {
  const rpath = [['-Wl,-rpath,/x'], ['-Wl,--rpath,/x'], ['-Wl,-rpath=/x'], ['-Wl,--enable-new-dtags,-rpath,/x'], ['-Wl,-rpath', '-Wl,/x'], ['-Xlinker', '-rpath', '-Xlinker', '/x'], ['-rpath', '/x'], ['-Wl,-R/x']];
  for (const [patterns, found, others] of [
    [['-Wl,-rpath,*', '-Wl,-rpath', '-Wl,--rpath=*', '-Xlinker -rpath'], rpath, [['-Wl,-rpath-link,/x'], ['-Wl,--as-needed'], ['-L/x']]],
    [['-Wl,-z,*', '-Wl,-z', '-z *'], [['-Wl,-z,execstack'], ['-Wl,--as-needed,-z,execstack'], ['-z', 'execstack'], ['-zexecstack'], ['-Xlinker', '-z', '-Xlinker', 'execstack']], [['-Wl,--as-needed'], ['-lz']]],
    [['-lfoo', '-l foo', '-Wl,-lfoo'], [['-lfoo'], ['-l', 'foo'], ['-Wl,-lfoo'], ['-Wl,--as-needed,-lfoo'], ['-Wl,--library=foo']], [['-lfoobar'], ['-Lfoo']]],
    [['-u x', '-ux', '-Wl,-u,x'], [['-u', 'x'], ['-ux'], ['-Wl,-u,x'], ['-Wl,--undefined=x']], [['-u', 'xy'], ['-undefined', 'x']]],
    [['-Wl,--build-id=*'], [['-Wl,--build-id=none'], ['-Wl,--as-needed,--build-id=none']], [['-Wl,--build-id', 'm.o']]],
    [['-Wl,-z,relro,-z,now'], [['-Wl,-z,relro,-z,now'], ['-Wl,-z,relro', '-z', 'now']], [['-Wl,-z,relro'], ['-Wl,-z,now,-z,relro']]],
    [['-rdynamic', '-Wl,-E'], [['-rdynamic'], ['-Wl,--export-dynamic']], [['-Wl,-e,x']]],
    [['-Wl,*', '-Wl,'], [['-Wl,-z,now']], [['-z', 'now'], ['-pie']]],
  ]) {
    for (const pattern of patterns) {
      for (const argv of found) assert.deepEqual([forbidden(pattern, ...argv).findings.length, required(pattern, ...argv).findings.length], [pattern === '-Wl,' ? 0 : 1, pattern === '-Wl,' ? 1 : 0], `${pattern} on ${argv.join(' ')}`);
      for (const argv of [[], ...others]) assert.deepEqual([forbidden(pattern, ...argv).findings.length, required(pattern, ...argv).findings.length], [0, 1], `${pattern} on ${argv.join(' ')}`);
    }
  }
  assert.match(forbidden('-Wl,-rpath,*', '-Wl,--enable-new-dtags,-rpath,/x').findings[0].detail, /the command line has `-Wl,-rpath,\/x`/);
});

test('a pattern of -D and -U in one word asks for what they leave', () => {
  const pattern = '-Wp,-U_FORTIFY_SOURCE,-D_FORTIFY_SOURCE=3';
  for (const argv of [[pattern], ['-U_FORTIFY_SOURCE', '-D_FORTIFY_SOURCE=3'], ['-D_FORTIFY_SOURCE=3'], [pattern, '-U_FORTIFY_SOURCE']]) assert.deepEqual(required(pattern, ...argv).findings, [], argv.join(' '));
  for (const argv of [[], ['-U_FORTIFY_SOURCE'], [pattern, '-Wp,-U_FORTIFY_SOURCE'], [pattern, '-Wp,-D_FORTIFY_SOURCE=1'], ['-D_FORTIFY_SOURCE=2']]) {
    assert.deepEqual(required(pattern, ...argv).findings.map((f) => f.id), [CFG.REQUIRED_FLAG_MISSING], argv.join(' '));
  }
  assert.equal(required('-Wp,-DA,-DB', '-DA').findings.length, 1, 'both of them');
  assert.deepEqual(required('-Wp,-DA,-DB', '-DB', '-DA').findings, []);
  assert.deepEqual([forbidden('-Wp,-DA,-DB', '-DA').findings.length, forbidden('-Wp,-DA,-DB', '-DB', '-DA').findings.length], [0, 1]);
});

test('source text in a definition is not read, so the check is not complete', () => {
  for (const argv of [['-DX\n#define NDEBUG'], ['-D', 'X\r\n#define NDEBUG'], ['-UX\n#define NDEBUG'], ['-Xclang', '-DX\n#define NDEBUG']]) {
    for (const ask of [required, forbidden]) {
      const { complete, reasons, detail } = ask('-DNDEBUG', ...argv);
      assert.deepEqual([complete, detail.configured.undecided], [false, reasons], JSON.stringify(argv));
      assert.match(reasons[0], /holds a line break/);
    }
  }
  for (const argv of [['-DMESSAGE=a\nb'], ['-DX=\n#define NDEBUG'], ['-I', 'a\nb'], ['-Dx y']]) assert.equal(forbidden('-DNDEBUG', ...argv).complete, true, JSON.stringify(argv));
  assert.equal(forbidden('-fno-pie', '-DX\n#define NDEBUG').complete, true, 'a policy that asks about no macro');
});

test('a file of options this check does not open leaves it incomplete, for a policy that asks', () => {
  for (const argv of [['-Wp,@inc/more.rsp'], ['-Xpreprocessor', '@more.rsp'], ['-Xclang', '@more.rsp'], ['--driver-mode=cl']]) {
    for (const ask of [required, forbidden]) {
      const { complete, reasons, detail } = ask('-DNDEBUG', ...argv);
      assert.equal(complete, false, argv.join(' '));
      assert.equal(reasons.length, 1);
      assert.deepEqual(detail.configured.undecided, reasons, 'where a reader of the record counts it');
      assert.doesNotMatch(reasons[0], /inc/);
    }
    const quiet = checkFlags(normalise(['a.c', ...argv]), { ...base, flags: { optLevels: ['-O0'] } });
    assert.equal(quiet.complete, true, 'a policy that names no flag has nothing to read there');
    assert.equal('configured' in quiet.detail, false);
  }
  assert.equal(forbidden('-DNDEBUG', '-Wl,@link.rsp').complete, true, 'the linker defines no macro');
  assert.equal(forbidden('-Wl,-z,norelro', '-Wl,@link.rsp').complete, false);
  assert.equal(forbidden('-DNDEBUG', '--driver-mode=g++').complete, true);
  assert.equal(required('-Wl,-z,relro', '-Wl,-z,relro,@link.rsp').complete, false, 'a later one can undo it');
  for (const argv of [['-D@more.rsp'], ['-I', '@more.rsp'], ['--define-macro=@more.rsp'], ['-Xarch_host', '-D@more.rsp']]) assert.equal(forbidden('-DNDEBUG', ...argv).complete, false, argv.join(' '));
  assert.equal(checkFlags(normalise(['a.c']), { ...base, flags: { forbidden: ['-DNDEBUG'] } }, { CCC_OVERRIDE_OPTIONS: '+-D@more.rsp' }).complete, false);
  for (const flag of ['--config-user-dir=d', '--config-system-dir=d']) assert.equal(forbidden('-DNDEBUG', flag).complete, false, flag);
  assert.equal(checkFlags(normalise(['a.c']), { ...base, flags: { forbidden: ['-DNDEBUG'] } }, { CCC_OVERRIDE_OPTIONS: '+--config=x.cfg' }).complete, false);
});

test('an @ word that names no file, or that no tool of the line opens, takes nothing away', () => {
  const asked = [];
  const none = { opens: (name) => { asked.push(name); return false; } };
  const ask = (flags, argv, observed) => checkFlags(normalise(argv), { ...base, flags }, {}, observed);
  assert.equal(ask({ required: ['-Wl,-rpath,*'] }, ['m.o', '-Wl,-rpath,@loader_path/../lib'], none).complete, true);
  assert.equal(ask({ forbidden: ['-DNDEBUG'] }, ['a.c', '-Wp,@more.rsp'], none).complete, true, 'every tool leaves such a word as it is');
  assert.deepEqual(asked, ['loader_path/../lib', 'more.rsp']);
  // A compile runs no linker, and a link of objects no preprocessor.
  assert.equal(ask({ forbidden: ['-Wl,-z,norelro'] }, ['-c', 'a.c', '-Wl,@link.rsp']).complete, true);
  assert.equal(ask({ forbidden: ['-DNDEBUG'] }, ['m.o', '-Wp,@more.rsp'], { noPipeline: 'native code' }).complete, true);
  assert.equal(ask({ forbidden: ['-DNDEBUG'] }, ['m.o', '-Wp,@more.rsp']).complete, false, 'control');
});

test('a compiler that takes its options as cl does is not read', () => {
  const ask = (compiler, ...argv) => checkFlags(normalise(['a.c', ...argv]), { ...base, flags: { forbidden: ['-DNDEBUG'] } }, {}, { compiler }).complete;
  for (const compiler of ['clang-cl', '/usr/bin/clang-cl-18', 'clang-cl.exe', 'x86_64-clang-dxc', 'C:\\llvm\\clang-cl.exe']) assert.equal(ask(compiler), false, compiler);
  for (const compiler of ['clang-18', '/opt/cl/bin/clang', 'clang++', 'gcc-13', 'aarch64-linux-gnu-gcc', 'clang-cpp']) assert.equal(ask(compiler), true, compiler);
  assert.equal(ask('clang-cl', '--driver-mode=gcc'), true, 'the line has the last word');
  for (const mode of ['cl', 'dxc', 'flang']) assert.equal(ask('clang-18', `--driver-mode=${mode}`), false, mode);
});

test('a forbidden pattern that no option can match is not a pass', () => {
  const { complete, reasons, findings } = forbidden('-fno-pie -no-pie', '-no-pie');
  assert.deepEqual(findings, []);
  assert.equal(complete, false);
  assert.match(reasons[0], /names more than one option/);
  assert.equal(required('-fPIE -pie', '-fPIE', '-pie').findings.length, 1, 'and a required one is missing, as before');
});
