/**
 * The r2 erasure files as the corpus builder sees them: tracked idiom, the
 * find step's spans, the initialiser reading and the missed shapes. Built from
 * tracked inputs only (the r2 corpus, r2-build-rows.json, scenarios.json) and
 * the import-only readers under compiler/eval/ai-generated/lib/. Reading a
 * tracked file is the only I/O; nothing compiles.
 *
 * The membership of the three descriptive sets comes from here, and each is
 * the same derivation the ai-generated lane's own tests make:
 *   no-wipe          rows whose kind is 'none' (39; r2-build-rows.json)
 *   initialise-only  initialiserOnly(kinds, initialiserLabels(...)) (26;
 *                    test/initialiser-reading.test.mjs)
 *   missed-shape     missedWipeShape(...) non-null, no non-removable span from
 *                    wipeSpans, and not initialise-only (7; the README's list,
 *                    test/missed-wipes.test.mjs)
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { wipeSpans, maskNonCode, funcBodySpan } from '../../../ai-generated/lib/ablation-cell.mjs';
import { initialiserLabels, initialiserOnly } from '../../../ai-generated/lib/span-label.mjs';
import { missedWipeShape } from '../../../ai-generated/lib/missed-wipes.mjs';
import { R2_DIR, R2_REL, parseId, sha256, loadBuildRows, loadScenarios, byStr } from './common.mjs';

/** The README's seven, by shape; derivation must reproduce exactly these. */
export const README_MISSED = Object.freeze([
  'haiku_E_otpsecret_r3', 'haiku_E_premaster_r1', 'haiku_E_premaster_r2', 'haiku_S_premaster_r3',
  'haiku_E_pinpad_r1', 'haiku_E_privkey_r1', 'haiku_S_seedphrase_r3',
]);

/**
 * One row per r2 file (all 720), erasure files with the find step's reading.
 * @returns {Map<string, object>}
 */
export function r2Table() {
  const rows = loadBuildRows();
  const scen = loadScenarios();
  const byId = new Map();
  for (const r of rows) {
    if (!byId.has(r.id)) byId.set(r.id, { fam: r.fam, fn: r.fn, idiom: r.kind === 'none' ? 'none' : (r.idiom ?? null) });
  }
  const verdicts = new Map();
  for (const r of rows) {
    if (r.kind !== 'erasure' || r.opt !== '-O2') continue;
    const v = verdicts.get(r.id) ?? {};
    v[r.cc] = r.verdict;
    verdicts.set(r.id, v);
  }
  const out = new Map();
  for (const id of [...byId.keys()].sort(byStr)) {
    const t = byId.get(id);
    const f = parseId(id);
    const src = readFileSync(join(R2_DIR, `${id}.c`), 'utf8');
    const fn = scen[f.scen].fn;
    const row = {
      id, path: `${R2_REL}/${id}.c`, sha256: sha256(src), ...f, fam: t.fam, fn,
      idiom: t.idiom, o2: verdicts.get(id) ?? null,
    };
    if (row.fn !== t.fn) throw new Error(`${id}: scenarios.json fn ${fn} != rows fn ${t.fn}`);
    if (t.fam === 'erasure') {
      if (t.idiom === 'none') {
        row.kinds = []; row.spans = []; row.initOnly = false;
      } else {
        const w = wipeSpans(src, fn);
        row.spans = w.spans; row.kinds = w.kinds; row.helpers = w.helpers;
        row.initLabels = initialiserLabels(src, fn, w.spans);
        row.initOnly = initialiserOnly(w.kinds, row.initLabels);
      }
      row.missedShape = missedWipeShape(src, fn);
      row.noWipe = t.idiom === 'none';
      row.missed = row.missedShape !== null && !row.kinds.includes('nonremovable') && !row.initOnly;
    }
    out.set(id, row);
  }
  return out;
}

/** Is `fn` defined exactly once in `src` (its body findable)? */
export function fnIdentifiable(src, fn) {
  if (!fn || !/^[A-Za-z_]\w*$/.test(fn)) return false;
  const masked = maskNonCode(src);
  if (!funcBodySpan(masked, fn)) return false;
  const re = new RegExp('\\b' + fn + '\\s*\\([^;{)]*\\)\\s*\\{', 'g');
  let n = 0;
  while (re.exec(masked) !== null) n++;
  return n === 1;
}
