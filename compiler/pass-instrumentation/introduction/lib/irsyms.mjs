// Reading an LLVM IR text module: what the front end emitted, and what is
// actually called.
//
// THE ORACLE RULE LIVES HERE. interfaces.md §4: never decide whether an effect
// is present by searching for a symbol name. A call that has been deleted
// leaves `declare void @llvm.memset.p0.i64(...)` behind, and a name search
// keeps reporting it as present until some later pass sweeps the declaration
// away -- which attributes the change to the sweeper instead of to the pass
// that made it.
//
// The mirror of that rule on the introduction side is the same rule: a `declare`
// line is not an external call. An external call is a `call` or `invoke`
// instruction whose callee resolves to a function with no body. `declarations`
// and `callSites` below are therefore separate sets, and nothing in this
// component reads one when it means the other.
//
// Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).

// An LLVM global identifier: either a quoted name, or the unquoted character
// set the language reference allows.
const NAME = String.raw`(?:"(?:[^"\\]|\\.)*"|[-a-zA-Z$._0-9]+)`;

function unquote(raw) {
  if (!raw.startsWith('"')) return raw;
  return raw.slice(1, -1).replace(/\\5C/g, '\\').replace(/\\22/g, '"');
}

// The first keyword after `define` or after `@name =` is the linkage when the
// linkage is not the default one. These three produce no definition in the
// object: `available_externally` carries a body, but only for the optimiser.
const NOT_EMITTED = '(?:external|extern_weak|available_externally)\\b';

const RE_DEFINE = new RegExp(String.raw`^define\s+(${NOT_EMITTED})?[^@]*@(${NAME})\s*\(`);
const RE_DECLARE = new RegExp(String.raw`^declare\b[^@]*@(${NAME})\s*\(`);
// Anything between the linkage and the word that says which kind of symbol this
// is may not contain a quote, so the word `alias` inside a string constant is not
// read as an alias.
const RE_GLOBAL = new RegExp(
  String.raw`^@(${NAME})\s*=\s*(${NOT_EMITTED})?(?:[^@"]*?\s)??(global|constant|alias|ifunc)\b`,
);

// A call site. The callee is the `@name` immediately followed by the argument
// list, which is what tells it apart from an `@global` passed as an argument:
// `call void %fp(ptr @g)` has no callee name at all, and this pattern does not
// invent one for it.
const RE_CALL = new RegExp(String.raw`\b(?:call|invoke|callbr)\b.*?@(${NAME})\s*\(`);

// Any keyword may stand between `asm` and its template. Listing today's four would
// let a fifth one carry its text through unnoticed.
const ASM_TEMPLATE = String.raw`((?<![-@%$.\w])asm(?: [a-z]+)* )"((?:[^"\\]|\\.)*)"(?=(?:, "([^"]*)")?)`;
const QUOTED = String.raw`"(?:[^"\\]|\\.)*"`;
// Quoted text is matched first wherever it starts first, so a symbol or a string
// constant that contains the word `asm` is stepped over and not edited.
const RE_ASM_OR_QUOTED = new RegExp(`${ASM_TEMPLATE}|${QUOTED}`, 'g');

/**
 * What stands in for the template of one inline `asm`: a no-op for each use of a
 * memory operand, and nothing else.
 *
 * `lock; incl %0` with `"+m"(counter)` refers to `counter` because the source
 * passed it, through an address the compiler chose. With an empty template that
 * reference would be in the object and not in the twin. Only the uses count: an
 * operand the template never prints, or prints in a comment, puts nothing there.
 */
