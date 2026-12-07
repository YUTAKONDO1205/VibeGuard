// The origin checks against real links: a real compiler, LLD and GNU ld, real
// archives, a real shared library, a real generator, and the wrapper's own CLI.
//
// SKIP IS NOT PASS, as in live-link.test.mjs: with no clang, or a clang that
// cannot link through both lld and bfd, every case FAILS unless
// VG_LINK_ALLOW_SKIP is set, and each skipped case is then listed by name.
// VG_LINK_SCRATCH moves the build off the system temporary directory.
//
// Each case gets its own copy of one built lab, so a case that replaces a file
// cannot leak into the next. The digests in the policies are taken from the
// files as built, BEFORE any case swaps anything: the pin is a record of what
// was approved, and the swap is what happens afterwards.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EXIT_OK, EXIT_FINDINGS, EXIT_INCOMPLETE } from '../lib/exit.mjs';
import { CLI } from './helpers.mjs';

const ALLOW_SKIP_VAR = 'VG_LINK_ALLOW_SKIP';
const SCRATCH_VAR = 'VG_LINK_SCRATCH';
const allowSkip = Boolean(process.env[ALLOW_SKIP_VAR]);

// ── the toolchain: clang, and both linkers ───────────────────────────────────

const probe = (args, opts = {}) => spawnSync(args[0], args.slice(1), { encoding: 'utf8', ...opts });

function findCompiler() {
  for (const cc of ['clang-18', 'clang']) if (probe([cc, '--version']).status === 0) return cc;
  return null;
}
const CC = findCompiler();
function linksWith(ld) {
  if (!CC) return false;
  const dir = mkdtempSync(join(process.env[SCRATCH_VAR] ?? tmpdir(), `probe-${ld}-`));
  return probe([CC, `-fuse-ld=${ld}`, '-xc', '-', '-o', join(dir, 'p.bin')], { input: 'int main(void){return 0;}' }).status === 0;
}
if (process.env[SCRATCH_VAR]) mkdirSync(process.env[SCRATCH_VAR], { recursive: true });
const LLD = linksWith('lld');
const BFD = linksWith('bfd');
const READY = Boolean(CC && LLD && BFD);

const skippedByName = [];
function needToolchain(t, caseName) {
  if (READY) return false;
  if (allowSkip) {
    skippedByName.push(caseName);
    console.log(`SKIPPED (authorised by ${ALLOW_SKIP_VAR})  ${caseName}`);
    t.skip(`toolchain incomplete (clang=${CC ?? 'none'} lld=${LLD} bfd=${BFD}); skip authorised by ${ALLOW_SKIP_VAR}`);
    return true;
  }
  assert.fail(
    `${caseName}: needs clang with both -fuse-ld=lld and -fuse-ld=bfd (found clang=${CC ?? 'none'} lld=${LLD} bfd=${BFD}). `
    + `This case FAILS rather than skipping; set ${ALLOW_SKIP_VAR}=1 to authorise the skip, and every skipped case is listed by name.`,
  );
  return true;
}

// ── the lab, built once ──────────────────────────────────────────────────────

const SOURCES = {
  'aes.c': 'int aes_encrypt(int x) { return x ^ 0x5a; }\nint aes_decrypt(int x) { return x ^ 0x5a; }\n',
  // CONTROL for symbolProviders: its provider is known in advance.
  'selftest.c': 'int approved_selftest(void) { return 42; }\n',
  'app.c': 'extern int aes_encrypt(int); extern int approved_selftest(void);\nint main(void) { return aes_encrypt(1) + approved_selftest(); }\n',
  // The hand-rolled copy: the archive member that should provide aes_encrypt is never extracted.
  'shadow.c': 'extern int approved_selftest(void);\nint aes_encrypt(int x) { return x + 1; }\nint main(void) { return aes_encrypt(1) + approved_selftest(); }\n',
  'genapp.c': 'extern int gen_alpha(void); extern int gen_beta(void); extern int gen_ctl(void);\nint main(void) { return gen_alpha() + gen_beta() + gen_ctl(); }\n',
  'pin.c': 'int pin_fn(int x) { return x - 1; }\n',
  'rogue/pin.c': 'int pin_fn(int x) { return x - 2; }\n',
  'foo.c': 'int foo_fn(int x) { return x * 3; }\n',
  'rogue/foo.c': 'int foo_fn(int x) { return x * 4; }\n',
  'pinapp.c': 'extern int foo_fn(int); extern int pin_fn(int); extern int approved_selftest(void);\nint main(void) { return foo_fn(2) + pin_fn(3) + approved_selftest(); }\n',
  // The generator: `name value` lines in, one function per line out.
  'gen/gen.sh': '#!/bin/sh\nwhile read -r name value; do\n  [ -n "$name" ] && printf \'int gen_%s(void) { return %s; }\\n\' "$name" "$value"\ndone\n',
  'gen/table.def': 'alpha 1\nbeta 2\n',
  'gen/ctl.def': 'ctl 7\n',
};

