/**
 * gcc's dead-store elimination taken out by name: everything about it that is
 * pure.
 *
 * `./gcc-disable-tree.mjs` is the channel that asks gcc's own dump walk which
 * GIMPLE pass to take out, and `../data/r2-fdisable-tree-gcc-13.json` is that
 * channel over the corpus: 0 of 407 data points brought the wipe back. That
 * candidate is "the position the walk names", and the walk never names `dse1`
 * -- on the hand-written fixture `dse1` rewrites the memset call to a copy of
 * its return value, the two units stay different until `cddce1` deletes the
 * copy, and the differential walk names `cddce1`. So the 0/407 said nothing
 * about taking dead-store elimination itself out. This file is that other
 * candidate: a FIXED set of passes, named in advance, not chosen by a walk.
 *
 * WHICH PASSES, AND HOW THAT WAS ESTABLISHED (gcc 13.3.0, 2026-12-11). gcc's
 * `-fdump-passes` lists seven passes whose name is `dse<n>` at -O1, -O2, -O3
 * and -Os: `tree-dse1` .. `tree-dse5` and `rtl-dse1`, `rtl-dse2`. Asked for
 * `-fdisable-tree-dse6` or `-fdisable-rtl-dse3` it refuses
 * (`cc1: error: unknown pass tree-dse6 specified in '-fdisable'`), so the set
 * is all of them. Each `-fdisable-<stage>-dse<n>` is announced on stderr
 * (`cc1: note: disable pass rtl-dse1 for functions in the range of ...`) and
 * `-fdump-passes` then prints it `ON (FORCED_OFF)`, and the pass writes no dump.
 *
 * WHY `-fdisable-*` AND NOT `-fno-tree-dse -fno-dse`. Under `-fdump-passes`
 * those two switch exactly the same seven passes OFF (`-fno-tree-dse` the five
 * tree ones, `-fno-dse` the two RTL ones), so as a pass set they are the same
 * candidate. They are not the same INSTRUMENT: they are option gates, gcc says
 * nothing on stderr when it honours them, and a gate it ignored would produce
 * the same exit code and the same silence. `-fdisable-*` is announced per pass,
 * and an unknown name is an error, so both of the channel's stderr controls --
 * (a) the disable is announced in both units, (b) a misspelled name fails the
 * build -- carry over unchanged, per stage. A third control is added here
 * because it is free: a disabled pass writes no dump, so a pass whose dump the
 * undisturbed build wrote must have none in the intervention build.
 * `tree-dse4` sits in a sub-pipeline that does not run on these files (no dump
 * in the undisturbed build), so for it only (a) applies; it is in the set
 * because gcc lists it and would run it on code that needs it.
 *
 * THE GATE, AND WHAT A POSITION IS HERE. `interventionVerdict` in
 * `./pin-families.mjs` decides, from the six fields the run records, and
 * nothing here second-guesses it. `positionsTried` is the number of passes the
 * reading took out -- every one announced in both units -- and 0 when the
 * reading did not intervene. The walk channel counts single-pass readings
 * instead, and calls its both-at-once reading "the reading the two-position
 * rule is actually about": the rule exists because taking ONE pass out can hand
 * the elimination to the next pass entitled to make it. A fixed set taken out
 * in one compile is that reading. So `-fdisable-tree-dse1` alone is one
 * position, and where the wipe stays gone the gate reads NOT_ENOUGH_EVIDENCE,
 * which is the rule doing its job; every DSE pass at once is seven, and there
 * the gate may read NEVER_CAME_BACK.
 *
 * Nothing here compiles, reads a file or has a top-level side effect.
 */
import { interventionVerdict } from './pin-families.mjs';
import {
  GCC_EXIT_REASONS, FATAL_WALK_STATUSES, fixtureControlHeld, misspell,
} from './gcc-disable-tree.mjs';

/** The dump-file stage letter `orderDumps` reads for each `-fdisable-` family. */
export const STAGE_LETTER = Object.freeze({ tree: 't', rtl: 'r' });

/**
 * Every dead-store elimination pass gcc 13.3 runs at -O1..-Os, in its order, as
 * `-fdump-passes` names them.
 */
