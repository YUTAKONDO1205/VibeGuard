/**
 * The reproduction set of prereg.json experiments["idea1-knockout"].success:
 * "the tracked removable WIPE_ELIMINATED spans at -O2 on both vendors".
 *
 * This file is in the lane's baseline/ directory because it reads the spelling
 * table's own span list (field `wipeSpans` of base/data/baseline-dev.json
 * T1.files[]), which the prereg fence allows only in a baseline/ directory.
 * Nothing in the detector (run-knockout.mjs, lib/) imports it; run-report.mjs
 * reads its output, data/repro-set-dev.json, which uses neutral field names.
 *
 * Definition: every wipeSpans span of an r2 erasure file whose kind is
 * `removable` and whose span-alone verdict is WIPE_ELIMINATED at -O2 on
 * clang-18 AND gcc-13, where the span-alone verdict is
 *   - for a file with one wipeSpans span: the tracked build row
 *     (r2-build-rows.json; the span ablated alone is the whole ablation);
 *   - for a file with several: the tracked per-span row (r2-span-rows.json,
 *     `spans[i].off` where `source` is "span"; i indexes wipeSpans' order).
 * Each span carries the statement id base/baseline mapped it to (exact byte
 * range), or null.
 */

export const COMPILERS = Object.freeze(['clang-18', 'gcc-13']);

export function reproductionSet({ t1Files, buildRows, spanRows }) {
  const build = new Map();
  for (const r of buildRows) if (r.kind === 'erasure' && r.opt === '-O2') build.set(`${r.id}|${r.cc}`, r);
  const spans = new Map();
  for (const r of spanRows) if (r.opt === '-O2' && r.measured) spans.set(`${r.id}|${r.cc}`, r);
  const out = [];
  let removable = 0;
  for (const f of t1Files) {
    const ws = f.wipeSpans || [];
    ws.forEach((s, i) => {
      if (s.kind !== 'removable') return;
      removable++;
      const verdicts = COMPILERS.map((cc) => {
        if (ws.length === 1) { const b = build.get(`${f.id}|${cc}`); return b && b.n_spans === 1 ? b.verdict : null; }
        const r = spans.get(`${f.id}|${cc}`);
        const x = r && r.spans.find((y) => y.index === i && y.source === 'span');
        return x ? x.off : null;
      });
      if (verdicts.every((v) => v === 'WIPE_ELIMINATED')) {
        out.push({ id: f.id, index: i, begin: s.begin, end: s.end, match: s.match, stmtId: s.stmtId || null, source: ws.length === 1 ? 'build-row' : 'span-row' });
      }
    });
  }
  return { rows: out, removableSpans: removable };
}
