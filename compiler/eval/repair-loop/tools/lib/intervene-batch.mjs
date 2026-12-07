/**
 * The gcc `-fdisable-tree-<pass>` channel over the corpus: everything about the
 * sweep that is pure.
 *
 * `../intervene.mjs --cc gcc-13` asks one translation unit whether the wipe comes
 * back when the pass gcc's own dump walk names is taken out. It was run ONCE, on
 * the hand-written erasure fixture (2026-11-11), and `../../pin-families.json`
 * kept the row `unmeasured` because one fixture is not a {num, den}.
 * `../intervene-batch.mjs` asks the same question of every corpus file the find
 * step's tracked rows call `kind: "erasure", idiom: "removable"` -- the rule
 * `../../../version-ladder/run-version-ladder.mjs` expands `--ids removable` with,
 * copied here as a function rather than re-invented -- at every level the lane
 * measures, and writes one row per (file, level).
 *
 * WHAT THIS FILE DECIDES, AND WHAT IT DOES NOT. It classifies what each
 * `intervene.mjs` run produced into one outcome word, and it counts. It decides
 * nothing about the wipe: whether the property came back is the gate's
 * (`interventionVerdict`, ../../lib/pin-families.mjs) and the cell's verdict is
 * re-derived from the evidence the run recorded rather than believed. A cell
 * whose controls did not hold is NOT a data point for any ratio here: it is
 * classified `no-reading` (or `stock-not-read`), counted, and listed -- never
 * dropped.
 *
 * Nothing here compiles, reads a file or has a top-level side effect.
 */
import { interventionVerdict } from '../../lib/pin-families.mjs';
import { GCC_EXIT_REASONS } from '../../lib/gcc-disable-tree.mjs';

/** The levels the lane measures, in the lane's order. */
export const OPTS = Object.freeze(['-O0', '-O1', '-O2', '-O3', '-Os']);

/**
 * The corpus-scale selection: every erasure file the tracked find rows call
 * idiom=removable, sorted and unique. The same rule as
 * `run-version-ladder.mjs`'s `--ids removable` expansion and its
 * `sweepCoverage`, so "the 133 removable files" means one set in both lanes.
 */
export function removableIds(findRows) {
  return [...new Set((Array.isArray(findRows) ? findRows : [])
    .filter((r) => r && r.kind === 'erasure' && r.idiom === 'removable')
    .map((r) => r.id))].sort();
}

/** The find step's verdict for one cell, or null when it has none. */
export function findVerdict(findRows, { id, cc, opt }) {
  const hit = (findRows ?? []).filter((r) => r && r.kind === 'erasure' && r.id === id && r.cc === cc && r.opt === opt);
  return hit.length === 1 ? hit[0].verdict : null;
}

/**
 * The outcome words, and nothing else.
 *
 *   came-back                the gate read CAME_BACK (exit 0)
 *   never-came-back          the gate read NEVER_CAME_BACK (exit 0)
 *   not-enough-evidence      the gate read NOT_ENOUGH_EVIDENCE (exit 0): fewer
 *                            than two positions in this channel, or the loss is
 *                            located where -fdisable-tree- cannot reach
 *   no-loss-to-replay        the stock compile kept the wipe (WIPE_SURVIVED,
 *                            exit 0): nothing to bring back
 *   stock-not-read           the stock compile gave no verdict about the wipe
 *                            (COMPILE_ERROR, NOT_OBSERVED, VERIFICATION_INCOMPLETE):
 *                            intervene.mjs exits 0 there with NO_LOSS_TO_REPLAY,
 *                            which must not be read as "the wipe survived"
 *   no-reading               intervene.mjs exited 2: a named channel refusal
 *                            (GCC_EXIT_REASONS) or the gate's BROKEN_MEASUREMENT
 *   ablation-did-not-compile the ablated unit did not compile (exit 2)
 *   tool-error               anything else: another exit code, no report, or a
 *                            recorded verdict the gate does not give for the
 *                            recorded evidence
 */
export const OUTCOMES = Object.freeze([
  'came-back', 'never-came-back', 'not-enough-evidence',
  'no-loss-to-replay', 'stock-not-read', 'no-reading', 'ablation-did-not-compile', 'tool-error',
]);

/** The two outcomes a ratio may be built from: the gate read the cell, and its controls held. */
export const RATIO_OUTCOMES = Object.freeze(['came-back', 'never-came-back']);

const GATE_TO_OUTCOME = Object.freeze({
  CAME_BACK: 'came-back',
  NEVER_CAME_BACK: 'never-came-back',
  NOT_ENOUGH_EVIDENCE: 'not-enough-evidence',
});

const GATE_KEYS = ['positionsTried', 'asmChannelRead', 'irChannelRead', 'cameBackAt', 'replayReproducedLoss', 'controlHeld'];

