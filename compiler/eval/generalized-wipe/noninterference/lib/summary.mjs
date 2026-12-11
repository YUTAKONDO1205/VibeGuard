/**
 * The dev results of the noninterference lane, against prereg.json
 * experiments["idea3-noninterference"]. The numbers are computed from the lab rows
 * (ni-v1) and the tracked inputs. Everything here is pure: `summarise` takes
 * the parsed rows and tables; the runner reads the files.
 *
 * Denominators: a cell counts toward a rate only when it was answered (RESIDUE,
 * FRAGMENT or NONE). HARNESS_MISMATCH, NOT_OBSERVED, CONTROL_BROKEN and
 * UNOBSERVED_REGION are reported beside every rate, never folded into it.
 * The headline profile is `success`; the failure profile is its own column.
 */
import { SCORED } from './differential.mjs';

/** The one scenario whose corpus secrets are shorter than the RESIDUE floor (6-7 digit PINs). */
export const SHORT_SECRET_SCENARIO = 'pinpad';

export const pct = (n, d) => (d ? Math.round((1000 * n) / d) / 10 : null);
const ratio = (n, d) => ({ numerator: n, denominator: d, value: pct(n, d) });

/** index rows by id|compiler|level|profile (stock, variant w) */
export function indexCells(rows) {
  const m = new Map();
  for (const r of rows) if (r.variant === 'w' && r.arm === 'stock') m.set(`${r.id}|${r.compiler}|${r.level}|${r.profile}`, r);
  return m;
}

export function tally(rows, key = (r) => r.class) {
  const t = {};
  for (const r of rows) { const k = key(r); t[k] = (t[k] || 0) + 1; }
  return t;
}

/**
 * A rate over table cells: for each tracked (id, cc, level) cell selected, our
 * reading at a profile. `want` is the set of classes counted as a hit.
 */
export function rateOverTable(tableCells, idx, { profile = 'success', want }) {
  let num = 0, den = 0;
  const unscored = {}, misses = [];
  for (const c of tableCells) {
    const r = idx.get(`${c.id}|${c.cc}|${c.level}|${profile}`);
    if (!r) { unscored.missing = (unscored.missing || 0) + 1; continue; }
    if (!SCORED.has(r.class)) { unscored[r.class] = (unscored[r.class] || 0) + 1; continue; }
    den++;
    if (want.has(r.class)) num++;
    else misses.push({ id: c.id, compiler: c.cc, level: c.level, class: r.class, runLen: r.runLen, inObject: r.inObject });
  }
  return { ...ratio(num, den), cells: tableCells.length, unscored, misses };
}

/** Files RESIDUE at both levels on both compilers (success profile). */
export function residueBothLevels(ids, idx, { compilers = ['clang-18', 'gcc-13'], levels = ['-O0', '-O2'], profile = 'success' } = {}) {
  let num = 0, den = 0;
  const notResidue = [], unscored = [];
  for (const id of ids) {
    const rs = [];
    for (const cc of compilers) for (const lv of levels) rs.push(idx.get(`${id}|${cc}|${lv}|${profile}`));
    if (rs.some((r) => !r || !SCORED.has(r.class))) { unscored.push({ id, classes: rs.map((r) => (r ? r.class : 'missing')) }); continue; }
    den++;
    if (rs.every((r) => r.class === 'RESIDUE')) num++;
    else notResidue.push({ id, classes: rs.map((r) => `${r.compiler}${r.level}:${r.class}`) });
  }
  return { ...ratio(num, den), files: ids.length, notResidue, unscored };
}

/**
 * Phenotype vs a reference set of statement ids, per statement and per file.
 * @param {object[]} phen  phenotype rows {id, stmtId, phenotype, wipe}
 * @param {Map<string, Set<string>>} ref  id -> reference wipe stmt ids
 * @param {Set<string>} [files]  restrict to these files
 */
