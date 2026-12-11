/**
 * C5 of prereg.json combinations.measured (T3): idea 2 "no final overwrite"
 * (variant a) or idea 7 "left" (variant b), AND idea 4/8a top-1. Pure.
 *
 * Per L3 plant (a file with a frozen L1a eraser deleted) and per unplanted
 * original (the plant's source file; a flag there is a false alarm), for each
 * secret-rank arm:
 *   1. the arm's top-1 object for the file (rank 1 among the arm's rows);
 *   2. variant a: flagged when final-store's rows of the file hold no final
 *      overwrite (value filter, the pre-registered row set) of that object;
 *      variant b: flagged when that object's ledger fate in the file's
 *      clang-18 -O2 cell is left.
 * answered is false when the top-1 cannot be read: no rank row, more than one
 * rank-1 row, the top-1 is not a local (final-store and the sensor only see
 * aggregate locals), its name matches no final-store object or more than one,
 * the final-store record is unusable (variant a), or the fate is unknown
 * (variant b). An unanswered unit is never flagged.
 *
 * secret-rank object ids are '<role>:<name>@<declOffset>' (role local | param).
 * The join to the other inputs is by role local and exact name.
 */
import { fsFileProblem, finalsOf } from './fate.mjs';
import { fateByName } from './readings.mjs';

export const C5_SCHEMA = 'fate-c5-v1';
export const C5_ARMS = Object.freeze(['A1', 'A2']);
export const C5_VARIANTS = Object.freeze(['a', 'b']);

/** '<role>:<name>@<off>' -> {role, name}; null when the id does not parse. */
export function parseRankObject(id) {
  const m = /^(local|param):(.+)@(\d+)$/.exec(String(id));
  return m ? { role: m[1], name: m[2] } : null;
}

/**
 * The top-1 object of one file under one arm.
 * @param {object[]} rankRows   rank-v1 rows of that file and arm (one fold only)
 * @returns {{object: string|null, problem: string|null}}
 */
export function top1(rankRows) {
  const r1 = (rankRows || []).filter((r) => r.rank === 1);
  if (r1.length === 0) return { object: null, problem: 'no-rank-row' };
  if (r1.length > 1) return { object: null, problem: 'several-rank-1' };
  return { object: r1[0].object, problem: null };
}

/**
 * Variant a and b for one unit.
 * @param {object} p
 * @param {string|null} p.top1Object   secret-rank object id or null
 * @param {string|null} p.top1Problem
 * @param {object|null} p.fsFile       final-store file output of the unit's file
 * @param {string} p.fn
 * @param {object[]} p.cellRows        ledger rows of the unit's clang-18 -O2 cell
 * @returns {{a: {flagged, answered, reason}, b: {flagged, answered, reason, fate}, name}}
 */
export function c5Decide({ top1Object, top1Problem = null, fsFile, fn, cellRows }) {
  const no = (reason) => ({ flagged: false, answered: false, reason });
  if (!top1Object) return { name: null, a: no(top1Problem || 'no-top-1'), b: { ...no(top1Problem || 'no-top-1'), fate: null } };
  const p = parseRankObject(top1Object);
  if (!p) return { name: null, a: no('top-1-unparsed'), b: { ...no('top-1-unparsed'), fate: null } };
  if (p.role !== 'local') return { name: p.name, a: no('top-1-not-a-local'), b: { ...no('top-1-not-a-local'), fate: null } };

  let a;
  const fsProblem = fsFileProblem(fsFile, fn);
  if (fsProblem) a = no(fsProblem);
  else {
    const objs = fsFile.objects.filter((o) => o.name === p.name);
    if (objs.length === 0) a = no('top-1-not-a-final-store-object');
    else if (objs.length > 1) a = no('top-1-name-ambiguous');
    else a = { flagged: finalsOf(fsFile, objs[0].idx, { valueFilter: true }).length === 0, answered: true, reason: null };
  }

  const fate = fateByName(cellRows, p.name);
  const b = fate === 'unknown' ? { ...no('fate-unknown'), fate } : { flagged: fate === 'left', answered: true, reason: null, fate };
  return { name: p.name, a, b };
}

const frac = (n, d) => ({ n, d, value: d ? n / d : null });

/** Totals of C5 rows: per arm x variant, plant recall and false alarms on originals. */
export function c5Totals(rows) {
  const out = {};
  for (const arm of [...new Set(rows.map((r) => r.arm))].sort()) {
    out[arm] = {};
    for (const v of [...new Set(rows.map((r) => r.variant))].sort()) {
      const sel = rows.filter((r) => r.arm === arm && r.variant === v);
      const plants = sel.filter((r) => r.kind === 'plant');
      const orig = sel.filter((r) => r.kind === 'original');
      const ansP = plants.filter((r) => r.answered);
      const ansO = orig.filter((r) => r.answered);
      out[arm][v] = {
        plantRecall: frac(plants.filter((r) => r.flagged).length, plants.length),
        plantAnswered: frac(ansP.length, plants.length),
        plantRecallOnAnswered: frac(ansP.filter((r) => r.flagged).length, ansP.length),
        falseAlarms: frac(orig.filter((r) => r.flagged).length, orig.length),
        originalAnswered: frac(ansO.length, orig.length),
        falseAlarmsOnAnswered: frac(ansO.filter((r) => r.flagged).length, ansO.length),
        top1IsDeletedObject: { plants: plants.filter((r) => r.top1IsDeletedObject === true).length, originals: orig.filter((r) => r.top1IsDeletedObject === true).length },
        top1IsL4Secret: sel.some((r) => r.top1IsL4Secret != null)
          ? { plants: plants.filter((r) => r.top1IsL4Secret === true).length, originals: orig.filter((r) => r.top1IsL4Secret === true).length }
          : null,
        plantsFlaggedOnAnotherObject: plants.filter((r) => r.flagged && r.top1IsDeletedObject === false).length,
        unansweredReasons: tally(sel.filter((r) => !r.answered), (r) => r.reason),
      };
    }
  }
  return out;
}

function tally(xs, f) {
  const m = {};
  for (const x of xs) { const k = f(x); m[k] = (m[k] || 0) + 1; }
  return Object.fromEntries(Object.entries(m).sort());
}
