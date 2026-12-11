/**
 * Post-hoc (written after stage 4; scoreboard/REVIEW.md §11): which stored dev
 * model ranks a census held-out file, and the identity check that comes first.
 * Pure.
 *
 * The prereg's T4 bar is a leave-scenario-out quantity. The census files belong
 * to the same 10 scenarios as r2, and the dev run stored one model per arm and
 * leave-scenario-out fold, trained on the other nine scenarios' files. Ranking
 * a census file of scenario s with the fold model that left s out keeps that
 * structure on files no model saw. Nothing is retrained.
 */

/** The census rows of a parsed corpus-v1 manifest, with the fields this reading uses, sorted by id. */
export function censusRows(manifest) {
  if (!manifest || !Array.isArray(manifest.rows)) throw new Error('manifest has no rows');
  return manifest.rows
    .filter((r) => r && r.split === 'heldout' && r.origin === 'census')
    .map((r) => ({ id: r.id, path: r.path, pathBase: r.pathBase, fn: r.fn, sha256: r.sha256, scenario: r.scenario }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** The fold that left the file's scenario out, or null when the scenario has no fold. */
export const foldFor = (scenario, foldScenarios) => (foldScenarios.includes(scenario) ? `LSO:${scenario}` : null);

/** File name of a stored dev fold model (run-secret-rank.mjs modelPath). */
export const foldModelFile = (arm, scenario) => `${arm}__LSO__${scenario}.json`;

/**
 * The identity check: the stored held-out rank rows of the given files, and the
 * same rows rebuilt through this reading's code with the stored final models,
 * must be the same rows in the same order. Returns the differences (empty when
 * it holds).
 */
export function identityDiffs(storedRows, rebuiltRows, ids) {
  const keep = new Set(ids);
  const a = storedRows.filter((r) => keep.has(r.id)).map((r) => JSON.stringify(r));
  const b = rebuiltRows.map((r) => JSON.stringify(r));
  const out = [];
  if (a.length !== b.length) out.push(`${a.length} stored rows, ${b.length} rebuilt`);
  for (let i = 0; i < Math.min(a.length, b.length) && out.length < 10; i++) if (a[i] !== b[i]) out.push(`row ${i}: ${a[i].slice(0, 120)} != ${b[i].slice(0, 120)}`);
  return out;
}
