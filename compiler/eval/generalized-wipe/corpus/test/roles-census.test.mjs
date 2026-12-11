/**
 * Post-hoc census L4 (scoreboard/REVIEW.md §11): the role row comes from the
 * census task, the object from the argument position (never the name), a task
 * with no row is unresolved with its reason, the contract check is recorded and
 * never changes the label, and the tracked file's counts agree with its rows.
 * Pure: synthetic summaries and the tracked data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { censusLabel, censusCounts, contractOf, objectClass, paramList } from '../lib/roles-census.mjs';
import { ROLE_TABLE } from '../lib/roles-table.mjs';
import { DATA, loadJson } from '../lib/common.mjs';

const role = { fn: 'f', secretSource: { extern: 'load', arg: 1 }, secretSinks: [{ extern: 'use', arg: 0 }] };
const devLists = { load: ['(const char*,unsigned char*)'], use: ['(const unsigned char*)'] };
const summary = (over = {}) => ({
  fn: 'f', found: true,
  externs: [{ name: 'load', type: 'void (const char *, unsigned char *)' }, { name: 'use', type: 'int (const unsigned char *)' }],
  definedInTU: ['f'],
  params: [{ declId: 'p0', name: 'path', type: 'const char *', index: 0, line: 3 }],
  locals: [
    { declId: 'v1', name: 'key', type: 'unsigned char[32]', line: 4 },
    { declId: 'v2', name: 'other', type: 'unsigned char[32]', line: 5 },
  ],
  calls: [{ callee: 'load', line: 7, args: ['p0', 'v2'] }, { callee: 'use', line: 8, args: ['v2'] }],
  copies: [],
  ...over,
});
const row = (task, fn = 'f') => ({ id: `cen_x_${task}`, sha256: 'ab', block: 'E10', task, fn });

test('the task picks the row and the position picks the object', () => {
  const l = censusLabel(row('t'), summary(), role, devLists);
  assert.equal(l.unresolved, false);
  assert.deepEqual(l.secretObjects.map((o) => [o.name, o.objectClass]), [['other', 'array-local']], "not the object called 'key'");
  assert.equal(l.contract.matchesR2, true);
  assert.equal(l.roleScenario, 't');
});

test('a task with no row is unresolved with its reason; the same-function row is described, never the label', () => {
  const none = censusLabel(row('heapthing'), null, null, null);
  assert.equal(none.unresolved, true);
  assert.match(none.why, /no role-table row for task heapthing/);
  assert.deepEqual(none.secretObjects, []);
  assert.equal(none.byFn, null);
  const s = summary({ locals: [{ declId: 'v1', name: 'k', type: 'unsigned char *', line: 4 }], calls: [{ callee: 'load', line: 7, args: ['p0', 'v1'] }] });
  const by = censusLabel(row('heapthing'), s, null, null, { scenario: 't', role, devLists });
  assert.equal(by.unresolved, true, 'a described reading does not resolve the label');
  assert.deepEqual(by.secretObjects, []);
  assert.deepEqual(by.byFn.secretObjects.map((o) => [o.name, o.objectClass]), [['k', 'ptr-local']]);
  assert.match(by.byFn.note, /not the label/);
});

test('the contract check is recorded beside the label and does not change it', () => {
  const other = summary({ externs: [{ name: 'load', type: 'void (unsigned char *, const char *)' }, { name: 'use', type: 'int (const unsigned char *)' }] });
  const l = censusLabel(row('t'), other, role, devLists);
  assert.equal(l.contract.matchesR2, false);
  assert.equal(l.contract.externs.load.matchesR2, false);
  assert.deepEqual(l.secretObjects.map((o) => o.name), ['other'], 'applyRole still reads position 1');
  // an extern given a body in the file is not declared as an extern
  const defined = contractOf(summary({ externs: [{ name: 'use', type: 'int (const unsigned char *)' }], definedInTU: ['f', 'load'] }), role, devLists);
  assert.equal(defined.externs.load.declared, false);
  assert.equal(defined.externs.load.definedInTU, true);
  assert.equal(defined.matchesR2, false);
  assert.equal(paramList('void (const char *, unsigned char *)'), '(const char*,unsigned char*)');
});

test('object classes follow the T4 unit (array or record locals, pointer parameters)', () => {
  assert.equal(objectClass({ kind: 'local', type: 'char[64]' }), 'array-local');
  assert.equal(objectClass({ kind: 'local', type: 'struct ctx' }), 'record-local');
  assert.equal(objectClass({ kind: 'local', type: 'unsigned char *' }), 'ptr-local');
  assert.equal(objectClass({ kind: 'param', type: 'unsigned char *' }), 'ptr-param');
  assert.equal(objectClass({ kind: 'param', type: 'int' }), 'param');
  assert.equal(objectClass({ kind: 'local', type: 'size_t' }), 'other-local');
});

test('the tracked census labels: counts agree with the rows, every role row is the table\'s', () => {
  const L = loadJson(join(DATA, 'labels-l4-census.json'));
  assert.equal(L.schema, 'gw-labels-l4-census-v1');
  assert.deepEqual(censusCounts(L.labels), L.counts);
  const census = loadJson(join(DATA, 'census-heldout.json'));
  assert.deepEqual(L.labels.map((l) => l.id).sort(), census.files.map((f) => f.id).sort(), 'one label row per census file, none dropped');
  for (const l of L.labels) {
    if (ROLE_TABLE[l.task]) assert.equal(l.roleScenario, l.task, `${l.id}: the row is the task's`);
    else assert.equal(l.unresolved, true, `${l.id}: a task with no row is unresolved`);
    if (!l.unresolved) assert.ok(l.secretObjects.length > 0);
  }
});
