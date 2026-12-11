/**
 * Post-hoc (written after stage 4; REVIEW.md §11): T4 scored on the census
 * held-out files, with the census L4 labels frozen before this was written
 * (../corpus/data/labels-l4-census.json). Never a verdict: the pre-registered
 * held-out T4 (D2 files, D15) stands. Pure.
 *
 * Everything per file is the scoreboard's own T4 code (t4.mjs): the candidate
 * list and the A0 pick from the held-out baseline, the hit rule (the top-1 is a
 * local whose name is a truth name; a truth name held by two candidates makes
 * the file unanswered), ties to the first-declared, idea 3 alone and C2 by the
 * phenotype and the knockout lane's filter-F objects, the per-scenario worst,
 * and the bars and status order of adoption.mjs. Only the truth and the file
 * set differ: the census L4 secret objects, over the resolved census files.
 *
 * Two readings of the learned arms (A1, A1nc, A2, A2nx), both from models the
 * dev run stored and nothing retrained:
 *   final  fold 'heldout': the models trained on all 360 dev files, as the
 *          held-out D2 reading was scored (the stored held-out rank rows)
 *   lso    fold 'LSO:<s>': a census file of scenario s ranked by the dev fold
 *          model that left s out (../secret-rank/run-census-lso.mjs)
 * A0, A2r and idea 3 learn nothing and read the same in both.
 */
import { clusterMap } from './labels.mjs';
import { t4Files, rankings, confirmedObjects, armOutcomes, a0Outcomes, idea3Outcomes, c2Outcomes, scoreT4, perCluster, parseObject } from './t4.mjs';
import { clauseVerdicts, decideTask, barsFor, CANDIDATES } from './adoption.mjs';
import { round4 } from './stats.mjs';

export const READINGS = Object.freeze({
  final: { fold: (f) => f === 'heldout', fixedFold: (f) => f === 'heldout' || f === null, what: "fold 'heldout': models trained on all 360 dev files (the stored held-out rank rows)" },
  lso: { fold: (f) => typeof f === 'string' && f.startsWith('LSO:'), fixedFold: (f) => f === 'heldout' || f === null, what: "fold 'LSO:<scenario>': the stored dev fold model that left the file's scenario out" },
});

const ARMS = Object.freeze([['idea8a-A1', 'A1'], ['idea8a-A1nc', 'A1nc'], ['idea4-A2', 'A2'], ['idea4-A2nx', 'A2nx'], ['idea4-A2r', 'A2r']]);
const NOTES = Object.freeze({
  'idea4-A2': 'A2 structure only; shares the extern-contract construction with L4 (D24): circular with the label',
  'idea4-A2nx': 'A2 without extern features (post-hoc arm of the lane)',
  'idea4-A2r': 'A2 fixed rule (secondary)',
  'idea8a-A1': 'A1 (idea 8a)',
  'idea8a-A1nc': 'A1 without callee names',
});

/** Census truth: id -> Set(secret object names), resolved files only; and what was left out, with why. */
export function censusTruth(labelsFile) {
  const truth = new Map();
  const unresolved = [];
  for (const l of (labelsFile && labelsFile.labels) || []) {
    if (l.unresolved) { unresolved.push({ id: l.id, task: l.task, why: l.why }); continue; }
    truth.set(l.id, new Set((l.secretObjects || []).map((o) => o.name).filter(Boolean)));
  }
  return { truth, unresolved: unresolved.sort((a, b) => (a.id < b.id ? -1 : 1)) };
}

/** Whether a truth name is a local among the file's candidates (else no pick can hit). */
const truthIsCandidate = (f) => f.cands.some((c) => f.truth.has(c.name) && parseObject(c.id)?.role === 'local');

