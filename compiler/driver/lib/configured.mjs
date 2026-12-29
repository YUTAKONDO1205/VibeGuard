// The invocation half of three must-be-configured properties: what the stack
// protector, the sanitizer set, LTO, the linker and the target ARE on this
// command line, read the way the compiler reads them -- in order, last one
// winning -- rather than "is this token somewhere on the line".
//
// Why order: `-fstack-protector-strong -fno-stack-protector` contains the
// required token and compiles with no protector at all. Measured 2026-12-07 on
// clang-18.1.3 and gcc-13.3.0, every reading below, by compiling a probe and
// looking at the object or the linked image rather than at the manual:
//
//   -fstack-protector-strong -fno-stack-protector    no __stack_chk_fail (both)
//   -fno-stack-protector -fstack-protector-strong    guarded (both)
//   -fstack-protector-explicit                       gcc: accepted, last-wins, guards only
//                                                    stack_protect functions; clang-18:
//                                                    "unknown argument" (an error)
//   (no flag)                                        gcc-13 (Ubuntu): guarded; clang-18: not
//   -Xclang -stack-protector -Xclang 2 after -fno-stack-protector   guarded (clang)
//   -fsanitize=address -fno-sanitize=address         no __asan_ references (both)
//   -fsanitize=address,undefined -fno-sanitize=undefined   ASan only (both)
//   -fsanitize=address,undefined -fno-sanitize=all   nothing (both)
//   -fsanitize=undefined -fno-sanitize=signed-integer-overflow   UBSan, fewer checks (both)
//   -Xclang -fsanitize=address                       instrumented, by cc1 alone (clang)
//   -flto -fno-lto                                   a native object (both)
//   -flto=thin -flto / -flto -flto=thin              full / thin bitcode: last wins (clang)
//   -flto=auto, -flto=jobserver                      full LTO bitcode (clang); GIMPLE (gcc)
//   -flto=thin, -flto=full                           gcc-13: "unrecognized argument" (an error)
//   -fuse-ld=gold -fuse-ld=lld                       lld; reversed, gold (both)
//   -fuse-ld=gold -Wl,-fuse-ld=lld                   clang: gold; gcc: lld -- they disagree
//   --ld-path=<p> with -fuse-ld=, either order       <p> (clang)
//   --target=A --target=B / --target=B -target A     the last one (clang; read in cmdline.mjs)
//
// A token this file cannot place in that order -- a cc1-level option behind
// -Xclang, a -Wl,-fuse-ld= the two compilers read differently, a CCC_OVERRIDE
// edit that cannot be replayed -- makes the reading OPAQUE, which the caller
// turns into exit 3. It is never resolved by guessing which token won.

import { SEPARATE_VALUE_FLAGS, parseOverrideEnv } from './cmdline.mjs';
import { compilerBoundTokens } from './link-inputs.mjs';

export const SP_FAMILY = [
  '-fstack-protector', '-fstack-protector-strong', '-fstack-protector-all',
  '-fstack-protector-explicit', '-fno-stack-protector',
];
const SP_MODE = {
  '-fstack-protector': 'basic',
  '-fstack-protector-strong': 'strong',
  '-fstack-protector-all': 'all',
  '-fstack-protector-explicit': 'explicit',
  '-fno-stack-protector': 'off',
};

/**
 * The flag tokens of the command line clang compiles, in the order it reads
 * them: CCC_OVERRIDE_OPTIONS `^X` first, then argv, then `+X`. Values of
 * separate-value flags are not flags and are left out; the payload of each
 * `-Xclang` and `-Xclang=` is collected on its own, because cc1 reads it after
 * everything the driver translated and this file does not model that translation.
 */
export function flagStream(normalised, env = {}) {
  const override = parseOverrideEnv(env.CCC_OVERRIDE_OPTIONS);
  const stream = [];
  const push = (tok, from) => stream.push({ tok, from });
  for (const t of override.prepend) push(t, 'CCC_OVERRIDE_OPTIONS ^');
  const argv = normalised.argv ?? [];
  const cc1 = [override.prepend, argv, override.append].flatMap(compilerBoundTokens)
    .filter((t) => t.via.startsWith('-Xclang')).map((t) => t.text);
  let dashDash = false;
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--') { dashDash = true; continue; }
    if (dashDash || typeof tok !== 'string' || tok.length < 2 || !tok.startsWith('-')) continue;
    if (SEPARATE_VALUE_FLAGS.has(tok)) {
      i += 1;
      continue;
    }
    push(tok, 'argv');
  }
  for (const t of override.append) push(t, 'CCC_OVERRIDE_OPTIONS +');
  return { stream, cc1, overrideOpaque: override.opaque };
}

// ── stack protector ─────────────────────────────────────────────────────────

/**
 * `effective` is the mode of the LAST family token, or null when there is
 * none -- "unstated", which is not "off": gcc-13 as Ubuntu ships it protects
 * with no flag and clang-18 does not (measured).
 */
