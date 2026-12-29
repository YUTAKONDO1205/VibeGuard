// The four `artifact` keys compiler/elf-verifier/artefact-require.mjs reads --
// expectStrings, stackProtector, sanitizers, toolchain -- and the shapes
// compiler/schema/policy.schema.json gives them.
//
//   node --test compiler/driver/test/policy-artifact-keys.test.mjs
//
// WHY THIS FILE EXISTS. Until 2026-12-11 the reader accepted the four keys and
// the schema did not have them. The driver validates a policy against the
// schema before anything else, so one .vgpolicy.json could not serve both: the
// reader took it and the driver refused it with exit 4. The keys were added to
// the schema that day (properties.json interfaceExtensionsRequested.
// policyArtifactKeys). What keeps the two from drifting apart again is this
// file: every case below is put to BOTH -- the schema through the driver's own
// loader, the reader as a subprocess -- and each must give the same answer.
//
// The reader checks a policy's shape before it opens the artefact, and a shape
// error is exit 4 there. So the reader is run against an artefact path that
// does not exist: a shape it accepts goes on to fail on the missing file with
// some OTHER exit code, and that difference is the reader's answer.
//
// A SECOND PROGRAM READS THE SAME SECTION: vg-artefact-verify, in the shipped
// package. Neither side may import the other, so what the two must share is
// compared here: the key names, and the search for strings that instructions
// put together (code-strings.mjs, one file in two places).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

import { loadPolicy } from '../lib/policy.mjs';
import { EXIT_OK, EXIT_TOOL_FAILED, EXIT_FINDINGS, EXIT_INCOMPLETE, EXIT_INTEGRITY } from '../lib/exit.mjs';
import { readElf, SHT, SHF } from '../../elf-verifier/lib/elf.mjs';
import { findCodeStrings } from '../../elf-verifier/lib/code-strings.mjs';
import { cleanPie } from '../../elf-verifier/test/synth-elf64.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const READER = join(HERE, '..', '..', 'elf-verifier', 'artefact-require.mjs');
const PACKAGE = join(HERE, '..', '..', '..', 'packages', 'artifact-integrity');
const VERIFIER = join(PACKAGE, 'bin', 'vg-artefact-verify.mjs');

function base() {
  return {
    policyVersion: 'policy-v0',
    failOn: 'high',
    artifact: {
      require: ['pie'],
      forbidStrings: ['forbidden-marker'],
      expectStrings: ['control-marker'],
      stackProtector: { controls: ['ctl'], subjects: ['subj'] },
      sanitizers: { require: ['address'], forbid: ['thread'], controls: ['ctl'], subjects: ['subj'] },
      toolchain: { machine: 'x86_64', elfClass: 64, byteOrder: 'lsb', lto: 'absent', allowedLinkers: ['lld'] },
    },
  };
}

