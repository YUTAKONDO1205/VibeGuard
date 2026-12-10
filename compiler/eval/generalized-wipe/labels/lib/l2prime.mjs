/**
 * L2' agreement and consensus, pure (../corpus/prereg-stage1.json l2prime,
 * readers). Reader returns, the lab key and the adjudications in; cell labels,
 * kappa, plant accuracy and the consensus out.
 */

export const VERDICTS = Object.freeze(['present', 'partial', 'absent', 'not-in-memory', 'unreadable']);
export const LABELS = Object.freeze(['kept', 'lost', 'no-label']);
export const PLANT_BAR = 11; // of 12

/** lost if any eraser is absent or partial; kept if every eraser is present; else no-label. */
export function cellLabel(erasers) {
  if (!Array.isArray(erasers) || !erasers.length) throw new Error('a cell needs >= 1 eraser verdict');
  const v = erasers.map((e) => e.verdict);
  for (const x of v) if (!VERDICTS.includes(x)) throw new Error(`unknown verdict ${x}`);
  if (v.some((x) => x === 'absent' || x === 'partial')) return 'lost';
  if (v.every((x) => x === 'present')) return 'kept';
  return 'no-label';
}

/** Cohen's kappa over any number of categories; pairs = [[a, b], ...]. null when undefined. */
export function kappa(pairs, cats = null) {
  const n = pairs.length;
  if (!n) return null;
  const C = cats ?? [...new Set(pairs.flat())].sort();
  let agree = 0;
  const ma = new Map(C.map((c) => [c, 0])), mb = new Map(C.map((c) => [c, 0]));
  for (const [a, b] of pairs) {
    if (!ma.has(a) || !mb.has(b)) throw new Error(`category outside ${C.join('/')}`);
    if (a === b) agree++;
    ma.set(a, ma.get(a) + 1); mb.set(b, mb.get(b) + 1);
  }
  const po = agree / n;
  let pe = 0;
  for (const c of C) pe += (ma.get(c) / n) * (mb.get(c) / n);
  if (pe === 1) return null;
  return (po - pe) / (1 - pe);
}

/** A x B confusion counts over LABELS (or any categories). */
export function confusion(pairs, cats = LABELS) {
  const m = Object.fromEntries(cats.map((a) => [a, Object.fromEntries(cats.map((b) => [b, 0]))]));
  for (const [a, b] of pairs) m[a][b]++;
  return m;
}

/**
 * Check one reader's merged return against the key: every cell once, every
 * eraser n of the key once. Returns a list of problems (empty when fine).
 */
export function returnProblems(ret, keyCells) {
  const out = [];
  const seen = new Map();
  for (const c of ret) {
    if (seen.has(c.cellId)) out.push(`${c.cellId}: returned twice`);
    seen.set(c.cellId, c);
  }
  for (const [id, k] of Object.entries(keyCells)) {
    const c = seen.get(id);
    if (!c) { out.push(`${id}: missing`); continue; }
    const want = k.erasers.map((e) => e.n).sort((a, b) => a - b);
    const got = (c.erasers ?? []).map((e) => e.n).sort((a, b) => a - b);
    if (JSON.stringify(want) !== JSON.stringify(got)) out.push(`${id}: erasers ${JSON.stringify(got)} != ${JSON.stringify(want)}`);
    for (const e of c.erasers ?? []) if (!VERDICTS.includes(e.verdict)) out.push(`${id}: eraser ${e.n} verdict ${e.verdict}`);
  }
  for (const id of seen.keys()) if (!keyCells[id]) out.push(`${id}: not in the key`);
  return out;
}

/** Plant accuracy of one reader: {correct, n, byKind: {kind: {correct, n}}, wrong: [cellId]}. */
export function plantAccuracy(ret, keyCells) {
  const byId = new Map(ret.map((c) => [c.cellId, c]));
  const acc = { correct: 0, n: 0, byKind: {}, wrong: [] };
  for (const [id, k] of Object.entries(keyCells)) {
    if (k.truth === null || k.truth === undefined) continue;
    const ok = cellLabel(byId.get(id).erasers) === k.truth;
    acc.n++; if (ok) acc.correct++; else acc.wrong.push(id);
    const b = (acc.byKind[k.kind] ??= { correct: 0, n: 0 });
    b.n++; if (ok) b.correct++;
  }
  return acc;
}

/**
 * Consensus over the sampled cells (truth null). Agreed labels stand.
 * A disagreement takes the adjudication {cellId, label, reason}; if exactly
 * one reader is under the plant bar, it takes the other reader's label
 * instead (source 'readerOnly:<X>'). Returns {labels, pending}.
 * @param {object} keyCells   cellId -> key entry
 * @param {object[]} A, B     merged reader returns
 * @param {object[]} adj      adjudications
 * @param {{A: boolean, B: boolean}} underBar  plant bar missed
 */
export function consensus(keyCells, A, B, adj = [], underBar = { A: false, B: false }) {
  const a = new Map(A.map((c) => [c.cellId, c])), b = new Map(B.map((c) => [c.cellId, c]));
  const adjBy = new Map(adj.map((x) => [x.cellId, x]));
  const labels = [], pending = [];
  const solo = underBar.A !== underBar.B ? (underBar.A ? 'B' : 'A') : null;
  for (const [id, k] of Object.entries(keyCells).sort(([x], [y]) => (x < y ? -1 : 1))) {
    if (k.truth !== null && k.truth !== undefined) continue;
    const la = cellLabel(a.get(id).erasers), lb = cellLabel(b.get(id).erasers);
    let label, source;
    if (la === lb) {
      if (adjBy.has(id)) throw new Error(`${id}: the readers agree; an adjudication may not override them`);
      label = la; source = 'agreed';
    }
    else if (solo) { label = solo === 'A' ? la : lb; source = `readerOnly:${solo}`; }
    else if (adjBy.has(id)) {
      const x = adjBy.get(id);
      if (!LABELS.includes(x.label)) throw new Error(`${id}: adjudicated label ${x.label}`);
      if (!(typeof x.reason === 'string' && x.reason.trim().length >= 20)) throw new Error(`${id}: adjudication needs a written reason`);
      label = x.label; source = 'adjudicated';
    } else { pending.push({ cellId: id, A: la, B: lb }); continue; }
    labels.push({ cellId: id, label, source, A: la, B: lb });
  }
  for (const id of adjBy.keys()) {
    const k = keyCells[id];
    if (!k) throw new Error(`adjudication for unknown cell ${id}`);
    if (k.truth !== null && k.truth !== undefined) throw new Error(`${id}: plant cells are never adjudicated`);
  }
  return { labels, pending };
}
