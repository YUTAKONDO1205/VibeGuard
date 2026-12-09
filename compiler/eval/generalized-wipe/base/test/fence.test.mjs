// The fence of prereg.json, enforced over the tree, with mutation arms that
// prove each rule fires. Every forbidden spelling used here is read from
// prereg.json at run time; this file spells none of them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, copyFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadFence, scanTree, scanText, stripComments, fenceFiles, lanesWithoutTests, laneDirs, GW_ROOT, EXEMPT_LANES,
} from '../lib/fence.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE = join(HERE, '..');
const fence = loadFence();
const ABLATION_CELL = join(GW_ROOT, '..', 'ai-generated', 'lib', 'ablation-cell.mjs');
const T4 = join(BASE, 'baseline', 't4.mjs');

/** A scratch tree shaped like generalized-wipe/, with one lane. */
function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), 'gw-fence-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function place(root, laneRel, content) {
  const p = join(root, ...laneRel.split('/'));
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
  return p;
}
/** A relative import specifier from `fromFile` to `target`, POSIX-style. */
const spec = (fromFile, target) => {
  const r = relative(dirname(fromFile), target).split(sep).join('/');
  return r.startsWith('.') ? r : `./${r}`;
};
const detector = readFileSync(join(BASE, 'lib', 'cells.mjs'), 'utf8');
// The import keyword is assembled so that this file's own text never holds an
// import of a planted shape (the real-tree scan reads this file too).
const IMP = 'im' + 'port';
const EXP = 'ex' + 'port';

test('the fence lists come from prereg.json and are non-empty', () => {
  assert.ok(fence.names.length >= 10);
  assert.ok(fence.imports.length >= 5);
});

test('the current tree is clean, and the scan is not vacuous', () => {
  const r = scanTree();
  assert.deepEqual(r.hits, [], JSON.stringify(r.hits, null, 1));
  for (const f of readdirSync(join(BASE, 'lib'))) assert.ok(r.files.includes(`base/lib/${f}`), `base/lib/${f} was not scanned`);
  assert.ok(r.files.includes('base/run-base.mjs'));
  assert.ok(!r.files.some((f) => f.startsWith('base/baseline/')), 'baseline/ must be exempt');
  assert.ok(!r.files.some((f) => f.startsWith('base/test/fixtures/')), 'test/fixtures/ must be exempt');
  for (const lane of EXEMPT_LANES) assert.ok(!r.files.some((f) => f.startsWith(`${lane}/`)));
});

test('mutation arm: each forbidden name planted in a copy of a detector file is reported', (t) => {
  const root = scratch(t);
  assert.deepEqual(scanTree(root, { fence }).hits, []); // empty tree
  const clean = place(root, 'probe/lib/detector.mjs', detector);
  assert.deepEqual(scanTree(root, { fence }).hits, [], 'the unplanted copy must be clean');
  for (const name of fence.names) {
    writeFileSync(clean, `${detector}\nexport const plantedName = '${name}';\n`);
    const hits = scanTree(root, { fence }).hits;
    assert.equal(hits.length, 1, `${name}: ${JSON.stringify(hits)}`);
    assert.equal(hits[0].kind, 'name');
    assert.equal(hits[0].token, name);
    assert.equal(hits[0].file, 'probe/lib/detector.mjs');
  }
  // as a bare identifier in a comparison, and inside a regex literal
  writeFileSync(clean, `${detector}\nexport const cmp = (n) => n === ${fence.names[0]};\n`);
  assert.equal(scanTree(root, { fence }).hits.length, 1);
  writeFileSync(clean, `${detector}\nexport const re = /\\b(?:${fence.names[1]})\\s*\\(/;\n`);
  assert.equal(scanTree(root, { fence }).hits.length, 1);
});

test('mutation arm: each forbidden import symbol planted is reported', (t) => {
  const root = scratch(t);
  const p = place(root, 'probe/run-probe.mjs', detector);
  for (const sym of fence.imports) {
    writeFileSync(p, `${IMP} { ${sym} } from '${spec(p, ABLATION_CELL)}';\n${detector}`);
    const hits = scanTree(root, { fence }).hits;
    assert.ok(hits.some((h) => h.kind === 'symbol' && h.token === sym), `${sym}: ${JSON.stringify(hits)}`);
  }
});

