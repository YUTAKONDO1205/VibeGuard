import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { plainPathProblem, resolveInside } from '../src/inside.mjs';
import { VERDICT, verifyBundle } from '../src/verify-bundle.mjs';
import {
  ARTIFACT_BYTES,
  buildFixtureBundle,
  editManifest,
  editRecord,
  entryFor,
  linksUnavailable,
  makeLink,
} from './_fixture.mjs';

// A manifest is written by the party being checked. Until 2026-12-22 a path in
// it was joined to the bundle directory and opened, so `../outside.txt` with the
// right digest was "a file of the bundle" and the bundle verified clean. In
// every case below the digest is right: what is wrong is whose file it is.

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'verify-bundle.mjs');
const ids = (result) => result.findings.map((f) => f.id);

/** Run `body` on a fresh bundle and dispose of it afterwards. */
function withBundle(body) {
  const built = buildFixtureBundle({ prefix: 'eca-inside-' });
  try {
    body(built.bundleDir, built);
  } finally {
    built.scratch.dispose();
  }
}

test('files[] naming ../outside.txt with the RIGHT digest is a finding, not clean', () => {
  withBundle((dir) => {
    const bytes = Buffer.from('outside');
    writeFileSync(join(dir, '..', 'outside.txt'), bytes);
    editManifest(dir, (m) => m.files.push(entryFor('../outside.txt', bytes)));
    const result = verifyBundle(dir);
    assert.deepEqual(ids(result), ['VG-ART-093']);
    assert.equal(result.verdict, VERDICT.FINDINGS);
    assert.equal(result.findings[0].severity, 'critical');
    const cli = spawnSync(process.execPath, [CLI, '--bundle', dir], { encoding: 'utf8' });
    assert.equal(cli.status, 2, cli.stdout + cli.stderr);
  });
});

test('a path that leaves and comes back is refused although it lands inside', () => {
  // `join` turns both of these into the artefact's own path. The gate asks the
  // string, before anything has normalised the `..` out of it.
  withBundle((dir) => {
    for (const path of ['artifact/../artifact/wipe.o', 'artifact/../../bundle/artifact/wipe.o']) {
      editManifest(dir, (m) => {
        m.files = [...m.files.filter((f) => f.path === 'evidence.json'), entryFor(path, ARTIFACT_BYTES)];
      });
      // And the real file is then a file nothing commits to.
      assert.deepEqual(ids(verifyBundle(dir)), ['VG-ART-093', 'VG-ART-086'], path);
    }
  });
});

test('every spelling that is not a plain relative path is refused, on every platform', () => {
  const refused = [
    '', '.', '..', '../x', 'a/../x', 'a/../../x', 'a/./x', './x', 'a//x', 'a/', '/etc/hosts', '//server/share/x',
    'C:/x', 'C:x', 'c:\\x', '\\\\server\\share\\x', 'sub\\..\\x', 'sub\\x', '~', '~/x', 'a\0b', '...', 'a/...', '.../x', ' /x', 'a/. ', '.. /x', null, 7, ['x'],
    undefined,
  ];
  for (const path of refused) {
    assert.equal(typeof plainPathProblem(path), 'string', JSON.stringify(path));
    assert.equal(resolveInside('.', path).id, 'VG-ART-093', JSON.stringify(path));
  }
  // The negative direction: names that only look odd are names.
  for (const path of ['x', 'a/b/c.o', '..x', '..build/x', 'x..', 'a /x', '. x', '~x', 'a/~', '.hidden', 'a b', 'テスト.o', '-x']) {
    assert.equal(plainPathProblem(path), null, path);
  }
});

test('an absolute path to the real artefact is refused', () => {
  withBundle((dir) => {
    const path = join(dir, 'artifact', 'wipe.o').replaceAll('\\', '/');
    editManifest(dir, (m) => m.files.push(entryFor(path, ARTIFACT_BYTES)));
    assert.deepEqual(ids(verifyBundle(dir)), ['VG-ART-093']);
  });
});

