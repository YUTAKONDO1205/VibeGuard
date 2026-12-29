#!/usr/bin/env node
// Artefact security verifier — CLI.
//
//   node bin/vg-artefact-verify.mjs [options] <file|dir> ...
//
// THE COUNTING CONTRACT
//
// The run always prints `inputs=N checked=C skipped=S` and exits NON-ZERO when
// N is 0 unless `--allow-empty` was passed. An empty scan that reports success
// has happened three times in this repository; the guard is at the one place
// every path leaves through, `finish()` below, and `test/cli.test.mjs` runs the
// binary against an empty directory and asserts the exit code.
//
// SKIP IS NOT PASS
//
// A file that exists and cannot be read as ELF64 is INCOMPLETE (exit 3), not a
// skip. The only skip is a directory entry that does not look like an ELF at
// all when `--recursive` walked into it, and every skipped case is listed by
// name. There is no environment variable that turns a failure into a pass.

import { readdirSync, statSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyPath, exitCodeFor, EXIT_OK, EXIT_TOOL_FAILED, EXIT_FINDINGS, EXIT_INCOMPLETE, EXIT_INTEGRITY } from '../src/verify.mjs';
import { STATE } from '../src/properties.mjs';
import { readPolicyDocument, asksSomething, SEVERITIES, UNCHECKED_KEYS } from '../src/policy-file.mjs';
import { parseJsonText } from '../src/json-text.mjs';

const USAGE = `vg-artefact-verify — verify a finished ELF against the artefact policy

  node bin/vg-artefact-verify.mjs [options] <file|dir> ...

Options
  --policy <file>        JSON with { require, forbidStrings, expectStrings,
                         allowedDynamicDependencies }. Same shape as
                         policy.artifact in compiler/schema/policy.schema.json;
                         a whole policy file is read too. A key that is in
                         neither is exit 4. A policy that asks nothing here is
                         exit 3.
  --checked-elsewhere <key>
                         ${Object.keys(UNCHECKED_KEYS).join(' | ')}: policy keys this
                         program does not check, each exit 3 when the policy
                         uses it. This says another program checks it. Repeatable.
  --require <a,b,c>      Override policy.require. Repeatable.
  --forbid <s>           Add a forbidden literal. Repeatable.
  --expect <s>           Add a control literal that MUST be found; if it is not,
                         the extractor is broken and the run is INCOMPLETE.
                         Repeatable.
  --allowed-lib <name>   Add a library the image may name in DT_NEEDED, DT_AUDIT,
                         DT_DEPAUDIT, DT_FILTER or DT_AUXILIARY. Repeatable;
                         enables the dependency check.
  --pin <sha256>         Compare the artefact digest. A mismatch is exit 4. No
                         VG-ART finding is emitted: that id is owned elsewhere.
  --fail-on <sev>        low|medium|high|critical. Default medium.
  --recursive            Walk directories.
  --allow-empty          Permit zero inputs (still prints the counts).
  --json <file>          Write the full record.
  --quiet                Counts and findings only.

Exit codes (compiler/schema/interfaces.md section 7)
  0 clean · 1 tool failed · 2 findings · 3 a check could not be completed · 4 digest/policy
`;

/** Every option name, to see one where a value belongs. */
const OPTIONS = new Set(USAGE.match(/--[a-z-]+/g));

function parseArgs(argv) {
  const o = {
    inputs: [], policy: null, require: null, forbid: [], expect: [], allowedLibs: null,
    pin: null, failOn: 'medium', recursive: false, allowEmpty: false, json: null, quiet: false, checkedElsewhere: [],
  };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    // An unset shell variable leaves "", or nothing, so that the next option is taken for the value.
    const next = () => {
      const v = argv[++i];
      if (!v || OPTIONS.has(v)) throw new Error(`${a} needs a value`);
      return v;
    };
    // The first of two would be ignored, and what it asks with it.
    const only = () => {
      if (seen.has(a)) throw new Error(`${a} is given twice`);
      seen.add(a);
      return next();
    };
    switch (a) {
      case '-h': case '--help': o.help = true; break;
      case '--policy': o.policy = only(); break;
      case '--require':
        (o.require ??= []).push(...next().split(',').map((s) => s.trim()).filter(Boolean));
        if (o.require.length === 0) throw new Error('--require names nothing');
        break;
      case '--forbid': o.forbid.push(next()); break;
      case '--expect': o.expect.push(next()); break;
      case '--allowed-lib': (o.allowedLibs ??= []).push(next()); break;
      case '--checked-elsewhere': {
        const key = next();
        if (!Object.hasOwn(UNCHECKED_KEYS, key)) {
          throw new Error(`--checked-elsewhere takes ${Object.keys(UNCHECKED_KEYS).join(', ')}; ${key} is not one of them`);
        }
        o.checkedElsewhere.push(key);
        break;
      }
      case '--pin': o.pin = only().toLowerCase(); break;
      case '--fail-on':
        o.failOn = next();
        if (!SEVERITIES.includes(o.failOn)) throw new Error(`--fail-on takes ${SEVERITIES.join(', ')}; ${o.failOn} is not one of them`);
        break;
      case '--recursive': o.recursive = true; break;
      case '--allow-empty': o.allowEmpty = true; break;
      case '--json': o.json = next(); break;
      case '--quiet': o.quiet = true; break;
      default:
        if (a.startsWith('-')) throw new Error(`unknown option ${a}`);
        o.inputs.push(a);
    }
  }
  return o;
}

