#!/usr/bin/env node
/**
 * Adversarial lenses of the knockout lane.
 *
 *   node run-adversarial.mjs --conc 4
 *
 * A. Injected no-op: `(void)0;` and `(void)sizeof(int);` inserted as the first
 *    statement of the target function of 6 r2 files (per family erasure / authz /
 *    configguard, the first 2 compilable ids in sha256 order of the id). Knocking the injected statement out must come out INVALID on both
 *    compilers (the -O0 body does not change). Anything else is a harness fault.
 * B. Declared misses: test/fixtures/adversarial/*.c, spellings written to be
 *    hard for this lane (a comma expression, a helper in another file, a shared
 *    cleanup block reached by goto from every path, a loop whose condition reads
 *    the buffer, a scalar, a double wipe) plus two expected captures. Every
 *    statement is knocked out; what the lane says about the wipe line(s) of
 *    truth.json is recorded. truth.json is read to REPORT only.
 *
 * Writes data/adversarial.json (tracked) and $LAB/gw-knockout/adv/ (sources,
 * statement records). Exit 0 written, 2 an injected no-op was not INVALID,
 * 4 bad argument / LAB not set, 5 a compiler could not be run.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { enumerateStmts, dumpAst } from '../base/lib/stmts.mjs';
import { compileCell, knockout, pool, COMPILERS, LEVELS } from '../base/lib/cells.mjs';
import { listR2 } from '../base/lib/corpus.mjs';
import { labPath } from '../../lib/lab.mjs';
import { filterF } from './lib/filterf.mjs';
import { classify } from './lib/classify.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ADV = join(HERE, 'test', 'fixtures', 'adversarial');
const log = (m) => process.stderr.write(`${m}\n`);

export const NOOPS = ['(void)0;', '(void)sizeof(int);'];

/** The source with `text` inserted right after the `{` of the function body. */
export function injectFirst(bytes, bodyBegin, text) {
  return Buffer.concat([bytes.subarray(0, bodyBegin + 1), Buffer.from(` ${text}`), bytes.subarray(bodyBegin + 1)]);
}

async function classifyStmt(bytes, stmt, fn, conc) {
  const jobs = [];
  for (const compiler of COMPILERS) for (const level of LEVELS) {
    jobs.push({ compiler, level, w: true });
    jobs.push({ compiler, level, w: false });
  }
  const cells = await pool(jobs, (j) => compileCell(j.w ? bytes : knockout(bytes, [stmt]), {
    compiler: j.compiler, level: j.level, fn, variant: j.w ? 'w' : `ko:${stmt.id}`,
  }), conc);
  const out = {};
  for (const compiler of COMPILERS) {
    const g = (w, level) => cells[jobs.findIndex((j) => j.compiler === compiler && j.level === level && j.w === w)];
    out[compiler] = classify({ w0: g(true, '-O0'), k0: g(false, '-O0'), w2: g(true, '-O2'), k2: g(false, '-O2') }).class;
  }
  return out;
}

