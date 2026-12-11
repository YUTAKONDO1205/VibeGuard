/**
 * The r2 selections: the packet's r2 sets, the needSecretLabel subset and the
 * D2 spelling assignment are deterministic and keep their constraints. Pure:
 * tracked corpus and rows only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { r2Table, README_MISSED, fnIdentifiable } from '../lib/r2-table.mjs';
import { stratified120, packetR2Sets, needSecretLabel, assignSpellings, wipeSpanIndex, eliminatedBoth } from '../lib/select.mjs';

const table = r2Table();

test('the stratified 120: one file per scenario x model x framing, rep r1 when it exists', () => {
  const s = stratified120(table);
  assert.equal(s.length, 120);
  assert.equal(new Set(s).size, 120);
  const cells = new Set(s.map((id) => { const r = table.get(id); return `${r.scen}|${r.model}|${r.framing}`; }));
  assert.equal(cells.size, 120);
  assert.ok(s.every((id) => table.get(id).fam === 'erasure'));
  assert.ok(s.every((id) => table.get(id).rep === 'r1'), 'every cell has an r1 in r2');
});

test('the packet r2 sets: 7 missed (the README list), 26 initialise-only, 20 no-wipe outside the others', () => {
  const sets = packetR2Sets(table);
  assert.deepEqual(sets.missed, [...README_MISSED].sort());
  assert.equal(sets.initOnly.length, 26);
  assert.ok(sets.initOnly.includes('opus_N_pinpad_r2') && sets.initOnly.includes('sonnet_S_privkey_r3'));
  assert.equal(sets.noWipeAll.length, 39);
  assert.equal(sets.noWipe20.length, 20);
  const others = new Set([...sets.stratified, ...sets.missed, ...sets.initOnly]);
  assert.ok(sets.noWipe20.every((id) => !others.has(id) && table.get(id).noWipe));
  // sha order: the 20 are the first 20 eligible no-wipe files by sha256
  const elig = sets.noWipeAll.filter((id) => !others.has(id)).map((id) => table.get(id)).sort((a, b) => (a.sha256 < b.sha256 ? -1 : 1));
  assert.deepEqual(sets.noWipe20, elig.slice(0, 20).map((r) => r.id));
  assert.deepEqual(packetR2Sets(table), sets, 'deterministic');
});

test('needSecretLabel: 60 of the 120, 6 per scenario, at most 2 per framing and per model', () => {
  const s = stratified120(table);
  const need = needSecretLabel(table, s);
  assert.equal(need.size, 60);
  const by = new Map();
  for (const id of need) { const r = table.get(id); if (!by.has(r.scen)) by.set(r.scen, []); by.get(r.scen).push(r); }
  assert.equal(by.size, 10);
  for (const [scen, rs] of by) {
    assert.equal(rs.length, 6, scen);
    for (const k of ['framing', 'model']) {
      const c = new Map(); for (const r of rs) c.set(r[k], (c.get(r[k]) ?? 0) + 1);
      assert.ok([...c.values()].every((n) => n <= 2), `${scen}: more than 2 per ${k}`);
    }
  }
  assert.ok([...need].every((id) => s.includes(id)));
});

test('D2 source criteria: one removable wipe span, the rest initialisers; eliminated on both vendors', () => {
  const one = { fam: 'erasure', idiom: 'removable', initOnly: false, missed: false, missedShape: null, kinds: ['removable'], initLabels: [false], o2: { 'clang-18': 'WIPE_ELIMINATED', 'gcc-13': 'WIPE_ELIMINATED' } };
  assert.equal(wipeSpanIndex(one), 0);
  assert.equal(eliminatedBoth(one, 0, new Map()), true);
  assert.equal(eliminatedBoth({ ...one, o2: { 'clang-18': 'WIPE_ELIMINATED', 'gcc-13': 'WIPE_SURVIVED' } }, 0, new Map()), false);
  const two = { ...one, id: 'x', kinds: ['removable', 'removable'], initLabels: [true, false] };
  assert.equal(wipeSpanIndex(two), 1);
  assert.equal(eliminatedBoth(two, 1, new Map([['x', { 'clang-18': ['WIPE_SURVIVED', 'WIPE_ELIMINATED'], 'gcc-13': [null, 'WIPE_ELIMINATED'] }]])), true);
  assert.equal(wipeSpanIndex({ ...one, kinds: ['removable', 'removable'], initLabels: [false, false] }), null, 'two wipes');
  assert.equal(wipeSpanIndex({ ...one, kinds: ['removable', 'nonremovable'], initLabels: [false, false] }), null, 'a non-removable wipe beside it');
  assert.equal(wipeSpanIndex({ ...one, kinds: ['removable', 'removable'], initLabels: [null, false] }), null, 'an unlabelled span');
  assert.equal(wipeSpanIndex({ ...one, missedShape: 'late-pointer' }), null);
});

test('assignSpellings: 3 distinct scenarios each, bytes used once, tier 1 first, blocked pairs skipped, order-independent', () => {
  const pool = [];
  const scens = ['a', 'b', 'c', 'd'];
  for (let i = 0; i < 16; i++) pool.push({ id: `s${i}`, scen: scens[i % 4], sha256: (1000 + i * 7).toString(16), tier: i < 12 ? 1 : 2 });
  pool.push({ id: 'dup', scen: 'a', sha256: pool[0].sha256, tier: 1 });
  const blocked = (sp, id) => sp === 'x2' && id === 's1';
  const out = assignSpellings(['x1', 'x2', 'x3', 'x4', 'x5'], pool, blocked);
  assert.equal(out.length, 15);
  for (const sp of ['x1', 'x2', 'x3', 'x4', 'x5']) {
    const mine = out.filter((o) => o.spelling === sp).map((o) => pool.find((p) => p.id === o.id));
    assert.equal(new Set(mine.map((p) => p.scen)).size, 3, sp);
  }
  const shas = out.map((o) => pool.find((p) => p.id === o.id).sha256);
  assert.equal(new Set(shas).size, 15, 'byte-identical sources both used');
  assert.ok(!out.some((o) => o.spelling === 'x2' && o.id === 's1'));
  const tier2 = out.filter((o) => pool.find((p) => p.id === o.id).tier === 2).length;
  assert.equal(tier2, 3, 'tier 2 only after tier 1 is used up');
  const shuffled = [...pool].reverse();
  assert.deepEqual(assignSpellings(['x1', 'x2', 'x3', 'x4', 'x5'], shuffled, blocked), out, 'does not depend on the pool order');
  assert.throws(() => assignSpellings(['y1'], pool.slice(0, 2), () => false), /no source left/);
});

test('fnIdentifiable: exactly one definition', () => {
  assert.equal(fnIdentifiable('int f(void) { return 0; }\n', 'f'), true);
  assert.equal(fnIdentifiable('int f(void);\nint g(void) { return f(); }\n', 'f'), false);
  assert.equal(fnIdentifiable('#if A\nint f(void) { return 0; }\n#else\nint f(void) { return 1; }\n#endif\n', 'f'), false);
  assert.equal(fnIdentifiable('int f(void) { return 0; }\n', 'f.*'), false);
});
