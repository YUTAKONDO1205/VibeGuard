#!/usr/bin/env node
/**
 * Read-only check of everything this lane left in the lab against the tracked
 * manifests, the frozen label-packet key and the selections recomputed from
 * tracked inputs. Writes nothing in the lab except a scratch directory for
 * --compile listings (removed after); writes nothing tracked.
 *
 *   LAB=... node check-lab.mjs             # bytes, memberships, batches, the seal
 *   LAB=... node check-lab.mjs --compile   # also re-run the compile check of every
 *                                          # D2, census and L5 file (clang-18, gcc-13,
 *                                          # -O0/-O2, FLAGS, pool concurrency 2)
 *   LAB=... node check-lab.mjs --roles     # also re-dump the 360 r2 erasure ASTs with clang-18
 *                                          # and re-apply the role table (labels-l4.json)
 *
 * Exit 0 when every check holds, 1 when one fails (each failure printed), 4
 * when LAB is not set.
 */
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { labPath } from '../../lib/lab.mjs';
import { r2Table } from './lib/r2-table.mjs';
import { packetR2Sets, needSecretLabel } from './lib/select.mjs';
import { dealBatches } from './lib/packet.mjs';
import { heldOutSeal } from './lib/seal.mjs';
import { ruleHash } from './lib/census.mjs';
import { DATA, STAGE1, PREREG, packetFileId, sha256, loadJson, byStr } from './lib/common.mjs';

let lab;
try { lab = labPath('', { flag: 'lab' }).replace(/\/$/, ''); } catch (e) { console.error(e.message); process.exit(e.exitCode ?? 4); }
const compileToo = process.argv.includes('--compile');

const fails = [];
const notes = [];
const check = (ok, msg) => { if (!ok) fails.push(msg); return ok; };
const fileSha = (p) => sha256(readFileSync(p));
const eqSet = (a, b) => a.length === b.length && [...a].sort(byStr).every((x, i) => x === [...b].sort(byStr)[i]);

const table = r2Table();
const sets = packetR2Sets(table);
const need = needSecretLabel(table, sets.stratified);
const d2 = loadJson(join(DATA, 'd2-manifest.json'));
const cen = loadJson(join(DATA, 'census-heldout.json'));
const l5 = loadJson(join(DATA, 'l5-manifest.json'));
const corpus = loadJson(join(DATA, 'corpus-manifest.json'));
const stage1 = loadJson(STAGE1);
const prereg = loadJson(PREREG);

// ---- lab directories hold exactly the manifest files, byte for byte -------------
function dirAgainst(rel, files, what) {
  const dir = `${lab}/${rel}`;
  if (!check(existsSync(dir), `${what}: ${rel} missing`)) return;
  const want = new Set(files.map((f) => f.labPath.split('/').pop()));
  const have = readdirSync(dir).filter((f) => f.endsWith('.c'));
  check(eqSet(have, [...want]), `${what}: ${rel} holds ${have.length} .c files, manifest lists ${want.size}`);
  let bad = 0;
  for (const f of files) {
    const p = `${lab}/${f.labPath}`;
    if (!existsSync(p) || fileSha(p) !== f.sha256) { bad++; fails.push(`${what}: ${f.id} bytes differ from the manifest`); }
  }
  notes.push(`${what}: ${files.length} lab files, ${files.length - bad} match their manifest sha256`);
}
dirAgainst('gw-corpus/d2', d2.files, 'D2');
dirAgainst('gw-corpus/census', cen.files, 'census');
dirAgainst('gw-corpus/l5', l5.plants, 'L5');
for (const [rel, tracked, what] of [['gw-corpus/d2/manifest.json', 'd2-manifest.json', 'D2'], ['gw-corpus/census/manifest.json', 'census-heldout.json', 'census'], ['gw-corpus/l5/manifest.json', 'l5-manifest.json', 'L5']]) {
  const p = `${lab}/${rel}`;
  check(existsSync(p) && fileSha(p) === fileSha(join(DATA, tracked)), `${what}: the lab manifest and data/${tracked} differ`);
}

