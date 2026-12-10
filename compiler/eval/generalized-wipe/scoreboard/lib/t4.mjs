/**
 * T4 (which object holds the secret) and C2. Pure.
 *
 * Hit (D15): the top-1 is a local whose name is a truth name (dev: L4
 * secretObjects; held-out D2: the source's L4 names plus plantedTruth.object).
 * A truth name held by two candidates of the file makes the file unanswered
 * (truth-ambiguous). Ties among rank-1 rows go to the first-declared candidate
 * (D26, the secret-rank lane's rule). A0 = the baseline's rule pick; an abstention
 * is unanswered (the abstention-as-miss value is in the note).
 *
 * idea 3 alone on T4 and C2 (D14): idea 3 "confirms" object O of a file when a
 * phenotype-wipe statement S (noninterference phenotype.json, wipe: true) writes
 * O, where the objects S writes are the knockout lane's filter-F `objects` of S.
 * idea 3 alone = the first-declared confirmed candidate (unanswered if none).
 * C2(arm, k) = within the arm's top-k, confirmed objects move ahead of the others,
 * order otherwise kept; every ranked file is answered. C2 confirmed-only = the
 * first confirmed object within the top-k, unanswered if none.
 */
import { ratioRow, plainRow } from './rows.mjs';
import { round4 } from './stats.mjs';

export function parseObject(id) {
  const m = /^(local|param):(.+)@(\d+)$/.exec(String(id));
  return m ? { role: m[1], name: m[2], off: Number(m[3]) } : null;
}

/** Per file: the arm's ranking (rank, then declaration offset). */
export function rankings(rankRows, arm, foldOk) {
  const m = new Map();
  for (const r of rankRows || []) {
    if (r.arm !== arm || !foldOk(r.fold)) continue;
    if (!m.has(r.id)) m.set(r.id, []);
    m.get(r.id).push(r);
  }
  for (const [id, rs] of m) {
    rs.sort((a, b) => (a.rank - b.rank) || ((parseObject(a.object)?.off ?? 0) - (parseObject(b.object)?.off ?? 0)));
    m.set(id, rs.map((r) => r.object));
  }
  return m;
}

/** Objects idea 3 confirms per file: Map id -> Set(names). */
export function confirmedObjects(phenotype, koF) {
  const m = new Map();
  for (const p of phenotype || []) {
    if (p.wipe !== true) continue;
    const f = koF.get(p.id);
    const st = f && f.stmts ? f.stmts[p.stmtId] : null;
    if (!st || !Array.isArray(st.objects)) continue;
    if (!m.has(p.id)) m.set(p.id, new Set());
    for (const o of st.objects) m.get(p.id).add(o);
  }
  return m;
}

/**
 * The scored file set.
 * @param {object[]} t4Files   baseline T4 files ({id, candidates, a0Rule})
 * @param {Map} truth          id -> Set(names)
 * @param {Set|null} keep      ids to score (held-out: D2 files), null = all with truth
 */
export function t4Files(t4Files, truth, clusterOf, keep = null) {
  const files = [];
  const noTruth = [];
  for (const f of t4Files || []) {
    if (keep && !keep.has(f.id)) continue;
    const names = truth.get(f.id);
    if (!names || names.size === 0) { noTruth.push(f.id); continue; }
    const cands = f.candidates || [];
    const ambiguous = [...names].some((n) => cands.filter((c) => c.name === n).length > 1);
    files.push({ id: f.id, cluster: clusterOf.get(f.id) ?? `file:${f.id}`, nCand: cands.length, cands, truth: names, ambiguous, a0: f.a0Rule ? f.a0Rule.pick ?? null : null });
  }
  return { files: files.sort((a, b) => (a.id < b.id ? -1 : 1)), noTruth: noTruth.sort() };
}

const hitOf = (file, objectId) => {
  const p = parseObject(objectId);
  return !!p && p.role === 'local' && file.truth.has(p.name);
};

/** Outcome of picking `objectId` (null = no pick). */
export function pick(file, objectId, reasonIfNone = 'no pick') {
  if (file.ambiguous) return { id: file.id, cluster: file.cluster, nCand: file.nCand, answered: false, hit: false, reason: 'truth-ambiguous' };
  if (!objectId) return { id: file.id, cluster: file.cluster, nCand: file.nCand, answered: false, hit: false, reason: reasonIfNone };
  return { id: file.id, cluster: file.cluster, nCand: file.nCand, answered: true, hit: hitOf(file, objectId), reason: null, pick: objectId };
}

