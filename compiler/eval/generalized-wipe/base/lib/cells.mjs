/**
 * Compile launcher and content-addressed cache (cell-v1).
 *
 * Everything that decides a cell is IMPORTED from the erasure measurement's own
 * module, ../../../ai-generated/lib/ablation-cell.mjs: the flags, the positive
 * control, the compile call, the body extraction, the verdict, the substitution
 * a deletion makes. A lane of this study that reaches a verdict reaches it
 * through that code, not a copy of it.
 *
 * A cell is one compile of one source text:
 *   { schema: 'cell-v1', sha256, compiler, version, level, flags, toggle,
 *     variant, fn, bodySha, controlHeld, controlVia, exit, asmPath, cached }
 *   sha256      of the bytes compiled (the source plus the co-resident control)
 *   version     first line of `<compiler> --version`
 *   flags       the shared FLAGS
 *   toggle      extra flags appended after the level, as one string ('' = none)
 *   variant     'w' (as written), 'ko:<stmtId>' (one statement knocked out), or
 *               any other lane-defined string. NOT part of the key: two variants
 *               that produce the same bytes are the same compile.
 *   fn, bodySha sha256 of bodyOf(asm, fn), or null (no fn given / not observed)
 *   controlHeld controlPresent(asm).ok - the positive control's wipe is visible
 *   exit        0 when the compile produced assembly; otherwise the compiler's
 *               exit code from a diagnostic re-run, or 'timeout'
 *   asmPath     the .s in the cache (lab path; never write it to a tracked file)
 *
 * Cache key = sha256(compiled bytes, compiler, version, level, flags, toggle),
 * NUL-separated. Entries: $LAB/gw-base/cache/<key[0:2]>/<key>.{c,s,json}. Each
 * file is written under a temporary name and renamed into place, the .json last,
 * so a reader that sees the .json sees a complete entry. Several processes may
 * fill the cache at once; the worst case is one compile done twice.
 *
 * A timeout is not cached (it may be load, not the source). A compile error is
 * cached: it is a property of the bytes.
 *
 * Environment variables are NOT part of the key. Anything that changes what the
 * compiler does (a pass plugin, a define) has to be in the toggle string.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, mkdtempSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  FLAGS, CONTROL, bodyOf, compile, pool, verdictOf, ablateSpans, controlPresent,
} from '../../../ai-generated/lib/ablation-cell.mjs';
import { labPath } from '../../../lib/lab.mjs';

export { FLAGS, CONTROL, bodyOf, pool, verdictOf, controlPresent };

const run = promisify(execFile);

export const CELL_SCHEMA = 'cell-v1';
export const CACHE_SCHEMA = 'cell-cache-v1';
export const COMPILERS = Object.freeze(['clang-18', 'gcc-13']);
export const LEVELS = Object.freeze(['-O0', '-O2']);

export const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/** $LAB/gw-base/cache, or a thrown Error with exitCode 4 when LAB is not set. */
export function cacheRoot(env = process.env) {
  return labPath('gw-base/cache', { flag: 'cache', env });
}

/** The toggle string as argv entries. */
export function toggleArgs(toggle) {
  const t = typeof toggle === 'string' ? toggle.trim() : '';
  return t ? t.split(/\s+/) : [];
}

/** The bytes a cell compiles: the source followed by the co-resident control. */
export function withControl(srcBytes) {
  return Buffer.concat([toBuf(srcBytes), Buffer.from(CONTROL, 'utf8')]);
}

function toBuf(x) {
  if (Buffer.isBuffer(x)) return x;
  if (typeof x === 'string') return Buffer.from(x, 'utf8');
  if (x instanceof Uint8Array) return Buffer.from(x);
  throw new TypeError('source must be a Buffer, Uint8Array or string');
}

/** The cache key. Pure. */
export function cellKey({ compiledBytes, compiler, version, level, flags = FLAGS, toggle = '' }) {
  const h = createHash('sha256');
  h.update(toBuf(compiledBytes));
  for (const part of [compiler, version, level, JSON.stringify([...flags]), toggleArgs(toggle).join(' ')]) {
    h.update('\0');
    h.update(String(part));
  }
  return h.digest('hex');
}

const versions = new Map();
/** First line of `<cc> --version`, memoised per process. */
export async function compilerVersion(cc) {
  if (!versions.has(cc)) {
    versions.set(cc, run(cc, ['--version'], { timeout: 30000 }).then((r) => r.stdout.split('\n')[0].trim()));
  }
  return versions.get(cc);
}

function entryPaths(root, key) {
  const dir = join(root, key.slice(0, 2));
  return { dir, c: join(dir, `${key}.c`), s: join(dir, `${key}.s`), json: join(dir, `${key}.json`) };
}