let BASE = null;
let SHA = null;

const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

function run(cwd, args, opts = {}) {
  const r = spawnSync(args[0], args.slice(1), { cwd, encoding: 'utf8', ...opts });
  assert.equal(r.status, 0, `${args.join(' ')} failed (${r.status}): ${r.stderr}`);
  return r;
}

function generate(dir, def, out) {
  const r = run(dir, ['sh', 'gen/gen.sh'], { input: readFileSync(join(dir, def), 'utf8') });
  writeFileSync(join(dir, out), r.stdout, 'utf8');
}

function prepare() {
  if (BASE) return BASE;
  const scratch = process.env[SCRATCH_VAR] ?? tmpdir();
  mkdirSync(scratch, { recursive: true });
  BASE = mkdtempSync(join(scratch, 'live-origins-'));
  for (const d of ['vendor', 'vendor-so', 'pinned', 'pinned-nofoo', 'rogue', 'gen']) mkdirSync(join(BASE, d), { recursive: true });
  for (const [name, text] of Object.entries(SOURCES)) writeFileSync(join(BASE, name), text, 'utf8');
  generate(BASE, 'gen/table.def', 'gen/gen_table.c');
  generate(BASE, 'gen/ctl.def', 'gen/gen_ctl.c');
  for (const u of ['aes', 'selftest', 'app', 'shadow', 'genapp', 'pin', 'pinapp', 'gen/gen_table', 'gen/gen_ctl', 'rogue/pin']) {
    run(BASE, [CC, '-c', '-O2', '-fPIC', `${u}.c`, '-o', `${u}.o`]);
  }
  run(BASE, ['ar', 'rcs', 'vendor/libapproved.a', 'aes.o', 'selftest.o']);
  run(BASE, ['ar', 'rcs', 'pinned/libpin.a', 'pin.o']);
  copyFileSync(join(BASE, 'pinned/libpin.a'), join(BASE, 'pinned-nofoo/libpin.a'));
  run(join(BASE, 'rogue'), ['ar', 'rcs', 'libpin.a', 'pin.o']); // same member name, pin.o; different bytes
  run(BASE, [CC, '-shared', '-fPIC', 'foo.c', '-o', 'pinned/libfoo.so']);
  run(BASE, [CC, '-shared', '-fPIC', 'rogue/foo.c', '-o', 'rogue/libfoo.so']);
  SHA = Object.fromEntries(['vendor/libapproved.a', 'pinned/libpin.a', 'pinned/libfoo.so', 'rogue/libfoo.so', 'rogue/libpin.a',
    'gen/gen_table.o', 'gen/gen_ctl.o', 'gen/table.def', 'gen/ctl.def'].map((p) => [p, sha(join(BASE, p))]));
  assert.notEqual(SHA['pinned/libfoo.so'], SHA['rogue/libfoo.so'], 'the rogue library is byte-identical to the pinned one; the fixture tests nothing');
  assert.notEqual(SHA['pinned/libpin.a'], SHA['rogue/libpin.a'], 'the rogue archive is byte-identical to the pinned one');
  return BASE;
}

let caseNo = 0;
function lab(label) {
  prepare();
  caseNo += 1;
  const dir = join(BASE, '..', `${BASE.split(/[\\/]/).pop()}-${String(caseNo).padStart(2, '0')}-${label}`);
  cpSync(BASE, dir, { recursive: true });
  return dir;
}

