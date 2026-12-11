/**
 * Idea 8b's inputs: structural features of ONE as-written x86-64 listing of the
 * target function (AT&T syntax, the text bodyOf() returns). Pure.
 *
 * What is counted is instruction classes and operand shapes: calls, returns,
 * jumps, labels, the frame size, stores and loads on the stack, vector stores,
 * string-store instructions. No call target is compared with anything (targets
 * are only counted as distinct strings), and no immediate value is tested.
 * There is no with/without difference anywhere in this file.
 */

export const ASM_COLUMNS = Object.freeze([
  'log2Insn', 'nCall', 'nCallPlt', 'nCallOther', 'nDistinctTargets', 'nRet', 'nJcc', 'nJmp', 'nLabel',
  'log2Frame', 'nStackStore', 'nImmStackStore', 'nVecStackStore', 'nStrStore', 'nStackLoad', 'canary',
  'nPush', 'storesAfterLastCall', 'insnAfterLastCall', 'fracStackStore',
]);

const STACK_MEM = /(^|[^%\w])-?(0x[0-9a-f]+|\d+)?\(%(rsp|rbp)(,[^)]*)?\)\s*$/i;
const STACK_MEM_ANY = /\(%(rsp|rbp)(,[^)]*)?\)/i;

/** Split an AT&T operand list at top-level commas. */
export function splitOperands(s) {
  const out = [];
  let depth = 0, cur = '';
  for (const ch of String(s || '')) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Parse body text into {labels, insns: [{op, operands}]}. */
export function parseBody(body) {
  const insns = [];
  let labels = 0;
  for (const raw of String(body || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (/^[\w.$@]+:$/.test(line)) { labels++; continue; }
    if (line.startsWith('.')) continue; // a directive bodyOf kept
    const m = /^(\S+)\s*(.*)$/.exec(line);
    let op = m[1], rest = m[2];
    if (/^(rep|repz|repnz|repe|repne|lock)$/.test(op)) { const m2 = /^(\S+)\s*(.*)$/.exec(rest); op = `${op} ${m2 ? m2[1] : ''}`.trim(); rest = m2 ? m2[2] : ''; }
    insns.push({ op, operands: splitOperands(rest) });
  }
  return { labels, insns };
}

const isCall = (op) => /^call[a-z]?$/.test(op);
const isRet = (op) => /^ret[a-z]?$/.test(op);
const isMov = (op) => /^v?mov/.test(op);

/** The feature row (ASM_COLUMNS order) of one body. */
export function asmFeatures(body) {
  const { labels, insns } = parseBody(body);
  const f = Object.fromEntries(ASM_COLUMNS.map((k) => [k, 0]));
  const targets = new Set();
  let lastCall = -1;
  insns.forEach((x, k) => { if (isCall(x.op)) lastCall = k; });
  insns.forEach((x, k) => {
    const ops = x.operands;
    const dst = ops[ops.length - 1] || '';
    const src = ops.length > 1 ? ops[0] : '';
    if (isCall(x.op)) {
      f.nCall++;
      const t = ops[0] || '';
      targets.add(t);
      if (/@PLT$/.test(t)) f.nCallPlt++; else f.nCallOther++;
    } else if (isRet(x.op)) f.nRet++;
    else if (x.op === 'jmp' || x.op === 'jmpq') f.nJmp++;
    else if (/^j[a-z]+$/.test(x.op)) f.nJcc++;
    if (/^sub[a-z]?$/.test(x.op) && /^%rsp$/.test(dst) && /^\$\d+$/.test(src)) f.log2Frame = Math.max(f.log2Frame, Math.log2(1 + Number(src.slice(1))));
    if (/^push/.test(x.op)) f.nPush++;
    if (/%fs:(40|0x28)\b/.test(ops.join(','))) f.canary = 1;
    if (/^rep\w* stos/.test(x.op)) f.nStrStore++;
    if (isMov(x.op) && ops.length === 2) {
      if (STACK_MEM.test(dst)) {
        f.nStackStore++;
        if (src.startsWith('$')) f.nImmStackStore++;
        if (/^%[xyz]mm/.test(src)) f.nVecStackStore++;
        if (k > lastCall && lastCall >= 0) f.storesAfterLastCall++;
      } else if (STACK_MEM_ANY.test(src) && dst.startsWith('%')) f.nStackLoad++;
    }
  });
  f.nDistinctTargets = targets.size;
  f.nLabel = labels;
  f.log2Insn = Math.log2(1 + insns.length);
  f.insnAfterLastCall = lastCall >= 0 ? insns.length - 1 - lastCall : 0;
  f.fracStackStore = insns.length ? f.nStackStore / insns.length : 0;
  return ASM_COLUMNS.map((k) => f[k]);
}
