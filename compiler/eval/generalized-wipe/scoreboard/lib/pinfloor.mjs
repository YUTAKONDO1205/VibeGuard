/**
 * Post-hoc (written after stage 4; REVIEW.md F1): idea 3's class, and so L2, read
 * again with the RESIDUE floor matched to the PIN. Never a verdict: the
 * pre-registered floor is 8 and the pre-registered adoption stands. Pure.
 *
 * Why. A cell is RESIDUE when its longest run of secret-dependent stack bytes is
 * >= 8. Every pinpad file holds a 6-digit PIN (PIN_LEN 6, PIN_DIGITS 6, pin[6],
 * pin[7] in all of them), so a PIN left whole on the stack reads FRAGMENT (run 6,
 * or 7 where a file reads 7 keypad bytes and never terminates them) and becomes a
 * "kept" L2 label. Every other scenario's secret is 20 bytes or longer, so the
 * floor of 8 is below its length and nothing else moves.
 *
 * Variants (floor per row):
 *   prereg     8 everywhere: the identity, used to check this module against the
 *              stored rows before anything else is read
 *   pin        6 for pinpad (the PIN's digit count), 8 elsewhere: the answer
 *   pinInObject 6 for a pinpad row whose longest run lies in the PIN buffer
 *              (inObject), 8 otherwise: separates the retained PIN from the
 *              6-byte runs some clang cells show in a callee frame below it
 *   delivered  min(8, objectBytes) for pinpad, i.e. how many bytes the keypad
 *              delivered (6 or 7), 8 elsewhere: shown beside `pin`, because a
 *              file that reads 7 bytes and terminates in place holds 6
 *
 * Only rows the instrument answered (RESIDUE, FRAGMENT, NONE) change class; a
 * refusal stays a refusal. Knockout rows keep their measured class, but their
 * baseClass is the stock -O0 cell's class and is re-read with it; the knockout
 * selection (bases NONE or FRAGMENT) only shrinks when the floor drops, so no
 * measurement is missing. Phenotypes are derived again with the lane's own code.
 */
import { RESIDUE_FLOOR, SCORED } from '../../noninterference/lib/differential.mjs';
import { phenotypeRows } from '../../noninterference/lib/phenotype.mjs';
import { l2Labels, stockCells } from './labels.mjs';

export const PIN_SCENARIO = 'pinpad';
export const PIN_DIGITS = 6;

export const VARIANTS = Object.freeze({
  prereg: () => RESIDUE_FLOOR,
  pin: (r) => (r.scenario === PIN_SCENARIO ? PIN_DIGITS : RESIDUE_FLOOR),
  pinInObject: (r) => (r.scenario === PIN_SCENARIO && r.inObject === true ? PIN_DIGITS : RESIDUE_FLOOR),
  delivered: (r) => {
    if (r.scenario !== PIN_SCENARIO) return RESIDUE_FLOOR;
    if (!Number.isInteger(r.objectBytes) || r.objectBytes < 1) throw new Error(`delivered floor: ${r.id} ${r.compiler} ${r.level} has no objectBytes`);
    return Math.min(RESIDUE_FLOOR, r.objectBytes);
  },
});

/** Class of a longest run at a floor. */
export function classAt(len, floor) {
  if (!Number.isInteger(len) || len < 0) throw new Error(`bad run length ${len}`);
  if (!Number.isInteger(floor) || floor < 1) throw new Error(`bad floor ${floor}`);
  if (len >= floor) return 'RESIDUE';
  if (len >= 1) return 'FRAGMENT';
  return 'NONE';
}

/**
 * One row re-read at its floor. Throws when an answered row's stored class is not
 * what the pre-registered floor gives for its runLen (the rows are not what this
 * module assumes).
 */
export function reclassRow(r, floorOf) {
  if (!SCORED.has(r.class)) return r;
  if (classAt(r.runLen, RESIDUE_FLOOR) !== r.class) throw new Error(`row ${r.id} ${r.compiler} ${r.level} ${r.profile}: class ${r.class} with runLen ${r.runLen}`);
  const c = classAt(r.runLen, floorOf(r));
  return c === r.class ? r : { ...r, class: c, windowClass: c };
}

const stockKey = (id, cc, level, profile) => `${id}|${cc}|${level}|${profile}`;
const isStock = (r) => (r.variant === 'w' || r.variant === undefined) && (r.arm === 'stock' || r.arm === undefined);

