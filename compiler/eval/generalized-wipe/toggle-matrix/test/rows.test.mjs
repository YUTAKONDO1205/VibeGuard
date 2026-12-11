// Pure tests of lib/rows.mjs: no compiler, no lab.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  pairProblems, sentinelProblems, rowSetProblems, readNullified, selectManifestRows, resolveRowPath, sampleRows,
  checkDiff, tabulate, setKey, sideOf, oneSidedReading, oneSidedDisagreements,
} from '../lib/rows.mjs';

const side = (key, toggle, bodySha, level = '-O2') => ({ key, toggle, level, exit: 0, bodySha, controlHeld: true });
const row = (o = {}) => ({
  schema: 'toggle-v1', phase: 'b', id: 'f1', stmtId: '10-20', stmtSpan: [10, 20], compiler: 'clang-18', level: '-O2',
  toggleId: 'wrapv', toggle: '-fwrapv', arm: 'list', restored: true,
  w: side('kw', '-fwrapv', 'bw'), ko: side('kk', '-fwrapv', 'bk'), ...o,
});

test('pairProblems: a correct pair has none', () => {
  assert.deepEqual(pairProblems(row(), { wKey: 'kw', koKey: 'kk' }), []);
});

test('pairProblems: a knockout side compiled without the toggle is caught (recorded string)', () => {
  const r = row({ ko: side('kstock', '', 'bk') });
  assert.deepEqual(pairProblems(r, { wKey: 'kw', koKey: 'kk' }), ['ko-toggle', 'ko-key']);
});

test('pairProblems: a forged toggle string is still caught by the recomputed key', () => {
  // the broken runner compiled ko without -fwrapv but recorded -fwrapv
  const r = row({ ko: side('kstock', '-fwrapv', 'bk') });
  assert.deepEqual(pairProblems(r, { wKey: 'kw', koKey: 'kk' }), ['ko-key']);
  assert.deepEqual(pairProblems(r), [], 'without the recomputed key a forged string passes: the runner must pass expect');
});

test('pairProblems: the w side under another toggle, a level mix-up, a missing side', () => {
  assert.deepEqual(pairProblems(row({ w: side('kw', '-fno-builtin', 'bw') })), ['w-toggle']);
  assert.deepEqual(pairProblems(row({ ko: side('kk', '-fwrapv', 'bk', '-O0') })), ['ko-level']);
  assert.deepEqual(pairProblems(row({ ko: null })), ['side-missing']);
  assert.deepEqual(pairProblems(row({ toggle: ' -fwrapv ' })), []);
});

test('sentinelProblems: the as-written bytes down the knockout path must be the w compile', () => {
  assert.deepEqual(sentinelProblems({ wKey: 'a', sKey: 'a', wBodySha: 'x', sBodySha: 'x' }), []);
  assert.deepEqual(sentinelProblems({ wKey: 'a', sKey: 'b', wBodySha: 'x', sBodySha: 'x' }), ['sentinel-key']);
  assert.deepEqual(sentinelProblems({ wKey: 'a', sKey: 'b', wBodySha: 'x', sBodySha: 'y' }), ['sentinel-key', 'sentinel-body']);
});

test('rowSetProblems: a broken one-sided run over a row set is detected without the runner', () => {
  const good = [row(), row({ stmtId: '30-40', ko: side('kk2', '-fwrapv', 'bk2') })];
  const sGood = [{ id: 'f1', compiler: 'clang-18', level: '-O2', toggle: '-fwrapv', wKey: 'kw', sKey: 'kw', wBodySha: 'bw', sBodySha: 'bw' }];
  assert.deepEqual(rowSetProblems(good, sGood), []);
  // one side stock, the sentinel through the same broken path differs from w
  const broken = [row({ ko: side('kstock', '', 'bk') })];
  const sBroken = [{ id: 'f1', compiler: 'clang-18', level: '-O2', toggle: '-fwrapv', wKey: 'kw', sKey: 'kws', wBodySha: 'bw', sBodySha: 'bws' }];
  const p = rowSetProblems(broken, sBroken).map((x) => x.problem).sort();
  assert.deepEqual(p, ['ko-toggle', 'sentinel-body', 'sentinel-key']);
  // two different w compiles in one group, and a group with no sentinel
  const varies = [row(), row({ stmtId: '30-40', w: side('kw2', '-fwrapv', 'bw') })];
  assert.deepEqual(rowSetProblems(varies, sGood).map((x) => x.problem), ['w-key-varies']);
  assert.deepEqual(rowSetProblems(good, []).map((x) => x.problem), ['sentinel-missing']);
});

