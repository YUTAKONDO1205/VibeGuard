// The artefact half of three must-be-configured questions: stack protection,
// sanitizers, and the toolchain (target, linker, LTO) the image was made with.
//
// Every reading here comes from a structural field or from the instructions of
// a named function, and every reading says which. Where the artefact cannot
// answer, the state is NOT_OBSERVED and the caller turns it into exit 3. The
// measurements each rule rests on are dated in the comment beside the rule and
// were taken on one WSL Ubuntu-24.04 box with clang-18.1.3, gcc-13.3.0, GNU ld
// 2.42, gold 1.16 and ld.lld 18.1.3. Nothing below has been measured anywhere
// else.

import { readFileSync } from 'node:fs';

import { SHN, DT, dynTags } from './elf.mjs';
import { buildCallIndex, callsIn, functionsNamed, nearMisses, readable } from './call-sites.mjs';

// The same four words as STATE in ./artifact-policy.mjs. Repeated rather than
// imported because that file imports this one, and a cycle between the two is
// a worse trade than four string literals.
const S = { PRESENT: 'PRESENT', ABSENT: 'ABSENT', NOT_APPLICABLE: 'NOT_APPLICABLE', NOT_OBSERVED: 'NOT_OBSERVED' };
const READER = 'compiler/elf-verifier/lib/configured.mjs';

function rec(property, state, decidedBy, note, extra = {}) {
  return { property, state, decidedBy, note: note ?? null, reader: READER, ...extra };
}

function hex(n) { return `0x${n.toString(16)}`; }

function describeCall(c) {
  return `${c.encoding} at ${hex(c.at)} -> ${c.names.join('/')} (${c.via})`;
}

function readFunctions(index, name, isWitness) {
  const instances = functionsNamed(index, name).map((fn) => {
    const r = callsIn(index, fn);
    const witnesses = r.calls.filter((c) => c.names.some(isWitness));
    return {
      start: fn.st_value,
      size: fn.st_size,
      bind: fn.bind,
      resolvedCalls: r.calls.length,
      unresolvedCandidates: r.unresolvedCandidates,
      witnesses: witnesses.map(describeCall),
      witnessCount: witnesses.length,
    };
  });
  return { name, found: instances.length, instances, nearMisses: instances.length === 0 ? nearMisses(index, name) : [] };
}

function fnField(index, f, inst) {
  return `Elf64_Sym (${index.table}) STT_FUNC ${f.name} [${hex(inst.start)}, +${hex(inst.size)})`;
}

/**
 * The control rule, applied to one named control. Returns the reasons it does
 * NOT qualify the reading; an empty list means it does.
 *
 * A control qualifies when it is in the symbol table, when the reader resolved
 * at least one call inside it (so a missing witness is not a reader that has
 * stopped seeing calls), and when it holds the witness the configuration under
 * test certainly puts there.
 */
function controlProblems(index, f, witnessWord) {
  if (f.found === 0) {
    return [`control ${f.name} is not an STT_FUNC with a size in ${index.table}` +
      (f.nearMisses.length ? `; compiler-renamed copies exist (${f.nearMisses.join(', ')}), and a control must be noinline and not cloned` : '') +
      '. Either the image is stripped, the control was inlined away, or this is not the artefact the policy is about.'];
  }
  const out = [];
  for (const inst of f.instances) {
    if (inst.resolvedCalls === 0) {
      out.push(`control ${f.name} at ${hex(inst.start)}: no call inside it resolved to any symbol, so the reader ` +
        'cannot show it sees calls in this function, and the absence of a witness would mean nothing.');
    } else if (inst.witnessCount === 0) {
      out.push(`control ${f.name} at ${hex(inst.start)} has ${inst.resolvedCalls} resolved call(s) and no ${witnessWord}. ` +
        'The control is chosen so that the configuration under test certainly puts one there; its absence ' +
        'means the configuration did not reach the control, or the witness is spelled in a way this reader ' +
        'does not know, and the reading is BROKEN rather than a finding.');
    }
  }
  return out;
}

// ════════════════════════════════════════════════════════════════════════════
// stack protection
// ════════════════════════════════════════════════════════════════════════════

/** Call targets that mean "the canary check failed". */
export const GUARD_CALLEES = ['__stack_chk_fail', '__stack_chk_fail_local'];
/** Every name the protector can leave in a symbol table, recorded image-wide. */
export const GUARD_SYMBOLS = ['__stack_chk_fail', '__stack_chk_fail_local', '__stack_chk_guard'];