const tmpName = (p, ext = '') => `${p}.tmp-${process.pid}-${randomBytes(4).toString('hex')}${ext}`;

function writeAtomic(path, data) {
  const t = tmpName(path);
  writeFileSync(t, data);
  renameSync(t, path);
}

/** Re-run a failed compile with the same argv to recover its exit code and stderr. */
async function diagnose(cc, args, src, out) {
  try {
    await run(cc, [...FLAGS, ...args, '-o', out, src], { timeout: 90000 });
    return { exit: 0, stderr: '' };
  } catch (e) {
    if (e.killed || e.signal === 'SIGTERM') return { exit: 'timeout', stderr: '' };
    return { exit: typeof e.code === 'number' ? e.code : String(e.code), stderr: String(e.stderr || '').slice(0, 2000) };
  }
}

function finishCell(entry, { variant, fn, asmPath, cached }) {
  let bodySha = null;
  if (fn && entry.exit === 0 && asmPath) {
    const b = bodyOf(readFileSync(asmPath, 'utf8'), fn);
    bodySha = b === null ? null : sha256(b);
  }
  return {
    schema: CELL_SCHEMA,
    sha256: entry.sha256,
    compiler: entry.compiler,
    version: entry.version,
    level: entry.level,
    flags: entry.flags,
    toggle: entry.toggle,
    variant,
    fn: fn || null,
    bodySha,
    controlHeld: entry.controlHeld,
    controlVia: entry.controlVia,
    exit: entry.exit,
    asmPath: entry.exit === 0 ? asmPath : null,
    key: entry.key,
    cached,
  };
}

/**
 * Compile one cell, through the cache.
 * @param {Buffer|string} srcBytes  the source WITHOUT the control (it is appended
 *                                  here unless control: false)
 * @param {object} o
 * @param {string} o.compiler       'clang-18' | 'gcc-13' (any compiler on PATH)
 * @param {string} o.level          '-O0' | '-O2' | ...
 * @param {string} [o.toggle]       extra flags, one string
 * @param {string} [o.variant]      'w' | 'ko:<stmtId>' | lane-defined
 * @param {string} [o.fn]           target function, for bodySha
 * @param {boolean} [o.control]     append CONTROL (default true)
 * @param {boolean} [o.cache]       false: compile in a fresh temp dir, read and write no cache
 * @param {string} [o.root]         cache root (default $LAB/gw-base/cache)
 * @param {string} [o.version]      the compiler's version line, when already known
 *                                  (skips running `--version`; used by the tests)
 */
