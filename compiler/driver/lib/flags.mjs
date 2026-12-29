// flags.required / flags.forbidden / flags.optLevels.
//
// Matching is deliberately narrow and written down, because a flag check whose
// matching rule is "whatever `includes` does" fails in both directions at once:
// `-O2` matches inside `-O2x`, and `-fstack-protector` does not match
// `-fstack-protector-strong`. Neither failure is visible in a green build.

import { CFG, makeFinding } from './findings.mjs';
import { normalise, optLevel, parseOverrideEnv } from './cmdline.mjs';
import { macroEvents, readLine, readPattern, sameMacro } from './flag-spelling.mjs';
import {
  readConfigured, isStackProtectorPattern, sanitizerPatternNames, canonicalLinker, recordable,
} from './configured.mjs';

/**
 * A pattern matches a token when:
 *   - they are equal;                                  `-O2`
 *   - the pattern ends `=` and the token starts with it; `-fsanitize=`
 *   - the pattern ends `*` and the token starts with the rest. `-fstack-protector*`
 *
 * Nothing else. In particular a bare `-fstack-protector` does not match
 * `-fstack-protector-strong`: those are different flags with different
 * behaviour, and a policy that meant the family says so with `*`.
 */
export function tokenMatches(token, pattern) {
  if (typeof token !== 'string' || typeof pattern !== 'string') return false;
  if (token === pattern) return true;
  if (pattern.endsWith('=') && pattern.length > 1) return token.startsWith(pattern);
  if (pattern.endsWith('*') && pattern.length > 1) return token.startsWith(pattern.slice(0, -1));
  return false;
}

export function firstMatch(tokens, pattern) {
  for (const t of tokens) if (tokenMatches(t, pattern)) return t;
  return null;
}

/**
 * The option of the line that a pattern names in another spelling (see
 * ./flag-spelling.mjs), or null. A pattern `-DX` names every definition of X,
 * whatever its value; that is for a forbidden flag alone, because a required
 * `-D_FORTIFY_SOURCE` is not met by `-D_FORTIFY_SOURCE=0`.
 */
function otherSpelling(line, { macros, text, linker }) {
  if (macros) {
    const found = macros.map((m) => macroEvents(line, m.name).find((o) => sameMacro(o.macro, m) || (m.bare && m.defines && o.macro.defines)));
    return found.includes(undefined) ? null : { ...found[0], written: [...new Set(found.map((o) => o.written))].join(' ') };
  }
  const option = text !== null && line.options.find((o) => tokenMatches(o.text, text));
  if (option) return option;
  // A `*` that stands for a whole word is any word behind the one before it.
  const at = linker === null ? -1 : line.linker.findIndex((_, i) => linker.every((o, k) => i + k < line.linker.length
    && (o.text === '*' || tokenMatches(line.linker[i + k].text, o.text))));
  return at < 0 ? null : { written: `-Wl,${line.linker.slice(at, at + linker.length).map((o) => o.written).join(',')}`, fromEnv: false, elsewhere: false };
}

