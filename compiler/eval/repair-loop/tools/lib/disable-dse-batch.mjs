/**
 * gcc's dead-store elimination taken out by name, over the corpus: everything
 * about the sweep that is pure.
 *
 * `../disable-dse-batch.mjs` runs one cell per (removable erasure file, level),
 * the same 665 cells `./intervene-batch.mjs` ran the walk channel over, with a
 * FIXED set of passes taken out (`../../lib/gcc-disable-set.mjs`, `VARIANTS`)
 * instead of the pass the dump walk names. This file classifies each cell into
 * the walk channel's outcome words, re-derives each verdict from the evidence
 * the run recorded, and counts.
 *
 * SAME WORDS, SAME GATE, ONE DIFFERENCE IN THE DENOMINATOR, SAID HERE. The
 * outcome words are `./intervene-batch.mjs`'s `OUTCOMES`, imported rather than
 * copied, and `classify` below gives the same word as that file's for every
 * report whose refusal reason both channels name (`../../test/disable-dse-batch.test.mjs`
 * holds the two to that). What differs is which cells are data points.
 * The walk channel's data points are the cells the gate read CAME_BACK or
 * NEVER_CAME_BACK; its NOT_ENOUGH_EVIDENCE cells are cells where it took NO pass
 * out. Here a cell whose reading intervened always took at least one pass out,
 * and the gate reads NOT_ENOUGH_EVIDENCE for a single pass that did not bring
 * the wipe back -- the one-position rule, working. That cell is a reading of
 * the candidate, so it is a data point: a data point is a cell the find step
 * scores WIPE_ELIMINATED, whose stock compile agrees, whose reading took at
 * least one pass out with the asm channel read and the controls held, and which
 * the gate did not read BROKEN_MEASUREMENT. `lib/pin-families.mjs`'s
 * `disable-set-came-back` is the same definition, read against the find step's
 * own rows.
 *
 * Nothing here compiles, reads a file or has a top-level side effect.
 */
import { interventionVerdict } from '../../lib/pin-families.mjs';
import { SET_EXIT_REASONS } from '../../lib/gcc-disable-set.mjs';
import { OPTS, OUTCOMES } from './intervene-batch.mjs';

export { OPTS, OUTCOMES };

/** The gate's three readings; with a reading taken, a cell in any of them is a data point. */
export const GATE_OUTCOMES = Object.freeze(['came-back', 'never-came-back', 'not-enough-evidence']);

const GATE_TO_OUTCOME = Object.freeze({
  CAME_BACK: 'came-back',
  NEVER_CAME_BACK: 'never-came-back',
  NOT_ENOUGH_EVIDENCE: 'not-enough-evidence',
});

const GATE_KEYS = ['positionsTried', 'asmChannelRead', 'irChannelRead', 'cameBackAt', 'replayReproducedLoss', 'controlHeld'];

function gateEvidenceOf(report) {
  const g = report?.gateEvidence;
  if (!g) return null;
  const out = {};
  for (const k of GATE_KEYS) out[k] = g[k];
  return out;
}

/**
 * One cell's outcome word. The structure of `./intervene-batch.mjs`'s
 * `classify`, with this candidate's refusal reasons.
 * @returns {{outcome: string, why: string|null}}
 */
export function classify({ exit, report }) {
  if (exit !== 0 && exit !== 2) return { outcome: 'tool-error', why: `the cell exited ${exit}` };
  if (!report) return { outcome: 'tool-error', why: `the cell exited ${exit} and wrote no report` };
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
    if (reason !== undefined && !(reason in SET_EXIT_REASONS)) {
      return { outcome: 'tool-error', why: `exit 2 with reason ${reason}, which SET_EXIT_REASONS does not name` };
    }
    return { outcome: 'no-reading', why: null };
  }
  const word = GATE_TO_OUTCOME[report.verdict?.verdict];
  if (!word) return { outcome: 'tool-error', why: `exit 0 with verdict ${report.verdict?.verdict ?? '(none)'}` };
  const ev = gateEvidenceOf(report);
  const gate = ev ? interventionVerdict(ev).verdict : null;
  if (gate !== report.verdict.verdict) {
    return { outcome: 'tool-error', why: `the run recorded ${report.verdict.verdict} and the gate gives ${gate ?? '(no evidence recorded)'}` };
  }
  return { outcome: word, why: null };
}