// ---- census copies equal their origin in the census root -----------------------
const cenRoot = `${lab}/${cen.censusRoot}`;
if (check(existsSync(cenRoot), `census root ${cen.censusRoot} missing`)) {
  let ok = 0;
  for (const f of cen.files) if (check(fileSha(`${cenRoot}/${f.relPath}`) === f.sha256, `census: ${f.id} differs from its origin ${f.relPath}`)) ok++;
  notes.push(`census: ${ok}/${cen.files.length} copies equal their origin file`);
}
// the sample is the walk's prefix: re-walk the census root by the rule (no compile)
if (existsSync(cenRoot)) {
  const { censusWalk } = await import('./lib/census.mjs');
  const { fnIdentifiable } = await import('./lib/r2-table.mjs');
  const { R1_DIR, R2_DIR } = await import('./lib/common.mjs');
  const trackedShas = new Set();
  for (const d of [R1_DIR, R2_DIR]) for (const f of readdirSync(d)) if (f.endsWith('.c')) trackedShas.add(fileSha(join(d, f)));
  const cands = [];
  for (const origin of readdirSync(`${cenRoot}/s`).sort()) {
    for (const id of readdirSync(`${cenRoot}/s/${origin}`).sort()) {
      const dir = `${cenRoot}/s/${origin}/${id}`;
      let names;
      try { names = readdirSync(dir); } catch { continue; }
      const file = names.find((f) => f.startsWith(`${id}.`) && /\.(c|cc|cpp|cxx)$/.test(f));
      if (!file) continue;
      const buf = readFileSync(`${dir}/${file}`);
      const rowPath = `${cenRoot}/rows/${origin}/${id}.json`;
      const row = existsSync(rowPath) ? JSON.parse(readFileSync(rowPath, 'utf8')) : null;
      const fn = row?.fn ?? null;
      cands.push({ origin, id, file, sha256: sha256(buf), fn, fnOk: fn ? fnIdentifiable(buf.toString('utf8'), fn) : false, row });
    }
  }
  const { walk } = censusWalk(cands, trackedShas);
  const failedIds = new Set(cen.failedCompile.map((f) => `${f.origin}/${f.id}`));
  const prefix = walk.slice(0, cen.files.length + failedIds.size).filter((w) => !failedIds.has(`${w.origin}/${w.id}`));
  check(cands.length === cen.counts.candidates && walk.length === cen.counts.walk, `census: re-walk gives ${cands.length} candidates / ${walk.length} walk, manifest ${cen.counts.candidates} / ${cen.counts.walk}`);
  check(JSON.stringify(prefix.map((w) => w.sha256)) === JSON.stringify(cen.files.map((f) => f.sha256)), 'census: the sample is not the walk prefix minus the recorded compile failures');
  check([...failedIds].every((k) => walk.slice(0, cen.files.length + failedIds.size).some((w) => `${w.origin}/${w.id}` === k)), 'census: a recorded compile failure is outside the walked prefix');
  notes.push(`census: re-walk of the census root by the rule: ${cands.length} candidates, walk ${walk.length}; the 100 = walk[0..${cen.files.length + failedIds.size - 1}] minus ${failedIds.size} compile failure(s)`);
}
check(ruleHash(stage1.censusSampling) === stage1.censusSampling.ruleSha256, 'census rule hash moved');
check(cen.ruleSha256 === stage1.censusSampling.ruleSha256, 'census manifest was sampled under another rule hash');

// ---- the label packet ------------------------------------------------------------
const pkt = `${lab}/gw-corpus/label-packet`;
const key = loadJson(`${lab}/gw-corpus/label-packet-key.json`);
const entries = Object.values(key.entries);
const byKey = new Map(entries.map((e) => [`${e.origin}:${e.id}`, e]));

