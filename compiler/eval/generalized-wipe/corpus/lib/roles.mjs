/**
 * L4 secret roles: the extern census per scenario, and the mechanical
 * application of a scenario's role (which extern's which argument position
 * holds the secret) to one file's AST summary (ast.mjs). Pure.
 *
 * Never by variable name: the secret object is whatever variable the source
 * extern's argument at the role's position designates. Names appear in the
 * output only as the identity of the object found.
 */

/** Calls that copy their second argument's object into their first's. */
export const COPY_CALLS = Object.freeze(['memcpy', 'memmove', 'strcpy', 'strncpy', 'strlcpy', 'stpcpy', 'stpncpy', 'memccpy']);

/** Normalise a function type for comparison: whitespace only. */
export const normType = (t) => (t ?? '').replace(/\s+/g, ' ').replace(/\s*([(),*\[\]])\s*/g, '$1').trim();

/**
 * Per-scenario tally of extern signatures (declared in the file, no body) and
 * of externs called from the target function.
 * @param {{scenario: string, summary: object}[]} files
 */
export function externCensus(files) {
  const out = {};
  for (const { scenario, summary } of files) {
    const s = (out[scenario] ??= { files: 0, declared: {}, calledFromTarget: {}, fnFound: 0 });
    s.files++;
    if (summary.found) s.fnFound++;
    const seen = new Set();
    for (const e of summary.externs) {
      const sig = `${e.name} :: ${normType(e.type)}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      s.declared[sig] = (s.declared[sig] ?? 0) + 1;
    }
    const called = new Set(summary.calls.map((c) => c.callee).filter((c) => c && summary.externs.some((e) => e.name === c)));
    for (const c of called) s.calledFromTarget[c] = (s.calledFromTarget[c] ?? 0) + 1;
  }
  return out;
}

/**
 * Apply a role to one summary.
 * @param {object} summary  ast.mjs summarize() output
 * @param {{secretSource: {extern: string, arg: number}, secretSinks: {extern: string, arg: number}[]}} role
 * @returns {{secretObjects: object[], derived: object[], sinkObjects: object[], unresolved: boolean, why: string|null}}
 */
export function applyRole(summary, role) {
  if (!summary.found) return { secretObjects: [], derived: [], sinkObjects: [], unresolved: true, why: 'target function not found' };
  const decl = new Map();
  for (const p of summary.params) decl.set(p.declId, { name: p.name, kind: 'param', type: p.type, line: p.line, index: p.index });
  for (const l of summary.locals) decl.set(l.declId, { name: l.name, kind: l.storageClass === 'static' ? 'static-local' : 'local', type: l.type, line: l.line });
  const obj = (id, via) => ({ ...(decl.get(id) ?? { name: null, kind: 'non-local' }), declId: id, via });

  const secret = new Map();
  const src = role.secretSource;
  for (const c of summary.calls) {
    if (c.callee !== src.extern) continue;
    const id = c.args[src.arg];
    if (id && !secret.has(id)) secret.set(id, obj(id, `${src.extern}#${src.arg} line ${c.line}`));
  }
  const sinks = new Map();
  for (const s of role.secretSinks) {
    for (const c of summary.calls) {
      if (c.callee !== s.extern) continue;
      const id = c.args[s.arg];
      if (id && !sinks.has(id)) sinks.set(id, obj(id, `${s.extern}#${s.arg} line ${c.line}`));
    }
  }
  const derived = new Map();
  // alias: a pointer set to the secret (by assignment or initialiser), not a copy of its contents
  const copyStep = (dst, from, via, byValue) => {
    if (!dst || !from || !secret.has(from) || secret.has(dst) || derived.has(dst)) return;
    const o = obj(dst, via);
    o.alias = !byValue && /\*/.test(o.type ?? '');
    derived.set(dst, o);
  };
  for (const c of summary.calls) if (COPY_CALLS.includes(c.callee)) copyStep(c.args[0], c.args[1], `${c.callee} line ${c.line}`, true);
  for (const k of summary.copies) copyStep(k.dst, k.src, `${k.via} line ${k.line}`, false);

  const unresolved = secret.size === 0;
  return {
    secretObjects: [...secret.values()],
    derived: [...derived.values()],
    sinkObjects: [...sinks.values()],
    unresolved,
    why: unresolved ? `no call to ${src.extern} with an object at argument ${src.arg} in the target function` : null,
  };
}