const isGuard = (n) => GUARD_CALLEES.includes(n);

/** Image-wide guard names. Recorded; they decide nothing (see the header of ./call-sites.mjs). */
export function imageGuardSymbols(elf) {
  const out = [];
  for (const s of [...elf.symtab, ...elf.dynsym]) {
    const base = s.name.split('@')[0];
    if (!GUARD_SYMBOLS.includes(base)) continue;
    out.push({ name: base, table: s.table, defined: s.st_shndx !== SHN.UNDEF });
  }
  return out;
}

/**
 * Stack protection, decided per named function.
 *
 * MEASURED 2026-12-07, and the reason for every branch below:
 *   - Both compilers take the LAST of -fstack-protector, -strong, -all and
 *     -fno-stack-protector. Ubuntu's gcc-13 protects a function with a char
 *     array when given no flag at all (its default is -strong); clang-18 does
 *     not. So "no flag" is not "off" for one compiler and not "on" for the other.
 *   - A function with `char buf[64]` handed to puts() is guarded under
 *     -fstack-protector, -strong and -all on both compilers; a function with no
 *     array and no address-taken local is guarded only under -all. A program
 *     whose functions are all of the second kind is unguarded under -strong and
 *     has no __stack_chk_fail anywhere -- that is the trap, and it is why a
 *     CONTROL is required: without one, "nothing qualified" and "protection
 *     off" read the same.
 *   - A dynamic link built -fno-stack-protector has zero __stack_chk* symbols
 *     on all six compiler x linker pairs here, but a -static one has 158
 *     guarded functions, all from the C library. Hence per function.
 *
 * `controls` are functions the policy author guarantees qualify (the rule in
 * the README: a local char array of at least 8 bytes reaching an external
 * call, noinline). `subjects` are further functions the author says qualify.
 *
 *   control missing / no resolved call / no guard call   -> NOT_OBSERVED (BROKEN)
 *   controls guarded, a subject unguarded                -> ABSENT
 *   controls guarded, a subject not found                -> NOT_OBSERVED
 *   every control and subject guarded                    -> PRESENT
 *
 * A wholly unprotected build therefore reads NOT_OBSERVED (exit 3), not ABSENT
 * (exit 2): its control is unguarded, and the control rule says that is a
 * broken reading. ABSENT is reached when a control is guarded and a subject is
 * not -- the case where two translation units were built with different flags.
 */
export function decideStackProtector(elf, { controls = [], subjects = [] } = {}) {
  const property = 'stack-protector';
  const why = readable(elf);
  if (why) return rec(property, S.NOT_OBSERVED, [{ field: 'Elf64_Ehdr', observed: why }], why, { granularity: null });

  const index = buildCallIndex(elf);
  const guards = imageGuardSymbols(elf);
  const base = {
    granularity: 'function',
    functionTable: index.table,
    imageGuardSymbols: guards,
    controls: [],
    subjects: [],
  };

  if (!Array.isArray(controls) || controls.length === 0) {
    return rec(property, S.NOT_OBSERVED,
      [{ field: 'policy', observed: 'no control function named' }],
      'No control function was named. Without one, a program in which no function qualifies for ' +
      'protection and a program built with protection off both carry no guard call, and the two must not ' +
      'read the same. Name one with --sp-control or artifact.stackProtector.controls.', base);
  }

  const decidedBy = [];
  const broken = [];
  for (const name of controls) {
    const f = readFunctions(index, name, isGuard);
    base.controls.push(f);
    for (const inst of f.instances) {
      decidedBy.push({ field: fnField(index, f, inst), role: 'control', observed: inst.witnessCount > 0 ? inst.witnesses : `no guard call (${inst.resolvedCalls} resolved calls)` });
    }
    broken.push(...controlProblems(index, f, 'call to __stack_chk_fail'));
  }
  if (broken.length > 0) {
    return rec(property, S.NOT_OBSERVED, decidedBy.length ? decidedBy : [{ field: index.table, observed: 'control not located' }],
      `BROKEN: ${broken.join(' ')}`, { ...base, broken });
  }

  const unguarded = [];
  const missing = [];
  for (const name of subjects) {
    const f = readFunctions(index, name, isGuard);
    base.subjects.push(f);
    if (f.found === 0) {
      missing.push(name);
      decidedBy.push({ field: index.table, role: 'subject', observed: `${name}: not found` + (f.nearMisses.length ? ` (renamed copies: ${f.nearMisses.join(', ')})` : '') });
      continue;
    }
    for (const inst of f.instances) {
      decidedBy.push({ field: fnField(index, f, inst), role: 'subject', observed: inst.witnessCount > 0 ? inst.witnesses : `no guard call (${inst.resolvedCalls} resolved calls)` });
      if (inst.witnessCount === 0) unguarded.push(`${name}@${hex(inst.start)}`);
    }
  }

  const incompleteReasons = missing.map((m) => `subject ${m} is not in ${index.table}; it was not read`);
  if (unguarded.length > 0) {
    return rec(property, S.ABSENT, decidedBy,
      `The control function(s) carry a guard call and ${unguarded.join(', ')} do not. Either that code was built ` +
      'without the protector, or the function does not qualify for it (no local array, no address-taken local); ' +
      'this reader cannot tell which, and the policy named it as one that qualifies.',
      { ...base, unguarded, incompleteReasons });
  }
  if (missing.length > 0) {
    return rec(property, S.NOT_OBSERVED, decidedBy, incompleteReasons.join('; '), { ...base, incompleteReasons });
  }
  return rec(property, S.PRESENT, decidedBy,
    `Decided for ${controls.length + subjects.length} named function(s) only. A function not named was not read, ` +
    'and a function with no qualifying local is unguarded under -fstack-protector-strong by design.', base);
}

