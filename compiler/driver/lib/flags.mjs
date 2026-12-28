// flags.required / flags.forbidden / flags.optLevels.
//
// Matching is deliberately narrow and written down, because a flag check whose
// matching rule is "whatever `includes` does" fails in both directions at once:
// `-O2` matches inside `-O2x`, and `-fstack-protector` does not match
// `-fstack-protector-strong`. Neither failure is visible in a green build.

import { CFG, makeFinding } from './findings.mjs';
import { optLevel, parseOverrideEnv } from './cmdline.mjs';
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
 * @param {ReturnType<import('./cmdline.mjs').normalise>} normalised
 * @param {object} policy
 * @returns {{findings: object[], detail: object}}
 */
export function checkFlags(normalised, policy, env = {}) {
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

  if (override.opaque) {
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
  const configUnread = normalised.configFile === true && (constrains('required') || constrains('forbidden')
    || (constrains('optLevels') && normalised.optLevels.length === 0 && envOptLevels.length === 0));
  if (configUnread) {
    findings.push(makeFinding({
      id: CFG.COMMAND_LINE_UNRECOVERABLE,
      severity: 'low',
      title: 'The command line names a config file whose options this check does not read',
      detail: 'The compiler puts the options of a `--config` file in front of the ones on the command line. '
        + 'The flag checks below read the command line alone, so they are reported as incomplete.',
      where,
    }));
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
  for (const pattern of flags.required ?? []) {
    if (isStackProtectorPattern(pattern, tokenMatches)) {
      configuredAsked = true;
      const sp = configured.stackProtector;
      if (sp.opaque) {
        requiredResults.push({ pattern, present: null });
        undecided.push(`flags.required \`${pattern}\`: ${sp.opaque}`);
        decisions.push({ pattern, polarity: 'required', family: 'stack-protector', rule: 'last token of the family', decided: false, why: sp.opaque });
        continue;
      }
      const eff = sp.decidedBy ? sp.decidedBy.token : null;
      const ok = eff !== null && tokenMatches(eff, pattern);
      requiredResults.push({ pattern, present: ok });
      decisions.push({ pattern, polarity: 'required', family: 'stack-protector', rule: 'last token of the family', decided: true, effective: eff, overridden: sp.overridden });
      if (!ok) {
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
        requiredResults.push({ pattern, present: null });
        undecided.push(`flags.required \`${pattern}\`: ${san.opaque}`);
        decisions.push({ pattern, polarity: 'required', family: 'sanitizer', rule: 'set after every -fsanitize= / -fno-sanitize=', decided: false, why: san.opaque });
        continue;
      }
      const missing = sanNames.filter((n) => !san.effective.includes(n));
      requiredResults.push({ pattern, present: missing.length === 0 });
      decisions.push({ pattern, polarity: 'required', family: 'sanitizer', rule: 'set after every -fsanitize= / -fno-sanitize=', decided: true, effective: san.effective, exclusions: san.exclusions, missing });
      if (missing.length) {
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
    const hit = firstMatch(space, pattern);
    requiredResults.push({ pattern, present: hit !== null });
    if (hit === null) {
      findings.push(makeFinding({
        id: CFG.REQUIRED_FLAG_MISSING,
        severity: 'high',
        title: 'A flag the policy requires is not in the normalised command line',
        detail: `flags.required lists \`${pattern}\`; no token in the normalised command line matches it.`,
        where,
      }));
    }
  }

  const forbiddenResults = [];
  for (const pattern of flags.forbidden ?? []) {
    const sanNames = sanitizerPatternNames(pattern);
    if (sanNames) {
      configuredAsked = true;
      // Presence, list-aware, including what reaches cc1 through -Xclang (it
      // instruments there -- measured).
      const lists = [...space.filter((t) => t.startsWith('-fsanitize='))];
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
    const hit = firstMatch(space, pattern);
    forbiddenResults.push({ pattern, present: hit !== null, token: hit });
    if (hit !== null) {
      const viaCc1 = normalised.cc1Tokens.includes(hit);
      const viaLinker = normalised.linkerTokens.includes(hit);
      const route = viaCc1 ? ' (reached through -Xclang)' : viaLinker ? ' (reached through -Wl,/-Xlinker)' : '';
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
    if (!flags.optLevels.includes(effective)) {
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
  if (Array.isArray(allowedLinkers) && normalised.action === 'link') {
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
  if (configuredAsked) {
    detail.configured = {
      readings: recordable(configured),
      decisions,
      undecided,
      ...(linkerResult ? { linker: linkerResult } : {}),
    };
  }

  return {
    findings,
    // False when the command line could not be recovered or names a config file
    // that may answer the question, or when a pattern in
    // the stack-protector / sanitizer families, or the linker, could not be
    // placed in order. The caller turns this into exit 3, because "the
    // forbidden flag was not there" and "we could not tell whether it was
    // there" are different sentences and only one of them is a pass.
    complete: !override.opaque && !configUnread && undecided.length === 0,
    detail,
  };
}
