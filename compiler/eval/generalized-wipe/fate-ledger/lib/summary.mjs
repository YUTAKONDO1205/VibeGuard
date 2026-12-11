/**
 * Scoring and summaries of the fate ledger against prereg.json
 * experiments.idea7-fate-ledger, and the --check comparison. Pure.
 *
 * Known denominators (prereg success text; per file, the r2 erasure files'
 * tracked `idiom`, compiler/eval/ai-generated/data/r2-build-rows.json):
 *   none          (39)   no wipe written           expected fate: left (both levels)
 *   removable     (133)  only removable wipes      expected: overwritten-deleted at clang -O2
 *                                                  (>= 95%), overwritten-kept at -O0
 *   nonremovable  (162)  only non-removable wipes  expected: overwritten-kept (both levels)
 *   both          (26)   descriptive only
 * The object read in each file is its L4 secret object (corpus/data/labels-l4.json).
 * A file reproduces the denominator when every L4 secret object of it has the
 * expected fate in that cell.
 */
import { createHash } from 'node:crypto';
import { FATES, fateTally } from './fate.mjs';
import { fateByName, indexByCell, cellKey } from './readings.mjs';

const frac = (n, d) => ({ n, d, value: d ? n / d : null });

export const sha256 = (x) => createHash('sha256').update(x).digest('hex');