function policy(extra) {
  return {
    policyVersion: 'policy-v0',
    failOn: 'high',
    link: {
      allowedObjects: ['app.o', 'shadow.o', 'genapp.o', 'pinapp.o', 'gen/gen_table.o', 'gen/gen_ctl.o', 'system:**/*.o',
        // GNU ld's trace names an archive without a member, and the wrapper files it as an object.
        'vendor/libapproved.a', 'pinned/libpin.a', 'pinned-nofoo/libpin.a', 'system:**/*.a'],
      // By basename: the authorisation a name alone gives. rogue/libfoo.so passes it.
      allowedLibraries: ['libapproved.a', 'libpin.a', 'libfoo.so', 'system:**/*.so*'],
      allowedLinkers: ['lld', 'bfd'],
      forbidLinkerScripts: true,
      ...extra,
    },
  };
}

const CRYPTO = { symbols: ['aes_encrypt'], providers: ['libapproved.a'], control: { symbol: 'approved_selftest', provider: 'libapproved.a' } };
const GEN = () => ({
  objects: [
    { object: 'gen/gen_table.o', sha256: SHA['gen/gen_table.o'], generator: 'gen/gen.sh', inputSha256: SHA['gen/table.def'] },
    { object: 'gen/gen_ctl.o', sha256: SHA['gen/gen_ctl.o'], generator: 'gen/gen.sh', inputSha256: SHA['gen/ctl.def'] },
  ],
  control: { symbol: 'gen_ctl', object: 'gen/gen_ctl.o' },
});
const PINS = () => ({
  pins: [
    { name: 'libapproved.a', sha256: SHA['vendor/libapproved.a'] },
    { name: 'libpin.a', sha256: SHA['pinned/libpin.a'] },
    { name: 'libfoo.so', sha256: SHA['pinned/libfoo.so'] },
  ],
  control: 'libapproved.a',
});

/** Run the wrapper on one link and return {status, stdout, record}. */
function wrapped(dir, extraPolicy, ld, linkArgs, env = {}) {
  writeFileSync(join(dir, 'policy.json'), JSON.stringify(policy(extraPolicy), null, 2), 'utf8');
  const record = join(dir, 'record.json');
  const r = spawnSync(process.execPath, [CLI, 'link', '--policy', 'policy.json', '--root', dir, '--record', record, '--',
    CC, `-fuse-ld=${ld}`, ...linkArgs, '-o', 'out.bin'], { cwd: dir, encoding: 'utf8', env: { ...process.env, ...env } });
  let rec = null;
  try { rec = JSON.parse(readFileSync(record, 'utf8')); } catch { /* asserted by the caller */ }
  return { status: r.status, out: `${r.stdout}\n${r.stderr}`, rec };
}

const ids = (rec, id) => rec.verdict.findings.filter((f) => f.id === id);

// ── origin.crypto-implementation ─────────────────────────────────────────────

test('live crypto NEGATIVE (lld): aes_encrypt from the approved archive, control held, exit 0', (t) => {
  if (needToolchain(t, 'live crypto NEGATIVE (lld)')) return;
  const r = wrapped(lab('crypto-ok'), { symbolProviders: [CRYPTO] }, 'lld', ['app.o', '-Lvendor', '-lapproved']);
  assert.equal(r.status, EXIT_OK, r.out);
  const rule = r.rec.verdict.origins.symbolProviders[0];
  assert.equal(rule.control.state, 'HELD');
  assert.deepEqual(rule.readings.map((x) => [x.state, x.input]), [['APPROVED', 'vendor/libapproved.a(aes.o)']]);
});

test('live crypto POSITIVE (lld): the app object shadows the approved archive — VG-LINK-012, exit 2', (t) => {
  if (needToolchain(t, 'live crypto POSITIVE (lld)')) return;
  const r = wrapped(lab('crypto-shadow'), { symbolProviders: [CRYPTO] }, 'lld', ['shadow.o', '-Lvendor', '-lapproved']);
  assert.equal(r.status, EXIT_FINDINGS, r.out);
  assert.match(r.out, /^VG-LINK-012 {2}high/m);
  assert.deepEqual(ids(r.rec, 'VG-LINK-012').map((f) => f.where.path), ['shadow.o']);
  assert.equal(r.rec.verdict.origins.symbolProviders[0].control.state, 'HELD', 'the control moved: this run says nothing about aes_encrypt');
  assert.equal(r.rec.verdict.decisions.find((d) => d.ref === 'shadow.o').allowed, true, 'shadow.o is an authorised object, and that alone passed');
});

