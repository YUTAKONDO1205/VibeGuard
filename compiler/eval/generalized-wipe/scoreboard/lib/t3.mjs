/**
 * T3 on L3 plants and their unplanted originals. Pure.
 *
 * Units: every plant of the truth file and each plant's original (its source
 * file; listed once). Truth: the plant leaves its secret; the original does not,
 * at -O0. A reader returns per unit {answered, flagged, fa, o2only, reason}:
 *
 *   plant recall  = flagged / answered plants (any flag counts)
 *   false alarms  = fa / answered originals, under decision D-T3FA: a flag on an
 *                   original is a false alarm iff it was read from the -O0
 *                   artifact or it asserts that no wipe is written. A flag that
 *                   claims only -O2 loss of a written wipe is `o2only`, counted
 *                   in its own column (L3 says nothing about -O2).
 *   raw           = any flag on an original, beside.
 * Each method's rows name the level it read (D16, D22).
 */
import { ratioRow, plainRow } from './rows.mjs';
import { stockCells } from './labels.mjs';

export const ANSWERED_NI = Object.freeze(['RESIDUE', 'FRAGMENT', 'NONE']);

/** Units from plantsOf(truth) output. */
export function t3Units(plants, clusterOf) {
  const units = [];
  const seen = new Set();
  for (const p of plants) {
    const cluster = p.scenario || clusterOf.get(p.sourceId) || `file:${p.sourceId}`;
    units.push({ key: p.id, id: p.id, kind: 'plant', plantId: p.id, sourceId: p.sourceId, cluster, deletedObjects: p.deletedObjects || [] });
    if (!seen.has(p.sourceId)) {
      seen.add(p.sourceId);
      units.push({ key: p.sourceId, id: p.sourceId, kind: 'original', plantId: p.id, sourceId: p.sourceId, cluster, deletedObjects: p.deletedObjects || [] });
    }
  }
  return units;
}

const NO = (reason) => ({ answered: false, flagged: false, fa: false, o2only: false, reason });

/** idea 3: RESIDUE in any -O0 cell (either compiler, either profile): its item 11 rule. */
export function idea3T3Reader(l3Rows, cellRows) {
  const ix = new Map();
  const add = (r) => { if (r.level !== '-O0') return; if (!ix.has(r.id)) ix.set(r.id, []); ix.get(r.id).push(r.class); };
  for (const r of [...stockCells(l3Rows, 'success'), ...stockCells(l3Rows, 'failure')]) add(r);
  for (const r of [...stockCells(cellRows, 'success'), ...stockCells(cellRows, 'failure')]) add(r);
  return (u) => {
    const cls = ix.get(u.id) || [];
    const flagged = cls.includes('RESIDUE');
    if (!flagged && !cls.some((c) => ANSWERED_NI.includes(c))) return NO(cls.length ? 'no -O0 cell answered' : 'no -O0 cell');
    return { answered: true, flagged, fa: u.kind === 'original' && flagged, o2only: false, reason: null };
  };
}

/** idea 7: the -O2 fate of the given object (dev: the L4 object; held-out: no object given). */
export function idea7T3Reader(t3Rows, objectSources) {
  const ix = new Map();
  for (const r of t3Rows || []) {
    if (!objectSources.includes(r.objectSource)) continue;
    if (!ix.has(r.unitId)) ix.set(r.unitId, []);
    ix.get(r.unitId).push(r);
  }
  return (u) => {
    if (!objectSources.length) return NO('no given object in this split');
    const rs = ix.get(u.key) || [];
    if (rs.length !== 1) return NO(rs.length ? 'several given objects' : 'no row');
    const f = rs[0].fate;
    if (!f || f === 'unknown') return NO('fate unknown');
    const flagged = f === 'left' || f === 'overwritten-deleted';
    return { answered: true, flagged, fa: u.kind === 'original' && f === 'left', o2only: u.kind === 'original' && f === 'overwritten-deleted', reason: null };
  };
}