/** The gate's evidence as the run recorded it, the six fields and nothing else. */
function gateEvidenceOf(report) {
  const g = report?.gateEvidence;
  if (!g) return null;
  const out = {};
  for (const k of GATE_KEYS) out[k] = g[k];
  return out;
}

/**
 * One cell's outcome word, from the exit code and the report intervene.mjs wrote.
 * @returns {{outcome: string, why: string|null}}
 */
export function classify({ exit, report }) {
  if (exit !== 0 && exit !== 2) return { outcome: 'tool-error', why: `intervene.mjs exited ${exit}` };
  if (!report) return { outcome: 'tool-error', why: `intervene.mjs exited ${exit} and wrote no report` };
  const stock = report.stock?.verdict ?? null;
  if (stock === 'ABLATION_DID_NOT_COMPILE') {
    return exit === 2 ? { outcome: 'ablation-did-not-compile', why: null }
      : { outcome: 'tool-error', why: 'ABLATION_DID_NOT_COMPILE at an exit other than 2' };
  }
  if (exit === 0 && !report.verdict) {
    if (stock === 'WIPE_SURVIVED') return { outcome: 'no-loss-to-replay', why: null };
    if (stock === 'WIPE_ELIMINATED') return { outcome: 'tool-error', why: 'the stock compile lost the wipe and the run recorded no verdict' };
    return { outcome: 'stock-not-read', why: `the stock compile read ${stock}` };
  }
  if (exit === 2) {
    if (report.verdict?.verdict !== 'BROKEN_MEASUREMENT') {
      return { outcome: 'tool-error', why: `exit 2 with verdict ${report.verdict?.verdict ?? '(none)'}` };
    }
    const reason = report.verdict.reason;
    if (reason !== undefined && !(reason in GCC_EXIT_REASONS)) {
      return { outcome: 'tool-error', why: `exit 2 with reason ${reason}, which GCC_EXIT_REASONS does not name` };
    }
    return { outcome: 'no-reading', why: null };
  }
  // exit 0 with a verdict: it must be the gate's verdict for the recorded evidence.
  const word = GATE_TO_OUTCOME[report.verdict?.verdict];
  if (!word) return { outcome: 'tool-error', why: `exit 0 with verdict ${report.verdict?.verdict ?? '(none)'}` };
  const ev = gateEvidenceOf(report);
  const gate = ev ? interventionVerdict(ev).verdict : null;
  if (gate !== report.verdict.verdict) {
    return { outcome: 'tool-error', why: `the run recorded ${report.verdict.verdict} and the gate gives ${gate ?? '(no evidence recorded)'}` };
  }
  return { outcome: word, why: null };
}

/**
 * Did this cell's controls fail? True only when the run says so in its own words:
 * the channel refused with CONTROL_NOT_PRESENT, the gate read BROKEN_MEASUREMENT
 * with `controlHeld: false`, or the stock compile could not read the co-resident
 * control (`VERIFICATION_INCOMPLETE`).
 */
export function controlsNotHeld(cell) {
  if (cell.outcome === 'stock-not-read' && cell.stock === 'VERIFICATION_INCOMPLETE') return true;
  if (cell.outcome !== 'no-reading') return false;
  if (cell.reason === 'CONTROL_NOT_PRESENT') return true;
  return cell.reason === null && cell.gateEvidence?.controlHeld === false;
}

/**
 * One row of the sweep: what the run gave, in integers and words, with no path
 * and no source text. `find` is the tracked find step's verdict for the same
 * (file, compiler, level), kept beside the stock verdict so the anchor can be
 * checked by anyone reading the row.
 */
export function cellRow({ id, fn, opt, exit, report, find }) {
  const { outcome, why } = classify({ exit, report });
  const w = report?.dumpWalk;
  const row = {
    id,
    fn,
    opt,
    exit,
    find: find ?? null,
    stock: report?.stock?.verdict ?? null,
    stockControl: report?.stock?.control ?? null,
    outcome,
    ...(why ? { why } : {}),
    verdict: report?.verdict?.verdict ?? null,
    reason: report?.verdict?.reason ?? null,
    gateEvidence: gateEvidenceOf(report),
    fixtureControl: report?.controls ? report.controls.fixtureOwn ?? null : null,
    walk: w ? {
      status: w.status,
      firstIndifferentDump: w.firstIndifferentDump ?? null,
      dumpsCompared: w.dumpsCompared,
      dumpsObserved: w.dumpsObserved,
      treeDumps: w.treeDumps,
      unpaired: w.unpaired?.unpaired ?? null,
      stateChanges: (w.transitions ?? []).length,
      flipBacks: (w.flipBacks ?? []).length,
    } : null,
    misspell: report?.channelControls ? {
      pass: report.channelControls.misspelledPass,
      exit: report.channelControls.exitCode,
      refused: report.channelControls.refused,
    } : null,
    readings: (report?.interventions ?? []).map((r) => ({
      passes: r.disabledPasses,
      status: r.status,
      asm: r.asm,
      control: r.control,
      fixtureControl: r.fixtureControl,
      cameBack: r.cameBack,
      nextIndifferent: r.firstIndifferentDumpAfter ?? null,
    })),
    outOfChannel: report?.attributionOutOfChannel ? {
      status: report.attributionOutOfChannel.status,
      dump: report.attributionOutOfChannel.dump,
      stage: report.attributionOutOfChannel.stage,
    } : null,
  };
  row.anchorAgrees = row.stock !== null && row.find !== null && row.stock === row.find;
  row.controlsNotHeld = controlsNotHeld(row);
  return row;
}

