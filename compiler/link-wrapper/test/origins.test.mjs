// The three origin questions, over real LLD 18.1.3 and GNU ld 2.42 captures
// (testdata/org-*, written by tools/make-origin-fixtures.sh).
//
// The maps and traces are real. The DIGESTS here are not: they are an input to
// buildObservation, supplied per file, so that each case can say exactly which
// file's bytes differ. Whether a real file with the pinned name and different
// bytes is caught is measured by live-origins.test.mjs against a real link;
// this file measures the logic that decides it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { buildObservation } from '../lib/observe.mjs';
import { readLinkPolicy } from '../lib/policy-link.mjs';
import { verdict } from '../lib/verdict.mjs';
import { parseMap } from '../lib/map-parse.mjs';
import { openedFiles, digestFiles } from '../lib/opened-files.mjs';
import { providerMatch, refFileBase } from '../lib/origins.mjs';
import { LINK } from '../lib/findings.mjs';
import { EXIT_OK, EXIT_FINDINGS, EXIT_INCOMPLETE } from '../lib/exit.mjs';
import { elfHeader, fixture, LINK_ROOT, WRAPPER_PROVENANCE } from './helpers.mjs';

// ── fixtures ────────────────────────────────────────────────────────────────

const ARGV = {
  'org-crypto-ok': ['clang-18', '-fuse-ld=lld', 'app.o', '-Lvendor', '-lapproved', '-o', 'org-crypto-ok.bin'],
  'org-crypto-shadow': ['clang-18', '-fuse-ld=lld', 'shadow.o', '-Lvendor', '-lapproved', '-o', 'org-crypto-shadow.bin'],
  'org-crypto-twin': ['clang-18', '-fuse-ld=lld', 'twin.o', '-Lvendor', '-lapproved', '-o', 'org-crypto-twin.bin'],
  'org-crypto-inlined': ['clang-18', '-fuse-ld=lld', 'inlined.o', '-Lvendor', '-lapproved', '-o', 'org-crypto-inlined.bin'],
  'org-crypto-shared': ['clang-18', '-fuse-ld=lld', 'app.o', '-Lvendor-so', '-lapproved', '-o', 'org-crypto-shared.bin'],
  'org-crypto-bfd': ['clang-18', '-fuse-ld=bfd', 'app.o', '-Lvendor', '-lapproved', '-o', 'org-crypto-bfd.bin'],
  'org-gen-ok': ['clang-18', '-fuse-ld=lld', 'genapp.o', 'gen/gen_table.o', 'gen/gen_ctl.o', '-o', 'org-gen-ok.bin'],
  'org-pins-ok': ['clang-18', '-fuse-ld=lld', 'pinapp.o', '-Lvendor', '-Lpinned', '-lapproved', '-lpin', '-lfoo', '-o', 'org-pins-ok.bin'],
  'org-pins-libpath': ['clang-18', '-fuse-ld=lld', 'pinapp.o', '-Lvendor', '-Lpinned-nofoo', '-lapproved', '-lpin', '-lfoo', '-o', 'org-pins-libpath.bin'],
  'org-pins-ok-bfd': ['clang-18', '-fuse-ld=bfd', 'pinapp.o', '-Lvendor', '-Lpinned', '-lapproved', '-lpin', '-lfoo', '-o', 'org-pins-ok-bfd.bin'],
};

/** A stand-in digest that differs per path, so "different file" means "different digest". */
const fake = (label) => createHash('sha256').update(`bytes of ${label}`).digest('hex');

/** Digests for every file the capture's trace opened, each the fake of its own path. */
function digestsFor(stem, overrides = {}) {
  const out = {};
  for (const f of openedFiles(fixture(`${stem}.trace`))) out[f.raw] = { sha256: fake(f.raw), size: 1, error: null };
  return { ...out, ...overrides };
}

function observe(stem, { digests = 'auto', header = !stem.endsWith('-bfd') } = {}) {
  return buildObservation({
    linkRoot: LINK_ROOT,
    argv: ARGV[stem],
    mapText: fixture(`${stem}.map.txt`),
    mapProvenance: WRAPPER_PROVENANCE,
    traceText: fixture(`${stem}.trace`),
    artifactPath: `${LINK_ROOT}/${stem}.bin`,
    artifactBytes: header ? elfHeader(`${stem}.elfhdr.hex`) : null,
    fileDigests: digests === 'auto' ? digestsFor(stem) : digests,
  });
}

