/**
 * The fence of prereg.json: detector and selector code contains no spelling
 * table. The forbidden lists are READ from prereg.json at run time, so this file
 * spells none of them.
 *
 * Scope: every file with extension .mjs .js .cpp .h .py under every lane
 * directory compiler/eval/generalized-wipe/<lane>/, except
 *   - <lane>/baseline/**        (prereg: a lane's baseline/ is exempt)
 *   - <lane>/test/fixtures/**   (prereg: test fixtures are exempt)
 *   - the corpus lane           (prereg: the corpus builder writes spellings on purpose)
 * Test files (<lane>/test/*.test.mjs) ARE scanned: a synthetic input that has to
 * spell a forbidden name goes into test/fixtures/, not inline.
 *
 * Comments are removed first (a comment is neither a string nor a comparison);
 * strings, regex literals and code are kept. Then, per file:
 *   A  name     a forbidden call name as a whole word anywhere in the remaining
 *               text: a string literal, a regex literal, an identifier, a
 *               comparison. Case-sensitive; word characters are [A-Za-z0-9_].
 *   B  symbol   a forbidden import symbol as a whole word (an import specifier,
 *               a destructuring, a property access ns.X, a string 'X').
 *   C  module   an import of a TAINTED module in a form that gives access
 *               without naming the symbol: namespace / default / dynamic import,
 *               require, export-from, a Python module import. A module is
 *               tainted if its comment-stripped code mentions a forbidden import
 *               symbol, if it lives in a baseline/ directory, or if it is the
 *               rules package. A NAMED import from a tainted module is also a hit,
 *               except from ablation-cell.mjs for the names in
 *               ALLOWED_FROM_ABLATION_CELL (the shared compile/verdict machinery
 *               the study is built on), and except a test file importing its own
 *               lane's baseline/. A dynamic import whose specifier is not a
 *               string literal cannot be resolved and is a hit too.
 *
 * Not caught (stated, not solved): a name assembled at run time ('mem' + ...),
 * a table read from a data file, eval of fetched text, a C++ #include of a
 * tainted header (plugin sources are checked by rule A only).
 */
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { dirname, join, resolve, extname, basename, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const GW_ROOT = resolve(HERE, '../..');
export const PREREG = join(GW_ROOT, 'prereg.json');
export const COMPILER_ROOT = resolve(GW_ROOT, '../..');

export const FENCE_EXT = Object.freeze(['.mjs', '.js', '.cpp', '.h', '.py']);
export const EXEMPT_LANES = Object.freeze(['corpus']);
export const ALLOWED_FROM_ABLATION_CELL = Object.freeze([
  'FLAGS', 'CONTROL', 'CONTROL_EFFECT', 'bodyOf', 'compile', 'pool', 'verdictOf', 'ablateSpans',
  'controlPresent', 'maskNonCode', 'funcBodySpan', 'stmtEnd',
]);

/** {names, imports} from prereg.json's fence. */
export function loadFence(preregPath = PREREG) {
  const p = JSON.parse(readFileSync(preregPath, 'utf8'));
  const f = p.fence;
  if (!f || !Array.isArray(f.forbiddenNames) || !Array.isArray(f.forbiddenImports)) throw new Error('prereg.json has no fence lists');
  return { names: [...f.forbiddenNames], imports: [...f.forbiddenImports] };
}

export const langOf = (file) => {
  const e = extname(file);
  if (e === '.py') return 'py';
  if (e === '.cpp' || e === '.h') return 'c';
  return 'js';
};

// ---- comment removal (length- and newline-preserving) --------------------------

const REGEX_PREV = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^']);
const REGEX_KW = new Set(['return', 'typeof', 'case', 'in', 'of', 'yield', 'await', 'void', 'delete', 'throw', 'new', 'else', 'do']);

function blank(out, a, b) { for (let k = a; k < b; k++) if (out[k] !== '\n') out[k] = ' '; }

/** The text with comments blanked. Strings and (for JS) regex literals are kept. */
export function stripComments(text, lang) {
  const s = text;
  const out = s.split('');
  const n = s.length;
  let i = 0;
  let prevSig = '';
  let prevWord = '';
  const skipQuoted = (q, allowNewline) => {
    let j = i + 1;
    while (j < n && s[j] !== q) {
      if (s[j] === '\\') j++;
      else if (!allowNewline && s[j] === '\n') break;
      j++;
    }
    return Math.min(j + 1, n);
  };
  while (i < n) {
    const c = s[i];
    if (lang === 'py') {
      if (c === '#') { const j = s.indexOf('\n', i); const e = j < 0 ? n : j; blank(out, i, e); i = e; continue; }
      if ((c === '"' || c === "'") && s.slice(i, i + 3) === c.repeat(3)) { const j = s.indexOf(c.repeat(3), i + 3); i = j < 0 ? n : j + 3; continue; }
      if (c === '"' || c === "'") { i = skipQuoted(c, false); continue; }
      i++; continue;
    }
    if (c === '/' && s[i + 1] === '/') { const j = s.indexOf('\n', i); const e = j < 0 ? n : j; blank(out, i, e); i = e; continue; }
    if (c === '/' && s[i + 1] === '*') { const j = s.indexOf('*/', i + 2); const e = j < 0 ? n : j + 2; blank(out, i, e); i = e; continue; }
    if (c === '"' || c === "'") { i = skipQuoted(c, false); prevSig = c; prevWord = ''; continue; }
    if (lang === 'js' && c === '`') { i = skipQuoted('`', true); prevSig = c; prevWord = ''; continue; }
    if (lang === 'js' && c === '/' && (prevSig === '' || REGEX_PREV.has(prevSig) || REGEX_KW.has(prevWord))) {
      let j = i + 1, inClass = false;
      while (j < n && s[j] !== '\n') {
        if (s[j] === '\\') { j += 2; continue; }
        if (s[j] === '[') inClass = true;
        else if (s[j] === ']') inClass = false;
        else if (s[j] === '/' && !inClass) break;
        j++;
      }
      j++;
      while (j < n && /[a-z]/.test(s[j])) j++;
      i = j; prevSig = '/'; prevWord = ''; continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i; while (j < n && /[A-Za-z0-9_$]/.test(s[j])) j++;
      prevWord = s.slice(i, j); prevSig = 'w'; i = j; continue;
    }
    if (!/\s/.test(c)) { prevSig = c; prevWord = ''; }
    i++;
  }
  return out.join('');
}

// ---- rules A and B ------------------------------------------------------------------

const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordRe = (w) => new RegExp(`(?<![A-Za-z0-9_])${esc(w)}(?![A-Za-z0-9_])`, 'g');
const lineAt = (text, off) => text.slice(0, off).split('\n').length;

function wordHits(code, words, kind) {
  const hits = [];
  for (const w of words) {
    const re = wordRe(w);
    let m;
    while ((m = re.exec(code)) !== null) hits.push({ kind, token: w, line: lineAt(code, m.index) });
  }
  return hits;
}

// ---- rule C ----------------------------------------------------------------------------

const taintCache = new Map();

/** Is the module at `path` tainted? (see header) */
export function isTainted(path, fence) {
  const key = `${path}\0${fence.imports.join(',')}`;
  if (taintCache.has(key)) return taintCache.get(key);
  let t = null;
  const parts = path.split(/[\\/]/);
  if (parts.includes('baseline')) t = 'baseline-module';
  else if (/[\\/]packages[\\/]rules[\\/]/.test(path)) t = 'rules-package';
  else if (existsSync(path) && statSync(path).isFile()) {
    const code = stripComments(readFileSync(path, 'utf8'), langOf(path));
    const sym = fence.imports.find((s) => wordRe(s).test(code));
    if (sym) t = `mentions ${sym}`;
  }
  taintCache.set(key, t);
  return t;
}

/** Python module basenames of tainted .py files under compiler/ (computed once per fence). */
const pyTaintCache = new Map();
export function taintedPythonModules(fence, root = COMPILER_ROOT) {
  const key = `${root}\0${fence.imports.join(',')}`;
  if (pyTaintCache.has(key)) return pyTaintCache.get(key);
  const out = new Map();
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.') || e.name === '_build') continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.py')) { const t = isTainted(p, fence); if (t) out.set(basename(e.name, '.py'), t); }
    }
  };
  walk(root);
  pyTaintCache.set(key, out);
  return out;
}

