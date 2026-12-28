#!/usr/bin/env node
// fallback-observer — the program `--vg-observer` runs to answer "is the property
// still there", for `policy.fallback` and for nothing else.
//
//   observer.mjs --profile <-O0|-O1|…> --unit <source> --ir <textual IR>
//
// The contract is the driver's (compiler/driver/README.md, `policy.fallback`).
// This file does not count anything itself. The counting rule for must-survive
// has one home, the IrCheckpoints plugin in compiler/llvm-pass, and it is run
// here with `opt` over the IR the driver already produced. For a wipe the answer
// also needs the generated code, and that is produced from the same IR with `llc`.
//
// EXIT CODES
//   0  an observation is on stdout
//   3  no reading was obtained; nothing is on stdout and stderr says why
//   4  the command line, an environment variable or the binding file is wrong
//
// The driver treats every code but 0 as "not observed". There is no path that
// prints a partial observation: a property whose reading was refused refuses the
// whole run, because the driver would count a missing entry and a lost one apart.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BadInput, bindingsForUnit, declaredPlaces, hasLineDirectives, mustSurviveExtractors, parseBindings, pluginEnv,
} from './lib/bindings.mjs';
import {
  NotObserved, codeStates, codegenArgs, codegenLevel, effectSites, hasInlinedCopy, irState, isLtoModule, isOptnone, producerVersion,
  readRecord, requireLineTables, sourceFilename,
} from './lib/readings.mjs';

const CATALOGUE = fileURLToPath(new URL('../schema/properties.json', import.meta.url));

/** Under the driver's own limit for the whole observer, so that the refusal is ours and says what hung. */
const TOOL_TIMEOUT_MS = 50000;

/**
 * A message without the directories of the machine it was written on. The driver
 * copies the start of it into the evidence record, and `opt` names the plugin by
 * its full path when it cannot load it.
 */
