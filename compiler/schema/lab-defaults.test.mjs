/**
 * No measuring harness under compiler/ may fall back to a path spelled as the
 * literal string '$LAB/...'.
 *
 * WHY THIS FILE
 *
 * Six .mjs harnesses carried such defaults until 2026-12-07 (comparison,
 * negative-controls, and four in second-vendor). Nothing expanded them. Run
 * without the flag, a harness created a directory named `$LAB` under whatever
 * directory it was started in -- inside the checkout when started from the
 * repository root -- and the read-only ones failed later with a "not found"
 * that named the literal string. The shell scripts are not affected: in a shell
 * `$LAB` is a variable and is expanded.
 *
 * Two halves, because either alone passes vacuously:
 *   - a static scan of every .mjs under compiler/ for a quoted string that starts
 *     with `$LAB/` outside a comment, so a seventh harness cannot reintroduce it;
 *   - each of the six harnesses actually run with LAB unset and no path flags,
 *     from an empty directory, which must exit 4 (an argument it cannot act on,
 *     interfaces.md section 7) and leave that directory empty.
 *
 * Nothing here runs a compiler. The harnesses refuse before they reach one.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { labPath } from '../eval/lib/lab.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const COMPILER = path.join(HERE, '..');

const HARNESSES = [
  'eval/comparison/run-comparison.mjs',
  'eval/negative-controls/run-negative-controls.mjs',
  'eval/second-vendor/run-controls.mjs',
  'eval/second-vendor/run-crosscheck.mjs',
  'eval/second-vendor/run-gcc-dump-probe.mjs',
  'eval/second-vendor/run-second-vendor.mjs',
];

function mjsFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules') continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) mjsFiles(full, out);
    else if (name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

/**
 * Lines of code with comments removed. Line comments and the inner lines of
 * block comments (` * ...`) are dropped; a `//` after code cuts the rest of
 * that line. Good enough for this repository's style, and the mutation test
 * below shows it still sees a literal on a code line.
 */
export function codeLines(text) {
  const out = [];
  let inBlock = false;
  for (const raw of text.split('\n')) {
    let line = raw;
    if (inBlock) {
      const end = line.indexOf('*/');
      if (end === -1) continue;
      line = line.slice(end + 2);
      inBlock = false;
    }
    line = line.replace(/\/\*.*?\*\//g, ' ');
    const start = line.indexOf('/*');
    if (start !== -1) {
      line = line.slice(0, start);
      inBlock = true;
    }
    if (/^\s*\*/.test(line)) continue;
    const lc = line.search(/(^|[^:'"`\\])\/\//);
    if (lc !== -1) line = line.slice(0, lc + 1);
    out.push(line);
  }
  return out;
}

const LITERAL_LAB = /(['"`])\$LAB\//;

export function literalLabHits(text) {
  return codeLines(text).filter((l) => LITERAL_LAB.test(l));
}

test('no .mjs under compiler/ falls back to a quoted "$LAB/..." path', () => {
  // This file plants the literal on purpose, in the next test.
  const self = fileURLToPath(import.meta.url);
  const files = mjsFiles(COMPILER).filter((f) => path.resolve(f) !== self);
  assert.ok(files.length > 100, `walked only ${files.length} .mjs files; the walk is broken`);
  const hits = [];
  for (const f of files) {
    for (const line of literalLabHits(readFileSync(f, 'utf8'))) {
      hits.push(`${path.relative(COMPILER, f).replace(/\\/g, '/')}: ${line.trim()}`);
    }
  }
  assert.deepEqual(hits, []);
});

test('the scan sees a literal on a code line and ignores one in a comment', () => {
  // The six original spellings, one per line, must all be seen.
  const planted = [
    "const FIXTURES = arg('fixtures', '$LAB/fixtures');",
    "const DEFAULT_RESULTS = '$LAB/_results-wave2/negative-controls';",
    "  const outRoot = args.out || '$LAB/_results-wave2/second-vendor';",
    'const x = "$LAB/a";',
    'const y = `$LAB/b`;',
  ].join('\n');
  assert.equal(literalLabHits(planted).length, 5);
  const commented = [
    "// the old default was '$LAB/fixtures'",
    " * and '$LAB/out' in a block comment",
    "/* '$LAB/x' */ const ok = 1;",
    'const z = `${LAB}/expanded`;',
  ].join('\n');
  assert.deepEqual(literalLabHits(commented), []);
});

test('labPath reads LAB and refuses with exit 4 when it is not set', () => {
  assert.equal(labPath('fixtures', { flag: 'fixtures', env: { LAB: '/lab' } }), '/lab/fixtures');
  assert.equal(labPath('a/b', { flag: 'out', env: { LAB: '/lab///' } }), '/lab/a/b');
  for (const env of [{}, { LAB: '' }, { LAB: '   ' }]) {
    assert.throws(() => labPath('fixtures', { flag: 'fixtures', env }), (e) => {
      assert.equal(e.exitCode, 4);
      assert.match(e.message, /--fixtures was not given and LAB is not set/);
      return true;
    });
  }
});

for (const rel of HARNESSES) {
  test(`${rel}: with LAB unset and no path flags it exits 4 and writes nothing`, () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), 'vg-lab-default-'));
    try {
      const env = { ...process.env };
      delete env.LAB;
      const r = spawnSync(process.execPath, [path.join(COMPILER, rel)], {
        cwd, env, encoding: 'utf8', timeout: 60_000,
      });
      assert.equal(r.error, undefined, String(r.error));
      assert.equal(r.status, 4, `exit ${r.status}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
      assert.match(r.stderr, /LAB is not set/);
      assert.deepEqual(readdirSync(cwd), [], 'the harness wrote into the directory it was started in');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}
