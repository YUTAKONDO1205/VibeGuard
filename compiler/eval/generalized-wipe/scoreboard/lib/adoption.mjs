/**
 * Adoption (prereg adoption) as data and logic. Pure.
 *
 * Per task: the bars of adoption.perTaskOnHeldOut, read from the scoreboard rows
 * (D23). Status order (D31): noVerdict (a broken control of the method, or of a
 * combination's member) -> notAdopted (the method's own experiment hit a refute)
 * -> barsNotEvaluable / failsBars -> secondaryDiagnosticOnly (answer rate < 90%,
 * or cost > 10x the reference baseline's) -> meetsBars. Among meetsBars the
 * tie-break picks: fewer compiles per file, then no plugin build, then name.
 * Candidates are the pre-registered primary readings (D30).
 */
import { costOf, costTooHigh } from './cost.mjs';

export const ANSWER_RATE_MIN = 0.9;

export const BARS = Object.freeze({
  T1: { recallVsBaseline: true, d2RecallMin: 0.8, precisionMin: 0.9 },
  T2: { falseStillThereMax: 0.01, agreementMin: 0.97, answerRateMin: 0.9 },
  T3: { plantRecallMin: 0.95, falseAlarmMax: 0.05 },
  T4: { worstMin: 0.75, overA0: 0.10 },
  T5: { spikes: 3, spikesOf: 3, injectedMin: 27, injectedOf: 30 },
});

export const CANDIDATES = Object.freeze({
  T1: ['idea1', 'idea2', 'idea3', 'C1'],
  T2: ['idea1', 'idea3', 'idea5', 'idea7', 'idea8b', 'C6-AND', 'C6-OR'],
  T3: ['idea3', 'idea7', 'C5-A2-a'],
  T4: ['idea4-A2', 'idea8a-A1', 'C2-A2-k1', 'C2-A2-k2', 'C2-A2-k3'],
  T5: ['idea6'],
});

/** Members of a combination (they pass on "no verdict", never a refute). */
export function membersOf(method) {
  if (method === 'C1') return ['idea1', 'idea2'];
  if (method.startsWith('C6')) return ['idea1', 'idea3'];
  const c5 = /^C5-(A1|A2)-(a|b)$/.exec(method);
  if (c5) return [c5[2] === 'a' ? 'idea2' : 'idea7', c5[1] === 'A2' ? 'idea4-A2' : 'idea8a-A1'];
  const c2 = /^C2-(A1|A2)-/.exec(method);
  if (c2) return [c2[1] === 'A2' ? 'idea4-A2' : 'idea8a-A1', 'idea3'];
  return [];
}

/**
 * Refute and control clauses per experiment, with the dev verdicts from the lanes'
 * READMEs. `applies` lists the methods whose adoption a hit decides. kind:
 * 'refute' -> notAdopted; 'control' -> noVerdict. heldout: 'recomputed' (the
 * scoreboard recomputes it on held-out), 'dev' (defined on dev only).
 */