/** Authorises every input of every org-* link BY NAME, so that what remains is the origin question. */
function policy(extra = {}) {
  return {
    policyVersion: 'policy-v0',
    failOn: 'high',
    link: {
      // The three `.a` entries are for GNU ld only: its trace names an archive
      // with no member, and observe.mjs (unchanged here) files such an input
      // as an object, so allowedObjects is the list that authorises it.
      allowedObjects: ['app.o', 'shadow.o', 'twin.o', 'inlined.o', 'genapp.o', 'pinapp.o', 'gen/gen_table.o', 'gen/gen_ctl.o', 'system:**/*.o',
        'vendor/libapproved.a', 'pinned/libpin.a', 'system:**/*.a'],
      // Basenames, deliberately: this is the authorisation a name alone gives,
      // and rogue/libfoo.so passes it. The pin is what does not.
      allowedLibraries: ['libapproved.a', 'libpin.a', 'libfoo.so', 'libapproved.so', 'system:**/*.so*', 'system:**/*.a', 'vendor/libapproved.a', 'pinned/libpin.a', 'system:**/libc.so'],
      allowedLinkers: ['lld', 'bfd'],
      forbidLinkerScripts: true,
      ...extra,
    },
  };
}

function judge(stem, extra, opts) {
  const pr = readLinkPolicy(policy(extra));
  assert.equal(pr.ok, true, pr.detail);
  return verdict({ observation: observe(stem, opts), policyResult: pr });
}

const CRYPTO = { symbols: ['aes_encrypt'], providers: ['libapproved.a'], control: { symbol: 'approved_selftest', provider: 'libapproved.a' } };
const findingsOf = (v, id) => v.findings.filter((f) => f.id === id);

// ── symbolProviders: origin.crypto-implementation ───────────────────────────

test('crypto NEGATIVE: aes_encrypt from the approved archive, control held, exit 0', () => {
  const v = judge('org-crypto-ok', { symbolProviders: [CRYPTO] });
  const rule = v.origins.symbolProviders[0];
  assert.equal(rule.control.state, 'HELD');
  assert.deepEqual(rule.control.definitions.map((d) => d.input), ['vendor/libapproved.a(selftest.o)']);
  assert.deepEqual(rule.readings.map((r) => [r.symbol, r.state, r.input, r.through]),
    [['aes_encrypt', 'APPROVED', 'vendor/libapproved.a(aes.o)', 'archive']]);
  assert.deepEqual(v.findings, [], JSON.stringify(v.findings, null, 2));
  assert.deepEqual(v.incomplete, [], JSON.stringify(v.incomplete, null, 2));
  assert.equal(v.exitCode, EXIT_OK);
});

test('crypto POSITIVE: a hand-rolled aes_encrypt in the app object shadows the archive, VG-LINK-012, exit 2', () => {
  const v = judge('org-crypto-shadow', { symbolProviders: [CRYPTO] });
  const rule = v.origins.symbolProviders[0];
  assert.equal(rule.control.state, 'HELD', 'the control moved, so this run says nothing about aes_encrypt');
  assert.deepEqual(rule.readings.map((r) => [r.symbol, r.state, r.input]), [['aes_encrypt', 'UNAPPROVED', 'shadow.o']]);
  const hits = findingsOf(v, LINK.SYMBOL_FROM_UNAPPROVED_PROVIDER);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].where.path, 'shadow.o');
  assert.match(hits[0].detail, /^aes_encrypt at 0x16f0 is defined by shadow\.o,/);
  assert.equal(v.exitCode, EXIT_FINDINGS);
  // The point of the property: allowedObjects authorises shadow.o, and that
  // check alone passes this link.
  const d = v.decisions.find((x) => x.ref === 'shadow.o');
  assert.equal(d.allowed, true);
  assert.deepEqual(findingsOf(v, LINK.UNAUTHORISED_OBJECT), []);
  // and the archive member that should have provided it was never extracted
  assert.equal(v.decisions.some((x) => x.ref === 'vendor/libapproved.a(aes.o)'), false);
});