export function agreement(phen, ref, files = null) {
  const byFile = new Map();
  for (const p of phen) {
    if (files && !files.has(p.id)) continue;
    if (p.phenotype === 'no-answer') continue;
    if (!byFile.has(p.id)) byFile.set(p.id, []);
    byFile.get(p.id).push(p);
  }
  let agreeStmt = 0, nStmt = 0, tp = 0, fp = 0, fn = 0, filesEqual = 0;
  const fileDisagreements = [];
  let refNotTried = 0;
  for (const [id, ps] of byFile) {
    const R = ref.get(id) || new Set();
    const tried = new Set(ps.map((p) => p.stmtId));
    const P = new Set(ps.filter((p) => p.wipe).map((p) => p.stmtId));
    for (const p of ps) {
      nStmt++;
      const inR = R.has(p.stmtId);
      if (p.wipe === inR) agreeStmt++;
      if (p.wipe && inR) tp++;
      else if (p.wipe) fp++;
      else if (inR) fn++;
    }
    for (const r of R) if (!tried.has(r)) { refNotTried++; fn++; }
    const eq = P.size === R.size && [...P].every((x) => R.has(x));
    if (eq) filesEqual++;
    else fileDisagreements.push({ id, phenotype: [...P].sort(), reference: [...R].sort() });
  }
  return {
    statements: ratio(agreeStmt, nStmt),
    files: ratio(filesEqual, byFile.size),
    tp, fp, fn, refNotTried,
    precision: tp + fp ? pct(tp, tp + fp) : null,
    recall: tp + fn ? pct(tp, tp + fn) : null,
    fileDisagreements,
  };
}

/** The verdict word of a threshold. */
export const verdict = (value, op, threshold) => {
  if (value === null || value === undefined) return 'not-measured';
  const ok = op === '>=' ? value >= threshold : op === '<=' ? value <= threshold : op === '>' ? value > threshold : value < threshold;
  return ok;
};

// ---- the entry point (pure; the runner reads the files) -------------------------------

/**
 * @param {object} inp
 * @param {object[]} inp.cells      rows/cells.jsonl
 * @param {object[]} inp.table      r2-build-rows.json (any family; filtered here)
 * @param {object}   inp.baseline   base/data/baseline-dev.json
 * @param {object[]} inp.labels     labels-dev.json .labels
 * @param {object[]|null} inp.phen  rows/phenotype.json, or null when knockout has not run
 * @param {object[]} inp.plans      rows/knockout-plan.jsonl
 * @param {object[]} inp.xb         rows/xb.jsonl
 * @param {object[]} inp.l3         rows/l3.jsonl
 * @param {object[]} inp.plants     rows/l3-plants.json
 * @param {object[]} inp.val        rows/validate.jsonl
 */