const withoutDirectories = (text) => text.replace(/(?<![\w.])(?:[A-Za-z]:)?(?:[\\/][^\s\\/:'"]+)+[\\/]/g, '');

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = { '--profile': 'profile', '--unit': 'unit', '--ir': 'ir' }[argv[i]];
    if (key === undefined || argv[i + 1] === undefined || key in out) {
      throw new BadInput('usage: observer.mjs --profile <-O level> --unit <source> --ir <textual IR>');
    }
    out[key] = argv[i + 1];
  }
  if (!out.profile || !out.unit || !out.ir) throw new BadInput('--profile, --unit and --ir are all required');
  if (codegenLevel(out.profile) === undefined) throw new BadInput(`--profile ${out.profile} is not a level this observer knows`);
  return out;
}

function fileFromEnv(env, name, what) {
  const path = env[name];
  if (typeof path !== 'string' || path.length === 0) throw new BadInput(`${name} is not set; it names ${what}`);
  if (!existsSync(path)) throw new NotObserved(`${name} names a file that does not exist`);
  return resolve(path);
}

/** Run a tool, or say why there is nothing to read. */
function run(tool, args, env) {
  const r = spawnSync(tool, args, { encoding: 'utf8', env, maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'], timeout: TOOL_TIMEOUT_MS });
  if (r.error) throw new NotObserved(`${tool} could not be run (${r.error.code ?? r.error.message})`);
  if (r.status !== 0) throw new NotObserved(`${tool} exited ${r.status ?? r.signal}: ${String(r.stderr).trim().slice(0, 300)}`);
  return r;
}

function observe({ profile, unit, ir: irPath }, { cwd, env }) {
  const bindingsPath = fileFromEnv(env, 'VG_FALLBACK_BINDINGS', 'the binding file (compiler/fallback-observer/README.md)');
  const plugin = fileFromEnv(env, 'VG_FALLBACK_PLUGIN', 'libIrCheckpoints.so, built from compiler/llvm-pass');
  const opt = env.VG_FALLBACK_OPT || 'opt-18';
  const llc = env.VG_FALLBACK_LLC || 'llc-18';

  const bindingsText = readFileSync(bindingsPath, 'utf8');
  const extractors = mustSurviveExtractors(JSON.parse(readFileSync(CATALOGUE, 'utf8')));
  const bindings = bindingsForUnit(parseBindings(bindingsText, extractors), { bindingsPath, cwd, unit });
  if (bindings.length === 0) throw new NotObserved(`the binding file has no entry for ${unit}`);

  const input = (path, what) => {
    try {
      return readFileSync(resolve(cwd, path));
    } catch (err) {
      throw new NotObserved(`${what} could not be read (${err.code ?? err.message})`);
    }
  };
  const ir = input(irPath, 'the IR').toString('utf8');
  const madeFrom = sourceFilename(ir);
  if (madeFrom === null || resolve(cwd, madeFrom) !== resolve(cwd, unit)) {
    throw new NotObserved(`the IR says it was made from ${madeFrom ?? 'no file'} and --unit is ${unit}`);
  }
  const source = input(unit, 'the source');
  if (hasLineDirectives(source)) throw new NotObserved(`${unit} has #line directives, so the line numbers in the IR are not the lines of that file`);
  if (isLtoModule(ir)) {
    throw new NotObserved('this is the pre-link IR of an LTO build. The link optimises again and generates the code, and neither has happened yet');
  }
  const clang = producerVersion(ir);

  // A name the plugin reads that this file did not set would configure it behind
  // the binding file's back; two of them exist to switch a check off.
  const toolEnv = Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith('OBS_')));

  const work = mkdtempSync(join(tmpdir(), 'vg-fallback-observer-'));
  try {
    let serial = 0;
    const scratch = (suffix) => join(work, `${serial += 1}${suffix}`);

    const generate = (text) => {
      const input = scratch('.ll');
      const output = scratch('.s');
      writeFileSync(input, text);
      run(llc, [...codegenArgs(ir, profile), '-filetype=asm', '-o', output, input], toolEnv);
      return readFileSync(output, 'utf8');
    };
    let listing = null;

    const readings = bindings.map((b) => {
      const out = scratch('.json');
      const r = run(opt, [`-load-pass-plugin=${plugin}`, '-passes=verify', '-disable-output', resolve(cwd, irPath)],
        { ...toolEnv, ...pluginEnv(b, { out, unit }) });
      if (!existsSync(out)) {
        throw new NotObserved(`the plugin wrote no record for ${b.function}. It writes none when the function is not defined in the `
          + `module, which is also what inlining it away leaves. ${String(r.stderr).trim().slice(0, 200)}`);
      }
      const facts = readRecord(readFileSync(out, 'utf8'), b);
      requireLineTables(ir, b.function);
      if (profile === '-O0' && !isOptnone(ir, b.function)) {
        throw new NotObserved(`--profile is -O0 and ${b.function} is not marked optnone, so this is not the IR of an -O0 build`);
      }
      const { calls, state } = irState({ b, declared: declaredPlaces(source, b), facts, ir });
      if (state === 'PRESENT' && hasInlinedCopy(ir, b.function)) {
        throw new NotObserved(`${b.function} was also inlined into another function in this unit, and that copy is not read. Mark it noinline, `
          + 'or bind the function it was inlined into');
      }
      const reading = {
        control: b.control,
        extractor: b.extractor,
        function: b.function,
        ir: { effectCallSites: facts.effectCallSites, lines: calls.map((s) => s.line), state, zeroStores: facts.zeroStores },
        property: b.property,
        state,
      };
      if (b.extractor !== 'ir.wipe-effect' || state !== 'PRESENT') return reading;

      const version = /LLVM version (\d+\.\d+\.\d+)/.exec(run(llc, ['--version'], toolEnv).stdout)?.[1] ?? null;
      if (clang === null || version !== clang) {
        throw new NotObserved(`the IR was made by clang ${clang ?? '(not stated)'} and the code generator here is LLVM ${version ?? '(not stated)'}, `
          + 'so what it generates is not what that build ships');
      }
      listing ??= generate(ir);
      const inCode = (fn, sites) => codeStates({
        fn, generate, ir, listing, sites, symbols: b.effectSymbols,
      });
      if (!inCode(b.control, effectSites(ir, b.control, b.effectSymbols)).includes('kept')) {
        throw new NotObserved(`no effect call of the control ${b.control} could be seen in the generated code, so not seeing the subject's says nothing`);
      }
      const states = inCode(b.function, calls);
      if (!states.includes('gone') && states.includes('unclear')) {
        throw new NotObserved(`taking out the call on line ${calls[states.indexOf('unclear')].line} of ${b.function} changes the generated code, and what goes `
          + 'is no zeroing of its whole length that this observer can read. The code generator may have deleted a part of it');
      }
      reading.code = { level: profile, state: states.includes('gone') ? 'ABSENT' : 'PRESENT', surviving: states.filter((x) => x === 'kept').length };
      reading.state = reading.code.state;
      return reading;
    });

    return {
      observationVersion: 'observation-v0',
      profile,
      unit,
      ...(clang === null ? {} : { toolchain: { clang } }),
      observer: {
        bindingsSha256: sha256(bindingsText),
        component: 'compiler/fallback-observer',
        pluginSha256: sha256(readFileSync(plugin)),
        read: 'the IR handed in, at one point; ir.wipe-effect also the code generated from it',
      },
      properties: [...new Set(readings.map((r) => r.property))].map((id) => {
        // One entry per property, because the driver keeps one per id: a second
        // entry would replace the first. Every bound function has to have it.
        const mine = readings.filter((r) => r.property === id);
        return {
          control: { state: 'PRESENT', unit: mine.map((r) => r.control).join(',') },
          finalState: mine.every((r) => r.state === 'PRESENT') ? 'PRESENT' : 'ABSENT',
          // Nothing was cut short: the one point asked for was read. It is not a
          // claim that every pass was watched.
          historyComplete: true,
          id,
          kind: 'must-survive',
          readings: mine,
        };
      }),
    };
  } finally {
    rmSync(work, { force: true, recursive: true });
  }
}

function main(argv) {
  try {
    const record = observe(parseArgs(argv), { cwd: process.cwd(), env: process.env });
    process.stdout.write(`${JSON.stringify(record)}\n`);
    return 0;
  } catch (err) {
    process.stderr.write(`fallback-observer: ${withoutDirectories(String(err.message))}\n`);
    if (err instanceof BadInput) return 4;
    // Anything else, foreseen or not, is a run without a reading.
    return 3;
  }
}

// Always, and not only "when this file is the one being run": that test compares
// two spellings of a path, and through a symlink they differ. The program then
// exited 0 with nothing on stdout.
process.exitCode = main(process.argv.slice(2));
