// Pure tests of the cell layer: key, knockout, cache read path, verdict wiring.
// The listings are recorded (test/fixtures/cellfx-*.s); no compiler is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  cellKey, toggleArgs, withControl, knockout, byteToIndex, compileCell, readBody, cellVerdict, sampleCells,
  cacheRoot, sha256, FLAGS, CONTROL, bodyOf, CELL_SCHEMA, COMPILERS, LEVELS,
} from '../lib/cells.mjs';
import { ablateSpans } from '../../../ai-generated/lib/ablation-cell.mjs';

const FX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

test('the key changes with every component and with nothing else', () => {
  const base = { compiledBytes: Buffer.from('int x;'), compiler: 'clang-18', version: 'v1', level: '-O2', flags: FLAGS, toggle: '' };
  const k = cellKey(base);
  assert.match(k, /^[0-9a-f]{64}$/);
  assert.equal(cellKey({ ...base }), k);
  assert.equal(cellKey({ ...base, compiledBytes: 'int x;' }), k); // string and Buffer of the same bytes
  for (const [field, v] of [['compiledBytes', Buffer.from('int y;')], ['compiler', 'gcc-13'], ['version', 'v2'],
    ['level', '-O0'], ['flags', [...FLAGS, '-g']], ['toggle', '-fwrapv']]) {
    assert.notEqual(cellKey({ ...base, [field]: v }), k, field);
  }
  // whitespace in a toggle is not a different toggle; order of toggle flags is
  assert.equal(cellKey({ ...base, toggle: '  -fwrapv   -fno-builtin ' }), cellKey({ ...base, toggle: '-fwrapv -fno-builtin' }));
  assert.notEqual(cellKey({ ...base, toggle: '-fno-builtin -fwrapv' }), cellKey({ ...base, toggle: '-fwrapv -fno-builtin' }));
  // components are separated: moving a byte across a boundary changes the key
  assert.notEqual(cellKey({ ...base, compiler: 'clang-1', version: '8v1' }), k);
});

test('toggleArgs and withControl', () => {
  assert.deepEqual(toggleArgs(''), []);
  assert.deepEqual(toggleArgs(undefined), []);
  assert.deepEqual(toggleArgs(' -fwrapv  -fno-strict-aliasing '), ['-fwrapv', '-fno-strict-aliasing']);
  const w = withControl(Buffer.from('int a;\n'));
  assert.equal(w.toString(), `int a;\n${CONTROL}`);
});

test('knockout uses ablateSpans substitution on byte offsets', () => {
  const src = Buffer.from('/* é */ int f(void){ a(); b(); c(); }');
  const a = src.indexOf('a();'), b = src.indexOf('b();'), c = src.indexOf('c();');
  const out = knockout(src, [[b, b + 4], [a, a + 4]]).toString();
  const text = src.toString();
  const ia = byteToIndex(src, a), ib = byteToIndex(src, b);
  assert.equal(out, ablateSpans(text, [[ia, ia + 4], [ib, ib + 4]]));
  assert.ok(out.includes('/* ablated */; /* ablated */; c();'));
  assert.notEqual(ia, a); // the é made byte and string offsets differ
  // a stmt-v1 entry and a single pair are accepted too
  assert.equal(knockout(src, { id: 'x', beginOffset: c, endOffset: c + 4, ablatable: true }).toString().includes('c();'), false);
  assert.equal(knockout(src, [c, c + 4]).toString().includes('c();'), false);
});

test('knockout refuses what it cannot do faithfully', () => {
  const src = Buffer.from('int f(void){ a(); b(); }');
  assert.throws(() => knockout(src, [[13, 17], [15, 20]]), /overlapping/);
  assert.throws(() => knockout(src, [[13, 17], [13, 17]]), /overlapping/);
  assert.throws(() => knockout(src, { id: 's', ablatable: false, unablatableReason: 'inside-macro-unit' }), /not ablatable/);
  assert.throws(() => knockout(src, [[5, 999]]), /bad span/);
  assert.throws(() => knockout(Buffer.from([0x61, 0xff, 0x62]), [[0, 1]]), /round-trip/);
});

