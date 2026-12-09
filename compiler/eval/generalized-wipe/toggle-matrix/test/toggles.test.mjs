// Pure tests of lib/toggles.mjs: no compiler, no lab.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseToggleList, togglesFor, covers, mapSpecFlags, sensorToggleFrom, publicToggle, toggleIdOf, normToggle, flagsFor,
  NON_ERASURE_IDS,
} from '../lib/toggles.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PREREG = JSON.parse(readFileSync(join(HERE, '..', '..', 'prereg.json'), 'utf8'));

test('the prereg toggle list parses into six arms with the right compilers and sides', () => {
  const t = parseToggleList(PREREG.toggles.list);
  assert.deepEqual(t.map((x) => x.id), ['wrapv', 'no-delete-null-pointer-checks', 'no-strict-aliasing', 'no-builtin', 'no-tree-dse+no-dse', 'sensor']);
  assert.deepEqual(t.find((x) => x.id === 'no-tree-dse+no-dse').compilers, ['gcc-13']);
  assert.equal(t.find((x) => x.id === 'no-tree-dse+no-dse').flags, '-fno-tree-dse -fno-dse');
  assert.deepEqual(t.find((x) => x.id === 'sensor').compilers, ['clang-18']);
  assert.equal(t.find((x) => x.id === 'sensor').flags, null);
  for (const x of t) assert.equal(x.side, NON_ERASURE_IDS.includes(x.id) ? 'non-erasure' : 'erasure');
  assert.deepEqual(t.filter((x) => x.side === 'non-erasure').map((x) => x.id), ['wrapv', 'no-delete-null-pointer-checks', 'no-strict-aliasing']);
});

test('parseToggleList refuses entries it cannot read', () => {
  assert.throws(() => parseToggleList([]), /non-empty/);
  assert.throws(() => parseToggleList(['-fwrapv', 'some prose']), /without flags/);
  assert.throws(() => parseToggleList(['-fwrapv', '-fwrapv']), /duplicate/);
  assert.throws(() => parseToggleList(['-fwrapv']), /no longer holds/);
  assert.throws(() => parseToggleList([42]), /unreadable/);
});

test('togglesFor drops the sensor until its toggle is known and resolves it after', () => {
  const t = parseToggleList(PREREG.toggles.list);
  const c0 = togglesFor('clang-18', t);
  assert.deepEqual(c0.applied.map((x) => x.id), ['wrapv', 'no-delete-null-pointer-checks', 'no-strict-aliasing', 'no-builtin']);
  assert.deepEqual(c0.unavailable, ['sensor']);
  const c1 = togglesFor('clang-18', t, { sensor: '  -fpass-plugin=/x/p.so   -DVG_SENSOR=ab ' });
  assert.equal(c1.applied.at(-1).id, 'sensor');
  assert.equal(c1.applied.at(-1).flags, '-fpass-plugin=/x/p.so -DVG_SENSOR=ab');
  const g = togglesFor('gcc-13', t, { sensor: '-fpass-plugin=/x/p.so' });
  assert.deepEqual(g.applied.map((x) => x.id), ['wrapv', 'no-delete-null-pointer-checks', 'no-strict-aliasing', 'no-builtin', 'no-tree-dse+no-dse']);
  assert.deepEqual(g.unavailable, []);
});

test('covers: equal flags, or a -f<x>-<y> narrowing of a single -f<x>', () => {
  assert.ok(covers('-fno-builtin', '-fno-builtin'));
  assert.ok(covers('-fno-builtin', '-fno-builtin-foo'));
  assert.ok(!covers('-fno-builtin', '-fno-builtinfoo'));
  assert.ok(!covers('-fno-builtin', '-fno-builtin-'));
  assert.ok(!covers('-fno-builtin-foo', '-fno-builtin'));
  assert.ok(!covers('-fno-tree-dse -fno-dse', '-fno-tree-dse'));
  assert.ok(!covers('', '-fwrapv'));
});

test('mapSpecFlags maps a spec mitigation onto list toggle ids', () => {
  const t = parseToggleList(PREREG.toggles.list);
  assert.deepEqual(mapSpecFlags(['-fno-builtin-foo'], t), ['no-builtin']);
  assert.deepEqual(mapSpecFlags(['-fwrapv'], t), ['wrapv']);
  assert.deepEqual(mapSpecFlags('-fno-delete-null-pointer-checks', t), ['no-delete-null-pointer-checks']);
  assert.deepEqual(mapSpecFlags(['-fno-tree-dse', '-fno-dse'], t), ['no-tree-dse+no-dse']);
  assert.deepEqual(mapSpecFlags(['-DNDEBUG'], t), []);
  assert.deepEqual(mapSpecFlags([], t), []);
});

