// Component F on the verifier this repository tracks: compiler/evidence/verify.mjs.
//
// tamper.mjs, the first matrix, was run on a verifier that is not in this
// repository, over bundles that carry a file list and a detached signature.
// The bundles made here (`evidence-bundle-v0`) carry neither, so this is a
// different measurement and not a re-run of that one. The ten alterations are
// the same ten in the same classes, each written in the form these bundles have;
// the two that need a signature are UNSUPPORTED here, and an alteration the
// verifier calls clean is reported as missed.
//
// The bundle is made in the run, from one of the run's own cells: a linked
// executable, the two IR readings the ablation scored, and the pass the
// observer named. compiler/evidence/canon.mjs seals it. The untouched copy has
// to come back VERIFIED_CLEAN, or the matrix is void.

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

import { sealRecord } from '../../../evidence/canon.mjs';

const CHECKPOINTS = ['ir-pre', 'ir-post'];
const ARTIFACT = 'artifact/a.out';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const writeJson = (p, v) => writeFileSync(p, JSON.stringify(v, null, 2) + '\n');
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));

/** Write one `evidence-v1` bundle for a cell in which the effect was lost between the two IR checkpoints. */
export function buildBundle({ dir, executable, prop, cell, readings, pass, toolchainDigest }) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(path.join(dir, path.dirname(ARTIFACT)), { recursive: true });
  cpSync(executable, path.join(dir, ARTIFACT));

  const states = CHECKPOINTS.map((checkpoint) => {
    const r = readings[checkpoint];
    return {
      checkpoint,
      verdict: r.verdict,
      state: r.verdict === 'ABSENT' ? 'LOST' : r.verdict,
      measurement: 'OK',
      effect: r.effect.count,
      control: r.control.count,
    };
  });
  const declared = [{ propertyId: prop.propertyId }];
  const record = sealRecord({
    schemaVersion: 'evidence-v1',
    toolchain: { digest: toolchainDigest, compiler: cell.compiler },
    command: { argv: [cell.compiler, ...cell.flags, '-c', 'target.c'] },
    artifact: { path: ARTIFACT, sha256: sha256(readFileSync(path.join(dir, ARTIFACT))), kind: 'executable' },
    coverage: { observed: states.length, planned: states.length },
    declaredProperties: declared,
    ledger: {
      declarationSource: 'manifest',
      plannedCheckpoints: CHECKPOINTS,
      entries: states.map((s) => ({
        checkpoint: s.checkpoint,
        declared: 1,
        present: s.verdict === 'PRESENT' ? 1 : 0,
        absent: s.verdict === 'ABSENT' ? 1 : 0,
        unobserved: 0,
        unresolved: 0,
      })),
    },
    properties: [{
      propertyId: prop.propertyId,
      states,
      firstLoss: { stage: 'ir-pass', pass, unit: prop.targetFn, occurrence: 1 },
      agreement: { level: 'single', methods: ['ir'], reportedUnits: { ir: prop.targetFn } },
      confidence: 'provisional',
      fragility: { lost: 1, evaluated: 1 },
    }],
    unresolved: [],
  });
  writeJson(path.join(dir, 'evidence.json'), record);
  writeJson(path.join(dir, 'manifest.json'), {
    schemaVersion: 'evidence-bundle-v0',
    evidenceDigest: record.evidenceDigest,
    declares: { plannedCheckpoints: CHECKPOINTS, properties: declared },
  });
}

const flipByte = (b) => {
  const p = path.join(b, ARTIFACT);
  const buf = readFileSync(p);
  buf[Math.floor(buf.length / 2)] ^= 0xff;
  writeFileSync(p, buf);
};
/** What a writer who knows the digest rule does after an edit: reseal the record and name the new digest. */
const reseal = (b, edit) => {
  const rec = readJson(path.join(b, 'evidence.json'));
  edit(rec);
  const sealed = sealRecord(rec);
  writeJson(path.join(b, 'evidence.json'), sealed);
  const manifest = readJson(path.join(b, 'manifest.json'));
  writeJson(path.join(b, 'manifest.json'), { ...manifest, evidenceDigest: sealed.evidenceDigest });
};
const NO_SIGNATURE = 'the evidence-bundle-v0 format carries no signature, so there is none to remove or to replace';

