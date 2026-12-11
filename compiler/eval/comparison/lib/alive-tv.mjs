// Reader for what `alive-tv src.ll tgt.ll` prints -- arm 6's only input.
//
// Alive2 answers one question per function pair: is the target a refinement of
// the source. The words below are its four outcomes, taken from where it prints
// them (llvm_util/compare.cpp, Verifier::compareFunctions, Alive2 v20.0), not
// guessed from a sample:
//
//   REFINES          "Transformation seems to be correct!" (with or without
//                    "(syntactically equal)")                  -> num_correct
//   DOES_NOT_REFINE  "Transformation doesn't verify!" not followed by
//                    "ERROR: program doesn't type check!"     -> num_unsound
//   FAILED_TO_PROVE  no "Transformation" line; the solver's error list only,
//                    e.g. a timeout or "Couldn't prove the correctness"
//                                                             -> num_failed
//   ALIVE2_ERROR     "ERROR: <reason>" with no verdict (an unsupported
//                    instruction, attribute, type ...), or the type-check
//                    failure above                            -> num_errors
//
// None of these is a property state. "REFINES" about a function whose wipe was
// deleted is Alive2 being right: deleting a dead store is a correct
// optimisation. That is the whole reason arm 6 is complementary to arm 8 and
// is never ranked against it.
//
// THE FENCE. alive-tv ends with a Summary block counting each outcome. The
// per-function classification below is summed and compared with it; a
// disagreement means this reader misread the output, and the result says so
// (`consistent: false`) instead of reporting verdicts that do not add up.
//
// Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).

export const REFINEMENT_VERDICTS = Object.freeze([
  'REFINES', 'DOES_NOT_REFINE', 'FAILED_TO_PROVE', 'ALIVE2_ERROR',
]);

const SEPARATOR = /^-{40}$/m;
const FAILED_TO_PROVE_RE = /timeout|timed ?out|couldn't prove|approximat|smt (solver )?error|error in smt/i;

/** The name of the first function DEFINED in a block (the source half comes first). */
function definedName(block) {
  const m = /^define\b[^@\n]*@("(?:[^"\\]|\\.)+"|[-\w$.]+)\s*\(/m.exec(block);
  if (!m) return null;
  return m[1].startsWith('"') ? m[1].slice(1, -1) : m[1];
}

function classify(block) {
  if (/^Transformation seems to be correct!/m.test(block)) return { verdict: 'REFINES', error: null };
  if (/^Transformation doesn't verify!/m.test(block)) {
    if (/^ERROR: program doesn't type check!/m.test(block)) {
      return { verdict: 'ALIVE2_ERROR', error: "program doesn't type check" };
    }
    const err = /^ERROR: (.*)$/m.exec(block);
    return { verdict: 'DOES_NOT_REFINE', error: err ? err[1].trim() : null };
  }
  const err = /^ERROR: (.*)$/m.exec(block);
  if (err) {
    const msg = err[1].trim();
    return { verdict: FAILED_TO_PROVE_RE.test(msg) ? 'FAILED_TO_PROVE' : 'ALIVE2_ERROR', error: msg };
  }
  if (FAILED_TO_PROVE_RE.test(block)) return { verdict: 'FAILED_TO_PROVE', error: null };
  return { verdict: null, error: null };
}

function summaryOf(text) {
  const n = (re) => {
    const m = re.exec(text);
    return m ? Number(m[1]) : null;
  };
  const s = {
    correct: n(/^\s*(\d+) correct transformations$/m),
    incorrect: n(/^\s*(\d+) incorrect transformations$/m),
    failedToProve: n(/^\s*(\d+) failed-to-prove transformations$/m),
    errors: n(/^\s*(\d+) Alive2 errors$/m),
  };
  return Object.values(s).every((v) => v === null) ? null : s;
}

/**
 * @param {string} text  alive-tv stdout (stderr merged is fine)
 * @returns {{ functions: {name: string|null, verdict: string|null, error: string|null}[],
 *             summary: object|null, consistent: boolean, problems: string[] }}
 */