/**
 * The noninterference rows re-read at a variant's floor.
 * @param {{cells, knockout, phenotype, l3}} ni  as the scoreboard loads them
 * @param {Map<string, object>} plans  id -> knockout plan (for the phenotype)
 * @param {string} variant  key of VARIANTS
 * @returns {{cells, knockout, phenotype, l3}}
 */
export function reclassNi(ni, plans, variant) {
  const floorOf = VARIANTS[variant];
  if (!floorOf) throw new Error(`unknown variant ${variant}`);
  const cells = (ni.cells || []).map((r) => reclassRow(r, floorOf));
  const l3 = ni.l3 ? ni.l3.map((r) => reclassRow(r, floorOf)) : ni.l3;
  const base = new Map();
  for (const r of cells) if (isStock(r)) base.set(stockKey(r.id, r.compiler, r.level, r.profile), r.class);
  const knockout = ni.knockout ? ni.knockout.map((r) => {
    const b = base.get(stockKey(r.id, r.compiler, '-O0', r.profile));
    if (b === undefined) throw new Error(`knockout row ${r.id} ${r.compiler} ${r.profile}: no stock -O0 cell`);
    const k = reclassRow(r, floorOf);
    return b === r.baseClass && k === r ? r : { ...k, baseClass: b };
  }) : ni.knockout;
  const phenotype = knockout ? phenotypeRows(knockout, plans) : ni.phenotype;
  return { ...ni, cells, knockout, phenotype, l3 };
}

/**
 * The identity check: at the pre-registered floor every row and every phenotype
 * must come back exactly as stored. Returns the differences (empty when it holds).
 */
export function identityDiffs(ni, plans) {
  const again = reclassNi(ni, plans, 'prereg');
  const diffs = [];
  for (const k of ['cells', 'knockout', 'l3']) {
    const a = ni[k] || [], b = again[k] || [];
    if (a.length !== b.length) { diffs.push(`${k}: ${a.length} rows became ${b.length}`); continue; }
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) { diffs.push(`${k}[${i}] ${a[i].id} changed`); if (diffs.length > 20) return diffs; }
  }
  if (JSON.stringify(again.phenotype) !== JSON.stringify(ni.phenotype)) diffs.push('phenotype rows differ from the stored phenotype.json');
  return diffs;
}

/** What a variant moved in the rows: counts by kind and the cells that changed. */
export function rowFlips(before, after) {
  const out = {};
  for (const k of ['cells', 'knockout', 'l3']) {
    const a = before[k] || [], b = after[k] || [];
    const t = {};
    const changed = [];
    for (let i = 0; i < a.length; i++) {
      if (a[i].class === b[i].class && a[i].baseClass === b[i].baseClass) continue;
      const key = `${a[i].baseClass ? `${a[i].baseClass}->` : ''}${a[i].class} => ${b[i].baseClass ? `${b[i].baseClass}->` : ''}${b[i].class}`;
      t[key] = (t[key] || 0) + 1;
      if (k !== 'knockout') changed.push({ id: a[i].id, compiler: a[i].compiler, level: a[i].level, profile: a[i].profile, runLen: a[i].runLen, objectBytes: a[i].objectBytes ?? null, inObject: a[i].inObject ?? null, from: a[i].class, to: b[i].class });
    }
    out[k] = { changed: Object.values(t).reduce((x, y) => x + y, 0), byChange: t };
    if (k !== 'knockout') out[k].rows = changed;
  }
  const ph = (rows) => new Map((rows || []).map((p) => [`${p.id}|${p.stmtId}`, p]));
  const pa = ph(before.phenotype), pb = ph(after.phenotype);
  const t = {};
  const wipes = [];
  for (const [k, p] of pa) {
    const q = pb.get(k);
    if (!q) continue;
    if (p.phenotype !== q.phenotype || p.wipe !== q.wipe) {
      const key = `${p.phenotype}${p.wipe ? '(wipe)' : ''} => ${q.phenotype}${q.wipe ? '(wipe)' : ''}`;
      t[key] = (t[key] || 0) + 1;
      if (p.wipe !== q.wipe) wipes.push({ id: p.id, stmtId: p.stmtId, wipe: q.wipe });
    }
  }
  out.phenotype = { changed: Object.values(t).reduce((x, y) => x + y, 0), byChange: t, wipeFlips: wipes };
  return out;
}

