// Did the run observe the subject at all?
//
// The observer is configured by name. `OBS_TARGET_FN=handle_requestX` is a
// perfectly valid configuration of a subject that does not exist, and the log it
// produces is not empty and not obviously wrong: the control is PRESENT, the
// summary is well formed, STATS counts hundreds of passes, and the compiler
// exits 0 with nothing on stderr. Two of the observer's silent failures are
// already fenced -- the wrong plugin writes no log, and a missing environment
// variable prints `refusing to install` -- and neither fence touches this one,
// because the run looks healthy from every angle except the one nobody was
// checking: the subject's rows are simply not there, and "no rows" is what a
// subject whose property was never observed and a subject that was erased
// before the first boundary both look like.
//
// The plugin now records the fact per module (`SUBJECTRES`, History.cpp). It
// deliberately does not draw the conclusion, and this file is why. In a
// whole-project build the plugin is loaded once per translation unit; a subject
// defined in one file is legitimately absent from every other, so
// `not-in-module` is the normal reading for most logs of a healthy run. The
// question that has an answer is about the run, not the module:
//
//     did ANY module in this run resolve the name?
//
// That is a claim about a set of logs, so it is made here, where the set exists.
//
// Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).

/** The record type the plugin writes. */
export const RECORD = 'SUBJECTRES';

/**
 * The four words the plugin may write in the resolution column.
 *
 * None of them is one of the six property states (PRESENT, ABSENT, LOST,
 * REINTRODUCED, NOT_APPLICABLE, NOT_OBSERVED) or one of the three unit fates
 * (LIVE, BODY_REMOVED, ERASED). They answer a different question -- whether the
 * configured name had a referent in this module -- and a word shared between two
 * questions is a word that can no longer answer either.
 */
export const RESOLUTIONS = Object.freeze({
  /** A definition of that lineage is in the module. The only good answer. */
  RESOLVED: 'resolved',
  /** The name is in the module, but only as a declaration: nothing to count. */
  DECLARATION_ONLY: 'declaration-only',
  /** No function of that lineage in this module. Innocent on its own. */
  NOT_IN_MODULE: 'not-in-module',
  /** No module was ever walked, so the question was never put. */
  NOT_SCANNED: 'not-scanned',
});

const KNOWN = new Set(Object.values(RESOLUTIONS));

export const ROLES = Object.freeze(['subject', 'control']);

/**
 * The two opt-in roles (History.h note 4b). The plugin writes one SUBJECTRES row
 * per module for each global named in OBS_EFFECT_POINTERS and one for the
 * OBS_EFFECT_ASM pattern, and only when those variables are set.
 *
 * They are judged whenever a run's logs carry them, because a misspelt effect
 * name is the same lie as a misspelt subject: nothing is counted, subject and
 * control both read ABSENT, and nothing else in the log says the vocabulary
 * itself had no referent. Unlike `subject` and `control`, a role here can carry
 * several names (OBS_EFFECT_POINTERS is a list), and EVERY name must resolve
 * somewhere in the run: a list in which one entry is a typo would otherwise pass
 * on the strength of the others while counting nothing through the typo.
 */
export const EFFECT_ROLES = Object.freeze(['effect-pointer', 'effect-asm']);

/** What `resolved` means for each opt-in role, for the reason strings. */
const EFFECT_MEANING = Object.freeze({
  'effect-pointer': { noun: 'effect pointer', found: 'named a global variable', variable: 'OBS_EFFECT_POINTERS' },
  'effect-asm': { noun: 'effect asm pattern', found: 'matched an inline asm statement', variable: 'OBS_EFFECT_ASM' },
});

/**
 * Verdict statuses. `ok` is the only passing one; the rest are split into
 * "the run is broken" and "the run cannot be judged from what is here", because
 * a harness that collapses those two has re-invented the failure this file
 * exists to end.
 */
export const STATUS = Object.freeze({
  OK: 'ok',
  UNRESOLVED: 'unresolved',
  DECLARATION_ONLY: 'declaration-only',
  INCONSISTENT_NAME: 'inconsistent-name',
  UNKNOWN_WORD: 'unknown-word',
  NOT_SCANNED: 'not-scanned',
  NO_RECORD: 'no-record',
  NO_LOGS: 'no-logs',
});

/** Statuses that mean "this run is broken". */
const BROKEN = new Set([
  STATUS.UNRESOLVED, STATUS.DECLARATION_ONLY, STATUS.INCONSISTENT_NAME,
  STATUS.UNKNOWN_WORD,
]);

