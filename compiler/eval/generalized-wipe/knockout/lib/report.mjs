/**
 * Dev scoring of the knockout lane against prereg.json's thresholds. Pure:
 * every input is passed in already parsed.
 *
 * Reproduction set: built by baseline/run-repro-set.mjs (the only code of this
 * lane that reads the spelling table's own span list in base/data/baseline-dev.json;
 * baseline/ is exempt from the fence) and read here from data/repro-set-dev.json
 * as neutral rows {id, index, begin, end, match, stmtId, source}.
 *
 * Candidates: a statement whose class is NULLIFIED at -O2 on at least one
 * vendor (the headline; per-vendor and both-vendor counts beside it) and whose
 * filter F holds. A candidate is judged "wipe" when its byte range equals,
 * contains or lies inside the range of a wipe statement of the file (the
 * frozen L1a erasers on the 161 labelled files; the baseline union spans on the
 * other erasure files; none on authz / configguard files). The strict variant
 * (equal range only) is reported beside it.
 */

export const COMPILERS = Object.freeze(['clang-18', 'gcc-13']);

/** [begin, end) of a stmt-v1 id "<b>-<e>" or "<b>-<e>~k". */
export function rangeOfId(stmtId) {
  const m = /^(\d+)-(\d+)(?:~\d+)?$/.exec(String(stmtId));
  if (!m) throw new Error(`not a statement id: ${stmtId}`);
  return [Number(m[1]), Number(m[2])];
}

export const nests = ([b, e], [B, E]) => (b <= B && E <= e) || (B <= b && e <= E);
export const sameRange = ([b, e], [B, E]) => b === B && e === E;

/** Per (id, stmtId) unit: {class: {clang-18, gcc-13}, filterF, kind} from ko-v1 rows (the -O2 rows carry the class). */
export function unitsFromRows(rows) {
  const units = new Map();
  for (const r of rows) {
    if (!r.stmtId || r.level !== '-O2') continue;
    const k = `${r.id}|${r.stmtId}`;
    if (!units.has(k)) units.set(k, { id: r.id, stmtId: r.stmtId, kind: r.kind, filterF: r.filterF, class: {} });
    units.get(k).class[r.compiler] = r.class;
  }
  return units;
}

/** Score the reproduction set against the knockout units. */
export function reproduce(set, units) {
  const misses = [];
  let hit = 0;
  for (const s of set) {
    const u = s.stmtId ? units.get(`${s.id}|${s.stmtId}`) : null;
    const cls = u ? u.class : null;
    const ok = !!cls && COMPILERS.every((cc) => cls[cc] === 'NULLIFIED');
    if (ok) { hit++; continue; }
    misses.push({
      id: s.id, index: s.index, span: [s.begin, s.end], stmtId: s.stmtId, match: s.match, source: s.source,
      classes: cls,
      reason: !s.stmtId ? `span does not equal a statement (${s.match})` : !u ? 'statement has no knockout row' : `class ${COMPILERS.map((cc) => `${cc}=${cls[cc]}`).join(' ')}`,
    });
  }
  return { numerator: hit, denominator: set.length, fraction: set.length ? hit / set.length : null, misses };
}

/** Wipe ranges per file: labels (161 files), the baseline union (other erasure files), none (other families). */
export function wipeRanges({ labels, t1Files, fams }) {
  const out = new Map();
  for (const l of labels) out.set(l.id, { source: 'labels', ranges: l.erasers.filter((e) => e.stmtId).map((e) => rangeOfId(e.stmtId)) });
  for (const f of t1Files) if (!out.has(f.id)) out.set(f.id, { source: 'baseline-union', ranges: (f.union || []).map((s) => [s.begin, s.end]) });
  for (const [id, fam] of fams) if (!out.has(id)) out.set(id, { source: fam === 'erasure' ? 'baseline-union' : 'negative-family', ranges: [] });
  return out;
}

const candidateRule = {
  either: (c) => COMPILERS.some((cc) => c[cc] === 'NULLIFIED'),
  both: (c) => COMPILERS.every((cc) => c[cc] === 'NULLIFIED'),
  'clang-18': (c) => c['clang-18'] === 'NULLIFIED',
  'gcc-13': (c) => c['gcc-13'] === 'NULLIFIED',
};

/**
 * Candidates and their judgement, per stratum.
 * @param strata  Map name -> [file ids]
 */
export function candidateStats({ units, wipe, strata, rule = 'either', requireF = true }) {
  const pick = candidateRule[rule];
  const perFile = new Map();
  for (const u of units.values()) {
    if (!pick(u.class)) continue;
    if (requireF && u.filterF !== true) continue;
    const w = wipe.get(u.id) || { ranges: [] };
    const r = rangeOfId(u.stmtId);
    const isWipe = w.ranges.some((x) => nests(r, x));
    const isWipeStrict = w.ranges.some((x) => sameRange(r, x));
    if (!perFile.has(u.id)) perFile.set(u.id, []);
    perFile.get(u.id).push({ stmtId: u.stmtId, kind: u.kind, class: u.class, isWipe, isWipeStrict });
  }
  const out = {};
  for (const [name, ids] of strata) {
    let cand = 0, nonWipe = 0, nonWipeStrict = 0, filesWithNonWipe = 0;
    for (const id of ids) {
      const c = perFile.get(id) || [];
      cand += c.length;
      const nw = c.filter((x) => !x.isWipe).length;
      nonWipe += nw;
      nonWipeStrict += c.filter((x) => !x.isWipeStrict).length;
      if (nw) filesWithNonWipe++;
    }
    out[name] = { files: ids.length, candidates: cand, nonWipe, nonWipePerFile: ids.length ? nonWipe / ids.length : null,
      nonWipeStrict, nonWipeStrictPerFile: ids.length ? nonWipeStrict / ids.length : null, filesWithNonWipe };
  }
  return { rule, requireF, strata: out, perFile };
}

/** Verdict of a rate against a success bound (<=) and a refute bound (>). */
export function rateVerdict(value, success, refute) {
  if (value === null || value === undefined) return 'not-measured';
  if (value <= success) return 'pass';
  if (value > refute) return 'fail';
  return 'no-verdict';
}

/** Verdict of a fraction against a success bound (>=) and a refute bound (<). */
export function fractionVerdict(value, success, refute) {
  if (value === null || value === undefined) return 'not-measured';
  if (value >= success) return 'pass';
  if (value < refute) return 'fail';
  return 'no-verdict';
}