// ── which step reads a required flag ────────────────────────────────────────
//
// `vgcc m.o -o app` generates no code, so `-fstack-protector-strong` is not owed
// by it, and `-Wl,-z,relro` is not owed by `vgcc -c m.c`. Both lists hold what is
// known to be read by one step alone, and a flag on neither is owed by every line.
//
// Measured with `-###`, a link of one object with and without the option: of the
// 2,071 options of clang-18 that begin with -f, -g, -m, -W, -O, -D and the like, 43
// change the link, and of 1,736 of gcc-13, 36. Those are READ_BY_THE_LINK, with
// the ones that do so on other targets. `-fno-X` is read wherever `-fX` is: alone it
// changes nothing, and behind `-ffast-math` it takes the start file out that sets the
// floating point mode. The same holds for an -O behind `-Ofast`. Measured with every
// flag that is spared, behind each of 21 that the link reads. Of -m only what is the
// same on every target is listed. Of LINK_ONLY none changes what a compile runs, but
// for `-static` on Darwin, where clang then defines `__STATIC__` and no `__PIC__`.
const COMPILE_ONLY = new RegExp(`^-(?:[DUIO]|f|W|g|std=|isystem|iquote|idirafter|include|imacros|nostdinc|pedantic|(?:ansi|undef|w)$|Xassembler |Xpreprocessor |m(?:${[
  'arch=', 'tune=', 'branch-protection=', 'harden-sls=', 'function-return=', 'indirect-branch', 'retpoline', 'speculative-load-hardening',
  'stack-protector-guard', 'shstk', '(?:no-)?red-zone', '(?:no-)?omit-leaf-frame-pointer', 'lvi-',
].join('|')}))`);
const READ_BY_THE_LINK = [
  '-Wl,', '-Ofast', '-gz', '-gcc', '-fuse-', '-flto', '-fthinlto', '-ffat-lto', '-fsanitize',
  '-fprofile', '-fcs-profile', '-fcreate-profile', '-fcoverage', '-forder-file', '-fmemory-profile', '-fxray', '-fopenmp', '-fopenacc', '-fgnu-tm',
  '-fsplit-stack', '-ffast-math', '-funsafe-math', '-fhardened', '-fwhole-program', '-fveclib', '-fexperimental-library', '-foffload', '-fplugin',
  '-fpass-plugin', '-frtlib', '-fms-runtime', '-fapple-link', '-fobjc-link', '-fhelp', '-fversion', '-ftarget-help', '-framework', '-filelist',
  '-force_', '-flat_',
];
const readByTheLink = (stem, any) => [stem, stem.replace(/^-fno-/, '-f')]
  .some((s) => READ_BY_THE_LINK.some((f) => s.startsWith(f) || (any && f.startsWith(s))));
const LINK_ONLY = /^(?:-(?:Wl,|Xlinker |z|l|L|T|pie|no-pie|static|shared|rdynamic|rpath|fuse-ld=|nostartfiles|nodefaultlibs|nolibc)|--ld-path=)/;

// Of the options that end a line before its link, the ones a build uses.
const STOPS_BEFORE_THE_LINK = new Set(['-c', '-S', '-E', '-M', '-MM', '-fsyntax-only', '--precompile', '--analyze', '-emit-ast']);

/**
 * Which steps the line runs. "It compiles nothing" is said only when the commands
 * the compiler lists for the line run no optimiser (`noPipeline`, from the plugin
 * check) and the line names nothing to compile either: an assembler file runs no
 * optimiser, and a source can come from CCC_OVERRIDE_OPTIONS or from a config file.
 * `fast` is whether it carries `-Ofast`, which a link reads and any other -O undoes.
 */
function stepsOf({ normalised, line, override, namesConfig, noPipeline, idle }) {
  if (idle) return { compiles: false, links: false, idle, fast: false };
  if (override.opaque) return { compiles: true, links: true, idle, fast: false };
  const plain = line.options.filter((o) => o.plain && !o.elsewhere);
  const links = !plain.some((o) => STOPS_BEFORE_THE_LINK.has(o.text));
  const edited = normalise([...override.prepend, ...normalised.argv, ...override.append]);
  const compiles = !links || noPipeline === null || namesConfig || edited.sources.length > 0
    || plain.some((o) => /^-x(?!none$)/.test(o.text));
  return { compiles, links, idle, fast: plain.some((o) => o.text === '-Ofast') };
}

/** Why a required flag is not owed by a line that runs these steps, or null when it is. */
function whyNotOwed(steps, { options }, pattern) {
  if (steps.idle) return 'the line compiles and links nothing';
  const why = ({ text, plain }) => {
    const stem = text.replace(/\*$/, '');
    if (!steps.compiles && COMPILE_ONLY.test(stem) && !readByTheLink(stem, stem !== text) && !(steps.fast && stem.startsWith('-O'))) {
      return 'the line compiles nothing, and only a compile reads this flag';
    }
    return !steps.links && plain && LINK_ONLY.test(stem) ? 'the line links nothing, and only a link reads this flag' : null;
  };
  // A pattern that names several is owed where one of them is.
  const reasons = options.length > 0 ? options.map(why) : [why({ text: pattern, plain: true })];
  return reasons.includes(null) ? null : reasons[0];
}

