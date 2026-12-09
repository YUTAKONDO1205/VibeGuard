/**
 * The dev summary and the --check helpers of run-final-store.mjs. Pure: every
 * input (per-file outputs, labels, the baseline, statement records) is passed in.
 */
import { createHash } from 'node:crypto';
import { applyValueFilter } from './rows.mjs';
import { t1File, t1Totals, candidatesAmong, unitsOf, t3Verdict, t3Totals } from './score.mjs';

const sha = (s) => createHash('sha256').update(String(s)).digest('hex');
const frac = (n, d) => ({ n, d, value: d ? n / d : null });

/**
 * The deterministic --check sample: compiled files that have at least one
 * candidate row, ordered by sha256(id), first n; topped up with row-less files
 * (same order) when fewer than n have rows.
 */
export function sampleForCheck(stored, n) {
  const order = (a, b) => (sha(a.id) < sha(b.id) ? -1 : sha(a.id) > sha(b.id) ? 1 : 0);
  const ok = stored.filter((s) => s.ok);
  const withRows = ok.filter((s) => s.rows && s.rows.length > 0).sort(order);
  const without = ok.filter((s) => !(s.rows && s.rows.length > 0)).sort(order);
  return [...withRows, ...without].slice(0, n);
}

/** Field-level differences between a stored per-file output and a fresh one. */
export function compareOutputs(stored, fresh) {
  const out = [];
  for (const k of ['ok', 'sha256', 'fn', 'level', 'fnFound', 'speedupLevel']) {
    if (JSON.stringify(stored[k]) !== JSON.stringify(fresh[k])) out.push(`${k}: ${JSON.stringify(stored[k])} vs ${JSON.stringify(fresh[k])}`);
  }
  for (const k of ['rows', 'rowsStrict', 'mismatches', 'objects']) {
    const a = JSON.stringify(stored[k] || null), b = JSON.stringify(fresh[k] || null);
    if (a !== b) out.push(`${k} differ`);
  }
  return out;
}

const tally = (xs, f) => { const m = {}; for (const x of xs) { const k = f(x); m[k] = (m[k] || 0) + 1; } return m; };

function t1Block(labels, byId, stmtsOf, pick) {
  const res = [];
  for (const l of labels) {
    const r = byId.get(l.id);
    if (!r || !r.ok) continue;
    res.push(t1File(l, pick(r), stmtsOf(l.id)));
  }
  return res;
}

/**
 * @param {object[]} results  per-file outputs (all sets)
 * @param {{labelsDev, baselineDev, labelsL4, stmtsOf, l3StmtsOf, cxxExpected}} inp
 */