const ROW_FIELDS = ['n', 'answered', 'answerRate', 'value', 'num', 'den', 'ciLow', 'ciHigh'];
export const rowKey = (r) => [r.method, r.task, r.labelSet ?? '-', r.scope ?? '-', r.metric].join('|');

/** Scoreboard rows whose numbers moved, keyed method|task|labelSet|scope|metric. */
export function rowDiffs(sbBefore, sbAfter) {
  const index = (rows) => {
    const m = new Map();
    for (const r of rows) {
      let k = rowKey(r);
      for (let i = 2; m.has(k); i++) k = `${rowKey(r)}#${i}`;
      m.set(k, r);
    }
    return m;
  };
  const a = index(sbBefore.rows), b = index(sbAfter.rows);
  const out = [];
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(k), y = b.get(k);
    const pick = (r) => (r ? Object.fromEntries(ROW_FIELDS.map((f) => [f, r[f] ?? null])) : null);
    const px = pick(x), py = pick(y);
    if (JSON.stringify(px) !== JSON.stringify(py)) out.push({ row: k, before: px, after: py });
  }
  return out.sort((p, q) => (p.row < q.row ? -1 : p.row > q.row ? 1 : 0));
}

/** Adoption per task, before and after, with every candidate whose status or bars moved. */
export function adoptionDiffs(sbBefore, sbAfter) {
  const byTask = (sb) => new Map(sb.adoption.tasks.map((t) => [t.task, t]));
  const a = byTask(sbBefore), b = byTask(sbAfter);
  const out = [];
  for (const [task, x] of a) {
    const y = b.get(task);
    const cand = (t) => new Map((t?.candidates || []).map((c) => [c.method, c]));
    const ca = cand(x), cb = cand(y);
    const moved = [];
    for (const [m, c] of ca) {
      const d = cb.get(m);
      const bars = (z) => (z?.bars || []).map((bar) => `${bar.name}=${bar.value}${bar.ok ? '' : '(fails)'}`);
      if (!d || c.status !== d.status || JSON.stringify(bars(c)) !== JSON.stringify(bars(d))) {
        moved.push({ method: m, before: { status: c.status, bars: bars(c) }, after: d ? { status: d.status, bars: bars(d) } : null });
      }
    }
    out.push({ task, before: x.adopted || null, after: y ? y.adopted || null : null, candidatesMoved: moved });
  }
  return out;
}

/** Combination results whose value or comparison moved. */
export function combinationDiffs(sbBefore, sbAfter) {
  const key = (c) => `${c.combination}|${c.task}|${c.labelSet}|${c.metric}`;
  const a = new Map(sbBefore.combinations.map((c) => [key(c), c])), b = new Map(sbAfter.combinations.map((c) => [key(c), c]));
  const pick = (c) => (c ? { value: c.value ?? null, vsBestMember: c.vsBestMember ? { method: c.vsBestMember.method, value: c.vsBestMember.value, diff: c.vsBestMember.diff, halfWidth: c.vsBestMember.halfWidth } : null, betterThanSingle: c.betterThanSingle ?? null } : null);
  const out = [];
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    const x = pick(a.get(k)), y = pick(b.get(k));
    if (JSON.stringify(x) !== JSON.stringify(y)) out.push({ combination: k, before: x, after: y });
  }
  return out.sort((p, q) => (p.combination < q.combination ? -1 : 1));
}

/** How the L2 labels moved between two readings of the same cells (aligned by index). */
export function l2Moves(before, after) {
  const a = l2Labels(before.cells), b = l2Labels(after.cells);
  const t = {};
  for (const [k, v] of a) { const w = b.get(k); if (w !== v) t[`${v}->${w ?? 'none'}`] = (t[`${v}->${w ?? 'none'}`] || 0) + 1; }
  const byConfig = {};
  const stock = new Set(stockCells(before.cells, 'success'));
  const after1 = after.cells;
  before.cells.forEach((r, i) => {
    if (!stock.has(r) || r.class === after1[i].class) return;
    const c = `${r.compiler} ${r.level}`;
    byConfig[c] = (byConfig[c] || 0) + 1;
  });
  return { labelsBefore: a.size, labelsAfter: b.size, moved: t, stockSuccessCellsMovedByConfig: byConfig };
}