export const GCC13_DSE_PASSES = Object.freeze([
  Object.freeze({ stage: 'tree', pass: 'dse1' }),
  Object.freeze({ stage: 'tree', pass: 'dse2' }),
  Object.freeze({ stage: 'tree', pass: 'dse3' }),
  Object.freeze({ stage: 'tree', pass: 'dse4' }),
  Object.freeze({ stage: 'tree', pass: 'dse5' }),
  Object.freeze({ stage: 'rtl', pass: 'dse1' }),
  Object.freeze({ stage: 'rtl', pass: 'dse2' }),
]);

/**
 * The two variants of the candidate, each a row of `../pin-families.json`.
 * `dse1` is the pass that deletes the call on the hand-written fixture; `every-dse`
 * is all seven, so that nothing entitled to make a dead-store elimination is
 * left to make it.
 */
export const VARIANTS = Object.freeze({
  dse1: Object.freeze({
    candidate: 'gcc/fdisable-tree-dse1',
    passes: Object.freeze([GCC13_DSE_PASSES[0]]),
  }),
  'every-dse': Object.freeze({
    candidate: 'gcc/fdisable-every-dse-pass',
    passes: GCC13_DSE_PASSES,
  }),
});

/** gcc's own spelling of a pass in its notes, errors and `-fdump-passes`: `tree-dse1`, `rtl-dse2`. */
export const passName = (p) => `${p.stage}-${p.pass}`;

/** The flag that takes one pass out. */
export const disableFlag = (p) => `-fdisable-${passName(p)}`;

/** The stages a set reaches into, in order, each once. */
export const stagesOf = (passes) => [...new Set(passes.map((p) => p.stage))];

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');

/**
 * CONTROL (a), per stage: gcc announced this pass's disable.
 *
 *   cc1: note: disable pass rtl-dse1 for functions in the range of [0, 4294967295]
 *
 * `./gcc-disable-tree.mjs`'s `disableNoteSeen` spells the `tree-` prefix into its
 * pattern, so it cannot read an RTL note; this is the same pattern with the
 * stage as a parameter.
 */
export function noteSeen(stderr, p) {
  return new RegExp(`disable pass\\s+${escapeRe(passName(p))}\\s+for functions`).test(String(stderr ?? ''));
}

/**
 * CONTROL (b), per stage: a pass name gcc cannot know is an error.
 *
 *   cc1: error: unknown pass rtl-dse1xx specified in '-fdisable'
 */
export function unknownRefused(r, p) {
  if (!r || r.code === 0) return false;
  return new RegExp(`unknown pass\\s+${escapeRe(passName(p))}\\b`).test(String(r.stderr ?? ''));
}

/**
 * The misspelled pass control (b) builds for one stage. `taken` is every pass
 * name the walk saw, so the "misspelling" cannot collide with a real pass and
 * turn the control into a disable that succeeds (`misspell` extends it until it
 * does not).
 */
export const misspelledFor = (stage, taken = []) => ({ stage, pass: misspell('dse1', taken) });

/** This pass's dump in an `orderDumps` listing, or null. */
export function dumpOf(dumps, p) {
  return (dumps ?? []).find((d) => d.stage === STAGE_LETTER[p.stage] && d.pass === p.pass) ?? null;
}

/**
 * CONTROL (a'), the dump. A pass that was taken out writes no dump, so a pass
 * whose dump the undisturbed (walk) build wrote must have none in either unit of
 * the intervention build. Returns the passes that still wrote one.
 */
export function stillDumped(passes, { walkDumps, readW, readWo }) {
  return passes.filter((p) => dumpOf(walkDumps, p) && (dumpOf(readW, p) || dumpOf(readWo, p)))
    .map(passName);
}

/**
 * The passes control (a') could be applied to at all: those whose dump the
 * undisturbed build wrote. Recorded beside `stillDumped`, so that an empty
 * `stillDumped` can be read as "checked and absent" for exactly these passes
 * and as nothing for the rest (`tree-dse4` on most files).
 */
export function dumpCheckedPasses(passes, walkDumps) {
  return passes.filter((p) => dumpOf(walkDumps, p)).map(passName);
}

