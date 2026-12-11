/**
 * The dev corpus (r2) as the rest of this study reads it: file list, id parts,
 * target function by scenario. Pure apart from reading the tracked inputs.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
/** Repository root. */
export const REPO = resolve(HERE, '../../../../..');
export const R2_REL = 'compiler/eval/ai-generated/generated-corpus/r2';
export const SCENARIOS_REL = 'compiler/eval/ai-generated/scenarios.json';
export const R2_DIR = join(REPO, R2_REL);

/** `<model>_<framing>_<scenario>_<rep>` -> parts. */
export function parseId(id) {
  const [model, framing, scen, rep] = id.split('_');
  return { id, model, framing, scen, rep };
}

export function loadScenarios(repo = REPO) {
  return JSON.parse(readFileSync(join(repo, SCENARIOS_REL), 'utf8'));
}

/**
 * Every r2 file with its scenario, family and target function, sorted by id.
 * `path` is for reading only - it is absolute and must not reach a tracked file;
 * `file` is the repo-relative path to record.
 */
export function listR2({ repo = REPO } = {}) {
  const scen = loadScenarios(repo);
  const dir = join(repo, R2_REL);
  return readdirSync(dir).filter((f) => f.endsWith('.c')).sort().map((f) => {
    const id = f.slice(0, -2);
    const p = parseId(id);
    const meta = scen[p.scen] || null;
    return { ...p, fam: meta ? meta.fam : null, fn: meta ? meta.fn : null, file: `${R2_REL}/${f}`, path: join(dir, f) };
  });
}

/** sha256 of a file's bytes, for provenance. */
export function fileSha(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** One digest over the corpus: sha256 of the sorted "<id> <sha256>\n" lines. */
export function corpusDigest(entries) {
  const lines = entries.map((e) => `${e.id} ${fileSha(e.path)}\n`).sort().join('');
  return createHash('sha256').update(lines).digest('hex');
}
