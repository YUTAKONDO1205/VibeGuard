#!/usr/bin/env node
/**
 * Post-hoc (written after stage 4; scoreboard/REVIEW.md §11): L4 for the 100
 * census held-out files, by the procedure run-roles.mjs uses for the 360 r2
 * erasure files. The role table (lib/roles-table.mjs, data/secret-roles.json)
 * is not changed and nothing is learnt from the census: each file's census task
 * picks its row, and lib/roles.mjs applyRole applies it by argument position.
 * A task outside the 10 erasure scenarios is unresolved, with the reason.
 *
 *   LAB=... node run-roles-census.mjs           # writes data/labels-l4-census.json;
 *                                               # AST summaries cached under LAB/gw-corpus/ast-census/
 *   LAB=... node run-roles-census.mjs --check   # fresh clang-18 dumps, no cache; compares with the
 *                                               # tracked file and writes nothing
 *
 * The AST comes from clang-18 -Xclang -ast-dump=json -fsyntax-only with the
 * shared FLAGS (minus -S), as in run-roles.mjs. The census files are read from
 * the lab (data/census-heldout.json labPath) and must have the sha256 recorded
 * there.
 *
 * Exit: 0 written (or --check reproduced the tracked file); 2 a census file's
 * bytes differ from data/census-heldout.json (nothing written); 4 bad argument
 * or LAB not set; 5 --check found a difference, or clang-18 or an input could
 * not be read.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { labPath } from '../../lib/lab.mjs';
import { summarize } from './lib/ast.mjs';
import { ROLE_TABLE } from './lib/roles-table.mjs';
import { censusLabel, censusCounts } from './lib/roles-census.mjs';
import { FLAGS, pool, CONCURRENCY } from './lib/cc.mjs';
import { DATA, jsonText, byStr, sha256 } from './lib/common.mjs';

const run = promisify(execFile);
const OUT_NAME = 'labels-l4-census.json';

const argv = process.argv.slice(2);
const check = argv.includes('--check');
for (const a of argv) if (a !== '--check') { console.error(`run-roles-census: unknown argument ${a}`); process.exit(4); }

let astDir;
try { astDir = labPath('gw-corpus/ast-census', { flag: 'ast' }); } catch (e) { console.error(e.message); process.exit(4); }
const labFile = (rel) => labPath(rel, { flag: 'census file' });

let censusBuf, rolesBuf;
try {
  censusBuf = readFileSync(join(DATA, 'census-heldout.json'));
  rolesBuf = readFileSync(join(DATA, 'secret-roles.json'));
} catch (e) { console.error(`run-roles-census: ${e.message}`); process.exit(5); }
const census = JSON.parse(censusBuf.toString('utf8'));
const roles = JSON.parse(rolesBuf.toString('utf8'));
const devListsOf = new Map(roles.roles.map((r) => [r.scenario, r.contract.parameterLists]));
const rows = [...census.files].sort((a, b) => byStr(a.id, b.id));

// every census file must still be the byte string that was sampled
const paths = new Map();
for (const r of rows) {
  const p = labFile(r.labPath);
  let buf;
  try { buf = readFileSync(p); } catch (e) { console.error(`run-roles-census: ${r.id}: ${e.message}`); process.exit(5); }
  if (sha256(buf) !== r.sha256) { console.error(`run-roles-census: ${r.id}: sha256 differs from data/census-heldout.json; nothing written`); process.exit(2); }
  paths.set(r.id, p);
}

const AST_FLAGS = [...FLAGS.filter((f) => f !== '-S'), '-fsyntax-only', '-Xclang', '-ast-dump=json'];
if (!check) mkdirSync(astDir, { recursive: true });

let failed = null;
// the row whose target function has the file's name (for a task with no row: described, never the label)
const fnRowOf = (r) => {
  const hit = Object.entries(ROLE_TABLE).find(([, x]) => x.fn === r.fn);
  return hit ? { scenario: hit[0], role: hit[1], devLists: devListsOf.get(hit[0]) || null } : null;
};

const summaries = await pool(rows, async (r) => {
  if (!ROLE_TABLE[r.task] && !fnRowOf(r)) return null; // nothing to apply: no AST is needed
  const path = paths.get(r.id);
  const cache = join(astDir, `${r.id}.${r.sha256.slice(0, 16)}.json`);
  if (!check && existsSync(cache)) return JSON.parse(readFileSync(cache, 'utf8'));
  let stdout;
  try { ({ stdout } = await run('clang-18', [...AST_FLAGS, path], { maxBuffer: 1 << 30, timeout: 120000 })); }
  catch (e) { failed = failed || `${r.id}: clang-18 -ast-dump failed (${String(e.message).slice(0, 120)})`; return null; }
  const s = summarize(JSON.parse(stdout), path, r.fn);
  if (!check) { writeFileSync(`${cache}.tmp-${process.pid}`, JSON.stringify(s)); renameSync(`${cache}.tmp-${process.pid}`, cache); }
  return s;
}, CONCURRENCY);
if (failed) { console.error(`run-roles-census: ${failed}`); process.exit(5); }

const labels = rows.map((r, i) => censusLabel(r, summaries[i], ROLE_TABLE[r.task] || null, devListsOf.get(r.task) || null, ROLE_TABLE[r.task] ? null : fnRowOf(r)));
const counts = censusCounts(labels);

const text = jsonText({
  schema: 'gw-labels-l4-census-v1',
  postHoc: 'written after stage 4 (scoreboard/REVIEW.md §11): the census files had no L4 in the pre-registered record; this file adds it beside data/labels-l4.json, which is unchanged',
  rule: 'data/secret-roles.json applied by lib/roles.mjs applyRole to clang-18 AST summaries (lib/ast.mjs), as data/labels-l4.json; the role row is the one whose scenario is the file\'s census task (data/census-heldout.json task); a task with no row is unresolved; names are never inputs',
  contractCheck: 'per file, against the r2 parameter lists of data/secret-roles.json: the role\'s externs declared in the file without a body, with one parameter list equal to r2\'s, and the target function found; recorded beside the label, never an input to it',
  t4Unit: 'a file is a T4 unit when it is resolved (unresolved false); a unit whose secret object is not among the scored candidates is reported by the scorer as such, never dropped',
  inputs: { censusHeldout: { path: 'data/census-heldout.json', sha256: sha256(censusBuf) }, secretRoles: { path: 'data/secret-roles.json', sha256: sha256(rolesBuf) } },
  counts,
  labels,
});

const labRoot = (process.env.LAB || '').trim();
if ((labRoot && text.includes(labRoot)) || /\/root\/|\/home\/|\/mnt\//.test(text)) { console.error('run-roles-census: the output would carry an absolute path; nothing written'); process.exit(5); }

const target = join(DATA, OUT_NAME);
if (check) {
  const prev = existsSync(target) ? readFileSync(target, 'utf8') : null;
  if (prev === text) { console.log(`check: data/${OUT_NAME} reproduced exactly from fresh AST dumps (${labels.length} files)`); process.exit(0); }
  console.error(`check: data/${OUT_NAME} ${prev === null ? 'is missing' : 'differs from a fresh run'}`);
  process.exit(5);
}
writeFileSync(`${target}.tmp-${process.pid}`, text);
renameSync(`${target}.tmp-${process.pid}`, target);
console.log(`L4 census: ${counts.files} files, ${counts.resolved} resolved, ${counts.unresolved} unresolved ${JSON.stringify(counts.unresolvedBy)}; contract matches r2 in ${counts.contractMatchesR2}, differs in ${counts.contractDiffers}`);
console.log(JSON.stringify(counts.perTask));
process.exit(0);
