#!/usr/bin/env node
// artefact-require — the consumer for `policy.artifact` on the compiler side.
//
//   node artefact-require.mjs --artifact <path> --policy <policy.json>
//   node artefact-require.mjs --artifact <path> --require pie,nx,relro-full \
//                             --forbid AKIA... --expect always-present-marker
//
// `compiler/schema/policy.schema.json` accepts `artifact.require`,
// `artifact.forbidStrings` and `artifact.allowedDynamicDependencies`, and
// `compiler/schema/properties.json` records that nothing in `compiler/` reads
// them. This reads the first two.
//
// EXPECT IS REQUIRED WHEN ANYTHING IS FORBIDDEN. A policy that forbids byte
// sequences and names no sequence that must be present gets exit 3, not exit 0.
// `artifact.expectStrings` is accepted here from the policy file and from
// `--expect`.
//
// THREE MORE KEYS, decided by ./lib/configured.mjs:
//   artifact.stackProtector  { controls: [fn], subjects: [fn] }
//   artifact.sanitizers      { require: [name], forbid: [name], controls: [fn], subjects: [fn] }
//   artifact.toolchain       { machine, elfClass, byteOrder, lto: "present"|"absent", allowedLinkers }
// Until 2026-12-11 none of the four was in policy.schema.json: this file
// reported their shape instead, as interfaces.md asks of a component that needs
// a key the schema does not have, and the driver -- which validates a policy
// against the schema before anything else -- refused every policy that used
// one with exit 4. They were added to the schema that day by user instruction
// (properties.json interfaceExtensionsRequested.policyArtifactKeys keeps the
// request beside the grant), with exactly the shapes checked below. The checks
// here stay: this reader is run on policy files directly, without the driver's
// validation in front of it, and a string where a list belongs iterates per
// character.
// `link.allowedLinkers` -- which IS in the schema, and which the link wrapper
// already enforces at the link step -- is compared with the image only when
// the policy also carries `artifact.toolchain`. Reading it unasked would turn
// every existing policy that names a linker into exit 3 on a GNU ld link,
// because GNU ld leaves no mark in the image to compare (see configured.mjs).
//
// COUNTING CONTRACT: prints `required=N supported=N unsupported=N findings=N
// incomplete=N`. A run that examined nothing is exit 3.
//
// Exit codes: `../driver/lib/exit.mjs` (interfaces.md section 7).
//   0 everything asked for was checked and nothing found
//   2 findings at or above failOn
//   3 a check could not be completed — including a broken byte scan
//   4 the policy is malformed

import { readFileSync, writeFileSync } from 'node:fs';

import { readElf } from './lib/elf.mjs';
import {
  applyArtifactPolicy, exitCodeFor, ALL_REQUIREMENTS, UNSUPPORTED_REQUIREMENTS,
} from './lib/artifact-policy.mjs';
import { SANITIZERS } from './lib/configured.mjs';
import { EXIT_OK, EXIT_TOOL_FAILED, EXIT_INCOMPLETE, EXIT_INTEGRITY } from '../driver/lib/exit.mjs';

const USAGE = `usage: node artefact-require.mjs --artifact <path> [options]

  --artifact <path>   the finished image to read (required)
  --policy <file>     a policy file; artifact.require / .forbidStrings /
                      .expectStrings and failOn are read from it
  --require <a,b,c>   requirement names, comma separated (repeatable)
  --forbid <string>   a byte sequence that must not be present (repeatable)
  --expect <string>   a byte sequence that MUST be present (repeatable).
                      Required whenever --forbid is used: without it a scan
                      that read nothing is indistinguishable from a clean one.
  --sp-control <fn>   a function that certainly qualifies for the stack
                      protector (a char array of 8+ bytes reaching an external
                      call, noinline). Required for stack-protector to be
                      decided at all (repeatable)
  --sp-subject <fn>   a further function the policy says qualifies (repeatable)
  --require-sanitizer <a,b>  sanitizers the image must carry
  --forbid-sanitizer <a,b>   sanitizers the image must not carry
  --san-control <fn>  a function the required sanitizers certainly instrument
  --san-subject <fn>  a further function they must instrument (repeatable)
  --expect-machine <m>       e_machine, by name (x86_64, aarch64, riscv, ...) or number
  --expect-class <32|64>     e_ident[EI_CLASS]
  --expect-byte-order <lsb|msb>  e_ident[EI_DATA]
  --allowed-linker <l>       lld | gold | bfd (repeatable, comma separated)
  --expect-lto <present|absent>
  --fail-on <sev>     low | medium | high | critical (default medium)
  --json <path>       write the full record here
  --quiet             findings only

names: ${ALL_REQUIREMENTS.join(', ')}
not decided here (each is exit 3 when required): ${Object.keys(UNSUPPORTED_REQUIREMENTS).join(', ')}
sanitizers: ${Object.keys(SANITIZERS).join(', ')}
`;