// ════════════════════════════════════════════════════════════════════════════
// sanitizers
// ════════════════════════════════════════════════════════════════════════════

/**
 * What each sanitizer leaves in a linked image, measured 2026-12-07 on a
 * function `ctl(int *p, int a, int b) { return p[a] + (a + b); }`.
 *
 *   calls    the callee-name prefix of the instrumentation the compiler puts in
 *            user code. THE witness for "this function was built with it".
 *   init     runtime entry symbols, defined (clang links the runtime
 *            statically) or undefined (gcc links it as a DSO).
 *   sonames  DT_NEEDED entries naming the runtime.
 *
 * Measured, and why `calls` and not definitions decide: clang's static ASan,
 * TSan and MSan runtimes each DEFINE 92 __ubsan_handle_* functions, so an image
 * read for definitions reports UBSan in every ASan build. And clang's ASan
 * runtime defines 16 __lsan_* functions without __lsan_init, which is why `leak`
 * is keyed on __lsan_init alone.
 *
 * `leak` has no instrumentation at all -- nothing is put in user code -- so it
 * is decided from the runtime only. `undefined` has a TRAP mode
 * (-fsanitize-trap=undefined) that leaves no runtime reference and no handler
 * call on either compiler (measured: NEEDED=[libc.so.6] and nothing else), so a
 * clean reading cannot rule UBSan out; `trapHole` marks that.
 */
export const SANITIZERS = {
  address: { calls: '__asan_', init: ['__asan_init'], sonames: [/^libasan\.so/, /^libclang_rt\.asan-/] },
  undefined: { calls: '__ubsan_handle_', init: [], sonames: [/^libubsan\.so/, /^libclang_rt\.ubsan/], trapHole: true },
  thread: { calls: '__tsan_', init: ['__tsan_init'], sonames: [/^libtsan\.so/, /^libclang_rt\.tsan-/] },
  memory: { calls: '__msan_', init: ['__msan_init'], sonames: [/^libclang_rt\.msan-/] },
  hwaddress: { calls: '__hwasan_', init: ['__hwasan_init'], sonames: [/^libhwasan\.so/, /^libclang_rt\.hwasan/] },
  leak: { calls: null, init: ['__lsan_init'], sonames: [/^liblsan\.so/, /^libclang_rt\.lsan-/] },
};

/**
 * Callers that are part of a sanitizer RUNTIME rather than of the program, and
 * are therefore not evidence that the program was instrumented. Measured in a
 * clang-18 -fsanitize=address image: `_ZN6__asanL23force_interface_symbolsEv`
 * calls 24 __asan_report_* entries, `__sanitizer_unaligned_store*` call them
 * too, and `__ubsan_handle_cfi_check_fail_abort` calls another __ubsan_handle_
 * entry. This is a NAME rule, applied only to the forbid scan, and every caller
 * it excluded is counted in the record so the exclusion is visible.
 */