test('readNullified: the accepted shapes', () => {
  const a = readNullified([{ id: 'x', stmtId: '1-2', compiler: 'clang-18' }]);
  assert.equal(a.entries.length, 1); assert.equal(a.entries[0].filterF, null);
  const b = readNullified({ schema: 's', rows: [
    { id: 'x', stmtId: '1-2', compiler: 'gcc-13', class: 'NULLIFIED', level: '-O2', filterF: true, sha256: 'ab', fn: 'f', kind: 'expr', nested: { no: 1 } },
    { id: 'x', stmtId: '3-4', cc: 'clang-18', verdict: 'LIVE' },
    { id: 'x', stmtId: '5-6', compiler: 'clang-18', level: '-O0' },
    { id: 'y', stmtId: '7-8', compilers: ['clang-18', 'gcc-13'] },
    { id: 'z', stmtId: '9-10', byCompiler: { 'clang-18': 'NULLIFIED', 'gcc-13': 'LIVE' } },
    { stmtId: '1-2', compiler: 'clang-18' },
    { id: 'x', stmtId: '1-2', compiler: 'gcc-13' },
    'junk',
  ] });
  assert.deepEqual(b.entries.map((e) => `${e.id} ${e.stmtId} ${e.compiler}`), ['x 1-2 gcc-13', 'y 7-8 clang-18', 'y 7-8 gcc-13', 'z 9-10 clang-18']);
  assert.equal(b.entries[0].filterF, true);
  assert.equal(b.entries[0].sha256, 'ab');
  assert.deepEqual(b.entries[0].extra, { kind: 'expr' });
  assert.deepEqual(b.skipped, { 'class:LIVE': 2, 'level:-O0': 1, 'no-id': 1, 'not-an-object': 1, duplicate: 1 });
  assert.equal(b.total, 10);
  for (const k of ['statements', 'nullified', 'entries']) assert.equal(readNullified({ [k]: [{ id: 'q', stmtId: '1-2', compiler: 'gcc-13' }] }).entries.length, 1);
  // the shape the knockout lane's run-knockout.mjs writes
  const ko = readNullified({ schema: 'ko-nullified-v1', split: 'dev', rows: [
    { id: 'a_r1', file: 'corpus-x/a_r1.c', fn: 'f', sha256: 'cd', stmtId: '10-20', compiler: 'clang-18', filterF: false, objects: ['o'], fReason: 'later-read', stmt: { id: '10-20', beginOffset: 10, endOffset: 20, kind: 'expr' } },
  ] });
  assert.deepEqual(ko.entries, [{ id: 'a_r1', stmtId: '10-20', compiler: 'clang-18', sha256: 'cd', fn: 'f', filterF: false, inputClass: null, inputSpan: [10, 20], extra: { fReason: 'later-read' } }]);
  assert.throws(() => readNullified({ foo: [] }), /no array/);
});

/** A manifest whose held-out rows throw when any field but id/path/pathBase/fn/split is read. */
function sealedManifest() {
  const sealed = (id, path) => {
    const r = { id, path, pathBase: 'lab', fn: 'f', split: 'heldout' };
    for (const k of ['plantedTruth', 'sha256', 'origin', 'scenario', 'model', 'fam', 'framing', 'rep', 'sourceId']) {
      Object.defineProperty(r, k, { enumerable: true, get() { throw new Error(`held-out field ${k} was read`); } });
    }
    return r;
  };
  return { rows: [
    { id: 'a_r1', path: 'corpus-x/a_r1.c', pathBase: 'repo', fn: 'f', split: 'dev', fam: 'erasure', scenario: 's', origin: 'r2', plantedTruth: null },
    { id: 'l5_x', path: 'gw-corpus/l5/l5_x.c', pathBase: 'lab', fn: 'g', split: 'dev', fam: 'authz', scenario: 't', origin: 'l5' },
    sealed('d2_x', 'gw-corpus/d2/d2_x.c'),
    sealed('census_y', 'gw-corpus/census/y.c'),
  ] };
}

