// Which part of a policy document this verifier reads, and what it leaves.
//
// Three forms are accepted: a whole policy file, `{ "artifact": { … } }`, and
// the bare section. The verifier runs on policy files directly, with no schema
// validation in front of it, so a key it does not know is refused here: an
// ignored `forbidString` is a string nobody looked for, and the run would read
// as if somebody had. The key names restate policy.schema.json;
// `policy-artifact-keys.test.mjs` on the toolchain side compares them.

/** The top-level keys of a whole policy file. */
export const POLICY_KEYS = [
  'policyVersion', 'failOn', 'verification', 'toolchain', 'flags', 'properties', 'link', 'artifact', 'evidence', 'fallback',
];

/** The values of failOn, lowest first. */
export const SEVERITIES = ['low', 'medium', 'high', 'critical'];

/** The keys of the artifact section this verifier checks: each is a list of strings. */
export const CHECKED_KEYS = ['require', 'forbidStrings', 'expectStrings', 'allowedDynamicDependencies'];

/** The keys it knows and does not check, and what each asks. */
export const UNCHECKED_KEYS = {
  stackProtector: 'which functions carry the stack protector',
  sanitizers: 'which sanitizers the image carries',
  toolchain: 'which machine, linker and link-time optimisation the image shows',
};

/** Notes to an editor or a reader. They ask nothing, so they cannot be a check that is lost. */
const isNote = (key) => key === '$schema' || key === '$comment';

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Read one parsed policy document.
 *
 * @returns {{error: string}|{policy: object, unchecked: string[], hasSection: boolean}}
 *          `error` is a sentence about a malformed policy; `unchecked` names the
 *          UNCHECKED_KEYS the policy uses; `hasSection` is false for a whole
 *          policy file that says nothing about the artefact.
 */
export function readPolicyDocument(doc) {
  if (!isObject(doc)) return { error: 'the policy must be a JSON object' };
  const sectionKeys = [...CHECKED_KEYS, ...Object.keys(UNCHECKED_KEYS)];
  const keys = Object.keys(doc).filter((k) => !isNote(k));
  // `toolchain` is a key of both levels; alone it is read as the section's.
  const bare = !keys.includes('artifact') && keys.length > 0 && keys.every((k) => sectionKeys.includes(k));
  if (!bare) {
    const extra = keys.find((k) => !POLICY_KEYS.includes(k));
    if (extra !== undefined) {
      return {
        error: `${JSON.stringify(extra)} is not a policy key; refusing rather than ignoring it. ` +
          (sectionKeys.includes(extra) ? 'It belongs inside "artifact".' : `A policy file has ${POLICY_KEYS.join(', ')}.`),
      };
    }
  }
  // Not applied here, where every finding is at or above the default; a misspelt one is refused all the same.
  if (doc.failOn !== undefined && !SEVERITIES.includes(doc.failOn)) return { error: `failOn must be one of ${SEVERITIES.join(', ')}` };
  const hasSection = bare || keys.includes('artifact');
  const section = bare ? doc : hasSection ? doc.artifact : {};
  if (!isObject(section)) return { error: 'policy.artifact must be an object' };
  for (const key of Object.keys(section)) {
    if (!isNote(key) && !sectionKeys.includes(key)) {
      return { error: `artifact.${key} is not a policy key; refusing rather than ignoring it. The section has ${sectionKeys.join(', ')}.` };
    }
  }
  for (const key of CHECKED_KEYS) {
    const v = section[key];
    if (v === undefined) continue;
    if (!Array.isArray(v) || !v.every((x) => typeof x === 'string' && x !== '')) {
      return { error: `artifact.${key} must be an array of non-empty strings` };
    }
  }
  return {
    policy: {
      require: section.require ?? [],
      forbidStrings: section.forbidStrings ?? [],
      expectStrings: section.expectStrings ?? [],
      allowedDynamicDependencies: section.allowedDynamicDependencies ?? null,
    },
    unchecked: Object.keys(UNCHECKED_KEYS).filter((k) => section[k] !== undefined),
    hasSection,
  };
}

/** Does this policy ask the verifier anything? */
export const asksSomething = (p) => p.require.length > 0 || p.forbidStrings.length > 0 || p.expectStrings.length > 0
  || p.allowedDynamicDependencies !== null;
