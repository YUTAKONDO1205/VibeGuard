/**
 * From the plugin's facts to candidate rows. Pure.
 *
 *   joinLines(stock, lined)   the stock build decides; the -gline-tables-only
 *                             build (with value names kept) only lends each access
 *                             its line/column and each object its name. Every other
 *                             field must agree between the two, or the access is
 *                             reported in `mismatches` and gets no line.
 *   stmtAt(stmtRec, src, line, col)   the base stmt-v1 statement an access lies in
 *   rowsOf(rec, ctx)          one row per candidate (stores of one object on one
 *                             line merged into one store-set row)
 *   applyValueFilter(rows)    the value-constant filter: valueConst === true
 */
import { finalWrites } from './rule.mjs';

export const ROW_SCHEMA = 'final-store-row-v1';

/** Fields that must be equal between the stock and the line build. */
export const SKELETON = Object.freeze(['op', 'kind', 'read', 'write', 'unknown', 'lo', 'hi', 'valueConst', 'prov',
  'calleeDefinedInTU', 'summary', 'volatile', 'mayAlias', 'reachable', 'args', 'after', 'must', 'resultUsed']);

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * @returns {{rec, mismatches: string[]}}  rec = the stock record with line, col and names from `lined`
 */
export function joinLines(stock, lined) {
  const mismatches = [];
  const rec = JSON.parse(JSON.stringify(stock));
  const lf = new Map((lined && lined.functions ? lined.functions : []).map((f) => [f.name, f]));
  for (const f of rec.functions || []) {
    const g = lf.get(f.name);
    if (!g) { mismatches.push(`${f.name}: absent from the line build`); for (const o of f.objects) for (const a of o.accesses) { a.line = null; a.col = null; } continue; }
    if (g.objects.length !== f.objects.length) mismatches.push(`${f.name}: ${f.objects.length} objects vs ${g.objects.length}`);
    for (const o of f.objects) {
      const p = g.objects[o.idx];
      const objOk = p && p.bytes === o.bytes && p.escaped === o.escaped && p.accesses.length === o.accesses.length;
      if (!objOk) mismatches.push(`${f.name}#${o.idx}: object differs`);
      o.name = p && objOk ? p.name : null;
      for (const a of o.accesses) {
        const b = objOk ? p.accesses[a.i] : null;
        const ok = b && SKELETON.every((k) => same(a[k], b[k]));
        if (b && !ok) mismatches.push(`${f.name}#${o.idx}.${a.i}: access differs`);
        a.line = ok ? b.line : null;
        a.col = ok ? b.col : null;
      }
    }
  }
  return { rec, mismatches };
}

/** Byte offset of the start of each line (1-based line k starts at starts[k-1]). */
export function lineStarts(src) {
  const buf = Buffer.isBuffer(src) ? src : Buffer.from(String(src), 'utf8');
  const out = [0];
  for (let i = 0; i < buf.length; i++) if (buf[i] === 0x0a) out.push(i + 1);
  return out;
}

/**
 * The statement an access at (line, col) lies in. Columns are clang's (1-based
 * bytes). By offset when the column is known and falls inside a statement (the
 * deepest one), else by line (the deepest statements whose line range holds it).
 * @returns {{stmtId: string|null, via: 'offset'|'line'|null, alt: string[]}}
 */
export function stmtAt(stmtRec, src, line, col, starts = null) {
  const none = { stmtId: null, via: null, alt: [] };
  if (!stmtRec || !Array.isArray(stmtRec.stmts) || !Number.isInteger(line)) return none;
  const st = starts || lineStarts(src);
  const deepest = (list) => {
    if (!list.length) return [];
    const d = Math.max(...list.map((s) => s.depth));
    const at = list.filter((s) => s.depth === d);
    const w = Math.min(...at.map((s) => s.endOffset - s.beginOffset));
    return at.filter((s) => s.endOffset - s.beginOffset === w);
  };
  if (Number.isInteger(col) && col > 0 && line >= 1 && line <= st.length) {
    const off = st[line - 1] + col - 1;
    const inside = stmtRec.stmts.filter((s) => s.beginOffset <= off && off < s.endOffset);
    const d = deepest(inside);
    if (d.length) return { stmtId: d[0].id, via: 'offset', alt: d.slice(1).map((s) => s.id) };
  }
  const onLine = stmtRec.stmts.filter((s) => s.beginLine <= line && line <= s.endLine);
  const d = deepest(onLine);
  if (d.length) return { stmtId: d[0].id, via: 'line', alt: d.slice(1).map((s) => s.id) };
  return none;
}

