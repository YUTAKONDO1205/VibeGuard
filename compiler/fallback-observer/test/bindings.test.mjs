// The binding file is the one place where a human says which function carries a
// property. A mistake in it has to stop the run: skipped, it would be a question
// nobody asked with an answer next to it.

import test from 'node:test';
import assert from 'node:assert/strict';

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BINDINGS_SCHEMA_VERSION, BadInput, bindingsForUnit, declaredPlaces, hasLineDirectives, mustSurviveExtractors, parseBindings, pluginEnv,
} from '../lib/bindings.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const EXTRACTORS = mustSurviveExtractors(JSON.parse(readFileSync(join(HERE, '..', '..', 'schema', 'properties.json'), 'utf8')));

const SITE = { line: 17, text: 'memset(key, 0, sizeof key)' };
const WIPE = {
  unit: 'key.c', property: 'survive.secure-wipe', function: 'handle_request', control: 'clear_for_caller', effectSymbols: ['llvm.memset'], sites: [SITE],
};
const VALIDATION = {
  unit: 'q.c', property: 'survive.input-validation', function: 'query', control: 'query_control', effectSymbols: ['is_valid'],
  useSymbols: ['run_query'], negativeControl: 'query_unchecked',
};
const doc = (...functions) => JSON.stringify({ schemaVersion: BINDINGS_SCHEMA_VERSION, functions });
const parse = (text) => parseBindings(text, EXTRACTORS);

test('every must-survive property the catalogue calls implemented can be bound', () => {
  assert.deepEqual([...EXTRACTORS.keys()].sort(), [
    'survive.audit-record', 'survive.authorization-check', 'survive.bounds-check',
    'survive.fail-closed-branch', 'survive.input-validation', 'survive.secure-wipe',
  ]);
  for (const [property, extractor] of EXTRACTORS) {
    const [b] = parse(doc({ ...(extractor === 'ir.dominating-call' ? VALIDATION : WIPE), property }));
    assert.equal(b.extractor, extractor, 'the extractor is the catalogue\'s, not the file\'s');
  }
});

test('the binding file in cases/ and the one in the README name calls that are where they say', () => {
  const cases = parse(readFileSync(join(HERE, '..', 'cases', 'bindings.json'), 'utf8'));
  assert.equal(cases.length, 2);
  for (const b of cases) assert.equal(declaredPlaces(readFileSync(join(HERE, '..', 'cases', b.unit)), b).length, 1);

  const readme = readFileSync(join(HERE, '..', 'README.md'), 'utf8');
  const blocks = (language) => [...readme.matchAll(new RegExp(`\`\`\`${language}\\n([\\s\\S]*?)\`\`\``, 'g'))].map((m) => m[1]);
  const [source] = blocks('c');
  const [worked] = blocks('json').filter((b) => b.includes(BINDINGS_SCHEMA_VERSION));
  for (const b of parse(worked)) assert.equal(declaredPlaces(Buffer.from(source), b).length, 1);
});

const REFUSED = {
  'not JSON': '{',
  'another schema': JSON.stringify({ schemaVersion: 'vibeguard.fallback-observer-bindings/2', functions: [] }),
  'an unknown top-level key': JSON.stringify({ schemaVersion: BINDINGS_SCHEMA_VERSION, functions: [], fnctions: [] }),
  'no functions array': JSON.stringify({ schemaVersion: BINDINGS_SCHEMA_VERSION }),
  'a misspelt key': doc({ ...WIPE, efectSymbols: ['memset'] }),
  'no sites': doc({ ...WIPE, sites: undefined }),
  // A count was what this key used to be. It cannot tell one call from another.
  'a count of sites': doc({ ...WIPE, sites: 1 }),
  'an empty list of sites': doc({ ...WIPE, sites: [] }),
  'more sites than there can be': doc({ ...WIPE, sites: Array.from({ length: 17 }, (_, i) => ({ line: i + 1, text: 'memset(' })) }),
  'a site without its text': doc({ ...WIPE, sites: [{ line: 17 }] }),
  'a site with a key more': doc({ ...WIPE, sites: [{ ...SITE, column: 5 }] }),
  'a site on line 0': doc({ ...WIPE, sites: [{ ...SITE, line: 0 }] }),
  'a site with blank text': doc({ ...WIPE, sites: [{ ...SITE, text: ' ' }] }),
  'sites on a dominance reading': doc({ ...VALIDATION, sites: [SITE] }),
  'a dominance key on a wipe': doc({ ...WIPE, useSymbols: ['f'] }),
  'no negative control': doc({ ...VALIDATION, negativeControl: undefined }),
  'a property the catalogue does not have': doc({ ...WIPE, property: 'survive.key-erasure' }),
  'an envelope id': doc({ ...WIPE, property: 'erasure.wipe' }),
  'a must-not-introduce property': doc({ ...WIPE, property: 'introduce.executable-stack' }),
  'the subject as its own control': doc({ ...WIPE, control: WIPE.function }),
  'the control as the negative control': doc({ ...VALIDATION, negativeControl: VALIDATION.control }),
  'no symbols': doc({ ...WIPE, effectSymbols: [] }),
  // OBS_EFFECT_SYMBOLS is comma-separated, so one name with a comma is two names.
  'a comma in a symbol': doc({ ...WIPE, effectSymbols: ['app_wipe,use_key'] }),
  'a function name that is not one': doc({ ...WIPE, function: 'handle_request()' }),
  'the same function twice': doc(WIPE, { ...WIPE, sites: [{ ...SITE, line: 18 }] }),
  'a mistake in another unit\'s entry': doc(WIPE, { ...WIPE, unit: 'other.c', site: 1 }),
};
for (const [what, text] of Object.entries(REFUSED)) {
  test(`refused as bad input: ${what}`, () => assert.throws(() => parse(text), BadInput));
}

