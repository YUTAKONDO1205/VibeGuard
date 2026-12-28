// The program as the driver runs it: a child process, its exit code and its stdout.
//
// The rule under test is that there is no third outcome. Either one JSON document
// is on stdout and the code is 0, or stdout is empty and the code is not. The
// tools here are stand-ins (a shell script in place of `opt`); the real ones are
// in ../test-plugin.

import test from 'node:test';
import assert from 'node:assert/strict';

import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseObservation, usable } from '../../driver/lib/fallback.mjs';
import { BINDINGS_SCHEMA_VERSION } from '../lib/bindings.mjs';

const OBSERVER = fileURLToPath(new URL('../observer.mjs', import.meta.url));
const needsShell = process.platform === 'win32' ? 'the stand-in for opt is a shell script' : undefined;

const AUDIT = {
  unit: 'a.c', property: 'survive.audit-record', function: 'serve', control: 'serve_control', effectSymbols: ['write_audit_record'],
  sites: [{ line: 2, text: 'write_audit_record(1)' }],
};
const SOURCE = 'void serve(void) {\n  write_audit_record(1);\n}\n';
const IR = `source_filename = "a.c"
define dso_local void @serve() !dbg !3 {
  call void @write_audit_record(i32 1), !dbg !4
  ret void, !dbg !4
}

!1 = !{!"clang version 18.1.3"}
!3 = distinct !DISubprogram(name: "serve", scope: !2, file: !2, line: 1, unit: !0)
!4 = !DILocation(line: 2, column: 3, scope: !3)
`;
const counts = { effect: 1, effectCallSites: 1, unitPresent: true, zeroStores: 0 };
const RECORD = {
  control: { held: true, postOptIr: counts, preOptIr: counts },
  controlUnit: 'serve_control',
  extractor: 'ir.required-callee',
  propertyId: 'survive.audit-record',
  schemaVersion: 'ir-checkpoints-v0',
  subject: { postOptIr: counts, preOptIr: counts },
  subjectUnit: 'serve',
  verdict: { state: 'PRESENT' },
};

/** Run the observer in a directory with everything it needs, minus what `over` takes away. */
function run(t, { argv, bindings = [AUDIT], env = {}, ir = IR, observer = OBSERVER, record = RECORD, script, source = SOURCE } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'vg-fallback-observer-test-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const temp = join(dir, 'tmp');
  const file = (name, text) => { writeFileSync(join(dir, name), text); return join(dir, name); };
  mkdirSync(temp);
  file('a.ll', ir);
  if (source !== null) file('a.c', source);
  file('record.json', typeof record === 'string' ? record : JSON.stringify(record));
  const opt = file('opt.sh', script ?? '#!/bin/sh\ncat "$(dirname "$0")/record.json" > "$OBS_OUT"\n');
  chmodSync(opt, 0o755);
  const base = { ...process.env };
  for (const k of Object.keys(base)) if (/^(VG_FALLBACK|OBS)_/.test(k)) delete base[k];
  const r = spawnSync(process.execPath, [observer, ...(argv ?? ['--profile', '-O2', '--unit', 'a.c', '--ir', 'a.ll'])], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...base,
      TEMP: temp,
      TMP: temp,
      TMPDIR: temp,
      VG_FALLBACK_BINDINGS: file('bindings.json', typeof bindings === 'string' ? bindings
        : JSON.stringify({ schemaVersion: BINDINGS_SCHEMA_VERSION, functions: bindings })),
      VG_FALLBACK_OPT: opt,
      VG_FALLBACK_PLUGIN: file('plugin.so', 'stand-in'),
      ...env,
    },
  });
  assert.deepEqual(readdirSync(temp), [], 'the observer left files behind');
  // The driver copies the start of stderr into the evidence record.
  assert.equal(r.stderr.includes(dir), false, `a directory of this machine in the message: ${r.stderr}`);
  return r;
}

function refused(r, code, why) {
  assert.equal(r.stdout, '', 'a refusal with something on stdout');
  assert.equal(r.status, code, r.stderr);
  assert.match(r.stderr, why);
}

test('the command line and the binding file: exit 4', (t) => {
  refused(run(t, { argv: [] }), 4, /all required/);
  refused(run(t, { argv: ['--profile', '-O2', '--unit', 'a.c'] }), 4, /all required/);
  refused(run(t, { argv: ['--profile', '-O2', '--unit', 'a.c', '--ir', 'a.ll', '--quiet', '1'] }), 4, /usage/);
  refused(run(t, { bindings: '{' }), 4, /not JSON/);
  refused(run(t, { bindings: [{ ...AUDIT, sties: 2 }] }), 4, /sties/);
  // Not a level, and one the driver could only have got from `-Ofast`.
  for (const level of ['banana', '-Ofast']) {
    refused(run(t, { argv: ['--profile', level, '--unit', 'a.c', '--ir', 'a.ll'] }), 4, /is not a level this observer knows/);
  }
  refused(run(t, { env: { VG_FALLBACK_BINDINGS: '' } }), 4, /VG_FALLBACK_BINDINGS is not set/);
  refused(run(t, { env: { VG_FALLBACK_PLUGIN: '' } }), 4, /VG_FALLBACK_PLUGIN is not set/);
});

test('run through a symlink it still answers, and not with exit 0 and silence', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'vg-fallback-observer-link-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  // A junction is the kind of link Windows lets anybody make.
  symlinkSync(join(OBSERVER, '..'), join(dir, 'linked'), 'junction');
  refused(run(t, { argv: [], observer: join(dir, 'linked', 'observer.mjs') }), 4, /all required/);
});