test('mutation arm: a namespace / default / dynamic import of a tainted module, or a non-allowlisted name from it', (t) => {
  const root = scratch(t);
  const p = place(root, 'probe/lib/x.mjs', '');
  const ac = spec(p, ABLATION_CELL);
  const cases = [
    [`${IMP} * as ac from '${ac}';`, true],
    [`${IMP} ac from '${ac}';`, true],
    [`const ac = await ${IMP}('${ac}');`, true],
    [`${EXP} * from '${ac}';`, true],
    [`${IMP} { spanPlan } from '${ac}';`, true],
    [`${IMP} { compile, bodyOf, verdictOf } from '${ac}';`, false],
    [`${IMP} { pickA0 } from '${spec(p, T4)}';`, true],
    [`const m = await ${IMP}(somePath);`, true],
    [`${IMP} { readFileSync } from 'node:fs';`, false],
  ];
  for (const [line, hit] of cases) {
    writeFileSync(p, `${line}\n`);
    const hits = scanTree(root, { fence }).hits;
    assert.equal(hits.length > 0, hit, `${line} -> ${JSON.stringify(hits)}`);
    if (hit) assert.ok(hits.some((h) => h.kind === 'module'), line);
  }
});

test('mutation arm: Python and C++ files', (t) => {
  const root = scratch(t);
  const py = place(root, 'probe/lib/x.py', readFileSync(join(BASE, 'baseline', 'hook_spans.py'), 'utf8'));
  // hook_spans.py imports the hook module, which is tainted: the copy outside baseline/ is a hit
  assert.ok(scanTree(root, { fence }).hits.some((h) => h.kind === 'module'));
  writeFileSync(py, `import json\nNAMES = ["${fence.names[2]}"]\n`);
  assert.deepEqual(scanTree(root, { fence }).hits.map((h) => h.token), [fence.names[2]]);
  writeFileSync(py, `import json\n# ${fence.names[2]} in a comment only\n`);
  assert.deepEqual(scanTree(root, { fence }).hits, []);
  rmSync(py);
  const cpp = place(root, 'probe/plugin/Sensor.cpp', '#include "llvm/IR/IntrinsicInst.h"\nbool isWrite(const llvm::Instruction &I) { return llvm::isa<llvm::MemIntrinsic>(I); }\n');
  assert.deepEqual(scanTree(root, { fence }).hits, []);
  writeFileSync(cpp, `bool f(llvm::StringRef n) { return n == "${fence.names[3]}"; }\n`);
  assert.equal(scanTree(root, { fence }).hits.length, 1);
});

test('exemptions: baseline/, test/fixtures/, the corpus lane, comments', (t) => {
  const root = scratch(t);
  const planted = `export const plantedName = '${fence.names[0]}';\n${IMP} { ${fence.imports[0]} } from 'x';\n`;
  place(root, 'probe/baseline/b.mjs', planted);
  place(root, 'probe/test/fixtures/f.mjs', planted);
  for (const lane of EXEMPT_LANES) place(root, `${lane}/lib/build.mjs`, planted);
  place(root, 'probe/lib/c.mjs', `// ${fence.names[0]} and ${fence.imports[0]}\n/* ${fence.names[1]} */\nexport const ok = 1;\n`);
  assert.deepEqual(scanTree(root, { fence }).hits, []);
  // but a test file is scanned, and a test may import its own lane's baseline
  const tf = place(root, 'probe/test/a.test.mjs', `export const plantedName = '${fence.names[0]}';\n`);
  assert.equal(scanTree(root, { fence }).hits.length, 1);
  writeFileSync(tf, `${IMP} { thing } from '../baseline/b.mjs';\n`);
  assert.deepEqual(scanTree(root, { fence }).hits, []);
  place(root, 'other/lib/d.mjs', `${IMP} { thing } from '../../probe/baseline/b.mjs';\n`);
  assert.ok(scanTree(root, { fence }).hits.some((h) => h.file === 'other/lib/d.mjs' && h.kind === 'module'));
});

test('stripComments keeps strings and regex literals, blanks comments, preserves length', () => {
  const js = "const a = '// not a comment'; // gone\nconst r = /\\/\\/x/; /* gone */ const b = `/* kept */`;";
  const s = stripComments(js, 'js');
  assert.equal(s.length, js.length);
  assert.ok(s.includes("'// not a comment'"));
  assert.ok(s.includes('/\\/\\/x/'));
  assert.ok(s.includes('`/* kept */`'));
  assert.ok(!s.includes('gone'));
  const py = 's = "# kept"  # gone\n"""doc # kept"""\n';
  const sp = stripComments(py, 'py');
  assert.ok(sp.includes('"# kept"') && sp.includes('doc # kept') && !sp.includes('gone'));
  const c = 'x = "// kept"; // gone\n/* gone */ y = \'/\';';
  const sc = stripComments(c, 'c');
  assert.ok(sc.includes('"// kept"') && !sc.includes('gone') && sc.includes("'/'"));
  assert.deepEqual(scanText('a.mjs', '', fence), []);
});

test('every lane directory that exists has at least one test file', () => {
  assert.ok(laneDirs().includes('base'));
  assert.deepEqual(lanesWithoutTests(), []);
});

test('fenceFiles reports test files as tests and knows each lane baseline', () => {
  const f = fenceFiles().find((x) => x.rel === 'base/test/fence.test.mjs');
  assert.ok(f && f.isTest);
  assert.equal(f.laneBaseline, join(BASE, 'baseline'));
});