const isStringList = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');

/**
 * Shape check for the three configured keys. Returns an error sentence or
 * null. Every list must be a list of strings: a scalar would iterate per
 * character, and a control named "v" is a control that can never be found.
 */
function shapeError(art, link) {
  // A misspelt key (`subject` for `subjects`) must not be ignored: an ignored
  // subject is a function nobody checked, and the run would read as if it had
  // been. policy.schema.json refuses the same keys; the link wrapper refuses an
  // unknown link key for the same reason.
  const KNOWN = {
    stackProtector: ['controls', 'subjects'],
    sanitizers: ['require', 'forbid', 'controls', 'subjects'],
    toolchain: ['machine', 'elfClass', 'byteOrder', 'lto', 'allowedLinkers'],
  };
  for (const [key, allowed] of Object.entries(KNOWN)) {
    const v = art[key];
    if (v === null || typeof v !== 'object' || Array.isArray(v)) continue;
    const extra = Object.keys(v).filter((k) => !allowed.includes(k));
    if (extra.length) return `artifact.${key}.${extra[0]} is not a key this reader knows (${allowed.join(', ')}); refusing rather than ignoring it`;
  }
  const sp = art.stackProtector;
  if (sp !== undefined) {
    if (sp === null || typeof sp !== 'object' || Array.isArray(sp)) return 'artifact.stackProtector must be an object';
    for (const k of ['controls', 'subjects']) {
      if (sp[k] !== undefined && !isStringList(sp[k])) return `artifact.stackProtector.${k} must be an array of function names`;
    }
  }
  const san = art.sanitizers;
  if (san !== undefined) {
    if (san === null || typeof san !== 'object' || Array.isArray(san)) return 'artifact.sanitizers must be an object';
    for (const k of ['require', 'forbid', 'controls', 'subjects']) {
      if (san[k] !== undefined && !isStringList(san[k])) return `artifact.sanitizers.${k} must be an array of strings`;
    }
  }
  const tc = art.toolchain;
  if (tc !== undefined) {
    if (tc === null || typeof tc !== 'object' || Array.isArray(tc)) return 'artifact.toolchain must be an object';
    if (tc.machine !== undefined && typeof tc.machine !== 'string' && !Number.isInteger(tc.machine)) return 'artifact.toolchain.machine must be a name or an e_machine number';
    if (tc.elfClass !== undefined && tc.elfClass !== 32 && tc.elfClass !== 64) return 'artifact.toolchain.elfClass must be 32 or 64';
    if (tc.byteOrder !== undefined && tc.byteOrder !== 'lsb' && tc.byteOrder !== 'msb') return 'artifact.toolchain.byteOrder must be "lsb" or "msb"';
    if (tc.lto !== undefined && tc.lto !== 'present' && tc.lto !== 'absent') return 'artifact.toolchain.lto must be "present" or "absent"';
    if (tc.allowedLinkers !== undefined && !isStringList(tc.allowedLinkers)) return 'artifact.toolchain.allowedLinkers must be an array of strings';
    if (link && link.allowedLinkers !== undefined && !isStringList(link.allowedLinkers)) return 'link.allowedLinkers must be an array of strings';
  }
  return null;
}

const splitList = (v) => String(v ?? '').split(',').map((x) => x.trim()).filter(Boolean);