test('one file listed twice is refused', () => {
  withBundle((dir) => {
    editManifest(dir, (m) => m.files.push({ ...m.files.find((f) => f.path === 'artifact/wipe.o') }));
    const result = verifyBundle(dir);
    assert.deepEqual(ids(result), ['VG-ART-093']);
    assert.match(result.findings[0].detail, /already names it/);
  });
});

test("the record's artefact path is held to the same gate, with every digest re-sealed", () => {
  withBundle((dir) => {
    writeFileSync(join(dir, '..', 'outside.o'), ARTIFACT_BYTES);
    editRecord(dir, (r) => {
      r.artifact.path = '../outside.o';
    });
    editManifest(dir, (m) => {
      m.binds.artifact.path = '../outside.o';
    });
    const result = verifyBundle(dir);
    assert.deepEqual(ids(result), ['VG-ART-093']);
    assert.ok(result.unchecked.includes('artifact.sha256'), 'nothing was read for it');
    assert.ok(!result.checked.includes('artifact.sha256'));
  });
});

test("the manifest's own copy of the artefact path is held to it too", () => {
  withBundle((dir) => {
    editRecord(dir, (r) => {
      delete r.artifact;
    });
    editManifest(dir, (m) => {
      m.binds.artifact.path = '../elsewhere.o';
    });
    assert.deepEqual(ids(verifyBundle(dir)), ['VG-ART-093']);
  });
});

test('a listed DIRECTORY is a missing file, not a crash', () => {
  withBundle((dir) => {
    editManifest(dir, (m) => m.files.push(entryFor('artifact', Buffer.alloc(0))));
    const result = verifyBundle(dir);
    assert.deepEqual(ids(result), ['VG-ART-083']);
    assert.match(result.findings[0].detail, /not a regular file/);
  });
});

test('a listed name that differs from the file only in case is not that file', () => {
  // On a case-insensitive disk the open succeeds, so without the comparison
  // against the listing this bundle has a different verdict on each machine.
  withBundle((dir) => {
    editManifest(dir, (m) => {
      m.files.find((f) => f.path === 'artifact/wipe.o').path = 'artifact/WIPE.o';
    });
    assert.deepEqual(ids(verifyBundle(dir)).sort(), ['VG-ART-083', 'VG-ART-086']);
  });
});

// ── Links ───────────────────────────────────────────────────────────────────
//
// `logs/pass.txt` is a plain path and stays plain when `logs` is a link to a
// directory next door. No test of the string sees it.

test('a file reached through a linked DIRECTORY is refused', { skip: linksUnavailable('dir') }, () => {
  withBundle((dir) => {
    const bytes = Buffer.from('AlwaysInlinerPass\n');
    mkdirSync(join(dir, '..', 'logs'));
    writeFileSync(join(dir, '..', 'logs', 'pass.txt'), bytes);
    makeLink(join(dir, '..', 'logs'), join(dir, 'logs'), 'dir');
    editManifest(dir, (m) => m.files.push(entryFor('logs/pass.txt', bytes)));
    // 086 is the link itself: it is in the bundle and nothing lists it.
    assert.deepEqual(ids(verifyBundle(dir)).sort(), ['VG-ART-063', 'VG-ART-086']);
  });
});

test('a linked artefact DIRECTORY is refused for the record as well', { skip: linksUnavailable('dir') }, () => {
  withBundle((dir) => {
    renameSync(join(dir, 'artifact'), join(dir, '..', 'moved'));
    makeLink(join(dir, '..', 'moved'), join(dir, 'artifact'), 'dir');
    const result = verifyBundle(dir);
    assert.equal(
      ids(result).filter((id) => id === 'VG-ART-063').length,
      2,
      'the manifest and the record both name a file behind it',
    );
    assert.ok(!result.checked.includes('artifact.sha256'));
  });
});

test('an unlisted link in the bundle is reported, not skipped', { skip: linksUnavailable('dir') }, () => {
  withBundle((dir) => {
    mkdirSync(join(dir, '..', 'elsewhere'));
    makeLink(join(dir, '..', 'elsewhere'), join(dir, 'extra'), 'dir');
    assert.deepEqual(ids(verifyBundle(dir)), ['VG-ART-086']);
  });
});