const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

function looksElf(path) {
  try {
    const fd = readFileSync(path);
    return fd.length >= 4 && fd.subarray(0, 4).equals(ELF_MAGIC);
  } catch {
    return false;
  }
}

/** Expand the command line into the list of files that will be checked. */
function collect(opts) {
  const files = [];
  const skipped = [];
  const missing = [];
  for (const raw of opts.inputs) {
    const p = resolve(raw);
    let st;
    try {
      st = statSync(p);
    } catch {
      missing.push(raw);
      continue;
    }
    if (st.isDirectory()) {
      const walk = (dir) => {
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          const child = join(dir, e.name);
          if (e.isDirectory()) {
            if (opts.recursive) walk(child);
            else skipped.push([child, 'directory (no --recursive)']);
          } else if (e.isFile()) {
            // A named file is always checked. A file merely *found* by walking
            // is skipped only when it carries no ELF magic — and it is listed.
            if (looksElf(child)) files.push(child);
            else skipped.push([child, 'no ELF magic']);
          }
        }
      };
      walk(p);
    } else {
      files.push(p);
    }
  }
  return { files, skipped, missing };
}

function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`vg-artefact-verify: ${e.message}\n\n${USAGE}`);
    return EXIT_TOOL_FAILED;
  }
  if (opts.help) {
    process.stdout.write(USAGE);
    return EXIT_OK;
  }

  let policy = { require: [], forbidStrings: [], expectStrings: [], allowedDynamicDependencies: null };
  let unchecked = [];
  let hasSection = false;
  if (opts.policy) {
    let text;
    try {
      text = readFileSync(opts.policy);
    } catch (e) {
      process.stderr.write(`vg-artefact-verify: cannot read policy ${opts.policy}: ${e.message}\n`);
      return EXIT_INTEGRITY;
    }
    let parsed;
    try {
      parsed = parseJsonText(text);
    } catch (e) {
      process.stderr.write(`vg-artefact-verify: the policy is refused: ${e.message}\n`);
      return EXIT_INTEGRITY;
    }
    const read = readPolicyDocument(parsed);
    if (read.error) {
      process.stderr.write(`vg-artefact-verify: ${read.error}\n`);
      return EXIT_INTEGRITY;
    }
    ({ policy, unchecked, hasSection } = read);
  }
  if (opts.require) policy.require = opts.require;
  policy.forbidStrings = [...policy.forbidStrings, ...opts.forbid];
  policy.expectStrings = [...policy.expectStrings, ...opts.expect];
  if (opts.allowedLibs) policy.allowedDynamicDependencies = [...(policy.allowedDynamicDependencies ?? []), ...opts.allowedLibs];

  // What the policy asks and this run leaves open, whatever the artefacts say.
  const policyIncomplete = unchecked.filter((k) => !opts.checkedElsewhere.includes(k)).map((k) =>
    `artifact.${k} asks ${UNCHECKED_KEYS[k]}; this program does not check it. ` +
    `If another one does, say so with --checked-elsewhere ${k}.`);
  if (opts.policy && !asksSomething(policy) && !opts.pin) {
    policyIncomplete.push(hasSection
      ? 'the policy asks nothing of the artefact that this program checks'
      : 'the policy has no "artifact" section, so it asks nothing of the artefact');
  }
  const elsewhere = unchecked.filter((k) => opts.checkedElsewhere.includes(k));

  const { files, skipped, missing } = collect(opts);

  const results = [];
  let checked = 0;
  let worst = EXIT_OK;
  const bump = (code) => {
    // 4 > 2 > 3 > 1 > 0 in reporting weight: an integrity failure is the most
    // specific thing a run can conclude, and 3 must never be flattened to 0.
    const weight = { 0: 0, 1: 1, 3: 2, 2: 3, 4: 4 };
    if (weight[code] > weight[worst]) worst = code;
  };

  for (const raw of missing) {
    process.stderr.write(`  MISSING  ${raw} — named on the command line and not present\n`);
    bump(EXIT_INCOMPLETE);
    results.push({ path: raw, exit: EXIT_INCOMPLETE, incomplete: ['input does not exist'], findings: [] });
  }

  for (const f of files) {
    const r = verifyPath(f, policy);
    checked += 1;
    let code = exitCodeFor(r, opts.failOn);
    if (opts.pin && r.observation.sha256 && r.observation.sha256 !== opts.pin) {
      process.stdout.write(
        `  DIGEST   ${rel(f)}\n` +
        `           pinned   ${opts.pin}\n` +
        `           observed ${r.observation.sha256}\n` +
        '           (no VG-ART finding: the digest-mismatch id is owned by the evidence verifier)\n');
      code = EXIT_INTEGRITY;
    }
    bump(code);
    results.push({ path: f, exit: code, ...r });

    if (!opts.quiet) report(f, r, code);
    else for (const fi of r.findings) process.stdout.write(`  ${fi.severity.toUpperCase().padEnd(8)} ${fi.id}  ${rel(f)}  ${fi.title}\n`);
    // Also with --quiet: it says what the exit code does not cover.
    if (r.observation.instructionsNotRead) {
      process.stdout.write(`  instructions not read (${r.observation.instructionsNotRead})${opts.quiet ? `  ${rel(f)}` : ''}: forbidden strings were looked for in one piece only\n`);
    }
  }

  for (const [p, why] of skipped) process.stdout.write(`  SKIPPED  ${rel(p)} — ${why}\n`);
  for (const k of elsewhere) process.stdout.write(`  artifact.${k} is not checked here: --checked-elsewhere\n`);
  for (const inc of policyIncomplete) {
    process.stdout.write(`  INCOMPLETE policy: ${inc}\n`);
    bump(EXIT_INCOMPLETE);
  }

  return finish({ inputs: files.length + missing.length, checked, skipped, results, worst, opts, policyIncomplete, elsewhere });
}

