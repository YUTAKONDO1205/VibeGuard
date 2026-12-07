// elf.forbidden-bytes and elf.symbol-table against REAL objects and images.
//
//   node --test compiler/elf-verifier/test/scan-matrix.test.mjs
//
// Two halves.
//
//   TRACKED  ../data/scan-matrix.readings.json is the measured run the table
//            in ../scan-matrix.mjs (`expected()`) was written from. These
//            cases need no toolchain: they hold the table and the record of
//            the run to each other, and hold the sources to the needles, so
//            that a CLEAN reading can only mean the compiler or the linker
//            removed something that was in the source.
//   LIVE     the whole matrix built here with clang-18 and gcc-13 and read,
//            every reading compared with the table; then the two command
//            lines driven over the artefacts it built. Without either
//            compiler these cases FAIL. VG_ART_ALLOW_SKIP=1 authorises the
//            skip and says so, as ./artefact-scan-verdicts.test.mjs does.
//
// The build goes to os.tmpdir() and is removed afterwards; VG_SCAN_KEEP=1
// keeps it and prints where.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { readElf } from '../lib/elf.mjs';
import { scanBytes } from '../lib/artifact-policy.mjs';
import { scanForbiddenBytes, VERDICT } from '../lib/byte-scan.mjs';
import { nameMatches, baseName } from '../lib/symbols.mjs';
import {
  SOURCES, SECRET_NEEDLES, STACK_NEEDLES, SECRET_CONTROL, PATH_CONTROL, PATH_VARIANTS, ENDPOINTS, OPTS,
  MEASURED_ON, plan, build, readAll, expected, accepts, line, hasZstdDecoder, compilerVersion, BUILDROOT_NAME,
} from '../scan-matrix.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const READINGS = join(ROOT, 'data', 'scan-matrix.readings.json');
const BYTES_CLI = join(ROOT, 'forbidden-bytes.mjs');
const SYMBOLS_CLI = join(ROOT, 'symbol-scan.mjs');

// ── parsing a stored reading back into the fields expected() reads ──────────

function parseLine(l) {
  const at = l.indexOf(' = ');
  assert.ok(at > 0, `not a reading line: ${l}`);
  const [fam, compiler, opt, variant, debug, stage, question, shape] = l.slice(0, at).split(' ');
  const verdict = l.slice(at + 3).split(' ')[0];
  return {
    key: l.slice(0, at),
    family: fam, compiler, cc: compiler.startsWith('clang') ? 'clang' : 'gcc', opt,
    variant: variant === '-' ? null : variant, debug: debug === '-' ? null : debug, stage, question, shape, verdict,
  };
}

const TRACKED = JSON.parse(readFileSync(READINGS, 'utf8'));

/** The stored run for a runtime with (or without) a zstd decoder, as full lines. */
function trackedRun(zstd) {
  const base = TRACKED.runs[0];
  assert.equal(base.measuredWith.zstdDecoder, false, 'runs[0] is the run without a zstd decoder');
  if (!zstd) return base.readings;
  const over = TRACKED.runs[1];
  assert.equal(over.measuredWith.zstdDecoder, true, 'runs[1] is the run with a zstd decoder');
  const byKey = new Map(over.overrides.map((l) => [parseLine(l).key, l]));
  return base.readings.map((l) => byKey.get(parseLine(l).key) ?? l);
}

// ════════════════════════════════════════════════════════════════════════════
// TRACKED
// ════════════════════════════════════════════════════════════════════════════