export const RUNTIME_CALLER = /^(__(asan|ubsan|tsan|msan|hwasan|lsan|sanitizer|interceptor|interception)|___interceptor_|_ZN\d+__(asan|ubsan|tsan|msan|hwasan|lsan|sanitizer|interception))/;

export function sanitizerRuntimeWitness(elf, name) {
  const spec = SANITIZERS[name];
  const found = [];
  for (const s of [...elf.symtab, ...elf.dynsym]) {
    const base = s.name.split('@')[0];
    if (spec.init.includes(base)) found.push({ field: `${s.table} ${base}`, observed: s.st_shndx === SHN.UNDEF ? 'UND' : 'defined' });
  }
  for (const d of dynTags(elf, DT.NEEDED)) {
    if (d.string && spec.sonames.some((re) => re.test(d.string))) found.push({ field: 'DT_NEEDED', observed: d.string });
  }
  return found;
}

function callsToFamily(prefix) { return (n) => n.startsWith(prefix); }

/**
 * Required and forbidden sanitizers.
 *
 *   required, instrumenting kind:
 *     control missing / no resolved call / no instrumentation call -> NOT_OBSERVED (BROKEN)
 *     controls instrumented, a subject is not                     -> ABSENT
 *     all instrumented                                             -> PRESENT
 *   required leak:  runtime witness -> PRESENT, none -> ABSENT
 *   forbidden:
 *     runtime witness, or an instrumentation call from a function that is
 *     not part of a sanitizer runtime                              -> ABSENT
 *     neither, and the sanitizer has no trap mode                  -> PRESENT
 *     neither, and it has one (undefined)                          -> NOT_OBSERVED
 */