test('selectManifestRows: held-out rows give id/path/fn and nothing else is read', () => {
  const m = sealedManifest();
  const ho = selectManifestRows(m, 'heldout');
  assert.deepEqual(ho, [
    { id: 'd2_x', path: 'gw-corpus/d2/d2_x.c', pathBase: 'lab', fn: 'f', fam: null, scenario: null, origin: null },
    { id: 'census_y', path: 'gw-corpus/census/y.c', pathBase: 'lab', fn: 'f', fam: null, scenario: null, origin: null },
  ]);
  const dev = selectManifestRows(m, 'dev');
  assert.deepEqual(dev.map((r) => [r.id, r.fam]), [['a_r1', 'erasure'], ['l5_x', 'authz']]);
  assert.ok(!('plantedTruth' in dev[0]));
  assert.throws(() => selectManifestRows(m, 'test'), /unknown split/);
  assert.throws(() => selectManifestRows({}, 'dev'), /no rows/);
});

test('resolveRowPath: gw-corpus/ and pathBase lab resolve under LAB, the rest under the repo', () => {
  const env = { repo: '/r', lab: '/L' };
  assert.equal(resolveRowPath({ id: 'a', path: 'gw-corpus/d2/x.c', pathBase: 'repo' }, env).replace(/\\/g, '/'), '/L/gw-corpus/d2/x.c');
  assert.equal(resolveRowPath({ id: 'a', path: 'second-vendor/fixtures/e/target.c', pathBase: 'lab' }, env).replace(/\\/g, '/'), '/L/second-vendor/fixtures/e/target.c');
  assert.equal(resolveRowPath({ id: 'a', path: 'src/x.c', pathBase: 'repo' }, env).replace(/\\/g, '/'), '/r/src/x.c');
  assert.throws(() => resolveRowPath({ id: 'a', path: '/abs/x.c' }, env), /absolute/);
  assert.throws(() => resolveRowPath({ id: 'a', path: 'C:\\x.c' }, env), /absolute/);
  assert.throws(() => resolveRowPath({ id: 'a' }, env), /no path/);
  try { resolveRowPath({ id: 'a', path: 'gw-corpus/x.c' }, { repo: '/r', lab: '' }); assert.fail('no throw'); } catch (e) { assert.equal(e.exitCode, 4); }
});

test('sampleRows: deterministic, round-robin over (compiler, toggle), skips unread rows', () => {
  const rows = [];
  for (const c of ['clang-18', 'gcc-13']) for (const t of ['a', 'b']) for (let i = 0; i < 5; i++) rows.push(row({ compiler: c, toggleId: t, toggle: `-f${t}`, stmtId: `${i}-${i + 1}` }));
  rows.push(row({ restored: null, stmtId: '99-100' }));
  const s1 = sampleRows(rows, 10), s2 = sampleRows([...rows].reverse(), 10);
  assert.equal(s1.length, 10);
  assert.deepEqual(s1, s2);
  const per = {};
  for (const r of s1) per[`${r.compiler} ${r.toggleId}`] = (per[`${r.compiler} ${r.toggleId}`] || 0) + 1;
  assert.deepEqual(Object.values(per).sort(), [2, 2, 3, 3]);
  assert.deepEqual(s1.slice(0, 4).map((r) => r.compiler), ['clang-18', 'gcc-13', 'clang-18', 'gcc-13'], 'compilers alternate');
  assert.ok(!s1.some((r) => r.restored === null));
  assert.equal(sampleRows(rows.slice(0, 3), 10).length, 3);
});

test('checkDiff names the fields a fresh compile did not reproduce', () => {
  const r = row();
  assert.deepEqual(checkDiff(r, { w: { bodySha: 'bw' }, ko: { bodySha: 'bk' }, restored: true }), []);
  assert.deepEqual(checkDiff(r, { w: { bodySha: 'bw' }, ko: { bodySha: 'bw' }, restored: false }), ['ko.bodySha', 'restored']);
});

test('sideOf keeps only the cell-v1 fields the row needs', () => {
  assert.deepEqual(sideOf({ key: 'k', toggle: 't', level: '-O2', exit: 0, bodySha: 'b', controlHeld: true, asmPath: '/x', sha256: 's' }), { key: 'k', toggle: 't', level: '-O2', exit: 0, bodySha: 'b', controlHeld: true });
  assert.equal(sideOf(null), null);
});