/** C5 rows of one arm and variant (fate-ledger c5.jsonl). */
export function c5Reader(c5Rows, arm, variant) {
  const ix = new Map();
  for (const r of c5Rows || []) if (r.arm === arm && r.variant === variant) ix.set(r.unitId, r);
  return (u) => {
    const r = ix.get(u.key);
    if (!r) return NO('no C5 row');
    if (!r.answered) return NO(r.reason || 'unanswered');
    const flagged = r.flagged === true;
    return { answered: true, flagged, fa: u.kind === 'original' && flagged, o2only: false, reason: null };
  };
}

/** Baseline hook (headline: ELIMINATED or NO_WIPE_FOUND; strict: ELIMINATED). */
export function hookT3Reader(t3Files, { strict = false } = {}) {
  const ix = new Map((t3Files || []).map((f) => [f.id, f]));
  return (u) => {
    const f = ix.get(u.key);
    const res = f && f.hook ? f.hook.result : null;
    if (!['ELIMINATED', 'NO_WIPE_FOUND', 'SURVIVED'].includes(res)) return NO(res ? `hook ${res}` : 'no hook result');
    const flagged = strict ? res === 'ELIMINATED' : res === 'ELIMINATED' || res === 'NO_WIPE_FOUND';
    return {
      answered: true, flagged,
      fa: u.kind === 'original' && !strict && res === 'NO_WIPE_FOUND',
      o2only: u.kind === 'original' && res === 'ELIMINATED',
      reason: null,
    };
  };
}

/** Baseline VG-MEM-006 (headline: a finding in the target body; inFile beside). */
export function vgMem006T3Reader(t3Files, { inFile = false } = {}) {
  const ix = new Map((t3Files || []).map((f) => [f.id, f]));
  return (u) => {
    const f = ix.get(u.key);
    const v = f && f.vgMem006 ? (inFile ? f.vgMem006.flaggedInFile : f.vgMem006.flagged) : null;
    if (v !== true && v !== false) return NO('not answered');
    return { answered: true, flagged: v, fa: false, o2only: u.kind === 'original' && v, reason: null };
  };
}

export const readUnits = (units, reader) => units.map((u) => ({ ...u, ...reader(u) }));

/** The rows of one method. */
export function scoreT3(method, outcomes, { split, level, note = null, B }) {
  const P = outcomes.filter((u) => u.kind === 'plant');
  const O = outcomes.filter((u) => u.kind === 'original');
  const pa = P.filter((u) => u.answered);
  const oa = O.filter((u) => u.answered);
  const base = { method, task: 'T3', split, labelSet: 'L3', scope: 'all', level, note, B };
  return [
    ratioRow({ ...base, metric: 'plantRecall', n: P.length, answered: pa.length, units: P.map((u) => ({ cluster: u.cluster, num: u.answered && u.flagged ? 1 : 0, den: u.answered ? 1 : 0 })) }),
    ratioRow({ ...base, metric: 'falseAlarm', n: O.length, answered: oa.length, units: O.map((u) => ({ cluster: u.cluster, num: u.answered && u.fa ? 1 : 0, den: u.answered ? 1 : 0 })) }),
    ratioRow({ ...base, metric: 'anyFlagOriginal', n: O.length, answered: oa.length, units: O.map((u) => ({ cluster: u.cluster, num: u.answered && u.flagged ? 1 : 0, den: u.answered ? 1 : 0 })), ci: false }),
    plainRow({ ...base, metric: 'o2OnlyFlags', n: O.length, answered: oa.length, value: oa.filter((u) => u.o2only).length, num: oa.filter((u) => u.o2only).length, den: oa.length }),
  ];
}

/** D10 vector of a T3 unit over ALL units: [plant flagged, plant, original false alarm, original]. */
export const t3Vector = (u) => [u.kind === 'plant' && u.answered && u.flagged ? 1 : 0, u.kind === 'plant' ? 1 : 0, u.kind === 'original' && u.answered && u.fa ? 1 : 0, u.kind === 'original' ? 1 : 0];
export const t3Stat = (v) => (v[1] > 0 && v[3] > 0 ? v[0] / v[1] - v[2] / v[3] : null);
