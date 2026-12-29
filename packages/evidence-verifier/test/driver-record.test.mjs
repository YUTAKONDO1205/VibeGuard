import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { verifyDriverRecord } from '../src/driver-record.mjs';
import { ARTIFACT_BYTES, driverRecord, linksUnavailable, makeLink, scratchDir } from './_fixture.mjs';

const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(PACKAGE, 'bin', 'verify-driver-record.mjs');
const ids = (result) => result.findings.map((f) => f.id);
const nameOf = (record) => `driver-${record.evidenceDigest.slice(0, 16)}.json`;

/** A build tree with the artefact in it, and the record beside it. */
function withBuild(body) {
  const scratch = scratchDir('eca-driver-');
  const root = join(scratch.dir, 'tree');
  mkdirSync(join(root, 'out'), { recursive: true });
  writeFileSync(join(root, 'out', 'wipe.o'), ARTIFACT_BYTES);
  try {
    body(root, scratch.dir);
  } finally {
    scratch.dispose();
  }
}

const check = (record, root = null) => verifyDriverRecord(record, { root, fileName: nameOf(record) });

function cli(record, dir, ...args) {
  const file = join(dir, nameOf(record));
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
  const r = spawnSync(process.execPath, [CLI, '--record', file, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('an intact record of a clean run, with its artefacts under the root, is CLEAN and exit 0', () => {
  withBuild((root, dir) => {
    const record = driverRecord();
    const result = check(record, root);
    assert.deepEqual(result.findings, []);
    assert.deepEqual(result.unchecked, []);
    assert.equal(result.verdict, 'VERIFIED_CLEAN');
    assert.ok(result.checked.includes('file name'));
    assert.equal(cli(record, dir, '--root', root).code, 0);
  });
});

test('clean never says a property holds, in words or in the JSON', () => {
  withBuild((root, dir) => {
    const record = driverRecord();
    assert.equal(record.checks.properties.verdict, 'all-requested-reachable');
    const { propertiesCheck } = check(record, root);
    assert.equal(propertiesCheck.propertyHolds, 'NOT_ESTABLISHED');
    assert.equal(propertiesCheck.meaning, 'catalogue-check');
    const shown = cli(record, dir, '--root', root);
    assert.match(shown.out, /all-requested-reachable\. checks\.properties is a CATALOGUE check/);
    assert.match(shown.out, /not that any property holds in the artefact/);
    assert.match(shown.out, /observation: the driver's, above\. This verifier did not read the artefact/);
  });
});

test('no --root: the artefacts were not looked at, and that is exit 3', () => {
  withBuild((root, dir) => {
    const record = driverRecord();
    const result = check(record);
    assert.equal(result.verdict, 'VERIFICATION_INCOMPLETE');
    assert.match(result.unchecked.join(), /no --root was given/);
    assert.equal(cli(record, dir).code, 3);
    assert.equal(cli(record, dir, '--root', join(dir, 'nope')).code, 3);
  });
});

test('one edited field is exit 4, and nothing else is read out of the record', () => {
  withBuild((root, dir) => {
    const record = driverRecord();
    record.policy.failOn = 'critical';
    const result = check(record, root);
    assert.deepEqual(ids(result), ['VG-ART-050']);
    assert.deepEqual(result.unchecked, ['*']);
    assert.equal(cli(record, dir, '--root', root).code, 4);
    const bare = driverRecord();
    delete bare.evidenceDigest;
    assert.deepEqual(ids(verifyDriverRecord(bare, { root })), ['VG-ART-050']);
    const broken = driverRecord();
    broken.exitCode = 0.5;
    assert.equal(verifyDriverRecord(broken, { root }).verdict, 'EVIDENCE_MISMATCH');
  });
});

test("a record edited and sealed again under the old name is caught by the name", () => {
  withBuild((root, dir) => {
    const original = driverRecord();
    const edited = driverRecord((r) => { r.invocation.argv = ['-O0']; });
    const result = verifyDriverRecord(edited, { root, fileName: nameOf(original) });
    assert.deepEqual(ids(result), ['VG-ART-094']);
    const file = join(dir, nameOf(original));
    writeFileSync(file, JSON.stringify(edited));
    assert.equal(spawnSync(process.execPath, [CLI, '--record', file, '--root', root]).status, 4);
    // Under a name that carries no digest there is nothing to compare.
    assert.equal(verifyDriverRecord(edited, { root, fileName: 'copy.json' }).verdict, 'VERIFIED_CLEAN');
  });
});

test('one changed byte in an artefact is a finding, and so is a missing artefact', () => {
  withBuild((root, dir) => {
    const record = driverRecord();
    const swapped = Buffer.from(ARTIFACT_BYTES);
    swapped[0] ^= 1;
    writeFileSync(join(root, 'out', 'wipe.o'), swapped);
    assert.deepEqual(ids(check(record, root)), ['VG-ART-061']);
    assert.equal(cli(record, dir, '--root', root).code, 2);
    renameSync(join(root, 'out', 'wipe.o'), join(root, 'out', 'gone.o'));
    assert.deepEqual(ids(check(record, root)), ['VG-ART-060']);
  });
});

test('a length that is wrong beside the right digest is a finding; a digest or length that is not there is not checked', () => {
  withBuild((root) => {
    const edited = (change) => check(driverRecord((r) => { change(r.build.artifacts[0]); }), root);
    assert.deepEqual(ids(edited((a) => { a.bytes += 1; })), ['VG-ART-061']);
    for (const change of [(a) => { delete a.sha256; }, (a) => { a.sha256 = 'none'; }, (a) => { delete a.bytes; }, (a) => { a.bytes = '50'; }]) {
      const result = edited(change);
      assert.deepEqual(result.findings, []);
      assert.match(result.unchecked.join(), /records no usable digest or no length/);
    }
  });
});

test('an artefact path that leaves the root is refused with or without a root', () => {
  withBuild((root, dir) => {
    writeFileSync(join(dir, 'outside.o'), ARTIFACT_BYTES);
    const record = driverRecord((r) => {
      r.build.artifacts[0].path = '../outside.o';
      r.invocation.output = '../outside.o';
    });
    assert.deepEqual(ids(check(record, root)), ['VG-ART-093']);
    assert.deepEqual(ids(check(record)), ['VG-ART-093']);
    // An ordinary build in a sibling directory is recorded like this, so the
    // finding has to say that it can be one.
    assert.match(check(record, root).findings[0].detail, /an ordinary output outside that directory looks like this too/);
  });
});

/** A policy in `tree/src` and a build in `tree/build`: the driver writes `../build/wipe.o`. */
function withSiblingBuild(body) {
  withBuild((_, dir) => {
    const tree = join(dir, 'work');
    for (const name of ['src', 'build']) mkdirSync(join(tree, name), { recursive: true });
    writeFileSync(join(tree, 'build', 'wipe.o'), ARTIFACT_BYTES);
    body(tree, dir);
  });
}
const writtenTo = (path) => driverRecord((r) => { r.build.artifacts[0].path = path; r.invocation.output = path; });

test('an output beside the policy directory is checked when the caller names both directories', () => {
  withSiblingBuild((tree, dir) => {
    const record = writtenTo('../build/wipe.o');
    const from = (recordRoot, root) => verifyDriverRecord(record, { root, recordRoot, fileName: nameOf(record) });
    assert.equal(from(join(tree, 'src'), tree).verdict, 'VERIFIED_CLEAN');
    // --root need not hold the policy's directory, only the output.
    assert.equal(from(join(tree, 'src'), join(tree, 'build')).verdict, 'VERIFIED_CLEAN');
    const run = (...args) => cli(record, dir, ...args).code;
    assert.equal(run('--root', tree, '--record-root', join(tree, 'src')), 0);
    assert.equal(run('--root', tree), 2, 'the default is one directory for both, as before');
    assert.equal(run('--root', tree, '--record-root', tree), 2);
    assert.equal(run('--record-root', join(tree, 'src')), 3, 'where a path starts says nothing about where it may end');
    assert.equal(run('--root', tree, '--record-root', join(tree, 'nope')), 3);
    writeFileSync(join(tree, 'build', 'wipe.o'), 'other bytes');
    assert.deepEqual(ids(from(join(tree, 'src'), tree)), ['VG-ART-061']);
    renameSync(join(tree, 'build', 'wipe.o'), join(tree, 'build', 'gone.o'));
    assert.deepEqual(ids(from(join(tree, 'src'), tree)), ['VG-ART-060']);
  });
});

test('--record-root does not move the boundary, and does not excuse any other spelling', () => {
  withSiblingBuild((tree, dir) => {
    writeFileSync(join(dir, 'outside.o'), ARTIFACT_BYTES);
    for (const path of [
      '../../outside.o', '../../work/../outside.o', '../..', '../', '../build/../build/wipe.o', '../build/./wipe.o', './wipe.o', '.././build/wipe.o',
      '..//build/wipe.o', '', '..\\build\\wipe.o', 'C:/wipe.o', join(tree, 'build', 'wipe.o').replaceAll('\\', '/'), '~/wipe.o',
    ]) {
      const result = verifyDriverRecord(writtenTo(path), { root: tree, recordRoot: join(tree, 'src') });
      assert.deepEqual(ids(result), ['VG-ART-093'], path);
    }
    // Two dots at the start of a longer name are part of the name.
    mkdirSync(join(tree, '..build'));
    writeFileSync(join(tree, '..build', 'wipe.o'), ARTIFACT_BYTES);
    assert.equal(verifyDriverRecord(writtenTo('../..build/wipe.o'), { root: tree, recordRoot: join(tree, 'src') }).verdict, 'VERIFIED_CLEAN');
    assert.equal(verifyDriverRecord(writtenTo('..build/wipe.o'), { root: tree }).verdict, 'VERIFIED_CLEAN');
    // The root itself is inside the root, and it is not a file.
    assert.deepEqual(ids(verifyDriverRecord(writtenTo('..'), { root: tree, recordRoot: join(tree, 'src') })), ['VG-ART-060']);
    // A path with no `..` in it, from a directory that is not under the root.
    writeFileSync(join(dir, 'wipe.o'), ARTIFACT_BYTES);
    assert.deepEqual(ids(verifyDriverRecord(writtenTo('wipe.o'), { root: tree, recordRoot: dir })), ['VG-ART-093']);
  });
});

test('a link on the way from --record-root is refused, going down or climbing out of it', { skip: linksUnavailable('dir') }, () => {
  withSiblingBuild((tree, dir) => {
    const link = (target, at) => makeLink(target, at, 'dir');
    link(join(tree, 'build'), join(tree, 'latest'));
    const check = (path, recordRoot) => ids(verifyDriverRecord(writtenTo(path), { root: tree, recordRoot }));
    assert.deepEqual(check('../latest/wipe.o', join(tree, 'src')), ['VG-ART-063']);
    // The link can also be the directory the caller named, with nothing to climb.
    assert.deepEqual(check('wipe.o', join(tree, 'latest')), ['VG-ART-063']);
    assert.deepEqual(check('wipe.o', join(tree, 'build')), []);
    // On the disk, `..` from the link is the parent of what it leads to, where
    // another build/ is. In the text it is the tree.
    mkdirSync(join(dir, 'elsewhere', 'src'), { recursive: true });
    link(join(dir, 'elsewhere', 'src'), join(tree, 'policy'));
    assert.deepEqual(check('../build/wipe.o', join(tree, 'policy')), ['VG-ART-063']);
  });
});

test('an artefact reached through a linked directory is refused', { skip: linksUnavailable('dir') }, () => {
  withBuild((root, dir) => {
    renameSync(join(root, 'out'), join(dir, 'moved'));
    makeLink(join(dir, 'moved'), join(root, 'out'), 'dir');
    assert.deepEqual(ids(check(driverRecord(), root)), ['VG-ART-063']);
  });
});

test('an output that went to the null device is not checked, and a path that only looks like it is refused', () => {
  withSiblingBuild((tree, dir) => {
    const empty = { bytes: 0, sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' };
    const written = (path, change = empty) => driverRecord((r) => { Object.assign(r.build.artifacts[0], { path }, change); r.invocation.output = path; });
    const probe = written('../../../dev/null');
    for (const args of [['--root', tree], ['--root', tree, '--record-root', join(tree, 'src')], []]) {
      const shown = cli(probe, dir, ...args);
      assert.equal(shown.code, 3, shown.out);
      assert.match(shown.out, /not checked: build\.artifacts\[0\] \(.*the null device keeps no bytes/);
    }
    for (const other of [
      written('../../../dev/null', { bytes: 1 }), written('../../../dev/null', { sha256: '0'.repeat(64) }), written('../../../dev/null/x'),
      written('../../../dev/nullx'), written('../../../x/dev/null'), written('/dev/null'),
    ]) {
      assert.deepEqual(ids(verifyDriverRecord(other, { root: tree })), ['VG-ART-093'], other.invocation.output);
    }
    // Below the root it is a name like any other.
    assert.deepEqual(ids(verifyDriverRecord(written('dev/null'), { root: tree })), ['VG-ART-060']);
  });
});

test('a record that ties itself to no bytes, or omits its own output, is not clean', () => {
  withBuild((root) => {
    const none = check(driverRecord((r) => { r.build.artifacts = []; }), root);
    assert.equal(none.verdict, 'VERIFICATION_INCOMPLETE');
    const omitted = check(driverRecord((r) => { r.invocation.output = 'out/other.o'; }), root);
    assert.deepEqual(omitted.findings, []);
    assert.match(omitted.unchecked.join(), /does not list the output/);
  });
});

test('with no -o, an object the driver could not find is missing from the list and not from the answer', () => {
  withBuild((root) => {
    // The driver reads a property in every source, so the block has them all.
    const compiled = (sources, action = 'compile', edit = () => {}) => check(driverRecord((r) => {
      Object.assign(r.invocation, { action, output: null, sources });
      const [property] = r.checks.propertyObservation.properties;
      property.sources = sources.map((path) => ({ ...property.sources[0], path }));
      edit(r);
    }), root);
    const short = compiled(['src/wipe.c', 'src/other.c']);
    assert.equal(short.verdict, 'VERIFICATION_INCOMPLETE');
    assert.match(short.unchecked.join(), /lists 1 file\(s\) and the command line has 2 source\(s\)/);
    // The same file named for both is still one file.
    const twice = compiled(['src/wipe.c', 'src/other.c'], 'compile', (r) => { r.build.artifacts.push(r.build.artifacts[0]); });
    assert.deepEqual(twice.findings, []);
    assert.match(twice.unchecked.join(), /lists 1 file\(s\) and the command line has 2 source\(s\)/);
    assert.equal(compiled(['src/wipe.c']).verdict, 'VERIFIED_CLEAN');
    assert.match(compiled(['src/wipe.c'], 'compile', (r) => { delete r.invocation.sources; }).unchecked.join(), /has no list of source\(s\)/);
    // A link has many sources and one output.
    assert.equal(compiled(['a.c', 'b.c'], 'link').verdict, 'VERIFIED_CLEAN');
    const unsaid = check(driverRecord((r) => { delete r.invocation.output; }), root);
    assert.deepEqual(unsaid.unchecked, ['/invocation/output is missing or unusable']);
  });
});

/** What the driver writes for a policy that names a fallback and does not enable it. */
const NOT_ASKED = { complete: true, status: 'disabled', verdict: 'disabled', properties: [] };

test('everything the record says did not finish stops it from being clean', () => {
  const unfinished = {
    'pluginIntegrity.complete': (r) => { r.checks.pluginIntegrity.complete = false; },
    'fallback.complete': (r) => { r.checks.fallback = { ...NOT_ASKED, complete: false }; },
    'unresolved response files': (r) => { r.checks.responseFiles.unresolved = 1; },
    'unobserved pins': (r) => { Object.assign(r.checks.toolchainPin, { unobserved: ['demo'], unobservedCount: 1 }); },
    'malformed peer findings': (r) => { r.checks.pluginIntegrity.malformedFindings = 1; },
    'an unreadable environment override': (r) => { r.checks.flags.environmentOverride.recoverable = false; },
    'fallback.complete is null': (r) => { r.checks.fallback = { ...NOT_ASKED, complete: null }; },
    'fallback.complete is a word': (r) => { r.checks.fallback = { ...NOT_ASKED, complete: 'false' }; },
    'fallback.complete is not there': (r) => { r.checks.fallback = { ...NOT_ASKED }; delete r.checks.fallback.complete; },
    'a fallback that is not a block': (r) => { r.checks.fallback = 'no-loss'; },
    'a status that is not a word': (r) => { r.checks.toolchainPin.status = null; },
    'a signal that is not a word': (r) => { r.build.shipping.signal = 9; },
    'no word on whether the compiler started': (r) => { delete r.build.shipping.spawnError; },
    'mismatches that are not a list': (r) => { r.checks.toolchainPin.mismatches = 'clang'; },
    'a finding with no id': (r) => { r.findings = [{ severity: 'low' }]; },
    'a count below zero': (r) => { r.checks.toolchainPin.unobservedCount = -1; },
    'undecided flags that are not a list': (r) => { r.checks.flags.configured = { undecided: 3 }; },
    'an undecided flag': (r) => { r.checks.flags.configured = { undecided: ['policy.link.allowedLinkers'] }; },
    'an unpaired token': (r) => { r.invocation.unpairedXclang = 1; },
    'a field nobody here knows': (r) => { r.observed = { complete: false }; },
  };
  withBuild((root, dir) => {
    for (const [what, edit] of Object.entries(unfinished)) {
      const record = driverRecord((r) => {
        edit(r);
        r.policy.failOnIncomplete = false;
      });
      const result = check(record, root);
      assert.deepEqual(result.findings, [], what);
      assert.equal(result.verdict, 'VERIFICATION_INCOMPLETE', what);
      assert.equal(cli(record, dir, '--root', root).code, 3, what);
    }
    const asked = check(driverRecord((r) => { r.checks.fallback = NOT_ASKED; }), root);
    assert.equal(asked.verdict, 'VERIFIED_CLEAN');
  });
});

test('a value of the wrong type cannot be read, so it is not a contradiction of the exit code either', () => {
  // Under a policy that fails unfinished checks, where a usable `false` is one.
  const unreadable = {
    'a complete that is null': (r) => { r.checks.pluginIntegrity.complete = null; },
    'a complete that is a number': (r) => { r.checks.pluginIntegrity.complete = 0; },
    'a fallback complete that is a word': (r) => { r.checks.fallback = { ...NOT_ASKED, complete: 'no' }; },
    'a count that is a boolean': (r) => { r.checks.properties.unanswerable = true; },
    'another one': (r) => { r.checks.toolchainPin.mismatchCount = true; },
    'a digest in a list': (r) => { r.build.artifacts[0].sha256 = [r.build.artifacts[0].sha256]; },
  };
  withBuild((root) => {
    for (const [what, edit] of Object.entries(unreadable)) {
      const result = check(driverRecord(edit), root);
      assert.deepEqual([ids(result), result.verdict], [[], 'VERIFICATION_INCOMPLETE'], what);
    }
    // Two fields that can both be read contradict each other whatever a third one is.
    const dropped = check(driverRecord((r) => { r.exitCode = null; r.checks.pluginIntegrity.findingCount = 1; }), root);
    assert.deepEqual(ids(dropped), ['VG-ART-095']);
  });
});

test('context is outside the digest, so nothing in it decides an answer', () => {
  withBuild((root) => {
    const said = (edit) => check(driverRecord(edit), root).verdict;
    assert.equal(said((r) => { r.context = { ...r.context, probe: { complete: false } }; }), 'VERIFIED_CLEAN');
    // The word is a key like any other further down.
    assert.equal(said((r) => { r.build.context = { complete: false }; }), 'VERIFICATION_INCOMPLETE');
  });
});

test('a record does not verify cleaner for leaving a check out', () => {
  withBuild((root) => {
    for (const [block, field] of [
      ['checks', 'pluginIntegrity'], ['checks', 'properties'], ['checks', 'toolchainPin'], ['checks', 'responseFiles'],
      ['checks', 'flags'], ['build', 'shipping'], ['policy', 'failOn'], ['invocation', 'unpairedXclang'],
    ]) {
      const result = check(driverRecord((r) => { delete r[block][field]; }), root);
      assert.equal(result.verdict, 'VERIFICATION_INCOMPLETE', `${block}.${field}`);
    }
    for (const field of ['exitCode', 'exitReason', 'findings']) {
      assert.equal(check(driverRecord((r) => { delete r[field]; }), root).verdict, 'VERIFICATION_INCOMPLETE', field);
    }
  });
});

test("the record's own exit code is carried into the answer", () => {
  withBuild((root) => {
    const ended = (exitCode, exitReason) => check(driverRecord((r) => Object.assign(r, { exitCode, exitReason })), root);
    assert.deepEqual(ids(ended(2, 'findings-at-threshold')), ['VG-ART-096']);
    assert.deepEqual(ids(ended(1, 'tool-failed')), ['VG-ART-096']);
    assert.deepEqual(ids(ended(4, 'toolchain-or-policy-integrity')), ['VG-ART-096']);
    // 3 is the driver saying it could not check; it stays that answer here.
    assert.equal(ended(3, 'checks-incomplete').verdict, 'VERIFICATION_INCOMPLETE');
  });
});

test('an exit code its own checks could not have produced is a contradiction', () => {
  const contradictions = {
    'a reason that is not clean': (r) => { r.exitReason = 'tool-failed'; },
    'a build that failed': (r) => { r.build.shipping.exitCode = 1; },
    'a build that never ran': (r) => { r.build.shipping = { attempted: false, exitCode: null }; },
    'a finding at the threshold': (r) => { r.findings = [{ id: 'VG-CFG-001', severity: 'high' }]; },
    'a finding of no known severity': (r) => { r.findings = [{ id: 'VG-CFG-001', severity: 'dire' }]; },
    'an unfinished check the policy fails': (r) => { r.checks.pluginIntegrity.complete = false; },
    'an unfinished fallback': (r) => { r.checks.fallback = { ...NOT_ASKED, complete: false }; },
    'a compiler that a signal stopped': (r) => { r.build.shipping.signal = 'SIGKILL'; },
    'a compiler that did not start': (r) => { r.build.shipping.spawnError = 'ENOENT'; },
    'a pin check that says mismatch and counts none': (r) => { r.checks.toolchainPin.status = 'mismatch'; },
    'a pin that could not be read': (r) => { r.checks.toolchainPin.status = 'unreadable:not-json'; },
    'a mismatch that is listed and not counted': (r) => { r.checks.toolchainPin.mismatches = [{ name: 'demo' }]; },
    'an unobserved pin that is listed and not counted': (r) => { r.checks.toolchainPin.unobserved = ['demo']; },
    'a requested property that is listed and not counted': (r) => {
      r.checks.properties.requested = 0;
      delete r.checks.propertyObservation;
    },
    'an exit reason that is empty': (r) => { r.exitReason = ''; },
    'a toolchain that does not match its pin': (r) => { r.checks.toolchainPin.mismatchCount = 1; },
    // The driver's own shape for it: the word, the list and the count agree, and only the exit code does not.
    'the same, said in all three places': (r) => {
      Object.assign(r.checks.toolchainPin, { status: 'mismatch', mismatches: [{ name: 'demo' }], mismatchCount: 1 });
    },
    'a compiler that is not a pinned one': (r) => { r.checks.toolchainPin.compilerInPinSet = false; },
    'a property nothing can answer': (r) => { r.checks.properties.unanswerable = 1; },
    'an unanswered catalogue question, under a policy that tolerates unfinished checks': (r) => {
      r.checks.properties.complete = false;
      r.policy.failOnIncomplete = false;
    },
    'more plugin findings than findings': (r) => { r.checks.pluginIntegrity.findingCount = 1; },
  };
  withBuild((root) => {
    for (const [what, edit] of Object.entries(contradictions)) {
      assert.deepEqual(ids(check(driverRecord(edit), root)), ['VG-ART-095'], what);
    }
    const dire = check(driverRecord(contradictions['a finding of no known severity']), root);
    assert.ok(dire.unchecked.includes('/findings/0/severity is missing or unusable'), dire.unchecked.join());
    // The negative direction: a finding under the threshold is what exit 0 is for.
    const low = check(driverRecord((r) => { r.findings = [{ id: 'VG-CFG-001', severity: 'low' }]; }), root);
    assert.equal(low.verdict, 'VERIFIED_CLEAN');
    // So is a finding a plugin raised, and a build with no pin to compare with.
    const plain = check(driverRecord((r) => {
      r.findings = [{ id: 'VG-SMELL-001', severity: 'low' }];
      r.checks.pluginIntegrity.findingCount = 1;
      r.checks.toolchainPin.compilerInPinSet = null;
    }), root);
    assert.equal(plain.verdict, 'VERIFIED_CLEAN');
    for (const exitCode of [-1, 5]) {
      const never = check(driverRecord((r) => Object.assign(r, { exitCode, exitReason: 'demo' })), root);
      assert.deepEqual(ids(never), ['VG-ART-096', 'VG-ART-095'], String(exitCode));
    }
  });
});

const LOST = {
  id: 'VG-CFG-020',
  severity: 'high',
  title: 'A must-survive property the policy declares is not present in the build it configured',
};
const fallbackThat = (before, after, verdict = before === 'PRESENT' ? 'preserved' : 'restored') => ({
  complete: true, status: 'observed', verdict: verdict === 'restored' ? 'restored' : 'no-loss', properties: [{ id: 'demo.erasure', before, after, verdict }],
});

test('a record that says a property was lost in what it shipped is not clean, whatever its policy accepts', () => {
  // failOn critical and a `high` loss: a driver from before 2026-12-29 exits 0, and so did this.
  const records = {
    'the finding and the reading': (r) => { r.findings = [LOST]; r.checks.fallback = fallbackThat('LOST', 'PRESENT'); },
    'the finding alone': (r) => { r.findings = [LOST]; },
    'the reading alone': (r) => { r.checks.fallback = fallbackThat('ABSENT', 'PRESENT'); },
    'the reading, beside a word nobody knows': (r) => { r.checks.fallback = fallbackThat('LOST', null, 'demo-later-word'); },
    // The driver's word for a property is one more place that says it.
    'lost, over PRESENT': (r) => { r.checks.fallback = fallbackThat('PRESENT', null, 'lost'); },
    'still-lost, with no reading': (r) => { r.checks.fallback = fallbackThat(null, null, 'still-lost'); },
    'restored, over PRESENT': (r) => { r.checks.fallback = fallbackThat('PRESENT', 'PRESENT', 'restored'); },
    'a rejected build that names no property': (r) => { r.checks.fallback = { complete: true, reason: 'still-lost', verdict: 'reject', properties: [] }; },
  };
  withBuild((root, dir) => {
    for (const [what, edit] of Object.entries(records)) {
      const record = driverRecord((r) => { r.policy.failOn = 'critical'; edit(r); });
      assert.deepEqual(ids(check(record, root)), ['VG-ART-097'], what);
      const shown = cli(record, dir, '--root', root);
      assert.equal(shown.code, 2, what);
      // The caller may share the policy's threshold. The loss is still printed.
      const accepted = cli(record, dir, '--root', root, '--fail-on', 'critical');
      assert.equal(accepted.code, 0, what);
      assert.match(accepted.out, /VG-ART-097/, what);
    }
    const unlisted = check(driverRecord((r) => { r.checks.fallback = { complete: true, verdict: 'reject' }; }), root);
    assert.deepEqual(ids(unlisted), ['VG-ART-097']);
    const held = check(driverRecord((r) => { r.checks.fallback = fallbackThat('PRESENT', null); }), root);
    assert.equal(held.verdict, 'VERIFIED_CLEAN');
    // The IR kept it and the machine code did not.
    const inMachineCode = (state, controlHeld) => check(driverRecord((r) => {
      r.checks.fallback = fallbackThat('PRESENT', null);
      r.checks.fallback.properties[0].machine = { before: { controlHeld, notPresent: [], reason: 'demo', state }, after: null };
    }), root);
    assert.deepEqual(ids(inMachineCode('LOST', true)), ['VG-ART-097']);
    assert.equal(inMachineCode('PRESENT', true).verdict, 'VERIFIED_CLEAN');
    for (const [state, controlHeld] of [['NOT_OBSERVED', null], ['PRESENT', false], ['PRESENT', undefined], ['LOST', false], [undefined, true]]) {
      const unread = check(driverRecord((r) => {
        r.checks.fallback = fallbackThat('PRESENT', null);
        r.checks.fallback.properties[0].machine = JSON.parse(JSON.stringify({ before: { controlHeld, state }, after: null }));
      }), root);
      assert.deepEqual([unread.verdict, ids(unread)], ['VERIFICATION_INCOMPLETE', []], `${state} ${controlHeld}`);
    }
    // A reading that could not be had is not a loss, and not a pass either. The
    // driver keeps the word it read beside `unusable` when the control fell.
    for (const [before, verdict, complete] of [
      [null, 'unusable', true], ['LOST', 'unusable', false], ['LOST', 'unusable', true], [null, 'preserved', true],
      [{ state: 'LOST' }, 'preserved', true], ['PRESENT', 'demo-later-word', true], ['PRESENT', 'not-applicable', true],
    ]) {
      const unread = check(driverRecord((r) => {
        r.policy.failOnIncomplete = false;
        r.checks.fallback = { ...fallbackThat(before, null, verdict), complete };
      }), root);
      assert.equal(unread.verdict, 'VERIFICATION_INCOMPLETE', `${before} ${complete}`);
      assert.deepEqual(unread.findings, []);
      assert.match(unread.unchecked.join(), /checks\.fallback has no usable reading of "demo\.erasure"/);
    }
    // Nothing in the source for the fallback to recompile is an answer of its own.
    for (const before of [null, 'NOT_APPLICABLE']) {
      const nothing = check(driverRecord((r) => {
        r.checks.fallback = { ...fallbackThat(before, null, 'not-applicable'), verdict: 'not-applicable' };
      }), root);
      assert.deepEqual([nothing.verdict, nothing.unchecked], ['VERIFIED_CLEAN', []]);
    }
    // And a step that says it found no loss has to have looked at something.
    for (const block of [{ verdict: 'no-loss', properties: [] }, { verdict: 'no-loss' }, { verdict: 'no-loss', properties: { a: { before: 'LOST' } } },
      { ...fallbackThat('PRESENT', null), verdict: 'demo-later-word' }, { properties: [] }]) {
      const silent = check(driverRecord((r) => { r.checks.fallback = { complete: true, ...block }; }), root);
      assert.deepEqual([silent.verdict, ids(silent)], ['VERIFICATION_INCOMPLETE', []], JSON.stringify(block));
    }
    // A build that was refused shipped nothing to have lost anything.
    const refused = check(driverRecord((r) => {
      Object.assign(r, { findings: [LOST], exitCode: 2, exitReason: 'findings-at-threshold' });
      r.build = { artifacts: [], observation: null, shipping: { attempted: false, exitCode: null } };
    }), root);
    assert.deepEqual(ids(refused), ['VG-ART-096']);
  });
});

test("the record's own findings and fallback reading are in the output, clean or not", () => {
  withBuild((root, dir) => {
    const own = { id: 'VG-CFG-004', severity: 'high', title: 'A required flag is not in effect\nok   forged line' };
    const record = driverRecord((r) => {
      r.policy.failOn = 'critical';
      r.findings = [own];
      r.checks.fallback = fallbackThat('PRESENT', null);
    });
    assert.equal(check(record, root).verdict, 'VERIFIED_CLEAN');
    const shown = cli(record, dir, '--root', root);
    assert.equal(shown.code, 0);
    assert.match(shown.out, /^ok   .*VERIFIED_CLEAN/m);
    assert.match(cli(record, dir).out, /^FAIL .*VERIFICATION_INCOMPLETE/m);
    assert.match(shown.out, /the record's own finding: \["high"\] "VG-CFG-004" "A required flag is not in effect/);
    assert.match(shown.out, /the record's fallback check: .*"before":"PRESENT"/);
    assert.doesNotMatch(shown.out, /^ok   forged/m, 'the words are the record\'s, and stay on their line');
    const [report] = JSON.parse(cli(record, dir, '--root', root, '--json').out.replace(/^inputs=.*\n/, ''));
    assert.deepEqual(report.recordFindings, [own]);
    assert.equal(report.fallback.properties[0].before, 'PRESENT');
  });
});

test('versions: an unknown one, or both keys, is UNSUPPORTED and exit 3', () => {
  withBuild((root, dir) => {
    for (const edit of [
      (r) => { r.recordVersion = 'compiler-evidence-v1'; },
      (r) => { r.schemaVersion = 'evidence-v1'; },
      (r) => { delete r.recordVersion; },
      (r) => { r.component = 'provenance'; },
      (r) => { delete r.recordVersion; r.schemaVersion = 'evidence-v0'; },
    ]) {
      const record = driverRecord(edit);
      assert.equal(check(record, root).verdict, 'UNSUPPORTED');
      assert.equal(cli(record, dir, '--root', root).code, 3);
    }
    for (const value of [null, [], 'x', 3]) assert.equal(verifyDriverRecord(value, { root }).verdict, 'UNSUPPORTED');
  });
});

test('a field added later is listed as not read, and does not change the verdict', () => {
  withBuild((root, dir) => {
    const record = driverRecord((r) => {
      r.observed = { properties: [{ id: 'demo.erasure', state: 'LOST' }] };
      r.checks.linkGate = { complete: true };
    });
    const result = check(record, root);
    assert.equal(result.verdict, 'VERIFIED_CLEAN');
    assert.deepEqual(result.notRead, ['/checks/linkGate', '/observed']);
    assert.equal(result.observation, 'NOT_READ');
    const shown = cli(record, dir, '--root', root);
    assert.match(shown.out, /observation: in the record, and not read by this verifier/);
    assert.match(shown.out, /not read: \/checks\/linkGate, \/observed/);
  });
});

test('an observation is seen wherever the record keeps it, and "not in the record" is only said when there is none', () => {
  const places = {
    '/observed': (r, o) => { r.observed = o; },
    '/checks/properties/observed': (r, o) => { r.checks.properties.observed = o; },
  };
  withBuild((root, dir) => {
    for (const [pointer, put] of Object.entries(places)) {
      const record = driverRecord((r) => put(r, { complete: true, properties: [{ id: 'demo.erasure', state: 'LOST' }] }));
      const result = check(record, root);
      assert.deepEqual(result.notRead, [pointer]);
      assert.equal(result.observation, 'NOT_READ', pointer);
      assert.doesNotMatch(cli(record, dir, '--root', root).out, /observation: not in the record/, pointer);
    }
    // Named by the format, and null when no observation was made.
    const known = check(driverRecord((r) => { r.build.observation = { attempted: true, exitCode: 0 }; }), root);
    assert.deepEqual([known.observation, known.notRead], ['NOT_READ', []]);
  });
});

test('an unchecked field under a finding below --fail-on is exit 3, not 0', () => {
  withBuild((root, dir) => {
    const record = driverRecord((r) => {
      Object.assign(r, { exitCode: 2, exitReason: 'findings-at-threshold' });
      delete r.checks.responseFiles;
    });
    assert.equal(cli(record, dir, '--root', root).code, 2, 'VG-ART-096 is high');
    assert.equal(cli(record, dir, '--root', root, '--fail-on', 'critical').code, 3);
  });
});

test('a record reached through a link is not read', { skip: linksUnavailable('file') }, () => {
  withBuild((root, dir) => {
    const record = driverRecord();
    writeFileSync(join(dir, 'elsewhere.json'), JSON.stringify(record));
    makeLink(join(dir, 'elsewhere.json'), join(dir, nameOf(record)), 'file');
    const r = spawnSync(process.execPath, [CLI, '--record', join(dir, nameOf(record)), '--root', root], { encoding: 'utf8' });
    assert.equal(r.status, 3, r.stdout);
    assert.match(r.stdout, /skipped: .*it is not a regular file/);
  });
});

test('an argument nobody reads stops the run: a glob after --record is not one record', () => {
  withBuild((root, dir) => {
    const good = driverRecord();
    const bad = driverRecord((r) => { r.build.artifacts[0].sha256 = '0'.repeat(64); });
    const files = [good, bad].map((record) => {
      const file = join(dir, nameOf(record));
      writeFileSync(file, JSON.stringify(record));
      return file;
    });
    const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
    const globbed = run('--record', ...files, '--root', root);
    assert.equal(globbed.status, 3, globbed.stdout);
    assert.match(globbed.stderr, /unexpected argument/);
    for (const args of [
      ['--record', files[0], `--root=${root}`],
      ['--record', files[0], '--record', files[1], '--root', root],
      ['--record', files[0], '--records', dir, '--root', root],
      ['--record', files[1], '--root', root, '--fail-on', 'constructor'],
      ['--record', files[0], '--root'],
    ]) {
      assert.equal(run(...args).status, 3, args.join(' '));
    }
  });
});

test('no record is read by a canonicaliser that does not reproduce the vectors', () => {
  withBuild((root, dir) => {
    const copy = join(dir, 'package');
    for (const part of ['src', 'bin', 'testdata', 'package.json']) cpSync(join(PACKAGE, part), join(copy, part), { recursive: true });
    const record = join(dir, 'record.json');
    writeFileSync(record, JSON.stringify(driverRecord()));
    const run = () => spawnSync(process.execPath, [join(copy, 'bin', 'verify-driver-record.mjs'), '--record', record, '--root', root], { encoding: 'utf8' });
    assert.equal(run().status, 0, run().stderr);
    // Every digest comes out wrong. Uncalibrated, that is exit 4: somebody
    // else's broken record.
    const source = join(copy, 'src', 'rederive.mjs');
    const broken = readFileSync(source, 'utf8').replace("update(", "update('x').update(");
    writeFileSync(source, broken);
    assert.match(run().stderr, /calibration failed on \d+ vector\(s\); no record was read/);
    assert.equal(run().status, 3);
    writeFileSync(join(copy, 'testdata', 'digest-vectors.json'), '{}');
    assert.equal(run().status, 3, 'vectors that cannot be loaded are not a crash');
  });
});

test('a text that says two things is exit 4, and nothing is read out of it', () => {
  withBuild((root, dir) => {
    const record = driverRecord();
    const text = JSON.stringify(record, null, 2);
    const file = join(dir, nameOf(record));
    const run = (...args) => spawnSync(process.execPath, [CLI, ...args, '--root', root], { encoding: 'utf8' });
    for (const [what, edited] of Object.entries({
      'in front': text.replace('"exitCode": 0,\n  "exitReason"', '"exitCode": 2,\n  "exitCode": 0,\n  "exitReason"'),
      'the same value twice': text.replace('"mode": "c"', '"mode": "c",\n  "mode": "c"'),
      'spelled with an escape': text.replace('"mode": "c"', '"\\u006dode": "c++",\n  "mode": "c"'),
      'outside the digest': text.replace('"context": {', '"context": {\n    "generatedAt": "never",'),
    })) {
      assert.notEqual(edited, text, what);
      assert.deepEqual(JSON.parse(edited), JSON.parse(text), `${what}: JSON.parse sees nothing`);
      writeFileSync(file, edited);
      const one = run('--record', file);
      assert.equal(one.status, 4, what + one.stdout);
      assert.match(one.stdout, /EVIDENCE_MISMATCH/, what);
      assert.match(one.stdout, /twice in one object/, what);
      assert.doesNotMatch(one.stdout, /the record says/, what);
      assert.equal(run('--records', dir).status, 4, what);
      assert.equal(run('--record', file, '--json').status, 4, what);
    }
    // One name in two objects is what every record has.
    writeFileSync(file, text);
    assert.equal(run('--record', file).status, 0);
  });
});

test('a byte that is not UTF-8 reads as the character that was sealed, and the file is not checked', () => {
  withBuild((root, dir) => {
    const record = driverRecord((r) => { r.toolchain.note = 'x\ufffdy'; });
    const file = join(dir, nameOf(record));
    const sealed = Buffer.from(JSON.stringify(record));
    const run = (...args) => spawnSync(process.execPath, [CLI, ...args, '--root', root], { encoding: 'utf8' });
    writeFileSync(file, sealed);
    assert.equal(run('--record', file).status, 0, 'the character itself is an ordinary one');
    const at = sealed.indexOf('\ufffd');
    const edited = Buffer.concat([sealed.subarray(0, at), Buffer.from([0xff]), sealed.subarray(at + 3)]);
    assert.deepEqual(JSON.parse(edited.toString('utf8')), record);
    writeFileSync(file, edited);
    assert.equal(run('--record', file).status, 3);
    assert.match(run('--record', file).stdout, /skipped: .*bytes that are not UTF-8/);
    assert.equal(run('--records', dir).status, 3);
  });
});

test('a directory that cannot be asked about, and a document too deep to read, are exit 3 and not a crash', () => {
  withBuild((root, dir) => {
    const file = join(dir, 'record.json');
    writeFileSync(file, JSON.stringify(driverRecord()));
    const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
    const nowhere = [join(file, 'below'), join(dir, 'x'.repeat(5000))];
    if (linksUnavailable('dir') === false) {
      makeLink(join(dir, 'loop'), join(dir, 'loop'), 'dir');
      nowhere.push(join(dir, 'loop'));
    }
    for (const at of nowhere) {
      for (const args of [['--record', file, '--root', at], ['--record', file, '--root', root, '--record-root', at], ['--records', at, '--root', root]]) {
        const r = run(...args);
        assert.equal(r.status, 3, `${args.join(' ').slice(0, 200)}\n${r.stderr}`);
        assert.match(r.stdout, /^inputs=0 checked=0 skipped=0$/m);
      }
    }
    const deep = `${'['.repeat(60000)}${']'.repeat(60000)}`;
    writeFileSync(file, JSON.stringify(driverRecord()).replace('{', `{"deep":${deep},`));
    assert.equal(run('--record', file, '--root', root).status, 3);
  });
});

test('a __proto__ member is part of what the digest covers', () => {
  withBuild((root, dir) => {
    const record = driverRecord();
    const file = join(dir, nameOf(record));
    for (const value of ['1', '{"exitCode": 0}', 'null']) {
      writeFileSync(file, JSON.stringify(record).replace('{', `{"__proto__": ${value},`));
      assert.equal(spawnSync(process.execPath, [CLI, '--record', file, '--root', root]).status, 4, value);
    }
  });
});

test('a signature beside its record is named and not read as a record; one without its record is exit 3', () => {
  withBuild((root, dir) => {
    const records = join(dir, 'signed');
    mkdirSync(records);
    const record = driverRecord();
    const name = nameOf(record);
    const signature = name.replace('.json', '.sig.json');
    const put = (file, value) => writeFileSync(join(records, file), JSON.stringify(value));
    const run = () => {
      const r = spawnSync(process.execPath, [CLI, '--records', records, '--root', root], { encoding: 'utf8' });
      return { code: r.status, out: r.stdout };
    };
    put(name, record);
    put(signature, { sigVersion: 'detached-sig-v0', signature: 'demo' });
    assert.equal(run().code, 0, run().out);
    assert.match(run().out, /^inputs=1 checked=1 skipped=0$/m);
    assert.match(run().out, new RegExp(`^signature, not checked here: ${signature}$`, 'm'));
    writeFileSync(join(records, 'notes.txt'), 'x');
    assert.match(run().out, /^not a record, not looked at: notes\.txt$/m);

    // A record that was given a signature's name is still a record.
    put(signature, driverRecord((r) => Object.assign(r, { exitCode: 2, exitReason: 'findings-at-threshold' })));
    assert.equal(run().code, 2, run().out);
    // And one that is neither has an answer too.
    put(signature, { sigVersion: 'detached-sig-v9' });
    assert.equal(run().code, 3);

    put(signature, { sigVersion: 'detached-sig-v0' });
    renameSync(join(records, name), join(dir, 'taken-away.json'));
    assert.equal(run().code, 3);
    assert.match(run().out, /skipped: .*\.sig\.json: a signature, and the record it signs is not beside it/);
  });
});

test('a directory of records is counted, and one that cannot be read is exit 3', () => {
  withBuild((root, dir) => {
    const records = join(dir, 'driver');
    mkdirSync(records);
    const run = (...args) => {
      const r = spawnSync(process.execPath, [CLI, '--records', records, '--root', root, ...args], { encoding: 'utf8' });
      return { code: r.status, out: r.stdout };
    };
    assert.equal(run().code, 3, 'an empty directory is not a clean one');
    assert.equal(run('--allow-empty').code, 0);
    for (const edit of [() => {}, (r) => { r.mode = 'c++'; }]) {
      const record = driverRecord(edit);
      writeFileSync(join(records, nameOf(record)), JSON.stringify(record));
    }
    assert.match(run().out, /^inputs=2 checked=2 skipped=0$/m);
    assert.equal(run().code, 0);
    writeFileSync(join(records, 'driver-0000000000000000.json'), '{');
    assert.match(run().out, /^inputs=3 checked=2 skipped=1$/m);
    assert.equal(run().code, 3);
  });
});
