import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fsCandidateStmts, restrictUnits, idea1Candidates, t1Score, compileCount, jaccard, c1Summary, unitsFromRows, koCellCompiled,
} from '../lib/c1.mjs';
import { fsObj, fsRow, fsFile, koRows } from './fixtures/synth.mjs';

// file f1: a loop wipe 100-160 holding its store 120-140; a call 200-230; an if 300-400
// file f2: one statement 50-80, not labelled; file f3: refused by clang
const KO = [
  ...koRows('f1', '100-160', { clang: 'NULLIFIED', gcc: 'NULLIFIED', filterF: true, kind: 'for' }),
  ...koRows('f1', '120-140', { clang: 'NULLIFIED', gcc: 'LIVE', filterF: true }),
  ...koRows('f1', '200-230', { clang: 'LIVE', gcc: 'LIVE', filterF: true }),
  ...koRows('f1', '300-400', { clang: 'NULLIFIED', gcc: 'NULLIFIED', filterF: false, kind: 'if' }),
  ...koRows('f1', '310-320', { clang: 'UNABLATABLE', gcc: 'UNABLATABLE', reason: 'not-ablatable:inside-macro-unit' }),
  ...koRows('f2', '50-80', { clang: 'NULLIFIED', gcc: 'NULLIFIED', filterF: true }),
  ...['clang-18', 'gcc-13'].flatMap((compiler) => ['-O0', '-O2'].map((level) => ({ schema: 'ko-v1', id: 'f3', stmtId: null, compiler, level, class: 'UNABLATABLE', changed: null, reason: 'file-refused-by-clang', kind: null, filterF: null }))),
];

const FS = new Map([
  ['f1', fsFile('f1', 'h', '-O2', [fsObj(0, 'k', 32)], [
    fsRow(0, 'k', { stmtId: '120-140' }),
    fsRow(0, 'k', { stmtId: '200-230', valueConst: false, kind: 'call', unknown: true }),
    fsRow(0, 'k', { stmtId: null, line: 50 }),
  ])],
  ['f2', fsFile('f2', 'g', '-O2', [], [])],
  ['f3', { id: 'f3', ok: false, objects: [], rows: [] }],
]);
const LABELS = [{ id: 'f1', erasers: [{ stmtId: '100-160', object: 'k' }, { stmtId: '200-230', object: 'k' }] }];

test('which ko rows were compiled', () => {
  assert.equal(koCellCompiled({ stmtId: '1-2', reason: null }), true);
  assert.equal(koCellCompiled({ stmtId: '1-2', reason: 'control-not-held' }), true);
  assert.equal(koCellCompiled({ stmtId: '1-2', reason: 'not-ablatable:inside-macro-unit' }), false);
  assert.equal(koCellCompiled({ stmtId: '1-2', reason: 'knockout-refused' }), false);
  assert.equal(koCellCompiled({ stmtId: null, reason: 'file-refused-by-clang' }), false);
});

test('final-store candidate statements: value filter, unfiltered, unmapped rows', () => {
  const f = fsCandidateStmts(FS.get('f1'));
  assert.deepEqual(f.stmtIds, ['120-140']);
  assert.equal(f.unmapped.length, 1);
  assert.deepEqual(fsCandidateStmts(FS.get('f1'), { valueFilter: false }).stmtIds, ['120-140', '200-230']);
  assert.deepEqual(fsCandidateStmts(FS.get('f3')).stmtIds, []);
  assert.deepEqual(fsCandidateStmts(fsFile('x', 'h', '-O2', [], [fsRow(0, 'k', { stmtId: '1-5', stmtAlt: ['1-5~1'] })])).stmtIds, ['1-5', '1-5~1']);
});

test('restriction: exact keeps the proposed statement, enclosing also its ancestors', () => {
  const units = unitsFromRows(KO);
  const by = new Map([['f1', ['120-140']]]);
  assert.deepEqual([...restrictUnits(units, by, 'exact')], ['f1|120-140']);
  assert.deepEqual([...restrictUnits(units, by, 'enclosing')].sort(), ['f1|100-160', 'f1|120-140']);
});

test('idea 1 candidates: NULLIFIED on either vendor and F', () => {
  const units = unitsFromRows(KO);
  assert.deepEqual(idea1Candidates(units).map((c) => `${c.id}|${c.stmtId}`).sort(), ['f1|100-160', 'f1|120-140', 'f2|50-80']);
  assert.deepEqual(idea1Candidates(units, new Set(['f1|120-140', 'f1|300-400'])).map((c) => c.stmtId), ['120-140']);
});

test('T1 by nesting: an eraser is found by a candidate equal to, inside or around it', () => {
  const s = t1Score([{ id: 'f1', stmtId: '120-140' }, { id: 'f1', stmtId: '300-400' }], LABELS);
  assert.deepEqual([s.recall.n, s.recall.d, s.candidates, s.wipeCandidates, s.nonWipe], [1, 2, 2, 1, 1]);
  const none = t1Score([], [{ id: 'f9', erasers: [{ stmtId: null, object: 'p' }] }]);
  assert.deepEqual([none.erasers, none.erasersWithoutStatement, none.recall.n], [1, 1, 0]);
});

test('compiles: compiled knockout cells plus one as-written cell per (compiler, level) of a file', () => {
  const all = compileCount(KO);
  assert.deepEqual(all, { units: 5, files: 2, koCells: 20, wCells: 8, total: 28 });
  const some = compileCount(KO, new Set(['f1|120-140', 'f1|310-320']));
  assert.deepEqual(some, { units: 1, files: 1, koCells: 4, wCells: 4, total: 8 });
});

test('jaccard', () => {
  assert.deepEqual(jaccard(['a', 'b'], ['b', 'c']), { intersection: 1, union: 3, onlyFirst: 1, onlySecond: 1, value: 1 / 3 });
  assert.equal(jaccard([], []).value, null);
});

test('c1Summary end to end on a synthetic split', () => {
  const s = c1Summary({ koRows: KO, fsFiles: FS, labels: LABELS });
  assert.equal(s.idea1.candidatesAll, 3);
  assert.deepEqual([s.idea1.t1Labelled.recall.n, s.idea1.t1Labelled.candidates], [1, 2]);
  assert.equal(s.idea1.compiles.total, 28);
  assert.deepEqual(s.prefilter, { filesAnalysed: 3, compilesPerFile: 2, compiles: 6 });
  const vf = s.rowSets.valueFilter;
  assert.equal(vf.fsCandidateUnits, 2, 'one mapped statement and one unmapped row');
  assert.deepEqual([vf.jaccardWithIdea1.all.intersection, vf.jaccardWithIdea1.all.union], [1, 4]);
  assert.deepEqual([vf.jaccardWithIdea1.allMappedOnly.intersection, vf.jaccardWithIdea1.allMappedOnly.union], [1, 3]);
  const ex = vf.modes.exact;
  assert.deepEqual([ex.restrictedUnits, ex.candidatesAll, ex.t1Labelled.recall.n, ex.compiles.total, ex.compilesWithPrefilter], [1, 1, 1, 8, 14]);
  assert.equal(ex.recallLossPoints, 0);
  assert.equal(ex.compileRatio, 8 / 28);
  const en = vf.modes.enclosing;
  assert.deepEqual([en.restrictedUnits, en.candidatesAll, en.compiles.total], [2, 2, 12]);
  const un = s.rowSets.unfiltered.modes.exact;
  assert.equal(un.restrictedUnits, 2);
  assert.equal(un.candidatesAll, 1, '200-230 is LIVE: restricted but not a candidate');
});