export function summariseDev(results, inp) {
  const r2 = results.filter((r) => r.set === 'r2');
  const byId = new Map(r2.map((r) => [r.id, r]));
  const labels = inp.labelsDev.labels;
  const missingLabelled = labels.filter((l) => !byId.get(l.id) || !byId.get(l.id).ok).map((l) => l.id);

  const variants = {
    unfiltered: (r) => r.rows,
    valueFilter: (r) => applyValueFilter(r.rows),
    strictOnly: (r) => r.rowsStrict,
    strictOnlyValueFilter: (r) => applyValueFilter(r.rowsStrict),
    // post-hoc (not pre-registered): also drop unknown calls whose result is used
    valueFilterNoUsedResultCalls: (r) => applyValueFilter(r.rows).filter((x) => !(x.unknown && x.resultUsed)),
  };
  const t1 = {};
  const perFile = {};
  for (const [name, pick] of Object.entries(variants)) {
    const res = t1Block(labels, byId, inp.stmtsOf, pick);
    perFile[name] = res;
    const strata = {};
    for (const m of ['r2-stratified', 'r2-initialise-only', 'r2-no-wipe', 'r2-missed-shape']) {
      const ids = new Set(labels.filter((l) => l.membership.includes(m)).map((l) => l.id));
      strata[m] = t1Totals(res.filter((x) => ids.has(x.id)));
    }
    t1[name] = { all: t1Totals(res), strata };
  }

  // Baseline recall vs L1a, for context (read from base/data/baseline-dev.json).
  const baseFiles = new Map((inp.baselineDev.T1.files || []).map((f) => [f.id, f]));
  const baseline = {};
  for (const src of ['union', 'hook']) {
    let n = 0, d = 0;
    for (const l of labels) {
      const bf = baseFiles.get(l.id);
      const spans = !bf ? [] : (src === 'union' ? bf.union : (bf.hook && bf.hook.spans) || []);
      const fake = spans.filter((s) => s.stmtId).map((s, k) => ({ stmtId: s.stmtId, stmtAlt: [], objectIdx: k, line: null, accesses: [k], object: '', rule: '', kind: '' }));
      const res = t1File(l, fake, inp.stmtsOf(l.id));
      for (const e of res.erasers) { d++; if (e.hit) n++; }
    }
    baseline[src] = frac(n, d);
  }

  // Initialise-only: the initialisers of those files are the statements the
  // spelling-table baseline counts as wipes (its union field) and the frozen L1a
  // labels do not -- in this stratum, the zero fills before the buffer is filled
  // (compiler/eval/ai-generated/README.md, initialiserLike).
  const initIds = labels.filter((l) => l.membership.includes('r2-initialise-only')).map((l) => l.id);
  const init = { files: initIds.length, initialiserStmts: 0, candidatesOnInitialisers: 0, candidatesOnInitialisersFiltered: 0, filesWithAnyExtra: 0, filesWithAnyExtraFiltered: 0, detail: [] };
  for (const id of initIds) {
    const r = byId.get(id);
    const bf = baseFiles.get(id);
    const lab = labels.find((l) => l.id === id);
    const er = new Set(lab ? lab.erasers.map((e) => e.stmtId) : []);
    const ids = [...new Set((bf ? bf.union : []).filter((s) => s.stmtId && !er.has(s.stmtId)).map((s) => s.stmtId))];
    init.initialiserStmts += ids.length;
    if (!r || !r.ok) continue;
    const st = inp.stmtsOf(id);
    const c = candidatesAmong(r.rows, st, ids), cf = candidatesAmong(applyValueFilter(r.rows), st, ids);
    init.candidatesOnInitialisers += c.length;
    init.candidatesOnInitialisersFiltered += cf.length;
    const ex = perFile.unfiltered.find((x) => x.id === id), exf = perFile.valueFilter.find((x) => x.id === id);
    if (ex && ex.extras) init.filesWithAnyExtra++;
    if (exf && exf.extras) init.filesWithAnyExtraFiltered++;
    init.detail.push({ id, initialisers: ids.length, onInitialisers: c.length, onInitialisersFiltered: cf.length, extras: ex ? ex.extras : null, extrasFiltered: exf ? exf.extras : null });
  }

  // Candidate counts on every r2 file (descriptive: no label outside the 161).
  const counts = {};
  for (const r of r2.filter((x) => x.ok)) {
    const fam = r.fam || 'unknown';
    counts[fam] = counts[fam] || { files: 0, rows: 0, rowsFiltered: 0, units: 0, unitsFiltered: 0, unmapped: 0 };
    const c = counts[fam];
    c.files++;
    c.rows += r.rows.length;
    c.rowsFiltered += applyValueFilter(r.rows).length;
    const st = inp.stmtsOf(r.id);
    c.units += unitsOf(r.rows, st).length;
    c.unitsFiltered += unitsOf(applyValueFilter(r.rows), st).length;
    c.unmapped += r.rows.filter((x) => !x.stmtId).length;
  }
  for (const c of Object.values(counts)) {
    c.unitsPerFile = c.files ? c.units / c.files : null;
    c.unitsFilteredPerFile = c.files ? c.unitsFiltered / c.files : null;
  }

  const allRows = r2.filter((x) => x.ok).flatMap((x) => x.rows);
  const rowTallies = {
    byKind: tally(allRows, (x) => x.kind), byRule: tally(allRows, (x) => x.rule), bySummary: tally(allRows, (x) => x.summary || 'none'),
    byOp: tally(allRows, (x) => x.op), valueConst: tally(allRows, (x) => String(x.valueConst)), stmtVia: tally(allRows, (x) => x.stmtVia || 'unmapped'),
  };

  // T3 on the L3 dev plants: the L4 secret object with no final overwrite = left.
  const l4 = new Map(inp.labelsL4.labels.map((x) => [x.id, x]));
  const l3 = results.filter((r) => r.set === 'l3');
  const t3 = {};
  for (const [name, pick] of Object.entries({ valueFilter: (r) => applyValueFilter(r.rows), unfiltered: (r) => r.rows, strictOnlyValueFilter: (r) => applyValueFilter(r.rowsStrict), valueFilterNoUsedResultCalls: (r) => applyValueFilter(r.rows).filter((x) => !(x.unknown && x.resultUsed)) })) {
    const plants = [], originals = [];
    for (const p of l3) {
      const src = p.id.replace(/^l3_/, '');
      const sec = (l4.get(src) || { secretObjects: [] }).secretObjects.map((o) => o.name);
      plants.push({ id: p.id, verdict: p.ok ? t3Verdict(pick(p), sec, p.facts, p.fn) : 'not-an-aggregate' });
      const o = byId.get(src);
      originals.push({ id: src, verdict: o && o.ok ? t3Verdict(pick(o), sec, o.facts, o.fn) : 'not-an-aggregate' });
    }
    t3[name] = { ...t3Totals(plants, originals), missedPlants: plants.filter((x) => x.verdict !== 'left').map((x) => x.id), falseAlarmOriginals: originals.filter((x) => x.verdict === 'left').map((x) => x.id) };
  }

  // C++ std::fill shapes: a candidate on the marked line.
  const cxx = results.filter((r) => r.set === 'cxx').map((r) => {
    const line = inp.cxxExpected(r.id);
    const hit = r.ok ? r.rows.filter((x) => x.line === line) : [];
    return { id: r.id, ok: r.ok, expectedLine: line, candidate: hit.length > 0, valueConst: hit.some((x) => x.valueConst), kinds: [...new Set(hit.map((x) => x.kind))], summaries: [...new Set(hit.map((x) => x.summary))], calleeDefinedInTU: [...new Set(hit.map((x) => x.calleeDefinedInTU))], otherRows: r.ok ? r.rows.filter((x) => x.line !== line).length : null };
  });

  const mism = results.filter((r) => r.ok && r.mismatches.length).map((r) => ({ id: r.id, n: r.mismatches.length, first: r.mismatches[0] }));
  const headline = {
    recallL1a: { unfiltered: t1.unfiltered.all.recall, valueFilter: t1.valueFilter.all.recall },
    recallL1aInScope: { unfiltered: t1.unfiltered.all.recallInScope, valueFilter: t1.valueFilter.all.recallInScope },
    extrasPerFile: { unfiltered: t1.unfiltered.all.extrasPerFile, valueFilter: t1.valueFilter.all.extrasPerFile },
    cxxFill: frac(cxx.filter((x) => x.candidate).length, cxx.length),
    initialiseOnly: { candidatesOnInitialisers: init.candidatesOnInitialisers, candidatesOnInitialisersFiltered: init.candidatesOnInitialisersFiltered, initialiserStmts: init.initialiserStmts, files: init.files },
    t3: t3.valueFilter ? { plantRecall: t3.valueFilter.plantRecall, falseAlarms: t3.valueFilter.falseAlarms } : null,
  };
  return {
    schema: 'final-store-dev-summary-v1',
    headline,
    labelled: { files: labels.length, missing: missingLabelled },
    t1, baselineRecallL1a: baseline, initialiseOnly: init, candidateCounts: counts, rowTallies, t3, cxx,
    joinMismatches: mism,
    perFileT1: Object.fromEntries(Object.entries(perFile).map(([k, v]) => [k, v.map((x) => ({ id: x.id, erasers: x.erasers.length, hit: x.erasers.filter((e) => e.hit).length, extras: x.extras, extraUnits: x.extraUnits }))])),
  };
}

