// Where a definition came from, compared with where the policy says it may come
// from. Three questions, one per catalogue entry of kind must-originate-from:
//
//   symbolProviders    origin.crypto-implementation
//                      each definition of a named symbol, attributed by the map
//                      to the object or archive member that provided it, against
//                      the inputs approved to provide it
//   generatedObjects   origin.generated-code
//                      the bytes of each recorded generated object the link
//                      opened, against the digest recorded when it was generated,
//                      with the definitions the map attributes to it
//   pinnedLibraries    origin.external-library
//                      the bytes of every file the trace says was opened whose
//                      basename is pinned, against the pin
//
// Pure: the observation and the policy in, readings out. The digests were taken
// by the runner (opened-files.mjs) before this is called.
//
// EVERY RULE CARRIES A CONTROL, AND A BROKEN CONTROL IS NOT A PASS
//
// An attribution step that has stopped resolving anything answers "no
// definition from an unapproved provider" for every symbol — the same answer a
// clean link gives. A digest step that returned nothing compares nothing and
// finds no mismatch. So each rule names something whose answer is known in
// advance: a symbol whose provider is known, a recorded object whose digest is
// expected to match, a pin expected to match. When that answer does not come
// back, the rule is BROKEN, the run is exit 3, and any mismatch the rule did
// produce is counted as UNVERIFIED rather than reported as a finding — the
// convention compiler/elf-verifier's byte scan already follows, for the same
// reason: a reading from an instrument shown not to be reading is not evidence.
//
// WHAT THE MAP CAN AND CANNOT ATTRIBUTE
//
// The map lists the symbols each input section defines, local ones included
// (measured: a `static` aes_encrypt kept out of line by noinline appears under
// its object beside the archive's global one). It lists nothing for a function
// the optimiser inlined away, and nothing a shared library defines — a `.so`
// contributes no input section. Both are written into the README rather than
// worked around, and the second is exit 3 here: a named symbol with no
// definition in the map is ABSENT, which is not the same as approved.

import { LINK, makeFinding } from './findings.mjs';
import { matchRef, splitArchiveMember } from './refs.mjs';

/** The file name a ref ends in: no `system:`/`withheld:` prefix, no `(member)`. */
export function refFileBase(ref) {
  const arch = splitArchiveMember(ref);
  const file = arch ? arch.archive : String(ref);
  const unprefixed = file.replace(/^(?:system|withheld|internal):/, '');
  return unprefixed.slice(unprefixed.lastIndexOf('/') + 1);
}

/**
 * Does the input `ref` match one of `patterns`? The same matcher
 * allowedObjects uses (exact, glob, basename when the pattern has no `/`), and,
 * as in verdict.mjs's authorise(), an archive member also matches through the
 * archive it came out of. `through` says which, because "libapproved.a" and
 * "aes.o" approve different things.
 */
export function providerMatch(ref, patterns) {
  const arch = splitArchiveMember(ref);
  const base = arch ? arch.member : refFileBase(ref);
  const direct = matchRef(ref, patterns, base);
  if (direct.allowed) return { ...direct, through: 'input' };
  if (arch) {
    const viaArchive = matchRef(arch.archive, patterns, refFileBase(arch.archive));
    if (viaArchive.allowed) return { ...viaArchive, through: 'archive' };
  }
  return { allowed: false, by: null, pattern: null, through: null };
}

function definitionsOf(observation, name) {
  return (observation.symbols ?? []).filter((s) => s.name === name);
}

const hex = (n) => (Number.isInteger(n) ? `0x${n.toString(16)}` : 'an unknown address');

// ── symbolProviders ─────────────────────────────────────────────────────────

