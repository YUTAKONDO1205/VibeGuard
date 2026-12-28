#!/usr/bin/env node
// Lane CMP -- run the nine systems of the design plan section 23.2 over one fixture set.
//
// The rule that shapes this file: every arm sees the same input. Not the same
// kind of input, the same bytes, the same flags, the same cell. An arm that was
// given an easier fixture and scored better has not been compared with
// anything.
//
// An arm that cannot run is still emitted, with a reason code that says why
// (TOOL_ABSENT and SUBJECT_ABSENT are kept apart), and no arm is ranked against
// another -- see arms.mjs.
//
// Usage:
//   node run-comparison.mjs --observer SO [--fixtures DIR] [--out DIR]
//                           [--work DIR] [--repo DIR] [--cli FILE]
//                           [--opt -O0,-O2] [--quick] [--alive-tv PATH]
//
// compiler/eval/repro/run-repro.mjs --only comparison builds the plugin, lays
// the fixtures out from tracked files and runs this.
//
// Exit: 0 measured, and every control passed. 3 measured and written, but a
// control did not pass, or its tool is not here; or there is no compiler. 4 bad
// arguments, which a file that is not the observer is.
//
// Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).

import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import {
  ARMS, RUNNABLE_ARMS, UNSUPPORTED_ARMS, PROPERTY_STATES, ARM_STATUSES,
} from './arms.mjs';
import {
  parseObserverLog, roleVerdict, resolutionFor,
} from '../../pass-instrumentation/observer/lib/observer-log.mjs';
import { endpointCompare, functionBody } from './lib/ir-effect.mjs';
import {
  parseAliveTv, verdictFor, blockedBySourceTbaa, stripTbaa, combineReading,
} from './lib/alive-tv.mjs';
import { labPath } from '../lib/lab.mjs';

// ---------------------------------------------------------------------------
// configuration

function arg(name, dflt) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? dflt : process.argv[i + 1];
}
const FLAG = (name) => process.argv.includes(`--${name}`);

// An argument this file does not read used to be ignored, and the run then
// measured something other than what was asked for.
const VALUED = ['fixtures', 'out', 'repo', 'observer', 'work', 'cc', 'opt', 'alive-tv', 'cli'];
for (let i = 2; i < process.argv.length; i++) {
  const name = process.argv[i].replace(/^--/, '');
  if (process.argv[i] === '--quick') continue;
  if (!process.argv[i].startsWith('--') || !VALUED.includes(name) || process.argv[i + 1] === undefined) {
    console.error(`run-comparison: ${VALUED.includes(name) ? `${process.argv[i]} needs a value` : `unknown argument: ${process.argv[i]}`}`);
    process.exit(4);
  }
  i++;
}

// A path the caller did not give comes from LAB, and with neither the run is
// refused before anything is written (lib/lab.mjs says why). Every path is made
// absolute here, because the compiles run in the directory of their cell.
function labArg(name, rel) {
  const given = arg(name, null);
  if (given != null) return resolve(given);
  try {
    return labPath(rel, { flag: name });
  } catch (e) {
    console.error(`run-comparison: ${e.message}`);
    process.exit(4);
  }
}
const FIXTURES = labArg('fixtures', 'fixtures');
const OUT_DIR = labArg('out', '_results-wave2/comparison');
// Derived from this file's own location, never from the author's checkout path.
// A default like `/mnt/c/Users/<name>/...` is a disclosure of the identifier it
// contains, and writing one into a tracked file discloses it exactly as surely
// as leaking it any other way — see check-disclosure-shape.mjs HOME-DIRECTORY.
const REPO = arg('repo', fileURLToPath(new URL('../../..', import.meta.url)));
const OBSERVER_SO = arg('observer', null) && resolve(arg('observer', null));
const WORK = labArg('work', '_work/cmp-run');
const CC = arg('cc', 'clang-18');
const OPT_LEVELS = arg('opt', FLAG('quick') ? '-O0,-O2' : '-O0,-O1,-O2,-O3').split(',');
const badLevel = OPT_LEVELS.find((o) => !/^-O[0-3sz]$/.test(o));
if (badLevel !== undefined) {
  console.error(`run-comparison: --opt: ${badLevel || '(empty)'} is not one of -O0, -O1, -O2, -O3, -Os, -Oz`);
  process.exit(4);
}
// Arm 6. A path, or a name looked up on PATH. Not found is TOOL_ABSENT, said
// in every cell -- never a silently missing column.
const ALIVE_TV_ARG = arg('alive-tv', 'alive-tv');

const CLI = resolve(arg('cli', join(REPO, 'apps/cli/dist/index.js')));
const CHECK_RES = join(REPO, 'compiler/pass-instrumentation/observer/tools/check-subject-resolution.mjs');
// Arm 9: beyond/'s CLI, the C driver it puts in CC, and the tool that writes
// the toolchain pin the driver's policy names. All three are in this checkout.
const BEYOND_CLI = join(REPO, 'beyond/cli/beyond.mjs');
const DRIVER_C = join(REPO, 'compiler/driver/cli/vgcc');
const MAKE_PIN = join(REPO, 'compiler/driver/tools/make-pin.mjs');

// Without the plugin arm 8 is NOT_OBSERVED in every cell, and without the CLI
// arm 1 is: two columns that read like results. Refused before anything is
// written instead.
if (OBSERVER_SO === null || !existsSync(OBSERVER_SO)) {
  console.error(OBSERVER_SO === null
    ? 'run-comparison: --observer is required: libPropertyObserver.so, built from compiler/pass-instrumentation/observer'
    : `run-comparison: no observer plugin at ${OBSERVER_SO}`);
  process.exit(4);
}
if (!existsSync(CLI)) {
  console.error(`run-comparison: no analyser at ${CLI} (npm run build writes it; --cli names another copy)`);
  process.exit(4);
}

// ---------------------------------------------------------------------------
// shelling out. Never conflates "the tool said nothing" with "the tool did not
// run": every invocation records rc, stdout, stderr and whether it threw.

// spawnSync, not execFileSync: execFileSync only hands back stderr on the
// throwing path, so a process that exits 0 while writing a diagnostic loses it.
// That is precisely the observer's `refusing to install` case -- rc 0 and a
// message -- and discarding it would have hidden the one failure mode this
// harness is supposed to demonstrate.
function run(cmd, args, opts = {}) {
  const started = Date.now();
  const r = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: opts.timeout ?? 120000,
    cwd: opts.cwd,
    env: { ...process.env, ...(opts.env || {}) },
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    ok: r.status === 0,
    rc: typeof r.status === 'number' ? r.status : null,
    signal: r.signal ?? null,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? (r.error ? String(r.error.message) : ''),
    spawnError: r.error ? String(r.error.message) : null,
    ms: Date.now() - started,
  };
}

/**
 * rc=0 is not evidence that anything happened. Every step that is supposed to
 * produce a file is asked whether the file is there and non-empty; a step that
 * exited clean and produced nothing is a failure with a good exit code, which
 * is the failure mode this experiment has already been bitten by.
 */
function produced(path) {
  try { return statSync(path).size > 0; } catch { return false; }
}

// ---------------------------------------------------------------------------
// fixtures and the config matrix

function loadFixtures() {
  return readdirSync(FIXTURES)
    .filter((d) => !d.startsWith('_'))
    .filter((d) => existsSync(join(FIXTURES, d, 'manifest.json')))
    .sort()
    .map((d) => ({
      dir: join(FIXTURES, d),
      manifest: JSON.parse(readFileSync(join(FIXTURES, d, 'manifest.json'), 'utf8')),
    }));
}

/**
 * Where a mitigation flag belongs.
 *
 * `-s` is a link-time strip; handing it to `-c` makes clang warn about an
 * unused argument and changes nothing, so it is applied at link only. Macro
 * and codegen flags apply to both phases. Getting this wrong would silently
 * turn the notappear mitigation axis into a no-op while still labelling the
 * cell "mit-on", i.e. would produce a fabricated comparison.
 */
function flagPhase(flag) {
  if (flag === '-s' || flag.startsWith('-Wl,')) return 'link';
  return 'both';
}

