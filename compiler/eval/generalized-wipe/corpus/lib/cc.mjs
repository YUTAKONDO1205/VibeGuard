/**
 * The compile check every built file has to pass: clang-18 and gcc-13 at -O0
 * and -O2 with the shared FLAGS of ablation-cell.mjs, the file as written.
 * Used by the run-*.mjs scripts only (tests never compile).
 */
import { mkdirSync, rmSync } from 'node:fs';
import { compile, FLAGS, pool } from '../../../ai-generated/lib/ablation-cell.mjs';

export { FLAGS, pool };
export const CELLS = Object.freeze([['clang-18', '-O0'], ['clang-18', '-O2'], ['gcc-13', '-O0'], ['gcc-13', '-O2']]);
/** One compile at a time per item; the item pool is what runs in parallel. */
export const CONCURRENCY = 2;

/**
 * @param {string} srcPath  file to compile
 * @param {string} workDir  scratch directory for the listings (removed after)
 * @param {string} tag      a name unique to this item
 * @returns {Promise<{ok: boolean, cells: Record<string, boolean>}>}
 */
export async function compileCheck(srcPath, workDir, tag) {
  mkdirSync(workDir, { recursive: true });
  const cells = {};
  for (const [cc, opt] of CELLS) {
    const out = `${workDir}/${tag}.${cc}${opt}.s`;
    const asm = await compile(cc, [opt], srcPath, out);
    cells[`${cc} ${opt}`] = asm !== null;
    rmSync(out, { force: true });
  }
  return { ok: Object.values(cells).every(Boolean), cells };
}

/** Compile-check many items with an explicit concurrency. */
export function compileCheckAll(items, workDir, conc = CONCURRENCY) {
  return pool(items, (it) => compileCheck(it.path, workDir, it.tag), conc);
}
