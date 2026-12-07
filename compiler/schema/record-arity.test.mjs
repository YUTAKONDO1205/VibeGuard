/**
 * The observer's TSV record arity, written down in three places, must say the
 * same thing in all three.
 *
 * WHY THIS FILE
 *
 * A line of the property observer's log is "torn" -- spliced from two writes --
 * when its field count is not the count its record type is written with. Two
 * readers check that with a table:
 *
 *   compiler/eval/lto-window/lib/pass-log.mjs                          RECORD_ARITY
 *   compiler/pass-instrumentation/observer/test-link/thinlto-per-module.test.mjs  RECORD_ARITY
 *
 * and both copied it by hand from the writers in
 * compiler/pass-instrumentation/observer/History.cpp. The copies are kept apart
 * on purpose -- the observer's own suite must not import a lane under
 * compiler/eval -- so the fix for "three copies" is not one copy. It is this
 * fence: the field count of every writer, derived from History.cpp's stream
 * statements, and both tables, must agree record type by record type. Before
 * it, each table said it "has to move in the same change as History.cpp", and
 * nothing would have noticed if only one of the three moved.
 *
 * ★ 2026-12-07: a third reader joined them,
 * compiler/pass-instrumentation/observer/test-compile/harness.mjs, so the
 * writers are now written down in four places and TABLES below names three.
 *
 * Nothing here runs a compiler. It reads tracked files.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const COMPILER = path.join(HERE, '..');
const HISTORY = path.join(COMPILER, 'pass-instrumentation/observer/History.cpp');
const TABLES = [
  'eval/lto-window/lib/pass-log.mjs',
  'pass-instrumentation/observer/test-link/thinlto-per-module.test.mjs',
  // Added 2026-12-07 with the observer's compile-time suite, which reads its
  // own logs with the same torn-line check.
  'pass-instrumentation/observer/test-compile/harness.mjs',
];

/**
 * Field count per record type, from the C++ writers. A writer is a stream
 * statement whose first string literal starts with `<TYPE>\t`; its record ends
 * at the first `\n` escape inside a string literal, and its field count is the
 * number of `\t` escapes inside string literals up to there, plus one. `//`
 * comments are dropped first so a commented-out writer is not counted. Returns
 * Map<type, Set<count>>: more than one count for a type means a writer emits a
 * variable number of fields, which both readers treat as impossible.
 */
export function writerArity(cpp) {
  const code = cpp.split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');
  const out = new Map();
  const start = /"([A-Z]+)\\t/g;
  let m;
  while ((m = start.exec(code))) {
    const rest = code.slice(m.index);
    const end = rest.search(/\\n"/);
    assert.ok(end !== -1, `the ${m[1]} writer at offset ${m.index} never writes a newline`);
    let tabs = 0;
    for (const lit of rest.slice(0, end).matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
      tabs += (lit[1].match(/\\t/g) || []).length;
    }
    if (!out.has(m[1])) out.set(m[1], new Set());
    out.get(m[1]).add(tabs + 1);
  }
  return out;
}

/** The `RECORD_ARITY = Object.freeze({ ... })` literal of a reader, as an object. */
export function tableArity(js) {
  const m = js.match(/const RECORD_ARITY = Object\.freeze\(\{([^}]*)\}\);/);
  assert.ok(m, 'no `const RECORD_ARITY = Object.freeze({ ... });` literal');
  const entries = [...m[1].matchAll(/\b([A-Z]+):\s*(\d+)\b/g)].map(([, k, v]) => [k, Number(v)]);
  // Every `KEY: n` in the literal must have been read: a pair the regex skipped
  // would leave the comparison below checking fewer types than the table has.
  const pairs = m[1].split(',').map((s) => s.trim()).filter(Boolean);
  assert.equal(entries.length, pairs.length, `read ${entries.length} of ${pairs.length} entries`);
  return Object.fromEntries(entries);
}

function derived() {
  const w = writerArity(readFileSync(HISTORY, 'utf8'));
  const flat = {};
  for (const [type, counts] of w) {
    assert.equal(counts.size, 1, `${type} is written with ${[...counts].join(' and ')} fields`);
    flat[type] = [...counts][0];
  }
  return flat;
}

test('History.cpp writes every record type with one field count', () => {
  const d = derived();
  // Ten types when this fence was written. Fewer means the scan broke.
  assert.ok(Object.keys(d).length >= 10, `found writers for ${Object.keys(d).join(', ')}`);
});

for (const rel of TABLES) {
  test(`${rel}: RECORD_ARITY equals History.cpp's writers`, () => {
    assert.deepEqual(tableArity(readFileSync(path.join(COMPILER, rel), 'utf8')), derived());
  });
}

test('the derivation sees a field added to a writer, and ignores a commented one', () => {
  const base = [
    'out() << "PASS\\t" << S << "\\t" << Phase << "\\n";',
    '// out() << "PASS\\t" << a << "\\t" << b << "\\t" << c << "\\n";',
    'out() << "SUBJECTRES\\t0\\t-\\tsubject\\t" << Fn << "\\t" << k',
    '     << "\\n"',
    '     << "SUBJECTRES\\t0\\t-\\tcontrol\\t" << Fn2 << "\\t" << k << "\\n";',
  ].join('\n');
  const w = writerArity(base);
  assert.deepEqual([...w.get('PASS')], [3]);
  assert.deepEqual([...w.get('SUBJECTRES')], [6]);
  const grown = base.replace('<< Phase << "\\n"', '<< Phase << "\\t" << Extra << "\\n"');
  assert.deepEqual([...writerArity(grown).get('PASS')], [4]);
});

test('the table reader refuses a literal it cannot fully read', () => {
  assert.deepEqual(tableArity('const RECORD_ARITY = Object.freeze({ A: 1, B: 2 });'), { A: 1, B: 2 });
  assert.throws(() => tableArity('const RECORD_ARITY = Object.freeze({ A: 1, b: 2 });'), /read 1 of 2/);
  assert.throws(() => tableArity('const ARITY = {};'), /no `const RECORD_ARITY/);
});