export function decideSanitizers(elf, { require = [], forbid = [], controls = [], subjects = [] } = {}) {
  // A list, not a map keyed by name: one sanitizer can be both required and
  // forbidden by a (contradictory) policy, and both readings must survive.
  // Required records come first, then forbidden, each in policy order.
  const out = [];
  const known = (n) => Object.prototype.hasOwnProperty.call(SANITIZERS, n);
  const unknownRec = (n, polarity) => rec(`sanitizer:${n}`, S.NOT_OBSERVED, [{ field: 'policy', observed: n }],
    `not a sanitizer this reader knows (${Object.keys(SANITIZERS).join(', ')})`, { polarity });
  const why = readable(elf);
  const index = why ? null : buildCallIndex(elf);

  for (const name of require) {
    if (!known(name)) { out.push(unknownRec(name, 'required')); continue; }
    const spec = SANITIZERS[name];
    const property = `sanitizer:${name}`;
    const runtime = sanitizerRuntimeWitness(elf, name);
    if (!spec.calls) {
      out.push(rec(property, runtime.length ? S.PRESENT : S.ABSENT,
        runtime.length ? runtime : [{ field: `${spec.init.join('/')} and DT_NEEDED`, observed: 'absent' }],
        'Decided from the runtime alone: this sanitizer puts nothing in user code. ASan carries a leak checker of ' +
        'its own, which is not counted here as `leak`.', { polarity: 'required', runtime }));
      continue;
    }
    if (why) { out.push(rec(property, S.NOT_OBSERVED, [{ field: 'Elf64_Ehdr', observed: why }], why, { polarity: 'required', runtime })); continue; }
    if (controls.length === 0) {
      out.push(rec(property, S.NOT_OBSERVED, [{ field: 'policy', observed: 'no control function named' }],
        'No control function was named, so a program with nothing to instrument and a program built without ' +
        'the sanitizer would read the same.', { polarity: 'required', runtime }));
      continue;
    }
    const isW = callsToFamily(spec.calls);
    const decidedBy = [];
    const broken = [];
    const fns = { controls: [], subjects: [] };
    for (const c of controls) {
      const f = readFunctions(index, c, isW);
      fns.controls.push(f);
      for (const inst of f.instances) decidedBy.push({ field: fnField(index, f, inst), role: 'control', observed: inst.witnessCount ? inst.witnesses : `no ${spec.calls}* call (${inst.resolvedCalls} resolved calls)` });
      broken.push(...controlProblems(index, f, `${spec.calls}* call`));
    }
    if (broken.length) {
      out.push(rec(property, S.NOT_OBSERVED, decidedBy.length ? decidedBy : [{ field: index.table, observed: 'control not located' }],
        `BROKEN: ${broken.join(' ')}` + (spec.trapHole ? ' A trap-mode build (-fsanitize-trap) is one way to get here: it calls no handler.' : ''),
        { polarity: 'required', runtime, ...fns, broken }));
      continue;
    }
    const bare = [];
    const missing = [];
    for (const sname of subjects) {
      const f = readFunctions(index, sname, isW);
      fns.subjects.push(f);
      if (f.found === 0) { missing.push(sname); decidedBy.push({ field: index.table, role: 'subject', observed: `${sname}: not found` }); continue; }
      for (const inst of f.instances) {
        decidedBy.push({ field: fnField(index, f, inst), role: 'subject', observed: inst.witnessCount ? inst.witnesses : `no ${spec.calls}* call (${inst.resolvedCalls} resolved calls)` });
        if (inst.witnessCount === 0) bare.push(`${sname}@${hex(inst.start)}`);
      }
    }
    const incompleteReasons = missing.map((m) => `subject ${m} is not in ${index.table}; it was not read`);
    let state = S.PRESENT;
    let note = `Decided for ${controls.length + subjects.length} named function(s). The runtime is recorded beside it, not required by it.`;
    if (bare.length) {
      state = S.ABSENT;
      note = `The control(s) call ${spec.calls}* and ${bare.join(', ')} do not: the runtime is linked, and that code was ` +
        'compiled without the flag. This is the case a per-invocation flag check cannot see from the link line.';
    } else if (missing.length) {
      state = S.NOT_OBSERVED;
      note = incompleteReasons.join('; ');
    }
    out.push(rec(property, state, decidedBy, note, { polarity: 'required', runtime, ...fns, unInstrumented: bare, incompleteReasons }));
  }

  for (const name of forbid) {
    if (!known(name)) { out.push(unknownRec(name, 'forbidden')); continue; }
    const spec = SANITIZERS[name];
    const property = `sanitizer:${name}`;
    const runtime = sanitizerRuntimeWitness(elf, name);
    const callers = [];
    let excluded = 0;
    if (spec.calls && index) {
      const isW = callsToFamily(spec.calls);
      for (const fn of index.functions) {
        const r = callsIn(index, fn);
        const hits = r.calls.filter((c) => c.names.some(isW));
        if (!hits.length) continue;
        if (RUNTIME_CALLER.test(fn.name)) { excluded += 1; continue; }
        callers.push({ function: fn.name, at: fn.st_value, calls: hits.length, first: describeCall(hits[0]) });
      }
    }
    const decidedBy = [
      { field: `${spec.init.length ? spec.init.join('/') + ' in .symtab/.dynsym, ' : ''}DT_NEEDED`, observed: runtime.length ? runtime.map((r) => `${r.field}=${r.observed}`) : 'absent' },
      { field: spec.calls ? `call sites to ${spec.calls}* from functions not matching RUNTIME_CALLER` : 'call sites', observed: spec.calls ? (callers.length ? callers.slice(0, 10).map((c) => `${c.function}: ${c.first}`) : (why ?? 'none')) : 'not applicable: this sanitizer instruments nothing', excludedRuntimeCallers: excluded },
    ];
    let state;
    let note;
    if (runtime.length || callers.length) {
      state = S.ABSENT;
      note = `The policy forbids ${name}, and the image ${runtime.length ? 'links its runtime' : ''}${runtime.length && callers.length ? ' and ' : ''}${callers.length ? `has ${callers.length} instrumented function(s)` : ''}.`;
    } else if (spec.calls && why) {
      state = S.NOT_OBSERVED;
      note = why;
    } else if (spec.trapHole) {
      state = S.NOT_OBSERVED;
      note = 'No runtime and no handler call -- and that is also what -fsanitize-trap=undefined produces (measured on ' +
        'clang-18 and gcc-13), so a clean reading here cannot rule this sanitizer out. Decide it at the invocation.';
    } else {
      state = S.PRESENT;
      note = `No ${name} runtime is linked and no function outside a sanitizer runtime calls ${spec.calls ?? 'into one'}. ` +
        'Measured: instrumented code without its runtime does not link on either compiler.';
    }
    out.push(rec(property, state, decidedBy, note, { polarity: 'forbidden', runtime, instrumentedFunctions: callers.length, excludedRuntimeCallers: excluded }));
  }
  return out;
}