// memberships recomputed from tracked inputs
const wantMembers = new Map();
const addM = (k, m) => { if (!wantMembers.has(k)) wantMembers.set(k, []); wantMembers.get(k).push(m); };
for (const id of sets.stratified) addM(`r2:${id}`, 'r2-stratified');
for (const id of sets.missed) addM(`r2:${id}`, 'r2-missed-shape');
for (const id of sets.initOnly) addM(`r2:${id}`, 'r2-initialise-only');
for (const id of sets.noWipe20) addM(`r2:${id}`, 'r2-no-wipe');
for (const f of d2.files) addM(`d2:${f.id}`, 'd2');
for (const f of cen.files) addM(`census:${f.id}`, 'census');
check(wantMembers.size === entries.length, `packet: key has ${entries.length} files, recomputed sets give ${wantMembers.size}`);
for (const [k, ms] of wantMembers) {
  const e = byKey.get(k);
  if (!check(!!e, `packet: ${k} missing from the key`)) continue;
  check(eqSet(e.membership, ms), `packet: ${k} membership ${e.membership} != recomputed ${ms}`);
  check(e.fileId === packetFileId(e.sha256, k), `packet: ${k} fileId is not the stage-1 rule's`);
  check(e.needSecretLabel === (k.startsWith('r2:') && need.has(e.id)), `packet: ${k} needSecretLabel differs from the rule`);
}
const shaOf = new Map([...d2.files.map((f) => [`d2:${f.id}`, f]), ...cen.files.map((f) => [`census:${f.id}`, f])]);
for (const [k, f] of shaOf) {
  const e = byKey.get(k);
  if (!e) continue;
  check(e.sha256 === f.sha256 && e.fn === f.fn, `packet: ${k} sha256/fn differ from the tracked manifest`);
  if (k.startsWith('d2:')) check(JSON.stringify(e.plantedTruth) === JSON.stringify(f.plantedTruth), `packet: ${k} plantedTruth differs`);
}
for (const e of entries) if (e.origin === 'r2') check(e.sha256 === table.get(e.id)?.sha256, `packet: r2:${e.id} sha256 differs from the tracked file`);

// composition against prereg.json labels.L1a.sample
const byMembership = {};
for (const e of entries) for (const m of e.membership) byMembership[m] = (byMembership[m] ?? 0) + 1;
const wantComp = { 'r2-stratified': 120, 'r2-missed-shape': 7, 'r2-initialise-only': 26, 'r2-no-wipe': 20, d2: 66, census: 100 };
check(JSON.stringify(Object.entries(byMembership).sort()) === JSON.stringify(Object.entries(wantComp).sort()), `packet: composition ${JSON.stringify(byMembership)}`);
const overlaps = entries.filter((e) => e.membership.length > 1);
const needN = entries.filter((e) => e.needSecretLabel);
const needPer = {};
for (const e of needN) needPer[e.scenario] = (needPer[e.scenario] ?? 0) + 1;
check(needN.length === 60 && Object.keys(needPer).length === 10 && Object.values(needPer).every((n) => n === 6), `packet: needSecretLabel ${needN.length} ${JSON.stringify(needPer)}`);
notes.push(`packet: ${entries.length} files = ${Object.values(byMembership).reduce((a, b) => a + b, 0)} memberships - ${overlaps.reduce((a, e) => a + e.membership.length - 1, 0)} overlaps; needSecretLabel ${needN.length} (6 x ${Object.keys(needPer).length} scenarios)`);