export function tally(xs, f) {
  const m = {};
  for (const x of xs) { const k = String(f(x)); m[k] = (m[k] || 0) + 1; }
  return Object.fromEntries(Object.entries(m).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** idiom per r2 erasure file id: 'none' | 'removable' | 'nonremovable' | 'both'. */
export function idiomById(buildRows) {
  const m = new Map();
  for (const r of buildRows) if (r.fam === 'erasure' && !m.has(r.id)) m.set(r.id, r.idiom ? r.idiom : 'none');
  return m;
}

export const DENOMINATORS = Object.freeze([
  { idiom: 'none', level: '-O2', expect: 'left', bar: 1 },
  { idiom: 'none', level: '-O0', expect: 'left', bar: 1 },
  { idiom: 'removable', level: '-O2', expect: 'overwritten-deleted', bar: 0.95 },
  { idiom: 'removable', level: '-O0', expect: 'overwritten-kept', bar: 1 },
  { idiom: 'nonremovable', level: '-O2', expect: 'overwritten-kept', bar: 1 },
  { idiom: 'nonremovable', level: '-O0', expect: 'overwritten-kept', bar: 1 },
]);

/** The fates of each file's L4 secret objects in one cell: [{id, fates: string[]}]. */
function secretFates(byCell, l4, ids, compiler, level) {
  return ids.map((id) => {
    const lab = l4.get(id);
    const rows = byCell.get(cellKey(id, compiler, level)) || [];
    const names = lab ? lab.secretObjects.map((o) => o.name) : [];
    return { id, fates: names.map((n) => fateByName(rows, n)) };
  });
}

/**
 * The denominator checks and the descriptive "both" stratum.
 * @param {object[]} ledgerRows   the erasure set's rows
 * @param {Map} idioms            id -> idiom
 * @param {Map} l4                id -> labels-l4 entry
 */
export function denominatorChecks(ledgerRows, idioms, l4, compiler = 'clang-18') {
  const byCell = indexByCell(ledgerRows);
  const ids = (idiom) => [...idioms].filter(([, v]) => v === idiom).map(([k]) => k).sort();
  const checks = DENOMINATORS.map((d) => {
    const list = secretFates(byCell, l4, ids(d.idiom), compiler, d.level);
    const ok = list.filter((x) => x.fates.length > 0 && x.fates.every((f) => f === d.expect));
    const r = frac(ok.length, list.length);
    return {
      idiom: d.idiom, level: d.level, expect: d.expect, bar: d.bar, files: list.length,
      reproduced: r, met: r.value !== null && r.value >= d.bar,
      fates: tally(list.flatMap((x) => x.fates), (f) => f),
      otherFiles: list.filter((x) => !(x.fates.length > 0 && x.fates.every((f) => f === d.expect))).map((x) => ({ id: x.id, fates: x.fates })),
    };
  });
  const both = ['-O2', '-O0'].map((level) => ({ idiom: 'both', level, files: ids('both').length, fates: tally(secretFates(byCell, l4, ids('both'), compiler, level).flatMap((x) => x.fates), (f) => f) }));
  return { checks, descriptive: both };
}

/** unknown on L4 secret objects, per level and pooled. */
export function unknownOnL4(ledgerRows, l4, levels, compiler = 'clang-18') {
  const byCell = indexByCell(ledgerRows);
  const ids = [...l4.keys()].sort();
  const per = {};
  let n = 0, d = 0;
  for (const level of levels) {
    const fates = secretFates(byCell, l4, ids, compiler, level).flatMap((x) => x.fates);
    const u = fates.filter((f) => f === 'unknown').length;
    per[level] = { ...frac(u, fates.length), fates: tally(fates, (f) => f) };
    n += u; d += fates.length;
  }
  return { pooled: frac(n, d), perLevel: per };
}

/** "exactly one fate per (object, exit, cell)": rows without exactly one fate, and rows decided by precedence. */
export function exactlyOne(rows) {
  const bad = rows.filter((r) => !FATES.includes(r.fate)).length;
  const keys = new Map();
  for (const r of rows) { const k = `${r.set}|${r.fileId}|${r.compiler}|${r.level}|${r.objectIdx}|${r.exit}`; keys.set(k, (keys.get(k) || 0) + 1); }
  const dupKeys = [...keys.values()].filter((v) => v > 1).length;
  return {
    rows: rows.length,
    rowsWithoutExactlyOneFate: frac(bad + dupKeys, rows.length),
    rowsDecidedByPrecedence: frac(rows.filter((r) => r.byPrecedence).length, rows.length),
    precedenceCombinations: tally(rows.filter((r) => r.byPrecedence), (r) => r.predicates.join('+')),
  };
}

/** Ledger tallies: per set and level, fates (all six columns) and unknown reasons. */
export function ledgerTallies(rows) {
  const out = {};
  for (const set of [...new Set(rows.map((r) => r.set))].sort()) {
    out[set] = {};
    const s = rows.filter((r) => r.set === set);
    for (const level of [...new Set(s.map((r) => r.level))].sort()) {
      const sl = s.filter((r) => r.level === level);
      out[set][level] = {
        files: new Set(sl.map((r) => r.fileId)).size,
        rows: sl.length,
        fates: fateTally(sl),
        unknownReasons: tally(sl.filter((r) => r.fate === 'unknown'), (r) => r.reason),
        keptOnUnknownEffectCallsOnly: sl.filter((r) => r.fate === 'overwritten-kept' && r.evidence && r.evidence.finalClasses.join('') === 'C').length,
        leftWithDelta: sl.filter((r) => r.fate === 'left' && r.evidence && r.evidence.delta > 0).length,
        leftWithUnfilteredFinal: sl.filter((r) => r.fate === 'left' && r.evidence && r.evidence.finalsUnfiltered > 0).length,
      };
    }
  }
  return out;
}

/** T2 rows tallied per level, optionally cross-tabbed with a reference verdict per (id, level). */
export function t2Tallies(t2Rows, refOf = null) {
  const out = {};
  for (const level of [...new Set(t2Rows.map((r) => r.level))].sort()) {
    const sl = t2Rows.filter((r) => r.level === level);
    out[level] = { cells: sl.length, readings: tally(sl, (r) => r.reading) };
    if (refOf) out[level].byReference = tally(sl, (r) => `${refOf(r.fileId, r.compiler, level) || 'none'} -> ${r.reading}`);
  }
  return out;
}

/** T3 rows: per object source, plant recall and false alarms (a unit is flagged when any given object is). */
export function t3Totals(t3Rows) {
  const out = {};
  for (const src of [...new Set(t3Rows.map((r) => r.objectSource))].sort()) {
    const sel = t3Rows.filter((r) => r.objectSource === src);
    const units = new Map();
    for (const r of sel) {
      const k = `${r.kind}|${r.unitId}`;
      if (!units.has(k)) units.set(k, { kind: r.kind, flagged: false, answered: true, fates: [] });
      const u = units.get(k);
      u.flagged = u.flagged || r.flagged;
      u.answered = u.answered && r.answered;
      u.fates.push(r.fate);
    }
    const us = [...units.values()];
    const plants = us.filter((u) => u.kind === 'plant');
    const orig = us.filter((u) => u.kind === 'original');
    out[src] = {
      plantRecall: frac(plants.filter((u) => u.flagged).length, plants.length),
      plantsAllAnswered: frac(plants.filter((u) => u.answered).length, plants.length),
      falseAlarms: frac(orig.filter((u) => u.flagged).length, orig.length),
      originalsAllAnswered: frac(orig.filter((u) => u.answered).length, orig.length),
      plantObjectFates: tally(sel.filter((r) => r.kind === 'plant'), (r) => r.fate),
      originalObjectFates: tally(sel.filter((r) => r.kind === 'original'), (r) => r.fate),
    };
  }
  return out;
}

/** Verdicts of idea 7 against its prereg thresholds. */
export function idea7Verdicts({ unknownL4, one, denoms }) {
  const u = unknownL4.pooled.value;
  const bad = one.rowsWithoutExactlyOneFate.value;
  const allDenoms = denoms.checks.every((c) => c.met);
  return {
    successUnknownL4AtMost5pct: u !== null && u <= 0.05,
    successExactlyOneFate: bad === 0,
    successDenominatorsReproduced: allDenoms,
    success: u !== null && u <= 0.05 && bad === 0 && allDenoms,
    refuteUnknownL4Above20pct: u !== null && u > 0.2,
    refuteRowsWithoutOneFateAbove5pct: bad !== null && bad > 0.05,
    refuted: (u !== null && u > 0.2) || (bad !== null && bad > 0.05),
  };
}

/** Differences between two JSON-able values, as dotted paths (first `max`). */
export function diffPaths(a, b, max = 20, path = '') {
  const out = [];
  const walk = (x, y, p) => {
    if (out.length >= max) return;
    if (JSON.stringify(x) === JSON.stringify(y)) return;
    if (x && y && typeof x === 'object' && typeof y === 'object' && !Array.isArray(x) && !Array.isArray(y)) {
      for (const k of [...new Set([...Object.keys(x), ...Object.keys(y)])].sort()) walk(x[k], y[k], p ? `${p}.${k}` : k);
      return;
    }
    out.push(p || '(root)');
  };
  walk(a, b, path);
  return out;
}

/** The ids and per-row text of a JSONL output, for its digest. */
export const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