test('crypto: EACH definition is attributed — a static copy beside the approved one is one finding, not zero and not two', () => {
  const v = judge('org-crypto-twin', { symbolProviders: [CRYPTO] });
  const states = v.origins.symbolProviders[0].readings.map((r) => `${r.state}@${r.input}`).sort();
  assert.deepEqual(states, ['APPROVED@vendor/libapproved.a(aes.o)', 'UNAPPROVED@twin.o']);
  const hits = findingsOf(v, LINK.SYMBOL_FROM_UNAPPROVED_PROVIDER);
  assert.deepEqual(hits.map((h) => h.where.path), ['twin.o']);
  assert.equal(v.exitCode, EXIT_FINDINGS);
});

test('crypto BLIND SPOT, measured: the same static copy inlined at -O2 leaves no symbol, and the link reads clean', () => {
  // Recorded as a pass of the CODE and a limit of the METHOD: the map has no
  // row for a function that no longer exists out of line. If this ever starts
  // reporting a finding, the map grew information this file says it lacks.
  const map = parseMap(fixture('org-crypto-inlined.map.txt'));
  assert.deepEqual(map.symbols.filter((s) => s.name === 'aes_encrypt').map((s) => s.input), ['vendor/libapproved.a(aes.o)']);
  const v = judge('org-crypto-inlined', { symbolProviders: [CRYPTO] });
  assert.deepEqual(v.origins.symbolProviders[0].readings.map((r) => r.state), ['APPROVED']);
  assert.equal(v.exitCode, EXIT_OK);
});

test('crypto: a provider that is a shared library defines nothing in the map — ABSENT and exit 3, not approved', () => {
  const v = judge('org-crypto-shared', { symbolProviders: [CRYPTO] });
  const rule = v.origins.symbolProviders[0];
  assert.deepEqual(rule.readings.map((r) => [r.symbol, r.state]), [['aes_encrypt', 'ABSENT']]);
  assert.ok(v.incomplete.some((i) => i.what === 'symbolProviders[0]:aes_encrypt' && /shared library/.test(i.why)));
  assert.equal(rule.control.state, 'BROKEN', 'approved_selftest is in the .so too, so the control cannot resolve');
  assert.equal(v.exitCode, EXIT_INCOMPLETE);
});

test('crypto CONTROL: a GNU ld map is not readable here, so attribution resolves nothing — BROKEN, exit 3, never 0', () => {
  assert.equal(parseMap(fixture('org-crypto-bfd.map.txt')).symbols.length, 0, 'a row of the bfd map parsed as an lld symbol row');
  const v = judge('org-crypto-bfd', { symbolProviders: [CRYPTO] });
  const rule = v.origins.symbolProviders[0];
  assert.equal(rule.control.state, 'BROKEN');
  assert.match(rule.control.why, /resolved nothing/);
  assert.ok(v.incomplete.some((i) => i.what === 'symbolProviders[0]:control'));
  assert.equal(v.exitCode, EXIT_INCOMPLETE);
});

test('crypto CONTROL: a control symbol the map does not have makes the rule BROKEN, and its finding becomes unverified', () => {
  const v = judge('org-crypto-shadow', { symbolProviders: [{ ...CRYPTO, control: { symbol: 'no_such_symbol', provider: 'libapproved.a' } }] });
  const rule = v.origins.symbolProviders[0];
  assert.equal(rule.control.state, 'BROKEN');
  assert.equal(rule.unverified, 1);
  assert.deepEqual(findingsOf(v, LINK.SYMBOL_FROM_UNAPPROVED_PROVIDER), [], 'a finding from a broken instrument was reported');
  assert.ok(v.incomplete.some((i) => i.what === 'symbolProviders[0]:unverified' && /^1 mismatch/.test(i.why)));
  assert.equal(v.exitCode, EXIT_INCOMPLETE);
});

test('crypto CONTROL: a control attributed to another input than the one known in advance is BROKEN too', () => {
  const v = judge('org-crypto-ok', { symbolProviders: [{ ...CRYPTO, control: { symbol: 'approved_selftest', provider: 'app.o' } }] });
  assert.equal(v.origins.symbolProviders[0].control.state, 'BROKEN');
  assert.match(v.origins.symbolProviders[0].control.why, /vendor\/libapproved\.a\(selftest\.o\), not to app\.o/);
  assert.equal(v.exitCode, EXIT_INCOMPLETE);
});