test('live crypto CONTROL (bfd): GNU ld\'s map is not read here, so the control cannot resolve — exit 3, not 0', (t) => {
  if (needToolchain(t, 'live crypto CONTROL (bfd)')) return;
  const r = wrapped(lab('crypto-bfd'), { symbolProviders: [CRYPTO] }, 'bfd', ['shadow.o', '-Lvendor', '-lapproved']);
  assert.equal(r.status, EXIT_INCOMPLETE, r.out);
  const rule = r.rec.verdict.origins.symbolProviders[0];
  assert.equal(rule.control.state, 'BROKEN');
  assert.deepEqual(ids(r.rec, 'VG-LINK-012'), []);
});

// ── origin.generated-code ────────────────────────────────────────────────────

test('live generated NEGATIVE (lld): both objects are the generator\'s recorded output, exit 0', (t) => {
  if (needToolchain(t, 'live generated NEGATIVE (lld)')) return;
  const r = wrapped(lab('gen-ok'), { generatedObjects: GEN() }, 'lld', ['genapp.o', 'gen/gen_table.o', 'gen/gen_ctl.o']);
  assert.equal(r.status, EXIT_OK, r.out);
  const g = r.rec.verdict.origins.generatedObjects;
  assert.equal(g.control.state, 'HELD');
  assert.deepEqual(g.readings.map((x) => [x.object, x.state]), [['gen/gen_table.o', 'MATCH'], ['gen/gen_ctl.o', 'MATCH']]);
});

test('live generated POSITIVE (lld): regenerated from a different input — VG-LINK-013 names gen_alpha and gen_beta', (t) => {
  if (needToolchain(t, 'live generated POSITIVE regenerated (lld)')) return;
  const dir = lab('gen-regen');
  writeFileSync(join(dir, 'gen/table.def'), 'alpha 1\nbeta 3\n', 'utf8');
  generate(dir, 'gen/table.def', 'gen/gen_table.c');
  run(dir, [CC, '-c', '-O2', '-fPIC', 'gen/gen_table.c', '-o', 'gen/gen_table.o']);
  assert.notEqual(sha(join(dir, 'gen/gen_table.o')), SHA['gen/gen_table.o'], 'regenerating did not change the object; the case tests nothing');
  const r = wrapped(dir, { generatedObjects: GEN() }, 'lld', ['genapp.o', 'gen/gen_table.o', 'gen/gen_ctl.o']);
  assert.equal(r.status, EXIT_FINDINGS, r.out);
  const hits = ids(r.rec, 'VG-LINK-013');
  assert.deepEqual(hits.map((f) => f.where.path), ['gen/gen_table.o']);
  assert.match(hits[0].detail, /: gen_alpha, gen_beta\./);
  assert.equal(r.rec.verdict.origins.generatedObjects.control.state, 'HELD');
});

test('live generated POSITIVE (lld): the generated source edited by hand — VG-LINK-013', (t) => {
  if (needToolchain(t, 'live generated POSITIVE hand-edited (lld)')) return;
  const dir = lab('gen-edit');
  const src = join(dir, 'gen/gen_table.c');
  writeFileSync(src, readFileSync(src, 'utf8').replace('return 1;', 'return 100;'), 'utf8');
  run(dir, [CC, '-c', '-O2', '-fPIC', 'gen/gen_table.c', '-o', 'gen/gen_table.o']);
  const r = wrapped(dir, { generatedObjects: GEN() }, 'lld', ['genapp.o', 'gen/gen_table.o', 'gen/gen_ctl.o']);
  assert.equal(r.status, EXIT_FINDINGS, r.out);
  assert.deepEqual(ids(r.rec, 'VG-LINK-013').map((f) => f.where.path), ['gen/gen_table.o']);
});

