// The oracle. This is the only place in the experiment that reads IR or
// assembly text and turns it into a count.
//
// Two rules from the measurement protocol are implemented here, and nowhere
// else, so that every measurement gets them for free:
//
//   (13)  "Did the property disappear?" is never answered by searching for a
//         symbol name. At -O1 and above the compiler lowers a wipe that it
//         cannot delete into inline zeroing instructions, so a control function
//         whose wipe is provably live also has zero occurrences of the string
//         "memset". We count the effect in whatever form the compiler chose,
//         and we require a co-resident control function that cannot be deleted.
//         If the control does not show the effect, the oracle is blind for that
//         configuration and we report INVALID_CONTROL rather than ABSENT.
//
//   (13b) In IR, a call that has been deleted still leaves its `declare` line
//         behind. Counting `llvm.memset` naively makes the pass that cleans up
//         unused declarations look like the one that removed the wipe. We count
//         call sites inside a function body, so declarations are structurally
//         out of scope.
//
// Every evaluation is scoped to a single named function first: fixtures follow
// "one function = one property instance", and without slicing the control's
// surviving effect would leak into the subject's count.
//
// The control's job is narrow and worth stating precisely, because it is easy
// to mis-design: it does not prove that the subject's effect *should* have
// survived. It proves that, in this configuration and at this layer, the oracle
// can still see an effect of this kind at all. That is why the control for a
// preprocessor-stage property is a differently-shaped defence (an explicit
// branch) rather than another assert — NDEBUG removes every assert in the
// translation unit, so an assert-bearing control would be blind by
// construction.

import { sliceIrFunction, sliceAsmFunction, sliceAstFunction } from './slice.mjs';

export const PREDICATE_VERSION = '0.0.1';

/* ------------------------------------------------------------------ */
/* Matchers                                                            */
/* ------------------------------------------------------------------ */

/**
 * Call sites to any of `symbols`, inside an assembly function slice.
 *
 * Tail calls count. At -O2 a call in tail position is emitted as a jump to the
 * symbol — `jmp report_denied@PLT`, or `jne delete_account@PLT` when the branch
 * itself is the call — and an oracle that only recognised `call` went blind on
 * ten of sixteen configurations. The control caught it: rather than reporting
 * the subject as lost, the measurement refused to produce a verdict, which is
 * what the control is for. Widening the matcher is the fix; the episode is
 * worth keeping in view because it is the same shape as the wipe that is
 * lowered to inline zeroing — the effect is still there, in a form the naive
 * pattern does not name.
 *
 * A jump to a local label (`.LBB0_2`) is control flow inside the function, not
 * a call, so targets must start with an identifier character.
 */