export const armOutcomes = (files, rank) => files.map((f) => pick(f, (rank.get(f.id) || [])[0] || null, 'no rank row'));
export const a0Outcomes = (files) => files.map((f) => pick(f, f.a0, 'A0 abstained'));

export function idea3Outcomes(files, confirmed) {
  return files.map((f) => {
    const names = confirmed.get(f.id) || new Set();
    const c = f.cands.filter((x) => names.has(x.name)).sort((a, b) => a.declOffset - b.declOffset)[0];
    return pick(f, c ? c.id : null, 'nothing confirmed');
  });
}

export function c2Outcomes(files, rank, confirmed, k, { confirmedOnly = false } = {}) {
  return files.map((f) => {
    const list = rank.get(f.id) || [];
    if (!list.length) return pick(f, null, 'no rank row');
    const names = confirmed.get(f.id) || new Set();
    const isC = (o) => { const p = parseObject(o); return !!p && names.has(p.name); };
    const top = list.slice(0, k);
    if (confirmedOnly) return pick(f, top.find(isC) || null, 'nothing confirmed in top-k');
    const re = [...top.filter(isC), ...top.filter((o) => !isC(o))];
    return pick(f, re[0], 'no rank row');
  });
}

/** Per-cluster top-1 on answered files; worst = the minimum over clusters with an answered file. */
export function perCluster(outcomes) {
  const m = new Map();
  for (const o of outcomes) {
    if (!m.has(o.cluster)) m.set(o.cluster, { n: 0, answered: 0, hits: 0 });
    const x = m.get(o.cluster);
    x.n++; if (o.answered) { x.answered++; if (o.hit) x.hits++; }
  }
  const table = [...m.keys()].sort().map((c) => ({ cluster: c, ...m.get(c), value: m.get(c).answered ? round4(m.get(c).hits / m.get(c).answered) : null, allFiles: m.get(c).n ? round4(m.get(c).hits / m.get(c).n) : null }));
  const def = table.filter((t) => t.value !== null);
  const worst = def.length ? def.reduce((a, b) => (b.value < a.value || (b.value === a.value && b.cluster < a.cluster) ? b : a)) : null;
  const worstAll = table.length ? table.reduce((a, b) => (b.allFiles < a.allFiles || (b.allFiles === a.allFiles && b.cluster < a.cluster) ? b : a)) : null;
  return { table, worst, worstAll, undefinedClusters: table.filter((t) => t.value === null).map((t) => t.cluster) };
}

/** Rows of one T4 method. */
export function scoreT4(method, outcomes, { split, note = null, B }) {
  const rows = [];
  for (const [suffix, sel] of [['', outcomes], ['-3plus', outcomes.filter((o) => o.nCand >= 3)]]) {
    const ans = sel.filter((o) => o.answered);
    const hits = ans.filter((o) => o.hit).length;
    const missNote = `${hits}/${sel.length} over all files (unanswered as a miss)`;
    rows.push(ratioRow({
      method, task: 'T4', split, labelSet: 'L4', scope: suffix ? '3plus' : 'all', metric: 'top1', n: sel.length, answered: ans.length, B,
      note: [note, missNote].filter(Boolean).join('; '),
      units: sel.map((o) => ({ cluster: o.cluster, num: o.answered && o.hit ? 1 : 0, den: o.answered ? 1 : 0 })),
    }));
    const pc = perCluster(sel);
    rows.push(plainRow({
      method, task: 'T4', split, labelSet: 'L4', scope: suffix ? '3plus' : 'all', metric: 'worstScenarioTop1',
      n: sel.length, answered: ans.length, value: pc.worst ? pc.worst.value : null,
      num: pc.worst ? pc.worst.hits : null, den: pc.worst ? pc.worst.answered : null,
      note: [note, pc.worst ? `worst ${pc.worst.cluster}` : 'no scenario with an answered file', pc.undefinedClusters.length ? `no answered file in ${pc.undefinedClusters.join(',')}` : null, pc.worstAll ? `over all files: worst ${pc.worstAll.cluster} ${pc.worstAll.hits}/${pc.worstAll.n}` : null, 'no interval for a minimum over clusters'].filter(Boolean).join('; '),
      extra: { perScenario: pc.table },
    }));
  }
  return rows;
}

/** D10 vector over all files: [hit, 1]. */
export const t4Vector = (o) => [o.answered && o.hit ? 1 : 0, 1];