function judgeSymbolRule(observation, rule, label) {
  const cdefs = definitionsOf(observation, rule.control.symbol);
  const control = {
    symbol: rule.control.symbol,
    provider: rule.control.provider,
    definitions: cdefs.map((d) => ({ input: d.input, vma: d.vma })),
    state: 'HELD',
    why: null,
  };
  if (cdefs.length === 0) {
    control.state = 'BROKEN';
    control.why = `the map attributes no definition of the control symbol ${rule.control.symbol} to any input, so the attribution step resolved nothing this rule can be judged against`;
  } else {
    const astray = cdefs.filter((d) => !providerMatch(d.input, [rule.control.provider]).allowed);
    if (astray.length > 0) {
      control.state = 'BROKEN';
      control.why = `the control symbol ${rule.control.symbol} is attributed to ${astray.map((d) => d.input).join(', ')}, not to ${rule.control.provider}: the attribution did not give the answer known in advance`;
    }
  }

  const readings = [];
  const pending = [];
  const absent = [];
  for (const name of rule.symbols) {
    const defs = definitionsOf(observation, name);
    if (defs.length === 0) {
      absent.push(name);
      readings.push({ symbol: name, state: 'ABSENT', input: null, vma: null, by: null, pattern: null, through: null });
      continue;
    }
    for (const d of defs) {
      const m = providerMatch(d.input, rule.providers);
      readings.push({
        symbol: name,
        state: m.allowed ? 'APPROVED' : 'UNAPPROVED',
        input: d.input,
        vma: d.vma,
        by: m.by,
        pattern: m.pattern,
        through: m.through,
      });
      if (!m.allowed) {
        pending.push(makeFinding({
          id: LINK.SYMBOL_FROM_UNAPPROVED_PROVIDER,
          detail: `${name} at ${hex(d.vma)} is defined by ${d.input}, which is not among the approved providers ${JSON.stringify(rule.providers)} (policy.link.${label}). The input may be authorised to be linked; it is not authorised to be where ${name} comes from.`,
          where: { kind: 'object', path: d.input },
        }));
      }
    }
  }
  return { rule: label, control, readings, pending, absent };
}

// ── generatedObjects ────────────────────────────────────────────────────────

function judgeGenerated(observation, spec) {
  const inputs = (observation.inputs ?? []).filter((i) => i.kind !== 'linker-generated');
  const filesByRef = new Map((observation.files ?? []).map((f) => [f.ref, f]));
  const readings = [];
  const pending = [];

  for (const rec of spec.objects) {
    const base = {
      object: rec.object,
      recorded: rec.sha256,
      generator: rec.generator,
      inputSha256: rec.inputSha256,
    };
    const matched = inputs.filter((i) => matchRef(i.ref, [rec.object], i.base).allowed);
    if (matched.length === 0) {
      readings.push({ ...base, input: null, state: 'NOT_LINKED', sha256: null, definitions: [], why: 'no input of this link matches the recorded object' });
      continue;
    }
    for (const input of matched) {
      const definitions = (observation.symbols ?? []).filter((s) => s.input === input.ref).map((s) => s.name);
      if (input.kind === 'archive-member') {
        readings.push({ ...base, input: input.ref, state: 'NOT_DIGESTED', sha256: null, definitions, why: 'it arrived as an archive member; the digest of a member inside an archive is not taken here (pin the archive under pinnedLibraries instead)' });
        continue;
      }
      const file = filesByRef.get(input.ref);
      if (!file || file.digest !== 'TAKEN') {
        const why = !file
          ? 'the linker\'s input trace does not name it, so there is no opened file to digest'
          : file.digest === 'UNREADABLE' ? `the file could not be read after the link (${file.digestError})` : 'no digest step ran';
        readings.push({ ...base, input: input.ref, state: 'NOT_DIGESTED', sha256: null, definitions, why });
        continue;
      }
      const state = file.sha256 === rec.sha256 ? 'MATCH' : 'MISMATCH';
      readings.push({ ...base, input: input.ref, state, sha256: file.sha256, definitions, why: null });
      if (state === 'MISMATCH') {
        pending.push(makeFinding({
          id: LINK.GENERATED_OBJECT_NOT_AS_RECORDED,
          detail: `${input.ref} has sha256 ${file.sha256}; its generation record says ${rec.sha256} (generator ${JSON.stringify(rec.generator)}, input sha256 ${rec.inputSha256}). `
            + `${definitions.length} definition(s) the map attributes to it are therefore not explained by the recorded generator and input`
            + `${definitions.length ? `: ${definitions.join(', ')}` : ''}. It was regenerated from something else, edited, or replaced.`,
          where: { kind: 'object', path: input.ref },
        }));
      }
    }
  }

  const ctl = spec.control;
  const cdefs = definitionsOf(observation, ctl.symbol);
  const control = { symbol: ctl.symbol, object: ctl.object, definitions: cdefs.map((d) => ({ input: d.input, vma: d.vma })), state: 'HELD', why: null };
  const ctlReadings = readings.filter((r) => r.object === ctl.object);
  const good = new Set(ctlReadings.filter((r) => r.state === 'MATCH').map((r) => r.input));
  if (cdefs.length === 0) {
    control.state = 'BROKEN';
    control.why = `the map attributes no definition of the control symbol ${ctl.symbol} to any input, so the attribution step resolved nothing`;
  } else {
    const astray = cdefs.filter((d) => !good.has(d.input));
    if (astray.length > 0) {
      const states = ctlReadings.map((r) => `${r.input ?? ctl.object}: ${r.state}${r.why ? ` (${r.why})` : ''}`).join('; ');
      control.state = 'BROKEN';
      control.why = `the control symbol ${ctl.symbol} is attributed to ${astray.map((d) => d.input).join(', ')}, which is not the recorded object ${ctl.object} with a matching digest [${states || 'no reading'}]`;
    }
  }
  return { control, readings, pending };
}