/** Of a program that takes its options as `/D`, its name. clang goes by that name, unless the line has --driver-mode. */
const spellsLikeCl = (program) => /^(?:.*-)?(?:cl|dxc)(?:-[\d.]+)?(?:\.exe)?$/.exec(program.replace(/^.*[\\/]/, ''))?.[0];
// A line break before the `=` ends the directive that clang makes of the option, and
// what follows is source text: `-D$'X\n#define Y'` defines both (measured, clang-18).
const HOLDS_SOURCE = /^-(?:D[^=]*|U[^]*)[\n\r]/;

/**
 * @param {ReturnType<import('./cmdline.mjs').normalise>} normalised
 * @param {object} policy
 * @param {object} [env]
 * @param {{noPipeline?: string|null, idle?: boolean, compiler?: string, opens?: (name: string) => boolean}} [observed]
 *   What the plugin check read from the compiler: why no pass pipeline runs on this
 *   line, and whether the line builds nothing at all. Without it every flag is owed.
 *   `compiler` is the program that runs. `opens` says whether an `@name` names a file
 *   for the tool that gets it; every tool leaves the word alone where it does not.
 * @returns {{findings: object[], complete: boolean, reasons: string[], links: boolean, detail: object}}
 *   `reasons` says why `complete` is false. `links` is whether the line runs a linker.
 */