test('crypto: providers [] is an explicit decision that nothing is approved — the archive member is then a finding too', () => {
  const v = judge('org-crypto-ok', { symbolProviders: [{ ...CRYPTO, providers: [] }] });
  assert.deepEqual(findingsOf(v, LINK.SYMBOL_FROM_UNAPPROVED_PROVIDER).map((f) => f.where.path), ['vendor/libapproved.a(aes.o)']);
  assert.equal(v.exitCode, EXIT_FINDINGS);
});

test('crypto: a symbol name is exact — `aes_*` approves nothing and reads ABSENT', () => {
  const v = judge('org-crypto-shadow', { symbolProviders: [{ ...CRYPTO, symbols: ['aes_*'] }] });
  assert.deepEqual(v.origins.symbolProviders[0].readings.map((r) => r.state), ['ABSENT']);
  assert.equal(v.exitCode, EXIT_INCOMPLETE);
});

test('crypto: provider matching goes through the archive and says so; a member basename is the weakest match', () => {
  assert.deepEqual(providerMatch('vendor/libapproved.a(aes.o)', ['libapproved.a']), { allowed: true, by: 'basename', pattern: 'libapproved.a', through: 'archive' });
  assert.deepEqual(providerMatch('vendor/libapproved.a(aes.o)', ['vendor/libapproved.a']), { allowed: true, by: 'exact', pattern: 'vendor/libapproved.a', through: 'archive' });
  assert.equal(providerMatch('shadow.o', ['libapproved.a']).allowed, false);
  assert.equal(providerMatch('rogue/libapproved.a(aes.o)', ['vendor/libapproved.a']).allowed, false);
  assert.equal(refFileBase('withheld:libfoo.so'), 'libfoo.so');
  assert.equal(refFileBase('system:lib/x86_64-linux-gnu/Scrt1.o'), 'Scrt1.o');
});

// ── generatedObjects: origin.generated-code ─────────────────────────────────

const INPUT_SHA = fake('table.def');
function genSpec(over = {}) {
  return {
    objects: [
      { object: 'gen/gen_table.o', sha256: fake('gen/gen_table.o'), generator: 'gen/gen.sh', inputSha256: INPUT_SHA },
      { object: 'gen/gen_ctl.o', sha256: fake('gen/gen_ctl.o'), generator: 'gen/gen.sh', inputSha256: fake('ctl.def') },
    ],
    control: { symbol: 'gen_ctl', object: 'gen/gen_ctl.o' },
    ...over,
  };
}

test('generated NEGATIVE: both objects are the recorded bytes, control held, exit 0', () => {
  const v = judge('org-gen-ok', { generatedObjects: genSpec() });
  const g = v.origins.generatedObjects;
  assert.equal(g.control.state, 'HELD');
  assert.deepEqual(g.readings.map((r) => [r.object, r.state, r.definitions]),
    [['gen/gen_table.o', 'MATCH', ['gen_alpha', 'gen_beta']], ['gen/gen_ctl.o', 'MATCH', ['gen_ctl']]]);
  assert.deepEqual(v.findings, []);
  assert.deepEqual(v.incomplete, []);
  assert.equal(v.exitCode, EXIT_OK);
});

test('generated POSITIVE: gen_table.o is not the recorded bytes — VG-LINK-013 names its two definitions, exit 2', () => {
  const v = judge('org-gen-ok', { generatedObjects: genSpec() }, { digests: digestsFor('org-gen-ok', { 'gen/gen_table.o': { sha256: fake('regenerated'), size: 1, error: null } }) });
  assert.equal(v.origins.generatedObjects.control.state, 'HELD');
  const hits = findingsOf(v, LINK.GENERATED_OBJECT_NOT_AS_RECORDED);
  assert.deepEqual(hits.map((h) => h.where.path), ['gen/gen_table.o']);
  assert.match(hits[0].detail, /2 definition\(s\) the map attributes to it .*: gen_alpha, gen_beta\./);
  assert.match(hits[0].detail, new RegExp(`input sha256 ${INPUT_SHA}`));
  assert.equal(hits[0].severity, 'critical');
  assert.equal(v.exitCode, EXIT_FINDINGS);
});

test('generated CONTROL: the control object itself not matching its record is BROKEN, exit 3', () => {
  const v = judge('org-gen-ok', { generatedObjects: genSpec() }, { digests: digestsFor('org-gen-ok', { 'gen/gen_ctl.o': { sha256: fake('x'), size: 1, error: null } }) });
  assert.equal(v.origins.generatedObjects.control.state, 'BROKEN');
  assert.match(v.origins.generatedObjects.control.why, /gen\/gen_ctl\.o: MISMATCH/);
  assert.deepEqual(findingsOf(v, LINK.GENERATED_OBJECT_NOT_AS_RECORDED), []);
  assert.equal(v.origins.generatedObjects.unverified, 1);
  assert.equal(v.exitCode, EXIT_INCOMPLETE);
});

