/**
 * Shared, pure helpers of the corpus lane: where the tracked inputs are, how a
 * file is hashed, how an r2 id splits, and how a label-packet id is made.
 *
 * Nothing here compiles, reads the lab or writes anything at import time.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
/** compiler/eval/generalized-wipe/corpus */
export const LANE = resolve(HERE, '..');
/** the repository root */
export const REPO = resolve(LANE, '../../../..');
export const AIG = join(REPO, 'compiler', 'eval', 'ai-generated');
export const R2_DIR = join(AIG, 'generated-corpus', 'r2');
export const R1_DIR = join(AIG, 'generated-corpus', 'r1');
/** repo-relative, for tracked rows (never an absolute path) */
export const R2_REL = 'compiler/eval/ai-generated/generated-corpus/r2';
export const DATA = join(LANE, 'data');
export const STAGE1 = join(LANE, 'prereg-stage1.json');
export const PREREG = resolve(LANE, '..', 'prereg.json');

export const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/** `haiku_N_aeskey_r1` -> its four design factors. */
export function parseId(id) {
  const [model, framing, scen, rep] = id.split('_');
  return { model, framing, scen, rep };
}

export const MODELS = Object.freeze(['fable', 'haiku', 'opus', 'sonnet']);
export const FRAMINGS = Object.freeze(['N', 'S', 'E']);
export const REPS = Object.freeze(['r1', 'r2', 'r3']);

export function loadJson(path) { return JSON.parse(readFileSync(path, 'utf8')); }
export function loadScenarios() { return loadJson(join(AIG, 'scenarios.json')); }
export function loadBuildRows() { return loadJson(join(AIG, 'data', 'r2-build-rows.json')); }

/**
 * The opaque id a file carries in the label packet. Derived from the corpus key
 * ('<origin>:<id>') and the content hash through a domain-separated hash, so
 * the id is NOT a prefix of the sha256 that the tracked manifests record:
 * grepping the repository for a packet id finds nothing. The key is part of it
 * because r2 holds byte-identical files under different ids. (Computing the
 * sha256 of the packet file and looking that up is still possible; the
 * labeller brief has to forbid reading this lane's data/ and the lab key.)
 */
export function packetFileId(contentSha, corpusKey) {
  return 'f' + sha256(`gw-label-packet-v1\u0000${corpusKey}\u0000${contentSha}`).slice(0, 12);
}

/** 1-based line of a character offset. */
export function lineOf(src, offset) {
  let n = 1;
  for (let i = 0; i < offset && i < src.length; i++) if (src.charCodeAt(i) === 10) n++;
  return n;
}

export const byStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** A stable JSON text with a trailing newline. */
export const jsonText = (v) => JSON.stringify(v, null, 1) + '\n';