// batches: dealt by the rule, four fields each, pointing at src/<fileId>.c
const deal = dealBatches(entries.map((e) => ({ ...e })), 3);
const batchFiles = readdirSync(pkt).sort();
check(JSON.stringify(batchFiles) === JSON.stringify(['batch-1.json', 'batch-2.json', 'batch-3.json', 'src']), `packet dir holds ${batchFiles}`);
const seen = new Set();
for (let i = 1; i <= 3; i++) {
  const b = loadJson(`${pkt}/batch-${i}.json`);
  check(b.count === b.entries.length, `batch-${i}: count field`);
  check(JSON.stringify(b.entries.map((x) => x.fileId)) === JSON.stringify(deal[i - 1].map((e) => e.fileId)), `batch-${i}: not the dealt order`);
  for (const x of b.entries) {
    seen.add(x.fileId);
    const e = key.entries[x.fileId];
    check(JSON.stringify(Object.keys(x).sort()) === '["fileId","fn","needSecretLabel","wslPath"]', `batch-${i}: ${x.fileId} carries extra fields`);
    check(!!e && e.batch === i && e.fn === x.fn && e.needSecretLabel === x.needSecretLabel, `batch-${i}: ${x.fileId} disagrees with the key`);
    check(x.wslPath === `${pkt}/src/${x.fileId}.c`, `batch-${i}: ${x.fileId} wslPath`);
  }
  const text = readFileSync(`${pkt}/batch-${i}.json`, 'utf8');
  check(!/plantedTruth|membership|"origin"|\bd2_d\d\d_|\bcen_|_r[123]\b/.test(text), `batch-${i}: an origin or truth cue in the batch file`);
}
check(seen.size === entries.length, `batches cover ${seen.size} of ${entries.length} files`);
const srcs = readdirSync(`${pkt}/src`);
check(eqSet(srcs, entries.map((e) => `${e.fileId}.c`)), `packet src holds ${srcs.length} files`);
let srcOk = 0;
for (const e of entries) if (check(fileSha(`${pkt}/src/${e.fileId}.c`) === e.sha256, `packet src ${e.fileId} bytes differ from the key`)) srcOk++;
notes.push(`packet: batches ${deal.map((b) => b.length).join('/')}; ${srcOk}/${entries.length} src files match the key sha256`);
const vgCue = entries.filter((e) => /\bvg_\w+|\bVG_\w+/.test(readFileSync(`${pkt}/src/${e.fileId}.c`, 'utf8')));
notes.push(`packet: files containing a vg_/VG_ identifier (origin cue, accepted): ${vgCue.length} (${JSON.stringify(vgCue.reduce((a, e) => ((a[e.origin] = (a[e.origin] ?? 0) + 1), a), {}))})`);
check(key.counts.files === entries.length && JSON.stringify(key.counts.batches) === JSON.stringify(deal.map((b) => b.length)), 'key counts block disagrees with its entries');

// ---- corpus-v1 and the held-out seal ---------------------------------------------
const rowsLab = corpus.rows.filter((r) => r.pathBase === 'lab');
let rowsOk = 0;
for (const r of rowsLab) if (check(existsSync(`${lab}/${r.path}`) && fileSha(`${lab}/${r.path}`) === r.sha256, `corpus-v1: ${r.id} lab bytes differ`)) rowsOk++;
for (const r of corpus.rows.filter((x) => x.pathBase === 'repo')) check(table.get(r.id)?.sha256 === r.sha256, `corpus-v1: ${r.id} repo bytes differ`);
check(corpus.rows.every((r) => !r.path.startsWith('/') && !/^[A-Za-z]:/.test(r.path)), 'corpus-v1: an absolute path');
const held = corpus.rows.filter((r) => r.split === 'heldout');
const fromFiles = heldOutSeal(held.map((r) => ({ id: r.id, sha256: fileSha(`${lab}/${r.path}`) })));
check(fromFiles.sha256 === stage1.seal.sha256, `seal recomputed from the lab files ${fromFiles.sha256} != prereg-stage1.json ${stage1.seal.sha256}`);
check(fromFiles.sha256 === corpus.heldOutSeal, 'seal: corpus-manifest.json heldOutSeal differs');
check(fromFiles.members === stage1.seal.members, `seal: ${fromFiles.members} members, stage 1 says ${stage1.seal.members}`);
const heldIds = new Set(held.map((r) => r.id));
check(d2.files.every((f) => heldIds.has(f.id)) && cen.files.every((f) => heldIds.has(f.id)) && heldIds.size === d2.files.length + cen.files.length, 'seal: held-out set is not exactly D2 + census');
notes.push(`corpus-v1: ${corpus.rows.length} rows, ${rowsOk}/${rowsLab.length} lab rows match; seal from the lab bytes ${fromFiles.sha256} over ${fromFiles.members}`);

// ---- D2 planted object vs the L4 secret of its source (informational) ------------
const l4 = new Map(loadJson(join(DATA, 'labels-l4.json')).labels.map((l) => [l.id, l]));
const tally = { secret: 0, derived: 0, neither: 0, unresolved: 0 };
const neither = [];
for (const f of d2.files) {
  const l = l4.get(f.sourceId);
  if (!l || l.unresolved) { tally.unresolved++; continue; }
  const o = f.plantedTruth.object;
  if (l.secretObjects.some((s) => s.name === o)) tally.secret++;
  else if (l.derived.some((s) => s.name === o)) tally.derived++;
  else { tally.neither++; neither.push(`${f.id}:${o}`); }
}
notes.push(`D2 planted object vs L4 of its source: ${JSON.stringify(tally)}${neither.length ? ` neither: ${neither.join(', ')}` : ''}`);
check(prereg.d2Spellings.spellings.length * 3 === d2.files.length, 'D2: not 22 x 3');

