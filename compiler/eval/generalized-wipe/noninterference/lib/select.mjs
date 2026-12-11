/**
 * Which rows a run reads, and which statements the knockout stage tries. Pure.
 *
 * Row selection reads a corpus-v1 manifest and returns {id, path, fn} only: the
 * held-out split is sealed, and nothing of a held-out row beyond those three
 * fields is read (no plantedTruth, no origin, no scenario label). The scenario
 * of a row is recovered from its target function, through the harness's own
 * scenario table.
 *
 * Knockout candidates outside the labelled files are chosen by STRUCTURE, from
 * clang's AST: a statement qualifies when it contains a store (an assignment, a
 * compound assignment, ++/--) or a call one of whose arguments is based on a
 * candidate object (a local array or record, or a pointer parameter, as stmt-v1
 * marks them), directly or through a local pointer set from one. No callee is
 * looked at by name and no value is tested.
 */

/**
 * @param {object} manifest  corpus-v1 ({rows: [...]})
 * @param {'dev'|'heldout'} split
 * @param {(fn: string) => string|null} scenarioOfFn
 * @returns {{id, path, pathBase: 'repo'|'lab', fn, scenario: string|null}[]}
 */
export function selectRows(manifest, split, scenarioOfFn) {
  if (split !== 'dev' && split !== 'heldout') throw new Error(`unknown split ${split}`);
  const rows = Array.isArray(manifest?.rows) ? manifest.rows : [];
  const out = [];
  for (const r of rows) {
    if (r.split !== split) continue;
    if (split === 'dev') {
      // dev: the r2 erasure files (the L5 plants are dev too, but belong to T5)
      if (r.origin !== 'r2' || r.fam !== 'erasure') continue;
    }
    const path = String(r.path || '');
    out.push({
      id: String(r.id),
      path,
      pathBase: path.startsWith('gw-corpus/') ? 'lab' : 'repo',
      fn: String(r.fn || ''),
      scenario: scenarioOfFn(String(r.fn || '')),
    });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * The absolute path of a selected row. A path that starts with gw-corpus/ lives
 * under the lab directory; every other path is relative to the repository root.
 * @param {{path: string, pathBase: 'repo'|'lab'}} row
 * @param {{lab: (rel: string) => string, repo: string}} roots  `lab` resolves a lab-relative path
 */
export function resolveRowPath(row, { lab, repo }) {
  const rel = String(row.path || '');
  if (!rel || rel.includes('..')) throw new Error(`refusing row path ${JSON.stringify(rel)}`);
  if (row.pathBase === 'lab') return lab(rel);
  return `${String(repo).replace(/[\\/]+$/, '')}/${rel}`;
}

/** Command-line arguments of the main runner. Pure (throws with exitCode 4 on a bad one). */
export function parseArgs(argv) {
  const a = {
    phase: null, split: 'dev', conc: null, check: false, index: null, limit: null,
    only: null, plants: null, manifest: null, sample: 10, dryRows: false,
  };
  const bad = (m) => { const e = new Error(m); e.exitCode = 4; throw e; };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const next = () => { if (i + 1 >= argv.length) bad(`${k} needs a value`); return argv[++i]; };
    if (k === '--phase') a.phase = next();
    else if (k === '--split') a.split = next();
    else if (k === '--conc') a.conc = Number(next());
    else if (k === '--check') a.check = true;
    else if (k === '--index') a.index = next();
    else if (k === '--limit') a.limit = Number(next());
    else if (k === '--only') a.only = next().split(',').filter(Boolean);
    else if (k === '--plants') a.plants = next();
    else if (k === '--manifest') a.manifest = next();
    else if (k === '--sample') a.sample = Number(next());
    else if (k === '--rows') a.dryRows = true;
    else bad(`unknown argument ${k}`);
  }
  const PHASES = ['census', 'validate', 'cells', 'knockout', 'xb', 'l3', 'summary', 'all', 'validate-heap', 'heap', 'validate-added', 'added-harness', 'validate-early', 'followup-knockout'];
  if (!a.check && !a.dryRows && !PHASES.includes(a.phase)) bad(`--phase must be one of ${PHASES.join(', ')}`);
  if (!['dev', 'heldout'].includes(a.split)) bad('--split must be dev or heldout');
  // post-hoc (REVIEW.md §12): the originals it knocks out are held-out census files
  if (a.phase === 'followup-knockout' && a.split !== 'heldout') bad('--phase followup-knockout is held-out only (--split heldout)');
  if (a.phase === 'l3' && a.split === 'heldout' && !a.plants) bad('--phase l3 --split heldout needs --plants (the held-out L3 plants file)');
  if (a.phase === 'heap' && a.split === 'heldout' && !a.plants) bad('--phase heap --split heldout needs --plants (the held-out L3 plants file)');
  if (a.phase === 'added-harness' && a.split === 'heldout' && !a.plants) bad('--phase added-harness --split heldout needs --plants (the held-out L3 plants file)');
  if (a.conc !== null && !(Number.isInteger(a.conc) && a.conc >= 1)) bad('--conc must be a positive integer');
  if (a.limit !== null && !(Number.isInteger(a.limit) && a.limit >= 1)) bad('--limit must be a positive integer');
  if (!(Number.isInteger(a.sample) && a.sample >= 1)) bad('--sample must be a positive integer');
  return a;
}

// ---- the structural knockout filter --------------------------------------------

const real = (x) => !!x && typeof x === 'object' && typeof x.kind === 'string';
const kids = (n) => (real(n) && Array.isArray(n.inner) ? n.inner.filter(real) : []);
const isMacroLoc = (loc) => !!loc && typeof loc === 'object' && ('expansionLoc' in loc || 'spellingLoc' in loc);
const offsetOf = (loc) => (isMacroLoc(loc) ? loc.expansionLoc?.offset : loc?.offset);

/** Declarations an expression is "based on": what a store through it, or a call given it, can write. */
export function baseDecls(node) {
  if (!real(node)) return [];
  switch (node.kind) {
    case 'DeclRefExpr':
      return node.referencedDecl && node.referencedDecl.id ? [node.referencedDecl.id] : [];
    case 'ImplicitCastExpr': case 'ParenExpr': case 'CStyleCastExpr': case 'MemberExpr':
    case 'ArraySubscriptExpr': case 'UnaryOperator':
      return baseDecls(kids(node)[0]);
    case 'BinaryOperator':
      if (node.opcode === '+' || node.opcode === '-' || node.opcode === ',') return kids(node).flatMap(baseDecls);
      return [];
    case 'ConditionalOperator': return kids(node).slice(1).flatMap(baseDecls);
    default: return [];
  }
}

/**
 * The write events and the one-step pointer aliases of a function body.
 * @returns {{writes: {offset, decls: string[], how}[], alias: Map<string, Set<string>>, decls: Map<string, {name, offset}>}}
 */
export function writeEvents(fnDecl) {
  const writes = [];
  const alias = new Map();
  const decls = new Map();
  const addAlias = (p, ds) => { if (!alias.has(p)) alias.set(p, new Set()); for (const d of ds) alias.get(p).add(d); };
  const isPtr = (t) => /\*\s*(?:const|volatile|restrict|__restrict)*\s*$/.test(String(t?.desugaredQualType || t?.qualType || ''));
  const visit = (n) => {
    if (!real(n)) return;
    const at = n.range ? offsetOf(n.range.begin) : null;
    if ((n.kind === 'VarDecl' || n.kind === 'ParmVarDecl') && n.id) {
      decls.set(n.id, { name: n.name, offset: offsetOf(n.loc), pointer: isPtr(n.type) });
      if (n.kind === 'VarDecl' && n.init && isPtr(n.type)) {
        const init = kids(n)[kids(n).length - 1];
        addAlias(n.id, baseDecls(init));
      }
    }
    if (n.kind === 'BinaryOperator' && n.opcode === '=') {
      const [l, r] = kids(n);
      const ld = baseDecls(l);
      writes.push({ offset: at, decls: ld, how: 'store' });
      if (real(l) && l.kind === 'DeclRefExpr' && ld.length === 1) addAlias(ld[0], baseDecls(r));
    } else if (n.kind === 'CompoundAssignOperator') {
      writes.push({ offset: at, decls: baseDecls(kids(n)[0]), how: 'store' });
    } else if (n.kind === 'UnaryOperator' && (n.opcode === '++' || n.opcode === '--')) {
      writes.push({ offset: at, decls: baseDecls(kids(n)[0]), how: 'incdec' });
    } else if (n.kind === 'CallExpr') {
      const args = kids(n).slice(1);
      writes.push({ offset: at, decls: args.flatMap(baseDecls), how: 'call' });
    }
    for (const c of kids(n)) visit(c);
  };
  visit(fnDecl);
  return { writes, alias, decls };
}

/** Close a set of decl ids under the alias map (pointer -> what it was set from). */
export function resolveAliases(ids, alias, maxDepth = 4) {
  const seen = new Set(ids);
  let frontier = [...ids];
  for (let d = 0; d < maxDepth && frontier.length; d++) {
    const nxt = [];
    for (const id of frontier) for (const t of alias.get(id) || []) if (!seen.has(t)) { seen.add(t); nxt.push(t); }
    frontier = nxt;
  }
  return seen;
}

/**
 * Statements of a stmt-v1 record that store into a candidate object (structural).
 * @param {object} rec      stmt-v1 record (stmts with byte offsets, objects with candidate/declOffset)
 * @param {object} fnDecl   the FunctionDecl node of the same file (clang AST JSON)
 * @returns {Set<string>}   stmt ids
 */
export function structuralCandidates(rec, fnDecl) {
  const { writes, alias, decls } = writeEvents(fnDecl);
  const candidateDecls = new Set();
  for (const [id, d] of decls) {
    if ((rec.objects || []).some((o) => o.candidate && o.name === d.name && o.declOffset === d.offset)) candidateDecls.add(id);
  }
  const hitting = writes.filter((w) => Number.isInteger(w.offset) && [...resolveAliases(w.decls, alias)].some((id) => candidateDecls.has(id)));
  const out = new Set();
  for (const s of rec.stmts || []) {
    if (!s.ablatable) continue;
    if (hitting.some((w) => w.offset >= s.beginOffset && w.offset < s.endOffset)) out.add(s.id);
  }
  return out;
}

// ---- phenotype normalisation ------------------------------------------------------

/**
 * From the statements whose knockout turned the reading into RESIDUE, the set
 * reported as wipes. Nesting is resolved structurally, fixed before any run:
 *   - a flipping `if` that contains a flipping statement gives way to it (the if
 *     is the guard, the statement inside is the effect);
 *   - a flipping loop absorbs flipping statements inside it (knocking out a
 *     loop's body leaves an empty loop: the loop is the unit of the stores).
 * @param {object[]} stmts     stmt-v1 statements of the file
 * @param {Set<string>} flips  ids whose knockout flipped
 * @returns {Set<string>}
 */
export function normalisePhenotype(stmts, flips) {
  const byId = new Map(stmts.map((s) => [s.id, s]));
  const ancestors = (id) => { const out = []; let p = byId.get(id)?.parentId; while (p) { out.push(p); p = byId.get(p)?.parentId; } return out; };
  const isLoop = (k) => k === 'for' || k === 'while' || k === 'do';
  const keep = new Set();
  for (const id of flips) {
    const anc = ancestors(id).filter((a) => flips.has(a));
    // absorbed by a flipping loop above it
    if (anc.some((a) => isLoop(byId.get(a)?.kind))) continue;
    const s = byId.get(id);
    if (s && s.kind === 'if') {
      const inner = [...flips].some((o) => o !== id && ancestors(o).includes(id));
      if (inner) continue;
    }
    keep.add(id);
  }
  return keep;
}