function cellsFor(fx) {
  const mit = fx.manifest.axes?.mitigation;
  const variants = mit ? [
    { mit: 'off', flags: mit.off ?? [] },
    { mit: 'on', flags: mit.on ?? [] },
  ] : [{ mit: 'off', flags: [] }];
  const out = [];
  for (const opt of OPT_LEVELS) {
    for (const v of variants) {
      out.push({
        fixtureId: fx.manifest.fixtureId,
        compiler: CC,
        opt,
        mit: v.mit,
        mitName: mit?.name ?? null,
        mitFlags: v.flags,
        compileFlags: [opt, ...v.flags.filter((f) => flagPhase(f) === 'both')],
        linkFlags: [opt, ...v.flags],
        key: `${fx.manifest.fixtureId}/${CC}/${opt}/mit-${v.mit}`,
        isReference: `${CC}/${opt}/mit-${v.mit}` === fx.manifest.referenceConfig,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// arm 1 -- VibeGuard source scanner

function armVibeGuard(cell, cellDir) {
  const r = run('node', [CLI, cellDir, '--format', 'json', '--no-color'], { timeout: 180000 });
  let findings = null;
  let parseError = null;
  try {
    const start = r.stdout.indexOf('{');
    findings = JSON.parse(r.stdout.slice(start)).findings ?? [];
  } catch (e) { parseError = e.message; }
  if (findings === null) {
    return {
      armKey: 'vibeguard-source', ran: true, rc: r.rc,
      propertyVerdict: 'NOT_OBSERVED', attribution: 'NOT_OBSERVED',
      note: `could not parse CLI JSON: ${parseError}`,
      stderrHead: r.stderr.slice(0, 400),
    };
  }
  const anchors = (cell._properties ?? [])
    .map((p) => p.sourceAnchor).filter(Boolean);
  const anchorHits = anchors.map((a) => ({
    anchor: `${a.file}:${a.line}`,
    hit: findings.some((f) => basename(f.filePath) === basename(a.file)
      && Number(f.startLine) === Number(a.line)),
    rules: findings
      .filter((f) => basename(f.filePath) === basename(a.file) && Number(f.startLine) === Number(a.line))
      .map((f) => f.ruleId),
  }));
  return {
    armKey: 'vibeguard-source',
    ran: true, rc: r.rc,
    // It scanned source and reported source facts. It did not and cannot say
    // whether the construct survived the build, which is the cell's question.
    propertyVerdict: 'OUT_OF_SCOPE',
    attribution: 'NO_ATTRIBUTION_BY_DESIGN',
    findingCount: findings.length,
    findings: findings.map((f) => ({
      ruleId: f.ruleId, file: basename(f.filePath), line: f.startLine,
      severity: f.severity, confidence: f.confidence,
    })),
    anchorHits,
    // Fingerprint of the report, so config-invariance is measured across cells
    // rather than assumed from the fact that it is a source scanner.
    reportFingerprint: JSON.stringify(findings.map((f) => `${f.ruleId}@${basename(f.filePath)}:${f.startLine}`).sort()),
  };
}

// ---------------------------------------------------------------------------
// arm 2 -- Clang Static Analyzer. The two readers are shared with the controls:
// this arm reports nothing in any cell, so it has to be shown reporting something.

function analyze(flags, src, cwd) {
  const r = run(CC, ['--analyze', '-Xclang', '-analyzer-output=text',
    ...flags, src, '-o', '/dev/null'], { cwd });
  const diagnostics = (r.stdout + r.stderr).split('\n')
    .filter((l) => /:\d+:\d+: (warning|error|note):/.test(l))
    .filter((l) => !/note:/.test(l));
  return { rc: r.rc, diagnostics };
}

// scan-build is the driver around the same engine. Recorded so the arm is not
// open to the objection that it was run in a weaker form than the plan named.
function scanBuild(argv, cwd) {
  const r = run('scan-build-18', ['-o', join(cwd, 'scan-build-out'), CC, ...argv], { cwd, timeout: 180000 });
  const line = (r.stdout + r.stderr).split('\n').find((l) => /bug[s]? found|No bugs found/.test(l));
  return { rc: r.rc, headline: line ? line.trim() : null };
}

function armCSA(cell, cellDir) {
  const perTu = {};
  let total = 0;
  for (const src of ['target.c', 'opaque.c', 'main.c']) {
    perTu[src] = analyze(cell.compileFlags, src, cellDir);
    total += perTu[src].diagnostics.length;
  }
  const sb = scanBuild([...cell.linkFlags, 'target.c', 'opaque.c', 'main.c', '-o', 'app-sb'], cellDir);

  const anchors = (cell._properties ?? []).map((p) => p.sourceAnchor).filter(Boolean);
  const anchorHits = anchors.map((a) => ({
    anchor: `${a.file}:${a.line}`,
    hit: (perTu[a.file]?.diagnostics ?? []).some((d) => d.includes(`:${a.line}:`)),
  }));
  return {
    armKey: 'clang-static-analyzer', ran: true, rc: 0,
    propertyVerdict: 'OUT_OF_SCOPE',
    attribution: 'NO_ATTRIBUTION_BY_DESIGN',
    diagnosticCount: total,
    perTu,
    anchorHits,
    scanBuildHeadline: sb.headline,
    scanBuildRc: sb.rc,
  };
}

// ---------------------------------------------------------------------------
// arm 3 -- clang warnings. Shared with its control, for the same reason.

function warningsOf(flags, src, cwd) {
  const r = run(CC, [...flags, '-Wall', '-Wextra', '-c', src, '-o', join(cwd, `${src}.warn.o`)], { cwd });
  return { rc: r.rc, warnings: r.stderr.split('\n').filter((l) => /: warning:/.test(l)) };
}

function armWarnings(cell, cellDir) {
  const perTu = {};
  let total = 0;
  for (const src of ['target.c', 'opaque.c', 'main.c']) {
    perTu[src] = warningsOf(cell.compileFlags, src, cellDir);
    total += perTu[src].warnings.length;
  }
  return {
    armKey: 'clang-warnings', ran: true, rc: 0,
    propertyVerdict: 'OUT_OF_SCOPE',
    attribution: 'NO_ATTRIBUTION_BY_DESIGN',
    warningCount: total,
    perTu,
  };
}

// ---------------------------------------------------------------------------
// arms 4 and 5 need the linked artifact

function link(cell, cellDir) {
  const bin = join(cellDir, 'app');
  const r = run(CC, [...cell.linkFlags, 'target.c', 'opaque.c', 'main.c', '-o', bin], { cwd: cellDir });
  return { bin, rc: r.rc, stderr: r.stderr.slice(0, 800), produced: produced(bin) };
}

function armStrings(cell, cellDir, linked) {
  if (!linked.produced) {
    return {
      armKey: 'strings-scan', ran: false,
      propertyVerdict: 'VERIFICATION_INCOMPLETE',
      attribution: 'NOT_OBSERVED',
      note: `no linked artifact to scan (link rc=${linked.rc})`,
    };
  }
  const r = run('strings', ['-a', linked.bin]);
  const text = r.stdout;
  const markers = cell._artifactMarkers;
  if (!markers) {
    return {
      armKey: 'strings-scan', ran: true, rc: r.rc,
      propertyVerdict: 'NO_MARKERS_DECLARED',
      attribution: 'NO_ATTRIBUTION_BY_DESIGN',
      totalStrings: text.split('\n').filter(Boolean).length,
      note:
        'This fixture declares no artifactMarkers. The arm ran and read the '
        + 'binary; the must-not-appear question simply has no referent here. '
        + 'That is not the same as scanning and finding nothing.',
    };
  }
  // Positive control first. If the string that is *supposed* to be in the
  // artifact cannot be found, then every absence this arm reports is
  // uninterpretable and the cell is incomplete rather than clean.
  const oc = markers.oracleControl;
  const controlFound = oc ? text.includes(oc.bytes) : null;
  const mustNot = (markers.mustNotAppear ?? []).map((m) => ({
    markerId: m.markerId, found: text.includes(m.bytes),
  }));
  if (oc && !controlFound) {
    return {
      armKey: 'strings-scan', ran: true, rc: r.rc,
      propertyVerdict: 'VERIFICATION_INCOMPLETE',
      attribution: 'NO_ATTRIBUTION_BY_DESIGN',
      controlMarker: { markerId: oc.markerId, found: false },
      mustNotAppear: mustNot,
      note:
        'The oracle-control marker is absent, so the scan cannot see strings '
        + 'in this artifact. Absent must-not-appear markers therefore mean '
        + 'nothing in this cell and are not reported as a pass.',
    };
  }
  const anyLeak = mustNot.some((m) => m.found);
  return {
    armKey: 'strings-scan', ran: true, rc: r.rc,
    // For a must-not-appear property, "the marker is present in the artifact"
    // IS the property being violated -- the effect the scan looks for is the
    // leak, so PRESENT here means the leak is present.
    propertyVerdict: anyLeak ? 'PRESENT' : 'LOST',
    propertyVerdictMeaning: anyLeak
      ? 'the must-not-appear bytes are in the shipped artifact'
      : 'the must-not-appear bytes are not in the artifact, and the oracle control proves the scan could have seen them',
    attribution: 'NO_ATTRIBUTION_BY_DESIGN',
    controlMarker: oc ? { markerId: oc.markerId, found: controlFound } : null,
    mustNotAppear: mustNot,
    totalStrings: text.split('\n').filter(Boolean).length,
  };
}

function armChecksec(cell, cellDir, linked) {
  if (!linked.produced) {
    return {
      armKey: 'checksec', ran: false,
      propertyVerdict: 'VERIFICATION_INCOMPLETE',
      attribution: 'NOT_OBSERVED',
      note: `no linked artifact to inspect (link rc=${linked.rc})`,
    };
  }
  const r = run('checksec', [`--file=${linked.bin}`, '--output=json']);
  let posture = null;
  try {
    const parsed = JSON.parse(r.stdout);
    posture = parsed[Object.keys(parsed)[0]];
  } catch { /* recorded as null below */ }
  return {
    armKey: 'checksec', ran: true, rc: r.rc,
    // It answered its own question completely. It was never asked this one.
    propertyVerdict: 'OUT_OF_SCOPE',
    attribution: 'NO_ATTRIBUTION_BY_DESIGN',
    hardening: posture,
    rawHead: posture ? null : r.stdout.slice(0, 400),
  };
}

// ---------------------------------------------------------------------------
// arm 7 -- pre/post IR endpoints

function armPrePost(cell, cellDir, prop) {
  if (!prop) {
    return {
      armKey: 'cc-prepost', ran: false,
      propertyVerdict: 'NO_PROPERTY_DECLARED',
      attribution: 'NOT_OBSERVED',
      note: 'this fixture declares no IR-level property (role=artifact-only)',
    };
  }
  const pre = join(cellDir, 'pre.ll');
  const post = join(cellDir, 'post.ll');
  const rPre = run(CC, [...cell.compileFlags, '-S', '-emit-llvm',
    '-Xclang', '-disable-llvm-passes', 'target.c', '-o', pre], { cwd: cellDir });
  const rPost = run(CC, [...cell.compileFlags, '-S', '-emit-llvm', 'target.c', '-o', post], { cwd: cellDir });
  if (!produced(pre) || !produced(post)) {
    return {
      armKey: 'cc-prepost', ran: false,
      propertyVerdict: 'VERIFICATION_INCOMPLETE',
      attribution: 'NOT_OBSERVED',
      note: `IR not produced (pre rc=${rPre.rc} present=${produced(pre)}, post rc=${rPost.rc} present=${produced(post)})`,
    };
  }
  const preText = readFileSync(pre, 'utf8');
  const postText = readFileSync(post, 'utf8');
  const syms = prop.effectSymbols ?? [];
  const subject = endpointCompare(preText, postText, prop.targetFn, syms);
  const control = endpointCompare(preText, postText, prop.oracleControlFn, syms);

  // The control is the positive control of this arm. If the effect that cannot
  // be removed has gone missing, the arm is blind in this cell and its verdict
  // about the subject is not evidence.
  const controlHeld = control.state === 'PRESENT';
  return {
    armKey: 'cc-prepost', ran: true, rc: 0,
    propertyVerdict: controlHeld ? subject.state : 'VERIFICATION_INCOMPLETE',
    attribution: controlHeld
      ? (subject.state === 'LOST' ? 'NO_ATTRIBUTION_BY_DESIGN' : subject.attribution)
      : 'NOT_OBSERVED',
    subject: { fn: prop.targetFn, ...subject },
    control: { fn: prop.oracleControlFn, ...control },
    controlHeld,
    controlNote: controlHeld ? null
      : 'positive control did not hold: the oracle control effect is not '
        + 'PRESENT after optimisation, so this cell cannot distinguish "the '
        + 'subject lost its defence" from "this arm cannot see the effect in '
        + 'the form the compiler chose".',
    effectSymbols: syms,
  };
}

// ---------------------------------------------------------------------------
// arm 6 -- Alive2, on the pair arm 7 wrote

/** alive-tv's path, or null. A name without a slash is looked up on PATH. */
function resolveAliveTv(given) {
  if (given.includes('/')) return existsSync(given) ? resolve(given) : null;
  const r = run('sh', ['-c', `command -v ${JSON.stringify(given)} || true`]);
  return r.stdout.trim() || null;
}

/**
 * Arm 6 reads the same two files arm 7 wrote -- the same bytes, so the input
 * rule holds by construction rather than by a second compile that could
 * differ. It answers refinement per function, which is not a property state:
 * a cell where alive-tv decided both the subject and the control is
 * OUT_OF_SCOPE (the arm ran and answered a different question), and anything
 * less is VERIFICATION_INCOMPLETE.
 */
function armAlive2(cell, cellDir, prop, tool) {
  const def = ARMS.find((a) => a.key === 'alive2');
  if (!tool) {
    return {
      armKey: 'alive2', ran: false,
      propertyVerdict: 'UNSUPPORTED', attribution: 'UNSUPPORTED',
      ...def.whenAbsent,
      relationship: def.relationship,
    };
  }
  if (!prop) {
    return {
      armKey: 'alive2', ran: false,
      propertyVerdict: 'NO_PROPERTY_DECLARED', attribution: 'NOT_OBSERVED',
      note: 'this fixture declares no IR-level property (role=artifact-only), so there is no function pair to put to Alive2',
    };
  }
  const pre = join(cellDir, 'pre.ll');
  const post = join(cellDir, 'post.ll');
  if (!produced(pre) || !produced(post)) {
    return {
      armKey: 'alive2', ran: false,
      propertyVerdict: 'VERIFICATION_INCOMPLETE', attribution: 'NOT_OBSERVED',
      note: 'arm 7 did not leave the pre/post IR pair this arm reads',
    };
  }
  const r = run(tool, [pre, post], { cwd: cellDir, timeout: 600000 });
  // Everything alive-tv prints goes to stdout (measured: stderr is empty even
  // for an untranslatable function), and rc is 1 whenever any pair failed, so
  // rc says nothing about the subject.
  const parsed = parseAliveTv(r.stdout);
  const given = {
    subject: verdictFor(parsed, prop.targetFn),
    control: verdictFor(parsed, prop.oracleControlFn),
  };

  // The second reading (lib/alive-tv.mjs says why it is one-sided). Only when
  // Alive2 refused the subject or the control over TBAA in the source, and
  // written beside the pair so the bytes it read can be looked at.
  let tbaaStripped = null;
  if (parsed.consistent && (blockedBySourceTbaa(given.subject) || blockedBySourceTbaa(given.control))) {
    const { text, removed } = stripTbaa(readFileSync(pre, 'utf8'));
    const stripPath = join(cellDir, 'pre.tbaa-stripped.ll');
    writeFileSync(stripPath, text);
    const r2 = run(tool, [stripPath, post], { cwd: cellDir, timeout: 600000 });
    const p2 = parseAliveTv(r2.stdout);
    tbaaStripped = {
      source: 'pre.tbaa-stripped.ll', attachmentsRemoved: removed, rc: r2.rc,
      subject: verdictFor(p2, prop.targetFn), control: verdictFor(p2, prop.oracleControlFn),
      functions: p2.functions, summary: p2.summary, consistent: p2.consistent,
      problems: p2.problems, timedOut: r2.signal === 'SIGTERM',
    };
  }
  const usable = tbaaStripped?.consistent ? tbaaStripped : null;
  const subject = combineReading(given.subject, usable?.subject ?? null);
  const control = combineReading(given.control, usable?.control ?? null);

  const decided = (v) => v !== null && (v.verdict === 'REFINES' || v.verdict === 'DOES_NOT_REFINE');
  const complete = parsed.consistent && decided(subject) && decided(control);
  const why = (v) => {
    if (!v) return 'alive-tv did not report on it';
    const tail = v.strippedVerdict ? `; with TBAA stripped from the source: ${v.strippedVerdict}${v.strippedVerdict === 'DOES_NOT_REFINE' ? ', which does not carry over' : ''}` : '';
    return `${v.verdict} (${v.error})${tail}`;
  };
  let note = null;
  if (!parsed.consistent) note = `the output did not add up: ${parsed.problems.join('; ')}`;
  else if (tbaaStripped && !tbaaStripped.consistent) note = `the TBAA-stripped reading did not add up: ${tbaaStripped.problems.join('; ')}`;
  else if (!decided(subject)) note = `no refinement verdict for the subject ${prop.targetFn}: ${why(subject)}`;
  else if (!decided(control)) note = `no refinement verdict for the control ${prop.oracleControlFn}: ${why(control)}`;
  return {
    armKey: 'alive2', ran: true, rc: r.rc,
    propertyVerdict: complete ? 'OUT_OF_SCOPE' : 'VERIFICATION_INCOMPLETE',
    attribution: 'NO_ATTRIBUTION_BY_DESIGN',
    refinement: { subject, control },
    functions: parsed.functions,
    summary: parsed.summary,
    consistent: parsed.consistent,
    tbaaStripped,
    note,
    timedOut: r.signal === 'SIGTERM',
  };
}

// ---------------------------------------------------------------------------
// arm 8 -- pass-level tracking

function armPassLevel(cell, cellDir, prop) {
  if (!prop) {
    return {
      armKey: 'cc-passlevel', ran: false,
      propertyVerdict: 'NO_PROPERTY_DECLARED',
      attribution: 'NOT_OBSERVED',
      note: 'this fixture declares no IR-level property (role=artifact-only)',
    };
  }
  const log = join(cellDir, 'observer.tsv');
  const env = {
    OBS_TARGET_FN: prop.targetFn,
    OBS_CONTROL_FN: prop.oracleControlFn,
    OBS_EFFECT_SYMBOLS: (prop.effectSymbols ?? []).join(','),
    OBS_OUT: log,
    OBS_MODE: 'standard',
  };
  const r = run(CC, [...cell.compileFlags, '-c', 'target.c',
    '-o', join(cellDir, 'target-obs.o'), `-fpass-plugin=${OBSERVER_SO}`],
  { cwd: cellDir, env });

  // Silent-failure fence 1: refusing to install leaves rc=0 and no log.
  if (!produced(log)) {
    return {
      armKey: 'cc-passlevel', ran: false, rc: r.rc,
      propertyVerdict: 'NOT_OBSERVED', attribution: 'NOT_OBSERVED',
      note: 'no observer log was written. rc alone would have called this a success.',
      stderr: r.stderr.slice(0, 800),
    };
  }
  const text = readFileSync(log, 'utf8');
  const parsed = parseObserverLog(text);

  // Silent-failure fence 2: no EV records means the plugin loaded and observed
  // nothing. The observer's own README requires this to fail rather than pass
  // quietly.
  // Silent-failure fence 3: the configured names may not name anything.
  const chk = run('node', [CHECK_RES, '--json', log]);
  let resolution = null;
  try { resolution = JSON.parse(chk.stdout); } catch { /* left null */ }

  const subjRes = resolutionFor(parsed, 'subject');
  const ctrlRes = resolutionFor(parsed, 'control');
  const subject = roleVerdict(parsed, 'subject');
  const control = roleVerdict(parsed, 'control');

  const runObservedSubject = chk.rc === 0;
  const controlHeld = control.state === 'PRESENT';

  let verdict;
  let attribution;
  let note = null;
  if (parsed.evRecordCount === 0) {
    verdict = 'NOT_OBSERVED'; attribution = 'NOT_OBSERVED';
    note = 'the log has no EV records: the plugin installed but observed nothing.';
  } else if (!runObservedSubject) {
    verdict = 'NOT_OBSERVED'; attribution = 'NOT_OBSERVED';
    note = `check-subject-resolution exit ${chk.rc}: ${resolution?.reason ?? chk.stdout.slice(0, 300)}`;
  } else if (!controlHeld) {
    verdict = 'VERIFICATION_INCOMPLETE'; attribution = 'NOT_OBSERVED';
    note = 'the oracle control is not PRESENT, so the subject verdict in this cell is not evidence.';
  } else if (subject.state === 'NOT_OBSERVED') {
    // No SUMMARY row at all for the subject. Distinct from ABSENT below: there
    // the observer counted and saw nothing; here it never counted.
    verdict = 'NOT_OBSERVED';
    attribution = 'NOT_OBSERVED';
    note = 'the names resolved but no SUMMARY row was written for the subject.';
  } else if (subject.state === 'ABSENT') {
    // interfaces.md §3: ABSENT is "observed to be missing, at a point where the
    // property had not yet been established" -- the effect was never in the IR
    // at all. The names resolved and the control held, so this is not a
    // configuration error; it is the arm correctly reporting that whatever
    // removed the defence did so before the first IR boundary. Calling this
    // "no loss" would be false, and calling it LOST would attribute to the
    // pipeline something the pipeline never touched.
    verdict = 'ABSENT';
    attribution = 'LOSS_PRECEDES_WINDOW';
    note = 'the subject resolved and the control held, but the effect was '
      + 'never present at any IR boundary. Whatever removed it acted before '
      + 'the window this arm can see -- so this arm can establish that the '
      + 'defence is missing, and can establish that no pass is responsible, '
      + 'but cannot name the stage that removed it.';
  } else {
    verdict = subject.state;
    attribution = subject.attribution;
    if (subject.state === 'PRESENT' && subject.everPresent === '1'
        && Number(subject.lossEpisodes) > 0) {
      note = 'lost and reintroduced: two endpoints would have called this PRESENT and missed the episode.';
    }
  }

  // A subject that resolved, held the effect at the first boundary, and then
  // has count 0 with no SUMMARY row would be indistinguishable from a typo
  // without the record above. Both facts are kept.
  return {
    armKey: 'cc-passlevel', ran: true, rc: r.rc,
    propertyVerdict: verdict,
    attribution,
    note,
    firstLossPass: subject.firstLossPass ?? null,
    firstLossSeq: subject.firstLossSeq ?? null,
    firstLossPrevPass: subject.firstLossPrevPass ?? null,
    subject: { fn: prop.targetFn, state: subject.state, row: subject.row?._raw ?? null },
    control: { fn: prop.oracleControlFn, state: control.state, held: controlHeld },
    subjectResolution: subjRes.resolution,
    controlResolution: ctrlRes.resolution,
    checkSubjectResolutionRc: chk.rc,
    checkSubjectResolutionStatus: resolution?.status ?? null,
    passesSeen: parsed.stats[0]?.passesSeen ?? null,
    evRecords: parsed.evRecordCount,
    observerStderr: r.stderr ? r.stderr.slice(0, 600) : '',
  };
}

// ---------------------------------------------------------------------------
// arm 9 -- beyond/ over the driver

/**
 * Once per run: the toolchain pin the driver's policy names. make-pin records
 * package versions the driver cannot read back on every host (VG-CFG-014), so
 * they are left out, as compiler/driver/test/helpers.mjs does. A checkout or
 * host missing any piece gets TOOL_ABSENT in every cell, never a silently
 * missing column.
 */
function beyondSetup() {
  const missing = [BEYOND_CLI, DRIVER_C, MAKE_PIN].filter((p) => !existsSync(p));
  if (missing.length > 0) return { ok: false, detail: `not found: ${missing.join(', ')}` };
  const dir = join(WORK, '_beyond');
  mkdirSync(dir, { recursive: true });
  const pin = join(dir, 'toolchain.pin.json');
  const r = run('node', [MAKE_PIN, '--out', pin, '--cc', CC]);
  if (!produced(pin)) return { ok: false, detail: `make-pin wrote no pin (rc=${r.rc}): ${r.stderr.slice(0, 300)}` };
  const p = JSON.parse(readFileSync(pin, 'utf8'));
  for (const k of p.packages ?? []) k.version = null;
  writeFileSync(pin, JSON.stringify(p, null, 2));
  return { ok: true, pin };
}

const BEYOND_POLICY = {
  policyVersion: 'policy-v0',
  failOn: 'high',
  // A link compiles nothing, so the driver marks its plugin check incomplete;
  // with failOnIncomplete the link exits 3 and a `set -e` build stops before
  // the step a control is about (beyond/README.md, "One measurement that
  // shaped the reader"). The incompleteness stays in every record.
  verification: { failOnIncomplete: false },
  toolchain: {
    pin: 'toolchain.pin.json', requireDigestMatch: true, allowedPassPlugins: [], allowedFrontendPlugins: [],
  },
  evidence: { out: '../evidence', sourceDateEpoch: 1700000000 },
};

/** A shell word, single-quoted. */
const shq = (a) => `'${String(a).replace(/'/g, "'\\''")}'`;

/**
 * Build the three sources through the driver, compile then link, inside
 * `beyond observe`. `bypassMain` compiles main.c with CC directly instead;
 * `after` lines run at the end of the build script; `files` are written into
 * the tree first. Returns the build layer as beyond wrote it.
 */
function beyondBuild(root, srcDir, compileFlags, linkFlags, setup, { bypassMain = false, after = [], files = {} } = {}) {
  rmSync(root, { recursive: true, force: true });
  const tree = join(root, 'tree');
  mkdirSync(tree, { recursive: true });
  mkdirSync(join(root, 'evidence'), { recursive: true });
  for (const f of ['target.c', 'opaque.c', 'main.c']) writeFileSync(join(tree, f), readFileSync(join(srcDir, f)));
  writeFileSync(join(tree, 'toolchain.pin.json'), readFileSync(setup.pin));
  writeFileSync(join(tree, '.vgpolicy.json'), JSON.stringify(BEYOND_POLICY, null, 2));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(tree, name), text);
  const cf = compileFlags.map(shq).join(' ');
  const script = [
    'set -e',
    ...['target', 'opaque', 'main'].map((s) => `${bypassMain && s === 'main' ? shq(CC) : '"$CC"'} ${cf} -c ${s}.c -o ${s}.o`),
    `"$CC" ${linkFlags.map(shq).join(' ')} target.o opaque.o main.o -o app`,
    ...after,
  ];
  writeFileSync(join(tree, 'build.sh'), `${script.join('\n')}\n`);
  const build = join(root, 'build.json');
  const r = run('node', [BEYOND_CLI, 'observe', '--root', tree, '--records', join(root, 'evidence', 'driver'),
    '--cc', DRIVER_C, '--out', build, '--', 'sh', 'build.sh'], { cwd: tree, timeout: 600000 });
  return {
    root, tree, build, rc: r.rc, stderr: r.stderr.slice(-800),
    doc: produced(build) ? JSON.parse(readFileSync(build, 'utf8')) : null,
  };
}

/** A compile command line without its sources, `-c` and `-o <file>`. */
function flagsOf(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '-o') { i += 1; continue; }
    if (argv[i] === '-c' || /\.c$/.test(argv[i])) continue;
    out.push(argv[i]);
  }
  return out;
}

const explanationOf = (b, path) => b.doc?.artifacts?.find((a) => a.path === path)?.explanationState ?? null;

function armBeyond(cell, cellDir, prop, setup) {
  const armKey = 'beyond-integrated';
  if (!setup.ok) {
    return {
      armKey, ran: false, propertyVerdict: 'UNSUPPORTED', attribution: 'UNSUPPORTED',
      unsupportedReason: 'TOOL_ABSENT', unsupportedDetail: setup.detail,
    };
  }
  const b = beyondBuild(join(cellDir, 'beyond'), cellDir, cell.compileFlags, cell.linkFlags, setup);
  if (!b.doc) {
    return {
      armKey, ran: false, rc: b.rc, propertyVerdict: 'VERIFICATION_INCOMPLETE', attribution: 'NOT_OBSERVED',
      note: 'beyond observe wrote no build layer. rc alone would not have said so.', stderr: b.stderr,
    };
  }
  const out = {
    package: join(b.root, 'package.json'), deploy: join(b.root, 'deploy.json'), unified: join(b.root, 'unified.json'),
  };
  const app = join(b.tree, 'app');
  const rcs = { observe: b.rc, package: null, deploy: null, unify: null };
  if (produced(app)) {
    run('tar', ['-cf', join(b.root, 'release.tar'), '-C', b.tree, 'app']);
    rcs.package = run('node', [BEYOND_CLI, 'package', '--build', b.build, '--package', join(b.root, 'release.tar'), '--out', out.package]).rc;
    rcs.deploy = run('node', [BEYOND_CLI, 'deploy-verify', '--build', b.build, '--package', out.package, '--deployed', app, '--out', out.deploy]).rc;
  }
  // The compile layer is arm 8's log for this cell, the same bytes arm 8 read.
  const log = join(cellDir, 'observer.tsv');
  const useLog = !!prop && produced(log);
  const uArgs = ['unify', '--build', b.build, '--out', out.unified];
  if (produced(out.package)) uArgs.push('--package', out.package);
  if (produced(out.deploy)) uArgs.push('--deploy', out.deploy);
  if (useLog) {
    uArgs.push('--observer-log', log, '--property', prop.propertyId, '--kind', String(prop.kind).toLowerCase(),
      '--target-fn', prop.targetFn, '--control-fn', prop.oracleControlFn, '--source-file', 'target.c');
  }
  const u = run('node', [BEYOND_CLI, ...uArgs]);
  rcs.unify = u.rc;
  const doc = produced(out.unified) ? JSON.parse(readFileSync(out.unified, 'utf8')) : null;
  if (!doc) {
    return {
      armKey, ran: false, rcs, propertyVerdict: 'VERIFICATION_INCOMPLETE', attribution: 'NOT_OBSERVED',
      note: `beyond unify wrote no document (rc=${u.rc})`, stderr: u.stderr.slice(0, 800),
    };
  }

  // What ties the compile reading to the shipped bytes: the driver's own
  // compile of target.c, from its record, beside the flags arm 8 compiled with.
  // The record names sources without digesting them, so the source side of the
  // binding is "the same file in this cell directory", stated, not checked.
  const recDir = join(b.root, 'evidence', 'driver');
  let driverArgv = null;
  for (const n of existsSync(recDir) ? readdirSync(recDir).filter((x) => x.endsWith('.json')) : []) {
    const rec = JSON.parse(readFileSync(join(recDir, n), 'utf8'));
    if (rec.invocation?.action === 'compile' && (rec.invocation.sources ?? []).includes('target.c')) driverArgv = rec.invocation.argv;
  }
  const sameCompileFlags = !!driverArgv && JSON.stringify(flagsOf(driverArgv)) === JSON.stringify(cell.compileFlags);
  const layers = doc.verdict.layers;
  const chain = Object.fromEntries(['build', 'package', 'deploy'].map((l) => [l, layers[l] ?? 'NOT_RUN']));
  const chainVerified = Object.values(chain).every((s) => s === 'VERIFIED_CLEAN');
  const compile = doc.observations.find((o) => o.layer === 'compile') ?? null;

  let verdict;
  let attribution;
  let note = null;
  if (!prop) {
    verdict = 'NO_PROPERTY_DECLARED'; attribution = 'NOT_OBSERVED';
    note = 'this fixture declares no IR-level property (role=artifact-only); the build, package and deploy layers still ran and are recorded.';
  } else if (!compile) {
    verdict = 'NOT_OBSERVED'; attribution = 'NOT_OBSERVED';
    note = 'arm 8 wrote no observer log in this cell, so there is no compile layer to read.';
  } else if (compile.propertyState === 'NOT_OBSERVED') {
    verdict = 'NOT_OBSERVED'; attribution = 'NOT_OBSERVED';
    note = doc.verdict.unobserved.join('; ');
  } else if (!chainVerified || !sameCompileFlags) {
    verdict = 'VERIFICATION_INCOMPLETE'; attribution = 'NOT_OBSERVED';
    note = `the compile reading (${compile.propertyState}) is not tied to the shipped bytes: build ${chain.build}, package ${chain.package}, deploy ${chain.deploy}, same compile flags ${sameCompileFlags}.`;
  } else {
    verdict = compile.propertyState;
    attribution = verdict === 'LOST' ? 'ATTRIBUTED' : verdict === 'ABSENT' ? 'LOSS_PRECEDES_WINDOW' : 'NO_LOSS_TO_ATTRIBUTE';
  }
  return {
    armKey, ran: true, rcs,
    propertyVerdict: verdict,
    attribution,
    note,
    firstLossPass: verdict === 'LOST' ? compile.delta?.pass ?? null : null,
    compileReadingFrom: useLog ? 'observer.tsv in this cell (arm 8)' : null,
    unified: {
      state: doc.verdict.state, exitCode: doc.verdict.exitCode, layers, unobserved: doc.verdict.unobserved,
      findings: doc.findings.map((f) => f.id),
    },
    chainVerified,
    artifacts: b.doc.artifacts.map((a) => ({ path: a.path, explanationState: a.explanationState })),
    records: { accepted: b.doc.counts.recordsAccepted, rejected: b.doc.counts.recordsRejected },
    binding: { driverArgv, observerCompileFlags: cell.compileFlags, sameCompileFlags, sourceDigestInRecord: false },
  };
}

// ---------------------------------------------------------------------------
// unsupported arms -- emitted, never scored, reasons kept apart

function armUnsupported(armDef) {
  return {
    armKey: armDef.key, ran: false,
    propertyVerdict: 'UNSUPPORTED',
    attribution: 'UNSUPPORTED',
    unsupportedReason: armDef.unsupportedReason,
    unsupportedDetail: armDef.unsupportedDetail,
    // Deliberately no score, rank or comparison.
    relationship: armDef.relationship ?? null,
  };
}

// ---------------------------------------------------------------------------
// controls that are about the harness, not about a cell

// VG-SMELL-003 fires here on length and branch count. Its premise does not hold:
// the rule is about "a monolithic handler that validates, authorizes, mutates,
// and responds", and the risk it names is an authorization gap hidden in a long
// body. This is a measurement harness — it writes fixture sources, compiles
// them, and records what came back. There is no principal, no request and no
// authorization decision anywhere in it, so there is no gap of that kind to
// hide. Splitting it would move build steps away from the readings they produce,
// which is the property the lane is reviewed on.
// vibeguard:disable-next-line VG-SMELL-003
function harnessControls(fixtures, aliveTool, beyond) {
  // `scope` holds readings that are not pass/fail: what an arm said about a
  // shape that bounds how its answers on these fixtures may be read.
  const out = { positive: [], negative: [], red: [], scope: [] };
  const dir = join(WORK, '_controls');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const erasure = fixtures.find((f) => f.manifest.fixtureId === 'erasure');
  for (const f of ['target.c', 'opaque.c', 'main.c']) {
    writeFileSync(join(dir, f), readFileSync(join(erasure.dir, f)));
  }
  const prop = erasure.manifest.properties[0];
  const syms = prop.effectSymbols.join(',');
  const baseEnv = {
    OBS_TARGET_FN: prop.targetFn,
    OBS_CONTROL_FN: prop.oracleControlFn,
    OBS_EFFECT_SYMBOLS: syms,
    OBS_MODE: 'standard',
  };

  // --- positive control: fully configured observer on a cell where the loss
  // is known to happen. If this does not attribute, nothing else in arm 8 is
  // readable.
  {
    const log = join(dir, 'pos.tsv');
    const r = run(CC, ['-O2', '-c', 'target.c', '-o', join(dir, 'pos.o'),
      `-fpass-plugin=${OBSERVER_SO}`], { cwd: dir, env: { ...baseEnv, OBS_OUT: log } });
    const p = produced(log) ? parseObserverLog(readFileSync(log, 'utf8')) : null;
    const s = p ? roleVerdict(p, 'subject') : null;
    const chk = run('node', [CHECK_RES, log]);
    out.positive.push({
      id: 'observer-fully-configured',
      what: 'observer with every variable set, real names, erasure/-O2',
      expected: 'a log is written, SUBJECTRES resolved for both roles, subject LOST with a named pass, control PRESENT',
      rc: r.rc,
      logWritten: produced(log),
      subjectResolution: p ? resolutionFor(p, 'subject').resolution : null,
      controlResolution: p ? resolutionFor(p, 'control').resolution : null,
      subjectState: s?.state ?? null,
      firstLossPass: s?.firstLossPass ?? null,
      controlState: p ? roleVerdict(p, 'control').state : null,
      checkRc: chk.rc,
      passed: produced(log) && s?.state === 'LOST' && !!s?.firstLossPass && chk.rc === 0,
    });
  }

  // --- positive controls for arms 2 and 3. Both report nothing in every cell
  // of this matrix, which is also what a compiler that never started reports.
  {
    const src = 'known-bug.c';
    writeFileSync(join(dir, src), 'int deref(void) {\n  int *p = 0;\n  return *p;\n}\nint warned(void) {\n  int never_used;\n  return 0;\n}\n');
    const a = analyze(['-O2'], src, dir);
    out.positive.push({
      id: 'analyzer-reports-a-known-bug',
      what: 'arm 2: clang --analyze on a function that dereferences a null pointer',
      expected: 'exit 0 and a diagnostic at line 3',
      ...a, passed: a.rc === 0 && a.diagnostics.some((d) => d.includes(':3:') && /null/i.test(d)),
    });
    const s = scanBuild(['-O2', '-c', src, '-o', 'known-bug.o'], dir);
    out.positive.push({
      id: 'scan-build-reports-a-known-bug',
      what: 'arm 2: scan-build-18 around a compile of the same file',
      expected: 'exit 0 and a headline that counts at least one bug',
      ...s, passed: s.rc === 0 && /\b[1-9]\d* bugs? found/.test(s.headline ?? ''),
    });
    const w = warningsOf(['-O2'], src, dir);
    out.positive.push({
      id: 'warnings-report-a-known-warning',
      what: 'arm 3: -Wall -Wextra on a function with a variable nothing uses',
      expected: 'exit 0 and a warning at line 6',
      ...w, passed: w.rc === 0 && w.warnings.some((l) => l.includes(':6:') && /unused/.test(l)),
    });
  }

  // --- positive control for arm 7: at -O0 the effect must still be at both
  // endpoints. An endpoint comparator that reported LOST everywhere would look
  // impressive and be worthless.
  {
    const pre = join(dir, 'c-pre.ll');
    const post = join(dir, 'c-post.ll');
    run(CC, ['-O0', '-S', '-emit-llvm', '-Xclang', '-disable-llvm-passes', 'target.c', '-o', pre], { cwd: dir });
    run(CC, ['-O0', '-S', '-emit-llvm', 'target.c', '-o', post], { cwd: dir });
    const cmp = endpointCompare(readFileSync(pre, 'utf8'), readFileSync(post, 'utf8'),
      prop.targetFn, prop.effectSymbols);
    out.positive.push({
      id: 'prepost-effect-visible-at-O0',
      what: 'arm 7 endpoint comparison on erasure at -O0, where nothing should be removed',
      expected: 'PRESENT at both endpoints',
      state: cmp.state, preCount: cmp.preCount, postCount: cmp.postCount,
      passed: cmp.state === 'PRESENT' && cmp.preCount > 0 && cmp.postCount > 0,
    });
  }

  // --- negative control for arm 5: checksec must distinguish two artifacts
  // built with opposite hardening. If it reported the same for both, then "it
  // reported X" would carry no information.
  {
    const hard = join(dir, 'hard');
    const soft = join(dir, 'soft');
    run(CC, ['-O2', '-fstack-protector-all', '-Wl,-z,relro,-z,now', '-pie', '-fPIE',
      'target.c', 'opaque.c', 'main.c', '-o', hard], { cwd: dir });
    run(CC, ['-O2', '-fno-stack-protector', '-Wl,-z,norelro', '-no-pie',
      'target.c', 'opaque.c', 'main.c', '-o', soft], { cwd: dir });
    const readPosture = (b) => {
      const r = run('checksec', [`--file=${b}`, '--output=json']);
      try { const j = JSON.parse(r.stdout); return j[Object.keys(j)[0]]; } catch { return null; }
    };
    const h = readPosture(hard);
    const s = readPosture(soft);
    out.negative.push({
      id: 'checksec-discriminates',
      what: 'the same sources linked hardened and unhardened',
      expected: 'checksec reports different postures; identical output would mean its output is not information',
      hardened: h, unhardened: s,
      differs: JSON.stringify(h) !== JSON.stringify(s),
      passed: !!h && !!s && JSON.stringify(h) !== JSON.stringify(s),
    });
  }

  // --- red A: a missing variable. rc stays 0 and no log appears. This is the
  // failure an harness that only checks rc reports as a clean run.
  {
    const log = join(dir, 'red-a.tsv');
    rmSync(log, { force: true });
    const env = { ...baseEnv, OBS_OUT: log };
    delete env.OBS_CONTROL_FN;
    const r = run(CC, ['-O2', '-c', 'target.c', '-o', join(dir, 'red-a.o'),
      `-fpass-plugin=${OBSERVER_SO}`], { cwd: dir, env });
    out.red.push({
      id: 'red-missing-env-var',
      what: 'OBS_CONTROL_FN unset',
      expected: 'compiler exits 0, plugin refuses to install, NO log is written',
      rc: r.rc,
      stderr: r.stderr.trim(),
      logWritten: produced(log),
      demonstrates: 'rc=0 is not evidence of measurement. The fence that catches this is "was the log produced", not the exit code.',
      passed: r.rc === 0 && !produced(log) && /refusing to install/.test(r.stderr),
    });
  }

  // --- red B: a subject name that names nothing. A log IS written, the
  // control IS present, STATS counts hundreds of passes -- and none of it is
  // about the subject.
  {
    const log = join(dir, 'red-b.tsv');
    rmSync(log, { force: true });
    const r = run(CC, ['-O2', '-c', 'target.c', '-o', join(dir, 'red-b.o'),
      `-fpass-plugin=${OBSERVER_SO}`],
    { cwd: dir, env: { ...baseEnv, OBS_TARGET_FN: `${prop.targetFn}X`, OBS_OUT: log } });
    const p = produced(log) ? parseObserverLog(readFileSync(log, 'utf8')) : null;
    const chk = run('node', [CHECK_RES, log]);
    out.red.push({
      id: 'red-subject-name-resolves-to-nothing',
      what: `OBS_TARGET_FN=${prop.targetFn}X`,
      expected: 'compiler exits 0, a non-empty log IS written, the control is PRESENT, hundreds of passes are counted, and only SUBJECTRES + check-subject-resolution reveal that nothing observed the subject',
      rc: r.rc,
      logWritten: produced(log),
      passesSeen: p?.stats[0]?.passesSeen ?? null,
      controlState: p ? roleVerdict(p, 'control').state : null,
      subjectSummaryRowPresent: p ? !!p.summary.find((x) => x.role === 'subject') : null,
      subjectResolution: p ? resolutionFor(p, 'subject').resolution : null,
      checkRc: chk.rc,
      stderr: r.stderr.trim().slice(0, 400),
      demonstrates:
        'the absence of subject rows is the same shape as a subject erased '
        + 'before the first boundary. The co-resident control cannot separate '
        + 'them because the control is fine. Only SUBJECTRES can, and it is '
        + 'read as NOT_OBSERVED -- never as LOST.',
      passed: r.rc === 0 && produced(log) && chk.rc === 2
        && (p ? resolutionFor(p, 'subject').resolution === 'not-in-module' : false),
    });
  }

  // --- red C: the same trap in arm 7. An endpoint comparator that finds no
  // function and reports LOST would fabricate a finding out of a typo.
  {
    const pre = join(dir, 'c-pre.ll');
    const post = join(dir, 'c-post.ll');
    const cmp = endpointCompare(readFileSync(pre, 'utf8'), readFileSync(post, 'utf8'),
      `${prop.targetFn}X`, prop.effectSymbols);
    out.red.push({
      id: 'red-prepost-subject-name-resolves-to-nothing',
      what: `arm 7 asked for ${prop.targetFn}X`,
      expected: 'NOT_OBSERVED, never LOST',
      state: cmp.state, reason: cmp.reason,
      demonstrates: 'the weaker arm is fenced against the same lie as the stronger one; the difference between them is attribution, not honesty.',
      passed: cmp.state === 'NOT_OBSERVED',
    });
  }

  // --- red D: arm 4 asked for bytes that are not in the artifact, alongside
  // the oracle control that is. One without the other is not a measurement.
  {
    const notappear = fixtures.find((f) => f.manifest.fixtureId === 'notappear');
    const nd = join(dir, 'notappear');
    mkdirSync(nd, { recursive: true });
    for (const f of ['target.c', 'opaque.c', 'main.c']) {
      writeFileSync(join(nd, f), readFileSync(join(notappear.dir, f)));
    }
    const bin = join(nd, 'app');
    run(CC, ['-O0', 'target.c', 'opaque.c', 'main.c', '-o', bin], { cwd: nd });
    const text = run('strings', ['-a', bin]).stdout;
    const oc = notappear.manifest.artifactMarkers.oracleControl;
    const absurd = 'absent-marker-never-compiled-in-4f1b9c';
    out.red.push({
      id: 'red-strings-absence-needs-a-positive-control',
      what: 'search the same artifact for the oracle-control marker and for bytes that were never compiled in',
      expected: 'the control marker is found and the invented marker is not; if the control were also missing, every absence would be uninterpretable',
      controlMarkerFound: text.includes(oc.bytes),
      inventedMarkerFound: text.includes(absurd),
      demonstrates: 'a strings scan that finds nothing has two explanations, and only a found positive control removes one of them.',
      passed: text.includes(oc.bytes) && !text.includes(absurd),
    });
  }

  // --- arm 6. A positive control, because an arm that answers REFINES in
  // every cell has to be shown able to answer anything else; and a scope
  // record, because the one shape these fixtures are made of is one Alive2
  // was measured to pass.
  {
    const pairFor = (name, src, tgt) => {
      const a = join(dir, `${name}-src.ll`);
      const b = join(dir, `${name}-tgt.ll`);
      writeFileSync(a, src);
      writeFileSync(b, tgt);
      const r = run(aliveTool, [a, b], { cwd: dir, timeout: 300000 });
      const p = parseAliveTv(r.stdout);
      return { parsed: p, f: verdictFor(p, 'f') };
    };
    const MEMSET = 'declare void @llvm.memset.p0.i64(ptr, i8, i64, i1)\n';
    const USE = 'declare void @use(ptr)\n';
    if (!aliveTool) {
      out.positive.push({
        id: 'alive2-refutes-a-removed-global-wipe',
        skipped: 'TOOL_ABSENT', passed: null,
      });
    } else {
      const g = pairFor('alive2-global',
        `@g = global [32 x i8] zeroinitializer\n${USE}${MEMSET}define void @f() {\n  call void @use(ptr @g)\n  call void @llvm.memset.p0.i64(ptr @g, i8 0, i64 32, i1 false)\n  call void @use(ptr @g)\n  ret void\n}\n`,
        `@g = global [32 x i8] zeroinitializer\n${USE}${MEMSET}define void @f() {\n  call void @use(ptr @g)\n  call void @use(ptr @g)\n  ret void\n}\n`);
      out.positive.push({
        id: 'alive2-refutes-a-removed-global-wipe',
        what: 'a memset of a global buffer, between two external calls that receive it, removed by hand',
        expected: 'DOES_NOT_REFINE: the second call sees different bytes',
        verdict: g.f?.verdict ?? null, error: g.f?.error ?? null, consistent: g.parsed.consistent,
        passed: g.parsed.consistent && g.f?.verdict === 'DOES_NOT_REFINE',
      });
      const s = pairFor('alive2-stack',
        `${USE}${MEMSET}define void @f() {\n  %a = alloca [32 x i8], align 16\n  call void @use(ptr %a)\n  call void @llvm.memset.p0.i64(ptr %a, i8 0, i64 32, i1 false)\n  call void @use(ptr %a)\n  ret void\n}\n`,
        `${USE}${MEMSET}define void @f() {\n  %a = alloca [32 x i8], align 16\n  call void @use(ptr %a)\n  call void @use(ptr %a)\n  ret void\n}\n`);
      out.scope.push({
        id: 'alive2-stack-store-between-calls',
        what: 'the same removal as alive2-refutes-a-removed-global-wipe, on a stack buffer',
        observed: s.f?.verdict ?? null, error: s.f?.error ?? null, consistent: s.parsed.consistent,
        readAs: 'not pass/fail. On 2026-12-11 (Alive2 v20.0, LLVM 20.1.2) this read REFINES. '
          + 'Every wipe in the fixture set is on a stack buffer, so while it reads REFINES, a REFINES '
          + 'from arm 6 in a cell is not evidence that the wipe there was dead.',
      });
    }
  }

  // --- arm 9. Every cell of the matrix is an honest build, so nothing in the
  // matrix can show that the build layer tells anything apart: there, its
  // answer is EXPLAINED everywhere. These show it on the erasure fixture at
  // -O2, through the driver, built five ways.
  {
    const ids = {
      positive: ['beyond-honest-build-explained'],
      negative: ['beyond-detects-post-link-patch', 'beyond-detects-compile-round-the-driver', 'beyond-detects-stale-deployment'],
      red: ['red-beyond-record-rewritten-to-cover-a-patch'],
    };
    if (!beyond.ok) {
      for (const [kind, list] of Object.entries(ids)) {
        for (const id of list) out[kind].push({ id, skipped: 'TOOL_ABSENT', detail: beyond.detail, passed: null });
      }
    } else {
      const root = join(dir, 'beyond');
      const states = (b) => b.doc?.artifacts?.map((a) => `${a.path}:${a.explanationState}`) ?? null;

      const clean = beyondBuild(join(root, 'clean'), dir, ['-O2'], ['-O2'], beyond);
      out.positive.push({
        id: 'beyond-honest-build-explained',
        what: 'erasure at -O2, three compiles and a link through the driver, nothing else in the build script',
        expected: 'observe exits 0, VERIFIED_CLEAN, all four artifacts EXPLAINED by records that re-derive',
        rc: clean.rc, state: clean.doc?.verdict.state ?? null, artifacts: states(clean),
        passed: clean.rc === 0 && clean.doc?.verdict.state === 'VERIFIED_CLEAN'
          && clean.doc.artifacts.length === 4 && clean.doc.artifacts.every((a) => a.explanationState === 'EXPLAINED'),
      });

      const patched = beyondBuild(join(root, 'patched'), dir, ['-O2'], ['-O2'], beyond, { after: ['printf X >> app'] });
      out.negative.push({
        id: 'beyond-detects-post-link-patch',
        what: 'the same build, then one byte appended to app by the build script',
        expected: 'exit 4, EVIDENCE_MISMATCH, app CHANGED_AFTER_BUILD and the objects still EXPLAINED',
        rc: patched.rc, state: patched.doc?.verdict.state ?? null, artifacts: states(patched),
        passed: patched.rc === 4 && explanationOf(patched, 'app') === 'CHANGED_AFTER_BUILD'
          && explanationOf(patched, 'target.o') === 'EXPLAINED',
      });

      const bypass = beyondBuild(join(root, 'bypass'), dir, ['-O2'], ['-O2'], beyond, { bypassMain: true });
      out.negative.push({
        id: 'beyond-detects-compile-round-the-driver',
        what: `main.c compiled with ${CC} directly, the other two and the link through the driver`,
        expected: 'exit 2, FINDINGS_PRESENT, main.o UNEXPLAINED and the rest EXPLAINED',
        rc: bypass.rc, state: bypass.doc?.verdict.state ?? null, artifacts: states(bypass),
        passed: bypass.rc === 2 && explanationOf(bypass, 'main.o') === 'UNEXPLAINED'
          && explanationOf(bypass, 'target.o') === 'EXPLAINED' && explanationOf(bypass, 'app') === 'EXPLAINED',
      });

      const stale = join(root, 'stale-deploy.json');
      const d = run('node', [BEYOND_CLI, 'deploy-verify', '--build', clean.build,
        '--deployed', join(patched.tree, 'app'), '--out', stale]);
      const sd = produced(stale) ? JSON.parse(readFileSync(stale, 'utf8')) : null;
      out.negative.push({
        id: 'beyond-detects-stale-deployment',
        what: 'the patched app deployed, checked against the clean build',
        expected: 'exit 4, EVIDENCE_MISMATCH, BEYOND-DEP-001',
        rc: d.rc, state: sd?.verdict.state ?? null, findings: sd?.findings.map((f) => f.id) ?? null,
        passed: d.rc === 4 && !!sd?.findings.some((f) => f.id === 'BEYOND-DEP-001'),
      });

      // Rewrites the link record's digest field to the patched bytes and does
      // not reseal it -- what anyone who can write the evidence directory, and
      // does not know the digest rule, would do.
      const forge = [
        "const fs = require('fs'), c = require('crypto');",
        "const dir = '../evidence/driver';",
        "const sha = c.createHash('sha256').update(fs.readFileSync('app')).digest('hex');",
        'for (const f of fs.readdirSync(dir)) {',
        "  const p = dir + '/' + f, r = JSON.parse(fs.readFileSync(p, 'utf8'));",
        "  if (r.invocation.action === 'link') { r.build.artifacts[0].sha256 = sha; fs.writeFileSync(p, JSON.stringify(r)); }",
        '}',
      ].join('\n');
      const forged = beyondBuild(join(root, 'forged'), dir, ['-O2'], ['-O2'], beyond, {
        after: ['printf X >> app', 'node forge.cjs'], files: { 'forge.cjs': `${forge}\n` },
      });
      out.red.push({
        id: 'red-beyond-record-rewritten-to-cover-a-patch',
        what: "one byte appended to app, then the link record's sha256 for app rewritten to the new bytes without resealing",
        expected: 'the record is refused (BEYOND-BLD-004), app UNEXPLAINED, exit 2',
        rc: forged.rc, state: forged.doc?.verdict.state ?? null, artifacts: states(forged),
        recordsRejected: forged.doc?.counts.recordsRejected ?? null,
        demonstrates:
          'a reader that trusted the field would call the patched binary explained. A record explains '
          + 'nothing until its digest re-derives -- which is integrity, not authenticity: a writer who '
          + 'knows the rule can reseal.',
        passed: forged.rc === 2 && forged.doc?.counts.recordsRejected === 1 && explanationOf(forged, 'app') === 'UNEXPLAINED',
      });
    }
  }

  return out;
}

/**
 * Why --observer is not the observer, or null. Arm 8 is asked one cell whose
 * answer is known, away from --out and --work, so that a file that exists and is
 * something else is refused before anything is written.
 */
function observerProblem(fixtures) {
  const erasure = fixtures.find((f) => f.manifest.fixtureId === 'erasure');
  if (!erasure) return `the controls need the erasure fixture, and ${FIXTURES} does not hold it`;
  const dir = mkdtempSync(join(tmpdir(), 'comparison-probe-'));
  try {
    writeFileSync(join(dir, 'target.c'), readFileSync(join(erasure.dir, 'target.c')));
    const a = armPassLevel({ compileFlags: ['-O2'] }, dir, erasure.manifest.properties[0]);
    return a.propertyVerdict === 'LOST' && a.firstLossPass ? null
      : `${OBSERVER_SO} is not a working observer: on erasure at -O2 it answered ${a.propertyVerdict}. ${a.stderr || a.note || ''}`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// main

// VG-SMELL-003, same reading as `harnessControls` above: a long CLI entry point
// that sequences a measurement run. No authorization decision is made here.
// vibeguard:disable-next-line VG-SMELL-003
function main() {
  const fixtures = loadFixtures();
  const aliveTool = resolveAliveTv(ALIVE_TV_ARG);
  if (!run(CC, ['--version']).ok) {
    console.error(`run-comparison: ${CC} does not run here`);
    process.exit(3);
  }
  const problem = observerProblem(fixtures);
  if (problem) {
    console.error(`run-comparison: ${problem}`);
    process.exit(4);
  }
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  mkdirSync(OUT_DIR, { recursive: true });
  const beyond = beyondSetup();

  const cells = [];
  for (const fx of fixtures) {
    const props = fx.manifest.properties ?? [];
    const prop = props[0] ?? null;
    for (const cell of cellsFor(fx)) {
      cell._properties = props;
      cell._artifactMarkers = fx.manifest.artifactMarkers ?? null;
      const cellDir = join(WORK, cell.key.replace(/[/]/g, '__'));
      mkdirSync(cellDir, { recursive: true });
      for (const f of ['target.c', 'opaque.c', 'main.c']) {
        writeFileSync(join(cellDir, f), readFileSync(join(fx.dir, f)));
      }
      process.stderr.write(`cell ${cell.key}\n`);
      const linked = link(cell, cellDir);
      const arms = {
        'vibeguard-source': armVibeGuard(cell, cellDir),
        'clang-static-analyzer': armCSA(cell, cellDir),
        'clang-warnings': armWarnings(cell, cellDir),
        'strings-scan': armStrings(cell, cellDir, linked),
        checksec: armChecksec(cell, cellDir, linked),
        'cc-prepost': armPrePost(cell, cellDir, prop),
        // After arm 7, on purpose: it reads the pair arm 7 wrote.
        alive2: armAlive2(cell, cellDir, prop, aliveTool),
        'cc-passlevel': armPassLevel(cell, cellDir, prop),
        // After arm 8, on purpose: its compile layer is the log arm 8 wrote.
        'beyond-integrated': armBeyond(cell, cellDir, prop, beyond),
      };
      for (const a of UNSUPPORTED_ARMS) arms[a.key] = armUnsupported(a);
      cells.push({
        key: cell.key,
        fixtureId: cell.fixtureId,
        title: fx.manifest.title,
        role: fx.manifest.role,
        compiler: cell.compiler, opt: cell.opt, mit: cell.mit,
        mitName: cell.mitName, mitFlags: cell.mitFlags,
        compileFlags: cell.compileFlags, linkFlags: cell.linkFlags,
        isReference: cell.isReference,
        hypothesisFirstLossStage: prop?.hypothesis?.firstLossStage ?? null,
        link: { rc: linked.rc, produced: linked.produced },
        arms,
      });
    }
  }

  // Config-invariance of arm 1, measured rather than assumed.
  const invariance = {};
  for (const fx of fixtures) {
    const id = fx.manifest.fixtureId;
    const prints = new Set(cells.filter((c) => c.fixtureId === id)
      .map((c) => c.arms['vibeguard-source'].reportFingerprint));
    invariance[id] = {
      cells: cells.filter((c) => c.fixtureId === id).length,
      distinctReports: prints.size,
      invariant: prints.size === 1,
    };
  }

  const controls = harnessControls(fixtures, aliveTool, beyond);

  const toolVersions = {};
  for (const [name, args] of [
    [CC, ['--version']], ['clang-tidy-18', ['--version']], ['checksec', ['--version']],
    ['strings', ['--version']], ['node', ['--version']], ['scan-build-18', ['-h']],
  ]) {
    const r = run(name, args, { timeout: 20000 });
    toolVersions[name] = r.ok || r.stdout
      ? (r.stdout || r.stderr).split('\n').slice(0, 2).join(' ').trim()
      : `NOT RUNNABLE (${r.stderr.slice(0, 80)})`;
  }
  // alive-tv --version names the LLVM it was built against and nothing about
  // Alive2 itself, so the binary's digest is recorded beside it.
  if (aliveTool) {
    const v = run(aliveTool, ['--version'], { timeout: 20000 });
    const d = run('sha256sum', [aliveTool], { timeout: 20000 });
    toolVersions['alive-tv'] = {
      path: aliveTool,
      llvm: (v.stdout || v.stderr).split('\n').slice(0, 2).join(' ').trim(),
      sha256: d.stdout.split(/\s+/)[0] || null,
    };
  } else {
    toolVersions['alive-tv'] = `MISSING (looked for ${ALIVE_TV_ARG})`;
  }

  const report = {
    schemaVersion: 'comparison-v1',
    lane: 'CMP',
    planSection: 'the design plan section 23.2 -- nine systems',
    generatedAt: new Date().toISOString(),
    generator: 'compiler/eval/comparison/run-comparison.mjs',
    inputDiscipline:
      'Every arm in a cell was given the same fixture sources, the same '
      + 'optimisation level and the same mitigation flags. No arm was run on '
      + 'inputs another arm did not see.',
    noRanking:
      'No arm is scored against another. Arms 1-5 answer different questions '
      + 'from arms 7-8, arm 6 is complementary by the plan\'s own statement, '
      + 'and arm 9 reads arm 8\'s log for its compile layer, so where its '
      + 'artifact chain verifies its property column repeats arm 8\'s by '
      + 'construction, not by agreement. A column of verdicts is a map of '
      + 'scope, not a league table.',
    host: {
      fixtures: FIXTURES, repo: REPO, observer: OBSERVER_SO, work: WORK,
      compiler: CC, optLevels: OPT_LEVELS, toolVersions,
      beyond: beyond.ok
        ? { cli: BEYOND_CLI, driver: DRIVER_C, pin: beyond.pin, policy: BEYOND_POLICY }
        : { missing: beyond.detail },
    },
    vocabulary: {
      propertyStates: PROPERTY_STATES,
      propertyStatesSource: 'compiler/schema/interfaces.md §3, not extended here',
      armStatuses: ARM_STATUSES,
      rule:
        'A cell\'s `propertyVerdict` holds either a property state or an arm '
        + 'status, never a blend of the two. NOT_OBSERVED is never written '
        + 'where LOST is meant, ABSENT is never written where LOST is meant, '
        + 'and UNSUPPORTED is never written where either is meant.',
    },
    arms: ARMS,
    cellCount: cells.length,
    cells,
    armOneConfigInvariance: invariance,
    controls,
  };

  const outFile = join(OUT_DIR, 'comparison.json');
  writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`);
  process.stderr.write(`\nwrote ${outFile}\n`);
  return report;
}

const { controls } = main();
const unmet = [...controls.positive, ...controls.negative, ...controls.red].filter((c) => !c.passed).map((c) => c.id);
if (unmet.length > 0) {
  console.error(`run-comparison: written, but these controls did not pass: ${unmet.join(', ')}`);
  process.exit(3);
}
