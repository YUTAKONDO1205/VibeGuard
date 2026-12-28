/**
 * Not a compiler. It answers to `clang-18` in run-oss.test.mjs, so that the
 * runner's own decisions can be tested where there is no clang and no observer:
 * the object is a digest of the source, the headers beside it and the line, and
 * the "observer's" log comes from two rules over the source text -- a
 * `__builtin_memset` with no call after it is LOST, and so is anything under
 * `if (wipe_enabled())`.
 *
 * It says nothing about clang; ../test-object is where that is asked.
 *
 * STUB_VERSION   the first line of the banner
 * STUB_TARGET    the target in it
 * STUB_BLIND     `1`, or a flag: never says LOST (when the line has that flag)
 * STUB_MUTE      `1`: the plugin loads and writes no log
 * STUB_INVASIVE  `1`: loading the plugin changes the object
 * STUB_MISCOUNT  `1`: the IR text holds one wipe fewer than the log counts
 * STUB_NO_PASSES `1`: switching the passes off changes nothing
 * STUB_CLONE     a function the log names as a clone of the subject
 *
 * Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';

const argv = process.argv.slice(2);
const env = process.env;
if (argv.includes('--version')) {
  process.stdout.write(`${env.STUB_VERSION ?? 'stub clang version 18'}\nTarget: ${env.STUB_TARGET ?? 'none'}\n`);
  process.exit(0);
}
const plugin = argv.some((a) => a.startsWith('-fpass-plugin='));
// Variables the runner promises to keep out of every process it starts: the ones
// that change a compile, and any OBS_* it did not set itself.
const ours = ['MODE', 'OUT', 'TARGET_FN', 'CONTROL_FN', 'EFFECT_SYMBOLS', 'EFFECT_POINTERS'].map((k) => `OBS_${k}`);
for (const k of Object.keys(env)) {
  if (['CFLAGS', 'CPATH'].includes(k) || (k.startsWith('OBS_') && !(plugin && ours.includes(k)))) {
    process.stderr.write(`${k} reached the compiler\n`);
    process.exit(1);
  }
}

const after = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : null);
const source = after('-c');
const object = after('-o');
const overlay = after('-ivfsoverlay') === null ? [] : JSON.parse(readFileSync(after('-ivfsoverlay'), 'utf8')).roots;
const read = (f) => readFileSync(overlay.find((r) => r.name === resolve(f))?.['external-contents'] ?? f, 'utf8');
const unit = read(source);
const headers = [...unit.matchAll(/^#include "([^"]+)"/gm)].map((m) => m[1]);
for (const h of headers) {
  if (!existsSync(h)) { process.stderr.write(`${source}: '${h}' file not found\n`); process.exit(1); }
}
if (after('-MF')) writeFileSync(after('-MF'), `${object}: ${[source, ...headers].join(' \\\n  ')}\n`);
const text = [...headers.map(read), unit].join('\n');

const pointers = (env.OBS_EFFECT_POINTERS ?? 'insecure_memzero_ptr').split(',');
const viaPointer = (c) => c === 'insecure_memzero' || pointers.includes(c);
const blind = env.STUB_BLIND === '1' || argv.includes(env.STUB_BLIND);
const callsOf = (body) => [...body.matchAll(/([A-Za-z_]\w*)\(/g)].map((m) => m[1].replace('__builtin_memset', 'llvm.memset')).filter((c) => c !== 'sizeof');
const isDead = (body) => !blind && (body.includes('if (wipe_enabled())') || callsOf(body).at(-1) === 'llvm.memset');
const left = (body) => (isDead(body) ? callsOf(body).slice(0, -1) : callsOf(body));
const bodyOf = (fn) => new RegExp(`^${fn}\\(void\\)\\n\\{\\n([\\s\\S]*?)^\\}`, 'm').exec(unit)?.[1];

if (argv.includes('-emit-llvm')) {
  // Every function of the source, with the calls the two rules leave in it.
  const functions = [...unit.matchAll(/^(\w+)\(void\)\n\{\n([\s\S]*?)^\}/gm)].map(([, fn, body]) => `define void @${fn}() {\n${
    left(body).filter((c) => !(env.STUB_MISCOUNT === '1' && c === 'tiny_wipe'))
      .map((c, i) => (viaPointer(c) ? `  %${i} = load volatile ptr, ptr @insecure_memzero_ptr, align 8\n  call void %${i}(ptr %1)` : `  call void @${c}(ptr %1)`)).join('\n')}\n}`);
  writeFileSync(object, `${functions.join('\n')}\n`);
} else {
  const line = argv.filter((a) => a !== object && !(a.startsWith('-fpass-plugin=') && env.STUB_INVASIVE !== '1')
    && !(env.STUB_NO_PASSES === '1' && ['-Xclang', '-disable-llvm-passes'].includes(a)));
  writeFileSync(object, createHash('sha256').update(text + line.join(' ')).digest('hex'));
}
if (!plugin || env.STUB_MUTE === '1') process.exit(0);

const symbols = (env.OBS_EFFECT_SYMBOLS ?? '').split(',');
const rows = [];
const resolutions = [];
for (const [role, fn] of [['subject', env.OBS_TARGET_FN], ['control', env.OBS_CONTROL_FN]]) {
  const body = bodyOf(fn);
  resolutions.push(`SUBJECTRES\t1\tm\t${role}\t${fn}\t${body === undefined ? 'not-in-module' : 'resolved'}`);
  if (body === undefined) continue;
  const count = (calls) => calls.filter((c) => symbols.includes(c) || (env.OBS_EFFECT_POINTERS && viaPointer(c))).length;
  const [n, m] = [count(callsOf(body)), count(left(body))];
  const state = m ? 'PRESENT' : n ? 'LOST' : 'ABSENT';
  rows.push(`EV\t1\tbefore\tFirstPass\tmodule\t${fn}\t${fn}\t${role}\t${n}\t${n ? 'PRESENT' : 'ABSENT'}\t1`);
  if (m < n) rows.push(`EV\t2\tafter\tDSEPass\tfunction\t${fn}\t${fn}\t${role}\t${m}\t${state}\t1`);
  const lost = state === 'LOST';
  const summary = (unitName, lineage) => ['SUMMARY', unitName, lineage, role, '0', lost ? '2' : '-', lost ? 'DSEPass' : '-', '-', '-', '-1',
    state, '1', lost ? '1' : '0', '0', lost ? '1' : '0', 'LIVE', '-', '-', '1'].join('\t');
  rows.push(summary(fn, fn));
  if (role === 'subject' && env.STUB_CLONE) rows.push(summary(env.STUB_CLONE, fn));
}
writeFileSync(env.OBS_OUT, `${[...resolutions, ...rows].join('\n')}\n`);
process.exit(0);