// ── pinnedLibraries ─────────────────────────────────────────────────────────

function judgePins(observation, spec) {
  const files = observation.files ?? [];
  const pinsByName = new Map();
  for (const p of spec.pins) {
    if (!pinsByName.has(p.name)) pinsByName.set(p.name, []);
    pinsByName.get(p.name).push(p.sha256);
  }
  const readings = [];
  const pending = [];
  for (const [name, digests] of pinsByName) {
    const opened = files.filter((f) => f.base === name);
    if (opened.length === 0) {
      readings.push({ name, file: null, state: 'NOT_OPENED', sha256: null, pinned: digests, why: 'the linker\'s input trace names no file with this basename' });
      continue;
    }
    for (const f of opened) {
      if (f.digest !== 'TAKEN') {
        const why = f.digest === 'UNREADABLE' ? `the file could not be read after the link (${f.digestError})` : 'no digest step ran';
        readings.push({ name, file: f.ref, state: 'NOT_DIGESTED', sha256: null, pinned: digests, why });
        continue;
      }
      const state = digests.includes(f.sha256) ? 'MATCH' : 'MISMATCH';
      readings.push({ name, file: f.ref, state, sha256: f.sha256, pinned: digests, why: null });
      if (state === 'MISMATCH') {
        pending.push(makeFinding({
          id: LINK.PINNED_FILE_DIGEST_MISMATCH,
          detail: `${f.ref} was opened by the link (named ${f.times} time(s) in the linker's own input trace) and has sha256 ${f.sha256}; policy.link.pinnedLibraries pins ${name} to ${digests.join(' or ')}. The name matches and the bytes do not.`,
          where: { kind: 'link', path: f.ref },
        }));
      }
    }
  }

  const ctlReadings = readings.filter((r) => r.name === spec.control);
  const control = { name: spec.control, files: ctlReadings.map((r) => r.file).filter(Boolean), state: 'HELD', why: null };
  if (ctlReadings.length === 0 || ctlReadings.some((r) => r.state !== 'MATCH')) {
    control.state = 'BROKEN';
    control.why = `the control pin ${spec.control} did not match: ${ctlReadings.map((r) => `${r.file ?? '(no file)'} ${r.state}${r.why ? ` (${r.why})` : ''}`).join('; ') || 'no reading'}`;
  }
  const unpinned = files.filter((f) => !pinsByName.has(f.base)).map((f) => f.ref);
  return { control, readings, pending, unpinned };
}

// ── the three together ──────────────────────────────────────────────────────