// ════════════════════════════════════════════════════════════════════════════
// toolchain identity: target, linker, producers, LTO
// ════════════════════════════════════════════════════════════════════════════

export const MACHINES = { 3: 'i386', 8: 'mips', 20: 'ppc', 21: 'ppc64', 22: 's390', 40: 'arm', 62: 'x86_64', 183: 'aarch64', 243: 'riscv' };
const MACHINE_ALIASES = { x86_64: 62, amd64: 62, 'x86-64': 62, i386: 3, i686: 3, x86: 3, arm: 40, armv7: 40, aarch64: 183, arm64: 183, riscv: 243, riscv64: 243, riscv32: 243, ppc64: 21, ppc64le: 21, powerpc64: 21, ppc: 20, mips: 8, s390x: 22 };

/** A machine named in a policy, as an e_machine number, or null. */
export function machineNumber(v) {
  if (typeof v === 'number' && Number.isInteger(v)) return v;
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  if (/^em_\d+$/.test(s)) return Number(s.slice(3));
  if (/^\d+$/.test(s)) return Number(s);
  return MACHINE_ALIASES[s] ?? null;
}

/**
 * A minimal reader for ELF32 and ELF64, either byte order: header, section
 * headers, .comment, notes and the STT_FILE entries of .symtab. Separate from
 * ./elf.mjs on purpose -- that reader refuses everything but ELF64 LSB, and a
 * target check that could only read the target it expected would never fire.
 */
export function readIdentity(input) {
  const buf = Buffer.isBuffer(input) ? input : readFileSync(input);
  if (buf.length < 52 || buf[0] !== 0x7f || buf[1] !== 0x45 || buf[2] !== 0x4c || buf[3] !== 0x46) {
    return { supported: false, reason: 'no ELF magic' };
  }
  const elfClass = buf[4] === 1 ? 32 : buf[4] === 2 ? 64 : null;
  const byteOrder = buf[5] === 1 ? 'lsb' : buf[5] === 2 ? 'msb' : null;
  if (!elfClass || !byteOrder) return { supported: false, reason: `e_ident[EI_CLASS]=${buf[4]} e_ident[EI_DATA]=${buf[5]}` };
  const le = byteOrder === 'lsb';
  const u16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const u32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  const uw = (o) => (elfClass === 64 ? Number(le ? buf.readBigUInt64LE(o) : buf.readBigUInt64BE(o)) : u32(o));
  const ehdr = {
    eType: u16(16),
    eMachine: u16(18),
    eFlags: u32(elfClass === 64 ? 48 : 36),
    osabi: buf[7],
  };
  const shoff = uw(elfClass === 64 ? 40 : 32);
  const shentsize = u16(elfClass === 64 ? 58 : 46);
  const shnum = u16(elfClass === 64 ? 60 : 48);
  const shstrndx = u16(elfClass === 64 ? 62 : 50);
  const sections = [];
  for (let i = 0; i < shnum; i++) {
    const o = shoff + i * shentsize;
    if (o + (elfClass === 64 ? 64 : 40) > buf.length) break;
    sections.push(elfClass === 64
      ? { nameOff: u32(o), type: u32(o + 4), offset: uw(o + 24), size: uw(o + 32), link: u32(o + 40), entsize: uw(o + 56) }
      : { nameOff: u32(o), type: u32(o + 4), offset: u32(o + 16), size: u32(o + 20), link: u32(o + 24), entsize: u32(o + 36) });
  }
  const cstr = (off) => { let e = off; while (e < buf.length && buf[e] !== 0) e++; return buf.toString('latin1', off, e); };
  const shstr = sections[shstrndx];
  for (const s of sections) s.name = shstr ? cstr(shstr.offset + s.nameOff) : '';

  const comment = [];
  for (const s of sections.filter((x) => x.name === '.comment')) {
    for (const part of buf.toString('latin1', s.offset, s.offset + s.size).split('\0')) if (part) comment.push(part);
  }
  const commandLine = [];
  for (const s of sections.filter((x) => x.name === '.GCC.command.line')) {
    for (const part of buf.toString('latin1', s.offset, s.offset + s.size).split('\0')) if (part) commandLine.push(part);
  }

  // Notes, decoded from the payload rather than recognised by section name.
  const notes = [];
  for (const s of sections.filter((x) => x.type === 7 /* SHT_NOTE */)) {
    let p = s.offset;
    const end = s.offset + s.size;
    while (p + 12 <= end) {
      const namesz = u32(p); const descsz = u32(p + 4); const type = u32(p + 8);
      const nameStart = p + 12;
      const descStart = nameStart + ((namesz + 3) & ~3);
      const next = descStart + ((descsz + 3) & ~3);
      if (next > end || namesz > 256) break;
      notes.push({ section: s.name, owner: buf.toString('latin1', nameStart, nameStart + Math.max(0, namesz - 1)), type, desc: buf.subarray(descStart, descStart + descsz) });
      p = next;
    }
  }

  const fileSymbols = [];
  const symtab = sections.find((x) => x.type === 2 /* SHT_SYMTAB */);
  if (symtab && symtab.entsize) {
    const str = sections[symtab.link];
    const n = Math.floor(symtab.size / symtab.entsize);
    for (let i = 0; i < n; i++) {
      const o = symtab.offset + i * symtab.entsize;
      const info = elfClass === 64 ? buf[o + 4] : buf[o + 12];
      if ((info & 0xf) !== 4 /* STT_FILE */) continue;
      fileSymbols.push(str ? cstr(str.offset + u32(o)) : '');
    }
  }
  return { supported: true, elfClass, byteOrder, ...ehdr, machineName: MACHINES[ehdr.eMachine] ?? `EM_${ehdr.eMachine}`, sections, comment, commandLine, notes, fileSymbols, hasSymtab: !!symtab };
}