/** The ids of a statement and all its ancestors (parentId chain). */
export function ancestry(stmtRec, id) {
  const by = new Map((stmtRec && stmtRec.stmts ? stmtRec.stmts : []).map((s) => [s.id, s]));
  const out = [];
  let cur = by.get(id);
  const seen = new Set();
  while (cur && !seen.has(cur.id)) { out.push(cur.id); seen.add(cur.id); cur = cur.parentId ? by.get(cur.parentId) : null; }
  return out;
}

/**
 * Candidate rows of one compiled file.
 * @param {object} rec      a joined facts record
 * @param {{file, fn, src?, stmts?, trailing?}} ctx
 */
export function rowsOf(rec, { file, fn, src = null, stmts = null, trailing = true } = {}) {
  const starts = src ? lineStarts(src) : null;
  const rows = [];
  for (const f of rec.functions || []) {
    if (fn && f.name !== fn) continue;
    for (const o of f.objects) {
      const cands = finalWrites(o, { trailing });
      const byKey = new Map();
      for (const c of cands) {
        const a = o.accesses[c.i];
        const at = src && stmts ? stmtAt(stmts, src, a.line, a.col, starts) : { stmtId: null, via: null, alt: [] };
        const row = {
          schema: ROW_SCHEMA, file, fn: f.name,
          object: o.name != null ? o.name : `#${o.idx}`, objectIdx: o.idx, bytes: o.bytes,
          kind: a.kind, line: a.line, col: a.col,
          coverageBytes: a.lo != null && a.hi != null ? a.hi - a.lo : null,
          valueConst: a.valueConst === true, calleeDefinedInTU: a.calleeDefinedInTU,
          rule: c.rule, op: a.op, summary: a.summary, volatile: a.volatile === true,
          unknown: a.unknown === true, resultUsed: a.resultUsed == null ? null : a.resultUsed === true,
          escaped: o.escaped === true, accesses: [a.i],
          stmtId: at.stmtId, stmtVia: at.via, stmtAlt: at.alt,
        };
        const ranges = a.lo != null && a.hi != null ? [[a.lo, a.hi]] : null;
        if (a.kind === 'store-set') {
          const key = `${o.idx}|${a.line}|${at.stmtId}`;
          const prev = byKey.get(key);
          if (prev) {
            prev.accesses.push(a.i);
            prev.valueConst = prev.valueConst && row.valueConst;
            prev.volatile = prev.volatile || row.volatile;
            if (prev._ranges && ranges) prev._ranges.push(...ranges); else prev._ranges = null;
            if (RULE_ORDER[c.rule] < RULE_ORDER[prev.rule]) prev.rule = c.rule;
            continue;
          }
          row._ranges = ranges;
          byKey.set(key, row);
        }
        rows.push(row);
      }
    }
  }
  for (const r of rows) {
    if (r.kind === 'store-set') r.coverageBytes = r._ranges ? unionBytes(r._ranges) : null;
    delete r._ranges;
  }
  return rows;
}

const RULE_ORDER = { strict: 0, 'before-trailing-calls': 1, 'trailing-call': 2 };

/** Bytes covered by a set of half-open ranges. */
export function unionBytes(ranges) {
  const s = [...ranges].sort((a, b) => a[0] - b[0]);
  let total = 0, cur = null;
  for (const [a, b] of s) {
    if (!cur || a > cur[1]) { if (cur) total += cur[1] - cur[0]; cur = [a, b]; }
    else cur[1] = Math.max(cur[1], b);
  }
  if (cur) total += cur[1] - cur[0];
  return total;
}

export const applyValueFilter = (rows) => rows.filter((r) => r.valueConst === true);