export const CLAUSES = Object.freeze([
  { id: 'idea1.reproduction', experiment: 'idea1-knockout', kind: 'refute', applies: ['idea1'], text: 'reproduction < 95%', dev: { hit: false, value: '186/186' }, heldout: 'dev' },
  { id: 'idea1.nonWipe', experiment: 'idea1-knockout', kind: 'refute', applies: ['idea1'], text: 'after F, > 1 non-wipe candidate per file', dev: { hit: false, value: '0/161' }, heldout: 'recomputed' },
  { id: 'idea1.d2Capture', experiment: 'idea1-knockout', kind: 'refute', applies: ['idea1'], text: 'D2 capture < 50%', dev: { hit: null, value: 'held-out only' }, heldout: 'recomputed' },
  { id: 'idea2.recall', experiment: 'idea2-final-store', kind: 'refute', applies: ['idea2', 'idea2-unfiltered'], text: 'r2 recall < 90%', dev: { hit: false, value: '196/208' }, heldout: 'dev' },
  { id: 'idea2.candidates', experiment: 'idea2-final-store', kind: 'refute', applies: ['idea2', 'idea2-unfiltered'], text: '> 3 candidates per file after the filter', dev: { hit: false, value: '203/161' }, heldout: 'recomputed' },
  { id: 'idea3.R1', experiment: 'idea3-noninterference', kind: 'control', applies: ['idea3'], text: 'control broken in > 5% of cells', dev: { hit: false, value: '0/2424' }, heldout: 'recomputed' },
  { id: 'idea3.R2', experiment: 'idea3-noninterference', kind: 'refute', applies: ['idea3'], text: 'RESIDUE in > 20% of non-removable files', dev: { hit: false, value: '0/162' }, heldout: 'dev' },
  { id: 'idea3.R3', experiment: 'idea3-noninterference', kind: 'refute', applies: ['idea3'], text: 'HARNESS_MISMATCH > 30%', dev: { hit: false, value: '24/2448' }, heldout: 'recomputed' },
  { id: 'idea4.refuteIdea8a', experiment: 'idea4-declare-audit-offline', kind: 'refute', applies: ['idea8a-A1', 'idea8a-A1nc'], text: 'A1 below A0 in >= 3 of 10 scenario folds', dev: { hit: false, value: '1 fold (pwverify)' }, heldout: 'recomputed' },
  { id: 'idea4.refuteStructure', experiment: 'idea4-declare-audit-offline', kind: 'refute', applies: ['idea4-A2', 'idea4-A2nx', 'idea4-A2r'], text: 'A2 below A0', dev: { hit: false, value: '1.0 vs 0.5667' }, heldout: 'recomputed' },
  { id: 'idea5.fill', experiment: 'idea5-buffer-sensor', kind: 'refute', applies: ['idea5'], text: 'fill < 3/4', dev: { hit: false, value: '4/4' }, heldout: 'dev' },
  { id: 'idea5.nonWipe', experiment: 'idea5-buffer-sensor', kind: 'refute', applies: ['idea5'], text: '> 1 non-wipe delta per file', dev: { hit: false, value: '1/161' }, heldout: 'recomputed' },
  { id: 'idea6.spikes', experiment: 'idea6-toggle-matrix', kind: 'control', applies: ['idea6'], text: 'spikes not attributed (machine fault)', dev: { hit: false, value: 'clang-18 3/3' }, heldout: 'dev' },
  { id: 'idea6.refute1', experiment: 'idea6-toggle-matrix', kind: 'refute', applies: ['idea6'], text: 'spikes pass and < 3 non-erasure statements explained over 720 files', dev: { hit: true, value: '0 statements (gated clang-18)' }, heldout: 'dev' },
  { id: 'idea6.refute2', experiment: 'idea6-toggle-matrix', kind: 'refute', applies: ['idea6'], text: 'unrestored NULLIFIED > 80% of non-wipe NULLIFIED', dev: { hit: false, value: 'primary 10/14 (secondary set 39/46 refuted, beside)' }, heldout: 'dev' },
  { id: 'idea7.unknown', experiment: 'idea7-fate-ledger', kind: 'refute', applies: ['idea7'], text: 'unknown > 20%', dev: { hit: false, value: '0/720' }, heldout: 'recomputed' },
  { id: 'idea7.exactlyOne', experiment: 'idea7-fate-ledger', kind: 'refute', applies: ['idea7'], text: '> 5% rows without exactly one fate', dev: { hit: false, value: '0/917' }, heldout: 'recomputed' },
  { id: 'idea8b.refute', experiment: 'idea8-feature-classifier', kind: 'refute', applies: ['idea8b'], text: 'leave-scenario-out balanced accuracy below rate table + 5pt', dev: { hit: true, value: '0.9394 vs bar 1.0287 (O0+O2); -O2 0.8777 vs 0.996' }, heldout: 'dev' },
]);

/**
 * Clause verdicts for a split: held-out uses the recomputed value where there is one.
 * @param {'dev'|'heldout'} split
 * @param {Object<string, {hit: boolean|null, value: string}>} recomputed  clause id -> held-out result
 */
export function clauseVerdicts(split, recomputed = {}) {
  return CLAUSES.map((c) => {
    if (split === 'heldout' && c.heldout === 'recomputed') {
      const r = recomputed[c.id];
      if (r) return { ...c, hit: r.hit, value: r.value, basis: 'held-out (recomputed)' };
      return { ...c, hit: null, value: 'not recomputed (input missing)', basis: 'held-out' };
    }
    return { ...c, hit: c.dev.hit, value: c.dev.value, basis: split === 'heldout' ? 'dev verdict (the clause is defined on dev)' : 'dev (lane README)' };
  });
}