/**
 * Which linker made the image, from what the linker itself writes.
 *
 * MEASURED 2026-12-07 on gcc-13 and clang-18 links:
 *   lld   writes `Linker: Ubuntu LLD 18.1.3` into .comment.
 *   gold  writes an NT_GNU_GOLD_VERSION note (owner "GNU", type 4, "gold 1.16").
 *   GNU ld writes neither. It is therefore never identified POSITIVELY: an image
 *   with no linker mark is a GNU ld link or an image whose .comment and notes
 *   were stripped, and the two read the same.
 */
export function identifyLinker(id) {
  const lld = id.comment.find((c) => /^Linker: .*\bLLD\b/.test(c));
  if (lld) return { name: 'lld', decidedBy: { field: '.comment', observed: lld } };
  const gold = id.notes.find((n) => n.owner === 'GNU' && n.type === 4);
  if (gold) return { name: 'gold', decidedBy: { field: `${gold.section} Elf_Nhdr owner=GNU type=NT_GNU_GOLD_VERSION(4)`, observed: gold.desc.toString('latin1').replace(/\0+$/, '') } };
  return { name: null, decidedBy: { field: '.comment and SHT_NOTE', observed: 'no linker mark (GNU ld leaves none; so does a stripped .comment)' } };
}

/** Producer strings in .comment. Recorded, not decided: crt objects bring gcc's string into every clang link. */
export function producers(id) {
  return id.comment.map((c) => ({
    text: c,
    kind: /clang version/.test(c) ? 'clang' : /^GCC: /.test(c) ? 'gcc' : /^Linker: /.test(c) ? 'linker' : 'other',
  }));
}

/**
 * A structural trace of link-time optimisation, if there is one.
 *
 * MEASURED 2026-12-07, a.c + b.c each with a static helper:
 *   clang -flto      + lld or gold   STT_FILE "ld-temp.o"
 *   gcc   -flto      + gold          STT_FILE "<artificial>"
 *   gcc   -flto, -frecord-gcc-switches ON THE LINK LINE
 *                                    .GCC.command.line holds a "-fltrans" unit
 *   gcc   -flto, switches on the compile lines only   no .GCC.command.line at all
 *   clang -flto=thin + lld or gold   NOTHING: the source STT_FILE names stay as without LTO
 *   any   -flto      + GNU ld        NOTHING positive: the source names vanish, which a
 *                                    reader that does not know the sources cannot use
 * So the witness is one-sided. Present proves LTO happened; absent proves
 * nothing, and the callers never turn absence into a reading.
 */