export async function compileCell(srcBytes, o) {
  const { compiler, level, toggle = '', variant = 'w', fn = null, control = true, cache = true } = o;
  if (!compiler || !level) throw new Error('compileCell needs compiler and level');
  const compiledBytes = control ? withControl(srcBytes) : toBuf(srcBytes);
  const version = o.version || await compilerVersion(compiler);
  const key = cellKey({ compiledBytes, compiler, version, level, flags: FLAGS, toggle });
  const args = [level, ...toggleArgs(toggle)];
  const head = {
    schema: CACHE_SCHEMA, key, sha256: sha256(compiledBytes), compiler, version, level,
    flags: [...FLAGS], toggle: toggleArgs(toggle).join(' '),
  };

  if (!cache) {
    const dir = mkdtempSync(join(o.scratch || tmpdir(), 'gw-cell-'));
    try {
      const src = join(dir, 'src.c'), out = join(dir, 'src.s');
      writeFileSync(src, compiledBytes);
      const asm = await compile(compiler, args, src, out);
      let entry;
      if (asm !== null) {
        const ctl = controlPresent(asm);
        entry = { ...head, exit: 0, controlHeld: ctl.ok, controlVia: ctl.via };
      } else {
        const d = await diagnose(compiler, args, src, out);
        entry = { ...head, exit: d.exit === 0 ? 'unstable' : d.exit, controlHeld: false, controlVia: null, stderr: d.stderr };
      }
      const cell = finishCell(entry, { variant, fn, asmPath: asm !== null ? out : null, cached: false });
      cell.asmPath = null; // the temp dir is removed below
      return cell;
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  const root = o.root || cacheRoot();
  const p = entryPaths(root, key);
  if (existsSync(p.json)) {
    const entry = JSON.parse(readFileSync(p.json, 'utf8'));
    if (entry.exit !== 0 || existsSync(p.s)) return finishCell(entry, { variant, fn, asmPath: p.s, cached: true });
  }
  mkdirSync(p.dir, { recursive: true });
  const srcTmp = tmpName(p.c.slice(0, -2), '.c');
  const outTmp = tmpName(p.s);
  writeFileSync(srcTmp, compiledBytes);
  const asm = await compile(compiler, args, srcTmp, outTmp);
  let entry;
  if (asm !== null) {
    const ctl = controlPresent(asm);
    entry = { ...head, exit: 0, controlHeld: ctl.ok, controlVia: ctl.via };
    renameSync(outTmp, p.s);
  } else {
    const d = await diagnose(compiler, args, srcTmp, outTmp);
    rmSync(outTmp, { force: true });
    entry = { ...head, exit: d.exit === 0 ? 'unstable' : d.exit, controlHeld: false, controlVia: null, stderr: d.stderr };
  }
  renameSync(srcTmp, p.c);
  // A timeout may be load and an 'unstable' failure did not repeat: neither is a
  // property of the bytes, so neither is cached.
  if (entry.exit !== 'timeout' && entry.exit !== 'unstable') writeAtomic(p.json, JSON.stringify(entry));
  return finishCell(entry, { variant, fn, asmPath: p.s, cached: false });
}

/** The assembly text of a cell, or null when it did not compile. */
export function readAsm(cell) {
  if (!cell || cell.exit !== 0 || !cell.asmPath) return null;
  return readFileSync(cell.asmPath, 'utf8');
}

/** bodyOf(asm, fn) for a cell, or null. */
export function readBody(cell, fn) {
  const asm = readAsm(cell);
  return asm === null ? null : bodyOf(asm, fn);
}

/** verdictOf(w, wo, fn) over two cells (null assembly for a cell that did not compile). */
export function cellVerdict(cellW, cellWo, fn) {
  return verdictOf(readAsm(cellW), readAsm(cellWo), fn);
}

/** Byte offset -> JS string index, for a source that round-trips through UTF-8. */
export function byteToIndex(srcBytes, off) {
  return srcBytes.subarray(0, off).toString('utf8').length;
}

/**
 * The source with the given statements knocked out, by ablateSpans' substitution
 * (each [begin, end) replaced with `/* ablated *\/;`). Statements are stmt-v1
 * entries (byte offsets) or [begin, end] byte pairs. Returns a Buffer.
 * Throws for a statement marked ablatable: false, for overlapping spans, and for
 * a source that does not round-trip through UTF-8 (byte and string offsets
 * would disagree).
 */
export function knockout(srcBytes, stmts) {
  const buf = toBuf(srcBytes);
  const list = Array.isArray(stmts) && (stmts.length === 0 || typeof stmts[0] !== 'number') ? stmts : [stmts];
  const spans = list.map((s) => {
    if (Array.isArray(s)) return [s[0], s[1]];
    if (s.ablatable === false) throw new Error(`statement ${s.id} is not ablatable (${s.unablatableReason})`);
    return [s.beginOffset, s.endOffset];
  }).sort((a, b) => a[0] - b[0]);
  for (let i = 0; i < spans.length; i++) {
    const [a, b] = spans[i];
    if (!(Number.isInteger(a) && Number.isInteger(b) && a >= 0 && b > a && b <= buf.length)) throw new Error(`bad span [${a}, ${b})`);
    if (i && a < spans[i - 1][1]) throw new Error(`overlapping spans [${spans[i - 1]}] and [${spans[i]}]`);
  }
  const text = buf.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(buf)) throw new Error('source does not round-trip through UTF-8');
  const idx = spans.map(([a, b]) => [byteToIndex(buf, a), byteToIndex(buf, b)]);
  return Buffer.from(ablateSpans(text, idx), 'utf8');
}

/** Run compileCell over many jobs with an explicit concurrency (pool from ablation-cell). */
export async function compileMany(jobs, conc) {
  if (!Number.isInteger(conc) || conc < 1) throw new Error('compileMany needs an explicit positive concurrency');
  return pool(jobs, (j) => compileCell(j.src, j), conc);
}

/** Deterministic, stratified sample of compiled w cells: round-robin over (compiler, level), each ordered by sha256(key). */
export function sampleCells(index, n) {
  const groups = new Map();
  for (const c of index.filter((x) => x.exit === 0).sort((a, b) => (sha256(a.key) < sha256(b.key) ? -1 : 1))) {
    const k = `${c.compiler} ${c.level}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(c);
  }
  const keys = [...groups.keys()].sort();
  const out = [];
  for (let r = 0; out.length < n; r++) {
    let added = false;
    for (const k of keys) { const g = groups.get(k); if (r < g.length && out.length < n) { out.push(g[r]); added = true; } }
    if (!added) break;
  }
  return out;
}
