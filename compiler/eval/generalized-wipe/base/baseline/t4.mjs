/**
 * T4 baseline (arm A0): which object of the target function a name table picks
 * as the secret.
 *
 * Two name tables exist in the tree and both are reported:
 *
 *   rule   the shipped product rule VG-MEM-006 (packages/rules, lang-c.ts):
 *          SECRET_WORDS, the second tier SECRET_WORDS_TIER_B with its vetoes,
 *          and the file-level secret-context gate, combined by secretTier().
 *          secretTier is not exported and the package is TypeScript, so it is
 *          reached through the BUILT package (packages/rules/dist, gitignored,
 *          built locally by `npm run build`): for each candidate identifier the
 *          rule's exported matcher is run on the file as written plus one probe
 *          line `memset(<identifier>, 0, 1);`. A match on the probe line with no
 *          confidence override is 'named', one with confidence 'low' is
 *          'probable', no match is null - exactly secretTier()'s three answers,
 *          computed by the shipped code with the file's own context gate. The
 *          probe adds no context word the file did not have (the identifier is
 *          already in the file and the call name is not a context word).
 *   eval   SECRET_WORDS of compiler/eval/ai-generated/lib/ablation-cell.mjs, the
 *          set the erasure measurement used to set named_secret: an identifier
 *          names a secret if one of its non-alphanumeric-separated words is in
 *          the set (no camelCase split, no tiers).
 *
 * The pick (pure, pickA0): highest tier (named 2 > probable 1 > none 0); ties go
 * to the candidate declared first (parameters precede locals); no candidate
 * above 0 -> abstain (pick null). Candidates are stmt-v1 objects with
 * candidate: true (local arrays/records and pointer parameters).
 */
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { SECRET_WORDS } from '../../../ai-generated/lib/ablation-cell.mjs';

export const TIER_RANK = Object.freeze({ named: 2, probable: 1 });

/** eval-side table: does an identifier name a secret? */
export function evalNamesSecret(identifier) {
  return String(identifier).split(/[^A-Za-z0-9]+/).filter(Boolean).some((w) => SECRET_WORDS.has(w.toLowerCase()));
}

/**
 * Pure. `cands` are {id, name, declOffset, tier} with tier 'named'|'probable'|null.
 * @returns {{pick: string|null, tier: string|null, tiedTop: number, candidates: number}}
 */
export function pickA0(cands) {
  const scored = cands.map((c) => ({ ...c, rank: TIER_RANK[c.tier] || 0 }));
  const top = Math.max(0, ...scored.map((c) => c.rank));
  if (top === 0) return { pick: null, tier: null, tiedTop: 0, candidates: cands.length };
  const best = scored.filter((c) => c.rank === top).sort((a, b) => a.declOffset - b.declOffset);
  return { pick: best[0].id, tier: best[0].tier, tiedTop: best.length, candidates: cands.length };
}

/** The shipped VG-MEM-006 rule object, from the built package. */
export async function loadShippedRule(repo) {
  const p = join(repo, 'packages/rules/dist/rules/lang-c.js');
  const mod = await import(pathToFileURL(p).href);
  if (!mod.cInsecureSecretWipe || mod.cInsecureSecretWipe.ruleId !== 'VG-MEM-006') throw new Error('VG-MEM-006 not found in the built package');
  return mod.cInsecureSecretWipe;
}

const ctxOf = (content) => ({ content, language: 'c', lines: content.split('\n'), filePath: 'probe.c' });

/** The rule's findings on a file as written: [{line, evidence, confidence}]. */
export function ruleFindings(rule, content) {
  return rule.match(ctxOf(content)).map((m) => ({ line: m.startLine, evidence: m.evidence, confidence: m.confidence || 'rule-default' }));
}

/** secretTier(identifier, fileHandlesSecrets(content)) as the shipped rule computes it. */
export function ruleTier(rule, content, identifier) {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,60}$/.test(identifier)) return null;
  const base = content.endsWith('\n') ? content : `${content}\n`;
  const probeLine = base.split('\n').length; // 1-based line the probe lands on
  const probed = `${base}void vg_probe_fn(void) { memset(${identifier}, 0, 1); }\n`;
  const hit = rule.match(ctxOf(probed)).find((m) => m.startLine === probeLine);
  if (!hit) return null;
  return hit.confidence === 'low' ? 'probable' : 'named';
}

/**
 * Do the built package's word tables match the source's? Compares every quoted
 * word inside SECRET_WORDS, SECRET_WORDS_TIER_B and the context regex source.
 * A stale build would otherwise be reported as the shipped rule.
 */
export function distMatchesSource(repo) {
  // packages/ is checked out with the platform's line endings (CRLF on a
  // Windows checkout, read over /mnt/c from WSL); compare on LF.
  const lf = (t) => t.replace(/\r\n/g, '\n');
  const src = lf(readFileSync(join(repo, 'packages/rules/src/rules/lang-c.ts'), 'utf8'));
  const dist = lf(readFileSync(join(repo, 'packages/rules/dist/rules/lang-c.js'), 'utf8'));
  const block = (text, startRe, endRe) => {
    const a = text.search(startRe);
    if (a < 0) return null;
    const rest = text.slice(a);
    const b = rest.search(endRe);
    return rest.slice(0, b < 0 ? undefined : b);
  };
  const words = (t) => (t ? [...t.replace(/\/\/[^\n]*/g, '').matchAll(/'([^']*)'/g)].map((m) => m[1]) : null);
  const parts = (text) => ({
    tierA: words(block(text, /const SECRET_WORDS = new Set/, /\]\);/)),
    tierB: words(block(text, /const SECRET_WORDS_TIER_B = new Map/, /\n\]\);/)),
    context: (block(text, /const SECRET_CONTEXT_RE\s*=/, /;\n/) || '').replace(/\s+/g, ''),
  });
  const a = parts(src), b = parts(dist);
  const same = JSON.stringify(a.tierA) === JSON.stringify(b.tierA) && JSON.stringify(a.tierB) === JSON.stringify(b.tierB)
    && a.context.slice(a.context.indexOf('/')) === b.context.slice(b.context.indexOf('/'));
  return { same, tierAWords: a.tierA ? a.tierA.length : null, tierBWords: a.tierB ? a.tierB.length : null };
}
