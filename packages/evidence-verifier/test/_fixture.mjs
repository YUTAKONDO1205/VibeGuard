// Fixtures for the verifier's tests.
//
// ── THE ONE PLACE THIS PACKAGE TOUCHES THE OTHER ONE ────────────────────────
//
// The imports below are relative paths into the generator package, and they are
// deliberate and confined to test fixtures:
//
//   * a rejection test needs a bundle that was built CORRECTLY, or it is
//     testing its own fixture-writing code rather than the verifier;
//   * it is a relative file path rather than a package specifier because the
//     two packages declare no dependency on each other. A dependency edge
//     between them would be a lie about the runtime relationship — the verifier
//     genuinely does not need the generator to verify anything — and it would
//     be the first step towards someone importing the generator's canonicaliser
//     into `rederive.mjs`, which is the one thing that would make this whole
//     package meaningless;
//   * nothing under `src/` or `bin/` imports it, so the shipped surface of this
//     package remains self-contained.
//
// If the packages are ever separated, this file is the thing that has to move.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { writeBundle } from '../../evidence-bundle/src/bundle.mjs';
import { digestExcludingSelf, evidenceDigest, sha256Hex } from '../../evidence-bundle/src/canon.mjs';

/** Fixed, so a bundle built twice from the same inputs is byte-identical. */
export const FIXED_CONTEXT = Object.freeze({
  generatedAt: '2020-01-01T00:00:00.000Z',
  timeSource: 'SOURCE_DATE_EPOCH',
  sourceDateEpoch: 1577836800,
  host: { node: 'v20.0.0', platform: 'linux', arch: 'x64' },
});

/** Short on purpose: a full byte-by-byte sweep runs over these bytes. */
export const ARTIFACT_BYTES = Buffer.from('64-bytes-of-fixture-standing-in-for-an-object-file', 'latin1');

/**
 * A complete, internally consistent evidence-v0 record. Complete matters: the
 * negative direction of every rejection test is "the untouched bundle verifies
 * CLEAN", and a record with a hole in it verifies INCOMPLETE instead, which
 * would let a rejection test pass without the rejection working.
 */
export function demoRecord(overrides = {}) {
  return {
    schemaVersion: 'evidence-v0',
    context: FIXED_CONTEXT,
    evidenceDigest: 'to-be-replaced',
    toolchain: {
      digest: '0'.repeat(64),
      clang: '18.1.3',
      packages: [{ name: 'llvm-18-dev', version: '18.1.3' }],
    },
    command: { argv: ['cc', '-O2', '-c', '-o', 'build/wipe.o', 'src/wipe.c'] },
    artifact: { path: 'artifact/wipe.o', sha256: '0'.repeat(64), kind: 'object' },
    coverage: { observed: 2, planned: 2 },
    properties: [
      {
        propertyId: 'demo.erasure',
        states: [
          // Call sites of the zeroing instruction, never a symbol-name match.
          { checkpoint: 'ir-pre', verdict: 'PRESENT', state: 'PRESENT', effect: 1, control: 1 },
          // The subject goes to zero; the CONTROL keeps its store, which is the
          // only thing that distinguishes an optimisation from a broken harness.
          { checkpoint: 'ir-post', verdict: 'ABSENT', state: 'LOST', effect: 0, control: 1 },
        ],
        firstLoss: { stage: 'ir-pass', pass: 'DemoPass', unit: 'wipe', occurrence: 1 },
        agreement: { level: 'single', methods: ['ir'], reportedUnits: { ir: 'wipe' } },
        confidence: 'provisional',
        fragility: { lost: 1, evaluated: 4 },
      },
    ],
    unresolved: [],
    ...overrides,
  };
}