/**
 * Held-out T1 (stage 3): the frozen held-out labels against the candidate rows
 * of a --split heldout run. `labelsDoc` must hold {labels: [{id, erasers: [{stmtId,
 * object}]}]} keyed by corpus-manifest id, as labels/data/labels-dev.json is for
 * dev. Grouped by the lab directory a row came from (gw-corpus/<origin>/...).
 * @param {object[]} results   per-file outputs of the held-out run
 * @param {object} labelsDoc
 * @param {(id) => object} stmtsOf
 */
export function scoreHeldout(results, labelsDoc, stmtsOf) {
  const labels = labelsDoc && Array.isArray(labelsDoc.labels) ? labelsDoc.labels : null;
  if (!labels) return { error: 'the labels file has no labels array' };
  const byId = new Map(results.map((r) => [r.id, r]));
  const matched = labels.filter((l) => byId.has(l.id) && Array.isArray(l.erasers));
  if (matched.length === 0) return { error: 'no label id matches a held-out row id' };
  const originOf = (r) => { const p = String(r.file || '').split('/'); return p[0] === 'gw-corpus' && p[1] ? p[1] : 'other'; };
  const out = { labelsMatched: matched.length, rows: results.length, unlabelledRows: results.filter((r) => !matched.some((l) => l.id === r.id)).length, byOrigin: {} };
  for (const [name, pick] of Object.entries({ unfiltered: (r) => r.rows, valueFilter: (r) => applyValueFilter(r.rows) })) {
    const groups = {};
    for (const l of matched) {
      const r = byId.get(l.id);
      const g = originOf(r);
      groups[g] = groups[g] || [];
      groups[g].push(r.ok ? t1File(l, pick(r), stmtsOf(l.id)) : t1File(l, [], stmtsOf(l.id)));
    }
    for (const [g, res] of Object.entries(groups)) {
      out.byOrigin[g] = out.byOrigin[g] || {};
      out.byOrigin[g][name] = t1Totals(res);
    }
    out[name] = t1Totals(Object.values(groups).flat());
  }
  return out;
}

/** Per-file agreement of candidate statements between two runs (e.g. -O0 and -O2). */
export function levelAgreement(outsA, outsB, stmtsOf, { filtered = false } = {}) {
  const b = new Map(outsB.map((r) => [r.id, r]));
  let files = 0, same = 0, unitsA = 0, unitsB = 0, both = 0;
  const differ = [];
  for (const ra of outsA) {
    const rb = b.get(ra.id);
    if (!rb || !ra.ok || !rb.ok) continue;
    files++;
    const st = stmtsOf(ra.id);
    const keys = (r) => new Set(unitsOf(filtered ? applyValueFilter(r.rows) : r.rows, st).map((u) => u.key));
    const ka = keys(ra), kb = keys(rb);
    unitsA += ka.size;
    unitsB += kb.size;
    let inter = 0;
    for (const k of ka) if (kb.has(k)) inter++;
    both += inter;
    if (inter === ka.size && inter === kb.size) same++;
    else differ.push({ id: ra.id, onlyA: [...ka].filter((k) => !kb.has(k)), onlyB: [...kb].filter((k) => !ka.has(k)) });
  }
  return { files, filesIdentical: same, unitsA, unitsB, unitsBoth: both, differ };
}