/**
 * Read the SUBJECTRES records out of one log.
 *
 * Every other record type is ignored rather than rejected: this reads a log
 * written by a plugin that may be newer than this file, and a reader that fails
 * on a record it does not know turns every future addition into a broken tool.
 *
 * `hasRecord` is reported separately from `records.length` so that "this log
 * predates the check" is distinguishable from "this log has the check and it
 * said nothing" -- which cannot happen today, and would be a plugin bug worth
 * seeing rather than reading as an absence.
 *
 * @param {string} text  contents of an OBS_OUT log (the main one; the
 *   `.summary.tsv` side file deliberately does not carry these records)
 * @param {string} [source]  where the text came from, for the reason strings
 */
export function parseResolutionRecords(text, source = '<text>') {
  const records = [];
  let nonEmptyLines = 0;
  for (const raw of String(text).split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!line) continue;
    nonEmptyLines++;
    const f = line.split('\t');
    if (f[0] !== RECORD) continue;
    records.push({
      source,
      seq: Number(f[1]),
      moduleId: f[2] ?? '',
      role: f[3] ?? '',
      name: f[4] ?? '',
      resolution: f[5] ?? '',
    });
  }
  return { source, records, nonEmptyLines, hasRecord: records.length > 0 };
}

function roleVerdict(role, records) {
  const mine = records.filter((r) => r.role === role);
  const counts = Object.create(null);
  const resolvedIn = [];
  const names = [];
  const unknown = [];
  for (const r of mine) {
    counts[r.resolution] = (counts[r.resolution] ?? 0) + 1;
    if (!names.includes(r.name)) names.push(r.name);
    if (!KNOWN.has(r.resolution)) unknown.push(r);
    if (r.resolution === RESOLUTIONS.RESOLVED) resolvedIn.push(r.moduleId);
  }

  const base = { role, names, name: names.length === 1 ? names[0] : null, counts, resolvedIn, records: mine };
  const fail = (status, reason) => ({ ...base, ok: false, status, reason });

  if (mine.length === 0) {
    return fail(STATUS.NO_RECORD, `no ${RECORD} record names the ${role}: nothing here says whether the ${role} name had a referent`);
  }
  // Checked before the good news. A run whose logs disagree about which name
  // was configured is not one run, and "some module resolved something" is not
  // a statement about the subject anybody asked for.
  if (names.length > 1) {
    return fail(
      STATUS.INCONSISTENT_NAME,
      `the logs disagree about the ${role} name (${names.map((n) => `'${n}'`).join(', ')}): `
      + 'these are not observations of one run, so no aggregate over them means anything',
    );
  }
  if (unknown.length > 0) {
    const words = [...new Set(unknown.map((r) => r.resolution))].map((w) => `'${w}'`).join(', ');
    return fail(
      STATUS.UNKNOWN_WORD,
      `the ${role} resolution column holds ${words}, which this checker does not know. `
      + 'Refusing rather than guessing: a word invented by a newer plugin might mean the '
      + 'opposite of what a permissive reading would assume',
    );
  }
  if (resolvedIn.length > 0) {
    return { ...base, ok: true, status: STATUS.OK,
      reason: `the ${role} '${base.name}' resolved to a defined function in ${resolvedIn.length} of ${mine.length} module(s)` };
  }
  if (counts[RESOLUTIONS.DECLARATION_ONLY] > 0) {
    return fail(
      STATUS.DECLARATION_ONLY,
      `the ${role} '${base.name}' appears in ${counts[RESOLUTIONS.DECLARATION_ONLY]} module(s) only as a declaration `
      + 'and is defined in none of them, so there was never a body to count anything in',
    );
  }
  if (counts[RESOLUTIONS.NOT_IN_MODULE] > 0) {
    return fail(
      STATUS.UNRESOLVED,
      `the ${role} '${base.name}' resolved in none of the ${mine.length} module(s) this run walked. `
      + `Either the name is wrong, or the plugin was never loaded for the translation unit that defines it. `
      + `Nothing in this run is an observation of the ${role}`,
    );
  }
  return fail(
    STATUS.NOT_SCANNED,
    `no module boundary was reached in this run, so whether the ${role} '${base.name}' resolves `
    + 'was never determined. This is not a report that it is missing; it is a report that nobody asked',
  );
}