export function parseAliveTv(text) {
  const problems = [];
  // A function Alive2 cannot translate gets no separator block. It is reported
  // as one or more `ERROR:` lines (continuations indented) ending in
  // "ERROR: Could not translate 'NAME' to Alive IR", wherever in the stream the
  // function came up -- before the first block, or after the previous one.
  // These are taken out first, so that they are neither lost nor read as the
  // tail of the block they happen to follow.
  const lines = String(text).split('\n');
  const keep = lines.map(() => true);
  const functions = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^ERROR: Could not translate '(.+)' to Alive IR\s*$/.exec(lines[i]);
    if (!m) continue;
    keep[i] = false;
    let reason = null;
    for (let j = i - 1; j >= 0; j--) {
      const l = lines[j];
      if (l.trim() === '' || /^-{40}$/.test(l)) break;
      if (!l.startsWith('ERROR:') && !/^\s+\S/.test(l)) break;
      if (l.startsWith('ERROR:')) reason = l.slice('ERROR:'.length).trim();
      keep[j] = false;
    }
    functions.push({ name: m[1], verdict: 'ALIVE2_ERROR', error: reason ?? 'could not translate to Alive IR' });
  }
  const blocks = lines.filter((_, i) => keep[i]).join('\n').split(SEPARATOR).slice(1);
  for (const raw of blocks) {
    const block = raw.split(/^Summary:$/m)[0];
    const name = definedName(block);
    const { verdict, error } = classify(block);
    if (name === null && verdict === null) continue; // trailing text, not a pair
    if (verdict === null) problems.push(`no verdict could be read for ${name ?? 'an unnamed block'}`);
    functions.push({ name, verdict, error });
  }
  const summary = summaryOf(text);
  if (summary === null) problems.push('no Summary block: alive-tv did not finish, or this is not its output');
  else {
    const count = (v) => functions.filter((f) => f.verdict === v).length;
    const pairs = [
      ['correct', count('REFINES')],
      ['incorrect', count('DOES_NOT_REFINE')],
      ['failedToProve', count('FAILED_TO_PROVE')],
      ['errors', count('ALIVE2_ERROR')],
    ];
    for (const [k, got] of pairs) {
      if (summary[k] !== got) problems.push(`Summary says ${summary[k]} ${k}, the blocks read as ${got}`);
    }
  }
  return { functions, summary, consistent: problems.length === 0, problems };
}

/** The verdict for one function, or null when alive-tv did not report on it. */
export function verdictFor(parsed, name) {
  const hits = parsed.functions.filter((f) => f.name === name);
  if (hits.length !== 1) return null;
  return hits[0];
}

// ---------------------------------------------------------------------------
// TBAA in the source half.
//
// Alive2 v20.0 refuses a SOURCE function carrying `!tbaa` or `!tbaa.struct`
// ("ERROR: Unsupported metadata: 1" / ": 5" -- LLVM's fixed kind numbers) and
// drops the same metadata from the target without comment
// (llvm_util/llvm2alive.cpp). clang attaches TBAA to every scalar access from
// -O1 up, including in the unoptimised IR arm 7 writes, so at -O1 and above
// most source functions are refused before anything is compared.
//
// A second reading strips TBAA from the source only, and the reading is
// one-sided on purpose. TBAA adds undefined behaviour (accesses it says cannot
// alias, but do, are UB); without it the source is MORE defined. A target that
// refines a more defined source refines the original too, so a REFINES on the
// stripped source carries over. A DOES_NOT_REFINE does not: the target may be
// relying on exactly the aliasing assumption that was taken away. So the
// second reading can settle a refused function only in one direction, and the
// other direction stays undecided rather than being read as a counterexample.

const TBAA_KINDS = new Set(['1', '5']); // tbaa, tbaa.struct

/** True when this verdict is Alive2 refusing the source over TBAA. */
export function blockedBySourceTbaa(v) {
  const m = /^Unsupported metadata: (\d+)$/.exec(v?.error ?? '');
  return v?.verdict === 'ALIVE2_ERROR' && m !== null && TBAA_KINDS.has(m[1]);
}

/** The source IR with every `!tbaa` / `!tbaa.struct` attachment removed. */
export function stripTbaa(text) {
  let removed = 0;
  const out = String(text).replace(/, !tbaa(?:\.struct)? ![0-9]+/g, () => {
    removed += 1;
    return '';
  });
  return { text: out, removed };
}

/**
 * One role's final reading from the as-given verdict and, when there was one,
 * the verdict on the TBAA-stripped source. `reading` says which one decided.
 */
export function combineReading(given, stripped) {
  const decided = (v) => v?.verdict === 'REFINES' || v?.verdict === 'DOES_NOT_REFINE';
  if (decided(given)) return { ...given, reading: 'as-given' };
  if (blockedBySourceTbaa(given) && stripped?.verdict === 'REFINES') {
    return { ...stripped, reading: 'source-tbaa-stripped' };
  }
  if (!given) return null;
  return {
    ...given,
    reading: 'as-given',
    // Kept, so a DOES_NOT_REFINE that was not allowed to count is still seen.
    ...(stripped ? { strippedVerdict: stripped.verdict, strippedError: stripped.error } : {}),
  };
}