test('something the reading needs is not there: exit 3', (t) => {
  refused(run(t, { env: { VG_FALLBACK_PLUGIN: join('no', 'such', 'plugin.so') } }), 3, /does not exist/);
  refused(run(t, { env: { VG_FALLBACK_OPT: 'opt-that-is-not-installed' } }), 3, /could not be run/);
  refused(run(t, { env: { VG_FALLBACK_OPT: join(tmpdir(), 'no-such-directory', 'opt-18') } }), 3, /^fallback-observer: opt-18 could not be run/);
  refused(run(t, { argv: ['--profile', '-O2', '--unit', 'b.c', '--ir', 'a.ll'] }), 3, /no entry for b\.c/);
  refused(run(t, { argv: ['--profile', '-O2', '--unit', 'a.c', '--ir', 'missing.ll'] }), 3, /could not be read/);
  refused(run(t, { ir: `${IR}!9 = !{i32 1, !"ThinLTO", i32 0}\n` }), 3, /LTO/);
  refused(run(t, { source: null }), 3, /the source could not be read/);
  refused(run(t, { source: `#line 1 "a.y"\n${SOURCE}` }), 3, /#line directives/);
});

test('the IR of another file is not an answer about this one: exit 3', (t) => {
  refused(run(t, { ir: IR.replace('"a.c"', '"b.c"') }), 3, /made from b\.c and --unit is a\.c/);
  refused(run(t, { ir: IR.replace(/^source_filename.*\n/, '') }), 3, /made from no file/);
});

test('what the plugin did or did not write: exit 3', { skip: needsShell }, (t) => {
  refused(run(t, { script: '#!/bin/sh\nexit 0\n' }), 3, /wrote no record for serve/);
  refused(run(t, { script: '#!/bin/sh\necho broken >&2\nexit 1\n' }), 3, /exited 1: broken/);
  refused(run(t, { script: '#!/bin/sh\n: > "$OBS_OUT"\n' }), 3, /not JSON/);
  refused(run(t, { record: { ...RECORD, schemaVersion: 'ir-checkpoints-v9' } }), 3, /ir-checkpoints-v9/);
  refused(run(t, { record: { ...RECORD, control: { ...RECORD.control, held: false } } }), 3, /control did not hold/);
  refused(run(t, { record: { ...RECORD, verdict: { state: 'LOST' } } }), 3, /LOST/);
  refused(run(t, { ir: IR.replaceAll(', !dbg !4', '').replace(' !dbg !3', '') }), 3, /line tables/);
  refused(run(t, { argv: ['--profile', '-O0', '--unit', 'a.c', '--ir', 'a.ll'] }), 3, /not marked optnone/);
  // The entry is out of date: the source has a line more than when it was written.
  refused(run(t, { source: `\n${SOURCE}` }), 4, /line 2 of a\.c does not have .*; line 3 does/);
  // The record says one call and the IR text has none: two readers of one file disagree.
  refused(run(t, { ir: IR.replace('@write_audit_record(', '@something_else(') }), 3, /counted 1 effect call\(s\) in serve and 0/);
});

test('a reading the driver accepts, and one property with two functions is one answer', { skip: needsShell }, (t) => {
  const one = run(t);
  assert.equal(one.status, 0, one.stderr);
  const parsed = parseObservation(one.stdout);
  assert.equal(parsed.ok, true, parsed.detail);
  assert.equal(parsed.clang, '18.1.3');
  assert.equal(usable(parsed.byId.get('survive.audit-record')), true);
  assert.equal(parsed.byId.get('survive.audit-record').finalState, 'PRESENT');
  assert.match(JSON.parse(one.stdout).observer.read, /the IR handed in/);

  // The second function has lost one of its two calls. The driver keeps one entry
  // per id, so the first answer must not come out on its own.
  const other = { ...AUDIT, function: 'serve_twice', sites: [{ line: 5, text: 'write_audit_record(2)' }, { line: 6, text: 'write_audit_record(3)' }] };
  const both = run(t, {
    bindings: [other, AUDIT],
    ir: `${IR}${IR.split('\n').slice(1, 5).join('\n').replace('@serve(', '@serve_twice(').replace('!3 {', '!5 {').replaceAll('!dbg !4', '!dbg !6')}
!5 = distinct !DISubprogram(name: "serve_twice", scope: !2, file: !2, line: 4, unit: !0)
!6 = !DILocation(line: 5, column: 3, scope: !5)
`,
    script: '#!/bin/sh\nsed "s/\\"subjectUnit\\":\\"serve\\"/\\"subjectUnit\\":\\"$OBS_TARGET_FN\\"/" "$(dirname "$0")/record.json" > "$OBS_OUT"\n',
    source: `${SOURCE}void serve_twice(void) {\n  write_audit_record(2);\n  write_audit_record(3);\n}\n`,
  });
  assert.equal(both.status, 0, both.stderr);
  const { properties } = JSON.parse(both.stdout);
  assert.equal(properties.length, 1);
  assert.deepEqual(properties[0].readings.map((r) => r.state), ['ABSENT', 'PRESENT']);
  assert.equal(properties[0].finalState, 'ABSENT');
});

test('a plugin setting from the caller\'s environment does not reach the plugin', { skip: needsShell }, (t) => {
  const r = run(t, {
    env: { OBS_LEVEL_TAG: 'from-outside', OBS_PLANT: '1' },
    script: '#!/bin/sh\nif env | grep -q "^OBS_LEVEL_TAG\\|^OBS_PLANT"; then echo leaked >&2; exit 1; fi\ncat "$(dirname "$0")/record.json" > "$OBS_OUT"\n',
  });
  assert.equal(r.status, 0, r.stderr);
});