/** One name of an opt-in role, over the whole run. */
function effectNameVerdict(role, name, mine) {
  const m = EFFECT_MEANING[role];
  const counts = Object.create(null);
  const resolvedIn = [];
  const unknown = [];
  for (const r of mine) {
    counts[r.resolution] = (counts[r.resolution] ?? 0) + 1;
    if (!KNOWN.has(r.resolution)) unknown.push(r);
    if (r.resolution === RESOLUTIONS.RESOLVED) resolvedIn.push(r.moduleId);
  }
  const base = { name, counts, resolvedIn };
  const fail = (status, reason) => ({ ...base, ok: false, status, reason });
  if (unknown.length > 0) {
    const words = [...new Set(unknown.map((r) => r.resolution))].map((w) => `'${w}'`).join(', ');
    return fail(STATUS.UNKNOWN_WORD,
      `the ${m.noun} '${name}' has resolution ${words}, which this checker does not know; refusing rather than guessing`);
  }
  if (resolvedIn.length > 0) {
    return { ...base, ok: true, status: STATUS.OK,
      reason: `the ${m.noun} '${name}' ${m.found} in ${resolvedIn.length} of ${mine.length} module(s)` };
  }
  // The plugin never writes declaration-only for these roles; if one ever
  // arrives it is refused in the same words as for a function name.
  if (counts[RESOLUTIONS.DECLARATION_ONLY] > 0) {
    return fail(STATUS.DECLARATION_ONLY,
      `the ${m.noun} '${name}' was recorded as declaration-only, which the plugin does not write for ${role}`);
  }
  if (counts[RESOLUTIONS.NOT_IN_MODULE] > 0) {
    return fail(STATUS.UNRESOLVED,
      `the ${m.noun} '${name}' (${m.variable}) ${m.found} in none of the ${mine.length} module(s) this run walked. `
      + 'Either it is misspelt, or the plugin never saw the translation unit that holds it. Nothing was ever '
      + `counted through it, so an ABSENT subject or control in this run is not evidence about the effect`);
  }
  return fail(STATUS.NOT_SCANNED,
    `no module boundary was reached, so whether the ${m.noun} '${name}' has a referent was never determined`);
}

/**
 * An opt-in role over the run: the configured names must agree across logs,
 * and every one of them must resolve in at least one module.
 */
function effectRoleVerdict(role, parsed) {
  const m = EFFECT_MEANING[role];
  const mine = parsed.flatMap((p) => p.records.filter((r) => r.role === role));
  const names = [];
  for (const r of mine) if (!names.includes(r.name)) names.push(r.name);
  const counts = Object.create(null);
  for (const r of mine) counts[r.resolution] = (counts[r.resolution] ?? 0) + 1;
  const base = {
    role, names, name: names.length === 1 ? names[0] : null, counts,
    resolvedIn: [...new Set(mine.filter((r) => r.resolution === RESOLUTIONS.RESOLVED).map((r) => r.moduleId))],
    records: mine,
  };

  // Every log that answered the resolution question at all must have been
  // configured with the same list. A log with SUBJECTRES rows for the subject
  // and none for this role came from a run without the opt-in (or from a plugin
  // older than it), and averaging it in would let a typo hide behind a log that
  // never asked.
  const perLog = parsed.filter((p) => p.hasRecord).map((p) => ({
    source: p.source,
    names: [...new Set(p.records.filter((r) => r.role === role).map((r) => r.name))].sort(),
  }));
  const shapes = [...new Set(perLog.map((l) => JSON.stringify(l.names)))];
  if (shapes.length > 1) {
    const listed = perLog.map((l) => `${l.source}: [${l.names.map((n) => `'${n}'`).join(', ')}]`).join('; ');
    return { ...base, perName: {}, ok: false, status: STATUS.INCONSISTENT_NAME,
      reason: `the logs disagree about which ${m.noun}s (${m.variable}) were configured (${listed}): `
        + 'these are not observations of one run' };
  }

  const perName = {};
  for (const n of names) perName[n] = effectNameVerdict(role, n, mine.filter((r) => r.name === n));
  const failed = Object.values(perName).filter((v) => !v.ok);
  if (failed.length === 0) {
    return { ...base, perName, ok: true, status: STATUS.OK,
      reason: Object.values(perName).map((v) => v.reason).join('; ') };
  }
  const lead = failed.find((v) => BROKEN.has(v.status)) ?? failed[0];
  return { ...base, perName, ok: false, status: lead.status,
    reason: failed.map((v) => v.reason).join('; ') };
}

/**
 * The run-level verdict, over every log the run produced.
 *
 * @param {{source?: string, text: string}[]} logs  one entry per OBS_OUT log
 * @param {{roles?: string[]}} [opts]  which roles must resolve. By default both
 *   `subject` and `control` -- because a control that resolves nowhere breaks
 *   the measurement exactly as completely as a subject that does, and the
 *   existing "the control held" invariant is the one that cannot notice it --
 *   plus every opt-in effect role whose rows appear in the logs. Name roles
 *   explicitly to judge fewer.
 */
