/**
 * buildScoreboard: every method x task row, the combinations, the independence
 * inventory, the refute verdicts, the costs and the adoption decisions of one
 * split. Pure: every input is passed in already parsed (null when missing; the
 * rows it would feed are listed under `absent` with the reason).
 */
import { B_DEFAULT, SEED_PREFIX, round4 } from './stats.mjs';
import { ratioRow, plainRow, absent, sortRows } from './rows.mjs';
import { clusterMap, manifestIndex, l2Labels, l2PrimeLabels, l4Dev, l4HeldoutD2, plantsOf, stockCells, linesMeet, cellKey, COMPILERS } from './labels.mjs';
import { scoreMethod, d2Units, idea1Method, idea2Method, idea3Method, c1Method, baselineSpanMethod, unitsFromRows } from './t1.mjs';
import { labelSetsFor, universe, readCells, scoreT2, idea1Reader, idea3Reader, idea5Reader, idea7Reader, idea8bReader, verdictOfReader, rateTableDevReader, rateTableHeldoutReader, correct } from './t2.mjs';
import { t3Units, readUnits, scoreT3, idea3T3Reader, idea7T3Reader, c5Reader, hookT3Reader, vgMem006T3Reader, t3Vector, t3Stat } from './t3.mjs';
import { t4Files, rankings, confirmedObjects, armOutcomes, a0Outcomes, idea3Outcomes, c2Outcomes, scoreT4, t4Vector, perCluster } from './t4.mjs';
import { t5Rows } from './t5.mjs';
import { andReading, orReading, errorCorrelation, pairedDifference, pointStat, best, betterThanSingle } from './combos.mjs';
import { inventoryTable, inventoryVerdict, INVENTORY, NOT_BUILT } from './inventory.mjs';
import { costTable } from './cost.mjs';
import { clauseVerdicts, decideTask, CANDIDATES } from './adoption.mjs';
import { c1Summary, fsCandidateStmts } from '../../fate-ledger/lib/c1.mjs';
import { fsFileProblem, bsFileProblem, finalsOf, FATES } from '../../fate-ledger/lib/fate.mjs';
import { indexByCell, fateByName } from '../../fate-ledger/lib/readings.mjs';

export const SCHEMA = 'gw-scoreboard-v1';

const ratioStat = (v) => (v[1] > 0 ? v[0] / v[1] : null);
const frac = (n, d) => ({ n, d, value: d > 0 ? round4(n / d) : null });