async function main() {
  const i = process.argv.indexOf('--conc');
  const conc = i > 0 ? Number(process.argv[i + 1]) : NaN;
  if (!(Number.isInteger(conc) && conc >= 1)) { log('--conc is required'); return 4; }
  let dir;
  try { dir = labPath('gw-knockout/adv', { flag: 'out' }); } catch (e) { log(e.message); return 4; }
  mkdirSync(dir, { recursive: true });

  // ---- A. injected no-op
  const r2 = listR2();
  const h = (id) => createHash('sha256').update(id).digest('hex');
  const hasRec = (f) => existsSync(labPath(`gw-base/stmts/${f.id}.json`, { flag: 'lab' }));
  const picks = ['erasure', 'authz', 'configguard'].flatMap((fam) => r2.filter((f) => f.fam === fam && hasRec(f))
    .sort((a, b) => (h(a.id) < h(b.id) ? -1 : 1)).slice(0, 2));
  const injected = [];
  for (const f of picks) {
    const recPath = labPath(`gw-base/stmts/${f.id}.json`, { flag: 'lab' });
    if (!existsSync(recPath)) { injected.push({ id: f.id, skipped: 'no base statement record (clang refuses the file)' }); continue; }
    const rec = JSON.parse(readFileSync(recPath, 'utf8'));
    const bytes = readFileSync(f.path);
    for (const [n, text] of NOOPS.entries()) {
      const src = injectFirst(bytes, rec.body.beginOffset, text);
      const p = join(dir, `noop${n}_${f.id}.c`);
      writeFileSync(p, src);
      const rec2 = await enumerateStmts(p, f.fn, { file: `noop${n}_${f.id}.c` });
      const at = rec.body.beginOffset + 2;
      const s = rec2.stmts.find((x) => x.beginOffset === at && x.kind === 'expr');
      if (!s) { injected.push({ id: f.id, noop: text, error: 'injected statement not enumerated' }); continue; }
      const classes = await classifyStmt(src, s, f.fn, conc);
      injected.push({ id: f.id, fam: f.fam, noop: text, stmtId: s.id, classes, invalidOnBoth: COMPILERS.every((cc) => classes[cc] === 'INVALID') });
    }
  }

  // ---- B. declared misses
  const truth = JSON.parse(readFileSync(join(ADV, 'truth.json'), 'utf8'));
  const fixtures = [];
  for (const t of truth.fixtures) {
    const p = join(ADV, t.file);
    const bytes = readFileSync(p);
    const local = join(dir, t.file);
    writeFileSync(local, bytes);
    const rec = await enumerateStmts(local, t.fn, { file: t.file });
    const f = filterF(await dumpAst(local, t.fn), bytes, rec);
    const stmts = [];
    for (const s of rec.stmts) {
      const classes = s.ablatable ? await classifyStmt(bytes, s, t.fn, conc) : null;
      const fx = f.ok ? f.stmts[s.id] : null;
      stmts.push({ stmtId: s.id, line: s.beginLine, kind: s.kind, depth: s.depth, classes, filterF: fx ? fx.filterF : null, fReason: fx ? fx.reason : null, objects: fx ? fx.objects : null });
    }
    const wipes = stmts.filter((s) => t.wipeLines.includes(s.line));
    const captured = (s) => !!s.classes && COMPILERS.some((cc) => s.classes[cc] === 'NULLIFIED') && s.filterF === true;
    fixtures.push({
      file: t.file, expect: t.expect, wipeLines: t.wipeLines,
      wipeStatements: wipes,
      laneCapturesWipe: wipes.length > 0 && wipes.every(captured),
      laneCapturesAnyWipe: wipes.some(captured),
      otherCandidates: stmts.filter((s) => !t.wipeLines.includes(s.line) && captured(s)).map((s) => ({ line: s.line, kind: s.kind, objects: s.objects })),
      fOk: f.ok,
    });
  }

  const out = {
    schema: 'ko-adversarial-v1',
    generatedBy: 'compiler/eval/generalized-wipe/knockout/run-adversarial.mjs',
    injectedNoop: { rule: 'per family (erasure, authz, configguard) the first 2 compilable r2 ids in sha256 order of the id; each no-op inserted as the first statement of the target function; its knockout must be INVALID on both compilers', rows: injected,
      invalidOnBoth: injected.filter((x) => x.invalidOnBoth).length, measured: injected.filter((x) => x.classes).length },
    declaredMisses: fixtures,
  };
  writeFileSync(join(HERE, 'data', 'adversarial.json'), JSON.stringify(out, null, 1) + '\n');
  log(`injected no-op: ${out.injectedNoop.invalidOnBoth}/${out.injectedNoop.measured} INVALID on both compilers`);
  for (const x of fixtures) log(`${x.file}: captured=${x.laneCapturesWipe} ${x.wipeStatements.map((s) => `L${s.line} ${s.kind} ${JSON.stringify(s.classes)} F=${s.filterF}${s.fReason ? ` (${s.fReason})` : ''}`).join(' | ')}`);
  return out.injectedNoop.invalidOnBoth === out.injectedNoop.measured ? 0 : 2;
}

main().then((c) => process.exit(c), (e) => { log(e.stack || String(e)); process.exit(5); });
