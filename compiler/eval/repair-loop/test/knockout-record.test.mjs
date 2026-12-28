/**
 * The knockout builds of the repair plugins (llvm-repair/src/Knockout.h and
 * its GCC twin) make every repair and take one out again, for
 * pin-wrapper/vgpin-confirm. Their record has the shape of a repair record and
 * must never be read as one: a unit compiled with one has lost a wipe on
 * purpose. pin-wrapper/test/test_vgpin_confirm.py has the same for the wrapper.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { validatePinRecord } from '../lib/pin-record.mjs';
import { evidenceDigest } from '../../../evidence/canon.mjs';

const compiler = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** The two examples of wipe-pin.md §14.11, one per component. */
const examples = [...readFileSync(path.join(compiler, 'schema', 'wipe-pin.md'), 'utf8').split('### 14.11')[1]
  .matchAll(/```json\n(\{.*\})\n```/g)].map((m) => JSON.parse(m[1]));

/** `rec` as the knockout build writes it, or with only some of the three signs, sealed again. */
function signed(rec, change) {
  const { evidenceDigest: _d, context, ...body } = { ...rec, ...change };
  return { ...body, context, evidenceDigest: evidenceDigest(body) };
}

/** What Knockout.h says it writes: read there, so that a renamed record fails here. */
function signs(component) {
  const dir = component === 'WipePin' ? 'llvm-repair' : 'gcc-repair';
  const text = readFileSync(path.join(compiler, dir, 'src', 'Knockout.h'), 'utf8');
  const one = (key) => {
    const found = [...text.matchAll(new RegExp(`R\\.set\\("${key}", Json::str\\("([^"]+)"\\)\\)`, 'g'))];
    assert.equal(found.length, 1, `${dir}/src/Knockout.h sets ${key} ${found.length} times`);
    return found[0][1];
  };
  return { schemaVersion: one('schemaVersion'), component: one('component'),
    knockout: { site: 'none', matched: 0, removed: [], fill: null, marks: [] } };
}

test('a repair record sealed again is still accepted, so what follows is about the signs', () => {
  assert.equal(examples.length, 2);
  for (const rec of examples) assert.deepEqual(validatePinRecord(signed(rec, {}), {}).problems, []);
});

test('the record of a knockout build is refused, and each of its three signs is enough', () => {
  for (const rec of examples) {
    const all = signs(rec.component);
    assert.notEqual(all.schemaVersion, rec.schemaVersion);
    assert.notEqual(all.component, rec.component);
    for (const change of [all, ...Object.entries(all).map(([k, v]) => ({ [k]: v }))]) {
      const r = validatePinRecord(signed(rec, change), {});
      assert.equal(r.ok, false, `${rec.component} accepted with ${Object.keys(change)}`);
      assert.equal(r.record, null);
    }
  }
});
