import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { FIXED_CONTEXT, demoRecord, scratchDir } from './_fixture.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, '..', 'bin');

function run(script, args) {
  const r = spawnSync(process.execPath, [join(BIN, script), ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}

// ── The counting contract ───────────────────────────────────────────────────

test('calibrate prints the counting line and exits 0', () => {
  const r = run('calibrate.mjs', []);
  assert.match(r.out, /^inputs=30 checked=30 skipped=0$/m, r.out + r.err);
  assert.equal(r.code, 0);
});

test('seal-bundle over an EMPTY directory exits non-zero and says so', () => {
  const scratch = scratchDir('eca-empty-');
  try {
    const empty = join(scratch.dir, 'records');
    mkdirSync(empty, { recursive: true });
    const r = run('seal-bundle.mjs', ['--out', join(scratch.dir, 'out'), '--records', empty]);
    assert.match(r.out, /^inputs=0 checked=0 skipped=0$/m, r.out + r.err);
    assert.equal(r.code, 3, 'an empty scan is not a clean scan');
    assert.match(r.err, /no records to seal found/);
  } finally {
    scratch.dispose();
  }
});

test('an empty run is allowed only when the caller says so out loud', () => {
  const scratch = scratchDir('eca-empty-ok-');
  try {
    const empty = join(scratch.dir, 'records');
    mkdirSync(empty, { recursive: true });
    const r = run('seal-bundle.mjs', [
      '--out',
      join(scratch.dir, 'out'),
      '--records',
      empty,
      '--allow-empty',
    ]);
    assert.match(r.out, /^inputs=0 checked=0 skipped=0$/m);
    assert.equal(r.code, 0);
  } finally {
    scratch.dispose();
  }
});

test('seal-bundle seals a real record and counts it', () => {
  const scratch = scratchDir('eca-seal-');
  try {
    const records = join(scratch.dir, 'records');
    mkdirSync(records, { recursive: true });
    writeFileSync(
      join(records, 'wipe.json'),
      JSON.stringify(demoRecord({ context: FIXED_CONTEXT }), null, 2),
      'utf8',
    );
    writeFileSync(join(records, 'wipe.bin'), Buffer.from('object-bytes'));
    const r = run('seal-bundle.mjs', ['--out', join(scratch.dir, 'out'), '--records', records]);
    assert.match(r.out, /^inputs=1 checked=1 skipped=0$/m, r.out + r.err);
    assert.match(r.out, /sealed wipe /);
    assert.equal(r.code, 0);
  } finally {
    scratch.dispose();
  }
});

test('a record with no artefact is SKIPPED BY NAME, never silently', () => {
  const scratch = scratchDir('eca-noart-');
  try {
    const records = join(scratch.dir, 'records');
    mkdirSync(records, { recursive: true });
    const record = demoRecord({ context: FIXED_CONTEXT });
    delete record.artifact;
    writeFileSync(join(records, 'bare.json'), JSON.stringify(record, null, 2), 'utf8');
    const r = run('seal-bundle.mjs', ['--out', join(scratch.dir, 'out'), '--records', records]);
    assert.match(r.out, /^inputs=1 checked=1 skipped=1$/m, r.out + r.err);
    assert.match(r.out, /skipped: bare: no artefact/);
    assert.equal(r.code, 0);
  } finally {
    scratch.dispose();
  }
});

test('a directory that does not exist is INCOMPLETE, not empty', () => {
  const scratch = scratchDir('eca-missing-');
  try {
    const r = run('seal-bundle.mjs', [
      '--out',
      join(scratch.dir, 'out'),
      '--records',
      join(scratch.dir, 'nope'),
    ]);
    assert.match(r.out, /^inputs=0 checked=0 skipped=0$/m);
    assert.equal(r.code, 3);
    assert.match(r.err, /not a directory/);
  } finally {
    scratch.dispose();
  }
});

test('seal-bundle --declared puts the declaration in the manifest, or says why it did not', () => {
  const scratch = scratchDir('eca-declared-');
  try {
    const at = (name) => join(scratch.dir, name);
    const declaration = { plannedCheckpoints: ['ir-pre', 'ir-post'], properties: [{ propertyId: 'demo.erasure' }] };
    writeFileSync(at('declaration.json'), JSON.stringify(declaration));
    writeFileSync(at('v1.json'), JSON.stringify(demoRecord({ schemaVersion: 'evidence-v1' })));
    writeFileSync(at('v0.json'), JSON.stringify(demoRecord()));
    writeFileSync(at('wipe.o'), 'object-bytes');
    const seal = (record, declared) =>
      run('seal-bundle.mjs', ['--out', at(`out-${record}`), '--record', at(record), '--artifact', at('wipe.o'), '--declared', at(declared)]);

    const sealed = seal('v1.json', 'declaration.json');
    assert.equal(sealed.code, 0, sealed.out + sealed.err);
    const manifest = JSON.parse(readFileSync(join(at('out-v1.json'), 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.declares, declaration);

    const wrongVersion = seal('v0.json', 'declaration.json');
    assert.equal(wrongVersion.code, 1, wrongVersion.out);
    assert.match(wrongVersion.err, /only evidence-v1 has a ledger/);

    // Asked for and unreadable is not the same as not asked for.
    const unreadable = seal('v1.json', 'nope.json');
    assert.equal(unreadable.code, 3, unreadable.out);
    assert.match(unreadable.err, /could not be read/);
  } finally {
    scratch.dispose();
  }
});

test('an argument nobody reads stops the run: --declared=<file> is not sealed without its declaration', () => {
  const scratch = scratchDir('eca-args-');
  try {
    const at = (name) => join(scratch.dir, name);
    writeFileSync(at('v1.json'), JSON.stringify(demoRecord({ schemaVersion: 'evidence-v1' })));
    writeFileSync(at('wipe.o'), 'object-bytes');
    const args = ['--out', at('out'), '--record', at('v1.json'), '--artifact', at('wipe.o')];
    for (const extra of [
      [`--declared=${at('declaration.json')}`],
      [at('v1.json')],
      ['--declared'],
      ['--record', at('v1.json')],
      ['--records', scratch.dir],
    ]) {
      const r = run('seal-bundle.mjs', [...args, ...extra]);
      assert.equal(r.code, 3, extra.join(' ') + r.out + r.err);
      assert.match(r.err, /Nothing was sealed/);
      assert.equal(existsSync(at('out')), false, extra.join(' '));
    }
    const dropped = run('seal-bundle.mjs', ['--out', at('out'), '--records', scratch.dir, '--artifact', at('wipe.o')]);
    assert.equal(dropped.code, 3, '--artifact is read with --record only');
    assert.equal(run('seal-bundle.mjs', args).code, 0);
  } finally {
    scratch.dispose();
  }
});

test('seal-bundle does not seal a text that gives a name twice, and says which name', () => {
  const scratch = scratchDir('eca-twice-');
  try {
    const at = (name) => join(scratch.dir, name);
    const record = JSON.stringify(demoRecord({ schemaVersion: 'evidence-v1' }));
    const plan = '{"plannedCheckpoints":["ir-pre"],"properties":[{"propertyId":"demo.erasure"}]}';
    writeFileSync(at('wipe.o'), 'object-bytes');
    const seal = (recordText, planText) => {
      writeFileSync(at('r.json'), recordText);
      writeFileSync(at('plan.json'), planText);
      return run('seal-bundle.mjs', ['--out', at('out'), '--record', at('r.json'), '--artifact', at('wipe.o'), '--declared', at('plan.json')]);
    };
    const twice = seal(record.replace('{', '{"coverage":null,'), plan);
    assert.equal(twice.code, 1, twice.out);
    assert.match(twice.err, /"coverage" twice in one object/);
    const plans = seal(record, plan.replace('{', '{"properties":[],'));
    assert.equal(plans.code, 3, plans.out);
    assert.match(plans.err, /"properties" twice in one object/);
    assert.equal(existsSync(at('out')), false);
    assert.equal(seal(record, plan).code, 0);
  } finally {
    scratch.dispose();
  }
});

test('seal-bundle does not seal bytes that are not UTF-8', () => {
  const scratch = scratchDir('eca-bytes-');
  try {
    const at = (name) => join(scratch.dir, name);
    const [before, after] = JSON.stringify(demoRecord({ note: '@' })).split('@');
    const seal = (middle) => {
      writeFileSync(at('r.json'), Buffer.concat([Buffer.from(before), middle, Buffer.from(after)]));
      return run('seal-bundle.mjs', ['--out', at('out'), '--record', at('r.json')]);
    };
    const refused = seal(Buffer.from([0xff]));
    assert.equal(refused.code, 1, refused.out);
    assert.match(refused.err, /could not be read: it holds bytes that are not UTF-8/);
    assert.equal(existsSync(at('out')), false);
    assert.equal(seal(Buffer.from('\ufffd')).code, 0);
  } finally {
    scratch.dispose();
  }
});

test('seal-bundle does not exit 0 for a record nobody could verify', () => {
  const scratch = scratchDir('eca-version-');
  try {
    const record = join(scratch.dir, 'record.json');
    writeFileSync(record, JSON.stringify(demoRecord({ schemaVersion: 'evidence-v9' })));
    const r = run('seal-bundle.mjs', ['--out', join(scratch.dir, 'out'), '--record', record]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.err, /evidence-v9/);
  } finally {
    scratch.dispose();
  }
});