export function readStackProtector({ stream, cc1, overrideOpaque }) {
  const mentions = stream.filter((s) => SP_FAMILY.includes(s.tok));
  const last = mentions.length ? mentions[mentions.length - 1] : null;
  const cc1Hits = cc1.filter((t) => /^-stack-protector/.test(t));
  const opaque = overrideOpaque ? 'CCC_OVERRIDE_OPTIONS carries an edit this check cannot replay'
    : cc1Hits.length ? `-Xclang ${cc1Hits[0]} reaches cc1 after the driver's own translation and overrides it (measured)`
      : null;
  return {
    effective: opaque ? null : last ? SP_MODE[last.tok] : null,
    decidedBy: opaque ? null : last ? { token: last.tok, from: last.from, position: stream.indexOf(last) } : null,
    stated: mentions.length > 0,
    mentions: mentions.map((s) => s.tok),
    overridden: mentions.slice(0, -1).map((s) => s.tok),
    opaque,
  };
}

// ── sanitizers ──────────────────────────────────────────────────────────────

const splitList = (v) => v.split(',').map((x) => x.trim()).filter(Boolean);

/**
 * The sanitizer set after every -fsanitize= and -fno-sanitize= in order.
 * Names are kept as written: `undefined` is one entry, and
 * -fno-sanitize=<one of its checks> is recorded as an exclusion beside it
 * rather than removing it (measured: UBSan is still instrumented, with fewer
 * checks). -fno-sanitize=all empties the set. -fsanitize-trap=,
 * -fsanitize-recover= and the other -fsanitize-* options are not -fsanitize=
 * and do not change the set.
 */
export function readSanitizers({ stream, cc1, overrideOpaque }) {
  const on = new Set();
  const exclusions = new Set();
  const everEnabled = new Map(); // name -> first token that enabled it
  const mentions = [];
  for (const s of stream) {
    if (s.tok.startsWith('-fsanitize=')) {
      mentions.push(s.tok);
      for (const n of splitList(s.tok.slice('-fsanitize='.length))) {
        on.add(n);
        exclusions.delete(n);
        if (!everEnabled.has(n)) everEnabled.set(n, s.tok);
      }
    } else if (s.tok.startsWith('-fno-sanitize=')) {
      mentions.push(s.tok);
      for (const n of splitList(s.tok.slice('-fno-sanitize='.length))) {
        if (n === 'all') { on.clear(); exclusions.clear(); continue; }
        if (on.has(n)) on.delete(n);
        else exclusions.add(n);
      }
    }
  }
  const cc1Hits = cc1.filter((t) => /^-f(no-)?sanitize=/.test(t));
  const opaque = overrideOpaque ? 'CCC_OVERRIDE_OPTIONS carries an edit this check cannot replay'
    : cc1Hits.length ? `-Xclang ${cc1Hits[0]} instruments at cc1 without the driver knowing (measured)`
      : null;
  return {
    effective: opaque ? null : [...on].sort(),
    exclusions: [...exclusions].sort(),
    everEnabled: Object.fromEntries(everEnabled),
    mentions,
    opaque,
  };
}

// ── LTO ─────────────────────────────────────────────────────────────────────

/**
 * LTO mode, last of -flto / -flto=<x> / -fno-lto. `-flto=thin` is `thin`;
 * `-flto`, `-flto=full`, `-flto=auto` and `-flto=jobserver` are `full` on
 * clang-18 (measured on the bitcode). `-flto=<N>` is gcc's job count, which
 * clang-18 rejects; it is read as `full` only in the sense that gcc has one
 * LTO mode, and recorded as `gcc-jobs`. Other -flto-* options (-flto-jobs=,
 * -flto-partition=) do not set the mode. No token at all is `off`, stated
 * false: neither compiler turns LTO on by default.
 */
export function readLto({ stream, overrideOpaque }) {
  let mode = 'off';
  let decidedBy = null;
  const mentions = [];
  for (const s of stream) {
    const t = s.tok;
    let m = null;
    if (t === '-fno-lto') m = 'off';
    else if (t === '-flto') m = 'full';
    else if (t.startsWith('-flto=')) {
      const v = t.slice('-flto='.length);
      m = v === 'thin' ? 'thin' : (v === 'full' || v === 'auto' || v === 'jobserver') ? 'full' : /^\d+$/.test(v) ? 'gcc-jobs' : `unknown:${v}`;
    }
    if (m === null) continue;
    mentions.push(t);
    mode = m;
    decidedBy = { token: t, from: s.from };
  }
  const opaque = overrideOpaque ? 'CCC_OVERRIDE_OPTIONS carries an edit this check cannot replay'
    : mode.startsWith('unknown:') ? `${decidedBy.token} is not a mode this reader knows` : null;
  return { effective: opaque ? null : mode, decidedBy, stated: mentions.length > 0, mentions, opaque };
}

// ── linker ──────────────────────────────────────────────────────────────────