function main(argv) {
  let artifact = null;
  let policyPath = null;
  let failOn = null;
  let jsonOut = null;
  let quiet = false;
  const require_ = [];
  const forbid = [];
  const expect = [];
  const spControls = [];
  const spSubjects = [];
  const sanRequire = [];
  const sanForbid = [];
  const sanControls = [];
  const sanSubjects = [];
  const tcCli = {};
  const linkers = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--artifact') artifact = argv[++i];
    else if (a === '--policy') policyPath = argv[++i];
    else if (a === '--require') require_.push(...String(argv[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean));
    else if (a === '--forbid') forbid.push(argv[++i]);
    else if (a === '--expect') expect.push(argv[++i]);
    else if (a === '--sp-control') spControls.push(...splitList(argv[++i]));
    else if (a === '--sp-subject') spSubjects.push(...splitList(argv[++i]));
    else if (a === '--require-sanitizer') sanRequire.push(...splitList(argv[++i]));
    else if (a === '--forbid-sanitizer') sanForbid.push(...splitList(argv[++i]));
    else if (a === '--san-control') sanControls.push(...splitList(argv[++i]));
    else if (a === '--san-subject') sanSubjects.push(...splitList(argv[++i]));
    else if (a === '--expect-machine') tcCli.machine = argv[++i];
    else if (a === '--expect-class') tcCli.elfClass = Number(argv[++i]);
    else if (a === '--expect-byte-order') tcCli.byteOrder = argv[++i];
    else if (a === '--allowed-linker') linkers.push(...splitList(argv[++i]));
    else if (a === '--expect-lto') tcCli.lto = argv[++i];
    else if (a === '--fail-on') failOn = argv[++i];
    else if (a === '--json') jsonOut = argv[++i];
    else if (a === '--quiet') quiet = true;
    else if (a === '-h' || a === '--help') {
      process.stdout.write(USAGE);
      return EXIT_OK;
    } else {
      process.stderr.write(`artefact-require: unknown option ${a}\n${USAGE}`);
      return EXIT_TOOL_FAILED;
    }
  }

  if (!artifact) {
    process.stderr.write(`artefact-require: --artifact is required\n${USAGE}`);
    return EXIT_TOOL_FAILED;
  }

  let policy = { require: [], forbidStrings: [], expectStrings: [] };
  if (policyPath) {
    let raw;
    try {
      raw = JSON.parse(readFileSync(policyPath, 'utf8'));
    } catch (e) {
      process.stderr.write(`artefact-require: cannot read policy ${policyPath}: ${e.message}\n`);
      return EXIT_INTEGRITY;
    }
    const art = raw.artifact ?? {};
    if (art.require !== undefined && !Array.isArray(art.require)) {
      process.stderr.write('artefact-require: artifact.require must be an array\n');
      return EXIT_INTEGRITY;
    }
    if (art.forbidStrings !== undefined && !Array.isArray(art.forbidStrings)) {
      process.stderr.write('artefact-require: artifact.forbidStrings must be an array\n');
      return EXIT_INTEGRITY;
    }
    // expectStrings is checked with the same force as the two above, and for a
    // sharper reason. The other two spread into a list of things to look for; a
    // scalar there would merely search for single characters. A scalar HERE is
    // worse, because the controls are what make a clean scan mean anything: a
    // 38-character control string spreads into 38 one-character controls, every
    // one of which is present in any artefact, so every control is "found", the
    // scan reports CLEAN and the process exits 0 -- on precisely the artefact
    // the control existed to catch. That is the silent exit 0 this component was
    // written to make impossible, arriving through the one key it cannot afford
    // to leave unshaped. policy.schema.json carries `expectStrings` since
    // 2026-12-11, but this reader is run on policy files without the driver's
    // validation in front of it, so there is no upstream validator to fall back
    // on; this is the check.
    if (art.expectStrings !== undefined && !Array.isArray(art.expectStrings)) {
      process.stderr.write('artefact-require: artifact.expectStrings must be an array. ' +
        'A scalar string would spread into one control per character, and a scan whose ' +
        'controls are all single characters can never be BROKEN.\n');
      return EXIT_INTEGRITY;
    }
    const bad = shapeError(art, raw.link);
    if (bad) {
      process.stderr.write(`artefact-require: ${bad}\n`);
      return EXIT_INTEGRITY;
    }
    policy = {
      require: art.require ?? [],
      forbidStrings: art.forbidStrings ?? [],
      expectStrings: art.expectStrings ?? [],
      stackProtector: art.stackProtector,
      sanitizers: art.sanitizers,
      toolchain: art.toolchain === undefined ? undefined : {
        ...art.toolchain,
        allowedLinkers: art.toolchain.allowedLinkers ?? raw.link?.allowedLinkers,
      },
    };
    if (!failOn && typeof raw.failOn === 'string') failOn = raw.failOn;
  }

  policy.require = [...policy.require, ...require_];
  policy.forbidStrings = [...policy.forbidStrings, ...forbid];
  policy.expectStrings = [...policy.expectStrings, ...expect];
  const sp = policy.stackProtector ?? {};
  policy.stackProtector = { controls: [...(sp.controls ?? []), ...spControls], subjects: [...(sp.subjects ?? []), ...spSubjects] };
  const san = policy.sanitizers ?? {};
  policy.sanitizers = {
    require: [...(san.require ?? []), ...sanRequire],
    forbid: [...(san.forbid ?? []), ...sanForbid],
    controls: [...(san.controls ?? []), ...sanControls],
    subjects: [...(san.subjects ?? []), ...sanSubjects],
  };
  if (linkers.length) tcCli.allowedLinkers = [...(policy.toolchain?.allowedLinkers ?? []), ...linkers];
  if (Object.keys(tcCli).length || policy.toolchain) policy.toolchain = { ...(policy.toolchain ?? {}), ...tcCli };
  const cliShape = shapeError({ toolchain: policy.toolchain }, null);
  if (cliShape) {
    process.stderr.write(`artefact-require: ${cliShape.replace('artifact.toolchain.', '--expect-/--allowed- option: ')}\n`);
    return EXIT_TOOL_FAILED;
  }
  const tcAsked = !!policy.toolchain && Object.values(policy.toolchain).some((v) => v !== undefined && v !== null);

  const elf = readElf(artifact);
  if (!elf.supported && tcAsked) {
    // An image ./lib/elf.mjs refuses (ELF32, big-endian) can still answer the
    // toolchain questions -- that is the point of asking them -- and nothing
    // else. Everything else the policy asked becomes NOT_OBSERVED, so this is
    // exit 3 unless the toolchain answer is itself a finding.
    const result = applyArtifactPolicy({ supported: false, path: artifact, reason: elf.reason }, policy);
    const code = exitCodeFor(result, failOn ?? 'medium');
    process.stdout.write(`artifact=${artifact}\nunreadable as ELF64 LSB: ${elf.reason}\n`);
    printConfigured(result);
    printTail(policy, result);
    if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ ...result, exitCode: code }, jsonReplacer, 2));
    return code;
  }
  if (!elf.supported) {
    // Unreadable is never clean. This is the `4` case in interfaces.md only when
    // a digest fails; an image this reader does not cover is `3`.
    process.stdout.write(`artifact=${artifact}\nunreadable: ${elf.reason}\n`);
    process.stderr.write('artefact-require: the artefact could not be read as ELF64 LSB. ' +
      'That is "could not look", not "nothing found".\n');
    return EXIT_INCOMPLETE;
  }

  const result = applyArtifactPolicy(elf, policy);
  const code = exitCodeFor(result, failOn ?? 'medium');

  const supported = policy.require.filter((n) => !Object.prototype.hasOwnProperty.call(UNSUPPORTED_REQUIREMENTS, n));
  if (!quiet) {
    const o = result.observation;
    process.stdout.write(`artifact=${artifact}\n`);
    process.stdout.write(`linkForm=${o.linkForm} e_type=${o.eType} dynamic=${o.dynamicallyLinked}\n`);
    process.stdout.write(`pie=${o.properties.pie.state} nx=${o.properties.nx.state} ` +
      `relro=${o.properties['relro-full'].level} ` +
      `wx=${o.properties['no-writable-executable-section'].hits.length}\n`);
    if (result.scan) {
      process.stdout.write(`scan=${result.scan.verdict} controls=${result.scan.controlsChecked} ` +
        `hits=${result.scan.hits.length} unverified=${result.scan.unverifiedHits} ` +
        `bytes=${result.scan.bytesScanned}\n`);
    } else {
      process.stdout.write('scan=NOT_REQUESTED (no forbidStrings and no expectStrings)\n');
    }
    printConfigured(result);
  }
  printTail(policy, result, supported);

  if (jsonOut) {
    writeFileSync(jsonOut, JSON.stringify({ ...result, exitCode: code }, jsonReplacer, 2));
  }
  return code;
}

