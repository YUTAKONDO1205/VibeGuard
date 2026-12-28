import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { auditLedger } from '../src/ledger-audit.mjs';
import { VERDICT, verifyBundle } from '../src/verify-bundle.mjs';
import { ARTIFACT_BYTES, buildFixtureBundle, demoRecord, editManifest, editRecord } from './_fixture.mjs';

// The vectors are a contract: the toolchain side runs the same file against its
// own implementation, and check-contract-copies keeps the two files the same.
// What this side answers is therefore the only thing being tested here.

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, '..', 'bin', 'verify-bundle.mjs');
const doc = JSON.parse(readFileSync(join(HERE, 'data', 'ledger-vectors.json'), 'utf8'));
const LEDGER_IDS = ['VG-ART-064', 'VG-ART-065', 'VG-ART-066', 'VG-ART-067', 'VG-ART-068'];

const idSet = (findings) => [...new Set(findings.map((f) => f.id))].sort();
const vector = (name) => structuredClone(doc.cases.find((c) => c.name === name));

/** A bundle whose record is `record`, sealed around whatever it says. */
function bundleOf(record, { declares } = {}) {
  const built = buildFixtureBundle({ prefix: 'eca-ledger-' });
  editRecord(built.bundleDir, (r) => {
    const { artifact } = r;
    for (const k of Object.keys(r)) delete r[k];
    Object.assign(r, JSON.parse(JSON.stringify(record)), { artifact });
  });
  if (declares !== undefined) {
    editManifest(built.bundleDir, (m) => {
      m.declares = declares;
    });
  }
  return built;
}

test('the vector file has not shrunk, and every ledger id is expected by some case', () => {
  assert.equal(doc.schemaVersion, 'ledger-vectors-v1');
  assert.ok(doc.cases.length >= 35, `only ${doc.cases.length} cases`);
  assert.deepEqual([...new Set(doc.cases.flatMap((c) => c.expect.ids))].sort(), LEDGER_IDS);
  assert.ok(doc.cases.some((c) => c.expect.ids.length === 0 && c.expect.complete));
  assert.ok(doc.cases.some((c) => c.expect.ids.length === 0 && !c.expect.complete));
});

for (const c of doc.cases) {
  test(`ledger vector: ${c.name}`, () => {
    const manifest = c.manifestDeclares === undefined ? null : { declares: c.manifestDeclares };
    const audit = auditLedger(c.record, { declared: c.declared, manifest });
    assert.deepEqual(idSet(audit.findings), c.expect.ids, c.why);
    assert.equal(audit.source, c.expect.source);
    assert.equal(audit.unchecked.length === 0, c.expect.complete, audit.unchecked.join(', '));

    // The same case as a bundle on disk: the audit is worth nothing if the
    // verdict does not carry it.
    const built = bundleOf(c.record, { declares: c.manifestDeclares });
    try {
      const result = verifyBundle(built.bundleDir, { declared: c.declared });
      assert.deepEqual(idSet(result.findings.filter((f) => LEDGER_IDS.includes(f.id))), c.expect.ids);
      if (c.expect.ids.length > 0) assert.equal(result.verdict, VERDICT.FINDINGS);
      else if (!c.expect.complete) assert.equal(result.verdict, VERDICT.INCOMPLETE);
      // A cell left out is not clean at any threshold: exit 3 where the finding
      // is below --fail-on, as for a cell the record calls UNOBSERVED.
      const leftOut = result.unchecked.filter((u) => u.endsWith('(in no account)'));
      assert.equal(leftOut.length > 0, c.expect.ids.includes('VG-ART-064'), result.unchecked.join(', '));
    } finally {
      built.scratch.dispose();
    }
  });
}