const findRow = (rows, q) => rows.find((r) => Object.entries(q).every(([k, v]) => r[k] === v)) || null;
const minDefined = (xs) => { const d = xs.filter((x) => x !== null && x !== undefined); return d.length ? Math.min(...d) : null; };

/**
 * Bars of one method on one task, from the rows.
 * @returns {{evaluable: boolean, met: boolean, checks: object[], answerRate: number|null}}
 */
export function barsFor(task, method, rows, { labelSets = null } = {}) {
  const checks = [];
  const chk = (name, value, ok, need) => checks.push({ name, value, ok: value === null || value === undefined ? null : ok, need });
  const ars = [];
  if (task === 'T1') {
    const rec = findRow(rows, { method, task, labelSet: 'L1a', scope: 'all', metric: 'recall' });
    const base = findRow(rows, { method: 'base-union', task, labelSet: 'L1a', scope: 'all', metric: 'recall' });
    const pre = findRow(rows, { method, task, labelSet: 'L1a', scope: 'all', metric: 'precision' });
    const d2 = findRow(rows, { method, task, labelSet: 'L1a', scope: 'd2', metric: 'd2Recall' });
    chk('recall >= baseline recall', rec && rec.value, rec && base && base.value !== null && rec.value >= base.value, base ? `>= ${base.value}` : 'baseline row missing');
    chk('D2 recall >= 0.8', d2 && d2.value, d2 && d2.value >= BARS.T1.d2RecallMin, '>= 0.8');
    chk('precision >= 0.9', pre && pre.value, pre && pre.value >= BARS.T1.precisionMin, '>= 0.9');
    ars.push(rec && rec.answerRate, d2 && d2.answerRate);
  } else if (task === 'T2') {
    for (const ls of labelSets || ['L2', 'L2p']) {
      const ag = findRow(rows, { method, task, labelSet: ls, scope: 'all', metric: 'agreement' });
      const fs = findRow(rows, { method, task, labelSet: ls, scope: 'all', metric: 'falseStillThere' });
      chk(`${ls}: false still there <= 0.01`, fs && fs.value, fs && fs.value <= BARS.T2.falseStillThereMax, '<= 0.01');
      chk(`${ls}: agreement >= 0.97`, ag && ag.value, ag && ag.value >= BARS.T2.agreementMin, '>= 0.97');
      chk(`${ls}: answer rate >= 0.9`, ag && ag.answerRate, ag && ag.answerRate >= BARS.T2.answerRateMin, '>= 0.9');
      ars.push(ag && ag.answerRate);
    }
  } else if (task === 'T3') {
    const pr = findRow(rows, { method, task, labelSet: 'L3', scope: 'all', metric: 'plantRecall' });
    const fa = findRow(rows, { method, task, labelSet: 'L3', scope: 'all', metric: 'falseAlarm' });
    chk('plant recall >= 0.95', pr && pr.value, pr && pr.value >= BARS.T3.plantRecallMin, '>= 0.95');
    chk('false alarms <= 0.05 (D-T3FA)', fa && fa.value, fa && fa.value <= BARS.T3.falseAlarmMax, '<= 0.05');
    ars.push(pr && pr.answerRate, fa && fa.answerRate);
  } else if (task === 'T4') {
    const w = findRow(rows, { method, task, labelSet: 'L4', scope: 'all', metric: 'worstScenarioTop1' });
    const a0 = findRow(rows, { method: 'base-A0', task, labelSet: 'L4', scope: 'all', metric: 'worstScenarioTop1' });
    const top = findRow(rows, { method, task, labelSet: 'L4', scope: 'all', metric: 'top1' });
    chk('worst scenario top-1 >= 0.75', w && w.value, w && w.value >= BARS.T4.worstMin, '>= 0.75');
    const need = a0 && a0.value !== null ? Math.round((a0.value + BARS.T4.overA0) * 1e4) / 1e4 : null;
    chk('worst scenario >= A0 worst + 10pt', w && w.value, w && need !== null && w.value >= need - 1e-9, need !== null ? `>= ${need}` : 'A0 row missing');
    ars.push(top && top.answerRate);
  } else if (task === 'T5') {
    const sp = findRow(rows, { method, task, labelSet: 'L5-dev', scope: 'clang-18', metric: 'spikes' });
    const inj = findRow(rows, { method, task, labelSet: 'L5-dev', scope: 'clang-18', metric: 'injected' });
    chk('spikes 3/3', sp && sp.num, sp && sp.num === BARS.T5.spikes && sp.den === BARS.T5.spikesOf, '3/3');
    chk('injected >= 27/30', inj && inj.num, inj && inj.den === BARS.T5.injectedOf && inj.num >= BARS.T5.injectedMin, '>= 27/30');
  }
  const evaluable = checks.every((c) => c.ok !== null);
  const met = evaluable && checks.every((c) => c.ok === true);
  return { evaluable, met, checks, answerRate: minDefined(ars) };
}