test('generated CONTROL: no digest step at all reads BROKEN and exit 3 — "compared nothing" is not "matched"', () => {
  const v = judge('org-gen-ok', { generatedObjects: genSpec() }, { digests: null });
  assert.deepEqual(v.origins.generatedObjects.readings.map((r) => r.state), ['NOT_DIGESTED', 'NOT_DIGESTED']);
  assert.equal(v.origins.generatedObjects.control.state, 'BROKEN');
  assert.equal(v.exitCode, EXIT_INCOMPLETE);
});

test('generated: a recorded object this link never opened is exit 3, by name', () => {
  const spec = genSpec();
  spec.objects.push({ object: 'gen/gen_other.o', sha256: fake('o'), generator: 'gen/gen.sh', inputSha256: INPUT_SHA });
  const v = judge('org-gen-ok', { generatedObjects: spec });
  assert.ok(v.incomplete.some((i) => i.what === 'generatedObjects:gen/gen_other.o' && /^NOT_LINKED/.test(i.why)));
  assert.equal(v.exitCode, EXIT_INCOMPLETE);
});

// ── pinnedLibraries: origin.external-library ────────────────────────────────

function pinSpec(over = {}) {
  return {
    pins: [
      { name: 'libapproved.a', sha256: fake('vendor/libapproved.a') },
      { name: 'libpin.a', sha256: fake('pinned/libpin.a') },
      { name: 'libfoo.so', sha256: fake('pinned/libfoo.so') },
    ],
    control: 'libapproved.a',
    ...over,
  };
}

test('pins NEGATIVE: the three pinned files are the pinned bytes, control held, exit 0', () => {
  const v = judge('org-pins-ok', { pinnedLibraries: pinSpec() });
  const p = v.origins.pinnedLibraries;
  assert.equal(p.control.state, 'HELD');
  assert.deepEqual(p.readings.map((r) => [r.name, r.state, r.file]), [
    ['libapproved.a', 'MATCH', 'vendor/libapproved.a'],
    ['libpin.a', 'MATCH', 'pinned/libpin.a'],
    ['libfoo.so', 'MATCH', 'pinned/libfoo.so'],
  ]);
  assert.ok(p.unpinned.includes('system:lib/x86_64-linux-gnu/libc.so.6'));
  assert.deepEqual(v.findings, []);
  assert.deepEqual(v.incomplete, []);
  assert.equal(v.exitCode, EXIT_OK);
});

test('pins POSITIVE: the right name at the right path with different bytes is VG-LINK-014 — a name match is not enough', () => {
  const v = judge('org-pins-ok', { pinnedLibraries: pinSpec() }, { digests: digestsFor('org-pins-ok', { 'pinned/libfoo.so': { sha256: fake('other bytes'), size: 1, error: null } }) });
  const hits = findingsOf(v, LINK.PINNED_FILE_DIGEST_MISMATCH);
  assert.deepEqual(hits.map((h) => h.where.path), ['pinned/libfoo.so']);
  assert.match(hits[0].detail, /The name matches and the bytes do not\./);
  // allowedLibraries authorised it by name, which is exactly what the pin exists to go beyond
  assert.equal(v.decisions.find((d) => d.ref === 'pinned/libfoo.so').allowed, true);
  assert.deepEqual(findingsOf(v, LINK.UNAUTHORISED_LIBRARY), []);
  assert.equal(v.exitCode, EXIT_FINDINGS);
});