/** The census idea-4 refute clauses (scoreboard.mjs refuteRecompute, over these outcomes). */
export function idea4Refutes(outc, nFiles) {
  if (!outc['idea8a-A1'] || !outc['base-A0'] || !outc['idea4-A2']) return {};
  const miss = (os) => perCluster(os.map((o) => ({ ...o, answered: true, hit: o.answered && o.hit })));
  const a1 = miss(outc['idea8a-A1']).table, a0 = miss(outc['base-A0']).table;
  const a0m = new Map(a0.map((t) => [t.cluster, t]));
  const below = a1.filter((t) => a0m.has(t.cluster) && t.hits < a0m.get(t.cluster).hits).map((t) => t.cluster);
  const hits = (os) => os.filter((o) => o.answered && o.hit).length;
  const a2h = hits(outc['idea4-A2']), a0h = hits(outc['base-A0']);
  return {
    'idea4.refuteIdea8a': { hit: below.length >= 3, value: `A1 below A0 in ${below.length} of ${a1.length} census scenarios${below.length ? ` (${below.join(',')})` : ''}; A0 abstention as a miss`, scenarios: below },
    'idea4.refuteStructure': { hit: nFiles ? a2h < a0h : null, value: `A2 ${a2h}/${nFiles} vs A0 ${a0h}/${nFiles} (A0 abstention as a miss)` },
  };
}

/** Mean of 1/candidates over files (the random baseline of the secret-rank lane). */
const randomBaseline = (files) => (files.length ? round4(files.reduce((s, f) => s + 1 / Math.max(1, f.nCand), 0) / files.length) : null);

/**
 * Score one reading.
 * @param {object} p
 * @param {object[]} p.files       t4Files output (census)
 * @param {object[]} p.rankRows    rank rows the reading draws its learned arms from
 * @param {object} p.reading       READINGS entry
 * @param {Map} p.confirmed        idea 3's confirmed objects
 * @param {object} p.sb            the held-out scoreboard (its clauses' recomputation and its costs)
 * @param {number} p.B
 */
export function scoreReading({ files, rankRows, reading, confirmed, sb, B }) {
  const rows = [];
  const outc = {};
  const rk = {};
  for (const [method, arm] of ARMS) {
    rk[arm] = rankings(rankRows, arm, arm === 'A2r' ? reading.fixedFold : reading.fold);
    outc[method] = armOutcomes(files, rk[arm]);
    rows.push(...scoreT4(method, outc[method], { split: 'heldout', note: `${NOTES[method]}; census; ${reading.what}`, B }));
  }
  outc['base-A0'] = a0Outcomes(files);
  rows.push(...scoreT4('base-A0', outc['base-A0'], { split: 'heldout', note: `baseline A0 rule pick; census; abstention unanswered (as a miss: ${outc['base-A0'].filter((o) => o.hit).length}/${files.length})`, B }));
  if (confirmed) {
    outc.idea3 = idea3Outcomes(files, confirmed);
    rows.push(...scoreT4('idea3', outc.idea3, { split: 'heldout', note: "idea 3 alone (D14); census; idea 3's delivery shares secret-roles.json with L4", B }));
    for (const arm of ['A2', 'A1']) for (const k of [1, 2, 3]) {
      const method = `C2-${arm}-k${k}`;
      outc[method] = c2Outcomes(files, rk[arm], confirmed, k);
      rows.push(...scoreT4(method, outc[method], { split: 'heldout', note: `${arm} top-${k}, idea 3 confirmed first (D14)${arm === 'A1' ? '; beside' : ''}; census`, B }));
      if (arm === 'A2') {
        outc[`${method}-confirmedOnly`] = c2Outcomes(files, rk[arm], confirmed, k, { confirmedOnly: true });
        rows.push(...scoreT4(`${method}-confirmedOnly`, outc[`${method}-confirmedOnly`], { split: 'heldout', note: `first confirmed object within A2 top-${k}; unanswered if none; census`, B }));
      }
    }
  }
  const recomputed = { ...(sb.refuteRecompute || {}), ...idea4Refutes(outc, files.length) };
  const clauses = clauseVerdicts('heldout', recomputed);
  const decision = decideTask('T4', rows, clauses, sb.costs);
  const bars = Object.fromEntries(CANDIDATES.T4.map((m) => [m, barsFor('T4', m, rows)]));
  const worst = {};
  for (const [m] of [...ARMS, ['base-A0'], ['idea3']]) {
    if (!outc[m]) continue;
    const pc = perCluster(outc[m]);
    const pc3 = perCluster(outc[m].filter((o) => o.nCand >= 3));
    worst[m] = {
      all: pc.worst ? { scenario: pc.worst.cluster, hits: pc.worst.hits, answered: pc.worst.answered, value: pc.worst.value } : null,
      threePlus: pc3.worst ? { scenario: pc3.worst.cluster, hits: pc3.worst.hits, answered: pc3.worst.answered, value: pc3.worst.value } : null,
      perScenario: pc.table.map((t) => ({ scenario: t.cluster, n: t.n, answered: t.answered, hits: t.hits })),
    };
  }
  return { rows, refutes: idea4Refutes(outc, files.length), adoption: decision, bars, worst, outc };
}

