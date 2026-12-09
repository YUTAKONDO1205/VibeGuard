// The generated harness text and its pure helpers. No compiler is run here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadFence, stripComments } from '../../base/lib/fence.mjs';
import {
  SCENARIOS, SCENARIO_NAMES, ALPHABETS, SECRET_OFFSET, scenarioOfFn, earlyStopSymbol, stubsSource, mainSource,
  variantSource, signatureFit, drawSecret, secretFileBytes, deliveryFor, needleFor, parseLog, deliveryOf,
} from '../lib/harness.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const fence = loadFence();
const words = (text) => new Set(String(text).match(/[A-Za-z_][A-Za-z0-9_]*/g) || []);

test('ten scenarios, each with a target, a channel and at least the success profile', () => {
  assert.equal(SCENARIO_NAMES.length, 10);
  for (const s of SCENARIO_NAMES) {
    const sc = SCENARIOS[s];
    assert.ok(sc.fn, s);
    assert.ok(['stub', 'env', 'stdin'].includes(sc.secret.channel), s);
    assert.ok(sc.profiles.includes('success'), s);
    assert.ok(sc.source || sc.sink, s);
    assert.equal(scenarioOfFn(sc.fn), s);
    assert.equal(earlyStopSymbol(s), sc.source || sc.sink);
  }
  assert.equal(scenarioOfFn('no_such_function'), null);
});

test('no generated C text spells a forbidden name (outside comments)', () => {
  for (const s of SCENARIO_NAMES) {
    const texts = [stubsSource(s), mainSource(s)];
    for (const kind of ['retain', 'wiped', 'wiped-volatile']) for (const pad of [false, true]) texts.push(variantSource(s, kind, { pad }));
    for (const t of texts) {
      const w = words(stripComments(t, 'c'));
      for (const n of fence.names) assert.ok(!w.has(n), `${s}: ${n}`);
    }
  }
});

test('variants: retain has no clearing loop, wiped has a plain one, wiped-volatile a volatile one, pad adds the frame', () => {
  for (const s of SCENARIO_NAMES) {
    const r = variantSource(s, 'retain');
    const w = variantSource(s, 'wiped');
    const v = variantSource(s, 'wiped-volatile');
    assert.ok(!/vgi\b/.test(r), s);
    assert.ok(/vgi\b/.test(w) && !/volatile unsigned char \*vgv/.test(w), s);
    assert.ok(/volatile unsigned char \*vgv/.test(v), s);
    assert.ok(!/@[A-Z]+/.test(r + w + v), `${s}: an unexpanded placeholder`);
    assert.ok(/vgpad\[8192\]/.test(variantSource(s, 'retain', { pad: true })), s);
    assert.ok(r.includes(SCENARIOS[s].fn), s);
  }
  assert.throws(() => variantSource('aeskey', 'other'));
  assert.throws(() => variantSource('nope', 'retain'));
});

test('main holds the control in its own frame and consumes it after the call', () => {
  for (const s of SCENARIO_NAMES) {
    const m = mainSource(s);
    const call = m.indexOf(SCENARIOS[s].mainCall);
    assert.ok(m.indexOf('unsigned char vgni_keep[32]') >= 0 && m.indexOf('unsigned char vgni_keep[32]') < call, s);
    assert.ok(m.indexOf('vgni_sink = vgni_keep[i]') > call, s);
  }
});

test('signatureFit: accepted signatures fit; an unaccepted one makes its files misfit (bounded by the file count)', () => {
  const census = { census: {} };
  for (const s of SCENARIO_NAMES) {
    const declared = {};
    for (const sigs of Object.values(SCENARIOS[s].accepts)) declared[sigs[0]] = 3;
    census.census[s] = { files: 3, declared };
  }
  census.census.aeskey.declared['kdf :: int(char*)'] = 5;
  const fit = signatureFit(census);
  assert.equal(fit.length, 10);
  const a = fit.find((f) => f.scenario === 'aeskey');
  assert.equal(a.misfit, 3);
  assert.equal(a.fit, 0);
  assert.deepEqual(a.unaccepted, [{ sig: 'kdf :: int(char*)', files: 5 }]);
  for (const f of fit.filter((x) => x.scenario !== 'aeskey')) assert.equal(f.misfit, 0);
  const none = signatureFit({ census: {} });
  assert.ok(none.every((f) => f.missing));
});

test('drawSecret: alphabets hold, binary passes through, unknown kinds throw', () => {
  let k = 0;
  const rand = (n) => Uint8Array.from({ length: n }, () => (k = (k * 73 + 41) & 255));
  for (const kind of ['digits', 'letters', 'printable']) {
    const s = drawSecret(kind, 200, rand);
    assert.equal(s.length, 200);
    for (const b of s) assert.ok(ALPHABETS[kind].includes(String.fromCharCode(b)), `${kind} ${b}`);
  }
  assert.equal(drawSecret('binary', 33, rand).length, 33);
  assert.throws(() => drawSecret('hex', 4, rand));
});

test('secretFileBytes, deliveryFor, needleFor', () => {
  const K = new Uint8Array(32).fill(7);
  const S = Uint8Array.from({ length: 64 }, (_, i) => 0x41 + (i % 26));
  const f = secretFileBytes(K, S);
  assert.equal(f.length, SECRET_OFFSET + 64);
  assert.equal(f[SECRET_OFFSET], 0x41);
  assert.throws(() => secretFileBytes(new Uint8Array(4), S));
  const db = deliveryFor('dbpass', S);
  assert.equal(Object.keys(db.env).length, 1);
  assert.equal(Object.values(db.env)[0].length, SCENARIOS.dbpass.secret.len);
  assert.equal(db.stdin, null);
  const pw = deliveryFor('pwverify', S);
  assert.equal(pw.stdin.length, SCENARIOS.pwverify.secret.len + 1);
  assert.equal(pw.stdin[pw.stdin.length - 1], 0x0a);
  assert.deepEqual(deliveryFor('aeskey', S), { env: {}, stdin: null });
  assert.equal(needleFor('aeskey', S).length, 32);
  assert.equal(needleFor('dbpass', S).length, Math.min(32, SCENARIOS.dbpass.secret.len));
});

test('parseLog and deliveryOf: extern-fills need a src line; sink-defined need a delivered snk line', () => {
  const log = parseLog('src 7ffd10 32 1\nsnk 7ffd10 32 1\ngarbage\nsnk 7ffe00 24 0\n');
  assert.equal(log.length, 3);
  assert.deepEqual(log[0], { tag: 'src', addr: 0x7ffd10, n: 32, delivered: true });
  const a = deliveryOf('aeskey', log);
  assert.equal(a.delivered, true);
  assert.deepEqual(a.objects, [{ addr: 0x7ffd10, n: 32 }]);
  assert.equal(deliveryOf('aeskey', parseLog('snk 10 32 1')).delivered, false);
  const d = deliveryOf('dbpass', parseLog('snk 7ffe00 24 0'));
  assert.equal(d.delivered, false);
  assert.equal(d.sinkReached, true);
  assert.equal(deliveryOf('dbpass', parseLog('snk 7ffe00 24 1')).delivered, true);
});

test('this lane spells no forbidden name in its own sources (a local copy of the fence rule)', () => {
  for (const f of ['lib/harness.mjs', 'lib/differential.mjs', 'lib/select.mjs', 'lib/summary.mjs', 'run-noninterference.mjs']) {
    const w = words(stripComments(readFileSync(join(HERE, '..', f), 'utf8'), 'js'));
    for (const n of fence.names) assert.ok(!w.has(n), `${f}: ${n}`);
  }
});
