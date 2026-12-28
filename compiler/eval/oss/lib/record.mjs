/**
 * data/observed.json: what is tracked, how a new run is held against it, and
 * the README table drawn from it.
 *
 * Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).
 */
import { wipeLeft } from './observe.mjs';

export const RECORD_SCHEMA = 'oss-observed-v2';

/** The passes after which a function had fewer counted calls than before and still had some, so that its state says nothing. */
export function fallsIn(history) {
  const steps = history.map((h) => /^(before|after) (.+): (\d+) \S+$/.exec(h)).map((m) => ({ pass: m[2], n: Number(m[3]) }));
  return steps.slice(1).map((s, i) => ({ pass: s.pass, from: steps[i].n, to: s.n })).filter((f) => f.to > 0 && f.to < f.from);
}

/** One reading in one line, for a person who watches a run. */
export function renderReading(x) {
  return `${x.state} (${x.count}, ${x.without.count} without its wipes${wipeLeft(x) ? '' : ': NO WIPE LEFT'}`
    + `${fallsIn(x.history).map((f) => `; fell from ${f.from} to ${f.to} at ${f.pass}`).join('')})`;
}

/** Counts over the projects, so that no sentence has to be counted by hand. */
export function countsOf(projects) {
  const n = (f) => projects.filter(f).length;
  const functions = projects.flatMap((p) => [p.subject, p.control]);
  return {
    projects: projects.length,
    subjectPresent: n((p) => p.subject.state === 'PRESENT'),
    subjectLost: n((p) => p.subject.state === 'LOST'),
    // Not the same as PRESENT: a memset that is no wipe is counted too.
    subjectWipeLeft: n((p) => wipeLeft(p.subject)),
    controlPresent: n((p) => p.control.state === 'PRESENT'),
    controlOurs: n((p) => p.control.origin === 'ours'),
    deadWipeLost: n((p) => p.deadWipe.dead.state === 'LOST'),
    objectIdentical: n((p) => p.object.identicalWithObserver),
    // Functions, not projects: subjects and controls alike.
    absentAtFirst: functions.filter((x) => x.history[0]?.endsWith(' ABSENT')).length,
    presentWithoutWipes: functions.filter((x) => x.without.state === 'PRESENT').length,
    fell: functions.filter((x) => fallsIn(x.history).length).length,
  };
}

export function buildRecord({ date, compiler, libc, observerSha256, recipe, projects }) {
  return {
    schemaVersion: RECORD_SCHEMA,
    date,
    whatThisIs: 'One translation unit, one subject and one control function per project, compiled with clang-18 and '
      + 'the project\'s own flags. A state is the number of wipe calls the observer counted in one function at the end '
      + 'of the IR pipeline. It is not a statement about the rest of the project, about other flags, or about the '
      + 'linked program.',
    // `compiler` decides whether a later run is comparable. The other two say what
    // was used; the observer's digest changes with every build directory.
    toolchain: { compiler, libc, observerSha256 },
    recipe,
    counts: countsOf(projects),
    projects,
  };
}

/** Why a parsed file is not a record this can compare with; empty when it is one. */
export function recordProblems(record) {
  if (record?.schemaVersion !== RECORD_SCHEMA) return [`its schemaVersion is ${record?.schemaVersion}, not ${RECORD_SCHEMA}`];
  if (!Array.isArray(record.projects)) return ['it has no projects'];
  const ids = record.projects.map((p) => p?.id);
  if (new Set(ids).size !== ids.length) return ['it names a project twice'];
  let counts;
  try { counts = countsOf(record.projects); } catch (e) { return [`a project in it is not whole: ${e.message}`]; }
  return JSON.stringify(counts) === JSON.stringify(record.counts) ? [] : ['its counts are not those of its projects'];
}

function flatten(v, at = '', out = new Map()) {
  if (v && typeof v === 'object' && Object.keys(v).length) {
    for (const [k, x] of Object.entries(v)) flatten(x, at ? `${at}.${k}` : k, out);
  } else out.set(at, JSON.stringify(v));
  return out;
}

/** Every field in which two results differ, as `path: recorded -> measured`. */
export function differences(recorded, measured) {
  const a = flatten(recorded);
  const b = flatten(measured);
  return [...new Set([...a.keys(), ...b.keys()])]
    .filter((k) => a.get(k) !== b.get(k))
    .map((k) => `${k}: ${a.get(k) ?? '(absent)'} -> ${b.get(k) ?? '(absent)'}`);
}

