/**
 * The arms of the T4 ranking, as feature vectors or fixed scores. Pure.
 *
 *   A0    the name-table pick, READ from base/data/baseline-dev.json (T4 a0Rule);
 *         nothing of base/baseline is imported
 *   A1    vocabulary classifier (idea 8a): lexical token sets (lexical.mjs), a
 *         vocabulary learned from the training folds, conditional logit
 *   A1nc  A1 without the callee-name tokens
 *   A2    structure only, no identifier read: role, type class, size, inflow and
 *         outflow through calls by callee class and parameter kind, returned /
 *         written to an out parameter; conditional logit on the training folds
 *   A2r   a fixed structural score with no learning (secondary; its weights were
 *         chosen by the author with the dev scenarios in view, so it is NOT a
 *         held-out estimate of anything)
 *   A3    idea 4's upper bound: the true secret is taken as declared (top-1 by
 *         construction) and the remaining candidates are ranked by one-step copy
 *         edges out of it; scored against L4's derived objects
 *
 * Post-hoc, added after the first dev run and labelled so everywhere:
 *   A2nx  A2 without the extern / library distinction (see STRUCT_COLUMNS_NX)
 *   A3x   A3 over every local and parameter (the prereg unit holds no derived object)
 */
import { structFacts, copyEdgesFrom } from './ast-flow.mjs';

/** A2's columns, in order. Indicators are 0/1; log2Bytes and log2Uses are numeric. */
export const STRUCT_COLUMNS = Object.freeze([
  'local', 'param', 'isArray', 'isRecord', 'isPointer', 'elemByte', 'constPointee', 'hasSize', 'log2Bytes',
  'inExtOut', 'inLibOut', 'inDefOut', 'outExtIn', 'outLibIn', 'outDefIn', 'passedInd',
  'inCallRet', 'returned', 'toOutParam', 'isOutParam', 'upstreamOfLocal', 'downstreamOfLocal',
  'local*inExtOut', 'local*outExtIn', 'param*inExtOut', 'param*outExtIn', 'inExtOut*outExtIn',
  'log2Uses',
]);

const ind = (x) => (x > 0 ? 1 : 0);

/** One candidate's A2 row (dense, STRUCT_COLUMNS order). */
export function structRow(f) {
  const local = f.role === 'local' ? 1 : 0, param = f.role === 'param' ? 1 : 0;
  const v = {
    local, param, isArray: f.isArray, isRecord: f.isRecord, isPointer: f.isPointer, elemByte: f.elemByte, constPointee: f.constPointee,
    hasSize: f.bytes ? 1 : 0, log2Bytes: f.bytes ? Math.log2(f.bytes) : 0,
    inExtOut: ind(f.inExtOut), inLibOut: ind(f.inLibOut), inDefOut: ind(f.inDefOut),
    outExtIn: ind(f.outExtIn), outLibIn: ind(f.outLibIn), outDefIn: ind(f.outDefIn), passedInd: ind(f.passedInd),
    inCallRet: f.inCallRet, returned: f.returned, toOutParam: f.toOutParam, isOutParam: f.isOutParam,
    upstreamOfLocal: f.upstreamOfLocal, downstreamOfLocal: f.downstreamOfLocal,
    'local*inExtOut': local * ind(f.inExtOut), 'local*outExtIn': local * ind(f.outExtIn),
    'param*inExtOut': param * ind(f.inExtOut), 'param*outExtIn': param * ind(f.outExtIn),
    'inExtOut*outExtIn': ind(f.inExtOut) * ind(f.outExtIn),
    log2Uses: Math.log2(1 + (f.uses || 0)),
  };
  return STRUCT_COLUMNS.map((k) => v[k]);
}

/**
 * A2nx (post-hoc ablation, not a prereg arm): A2 with the extern / library
 * distinction removed. Every bodiless callee is one class, so nothing tells
 * a function the file declares itself from one a header declares. L4 is
 * defined through the file's own externs; this arm shows how much A2 leans on
 * that.
 */