export function scratchDir(prefix = 'eca-v-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    dispose() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * A correctly built bundle in a fresh scratch directory.
 *
 * @param {{record?: object, artifact?: object|null, prefix?: string, context?: object, declares?: object}} [opts]
 */
export function buildFixtureBundle(opts = {}) {
  const scratch = scratchDir(opts.prefix);
  const bundleDir = join(scratch.dir, 'bundle');
  const result = writeBundle(bundleDir, {
    record: opts.record ?? demoRecord(),
    artifact:
      opts.artifact === undefined
        ? { name: 'wipe.o', bytes: ARTIFACT_BYTES, kind: 'object' }
        : opts.artifact,
    context: opts.context ?? FIXED_CONTEXT,
    declares: opts.declares,
  });
  return { ...result, scratch, bundleDir };
}

/** Rewrite the manifest and seal it again, so the edit is the only thing wrong. */
export function editManifest(bundleDir, edit) {
  const file = join(bundleDir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  edit(manifest);
  delete manifest.bundleDigest;
  manifest.bundleDigest = digestExcludingSelf(manifest, 'bundleDigest');
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

/** Rewrite the record, and seal both files again around it. */
export function editRecord(bundleDir, edit) {
  const file = join(bundleDir, 'evidence.json');
  const record = JSON.parse(readFileSync(file, 'utf8'));
  edit(record);
  record.evidenceDigest = evidenceDigest(record);
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  const bytes = readFileSync(file);
  editManifest(bundleDir, (m) => {
    Object.assign(m.files.find((f) => f.path === 'evidence.json'), { bytes: bytes.length, sha256: sha256Hex(bytes) });
    m.evidenceDigest = record.evidenceDigest;
    m.binds.evidenceDigest = record.evidenceDigest;
  });
}

/** A files[] entry that tells the truth about these bytes. */
export const entryFor = (path, bytes) => ({ path, bytes: bytes.length, sha256: sha256Hex(bytes) });

/**
 * Why this machine cannot create a link of this kind, or `false` when it can.
 * Handed to `skip`, so the runner prints the reason: on Windows a link to a FILE
 * needs a privilege, and a link to a directory (a junction) does not.
 *
 * @param {'file'|'dir'} kind
 */
export function linksUnavailable(kind) {
  const scratch = scratchDir('eca-link-probe-');
  try {
    writeFileSync(join(scratch.dir, 'file'), 'x');
    mkdirSync(join(scratch.dir, 'dir'));
    makeLink(join(scratch.dir, kind), join(scratch.dir, 'link'), kind);
    return false;
  } catch (e) {
    return `this machine cannot create a ${kind} link: ${e.code}`;
  } finally {
    scratch.dispose();
  }
}

export function makeLink(target, at, kind) {
  symlinkSync(target, at, kind === 'dir' && process.platform === 'win32' ? 'junction' : kind);
}

/** One entry of `checks.propertyObservation.properties`, read in one source and one function. */
export function observedProperty(id, state, change = {}) {
  const read = !['NOT_OBSERVED', 'ABSENT'].includes(state);
  const said = { state, reason: `demo ${state}` };
  return {
    id,
    readAt: read ? 'function' : null,
    reader: 'demo-reader',
    reason: `demo ${state}`,
    satisfied: state === 'PRESENT',
    sources: [
      {
        ...said,
        controlHeld: read ? true : null,
        observationBuilds: read ? 2 : 0,
        path: 'src/wipe.c',
        units: read ? [{ function: 'wipe', readAt: 'function', state, spans: [{ ...said, attributed: true, line: 7 }] }] : [],
      },
    ],
    state,
    ...change,
  };
}

/** A `checks.propertyObservation` whose counts are those of its two lists. */
export function observationOf(properties, { deferred = [], ...change } = {}) {
  const n = (...states) => properties.filter((p) => states.includes(p.state)).length;
  return {
    attempted: true,
    claim: 'demo',
    complete: n('NOT_OBSERVED', 'REINTRODUCED') === 0,
    counts: {
      absent: n('ABSENT'),
      deferred: deferred.length,
      lost: n('LOST'),
      notApplicable: n('NOT_APPLICABLE'),
      notObserved: n('NOT_OBSERVED', 'REINTRODUCED'),
      owed: properties.length,
      present: n('PRESENT'),
      requested: properties.length + deferred.length,
    },
    deferred,
    properties,
    reason: 'ok',
    ...change,
  };
}

/**
 * A driver record with no finding in it, sealed. The shape is the one the
 * format's writer produces; the names in it are not anybody's.
 *
 * Sealed with the generator package's canonicaliser rather than this one's, so
 * that a digest which verifies was produced by different code.
 *
 * @param {(record: object) => void} [edit]  applied before sealing
 */
export function driverRecord(edit = () => {}) {
  const record = {
    build: {
      artifacts: [{ bytes: ARTIFACT_BYTES.length, path: 'out/wipe.o', sha256: sha256Hex(ARTIFACT_BYTES) }],
      observation: null,
      shipping: { attempted: true, exitCode: 0, signal: null, spawnError: null },
    },
    checks: {
      flags: {
        required: [],
        forbidden: [],
        environmentOverride: { present: false, recoverable: true, prepended: [], appended: [] },
      },
      pluginIntegrity: {
        complete: true,
        findingCount: 0,
        malformedFindings: 0,
        pipelineAvailable: true,
        pipelineConstrained: false,
        pipelineLength: 29,
      },
      properties: {
        claim: 'all 1 requested property is defined by the catalogue',
        complete: true,
        configured: true,
        entries: [{ id: 'demo.erasure', kind: 'must-survive', verdict: 'reachable' }],
        requested: 1,
        unanswerable: 0,
        usable: 1,
        verdict: 'all-requested-reachable',
      },
      propertyObservation: observationOf([observedProperty('demo.erasure', 'PRESENT')]),
      responseFiles: { expanded: 0, unresolved: 0 },
      toolchainPin: { compilerInPinSet: true, status: 'match', mismatchCount: 0, unobserved: [], unobservedCount: 0 },
    },
    component: 'driver',
    context: FIXED_CONTEXT,
    driver: 'demo-driver',
    exitCode: 0,
    exitReason: 'clean',
    findings: [],
    invocation: {
      action: 'compile',
      argv: ['-O2', '-c', 'src/wipe.c', '-o', 'out/wipe.o'],
      cwd: '.',
      driver: 'demo-driver',
      output: 'out/wipe.o',
      sources: ['src/wipe.c'],
      unpairedXclang: 0,
    },
    mode: 'c',
    policy: { policyVersion: 'policy-v0', failOn: 'high', failOnIncomplete: true },
    recordVersion: 'compiler-evidence-v0',
    toolchain: { digest: '0'.repeat(64), pinStatus: 'match' },
  };
  edit(record);
  record.evidenceDigest = evidenceDigest(record);
  return record;
}
