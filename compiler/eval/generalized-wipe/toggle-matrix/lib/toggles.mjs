/**
 * The toggle list of prereg.json (toggles.list), as the runner applies it.
 * Pure: no compiler, no lab, no file reads (the caller passes the list in).
 *
 * The list is parsed from prereg.json at run time, so this file does not keep a
 * second copy of it. Each entry becomes
 *   { id, flags, compilers, kind: 'flag' | 'sensor', side, entry }
 *   id         the flags without their leading "-f", joined with "+"
 *              ("-fno-tree-dse -fno-dse" -> "no-tree-dse+no-dse"); the sensor
 *              plugin is "sensor"
 *   flags      the flag string handed to compileCell's toggle parameter; null for
 *              the sensor until the buffer-sensor lane publishes its toggle
 *   compilers  the compilers the entry applies to ("gcc only:" / "clang only:")
 *   side       'non-erasure' for the three as-if / UB assumptions, 'erasure' for
 *              the three arms whose job is to keep a final overwrite. Fixed here,
 *              before phase B, and used by the success / refute counts.
 *
 * Rule (prereg toggles.rule): a toggle goes on BOTH sides of a with/without
 * comparison; bodies are never compared across toggles. That rule is enforced
 * by the runner and checked by rows.mjs, not here.
 */

export const COMPILERS = Object.freeze(['clang-18', 'gcc-13']);

/** Toggle ids whose assumption is not about keeping a final overwrite. */
export const NON_ERASURE_IDS = Object.freeze(['wrapv', 'no-delete-null-pointer-checks', 'no-strict-aliasing']);

const FLAG_RE = /^-f[A-Za-z0-9][A-Za-z0-9_=-]*$/;

/** "-fno-tree-dse -fno-dse" -> "no-tree-dse+no-dse". */
export function toggleIdOf(flags) {
  return String(flags).trim().split(/\s+/).map((f) => f.replace(/^-f/, '')).join('+');
}

/** Whitespace-normalised flag string (the form compileCell keys on). */
export function normToggle(t) {
  return typeof t === 'string' ? t.trim().split(/\s+/).filter(Boolean).join(' ') : '';
}

/**
 * Parse prereg.json toggles.list. Throws on an entry it cannot read, so a
 * change to the list cannot be skipped silently.
 */
export function parseToggleList(list) {
  if (!Array.isArray(list) || !list.length) throw new Error('toggles.list is not a non-empty array');
  const out = [];
  for (const raw of list) {
    if (typeof raw !== 'string' || !raw.trim()) throw new Error(`unreadable toggle entry ${JSON.stringify(raw)}`);
    let rest = raw.trim();
    let compilers = [...COMPILERS];
    const only = /^(gcc|clang) only:\s*/.exec(rest);
    if (only) {
      compilers = COMPILERS.filter((c) => c.startsWith(only[1]));
      rest = rest.slice(only[0].length);
    }
    // the flags are the leading "-f..." tokens; anything after (a parenthesis, prose) is commentary
    const toks = rest.split(/\s+/);
    const flags = [];
    for (const t of toks) { if (FLAG_RE.test(t)) flags.push(t); else break; }
    if (flags.length) {
      const f = flags.join(' ');
      const id = toggleIdOf(f);
      out.push({ id, flags: f, compilers, kind: 'flag', side: NON_ERASURE_IDS.includes(id) ? 'non-erasure' : 'erasure', entry: raw });
    } else if (/\bsensor\b/.test(rest)) {
      out.push({ id: 'sensor', flags: null, compilers, kind: 'sensor', side: 'erasure', entry: raw });
    } else {
      throw new Error(`toggle entry without flags and not the sensor: ${JSON.stringify(raw)}`);
    }
  }
  const ids = out.map((t) => t.id);
  if (new Set(ids).size !== ids.length) throw new Error(`duplicate toggle ids ${ids.join(', ')}`);
  for (const id of NON_ERASURE_IDS) if (!ids.includes(id)) throw new Error(`the list no longer holds ${id}; NON_ERASURE_IDS must be revisited`);
  return out;
}