export const STRUCT_COLUMNS_NX = Object.freeze([
  'local', 'param', 'isArray', 'isRecord', 'isPointer', 'elemByte', 'constPointee', 'hasSize', 'log2Bytes',
  'inBodilessOut', 'inDefOut', 'outBodilessIn', 'outDefIn', 'passedInd',
  'inCallRet', 'returned', 'toOutParam', 'isOutParam', 'upstreamOfLocal', 'downstreamOfLocal',
  'local*inBodilessOut', 'local*outBodilessIn', 'param*inBodilessOut', 'param*outBodilessIn', 'inBodilessOut*outBodilessIn',
  'log2Uses',
]);
export function structRowNx(f) {
  const local = f.role === 'local' ? 1 : 0, param = f.role === 'param' ? 1 : 0;
  const bin = ind(f.inExtOut + f.inLibOut), bout = ind(f.outExtIn + f.outLibIn);
  const v = {
    local, param, isArray: f.isArray, isRecord: f.isRecord, isPointer: f.isPointer, elemByte: f.elemByte, constPointee: f.constPointee,
    hasSize: f.bytes ? 1 : 0, log2Bytes: f.bytes ? Math.log2(f.bytes) : 0,
    inBodilessOut: bin, inDefOut: ind(f.inDefOut), outBodilessIn: bout, outDefIn: ind(f.outDefIn), passedInd: ind(f.passedInd),
    inCallRet: f.inCallRet, returned: f.returned, toOutParam: f.toOutParamBodiless, isOutParam: f.isOutParam,
    upstreamOfLocal: f.upstreamOfLocal, downstreamOfLocal: f.downstreamOfLocal,
    'local*inBodilessOut': local * bin, 'local*outBodilessIn': local * bout,
    'param*inBodilessOut': param * bin, 'param*outBodilessIn': param * bout,
    'inBodilessOut*outBodilessIn': bin * bout,
    log2Uses: Math.log2(1 + (f.uses || 0)),
  };
  return STRUCT_COLUMNS_NX.map((k) => v[k]);
}

/** A2r: the fixed structural score (see header for what it is not). */
export const A2R_WEIGHTS = Object.freeze({ outExtIn: 4, inExtOut: 2, local: 1, returned: -4, toOutParam: -4, downstreamOfLocal: -2 });
export function a2rScore(f) {
  const r = structRow(f);
  const col = (k) => r[STRUCT_COLUMNS.indexOf(k)];
  return Object.entries(A2R_WEIGHTS).reduce((s, [k, w]) => s + w * col(k), 0);
}

/** Candidates of a summary, in declaration order, with their structural facts. */
export function candidatesOf(summary) {
  const facts = structFacts(summary);
  return summary.objects.filter((o) => o.candidate).sort((a, b) => a.declOffset - b.declOffset)
    .map((o) => ({ id: o.id, name: o.name, role: o.role, declOffset: o.declOffset, declLine: o.declLine, obj: o, facts: facts[o.id] }));
}

/**
 * A3 for one file: the declared object is `declaredId`; the other candidates
 * get score 2 (assignment / initialiser / library call from it), 1 (another
 * call from it) or 0.
 */
export function a3Scores(summary, declaredId) {
  const e = copyEdgesFrom(summary, declaredId);
  return candidatesOf(summary).filter((c) => c.id !== declaredId).map((c) => ({ id: c.id, declOffset: c.declOffset, score: e.get(c.id) || 0 }));
}

/** A3x (post-hoc): A3 over every local and parameter, not only the prereg unit. */
export function a3ScoresAll(summary, declaredId) {
  const e = copyEdgesFrom(summary, declaredId);
  return summary.objects.filter((o) => o.id !== declaredId).sort((a, b) => a.declOffset - b.declOffset)
    .map((o) => ({ id: o.id, declOffset: o.declOffset, score: e.get(o.id) || 0 }));
}