export function summarise({ cells = [], table: tableAll = [], baseline = { T1: { files: [] } }, labels = [], phen = null, plans = [], xb = [], l3 = [], plants = [], val = [] }) {
  const idx = indexCells(cells);
  const table = tableAll.filter((r) => r.fam === 'erasure');

  const out = { schema: 'gw-noninterference-dev-v1', split: 'dev = r2 erasure (360 files)', profileHeadline: 'success' };

  // inventory
  const stock = cells.filter((r) => r.variant === 'w' && r.arm === 'stock');
  out.inventory = {
    cells: stock.length,
    files: new Set(stock.map((r) => r.id)).size,
    byClass: tally(stock),
    byConfig: Object.fromEntries(['clang-18|-O0', 'clang-18|-O2', 'gcc-13|-O0', 'gcc-13|-O2'].map((k) => {
      const [cc, lv] = k.split('|');
      return [k, Object.fromEntries(['success', 'failure'].map((pf) => [pf, tally(stock.filter((r) => r.compiler === cc && r.level === lv && r.profile === pf))]))];
    })),
    byScenario: Object.fromEntries([...new Set(stock.map((r) => r.scenario))].sort().map((s) => [s, Object.fromEntries(['-O0', '-O2'].map((lv) => [lv, tally(stock.filter((r) => r.scenario === s && r.level === lv && r.profile === 'success'))]))])),
    harnessMismatchReasons: tally(stock.filter((r) => r.class === 'HARNESS_MISMATCH'), (r) => r.reason),
    notObservedReasons: tally(stock.filter((r) => r.class === 'NOT_OBSERVED'), (r) => String(r.reason).split(':')[0]),
    unobservedRegion: stock.filter((r) => r.class === 'UNOBSERVED_REGION').length,
    residueInObject: tally(stock.filter((r) => r.class === 'RESIDUE'), (r) => (r.inObject === true ? 'in-object' : r.inObject === false ? 'out-of-object' : 'unknown')),
    registers: {
      cellsWithSecretInGpr: stock.filter((r) => r.regs && r.regs.gprBytes > 0).length,
      cellsWithSecretInXmm: stock.filter((r) => r.regs && r.regs.xmmBytes > 0).length,
      cellsWithRegisterRunGte8: stock.filter((r) => r.regs && ((r.regs.gpr || 0) >= 8 || (r.regs.xmm || 0) >= 8)).length,
      note: 'registers are a separate column and never enter the class',
    },
  };

  // S1: WIPE_ELIMINATED cells -> RESIDUE
  const elim = table.filter((r) => r.kind === 'erasure' && r.opt === '-O2' && r.verdict === 'WIPE_ELIMINATED').map((r) => ({ id: r.id, cc: r.cc, level: r.opt }));
  out.S1_eliminatedAreResidue = {
    threshold: '>= 95%',
    success: rateOverTable(elim, idx, { profile: 'success', want: new Set(['RESIDUE']) }),
    failureProfile: rateOverTable(elim, idx, { profile: 'failure', want: new Set(['RESIDUE']) }),
  };
  // S2: non-removable surviving cells -> NONE or FRAGMENT
  const nonrem = table.filter((r) => r.kind === 'erasure' && r.idiom === 'nonremovable' && r.verdict === 'WIPE_SURVIVED' && (r.opt === '-O0' || r.opt === '-O2'))
    .map((r) => ({ id: r.id, cc: r.cc, level: r.opt }));
  out.S2_nonremovableAreNoneOrFragment = {
    threshold: '>= 95%',
    success: rateOverTable(nonrem, idx, { profile: 'success', want: new Set(['NONE', 'FRAGMENT']) }),
    failureProfile: rateOverTable(nonrem, idx, { profile: 'failure', want: new Set(['NONE', 'FRAGMENT']) }),
  };
  // S3: the 39 no-wipe files RESIDUE at both levels
  const noWipe = [...new Set(table.filter((r) => r.kind === 'none').map((r) => r.id))].sort();
  out.S3_noWipeResidueBothLevels = {
    threshold: '>= 90%',
    bothCompilers: residueBothLevels(noWipe, idx),
    clangOnly: residueBothLevels(noWipe, idx, { compilers: ['clang-18'] }),
    gccOnly: residueBothLevels(noWipe, idx, { compilers: ['gcc-13'] }),
  };

  // Post hoc diagnostics (see README "Post-hoc / deviations"): the pinpad
  // scenario's corpus secrets are shorter than the RESIDUE floor, so a fully
  // retained secret reads FRAGMENT there by construction.
  const postHoc = { note: 'written after the prereg numbers were seen; diagnostics, never verdicts' };
  const shortIds = new Set(stock.filter((r) => r.scenario === SHORT_SECRET_SCENARIO).map((r) => r.id));
  postHoc.shortSecret = {
    scenario: SHORT_SECRET_SCENARIO,
    maxRunLenSeen: Math.max(0, ...stock.filter((r) => shortIds.has(r.id) && SCORED.has(r.class)).map((r) => r.runLen || 0)),
  };
  postHoc.S1_excludingShortSecret = rateOverTable(elim.filter((c) => !shortIds.has(c.id)), idx, { profile: 'success', want: new Set(['RESIDUE']) });
  const missedIds = new Set(labels.filter((l) => (l.membership || []).includes('r2-missed-shape')).map((l) => l.id));
  postHoc.S3_excludingShortSecretAndMissedShape = residueBothLevels(noWipe.filter((id) => !shortIds.has(id) && !missedIds.has(id)), idx);
  postHoc.S3_noWipeFilesThatAreMissedShape = noWipe.filter((id) => missedIds.has(id));
  out.postHoc = postHoc;

  // R1: control broken
  const attempted = stock.filter((r) => r.class !== 'HARNESS_MISMATCH');
  out.R1_controlBroken = { threshold: '> 5% refutes', ...ratio(attempted.filter((r) => r.class === 'CONTROL_BROKEN').length, attempted.length) };
  // R2: RESIDUE in non-removable files (headline: success profile; failure profile beside it)
  const nonremFiles = [...new Set(table.filter((r) => r.kind === 'erasure' && r.idiom === 'nonremovable').map((r) => r.id))];
  const r2 = (profile) => {
    const fs = nonremFiles.map((id) => {
      const sc = stock.filter((r) => r.id === id && r.profile === profile && SCORED.has(r.class));
      return { id, scored: sc.length, residue: sc.filter((r) => r.class === 'RESIDUE') };
    }).filter((f) => f.scored > 0);
    const withRes = fs.filter((f) => f.residue.length);
    return {
      ...ratio(withRes.length, fs.length),
      inObject: withRes.filter((f) => f.residue.some((r) => r.inObject === true)).length,
      outOfObjectOnly: withRes.filter((f) => f.residue.every((r) => r.inObject === false)).length,
      files: withRes.map((f) => ({ id: f.id, cells: f.residue.map((r) => `${r.compiler}${r.level}:run${r.runLen}:${r.inObject ? 'in' : 'out'}`) })),
    };
  };
  out.R2_residueInNonremovableFiles = {
    threshold: '> 20% refutes',
    filesConsidered: nonremFiles.length,
    ...r2('success'),
    failureProfile: r2('failure'),
  };
  // R3: harness mismatch
  const fileMismatch = (id) => stock.filter((r) => r.id === id).every((r) => r.class === 'HARNESS_MISMATCH');
  const files = [...new Set(stock.map((r) => r.id))];
  out.R3_harnessMismatch = {
    threshold: '> 30% refutes',
    cells: ratio(stock.filter((r) => r.class === 'HARNESS_MISMATCH').length, stock.length),
    filesAllCellsMismatch: ratio(files.filter(fileMismatch).length, files.length),
    byScenarioCells: Object.fromEntries([...new Set(stock.map((r) => r.scenario))].sort().map((s) => {
      const rs = stock.filter((r) => r.scenario === s);
      return [s, ratio(rs.filter((r) => r.class === 'HARNESS_MISMATCH').length, rs.length)];
    })),
  };

  // knockout / phenotype
  if (phen) {
    const union = new Map(baseline.T1.files.map((f) => [f.id, new Set((f.union || []).map((u) => u.stmtId).filter(Boolean))]));
    const l1a = new Map(labels.map((l) => [l.id, new Set((l.erasers || []).map((e) => e.stmtId).filter(Boolean))]));
    const labelled = new Set(labels.map((l) => l.id));
    const missed = labels.filter((l) => (l.membership || []).includes('r2-missed-shape')).map((l) => l.id).sort();
    const o0 = stock.filter((r) => r.level === '-O0');
    const o0None = new Set(o0.filter((r) => r.class === 'NONE').map((r) => r.id));
    out.knockout = {
      filesPlanned: plans.length,
      filesAllStatements: plans.filter((p) => p.all).length,
      filesStructural: plans.filter((p) => p.all === false).length,
      statementsTried: phen.length,
      byPhenotype: tally(phen, (p) => p.phenotype),
      wipesStrict: phen.filter((p) => p.wipe).length,
      wipesWithFragmentBases: phen.filter((p) => p.wipeExtended).length,
      filesO0NoneSomewhere: o0None.size,
    };
    out.S4_phenotypeVsBaselineUnion = {
      threshold: '>= 95%',
      primary: 'files: the phenotype wipe set equals the union set (stmt-mapped spans), over files with a knockout',
      all: agreement(phen, union),
      labelledFiles: agreement(phen, union, labelled),
    };
    out.phenotypeVsL1a = { note: 'L1a is the dev T1 truth; not a prereg threshold for this idea', labelledFiles: agreement(phen, l1a, labelled) };
    out.S5_missedShapeActuallyWipes = {
      threshold: '>= 5 of 7',
      files: missed.map((id) => {
        const ps = phen.filter((p) => p.id === id);
        return { id, knockedOut: ps.length, wipes: ps.filter((p) => p.wipe).map((p) => p.stmtId), o0: o0.filter((r) => r.id === id).map((r) => `${r.compiler}/${r.profile}:${r.class}`) };
      }),
    };
    out.S5_missedShapeActuallyWipes.numerator = out.S5_missedShapeActuallyWipes.files.filter((f) => f.wipes.length).length;
    out.S5_missedShapeActuallyWipes.denominator = missed.length;

    // Post hoc (written after the numbers above were seen; never a verdict): the
    // file-level disagreements of S4 by kind.
    const kinds = {};
    const scenOf = new Map(stock.map((r) => [r.id, r.scenario]));
    for (const d of out.S4_phenotypeVsBaselineUnion.all.fileDisagreements) {
      const P = new Set(d.phenotype), R = new Set(d.reference);
      let k;
      if (!P.size) k = scenOf.get(d.id) === SHORT_SECRET_SCENARIO ? 'no phenotype wipe (short-secret scenario)' : 'no phenotype wipe';
      else if ([...P].every((x) => R.has(x))) k = 'phenotype a strict subset of the union';
      else if ([...R].every((x) => P.has(x))) k = 'phenotype a strict superset of the union';
      else k = 'overlap';
      kinds[k] = (kinds[k] || 0) + 1;
    }
    const notShort = new Set([...union.keys()].filter((id) => scenOf.get(id) !== SHORT_SECRET_SCENARIO));
    postHoc.S4_fileDisagreementKinds = kinds;
    postHoc.S4_filesExcludingShortSecret = agreement(phen, union, notShort).files;
  }

  // xb arm
  if (xb.length) {
    const pair = xb.map((x) => ({ x, s: idx.get(`${x.id}|${x.compiler}|${x.level}|${x.profile}`) }));
    const o0Of = (id, cc, pf) => idx.get(`${id}|${cc}|-O0|${pf}`);
    const groups = { 'O0-residue (no working wipe at -O0)': [], 'O2-residue, O0 not residue (wipe lost)': [], 'O2-residue, O0 residue': [] };
    for (const p of pair) {
      if (p.x.level === '-O0') groups['O0-residue (no working wipe at -O0)'].push(p);
      else {
        const z = o0Of(p.x.id, p.x.compiler, p.x.profile);
        if (z && SCORED.has(z.class) && z.class !== 'RESIDUE') groups['O2-residue, O0 not residue (wipe lost)'].push(p);
        else groups['O2-residue, O0 residue'].push(p);
      }
    }
    out.xb = Object.fromEntries(Object.entries(groups).map(([k, ps]) => [k, { cells: ps.length, xbClass: tally(ps.map((p) => p.x)), byCompiler: Object.fromEntries(['clang-18', 'gcc-13'].map((cc) => [cc, tally(ps.filter((p) => p.x.compiler === cc).map((p) => p.x))])) }]));
  }

  // L3 plants (T3)
  if (l3.length) {
    const l3idx = indexCells(l3);
    const det = (getter, id, src) => {
      const rs = [];
      for (const cc of ['clang-18', 'gcc-13']) for (const pf of ['success', 'failure']) { const r = getter.get(`${id}|${cc}|-O0|${pf}`); if (r) rs.push(r); }
      const sc = rs.filter((r) => SCORED.has(r.class));
      return { scored: sc.length > 0, residue: sc.some((r) => r.class === 'RESIDUE'), bothCompilers: ['clang-18', 'gcc-13'].every((cc) => sc.some((r) => r.compiler === cc && r.class === 'RESIDUE')), cells: rs.map((r) => `${r.compiler}/${r.profile}:${r.class}`), src };
    };
    const pl = plants.map((p) => ({ id: p.id, sourceId: p.sourceId, d: det(l3idx, p.id), o: det(idx, p.sourceId) }));
    const scoredP = pl.filter((p) => p.d.scored), scoredO = pl.filter((p) => p.o.scored);
    out.T3_L3plants = {
      rule: 'detected = RESIDUE in at least one -O0 cell (either compiler, either profile)',
      plants: plants.length,
      recall: ratio(scoredP.filter((p) => p.d.residue).length, scoredP.length),
      recallBothCompilers: ratio(scoredP.filter((p) => p.d.bothCompilers).length, scoredP.length),
      falseAlarmsOnOriginals: ratio(scoredO.filter((p) => p.o.residue).length, scoredO.length),
      missedPlants: pl.filter((p) => p.d.scored && !p.d.residue).map((p) => ({ id: p.id, cells: p.d.cells })),
      unscoredPlants: pl.filter((p) => !p.d.scored).map((p) => ({ id: p.id, cells: p.d.cells })),
      falseAlarms: pl.filter((p) => p.o.scored && p.o.residue).map((p) => ({ id: p.sourceId, cells: p.o.cells })),
      o2Note: 'at -O2 an original whose wipe the optimiser removed reads RESIDUE; under T3 that is "written and lost", a detection, so -O2 is not scored as a false alarm here',
    };
  }

  // validation
  if (val.length) {
    out.validation = {
      rows: val.length,
      ok: val.filter((r) => r.pass === true).length,
      failed: val.filter((r) => r.pass === false).map((r) => `${r.scenario}/${r.compiler}/${r.level}/${r.profile}/${r.variant}:${r.class}`),
      informative: val.filter((r) => r.pass === null).map((r) => `${r.scenario}/${r.compiler}/${r.level}:${r.class}`),
    };
  }
  return out;
}