describe('TRACKED: the sources carry what the needles name', () => {
  test('every text needle is in the source it is read for, so a CLEAN reading is a removal', () => {
    for (const [shape, [needle]] of Object.entries(SECRET_NEEDLES)) {
      if (needle.startsWith('hex:')) continue;
      assert.ok(SOURCES['vgsec_unit.c'].includes(needle), `${shape}: ${needle} is not in vgsec_unit.c`);
    }
    for (const [shape, needle] of Object.entries(STACK_NEEDLES)) {
      assert.ok(SOURCES['vgstack_unit.c'].includes(`"${needle}"`), `${shape} is not in vgstack_unit.c`);
    }
    assert.ok(SOURCES['vgpath_unit.c'].includes(PATH_CONTROL));
    assert.ok(SOURCES['vgpath_unit.c'].includes('__FILE__'));
    for (const ep of ENDPOINTS) assert.ok(SOURCES['vgdbg_unit.c'].includes(`${ep}(`), ep);
  });

  test('the byte-array needle is the initialiser of vg_key_bytes, byte for byte', () => {
    const m = SOURCES['vgsec_unit.c'].match(/vg_key_bytes\[24\] = \{([^}]*)\}/);
    assert.ok(m, 'vg_key_bytes initialiser not found');
    const hex = [...m[1].matchAll(/0x([0-9a-f]{2})/g)].map((x) => x[1]).join('');
    assert.equal(`hex:${hex}`, SECRET_NEEDLES['byte-array'][0]);
    assert.equal(hex.length, 48);
  });

  test('each CLEAN-producing shape is removable by construction, not deleted from the source', () => {
    const src = SOURCES['vgsec_unit.c'];
    assert.match(src, /static const char vg_unused_credential\[\] = "vgcred-unused-/);
    assert.ok(!/[^_]vg_unused_credential[^\[]/.test(src.replace(/static const char vg_unused_credential\[\]/, '')),
      'vg_unused_credential is referenced somewhere, so it is not the unused shape');
    assert.match(src, /if \(0\) puts\("vgcred-deadbranch-/);
    assert.match(src, /^const char vg_orphan_credential\[\]/m);
    assert.match(src, /VG_DEV \? "https:\/\/build-cache\.corp\.internal/);
    assert.match(src, /const void \*volatile vg_sink;/, 'the sink pointer itself must be volatile');
  });

  test('the table answers every reading the plan produces, with and without a zstd decoder', () => {
    let n = 0;
    for (const zstd of [false, true]) {
      for (const s of plan(['clang-18', 'gcc-13']).filter((x) => x.reads)) {
        const r = { ...s.reads, cc: s.reads.cc.startsWith('clang') ? 'clang' : 'gcc' };
        const shapes = r.family === 'secrets' ? Object.keys(SECRET_NEEDLES)
          : r.family === 'stack-lengths' ? Object.keys(STACK_NEEDLES)
            : r.family === 'paths' ? ['build-root']
              : r.family === 'endpoints' ? ENDPOINTS
                : r.family === 'calls-scoped' ? ['system-in-subject', 'strcpy-in-copy', 'strcpy_chk-in-copy', 'system-object-wide']
                  : ['system-image'];
        for (const shape of shapes) {
          const want = expected({ ...r, shape }, { zstd });
          assert.ok([want].flat().length > 0 && [want].flat().every((v) => ['CLEAN', 'HITS', 'BROKEN', 'INCOMPLETE', 'FRAGMENTS', 'NOT_OBSERVED'].includes(v)),
            `no expectation for ${JSON.stringify({ ...r, shape })}: ${want}`);
          n++;
        }
      }
    }
    assert.equal(n, 2 * 820);
  });

  test('the only cell the table answers with a set is the zstd path cell without a decoder, and CLEAN is never in a set', () => {
    const sets = [];
    for (const zstd of [false, true]) {
      for (const l of trackedRun(zstd)) {
        const r = parseLine(l);
        const want = expected(r, { zstd });
        if (Array.isArray(want)) sets.push(`${zstd} ${r.key}`);
        if (Array.isArray(want)) assert.ok(!want.includes('CLEAN'), r.key);
      }
    }
    assert.equal(sets.length, 8);
    assert.ok(sets.every((k) => k.startsWith('false paths ') && k.includes(' gz-zstd-macromap ')), sets.join('; '));
  });
});

describe('TRACKED: the stored run agrees with the table', () => {
  test('it names the toolchain the table was measured on', () => {
    assert.deepEqual(TRACKED.runs[0].measuredWith.compilers, MEASURED_ON);
    assert.match(TRACKED.runs[0].measuredWith.linker, /^GNU ld .* 2\.42$/);
  });

  test('every stored reading is what the table says, in both runtimes', () => {
    for (const zstd of [false, true]) {
      const lines = trackedRun(zstd);
      assert.equal(lines.length, 820);
      const off = lines.map(parseLine).filter((r) => !accepts(expected(r, { zstd }), r.verdict));
      assert.deepEqual(off.map((r) => r.key), [], `zstd=${zstd}: stored readings the table disagrees with`);
    }
  });

  test('the run without a zstd decoder differs from the one with it only in the zstd path rows', () => {
    for (const l of TRACKED.runs[1].overrides) assert.match(parseLine(l).key, /^paths .* gz-zstd-/);
    assert.equal(TRACKED.runs[1].overrides.length, 16);
  });

  test('each string entry has both outcomes at both checkpoints, for both compilers at both levels', () => {
    const lines = trackedRun(false).map(parseLine);
    const needs = {
      'notappear.test-credential': ['secrets', 'test-credential'],
      'notappear.internal-url': ['secrets', 'internal-url'],
      'unobservable.stale-credential': ['secrets', 'withdrawn'],
      'unobservable.secret-literal': ['secrets', 'literal'],
      'unobservable.internal-path': ['paths', 'build-root'],
    };
    for (const [property, [fam, shape]] of Object.entries(needs)) {
      for (const compiler of ['clang-18', 'gcc-13']) {
        for (const opt of OPTS) {
          for (const stage of ['object', 'linked']) {
            const got = new Set(lines.filter((r) => r.family === fam && r.shape === shape && r.compiler === compiler
              && r.opt === opt && r.stage === stage).map((r) => r.verdict));
            assert.ok(got.has('HITS'), `${property} ${compiler} ${opt} ${stage}: no HITS`);
            if (property !== 'unobservable.secret-literal') {
              assert.ok(got.has('CLEAN'), `${property} ${compiler} ${opt} ${stage}: no CLEAN`);
            }
          }
        }
      }
    }
  });

  test('FRAGMENTS never appears where the needle was removed: no CLEAN-expected row reads FRAGMENTS', () => {
    const lines = trackedRun(false).map(parseLine);
    const removed = lines.filter((r) => r.family === 'secrets' && ['unused', 'dead-branch', 'orphan', 'test-credential', 'internal-url', 'withdrawn'].includes(r.shape));
    assert.equal(removed.length, 288);
    assert.equal(removed.filter((r) => r.verdict === 'FRAGMENTS').length, 0);
    const frag = lines.filter((r) => r.verdict === 'FRAGMENTS');
    assert.ok(frag.length > 0);
    assert.ok(frag.every((r) => r.compiler === 'gcc-13' && (r.shape === 'stack-array' || r.family === 'stack-lengths')),
      'FRAGMENTS read somewhere other than a gcc stack array');
  });

  test('nothing machine-specific is stored: no absolute path, no account name', () => {
    const text = readFileSync(READINGS, 'utf8');
    assert.doesNotMatch(text, /\/root\/|\/home\/|\/mnt\/|[A-Za-z]:[\\/]|\/tmp\//);
    assert.ok(!text.includes(BUILDROOT_NAME), 'the build root name leaked into the stored readings');
  });
});

describe('TRACKED: the name rules of elf.symbol-table', () => {
  test('a version suffix is not part of the name, a clone suffix is the same function', () => {
    assert.equal(baseName('system@GLIBC_2.2.5'), 'system');
    assert.equal(nameMatches('vg_debug_dump_state.part.0', 'vg_debug_dump_state'), true);
    assert.equal(nameMatches('vg_debug_dump_state.constprop.0', 'vg_debug_dump_state'), true);
    assert.equal(nameMatches('vg_debug_dump_statex', 'vg_debug_dump_state'), false);
    assert.equal(nameMatches('vg_debug', 'vg_debug_dump_state'), false);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// LIVE
// ════════════════════════════════════════════════════════════════════════════

const AVAILABLE = ['clang-18', 'gcc-13'].filter((cc) => compilerVersion(cc) !== null);
const STRIP_OK = (() => {
  const r = spawnSync('strip', ['--version'], { encoding: 'utf8' });
  return !r.error && r.status === 0;
})();
const LIVE_PROBLEM = AVAILABLE.length === 0
  ? 'neither clang-18 nor gcc-13 is runnable here'
  : !STRIP_OK ? 'strip (binutils) is not runnable here' : '';

function gate(name) {
  if (LIVE_PROBLEM === '') return undefined;
  if (process.env.VG_ART_ALLOW_SKIP !== '1') return undefined;
  // eslint-disable-next-line no-console
  console.log(`SKIPPED CASE: ${name} -- ${LIVE_PROBLEM} (authorised by VG_ART_ALLOW_SKIP=1)`);
  return `${name}: ${LIVE_PROBLEM}`;
}
function requireLive(name) {
  if (LIVE_PROBLEM !== '') {
    assert.fail(`${name}: ${LIVE_PROBLEM}. This is a failure, not a skip; VG_ART_ALLOW_SKIP=1 authorises skipping it.`);
  }
}

let WORK = null;
let MANIFEST = null;
let LIVE = null;
before(() => {
  if (LIVE_PROBLEM !== '') return;
  WORK = mkdtempSync(join(tmpdir(), 'vg-scan-matrix-'));
  MANIFEST = build(WORK, AVAILABLE);
  LIVE = readAll(MANIFEST.buildroot, MANIFEST);
});
after(() => {
  if (!WORK) return;
  if (process.env.VG_SCAN_KEEP === '1') process.stdout.write(`# kept ${WORK}\n`);
  else rmSync(WORK, { recursive: true, force: true });
});

const artefact = (id) => join(MANIFEST.buildroot, 'out', id);

function cli(script, args) {
  try {
    return { code: 0, out: execFileSync(process.execPath, [script, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
  } catch (e) {
    return { code: e.status, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

describe('LIVE: the matrix, built and read here', () => {
  test('REAL: every reading agrees with the measured table', { skip: gate('matrix') }, () => {
    requireLive('matrix');
    const zstd = hasZstdDecoder();
    const off = LIVE.filter((r) => !accepts(expected(r, { zstd }), r.verdict)).map((r) => `${line(r)} (table: ${[expected(r, { zstd })].flat().join(' or ')})`);
    process.stdout.write(`# compilers: ${JSON.stringify(MANIFEST.compilers)} linker: ${MANIFEST.linker} zstdDecoder=${zstd}\n`);
    process.stdout.write(`# readings=${LIVE.length} disagree=${off.length}\n`);
    assert.deepEqual(off, []);
    assert.equal(LIVE.length, 410 * AVAILABLE.length);
  });

  test('REAL: on the measured compiler versions the readings equal the stored run, sections included', {
    skip: gate('stored run'),
  }, () => {
    requireLive('stored run');
    const same = AVAILABLE.filter((cc) => MANIFEST.compilers[cc] === MEASURED_ON[cc]);
    if (same.length === 0) {
      process.stdout.write(`# NOTE: no compiler here is the measured version (${JSON.stringify(MANIFEST.compilers)}); verdicts were compared above, sections are not\n`);
      return;
    }
    // The cells the table answers with a set depend on the build path's
    // length (see expected()), and this build is not under the stored one.
    const zstd = hasZstdDecoder();
    const fixed = (r) => !Array.isArray(expected(r, { zstd }));
    const want = trackedRun(zstd).filter((l) => same.some((cc) => l.split(' ')[1] === cc)).filter((l) => fixed(parseLine(l)));
    const got = LIVE.filter((r) => same.includes(r.compiler)).filter(fixed).map(line);
    assert.deepEqual(got, want);
  });

  test('REAL: the raw scan this replaces reads CLEAN where the path is only in compressed debug info', {
    skip: gate('raw contrast'),
  }, () => {
    requireLive('raw contrast');
    // ./artifact-policy.mjs scanBytes searches the file as stored. Measured:
    // with -gz=zlib -fmacro-prefix-map the build root is in no uncompressed
    // byte of the object or the image, so the raw scan says CLEAN with its
    // control satisfied. elf.forbidden-bytes decompresses and finds it.
    for (const cc of AVAILABLE) {
      for (const stage of ['.o', '']) {
        const elf = readElf(artefact(`path-${cc}-O2-gz-zlib-macromap${stage}`));
        const raw = scanBytes(elf, { forbid: [MANIFEST.buildroot], expect: [PATH_CONTROL] });
        const ours = scanForbiddenBytes(elf, { forbid: [MANIFEST.buildroot], expect: [PATH_CONTROL] });
        assert.equal(raw.verdict, 'CLEAN', `${cc}${stage}: the raw scan found it after all`);
        assert.equal(ours.verdict, VERDICT.HITS, `${cc}${stage}`);
        assert.ok(ours.hits.every((h) => h.decompressed), `${cc}${stage}: a hit outside the compressed sections`);
      }
    }
  });
});

describe('LIVE: forbidden-bytes on the command line', () => {
  const sec = (cc, v, stage) => artefact(`sec-${cc}-O2-${v}-g0${stage}`);

  test('REAL: exit 2 on a dev build with a withdrawn credential, exit 0 on the release build', { skip: gate('cli bytes') }, () => {
    requireLive('cli bytes');
    const cc = AVAILABLE[0];
    const withdrawn = SECRET_NEEDLES.withdrawn[0];
    const list = join(WORK, 'withdrawn.txt');
    writeFileSync(list, `# withdrawn on rotation\n${withdrawn}\n\n`);
    const dev = cli(BYTES_CLI, ['--artifact', sec(cc, 'dev', ''), '--forbid-file', list, '--expect', SECRET_CONTROL]);
    assert.equal(dev.code, 2, dev.out);
    assert.match(dev.out, /checkpoint=linked verdict=HITS controls=1\/1 hits=1/);
    const rel = cli(BYTES_CLI, ['--artifact', sec(cc, 'release', ''), '--forbid-file', list, '--expect', SECRET_CONTROL]);
    assert.equal(rel.code, 0, rel.out);
    assert.match(rel.out, /verdict=CLEAN controls=1\/1 hits=0 fragments=0 unread=0/);
    const obj = cli(BYTES_CLI, ['--artifact', sec(cc, 'dev', '.o'), '--forbid', withdrawn, '--expect', SECRET_CONTROL, '--checkpoint', 'object']);
    assert.equal(obj.code, 2, obj.out);
    assert.match(obj.out, /checkpoint=object verdict=HITS/);
  });

  test('REAL: a control that is not in the file -> exit 3; no control at all -> exit 3', { skip: gate('cli broken') }, () => {
    requireLive('cli broken');
    const cc = AVAILABLE[0];
    const a = cli(BYTES_CLI, ['--artifact', sec(cc, 'release', ''), '--forbid', 'vgcred-literal-Zq8r3Kp1Lm', '--expect', 'not-in-this-file-0000']);
    assert.equal(a.code, 3, a.out);
    assert.match(a.out, /verdict=BROKEN/);
    assert.match(a.out, /unverified=1/, 'the literal is there, and a broken scan must not report it');
    const b = cli(BYTES_CLI, ['--artifact', sec(cc, 'release', ''), '--forbid', 'vgcred-literal-Zq8r3Kp1Lm']);
    assert.equal(b.code, 3, b.out);
    assert.match(b.out, /verdict=BROKEN controls=0\/0/);
  });

  test('REAL: a malformed invocation is exit 4, and so is a checkpoint the file is not', { skip: gate('cli invocation') }, () => {
    requireLive('cli invocation');
    const cc = AVAILABLE[0];
    assert.equal(cli(BYTES_CLI, ['--artifact', sec(cc, 'release', '')]).code, 4);
    assert.equal(cli(BYTES_CLI, ['--artifact', sec(cc, 'release', ''), '--forbid', 'abc', '--expect', SECRET_CONTROL]).code, 4);
    assert.equal(cli(BYTES_CLI, ['--artifact', sec(cc, 'release', ''), '--forbid', 'vgcred-x-0000', '--expect', SECRET_CONTROL, '--checkpoint', 'object']).code, 4);
  });

  test('REAL: a debug-scoped control on a -g0 object is BROKEN, on a -g object satisfied', { skip: gate('cli debug control') }, () => {
    requireLive('cli debug control');
    const cc = AVAILABLE[0];
    const g0 = cli(BYTES_CLI, ['--artifact', artefact(`path-${cc}-O2-g0-filemap.o`), '--forbid', MANIFEST.buildroot,
      '--expect', PATH_CONTROL, '--expect-debug', 'vgpath_unit.c']);
    assert.equal(g0.code, 3, g0.out);
    const g = cli(BYTES_CLI, ['--artifact', artefact(`path-${cc}-O2-g-filemap.o`), '--forbid', MANIFEST.buildroot,
      '--expect', PATH_CONTROL, '--expect-debug', 'vgpath_unit.c']);
    assert.equal(g.code, 0, g.out);
    assert.match(g.out, /verdict=CLEAN controls=2\/2/);
  });
});

describe('LIVE: symbol-scan on the command line', () => {
  test('REAL: defined -- a kept static endpoint is exit 2, an inlined one exit 0, a stripped image exit 3', { skip: gate('cli defined') }, () => {
    requireLive('cli defined');
    const cc = AVAILABLE[0];
    const kept = cli(SYMBOLS_CLI, ['--artifact', artefact(`dbg-${cc}-O2`), '--question', 'defined', '--forbid', 'vg_debug_shell', '--expect', 'vg_control_endpoint']);
    assert.equal(kept.code, 2, kept.out);
    assert.match(kept.out, /DEFINED    vg_debug_shell: vg_debug_shell LOCAL FUNC in \.symtab/);
    const gone = cli(SYMBOLS_CLI, ['--artifact', artefact(`dbg-${cc}-O2`), '--question', 'defined', '--forbid', 'vg_debug_dump_state', '--expect', 'vg_control_endpoint']);
    assert.equal(gone.code, 0, gone.out);
    const stripped = cli(SYMBOLS_CLI, ['--artifact', artefact(`dbg-${cc}-O2.stripped`), '--question', 'defined', '--forbid', 'vg_debug_dump_state', '--expect', 'vg_control_endpoint']);
    assert.equal(stripped.code, 3, stripped.out);
    assert.match(stripped.out, /no \.symtab/);
    // -rdynamic exports the control, so on the stripped image the control IS
    // found: the full question is refused by the missing .symtab alone, and
    // the exported-only question answers (the static endpoint is not exported).
    const rdyn = artefact(`dbg-${cc}-O2.rdyn.stripped`);
    const full = cli(SYMBOLS_CLI, ['--artifact', rdyn, '--question', 'defined', '--forbid', 'vg_debug_shell', '--expect', 'vg_control_endpoint']);
    assert.equal(full.code, 3, full.out);
    assert.match(full.out, /verdict=BROKEN controls=1\/1 /);
    assert.match(full.out, /no \.symtab/);
    const exported = cli(SYMBOLS_CLI, ['--artifact', rdyn, '--question', 'defined', '--forbid', 'vg_debug_shell', '--expect', 'vg_control_endpoint', '--exported-only']);
    assert.equal(exported.code, 0, exported.out);
  });

  test('REAL: referenced -- function scoping at object, image granularity at linked, static refused', { skip: gate('cli referenced') }, () => {
    requireLive('cli referenced');
    const cc = AVAILABLE[0];
    const o0 = cli(SYMBOLS_CLI, ['--artifact', artefact(`call-${cc}-O0.o`), '--question', 'referenced', '--forbid', 'system',
      '--within', 'vg_subject_maybe', '--expect', 'vg_control_caller::system']);
    assert.equal(o0.code, 2, o0.out);
    const o2 = cli(SYMBOLS_CLI, ['--artifact', artefact(`call-${cc}-O2.o`), '--question', 'referenced', '--forbid', 'system',
      '--within', 'vg_subject_maybe', '--expect', 'vg_control_caller::system']);
    assert.equal(o2.code, 0, o2.out);
    assert.match(o2.out, /granularity=function:vg_subject_maybe/);
    const absentScope = cli(SYMBOLS_CLI, ['--artifact', artefact(`call-${cc}-O2.o`), '--question', 'referenced', '--forbid', 'system',
      '--within', 'vg_no_such_function', '--expect', 'vg_control_caller::system']);
    assert.equal(absentScope.code, 3, absentScope.out);
    const linked = cli(SYMBOLS_CLI, ['--artifact', artefact(`callsub-${cc}-O0`), '--question', 'referenced', '--forbid', 'system', '--expect', 'getenv']);
    assert.equal(linked.code, 2, linked.out);
    const scopedLinked = cli(SYMBOLS_CLI, ['--artifact', artefact(`callsub-${cc}-O0`), '--question', 'referenced', '--forbid', 'system',
      '--within', 'vg_subject_maybe', '--expect', 'getenv']);
    assert.equal(scopedLinked.code, 4, scopedLinked.out);
    const stat = cli(SYMBOLS_CLI, ['--artifact', artefact(`callsub-${cc}-O0.static`), '--question', 'referenced', '--forbid', 'system', '--expect', 'getenv']);
    assert.equal(stat.code, 3, stat.out);
    assert.match(stat.out, /verdict=NOT_OBSERVED/);
    const noControl = cli(SYMBOLS_CLI, ['--artifact', artefact(`callsub-${cc}-O2`), '--question', 'referenced', '--forbid', 'system', '--expect', 'vg_not_imported']);
    assert.equal(noControl.code, 3, noControl.out);
    assert.match(noControl.out, /verdict=BROKEN/);
  });
});

describe('coverage of this run', () => {
  test('the live cases either ran, on at least one compiler, or were authorised to skip', () => {
    if (LIVE_PROBLEM !== '') {
      assert.equal(process.env.VG_ART_ALLOW_SKIP, '1', `nothing live could run and no authorisation to skip: ${LIVE_PROBLEM}`);
      process.stdout.write(`# NOTE: the live cases in scan-matrix.test.mjs were SKIPPED: ${LIVE_PROBLEM}\n`);
      return;
    }
    assert.ok(LIVE.length > 0);
    process.stdout.write(`# live compilers: ${AVAILABLE.join(', ')}${AVAILABLE.length < 2 ? ' (ONE of two: the other half of the table was not exercised)' : ''}\n`);
  });

  test('the path variants the table names are the ones built', () => {
    assert.deepEqual(Object.keys(PATH_VARIANTS).sort(), [
      'g', 'g-debugmap', 'g-dwarf4', 'g-filemap', 'g0', 'g0-filemap',
      'gz-zlib', 'gz-zlib-filemap', 'gz-zlib-macromap', 'gz-zstd-filemap', 'gz-zstd-macromap',
    ]);
  });
});
