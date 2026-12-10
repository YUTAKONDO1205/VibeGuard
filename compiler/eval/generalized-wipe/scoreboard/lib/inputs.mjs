/**
 * Arguments and the input layout of run-scoreboard.mjs. Pure: nothing is read
 * here. Every input can be replaced with --input name=PATH (the tests point the
 * held-out path at synthetic fixtures); a replaced input is recorded as
 * "override", never by its path.
 */

export const SPLITS = Object.freeze(['dev', 'heldout']);

export class ArgError extends Error {
  constructor(msg) { super(msg); this.exitCode = 4; }
}

const GW = 'compiler/eval/generalized-wipe';

/**
 * name -> {where: 'repo'|'lab', rel, kind, required}
 * kinds: json, jsonl, jsondir (every *.json), jsondir-ids (only the ids asked
 * for), nidir (noninterference rows/), bsdir (files.jsonl + rows.jsonl),
 * fatedir (ledger.jsonl, t3.jsonl, c5.jsonl).
 */
export function layout(split) {
  const repo = (rel, kind, required = false) => ({ where: 'repo', rel, kind, required });
  const lab = (rel, kind, required = false) => ({ where: 'lab', rel, kind, required });
  const common = {
    manifest: repo(`${GW}/corpus/data/corpus-manifest.json`, 'json', true),
    labelsL4: repo(`${GW}/corpus/data/labels-l4.json`, 'json'),
    spikes: repo(`${GW}/toggle-matrix/data/spikes-dev.json`, 'json'),
    l5: repo(`${GW}/toggle-matrix/data/l5-dev.json`, 'json'),
  };
  if (split === 'dev') {
    return {
      ...common,
      labelsDev: repo(`${GW}/labels/data/labels-dev.json`, 'json', true),
      baseline: repo(`${GW}/base/data/baseline-dev.json`, 'json'),
      koRows: lab('gw-knockout/ko-rows.jsonl', 'jsonl'),
      koF: lab('gw-knockout/f', 'jsondir-ids'),
      fsDir: lab('gw-final-store/r2-O2', 'jsondir'),
      fsL3Dir: lab('gw-final-store/l3-O2', 'jsondir'),
      niDir: lab('gw-noninterference/rows', 'nidir'),
      rankRows: lab('gw-secret-rank/rank-rows.jsonl', 'jsonl'),
      rows8b: lab('gw-secret-rank/8b-rows.jsonl', 'jsonl'),
      bsDir: lab('gw-buffer-sensor/dev/erasure', 'bsdir'),
      fateDir: lab('gw-fate-ledger/dev', 'fatedir'),
      plants: lab('gw-corpus/l3/truth.json', 'json'),
    };
  }
  return {
    ...common,
    labelsV1: lab('gw-labels/labels-v1.json', 'json', true),
    labelKey: lab('gw-corpus/label-packet-key.json', 'json', true),
    l2prime: lab('gw-labels/l2prime-v1.json', 'json'),
    baseline: lab('gw-base/baseline-heldout.json', 'json'),
    koRows: lab('gw-knockout/heldout/ko-rows.jsonl', 'jsonl'),
    koF: lab('gw-knockout/heldout/f', 'jsondir-ids'),
    fsDir: lab('gw-final-store/heldout-O2', 'jsondir'),
    fsL3Dir: lab('gw-final-store/l3h-O2', 'jsondir'),
    niDir: lab('gw-noninterference/heldout/rows', 'nidir'),
    rankRows: lab('gw-secret-rank/heldout/rank-rows.jsonl', 'jsonl'),
    rows8b: lab('gw-secret-rank/heldout/8b-rows.jsonl', 'jsonl'),
    bsDir: lab('gw-buffer-sensor/heldout/all', 'bsdir'),
    fateDir: lab('gw-fate-ledger/heldout', 'fatedir'),
    plants: lab('gw-corpus/l3-heldout/truth.json', 'json'),
  };
}

export const DEV_OUT = `${GW}/scoreboard/data/dev-scoreboard.json`;
export const HELDOUT_OUT = 'gw-scoreboard/heldout/scoreboard.json';

/**
 *   --split dev|heldout      default dev
 *   --check                  dev only: recompute, compare with the tracked file, write nothing
 *   --manifest PATH          = --input manifest=PATH
 *   --input NAME=PATH        replace one input (repeatable)
 *   --out PATH               held-out only: where to write (refused inside the repository)
 */
export function parseArgs(argv) {
  const o = { split: 'dev', check: false, inputs: {}, out: null };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const val = () => {
      if (i + 1 >= argv.length || String(argv[i + 1]).startsWith('--')) throw new ArgError(`${k} needs a value`);
      return argv[++i];
    };
    if (k === '--split') o.split = val();
    else if (k === '--check') o.check = true;
    else if (k === '--manifest') o.inputs.manifest = val();
    else if (k === '--input') {
      const v = val();
      const eq = v.indexOf('=');
      if (eq <= 0 || eq === v.length - 1) throw new ArgError('--input needs NAME=PATH');
      o.inputs[v.slice(0, eq)] = v.slice(eq + 1);
    } else if (k === '--out') o.out = val();
    else throw new ArgError(`unknown argument ${k}`);
  }
  if (!SPLITS.includes(o.split)) throw new ArgError(`--split must be one of ${SPLITS.join(', ')}`);
  if (o.check && o.split !== 'dev') throw new ArgError('--check is dev-only');
  if (o.out && o.split !== 'heldout') throw new ArgError('--out is a held-out option (dev writes the tracked file)');
  const names = Object.keys(layout(o.split));
  for (const n of Object.keys(o.inputs)) if (!names.includes(n)) throw new ArgError(`unknown input ${n} for split ${o.split} (known: ${names.join(', ')})`);
  return o;
}

/** Text that must never appear in a written scoreboard (absolute paths). */
export function absolutePathHits(text, extra = []) {
  const pats = [/\/root\//, /\/mnt\/[a-z]\//, /\/home\//, /[A-Za-z]:\\\\/, /\/Users\//];
  const hits = pats.filter((p) => p.test(text)).map((p) => String(p));
  for (const e of extra) if (e && e.length > 3 && text.includes(e)) hits.push('a run-time root path');
  return hits;
}
