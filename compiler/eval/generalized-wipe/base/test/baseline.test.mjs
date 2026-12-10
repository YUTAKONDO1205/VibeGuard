// Pure tests of the baseline runner's held-out and T3 parts: argument parsing,
// held-out row selection, path resolution, the L3 truth reader, the two T3
// decisions, the T3 summary and the rate-table prediction. No compiler, no lab.
// The synthetic inputs (sources that spell wipes, rule evidence) live in
// test/fixtures/synth-split/; this file spells none of them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, selectHeldoutRows, resolveRel, isLabRel, recordedPath, heldoutOutAllowed, scrubPaths } from '../baseline/heldout.mjs';
import { readT3Truth, hookDecision, lineRangeOf, objectOfEvidence, ruleDecision, summariseT3, T3_TRUTH_SCHEMA } from '../baseline/t3.mjs';
import { majorityTable, tableCells, predictCell, ELIM, SURV } from '../baseline/rate.mjs';

const FX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'synth-split');
const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
const fx = (f) => readFileSync(join(FX, f));
const fxJson = (f) => JSON.parse(fx(f).toString('utf8'));
const sha = (b) => createHash('sha256').update(b).digest('hex');
const code = (fn) => { try { fn(); } catch (e) { return e.exitCode ?? 'thrown'; } return 'no throw'; };

test('parseArgs: defaults, the held-out split, and every refusal is exit 4', () => {
  assert.deepEqual(parseArgs([]), { split: 'dev', conc: 8, check: false, manifest: null, l3: null, out: null });
  assert.deepEqual(parseArgs(['--split', 'heldout', '--conc', '3', '--manifest', 'm.json', '--l3', 't.json', '--out', 'o.json']),
    { split: 'heldout', conc: 3, check: false, manifest: 'm.json', l3: 't.json', out: 'o.json' });
  assert.equal(parseArgs(['--check']).check, true);
  for (const bad of [['--split', 'test'], ['--conc', '0'], ['--conc', 'x'], ['--conc'], ['--bogus'],
    ['--check', '--split', 'heldout'], ['--check', '--out', 'o.json'], ['--manifest', 'm.json'], ['--split', '--check']]) {
    assert.equal(code(() => parseArgs(bad)), 4, bad.join(' '));
  }
});

test('selectHeldoutRows reads only id, path, pathBase, fn, sha256 of held-out rows', () => {
  const m = fxJson('manifest.json');
  const rows = selectHeldoutRows(m);
  assert.deepEqual(rows.map((r) => r.id), ['s_badsha', 's_explicit', 's_loop', 's_missing', 's_refused', 's_removable']);
  for (const r of rows) assert.deepEqual(Object.keys(r), ['id', 'path', 'pathBase', 'fn', 'sha256']);
  const text = JSON.stringify(rows);
  assert.ok(!/DECOY/.test(text), 'a planted-truth or scenario value reached the selected rows');
  assert.deepEqual(selectHeldoutRows(m.rows), rows, 'an array manifest reads the same');
  assert.throws(() => selectHeldoutRows({}), /no rows/);
  assert.throws(() => selectHeldoutRows([{ id: 'a', path: 'p', split: 'heldout' }]), /lacks id, path or fn/);
  assert.throws(() => selectHeldoutRows([{ id: 'a', path: 'p', fn: 'f', split: 'heldout' }, { id: 'a', path: 'q', fn: 'f', split: 'heldout' }]), /duplicate/);
  assert.deepEqual(selectHeldoutRows([{ id: 'a', path: 'p', fn: 'f', split: 'heldout' }]), [{ id: 'a', path: 'p', pathBase: null, fn: 'f', sha256: null }]);
});