function resolveSpec(fromFile, spec) {
  if (spec.startsWith('node:')) return null;
  if (spec.startsWith('file:')) { try { return fileURLToPath(spec); } catch { return null; } }
  if (spec.startsWith('.') || spec.startsWith('/')) return resolve(dirname(fromFile), spec);
  if (/^@vibeguard\/rules\b/.test(spec)) return join(COMPILER_ROOT, '..', 'packages', 'rules', 'src', 'index.ts');
  return null;
}

function namedImports(clause) {
  const m = /\{([^}]*)\}/.exec(clause);
  if (!m) return [];
  return m[1].split(',').map((x) => x.trim()).filter(Boolean).map((x) => x.split(/\s+as\s+/)[0].trim());
}

function jsModuleHits(file, code, fence, ctx) {
  const hits = [];
  const judge = (spec, line, form, names) => {
    const target = resolveSpec(file, spec);
    if (!target) return;
    const taint = isTainted(target, fence);
    if (!taint) return;
    if (ctx.isTest && ctx.laneBaseline && target.startsWith(ctx.laneBaseline + sep)) return; // a test of this lane's own baseline
    if (form === 'named' && basename(target) === 'ablation-cell.mjs' && names.every((x) => ALLOWED_FROM_ABLATION_CELL.includes(x))) return;
    hits.push({ kind: 'module', token: `${form} import of ${spec} (${taint})`, line });
  };
  const staticRe = /\b(import|export)\s+([^'"`;]*?)\s+from\s+(['"])([^'"]+)\3/g;
  let m;
  while ((m = staticRe.exec(code)) !== null) {
    const clause = m[2];
    const line = lineAt(code, m.index);
    const names = namedImports(clause);
    const rest = clause.replace(/\{[^}]*\}/, '').replace(/,/g, ' ').trim();
    if (rest) judge(m[4], line, m[1] === 'export' ? 'export-from' : /\*/.test(rest) ? 'namespace' : 'default', names);
    else judge(m[4], line, 'named', names);
  }
  const dynRe = /\b(import|require)\s*\(\s*(?:(['"`])([^'"`]*)\2\s*\)|([^)'"`\s][^)]*)\))/g;
  while ((m = dynRe.exec(code)) !== null) {
    const line = lineAt(code, m.index);
    if (m[3] !== undefined && !/\$\{/.test(m[3])) judge(m[3], line, m[1] === 'import' ? 'dynamic' : 'require', []);
    else if (m[1] === 'import') hits.push({ kind: 'module', token: 'dynamic import with a computed specifier', line });
  }
  return hits;
}

function pyModuleHits(code, fence) {
  const hits = [];
  const tainted = taintedPythonModules(fence);
  const flag = (mod, line) => {
    const last = mod.split('.').pop();
    if (tainted.has(last)) hits.push({ kind: 'module', token: `python import of ${mod} (${tainted.get(last)})`, line });
  };
  let m;
  const imp = /^[ \t]*import[ \t]+([^\n#]+)/gm;
  while ((m = imp.exec(code)) !== null) for (const part of m[1].split(',')) flag(part.trim().split(/\s+as\s+/)[0], lineAt(code, m.index));
  const from = /^[ \t]*from[ \t]+([\w.]+)[ \t]+import\b/gm;
  while ((m = from.exec(code)) !== null) flag(m[1], lineAt(code, m.index));
  const dyn = /\b(?:import_module|__import__)\s*\(\s*['"]([\w.]+)['"]/g;
  while ((m = dyn.exec(code)) !== null) flag(m[1], lineAt(code, m.index));
  return hits;
}

/**
 * Scan one file's text. `ctx`: {isTest, laneBaseline} (absolute path of the
 * file's own lane baseline/ directory).
 */
export function scanText(file, text, fence, ctx = {}) {
  const lang = langOf(file);
  const code = stripComments(text, lang);
  const hits = [...wordHits(code, fence.names, 'name'), ...wordHits(code, fence.imports, 'symbol')];
  if (lang === 'js') hits.push(...jsModuleHits(file, code, fence, ctx));
  if (lang === 'py') hits.push(...pyModuleHits(code, fence));
  return hits;
}

// ---- the tree ---------------------------------------------------------------------------

/** Lane directories under `root` (every subdirectory). */
export function laneDirs(root = GW_ROOT) {
  return readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name).sort();
}

/** The files the fence scans, with their context. */
export function fenceFiles(root = GW_ROOT, { exemptLanes = EXEMPT_LANES } = {}) {
  const out = [];
  for (const lane of laneDirs(root)) {
    if (exemptLanes.includes(lane)) continue;
    const laneRoot = join(root, lane);
    const walk = (d) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        const rel = relative(laneRoot, p).split(sep).join('/');
        if (e.isDirectory()) {
          if (rel === 'baseline' || rel === 'test/fixtures' || e.name === 'node_modules' || e.name.startsWith('.')) continue;
          walk(p);
        } else if (FENCE_EXT.includes(extname(e.name))) {
          out.push({ lane, path: p, rel: `${lane}/${rel}`, isTest: rel.startsWith('test/'), laneBaseline: join(laneRoot, 'baseline') });
        }
      }
    };
    walk(laneRoot);
  }
  return out;
}

/** Scan the tree. Returns {files: [rel], hits: [{file, line, kind, token}]}. */
export function scanTree(root = GW_ROOT, { fence = loadFence(), exemptLanes = EXEMPT_LANES } = {}) {
  const files = fenceFiles(root, { exemptLanes });
  const hits = [];
  for (const f of files) {
    for (const h of scanText(f.path, readFileSync(f.path, 'utf8'), fence, { isTest: f.isTest, laneBaseline: f.laneBaseline })) {
      hits.push({ file: f.rel, ...h });
    }
  }
  return { files: files.map((f) => f.rel), hits };
}

/** Lane directories that have no test/*.test.mjs. */
export function lanesWithoutTests(root = GW_ROOT) {
  return laneDirs(root).filter((lane) => {
    const t = join(root, lane, 'test');
    return !(existsSync(t) && readdirSync(t).some((f) => f.endsWith('.test.mjs')));
  });
}
