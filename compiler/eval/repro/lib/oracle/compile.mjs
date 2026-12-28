// Producing the observable layers of one build configuration.
//
// Ported 2026-12-22 from the measurement workspace, without the two per-pass
// observation helpers and the JSON writer: no runner here uses them. The
// command lines are unchanged.
//
// A "cell" is one (compiler, optimisation level, mitigation flag) combination
// applied to one case. For each cell we capture the text of every stage the
// compiler will let us see, from preprocessed source through to the linked
// executable. Stages a given compiler cannot produce are recorded as null and
// become UNOBSERVED downstream — never silently treated as clean.

import { mkdirSync, existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { run, ROOT, sha256File, evidencePath } from './run.mjs';

export const WORK = path.join(ROOT, '_work');

export function cellId({ compiler, opt, mitigationOn }) {
  return `${compiler}__${opt.replace(/^-/, '')}__mit-${mitigationOn ? 'on' : 'off'}`;
}

export function enumerateCells(manifest) {
  const cells = [];
  for (const compiler of manifest.axes.compiler) {
    for (const opt of manifest.axes.opt) {
      for (const mitigationOn of [false, true]) {
        const flags = [opt, ...(mitigationOn ? manifest.axes.mitigation.on : manifest.axes.mitigation.off)];
        cells.push({
          cellId: cellId({ compiler, opt, mitigationOn }),
          compiler,
          opt,
          mitigationOn,
          mitigationName: manifest.axes.mitigation.name,
          flags,
        });
      }
    }
  }
  return cells;
}

export function referenceCell(manifest) {
  // "clang-18/-O0/mit-off" -> the matching cell record
  const [compiler, opt, mit] = manifest.referenceConfig.split('/');
  return enumerateCells(manifest).find(
    (c) => c.compiler === compiler && c.opt === opt && c.mitigationOn === (mit === 'mit-on'),
  );
}

/**
 * Compile one cell and capture every layer we can observe.
 *
 * Compilation always runs with the case directory as the working directory and
 * a relative source path: absolute paths are written into IR dumps, and a
 * machine-specific prefix in the text would break byte-identical re-runs.
 */
export function buildCell(fixtureDir, manifest, cell) {
  const outDir = path.join(WORK, manifest.fixtureId, cell.cellId);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const cc = cell.compiler;
  const src = manifest.sources.target;
  const base = [...cell.flags];
  const opts = { cwd: fixtureDir };
  const layers = {};
  const commands = {};
  const notes = [];

  const capture = (name, args) => {
    const r = run(cc, args, opts);
    commands[name] = { argv: r.argv, status: r.status };
    if (r.status !== 0) {
      layers[name] = null;
      notes.push(`${name}: compiler exited ${r.status}: ${r.stderr.trim().split('\n')[0] || ''}`);
      return;
    }
    layers[name] = r.stdout;
  };

  capture('preprocess', [...base, '-E', src]);

  if (cc.startsWith('clang')) {
    capture('ast', [...base, '-Xclang', '-ast-dump=json', '-fsyntax-only', src]);
    capture('ir-pre', [...base, '-Xclang', '-disable-llvm-passes', '-S', '-emit-llvm', '-o', '-', src]);
    capture('ir-post', [...base, '-S', '-emit-llvm', '-o', '-', src]);
  } else {
    layers.ast = null;
    layers['ir-pre'] = null;
    layers['ir-post'] = null;
    notes.push('ast/ir-pre/ir-post: not observable with this compiler; recorded as unobserved');
  }

  capture('asm', [...base, '-S', '-o', '-', src]);

  // Object and executable, for the artifact layer.
  const objs = [];
  let objectOk = true;
  for (const key of ['target', 'opaque', 'main']) {
    const s = manifest.sources[key];
    if (!s) continue;
    const o = path.join(outDir, `${key}.o`);
    const r = run(cc, [...base, '-c', '-o', o, s], opts);
    commands[`object:${key}`] = { argv: r.argv, status: r.status };
    if (r.status !== 0) {
      objectOk = false;
      notes.push(`object:${key}: compiler exited ${r.status}`);
      break;
    }
    objs.push(o);
  }

  let exePath = null;
  let objectPath = null;
  if (objectOk && objs.length) {
    objectPath = objs[0];
    const exe = path.join(outDir, 'a.out');
    const r = run(cc, [...base, '-o', exe, ...objs], opts);
    commands.link = { argv: r.argv, status: r.status };
    if (r.status === 0) exePath = exe;
    else notes.push(`link: exited ${r.status}: ${r.stderr.trim().split('\n')[0] || ''}`);
  }

  return {
    cell,
    outDir,
    layers,
    commands,
    notes,
    artifacts: {
      object: objectPath ? { path: evidencePath(objectPath), sha256: sha256File(objectPath) } : null,
      executable: exePath ? { path: evidencePath(exePath), sha256: sha256File(exePath) } : null,
    },
  };
}

export function ensureWork() {
  if (!existsSync(WORK)) mkdirSync(WORK, { recursive: true });
}
