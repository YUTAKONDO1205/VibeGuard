// Which tool reads which part of the policy.
//
// One policy file serves every tool, and each reads its own part. A link that
// passes `vgcc` has therefore not been held against `artifact.require`, and the
// driver says so: on stderr and in the record, on a line that links. The exit
// code does not change, because the check is another tool's and not one that
// failed here.
//
// The keys are those of compiler/schema/policy.schema.json, `link` and `artifact`
// one level down. A key without a row fails test/policy-sections.test.mjs.

const HERE = 'vgcc';
const LINK = 'vg-link';
const ARTEFACT = 'artefact-require';

export const POLICY_READERS = new Map(Object.entries({
  policyVersion: HERE,
  failOn: HERE,
  verification: HERE,
  toolchain: HERE,
  flags: HERE,
  properties: HERE, // the ones another tool reads are listed by property-observation.mjs
  evidence: HERE,
  fallback: HERE,
  'link.allowedLinkers': HERE,
  'link.allowedObjects': LINK,
  'link.allowedLibraries': LINK,
  'link.forbidLinkerScripts': LINK,
  'link.generatedObjects': LINK,
  'link.pinnedLibraries': LINK,
  'link.symbolProviders': LINK,
  'artifact.allowedDynamicDependencies': 'vg-artefact-verify',
  'artifact.expectStrings': ARTEFACT,
  'artifact.forbidStrings': ARTEFACT,
  'artifact.require': ARTEFACT,
  'artifact.sanitizers': ARTEFACT,
  'artifact.stackProtector': ARTEFACT,
  'artifact.toolchain': ARTEFACT,
}));

/** `false`, `[]` and `{}` ask for nothing. An empty `allowed…` list allows nothing, which is a demand. */
function asks(key, value) {
  if (Array.isArray(value) && value.length === 0) return /\.allowed[^.]*$/.test(key);
  if (value === null || value === false) return false;
  return typeof value !== 'object' || Object.keys(value).length > 0;
}

/** What the policy asks for that this driver does not look at, sorted: `[{key, tool}]`. */
export function notReadHere(policy) {
  return [...POLICY_READERS]
    .map(([key, tool]) => ({ key, tool }))
    .filter(({ key, tool }) => {
      const value = key.split('.').reduce((o, k) => o?.[k], policy);
      return tool !== HERE && value !== undefined && asks(key, value);
    })
    .sort((a, b) => (a.key < b.key ? -1 : 1));
}

/** The sentence for stderr, in the form property-observation.mjs uses for a property another tool reads. */
export function notReadLine(unread) {
  const byTool = new Map();
  for (const { key, tool } of unread) byTool.set(tool, [...(byTool.get(tool) ?? []), `policy.${key}`]);
  const parts = [...byTool].map(([tool, keys]) => `${keys.join(', ')} (${tool} reads ${keys.length === 1 ? 'it' : 'them'})`);
  return `requested and not checked by this step: ${parts.join('; ')}`;
}
