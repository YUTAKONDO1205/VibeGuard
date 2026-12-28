/**
 * The two places a gap could turn into an answer: reading a log, and holding a
 * run against the record.
 *
 * Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { readingOf } from '../lib/observe.mjs';
import { compareRun, differences } from '../lib/record.mjs';

const ev = (seq, phase, pass, unit, role, count, state) => ['EV', seq, phase, pass, 'function', unit, unit, role, count, state, 1].join('\t');
const summary = (unit, role, loss, state, lineage = unit) => ['SUMMARY', unit, lineage, role, 0, loss ? 7 : '-', loss ?? '-', '-', '-', -1,
  state, 1, loss ? 1 : 0, 0, 0, 'LIVE', '-', '-', 1].join('\t');

test('a reading is the function\'s own row: state, last count, losing pass, history', () => {
  const log = [
    'SUBJECTRES\t1\tm\tsubject\tf\tresolved',
    ev(1, 'before', 'P0', 'f', 'subject', 2, 'PRESENT'),
    ev(1, 'before', 'P0', 'g', 'control', 1, 'PRESENT'),
    ev(7, 'after', 'DSEPass', 'f', 'subject', 0, 'LOST'),
    summary('f', 'subject', 'DSEPass', 'LOST'),
    summary('g', 'control', null, 'PRESENT'),
  ].join('\n');
  assert.deepEqual(readingOf(log, 'subject', 'f'), {
    function: 'f', state: 'LOST', count: 0, firstLossPass: 'DSEPass', fate: 'LIVE',
    history: ['before P0: 2 PRESENT', 'after DSEPass: 0 LOST'], clones: [],
  });
  assert.equal(readingOf(log, 'control', 'g').state, 'PRESENT');
});

test('no row is NOT_OBSERVED, and a clone\'s row does not stand in for it', () => {
  assert.equal(readingOf('', 'subject', 'f').state, 'NOT_OBSERVED');
  const r = readingOf(summary('f.specialized.1', 'subject', null, 'PRESENT', 'f'), 'subject', 'f');
  assert.equal(r.state, 'NOT_OBSERVED');
  assert.deepEqual(r.clones, ['f.specialized.1: PRESENT LIVE']);
});

test('a torn record is an error, not a short read', () => {
  assert.throws(() => readingOf('EV\t1\tbefore', 'subject', 'f'), /2 fields/);
  assert.throws(() => readingOf('SUMMARY\tf\tf\tsubject', 'subject', 'f'), /wrong number of fields/);
});

const P = (id, state = 'PRESENT') => ({ id, subject: { state, history: [`x: 1 ${state}`] } });
const record = { projects: [P('a'), P('b')] };
const compare = (run, more = {}) => compareRun({ record, asked: ['a', 'b'], run: new Map(run), incomparable: null, ...more });

test('equal, different, and not measured', () => {
  assert.equal(compare([['a', { result: P('a') }], ['b', { result: P('b') }]]).exit, 0);
  const d = compare([['a', { result: P('a') }], ['b', { result: P('b', 'LOST') }]]);
  assert.equal(d.exit, 2);
  assert.deepEqual(d.rows[1].detail, ['subject.state: "PRESENT" -> "LOST"', 'subject.history.0: "x: 1 PRESENT" -> "x: 1 LOST"']);
  assert.equal(compare([['a', { result: P('a') }], ['b', { notMeasured: 'why' }]]).exit, 3);
  assert.equal(compare([['a', { result: P('a') }]]).exit, 3, 'a project with no entry at all');
  assert.equal(compare([]).exit, 3);
  assert.equal(compare([], { asked: [] }).exit, 3, 'nothing asked for is not everything equal');
});

test('a difference is reported even when another project is missing', () => {
  const r = compare([['b', { result: P('b', 'LOST') }]]);
  assert.equal(r.exit, 2);
  assert.deepEqual(r.rows.map((x) => x.status), ['NOT_MEASURED', 'DIFFERS']);
});

test('another toolchain or recipe: neither an agreement nor a difference counts', () => {
  const r = compare([['a', { result: P('a') }], ['b', { result: P('b', 'LOST') }]], { incomparable: 'another compiler' });
  assert.equal(r.exit, 3);
  assert.deepEqual(r.rows.map((x) => x.status), ['NOT_COMPARABLE', 'NOT_COMPARABLE']);
});

test('a field only one side has is a difference; so is an empty list against a full one', () => {
  assert.deepEqual(differences({ a: 1 }, { a: 1, b: 2 }), ['b: (absent) -> 2']);
  assert.deepEqual(differences({ clones: [] }, { clones: ['x'] }), ['clones: [] -> (absent)', 'clones.0: (absent) -> "x"']);
});
