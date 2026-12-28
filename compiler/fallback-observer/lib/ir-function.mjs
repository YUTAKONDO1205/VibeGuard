// One function out of textual IR: its instructions, its blocks, and the place in
// the source each instruction was written at.
//
// Text and not a plugin, because the plugin that counts belongs to
// compiler/llvm-pass and reports numbers. What is read here is what its record
// does not have: which call it was, and what comes after it.

/** No reading was obtained. Exit 3, and nothing on stdout. */
export class NotObserved extends Error {}

export const refuse = (why) => { throw new NotObserved(why); };

export const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A value, type or symbol name as IR text spells it. */
export const OPERAND = /[%@](?:"[^"]+"|[-\w$.]+)/g;

export function bodyRange(lines, fn) {
  const define = new RegExp(`^define\\b.*[\\s]@"?${escapeRe(fn)}"?\\(`);
  const start = lines.findIndex((l) => define.test(l));
  const end = start < 0 ? -1 : lines.indexOf('}', start);
  return end < 0 ? refuse(`the body of ${fn} was not found in the IR text`) : [start, end];
}

/** The direct callee of a call, or undefined: not a call, inline assembly, or a call through a pointer. */
export const calleeOf = (text) => /^(?:%\S+ = )?(?:(?:tail|musttail|notail) )?(?:call|invoke)\b.*?\s@("?)([\w$.]+)\1\(/.exec(text)?.[2];
export const isCall = (text) => /^(?:%\S+ = )?(?:(?:tail|musttail|notail) )?(?:call|invoke|callbr)\b/.test(text);

/**
 * @returns {{define: string, blocks: {label: string|null, instructions: object[], successors: string[]}[],
 *   instructions: {text: string, first: number, last: number}[]}}
 *   `first` and `last` are indexes into the lines of the module. An `invoke`, a
 *   `switch` and a `landingpad` are printed over several lines, and the source
 *   position of an `invoke` is on its second one.
 */
export function parseFunction(ir, fn) {
  const lines = ir.split('\n');
  const [start, end] = bodyRange(lines, fn);
  const blocks = [{ label: null, instructions: [] }];
  let last = null;
  for (let i = start + 1; i < end; i += 1) {
    if (/^\s*(?:;.*)?$/.test(lines[i]) || /^\s+#dbg_/.test(lines[i])) continue;
    const label = /^(?:"([^"]+)"|([-\w$.]+)):/.exec(lines[i]);
    if (label) {
      blocks.push({ label: label[1] ?? label[2], instructions: [] });
    } else if (/^ {2}[^\s\]]/.test(lines[i])) {
      last = { first: i, last: i, text: lines[i].trim() };
      blocks.at(-1).instructions.push(last);
    } else if (last !== null) {
      last.last = i;
      last.text += ` ${lines[i].trim()}`;
    }
  }
  const used = blocks.filter((b) => b.instructions.length > 0);
  for (const b of used) {
    b.successors = [...b.instructions.at(-1).text.matchAll(/\blabel %(?:"([^"]+)"|([-\w$.]+))/g)].map((m) => m[1] ?? m[2]);
  }
  return { blocks: used, define: lines[start], instructions: used.flatMap((b) => b.instructions) };
}

// ── where it was written ────────────────────────────────────────────────────

/** The module's debug nodes, by number. */
export function debugNodes(ir) {
  const nodes = new Map();
  for (const [, id, kind, text] of ir.matchAll(/^!(\d+) = (?:distinct )?!(DI\w+)\((.*)\)$/gm)) nodes.set(id, { kind, text });
  return nodes;
}

export const ref = (text, field) => new RegExp(`\\b${field}: !(\\d+)`).exec(text)?.[1];
export const subprogramRef = (defineLine) => /\s!dbg !(\d+) \{\s*$/.exec(defineLine)?.[1];

/** The function a scope is in, or null. `file` is true when the scope passes through text from another file. */
export function subprogramOf(nodes, id) {
  let file = false;
  for (let at = id; nodes.has(at); at = ref(nodes.get(at).text, 'scope')) {
    if (nodes.get(at).kind === 'DILexicalBlockFile') file = true;
    if (nodes.get(at).kind === 'DISubprogram') return { file, id: at, name: /\bname: "([^"]*)"/.exec(nodes.get(at).text)?.[1] ?? '' };
  }
  return null;
}

/**
 * The place in the function's own text an instruction comes from: for one that
 * was inlined, the call it was inlined through, with the functions in between.
 *
 * `null` when there is no such place. Line 0 is what the optimiser writes when it
 * made one instruction out of several, and a scope with a file of its own is text
 * that was included in the middle of the function.
 *
 * @param {string} own the function's `!DISubprogram` number
 * @returns {{line: number, column: number, through: string[]}|null}
 */
export function positionOf(nodes, own, text) {
  let at = nodes.get(/\s!dbg !(\d+)\b/.exec(text)?.[1])?.text;
  const through = [];
  for (let up = at && ref(at, 'inlinedAt'); up !== undefined; up = at && ref(at, 'inlinedAt')) {
    through.push(subprogramOf(nodes, ref(at, 'scope'))?.name ?? '');
    at = nodes.get(up)?.text;
  }
  if (at === undefined) return null;
  const home = subprogramOf(nodes, ref(at, 'scope'));
  const line = Number(/\bline: (\d+)/.exec(at)?.[1] ?? 0);
  const column = Number(/\bcolumn: (\d+)/.exec(at)?.[1] ?? 0);
  return home === null || home.file || home.id !== own || line === 0 || column === 0 ? null : { column, line, through };
}

/** The attributes a call has, on the call and on the function it names, as text. */
export function attributesOf(ir, text) {
  const callee = calleeOf(text);
  const declared = callee === undefined ? '' : new RegExp(`^(?:declare|define)\\b.*[\\s]@"?${escapeRe(callee)}"?\\(.*$`, 'm').exec(ir)?.[0] ?? '';
  const groups = [...`${text} ${declared}`.matchAll(/\s#(\d+)\b/g)].map((m) => new RegExp(`^attributes #${m[1]} = \\{(.*)\\}`, 'm').exec(ir)?.[1] ?? '');
  return { attributes: [text, declared, ...groups].join(' '), defined: declared.startsWith('define') };
}