/**
 * WHAT THE ONE READING IS, before anything is concluded from it.
 *
 *   `intervened`     both units built, every pass announced in both, and no
 *                    taken-out pass wrote a dump. The only status a reading may
 *                    be read from.
 *   `compile-failed` a unit did not build -- including gcc refusing a name, which
 *                    for a set named in advance means the candidate cannot be
 *                    applied at all. Fatal.
 *   `no-note`        both units built and some pass's disable was not announced
 *                    in some unit. Fatal: a build that succeeded is not a build
 *                    that was intervened in.
 *   `still-dumped`   every disable was announced and a taken-out pass wrote its
 *                    dump anyway. Fatal: the note is then not evidence that the
 *                    pass did not run.
 */
export const SET_READING_STATUSES = Object.freeze(['intervened', 'compile-failed', 'no-note', 'still-dumped']);

/** @param {{codes: {w: number, wo: number}, notes: {pass: string, w: boolean, wo: boolean}[], stillDumped: string[]}} r */
export function setReadingStatus(r) {
  if (r.codes.w !== 0 || r.codes.wo !== 0) return 'compile-failed';
  if (!(r.notes.length > 0 && r.notes.every((n) => n.w && n.wo))) return 'no-note';
  if (r.stillDumped.length > 0) return 'still-dumped';
  return 'intervened';
}

/**
 * Did the property come back in this reading? The four conditions of
 * `./gcc-disable-tree.mjs`'s `cameBack`, with this reading's status: the
 * intervention happened, the ASSEMBLY reads WIPE_SURVIVED differentially, and
 * both controls held in the compile that says so.
 */
export function setCameBack(r, { fixtureDeclared = true } = {}) {
  return setReadingStatus(r) === 'intervened'
    && r.asm?.verdict === 'WIPE_SURVIVED'
    && r.asm?.control === 'PRESENT'
    && fixtureControlHeld(r.fixtureControl, fixtureDeclared);
}

/**
 * Every way a reading of this candidate is refused, under one name each: the
 * walk channel's reasons, which mean the same thing here, and the one this
 * candidate adds. `NO_GIMPLE_DUMP` is not used -- no pass name is read off the
 * walk -- and is kept so that a reason means one thing in both records.
 */
export const SET_EXIT_REASONS = Object.freeze({
  ...GCC_EXIT_REASONS,
  DISABLED_PASS_RAN: 'gcc announced the disable and the pass wrote its dump anyway, so the announcement is not evidence that the pass was taken out',
});

/** The verdict for one refusal; an unnamed key throws rather than becoming a sentence. */
export function setBrokenBecause(key, detail = '') {
  const reason = SET_EXIT_REASONS[key];
  if (!reason) throw new Error(`setBrokenBecause: ${key} is not a named reason (${Object.keys(SET_EXIT_REASONS).join(', ')})`);
  return { verdict: 'BROKEN_MEASUREMENT', reason: key, why: detail ? `${reason} -- ${detail}` : reason };
}

/**
 * THE DECISION FOR ONE CELL WITH A LOSS, given everything the compiles gave.
 *
 * The order is the walk channel's (`../tools/intervene.mjs`, `gccChannel`):
 * the undisturbed dump build is checked first, then the channel's own control
 * (b), then the reading, and only a reading that intervened reaches the gate.
 * Every refusal records the evidence as it stood and exits 2; the gate's
 * BROKEN_MEASUREMENT exits 2 as well, and every other verdict 0.
 *
 * @param {object} a
 * @param {{codes: {w: number, wo: number}, dumpsCompared: number, sequence: object[],
 *   located: {status: string}, unpaired: {overThreshold: boolean}, asm: {verdict: string, control?: string},
 *   fixtureControl: {verdict: string}}} a.walk  the build with dumps and nothing taken out
 * @param {{stage: string, refused: boolean}[]} a.misspell  control (b), once per stage the set reaches
 * @param {object} a.reading  the build with the set taken out (`setReadingStatus` fields, `asm`, `fixtureControl`)
 * @param {{stage: string, pass: string}[]} a.passes  the set
 * @param {boolean} a.fixtureDeclared  whether the run named a fixture-own control
 * @returns {{verdict: object, gateEvidence: object, exit: number}}
 */
export function decideSetCell({ walk, misspell: spelled, reading, passes, fixtureDeclared }) {
  const w = walkStep({ walk, fixtureDeclared });
  if (w.stop) return w.stop;
  const c = channelStep({ ev: w.ev, misspell: spelled, passes });
  if (c.stop) return c.stop;
  return readingStep({ ev: w.ev, reading, passes, fixtureDeclared });
}

