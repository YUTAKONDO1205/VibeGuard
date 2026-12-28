#!/usr/bin/env node
// beyond -- the Beyond-side commands: observe a build, a package, a deployment,
// and unify what VibeGuard Compiler and those layers saw.
//
//   beyond observe --root DIR --records DIR [--record-root DIR] [--out FILE]
//               [--exclude REL]... [--cc PATH] [--cxx PATH] -- <build command...>
//   beyond package --build FILE --package TAR|DIR [--out FILE]
//   beyond deploy-verify --build FILE [--package FILE] --deployed PATH... [--out FILE]
//   beyond unify [--build FILE] [--package FILE] [--deploy FILE]
//             [--observer-log TSV --property ID --target-fn NAME --control-fn NAME
//              [--source-file FILE] [--kind must-survive]] --out FILE
//
// `observe` runs the build command. With --cc / --cxx it sets CC / CXX to the
// paths given -- normally the C and C++ entry points under the driver's cli/
// directory -- and otherwise leaves the environment as the build has it. It
// does not interpose on anything else: what it learns about the other steps,
// it learns by comparing the tree before and after with the drivers' own
// records. That is the point -- the interesting steps are the ones that did
// not go through an observed driver.
//
// Exit codes (compiler/schema/interfaces.md §7): 0 VERIFIED_CLEAN,
// 2 FINDINGS_PRESENT, 3 VERIFICATION_INCOMPLETE, 4 EVIDENCE_MISMATCH,
// 1 this tool could not do its job (an input missing, a bad argument). The
// written document carries the same verdict; the exit code never says more
// than the document does.
//
// Licence: MIT (see LICENSE at the repository root).

import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { snapshot, diffSnapshots, kindOf, sha256File } from '../lib/snapshot.mjs';
import { readRecords } from '../lib/records.mjs';
import { monitorBuild } from '../lib/build-monitor.mjs';
import { observePackage, verifyDeployment } from '../lib/release.mjs';
import { compileLayer } from '../lib/compile-layer.mjs';
import { unify, EXIT_FOR } from '../lib/unify.mjs';
import { validate, formatErrors } from '../../compiler/driver/lib/jsonschema.mjs';
import { isEntryPoint } from '../../compiler/evidence/entry.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..');
const SCHEMA = JSON.parse(readFileSync(join(REPO, 'beyond', 'schema', 'unified.schema.json'), 'utf8'));

export const EXIT_TOOL_FAILED = 1;

class UsageError extends Error {}

function parse(argv) {
  const dd = argv.indexOf('--');
  const own = dd === -1 ? argv : argv.slice(0, dd);
  const rest = dd === -1 ? [] : argv.slice(dd + 1);
  const opts = { _: [], multi: {} };
  const MULTI = new Set(['exclude', 'deployed']);
  const FLAGS = new Set([]);
  for (let i = 0; i < own.length; i += 1) {
    const a = own[i];
    if (!a.startsWith('--')) { opts._.push(a); continue; }
    const name = a.slice(2);
    if (FLAGS.has(name)) { opts[name] = true; continue; }
    const v = own[i + 1];
    if (v === undefined || v.startsWith('--')) throw new UsageError(`--${name} needs a value`);
    i += 1;
    if (MULTI.has(name)) (opts.multi[name] ??= []).push(v);
    else opts[name] = v;
  }
  return { opts, rest };
}

function need(opts, name) {
  if (opts[name] === undefined) throw new UsageError(`--${name} is required`);
  return opts[name];
}

function readJson(path, what) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new UsageError(`${what} ${path} could not be read: ${e.message}`);
  }
}

function write(out, doc) {
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  if (out) {
    mkdirSync(dirname(resolve(out)), { recursive: true });
    writeFileSync(out, text);
  } else {
    process.stdout.write(text);
  }
}

const toPosix = (p) => p.split(sep).join('/');

function insideRel(root, p) {
  const rel = toPosix(relative(root, resolve(p)));
  return rel && rel.split('/')[0] !== '..' ? rel : null;
}

