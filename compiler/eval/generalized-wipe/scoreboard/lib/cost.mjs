/**
 * Cost = compiler invocations producing assembly / IR / an object, per file of the
 * task's split (D17, D28). AST-only dumps count 0 for everyone; links are not
 * counted; a cache hit counts (the cost is the work). Pure: rows are passed in.
 *
 * Reference per task (the task's reference baseline): T1 union of the spelling
 * table and missed-wipes (0), T2 verdictOf (8 per file: with / without x 2 x 2),
 * T3 the hook (4 per file: with / without x 2 compilers at -O2), T4 A0 (0). A
 * reference of 0 is floored at 1 so that "> 10x" stays defined.
 */
import { compileCount } from '../../fate-ledger/lib/c1.mjs';

export const COST_FACTOR = 10;
export const REFERENCE = Object.freeze({ T1: 'base-union', T2: 'base-verdictOf', T3: 'base-hook', T4: 'base-A0' });
export const PLUGIN = Object.freeze(new Set(['idea2', 'idea2-unfiltered', 'idea5', 'idea7', 'C1', 'C5-A2-a', 'C5-A1-a', 'C5-A2-b', 'C5-A1-b']));

const distinct = (xs) => new Set(xs).size;
const per = (num, files) => (files > 0 ? Math.round((num / files) * 1e4) / 1e4 : null);

/** idea 1: compiled knockout cells + as-written cells, per file with a knockout row. */
export function idea1Cost(koRows) {
  const files = distinct((koRows || []).map((r) => r.id));
  const c = compileCount(koRows || [], null);
  return { perFile: per(c.total, files), total: c.total, files, source: 'knockout ko-rows: compiled knockout cells + as-written cells (fate-ledger compileCount)' };
}

/** idea 3: distinct stock (compiler, level) cells per file; with knockout cells for T1 / C2. */
export function idea3Cost(cells, knockoutRows, { withKnockout }) {
  const stock = (cells || []).filter((r) => r.variant === 'w' || r.variant === undefined);
  const files = distinct(stock.map((r) => r.id));
  const cellN = distinct(stock.map((r) => `${r.id}|${r.compiler}|${r.level}`));
  const koN = withKnockout ? distinct((knockoutRows || []).map((r) => `${r.id}|${r.variant}|${r.compiler}|${r.level}`)) : 0;
  return { perFile: per(cellN + koN, files), total: cellN + koN, files, source: withKnockout ? 'noninterference cells + knockout rows: distinct builds (a profile reuses its build)' : 'noninterference cells: distinct (compiler, level) builds per file (profiles share a build)' };
}

/** idea 5: 6 builds per (file, level) it read (plain, tag asm, sensor asm, sensor names asm, tag IR, sensor IR). */
export function idea5Cost(bsFiles) {
  const files = distinct((bsFiles || []).map((f) => f.id));
  const cells = distinct((bsFiles || []).map((f) => `${f.id}|${f.level}`));
  return { perFile: per(6 * cells, files), total: 6 * cells, files, source: 'buffer-sensor files.jsonl: 6 builds per (file, level) read' };
}

/** idea 2: 2 plugin compiles per file per level read (final-store; fate-ledger uses the same 2). */
export const idea2Cost = (levels = 1) => ({ perFile: 2 * levels, source: `final-store: 2 plugin compiles per file per level (${levels} level(s) read)` });

/**
 * The cost table of one split.
 * @returns {Object<string, {perFile, source, plugin}>}
 */
export function costTable({ koRows, niCells, niKnockout, bsFiles, c1 }) {
  const i1 = idea1Cost(koRows);
  const i3t2 = idea3Cost(niCells, null, { withKnockout: false });
  const i3t1 = idea3Cost(niCells, niKnockout, { withKnockout: true });
  const i5 = idea5Cost(bsFiles);
  const i2 = idea2Cost(1);
  const add = (...xs) => (xs.every((x) => x !== null && x !== undefined) ? Math.round(xs.reduce((s, x) => s + x, 0) * 1e4) / 1e4 : null);
  const t = {
    idea1: { perFile: i1.perFile, source: i1.source },
    idea2: { perFile: i2.perFile, source: i2.source },
    'idea2-unfiltered': { perFile: i2.perFile, source: i2.source },
    'idea3@T1': { perFile: i3t1.perFile, source: i3t1.source },
    idea3: { perFile: i3t2.perFile, source: i3t2.source },
    idea5: { perFile: i5.perFile, source: i5.source },
    idea7: { perFile: add(i2.perFile, i5.perFile), source: 'idea 2 + idea 5 (no build of its own)' },
    idea8b: { perFile: 4, source: '4 as-written cells per file (read from the base cache; counted as work)' },
    'idea4-A2': { perFile: 0, source: 'one clang AST dump per file (counted 0)' },
    'idea4-A2nx': { perFile: 0, source: 'AST only' },
    'idea4-A2r': { perFile: 0, source: 'AST only' },
    'idea8a-A1': { perFile: 0, source: 'AST only' },
    'idea8a-A1nc': { perFile: 0, source: 'AST only' },
    idea6: { perFile: null, source: 'not computed: T5 has no reference baseline' },
    C1: { perFile: c1 && c1.files ? per(c1.compilesWithPrefilter, c1.files) : null, source: 'fate-ledger c1Summary: restricted knockout cells + as-written + 2 final-store compiles per analysed file' },
    'C5-A2-a': { perFile: i2.perFile, source: 'idea 2 (A2 builds nothing)' },
    'C5-A1-a': { perFile: i2.perFile, source: 'idea 2 (A1 builds nothing)' },
    'C5-A2-b': { perFile: add(i2.perFile, i5.perFile), source: 'idea 7' },
    'C5-A1-b': { perFile: add(i2.perFile, i5.perFile), source: 'idea 7' },
    'C6-AND': { perFile: add(i1.perFile, i3t2.perFile), source: 'idea 1 + idea 3 cells' },
    'C6-OR': { perFile: add(i1.perFile, i3t2.perFile), source: 'idea 1 + idea 3 cells' },
    C2: { perFile: i3t1.perFile, source: 'idea 3 cells + knockout (the ranking builds nothing)' },
    'base-union': { perFile: 0, source: 'lexical' },
    'base-hook': { perFile: 4, source: 'hook: with / without x 2 compilers at -O2' },
    'base-verdictOf': { perFile: 8, source: 'with / without x 2 compilers x 2 levels' },
    'base-rateTable': { perFile: 0, source: 'reads the idiom' },
    'base-VG-MEM-006': { perFile: 0, source: 'lexical' },
    'base-A0': { perFile: 0, source: 'lexical' },
  };
  for (const k of Object.keys(t)) t[k].plugin = PLUGIN.has(k);
  return t;
}

/** Cost entry of a method on a task (idea 3 and C2 cost more on T1 / T4, where the knockout runs). */
export function costOf(table, method, task) {
  if (method === 'idea3' && (task === 'T1' || task === 'T4')) return table['idea3@T1'];
  if (method.startsWith('C2')) return table.C2;
  if (method.startsWith('idea4-') || method.startsWith('idea8a-')) return table[method] || { perFile: 0, source: 'AST only', plugin: false };
  return table[method] || null;
}

/** "cost > 10x the baseline's" (null when the method's cost is unknown). */
export function costTooHigh(table, method, task) {
  const ref = table[REFERENCE[task]];
  const c = costOf(table, method, task);
  if (!ref || !c || c.perFile === null || c.perFile === undefined) return null;
  return c.perFile > COST_FACTOR * Math.max(1, ref.perFile);
}