test('paths: lab rows resolve under LAB, repo rows under the repository, nothing recorded is absolute', () => {
  const where = { repo: '/r/repo', lab: '/l/lab/' };
  assert.equal(isLabRel('gw-corpus/census/a.c'), true);
  assert.equal(isLabRel('x/a.c', 'lab'), true);
  assert.equal(isLabRel('compiler/x.c', 'repo'), false);
  assert.equal(resolveRel('gw-corpus/l3/a.c', where), '/l/lab/gw-corpus/l3/a.c');
  assert.equal(resolveRel('d2/a.c', { ...where, pathBase: 'lab' }), '/l/lab/d2/a.c');
  assert.equal(resolveRel('compiler/a.c', { ...where, pathBase: 'repo' }), '/r/repo/compiler/a.c');
  assert.equal(resolveRel('compiler/a.c', where), '/r/repo/compiler/a.c');
  assert.equal(code(() => resolveRel('gw-corpus/a.c', { repo: '/r', lab: '' })), 4);
  assert.throws(() => resolveRel('a.c', { ...where, pathBase: 'elsewhere' }), /unknown pathBase/);
  assert.equal(recordedPath('/l/lab/gw-corpus/l3/truth.json', where), 'gw-corpus/l3/truth.json');
  assert.equal(recordedPath('/r/repo/compiler/x/m.json', where), 'compiler/x/m.json');
  assert.equal(recordedPath('/tmp/scratch/m.json', where), 'm.json');
  assert.equal(recordedPath('C:\\Users\\u\\m.json', { repo: 'C:\\Users\\u\\repo', lab: null }), 'm.json');
});

test('the synthetic fixtures are self-consistent (sha256 and the deleted lines)', () => {
  const m = fxJson('manifest.json');
  for (const r of m.rows.filter((x) => x.id !== 's_badsha' && x.id !== 's_missing')) {
    assert.equal(sha(fx(r.path.split('/').pop())), r.sha256, r.id);
  }
  assert.equal(m.rows.find((x) => x.id === 's_badsha').sha256, '0'.repeat(64), 'one row whose bytes do not match (a problem, exit 2)');
  assert.equal(m.rows.find((x) => x.id === 's_missing').path, 'gw-corpus/synth-split/absent.c', 'one row whose file does not exist (a problem, exit 2)');
  const t = fxJson('l3-truth.json');
  for (const p of t.plants) {
    const plant = fx(p.labPath.split('/').pop()), source = fx(p.sourcePath.split('/').pop());
    assert.equal(sha(plant), p.sha256, p.id);
    assert.equal(sha(source), p.sourceSha256, p.id);
    const pl = plant.toString('utf8').split('\n'), sl = source.toString('utf8').split('\n');
    assert.equal(pl.length, sl.length, 'a deletion keeps the line count');
    for (const d of p.deleted) {
      assert.equal(sl[d.beginLine - 1], d.text);
      assert.equal(pl[d.beginLine - 1].trim(), ';');
    }
    assert.deepEqual(pl.filter((l, i) => l !== sl[i]).length, p.deleted.length);
  }
  // one plant and one original per resolution branch
  assert.deepEqual(t.plants.map((p) => [isLabRel(p.labPath), isLabRel(p.sourcePath)]), [[true, false], [false, true]]);
});

test('readT3Truth: the fixture, and each malformed file it refuses', () => {
  const t = fxJson('l3-truth.json');
  const r = readT3Truth(t);
  assert.equal(r.meta.schema, T3_TRUTH_SCHEMA);
  assert.equal(r.meta.plants, 2);
  assert.deepEqual(r.plants.map((p) => [p.id, p.sourceId, p.fn, p.plantedObjects]),
    [['l3s_removable', 's_removable', 'seal_box', ['key']], ['l3s_explicit', 's_explicit', 'sign_msg', ['secret']]]);
  const clone = () => JSON.parse(JSON.stringify(t));
  const bad = [
    (x) => { x.schema = 'gw-l3-truth-v0'; },
    (x) => { delete x.plants; },
    (x) => { delete x.plants[0].sourcePath; },
    (x) => { x.plants[1].id = x.plants[0].id; },
    (x) => { x.plants[0].deleted = []; },
    (x) => { x.plants[1].sourceId = x.plants[0].id; },
  ];
  for (const [i, mutate] of bad.entries()) { const x = clone(); mutate(x); assert.throws(() => readT3Truth(x), Error, `mutation ${i}`); }
  // objects merged across ranges, de-duplicated, nulls dropped
  const x = clone();
  x.plants[0].deleted = [{ beginLine: 1, endLine: 1, objects: ['a', null] }, { beginLine: 3, endLine: 4, objects: ['a', 'b'] }];
  assert.deepEqual(readT3Truth(x).plants[0].plantedObjects, ['a', 'b']);
});