/** A data point for the ratio: the gate read it, its controls held, and the stock compile agrees with the find step. */
export const isDataPoint = (c) => RATIO_OUTCOMES.includes(c.outcome) && c.gateEvidence?.controlHeld === true && c.anchorAgrees;

const tally = (xs) => {
  const out = {};
  for (const x of xs) out[x] = (out[x] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
};

/** What an exit-2 cell refused with: a GCC_EXIT_REASONS key, or the gate's own BROKEN_MEASUREMENT. */
export const refusalOf = (c) => (c.outcome !== 'no-reading' ? null : c.reason ?? 'gate:BROKEN_MEASUREMENT');

/**
 * Every distribution the sweep reports, from the rows alone. Nothing is
 * filtered out of a count: every row is in `byOutcome`, and the ratio's
 * denominator is the data points, with every other row in a named bucket.
 */
export function summarise(cells) {
  const lossCells = cells.filter((c) => c.find === 'WIPE_ELIMINATED');
  const points = cells.filter(isDataPoint);
  const byOpt = {};
  for (const o of [...new Set(cells.map((c) => c.opt))]) byOpt[o] = tally(cells.filter((c) => c.opt === o).map((c) => c.outcome));
  return {
    cells: cells.length,
    byOutcome: tally(cells.map((c) => c.outcome)),
    byExit: tally(cells.map((c) => String(c.exit))),
    byVerdict: tally(cells.map((c) => c.verdict ?? '(none)')),
    byRefusal: tally(cells.map(refusalOf).filter((x) => x !== null)),
    byOpt,
    findEliminations: lossCells.length,
    findEliminationsByOutcome: tally(lossCells.map((c) => c.outcome)),
    controlsNotHeld: cells.filter((c) => c.controlsNotHeld).map((c) => `${c.id}|${c.opt}`),
    anchorDisagreements: cells.filter((c) => !c.anchorAgrees).map((c) => ({ id: c.id, opt: c.opt, find: c.find, stock: c.stock })),
    toolErrors: cells.filter((c) => c.outcome === 'tool-error').map((c) => ({ id: c.id, opt: c.opt, why: c.why })),
    ratio: { num: points.filter((c) => c.outcome === 'came-back').length, den: points.length },
    located: tally(cells.filter((c) => c.walk?.firstIndifferentDump).map((c) => c.walk.firstIndifferentDump)),
    walkStatus: tally(cells.filter((c) => c.walk).map((c) => c.walk.status)),
    positionsTried: tally(points.map((c) => c.readings.filter((r) => r.passes.length === 1 && r.status === 'intervened').map((r) => r.passes[0]).join(' then '))),
    outOfChannel: tally(cells.filter((c) => c.outOfChannel).map((c) => `${c.outOfChannel.status}${c.outOfChannel.stage ? ` (${c.outOfChannel.stage})` : ''}`)),
    cameBackAt: tally(cells.filter((c) => c.outcome === 'came-back').flatMap((c) => c.gateEvidence?.cameBackAt ?? [])),
  };
}

/**
 * The fixture run this channel was first read on, as the 2026-11-11 notes in
 * `../../PIN-FAMILIES.md` give it. A sweep that cannot reproduce it is not
 * measuring with the instrument that run used, so `--write-data` refuses.
 */
export const ANCHOR_RUN = Object.freeze({
  opt: '-O2',
  fn: 'handle_request',
  span: 1,
  verdict: 'NEVER_CAME_BACK',
  firstIndifferentDump: '043t.cddce1',
  dumpsCompared: 186,
  dumpsObserved: 181,
  positions: Object.freeze(['cddce1', 'ccp2']),
  misspellRefused: true,
});

/** How an anchor row differs from the 2026-11-11 run; empty when it reproduces. */
export function anchorMismatches(row, want = ANCHOR_RUN) {
  if (!row) return ['no anchor run'];
  const got = {
    opt: row.opt,
    fn: row.fn,
    verdict: row.verdict,
    firstIndifferentDump: row.walk?.firstIndifferentDump ?? null,
    dumpsCompared: row.walk?.dumpsCompared ?? null,
    dumpsObserved: row.walk?.dumpsObserved ?? null,
    positions: (row.readings ?? []).filter((r) => r.passes.length === 1 && r.status === 'intervened').map((r) => r.passes[0]),
    misspellRefused: row.misspell?.refused ?? null,
  };
  const out = [];
  for (const k of Object.keys(got)) {
    const a = JSON.stringify(got[k]), b = JSON.stringify(want[k]);
    if (a !== b) out.push(`${k}: ${a}, the 2026-11-11 run ${b}`);
  }
  if (row.outcome !== 'never-came-back') out.push(`outcome ${row.outcome}`);
  return out;
}

/**
 * Why the sweep may not be written to `data/`; empty when it may. The tracked
 * file is the corpus-scale sweep or nothing: every removable file at every lane
 * level exactly once, no cell the batch could not classify, and the anchor
 * reproduced. Anything else is a lab run, kept in the lab.
 */
export function writeDataProblems({ cells, ids, opts, anchor }) {
  const problems = [];
  if (JSON.stringify([...opts]) !== JSON.stringify([...OPTS])) problems.push(`levels ${opts.join(',')}: the sweep is ${OPTS.join(',')}`);
  const want = new Set();
  for (const id of ids) for (const o of OPTS) want.add(`${id}|${o}`);
  const seen = new Map();
  for (const c of cells) seen.set(`${c.id}|${c.opt}`, (seen.get(`${c.id}|${c.opt}`) ?? 0) + 1);
  const missing = [...want].filter((k) => !seen.has(k));
  const dup = [...seen].filter(([, n]) => n > 1).map(([k]) => k);
  const extra = [...seen.keys()].filter((k) => !want.has(k));
  if (missing.length) problems.push(`${missing.length} cell(s) of the sweep were not run (first: ${missing[0]})`);
  if (dup.length) problems.push(`${dup.length} cell(s) appear more than once (first: ${dup[0]})`);
  if (extra.length) problems.push(`${extra.length} cell(s) are not in the selection (first: ${extra[0]})`);
  const errs = cells.filter((c) => c.outcome === 'tool-error');
  if (errs.length) problems.push(`${errs.length} cell(s) the batch could not classify (first: ${errs[0].id} ${errs[0].opt}: ${errs[0].why})`);
  const a = anchorMismatches(anchor);
  if (a.length) problems.push(`the anchor did not reproduce the 2026-11-11 run: ${a.join('; ')}`);
  return problems;
}

/** The summary as text, the lines a reader of the run's stdout is handed. */
export function summaryLines(s) {
  const kv = (o) => Object.entries(o).map(([k, v]) => `${k} ${v}`).join(', ') || '(none)';
  const L = [];
  L.push(`cells   ${s.cells}`);
  L.push(`outcome ${kv(s.byOutcome)}`);
  L.push(`exit    ${kv(s.byExit)}`);
  L.push(`verdict ${kv(s.byVerdict)}`);
  L.push(`refusal ${kv(s.byRefusal)}`);
  for (const [o, t] of Object.entries(s.byOpt)) L.push(`  ${o.padEnd(4)} ${kv(t)}`);
  L.push(`find-step eliminations ${s.findEliminations}: ${kv(s.findEliminationsByOutcome)}`);
  L.push(`controls not held ${s.controlsNotHeld.length}${s.controlsNotHeld.length ? `: ${s.controlsNotHeld.join(', ')}` : ''}`);
  L.push(`anchor disagreements ${s.anchorDisagreements.length}${s.anchorDisagreements.length ? `: ${s.anchorDisagreements.map((d) => `${d.id}|${d.opt} find ${d.find} stock ${d.stock}`).join(', ')}` : ''}`);
  L.push(`tool errors ${s.toolErrors.length}${s.toolErrors.length ? `: ${s.toolErrors.map((t) => `${t.id}|${t.opt} ${t.why}`).join('; ')}` : ''}`);
  L.push(`walk    ${kv(s.walkStatus)}`);
  L.push(`located ${kv(s.located)}`);
  L.push(`positions (data points) ${kv(s.positionsTried)}`);
  L.push(`out of channel ${kv(s.outOfChannel)}`);
  L.push(`came back at ${kv(s.cameBackAt)}`);
  L.push(`RATIO   came back ${s.ratio.num}/${s.ratio.den} data points (gate read the cell, controls held, stock agrees with the find step)`);
  return L;
}