test('live generated CONTROL (bfd): no attribution from GNU ld\'s map — BROKEN and exit 3, the mismatch unverified', (t) => {
  if (needToolchain(t, 'live generated CONTROL (bfd)')) return;
  const dir = lab('gen-bfd');
  const src = join(dir, 'gen/gen_table.c');
  writeFileSync(src, readFileSync(src, 'utf8').replace('return 1;', 'return 100;'), 'utf8');
  run(dir, [CC, '-c', '-O2', '-fPIC', 'gen/gen_table.c', '-o', 'gen/gen_table.o']);
  const r = wrapped(dir, { generatedObjects: GEN() }, 'bfd', ['genapp.o', 'gen/gen_table.o', 'gen/gen_ctl.o']);
  assert.equal(r.status, EXIT_INCOMPLETE, r.out);
  const g = r.rec.verdict.origins.generatedObjects;
  assert.equal(g.control.state, 'BROKEN');
  assert.equal(g.unverified, 1, 'the digest mismatch was read but, with the control broken, must not be a finding');
  assert.deepEqual(ids(r.rec, 'VG-LINK-013'), []);
});

// ── origin.external-library ──────────────────────────────────────────────────

const PIN_LINK = ['pinapp.o', '-Lvendor', '-Lpinned', '-lapproved', '-lpin', '-lfoo'];

test('live pins NEGATIVE (lld): the archive, the static library and the shared library are the pinned bytes, exit 0', (t) => {
  if (needToolchain(t, 'live pins NEGATIVE (lld)')) return;
  const r = wrapped(lab('pins-ok'), { pinnedLibraries: PINS() }, 'lld', PIN_LINK);
  assert.equal(r.status, EXIT_OK, r.out);
  const p = r.rec.verdict.origins.pinnedLibraries;
  assert.equal(p.control.state, 'HELD');
  assert.deepEqual(p.readings.map((x) => [x.name, x.state, x.file]), [
    ['libapproved.a', 'MATCH', 'vendor/libapproved.a'], ['libpin.a', 'MATCH', 'pinned/libpin.a'], ['libfoo.so', 'MATCH', 'pinned/libfoo.so'],
  ]);
});

test('live pins POSITIVE (lld): pinned/libfoo.so replaced by different bytes under the same name and path — VG-LINK-014', (t) => {
  if (needToolchain(t, 'live pins POSITIVE shared library swapped (lld)')) return;
  const dir = lab('pins-swap-so');
  copyFileSync(join(dir, 'rogue/libfoo.so'), join(dir, 'pinned/libfoo.so'));
  const r = wrapped(dir, { pinnedLibraries: PINS() }, 'lld', PIN_LINK);
  assert.equal(r.status, EXIT_FINDINGS, r.out);
  const hits = ids(r.rec, 'VG-LINK-014');
  assert.deepEqual(hits.map((f) => f.where.path), ['pinned/libfoo.so']);
  assert.ok(hits[0].detail.includes(SHA['rogue/libfoo.so']), 'the finding does not carry the digest of the bytes actually linked');
  assert.equal(r.rec.verdict.decisions.find((d) => d.ref === 'pinned/libfoo.so').allowed, true, 'authorised by name, as intended');
});

test('live pins POSITIVE (lld): pinned/libpin.a replaced by an archive with the same member name — VG-LINK-014', (t) => {
  if (needToolchain(t, 'live pins POSITIVE static archive swapped (lld)')) return;
  const dir = lab('pins-swap-a');
  copyFileSync(join(dir, 'rogue/libpin.a'), join(dir, 'pinned/libpin.a'));
  const r = wrapped(dir, { pinnedLibraries: PINS() }, 'lld', PIN_LINK);
  assert.equal(r.status, EXIT_FINDINGS, r.out);
  assert.deepEqual(ids(r.rec, 'VG-LINK-014').map((f) => f.where.path), ['pinned/libpin.a']);
  assert.ok(r.rec.observation.inputs.some((i) => i.ref === 'pinned/libpin.a(pin.o)'), 'the member name is unchanged, so name-level checks see nothing');
});