test('hookDecision: ELIMINATED and NO_WIPE_FOUND flag, SURVIVED does not, the rest is no answer', () => {
  assert.deepEqual(hookDecision('ELIMINATED'), { flagged: true, flaggedStrict: true });
  assert.deepEqual(hookDecision('NO_WIPE_FOUND'), { flagged: true, flaggedStrict: false });
  assert.deepEqual(hookDecision('SURVIVED'), { flagged: false, flaggedStrict: false });
  for (const r of ['FUNC_NOT_FOUND', 'UNDECIDED', 'HOOK_ERROR', 'NOT_READ', undefined, null]) {
    assert.deepEqual(hookDecision(r), { flagged: null, flaggedStrict: null }, String(r));
  }
});

test('lineRangeOf maps a byte range to its first and last line', () => {
  const b = Buffer.from('ab\ncd{\n x;\n}\nz\n');
  const open = b.indexOf('{'), close = b.indexOf('}');
  assert.deepEqual(lineRangeOf(b, open, close + 1), [2, 4]);
  assert.deepEqual(lineRangeOf(b, 0, 2), [1, 1]);
  assert.deepEqual(lineRangeOf(b, 0, 3), [1, 1], 'a range ending on its newline stays on that line');
  assert.deepEqual(lineRangeOf(b, 3, 4), [2, 2]);
  assert.deepEqual(lineRangeOf(Buffer.from('é\n{}'), 3, 5), [2, 2], 'offsets are bytes, not characters');
  assert.throws(() => lineRangeOf(b, 100, 101), /outside/);
});

test('ruleDecision: in the target function, in the file, unknown body, rule not measured', () => {
  const findings = fxJson('rule-findings.json');
  assert.equal(objectOfEvidence(findings[0].evidence), 'key');
  assert.equal(objectOfEvidence(findings[1].evidence), 'ctx->key');
  assert.equal(objectOfEvidence('no evidence here'), null);
  const d = ruleDecision(findings, [6, 14]);
  assert.equal(d.flagged, true);
  assert.equal(d.flaggedInFile, true);
  assert.deepEqual(d.objects, ['key']);
  assert.deepEqual(d.findings.map((f) => f.inTargetFn), [true, false, true]);
  assert.deepEqual(d.findings[1], { line: 2, object: 'ctx->key', confidence: 'low', inTargetFn: false });
  const outside = ruleDecision(findings.slice(1, 2), [6, 14]);
  assert.equal(outside.flagged, false);
  assert.equal(outside.flaggedInFile, true);
  assert.deepEqual(outside.objects, []);
  const unknown = ruleDecision(findings, null);
  assert.equal(unknown.flagged, null);
  assert.equal(unknown.flaggedInFile, true);
  assert.deepEqual(ruleDecision([], [1, 2]), { flagged: false, flaggedInFile: false, objects: [], findings: [] });
  assert.equal(ruleDecision(null, [1, 2]), null);
});

test('summariseT3 counts recall over every plant and false alarms over every original', () => {
  const vg = (flagged, flaggedInFile = flagged) => ({ flagged, flaggedInFile, objects: [], findings: [] });
  const hk = (result) => ({ result, ...hookDecision(result) });
  const rows = [
    { kind: 'plant', vgMem006: vg(true), hook: hk('NO_WIPE_FOUND') },
    { kind: 'plant', vgMem006: vg(false, true), hook: hk('ELIMINATED') },
    { kind: 'plant', vgMem006: vg(null, false), hook: hk('SURVIVED') },
    { kind: 'plant', vgMem006: vg(false), hook: hk('UNDECIDED') },
    { kind: 'original', vgMem006: vg(true), hook: hk('ELIMINATED') },
    { kind: 'original', vgMem006: vg(false), hook: hk('SURVIVED') },
  ];
  const s = summariseT3(rows);
  assert.equal(s.plants, 4);
  assert.equal(s.originals, 2);
  assert.deepEqual(s.hook.plants, { n: 4, answered: 3, flagged: 2, overAll: 0.5, overAnswered: 0.6667, byResult: { NO_WIPE_FOUND: 1, ELIMINATED: 1, SURVIVED: 1, UNDECIDED: 1 } });
  assert.equal(s.hook.recall, 0.5);
  assert.equal(s.hook.falseAlarmRate, 0.5);
  assert.deepEqual(s.hook.strict.plants, { n: 4, answered: 3, flagged: 1, overAll: 0.25, overAnswered: 0.3333 });
  assert.equal(s.hook.strict.falseAlarmRate, 0.5);
  assert.deepEqual(s.vgMem006.plants, { n: 4, answered: 3, flagged: 1, overAll: 0.25, overAnswered: 0.3333 });
  assert.deepEqual(s.vgMem006.inFile.plants, { n: 4, answered: 4, flagged: 2, overAll: 0.5, overAnswered: 0.5 });
  assert.equal(s.vgMem006.recall, 0.25);
  assert.equal(s.vgMem006.falseAlarmRate, 0.5);
  const unmeasured = summariseT3(rows.map((r) => ({ ...r, vgMem006: null })));
  assert.deepEqual(unmeasured.vgMem006, { notMeasured: true });
  assert.equal(summariseT3([]).hook.recall, null);
});