/** Did this cell's controls fail, in the run's own words. The rule of `./intervene-batch.mjs`. */
export function controlsNotHeld(cell) {
  if (cell.outcome === 'stock-not-read' && cell.stock === 'VERIFICATION_INCOMPLETE') return true;
  if (cell.outcome !== 'no-reading') return false;
  if (cell.reason === 'CONTROL_NOT_PRESENT') return true;
  return cell.reason === null && cell.gateEvidence?.controlHeld === false;
}

/** One row of the sweep: integers and words, no path, no source text. */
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
      beforeDse1: w.beforeDse1 ?? null,
      dseDumps: w.dseDumps ?? [],
    } : null,
    misspell: Array.isArray(report?.channelControls) ? report.channelControls.map((m) => ({
      stage: m.stage, pass: m.misspelledPass, exit: m.exitCode, refused: m.refused,
    })) : null,
    readings: (report?.interventions ?? []).map((r) => ({
      passes: r.disabledPasses,
      status: r.status,
      notes: r.disableNoteSeen,
      dumpChecked: r.dumpChecked,
      stillDumped: r.stillDumped,
      asm: r.asm,
      control: r.control,
      fixtureControl: r.fixtureControl,
      cameBack: r.cameBack,
      nextIndifferent: r.firstIndifferentDumpAfter ?? null,
      nextIndifferentStatus: r.firstIndifferentDumpStatus ?? null,
    })),
  };
  row.anchorAgrees = row.stock !== null && row.find !== null && row.stock === row.find;
  row.controlsNotHeld = controlsNotHeld(row);
  return row;
}

/**
 * A data point: the find step's elimination, the stock compile agrees, the
 * reading took at least one pass out with the asm channel read and the
 * controls held, and the gate read it (not BROKEN_MEASUREMENT). The outcome
 * word is checked against the gate's verdict for the evidence, not trusted.
 */
export function isDataPoint(c) {
  if (!c.anchorAgrees || c.find !== 'WIPE_ELIMINATED' || !GATE_OUTCOMES.includes(c.outcome)) return false;
  const g = c.gateEvidence;
  if (!g || g.controlHeld !== true || g.asmChannelRead !== true || !(g.positionsTried >= 1)) return false;
  return GATE_TO_OUTCOME[interventionVerdict(g).verdict] === c.outcome;
}

const tally = (xs) => {
  const out = {};
  for (const x of xs) out[x] = (out[x] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
};

export const refusalOf = (c) => (c.outcome !== 'no-reading' ? null : c.reason ?? 'gate:BROKEN_MEASUREMENT');

/** Every distribution the sweep reports, from the rows alone. Every row is in `byOutcome`. */
export function summarise(cells) {
  const lossCells = cells.filter((c) => c.find === 'WIPE_ELIMINATED');
  const points = cells.filter(isDataPoint);
  const notBack = points.filter((c) => c.outcome !== 'came-back');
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
    pointsByOutcome: tally(points.map((c) => c.outcome)),
    positionsTried: tally(points.map((c) => String(c.gateEvidence.positionsTried))),
    walkStatus: tally(cells.filter((c) => c.walk).map((c) => c.walk.status)),
    walkLocated: tally(cells.filter((c) => c.walk?.firstIndifferentDump).map((c) => c.walk.firstIndifferentDump)),
    // where the loss is, by the walk under the intervention, in the data points it did not come back in
    notBackNextIndifferent: tally(notBack.map((c) => c.readings[0]?.nextIndifferent ?? `(${c.readings[0]?.nextIndifferentStatus ?? 'no reading'})`)),
    notBackIds: notBack.map((c) => `${c.id}|${c.opt}`),
  };
}