test('tabulate: success, the two refute counts and the kind x family table', () => {
  const attrs = [];
  // 12 statements over 6 files restored by -fwrapv on the gated compiler
  for (let i = 0; i < 12; i++) attrs.push({ id: `f${i % 6}`, stmtId: `${i}-${i + 1}`, compiler: 'clang-18', fam: 'authz', kind4: 'guarding-if', kind5: 'guarding-if', wipe: 'unlabelled', restoring: ['wrapv'], notRestoring: ['no-builtin'], unanswered: [], gated: true });
  // 10 statements over 5 files restored by null checks, but on the ungated compiler
  for (let i = 0; i < 10; i++) attrs.push({ id: `g${i % 5}`, stmtId: `${i}-${i + 1}`, compiler: 'gcc-13', fam: 'erasure', kind4: 'guarding-if', kind5: 'guarding-if', wipe: 'non-wipe', restoring: ['no-delete-null-pointer-checks'], notRestoring: [], unanswered: [], gated: false });
  // labelled non-wipes on the gated compiler: 4 unrestored, 1 restored, 1 unanswered
  for (let i = 0; i < 4; i++) attrs.push({ id: 'h', stmtId: `${i}-x`, compiler: 'clang-18', fam: 'erasure', kind4: 'final-store', kind5: 'final-store', wipe: 'non-wipe', restoring: [], notRestoring: ['wrapv'], unanswered: [], gated: true });
  attrs.push({ id: 'h', stmtId: 'r', compiler: 'clang-18', fam: 'erasure', kind4: 'call', kind5: 'call', wipe: 'non-wipe', restoring: ['no-builtin'], notRestoring: [], unanswered: [], gated: true });
  attrs.push({ id: 'h', stmtId: 'u', compiler: 'clang-18', fam: 'erasure', kind4: 'call', kind5: 'call', wipe: 'non-wipe', restoring: [], notRestoring: [], unanswered: ['wrapv'], gated: true });
  attrs.push({ id: 'h', stmtId: 'w', compiler: 'clang-18', fam: 'erasure', kind4: 'call', kind5: 'call', wipe: 'wipe', restoring: ['no-builtin'], notRestoring: [], unanswered: [], gated: true });
  const t = tabulate(attrs, { toggleIds: ['wrapv', 'no-delete-null-pointer-checks', 'no-builtin'] });
  assert.deepEqual(t.success.assumptions.wrapv, { statements: 12, files: 6, meets: true });
  assert.deepEqual(t.success.assumptions['no-delete-null-pointer-checks'], { statements: 0, files: 0, meets: false }, 'ungated compiler does not count');
  assert.deepEqual(t.success.meeting, ['wrapv']);
  assert.equal(t.success.pass, false);
  assert.equal(t.refute.nonErasureStatementsExplained, 12);
  assert.equal(t.refute.noNonErasureDeletion, false);
  assert.deepEqual(t.refute.unrestoredNonWipe.primary, { units: 6, answered: 5, unrestored: 4, share: 0.8 });
  assert.equal(t.refute.unrestoredNonWipe.refutedPrimary, false, '0.8 is not > 0.8');
  assert.equal(t.refute.unrestoredNonWipe.secondary.units, 18, 'unlabelled non-erasure statements join the secondary reading');
  assert.equal(t.perCompiler['clang-18'].byToggle.wrapv.restored, 12);
  assert.equal(t.perCompiler['clang-18'].byToggle.wrapv.notRestored, 4);
  assert.equal(t.perCompiler['clang-18'].unrestored, 4);
  assert.equal(t.perCompiler['clang-18'].unanswered, 1);
  assert.equal(t.perCompiler['gcc-13'].gated, false);
  assert.equal(t.table['clang-18']['guarding-if x authz'].wrapv, 12);
  assert.equal(t.table['clang-18']['final-store x erasure'].none, 4);
  assert.equal(setKey(['a', 'b']), 'a & b');
  assert.equal(setKey([]), 'none');
});

