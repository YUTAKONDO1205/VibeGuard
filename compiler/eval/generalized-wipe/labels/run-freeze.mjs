#!/usr/bin/env node
/**
 * Freeze the L1a labels (prereg.json labels.L1a, labels.L4 audit).
 *
 *   LAB=... node run-freeze.mjs            compute, then write the frozen labels and the tracked records
 *   LAB=... node run-freeze.mjs --check    recompute and compare with the tracked records; write nothing
 *
 * Inputs (lab): gw-labels/raw/A.json, gw-labels/raw/B.json (the two labellers'
 * returns, [{fileId, fn, erasers, secretObjects?, derived?, uncertain, note?}]),
 * gw-corpus/label-packet-key.json. Tracked: adjudication.json,
 * ../corpus/data/labels-l4.json. Statements come from ../base/lib/stmts.mjs
 * (runs clang-18 -fsyntax-only), so this runs where clang-18 is.
 *
 * Outputs: lab gw-labels/labels-v1.json (every packet file); tracked
 * data/agreement.json, data/labels-dev.json (r2 files only, by r2 id) and
 * data/freeze.json (sha256 of the lab files, the held-out part included, so a
 * later change to the held-out labels is visible). Held-out labels stay in the
 * lab until the scoreboard reads them.
 *
 * Exit 0 ok; 3 a disagreement without an adjudication (nothing written);
 * 4 LAB missing; 5 --check mismatch.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { labPath } from '../../lib/lab.mjs';
import { enumerateStmts } from '../base/lib/stmts.mjs';
import { pool } from '../base/lib/cells.mjs';
import { addTables, cohenKappa, consensus, mapEraser, nameSet, sameSet, unitTable } from './lib/agree.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA = join(HERE, 'data');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const json = (o) => `${JSON.stringify(o, null, 1)}\n`;
const check = process.argv.includes('--check');

let rawDir, keyPath, outPath;
try {
  rawDir = labPath('gw-labels/raw', { flag: 'raw' });
  keyPath = labPath('gw-corpus/label-packet-key.json', { flag: 'key' });
  outPath = labPath('gw-labels/labels-v1.json', { flag: 'out' });
} catch (e) { console.error(e.message); process.exit(e.exitCode ?? 4); }

const rawBytes = { A: readFileSync(join(rawDir, 'A.json')), B: readFileSync(join(rawDir, 'B.json')) };
const raw = { A: JSON.parse(rawBytes.A), B: JSON.parse(rawBytes.B) };
const key = JSON.parse(readFileSync(keyPath, 'utf8')).entries;
const adjDoc = JSON.parse(readFileSync(join(HERE, 'adjudication.json'), 'utf8'));
const l4 = JSON.parse(readFileSync(resolve(HERE, '../corpus/data/labels-l4.json'), 'utf8'));
const l4ById = new Map(l4.labels.map((x) => [x.id, x]));

const byFile = new Map();
for (const role of ['A', 'B']) for (const f of raw[role]) {
  if (!byFile.has(f.fileId)) byFile.set(f.fileId, {});
  if (byFile.get(f.fileId)[role]) throw new Error(`${role} labelled ${f.fileId} twice`);
  byFile.get(f.fileId)[role] = f;
}
const fileIds = Object.keys(key).sort();
const missing = fileIds.filter((id) => !byFile.get(id)?.A || !byFile.get(id)?.B);
if (missing.length) { console.error(`files without both labels: ${missing.join(' ')}`); process.exit(3); }

const lab = process.env.LAB.replace(/\/+$/, '');
const srcOf = (fid) => join(lab, 'gw-corpus/label-packet/src', `${fid}.c`);
const recs = await pool(fileIds, async (fid) => enumerateStmts(srcOf(fid), key[fid].fn), 8);

const strata = {};
const files = [];
const pendingAll = [];
const unmappedRanges = { agreed: 0, oneSided: 0, byOrigin: {} };
const howCount = {};
fileIds.forEach((fid, i) => {
  const k = key[fid], { A, B } = byFile.get(fid), stmts = recs[i].stmts;
  const pos = { A: new Set(), B: new Set() };
  for (const [role, labd] of [['A', A], ['B', B]]) for (const e of labd.erasers) {
    const m = mapEraser(stmts, e);
    howCount[m.how] = (howCount[m.how] || 0) + 1;
    m.ids.forEach((id) => pos[role].add(id));
  }
  const t = unitTable(stmts, pos.A, pos.B);
  const adj = adjDoc.decisions.filter((d) => d.fileId === fid);
  const c = consensus(stmts, A, B, adj);
  if (c.pending.length) pendingAll.push({ fileId: fid, pending: c.pending });
  const inactive = c.erasers.filter((e) => e.inactiveBranch).length;
  if (inactive) { unmappedRanges.agreed += inactive; unmappedRanges.byOrigin[k.origin] = (unmappedRanges.byOrigin[k.origin] || 0) + inactive; }
  unmappedRanges.oneSided += c.applied.filter((x) => x.range).length + c.pending.filter((x) => x.range).length;
  const s = (strata[k.origin] ??= { files: 0, filesAllAgree: 0, tables: [] });
  s.files++; if (!t.disagreements.length) s.filesAllAgree++; s.tables.push(t);
  files.push({ fid, k, A, B, t, c, nStmts: stmts.length });
});
if (pendingAll.length) {
  console.error(`unadjudicated disagreements in ${pendingAll.length} files (nothing written):`);
  for (const p of pendingAll) console.error(`  ${p.fileId} ${key[p.fileId].fn} ${JSON.stringify(p.pending)}`);
  process.exit(3);
}

const total = addTables(files.map((f) => f.t));
const strataOut = Object.fromEntries(Object.entries(strata).sort().map(([o, s]) => {
  const tt = addTables(s.tables);
  return [o, { files: s.files, filesAllAgree: s.filesAllAgree, ...tt, kappa: cohenKappa(tt) }];
}));

// L4 audit: the 60 needSecretLabel files.
// The role table's derived list also carries pointers set to the secret, flagged
// alias:true; the labellers' brief defined derived as a copy of the content, so
// aliases are compared apart.
const audit = { files: 0, secretAeqB: 0, derivedAeqB: 0, secretEqRoleTable: 0, derivedEqRoleTableNoAlias: 0, roleTableAliases: 0, derivedDiffers: [] };
for (const f of files) {
  if (!f.k.needSecretLabel) continue;
  audit.files++;
  const m = l4ById.get(f.k.id);
  const copies = (m?.derived || []).filter((d) => !d.alias);
  audit.roleTableAliases += (m?.derived || []).length - copies.length;
  if (sameSet(f.A.secretObjects, f.B.secretObjects)) audit.secretAeqB++;
  if (sameSet(f.A.derived, f.B.derived)) audit.derivedAeqB++;
  if (sameSet(f.A.secretObjects, m?.secretObjects) && sameSet(f.B.secretObjects, m?.secretObjects)) audit.secretEqRoleTable++;
  if (sameSet(f.A.derived, copies) && sameSet(f.B.derived, copies)) audit.derivedEqRoleTableNoAlias++;
  else audit.derivedDiffers.push({ id: f.k.id, labellers: nameSet(f.A.derived), roleTable: nameSet(copies) });
}
audit.secretKappaNote = 'Each file has one secret object in all three sources; agreement is reported as counts, kappa over one category is undefined.';

const labelsV1 = {
  schema: 'labels-v1',
  rule: 'prereg.json labels.L1a; consensus of labellers A and B on base stmt-v1 units, adjudication.json for disagreements; inactiveBranch erasers are line ranges not in the AST (code in an uncompiled preprocessor branch), agreed by both labellers',
  labels: files.map((f) => ({
    fileId: f.fid, origin: f.k.origin, split: f.k.origin === 'r2' ? 'dev' : 'heldout', fn: f.k.fn,
    erasers: f.c.erasers,
    ...(f.k.needSecretLabel ? { secretObjects: nameSet(f.A.secretObjects), derived: nameSet(f.A.derived) } : {}),
    uncertain: { A: !!f.A.uncertain, B: !!f.B.uncertain },
    adjudicated: f.c.applied,
  })),
};
const heldout = labelsV1.labels.filter((l) => l.split === 'heldout');
const labelsText = json(labelsV1);

const agreement = {
  schema: 'gw-l1a-agreement-v1',
  unit: 'statement (base stmt-v1) in the target function; labelled 1 when a labeller range maps to it',
  threshold: 0.8,
  files: files.length,
  units: total.a11 + total.a10 + total.a01 + total.a00,
  ...total,
  kappa: cohenKappa(total),
  strata: strataOut,
  mapping: howCount,
  inactiveBranchErasers: unmappedRanges,
  disagreements: files.filter((f) => f.t.disagreements.length).map((f) => ({
    origin: f.k.origin, ...(f.k.origin === 'r2' ? { id: f.k.id } : { fileId: f.fid }),
    units: f.t.disagreements, adjudicated: f.c.applied,
  })),
  uncertainFlags: { A: files.filter((f) => f.A.uncertain).length, B: files.filter((f) => f.B.uncertain).length, both: files.filter((f) => f.A.uncertain && f.B.uncertain).length },
  l4Audit: audit,
  caveat: 'Both labellers are the same model with the same brief, run independently and blind (their tool calls touched only the packet). Agreement measures the consistency of one reading, not two independent readers.',
};

const labelsDev = {
  schema: 'gw-labels-dev-v1',
  rule: 'labels-v1 restricted to the dev split (r2), keyed by r2 id; stmtId is the base stmt-v1 id of the eraser statement',
  labels: files.filter((f) => f.k.origin === 'r2').map((f) => ({
    id: f.k.id, membership: f.k.membership, fn: f.k.fn,
    erasers: f.c.erasers.map(({ beginLine, endLine, object, stmtId }) => ({ beginLine, endLine, object, stmtId })),
    ...(f.k.needSecretLabel ? { secretObjects: nameSet(f.A.secretObjects), derived: nameSet(f.A.derived) } : {}),
  })).sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)),
};

const freeze = {
  schema: 'gw-l1a-freeze-v1',
  labelsV1Sha256: sha(labelsText),
  heldoutLabelsSha256: sha(json(heldout)),
  heldoutFiles: heldout.length,
  heldoutErasers: heldout.reduce((n, l) => n + l.erasers.length, 0),
  rawSha256: { A: sha(rawBytes.A), B: sha(rawBytes.B) },
  adjudicationSha256: sha(readFileSync(join(HERE, 'adjudication.json'))),
  packetKeySha256: sha(readFileSync(keyPath)),
};

const outputs = { 'agreement.json': json(agreement), 'labels-dev.json': json(labelsDev), 'freeze.json': json(freeze) };
if (check) {
  let bad = 0;
  for (const [n, text] of Object.entries(outputs)) {
    let cur = '';
    try { cur = readFileSync(join(DATA, n), 'utf8'); } catch { /* missing */ }
    const ok = cur === text;
    if (!ok) bad++;
    console.log(`${ok ? 'SAME    ' : 'MISMATCH'} data/${n}`);
  }
  let curLab = '';
  try { curLab = readFileSync(outPath, 'utf8'); } catch { /* missing */ }
  if (curLab !== labelsText) { bad++; console.log('MISMATCH lab labels-v1.json'); } else console.log('SAME     lab labels-v1.json');
  process.exit(bad ? 5 : 0);
}
mkdirSync(DATA, { recursive: true });
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(`${outPath}.tmp`, labelsText); renameSync(`${outPath}.tmp`, outPath);
for (const [n, text] of Object.entries(outputs)) writeFileSync(join(DATA, n), text);
console.log(`L1a: ${files.length} files, ${agreement.units} units, kappa ${agreement.kappa.toFixed(4)}; ${agreement.disagreements.length} files with disagreements, all adjudicated`);
console.log(`L4 audit: secret A=B ${audit.secretAeqB}/${audit.files}, = role table ${audit.secretEqRoleTable}/${audit.files}; derived (aliases apart) = role table ${audit.derivedEqRoleTableNoAlias}/${audit.files}, role-table aliases ${audit.roleTableAliases}`);
console.log(`frozen: labels-v1 ${freeze.labelsV1Sha256.slice(0, 16)}  held-out ${freeze.heldoutFiles} files ${freeze.heldoutLabelsSha256.slice(0, 16)}`);
