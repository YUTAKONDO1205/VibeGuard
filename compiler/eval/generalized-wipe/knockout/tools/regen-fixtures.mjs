#!/usr/bin/env node
/**
 * Re-records test/fixtures/<name>.ast.json from test/fixtures/<name>.c with
 * clang-18 (the base enumerator's dumpAst, shared FLAGS minus -S). Needs clang;
 * the tests that read the result do not.
 *
 * clang prints per-run node addresses ("0x..."). They are renumbered by first
 * occurrence within each file, so two regenerations are byte-identical and the
 * references between nodes (declaration ids, label ids) are kept.
 *
 *   node tools/regen-fixtures.mjs            # every fixture listed below
 */
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dumpAst } from '../../base/lib/stmts.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FX = join(HERE, '..', 'test', 'fixtures');

export const FIXTURES = [
  { name: 'f-basic', fn: 'target' },
  { name: 'f-flow', fn: 'flow' },
];

export function renumber(text) {
  const map = new Map();
  return text.replace(/"0x[0-9a-f]+"/g, (m) => {
    if (!map.has(m)) map.set(m, `"0x${(map.size + 1).toString(16)}"`);
    return map.get(m);
  });
}

async function main() {
  // clang prints the file name as given: run from the fixture directory with a
  // bare name, so no absolute path reaches a tracked file
  process.chdir(FX);
  for (const f of FIXTURES) {
    const text = await dumpAst(`${f.name}.c`, f.fn);
    const clean = renumber(text);
    writeFileSync(join(FX, `${f.name}.ast.json`), clean);
    process.stdout.write(`${f.name}: ${Buffer.byteLength(clean)} bytes\n`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { process.stderr.write(`${e.stack || e}\n`); process.exit(5); });
}
