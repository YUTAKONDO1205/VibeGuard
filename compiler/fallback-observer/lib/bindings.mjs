// The binding file: which function of the user's code carries a property.
//
// `policy.properties[]` has an id and a kind and nothing else that says where the
// property is, and `ir-checkpoints` counts call sites in ONE named function. The
// link between the two is something only the author of the code knows, so it is
// written down in a file and every key of it is checked: a misspelt key that was
// skipped would be a question nobody asked, reported as an answer.

import { dirname, resolve } from 'node:path';

export const BINDINGS_SCHEMA_VERSION = 'vibeguard.fallback-observer-bindings/1';

/** The binding file or the command line is wrong. Exit 4: interfaces.md section 7. */
export class BadInput extends Error {}

const FUNCTION_NAME = /^[A-Za-z_$.][\w$.]*$/;

/** Each site costs at least one run of the code generator. */
export const MAX_SITES = 16;

const COMMON_KEYS = ['unit', 'property', 'function', 'control', 'effectSymbols'];

/** The keys an entry has beyond the common ones, by the extractor its property is read with. */
const KEYS_BY_EXTRACTOR = {
  'ir.wipe-effect': { required: ['sites'], optional: [] },
  'ir.guarded-call': { required: ['sites'], optional: [] },
  'ir.required-callee': { required: ['sites'], optional: [] },
  'ir.dominating-call': { required: ['useSymbols', 'negativeControl'], optional: ['useArgument', 'validatorArgument'] },
};

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * Catalogue id -> extractor, for the must-survive entries the catalogue calls
 * implemented. Read from `compiler/schema/properties.json` and not from the
 * binding file, so that a property cannot be bound to a reading of something else.
 */
export function mustSurviveExtractors(catalogue) {
  const out = new Map();
  for (const p of catalogue?.properties ?? []) {
    if (p.kind === 'must-survive' && p.status === 'implemented' && typeof p.extractor === 'string') out.set(p.id, p.extractor);
  }
  return out;
}

function checkSites(sites, where) {
  if (!Array.isArray(sites) || sites.length === 0 || sites.length > MAX_SITES) {
    throw new BadInput(`${where} is not a list of 1 to ${MAX_SITES} calls, each { "line": …, "text": … }`);
  }
  for (const [i, site] of sites.entries()) {
    const keys = isObject(site) ? Object.keys(site).sort().join() : null;
    if (keys !== 'line,text' || !(Number.isInteger(site.line) && site.line >= 1)
      || typeof site.text !== 'string' || site.text.trim() === '' || /[\r\n]/.test(site.text)) {
      throw new BadInput(`${where}[${i}] is not { "line": <line number>, "text": <the call, as that line has it> }`);
    }
  }
}

/**
 * Parse and check a whole binding file. An entry for another unit is checked as
 * strictly as one for this unit: it is the same file, and the mistake is the same
 * mistake whichever unit happens to be compiled first.
 *
 * @throws {BadInput}
 */
export function parseBindings(text, extractors) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    throw new BadInput(`the binding file is not JSON (${err.message})`);
  }
  if (!isObject(doc) || doc.schemaVersion !== BINDINGS_SCHEMA_VERSION || !Array.isArray(doc.functions)) {
    throw new BadInput(`the binding file is not a ${BINDINGS_SCHEMA_VERSION} document with a functions array`);
  }
  for (const key of Object.keys(doc)) {
    if (!['schemaVersion', 'functions'].includes(key)) throw new BadInput(`the binding file has an unknown key ${JSON.stringify(key)}`);
  }
  const seen = new Set();
  return doc.functions.map((entry, i) => {
    const where = `functions[${i}]`;
    if (!isObject(entry)) throw new BadInput(`${where} is not an object`);
    const extractor = extractors.get(entry.property);
    if (extractor === undefined) {
      throw new BadInput(`${where}.property ${JSON.stringify(entry.property)} is not a must-survive property the catalogue calls implemented`);
    }
    const extra = KEYS_BY_EXTRACTOR[extractor];
    if (extra === undefined) throw new BadInput(`${where}.property ${entry.property} is read with ${extractor}, which this observer does not drive`);
    const required = [...COMMON_KEYS, ...extra.required];
    for (const key of required) if (!(key in entry)) throw new BadInput(`${where} (${entry.property}) has no ${key}`);
    for (const key of Object.keys(entry)) {
      if (!required.includes(key) && !extra.optional.includes(key)) {
        throw new BadInput(`${where} has the key ${JSON.stringify(key)}, which ${entry.property} (${extractor}) does not take`);
      }
    }
    if (typeof entry.unit !== 'string' || entry.unit.length === 0) throw new BadInput(`${where}.unit is not a path`);
    for (const key of ['function', 'control', ...(extra.required.includes('negativeControl') ? ['negativeControl'] : [])]) {
      if (typeof entry[key] !== 'string' || !FUNCTION_NAME.test(entry[key])) {
        throw new BadInput(`${where}.${key} is not a function name as it is spelled in the IR`);
      }
    }
    // The plugin writes no record when two of its roles are one function.
    const roles = [entry.function, entry.control, ...('negativeControl' in entry ? [entry.negativeControl] : [])];
    if (new Set(roles).size !== roles.length) throw new BadInput(`${where} names one function in two of its roles`);
    for (const key of ['effectSymbols', ...(extra.required.includes('useSymbols') ? ['useSymbols'] : [])]) {
      const list = entry[key];
      if (!Array.isArray(list) || list.length === 0 || list.some((s) => typeof s !== 'string' || !FUNCTION_NAME.test(s))) {
        throw new BadInput(`${where}.${key} is not a non-empty list of symbol names`);
      }
    }
    if ('sites' in entry) checkSites(entry.sites, `${where}.sites`);
    for (const key of ['useArgument', 'validatorArgument']) {
      if (key in entry && !(Number.isInteger(entry[key]) && entry[key] >= 0 && entry[key] <= 99)) {
        throw new BadInput(`${where}.${key} is not an argument index`);
      }
    }
    const identity = JSON.stringify([entry.unit, entry.property, entry.function]);
    if (seen.has(identity)) throw new BadInput(`${where} repeats ${entry.property} for ${entry.function} in ${entry.unit}`);
    seen.add(identity);
    return { ...entry, extractor };
  });
}