test('cellVerdict wires verdictOf over cell listings: the dead final store is gone at -O2 and kept at -O0', () => {
  const cell = (name) => ({ exit: 0, asmPath: join(FX, name) });
  const o2 = cellVerdict(cell('cellfx-w-O2.s'), cell('cellfx-wo-O2.s'), 'target');
  assert.equal(o2.control, 'PRESENT');
  assert.equal(o2.verdict, 'WIPE_ELIMINATED');
  const o0 = cellVerdict(cell('cellfx-w-O0.s'), cell('cellfx-wo-O0.s'), 'target');
  assert.equal(o0.verdict, 'WIPE_SURVIVED');
  assert.equal(cellVerdict({ exit: 1, asmPath: null }, cell('cellfx-wo-O2.s'), 'target').verdict, 'COMPILE_ERROR');
  assert.equal(cellVerdict(cell('cellfx-w-O2.s'), { exit: 1, asmPath: null }, 'target').verdict, 'ABLATION_DID_NOT_COMPILE');
  assert.equal(readBody(cell('cellfx-w-O2.s'), 'target'), bodyOf(readFileSync(join(FX, 'cellfx-w-O2.s'), 'utf8'), 'target'));
  assert.equal(readBody({ exit: 1 }, 'target'), null);
});

test('compileCell reads a cache entry without running a compiler', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gw-cache-test-'));
  try {
    const src = readFileSync(join(FX, 'cellfx.c'));
    const compiled = withControl(src);
    const version = 'recorded clang-18 (test)';
    const key = cellKey({ compiledBytes: compiled, compiler: 'clang-18', version, level: '-O2', flags: FLAGS, toggle: '' });
    const dir = join(root, key.slice(0, 2));
    mkdirSync(dir, { recursive: true });
    const asm = readFileSync(join(FX, 'cellfx-w-O2.s'), 'utf8');
    writeFileSync(join(dir, `${key}.s`), asm);
    writeFileSync(join(dir, `${key}.json`), JSON.stringify({ schema: 'cell-cache-v1', key, sha256: sha256(compiled), compiler: 'clang-18', version,
      level: '-O2', flags: [...FLAGS], toggle: '', exit: 0, controlHeld: true, controlVia: 'oracle' }));
    const cell = await compileCell(src, { compiler: 'clang-18', level: '-O2', version, root, fn: 'target', variant: 'ko:1-2' });
    assert.equal(cell.schema, CELL_SCHEMA);
    assert.equal(cell.cached, true);
    assert.equal(cell.key, key);
    assert.equal(cell.sha256, sha256(compiled));
    assert.equal(cell.variant, 'ko:1-2');
    assert.equal(cell.bodySha, sha256(bodyOf(asm, 'target')));
    assert.equal(cell.controlHeld, true);
    assert.equal(cell.exit, 0);
    assert.equal(cell.toggle, '');
    // a cached compile error is returned as such, with no listing
    const bad = Buffer.from('this is not C');
    const badKey = cellKey({ compiledBytes: withControl(bad), compiler: 'gcc-13', version, level: '-O0', flags: FLAGS, toggle: '-fwrapv' });
    mkdirSync(join(root, badKey.slice(0, 2)), { recursive: true });
    writeFileSync(join(root, badKey.slice(0, 2), `${badKey}.json`), JSON.stringify({ key: badKey, exit: 1, controlHeld: false, compiler: 'gcc-13', version, level: '-O0', flags: [...FLAGS], toggle: '-fwrapv' }));
    const bc = await compileCell(bad, { compiler: 'gcc-13', level: '-O0', toggle: '-fwrapv', version, root, fn: 'target' });
    assert.equal(bc.cached, true); assert.equal(bc.exit, 1); assert.equal(bc.asmPath, null); assert.equal(bc.bodySha, null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('cacheRoot refuses without LAB (exit 4) and names gw-base/cache with it', () => {
  assert.throws(() => cacheRoot({}), (e) => e.exitCode === 4);
  assert.equal(cacheRoot({ LAB: '/x/lab/' }), '/x/lab/gw-base/cache');
});

test('sampleCells: deterministic, compiled cells only, round-robin over (compiler, level)', () => {
  const index = [];
  for (const compiler of COMPILERS) for (const level of LEVELS) for (let i = 0; i < 5; i++) {
    index.push({ id: `f${i}`, compiler, level, key: sha256(`${compiler}${level}${i}`), exit: i === 0 ? 1 : 0 });
  }
  const a = sampleCells(index, 10), b = sampleCells([...index].reverse(), 10);
  assert.deepEqual(a, b);
  assert.equal(a.length, 10);
  assert.ok(a.every((c) => c.exit === 0));
  const per = {};
  for (const c of a) per[`${c.compiler} ${c.level}`] = (per[`${c.compiler} ${c.level}`] || 0) + 1;
  assert.deepEqual(Object.values(per).sort(), [2, 2, 3, 3]);
  assert.equal(sampleCells(index, 100).length, 16); // never more than exist
});
