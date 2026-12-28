/**
 * Which calls a count is made of, read from the IR text the same compile line
 * ends with.
 *
 * The observer reports a number. A number does not say whether it stands for the
 * project's wipe or for a memset that zero-initialises a local, and a function
 * with one of each reads PRESENT when the wipe is gone. So the calls are counted
 * a second time, by name, from `-S -emit-llvm`. The two counts have to agree --
 * they come from different programs over the same final IR -- and the names are
 * recorded.
 *
 * Both counts use the same vocabulary, so neither can see a wipe the vocabulary
 * leaves out or misspells. uncountedLoss() can: it looks at every call, not only
 * the ones that have a name in the list.
 *
 * Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).
 */

const CALL = /^\s*(?:%[\w.$-]+ = )?(?:(?:tail|musttail|notail) )?(?:call|invoke) /;
const LOAD = /^\s*(%[\w.$-]+) = load (?:volatile )?ptr, ptr @"?([\w.$-]+)"?/;
const ASM = / asm [^"]*"([^"]*)"/;
const CALLEE = /([@%])"?([\w.$-]+)"?\(/;

/** Every call of one function: `{asm}`, `{pointer}` or `{symbol}`; null when the module defines no such function. */
function callsIn(ll, fn) {
  const lines = ll.split('\n');
  const start = lines.findIndex((l) => l.startsWith('define ') && (l.includes(`@${fn}(`) || l.includes(`@"${fn}"(`)));
  if (start < 0) return null;
  const loaded = new Map();
  const calls = [];
  for (const l of lines.slice(start + 1, lines.indexOf('}', start))) {
    const load = LOAD.exec(l);
    if (load) loaded.set(load[1], load[2]);
    if (!CALL.test(l)) continue;
    const template = ASM.exec(l);
    if (template) { calls.push({ asm: template[1] }); continue; }
    // The callee is the first name with a parenthesis behind it: attributes in
    // front of it that take one, such as dereferenceable(8), carry no sigil.
    const callee = CALLEE.exec(l);
    if (!callee) continue;
    calls.push(callee[1] === '%' ? { pointer: loaded.get(`%${callee[2]}`) ?? null } : { symbol: callee[2] });
  }
  return calls;
}

/** The name a call is counted under, or null when the vocabulary does not have it. */
function countedAs(call, { symbols, pointers, asm }) {
  if (call.asm !== undefined) return asm !== null && call.asm.includes(asm) ? `asm ${asm}` : null;
  if (call.pointer !== undefined) return pointers.includes(call.pointer) ? `*${call.pointer}` : null;
  return symbols.find((s) => call.symbol === s || call.symbol.startsWith(`${s}.`)) ?? null;
}

function tally(names) {
  const counts = {};
  for (const k of names) counts[k] = (counts[k] ?? 0) + 1;
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/**
 * @param {string} ll          the module as text
 * @param {string} fn          the function, by its IR name
 * @param {{symbols: string[], pointers: string[], asm: string|null}} vocabulary
 * @returns {Record<string, number>|null}  null when the module defines no such function
 */
export function countedCalls(ll, fn, vocabulary) {
  const calls = callsIn(ll, fn);
  return calls && tally(calls.map((c) => countedAs(c, vocabulary)).filter(Boolean));
}

/**
 * The calls of `fn` that are in `ll` and not in `without`, the same module
 * compiled with the function's wipes taken out of the source, and that the
 * vocabulary does not count. A call that goes when the wipes go and is not
 * counted is a wipe the count is blind to.
 *
 * Left out: an asm statement without an instruction, which is the barrier behind
 * a memset, and the intrinsics that write no memory.
 */
export function uncountedLoss(ll, without, fn, vocabulary) {
  const name = (c) => (c.asm !== undefined ? `asm ${c.asm}` : c.pointer !== undefined ? `*${c.pointer}` : c.symbol);
  const names = (text) => tally((callsIn(text, fn) ?? [])
    .filter((c) => countedAs(c, vocabulary) === null)
    .filter((c) => (c.asm === undefined || !/^(?:\\0[9A]|\s)*$/.test(c.asm)) && !/^llvm\.(?!mem)/.test(c.symbol ?? ''))
    .map(name));
  const left = names(without);
  return Object.entries(names(ll)).filter(([k, n]) => n > (left[k] ?? 0)).map(([k]) => k);
}