test('live pins POSITIVE (lld): libfoo.so found through LIBRARY_PATH, a directory the command line never names — VG-LINK-014', (t) => {
  if (needToolchain(t, 'live pins POSITIVE search path (lld)')) return;
  const args = ['pinapp.o', '-Lvendor', '-Lpinned-nofoo', '-lapproved', '-lpin', '-lfoo'];
  const r = wrapped(lab('pins-libpath'), { pinnedLibraries: PINS() }, 'lld', args, { LIBRARY_PATH: 'rogue' });
  assert.equal(r.status, EXIT_FINDINGS, r.out);
  assert.equal(JSON.stringify(r.rec.observation.command).includes('rogue'), false, 'the recorded command line mentions rogue/, so this is not the search-path case');
  const foo = r.rec.verdict.origins.pinnedLibraries.readings.filter((x) => x.name === 'libfoo.so');
  assert.deepEqual(foo.map((x) => [x.file, x.state]), [['rogue/libfoo.so', 'MISMATCH']]);
  assert.deepEqual(ids(r.rec, 'VG-LINK-014').map((f) => f.where.path), ['rogue/libfoo.so']);
  // the same bytes from another directory are the same library
  assert.deepEqual(r.rec.verdict.origins.pinnedLibraries.readings.filter((x) => x.name === 'libpin.a').map((x) => [x.file, x.state]),
    [['pinned-nofoo/libpin.a', 'MATCH']]);
});

test('live pins under GNU ld: the same search-path substitution is caught from bfd\'s trace', (t) => {
  if (needToolchain(t, 'live pins under GNU ld')) return;
  const clean = wrapped(lab('pins-bfd-ok'), { pinnedLibraries: PINS() }, 'bfd', PIN_LINK);
  // 3, not 0, and not because of the pins: bfd's map is unread, so the entry point is unresolved.
  assert.equal(clean.status, EXIT_INCOMPLETE, clean.out);
  assert.equal(clean.rec.verdict.origins.pinnedLibraries.control.state, 'HELD');
  assert.ok(clean.rec.verdict.origins.pinnedLibraries.readings.every((x) => x.state === 'MATCH'), clean.out);
  assert.ok(clean.rec.verdict.incomplete.every((i) => !i.what.startsWith('pinnedLibraries')));
  const args = ['pinapp.o', '-Lvendor', '-Lpinned-nofoo', '-lapproved', '-lpin', '-lfoo'];
  const bad = wrapped(lab('pins-bfd-libpath'), { pinnedLibraries: PINS() }, 'bfd', args, { LIBRARY_PATH: 'rogue' });
  assert.equal(bad.status, EXIT_FINDINGS, bad.out);
  assert.deepEqual(ids(bad.rec, 'VG-LINK-014').map((f) => f.where.path), ['rogue/libfoo.so']);
});

test('live: a record with origins and digests carries no absolute path', (t) => {
  if (needToolchain(t, 'live origin record hygiene')) return;
  const r = wrapped(lab('hygiene'), { symbolProviders: [CRYPTO], pinnedLibraries: PINS() }, 'lld', PIN_LINK.concat([]), {});
  assert.ok(r.rec, r.out);
  assert.ok(r.rec.observation.files.length > 0 && r.rec.observation.counts.filesDigested === r.rec.observation.files.length,
    `every opened file should have been digested: ${JSON.stringify(r.rec.observation.files.filter((f) => f.digest !== 'TAKEN'))}`);
  const rec = { ...r.rec };
  delete rec.context;
  const text = JSON.stringify(rec);
  assert.equal(/"\/[A-Za-z]/.test(text), false, 'an absolute path reached the record');
  assert.equal(/[A-Za-z]:[\\/]/.test(text), false, 'a drive-lettered path reached the record');
});

test('the live-origins skip roster is reported, so a green tick cannot hide an empty run', () => {
  if (READY) {
    assert.deepEqual(skippedByName, [], 'the toolchain was found, so nothing should have been skipped');
    console.log(`live-origins ran against ${CC} with lld and bfd`);
    return;
  }
  assert.ok(allowSkip, `toolchain incomplete and ${ALLOW_SKIP_VAR} unset: the cases above have already failed`);
  console.log(`live-origins SKIPPED, authorised by ${ALLOW_SKIP_VAR}. Cases not run (${skippedByName.length}):`);
  for (const name of skippedByName) console.log(`  - ${name}`);
  assert.ok(skippedByName.length > 0, 'the skip roster is empty, which means the roster is not being filled');
});