/**
 * The entries about one unit. `unit` in the file is relative to the file;
 * `--unit` is the source as the command line spelled it, relative to the
 * directory the compiler was run in.
 */
export function bindingsForUnit(bindings, { bindingsPath, unit, cwd }) {
  const want = resolve(cwd, unit);
  return bindings.filter((b) => resolve(dirname(bindingsPath), b.unit) === want);
}

/**
 * Where on its line each declared call is, counted in bytes from 1 as clang counts
 * columns.
 *
 * The text is looked up and not trusted: a line number goes stale with the first
 * edit above it, and the call it then names is another one, or none, which would
 * be reported as a lost property.
 *
 * @param {Buffer} source the unit's source file
 * @returns {{line: number, from: number, to: number}[]}
 * @throws {BadInput}
 */
export function declaredPlaces(source, b) {
  const lines = source.toString('latin1').split('\n');
  const places = (b.sites ?? []).map(({ line, text }) => {
    const wanted = Buffer.from(text, 'utf8').toString('latin1');
    const from = (lines[line - 1] ?? '').indexOf(wanted);
    if (from < 0) {
      const now = lines.flatMap((l, i) => (l.includes(wanted) ? [i + 1] : []));
      throw new BadInput(`line ${line} of ${b.unit} does not have ${JSON.stringify(text)}`
        + `${now.length > 0 ? `; line ${now.slice(0, 5).join(', ')} does` : ''}. Correct the entry for ${b.function}`);
    }
    if (lines[line - 1].includes(wanted, from + 1)) {
      throw new BadInput(`line ${line} of ${b.unit} has ${JSON.stringify(text)} more than once. Give more of the line in the entry for ${b.function}`);
    }
    return { from: from + 1, line, to: from + wanted.length };
  });
  for (const [i, a] of places.entries()) {
    if (places.slice(0, i).some((o) => o.line === a.line && o.from <= a.to && a.from <= o.to)) {
      throw new BadInput(`two of the sites of ${b.function} overlap on line ${a.line} of ${b.unit}`);
    }
  }
  return places;
}

/** Does the file say that its lines are the lines of another one? Then the IR's line numbers are not this file's. */
export const hasLineDirectives = (source) => /^[ \t]*#[ \t]*(?:line[ \t]+)?\d/m.test(source.toString('latin1'));

/** The `OBS_*` the plugin is configured with (compiler/llvm-pass/src/IrCheckpoints.cpp). */
export function pluginEnv(b, { out, unit }) {
  const env = {
    OBS_CONTROL_FN: b.control,
    OBS_EFFECT_SYMBOLS: b.effectSymbols.join(','),
    OBS_EXTRACTOR: b.extractor,
    OBS_FIXTURE_REL: unit,
    OBS_OUT: out,
    OBS_PROPERTY_ID: b.property,
    OBS_TARGET_FN: b.function,
  };
  if (b.extractor === 'ir.dominating-call') {
    env.OBS_NEGATIVE_CONTROL_FN = b.negativeControl;
    env.OBS_USE_SYMBOLS = b.useSymbols.join(',');
    env.OBS_USE_ARG = String(b.useArgument ?? 0);
    env.OBS_VALIDATOR_ARG = String(b.validatorArgument ?? 0);
  }
  return env;
}
