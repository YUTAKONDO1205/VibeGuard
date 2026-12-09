#!/usr/bin/env node
/**
 * Regenerate the recorded compiler outputs under ../test/fixtures/ (needs
 * clang-18; the tests themselves never run a compiler).
 *
 *   node tools/regen-fixtures.mjs
 *
 * For each stmts-*.c: the -ast-dump=json of `target`, exactly as stmts.mjs asks
 * for it, with every "file"/"includedFrom" path reduced to its basename and the
 * JSON minified -> stmts-*.ast.json, clang's per-run node addresses renumbered
 * (see sanitise) so that a regeneration is byte-identical. The compile runs in a
 * temporary directory on a copy, so no path of this machine reaches the fixture.
 *
 * For cellfx.c: the as-written source (+ the co-resident control) and the same
 * source with its last statement knocked out, each compiled by compile() at -O0
 * and -O2 with clang-18 -> cellfx-{w,wo}-O{0,2}.s, with the .file line reduced
 * to the basename.
 */
import { mkdtempSync, copyFileSync, readFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dumpAst, stmtsFromAst } from '../lib/stmts.mjs';
import { withControl, knockout } from '../lib/cells.mjs';
import { compile } from '../../../ai-generated/lib/ablation-cell.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FX = join(HERE, '..', 'test', 'fixtures');
const tmp = mkdtempSync(join(tmpdir(), 'gw-fx-'));
const base = (p) => p.split('/').pop();

// clang prints each node's in-memory address ("id": "0x55d0...", and the same
// value wherever another node refers to it). Those differ on every run (ASLR),
// so they are renumbered by first occurrence within one fixture file: the
// references still line up and two regenerations give the same bytes. The
// parser never reads them.
let addr = new Map();
const renumber = (v) => {
  if (!addr.has(v)) addr.set(v, `0x${(addr.size + 1).toString(16)}`);
  return addr.get(v);
};

function sanitise(node) {
  if (Array.isArray(node)) return node.map(sanitise);
  if (node && typeof node === 'object') {
    const o = {};
    for (const [k, v] of Object.entries(node)) o[k] = (k === 'file' || k === 'includedFrom') && typeof v === 'string' ? base(v)
      : k === 'includedFrom' && v && typeof v.file === 'string' ? { ...v, file: base(v.file) } : sanitise(v);
    return o;
  }
  if (typeof node === 'string' && /^0x[0-9a-f]+$/.test(node)) return renumber(node);
  return node;
}

try {
  for (const f of readdirSync(FX).filter((x) => /^stmts-.*\.c$/.test(x)).sort()) {
    const p = join(tmp, f);
    copyFileSync(join(FX, f), p);
    const text = await dumpAst(p, 'target');
    addr = new Map();
    // keep the concatenation (more than one declaration can match the filter)
    const objs = [];
    let depth = 0, start = -1, inStr = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inStr) { if (c === '\\') i++; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true;
      else if (c === '{') { if (depth++ === 0) start = i; }
      else if (c === '}' && --depth === 0) objs.push(JSON.stringify(sanitise(JSON.parse(text.slice(start, i + 1)))));
    }
    const out = objs.join('\n') + '\n';
    stmtsFromAst(out, readFileSync(p), 'target'); // must still parse
    writeFileSync(join(FX, f.replace(/\.c$/, '.ast.json')), out);
    process.stderr.write(`${f}: ${objs.length} object(s), ${out.length} bytes\n`);
  }
  const src = readFileSync(join(FX, 'cellfx.c'));
  const last = src.lastIndexOf('\n}');
  const stmtEnd = src.lastIndexOf(';', last) + 1;
  const stmtBegin = src.lastIndexOf('\n', stmtEnd - 1) + 3; // two-space indent
  const variants = { w: withControl(src), wo: withControl(knockout(src, [[stmtBegin, stmtEnd]])) };
  for (const [v, bytes] of Object.entries(variants)) {
    for (const lvl of ['-O0', '-O2']) {
      const c = join(tmp, `cellfx-${v}.c`);
      writeFileSync(c, bytes);
      const asm = await compile('clang-18', [lvl], c, join(tmp, 'out.s'));
      if (asm === null) throw new Error(`cellfx ${v} ${lvl} did not compile`);
      writeFileSync(join(FX, `cellfx-${v}${lvl}.s`), asm.replace(/^(\s*\.file\s+)"[^"]*"/m, (m, a) => `${a}"cellfx-${v}.c"`));
    }
  }
  process.stderr.write('cellfx: 4 listings\n');
} finally { rmSync(tmp, { recursive: true, force: true }); }
