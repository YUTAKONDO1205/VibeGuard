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

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { loadPolicy } from '../lib/policy.mjs';
import { EXIT_INTEGRITY } from '../lib/exit.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const READER = join(HERE, '..', '..', 'elf-verifier', 'artefact-require.mjs');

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
