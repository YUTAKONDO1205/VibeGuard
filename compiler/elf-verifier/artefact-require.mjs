#!/usr/bin/env node
// artefact-require — the consumer for `policy.artifact` on the compiler side.
//
//   node artefact-require.mjs --artifact <path> --policy <policy.json>
//   node artefact-require.mjs --artifact <path> --require pie,nx,relro-full \
//                             --forbid AKIA... --expect always-present-marker
//
// `compiler/schema/policy.schema.json` accepts `artifact.require`,
// `artifact.forbidStrings` and `artifact.allowedDynamicDependencies`. This reads
// all three, on policy files that no schema validation has seen: a key that is
// not in the schema is exit 4 here too, because an ignored key is a check that
// silently did not run.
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
  applyArtifactPolicy, exitCodeFor, ALL_REQUIREMENTS, SEVERITIES, UNSUPPORTED_REQUIREMENTS,
} from './lib/artifact-policy.mjs';
import { SANITIZERS } from './lib/configured.mjs';
import { EXIT_OK, EXIT_TOOL_FAILED, EXIT_INCOMPLETE, EXIT_INTEGRITY } from '../driver/lib/exit.mjs';
import { parseDocument } from '../evidence/record-files.mjs';

const USAGE = `usage: node artefact-require.mjs --artifact <path> [options]

  --artifact <path>   the finished image to read (required)
  --policy <file>     a policy file; its artifact section, link.allowedLinkers
                      and failOn are read. A key the schema does not have is
                      exit 4.
  --require <a,b,c>   requirement names, comma separated (repeatable)
  --forbid <string>   a byte sequence that must not be present (repeatable)
  --expect <string>   a byte sequence that MUST be present (repeatable).
                      Required whenever --forbid is used: without it a scan
                      that read nothing is indistinguishable from a clean one.
  --allowed-lib <name>  a library the image may name in DT_NEEDED, DT_AUDIT,
                      DT_DEPAUDIT, DT_FILTER or DT_AUXILIARY (repeatable).
                      Enables the dependency check: any other one, and any
                      DT_RPATH or DT_RUNPATH, is a finding.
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
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The keys of policy.schema.json; ../driver/test/policy-artifact-keys.test.mjs compares them with it. */
const POLICY_KEYS = [
  'policyVersion', 'failOn', 'verification', 'toolchain', 'flags', 'properties', 'link', 'artifact', 'evidence', 'fallback',
];
const LIST_KEYS = ['require', 'forbidStrings', 'expectStrings', 'allowedDynamicDependencies'];
const ARTIFACT_KEYS = [...LIST_KEYS, 'stackProtector', 'sanitizers', 'toolchain'];
/** Notes to an editor or a reader. They ask nothing, so they cannot be a check that is lost. */
const isNote = (key) => key === '$schema' || key === '$comment';

/** What is wrong with the document around the artifact section, as a sentence, or null. */
function documentError(raw) {
  if (!isObject(raw)) return 'the policy must be a JSON object';
  const extra = Object.keys(raw).find((k) => !isNote(k) && !POLICY_KEYS.includes(k));
  if (extra !== undefined) {
    return `${JSON.stringify(extra)} is not a policy key; refusing rather than ignoring it. ` +
      (ARTIFACT_KEYS.includes(extra) ? 'It belongs inside "artifact".' : `A policy file has ${POLICY_KEYS.join(', ')}.`);
  }
  if (raw.failOn !== undefined && !SEVERITIES.includes(raw.failOn)) return `failOn must be one of ${SEVERITIES.join(', ')}`;
  if (raw.artifact !== undefined && !isObject(raw.artifact)) return 'artifact must be an object';
  return null;
}

/**
 * Shape check for the artifact section. Returns an error sentence or null.
 * Every list must be a list of strings: a scalar would iterate per
 * character, and a control named "v" is a control that can never be found.
 */
function shapeError(art, link) {
  // A misspelt key (`subject` for `subjects`) must not be ignored: an ignored
  // subject is a function nobody checked, and the run would read as if it had
  // been. policy.schema.json refuses the same keys; the link wrapper refuses an
  // unknown link key for the same reason.
  const unknown = Object.keys(art).find((k) => !isNote(k) && !ARTIFACT_KEYS.includes(k));
  if (unknown !== undefined) return `artifact.${unknown} is not a key this reader knows (${ARTIFACT_KEYS.join(', ')}); refusing rather than ignoring it`;
  for (const k of LIST_KEYS) {
    // An empty string is in every file, or, forbidden, was skipped: either way it asks nothing.
    if (art[k] !== undefined && !(isStringList(art[k]) && !art[k].includes(''))) return `artifact.${k} must be an array of non-empty strings`;
  }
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

/** What a policy file asks, `{ policy, failOn }`, or `{ error }`: a sentence about a malformed one. */
function policyFromFile(path) {
  let raw;
  try {
    raw = parseDocument(readFileSync(path));
  } catch (e) {
    return { error: `cannot read policy ${path}: ${e.message}` };
  }
  const malformed = documentError(raw);
  if (malformed) return { error: malformed };
  const art = raw.artifact ?? {};
  // The controls are what make a clean scan mean anything. A 38-character
  // control string where the list belongs spreads into 38 one-character
  // controls, every one of which is present in any artefact, so the scan would
  // report CLEAN and the process exit 0 -- on precisely the artefact the control
  // existed to catch. policy.schema.json carries `expectStrings` since
  // 2026-12-11, but this reader is run on policy files without the driver's
  // validation in front of it, so there is no upstream validator to fall back
  // on; this is the check.
  if (art.expectStrings !== undefined && !Array.isArray(art.expectStrings)) {
    return {
      error: 'artifact.expectStrings must be an array. ' +
        'A scalar string would spread into one control per character, and a scan whose ' +
        'controls are all single characters can never be BROKEN.',
    };
  }
  const bad = shapeError(art, raw.link);
  if (bad) return { error: bad };
  return {
    policy: {
      require: art.require ?? [],
      forbidStrings: art.forbidStrings ?? [],
      expectStrings: art.expectStrings ?? [],
      allowedDynamicDependencies: art.allowedDynamicDependencies,
      stackProtector: art.stackProtector,
      sanitizers: art.sanitizers,
      toolchain: art.toolchain === undefined ? undefined : {
        ...art.toolchain,
        allowedLinkers: art.toolchain.allowedLinkers ?? raw.link?.allowedLinkers,
      },
    },
    failOn: raw.failOn,
  };
}

/** Every option name, to see one where a value belongs. */
const OPTIONS = new Set(USAGE.match(/--[a-z-]+/g));

function parseArgs(argv) {
  const o = {
    artifact: null, policyPath: null, failOn: null, jsonOut: null, quiet: false, help: false,
    require: [], forbid: [], expect: [], allowedLibs: [], spControls: [], spSubjects: [],
    sanRequire: [], sanForbid: [], sanControls: [], sanSubjects: [], toolchain: {}, linkers: [],
  };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    // An unset shell variable leaves "", or nothing, so that the next option is taken for the
    // value. Either way the option asks nothing, and nobody would know.
    const value = () => {
      const v = argv[++i];
      if (!v || OPTIONS.has(v)) throw new Error(`${a} needs a value`);
      return v;
    };
    const list = () => {
      const names = value().split(',').map((x) => x.trim()).filter(Boolean);
      if (names.length === 0) throw new Error(`${a} names nothing`);
      return names;
    };
    // The first of two would be ignored, and what it asks with it.
    const only = () => {
      if (seen.has(a)) throw new Error(`${a} is given twice`);
      seen.add(a);
      return value();
    };
    if (a === '--artifact') o.artifact = only();
    else if (a === '--policy') o.policyPath = only();
    else if (a === '--require') o.require.push(...list());
    else if (a === '--forbid') o.forbid.push(value());
    else if (a === '--expect') o.expect.push(value());
    else if (a === '--allowed-lib') o.allowedLibs.push(value());
    else if (a === '--sp-control') o.spControls.push(...list());
    else if (a === '--sp-subject') o.spSubjects.push(...list());
    else if (a === '--require-sanitizer') o.sanRequire.push(...list());
    else if (a === '--forbid-sanitizer') o.sanForbid.push(...list());
    else if (a === '--san-control') o.sanControls.push(...list());
    else if (a === '--san-subject') o.sanSubjects.push(...list());
    else if (a === '--expect-machine') o.toolchain.machine = only();
    else if (a === '--expect-class') o.toolchain.elfClass = Number(only());
    else if (a === '--expect-byte-order') o.toolchain.byteOrder = only();
    else if (a === '--allowed-linker') o.linkers.push(...list());
    else if (a === '--expect-lto') o.toolchain.lto = only();
    else if (a === '--fail-on') {
      o.failOn = value();
      if (!SEVERITIES.includes(o.failOn)) throw new Error(`--fail-on takes ${SEVERITIES.join(', ')}; ${o.failOn} is not one of them`);
    }
    else if (a === '--json') o.jsonOut = value();
    else if (a === '--quiet') o.quiet = true;
    else if (a === '-h' || a === '--help') o.help = true;
    else throw new Error(`unknown option ${a}`);
  }
  if (!o.help && !o.artifact) throw new Error('--artifact is required');
  return o;
}

function main(argv) {
  let o;
  try {
    o = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`artefact-require: ${e.message}\n${USAGE}`);
    return EXIT_TOOL_FAILED;
  }
  if (o.help) {
    process.stdout.write(USAGE);
    return EXIT_OK;
  }
  const { artifact, policyPath, jsonOut, quiet } = o;
  let { failOn } = o;

  let policy = { require: [], forbidStrings: [], expectStrings: [] };
  if (policyPath) {
    const read = policyFromFile(policyPath);
    if (read.error) {
      process.stderr.write(`artefact-require: ${read.error}\n`);
      return EXIT_INTEGRITY;
    }
    policy = read.policy;
    failOn ??= read.failOn;
  }

  policy.require = [...policy.require, ...o.require];
  policy.forbidStrings = [...policy.forbidStrings, ...o.forbid];
  policy.expectStrings = [...policy.expectStrings, ...o.expect];
  if (o.allowedLibs.length) policy.allowedDynamicDependencies = [...(policy.allowedDynamicDependencies ?? []), ...o.allowedLibs];
  const sp = policy.stackProtector ?? {};
  policy.stackProtector = { controls: [...(sp.controls ?? []), ...o.spControls], subjects: [...(sp.subjects ?? []), ...o.spSubjects] };
  const san = policy.sanitizers ?? {};
  policy.sanitizers = {
    require: [...(san.require ?? []), ...o.sanRequire],
    forbid: [...(san.forbid ?? []), ...o.sanForbid],
    controls: [...(san.controls ?? []), ...o.sanControls],
    subjects: [...(san.subjects ?? []), ...o.sanSubjects],
  };
  if (o.linkers.length) o.toolchain.allowedLinkers = [...(policy.toolchain?.allowedLinkers ?? []), ...o.linkers];
  if (Object.keys(o.toolchain).length || policy.toolchain) policy.toolchain = { ...(policy.toolchain ?? {}), ...o.toolchain };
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
    const seen = result.observation;
    process.stdout.write(`artifact=${artifact}\n`);
    process.stdout.write(`linkForm=${seen.linkForm} e_type=${seen.eType} dynamic=${seen.dynamicallyLinked}\n`);
    process.stdout.write(`pie=${seen.properties.pie.state} nx=${seen.properties.nx.state} ` +
      `relro=${seen.properties['relro-full'].level} ` +
      `wx=${seen.properties['no-writable-executable-section'].hits.length}\n`);
    printScan(result.scan);
    printDependencies(seen.dependencies);
    printConfigured(result);
  }
  printTail(policy, result, supported);

  if (jsonOut) {
    writeFileSync(jsonOut, JSON.stringify({ ...result, exitCode: code }, jsonReplacer, 2));
  }
  return code;
}

function printScan(scan) {
  if (!scan) {
    process.stdout.write('scan=NOT_REQUESTED (no forbidStrings and no expectStrings)\n');
    return;
  }
  process.stdout.write(`scan=${scan.verdict} controls=${scan.controlsChecked} ` +
    `hits=${scan.hits.length} unverified=${scan.unverifiedHits} ` +
    `bytes=${scan.bytesScanned}\n`);
}

function printDependencies(d) {
  if (!d) return;
  const counts = d.needed ? ` needed=${d.needed.length} searchPaths=${d.runPaths.length}` : '';
  process.stdout.write(`dependencies=${d.state}${counts}\n`);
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
  // Also with --quiet: it says what the exit code does not cover.
  if (result.scan?.instructionsNotRead) {
    process.stdout.write(`instructions not read (${result.scan.instructionsNotRead}): forbidden strings were looked for in one piece only\n`);
  }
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