export function buildScoreboard(inp, { split, B = B_DEFAULT }) {
  if (split !== 'dev' && split !== 'heldout') throw new Error(`unknown split ${split}`);
  const problems = [...(inp.problems || [])];
  const rows = [];
  const missing = [];
  const clusterOf = clusterMap(inp.manifest);
  const mIdx = manifestIndex(inp.manifest);
  const l1a = (inp.l1a && inp.l1a.labels) || [];
  const foldOk = split === 'dev' ? (f) => typeof f === 'string' && f.startsWith('LSO:') : (f) => f === 'heldout';
  const outc = { T1: {}, T2: { L2: {}, L2p: {} }, T3: {}, T4: {} };
  const counts = { labelledFiles: l1a.length, activeErasers: l1a.reduce((s, l) => s + l.erasers.length, 0), inactiveErasers: l1a.reduce((s, l) => s + (l.inactive || 0), 0) };
  const need = (name, method, task, labelSet, metrics) => { for (const metric of metrics) missing.push(absent({ method, task, labelSet, metric, why: `input missing: ${name}` })); };

  // ---------------------------------------------------------------- T1
  const fsAll = inp.fsFiles || null;
  const t1Specs = [
    ['idea1', inp.koRows ? () => idea1Method(inp.koRows, l1a) : null, 'koRows'],
    ['idea2', fsAll ? () => idea2Method(fsAll, l1a, { valueFilter: true }) : null, 'fsFiles'],
    ['idea2-unfiltered', fsAll ? () => idea2Method(fsAll, l1a, { valueFilter: false }) : null, 'fsFiles'],
    ['idea3', inp.niPhenotype ? () => idea3Method(inp.niPhenotype, l1a) : null, 'niPhenotype'],
    ['C1', inp.koRows && fsAll ? () => c1Method(inp.koRows, fsAll, l1a) : null, 'koRows+fsFiles'],
    ['base-union', inp.baseline ? () => baselineSpanMethod(inp.baseline.T1 && inp.baseline.T1.files, l1a, 'union') : null, 'baseline'],
    ['base-hook', inp.baseline ? () => baselineSpanMethod(inp.baseline.T1 && inp.baseline.T1.files, l1a, 'hook') : null, 'baseline'],
  ];
  const t1Notes = {
    idea1: 'NULLIFIED at -O2 on >= 1 vendor and filter F (knockout headline rule, D3)',
    idea2: 'final-store -O2, value-constant filter (pre-registered row set)',
    'idea2-unfiltered': 'final-store -O2 without the value filter (report)',
    idea3: 'phenotype statements with wipe:true, scored against L1a (L1b is never a label)',
    C1: 'idea 1 restricted to final-store statements (value filter, exact)',
    'base-union': 'baseline: spelling table union missed-wipes',
    'base-hook': 'baseline: the hook\'s statement finder (unanswered unless how = detected)',
  };
  const t1Scored = {};
  for (const [method, mk, inName] of t1Specs) {
    if (!mk) { need(inName, method, 'T1', 'L1a', ['recall', 'precision']); continue; }
    const m = mk();
    const s = scoreMethod({ labels: l1a, clusterOf, cands: m.cands, answered: m.answered });
    t1Scored[method] = s;
    outc.T1[method] = s.erasers;
    const scopes = split === 'heldout' ? [['all', null], ['origin:d2', 'd2'], ['origin:census', 'census']] : [['all', null]];
    for (const [scope, origin] of scopes) {
      const ids = new Set(l1a.filter((l) => !origin || l.origin === origin).map((l) => l.id));
      const er = s.erasers.filter((e) => ids.has(e.id));
      const pu = s.precisionUnits.filter((p) => ids.has(p.id));
      rows.push(ratioRow({ method, task: 'T1', split, labelSet: 'L1a', scope, metric: 'recall', n: er.length, answered: er.filter((e) => e.answered).length, note: t1Notes[method], B, units: er.map((e) => ({ cluster: e.cluster, num: e.found ? 1 : 0, den: e.answered ? 1 : 0 })) }));
      const nc = pu.reduce((a, p) => a + p.den, 0);
      const nw = pu.reduce((a, p) => a + p.den - p.num, 0);
      rows.push(ratioRow({ method, task: 'T1', split, labelSet: 'L1a', scope, metric: 'precision', n: nc, answered: nc, note: t1Notes[method], B, units: pu, extra: { nonWipe: nw, files: pu.length, nonWipePerFile: pu.length ? round4(nw / pu.length) : null } }));
    }
    if (split === 'heldout') {
      const d2 = d2Units({ erasers: s.erasers, labels: l1a, manifestById: mIdx });
      rows.push(ratioRow({ method, task: 'T1', split, labelSet: 'L1a', scope: 'd2', metric: 'd2Recall', n: d2.units.length, answered: d2.units.filter((u) => u.answered).length, note: `planted statement found per D2 file (D6)${d2.noLabel.length ? `; ${d2.noLabel.length} D2 file(s) with no eraser on the planted lines: ${d2.noLabel.join(',')}` : ''}`, B, units: d2.units.map((u) => ({ cluster: u.cluster, num: u.found ? 1 : 0, den: u.answered ? 1 : 0 })) }));
    } else {
      missing.push(absent({ method, task: 'T1', labelSet: 'L1a', scope: 'd2', metric: 'd2Recall', why: 'D2 is held-out only' }));
    }
  }

  // ---------------------------------------------------------------- T2
  const labelMaps = {};
  if (inp.niCells) labelMaps.L2 = l2Labels(inp.niCells); else problems.push('T2: no noninterference cells, so no L2');
  if (split === 'heldout') {
    if (inp.l2pFile) { const p = l2PrimeLabels(inp.l2pFile); labelMaps.L2p = p.labels; counts.l2prime = p.counts; } else problems.push("T2: no L2' file");
  }
  const readers = {
    idea1: inp.koRows ? idea1Reader(inp.koRows) : null,
    idea3: inp.niCells ? idea3Reader(inp.niCells) : null,
    idea5: inp.bsFiles && inp.bsRows ? idea5Reader(inp.bsFiles, inp.bsRows) : null,
    idea7: inp.ledger ? idea7Reader(inp.ledger) : null,
    idea8b: inp.rows8b ? idea8bReader(inp.rows8b, foldOk) : null,
    'base-verdictOf': inp.baseline && inp.baseline.T2 ? verdictOfReader(inp.baseline.T2.rows) : null,
    'base-rateTable': inp.baseline ? (split === 'dev'
      ? (inp.baseline.T2 ? rateTableDevReader(inp.baseline.T2.rows, clusterOf) : null)
      : (inp.baseline.rateTable ? rateTableHeldoutReader(inp.baseline.rateTable.predictions) : null)) : null,
  };
  const t2Notes = {
    idea1: "knockout row 'changed' per eraser statement (D7)",
    idea3: 'its success-profile cell class; scored on L2\' only (label rule)',
    idea5: 'delta on the eraser object, clang-18 only',
    idea7: 'fate-ledger t2Reading, clang-18 only',
    idea8b: "arm '8b', pred 1 = lost",
    'base-verdictOf': 'baseline verdictOf (the spelling table\'s spans ablated)',
    'base-rateTable': split === 'dev' ? 'baseline rate table, leave-scenario-out on dev' : 'baseline rate table fixed from dev (held-out predictions)',
  };
  const clangOnly = new Set(['idea5', 'idea7']);
  const t2Methods = ['idea1', 'idea3', 'idea5', 'idea7', 'idea8b', 'base-verdictOf', 'base-rateTable'];
  counts.t2 = {};
  for (const ls of ['L2', 'L2p']) {
    if (!labelMaps[ls]) {
      for (const method of [...t2Methods, 'C6-AND', 'C6-OR']) {
        if (!labelSetsFor(method).includes(ls)) continue;
        missing.push(absent({ method, task: 'T2', labelSet: ls, metric: 'agreement', why: ls === 'L2p' && split === 'dev' ? "L2' exists on held-out only" : `no ${ls} labels` }));
      }
      continue;
    }
    const uni = universe(labelMaps[ls], l1a);
    counts.t2[ls] = { cells: uni.cells.length, lost: uni.cells.filter((c) => c.label === 'lost').length, kept: uni.cells.filter((c) => c.label === 'kept').length, excludedNoActiveEraser: uni.excluded };
    for (const method of t2Methods) {
      if (!labelSetsFor(method).includes(ls)) { missing.push(absent({ method, task: 'T2', labelSet: ls, metric: 'agreement', why: 'label rule: idea 3 and C6 are never scored on L2 (L2 is idea 3\'s own reading)' })); continue; }
      if (!readers[method]) { need(method, method, 'T2', ls, ['agreement']); continue; }
      const o = readCells(uni.cells, readers[method], clusterOf);
      outc.T2[ls][method] = o;
      rows.push(...scoreT2(method, ls, o, { split, scopes: clangOnly.has(method) ? ['all', '-O2', 'clang-18'] : ['all', '-O2'], note: t2Notes[method], B }));
    }
    if (ls === 'L2p') {
      const a = outc.T2.L2p.idea1, b = outc.T2.L2p.idea3;
      if (a && b) {
        for (const [method, f] of [['C6-AND', andReading], ['C6-OR', orReading]]) {
          const bm = new Map(b.map((u) => [u.key, u]));
          const o = a.map((u) => ({ ...u, reading: f(u.reading, bm.get(u.key).reading) }));
          outc.T2.L2p[method] = o;
          rows.push(...scoreT2(method, 'L2p', o, { split, note: method === 'C6-AND' ? 'idea 1 AND idea 3 (D12)' : 'idea 1 OR idea 3 (D12)', B }));
        }
      } else need('idea1/idea3 readings', 'C6-AND', 'T2', 'L2p', ['agreement']);
    }
  }

  // ---------------------------------------------------------------- T3
  const plants = inp.plantsTruth ? plantsOf(inp.plantsTruth) : null;
  let t3u = [];
  if (!plants) { problems.push('T3: no plants truth'); }
  else {
    t3u = t3Units(plants, clusterOf);
    counts.t3 = { plants: t3u.filter((u) => u.kind === 'plant').length, originals: t3u.filter((u) => u.kind === 'original').length };
    const bt3 = inp.baseline && inp.baseline.T3 ? inp.baseline.T3.files : null;
    const specs = [
      ['idea3', '-O0', inp.niL3 && inp.niCells ? idea3T3Reader(inp.niL3, inp.niCells) : null, 'RESIDUE in any -O0 cell, either compiler, either profile (its item 11)'],
      ['idea7', '-O2', inp.t3Rows ? idea7T3Reader(inp.t3Rows, split === 'dev' ? ['l4'] : []) : null, split === 'dev' ? 'fate of the L4 object at clang-18 -O2; flag = left or overwritten-deleted' : 'held-out: no given object (no L4 for held-out originals), every unit unanswered'],
      ['C5-A2-a', '-O2', inp.c5Rows ? c5Reader(inp.c5Rows, 'A2', 'a') : null, 'idea 2 no final overwrite AND A2 top-1 (primary, D13; not blind)'],
      ['C5-A1-a', '-O2', inp.c5Rows ? c5Reader(inp.c5Rows, 'A1', 'a') : null, 'idea 2 AND A1 top-1 (beside)'],
      ['C5-A2-b', '-O2', inp.c5Rows ? c5Reader(inp.c5Rows, 'A2', 'b') : null, 'idea 7 left AND A2 top-1 (beside)'],
      ['C5-A1-b', '-O2', inp.c5Rows ? c5Reader(inp.c5Rows, 'A1', 'b') : null, 'idea 7 left AND A1 top-1 (beside)'],
      ['base-hook', '-O2', bt3 ? hookT3Reader(bt3) : null, 'baseline hook: ELIMINATED or NO_WIPE_FOUND (headline)'],
      ['base-hook-strict', '-O2', bt3 ? hookT3Reader(bt3, { strict: true }) : null, 'baseline hook: ELIMINATED only (secondary)'],
      ['base-VG-MEM-006', 'source', bt3 ? vgMem006T3Reader(bt3) : null, 'baseline VG-MEM-006 in the target body (headline)'],
      ['base-VG-MEM-006-inFile', 'source', bt3 ? vgMem006T3Reader(bt3, { inFile: true }) : null, 'baseline VG-MEM-006 anywhere in the file (secondary)'],
    ];
    for (const [method, level, reader, note] of specs) {
      if (!reader) { need(method, method, 'T3', 'L3', ['plantRecall', 'falseAlarm']); continue; }
      const o = readUnits(t3u, reader);
      outc.T3[method] = o;
      rows.push(...scoreT3(method, o, { split, level, note, B }));
    }
  }

  // ---------------------------------------------------------------- T4
  let t4 = { files: [], noTruth: [] };
  let confirmed = new Map();
  if (inp.baseline && inp.baseline.T4) {
    let truth;
    let keep = null;
    if (split === 'dev') truth = inp.labelsL4 ? l4Dev(inp.labelsL4) : new Map();
    else {
      const h = l4HeldoutD2(inp.manifest, inp.labelsL4);
      truth = h.truth; problems.push(...h.problems);
      keep = new Set([...h.truth.keys()]);
    }
    if (!truth.size) problems.push('T4: no truth objects');
    t4 = t4Files(inp.baseline.T4.files, truth, clusterOf, keep);
    counts.t4 = { files: t4.files.length, filesWith3Plus: t4.files.filter((f) => f.nCand >= 3).length, truthAmbiguous: t4.files.filter((f) => f.ambiguous).length, noTruth: t4.noTruth.length };
    const fixedFold = split === 'dev' ? (f) => f === null : (f) => f === 'heldout' || f === null;
    const arms = [['idea8a-A1', 'A1', foldOk], ['idea8a-A1nc', 'A1nc', foldOk], ['idea4-A2', 'A2', foldOk], ['idea4-A2nx', 'A2nx', foldOk], ['idea4-A2r', 'A2r', fixedFold]];
    const rk = {};
    const t4Notes = { 'idea4-A2': 'A2 structure only; shares the extern-contract construction with L4 (D24)', 'idea4-A2nx': 'A2 without extern features (post-hoc arm of the lane)', 'idea4-A2r': 'A2 fixed rule (secondary)', 'idea8a-A1': 'A1 (idea 8a)', 'idea8a-A1nc': 'A1 without callee names' };
    if (inp.rankRows) {
      for (const [method, arm, fo] of arms) {
        rk[arm] = rankings(inp.rankRows, arm, fo);
        const o = armOutcomes(t4.files, rk[arm]);
        outc.T4[method] = o;
        rows.push(...scoreT4(method, o, { split, note: `${t4Notes[method]}; ${split === 'dev' ? 'leave-scenario-out fold of the file' : "fold 'heldout' (final model)"}`, B }));
      }
    } else for (const [method] of arms) need('rankRows', method, 'T4', 'L4', ['top1']);
    const a0 = a0Outcomes(t4.files);
    outc.T4['base-A0'] = a0;
    const a0All = a0.filter((o) => o.hit).length;
    rows.push(...scoreT4('base-A0', a0, { split, note: `baseline A0 rule pick; abstention unanswered (as a miss: ${a0All}/${a0.length})`, B }));
    if (inp.niPhenotype && inp.koF) {
      confirmed = confirmedObjects(inp.niPhenotype, inp.koF);
      const o3 = idea3Outcomes(t4.files, confirmed);
      outc.T4.idea3 = o3;
      rows.push(...scoreT4('idea3', o3, { split, note: 'idea 3 alone: first-declared confirmed candidate (D14); idea 3\'s delivery shares secret-roles.json with L4', B }));
      for (const arm of ['A2', 'A1']) {
        if (!rk[arm]) continue;
        for (const k of [1, 2, 3]) {
          const method = `C2-${arm}-k${k}`;
          const o = c2Outcomes(t4.files, rk[arm], confirmed, k);
          outc.T4[method] = o;
          rows.push(...scoreT4(method, o, { split, note: `${arm} top-${k}, idea 3 confirmed first (D14)${arm === 'A1' ? '; beside' : ''}`, B }));
          if (arm === 'A2') {
            const oc = c2Outcomes(t4.files, rk[arm], confirmed, k, { confirmedOnly: true });
            outc.T4[`${method}-confirmedOnly`] = oc;
            rows.push(...scoreT4(`${method}-confirmedOnly`, oc, { split, note: `first confirmed object within A2 top-${k}; unanswered if none`, B }));
          }
        }
      }
    } else need('niPhenotype+koF', 'idea3', 'T4', 'L4', ['top1']);
  } else problems.push('T4: baseline has no T4 section');

  // ---------------------------------------------------------------- T5
  if (inp.spikes || inp.l5) {
    const t5 = t5Rows(inp.spikes, inp.l5, { split });
    rows.push(...t5.rows); problems.push(...t5.problems);
  } else need('toggle-matrix dev data', 'idea6', 'T5', 'L5-dev', ['spikes', 'injected']);

  // ---------------------------------------------------------------- combinations
  const inv = new Map(INVENTORY.map((e) => [e.combination, inventoryVerdict(e)]));
  const combos = [];
  const vec = {
    T1: (us) => us.map((u) => ({ key: u.key, cluster: u.cluster, v: [u.found ? 1 : 0, 1] })),
    T2: (us) => us.map((u) => ({ key: u.key, cluster: u.cluster, v: [correct(u) ? 1 : 0, 1] })),
    T3: (us) => us.map((u) => ({ key: u.key, cluster: u.cluster, v: t3Vector(u) })),
    T4: (us) => us.map((u) => ({ key: u.id, cluster: u.cluster, v: t4Vector(u) })),
  };
  const statOf = { T1: ratioStat, T2: ratioStat, T3: t3Stat, T4: ratioStat };
  const compare = (task, method, pool, singles, members, extraVs = {}) => {
    const mine = pool[method];
    if (!mine) return null;
    const V = vec[task];
    const st = statOf[task];
    const S = Object.fromEntries(singles.filter((m) => pool[m]).map((m) => [m, V(pool[m])]));
    const M = Object.fromEntries(members.filter((m) => pool[m]).map((m) => [m, V(pool[m])]));
    const bm = best(S, st);
    const bmem = best(M, st);
    const diff = (other) => (other ? { method: other.method, value: other.value, ...pairedDifference(V(mine), V(pool[other.method]), st, { key: `${method}|vs|${other.method}|${task}|${split}`, B }) } : null);
    const vsExtra = {};
    for (const [name, m] of Object.entries(extraVs)) if (pool[m]) vsExtra[name] = diff({ method: m, value: round4(pointStat(V(pool[m]), st)) });
    return { value: round4(pointStat(V(mine), st)), vsBestMethod: diff(bm), vsBestMember: diff(bmem), ...(Object.keys(vsExtra).length ? { vsBaselines: vsExtra } : {}) };
  };
  const wrongPairs = (A, Bv, isWrong, isAns) => {
    const bm = new Map(Bv.map((u) => [u.key ?? u.id, u]));
    return A.filter((u) => bm.has(u.key ?? u.id)).map((u) => { const w = bm.get(u.key ?? u.id); return { aAnswered: isAns(u), aWrong: isAns(u) && isWrong(u), bAnswered: isAns(w), bWrong: isAns(w) && isWrong(w) }; });
  };
  const metricName = { T1: 'recall over all erasers (unanswered = not found)', T2: 'correct / labelled cells (unanswered = wrong)', T3: 'plant recall over all plants minus false-alarm rate over all originals (D-T3FA)', T4: 'top-1 over all files (unanswered = miss)' };
  const devNote = split === 'dev' ? 'dev: descriptive; the prereg decides betterThanSingle on held-out' : null;

  // C1
  {
    const v = inv.get('C1');
    const cmp = compare('T1', 'C1', outc.T1, ['idea1', 'idea2', 'idea3'], ['idea1', 'idea2']);
    const ec = outc.T1.idea2 && outc.T1.idea1 ? errorCorrelation(wrongPairs(outc.T1.idea2, outc.T1.idea1, (u) => !u.found, (u) => u.answered)) : null;
    let own = null;
    if (inp.koRows && fsAll) {
      const s = c1Summary({ koRows: inp.koRows, fsFiles: fsAll, labels: l1a, fsCompilesPerFile: 2 });
      const ex = s.rowSets.valueFilter.modes.exact;
      own = {
        rule: 'prereg C1: compiles <= 1/5 of idea 1 and recall loss <= 1pt (D32: compiles with the prefilter)',
        compileRatioWithPrefilter: round4(ex.compileRatioWithPrefilter), compileRatio: round4(ex.compileRatio),
        recallLossPoints: round4(ex.recallLossPoints), idea1Compiles: s.idea1.compiles.total, c1Compiles: ex.compiles.total, prefilterCompiles: s.prefilter.compiles,
        compilesMet: ex.compileRatioWithPrefilter !== null ? ex.compileRatioWithPrefilter <= 0.2 : null,
        recallMet: ex.recallLossPoints !== null ? ex.recallLossPoints <= 1 : null,
        jaccardWithIdea1: s.rowSets.valueFilter.jaccardWithIdea1.all,
      };
      own.met = own.compilesMet === true && own.recallMet === true;
      counts.c1 = { files: new Set(inp.koRows.map((r) => r.id)).size, compilesWithPrefilter: ex.compilesWithPrefilter };
    }
    combos.push({ combination: 'C1', method: 'C1', task: 'T1', labelSet: 'L1a', split, metric: metricName.T1, ...(cmp || { value: null }), errorCorrelation: ec, errorCorrelationMembers: 'A = idea 2 (value filter) misses an answered eraser, B = idea 1 misses it', inventory: v, betterThanSingle: betterThanSingle({ vsBestMethod: cmp && cmp.vsBestMethod, inventory: v, errCorr: ec }), ownCriteria: own, note: devNote });
  }
  // C6
  for (const method of ['C6-AND', 'C6-OR']) {
    const v = inv.get('C6');
    if (!outc.T2.L2p[method]) { combos.push({ combination: 'C6', method, task: 'T2', labelSet: 'L2p', split, absent: split === 'dev' ? "L2' exists on held-out only (C6 is scored on L2' only)" : "input missing: idea 1 / idea 3 readings or L2'" }); continue; }
    const pool = outc.T2.L2p;
    const cmp = compare('T2', method, pool, ['idea1', 'idea3', 'idea5', 'idea7', 'idea8b'], ['idea1', 'idea3']);
    const ec = errorCorrelation(wrongPairs(pool.idea1, pool.idea3, (u) => !correct(u), (u) => u.reading !== 'unanswered'));
    combos.push({ combination: 'C6', method, task: 'T2', labelSet: 'L2p', split, metric: metricName.T2, ...cmp, errorCorrelation: ec, errorCorrelationMembers: "A = idea 1 wrong on L2', B = idea 3 wrong on L2' (cells both answered)", inventory: v, betterThanSingle: betterThanSingle({ vsBestMethod: cmp.vsBestMethod, inventory: v, errCorr: ec }), note: devNote });
  }
  // C5
  for (const method of ['C5-A2-a', 'C5-A1-a', 'C5-A2-b', 'C5-A1-b']) {
    const v = inv.get('C5');
    if (!outc.T3[method]) { combos.push({ combination: 'C5', method, task: 'T3', labelSet: 'L3', split, absent: 'input missing: c5 rows or plants' }); continue; }
    const cmp = compare('T3', method, outc.T3, ['idea3', 'idea7'], [], { hook: 'base-hook', 'VG-MEM-006': 'base-VG-MEM-006' });
    const [, arm, variant] = /^C5-(A1|A2)-(a|b)$/.exec(method);
    const ec = c5ErrorCorrelation({ units: t3u, c5Rows: inp.c5Rows, arm, variant, fsFiles: fsAll, fsL3Files: inp.fsL3Files, t3Rows: inp.t3Rows, plants });
    combos.push({ combination: 'C5', method, task: 'T3', labelSet: 'L3', split, metric: metricName.T3, ...cmp, bestSingleMemberNote: "C5's members (idea 2 / idea 7 and the ranking arm) have no T3 reading of their own", errorCorrelation: ec.result, errorCorrelationMembers: ec.how, inventory: v, betterThanSingle: betterThanSingle({ vsBestMethod: cmp.vsBestMethod, inventory: v, errCorr: ec.result }), primary: method === 'C5-A2-a', note: devNote });
  }
  // C2
  for (const k of [1, 2, 3]) {
    const method = `C2-A2-k${k}`;
    const v = inv.get('C2');
    if (!outc.T4[method]) { combos.push({ combination: 'C2', method, task: 'T4', labelSet: 'L4', split, absent: 'input missing: rank rows, phenotype or knockout F records' }); continue; }
    const cmp = compare('T4', method, outc.T4, ['idea4-A2', 'idea8a-A1'], ['idea4-A2', 'idea3']);
    const ec = outc.T4['idea4-A2'] && outc.T4.idea3 ? errorCorrelation(wrongPairs(outc.T4['idea4-A2'], outc.T4.idea3, (u) => !u.hit, (u) => u.answered)) : null;
    combos.push({ combination: 'C2', method, task: 'T4', labelSet: 'L4', split, metric: metricName.T4, ...cmp, errorCorrelation: ec, errorCorrelationMembers: 'A = A2 top-1 wrong, B = idea 3 alone wrong (files both answered)', inventory: v, betterThanSingle: betterThanSingle({ vsBestMethod: cmp.vsBestMethod, inventory: v, errCorr: ec }), note: devNote });
  }

  // ---------------------------------------------------------------- refutes
  const recomputed = refuteRecompute({ split, inp, l1a, mIdx, t1Scored, outc, t4, fsAll });
  const clauses = clauseVerdicts(split, recomputed);

  // ---------------------------------------------------------------- costs and adoption
  const c1Cost = counts.c1 || null;
  const costs = costTable({ koRows: inp.koRows, niCells: inp.niCells, niKnockout: inp.niKnockout, bsFiles: inp.bsFiles, c1: c1Cost });
  const labelSetsOf = {};
  for (const m of CANDIDATES.T2) labelSetsOf[m] = labelSetsFor(m).filter((ls) => labelMaps[ls]);
  const adoption = {
    basis: split === 'heldout' ? 'held-out (prereg adoption.perTaskOnHeldOut)' : 'dev preview with the held-out logic (D29); the prereg decides on held-out',
    t5Basis: 'T5 is decided on dev numbers in every split: no held-out L5 exists',
    tasks: ['T1', 'T2', 'T3', 'T4', 'T5'].map((t) => decideTask(t, rows, clauses, costs, labelSetsOf)),
  };

  return {
    schema: SCHEMA,
    split,
    bootstrap: { resamples: B, seedPrefix: SEED_PREFIX, unit: 'cluster = manifest scenario (census: its task), resampled whole with replacement (D9)', interval: 'percentile 2.5 / 97.5, linear interpolation' },
    counts,
    rows: sortRows(rows),
    absent: missing,
    combinations: combos,
    inventory: inventoryTable(),
    notBuilt: NOT_BUILT,
    refutes: clauses.map((c) => ({ id: c.id, experiment: c.experiment, kind: c.kind, applies: c.applies, text: c.text, hit: c.hit, value: c.value, basis: c.basis })),
    refuteRecompute: recomputed,
    costs,
    adoption,
    problems,
  };
}