/** One line per configured-property record, only for what was asked. */
function printConfigured(result) {
  for (const r of result.records) {
    if (r.property === 'stack-protector') {
      const fns = [...(r.controls ?? []), ...(r.subjects ?? [])].reduce((n, f) => n + f.found, 0);
      process.stdout.write(`stack-protector=${r.state} granularity=${r.granularity ?? 'none'} table=${r.functionTable ?? '-'} ` +
        `functions=${fns} unguarded=${(r.unguarded ?? []).length}\n`);
    } else if (r.property.startsWith('sanitizer:')) {
      process.stdout.write(`${r.property}(${r.polarity})=${r.state} runtime=${(r.runtime ?? []).length}\n`);
    } else if (r.property.startsWith('toolchain:')) {
      process.stdout.write(`${r.property}=${r.state}\n`);
    }
  }
}

function printTail(policy, result, supported = policy.require.filter((n) => !Object.prototype.hasOwnProperty.call(UNSUPPORTED_REQUIREMENTS, n))) {
  process.stdout.write(`required=${policy.require.length} supported=${supported.length} ` +
    `unsupported=${result.unsupported.length} findings=${result.findings.length} ` +
    `incomplete=${result.incomplete.length}\n`);
  for (const f of result.findings) {
    process.stdout.write(`  ${f.severity.toUpperCase().padEnd(8)} ${f.id}  ${f.title}\n      ${f.detail}\n`);
  }
  for (const why of result.incomplete) {
    process.stdout.write(`  INCOMPLETE  ${why}\n`);
  }
}

function jsonReplacer(_k, v) {
  return typeof v === 'bigint' ? v.toString() : v;
}

process.exitCode = main(process.argv.slice(2));
