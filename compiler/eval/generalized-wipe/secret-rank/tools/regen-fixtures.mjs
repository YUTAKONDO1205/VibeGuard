#!/usr/bin/env node
/**
 * Re-record test/fixtures/flow-basic.ast.json (needs clang-18; run inside WSL).
 * clang prints per-run node addresses ("0x..."); they are renumbered by first
 * occurrence so two recordings are byte-identical. Identity is kept: a
 * referencedDecl id and the declaration it names get the same number.
 *
 *   node compiler/eval/generalized-wipe/secret-rank/tools/regen-fixtures.mjs
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FLAGS } from '../../base/lib/cells.mjs';

const FX = resolve(dirname(fileURLToPath(import.meta.url)), '../test/fixtures');

export function renumberAddresses(text) {
  const map = new Map();
  return text.replace(/"0x[0-9a-f]+"/g, (m) => {
    if (!map.has(m)) map.set(m, `"0x${(map.size + 1).toString(16).padStart(6, '0')}"`);
    return map.get(m);
  });
}

const args = [...FLAGS.filter((f) => f !== '-S'), '-fsyntax-only', '-Xclang', '-ast-dump=json', 'flow-basic.c'];
const out = execFileSync('clang-18', args, { cwd: FX, maxBuffer: 256 * 1024 * 1024 }).toString();
writeFileSync(join(FX, 'flow-basic.ast.json'), renumberAddresses(out));
console.log(`wrote flow-basic.ast.json (${out.length} bytes before renumbering)`);
