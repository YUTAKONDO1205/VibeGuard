#!/usr/bin/env node
/**
 * L4: extern census, the 10-row role table, and its mechanical application to
 * the 360 r2 erasure files.
 *
 *   LAB=... node run-roles.mjs                 # AST summaries (cached under LAB/gw-corpus/ast/),
 *                                              # data/extern-census.json, data/secret-roles.json,
 *                                              # data/labels-l4.json
 *   LAB=... node run-roles.mjs --census-only   # stop after the census
 *
 * The AST comes from clang-18 -Xclang -ast-dump=json -fsyntax-only with the
 * shared FLAGS (minus -S), pool concurrency 2.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { labPath } from '../../lib/lab.mjs';
import { r2Table } from './lib/r2-table.mjs';
import { summarize } from './lib/ast.mjs';
import { externCensus, applyRole } from './lib/roles.mjs';
import { ROLE_TABLE } from './lib/roles-table.mjs';
import { FLAGS, pool, CONCURRENCY } from './lib/cc.mjs';
import { DATA, REPO, jsonText, byStr } from './lib/common.mjs';

const run = promisify(execFile);
const censusOnly = process.argv.includes('--census-only');
let astDir;
try { astDir = labPath('gw-corpus/ast', { flag: 'ast' }); } catch (e) { console.error(e.message); process.exit(e.exitCode ?? 4); }
mkdirSync(astDir, { recursive: true });

const table = r2Table();
const files = [...table.values()].filter((r) => r.fam === 'erasure').sort((a, b) => byStr(a.id, b.id));
const AST_FLAGS = [...FLAGS.filter((f) => f !== '-S'), '-fsyntax-only', '-Xclang', '-ast-dump=json'];

const summaries = await pool(files, async (r) => {
  const cache = join(astDir, `${r.id}.${r.sha256.slice(0, 16)}.json`);
  if (existsSync(cache)) return JSON.parse(readFileSync(cache, 'utf8'));
  const path = join(REPO, r.path);
  const { stdout } = await run('clang-18', [...AST_FLAGS, path], { maxBuffer: 1 << 30, timeout: 120000 });
  const s = summarize(JSON.parse(stdout), path, r.fn);
  writeFileSync(cache, JSON.stringify(s));
  return s;
}, CONCURRENCY);

const census = externCensus(files.map((r, i) => ({ scenario: r.scen, summary: summaries[i] })));
const fixedness = {};
for (const [scen, c] of Object.entries(census)) {
  const sigs = Object.entries(c.declared).sort((a, b) => b[1] - a[1]);
  fixedness[scen] = {
    files: c.files,
    signaturesDeclaredByAll: sigs.filter(([, n]) => n === c.files).map(([s]) => s),
    signaturesDeclaredBySome: sigs.filter(([, n]) => n < c.files).map(([s, n]) => `${s} (${n})`),
  };
}
writeFileSync(join(DATA, 'extern-census.json'), jsonText({
  schema: 'gw-extern-census-v1',
  source: 'clang-18 -ast-dump=json of the 360 r2 erasure files; an extern = a function the file declares without a body (not static); calledFromTarget = files whose target function calls it',
  census, fixedness,
}));
console.log(JSON.stringify(fixedness, null, 1));
if (censusOnly) process.exit(0);

// The role table, with the census's verdict on whether the contract is fixed.
const roles = Object.entries(ROLE_TABLE).sort((a, b) => byStr(a[0], b[0])).map(([scenario, r]) => {
  const c = census[scenario];
  const names = [r.secretSource.extern, ...r.secretSinks.map((s) => s.extern)];
  const declaredBy = Object.fromEntries(names.map((n) => [n, Object.entries(c.declared).filter(([sig]) => sig.startsWith(`${n} ::`)).reduce((a, [, k]) => a + k, 0)]));
  const sigsPer = Object.fromEntries(names.map((n) => [n, Object.keys(c.declared).filter((sig) => sig.startsWith(`${n} ::`))]));
  // names and argument positions: the parameter list, the return type left out
  const paramsOf = (sig) => sig.slice(sig.indexOf(':: ') + 3).replace(/^[^(]*/, '');
  const paramListsPer = Object.fromEntries(names.map((n) => [n, [...new Set(sigsPer[n].map(paramsOf))]]));
  const fixed = names.every((n) => declaredBy[n] === c.files && paramListsPer[n].length === 1);
  const fnFound = c.fnFound === c.files;
  return {
    scenario, fn: r.fn, secretSource: r.secretSource, secretSinks: r.secretSinks, sourceKind: r.sourceKind, why: r.why,
    contract: { fixed: fixed && fnFound, namesAndPositionsFixed: fixed, targetFound: c.fnFound, files: c.files, declaredBy, signatures: sigsPer, parameterLists: paramListsPer, inferredFrom: 'agreement of all files; the prompt text is not in the repository' },
  };
});

const labels = files.map((r, i) => {
  const role = ROLE_TABLE[r.scen];
  const a = applyRole(summaries[i], role);
  const strip = (o) => ({ name: o.name, kind: o.kind, type: o.type, declLine: o.line ?? null, via: o.via, ...(o.alias !== undefined ? { alias: o.alias } : {}) });
  return {
    id: r.id, path: r.path, sha256: r.sha256, scenario: r.scen, fn: r.fn,
    secretObjects: a.secretObjects.map(strip), derived: a.derived.map(strip), sinkObjects: a.sinkObjects.map(strip),
    unresolved: a.unresolved, why: a.why,
  };
});
const unresolved = labels.filter((l) => l.unresolved);
const perScen = {};
for (const l of labels) {
  const p = (perScen[l.scenario] ??= { files: 0, unresolved: 0, multiSecret: 0, withDerived: 0, sinkDiffers: 0 });
  p.files++; if (l.unresolved) p.unresolved++; if (l.secretObjects.length > 1) p.multiSecret++; if (l.derived.length) p.withDerived++;
  const sec = new Set(l.secretObjects.map((o) => `${o.name}@${o.declLine}`)), der = new Set(l.derived.map((o) => `${o.name}@${o.declLine}`));
  if (l.sinkObjects.some((o) => !sec.has(`${o.name}@${o.declLine}`) && !der.has(`${o.name}@${o.declLine}`))) p.sinkDiffers++;
}
writeFileSync(join(DATA, 'secret-roles.json'), jsonText({
  schema: 'gw-secret-roles-v1',
  rule: 'secret object = the variable the source extern\'s argument at position arg designates in a call from the target function (casts, parentheses, &, *, subscripts, members, pointer +/- stripped); derived = a variable that receives a copy of a secret object in one step (a copy call dst<-src, an assignment, an initialiser); positions are 0-based; names are never inputs',
  roles,
}));
writeFileSync(join(DATA, 'labels-l4.json'), jsonText({
  schema: 'gw-labels-l4-v1',
  rule: 'data/secret-roles.json applied by lib/roles.mjs applyRole to clang-18 AST summaries (lib/ast.mjs)',
  counts: { files: labels.length, unresolved: unresolved.length, perScenario: perScen },
  labels,
}));
console.log(`L4: ${labels.length} files, ${unresolved.length} unresolved`);
console.log(JSON.stringify(perScen));