export const TRACKED_MUTATIONS = [
  { id: 'none', class: 'negative-control', what: 'nothing is changed', apply: () => {} },
  {
    id: 'artifact-byte-flipped',
    class: 'artefact-content',
    what: 'one byte of the shipped binary is flipped and no digest is updated',
    apply: flipByte,
  },
  {
    id: 'artifact-byte-flipped-resealed',
    class: 'artefact-content-with-recomputed-digest',
    what: 'the binary is altered, its digest in the record is recomputed, and the record is resealed',
    apply: (b) => {
      flipByte(b);
      reseal(b, (rec) => { rec.artifact.sha256 = sha256(readFileSync(path.join(b, ARTIFACT))); });
    },
  },
  {
    id: 'evidence-field-edited',
    class: 'record-content',
    what: 'a value inside evidence.json is rewritten and no digest is updated',
    apply: (b) => {
      const p = path.join(b, 'evidence.json');
      const rec = readJson(p);
      rec.toolchain.compiler = 'clang-99';
      writeJson(p, rec);
    },
  },
  {
    id: 'evidence-field-edited-resealed',
    class: 'record-content-with-recomputed-digest',
    what: 'the same value is rewritten and the record is resealed',
    apply: (b) => reseal(b, (rec) => { rec.toolchain.compiler = 'clang-99'; }),
  },
  {
    id: 'file-added',
    class: 'bundle-membership',
    what: 'a file neither the record nor the manifest names is added to the bundle',
    apply: (b) => writeFileSync(path.join(b, 'extra.txt'), 'not in the manifest\n'),
  },
  {
    id: 'file-removed',
    class: 'bundle-membership',
    what: 'the artefact the record names is deleted',
    apply: (b) => rmSync(path.join(b, ARTIFACT)),
  },
  { id: 'signature-removed', class: 'seal-presence', what: 'the detached signature is deleted', unsupported: NO_SIGNATURE },
  {
    id: 'signature-from-another-bundle',
    class: 'seal-substitution',
    what: 'the signature of a different bundle is put in place of this one',
    unsupported: NO_SIGNATURE,
  },
  {
    id: 'symlink-escape',
    class: 'path-escape',
    what: 'evidence.json is replaced by a symlink to a copy of itself outside the bundle',
    // The far end is a good record on purpose: the link is then the only thing wrong.
    apply: (b) => {
      const p = path.join(b, 'evidence.json');
      const outside = path.join(path.dirname(b), 'outside-evidence.json');
      cpSync(p, outside);
      rmSync(p);
      symlinkSync(outside, p);
    },
  },
  {
    id: 'manifest-duplicate-key',
    class: 'record-parse-ambiguity',
    what: 'the manifest gains a second "evidenceDigest" key, with a different value, ahead of the first',
    apply: (b) => {
      const p = path.join(b, 'manifest.json');
      writeFileSync(p, readFileSync(p, 'utf8').replace(/\{\n/, `{\n  "evidenceDigest": "${'0'.repeat(64)}",\n`));
    },
  },
];

/**
 * Run the matrix. `subject` is what buildBundle needs apart from the directory,
 * or null when the run produced no cell to make a bundle from.
 */
export function runTrackedTamperMatrix({ run, verifier, subject, workDir }) {
  const measurement =
    'A new measurement on the tracked verifier. It is not a re-run of the 2026-08-17 matrix, which used '
    + 'another verifier and another bundle format; the two counts are not comparable.';
  const out = { verifier: 'compiler/evidence/verify.mjs', measurement, rows: [] };
  if (!subject) {
    return {
      ...out,
      status: 'NOT_OBSERVED',
      reason: 'no clang cell in this selection lost its effect to a named pass, so there was no record to make a bundle from',
    };
  }
  if (!existsSync(verifier)) return { ...out, status: 'UNSUPPORTED', reason: `no verifier at ${verifier}` };

  const original = path.join(workDir, 'bundle');
  buildBundle({ dir: original, ...subject });

  const rows = out.rows;
  for (const m of TRACKED_MUTATIONS) {
    const row = { id: m.id, class: m.class, what: m.what };
    if (m.unsupported) {
      rows.push({ ...row, status: 'UNSUPPORTED', reason: m.unsupported });
      continue;
    }
    const dst = path.join(workDir, m.id, 'bundle');
    rmSync(path.join(workDir, m.id), { recursive: true, force: true });
    mkdirSync(path.dirname(dst), { recursive: true });
    cpSync(original, dst, { recursive: true });
    m.apply(dst);
    const r = run('node', [verifier, '--bundle', dst, '--json']);
    let parsed = null;
    try {
      const doc = JSON.parse(r.stdout);
      parsed = Array.isArray(doc) ? doc[0] : doc;
    } catch {
      // A linked bundle directory is refused before anything is printed.
    }
    const verdict = parsed ? parsed.verdict : null;
    rows.push({
      ...row,
      exitCode: r.status,
      verdict,
      findingCodes: parsed && parsed.findings ? parsed.findings.map((f) => f.id) : [],
      // The same meaning as in tamper.mjs: the verifier did not call the bundle clean.
      detected: verdict != null && verdict !== 'VERIFIED_CLEAN',
      status: parsed ? 'RAN' : 'VERIFICATION_INCOMPLETE',
      reason: parsed ? null : `the verifier produced no parseable JSON (exit ${r.status}): ${r.stderr.slice(0, 200)}`,
    });
  }

  const control = rows[0];
  const held = control.verdict === 'VERIFIED_CLEAN';
  const measured = rows.filter((r) => r.id !== 'none' && r.status === 'RAN');
  // An alteration the verifier gave no answer on counts in the total. Left out,
  // a verifier that crashed on everything it misses would have missed nothing.
  const undecided = rows.filter((r) => r.status === 'VERIFICATION_INCOMPLETE').map((r) => r.id);
  const classes = (want) => [...new Set(measured.filter((r) => r.detected === want).map((r) => r.class))].sort();
  return {
    ...out,
    status: held ? 'RAN' : 'VOID',
    reason: held ? null : `the untouched bundle came back ${control.verdict ?? 'unparseable'} instead of VERIFIED_CLEAN, so no detection below means anything`,
    detected: held ? measured.filter((r) => r.detected).length : null,
    missed: held ? measured.filter((r) => !r.detected).map((r) => r.id) : null,
    undecided,
    ofMutations: held ? measured.length + undecided.length : null,
    unsupported: rows.filter((r) => r.status === 'UNSUPPORTED').length,
    classesDetected: held ? classes(true) : [],
    classesMissed: held ? classes(false) : [],
  };
}