export function cmdObserve(opts, rest) {
  const root = resolve(need(opts, 'root'));
  const recordsDir = resolve(need(opts, 'records'));
  const recordRoot = resolve(opts['record-root'] ?? root);
  if (rest.length === 0) throw new UsageError('no build command after --');
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new UsageError(`--root ${root} is not a directory`);

  const exclude = [...(opts.multi.exclude ?? [])];
  for (const p of [recordsDir, opts.out]) {
    const rel = p ? insideRel(root, p) : null;
    if (rel) exclude.push(rel);
  }
  const before = snapshot(root, { exclude });
  const env = { ...process.env };
  const injected = {};
  for (const [opt, name] of [['cc', 'CC'], ['cxx', 'CXX']]) {
    if (opts[opt] === undefined) continue;
    const p = resolve(opts[opt]);
    if (!existsSync(p)) throw new UsageError(`--${opt} ${p} does not exist`);
    env[name] = p;
    injected[name] = p;
  }
  // The build's own stdout goes to stderr, so that `observe` without --out
  // still writes nothing but the document to stdout.
  const r = spawnSync(rest[0], rest.slice(1), { cwd: root, env, stdio: ['ignore', 2, 2] });
  const after = snapshot(root, { exclude });
  const records = readRecords(recordsDir, recordRoot, root);
  const layer = monitorBuild(diffSnapshots(before, after), after, records, {
    exitCode: typeof r.status === 'number' ? r.status : null,
    signal: r.signal ?? (r.error ? `spawn: ${r.error.message}` : null),
  });
  layer.command = { argv: rest, injected };
  write(opts.out, layer);
  return EXIT_FOR[layer.verdict.state];
}

export function cmdPackage(opts) {
  const buildLayer = readJson(need(opts, 'build'), 'build layer');
  const pkg = resolve(need(opts, 'package'));
  if (!existsSync(pkg)) throw new UsageError(`--package ${pkg} does not exist`);
  let dir = pkg;
  let scratch = null;
  if (statSync(pkg).isFile()) {
    scratch = mkdtempSync(join(tmpdir(), 'beyond-pkg-'));
    const t = spawnSync('tar', ['-xf', pkg, '-C', scratch], { encoding: 'utf8' });
    if (t.status !== 0) {
      rmSync(scratch, { recursive: true, force: true });
      throw new UsageError(`tar could not unpack ${pkg}: ${(t.stderr || t.error?.message || '').trim()}`);
    }
    dir = scratch;
  }
  try {
    const layer = observePackage(snapshot(dir), buildLayer, { name: basename(pkg) });
    write(opts.out, layer);
    return EXIT_FOR[layer.verdict.state];
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

export function cmdDeploy(opts) {
  const buildLayer = readJson(need(opts, 'build'), 'build layer');
  const packageLayer = opts.package ? readJson(opts.package, 'package layer') : null;
  const deployed = (opts.multi.deployed ?? []).map((p) => {
    try {
      const head = readFileSync(p).subarray(0, 32);
      return { path: basename(p), sha256: sha256File(p), kind: kindOf(head) };
    } catch (e) {
      return { path: basename(p), sha256: null, kind: null, error: e.code ?? e.message };
    }
  });
  const layer = verifyDeployment(deployed, buildLayer, packageLayer);
  write(opts.out, layer);
  return EXIT_FOR[layer.verdict.state];
}

export function cmdUnify(opts) {
  const layers = {};
  if (opts.build) layers.build = readJson(opts.build, 'build layer');
  if (opts.package) layers.package = readJson(opts.package, 'package layer');
  if (opts.deploy) layers.deploy = readJson(opts.deploy, 'deploy layer');
  if (opts['observer-log']) {
    let text;
    try { text = readFileSync(opts['observer-log'], 'utf8'); } catch (e) {
      throw new UsageError(`--observer-log ${opts['observer-log']} could not be read: ${e.message}`);
    }
    layers.compile = [compileLayer(text, {
      id: need(opts, 'property'),
      kind: opts.kind ?? 'must-survive',
      targetFn: need(opts, 'target-fn'),
      controlFn: need(opts, 'control-fn'),
      sourceFile: opts['source-file'] ?? null,
      toolIdentity: { tool: 'PropertyObserver', log: basename(opts['observer-log']) },
    })];
  }
  const doc = unify(layers);
  // The document is checked against its schema before anyone sees it. A
  // document that does not validate is not written as if it did. That is this
  // tool failing (exit 1), not the evidence disagreeing with itself (exit 4):
  // a 4 here would tell the reader something about their build that is really
  // a fault in this file.
  const errors = validate(SCHEMA, doc);
  if (errors.length > 0) {
    process.stderr.write(`beyond unify: the unified document does not validate:\n${formatErrors(errors)}\n`);
    return EXIT_TOOL_FAILED;
  }
  write(opts.out, doc);
  return doc.verdict.exitCode;
}

export function main(argv) {
  const [cmd, ...args] = argv;
  try {
    const { opts, rest } = parse(args);
    if (cmd === 'observe') return cmdObserve(opts, rest);
    if (cmd === 'package') return cmdPackage(opts);
    if (cmd === 'deploy-verify') return cmdDeploy(opts);
    if (cmd === 'unify') return cmdUnify(opts);
    throw new UsageError(`unknown command ${JSON.stringify(cmd)} (observe | package | deploy-verify | unify)`);
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write(`beyond: ${e.message}\n`);
      return EXIT_TOOL_FAILED;
    }
    throw e;
  }
}

if (isEntryPoint(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