/**
 * Hold a run against the record.
 *
 * A project with no result is never equal, whatever the reason it has none; nor
 * is one the record does not know. Under another compiler, or from another
 * recipe, a difference and an agreement both answer a question nobody asked, so
 * neither is counted.
 *
 * @param {object} a
 * @param {object} a.record
 * @param {string[]} a.asked      the ids this run was asked for
 * @param {Map<string, {result?: object, notMeasured?: string}>} a.run
 * @param {string|null} a.incomparable  why the run cannot be compared, or null
 */
export function compareRun({ record, asked, run, incomparable }) {
  const rows = asked.map((id) => {
    const got = run.get(id);
    if (!got?.result) return { id, status: 'NOT_MEASURED', detail: [got?.notMeasured ?? 'no result'] };
    const was = record.projects.find((p) => p.id === id);
    if (!was) return { id, status: 'NOT_RECORDED', detail: ['the record has no such project'] };
    const detail = differences(was, got.result);
    if (incomparable) return { id, status: 'NOT_COMPARABLE', detail: [incomparable, ...detail] };
    return { id, status: detail.length ? 'DIFFERS' : 'EQUAL', detail };
  });
  const any = (...s) => rows.some((r) => s.includes(r.status));
  let exit = 0;
  if (rows.length === 0 || any('NOT_MEASURED', 'NOT_RECORDED', 'NOT_COMPARABLE')) exit = 3;
  if (any('DIFFERS')) exit = 2;
  return { rows, exit };
}

const calls = (x) => Object.entries(x.counted).map(([k, n]) => `${n} \`${k}\``).join(', ') || 'none';

/** The README's results table. test/data.test.mjs compares the README with this and with the two below. */
export function renderTable(record, doc) {
  const rows = record.projects.map((r) => {
    const p = doc.projects.find((x) => x.id === r.id);
    const cell = (role) => `\`${p[role].display}\`: ${r[role].state}, ${calls(r[role])}`;
    return `| ${p.name} | ${p.tag} | \`${r.unit}\` | ${cell('subject')} | ${cell('control')}${r.control.origin === 'ours' ? ', **ours**' : ''} `
      + `| ${r.deadWipe.dead.state} at ${r.deadWipe.dead.firstLossPass ?? '-'} | ${r.object.identicalWithObserver ? 'identical' : 'DIFFERS'} |`;
  });
  return ['| project | tag | unit | subject | control | our dead wipe, same flags | object with the observer |',
    '|---|---|---|---|---|---|---|', ...rows].join('\n');
}

/** The same functions with their wipes taken out of the source: which lines, and what is still counted. */
export function renderWithout(record, doc) {
  const rows = record.projects.flatMap((r) => {
    const p = doc.projects.find((x) => x.id === r.id);
    return ['subject', 'control'].map((role) => {
      const lines = p[role].wipes.map((w) => `${w.file ? `\`${w.file}\` ` : ''}${w.line}`).join(', ');
      const x = r[role];
      return `| ${p.name} | \`${p[role].display}\` | ${lines} | ${x.count} | ${x.without.count} | ${x.without.state}${x.without.count ? `, ${calls(x.without)}` : ''} |`;
    });
  });
  return ['| project | function | lines taken out | calls counted | without them | which then reads |', '|---|---|---|---|---|---|', ...rows].join('\n');
}

/** Every pass that left a function with fewer counted calls than it found, and why that was not the wipe. */
export function renderFalls(record, doc) {
  return record.projects.flatMap((r) => ['subject', 'control'].flatMap((role) => fallsIn(r[role].history).map((f) => {
    const p = doc.projects.find((x) => x.id === r.id);
    return `- ${p.name}, \`${p[role].display}\`: from ${f.from} to ${f.to} at ${f.pass}: ${p[role].fall ?? 'NOT EXPLAINED'}.`;
  }))).join('\n');
}

export function renderHeadline(record) {
  const c = record.counts;
  return `${c.projects} projects: ${c.subjectPresent} subjects PRESENT, ${c.subjectLost} LOST, and ${c.subjectWipeLeft} with more wipe calls left than `
    + `without their wipes; ${c.controlPresent} controls PRESENT (${c.controlOurs} of them ours); `
    + `our dead wipe LOST under ${c.deadWipeLost} of the ${c.projects} compile lines; `
    + `${c.objectIdentical} objects byte-identical with and without the observer.`;
}
