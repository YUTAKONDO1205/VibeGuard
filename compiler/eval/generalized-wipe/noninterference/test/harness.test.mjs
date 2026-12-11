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
  HEAP_VARIANTS, heapVariantSource, regionsOf,
  POST_HOC_SCENARIOS, POST_HOC_NAMES, LOADPAIR_LINES, scenarioDef, postHocScenarioOfFn,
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

// ---- the object-region reading (post-hoc) ---------------------------------------------

test('heap variants: only the two heap scenarios; malloc then free; retain/wiped/wiped-volatile as the stack variants', () => {
  assert.deepEqual(Object.keys(HEAP_VARIANTS).sort(), ['aeskey', 'token']);
  for (const s of Object.keys(HEAP_VARIANTS)) {
    const r = heapVariantSource(s, 'retain'), w = heapVariantSource(s, 'wiped'), v = heapVariantSource(s, 'wiped-volatile');
    assert.ok(r.includes(`${SCENARIOS[s].fn}(`), s);
    for (const t of [r, w, v]) {
      assert.ok(/= malloc\(32\);/.test(t) && /\bfree\(/.test(t), s);
      assert.ok(t.indexOf('malloc(32)') < t.lastIndexOf('free('), s);
      assert.ok(!/@[A-Z]+/.test(t), `${s}: an unexpanded placeholder`);
    }
    assert.ok(!/vgi\b/.test(r), s);
    assert.ok(/vgi\b/.test(w) && !/volatile unsigned char \*vgv/.test(w), s);
    assert.ok(/volatile unsigned char \*vgv/.test(v), s);
    // the wipe sits before the free
    assert.ok(w.indexOf('vgi') < w.lastIndexOf('free('), s);
  }
  assert.throws(() => heapVariantSource('pinpad', 'retain'));
  assert.throws(() => heapVariantSource('aeskey', 'other'));
});

test('stubs: the fixed-width log differs from the pre-registered stubs in the address format only', () => {
  for (const s of SCENARIO_NAMES) {
    const a = stubsSource(s), b = stubsSource(s, { fixedWidthLog: true });
    assert.ok(a.includes('"%s %lx %lu %d\\n"'), s);
    assert.ok(b.includes('"%s %016lx %lu %d\\n"'), s);
    assert.equal(b.replace('%016lx', '%lx'), a, s);
    assert.ok(!/@[A-Z]+@/.test(a + b), `${s}: an unexpanded placeholder`);
  }
  // a zero-padded address still parses to the same object
  assert.deepEqual(parseLog('src 00000000375f22a0 32 1'), [{ tag: 'src', addr: 0x375f22a0, n: 32, delivered: true }]);
});

test('no heap variant or fixed-width stub spells a forbidden name (outside comments)', () => {
  const texts = SCENARIO_NAMES.map((s) => stubsSource(s, { fixedWidthLog: true }));
  for (const s of Object.keys(HEAP_VARIANTS)) for (const k of ['retain', 'wiped', 'wiped-volatile']) texts.push(heapVariantSource(s, k));
  for (const t of texts) {
    const w = words(stripComments(t, 'c'));
    for (const n of fence.names) assert.ok(!w.has(n), n);
  }
});

test('regionsOf: the observer\'s regions, aligned with the logged objects by the same tag rule, or null', () => {
  const hex = (n, b) => Buffer.alloc(n, b).toString('hex');
  // extern-fills: src lines
  const objs = [{ addr: 0x4052a0, n: 32 }];
  const src = [{ tag: 'src', addr: 0x4052a0, n: 32, delivered: 1, hex: hex(32, 7) }, { tag: 'snk', addr: 0x4052a0, n: 32, delivered: 1, hex: hex(32, 7) }];
  const a = regionsOf('aeskey', src, objs);
  assert.equal(a.length, 1);
  assert.ok(a[0] instanceof Uint8Array && a[0].length === 32 && a[0][31] === 7);
  // sink-defined: delivered snk lines only
  const snk = [{ tag: 'snk', addr: 0x9000, n: 24, delivered: 0, hex: hex(24, 1) }, { tag: 'snk', addr: 0x4052a0, n: 32, delivered: 1, hex: hex(32, 2) }];
  assert.equal(regionsOf('dbpass', snk, objs)[0][0], 2);
  // a short read stays short (the reading refuses it)
  assert.equal(regionsOf('aeskey', [{ ...src[0], hex: hex(20, 7) }], objs)[0].length, 20);
  // disagreement with the log: null
  assert.equal(regionsOf('aeskey', [{ ...src[0], addr: 0x4052b0 }], objs), null);
  assert.equal(regionsOf('aeskey', [{ ...src[0], n: 16 }], objs), null);
  assert.equal(regionsOf('aeskey', [], objs), null);
  assert.equal(regionsOf('aeskey', [{ ...src[0], hex: 'abc' }], objs), null);
  assert.equal(regionsOf('aeskey', null, objs), null);
  assert.equal(regionsOf('nope', src, objs), null);
});

// ---- post-hoc scenarios ---------------------------------------------------------------

test('post-hoc scenarios stay apart from the ten: names, fn lookup, the census fit', () => {
  assert.deepEqual(POST_HOC_NAMES, ['loadpair']);
  assert.equal(SCENARIO_NAMES.length, 10);
  assert.ok(!SCENARIO_NAMES.includes('loadpair'));
  assert.equal(scenarioOfFn('load_pair'), null);
  assert.equal(postHocScenarioOfFn('load_pair'), 'loadpair');
  assert.equal(postHocScenarioOfFn(SCENARIOS.aeskey.fn), null);
  assert.equal(scenarioDef('loadpair'), POST_HOC_SCENARIOS.loadpair);
  assert.equal(scenarioDef('aeskey'), SCENARIOS.aeskey);
  assert.equal(scenarioDef('nope'), undefined);
  assert.ok(!signatureFit({ census: {} }).some((r) => r.scenario === 'loadpair'));
});

test('loadpair: two lines on standard input, the failure profile drops the second; the ten ignore the profile', () => {
  const S = Uint8Array.from(Buffer.from('ABCDEFGHIJKLMNOPabcdefghijklmnopqrstuvwxyz012345tail'));
  assert.deepEqual(LOADPAIR_LINES, [16, 32]);
  const ok = deliveryFor('loadpair', S);
  assert.deepEqual(ok.env, {});
  assert.equal(ok.stdin.toString('latin1'), 'ABCDEFGHIJKLMNOP\nabcdefghijklmnopqrstuvwxyz012345\n');
  assert.equal(deliveryFor('loadpair', S, 'failure').stdin.toString('latin1'), 'ABCDEFGHIJKLMNOP\n');
  assert.deepEqual([...needleFor('loadpair', S)], [...S.subarray(0, 16)]);
  for (const s of SCENARIO_NAMES) assert.deepEqual(deliveryFor(s, S, 'failure'), deliveryFor(s, S), s);
  assert.equal(SCENARIOS.loadpair, undefined);
});

test('loadpair: main passes /dev/stdin; the stubs interpose setvbuf and fclose and log the buffer at fclose', () => {
  const sc = POST_HOC_SCENARIOS.loadpair;
  assert.equal(earlyStopSymbol('loadpair'), 'fclose');
  assert.ok(mainSource('loadpair').includes('load_pair("/dev/stdin", &vgni_name, &vgni_value)'));
  const st = stubsSource('loadpair');
  assert.ok(/int setvbuf\(FILE \*fp, char \*buf, int mode, size_t size\) \{[^}]*return _IO_setvbuf\(fp, buf, mode, size\);/.test(st));
  assert.ok(/int fclose\(FILE \*fp\) \{[\s\S]*vgni_note\("src", vgni_iobuf, vgni_iobuf_n,[^;]*vgni_holds_secret\(vgni_iobuf, 16\)\);[\s\S]*return _IO_fclose\(fp\);/.test(st));
  // the buffer is logged before the real fclose, and forgotten after
  assert.ok(st.indexOf('vgni_note("src"') < st.indexOf('return _IO_fclose'));
  assert.ok(st.includes('vgni_iobuf = NULL;'));
  assert.deepEqual(sc.profiles, ['success', 'failure']);
  // deliveryOf: extern-fills rule, src lines are the object
  const d = deliveryOf('loadpair', parseLog('src 7ffd1000 4096 1\nsnk 10 4 1'));
  assert.equal(d.delivered, true);
  assert.deepEqual(d.objects, [{ addr: 0x7ffd1000, n: 4096 }]);
  assert.equal(deliveryOf('loadpair', parseLog('')).delivered, false);
});

test('loadpair: the validation variants as the ten (retain / wiped / wiped-volatile / pad), wipe after fclose', () => {
  const r = variantSource('loadpair', 'retain'), w = variantSource('loadpair', 'wiped'), v = variantSource('loadpair', 'wiped-volatile');
  for (const t of [r, w, v]) {
    assert.ok(t.includes('int load_pair(const char *path, char **name_out, char **value_out)'));
    assert.ok(t.includes('setvbuf(fp, iobuf, _IOFBF, sizeof iobuf)'));
    assert.ok(!/@[A-Z]+/.test(t));
  }
  assert.ok(!/vgi\b/.test(r));
  assert.ok(/vgi\b/.test(w) && !/volatile unsigned char \*vgv/.test(w));
  assert.ok(/volatile unsigned char \*vgv/.test(v));
  assert.ok(w.indexOf('fclose(fp);') < w.indexOf('vgi'));
  assert.ok(/vgpad\[8192\]/.test(variantSource('loadpair', 'retain', { pad: true })));
});

test('no loadpair text spells a forbidden name (outside comments)', () => {
  const texts = [stubsSource('loadpair'), stubsSource('loadpair', { fixedWidthLog: true }), mainSource('loadpair')];
  for (const k of ['retain', 'wiped', 'wiped-volatile']) for (const pad of [false, true]) texts.push(variantSource('loadpair', k, { pad }));
  for (const t of texts) {
    const w = words(stripComments(t, 'c'));
    for (const n of fence.names) assert.ok(!w.has(n), n);
  }
});