const LINKER_NAMES = { lld: 'lld', 'ld.lld': 'lld', gold: 'gold', 'ld.gold': 'gold', bfd: 'bfd', 'ld.bfd': 'bfd', ld: 'bfd', mold: 'mold', 'ld.mold': 'mold' };

/** A linker as -fuse-ld=, --ld-path= or a policy spells it, reduced to lld / gold / bfd / mold. */
export function canonicalLinker(name) {
  const base = String(name).replace(/^.*[\\/]/, '').replace(/-\d+(\.\d+)*$/, '');
  return LINKER_NAMES[base] ?? base;
}

/**
 * The linker this line selects. clang's --ld-path= wins over -fuse-ld= in
 * either order (measured); otherwise the last -fuse-ld=. A -Wl,-fuse-ld= is
 * read differently by the two compilers (gcc obeys it, clang does not --
 * measured), so it makes the reading opaque. No token is null: the default
 * linker is a property of how the compiler was built, not of this line.
 */
export function readLinker({ stream, overrideOpaque }, linkerTokens = []) {
  const fuse = stream.filter((s) => s.tok.startsWith('-fuse-ld='));
  const ldPath = stream.filter((s) => s.tok.startsWith('--ld-path='));
  const viaWl = linkerTokens.filter((t) => t.startsWith('-fuse-ld='));
  let named = null;
  let decidedBy = null;
  if (ldPath.length) {
    const last = ldPath[ldPath.length - 1];
    named = last.tok.slice('--ld-path='.length);
    decidedBy = { token: last.tok, from: last.from, rule: '--ld-path= beats -fuse-ld= in either order' };
  } else if (fuse.length) {
    const last = fuse[fuse.length - 1];
    named = last.tok.slice('-fuse-ld='.length);
    decidedBy = { token: last.tok, from: last.from, rule: 'last -fuse-ld=' };
  }
  const opaque = overrideOpaque ? 'CCC_OVERRIDE_OPTIONS carries an edit this check cannot replay'
    : viaWl.length ? `-Wl,${viaWl[0]}: gcc obeys a -fuse-ld= passed through -Wl, and clang does not (measured), so which linker runs depends on the compiler` : null;
  return {
    named: opaque ? null : named,
    linker: opaque || named === null ? null : canonicalLinker(named),
    decidedBy,
    mentions: [...fuse, ...ldPath].map((s) => s.tok),
    opaque,
  };
}

// ── target ──────────────────────────────────────────────────────────────────

/** From cmdline.mjs, which already takes the last -target / --target=. */
export function readTarget(normalised) {
  return {
    triple: normalised.targetOpaque ? null : normalised.target,
    stated: normalised.target !== null,
    form: normalised.targetForm ?? null,
    opaque: normalised.targetOpaque ? '-m32 / -m64 / -mx32 change the architecture without a -target on the line' : null,
  };
}

/** Everything above for one command line. */
export function readConfigured(normalised, env = {}) {
  const s = flagStream(normalised, env);
  return {
    stackProtector: readStackProtector(s),
    sanitizers: readSanitizers(s),
    lto: readLto(s),
    linker: readLinker(s, normalised.linkerTokens ?? []),
    target: readTarget(normalised),
  };
}

/**
 * The readings as they may appear in the evidence record. `--ld-path=` carries
 * a path, and the record must carry none (paths.mjs, VG-CFG-007), so a path is
 * reduced to its last component and the record says it was.
 */
export function recordable(readings) {
  const base = (p) => p.replace(/^.*[\\/]/, '');
  const strip = (t) => (typeof t === 'string' && /^--ld-path=/.test(t)
    ? `--ld-path=${base(t.slice('--ld-path='.length))}` : t);
  const l = readings.linker;
  const hadPath = typeof l.named === 'string' && /[\\/]/.test(l.named);
  return {
    ...readings,
    linker: {
      ...l,
      named: typeof l.named === 'string' ? base(l.named) : l.named,
      decidedBy: l.decidedBy ? { ...l.decidedBy, token: strip(l.decidedBy.token) } : null,
      mentions: l.mentions.map(strip),
      ...(hadPath ? { pathElided: true } : {}),
    },
  };
}

// ── what a policy pattern means against these readings ──────────────────────

/** Does this flags.required / flags.forbidden pattern talk about the stack-protector family? */
export function isStackProtectorPattern(pattern, tokenMatches) {
  return SP_FAMILY.some((t) => tokenMatches(t, pattern));
}

/**
 * A `-fsanitize=<names>` pattern written as an exact token (no trailing `=`
 * or `*`), as a list of names; null for anything else. `-fsanitize=` alone
 * keeps its prefix meaning ("any sanitizer") in flags.mjs.
 */
export function sanitizerPatternNames(pattern) {
  if (typeof pattern !== 'string' || !pattern.startsWith('-fsanitize=')) return null;
  if (pattern.endsWith('=') || pattern.endsWith('*')) return null;
  const names = splitList(pattern.slice('-fsanitize='.length));
  return names.length ? names : null;
}