/**
 * Decide one task.
 * @param {string} task
 * @param {object[]} rows       scoreboard rows of the split
 * @param {object[]} clauses    clauseVerdicts output
 * @param {object} costs        costTable output
 * @param {Object<string,string[]>} labelSetsOf  T2: method -> label sets scored
 */
export function decideTask(task, rows, clauses, costs, labelSetsOf = {}) {
  const out = [];
  for (const method of CANDIDATES[task]) {
    const reasons = [];
    const scored = rows.some((r) => r.method === method && r.task === task);
    const own = clauses.filter((c) => c.applies.includes(method));
    const memberCtl = membersOf(method).flatMap((m) => clauses.filter((c) => c.kind === 'control' && c.applies.includes(m)).map((c) => ({ ...c, via: m })));
    const ctl = [...own.filter((c) => c.kind === 'control'), ...memberCtl].filter((c) => c.hit === true);
    const ref = own.filter((c) => c.kind === 'refute' && c.hit === true);
    const cost = costOf(costs, method, task);
    const entry = { method, cost: cost ? cost.perFile : null, plugin: cost ? !!cost.plugin : null };
    if (!scored) { out.push({ ...entry, status: 'notScored', reasons: ['no row in this split'] }); continue; }
    if (ctl.length) { out.push({ ...entry, status: 'noVerdict', reasons: ctl.map((c) => `control ${c.id}${c.via ? ` (member ${c.via})` : ''}: ${c.text} (${c.value})`) }); continue; }
    if (ref.length) { out.push({ ...entry, status: 'notAdopted', reasons: ref.map((c) => `refute ${c.id}: ${c.text} (${c.value}; ${c.basis})`) }); continue; }
    const bars = barsFor(task, method, rows, { labelSets: labelSetsOf[method] });
    if (!bars.evaluable) {
      reasons.push(...bars.checks.filter((c) => c.ok === null).map((c) => `not evaluable: ${c.name}`));
      reasons.push(...bars.checks.filter((c) => c.ok === false).map((c) => `fails: ${c.name} (${c.value}; needs ${c.need})`));
      out.push({ ...entry, status: 'barsNotEvaluable', reasons, bars: bars.checks }); continue;
    }
    if (!bars.met) {
      out.push({ ...entry, status: 'failsBars', reasons: bars.checks.filter((c) => c.ok === false).map((c) => `fails: ${c.name} (${c.value}; needs ${c.need})`), bars: bars.checks }); continue;
    }
    const lowAnswer = bars.answerRate !== null && bars.answerRate < ANSWER_RATE_MIN;
    const tooCostly = task === 'T5' ? null : costTooHigh(costs, method, task);
    if (lowAnswer || tooCostly) {
      if (lowAnswer) reasons.push(`answer rate ${bars.answerRate} < 0.9`);
      if (tooCostly) reasons.push(`cost ${entry.cost} compiles/file > 10x the reference`);
      out.push({ ...entry, status: 'secondaryDiagnosticOnly', reasons, bars: bars.checks }); continue;
    }
    out.push({ ...entry, status: 'meetsBars', reasons: ['every bar met'], bars: bars.checks, costUnknown: tooCostly === null && task !== 'T5' });
  }
  const meets = out.filter((x) => x.status === 'meetsBars');
  const order = (a, b) => ((a.cost ?? Infinity) - (b.cost ?? Infinity)) || ((a.plugin ? 1 : 0) - (b.plugin ? 1 : 0)) || (a.method < b.method ? -1 : a.method > b.method ? 1 : 0);
  const pick = meets.sort(order)[0] || null;
  if (pick) pick.status = 'adopted';
  return {
    task,
    adopted: pick ? pick.method : null,
    reason: pick
      ? (meets.length > 1 ? `meets every bar; tie-break over ${meets.length} (fewer compiles, then no plugin, then name)` : 'the only candidate that meets every bar')
      : 'no candidate meets every bar (see candidates)',
    candidates: out,
  };
}