export function checkFlags(normalised, policy, env = {}, { noPipeline = null, idle = false, compiler = '', opens = () => true } = {}) {
  const findings = [];
  const flags = policy.flags ?? {};
  const where = { kind: 'invocation', path: normalised.sources[0] ?? null, unit: null, pass: null };

  // The command line clang compiles is argv edited by CCC_OVERRIDE_OPTIONS, so
  // that is the command line the policy is about. Reading argv alone leaves a
  // route by which every check here answers about a build that did not happen.
  const override = parseOverrideEnv(env.CCC_OVERRIDE_OPTIONS);
  const envTokens = [...override.prepend, ...override.append];
  const space = envTokens.length > 0 ? [...normalised.matchSpace, ...envTokens] : normalised.matchSpace;
  const levels = (tokens) => tokens.map(optLevel).filter((l) => l !== null);
  const envOptLevels = levels(envTokens);
  const line = readLine(normalised, env);
  const reasons = [];

  if (override.opaque) {
    reasons.push('CCC_OVERRIDE_OPTIONS rewrites or removes arguments, and that edit is not replayed');
    findings.push(makeFinding({
      id: CFG.COMMAND_LINE_UNRECOVERABLE,
      // Low on purpose, and the exit code does not come from here. This is not
      // "we found a violation" — it is "we cannot tell", which is exit 3, and
      // `complete: false` below is what produces it. Filing it at a severity
      // that trips the failure threshold would report an unread command line as
      // a finding about the build, which is a different and untrue sentence.
      severity: 'low',
      title: 'The command line was edited from the environment in a way this check cannot replay',
      detail: 'CCC_OVERRIDE_OPTIONS carries a rewrite or delete operator, so the tokens clang '
        + 'actually compiled cannot be recovered without replaying its own edit. The flag checks '
        + 'below are reported as incomplete rather than as having passed.',
      where,
    }));
  }

  // A config file adds options in front of the ones here, and a flag in one is as
  // real as a flag on the line. Only a policy that asks about flags is told so.
  const constrains = (key) => Array.isArray(flags[key]) && flags[key].length > 0;
  const namesConfig = normalised.configFile === true
    || line.options.some((o) => /^--config(?:=|-(?:user|system)-dir=)/.test(o.text));
  const configUnread = namesConfig && (constrains('required') || constrains('forbidden')
    || (constrains('optLevels') && normalised.optLevels.length === 0 && envOptLevels.length === 0));
  if (configUnread) {
    reasons.push('the command line names a config file, and the options in it are not read');
    findings.push(makeFinding({
      id: CFG.COMMAND_LINE_UNRECOVERABLE,
      severity: 'low',
      title: 'The command line names a config file whose options this check does not read',
      detail: 'The compiler puts the options of a `--config` file in front of the ones on the command line. '
        + 'The flag checks below read the command line alone, so they are reported as incomplete.',
      where,
    }));
  }

  const steps = stepsOf({ normalised, line, override, namesConfig, noPipeline, idle });

  // What else on the line can hold a flag that this check does not read.
  const required = (flags.required ?? []).map((pattern) => ({ pattern, asked: readPattern(pattern) }));
  const forbidden = (flags.forbidden ?? []).map((pattern) => ({ pattern, asked: readPattern(pattern) }));
  const patterns = [...required, ...forbidden];
  const unread = [];
  if (patterns.length > 0 && !idle) {
    const asksTheLinker = (p) => p.asked.linker !== null;
    const files = [
      ...(steps.compiles && !patterns.every(asksTheLinker) ? line.files : []),
      ...(steps.links && patterns.some(asksTheLinker) ? line.linkerFiles : []),
    ].filter((f) => opens(f.slice(1)));
    for (const f of new Set(files)) unread.push(`\`${f.replace(/^@.*[\\/]/, '@')}\` is a file of options that is handed on unopened, and what it holds is not read`);
    const modes = line.options.filter((o) => o.text.startsWith('--driver-mode=')).map((o) => o.text);
    const mode = modes.find((m) => !/=(?:gcc|g\+\+|cpp)$/.test(m)) ?? (modes.length === 0 ? spellsLikeCl(compiler) : undefined);
    if (mode) unread.push(`\`${mode}\` changes how options are spelled, and that spelling is not read`);
    if (steps.compiles && patterns.some((p) => /^-[DU]/.test(p.asked.options[0]?.text)) && line.options.some((o) => HOLDS_SOURCE.test(o.text))) {
      unread.push('a -D or -U on the line holds a line break, and what stands behind it is source text that is not read');
    }
  }
  for (const { pattern, asked } of forbidden) {
    if (asked.several) unread.push(`flags.forbidden \`${pattern}\` names more than one option, so no option of a command line can match it; list them one by one`);
  }

  // ── patterns the compiler reads in order, not by presence ────────────────
  // ./configured.mjs reads the stack-protector family and the sanitizer set
  // the way the compiler does: in order, last one winning. A required pattern
  // in either family is satisfied by the EFFECTIVE configuration, so
  // `-fstack-protector-strong -fno-stack-protector` no longer satisfies a
  // policy that requires `-fstack-protector-strong`, and
  // `-fsanitize=address,undefined` now satisfies one that requires
  // `-fsanitize=address`. A forbidden pattern keeps presence semantics -- the
  // token was written, whether or not a later one cancelled it -- but a
  // `-fsanitize=<names>` pattern now matches inside a comma list, where the
  // exact-token rule used to miss `-fsanitize=address,undefined` against a
  // policy forbidding `-fsanitize=undefined`.
  //
  // `detail.configured` is added only when the policy asks one of these
  // questions, so a policy that does not produces the record it produced
  // before -- same keys, same canonical text, same digest (see run.mjs on
  // the fallback key for why that matters).
  const configured = readConfigured(normalised, env);
  const decisions = [];
  const undecided = [];
  let configuredAsked = false;

  const requiredResults = [];
  for (const { pattern, asked } of required) {
    // On the entry of a flag that is missing and not owed, and on no other.
    const why = whyNotOwed(steps, asked, pattern);
    const spared = why === null ? {} : { owed: false, why };
    if (isStackProtectorPattern(pattern, tokenMatches)) {
      configuredAsked = true;
      const sp = configured.stackProtector;
      if (sp.opaque) {
        requiredResults.push({ pattern, present: null, ...spared });
        if (why === null) undecided.push(`flags.required \`${pattern}\`: ${sp.opaque}`);
        decisions.push({ pattern, polarity: 'required', family: 'stack-protector', rule: 'last token of the family', decided: false, why: sp.opaque });
        continue;
      }
      const eff = sp.decidedBy ? sp.decidedBy.token : null;
      const ok = eff !== null && tokenMatches(eff, pattern);
      requiredResults.push({ pattern, present: ok, ...(ok ? {} : spared) });
      decisions.push({ pattern, polarity: 'required', family: 'stack-protector', rule: 'last token of the family', decided: true, effective: eff, overridden: sp.overridden });
      if (!ok && why === null) {
        const written = sp.mentions.find((t) => tokenMatches(t, pattern));
        findings.push(makeFinding({
          id: CFG.REQUIRED_FLAG_MISSING,
          severity: 'high',
          title: 'A flag the policy requires is not in effect on the normalised command line',
          detail: written
            ? `flags.required lists \`${pattern}\`; the line has \`${written}\`, but a later \`${eff}\` replaces it, and the compiler takes the last stack-protector flag.`
            : `flags.required lists \`${pattern}\`; no stack-protector flag on the line matches it` + (eff ? ` (the effective one is \`${eff}\`).` : '.'),
          where,
        }));
      }
      continue;
    }
    const sanNames = sanitizerPatternNames(pattern);
    if (sanNames) {
      configuredAsked = true;
      const san = configured.sanitizers;
      if (san.opaque) {
        requiredResults.push({ pattern, present: null, ...spared });
        if (why === null) undecided.push(`flags.required \`${pattern}\`: ${san.opaque}`);
        decisions.push({ pattern, polarity: 'required', family: 'sanitizer', rule: 'set after every -fsanitize= / -fno-sanitize=', decided: false, why: san.opaque });
        continue;
      }
      const missing = sanNames.filter((n) => !san.effective.includes(n));
      requiredResults.push({ pattern, present: missing.length === 0, ...(missing.length === 0 ? {} : spared) });
      decisions.push({ pattern, polarity: 'required', family: 'sanitizer', rule: 'set after every -fsanitize= / -fno-sanitize=', decided: true, effective: san.effective, exclusions: san.exclusions, missing });
      if (missing.length && why === null) {
        const removed = missing.filter((n) => san.everEnabled[n]);
        findings.push(makeFinding({
          id: CFG.REQUIRED_FLAG_MISSING,
          severity: 'high',
          title: 'A sanitizer the policy requires is not in effect on the normalised command line',
          detail: `flags.required lists \`${pattern}\`; the effective sanitizer set is [${san.effective.join(', ')}]` +
            (removed.length ? `, and ${removed.join(', ')} was enabled by \`${san.everEnabled[removed[0]]}\` and removed by a later -fno-sanitize=.` : '.'),
          where,
        }));
      }
      continue;
    }
    // A macro is what the last -D or -U of its name makes it. For any other flag
    // the driver itself has to read it: what `-Wp,-O2` does depends on the compiler.
    const macros = (asked.macros ?? []).map((m) => {
      const events = macroEvents(line, m.name).filter((o) => !o.elsewhere);
      const last = events[events.length - 1];
      return { said: events.find((o) => sameMacro(o.macro, m)), last, met: last !== undefined && sameMacro(last.macro, m) };
    });
    const undone = macros.find((m) => !m.met && m.said);
    const present = asked.macros ? macros.every((m) => m.met)
      : firstMatch(space, pattern) !== null || otherSpelling({ ...line, options: line.options.filter((o) => o.plain && !o.elsewhere) }, asked) !== null;
    requiredResults.push({ pattern, present, ...(present ? {} : spared) });
    if (!present && why === null) {
      findings.push(makeFinding({
        id: CFG.REQUIRED_FLAG_MISSING,
        severity: 'high',
        title: undone ? 'A flag the policy requires is not in effect on the normalised command line'
          : 'A flag the policy requires is not in the normalised command line',
        detail: `flags.required lists \`${pattern}\`; ${undone
          ? `the line has \`${undone.said.written}\`, but \`${undone.last.written}\` is read after it and replaces it.`
          : 'no token in the normalised command line matches it.'}`,
        where,
      }));
    }
  }

  const forbiddenResults = [];
  for (const { pattern, asked } of forbidden) {
    const sanNames = sanitizerPatternNames(pattern);
    if (sanNames) {
      configuredAsked = true;
      // Presence, list-aware, including what reaches cc1 through -Xclang (it
      // instruments there -- measured).
      const lists = [...space, ...line.options.map((o) => o.text)].filter((t) => t.startsWith('-fsanitize='));
      const hit = lists.find((t) => t.slice('-fsanitize='.length).split(',').some((n) => sanNames.includes(n.trim()))) ?? null;
      forbiddenResults.push({ pattern, present: hit !== null, token: hit });
      decisions.push({ pattern, polarity: 'forbidden', family: 'sanitizer', rule: 'any -fsanitize= list naming it', decided: true, token: hit, effective: configured.sanitizers.effective });
      if (hit !== null) {
        const viaCc1 = normalised.cc1Tokens.includes(hit);
        findings.push(makeFinding({
          id: CFG.FORBIDDEN_FLAG,
          severity: 'high',
          title: 'The command line carries a flag the policy forbids',
          detail: `flags.forbidden lists \`${pattern}\`; the command line has \`${hit}\`${viaCc1 ? ' (reached through -Xclang)' : ''}.`,
          where,
        }));
      }
      continue;
    }
    if (isStackProtectorPattern(pattern, tokenMatches)) {
      configuredAsked = true;
      const sp = configured.stackProtector;
      const written = sp.mentions.find((t) => tokenMatches(t, pattern)) ?? null;
      decisions.push({ pattern, polarity: 'forbidden', family: 'stack-protector', rule: 'presence', decided: true, token: written, effective: sp.decidedBy ? sp.decidedBy.token : null });
    }
    const token = firstMatch(space, pattern);
    const other = token === null ? otherSpelling(line, asked) : null;
    const hit = token ?? other?.written ?? null;
    forbiddenResults.push({ pattern, present: hit !== null, token: hit });
    if (hit !== null) {
      const viaCc1 = normalised.cc1Tokens.includes(hit);
      const viaLinker = normalised.linkerTokens.includes(hit);
      const route = other ? `, which ${asked.macros ? asked.macros.map((m) => `${m.defines ? 'defines' : 'undefines'} ${m.name}`).join(' and ') : 'is the same option in another spelling'}${other.fromEnv ? ' (from CCC_OVERRIDE_OPTIONS)' : ''}`
        : viaCc1 ? ' (reached through -Xclang)' : viaLinker ? ' (reached through -Wl,/-Xlinker)' : '';
      findings.push(makeFinding({
        id: CFG.FORBIDDEN_FLAG,
        severity: 'high',
        title: 'The command line carries a flag the policy forbids',
        detail: `flags.forbidden lists \`${pattern}\`; the command line has \`${hit}\`${route}.`,
        where,
      }));
    }
  }

  // Optimisation level. An empty `optLevels` means the policy did not
  // constrain it; a non-empty one means the properties in this policy were
  // observed at those levels and nowhere else.
  const optLevelResult = { configured: Array.isArray(flags.optLevels) && flags.optLevels.length > 0, effective: null, allowed: flags.optLevels ?? [] };

  // Order matters and is not the order the tokens were written in: `^X`
  // prepends, argv sits in the middle, `+X` appends, and clang takes the last
  // `-O` in that assembled line. An appended `-O0` therefore beats an argv
  // `-O2`, which is exactly the case that made this necessary.
  const orderedLevels = [
    ...levels(override.prepend),
    ...normalised.optLevels,
    ...levels(override.append),
  ];
  optLevelResult.fromEnvironment = envOptLevels.length > 0;

  if (optLevelResult.configured) {
    // clang takes the last -O on the line; no -O at all is -O0.
    const effective = orderedLevels.length > 0 ? orderedLevels[orderedLevels.length - 1] : '-O0';
    optLevelResult.effective = effective;
    if (!flags.optLevels.includes(effective) && !steps.compiles && !steps.fast) {
      Object.assign(optLevelResult, { owed: false, why: steps.idle ? 'the line compiles and links nothing' : 'the line compiles nothing' });
    } else if (!flags.optLevels.includes(effective)) {
      findings.push(makeFinding({
        id: CFG.OPT_LEVEL_NOT_EVALUATED,
        severity: 'medium',
        title: 'Compiled at an optimisation level this policy has not been evaluated at',
        detail: `effective level is ${effective}; flags.optLevels is [${flags.optLevels.join(', ')}]. `
          + 'A property observed to survive one level has not been observed to survive another.',
        where,
      }));
    }
  } else if (orderedLevels.length > 0) {
    optLevelResult.effective = orderedLevels[orderedLevels.length - 1];
  } else {
    optLevelResult.effective = '-O0';
  }

  // ── the linker, against policy.link.allowedLinkers, on a link line ────────
  // The link wrapper already compares the linker it observes; this is the
  // same question asked of the compiler driver's line, because the driver is
  // where -fuse-ld= is written. A link line that names no linker cannot be
  // compared: the default linker is how the compiler was built, not a token.
  let linkerResult = null;
  const allowedLinkers = policy.link?.allowedLinkers;
  if (Array.isArray(allowedLinkers) && steps.links) {
    configuredAsked = true;
    const l = configured.linker;
    const allowed = allowedLinkers.map(canonicalLinker);
    const shown = recordable(configured).linker;
    linkerResult = { allowed: allowedLinkers, named: shown.named, linker: l.linker, decidedBy: shown.decidedBy, decided: false, permitted: null };
    if (l.opaque) {
      undecided.push(`policy.link.allowedLinkers: ${l.opaque}`);
      linkerResult.why = l.opaque;
    } else if (l.named === null) {
      undecided.push('policy.link.allowedLinkers: this link line names no linker (no -fuse-ld=, no --ld-path=), ' +
        'so the compiler\'s built-in default runs, and that is not on the line to compare.');
      linkerResult.why = 'no linker named';
    } else {
      const ok = allowedLinkers.includes(l.named) || allowed.includes(l.linker);
      linkerResult.decided = true;
      linkerResult.permitted = ok;
      if (!ok) {
        findings.push(makeFinding({
          id: CFG.LINKER_NOT_ALLOWED,
          severity: 'high',
          title: 'The link line selects a linker the policy does not allow',
          detail: `\`${shown.decidedBy.token}\` selects ${l.linker}; policy.link.allowedLinkers is [${allowedLinkers.join(', ')}] (${l.decidedBy.rule}).`,
          where,
        }));
      }
    }
  }

  const detail = {
    required: requiredResults,
    forbidden: forbiddenResults,
    optLevel: optLevelResult,
    environmentOverride: {
      present: override.present,
      recoverable: !override.opaque,
      prepended: override.prepend,
      appended: override.append,
    },
  };
  if (configuredAsked || unread.length > 0) {
    // Both verifiers of the record count what stands in `undecided`.
    undecided.push(...unread);
    detail.configured = {
      readings: recordable(configured),
      decisions,
      undecided,
      ...(linkerResult ? { linker: linkerResult } : {}),
    };
  }

  reasons.push(...undecided);
  return {
    findings,
    // False when the command line could not be recovered or holds something that is
    // not read and may answer the question, or when a pattern in the
    // stack-protector / sanitizer families, or the linker, could not be placed in
    // order. The caller turns this into exit 3, because "the
    // forbidden flag was not there" and "we could not tell whether it was
    // there" are different sentences and only one of them is a pass.
    complete: reasons.length === 0,
    reasons,
    links: steps.links,
    detail,
  };
}