/**
 * The whole census T4 reading.
 * @param {object} inp           the held-out inputs (load.mjs): manifest, baseline, rankRows, niPhenotype, koF, l1a
 * @param {object} labelsFile    ../corpus/data/labels-l4-census.json
 * @param {object[]|null} lsoRows  ../secret-rank census-lso rank rows (null: the lso reading is absent)
 * @param {object} sb            buildScoreboard(inp, {split: 'heldout'})
 */
export function censusT4(inp, labelsFile, lsoRows, sb, { B }) {
  const clusterOf = clusterMap(inp.manifest);
  const { truth, unresolved } = censusTruth(labelsFile);
  const t4 = t4Files(inp.baseline && inp.baseline.T4 ? inp.baseline.T4.files : [], truth, clusterOf, new Set(truth.keys()));
  const files = t4.files;
  const notCandidate = files.filter((f) => !truthIsCandidate(f)).map((f) => f.id);
  const confirmed = inp.niPhenotype && inp.koF ? confirmedObjects(inp.niPhenotype, inp.koF) : null;
  // descriptive: is the L4 secret among the objects the frozen L1a erasers of the file clear?
  const l1a = new Map(((inp.l1a && inp.l1a.labels) || []).map((l) => [l.id, l]));
  const cons = { files: 0, secretErased: 0, notErased: [] };
  for (const f of files) {
    const l = l1a.get(f.id);
    if (!l) continue;
    cons.files++;
    const objs = new Set(l.erasers.map((e) => e.object).filter(Boolean));
    if ([...f.truth].some((n) => objs.has(n))) cons.secretErased++;
    else cons.notErased.push({ id: f.id, secret: [...f.truth], erased: [...objs].sort() });
  }
  const readings = {};
  readings.final = scoreReading({ files, rankRows: inp.rankRows || [], reading: READINGS.final, confirmed, sb, B });
  if (lsoRows) readings.lso = scoreReading({ files, rankRows: [...lsoRows, ...(inp.rankRows || []).filter((r) => r.arm === 'A2r')], reading: READINGS.lso, confirmed, sb, B });
  const perScen = new Map();
  for (const f of files) { const p = perScen.get(f.cluster) || { files: 0, threePlus: 0 }; p.files++; if (f.nCand >= 3) p.threePlus++; perScen.set(f.cluster, p); }
  return {
    counts: {
      censusFiles: (labelsFile && labelsFile.labels ? labelsFile.labels.length : 0),
      resolved: truth.size, unresolved: unresolved.length, scored: files.length,
      noBaselineRow: [...truth.keys()].filter((id) => !files.some((f) => f.id === id)).sort(),
      truthAmbiguous: files.filter((f) => f.ambiguous).map((f) => f.id),
      truthNotACandidate: notCandidate,
      filesWith3Plus: files.filter((f) => f.nCand >= 3).length,
      perScenario: Object.fromEntries([...perScen.entries()].sort(([a], [b]) => (a < b ? -1 : 1))),
      randomBaseline: { all: randomBaseline(files), threePlus: randomBaseline(files.filter((f) => f.nCand >= 3)) },
    },
    unresolved,
    l1aConsistency: { ...cons, note: 'descriptive: files whose L4 secret is among the objects their frozen L1a erasers clear' },
    readings: Object.fromEntries(Object.entries(readings).map(([k, v]) => [k, { rows: v.rows, refutes: v.refutes, adoption: v.adoption, bars: v.bars, worst: v.worst }])),
  };
}