/** D27: error correlation of C5's two stages. */
function c5ErrorCorrelation({ units, c5Rows, arm, variant, fsFiles, fsL3Files, t3Rows, plants }) {
  const how = `A = ${arm} top-1 is not a deleted object; B = ${variant === 'a' ? 'final-store' : 'fate-ledger'} given-object reading on the deleted object(s) contradicts L3 (D27)`;
  if (!c5Rows || !units.length) return { result: null, how };
  const top = new Map();
  for (const r of c5Rows) if (r.arm === arm && r.variant === variant) top.set(r.unitId, r);
  const fnOf = new Map((plants || []).map((p) => [p.id, p.fn]));
  const t3ix = new Map();
  for (const r of t3Rows || []) if (r.objectSource === 'deleted') { if (!t3ix.has(r.unitId)) t3ix.set(r.unitId, []); t3ix.get(r.unitId).push(r); }
  const read = (u) => {
    const names = u.deletedObjects || [];
    if (!names.length) return 'unanswered';
    const rs = names.map((name) => {
      if (variant === 'b') {
        const hit = (t3ix.get(u.key) || []).filter((r) => r.object === name);
        if (hit.length !== 1 || !hit[0].fate || hit[0].fate === 'unknown') return 'unanswered';
        return hit[0].fate === 'left' ? 'flag' : 'noflag';
      }
      const f = u.kind === 'plant' ? (fsL3Files && fsL3Files.get(u.key)) : (fsFiles && fsFiles.get(u.key));
      const fn = fnOf.get(u.plantId);
      if (!f || fsFileProblem(f, fn) !== null) return 'unanswered';
      const objs = (f.objects || []).filter((o) => o.name === name);
      if (objs.length !== 1) return 'unanswered';
      return finalsOf(f, objs[0].idx, { valueFilter: true }).length === 0 ? 'flag' : 'noflag';
    });
    if (rs.includes('flag')) return 'flag';
    if (rs.every((x) => x === 'noflag')) return 'noflag';
    return 'unanswered';
  };
  const pairs = units.map((u) => {
    const r = top.get(u.key);
    const aAns = !!r && typeof r.top1IsDeletedObject === 'boolean';
    const b = read(u);
    const bAns = b !== 'unanswered';
    const bWrong = bAns && (u.kind === 'plant' ? b === 'noflag' : b === 'flag');
    return { aAnswered: aAns, aWrong: aAns && r.top1IsDeletedObject !== true, bAnswered: bAns, bWrong };
  });
  return { result: errorCorrelation(pairs), how };
}