test('a linked FILE is refused, listed or read as the record', { skip: linksUnavailable('file') }, () => {
  withBundle((dir) => {
    const outside = join(dir, '..', 'outside.o');
    writeFileSync(outside, ARTIFACT_BYTES);
    rmSync(join(dir, 'artifact', 'wipe.o'));
    makeLink(outside, join(dir, 'artifact', 'wipe.o'), 'file');
    assert.deepEqual([...new Set(ids(verifyBundle(dir)))], ['VG-ART-063']);
  });
  for (const name of ['evidence.json', 'manifest.json']) {
    withBundle((dir) => {
      renameSync(join(dir, name), join(dir, '..', name));
      makeLink(join(dir, '..', name), join(dir, name), 'file');
      const result = verifyBundle(dir);
      assert.deepEqual(ids(result), ['VG-ART-063'], name);
      assert.deepEqual(result.unchecked, ['*'], 'nothing after it was read');
    });
  }
});

test('a bundle file that is not a regular file is not opened', () => {
  // Opening a pipe waits for a writer, so before this the run never ended. The
  // directory case takes the same branch and needs no privilege.
  const kinds = [['a directory', (at) => mkdirSync(at)]];
  if (process.platform !== 'win32') kinds.push(['a pipe', (at) => execFileSync('mkfifo', [at])]);
  for (const [kind, make] of kinds) {
    for (const name of ['evidence.json', 'manifest.json']) {
      withBundle((dir) => {
        rmSync(join(dir, name));
        make(join(dir, name));
        const cli = spawnSync(process.execPath, [CLI, '--bundle', dir], { encoding: 'utf8', timeout: 20_000 });
        assert.equal(cli.status, 3, `${kind} ${name}: ${cli.stdout}${cli.stderr}`);
        assert.match(cli.stdout, new RegExp(`${name} is not a regular file, so it was not opened`));
      });
    }
  }
});

/** Why this machine cannot hold a file name that is not UTF-8, or `false`. */
function rawNamesUnavailable() {
  let why = 'this machine stores another name for one that is not UTF-8';
  withBundle((dir) => {
    try {
      writeFileSync(Buffer.concat([Buffer.from(`${dir}/a`), Buffer.from([0xff])]), 'x');
      if (readdirSync(dir, { encoding: 'buffer' }).some((n) => n.equals(Buffer.from([0x61, 0xff])))) why = false;
    } catch (e) {
      why = `this machine cannot create a file name that is not UTF-8: ${e.code}`;
    }
  });
  return why;
}

test('an unlisted file cannot hide behind a listed name it decodes to', { skip: rawNamesUnavailable() }, () => {
  withBundle((dir) => {
    const twin = 'a\uFFFD';
    writeFileSync(join(dir, twin), 'listed');
    editManifest(dir, (m) => m.files.push(entryFor(twin, Buffer.from('listed'))));
    assert.equal(verifyBundle(dir).verdict, VERDICT.CLEAN, 'the listed one on its own is fine');
    writeFileSync(Buffer.concat([Buffer.from(`${dir}/a`), Buffer.from([0xff])]), 'nobody lists this');
    assert.deepEqual(ids(verifyBundle(dir)), ['VG-ART-086']);
  });
});

test('a manifest field that is missing or of another type was not checked', () => {
  const edits = {
    'manifest.binds.artifact': (m) => { delete m.binds.artifact; },
    'manifest.files[0].bytes': (m) => { delete m.files[0].bytes; },
    'manifest.files[1].bytes': (m) => { m.files[1].bytes = '999999'; },
  };
  for (const [field, edit] of Object.entries(edits)) {
    withBundle((dir) => {
      editManifest(dir, edit);
      const result = verifyBundle(dir);
      assert.deepEqual(result.unchecked, [field]);
      assert.equal(result.verdict, VERDICT.INCOMPLETE);
    });
  }
});