/** Both answers for one policy: does the driver load it, does the reader accept its shape. */
function answers(policy) {
  const dir = mkdtempSync(join(tmpdir(), 'vg-artkeys-'));
  try {
    const file = join(dir, '.vgpolicy.json');
    writeFileSync(file, JSON.stringify(policy));
    const driver = loadPolicy({ cwd: dir, policyPath: file });
    const r = spawnSync(process.execPath, [READER, '--artifact', join(dir, 'no-such-artefact'), '--policy', file], { encoding: 'utf8' });
    const shapeRefused = r.status === EXIT_INTEGRITY && /artefact-require: artifact\./.test(r.stderr);
    return {
      driverAccepts: driver.ok,
      driverReason: driver.ok ? null : `${driver.reason}: ${driver.detail}`,
      readerAccepts: !shapeRefused,
      readerStatus: r.status,
      readerStderr: r.stderr.split('\n')[0],
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const set = (path, value) => (p) => {
  const keys = path.split('.');
  let node = p.artifact;
  for (const k of keys.slice(0, -1)) node = node[k];
  node[keys.at(-1)] = value;
  return p;
};

const ACCEPTED = [
  ['all four keys, the shapes the reader documents', (p) => p],
  ['machine as an e_machine number', set('toolchain.machine', 62)],
  // Names are not enumerated in the schema on purpose: an unknown sanitizer is
  // the reader's own answer (exit 3), not a malformed policy (exit 4).
  ['a sanitizer name the reader does not know', set('sanitizers.require', ['not-a-sanitizer'])],
  ['a linker name the reader does not know', set('toolchain.allowedLinkers', ['not-a-linker'])],
  ['empty lists', set('stackProtector', { controls: [], subjects: [] })],
];

const REFUSED = [
  ['expectStrings as a scalar (would spread into one control per character)', set('expectStrings', 'control-marker')],
  ['stackProtector as an array', set('stackProtector', [])],
  ['stackProtector.controls as a scalar', set('stackProtector.controls', 'ctl')],
  ['a misspelt stackProtector key', set('stackProtector.subject', ['subj'])],
  ['sanitizers as null', set('sanitizers', null)],
  ['sanitizers.require as a scalar', set('sanitizers.require', 'address')],
  ['a misspelt sanitizers key', set('sanitizers.requires', ['address'])],
  ['toolchain as a string', set('toolchain', 'x86_64')],
  ['toolchain.machine as a boolean', set('toolchain.machine', true)],
  ['toolchain.elfClass outside 32/64', set('toolchain.elfClass', 48)],
  ['toolchain.elfClass as a string', set('toolchain.elfClass', '64')],
  ['toolchain.byteOrder outside lsb/msb', set('toolchain.byteOrder', 'big')],
  ['toolchain.lto outside present/absent', set('toolchain.lto', 'yes')],
  ['toolchain.allowedLinkers as a scalar', set('toolchain.allowedLinkers', 'lld')],
  ['a misspelt toolchain key', set('toolchain.linkers', ['lld'])],
];

for (const [name, mutate] of ACCEPTED) {
  test(`accepted by both the schema and the reader: ${name}`, () => {
    const a = answers(mutate(base()));
    assert.equal(a.driverAccepts, true, `the driver refused it: ${a.driverReason}`);
    assert.equal(a.readerAccepts, true, `the reader refused its shape (exit ${a.readerStatus}): ${a.readerStderr}`);
  });
}

for (const [name, mutate] of REFUSED) {
  test(`refused by both the schema and the reader: ${name}`, () => {
    const a = answers(mutate(base()));
    assert.equal(a.driverAccepts, false, 'the driver loaded it');
    assert.match(a.driverReason, /^schema-invalid/, 'refused, but not by the schema');
    assert.equal(a.readerAccepts, false, `the reader accepted its shape (exit ${a.readerStatus})`);
  });
}

test('the reader still runs past the shape check on an accepted policy (the probe is not vacuous)', () => {
  const a = answers(base());
  assert.notEqual(a.readerStatus, EXIT_INTEGRITY, 'an accepted shape must fail later, on the missing artefact');
  assert.notEqual(a.readerStatus, 0, 'a missing artefact must not be a pass');
});

// ── the two programs that read the section ──────────────────────────────────

const SCHEMA = JSON.parse(readFileSync(join(HERE, '..', '..', 'schema', 'policy.schema.json'), 'utf8'));
const POLICY_KEYS = Object.keys(SCHEMA.properties);
const ARTIFACT_KEYS = Object.keys(SCHEMA.properties.artifact.properties);

/** Exit codes of both programs on one policy document and one image. */
function both(policy, image = null, options = []) {
  const dir = mkdtempSync(join(tmpdir(), 'vg-artkeys-'));
  try {
    const file = join(dir, 'policy.json');
    const artefact = join(dir, 'artefact');
    writeFileSync(file, JSON.stringify(policy));
    if (image) writeFileSync(artefact, image);
    const run = (args) => spawnSync(process.execPath, args, { encoding: 'utf8' });
    const reader = run([READER, '--artifact', artefact, '--policy', file, ...options]);
    const verifier = run([VERIFIER, artefact, '--policy', file, ...options]);
    return { reader: reader.status, verifier: verifier.status, text: `${reader.stdout}${reader.stderr}\n${verifier.stdout}${verifier.stderr}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('both programs know every key of the schema, at both levels', () => {
  // A list for the keys that are lists, a value of the enumerated one and an object for the others.
  const value = (properties, k) => properties[k].enum?.[0] ?? (properties[k].type === 'array' ? ['x'] : {});
  for (const k of ARTIFACT_KEYS) {
    const r = both({ artifact: { [k]: value(SCHEMA.properties.artifact.properties, k) } });
    assert.deepEqual([r.reader === EXIT_INTEGRITY, r.verifier === EXIT_INTEGRITY], [false, false], `artifact.${k}: ${r.text}`);
  }
  const whole = Object.fromEntries(POLICY_KEYS.map((k) => [k, k === 'artifact' ? { require: ['pie'] } : value(SCHEMA.properties, k)]));
  const r = both(whole);
  assert.deepEqual([r.reader === EXIT_INTEGRITY, r.verifier === EXIT_INTEGRITY], [false, false], r.text);
});

test('both programs refuse a misspelt key with exit 4 and name it, as the schema does', () => {
  const misspelt = [
    ...ARTIFACT_KEYS.map((k) => [`${k}s`, { ...base(), artifact: { ...base().artifact, [`${k}s`]: ['x'] } }]),
    ...POLICY_KEYS.map((k) => [`${k}x`, { ...base(), [`${k}x`]: {} }]),
    ['artefact', { policyVersion: 'policy-v0', failOn: 'high', artefact: base().artifact }],
  ];
  for (const [key, policy] of misspelt) {
    const r = both(policy);
    assert.deepEqual([r.reader, r.verifier], [EXIT_INTEGRITY, EXIT_INTEGRITY], `${key}: ${r.text}`);
    assert.equal(r.text.match(new RegExp(`${key}"? is not a `, 'g'))?.length, 2, `${key} is not named by both: ${r.text}`);
    assert.equal(answers(policy).driverAccepts, false, `the schema takes ${key}`);
  }
  const outside = both({ ...base(), forbidStrings: ['x'] });
  assert.equal(outside.text.match(/"forbidStrings" is not a .* It belongs inside "artifact"/g)?.length, 2, outside.text);
});

test('both programs refuse a list that is not one, and an empty string, which asks nothing', () => {
  for (const key of ['require', 'forbidStrings', 'expectStrings', 'allowedDynamicDependencies']) {
    for (const value of ['pie', [7], null, ['']]) {
      const policy = { ...base(), artifact: { require: ['pie'], [key]: value } };
      const r = both(policy);
      assert.deepEqual([r.reader, r.verifier], [EXIT_INTEGRITY, EXIT_INTEGRITY], `${key}=${JSON.stringify(value)}: ${r.text}`);
    }
  }
  for (const policy of [null, [], { artifact: null }, { artifact: [] }]) {
    const r = both(policy);
    assert.deepEqual([r.reader, r.verifier], [EXIT_INTEGRITY, EXIT_INTEGRITY], `${JSON.stringify(policy)}: ${r.text}`);
  }
});

/** Exit code and stderr of every program that reads a policy file, for a policy file with these bytes. */
function everyReader(bytes) {
  const dir = mkdtempSync(join(tmpdir(), 'vg-artkeys-'));
  try {
    const file = join(dir, 'policy.json');
    writeFileSync(file, bytes);
    writeFileSync(join(dir, 'a.c'), 'int x;\n');
    writeFileSync(join(dir, 'image'), cleanPie());
    const image = join(dir, 'image');
    const compiler = (...parts) => join(HERE, '..', '..', ...parts);
    return Object.fromEntries(Object.entries({
      vgcc: [compiler('driver', 'cli', 'vgcc.mjs'), `--policy=${file}`, '-c', 'a.c', '-o', 'a.o'],
      'vg-link': [compiler('link-wrapper', 'vg-link.mjs'), 'link', '--policy', file, '--root', dir, '--', 'no-such-linker-driver', 'a.o'],
      'artefact-require': [READER, '--artifact', image, '--policy', file],
      'run-artefact-policy': [compiler('elf-verifier', 'run-artefact-policy.mjs'), '--artifact', image, '--policy', file],
      'vg-artefact-verify': [VERIFIER, image, '--policy', file],
    }).map(([name, args]) => {
      const r = spawnSync(process.execPath, args, { cwd: dir, encoding: 'utf8' });
      return [name, { status: r.status, text: `${r.stdout}${r.stderr}` }];
    }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('every program that reads a policy refuses one whose text does not say one thing', () => {
  // The first of two keys would be a check that is lost, and JSON.parse says nothing.
  const text = '{"policyVersion":"policy-v0","failOn":"high","evidence":{"out":"../ev"},"artifact":{"require":["nx"]}}';
  const refused = {
    'a section given twice': [text.replace('"artifact":', '"artifact":{"require":["pie"]},"artifact":'), /"artifact" twice in one object/],
    'a list given twice': [text.replace('"require":', '"forbidStrings":["x"],"forbidStrings":[],"require":'), /"forbidStrings" twice in one object/],
    'bytes that are not UTF-8': [Buffer.from(text.replace('["nx"]', '["nx"],"forbidStrings":["caf\xe9"]'), 'latin1'), /not UTF-8/],
    'a misspelt failOn': [text.replace('"high"', '"hihg"'), /failOn/],
  };
  for (const [what, [bytes, why]] of Object.entries(refused)) {
    for (const [name, r] of Object.entries(everyReader(bytes))) {
      assert.equal(r.status, EXIT_INTEGRITY, `${name}, ${what}: ${r.text}`);
      assert.match(r.text, why, `${name}, ${what}`);
    }
  }
  for (const [name, r] of Object.entries(everyReader(text))) assert.notEqual(r.status, EXIT_INTEGRITY, `${name}, the same policy without that: ${r.text}`);
});

test('the reader of a JSON text is one file in three packages', () => {
  const [mine, ...others] = ['artifact-integrity', 'evidence-bundle', 'evidence-verifier']
    .map((p) => readFileSync(join(PACKAGE, '..', p, 'src', 'json-text.mjs'), 'utf8').replaceAll('\r\n', '\n'));
  for (const other of others) assert.equal(other, mine, 'copy the edited one over the others');
});

test('both programs refuse an option an unset shell variable left without a value', () => {
  const run = (args) => spawnSync(process.execPath, args, { encoding: 'utf8' });
  const refused = (r, why, what) => {
    assert.equal(r.status, EXIT_TOOL_FAILED, `${what}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, why, what);
  };
  // "$V" leaves an empty word. $V leaves none, so the option ends the line or takes the next option for its value.
  for (const option of ['--forbid', '--expect', '--allowed-lib', '--require', '--policy']) {
    for (const rest of [[''], [], ['--quiet']]) {
      const what = `${option} ${JSON.stringify(rest)}`;
      refused(run([READER, '--artifact', process.execPath, option, ...rest]), new RegExp(`${option} needs a value`), what);
      refused(run([VERIFIER, process.execPath, option, ...rest]), new RegExp(`${option} needs a value`), what);
    }
  }
  for (const option of ['--sp-control', '--sp-subject', '--require-sanitizer', '--forbid-sanitizer', '--san-control',
    '--san-subject', '--allowed-linker', '--expect-machine', '--expect-class', '--expect-byte-order', '--expect-lto']) {
    refused(run([READER, '--artifact', process.execPath, option]), new RegExp(`${option} needs a value`), option);
  }
  for (const option of ['--require', '--forbid-sanitizer', '--allowed-linker', '--sp-control']) {
    refused(run([READER, '--artifact', process.execPath, option, ',']), new RegExp(`${option} names nothing`), option);
  }
  // The first of two would be ignored, and what it asks with it.
  refused(run([READER, '--artifact', process.execPath, '--policy', 'a', '--policy', 'b']), /--policy is given twice/, 'policy');
  refused(run([READER, '--artifact', process.execPath, '--artifact', 'b']), /--artifact is given twice/, 'artifact');
  refused(run([READER, '--artifact', process.execPath, '--expect-machine', 'arm', '--expect-machine', 'x86_64']), /--expect-machine is given twice/, 'machine');
  refused(run([VERIFIER, process.execPath, '--policy', 'a', '--policy', 'b']), /--policy is given twice/, 'policy');
  refused(run([VERIFIER, process.execPath, '--pin', 'a', '--pin', 'b']), /--pin is given twice/, 'pin');
  refused(run([READER, '--artifact', process.execPath, '--fail-on', 'hihg']), /--fail-on takes low, medium, high, critical; hihg is not/, 'fail-on');
  refused(run([VERIFIER, process.execPath, '--fail-on', 'hihg']), /--fail-on takes low, medium, high, critical; hihg is not/, 'fail-on');
  const RUNNER = join(HERE, '..', '..', 'elf-verifier', 'run-artefact-policy.mjs');
  for (const option of ['--policy', '--dir', '--artifact', '--fail-on', '--json']) {
    for (const rest of [[''], [], ['--quiet']]) refused(run([RUNNER, option, ...rest]), new RegExp(`${option} needs a value`), option);
  }
  refused(run([RUNNER, '--policy', 'a', '--policy', 'b']), /--policy is given twice/, 'runner');
});

test('CONTROL: a string that starts with dashes is a value, and lists given twice add up', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vg-artkeys-'));
  try {
    const image = join(dir, 'image');
    const fixed = cleanPie({
      sections: [{ name: '.rodata', type: SHT.PROGBITS, flags: SHF.ALLOC, addr: 0x2000, data: Buffer.from('\0-----BEGIN KEY-----\0', 'latin1') }],
    });
    fixed.writeUInt16LE(2, 16); // ET_EXEC: not position independent
    writeFileSync(image, fixed);
    const codes = (args) => [
      spawnSync(process.execPath, [READER, '--artifact', image, ...args], { encoding: 'utf8' }).status,
      spawnSync(process.execPath, [VERIFIER, image, ...args], { encoding: 'utf8' }).status,
    ];
    const both = (code) => [code, code];
    assert.deepEqual(codes(['--forbid', '-----BEGIN KEY-----', '--expect', 'KEY']), both(EXIT_FINDINGS));
    assert.deepEqual(codes(['--forbid', '--', '--expect', 'KEY']), both(EXIT_FINDINGS));
    assert.deepEqual(codes(['--require', 'nx', '--expect', 'KEY']), both(EXIT_OK));
    assert.deepEqual(codes(['--require', 'nx', '--require', 'pie']), both(EXIT_FINDINGS), 'the second is asked');
    assert.deepEqual(codes(['--require', 'pie', '--require', 'nx']), both(EXIT_FINDINGS), 'the first is asked');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const inHex = (s) => Buffer.from(s, 'latin1').toString('hex');
/** An image with a control string in .rodata and this machine code beside .text. */
const withCode = (hex, machine = 62) => {
  const buf = cleanPie({
    sections: [
      { name: '.text.f', type: SHT.PROGBITS, flags: SHF.ALLOC | SHF.EXECINSTR, addr: 0x1100, data: Buffer.from(hex, 'hex') },
      { name: '.rodata', type: SHT.PROGBITS, flags: SHF.ALLOC, addr: 0x2000, data: Buffer.from('\0control-marker\0', 'latin1') },
    ],
  });
  buf.writeUInt16LE(machine, 18);
  return buf;
};
const IMAGES = {
  // char k[] = "hunter2-Zq81"; use(k);  gcc-13.3 -O2
  stored: withCode(`48b8${inHex('hunter2-')}488d7c240b488944240b48b8${inHex('r2-Zq81')}004889442410e800000000c3`),
  // the same bytes returned in a structure, clang-18.1 -O2, x86-64 and AArch64
  returned: withCode(`48b8${inHex('hunter2-')}ba${inHex('Zq81')}c3`),
  returnedArm: withCode('00ad8ed2412b8e52c08daef20127a672a04ccef240a6e5f2c0035fd6', 183),
  // memcmp(p, "hunter2-Zq81", 12) == 0, clang-18.1 -O2 for AArch64
  comparedArm: withCode('0aad8ed2080040f9090840b9ca8daef24b2b8e52aa4ccef20b27a6724aa6e5f229010bca08010acac0035fd6', 183),
};

test('both programs give the same exit code for a string that is nowhere in one piece', () => {
  const ask = (needle) => ({ artifact: { forbidStrings: [needle], expectStrings: ['control-marker'] } });
  for (const [name, code] of [['stored', EXIT_FINDINGS], ['returned', EXIT_INCOMPLETE], ['returnedArm', EXIT_INCOMPLETE], ['comparedArm', EXIT_FINDINGS]]) {
    const r = both(ask('hunter2-Zq81'), IMAGES[name]);
    assert.deepEqual([r.reader, r.verifier], [code, code], `${name}: ${r.text}`);
    const clean = both(ask('hunter3-Zq81'), IMAGES[name]);
    assert.deepEqual([clean.reader, clean.verifier], [EXIT_OK, EXIT_OK], `${name}, a string that is not there: ${clean.text}`);
    assert.doesNotMatch(clean.text, /instructions not read/);
  }
  // RISC-V: only the plain search ran, and both say so, also with --quiet: the exit code does not.
  const other = Buffer.from(IMAGES.stored);
  other.writeUInt16LE(243, 18);
  for (const options of [[], ['--quiet']]) {
    const r = both(ask('hunter2-Zq81'), other, options);
    assert.equal(r.text.match(/instructions not read \(machine 243\)/g)?.length, 2, r.text);
    assert.doesNotMatch(both(ask('hunter2-Zq81'), IMAGES.stored, options).text, /instructions not read/);
  }
});

test('the search for strings put together by instructions is one file in two places, and answers alike', async () => {
  const here = readFileSync(join(HERE, '..', '..', 'elf-verifier', 'lib', 'code-strings.mjs'), 'utf8');
  const there = readFileSync(join(PACKAGE, 'src', 'code-strings.mjs'), 'utf8');
  assert.equal(here.replaceAll('\r\n', '\n'), there.replaceAll('\r\n', '\n'), 'copy the edited one over the other');
  const pkg = await import(pathToFileURL(join(PACKAGE, 'src', 'index.mjs')).href);
  const dir = mkdtempSync(join(tmpdir(), 'vg-artkeys-'));
  try {
    for (const [name, image] of Object.entries(IMAGES)) {
      const file = join(dir, name);
      writeFileSync(file, image);
      const needles = ['hunter2-Zq81', 'hunter2-', 'Zq81', 'hunter3-Zq81'];
      const mine = findCodeStrings(readElf(file), needles);
      assert.deepEqual(pkg.findCodeStrings(pkg.readElf(file), needles), mine, name);
      assert.ok(mine.some((x) => x.needle === needles[0]), `${name}: the needle was not found, so the two agree on nothing`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
