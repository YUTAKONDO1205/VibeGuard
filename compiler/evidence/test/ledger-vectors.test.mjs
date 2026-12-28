// The shared ledger vectors (data/ledger-vectors.json), run through the whole
// record check rather than through the arithmetic alone.
//
// The same file is vendored, byte for byte, by the package that verifies
// evidence bundles without importing anything from here. The two readers were
// written separately, so this file is the only thing that says they agree on
// what a balanced ledger is. The expected ids were typed from the rules in
// ledger.mjs's header, not copied out of a run.

import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { verifyRecord } from '../verify.mjs';
import { EVIDENCE_DIR } from './helpers.mjs';

const doc = JSON.parse(readFileSync(join(EVIDENCE_DIR, 'test', 'data', 'ledger-vectors.json'), 'utf8'));
const LEDGER_IDS = ['VG-ART-064', 'VG-ART-065', 'VG-ART-066', 'VG-ART-067', 'VG-ART-068'];

test('the vector file is the one this reader knows, and every ledger id is in it', () => {
  assert.equal(doc.schemaVersion, 'ledger-vectors-v1');
  const seen = new Set(doc.cases.flatMap((c) => c.expect.ids));
  assert.deepEqual([...seen].sort(), LEDGER_IDS);
  // Both kinds of "no findings": clean, and not checked.
  assert.ok(doc.cases.some((c) => c.expect.ids.length === 0 && c.expect.complete));
  assert.ok(doc.cases.some((c) => c.expect.ids.length === 0 && !c.expect.complete));
  assert.equal(new Set(doc.cases.map((c) => c.name)).size, doc.cases.length);
});

for (const c of doc.cases) {
  test(`ledger vector: ${c.name}`, () => {
    const manifest = c.manifestDeclares === undefined ? null : { declares: c.manifestDeclares };
    const r = verifyRecord(c.record, { declared: c.declared ?? null, manifest });
    const ids = [...new Set(r.findings.map((f) => f.id))].filter((id) => LEDGER_IDS.includes(id)).sort();
    assert.deepEqual(ids, c.expect.ids, c.why);
    const unchecked = r.unchecked.filter((u) => u === 'ledger' || u.startsWith('ledger.'));
    assert.equal(unchecked.length === 0, c.expect.complete, `${c.why}; unchecked: ${unchecked.join(', ') || '(none)'}`);
    assert.equal(r.ledger.source, c.expect.source);
    // A cell left out is not clean at any threshold: exit 3 where the finding is
    // below --fail-on, as for a cell the record calls UNOBSERVED.
    const leftOut = r.unchecked.filter((u) => u.endsWith(': in no account'));
    assert.equal(leftOut.length > 0, c.expect.ids.includes('VG-ART-064'), r.unchecked.join(', '));
    // A vector whose ledger is clean has no finding of any kind. What is left
    // unchecked is the cells the record itself says nobody read, and nothing
    // else: a ledger balances with those in it, and the record is not clean.
    if (c.expect.ids.length === 0 && c.expect.complete) {
      assert.deepEqual(r.findings, []);
      const unread = c.record.unresolved.length > 0;
      assert.equal(r.unchecked.length > 0, unread, r.unchecked.join('; '));
      for (const u of r.unchecked) assert.match(u, /: not observed$|^unresolved: |^coverage: /);
    }
  });
}
