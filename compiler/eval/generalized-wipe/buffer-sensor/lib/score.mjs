/**
 * Scoring of the buffer-sensor rows against the study's dev labels. Pure: the
 * runner (run-score.mjs) reads the files and passes the parsed objects in.
 *
 * The labels are read, never produced here:
 *   - labels/data/labels-dev.json   frozen L1a erasers of 161 r2 files (the
 *                                   object each eraser overwrites, by name)
 *   - base/data/baseline-dev.json   T2 verdict rows (verdictOf over the tracked
 *                                   pipeline's spans) and the T1 union spans
 * The join from a sensed object to a label is by the object's source name,
 * which the plugin copied from the IR into the census. That join is scoring,
 * not detection: no decision of the sensor reads a name.
 */

/** The (id) of the -O2 clang cells verdictOf reads as removable-lost. */
export function lostCells(t2rows, { compiler = 'clang-18', level = '-O2' } = {}) {
  return t2rows.filter((r) => r.cc === compiler && r.opt === level && r.idiom === 'removable' && r.verdict === 'WIPE_ELIMINATED').map((r) => r.id).sort();
}

/** Identifier tokens of a C text (no keywords removed; a token is [A-Za-z_][A-Za-z0-9_]*). */
export function identifiers(text) {
  return new Set(String(text).match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []);
}

/**
 * Per delta-positive object, is it the object of a wipe?
 *   'label'  : labelled file; wipe iff its name is the object of an L1a eraser
 *   'union'  : unlabelled file; wipe iff its name is an identifier in the text
 *              of one of the file's T1 union spans (the spelling table's spans,
 *              read from baseline-dev.json - used to score, never to detect)
 * -> [{id, object, name, delta, judgedBy, wipe}]
 */
export function judgeDeltaObjects(rows, { labelsById, unionTextById }) {
  const out = [];
  for (const r of rows) {
    if (!(r.delta > 0)) continue;
    const lab = labelsById.get(r.id);
    if (lab) {
      const objs = new Set(lab.erasers.filter((e) => !e.inactiveBranch).map((e) => e.object));
      out.push({ id: r.id, object: r.object, name: r.name, delta: r.delta, judgedBy: 'label', wipe: !!r.name && objs.has(r.name) });
    } else {
      const texts = unionTextById.get(r.id) ?? [];
      const wipe = !!r.name && texts.some((t) => identifiers(t).has(r.name));
      out.push({ id: r.id, object: r.object, name: r.name, delta: r.delta, judgedBy: 'union', wipe });
    }
  }
  return out;
}

/** Non-wipe delta objects per 10 files: {nonWipe, files, per10}. */
export function per10(judged, files) {
  const nonWipe = judged.filter((j) => !j.wipe).length;
  return { nonWipe, files, per10: files ? Math.round((nonWipe / files) * 10 * 1000) / 1000 : null };
}

/** Of the cells in `ids`, how many records have a delta-positive object: {num, den, ids missed}. */
export function cellsWithDelta(ids, fileByKey, level = '-O2') {
  const missed = [];
  let num = 0;
  for (const id of ids) {
    const f = fileByKey.get(`${id}\t${level}`);
    if (f && f.deltaObjects > 0) num++;
    else missed.push(id);
  }
  return { num, den: ids.length, missed };
}

/**
 * The T2 cross-tab at one level: verdictOf x (a delta-positive object in the file).
 * -> {"<idiom> <verdict> delta|nodelta": n}
 */
export function crossTab(t2rows, fileByKey, { compiler = 'clang-18', level = '-O2' } = {}) {
  const out = {};
  for (const r of t2rows) {
    if (r.cc !== compiler || r.opt !== level) continue;
    const f = fileByKey.get(`${r.id}\t${level}`);
    const k = `${r.idiom} ${r.verdict} ${f ? (f.deltaObjects > 0 ? 'delta' : 'nodelta') : 'norecord'}`;
    out[k] = (out[k] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(out).sort());
}

/** For labelled lost cells: is the delta on the object an eraser overwrites? -> {num, den, off: [ids]} */
export function deltaOnErased(ids, rows, labelsById, level = '-O2') {
  let num = 0, den = 0;
  const off = [];
  for (const id of ids) {
    const lab = labelsById.get(id);
    if (!lab) continue;
    den++;
    const objs = new Set(lab.erasers.map((e) => e.object));
    const hit = rows.some((r) => r.id === id && r.level === level && r.delta > 0 && objs.has(r.name));
    if (hit) num++; else off.push(id);
  }
  return { num, den, off };
}

/** A threshold verdict object for the report. */
export function verdict(criterion, threshold, num, den, pass) {
  return { criterion, threshold, numerator: num, denominator: den, value: den ? `${num}/${den} = ${(100 * num / den).toFixed(1)}%` : `${num}/${den}`, verdict: pass ? 'pass' : 'fail' };
}