/**
 * The buffer-sensor lane's toggle, from the parsed JSON of its toggle.json.
 * Accepts {toggle: "<flags>"} (optionally with compiler: "clang-18") or
 * {"clang-18": "<flags>"}. The buffer-sensor lane's file (schema
 * gw-buffer-sensor-toggle-v1) also names fnPlaceholder, a token in the flags
 * that must be replaced with the target function's name per compile, and the
 * plugin's sha256. Returns {flags, fnPlaceholder, pluginSha256} or null.
 */
export function sensorToggleFrom(json) {
  if (!json || typeof json !== 'object') return null;
  let flags = null;
  if (typeof json.toggle === 'string' && json.toggle.trim()) {
    if (json.compiler && json.compiler !== 'clang-18') return null;
    flags = normToggle(json.toggle);
  } else if (typeof json['clang-18'] === 'string' && json['clang-18'].trim()) flags = normToggle(json['clang-18']);
  if (!flags) return null;
  const ph = typeof json.fnPlaceholder === 'string' && json.fnPlaceholder ? json.fnPlaceholder : null;
  if (ph && !flags.includes(ph)) throw new Error(`sensor toggle names fnPlaceholder ${ph} but its flags do not contain it`);
  return { flags, fnPlaceholder: ph, pluginSha256: typeof json.pluginSha256 === 'string' ? json.pluginSha256 : null };
}

/** The flag string of toggle `t` for target function `fn` (the sensor's placeholder replaced). */
export function flagsFor(t, fn) {
  if (!t.fnPlaceholder) return normToggle(t.flags);
  if (typeof fn !== 'string' || !/^[A-Za-z_]\w*$/.test(fn)) throw new Error(`toggle ${t.id} needs a target function name, got ${JSON.stringify(fn)}`);
  return normToggle(t.flags.split(t.fnPlaceholder).join(fn));
}

/**
 * The toggles that apply to `compiler`, flags resolved. The sensor is dropped
 * (and reported in `unavailable`) while its flag string is unknown. `sensor` is
 * sensorToggleFrom's result (a bare flag string is accepted too).
 */
export function togglesFor(compiler, toggles, { sensor = null } = {}) {
  const applied = [], unavailable = [];
  const s = typeof sensor === 'string' ? { flags: normToggle(sensor), fnPlaceholder: null, pluginSha256: null } : sensor;
  for (const t of toggles) {
    if (!t.compilers.includes(compiler)) continue;
    if (t.kind === 'sensor') {
      if (s && s.flags) applied.push({ ...t, flags: s.flags, fnPlaceholder: s.fnPlaceholder || null, pluginSha256: s.pluginSha256 || null });
      else unavailable.push(t.id);
    } else applied.push({ ...t, flags: normToggle(t.flags), fnPlaceholder: null });
  }
  return { applied, unavailable };
}

/**
 * Does the list toggle `listFlags` imply the spec flag `specFlag`?
 * Equal flags, or a single "-f<x>" whose specialisation "-f<x>-<y>" the spec
 * names (GCC and clang document -fno-builtin-<function> as a narrowing of
 * -fno-builtin). Structural on flag strings; no function name is compared.
 */
export function covers(listFlags, specFlag) {
  const l = normToggle(listFlags), s = normToggle(specFlag);
  if (!l || !s) return false;
  if (l === s) return true;
  if (l.includes(' ') || s.includes(' ')) return false;
  return s.startsWith(`${l}-`) && s.length > l.length + 1;
}

/** The ids of the list toggles that cover every flag of `specFlags` (array or string). */
export function mapSpecFlags(specFlags, toggles) {
  const flags = Array.isArray(specFlags) ? specFlags : normToggle(specFlags).split(' ').filter(Boolean);
  if (!flags.length) return [];
  return toggles.filter((t) => t.kind === 'flag' && flags.every((f) => covers(t.flags, f) || normToggle(t.flags) === normToggle(flags.join(' ')))).map((t) => t.id);
}

/** A display form of a toggle for tracked files: the sensor's flags hold a lab path and are never written. */
export function publicToggle(t) {
  const out = { id: t.id, flags: t.kind === 'sensor' ? '<lab plugin path, not recorded>' : t.flags, compilers: t.compilers, side: t.side };
  if (t.kind === 'sensor' && t.pluginSha256) out.pluginSha256 = t.pluginSha256;
  return out;
}