/**
 * The anchor: the hand-written fixture at -O2, span 1, read with its own
 * `wipe_kept` control -- the cell the walk channel's anchor is. It must give
 * three earlier readings back before a sweep may be written:
 *
 *   - the 2026-11-11 run's walk (`./intervene-batch.mjs`, `ANCHOR_RUN`): the
 *     undisturbed dump build is that build, so it must compare 186 dumps, hold
 *     the function in 181 of them, and locate `043t.cddce1`;
 *   - the 2026-12-07 hand reading of the fixture's dumps (`../../PIN-FAMILIES.md`,
 *     *What the 0/407 is about*): `041t.mergephi1` still spells the memset call,
 *     `042t.dse1` does not, and `042t.dse1`'s region still differs between the
 *     two units;
 *   - the 2026-12-11 hand reading of this candidate on the fixture, taken from
 *     the assembly by eye before the sweep: with `tree-dse1` alone out,
 *     `handle_request` stores no zero; with every DSE pass out it stores 32 zero
 *     bytes. In the gate's words, NOT_ENOUGH_EVIDENCE (one position, wipe gone)
 *     and CAME_BACK.
 */
export const DSE_ANCHOR = Object.freeze({
  opt: '-O2',
  fn: 'handle_request',
  span: 1,
  firstIndifferentDump: '043t.cddce1',
  dumpsCompared: 186,
  dumpsObserved: 181,
  beforeDse1: Object.freeze({ key: '041t.mergephi1', memsetToken: true }),
  dse1: Object.freeze({ key: '042t.dse1', memsetToken: false, state: 'WIPE_SURVIVED' }),
  outcome: Object.freeze({ dse1: 'not-enough-evidence', 'every-dse': 'came-back' }),
});

/** How an anchor row differs from the readings above; empty when it reproduces them. */
export function anchorMismatches(row, variant, want = DSE_ANCHOR) {
  if (!row) return ['no anchor run'];
  const d1 = (row.walk?.dseDumps ?? []).find((d) => d.key.endsWith('t.dse1')) ?? null;
  const got = {
    opt: row.opt,
    fn: row.fn,
    firstIndifferentDump: row.walk?.firstIndifferentDump ?? null,
    dumpsCompared: row.walk?.dumpsCompared ?? null,
    dumpsObserved: row.walk?.dumpsObserved ?? null,
    beforeDse1: row.walk?.beforeDse1 ? { key: row.walk.beforeDse1.key, memsetToken: row.walk.beforeDse1.memsetToken } : null,
    dse1: d1 ? { key: d1.key, memsetToken: d1.memsetToken, state: d1.state } : null,
  };
  const out = [];
  for (const k of Object.keys(got)) {
    const a = JSON.stringify(got[k]), b = JSON.stringify(want[k]);
    if (a !== b) out.push(`${k}: ${a}, expected ${b}`);
  }
  if (row.fixtureControl !== 'wipe_kept') out.push(`fixtureControl ${row.fixtureControl}: the anchor is read with its own wipe_kept control`);
  if (!(row.misspell ?? []).length || !row.misspell.every((m) => m.refused === true)) out.push('a misspelled pass was not refused');
  const wantOutcome = want.outcome[variant];
  if (!wantOutcome) out.push(`no anchor outcome for variant ${variant}`);
  else if (row.outcome !== wantOutcome) out.push(`outcome ${row.outcome}, expected ${wantOutcome}`);
  return out;
}

/** Why the sweep may not be written to `data/`; empty when it may. The whole sweep or nothing. */
export function writeDataProblems({ cells, ids, opts, anchor, variant }) {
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
  const a = anchorMismatches(anchor, variant);
  if (a.length) problems.push(`the anchor did not reproduce: ${a.join('; ')}`);
  return problems;
}

/** The summary as text. */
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
  L.push(`located ${kv(s.walkLocated)}`);
  L.push(`points  ${kv(s.pointsByOutcome)}; positions ${kv(s.positionsTried)}`);
  L.push(`not back, loss now at ${kv(s.notBackNextIndifferent)}`);
  L.push(`RATIO   came back ${s.ratio.num}/${s.ratio.den} data points (find-step elimination, stock agrees, reading taken with controls held, gate read it)`);
  return L;
}
