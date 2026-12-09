// baseline/repro-set.mjs on synthetic input (test/fixtures/repro-synthetic.json).
// A test file may import its own lane's baseline/ (fence rule C). Pure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reproductionSet } from '../baseline/repro-set.mjs';

const FX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const input = JSON.parse(readFileSync(join(FX, 'repro-synthetic.json'), 'utf8'));

test('removable spans eliminated at -O2 on both vendors, from build rows (one span) and span rows (several)', () => {
  const { rows, removableSpans } = reproductionSet(input);
  assert.equal(removableSpans, 4);
  assert.deepEqual(rows.map((s) => [s.id, s.index, s.source, s.stmtId]), [
    ['one', 0, 'build-row', '10-30'],
    ['multi', 0, 'span-row', '5-9'],
    ['multi', 2, 'span-row', null],
  ]);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['begin', 'end', 'id', 'index', 'match', 'source', 'stmtId']);
});

test('a span eliminated on one vendor only is not in the set', () => {
  const { rows } = reproductionSet(input);
  assert.ok(!rows.some((s) => s.id === 'kept'));
});