test('pins POSITIVE: libfoo.so resolved from a directory the command line never names (LIBRARY_PATH) is VG-LINK-014', () => {
  const obs = observe('org-pins-libpath');
  assert.equal(obs.command.positionalInputs.some((p) => /rogue/.test(p)) || ARGV['org-pins-libpath'].some((a) => /rogue/.test(a)), false,
    'the command line mentions rogue/, so this capture does not test the search-path case');
  // pinned-nofoo/libpin.a is a byte copy of pinned/libpin.a (the generator
  // `cp`s it), so it is given that file's digest: same bytes, another
  // directory. The pin is about bytes, and that one must MATCH.
  const v = judge('org-pins-libpath', { pinnedLibraries: pinSpec() }, {
    digests: digestsFor('org-pins-libpath', { 'pinned-nofoo/libpin.a': { sha256: fake('pinned/libpin.a'), size: 1, error: null } }),
  });
  assert.deepEqual(v.origins.pinnedLibraries.readings.filter((r) => r.name === 'libpin.a').map((r) => [r.file, r.state]),
    [['pinned-nofoo/libpin.a', 'MATCH']]);
  const foo = v.origins.pinnedLibraries.readings.filter((r) => r.name === 'libfoo.so');
  assert.deepEqual(foo.map((r) => [r.file, r.state]), [['rogue/libfoo.so', 'MISMATCH']]);
  assert.deepEqual(findingsOf(v, LINK.PINNED_FILE_DIGEST_MISMATCH).map((h) => h.where.path), ['rogue/libfoo.so']);
  assert.equal(v.origins.pinnedLibraries.control.state, 'HELD');
  assert.equal(v.exitCode, EXIT_FINDINGS);
});

test('pins CONTROL: a digest step that returned nothing reads BROKEN and exit 3, not a clean link', () => {
  const v = judge('org-pins-ok', { pinnedLibraries: pinSpec() }, { digests: null });
  assert.equal(v.origins.pinnedLibraries.control.state, 'BROKEN');
  assert.ok(v.origins.pinnedLibraries.readings.every((r) => r.state === 'NOT_DIGESTED'));
  assert.equal(v.exitCode, EXIT_INCOMPLETE);
});

test('pins CONTROL: an unreadable control file is BROKEN, and a mismatch read alongside it is unverified', () => {
  const v = judge('org-pins-ok', { pinnedLibraries: pinSpec() }, {
    digests: digestsFor('org-pins-ok', {
      'vendor/libapproved.a': { sha256: null, size: null, error: 'ENOENT' },
      'pinned/libfoo.so': { sha256: fake('other bytes'), size: 1, error: null },
    }),
  });
  assert.equal(v.origins.pinnedLibraries.control.state, 'BROKEN');
  assert.match(v.origins.pinnedLibraries.control.why, /ENOENT/);
  assert.equal(v.origins.pinnedLibraries.unverified, 1);
  assert.deepEqual(findingsOf(v, LINK.PINNED_FILE_DIGEST_MISMATCH), []);
  assert.equal(v.exitCode, EXIT_INCOMPLETE);
});

test('pins: a pin no opened file matches is exit 3 by name', () => {
  const spec = pinSpec();
  spec.pins.push({ name: 'libnever.so', sha256: fake('never') });
  const v = judge('org-pins-ok', { pinnedLibraries: spec });
  assert.ok(v.incomplete.some((i) => i.what === 'pinnedLibraries:libnever.so' && /^NOT_OPENED/.test(i.why)));
  assert.equal(v.exitCode, EXIT_INCOMPLETE);
});

test('pins: two pins with one name accept either digest', () => {
  const spec = pinSpec();
  spec.pins.push({ name: 'libfoo.so', sha256: fake('second release') });
  const v = judge('org-pins-ok', { pinnedLibraries: spec }, { digests: digestsFor('org-pins-ok', { 'pinned/libfoo.so': { sha256: fake('second release'), size: 1, error: null } }) });
  assert.equal(v.exitCode, EXIT_OK);
});

test('pins under GNU ld: its trace names archives, not members, and the pins are read from it', () => {
  const files = openedFiles(fixture('org-pins-ok-bfd.trace'));
  const byRaw = Object.fromEntries(files.map((f) => [f.raw, f]));
  assert.equal(byRaw['vendor/libapproved.a'].kind, 'archive');
  assert.equal(byRaw['/usr/bin/../lib/gcc/x86_64-linux-gnu/14/libgcc.a'].times, 4, 'bfd lists an archive once per pass');
  const clean = judge('org-pins-ok-bfd', { pinnedLibraries: pinSpec() });
  assert.equal(clean.origins.pinnedLibraries.control.state, 'HELD');
  assert.ok(clean.origins.pinnedLibraries.readings.every((r) => r.state === 'MATCH'));
  // exit 3 for a reason that is not the pins: bfd's map is not parsed, so the
  // entry point is unresolved. Recorded so nobody reads a bfd 3 as a pin failure.
  assert.equal(clean.exitCode, EXIT_INCOMPLETE);
  assert.ok(clean.incomplete.every((i) => !i.what.startsWith('pinnedLibraries')));
  const bad = judge('org-pins-ok-bfd', { pinnedLibraries: pinSpec() }, { digests: digestsFor('org-pins-ok-bfd', { 'pinned/libpin.a': { sha256: fake('x'), size: 1, error: null } }) });
  assert.deepEqual(findingsOf(bad, LINK.PINNED_FILE_DIGEST_MISMATCH).map((h) => h.where.path), ['pinned/libpin.a']);
  assert.equal(bad.exitCode, EXIT_FINDINGS);
});

