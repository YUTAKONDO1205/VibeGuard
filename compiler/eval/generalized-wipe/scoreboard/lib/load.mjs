/**
 * Reading the scoreboard's inputs (the layout is in inputs.mjs). Moved out of
 * run-scoreboard.mjs unchanged so that a post-hoc reader (run-pin-floor.mjs) can
 * build the same `inp` the runner builds; `run-scoreboard.mjs --check` still
 * reproduces the tracked file exactly.
 *
 * Errors carry the runner's exit code: ArgError (4) when LAB is needed and not
 * set, InputError (3) when a required input is missing or unreadable. A missing
 * optional input is a problem string, never an error.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';

import { labPath } from '../../../lib/lab.mjs';
import { layout, ArgError } from './inputs.mjs';
import { l1aDev, l1aHeldout } from './labels.mjs';

export class InputError extends Error {
  constructor(msg) { super(msg); this.exitCode = 3; }
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const parseJsonl = (text) => text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));

function readJsonFile(p) {
  const buf = readFileSync(p);
  return { value: JSON.parse(buf.toString('utf8')), sha: sha256(buf) };
}
function readJsonlFile(p) {
  const buf = readFileSync(p);
  return { value: parseJsonl(buf.toString('utf8')), sha: sha256(buf) };
}
const dirSha = (parts) => sha256(parts.map(([n, s]) => `${n}\t${s}\n`).join(''));

/**
 * Read every input of one split.
 * @param {object} o
 * @param {'dev'|'heldout'} o.split
 * @param {object} [o.inputs]      name -> PATH overrides (recorded as "override")
 * @param {string} o.repo          repository root
 * @param {function} [o.niTransform] (ni, niPath) -> ni, applied to the
 *        noninterference rows before anything is derived from them (the post-hoc
 *        floor re-reading); the record still names the files that were read
 * @returns {{inp: object, record: object[], problems: string[], niPath: string}}
 */
export function loadInputs({ split, inputs = {}, repo, niTransform = null }) {
  const lay = layout(split);
  const record = [];
  const problems = [];

  function locate(name) {
    const spec = lay[name];
    if (inputs[name]) return { path: resolve(inputs[name]), shown: 'override', where: 'override' };
    if (spec.where === 'repo') return { path: resolve(repo, spec.rel), shown: spec.rel, where: 'repo' };
    let p;
    try { p = labPath(spec.rel, { flag: `input ${name}=PATH` }); } catch (e) { throw new ArgError(e.message); }
    return { path: p, shown: `LAB/${spec.rel}`, where: 'lab' };
  }

  /** Read one input; null when it is missing (a problem, or InputError when required). */
  function load(name, ids = null) {
    const spec = lay[name];
    const loc = locate(name);
    const rec = { name, where: loc.where, path: loc.shown, sha256: null };
    record.push(rec);
    try {
      if (!existsSync(loc.path)) throw Object.assign(new Error('not found'), { code: 'ENOENT' });
      if (spec.kind === 'json') { const r = readJsonFile(loc.path); rec.sha256 = r.sha; return r.value; }
      if (spec.kind === 'jsonl') { const r = readJsonlFile(loc.path); rec.sha256 = r.sha; return r.value; }
      if (spec.kind === 'jsondir' || spec.kind === 'jsondir-ids') {
        const names = spec.kind === 'jsondir' ? readdirSync(loc.path).filter((f) => f.endsWith('.json')).sort() : [...new Set(ids || [])].sort().map((id) => `${id}.json`).filter((f) => existsSync(join(loc.path, f)));
        const m = new Map();
        const parts = [];
        for (const f of names) { const r = readJsonFile(join(loc.path, f)); m.set(f.replace(/\.json$/, ''), r.value); parts.push([f, r.sha]); }
        rec.sha256 = dirSha(parts); rec.files = parts.length;
        return m;
      }
      const sub = { nidir: [['cells', 'cells.jsonl'], ['knockout', 'knockout.jsonl'], ['phenotype', 'phenotype.json'], ['l3', 'l3.jsonl']], bsdir: [['files', 'files.jsonl'], ['rows', 'rows.jsonl']], fatedir: [['ledger', 'ledger.jsonl'], ['t3', 't3.jsonl'], ['c5', 'c5.jsonl']] }[spec.kind];
      const out = {};
      const parts = [];
      for (const [k, f] of sub) {
        const p = join(loc.path, f);
        if (!existsSync(p)) { out[k] = null; problems.push(`input ${name}: ${f} missing`); continue; }
        const r = f.endsWith('.jsonl') ? readJsonlFile(p) : readJsonFile(p);
        out[k] = r.value; parts.push([f, r.sha]);
      }
      rec.sha256 = dirSha(parts); rec.files = parts.length;
      return out;
    } catch (e) {
      if (spec.required) throw new InputError(`required input ${name} (${loc.shown}) unreadable: ${e.message}`);
      problems.push(`input ${name} (${loc.shown}) ${e.code === 'ENOENT' ? 'missing' : `unreadable: ${e.message}`}`);
      rec.missing = true;
      return null;
    }
  }

  const manifest = load('manifest');
  let l1a;
  if (split === 'dev') l1a = { labels: l1aDev(load('labelsDev')), problems: [] };
  else l1a = l1aHeldout(load('labelsV1'), load('labelKey'));
  problems.push(...l1a.problems);

  let ni = load('niDir');
  const niPath = locate('niDir').path;
  if (ni && niTransform) ni = niTransform(ni, niPath);
  const wipeIds = ni && ni.phenotype ? ni.phenotype.filter((p) => p.wipe === true).map((p) => p.id) : [];
  const bs = load('bsDir');
  const fate = load('fateDir');
  const inp = {
    manifest,
    l1a,
    l2pFile: split === 'heldout' ? load('l2prime') : null,
    labelsL4: load('labelsL4'),
    baseline: load('baseline'),
    koRows: load('koRows'),
    koF: load('koF', wipeIds),
    fsFiles: load('fsDir'),
    fsL3Files: load('fsL3Dir'),
    niCells: ni ? ni.cells : null,
    niKnockout: ni ? ni.knockout : null,
    niPhenotype: ni ? ni.phenotype : null,
    niL3: ni ? ni.l3 : null,
    rankRows: load('rankRows'),
    rows8b: load('rows8b'),
    bsFiles: bs ? bs.files : null,
    bsRows: bs ? bs.rows : null,
    ledger: fate ? fate.ledger : null,
    t3Rows: fate ? fate.t3 : null,
    c5Rows: fate ? fate.c5 : null,
    plantsTruth: load('plants'),
    spikes: load('spikes'),
    l5: load('l5'),
    problems,
  };
  if (split === 'heldout' && inp.baseline && Array.isArray(inp.baseline.problems)) {
    for (const p of inp.baseline.problems) problems.push(`baseline-heldout: ${p}`);
  }
  return { inp, record, problems, niPath };
}
