// What an expected file says it was measured from has to be what was run. Each
// program an experiment starts is followed through its imports, and every file
// it reaches has to be under one of the inputs of that experiment.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { EXPERIMENTS } from '../lib/experiments.mjs';
import { INPUTS } from '../lib/inputs.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const OBSERVER_TOOL = 'compiler/pass-instrumentation/observer/tools/check-subject-resolution.mjs';

/** The programs a runner starts, and the files they open, which no import leads to. */
const STARTED = {
  ablation: ['compiler/clang-plugin/tools/lexscan.mjs', 'compiler/clang-plugin/rules/default-rules.json', 'compiler/evidence/verify.mjs'],
  comparison: [OBSERVER_TOOL, 'beyond/cli/beyond.mjs', 'compiler/driver/cli/vgcc.mjs', 'compiler/driver/tools/make-pin.mjs',
    'compiler/schema/policy.schema.json', 'compiler/schema/properties.json'],
  'second-vendor': [],
  'negative-controls': [],
};

/** The scripts that the steps of an experiment name. */
function steps(id) {
  const c = {
    lab: 'lab', out: 'out', scratch: 'scratch', cli: 'cli', tools: {}, plugins: { observer: 'o', ast: 'a' },
    inEval: (p) => path.posix.join('compiler/eval', p),
  };
  return EXPERIMENTS[id].steps(c).map((s) => s.argv[0]);
}

function reached(start) {
  const seen = new Set();
  const todo = [...start];
  while (todo.length) {
    const file = todo.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    if (!file.endsWith('.mjs')) continue;
    const text = readFileSync(path.join(REPO, file), 'utf8');
    for (const m of text.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]|new URL\(\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const to = path.posix.join(path.posix.dirname(file), m[1] ?? m[2]);
      if (/\.(?:mjs|json)$/.test(to) && existsSync(path.join(REPO, to))) todo.push(to);
    }
  }
  return [...seen];
}

test('every file an experiment runs or imports is one of its inputs', () => {
  for (const [id, inputs] of Object.entries(INPUTS)) {
    const started = [...steps(id), ...STARTED[id], 'compiler/eval/repro/lib/experiments.mjs', 'compiler/eval/repro/run-repro.mjs'];
    for (const f of started) assert.ok(existsSync(path.join(REPO, f)), `${id}: ${f}`);
    // The runner's own libraries compare and report. They do not produce a value.
    const files = reached(started).filter((f) => !/^compiler\/eval\/repro\/lib\/(?:compare|inputs|toolchain)\.mjs$/.test(f));
    const outside = files.filter((f) => !inputs.some((i) => f === i || f.startsWith(`${i}/`)));
    assert.deepEqual(outside, [], `${id}: not in its INPUTS`);
  }
});

test('the walk sees an import through another module', () => {
  const files = reached(['beyond/cli/beyond.mjs']);
  assert.ok(files.includes('compiler/evidence/canon.mjs'), files.join(' '));
});