test('tabulate: per-compiler counts (descriptive) and the non-erasure-only reading', () => {
  const a = (o) => ({ fam: 'erasure', kind4: 'call', kind5: 'call', notRestoring: [], unanswered: [], ...o });
  const attrs = [
    // ungated compiler: one statement in one file restored by a non-erasure toggle (with an erasure one)
    a({ id: 'p', stmtId: '1-2', compiler: 'gcc-13', wipe: 'unlabelled', restoring: ['no-builtin', 'no-delete-null-pointer-checks'], gated: false }),
    a({ id: 'p', stmtId: '3-4', compiler: 'gcc-13', wipe: 'non-wipe', restoring: [], gated: false }),
    // gated compiler: labelled non-wipes, 1 restored by an erasure toggle only, 2 unrestored; one configguard unrestored
    a({ id: 'q', stmtId: '1-2', compiler: 'clang-18', wipe: 'non-wipe', restoring: ['sensor'], gated: true }),
    a({ id: 'q', stmtId: '3-4', compiler: 'clang-18', wipe: 'non-wipe', restoring: [], gated: true }),
    a({ id: 'q', stmtId: '5-6', compiler: 'clang-18', wipe: 'non-wipe', restoring: [], gated: true }),
    a({ id: 'r', stmtId: '1-2', compiler: 'clang-18', wipe: 'unlabelled', fam: 'configguard', restoring: [], gated: true }),
  ];
  const t = tabulate(attrs);
  // the headline counts are the gated compiler's and are unchanged by the new block
  assert.equal(t.refute.nonErasureStatementsExplained, 0);
  assert.equal(t.refute.nonErasureFilesExplained, 0);
  assert.deepEqual(t.refute.unrestoredNonWipe.primary, { units: 3, answered: 3, unrestored: 2, share: 2 / 3 });
  assert.equal(t.refute.unrestoredNonWipe.refutedPrimary, false);
  assert.deepEqual(t.refute.unrestoredNonWipe.secondary, { units: 4, answered: 4, unrestored: 3, share: 0.75 });
  assert.equal(t.refute.unrestoredNonWipe.refutedSecondary, false);
  // non-erasure-only: the sensor restoration does not count
  assert.deepEqual(t.refute.unrestoredNonWipeByNonErasureOnly.primary, { units: 3, answered: 3, unrestored: 3, share: 1 });
  assert.deepEqual(Object.keys(t.byCompilerCounts), ['clang-18', 'gcc-13']);
  const g = t.byCompilerCounts['gcc-13'].refute;
  assert.equal(g.nonErasureStatementsExplained, 1);
  assert.equal(g.nonErasureFilesExplained, 1);
  assert.equal(g.noNonErasureDeletion, true, '1 < 3');
  assert.deepEqual(t.byCompilerCounts['gcc-13'].success.assumptions['no-delete-null-pointer-checks'], { statements: 1, files: 1, meets: false });
  assert.deepEqual(t.byCompilerCounts['clang-18'].refute, t.refute, 'clang-18 alone is the gated set here');
});

test('oneSidedReading / oneSidedDisagreements: where a one-sided run would read otherwise', () => {
  // stock: NULLIFIED, so the stock knockout body equals the stock as-written body 'S'
  const stock = { id: 'f1', stmtId: '10-20', compiler: 'clang-18', cells: { o0w: 'a', o0ko: 'b', o2w: 'S', o2ko: 'S' } };
  // T restores S: toggled w 'Tw' differs from toggled ko 'Tk'; one-sided also says restored (Tw != S)
  const restoring = row({ toggleId: 'no-builtin', toggle: '-fno-builtin', restored: true, w: side('k1', '-fno-builtin', 'Tw'), ko: side('k2', '-fno-builtin', 'Tk') });
  // T changes the function elsewhere but does not restore S: both sides 'X'; one-sided says restored (X != S)
  const elsewhere = row({ toggleId: 'wrapv', toggle: '-fwrapv', restored: false, w: side('k3', '-fwrapv', 'X'), ko: side('k4', '-fwrapv', 'X') });
  // T does nothing to the function: both 'S'
  const inert = row({ toggleId: 'no-strict-aliasing', toggle: '-fno-strict-aliasing', restored: false, w: side('k5', '-fno-strict-aliasing', 'S'), ko: side('k6', '-fno-strict-aliasing', 'S') });
  assert.equal(oneSidedReading(restoring, stock), true);
  assert.equal(oneSidedReading(elsewhere, stock), true);
  assert.equal(oneSidedReading(inert, stock), false);
  assert.equal(oneSidedReading(row({ level: '-O0', w: side('k', '-fwrapv', 'b', '-O0') }), stock), false, '-O0 rows compare with the stock -O0 knockout');
  assert.equal(oneSidedReading(restoring, { cells: null }), null);
  const d = oneSidedDisagreements([restoring, elsewhere, inert, row({ restored: null })], [stock]);
  assert.deepEqual(d, { rows: 3, disagree: 1, falseRestored: 1, falseNotRestored: 0, byToggle: { 'no-builtin': { rows: 1, disagree: 0 }, wrapv: { rows: 1, disagree: 1 }, 'no-strict-aliasing': { rows: 1, disagree: 0 } } });
});
