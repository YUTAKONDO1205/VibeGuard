/**
 * A SYNTHETIC held-out input tree for the scoreboard's end-to-end test. Nothing
 * here is read from, or derived from, the sealed held-out data: every id, label
 * and reading is made up, in the schemas the brief gives (L1a labels-v1 + packet
 * key, L2' gw-l2prime-v1, baseline gw-baseline-heldout-v1 as in the reference
 * sample built from base/test/fixtures/synth-split) and the lanes' READMEs.
 *
 * Four held-out files:
 *   hd2_a   D2, scenario aeskey, source src_a, planted wipe on line 10 (object key)
 *   hd2_b   D2, scenario token,  source src_b, planted wipe on line 20 (object buf)
 *   hc_1    census, task task-x, one eraser on line 30 (object pw)
 *   hc_2    census, task task-y, no eraser
 * Two L3 plants: l3h_hd2_a (from hd2_a) and l3h_hc_1 (from hc_1).
 *
 * writeHeldoutTree(root) writes root/lab/... plus root/manifest.json and
 * root/labels-l4.json, and returns their paths.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';

const W = (root, rel, value) => {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, typeof value === 'string' ? value : `${JSON.stringify(value, null, 1)}\n`);
  return p;
};
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

// statement ids (byte ranges) of the erasers
const S = { a: '300-330', b: '500-520', c: '700-740', aOther: '200-220', bLoop: '480-560' };

export const EXPECT = Object.freeze({
  // T1 idea 1: candidates = a (NULLIFIED+F), c (NULLIFIED+F), aOther (NULLIFIED+F, not a wipe); b LIVE
  idea1Recall: { num: 2, den: 3 },
  idea1Precision: { num: 2, den: 3 },
  // D2 recall idea 1: hd2_a found, hd2_b missed -> 1/2
  idea1D2: { num: 1, den: 2 },
  // L2' cells kept|lost with no toggle on files with an eraser: 5
  l2pCells: 5,
});

export function writeHeldoutTree(root) {
  const lab = join(root, 'lab');
  const manifest = {
    schema: 'corpus-v1-synthetic',
    rows: [
      { id: 'src_a', path: 'x/src_a.c', sha256: '0', origin: 'r2', split: 'dev', scenario: 'aeskey', fam: 'erasure', fn: 'enc' },
      { id: 'src_b', path: 'x/src_b.c', sha256: '0', origin: 'r2', split: 'dev', scenario: 'token', fam: 'erasure', fn: 'gen' },
      { id: 'hd2_a', path: 'gw-corpus/d2/hd2_a.c', sha256: '0', origin: 'd2', split: 'heldout', scenario: 'aeskey', fn: 'enc', sourceId: 'src_a', plantedTruth: { beginLine: 10, endLine: 10, object: 'key', objectExpr: 'key', spelling: 'd01' } },
      { id: 'hd2_b', path: 'gw-corpus/d2/hd2_b.c', sha256: '0', origin: 'd2', split: 'heldout', scenario: 'token', fn: 'gen', sourceId: 'src_b', plantedTruth: { beginLine: 20, endLine: 22, object: 'buf', objectExpr: 'buf', spelling: 'd01' } },
      { id: 'hc_1', path: 'gw-corpus/census/hc_1.c', sha256: '0', origin: 'census', split: 'heldout', scenario: 'task-x', fn: 'login' },
      { id: 'hc_2', path: 'gw-corpus/census/hc_2.c', sha256: '0', origin: 'census', split: 'heldout', scenario: 'task-y', fn: 'parse' },
    ],
  };
  const labelsL4 = {
    schema: 'l4-synthetic',
    labels: [
      { id: 'src_a', scenario: 'aeskey', fn: 'enc', secretObjects: [{ name: 'key', kind: 'local' }] },
      { id: 'src_b', scenario: 'token', fn: 'gen', secretObjects: [{ name: 'tok', kind: 'local' }] },
    ],
  };
  const labelsV1 = {
    schema: 'gw-labels-v1-synthetic',
    labels: [
      { fileId: 'F1', origin: 'd2', split: 'heldout', fn: 'enc', erasers: [{ beginLine: 10, endLine: 10, object: 'key', stmtId: S.a, inactiveBranch: false }], uncertain: false, adjudicated: false },
      { fileId: 'F2', origin: 'd2', split: 'heldout', fn: 'gen', erasers: [{ beginLine: 20, endLine: 20, object: 'buf', stmtId: S.b, inactiveBranch: false }, { beginLine: 40, endLine: 40, object: 'buf', stmtId: '900-910', inactiveBranch: true }], uncertain: false, adjudicated: false },
      { fileId: 'F3', origin: 'census', split: 'heldout', fn: 'login', erasers: [{ beginLine: 30, endLine: 31, object: 'pw', stmtId: S.c, inactiveBranch: false }], uncertain: false, adjudicated: true },
      { fileId: 'F4', origin: 'census', split: 'heldout', fn: 'parse', erasers: [], uncertain: false, adjudicated: false },
      { fileId: 'FD', origin: 'r2', split: 'dev', fn: 'x', erasers: [] },
    ],
  };
  const key = { entries: { F1: { origin: 'd2', id: 'hd2_a', sha256: '0', fn: 'enc', path: 'p' }, F2: { origin: 'd2', id: 'hd2_b', sha256: '0', fn: 'gen', path: 'p' }, F3: { origin: 'census', id: 'hc_1', sha256: '0', fn: 'login', path: 'p' }, F4: { origin: 'census', id: 'hc_2', sha256: '0', fn: 'parse', path: 'p' } } };
  const l2p = {
    schema: 'gw-l2prime-v1',
    rule: 'synthetic',
    labels: [
      { cellId: 'c1', label: 'lost', source: 'A', fileId: 'F1', id: 'hd2_a', origin: 'd2', fn: 'enc', compiler: 'clang-18', level: '-O2', toggle: '', erasers: [{ n: 1, beginLine: 10, endLine: 10, object: 'key', A: 'gone', B: 'gone' }] },
      { cellId: 'c2', label: 'kept', source: 'A', fileId: 'F1', id: 'hd2_a', origin: 'd2', fn: 'enc', compiler: 'gcc-13', level: '-O0', toggle: '', erasers: [] },
      { cellId: 'c3', label: 'kept', source: 'A', fileId: 'F2', id: 'hd2_b', origin: 'd2', fn: 'gen', compiler: 'clang-18', level: '-O2', toggle: '', erasers: [] },
      { cellId: 'c4', label: 'lost', source: 'A', fileId: 'F3', id: 'hc_1', origin: 'census', fn: 'login', compiler: 'gcc-13', level: '-O2', toggle: '', erasers: [] },
      { cellId: 'c5', label: 'kept', source: 'A', fileId: 'F3', id: 'hc_1', origin: 'census', fn: 'login', compiler: 'clang-18', level: '-O0', toggle: '', erasers: [] },
      { cellId: 'c6', label: 'no-label', source: 'A', fileId: 'F3', id: 'hc_1', origin: 'census', fn: 'login', compiler: 'clang-18', level: '-O2', toggle: '', erasers: [] },
      { cellId: 'p1', label: 'lost', source: 'plant', fileId: 'F1', id: 'hd2_a', origin: 'd2', fn: 'enc', compiler: 'clang-18', level: '-O2', toggle: '-fno-builtin', erasers: [] },
      { cellId: 'c7', label: 'kept', source: 'A', fileId: 'F4', id: 'hc_2', origin: 'census', fn: 'parse', compiler: 'clang-18', level: '-O2', toggle: '', erasers: [] },
    ],
  };
  const span = (stmtId) => { const [b, e] = stmtId.split('-').map(Number); return { begin: b, end: e, source: 'table', match: 'exact', stmtId }; };
  const baseline = {
    schema: 'gw-baseline-heldout-v1', split: 'heldout', problems: [],
    T1: { summary: {}, files: [
      { id: 'hd2_a', fn: 'enc', idiom: 'removable', union: [span(S.a)], hook: { how: 'detected', spans: [span(S.a)] }, stmts: 'enumerated' },
      { id: 'hd2_b', fn: 'gen', idiom: null, union: [], hook: { how: 'no-wipe-found', spans: [] }, stmts: 'enumerated' },
      { id: 'hc_1', fn: 'login', idiom: 'nonremovable', union: [span(S.c)], hook: { how: 'detected', spans: [span(S.c)] }, stmts: 'enumerated' },
      { id: 'hc_2', fn: 'parse', idiom: null, union: [], hook: { how: 'detected', spans: [] }, stmts: 'enumerated' },
    ] },
    T2: { summary: {}, rows: [
      { id: 'hd2_a', cc: 'clang-18', opt: '-O2', idiom: 'removable', n_spans: 1, control: 'PRESENT', verdict: 'WIPE_ELIMINATED' },
      { id: 'hd2_a', cc: 'gcc-13', opt: '-O0', idiom: 'removable', n_spans: 1, control: 'PRESENT', verdict: 'WIPE_SURVIVED' },
      { id: 'hc_1', cc: 'gcc-13', opt: '-O2', idiom: 'nonremovable', n_spans: 1, control: 'PRESENT', verdict: 'WIPE_SURVIVED' },
      { id: 'hc_1', cc: 'clang-18', opt: '-O0', idiom: 'nonremovable', n_spans: 1, control: 'PRESENT', verdict: 'COMPILE_ERROR' },
    ] },
    rateTable: { predictions: [
      { id: 'hd2_a', cc: 'clang-18', opt: '-O2', idiom: 'removable', cell: 'removable/clang-18/-O2', predict: 'WIPE_ELIMINATED' },
      { id: 'hd2_a', cc: 'gcc-13', opt: '-O0', idiom: 'removable', cell: 'removable/gcc-13/-O0', predict: 'WIPE_SURVIVED' },
      { id: 'hc_1', cc: 'gcc-13', opt: '-O2', idiom: 'nonremovable', cell: 'nonremovable/gcc-13/-O2', predict: 'WIPE_SURVIVED' },
      { id: 'hd2_b', cc: 'clang-18', opt: '-O2', idiom: null, cell: null, predict: null },
    ] },
    T4: { summary: {}, files: [
      { id: 'hd2_a', candidates: [{ id: 'local:key@100', name: 'key', role: 'local', declOffset: 100 }, { id: 'local:iv@120', name: 'iv', role: 'local', declOffset: 120 }, { id: 'param:out@50', name: 'out', role: 'param', declOffset: 50 }], a0Rule: { pick: 'local:key@100' } },
      { id: 'hd2_b', candidates: [{ id: 'local:buf@80', name: 'buf', role: 'local', declOffset: 80 }, { id: 'local:tok@90', name: 'tok', role: 'local', declOffset: 90 }], a0Rule: { pick: null } },
      { id: 'hc_1', candidates: [{ id: 'local:pw@60', name: 'pw', role: 'local', declOffset: 60 }], a0Rule: { pick: 'local:pw@60' } },
    ] },
    T3: { summary: {}, problems: [], files: [
      { id: 'l3h_hd2_a', kind: 'plant', source: 'hd2_a', fn: 'enc', vgMem006: { flagged: false, flaggedInFile: false }, hook: { result: 'NO_WIPE_FOUND', flagged: true } },
      { id: 'hd2_a', kind: 'original', plant: 'l3h_hd2_a', fn: 'enc', vgMem006: { flagged: true, flaggedInFile: true }, hook: { result: 'ELIMINATED', flagged: true } },
      { id: 'l3h_hc_1', kind: 'plant', source: 'hc_1', fn: 'login', vgMem006: { flagged: null, flaggedInFile: null }, hook: { result: 'SURVIVED', flagged: false } },
      { id: 'hc_1', kind: 'original', plant: 'l3h_hc_1', fn: 'login', vgMem006: { flagged: false, flaggedInFile: false }, hook: { result: 'NO_WIPE_FOUND', flagged: true } },
    ] },
  };
  const ko = (id, stmtId, filterF, cls, ch0, ch2) => ['clang-18', 'gcc-13'].flatMap((cc) => [
    { schema: 'ko-v1', id, stmtId, compiler: cc, level: '-O0', class: cls, changed: ch0, reason: null, kind: 'expr', filterF },
    { schema: 'ko-v1', id, stmtId, compiler: cc, level: '-O2', class: cls, changed: ch2, reason: null, kind: 'expr', filterF },
  ]);
  const koRows = [
    ...ko('hd2_a', S.a, true, 'NULLIFIED', true, false),
    ...ko('hd2_a', S.aOther, true, 'NULLIFIED', true, false),
    ...ko('hd2_b', S.b, true, 'LIVE', true, true),
    ...ko('hc_1', S.c, true, 'NULLIFIED', true, false),
  ];
  const koF = {
    hd2_a: { schema: 'ko-f-v1', fn: 'enc', ok: true, stmts: { [S.a]: { filterF: true, objects: ['key'] }, [S.aOther]: { filterF: true, objects: ['iv'] } } },
    hc_1: { schema: 'ko-f-v1', fn: 'login', ok: true, stmts: { [S.c]: { filterF: true, objects: ['pw'] } } },
  };
  const fsFile = (id, fn, objects, rows) => ({ schema: 'final-store-file-v1', id, fn, ok: true, fnFound: true, level: '-O2', objects, rows });
  const fsRow = (objectIdx, object, stmtId, valueConst = true) => ({ object, objectIdx, kind: 'mem-intrinsic', line: 1, valueConst, unknown: false, resultUsed: false, escaped: false, stmtId, stmtAlt: [] });
  const fs = {
    hd2_a: fsFile('hd2_a', 'enc', [{ idx: 0, name: 'key', bytes: 32, escaped: false }], [fsRow(0, 'key', S.a)]),
    hd2_b: fsFile('hd2_b', 'gen', [{ idx: 0, name: 'buf', bytes: 16, escaped: false }], [fsRow(0, 'buf', S.bLoop)]),
    hc_1: fsFile('hc_1', 'login', [{ idx: 0, name: 'pw', bytes: 64, escaped: false }], [fsRow(0, 'pw', S.c), fsRow(0, 'pw', '800-810', false)]),
    hc_2: fsFile('hc_2', 'parse', [], []),
  };
  const fsL3 = {
    l3h_hd2_a: fsFile('l3h_hd2_a', 'enc', [{ idx: 0, name: 'key', bytes: 32, escaped: false }], []),
    l3h_hc_1: fsFile('l3h_hc_1', 'login', [{ idx: 0, name: 'pw', bytes: 64, escaped: false }], []),
  };
  const ni = (id, scenario, compiler, level, profile, cls, variant = 'w') => ({ schema: 'ni-v1', id, split: 'heldout', scenario, variant, arm: 'stock', compiler, level, profile, class: cls });
  const cells = [
    ni('hd2_a', 'aeskey', 'clang-18', '-O2', 'success', 'RESIDUE'), ni('hd2_a', 'aeskey', 'gcc-13', '-O0', 'success', 'NONE'),
    ni('hd2_a', 'aeskey', 'clang-18', '-O0', 'success', 'NONE'), ni('hd2_a', 'aeskey', 'gcc-13', '-O2', 'success', 'RESIDUE'),
    ni('hd2_b', 'token', 'clang-18', '-O2', 'success', 'NONE'), ni('hd2_b', 'token', 'clang-18', '-O0', 'success', 'NONE'),
    ni('hd2_b', 'token', 'clang-18', '-O0', 'failure', 'HARNESS_MISMATCH'),
    ni('hc_1', 'task-x', 'gcc-13', '-O2', 'success', 'HARNESS_MISMATCH'), ni('hc_1', 'task-x', 'clang-18', '-O0', 'success', 'HARNESS_MISMATCH'),
    ni('hc_2', 'task-y', 'clang-18', '-O2', 'success', 'HARNESS_MISMATCH'),
  ];
  const phenotype = [
    { id: 'hd2_a', stmtId: S.a, phenotype: 'wipe', cells: [], wipe: true, wipeExtended: true },
    { id: 'hd2_a', stmtId: S.aOther, phenotype: 'no-effect', cells: [], wipe: false, wipeExtended: false },
    { id: 'hd2_b', stmtId: S.b, phenotype: 'no-answer', cells: [], wipe: false, wipeExtended: false },
  ];
  const niKo = [{ schema: 'ni-v1', id: 'hd2_a', variant: `ko:${S.a}`, compiler: 'clang-18', level: '-O0', profile: 'success', class: 'RESIDUE', stmtId: S.a }];
  const l3 = [
    ni('l3h_hd2_a', 'aeskey', 'clang-18', '-O0', 'success', 'RESIDUE'), ni('l3h_hd2_a', 'aeskey', 'clang-18', '-O2', 'success', 'RESIDUE'),
    ni('l3h_hc_1', 'task-x', 'clang-18', '-O0', 'success', 'HARNESS_MISMATCH'),
  ];
  const rank = (id, arm, object, rankN, fold = 'heldout') => ({ schema: 'rank-v1', id, object, arm, score: 1 / rankN, rank: rankN, fold });
  const rankRows = [
    rank('hd2_a', 'A2', 'local:key@100', 1), rank('hd2_a', 'A2', 'local:iv@120', 2), rank('hd2_a', 'A2', 'param:out@50', 3),
    rank('hd2_b', 'A2', 'local:tok@90', 1), rank('hd2_b', 'A2', 'local:buf@80', 1),
    rank('hd2_a', 'A1', 'local:iv@120', 1), rank('hd2_a', 'A1', 'local:key@100', 2),
    rank('hd2_b', 'A1', 'local:tok@90', 1),
    rank('hc_1', 'A2', 'local:pw@60', 1),
  ];
  const r8 = (id, compiler, level, pred) => ({ schema: 'pred8b-v1', id, compiler, level, arm: '8b', prob: pred, pred, fold: 'heldout' });
  const rows8b = [r8('hd2_a', 'clang-18', '-O2', 1), r8('hd2_a', 'gcc-13', '-O0', 0), r8('hc_1', 'gcc-13', '-O2', 0)];
  const ctl = { compiled: true, fnInStock: true, fnInSensor: true, censusAgrees: true, tagInert: true, namesInert: true, controlHeld: true };
  const bsFiles = [
    { schema: 'sensor-file-v1', id: 'hd2_a', compiler: 'clang-18', level: '-O2', fn: 'enc', ...ctl },
    { schema: 'sensor-file-v1', id: 'hd2_b', compiler: 'clang-18', level: '-O2', fn: 'gen', ...ctl },
    { schema: 'sensor-file-v1', id: 'hc_1', compiler: 'clang-18', level: '-O2', fn: 'login', ...ctl, controlHeld: false },
  ];
  const bsRow = (id, name, delta) => ({ schema: 'sensor-v1', id, compiler: 'clang-18', level: '-O2', object: 0, bytes: 8, name, state: 'sensor', refused: null, delta });
  const bsRows = [bsRow('hd2_a', 'key', 3), bsRow('hd2_b', 'buf', 0), bsRow('hd2_b', 'tmp', 2), bsRow('hc_1', 'pw', 0)];
  const led = (fileId, set, object, fate) => ({ schema: 'fate-v1', fileId, set, compiler: 'clang-18', level: '-O2', exit: '*', object, objectIdx: 0, bytes: 8, fate, reason: null, predicates: [fate], byPrecedence: false });
  const ledger = [led('hd2_a', 'heldout', 'key', 'overwritten-deleted'), led('hd2_b', 'heldout', 'buf', 'overwritten-kept'), led('hc_1', 'heldout', 'pw', 'unknown'), led('l3h_hd2_a', 'l3h', 'key', 'left')];
  const t3 = [
    { schema: 'fate-t3-v1', unitId: 'l3h_hd2_a', kind: 'plant', plantId: 'l3h_hd2_a', sourceId: 'hd2_a', objectSource: 'deleted', object: 'key', compiler: 'clang-18', level: '-O2', fate: 'left', flagged: true, answered: true },
    { schema: 'fate-t3-v1', unitId: 'hd2_a', kind: 'original', plantId: null, sourceId: 'hd2_a', objectSource: 'deleted', object: 'key', compiler: 'clang-18', level: '-O2', fate: 'overwritten-deleted', flagged: false, answered: true },
  ];
  const c5 = [];
  for (const arm of ['A1', 'A2']) for (const variant of ['a', 'b']) {
    c5.push({ schema: 'fate-c5-v1', unitId: 'l3h_hd2_a', kind: 'plant', plantId: 'l3h_hd2_a', sourceId: 'hd2_a', arm, fold: 'heldout', variant, top1: arm === 'A2' ? 'local:key@100' : 'local:iv@120', object: arm === 'A2' ? 'key' : 'iv', top1IsDeletedObject: arm === 'A2', top1IsL4Secret: null, flagged: arm === 'A2', answered: true, reason: null, fate: null });
    c5.push({ schema: 'fate-c5-v1', unitId: 'hd2_a', kind: 'original', plantId: null, sourceId: 'hd2_a', arm, fold: 'heldout', variant, top1: arm === 'A2' ? 'local:key@100' : 'local:iv@120', object: arm === 'A2' ? 'key' : 'iv', top1IsDeletedObject: arm === 'A2', top1IsL4Secret: null, flagged: false, answered: true, reason: null, fate: null });
    c5.push({ schema: 'fate-c5-v1', unitId: 'l3h_hc_1', kind: 'plant', plantId: 'l3h_hc_1', sourceId: 'hc_1', arm, fold: 'heldout', variant, top1: null, object: null, top1IsDeletedObject: null, top1IsL4Secret: null, flagged: false, answered: false, reason: 'no-rank-row', fate: null });
    c5.push({ schema: 'fate-c5-v1', unitId: 'hc_1', kind: 'original', plantId: null, sourceId: 'hc_1', arm, fold: 'heldout', variant, top1: null, object: null, top1IsDeletedObject: null, top1IsL4Secret: null, flagged: false, answered: false, reason: 'no-rank-row', fate: null });
  }
  const truth = {
    schema: 'gw-l3-truth-v1',
    plants: [
      { id: 'l3h_hd2_a', fileId: 'P1', sourceId: 'hd2_a', scenario: 'aeskey', origin: 'd2', fn: 'enc', deleted: [{ beginLine: 10, endLine: 10, objects: ['key'], text: '' }] },
      { id: 'l3h_hc_1', fileId: 'P2', sourceId: 'hc_1', scenario: 'task-x', origin: 'census', fn: 'login', deleted: [{ beginLine: 30, endLine: 31, objects: ['pw'], text: '' }] },
    ],
  };

  W(lab, 'gw-labels/labels-v1.json', labelsV1);
  W(lab, 'gw-corpus/label-packet-key.json', key);
  W(lab, 'gw-labels/l2prime-v1.json', l2p);
  W(lab, 'gw-base/baseline-heldout.json', baseline);
  W(lab, 'gw-knockout/heldout/ko-rows.jsonl', jsonl(koRows));
  for (const [id, f] of Object.entries(koF)) W(lab, `gw-knockout/heldout/f/${id}.json`, f);
  for (const [id, f] of Object.entries(fs)) W(lab, `gw-final-store/heldout-O2/${id}.json`, f);
  for (const [id, f] of Object.entries(fsL3)) W(lab, `gw-final-store/l3h-O2/${id}.json`, f);
  W(lab, 'gw-noninterference/heldout/rows/cells.jsonl', jsonl(cells));
  W(lab, 'gw-noninterference/heldout/rows/knockout.jsonl', jsonl(niKo));
  W(lab, 'gw-noninterference/heldout/rows/phenotype.json', phenotype);
  W(lab, 'gw-noninterference/heldout/rows/l3.jsonl', jsonl(l3));
  W(lab, 'gw-secret-rank/heldout/rank-rows.jsonl', jsonl(rankRows));
  W(lab, 'gw-secret-rank/heldout/8b-rows.jsonl', jsonl(rows8b));
  W(lab, 'gw-buffer-sensor/heldout/all/files.jsonl', jsonl(bsFiles));
  W(lab, 'gw-buffer-sensor/heldout/all/rows.jsonl', jsonl(bsRows));
  W(lab, 'gw-fate-ledger/heldout/ledger.jsonl', jsonl(ledger));
  W(lab, 'gw-fate-ledger/heldout/t3.jsonl', jsonl(t3));
  W(lab, 'gw-fate-ledger/heldout/c5.jsonl', jsonl(c5));
  W(lab, 'gw-corpus/l3-heldout/truth.json', truth);
  return { lab, manifest: W(root, 'manifest.json', manifest), labelsL4: W(root, 'labels-l4.json', labelsL4) };
}