function settle(label, control, pending, out) {
  if (control.state === 'HELD') {
    out.findings.push(...pending);
    return 0;
  }
  out.incomplete.push({ what: `${label}:control`, why: `BROKEN: ${control.why}` });
  if (pending.length > 0) {
    out.incomplete.push({
      what: `${label}:unverified`,
      why: `${pending.length} mismatch(es) were read while the control was broken. They are in the readings and NOT reported as findings: a reading from an instrument shown not to be reading is not evidence about the link.`,
    });
  }
  return pending.length;
}

/**
 * @param {object} observation  from buildObservation()
 * @param {object|null} link    policy.link, already validated
 * @returns {{findings: object[], incomplete: object[], origins: object}}
 *          `origins` holds one block per key the policy carries, and nothing
 *          for a key it does not: an origin question the policy did not ask is
 *          not answered, and not reported as answered.
 */
export function judgeOrigins(observation, link) {
  const out = { findings: [], incomplete: [], origins: {} };
  if (!link) return out;

  if (Array.isArray(link.symbolProviders)) {
    out.origins.symbolProviders = link.symbolProviders.map((rule, i) => {
      const label = `symbolProviders[${i}]`;
      const r = judgeSymbolRule(observation, rule, label);
      for (const name of r.absent) {
        out.incomplete.push({
          what: `${label}:${name}`,
          why: `the map attributes no definition of ${name} to any input. Either it is not in this link, or it is defined outside the image (a shared library contributes no input section to a map) or was inlined away; none of those is an approved provider, so the rule is not satisfied by its absence.`,
        });
      }
      const unverified = settle(label, r.control, r.pending, out);
      return { rule: label, providers: rule.providers.slice(), control: r.control, readings: r.readings, unverified };
    });
  }

  if (link.generatedObjects) {
    const r = judgeGenerated(observation, link.generatedObjects);
    for (const rd of r.readings) {
      if (rd.state === 'NOT_LINKED' || rd.state === 'NOT_DIGESTED') {
        out.incomplete.push({ what: `generatedObjects:${rd.input ?? rd.object}`, why: `${rd.state}: ${rd.why}` });
      }
    }
    const unverified = settle('generatedObjects', r.control, r.pending, out);
    out.origins.generatedObjects = { control: r.control, readings: r.readings, unverified };
  }

  if (link.pinnedLibraries) {
    const r = judgePins(observation, link.pinnedLibraries);
    for (const rd of r.readings) {
      if (rd.state === 'NOT_OPENED' || rd.state === 'NOT_DIGESTED') {
        out.incomplete.push({ what: `pinnedLibraries:${rd.file ?? rd.name}`, why: `${rd.state}: ${rd.why}` });
      }
    }
    const unverified = settle('pinnedLibraries', r.control, r.pending, out);
    out.origins.pinnedLibraries = { control: r.control, readings: r.readings, unpinned: r.unpinned, unverified };
  }

  return out;
}

/** One line per reading, for the runner to print. */
export function describeOrigins(origins) {
  const lines = [];
  for (const rule of origins?.symbolProviders ?? []) {
    lines.push(`origin  ${rule.rule}  control ${rule.control.symbol} ${rule.control.state}${rule.control.definitions.length ? ` (${rule.control.definitions.map((d) => d.input).join(', ')})` : ''}`);
    for (const r of rule.readings) lines.push(`origin  ${rule.rule}  ${r.symbol}  ${r.state}${r.input ? `  ${r.input}` : ''}`);
  }
  const g = origins?.generatedObjects;
  if (g) {
    lines.push(`origin  generatedObjects  control ${g.control.symbol} ${g.control.state}`);
    for (const r of g.readings) lines.push(`origin  generatedObjects  ${r.object}  ${r.state}  definitions=${r.definitions.length}`);
  }
  const p = origins?.pinnedLibraries;
  if (p) {
    lines.push(`origin  pinnedLibraries  control ${p.control.name} ${p.control.state}`);
    for (const r of p.readings) lines.push(`origin  pinnedLibraries  ${r.name}  ${r.state}${r.file ? `  ${r.file}` : ''}`);
    lines.push(`origin  pinnedLibraries  unpinned files=${p.unpinned.length}`);
  }
  return lines;
}