export function aggregateResolution(logs, opts = {}) {
  const parsed = (logs ?? []).map((l) => parseResolutionRecords(l.text, l.source ?? '<text>'));
  const effectRolesSeen = EFFECT_ROLES.filter((role) => parsed.some((p) => p.records.some((r) => r.role === role)));
  const roles = opts.roles ?? [...ROLES, ...effectRolesSeen];
  const records = parsed.flatMap((p) => p.records);
  const moduleIds = [...new Set(records.map((r) => r.moduleId).filter((m) => m && m !== '-'))];

  const shell = {
    logsRead: parsed.length,
    logsWithRecord: parsed.filter((p) => p.hasRecord).length,
    modulesSeen: moduleIds.length,
    moduleIds,
    rolesJudged: [...roles],
    roles: {},
  };

  if (parsed.length === 0) {
    return { ...shell, ok: false, status: STATUS.NO_LOGS, judged: false,
      reason: 'no logs were given, so there is nothing to judge. An empty set of logs is not a clean run' };
  }
  if (records.length === 0) {
    return { ...shell, ok: false, status: STATUS.NO_RECORD, judged: false,
      reason: `none of the ${parsed.length} log(s) carries a ${RECORD} record. Either they were written by a `
        + 'plugin from before this check existed, or the plugin never installed. Whether the subject was '
        + 'observed cannot be decided from them, and it must not be assumed' };
  }

  for (const role of ROLES) shell.roles[role] = roleVerdict(role, records);
  // An effect role asked for by name and absent from every log is judged too,
  // and fails as no-record: asking for it is a claim that it was configured.
  for (const role of EFFECT_ROLES) {
    if (effectRolesSeen.includes(role)) shell.roles[role] = effectRoleVerdict(role, parsed);
    else if (roles.includes(role)) {
      shell.roles[role] = { role, names: [], name: null, counts: {}, resolvedIn: [], records: [], perName: {},
        ok: false, status: STATUS.NO_RECORD,
        reason: `no ${RECORD} record names an ${role}: nothing here says ${EFFECT_MEANING[role].variable} was configured` };
    }
  }

  const judged = roles.map((r) => shell.roles[r]);
  const failed = judged.filter((v) => !v.ok);
  if (failed.length === 0) {
    return { ...shell, ok: true, status: STATUS.OK, judged: true,
      reason: judged.map((v) => v.reason).join('; ') };
  }
  // The most decisive failure leads: a broken run outranks an unjudgeable one,
  // and the subject outranks the control.
  const lead = failed.find((v) => v.role === 'subject' && BROKEN.has(v.status))
    ?? failed.find((v) => BROKEN.has(v.status))
    ?? failed.find((v) => v.role === 'subject')
    ?? failed[0];
  return { ...shell, ok: false, status: lead.status, judged: BROKEN.has(lead.status),
    reason: failed.map((v) => v.reason).join('; ') };
}

/**
 * Exit code for a verdict, in the convention the observer's other checkers use:
 * 0 it holds, 2 it does not, 3 it could not be established. Three codes and not
 * two, because "the run is broken" and "this cannot be judged" call for
 * different things from whoever reads them -- and neither of them is 0.
 */
export function exitCodeFor(verdict) {
  if (verdict.ok) return 0;
  return BROKEN.has(verdict.status) ? 2 : 3;
}

/** A human-readable report; the CLI prints this. */
export function formatResolutionReport(verdict) {
  const lines = [];
  lines.push(`${verdict.ok ? 'PASS' : 'FAIL'}  subject-resolution  status=${verdict.status}`);
  lines.push(`  logs read      : ${verdict.logsRead} (${verdict.logsWithRecord} carrying ${RECORD})`);
  lines.push(`  modules walked : ${verdict.modulesSeen}`);
  for (const role of ROLES) {
    const v = verdict.roles[role];
    if (!v) continue;
    const counts = Object.entries(v.counts).map(([k, n]) => `${k}=${n}`).join(' ') || '(none)';
    const shown = v.name ?? (v.names.join('|') || '(none)');
    lines.push(`  ${role.padEnd(8)}: ${shown}  ${counts}`);
  }
  for (const role of EFFECT_ROLES) {
    const v = verdict.roles?.[role];
    if (!v) continue;
    const names = Object.keys(v.perName ?? {});
    if (names.length === 0) {
      lines.push(`  ${role}: (none)  ${v.status}`);
      continue;
    }
    for (const n of names) {
      const counts = Object.entries(v.perName[n].counts).map(([k, c]) => `${k}=${c}`).join(' ') || '(none)';
      lines.push(`  ${role}: ${n}  ${counts}`);
    }
  }
  lines.push(`  reason         : ${verdict.reason}`);
  return lines.join('\n');
}