test('a site is where its text is, in the bytes clang counts columns in', () => {
  const places = (text, ...sites) => declaredPlaces(Buffer.from(text), { ...WIPE, sites });
  assert.deepEqual(places('int a;\n\tif (x) memset(k, 0, 32);\n', { line: 2, text: 'memset(k' }), [{ from: 9, line: 2, to: 16 }]);
  // Three bytes of comment and one character of it.
  assert.deepEqual(places('/* \u9375 */ memset(k, 0, 32);\r\n', { line: 1, text: 'memset(' }), [{ from: 11, line: 1, to: 17 }]);
  assert.deepEqual(places('memset(a, 0, 8); memset(b, 0, 8);', { line: 1, text: 'memset(a' }, { line: 1, text: 'memset(b' })
    .map(({ from }) => from), [1, 18]);
});

test('a site that is not where the entry says is an error that says where it is', () => {
  const source = '\n\nmemset(k, 0, 32);\nmemset(a, 0, 8); memset(b, 0, 8);\n';
  const fails = (why, ...sites) => assert.throws(() => declaredPlaces(Buffer.from(source), { ...WIPE, sites }), (e) => e instanceof BadInput && why.test(e.message));
  fails(/line 2 of key\.c does not have "memset\(k"; line 3 does/, { line: 2, text: 'memset(k' });
  fails(/line 99 of key\.c does not have/, { line: 99, text: 'explicit_bzero(k' });
  fails(/more than once/, { line: 4, text: 'memset(' });
  fails(/overlap/, { line: 3, text: 'memset(k' }, { line: 3, text: 'memset(k, 0' });
});

test('a file whose lines are those of another file is noticed', () => {
  for (const text of ['#line 12 "a.y"\n', '  # line 3\n', 'int a;\n# 1 "a.c"\n']) assert.equal(hasLineDirectives(Buffer.from(text)), true, text);
  for (const text of ['#include <a.h>\n', '#define LINE 3\n', '/* #line */\n', '#if 1\n']) assert.equal(hasLineDirectives(Buffer.from(text)), false, text);
});

test('an entry is found by the file it names, however the command line spells it', () => {
  const root = resolve('/work/project');
  const all = parse(doc({ ...WIPE, unit: '../src/key.c' }, { ...WIPE, unit: '../src/other/key.c' }));
  const find = (unit, cwd) => bindingsForUnit(all, { bindingsPath: join(root, 'cfg', 'b.json'), cwd: join(root, cwd), unit });
  assert.equal(find('src/key.c', '.').length, 1);
  assert.equal(find('../src/./key.c', 'build').length, 1);
  assert.equal(find('key.c', 'src').length, 1);
  assert.equal(find('key.c', '.').length, 0, 'a file of the same name somewhere else is another file');
});

test('the plugin is told exactly what the entry says', () => {
  const [w] = parse(doc({ ...WIPE, effectSymbols: ['llvm.memset', 'explicit_bzero'] }));
  assert.deepEqual(pluginEnv(w, { out: 'o', unit: 'key.c' }), {
    OBS_CONTROL_FN: 'clear_for_caller', OBS_EFFECT_SYMBOLS: ['llvm.memset', 'explicit_bzero'].join(','), OBS_EXTRACTOR: 'ir.wipe-effect',
    OBS_FIXTURE_REL: 'key.c', OBS_OUT: 'o', OBS_PROPERTY_ID: 'survive.secure-wipe', OBS_TARGET_FN: 'handle_request',
  });
  const [v] = parse(doc({ ...VALIDATION, useArgument: 1 }));
  const env = pluginEnv(v, { out: 'o', unit: 'q.c' });
  assert.equal(env.OBS_NEGATIVE_CONTROL_FN, 'query_unchecked');
  assert.equal(env.OBS_USE_SYMBOLS, 'run_query');
  assert.equal(env.OBS_USE_ARG, '1');
  assert.equal(env.OBS_VALIDATOR_ARG, '0');
});