// ── opened files and digests ────────────────────────────────────────────────

test('opened files come from the trace: lld members collapse to their archive', () => {
  const files = openedFiles(fixture('org-pins-ok.trace'));
  const raws = files.map((f) => f.raw);
  assert.ok(raws.includes('vendor/libapproved.a'));
  assert.ok(raws.includes('pinned/libpin.a'));
  assert.ok(raws.includes('pinned/libfoo.so'));
  assert.equal(raws.some((r) => r.includes('(')), false, 'an archive member was treated as a file');
  assert.equal(files.find((f) => f.raw === 'pinned/libfoo.so').kind, 'shared-library');
  assert.equal(files.find((f) => f.raw === '/lib/x86_64-linux-gnu/libgcc_s.so.1').times, 2);
});

test('digestFiles records an error code and never the path an error message carries', () => {
  const out = digestFiles([{ raw: 'missing.so' }, { raw: 'there.so' }], {
    linkRoot: '/nowhere',
    readFile: (p) => {
      if (p.endsWith('missing.so')) { const e = new Error(`ENOENT: no such file, open '${p}'`); e.code = 'ENOENT'; throw e; }
      return Buffer.from('abc');
    },
  });
  assert.deepEqual(out['missing.so'], { sha256: null, size: null, error: 'ENOENT' });
  assert.equal(out['there.so'].sha256, createHash('sha256').update('abc').digest('hex'));
  assert.equal(JSON.stringify(out).includes('/nowhere'), false);
});

test('a policy without the origin keys answers no origin question and adds nothing incomplete', () => {
  const pr = readLinkPolicy(policy());
  const v = verdict({ observation: observe('org-crypto-shadow'), policyResult: pr });
  assert.deepEqual(v.origins, {});
  assert.equal(v.exitCode, EXIT_OK, JSON.stringify(v.incomplete));
});

// ── the policy shape ────────────────────────────────────────────────────────

const malformed = (extra) => readLinkPolicy(policy(extra));

test('policy: each origin key is refused when it cannot be judged, rather than read as asking nothing', () => {
  const cases = [
    [{ symbolProviders: [{ ...CRYPTO, symbols: [] }] }, /names no symbol cannot fail/],
    [{ symbolProviders: [{ symbols: ['aes_encrypt'], providers: [] }] }, /missing required property `control`/],
    [{ generatedObjects: genSpec({ control: { symbol: 'gen_ctl', object: 'gen/elsewhere.o' } }) }, /not one of the recorded objects/],
    [{ generatedObjects: { ...genSpec(), objects: [...genSpec().objects, genSpec().objects[0]] } }, /more than once/],
    [{ generatedObjects: genSpec({ objects: [{ object: 'gen/*.o', sha256: fake('a'), generator: 'g', inputSha256: fake('b') }], control: { symbol: 'gen_ctl', object: 'gen/*.o' } }) }, /does not match/],
    [{ pinnedLibraries: pinSpec({ control: 'libelse.a' }) }, /is not the name of any pin/],
    [{ pinnedLibraries: pinSpec({ pins: [{ name: 'pinned/libfoo.so', sha256: fake('a') }], control: 'pinned/libfoo.so' }) }, /pins\/0\/name: does not match/],
    [{ pinnedLibraries: pinSpec({ pins: [{ name: 'libfoo.so', sha256: 'ABC' }], control: 'libfoo.so' }) }, /sha256: does not match/],
  ];
  for (const [extra, why] of cases) {
    const r = malformed(extra);
    assert.equal(r.ok, false, `accepted: ${JSON.stringify(extra)}`);
    assert.match(r.detail, why);
  }
});
