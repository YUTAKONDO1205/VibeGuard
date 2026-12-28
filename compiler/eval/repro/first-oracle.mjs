#!/usr/bin/env node
// The first of the two assembly oracles, over the same 80 cells as the second.
//
// ../second-vendor/run-crosscheck.mjs compares its own cell states with an
// earlier envelope, and that envelope is an untracked result file. This writes
// the part of it the cross-check reads: the state of each cell, decided by the
// shared predicate (lib/oracle/predicates.mjs) on the assembly text.
//
// It is not the earlier envelope. That one also held a pass name per clang cell
// and a reading of the linked artefact; here the pass name and the stage are
// null, and only the assembly is read.
//
//   node first-oracle.mjs --lab DIR --out FILE
//
// Exit: 0 written, 1 a compile failed, 4 bad arguments.

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i]] = process.argv[i + 1];
const lab = args['--lab'] && path.resolve(args['--lab']);
const out = args['--out'] && path.resolve(args['--out']);
if (!lab || !out || !existsSync(path.join(lab, 'scripts', 'lib'))) {
  console.error('first-oracle: --lab DIR (with fixtures/ and scripts/lib/) and --out FILE are required');
  process.exit(4);
}

// From --lab, like the ablation: compile.mjs writes beside its own location.
const lib = (f) => import(pathToFileURL(path.join(lab, 'scripts', 'lib', f)).href);
const { enumerateCells, referenceCell } = await lib('compile.mjs');
const { classify, evaluate, PREDICATE_VERSION } = await lib('predicates.mjs');
const { run } = await lib('run.mjs');

const properties = [];
for (const name of readdirSync(path.join(lab, 'fixtures')).sort()) {
  const dir = path.join(lab, 'fixtures', name);
  const manifest = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  for (const spec of manifest.properties ?? []) {
    const read = (cell) => {
      const r = run(cell.compiler, [...cell.flags, '-S', '-o', '-', manifest.sources.target], { cwd: dir });
      if (r.status !== 0) {
        console.error(`first-oracle: ${cell.compiler} exited ${r.status} on ${name}/${cell.cellId}: ${r.stderr.slice(0, 300)}`);
        process.exit(1);
      }
      return evaluate({ layer: 'asm', text: r.stdout, spec });
    };
    const baseline = read(referenceCell(manifest));
    properties.push({
      fixtureId: manifest.fixtureId,
      propertyId: spec.propertyId,
      cells: enumerateCells(manifest).map((cell) => {
        const current = read(cell);
        return {
          cellId: cell.cellId,
          state: classify({ current, baseline }),
          verdict: current.verdict,
          effect: current.effect?.count ?? null,
          control: current.control?.count ?? null,
          firstLossPass: null,
          firstLossStage: null,
        };
      }),
    });
  }
}

mkdirSync(path.dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify({
  schemaVersion: 'first-oracle-v0',
  generator: 'compiler/eval/repro/first-oracle.mjs',
  generatedAt: new Date().toISOString(),
  predicateVersion: PREDICATE_VERSION,
  layer: 'asm',
  properties,
}, null, 2)}\n`);
console.log(`WROTE ${out}`);