/** A refusal: the evidence as it stood, the named reason, exit 2. */
const stopWith = (ev, key, detail) => ({ verdict: setBrokenBecause(key, detail), gateEvidence: { ...ev, fatality: key }, exit: 2 });

/**
 * Step 1, the undisturbed dump build. The batch calls the three steps in turn
 * so that a cell refused here takes no further compile; `decideSetCell` is the
 * three in one, and is what the tests drive.
 * @returns {{ev: object, stop?: object}}
 */
export function walkStep({ walk, fixtureDeclared }) {
  const ev = {
    positionsTried: 0, asmChannelRead: false, irChannelRead: false,
    cameBackAt: [], replayReproducedLoss: false, controlHeld: false,
  };
  const stop = (key, detail) => ({ ev, stop: stopWith(ev, key, detail) });
  if (walk.codes.w !== 0 || walk.codes.wo !== 0) return stop('DUMP_BUILD_FAILED', `exit ${walk.codes.w}/${walk.codes.wo}`);
  if (walk.dumpsCompared === 0) return stop('NO_DUMPS', 'the walk compared 0 dumps');
  if (FATAL_WALK_STATUSES.includes(walk.located.status)) return stop('FUNCTION_IN_NO_DUMP', `${walk.dumpsCompared} dumps compared`);
  if (walk.unpaired.overThreshold) return stop('DUMP_SETS_DISAGREE', `${walk.unpaired.unpaired} of ${walk.unpaired.union} unpaired`);
  ev.irChannelRead = walk.sequence.length > 0;
  ev.replayReproducedLoss = walk.asm.verdict === 'WIPE_ELIMINATED';
  ev.controlHeld = walk.asm.control === 'PRESENT' && fixtureControlHeld(walk.fixtureControl, fixtureDeclared);
  if (!ev.replayReproducedLoss) return stop('REPLAY_DID_NOT_REPRODUCE', `the dump build reads ${walk.asm.verdict}`);
  if (!ev.controlHeld) return stop('CONTROL_NOT_PRESENT', `in the dump build: co-resident ${walk.asm.control ?? '(not read)'}, fixture-own ${walk.fixtureControl?.verdict}`);
  return { ev };
}

/** Step 2, control (b): every stage the set reaches refused a misspelled pass. */
export function channelStep({ ev, misspell: spelled, passes }) {
  const stages = stagesOf(passes);
  const checked = stages.filter((s) => (spelled ?? []).some((m) => m.stage === s && m.refused === true));
  if (checked.length !== stages.length) {
    return { stop: stopWith(ev, 'CHANNEL_NOT_CHECKED', `stages checked: ${checked.join(',') || '(none)'} of ${stages.join(',')}`) };
  }
  return {};
}

/** Step 3, the reading and the gate. */
export function readingStep({ ev, reading, passes, fixtureDeclared }) {
  const status = setReadingStatus(reading);
  if (status === 'compile-failed') return stopWith(ev, 'INTERVENTION_BUILD_FAILED', `exit ${reading.codes.w}/${reading.codes.wo}`);
  if (status === 'no-note') {
    return stopWith(ev, 'INTERVENTION_NOT_ANNOUNCED', `not announced: ${reading.notes.filter((n) => !(n.w && n.wo)).map((n) => n.pass).join(', ')}`);
  }
  if (status === 'still-dumped') return stopWith(ev, 'DISABLED_PASS_RAN', `still dumped: ${reading.stillDumped.join(', ')}`);

  const came = setCameBack(reading, { fixtureDeclared });
  const finalEv = {
    ...ev,
    positionsTried: passes.length,
    asmChannelRead: reading.asm.verdict !== 'COMPILE_ERROR' && reading.asm.verdict !== 'NOT_OBSERVED',
    cameBackAt: came ? [passes.map(passName).join('+')] : [],
    controlHeld: ev.controlHeld && reading.asm.control === 'PRESENT' && fixtureControlHeld(reading.fixtureControl, fixtureDeclared),
  };
  const verdict = interventionVerdict(finalEv);
  return { verdict, gateEvidence: finalEv, exit: verdict.verdict === 'BROKEN_MEASUREMENT' ? 2 : 0 };
}