function rel(p) {
  const r = relative(process.cwd(), p);
  return r && !r.startsWith('..' + sep) && r !== '..' ? r : p;
}

function report(f, r, code) {
  const o = r.observation;
  process.stdout.write(`\n${rel(f)}\n`);
  if (o.supported === false) {
    process.stdout.write(`  unreadable: ${o.reason}\n`);
    return;
  }
  process.stdout.write(`  sha256 ${o.sha256}\n`);
  process.stdout.write(`  form ${o.linkForm}  sections ${o.sections.length}  exec-sections ${o.executableSections.length}` +
    `  imports ${o.symbolCounts.undefined}  exports ${o.symbolCounts.exported}  needed ${o.dynamicDependencies.length}\n`);
  const p = o.properties;
  const cell = (n) => `${n}=${p[n].state}`;
  process.stdout.write('  ' + ['pie', 'nx', 'relro-full', 'stack-protector', 'fortify', 'build-id', 'no-writable-executable-section']
    .map(cell).join('  ') + '\n');
  if (p['relro-full'].level) process.stdout.write(`  relro level ${p['relro-full'].level}\n`);
  if (o.buildId) process.stdout.write(`  build-id ${o.buildId}\n`);
  if (o.initFunctions.length) {
    process.stdout.write(`  init functions ${o.initFunctions.length}: ` +
      o.initFunctions.map((e) => `${e.array}[${e.slot}]->${e.target ?? 'UNRESOLVED'}`).join(', ') + '\n');
  }
  if (o.debugSections.length) process.stdout.write(`  debug sections ${o.debugSections.join(', ')}\n`);
  for (const c of o.residueControls ?? []) {
    process.stdout.write(`  control ${JSON.stringify(c.needle)} ${c.found ? 'FOUND' : 'NOT FOUND — extractor is broken'}\n`);
  }
  for (const fi of r.findings) {
    process.stdout.write(`  ${fi.severity.toUpperCase().padEnd(8)} ${fi.id}  ${fi.title}\n           ${fi.detail}\n`);
  }
  for (const inc of r.incomplete) process.stdout.write(`  INCOMPLETE ${inc}\n`);
  process.stdout.write(`  exit ${code}\n`);
}

function finish({ inputs, checked, skipped, results, worst, opts, policyIncomplete, elsewhere }) {
  const findings = results.reduce((n, r) => n + (r.findings?.length ?? 0), 0);
  const incomplete = results.reduce((n, r) => n + (r.incomplete?.length ?? 0), policyIncomplete.length);

  process.stdout.write(`\ninputs=${inputs} checked=${checked} skipped=${skipped.length}\n`);
  process.stdout.write(`findings=${findings} incomplete=${incomplete}\n`);
  if (skipped.length > 0) {
    process.stdout.write('skipped cases, by name:\n');
    for (const [p, why] of skipped) process.stdout.write(`  ${rel(p)} — ${why}\n`);
  }

  if (opts.json) {
    writeFileSync(opts.json, JSON.stringify({
      inputs, checked, skipped: skipped.map(([p, why]) => ({ path: rel(p), why })), results,
      ...(policyIncomplete.length > 0 && { policyIncomplete }),
      ...(elsewhere.length > 0 && { checkedElsewhere: elsewhere }),
    }, null, 2) + '\n');
  }

  // THE GUARD. Every path out of this program passes here.
  if (inputs === 0 && !opts.allowEmpty) {
    process.stderr.write('vg-artefact-verify: nothing was checked. An empty scan is not a pass; ' +
      'pass --allow-empty if zero inputs is genuinely what you meant.\n');
    return EXIT_INCOMPLETE;
  }
  return worst;
}

// Run only when this file IS the program. Without the guard, importing `main`
// from a test would execute a scan with the test runner's own argv — which is
// zero inputs, and would set the runner's exit code to 3.
const invokedDirectly =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) process.exitCode = main(process.argv.slice(2));

export { main, parseArgs, collect, STATE };