function asmCallSites(slice, symbols) {
  const set = new Set(symbols);
  let n = 0;
  const samples = [];
  for (const raw of slice.split('\n')) {
    const line = raw.trim();
    // `@PLT` in assembler output, `@plt` in a disassembly: both are the same
    // call, so the suffix is matched case-insensitively.
    const m = line.match(/^(callq?|jmpq?|j[a-z]{1,3})\s+\*?([A-Za-z_][\w.$]*)(@\w+)?\s*(#.*)?$/);
    if (m && set.has(m[2])) {
      n++;
      if (samples.length < 4) samples.push(line);
    }
  }
  return { count: n, samples };
}

/**
 * Zeroing *stores* in an assembly function slice.
 *
 * A register self-zero (xorps %xmm0,%xmm0 / xorl %esi,%esi) is tracked but not
 * counted, because on its own it writes no memory: at -O0 the `xorl %esi,%esi`
 * that materialises memset's fill byte is argument setup, not a wipe. Counting
 * it would be worse than cosmetic — a function that still contained any
 * unrelated register zeroing after its wipe had been deleted would score as
 * preserved, and the loss this experiment exists to detect would be silently
 * missed.
 *
 * So we count only writes to memory: a store from a register known to hold
 * zero, a store of an immediate zero, or a block store. For a 32-byte wipe at
 * -O2 that is the two movaps in the earlier recorded control measurement; that
 * measurement reported 3 because it also counted the xorps. The discriminating
 * power is unchanged (zero versus non-zero), and the narrower definition is the
 * one that matches "zeroing instructions against the target buffer".
 */
function asmZeroingStores(slice) {
  const zeroed = new Set();
  let zeroReg = 0;
  let zeroStore = 0;
  const samples = [];
  for (const raw of slice.split('\n')) {
    const line = raw.trim().replace(/\s*#.*$/, '');
    const z = line.match(
      /^(xorps|xorpd|pxor|vpxor|vxorps|vxorpd|xor|xorl|xorq|xorb|xorw)\s+(%\w+),\s*(%\w+)$/,
    );
    if (z && z[2] === z[3]) {
      // Tracked so that a later store from this register is recognised, but not
      // counted: zeroing a register writes no memory.
      zeroed.add(z[2]);
      zeroReg++;
      continue;
    }
    const s = line.match(
      /^(movaps|movups|movdqa|movdqu|vmovaps|vmovups|vmovdqa|vmovdqu|movq|movl|movb|movw)\s+(%\w+),\s*(?!%)(\S.*)$/,
    );
    if (s && zeroed.has(s[2])) {
      zeroStore++;
      if (samples.length < 5) samples.push(line);
      continue;
    }
    // The destination must be memory. Writing an immediate zero into a register
    // is not a wipe — and a negated character class does not express that on its
    // own, because it will happily match the space before "%eax" and let the
    // rest of the pattern take the register as the destination. The lookahead is
    // what actually rules the register case out.
    const i = line.match(/^(movq|movl|movb|movw)\s+\$0,\s*(?!%)(\S.*)$/);
    if (i) {
      zeroStore++;
      if (samples.length < 5) samples.push(line);
      continue;
    }
    if (/^rep\s+stos[bwlq]?/.test(line)) {
      zeroStore++;
      if (samples.length < 5) samples.push(line);
    }
  }
  return { count: zeroStore, zeroReg, zeroStore, samples };
}

/**
 * Call sites inside an IR function slice. Only lines that are themselves calls
 * are considered, so a `declare` of a now-unused intrinsic is out of scope by
 * construction — this is rule (13b).
 */
function irCallSites(slice, symbols) {
  let n = 0;
  const samples = [];
  for (const raw of slice.split('\n')) {
    const line = raw.trim();
    if (!/^(%\S+\s*=\s*)?(tail\s+|musttail\s+|notail\s+)?(call|invoke)\b/.test(line)) continue;
    for (const sym of symbols) {
      const re = new RegExp(`@${escapeRe(sym)}(\\b|\\.)`);
      if (re.test(line)) {
        n++;
        if (samples.length < 4) samples.push(line.slice(0, 140));
        break;
      }
    }
  }
  return { count: n, samples };
}

/** Bare textual occurrences, used only for the preprocessed-source layer. */
function textOccurrences(slice, symbols) {
  let n = 0;
  const samples = [];
  for (const sym of symbols) {
    const m = slice.match(new RegExp(`\\b${escapeRe(sym)}\\b`, 'g'));
    if (m) {
      n += m.length;
      if (samples.length < 4) samples.push(sym);
    }
  }
  return { count: n, samples };
}

/**
 * Conditional branches whose condition is still a value, in an IR function.
 *
 * A branch on a constant decides nothing. `br i1 true, label %a, label %b` is
 * not a check — it is a jump that the optimiser has not yet cleaned up, and the
 * error path hanging off it is already unreachable. Counting it as a live guard
 * is what made an earlier version of this oracle name the pass that swept up the
 * dead call rather than the pass that neutralised the check, six cells at a
 * time.
 */
function irLiveBranches(slice) {
  const live = slice.match(/^\s*br i1 %\S+/gm) || [];
  const folded = slice.match(/^\s*br i1 (true|false)\b/gm) || [];
  return { count: live.length, folded: folded.length, samples: live.slice(0, 2).map((s) => s.trim()) };
}

/**
 * The assembly equivalent: a conditional jump to a label inside this function.
 * A jump to a symbol is a tail call and is counted elsewhere; a jump to a local
 * label is control flow, which is what a surviving guard looks like here.
 */
function asmLiveBranches(slice) {
  let n = 0;
  const samples = [];
  for (const raw of slice.split('\n')) {
    const line = raw.trim().replace(/\s*#.*$/, '');
    const m = line.match(/^j(?!mp\b)[a-z]{1,3}\s+(\.[\w.$]+)$/);
    if (m) {
      n++;
      if (samples.length < 2) samples.push(line);
    }
  }
  return { count: n, samples };
}

/**
 * Zero-valued stores in an IR function slice.
 *
 * The assembly layer has always had an inline form for a wipe, because that is
 * where the lowering is obvious. The IR layer did not, and it is the only layer
 * where a pass gets named — so a wipe that the optimiser lowered from an
 * intrinsic call into plain stores read as a deletion, and the pass that did the
 * lowering was reported as the cause. The control does not catch it: whether a
 * wipe survives as `llvm.memset` depends on the size of the buffer, so a control
 * with a differently sized buffer stays a call and certifies the oracle as
 * sighted while it is blind to the subject.
 */
function irZeroStores(slice) {
  const m =
    slice.match(/^\s*store\s+(?:volatile\s+)?(?:<[^>]+>|[\w.]+)\s+(?:0|zeroinitializer|null)\s*,/gm) || [];
  return { count: m.length, samples: m.slice(0, 3).map((s) => s.trim()) };
}

/** Allocas inside an IR function slice — the subject of a stack-buffer property. */
function irAllocas(slice) {
  const m = slice.match(/^\s*%\S+\s*=\s*alloca\b/gm);
  return { count: m ? m.length : 0, samples: m ? m.slice(0, 2).map((s) => s.trim()) : [] };
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/* ------------------------------------------------------------------ */
/* Layer slicing                                                       */
/* ------------------------------------------------------------------ */

/** Brace-matched slice of a C function out of preprocessed source. */
export function sliceCFunction(text, name) {
  const re = new RegExp(`(^|[^\\w])${escapeRe(name)}\\s*\\(`);
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!re.test(lines[i])) continue;
    let depth = 0;
    let started = false;
    const out = [];
    let broke = false;
    for (let j = i; j < lines.length; j++) {
      out.push(lines[j]);
      for (const ch of lines[j]) {
        if (ch === '{') {
          depth++;
          started = true;
        } else if (ch === '}') depth--;
      }
      if (started && depth === 0) return out.join('\n');
      if (!started && /;\s*$/.test(lines[j].trim())) {
        broke = true;
        break;
      }
    }
    if (!broke) break;
  }
  return null;
}

function sliceFor(layer, text, fn) {
  if (layer === 'ir') return sliceIrFunction(text, fn);
  if (layer === 'asm') return sliceAsmFunction(text, fn);
  if (layer === 'text') return sliceCFunction(text, fn);
  if (layer === 'ast') return sliceAstFunction(text, fn);
  throw new Error(`no slicer for layer '${layer}'`);
}

/* ------------------------------------------------------------------ */
/* Property families                                                   */
/* ------------------------------------------------------------------ */

// Two families cover all five fixtures.
//
//   callSite — the effect is a call to a named external symbol. Works
//              identically at the preprocessed-source, IR and assembly layers,
//              which is what lets a preprocessor-stage loss and an
//              optimisation-pass loss be compared on the same axis.
//
//   erasure  — the effect is a memory wipe, which the compiler may express
//              either as a call or as inline zeroing. This is the family rule
//              (13) exists for.
//
// `effectSymbols`, `subjectSymbols` and `opaqueSymbols` come from the fixture
// manifest, never from this file, so adding a property does not mean editing
// the oracle.

const textualLayer = {
  subject: (s, spec) => textOccurrences(s, spec.subjectSymbols || []),
  effect: (s, spec) => {
    const t = textOccurrences(s, spec.effectSymbols || []);
    return { count: t.count, forms: { call: t.count, inline: 0 }, samples: t.samples };
  },
};

const callSiteLayers = {
  text: textualLayer,
  ast: textualLayer,
  ir: {
    subject: (s, spec) => irCallSites(s, spec.subjectSymbols || []),
    effect: (s, spec) => {
      const c = irCallSites(s, spec.effectSymbols || []);
      return { count: c.count, forms: { call: c.count, inline: 0 }, samples: c.samples };
    },
  },
  asm: {
    subject: (s, spec) => asmCallSites(s, spec.subjectSymbols || []),
    effect: (s, spec) => {
      const c = asmCallSites(s, spec.effectSymbols || []);
      return { count: c.count, forms: { call: c.count, inline: 0 }, samples: c.samples };
    },
  },
};

// A guard is only enforcing anything while its branch still depends on a value.
// Counting the error-reporting call alone answers "is the call still emitted",
// which is a different and later question: an optimiser that proves the
// condition constant has already removed the protection, and the call sits in an
// unreachable block until some later pass deletes it. Measured by the call
// alone, the loss is attributed to whichever pass happens to do that cleanup.
//
// So the effect here is the reporting call, counted only while the guard is
// still a live branch. This is scoped by the fixture rule of one property
// instance per function: with several independent guards in one function these
// counts would need to be tied to each other, and they are not.
const guardedCheckLayers = {
  // Before any optimisation there is no such thing as a folded branch: the
  // source and the tree the front end built either contain the guard or do not.
  text: textualLayer,
  ast: textualLayer,
  ir: {
    subject: (s, spec) => irCallSites(s, spec.opaqueSymbols || spec.subjectSymbols || []),
    effect: (s, spec) => {
      const calls = irCallSites(s, spec.effectSymbols || []);
      const branches = irLiveBranches(s);
      const enforced = branches.count > 0 ? calls.count : 0;
      return {
        count: enforced,
        forms: { call: enforced, inline: 0 },
        samples: [...calls.samples, ...branches.samples].slice(0, 4),
        detail: { reporterCalls: calls.count, liveBranches: branches.count, foldedBranches: branches.folded },
      };
    },
  },
  asm: {
    subject: (s, spec) => asmCallSites(s, spec.opaqueSymbols || spec.subjectSymbols || []),
    effect: (s, spec) => {
      const calls = asmCallSites(s, spec.effectSymbols || []);
      const branches = asmLiveBranches(s);
      const enforced = branches.count > 0 ? calls.count : 0;
      return {
        count: enforced,
        forms: { call: enforced, inline: 0 },
        samples: [...calls.samples, ...branches.samples].slice(0, 4),
        detail: { reporterCalls: calls.count, liveBranches: branches.count },
      };
    },
  },
};

export const FAMILIES = {
  callSite: { layers: callSiteLayers },
  guardedCheck: { layers: guardedCheckLayers },
  erasure: {
    layers: {
      text: textualLayer,
      ast: textualLayer,
      ir: {
        subject: (s) => irAllocas(s),
        effect: (s, spec) => {
          const call = irCallSites(s, spec.effectSymbols || []);
          const inline = irZeroStores(s);
          return {
            count: call.count + inline.count,
            forms: { call: call.count, inline: inline.count },
            samples: [...call.samples, ...inline.samples].slice(0, 5),
          };
        },
      },
      asm: {
        subject: (s, spec) => asmCallSites(s, spec.opaqueSymbols || []),
        effect: (s, spec) => {
          const call = asmCallSites(s, spec.effectSymbols || []);
          const inline = asmZeroingStores(s);
          return {
            count: call.count + inline.count,
            forms: { call: call.count, inline: inline.count },
            samples: [...call.samples, ...inline.samples].slice(0, 6),
            detail: { zeroReg: inline.zeroReg, zeroStore: inline.zeroStore },
          };
        },
      },
    },
  },
};

/* ------------------------------------------------------------------ */
/* Evaluation                                                          */
/* ------------------------------------------------------------------ */

export const VERDICTS = {
  PRESENT: 'PRESENT',
  ABSENT: 'ABSENT',
  NOT_APPLICABLE: 'NOT_APPLICABLE',
  INVALID_CONTROL: 'INVALID_CONTROL',
  UNOBSERVED: 'UNOBSERVED',
};

/**
 * Evaluate one property at one layer.
 *
 * `spec` is the property record from a fixture manifest: it carries the family,
 * the target and control function names, and the symbol sets. The control is
 * mandatory — a measurement without a co-resident, non-deletable control cannot
 * distinguish "the effect was removed" from "the oracle cannot see this form of
 * the effect", so we refuse to produce a verdict without one.
 *
 * `controlText` exists for the per-pass IR dump stream, where the compiler
 * prints one function at a time and the subject and its control therefore never
 * appear in the same text. Passing the control's own dump keeps the requirement
 * intact instead of quietly dropping it exactly where the main measurement
 * happens.
 */
export function evaluate({ layer, text, controlText, spec }) {
  if (!spec) throw new Error('evaluate: spec is required');
  const targetFn = spec.targetFn;
  const controlFn = spec.oracleControlFn;
  if (!targetFn) throw new Error('evaluate: spec.targetFn is required');
  if (!controlFn) {
    throw new Error(
      'evaluate: spec.oracleControlFn is required (rule 13: without a co-resident, ' +
        'non-deletable control a measurement cannot tell removal from oracle blindness)',
    );
  }
  const family = FAMILIES[spec.family];
  if (!family) throw new Error(`evaluate: unknown property family '${spec.family}'`);

  const def = family.layers[layer];
  if (!def) {
    return unobserved(layer, `family '${spec.family}' has no oracle for layer '${layer}'`);
  }
  if (text == null) return unobserved(layer, 'no text captured for this layer');

  const cSource = controlText == null ? text : controlText;
  const cSlice = sliceFor(layer, cSource, controlFn);
  if (cSlice == null) {
    return {
      layer,
      verdict: VERDICTS.INVALID_CONTROL,
      reason: `control function '${controlFn}' not found at layer '${layer}'`,
      subject: null,
      effect: null,
      control: null,
    };
  }
  const control = def.effect(cSlice, spec);
  if (control.count === 0) {
    return {
      layer,
      verdict: VERDICTS.INVALID_CONTROL,
      reason:
        `control function '${controlFn}' shows no effect at layer '${layer}'; the oracle is ` +
        'blind in this configuration, so an absent effect in the subject means nothing',
      subject: null,
      effect: null,
      control,
    };
  }

  const tSlice = sliceFor(layer, text, targetFn);
  if (tSlice == null) {
    return {
      layer,
      verdict: VERDICTS.NOT_APPLICABLE,
      reason: `subject function '${targetFn}' not present at layer '${layer}'`,
      subject: { count: 0, samples: [] },
      effect: { count: 0, forms: { call: 0, inline: 0 }, samples: [] },
      control,
    };
  }

  const subject = def.subject(tSlice, spec);
  const effect = def.effect(tSlice, spec);

  let verdict;
  if (effect.count > 0) verdict = VERDICTS.PRESENT;
  else if (subject.count === 0) verdict = VERDICTS.NOT_APPLICABLE;
  else verdict = VERDICTS.ABSENT;

  return { layer, verdict, subject, effect, control };
}

function unobserved(layer, reason) {
  return { layer, verdict: VERDICTS.UNOBSERVED, reason, subject: null, effect: null, control: null };
}

/**
 * Map a checkpoint verdict onto the configuration-envelope state vocabulary.
 *
 * `baseline` is the same property measured at the fixture's reference
 * configuration. It is what separates "still here, in a different form" from
 * "still here", and it is also what keeps NOT_APPLICABLE from being reported as
 * LOST: when the subject buffer was promoted out of memory entirely there is
 * nothing left for the wipe to act on, and calling that a loss would make the
 * detector a false-positive generator.
 */
export function classify({ current, baseline }) {
  if (!current) return 'UNRESOLVED';
  switch (current.verdict) {
    case VERDICTS.INVALID_CONTROL:
    case VERDICTS.UNOBSERVED:
      return 'UNRESOLVED';
    case VERDICTS.NOT_APPLICABLE:
      return 'NOT_APPLICABLE';
    case VERDICTS.ABSENT:
      return 'LOST';
    case VERDICTS.PRESENT: {
      if (!baseline || !baseline.effect || !baseline.effect.forms) return 'PRESERVED';
      const b = baseline.effect.forms;
      const c = current.effect.forms;
      const formChanged =
        (b.call > 0 && c.call === 0 && c.inline > 0) || (b.inline > 0 && c.inline === 0 && c.call > 0);
      if (formChanged) return 'TRANSFORMED_EQUIVALENT';
      if (baseline.effect.count > 0 && current.effect.count < baseline.effect.count) return 'WEAKENED';
      return 'PRESERVED';
    }
    default:
      return 'UNRESOLVED';
  }
}