test('a balanced evidence-v1 bundle with every cell read verifies CLEAN and exits 0', () => {
  const built = bundleOf(vector('balanced').record);
  try {
    const result = verifyBundle(built.bundleDir);
    assert.deepEqual(result.findings, []);
    assert.deepEqual(result.unchecked, []);
    assert.equal(result.verdict, VERDICT.CLEAN);
    for (const name of ['ledger', 'ledger.entries', 'oracle.controls']) assert.ok(result.checked.includes(name), name);
    const cli = spawnSync(process.execPath, [CLI, '--bundle', built.bundleDir], { encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stdout + cli.stderr);
    assert.match(cli.stdout, /ledger: against the record declaration/);
  } finally {
    built.scratch.dispose();
  }
});

test('a cell in suspense balances the books and is still not a clean answer', () => {
  // The record says "we did not look here, and here is why". The ledger is
  // right; the property was not observed; those are two answers and only the
  // second one decides the exit code.
  for (const name of ['balanced-suspense', 'balanced-unobserved']) {
    const built = bundleOf(vector(name).record);
    try {
      const result = verifyBundle(built.bundleDir);
      assert.deepEqual(result.findings, [], name);
      assert.ok(result.checked.includes('ledger'), name);
      assert.equal(result.verdict, VERDICT.INCOMPLETE, name);
    } finally {
      built.scratch.dispose();
    }
  }
});

/** The verdict on a shared vector's record after one edit, sealed again. */
function edited(name, edit) {
  const { record } = vector(name);
  edit(record);
  const built = bundleOf(record);
  try {
    const { verdict, unchecked, findings } = verifyBundle(built.bundleDir);
    return { verdict, unchecked, ids: idSet(findings) };
  } finally {
    built.scratch.dispose();
  }
}

test('an UNOBSERVED cell is not clean whatever numbers stand beside it', () => {
  // The vectors all carry null counts, and with those the missing count was what
  // stopped the record. With 0 and 1 it was clean, over a line of output that
  // said unobserved=1.
  const counts = { effect: 0, control: 1 };
  for (const extra of [counts, { ...counts, measurement: 'BROKEN_MEASUREMENT', controlHeld: false }]) {
    const result = edited('balanced-unobserved', (r) => {
      for (const s of r.properties.flatMap((p) => p.states)) if (s.verdict === 'UNOBSERVED') Object.assign(s, extra);
    });
    assert.deepEqual(result.ids, []);
    assert.equal(result.verdict, VERDICT.INCOMPLETE, JSON.stringify(extra));
    assert.equal(result.unchecked.filter((u) => u.endsWith('(not observed)')).length, 2, result.unchecked.join());
  }
});

test('an unresolved[] entry that settles no cell is not dropped in silence', () => {
  const said = {
    'it names no checkpoint': [{ propertyId: 'demo.alpha', reason: 'the observer crashed' }],
    'the cell also has a reading': [{ propertyId: 'demo.alpha', checkpoint: 'ir-post', reason: 'could not decide' }],
    'one of its two cells has a reading': [{ propertyId: 'demo.alpha', checkpoints: ['ir-pre', 'asm'], reason: 'x' }],
    'nobody declared the property': [{ propertyId: 'demo.gamma', checkpoint: 'ir-post', reason: 'never looked' }],
    'it is not a list': 'everything',
    'it is not an entry': [null],
  };
  for (const [what, unresolved] of Object.entries(said)) {
    const result = edited('balanced', (r) => { r.unresolved = unresolved; });
    assert.deepEqual(result.ids, [], what);
    assert.equal(result.verdict, VERDICT.INCOMPLETE, what);
    assert.match(result.unchecked.join(), /^unresolved\[0\]/, what);
    // evidence-v0 has no ledger to place the entry in, and the entry says the same.
    const v0 = edited('balanced', (r) => {
      Object.assign(r, { schemaVersion: 'evidence-v0', unresolved });
      delete r.ledger;
      delete r.declaredProperties;
    });
    assert.deepEqual([v0.verdict, v0.unchecked], [VERDICT.INCOMPLETE, ['unresolved[0]']], what);
  }
  // The other direction: beside UNOBSERVED the entry is the reason for it, and
  // is not reported a second time.
  const reasons = edited('balanced-unobserved', () => {});
  assert.deepEqual(reasons.unchecked.filter((u) => u.startsWith('unresolved[')), []);
});

test('a property that has no name is not skipped', () => {
  const result = edited('balanced', (r) => {
    r.properties.push({ states: [{ checkpoint: 'ir-post', verdict: 'ABSENT', state: 'LOST', effect: 0, control: 1 }] });
  });
  assert.deepEqual([result.verdict, result.unchecked], [VERDICT.INCOMPLETE, ['properties[2].propertyId']]);
});

test('--declared outranks the bundle, and an unreadable one is exit 3', () => {
  const c = vector('shrunk-both-books-external');
  const built = bundleOf(c.record);
  try {
    const declaration = join(built.scratch.dir, 'declaration.json');
    writeFileSync(declaration, JSON.stringify(c.declared));
    const run = (...args) => spawnSync(process.execPath, [CLI, '--bundle', built.bundleDir, ...args], { encoding: 'utf8' });
    // Unaided, a record that shrank both of its books balances. That is the
    // limit printed on every run.
    assert.equal(run().status, 0, run().stdout);
    const held = run('--declared', declaration);
    assert.equal(held.status, 2, held.stdout + held.stderr);
    assert.match(held.stdout, /VG-ART-064/);
    assert.match(held.stdout, /VG-ART-067/);
    const missing = run('--declared', join(built.scratch.dir, 'nope.json'));
    assert.equal(missing.status, 3, missing.stdout);
    assert.match(missing.stderr, /could not be read/);
    // A file that holds `null` was given. It used to read as "none was given",
    // and the bundle then answered for itself.
    for (const text of ['null', '{}', '[]', '7']) {
      writeFileSync(declaration, text);
      const unusable = run('--declared', declaration);
      assert.equal(unusable.status, 3, text + unusable.stdout);
      assert.match(unusable.stdout, /ledger: NOT CHECKED, the external declaration/);
    }
  } finally {
    built.scratch.dispose();
  }
});

test('relabelling an unbalanced record as evidence-v0 does not get it past the ledger', () => {
  const { record } = vector('unposted-checkpoint');
  record.schemaVersion = 'evidence-v0';
  const built = bundleOf(record);
  try {
    const result = verifyBundle(built.bundleDir);
    assert.equal(result.verdict, VERDICT.INCOMPLETE);
    assert.ok(result.unchecked.includes('ledger'));
  } finally {
    built.scratch.dispose();
  }
  // Nor does a plain evidence-v0 record answer for a declaration it cannot meet.
  const plain = buildFixtureBundle({ prefix: 'eca-ledger-v0-' });
  try {
    assert.equal(verifyBundle(plain.bundleDir).verdict, VERDICT.CLEAN);
    const held = verifyBundle(plain.bundleDir, { declared: vector('external-agrees').declared });
    assert.equal(held.verdict, VERDICT.INCOMPLETE);
    assert.deepEqual(held.unchecked, ['ledger']);
  } finally {
    plain.scratch.dispose();
  }
});

test('an unchecked ledger under a finding below --fail-on is exit 3, not 0', () => {
  const { record } = vector('undeclared-property');
  delete record.ledger.entries;
  const built = bundleOf(record);
  try {
    const run = (...args) => spawnSync(process.execPath, [CLI, '--bundle', built.bundleDir, ...args], { encoding: 'utf8' });
    assert.equal(run().status, 2, 'VG-ART-066 is medium');
    assert.equal(run('--fail-on', 'high').status, 3);
  } finally {
    built.scratch.dispose();
  }
});

test('versions: an unknown one, both keys at once, and a driver record are UNSUPPORTED', () => {
  const cases = [
    [(r) => { r.schemaVersion = 'evidence-v2'; }, /evidence-v2/],
    [(r) => { r.recordVersion = 'compiler-evidence-v0'; }, /one kind of document/],
    [(r) => { delete r.schemaVersion; r.recordVersion = 'compiler-evidence-v0'; r.component = 'driver'; }, /driver record/],
    [(r) => { delete r.schemaVersion; }, /undefined/],
  ];
  for (const [edit, why] of cases) {
    const built = buildFixtureBundle({ prefix: 'eca-version-' });
    try {
      editRecord(built.bundleDir, edit);
      const result = verifyBundle(built.bundleDir);
      assert.equal(result.verdict, VERDICT.UNSUPPORTED);
      assert.match(result.error, why);
      const cli = spawnSync(process.execPath, [CLI, '--bundle', built.bundleDir], { encoding: 'utf8' });
      assert.equal(cli.status, 3, cli.stdout);
    } finally {
      built.scratch.dispose();
    }
  }
});

// ── The words evidence-v1 uses where evidence-v0 uses counts ────────────────

/** A one-property evidence-v1 record whose states are `states`. */
function v1Record(states) {
  const columns = { PRESENT: 'present', ABSENT: 'absent', UNOBSERVED: 'unobserved' };
  const checkpoints = states.map((s) => s.checkpoint);
  const base = demoRecord({ schemaVersion: 'evidence-v1' });
  base.properties[0].states = states;
  return {
    ...base,
    declaredProperties: [{ propertyId: 'demo.erasure' }],
    ledger: {
      plannedCheckpoints: checkpoints,
      entries: states.map((s) => ({
        checkpoint: s.checkpoint,
        declared: 1,
        present: 0,
        absent: 0,
        unobserved: 0,
        unresolved: 0,
        [columns[s.verdict]]: 1,
      })),
    },
  };
}

const said = (extra) => [
  { checkpoint: 'ir-pre', verdict: 'PRESENT', state: 'PRESENT', measurement: 'OK', controlHeld: true },
  { checkpoint: 'ir-post', verdict: 'ABSENT', state: 'LOST', measurement: 'OK', controlHeld: true, ...extra },
];

function verdictFor(states) {
  const built = bundleOf(v1Record(states));
  try {
    const { verdict, findings, unchecked } = verifyBundle(built.bundleDir);
    return { verdict, ids: idSet(findings), unchecked };
  } finally {
    built.scratch.dispose();
  }
}

test('controlHeld: held is a control, fell is a finding, unsaid is not checked', () => {
  assert.deepEqual(verdictFor(said({})), { verdict: VERDICT.CLEAN, ids: [], unchecked: [] });
  // A finding, and also a cell nobody measured: --fail-on critical lets the
  // first through and not the second.
  const fell = verdictFor(said({ controlHeld: false }));
  assert.deepEqual([fell.ids, fell.unchecked], [['VG-ART-088'], ['demo.erasure.states[1].controlHeld']]);
  for (const extra of [{ controlHeld: null }, { controlHeld: undefined }, { controlHeld: 'yes' }]) {
    const result = verdictFor(said(extra));
    assert.equal(result.verdict, VERDICT.INCOMPLETE, JSON.stringify(extra));
    assert.deepEqual(result.unchecked, ['demo.erasure.states[1].oracle']);
  }
  // Words do not excuse counts that are there and say otherwise.
  assert.deepEqual(verdictFor(said({ effect: 0, control: 0 })).ids, ['VG-ART-088']);
});

test('a verdict on a measurement that did not work is not checked', () => {
  for (const extra of [{}, { effect: 0, control: 1 }]) {
    const result = verdictFor(said({ measurement: 'BROKEN_MEASUREMENT', ...extra }));
    assert.equal(result.verdict, VERDICT.INCOMPLETE);
    assert.deepEqual(result.unchecked, ['demo.erasure.states[1].measurement']);
  }
});

test('a cell without the measurement column rests on its control, as section 3.1 has it', () => {
  // "A consumer that receives a cell without it reads OK": the producer writes
  // null for a lane that left the column out. What then says the instrument
  // worked is the control, and nothing is assumed when that is missing as well.
  for (const measurement of [null, undefined]) {
    assert.equal(verdictFor(said({ measurement })).verdict, VERDICT.CLEAN);
    assert.equal(verdictFor(said({ measurement, controlHeld: null })).verdict, VERDICT.INCOMPLETE);
  }
});

test('--fail-on critical does not turn a cell nobody measured into exit 0', () => {
  for (const extra of [{ controlHeld: false }, { effect: 0, control: 0 }]) {
    const built = bundleOf(v1Record(said(extra)));
    try {
      const run = (...args) => spawnSync(process.execPath, [CLI, '--bundle', built.bundleDir, ...args], { encoding: 'utf8' }).status;
      assert.deepEqual([run(), run('--fail-on', 'critical')], [2, 3], JSON.stringify(extra));
    } finally {
      built.scratch.dispose();
    }
  }
});

test('evidence-v0 still answers in counts: controlHeld buys it nothing', () => {
  const record = demoRecord();
  record.properties[0].states = said({});
  const built = buildFixtureBundle({ prefix: 'eca-v0-words-', record, artifact: { name: 'wipe.o', bytes: ARTIFACT_BYTES } });
  try {
    assert.equal(verifyBundle(built.bundleDir).verdict, VERDICT.INCOMPLETE);
  } finally {
    built.scratch.dispose();
  }
});

test('a state that names no checkpoint is not counted in silence', () => {
  const record = v1Record(said({}));
  record.properties[0].states.push({ verdict: 'ABSENT', state: 'LOST', controlHeld: true });
  const audit = auditLedger(record);
  assert.deepEqual(audit.unchecked, ['demo.erasure.states[2].checkpoint']);
});