test('the rate predictor is fixed from training rows and answers only cells it has seen', () => {
  const rows = [
    { idiom: 'removable', cc: 'clang-18', opt: '-O2', verdict: ELIM },
    { idiom: 'removable', cc: 'clang-18', opt: '-O2', verdict: ELIM },
    { idiom: 'removable', cc: 'clang-18', opt: '-O2', verdict: SURV },
    { idiom: 'removable', cc: 'gcc-13', opt: '-O2', verdict: ELIM },
    { idiom: 'removable', cc: 'gcc-13', opt: '-O2', verdict: SURV },
    { idiom: 'nonremovable', cc: 'gcc-13', opt: '-O0', verdict: SURV },
    { idiom: 'nonremovable', cc: 'gcc-13', opt: '-O0', verdict: 'COMPILE_ERROR' },
  ];
  const t = majorityTable(rows);
  assert.deepEqual(tableCells(t), [
    { key: 'nonremovable/gcc-13/-O0', num: 0, den: 1, predict: SURV },
    { key: 'removable/clang-18/-O2', num: 2, den: 3, predict: ELIM },
    { key: 'removable/gcc-13/-O2', num: 1, den: 2, predict: SURV },
  ]);
  assert.deepEqual(predictCell(t, { idiom: 'removable', cc: 'clang-18', opt: '-O2' }), { cell: 'removable/clang-18/-O2', predict: ELIM });
  assert.deepEqual(predictCell(t, { idiom: 'removable', cc: 'gcc-13', opt: '-O2' }), { cell: 'removable/gcc-13/-O2', predict: SURV }, 'a tie is not a majority');
  assert.deepEqual(predictCell(t, { idiom: 'both', cc: 'gcc-13', opt: '-O2' }), { cell: 'both/gcc-13/-O2', predict: null });
  assert.deepEqual(predictCell(t, { idiom: null, cc: 'gcc-13', opt: '-O2' }), { cell: null, predict: null });
});

test('scrubPaths: an error line is recorded with no absolute path', () => {
  const roots = ['/l/lab', '/mnt/c/r/repo'];
  assert.equal(scrubPaths("ENOENT: no such file or directory, open '/l/lab/gw-corpus/l3/x.c'", roots),
    "ENOENT: no such file or directory, open 'gw-corpus/l3/x.c'");
  assert.equal(scrubPaths('clang refused the file: /mnt/c/r/repo/compiler/a.c:3:1: error', roots), 'clang refused the file: compiler/a.c:3:1: error');
  assert.equal(scrubPaths('open /root/other/a.c failed', roots), 'open <path> failed');
  assert.equal(scrubPaths('in /tmp/check_wipe_x1/w.c: oops', []), 'in <path>: oops');
  assert.equal(scrubPaths('C:\\Users\\u\\a.c missing', []), '<path> missing');
  assert.equal(scrubPaths('function f with a body not found in the AST', roots), 'function f with a body not found in the AST');
  // the guard run-baseline.mjs applies before writing
  for (const s of ["open '/l/lab/a'", '/mnt/c/r/repo/b', '/home/x/y', 'C:\\Users\\x']) {
    assert.ok(!/\/(?:home|root|mnt|Users)\//.test(scrubPaths(s, roots)), s);
  }
});

test('the held-out output may not be written inside the repository', () => {
  assert.equal(heldoutOutAllowed(join(REPO, 'compiler', 'eval', 'x.json'), REPO), false);
  assert.equal(heldoutOutAllowed(REPO, REPO), false);
  assert.equal(heldoutOutAllowed('/l/lab/gw-base/baseline-heldout.json', '/r/repo'), true);
  assert.equal(heldoutOutAllowed('/r/repo-other/x.json', '/r/repo'), true, 'a sibling whose name starts like the repository is outside it');
  assert.equal(heldoutOutAllowed('C:\\r\\repo\\x.json', 'C:\\r\\repo'), false);
});