/** D25 / D34: refute clauses recomputed from this split's rows. */
function refuteRecompute({ split, inp, l1a, mIdx, t1Scored, outc, t4, fsAll }) {
  const out = {};
  const files = l1a.length;
  if (t1Scored.idea1) {
    const nw = t1Scored.idea1.nonWipe;
    out['idea1.nonWipe'] = { hit: files ? nw / files > 1 : null, value: `${nw}/${files} labelled files`, fraction: frac(nw, files) };
  }
  if (inp.koRows) {
    const units = unitsFromRows(inp.koRows);
    const nullified = (id, stmtId) => { const u = stmtId ? units.get(`${id}|${stmtId}`) : null; return !!u && COMPILERS.some((cc) => u.class[cc] === 'NULLIFIED'); };
    const bySpelling = new Map();
    let d2Files = 0;
    for (const l of l1a) {
      if (l.origin !== 'd2') continue;
      const pt = mIdx.get(l.id) && mIdx.get(l.id).plantedTruth;
      if (!pt) continue;
      const planted = l.erasers.filter((e) => linesMeet(e.beginLine, e.endLine, pt.beginLine, pt.endLine));
      if (!planted.length) continue;
      d2Files++;
      const cap = planted.every((e) => nullified(l.id, e.stmtId));
      const sp = pt.spelling ?? 'unknown';
      if (!bySpelling.has(sp)) bySpelling.set(sp, { files: 0, captured: 0 });
      const s = bySpelling.get(sp); s.files++; if (cap) s.captured++;
    }
    if (d2Files) {
      const sp = [...bySpelling.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
      const capd = sp.filter(([, s]) => s.captured >= 2).length;
      out['idea1.d2Capture'] = { hit: capd / sp.length < 0.5, value: `${capd}/${sp.length} spellings captured (>= 2 of their files NULLIFIED at -O2 on >= 1 vendor, F not required; D19)`, fraction: frac(capd, sp.length), perSpelling: Object.fromEntries(sp) };
    }
  }
  if (fsAll) {
    let units = 0, usable = 0;
    for (const l of l1a) {
      const f = fsAll.get(l.id);
      if (fsFileProblem(f, l.fn) !== null) continue;
      usable++;
      const c = fsCandidateStmts(f, { valueFilter: true });
      units += c.stmtIds.length + c.unmapped.length;
    }
    out['idea2.candidates'] = { hit: usable ? units / usable > 3 : null, value: `${units}/${usable} labelled files with a usable record`, fraction: frac(units, usable) };
  }
  if (inp.niCells) {
    const cells = stockCells(inp.niCells, 'success').concat(stockCells(inp.niCells, 'failure'));
    const broken = cells.filter((r) => r.class === 'CONTROL_BROKEN').length;
    const mism = cells.filter((r) => r.class === 'HARNESS_MISMATCH').length;
    const devScen = new Set(((inp.manifest && inp.manifest.rows) || []).filter((r) => r.split === 'dev' && r.origin === 'r2' && r.fam === 'erasure').map((r) => r.scenario));
    const fit = cells.filter((r) => devScen.has(mIdx.get(r.id) ? mIdx.get(r.id).scenario : r.scenario));
    const fitM = fit.filter((r) => r.class === 'HARNESS_MISMATCH').length;
    out['idea3.R1'] = { hit: cells.length ? broken / cells.length > 0.05 : null, value: `${broken}/${cells.length} cells`, fraction: frac(broken, cells.length) };
    out['idea3.R3'] = { hit: cells.length ? mism / cells.length > 0.3 : null, value: `${mism}/${cells.length} cells (cells of files in the 10 dev scenarios: ${fitM}/${fit.length})`, fraction: frac(mism, cells.length), fittingScenarios: frac(fitM, fit.length) };
  }
  if (outc.T4['idea8a-A1'] && outc.T4['base-A0'] && outc.T4['idea4-A2']) {
    const miss = (os) => perCluster(os.map((o) => ({ ...o, answered: true, hit: o.answered && o.hit })));
    const a1 = miss(outc.T4['idea8a-A1']).table, a0 = miss(outc.T4['base-A0']).table;
    const a0m = new Map(a0.map((t) => [t.cluster, t]));
    const below = a1.filter((t) => a0m.has(t.cluster) && t.hits < a0m.get(t.cluster).hits).map((t) => t.cluster);
    out['idea4.refuteIdea8a'] = { hit: below.length >= 3, value: `A1 below A0 in ${below.length} of ${a1.length} scenarios${below.length ? ` (${below.join(',')})` : ''}; A0 abstention as a miss`, scenarios: below };
    const hits = (os) => os.filter((o) => o.answered && o.hit).length;
    const n = t4.files.length;
    const a2h = hits(outc.T4['idea4-A2']), a0h = hits(outc.T4['base-A0']);
    out['idea4.refuteStructure'] = { hit: n ? a2h < a0h : null, value: `A2 ${a2h}/${n} vs A0 ${a0h}/${n} (A0 abstention as a miss)` };
  }
  if (inp.bsFiles && inp.bsRows) {
    const files = new Map(inp.bsFiles.filter((f) => f.level === '-O2').map((f) => [f.id, f]));
    let usable = 0, nw = 0;
    for (const l of l1a) {
      const f = files.get(l.id);
      if (!f || bsFileProblem(f) !== null) continue;
      usable++;
      const objs = new Set(l.erasers.map((e) => e.object).filter(Boolean));
      nw += inp.bsRows.filter((r) => r.id === l.id && r.level === '-O2' && r.state === 'sensor' && typeof r.delta === 'number' && r.delta > 0 && !objs.has(r.name)).length;
    }
    out['idea5.nonWipe'] = { hit: usable ? nw / usable > 1 : null, value: `${nw}/${usable} labelled files with a usable -O2 sensor record`, fraction: frac(nw, usable) };
  }
  if (inp.ledger) {
    const bad = inp.ledger.filter((r) => !FATES.includes(r.fate)).length;
    const keys = new Map();
    for (const r of inp.ledger) { const k = `${r.set}|${r.fileId}|${r.compiler}|${r.level}|${r.objectIdx}|${r.exit}`; keys.set(k, (keys.get(k) || 0) + 1); }
    const dup = [...keys.values()].filter((v) => v > 1).length;
    out['idea7.exactlyOne'] = { hit: inp.ledger.length ? (bad + dup) / inp.ledger.length > 0.05 : null, value: `${bad + dup}/${inp.ledger.length} rows`, fraction: frac(bad + dup, inp.ledger.length) };
    const truth = split === 'dev' ? (inp.labelsL4 ? l4Dev(inp.labelsL4) : new Map()) : l4HeldoutD2(inp.manifest, inp.labelsL4).truth;
    const ids = split === 'dev' ? new Set(((inp.manifest && inp.manifest.rows) || []).filter((r) => r.split === 'dev' && r.origin === 'r2' && r.fam === 'erasure').map((r) => r.id)) : new Set(truth.keys());
    const levels = [...new Set(inp.ledger.map((r) => r.level))].sort();
    const byCell = indexByCell(inp.ledger);
    let u = 0, d = 0;
    for (const id of [...ids].sort()) for (const level of levels) for (const name of truth.get(id) || []) { d++; if (fateByName(byCell.get(cellKey(id, 'clang-18', level)) || [], name) === 'unknown') u++; }
    out['idea7.unknown'] = { hit: d ? u / d > 0.2 : null, value: `${u}/${d} truth objects x levels ${levels.join(',')} (clang-18)`, fraction: frac(u, d) };
  }
  return out;
}