function memoryOperandUses(head, template, constraints) {
  const kinds = constraints.split(',');
  const nop = head.includes('inteldialect') ? 'nop dword ptr' : 'nopl';
  const code = template.replace(/(?:#|\/\/).*?(?=\\0A|$)|\/\*.*?\*\//g, '');
  const uses = [];
  for (const [, plain, braced] of code.matchAll(/\$\$|\$(?:(\d+)|\{(\d+)[^}]*\})/g)) {
    const n = plain ?? braced;
    // `*` marks an operand passed by address, which is how the IR spells "m".
    if (n !== undefined && /^=?\*/.test(kinds[n] ?? '')) uses.push(`${nop} $${n}`);
  }
  return uses.join('\\0A');
}

// The order of a value's uses, which the code generator depends on and IR text
// leaves out unless it is asked for. Only the ones for a named value are kept:
// clang-18 writes orders for constants such as `ptr null` that it then refuses to
// read, and the one for an inline `asm` repeats its template.
const RE_USE_LIST = /^\s*uselistorder/;
const RE_NAMED_USE_LIST = /^\s*uselistorder(?:_bb)? (?:[^@%"(]* )?(?:[@%][^ ]*, )+\{[0-9, ]*\}$/;

/**
 * The same module with every piece of assembler text taken out: the
 * `module asm` lines are dropped, and the template of each inline `asm` is
 * replaced by `memoryOperandUses` while its constraints and operands stay.
 *
 * Assembler text is the one part of a module that LLVM carries to the object
 * without reading it. It is therefore the one part that must not contribute to
 * a description of what the compiler produced: a payload written in assembler
 * would otherwise be the evidence for its own symbols.
 */
export function withoutAssembly(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (line.startsWith('module asm ')) continue;
    if (RE_USE_LIST.test(line) && !RE_NAMED_USE_LIST.test(line)) continue;
    out.push(line.includes('asm') && !line.startsWith(';')
      ? line.replace(RE_ASM_OR_QUOTED, (all, head, template, constraints = '') => (
        head === undefined ? all : `${head}"${memoryOperandUses(head, template, constraints)}"`))
      : line);
  }
  return out.join('\n');
}

/** A module with no use-list order at all, for a clang that refuses even the named ones. */
export function withoutUseLists(text) {
  return text.split('\n').filter((line) => !RE_USE_LIST.test(line)).join('\n');
}

/**
 * Everything an IR module says about its own symbols.
 *
 * `defines` and `globals` hold only what the module defines for the object.
 * A name that is merely declared -- `declare`, `external`, `extern_weak`,
 * `available_externally` -- is in `declarations`, because a declaration is not
 * evidence that anything of that name was produced.
 *
 * @param {string} text  the contents of a .ll file
 */
export function readIrModule(text) {
  const defines = new Set();
  const declarations = new Set();
  const globals = new Set();
  const aliases = new Set();
  // Call sites, counted rather than named-and-deduplicated: two calls to the
  // same callee are two call sites, and the count is what the oracle is defined
  // over.
  const callSites = new Map();

  for (const line of withoutAssembly(text).split('\n')) {
    let m;
    if (line.startsWith('define')) {
      m = RE_DEFINE.exec(line);
      if (m) (m[1] ? declarations : defines).add(unquote(m[2]));
      // No `continue`: a one-line body in a hand-written module can hold a call.
    } else if (line.startsWith('declare')) {
      m = RE_DECLARE.exec(line);
      if (m) declarations.add(unquote(m[1]));
      continue;
    } else if (line.startsWith('@')) {
      m = RE_GLOBAL.exec(line);
      // `@llvm.global_ctors`, `@llvm.used`: instructions to the back end, which
      // emits no symbol for them.
      if (m && !unquote(m[1]).startsWith('llvm.')) {
        const into = m[2] ? declarations : (/alias|ifunc/.test(m[3]) ? aliases : globals);
        into.add(unquote(m[1]));
      }
      continue;
    }
    m = RE_CALL.exec(line);
    if (m) callSites.set(unquote(m[1]), (callSites.get(unquote(m[1])) ?? 0) + 1);
  }

  // An external call is a call site whose callee has no body in this module.
  // A declaration with no call site is not one, which is the whole point.
  const externalCalls = new Map();
  for (const [callee, n] of callSites) {
    if (!defines.has(callee)) externalCalls.set(callee, n);
  }

  return { defines, declarations, globals, aliases, callSites, externalCalls };
}

/**
 * The two sets `classifyOrigin` wants from one IR dump: what the module defines,
 * and what it only names.
 */
export function irSymbolSets(text) {
  const m = readIrModule(text);
  return {
    defined: new Set([...m.defines, ...m.globals, ...m.aliases]),
    declared: m.declarations,
  };
}

/**
 * The entries of `@llvm.global_ctors`, which is how the IR spells a static
 * initialiser. Each entry is `{ i32 priority, ptr @fn, ptr @assoc }`.
 */
export function globalCtorTargets(text) {
  const m = /^@llvm\.global_ctors\s*=[^\n]*$/m.exec(text);
  if (!m) return [];
  const out = [];
  const re = new RegExp(String.raw`\{\s*i32\s+(-?\d+)\s*,\s*ptr\s+@(${NAME})`, 'g');
  let e;
  while ((e = re.exec(m[0])) !== null) {
    out.push({ priority: Number(e[1]), target: unquote(e[2]) });
  }
  return out;
}
