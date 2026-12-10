import { test } from 'node:test';
import assert from 'node:assert/strict';
import { INVENTORY, SHARED_PARTS, FAMILIES, METHOD_FAMILY, NOT_BUILT, inventoryVerdict, inventoryTable, memberFamilies } from '../lib/inventory.mjs';

test('every measured combination of the prereg has one inventory entry', () => {
  assert.deepEqual(INVENTORY.map((e) => e.combination).sort(), ['C1', 'C2', 'C5', 'C6']);
  assert.deepEqual(NOT_BUILT.map((e) => e.combination), ['C7']);
});

test('every entry lists all six shared parts with a reason, and two members of known families', () => {
  for (const e of INVENTORY) {
    assert.deepEqual(Object.keys(e.parts).sort(), [...SHARED_PARTS].sort(), e.combination);
    for (const p of SHARED_PARTS) {
      assert.equal(typeof e.parts[p].shared, 'boolean', `${e.combination}.${p}`);
      assert.ok(e.parts[p].why.length > 10, `${e.combination}.${p} has a reason`);
    }
    assert.equal(e.members.length, 2);
    for (const f of memberFamilies(e)) assert.ok(FAMILIES.includes(f));
  }
  for (const m of Object.values(METHOD_FAMILY)) assert.ok(FAMILIES.includes(m.family));
});

test('verdicts: C1 is one instrument; C5 and C6 are two; C2 is two but its label is shared', () => {
  const v = Object.fromEntries(INVENTORY.map((e) => [e.combination, inventoryVerdict(e)]));
  assert.equal(v.C1.twoInstruments, false, 'the prereg: C1 is one instrument');
  assert.deepEqual(v.C1.families, ['O2', 'O1']);
  assert.equal(v.C6.twoInstruments, true);
  assert.deepEqual(v.C6.families, ['O1', 'O4']);
  assert.equal(v.C5.twoInstruments, true);
  assert.equal(v.C2.twoInstruments, true);
  assert.equal(v.C2.labelShared, true);
  for (const c of ['C1', 'C5', 'C6']) assert.equal(v[c].labelShared, false, c);
  assert.deepEqual(v.C6.sharedParts, ['compileLauncher', 'flags']);
});

test('a same-family pair is never two instruments', () => {
  const e = { ...INVENTORY[1], combination: 'X', oneInstrumentByPrereg: false, members: [{ method: 'idea2' }, { method: 'idea5' }] };
  const v = inventoryVerdict(e);
  assert.equal(v.twoInstruments, false);
  assert.match(v.why, /same family O2/);
  assert.equal(inventoryTable().length, INVENTORY.length);
});