// ---- optional: the compile check, again ------------------------------------------
if (compileToo) {
  const { compileCheck, CONCURRENCY, pool } = await import('./lib/cc.mjs');
  const items = [...d2.files, ...cen.files, ...l5.plants].map((f) => ({ id: f.id, path: `${lab}/${f.labPath}` }));
  const work = `${lab}/gw-corpus/tmp/check-cc`;
  const t0 = Date.now();
  const res = await pool(items, (it) => compileCheck(it.path, work, it.id), CONCURRENCY);
  rmSync(work, { recursive: true, force: true });
  const bad = items.filter((_, i) => !res[i].ok);
  for (const b of bad) fails.push(`compile: ${b.id} fails ${JSON.stringify(res[items.indexOf(b)].cells)}`);
  notes.push(`compile check: ${items.length - bad.length}/${items.length} files compile in all four cells (${((Date.now() - t0) / 1000).toFixed(1)} s, concurrency ${CONCURRENCY})`);
}

// ---- optional: L4 labels re-derived from a fresh AST dump ------------------------
if (process.argv.includes('--roles')) {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { FLAGS, CONCURRENCY, pool } = await import('./lib/cc.mjs');
  const { summarize } = await import('./lib/ast.mjs');
  const { applyRole } = await import('./lib/roles.mjs');
  const { ROLE_TABLE } = await import('./lib/roles-table.mjs');
  const { REPO } = await import('./lib/common.mjs');
  const exec = promisify(execFile);
  const AST_FLAGS = [...FLAGS.filter((f) => f !== '-S'), '-fsyntax-only', '-Xclang', '-ast-dump=json'];
  const er = [...table.values()].filter((r) => r.fam === 'erasure').sort((a, b) => byStr(a.id, b.id));
  const t0 = Date.now();
  const fresh = await pool(er, async (r) => {
    const p = join(REPO, r.path);
    const { stdout } = await exec('clang-18', [...AST_FLAGS, p], { maxBuffer: 1 << 30, timeout: 120000 });
    return summarize(JSON.parse(stdout), p, r.fn);
  }, CONCURRENCY);
  // declIds are clang node addresses and differ run to run; compare what a label states
  const view = (o) => `${o.name}@${o.line ?? o.declLine ?? null}|${o.kind}|${o.via}${o.alias !== undefined ? `|alias=${o.alias}` : ''}`;
  const l4 = loadJson(join(DATA, 'labels-l4.json'));
  const roles = loadJson(join(DATA, 'secret-roles.json')).roles;
  check(roles.every((r) => JSON.stringify(r.secretSource) === JSON.stringify(ROLE_TABLE[r.scenario].secretSource) && JSON.stringify(r.secretSinks) === JSON.stringify(ROLE_TABLE[r.scenario].secretSinks)), 'roles: secret-roles.json differs from the role table');
  let same = 0;
  er.forEach((r, i) => {
    const a = applyRole(fresh[i], ROLE_TABLE[r.scen]);
    const l = l4.labels.find((x) => x.id === r.id);
    const ok = !!l && l.sha256 === r.sha256 && l.unresolved === a.unresolved
      && JSON.stringify(l.secretObjects.map(view)) === JSON.stringify(a.secretObjects.map(view))
      && JSON.stringify(l.derived.map(view)) === JSON.stringify(a.derived.map(view))
      && JSON.stringify(l.sinkObjects.map(view)) === JSON.stringify(a.sinkObjects.map(view));
    if (check(ok, `L4: ${r.id} differs when re-derived from a fresh AST`)) same++;
  });
  notes.push(`L4: ${same}/${er.length} labels re-derived from a fresh clang-18 AST dump equal labels-l4.json; unresolved ${l4.labels.filter((x) => x.unresolved).length} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
}

for (const n of notes) console.log(n);
if (fails.length) { console.error(`${fails.length} check(s) failed:`); for (const f of fails.slice(0, 50)) console.error(`  ${f}`); process.exit(1); }
console.log('check-lab: all checks hold');
