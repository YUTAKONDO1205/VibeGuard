/**
 * Post-hoc (written after stage 4; scoreboard/REVIEW.md §11): L4 for the census
 * held-out files, by the procedure the 360 r2 erasure files were labelled with
 * (run-roles.mjs). Pure: AST summaries (ast.mjs) in, label rows out.
 *
 * The procedure is unchanged. The role of a census file is the row of the
 * 10-row table (roles-table.mjs) whose scenario is the file's census task;
 * applyRole (roles.mjs) applies it by argument position, never by name. A task
 * with no row (the census blocks outside the 10 erasure scenarios) is
 * unresolved with that reason, never guessed.
 *
 * What run-roles.mjs checked per scenario on r2 (every file declares the role's
 * externs with one parameter list, and defines the target function) is checked
 * here per file against the r2 parameter lists in data/secret-roles.json, and
 * recorded beside the label. It does not change the label: on r2 the label was
 * computed the same way whatever the check said (it said "fixed" for all ten).
 */
import { applyRole, normType } from './roles.mjs';

/** The parameter list of a normalised function type, the return type left out (run-roles.mjs paramsOf). */
export const paramList = (type) => {
  const t = normType(type);
  const i = t.indexOf('(');
  return i < 0 ? t : t.slice(i);
};

/** Object kind of a label object: an array or record local, a pointer parameter, or other. */
export function objectClass(o) {
  const t = String(o.type ?? '');
  if (o.kind === 'param') return /\*/.test(t) ? 'ptr-param' : 'param';
  if (o.kind === 'local') {
    if (/\[[^\]]*\]\s*$/.test(t)) return 'array-local';
    if (/\*/.test(t)) return 'ptr-local';
    if (/^(const\s+|volatile\s+)*(struct|union)\s/.test(t)) return 'record-local';
    return 'other-local';
  }
  return o.kind ?? 'unknown';
}

/**
 * The contract facts of one file under one role, against the r2 parameter lists.
 * @param {object} summary   ast.mjs summarize() output
 * @param {object} role      a ROLE_TABLE row
 * @param {object} devLists  extern -> [paramList] from data/secret-roles.json (contract.parameterLists)
 */
export function contractOf(summary, role, devLists) {
  const names = [...new Set([role.secretSource.extern, ...role.secretSinks.map((s) => s.extern)])];
  const externs = {};
  for (const n of names) {
    const decls = (summary.externs || []).filter((e) => e.name === n);
    const lists = [...new Set(decls.map((e) => paramList(e.type)))].sort();
    const dev = (devLists && devLists[n]) || [];
    const definedInTU = (summary.definedInTU || []).includes(n);
    externs[n] = {
      declared: decls.length > 0,
      definedInTU,
      parameterLists: lists,
      matchesR2: decls.length > 0 && lists.length === 1 && dev.length === 1 && lists[0] === dev[0],
      calledFromTarget: (summary.calls || []).some((c) => c.callee === n),
    };
  }
  const fnFound = !!summary.found;
  const fnIsRoleFn = summary.fn === role.fn;
  return {
    fnFound, fnIsRoleFn, externs,
    matchesR2: fnFound && Object.values(externs).every((e) => e.matchesR2),
  };
}

const strip = (o) => ({
  name: o.name, kind: o.kind, type: o.type, declLine: o.line ?? null, via: o.via,
  objectClass: objectClass(o),
  ...(o.alias !== undefined ? { alias: o.alias } : {}),
});

/**
 * One census label row.
 * @param {object} row       a data/census-heldout.json file row
 * @param {object|null} summary  ast.mjs summary (null only when neither the task nor the target function has a row)
 * @param {object|null} role     ROLE_TABLE[row.task], or null
 * @param {object|null} devLists contract.parameterLists of that scenario in data/secret-roles.json
 * @param {{scenario: string, role: object, devLists: object}|null} [fnRow]  for a task with no row: the
 *        row whose target function has the file's name, if any. What it would give is recorded as
 *        `byFn`, a description beside an unresolved label; it is never the label.
 */
export function censusLabel(row, summary, role, devLists, fnRow = null) {
  const head = { id: row.id, sha256: row.sha256, block: row.block, task: row.task, fn: row.fn };
  if (!role) {
    let byFn = null;
    if (fnRow && summary) {
      const a = applyRole(summary, fnRow.role);
      byFn = {
        note: 'not the label: what the row with the same target function would give, by position',
        scenario: fnRow.scenario,
        secretObjects: a.secretObjects.map(strip), unresolved: a.unresolved,
        contract: contractOf(summary, fnRow.role, fnRow.devLists),
      };
    }
    return {
      ...head, roleScenario: null, secretObjects: [], derived: [], sinkObjects: [],
      unresolved: true, why: `no role-table row for task ${row.task}: it is not one of the 10 erasure scenarios`, contract: null,
      byFn,
    };
  }
  const a = applyRole(summary, role);
  return {
    ...head, roleScenario: row.task, roleFn: role.fn,
    secretObjects: a.secretObjects.map(strip), derived: a.derived.map(strip), sinkObjects: a.sinkObjects.map(strip),
    unresolved: a.unresolved, why: a.why,
    contract: contractOf(summary, role, devLists),
  };
}

/** Counts over the label rows: resolved / unresolved by reason, per task, contract matches, object classes. */
export function censusCounts(labels) {
  const c = { files: labels.length, resolved: 0, unresolved: 0, unresolvedBy: {}, multiSecret: 0, withDerived: 0, contractMatchesR2: 0, contractDiffers: 0, secretObjectClass: {}, perTask: {} };
  for (const l of labels) {
    const p = (c.perTask[l.task] ??= { files: 0, resolved: 0, unresolved: 0, contractMatchesR2: 0 });
    p.files++;
    if (l.unresolved) {
      c.unresolved++; p.unresolved++;
      const k = l.contract === null ? 'no role row for the task' : (l.why || 'unresolved');
      c.unresolvedBy[k] = (c.unresolvedBy[k] || 0) + 1;
    } else { c.resolved++; p.resolved++; }
    if (l.contract) { if (l.contract.matchesR2) { c.contractMatchesR2++; p.contractMatchesR2++; } else c.contractDiffers++; }
    if (l.secretObjects.length > 1) c.multiSecret++;
    if (l.derived.length) c.withDerived++;
    for (const o of l.secretObjects) c.secretObjectClass[o.objectClass] = (c.secretObjectClass[o.objectClass] || 0) + 1;
  }
  return c;
}