test('the spec mitigations of the three spikes each map to exactly one list toggle', () => {
  const spec = JSON.parse(readFileSync(join(HERE, '..', '..', '..', 'second-vendor', 'spec.json'), 'utf8'));
  const t = parseToggleList(PREREG.toggles.list);
  const got = Object.fromEntries(['erasure', 'nullcheck', 'signedovf'].map((fx) => [fx, mapSpecFlags(spec.properties.find((p) => p.fixtureId === fx).mitigation.on, t)]));
  assert.deepEqual(got, { erasure: ['no-builtin'], nullcheck: ['no-delete-null-pointer-checks'], signedovf: ['wrapv'] });
});

test('sensorToggleFrom accepts the documented shapes', () => {
  assert.deepEqual(sensorToggleFrom({ toggle: ' -fpass-plugin=a.so ' }), { flags: '-fpass-plugin=a.so', fnPlaceholder: null, pluginSha256: null });
  assert.equal(sensorToggleFrom({ toggle: '-fpass-plugin=a.so', compiler: 'clang-18' }).flags, '-fpass-plugin=a.so');
  assert.equal(sensorToggleFrom({ toggle: '-fpass-plugin=a.so', compiler: 'gcc-13' }), null);
  assert.equal(sensorToggleFrom({ 'clang-18': '-fpass-plugin=b.so' }).flags, '-fpass-plugin=b.so');
  assert.equal(sensorToggleFrom({}), null);
  assert.equal(sensorToggleFrom(null), null);
  // the buffer-sensor lane's shape: a per-function placeholder and the plugin's hash
  const s = sensorToggleFrom({ schema: 'gw-buffer-sensor-toggle-v1', toggle: '-fpass-plugin=/b/p-ab.so -mllvm -gwbs-fn=@FN@', fnPlaceholder: '@FN@', pluginSha256: 'ab' });
  assert.deepEqual(s, { flags: '-fpass-plugin=/b/p-ab.so -mllvm -gwbs-fn=@FN@', fnPlaceholder: '@FN@', pluginSha256: 'ab' });
  assert.throws(() => sensorToggleFrom({ toggle: '-fpass-plugin=p.so', fnPlaceholder: '@FN@' }), /do not contain it/);
});

test('flagsFor replaces the sensor placeholder with the target function, and only for it', () => {
  const t = parseToggleList(PREREG.toggles.list);
  const sensor = sensorToggleFrom({ toggle: '-fpass-plugin=/b/p.so -mllvm -gwbs-fn=@FN@', fnPlaceholder: '@FN@', pluginSha256: 'ab' });
  const applied = togglesFor('clang-18', t, { sensor }).applied;
  const st = applied.find((x) => x.id === 'sensor');
  assert.equal(st.pluginSha256, 'ab');
  assert.equal(flagsFor(st, 'handle_request'), '-fpass-plugin=/b/p.so -mllvm -gwbs-fn=handle_request');
  assert.throws(() => flagsFor(st, null), /needs a target function/);
  assert.throws(() => flagsFor(st, 'a b'), /needs a target function/);
  assert.equal(flagsFor(applied.find((x) => x.id === 'wrapv'), null), '-fwrapv');
  assert.equal(publicToggle(st).pluginSha256, 'ab');
  assert.doesNotMatch(JSON.stringify(publicToggle(st)), /p\.so/);
});

test('publicToggle never carries the sensor flag string; ids and normalisation', () => {
  const t = parseToggleList(PREREG.toggles.list);
  const s = togglesFor('clang-18', t, { sensor: '-fpass-plugin=/lab/x.so' }).applied.at(-1);
  assert.doesNotMatch(JSON.stringify(publicToggle(s)), /x\.so/);
  assert.equal(publicToggle(t[0]).flags, '-fwrapv');
  assert.equal(toggleIdOf('-fno-tree-dse -fno-dse'), 'no-tree-dse+no-dse');
  assert.equal(normToggle('  -a   -b '), '-a -b');
  assert.equal(normToggle(undefined), '');
});
