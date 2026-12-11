/**
 * T5 from toggle-matrix's tracked dev summaries (prereg names T5 held-out, but no
 * held-out L5 exists: the dev numbers are reported and labelled as dev in every
 * split). Gated compiler: clang-18 (toggle-matrix deviation 1); the strict
 * both-compiler reading is reported beside. Pure.
 */
import { plainRow } from './rows.mjs';

export function t5Rows(spikes, l5, { split }) {
  const rows = [];
  const problems = [];
  const g = spikes && spikes.gate;
  const note = 'dev numbers (no held-out L5 exists)';
  if (g && g.perCompiler && g.perCompiler['clang-18']) {
    const c = g.perCompiler['clang-18'];
    rows.push(plainRow({ method: 'idea6', task: 'T5', split, labelSet: 'L5-dev', scope: 'clang-18', metric: 'spikes', n: c.of, answered: c.of, value: c.of ? c.attributed / c.of : null, num: c.attributed, den: c.of, note }));
  } else problems.push('T5: spikes summary has no clang-18 gate');
  if (g && g.strictBothCompilers) {
    const s = g.strictBothCompilers;
    rows.push(plainRow({ method: 'idea6', task: 'T5', split, labelSet: 'L5-dev', scope: 'both-compilers', metric: 'spikes', n: s.of, answered: s.of, value: s.of ? s.attributed / s.of : null, num: s.attributed, den: s.of, note: `${note}; strict reading, beside` }));
  }
  const cc = l5 && l5.counts;
  for (const comp of ['clang-18', 'gcc-13']) {
    const a = cc && cc[comp] && cc[comp].all;
    if (!a) { if (comp === 'clang-18') problems.push('T5: L5 summary has no clang-18 counts'); continue; }
    const answered = a.n - (a.unanswered || 0) - (a['no-verdict'] || 0);
    rows.push(plainRow({ method: 'idea6', task: 'T5', split, labelSet: 'L5-dev', scope: comp, metric: 'injected', n: a.n, answered, value: a.n ? a.correct / a.n : null, num: a.correct, den: a.n, note: comp === 'clang-18' ? note : `${note}; second vendor, descriptive` }));
  }
  return { rows, problems };
}