export function ltoWitness(id) {
  const w = [];
  for (const f of id.fileSymbols) if (f === 'ld-temp.o' || f === '<artificial>') w.push({ field: '.symtab STT_FILE', observed: f });
  for (const c of id.commandLine) if (/(^|\s)-fltrans(\s|$)/.test(c)) w.push({ field: '.GCC.command.line', observed: c.slice(0, 120) });
  return w;
}

const LINKER_NAMES = { lld: 'lld', 'ld.lld': 'lld', gold: 'gold', 'ld.gold': 'gold', bfd: 'bfd', 'ld.bfd': 'bfd', ld: 'bfd' };
/** A linker as a policy or -fuse-ld= spells it, reduced to lld / gold / bfd, or the name unchanged. */
export function canonicalLinker(name) {
  const base = String(name).replace(/^.*[\\/]/, '').replace(/-\d+(\.\d+)*$/, '');
  return LINKER_NAMES[base] ?? base;
}

/**
 * The toolchain questions a policy may ask of an image.
 *   machine / elfClass / byteOrder   decided from e_ident and e_machine
 *   allowedLinkers                   decided only when the linker left a mark
 *   lto: 'present' | 'absent'        decided only when a witness exists
 */
export function decideToolchain(id, { machine = null, elfClass = null, byteOrder = null, allowedLinkers = null, lto = null } = {}) {
  const out = {};
  if (!id.supported) {
    for (const k of ['target', 'linker', 'lto']) out[k] = rec(`toolchain:${k}`, S.NOT_OBSERVED, [{ field: 'e_ident', observed: id.reason }], id.reason);
    return out;
  }
  if (machine !== null || elfClass !== null || byteOrder !== null) {
    const wantM = machine === null ? null : machineNumber(machine);
    const decidedBy = [
      { field: 'Elf_Ehdr.e_machine', observed: `${id.eMachine} (${id.machineName})`, expected: machine === null ? null : `${wantM} (${MACHINES[wantM] ?? machine})` },
      { field: 'e_ident[EI_CLASS]', observed: id.elfClass, expected: elfClass },
      { field: 'e_ident[EI_DATA]', observed: id.byteOrder, expected: byteOrder },
    ];
    if (machine !== null && wantM === null) {
      out.target = rec('toolchain:target', S.NOT_OBSERVED, decidedBy, `${JSON.stringify(machine)} is not a machine name this reader knows`);
    } else {
      const bad = (wantM !== null && wantM !== id.eMachine) || (elfClass !== null && Number(elfClass) !== id.elfClass)
        || (byteOrder !== null && String(byteOrder).toLowerCase() !== id.byteOrder);
      out.target = rec('toolchain:target', bad ? S.ABSENT : S.PRESENT, decidedBy, null);
    }
  }
  if (Array.isArray(allowedLinkers)) {
    const l = identifyLinker(id);
    const allowed = allowedLinkers.map(canonicalLinker);
    if (l.name === null) {
      out.linker = rec('toolchain:linker', S.NOT_OBSERVED, [l.decidedBy],
        `The image carries no linker mark, so it cannot be compared with [${allowed.join(', ')}]. GNU ld is the linker ` +
        'that leaves none, and a stripped .comment leaves none either.');
    } else {
      out.linker = rec('toolchain:linker', allowed.includes(l.name) ? S.PRESENT : S.ABSENT, [l.decidedBy],
        allowed.includes(l.name) ? null : `linked by ${l.name}; allowed: [${allowed.join(', ')}]`, { linker: l.name });
    }
  }
  if (lto === 'present' || lto === 'absent') {
    const w = ltoWitness(id);
    if (w.length === 0) {
      out.lto = rec('toolchain:lto', S.NOT_OBSERVED, [{ field: '.symtab STT_FILE and .GCC.command.line', observed: id.hasSymtab ? 'no LTO witness' : 'no .symtab' }],
        'No LTO witness. That is what a non-LTO link looks like, and also what ThinLTO through lld and any LTO through ' +
        'GNU ld look like (measured), so absence decides nothing in either direction.');
    } else {
      out.lto = rec('toolchain:lto', lto === 'present' ? S.PRESENT : S.ABSENT, w, lto === 'absent' ? 'the policy says no LTO and the image carries a witness of it' : null);
    }
  } else if (lto !== null) {
    out.lto = rec('toolchain:lto', S.NOT_OBSERVED, [{ field: 'policy', observed: String(lto) }], 'lto must be "present" or "absent"');
  }
  return out;
}
