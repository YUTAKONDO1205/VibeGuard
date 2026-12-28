// (C) Symlink refusal, both directions.
//
// ON WHAT IS AND IS NOT EXERCISED HERE
//
//   An unprivileged process on Windows cannot create a FILE symlink; it can
//   create a directory junction, which `lstat` reports as a symbolic link and
//   which performs the identical redirection. Every test below therefore links
//   a DIRECTORY, which is a real link on both platforms and needs no skip. The
//   last test additionally tries the file form and asserts the outcome either
//   way — it never passes by not running.
//
//   Both code paths under test are one and the same: `findSymlinks` walks a
//   list of components and asks `isSymbolicLink()` of each. A file symlink and
//   a junction differ in how they are made, not in how they are found.

import { strict as assert } from 'node:assert';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { assertNoSymlink, findSymlinks, isWithin, plainRelativeProblem, resolveInside, SymlinkRefused } from '../fsguard.mjs';
import { cleanup, linkDir, makeScratch, tryLinkFile } from './helpers.mjs';

test('a real file on a real path is not a link', () => {
  const dir = makeScratch('fsguard-clean');
  try {
    const f = join(dir, 'record.json');
    writeFileSync(f, '{}', 'utf8');
    assert.deepEqual(findSymlinks(f), []);
    assert.equal(assertNoSymlink(f), resolve(f));
  } finally {
    cleanup(dir);
  }
});

test('a linked directory on the path is found and named', () => {
  const dir = makeScratch('fsguard-linked');
  try {
    const real = join(dir, 'real');
    mkdirSync(real, { recursive: true });
    writeFileSync(join(real, 'record.json'), '{}', 'utf8');
    const link = linkDir(real, join(dir, 'link'));
    const through = join(dir, 'link', 'record.json');

    const found = findSymlinks(through);
    assert.equal(found.length, 1, `expected one link (made a ${link.kind}), got ${JSON.stringify(found)}`);
    assert.match(found[0].split(/[\\/]/).pop(), /^link$/);

    assert.throws(() => assertNoSymlink(through, { role: 'the record' }), SymlinkRefused);
  } finally {
    cleanup(dir);
  }
});

test('the link itself, handed in directly, is refused', () => {
  const dir = makeScratch('fsguard-direct');
  try {
    const real = join(dir, 'real');
    mkdirSync(real, { recursive: true });
    linkDir(real, join(dir, 'link'));
    assert.throws(() => assertNoSymlink(join(dir, 'link')), SymlinkRefused);
  } finally {
    cleanup(dir);
  }
});

test('ancestors: false looks at the target alone', () => {
  const dir = makeScratch('fsguard-noanc');
  try {
    const real = join(dir, 'real');
    mkdirSync(real, { recursive: true });
    writeFileSync(join(real, 'record.json'), '{}', 'utf8');
    linkDir(real, join(dir, 'link'));
    const through = join(dir, 'link', 'record.json');
    assert.deepEqual(findSymlinks(through, { ancestors: false }), []);
    assert.equal(findSymlinks(through).length, 1);
  } finally {
    cleanup(dir);
  }
});

test('a boundary stops the walk, and only when it is really above the target', () => {
  const dir = makeScratch('fsguard-boundary');
  try {
    const real = join(dir, 'real');
    const inner = join(real, 'inner');
    mkdirSync(inner, { recursive: true });
    writeFileSync(join(inner, 'record.json'), '{}', 'utf8');
    linkDir(real, join(dir, 'link'));
    const through = join(dir, 'link', 'inner', 'record.json');

    // Boundary below the link: the link is above it and is not looked at.
    assert.deepEqual(findSymlinks(through, { boundary: join(dir, 'link', 'inner') }), []);
    // Boundary above the link: the link is inside the walk and is found.
    assert.equal(findSymlinks(through, { boundary: dir }).length, 1);
    // A boundary the target is not under cannot stop the walk, so it does not.
    assert.equal(findSymlinks(through, { boundary: join(dir, 'elsewhere') }).length, 1);
  } finally {
    cleanup(dir);
  }
});

test('isWithin says what it means', () => {
  assert.equal(isWithin('/a/b', '/a/b'), true);
  assert.equal(isWithin('/a/b', '/a/b/c'), true);
  assert.equal(isWithin('/a/b', '/a/bc'), false);
  assert.equal(isWithin('/a/b', '/a'), false);
  // Two dots at the start of a name are not a step up.
  for (const inside of ['/a/b/..c', '/a/b/..c/d', '/a/b/...']) assert.equal(isWithin('/a/b', inside), true, inside);
  for (const outside of ['/a/c', '/a/b/../c', '/a/..b']) assert.equal(isWithin('/a/b', outside), false, outside);
});

test('a boundary is honoured above a directory whose name starts with two dots', () => {
  const dir = makeScratch('fsguard-dots');
  try {
    mkdirSync(join(dir, 'real', 'in', '..build'), { recursive: true });
    linkDir(join(dir, 'real'), join(dir, 'link'));
    // The link is above the boundary, so the walk stops before it. Taken for a
    // path outside the boundary, it went on to the root and reported the link.
    const boundary = join(dir, 'link', 'in');
    assert.deepEqual(findSymlinks(join(boundary, '..build', 'x'), { boundary }), []);
  } finally {
    cleanup(dir);
  }
});

test('a missing path is not reported as a link', () => {
  const dir = makeScratch('fsguard-missing');
  try {
    assert.deepEqual(findSymlinks(join(dir, 'nothing-here.json'), { ancestors: false }), []);
  } finally {
    cleanup(dir);
  }
});

test('the file-symlink form, where the platform allows it', () => {
  const dir = makeScratch('fsguard-filelink');
  try {
    const real = join(dir, 'record.json');
    writeFileSync(real, '{}', 'utf8');
    const made = tryLinkFile(real, join(dir, 'link.json'));
    if (made === null) {
      // Not a skip: the directory form above proved the same code path, and
      // this case is named in the output rather than silently passing.
      assert.equal(process.platform, 'win32', 'a file symlink failed on a platform that should allow it');
      console.log('  note: file symlinks need a privilege this process lacks (win32); the junction cases above cover the same findSymlinks() path');
      return;
    }
    assert.equal(findSymlinks(made, { ancestors: false }).length, 1);
    assert.throws(() => assertNoSymlink(made), SymlinkRefused);
  } finally {
    cleanup(dir);
  }
});

// ── a path a document names, under a directory the caller named ─────────────

test('resolveInside: on Windows a colon opens another stream of the file, elsewhere it is part of the name', () => {
  const root = makeScratch('fsguard-stream');
  try {
    writeFileSync(join(root, 'main.o'), 'the visible object', 'utf8');
    for (const rel of ['main.o:hidden', 'main.o::$DATA']) {
      writeFileSync(join(root, rel), 'bytes no Windows listing shows', 'utf8');
      assert.equal(resolveInside(root, rel).kind, process.platform === 'win32' ? 'escape' : null, rel);
    }
    assert.equal(resolveInside(root, 'main.o').kind, null);
  } finally {
    cleanup(root);
  }
});

test('plainRelativeProblem: the same answer on every platform', () => {
  for (const ok of ['a', 'a/b.o', 'dir with space/x', '...x', 'a..b', '.hidden', 'a.', 'x/.y/z']) {
    assert.equal(plainRelativeProblem(ok), null, ok);
  }
  for (const bad of ['', '.', '..', './a', 'a/.', '../a', 'a/../b', 'a//b', 'a/', '/a', '//host/share/a', 'C:/a', 'c:a',
    'a\\b', '..\\a', '\\\\host\\share', '~', '~/a', 'a\0b', '... /a', '. ./a', null, undefined, 1, ['a']]) {
    assert.equal(typeof plainRelativeProblem(bad), 'string', JSON.stringify(bad));
  }
  // `a:b.o` is an ordinary relative name on Linux, so the reason is not "absolute".
  assert.match(plainRelativeProblem('/a'), /absolute/);
  assert.match(plainRelativeProblem('a:b.o'), /a drive on Windows/);
});

test('resolveInside: inside resolves, outside and links do not, missing is not an escape', () => {
  const outer = makeScratch('fsguard-inside');
  try {
    const root = join(outer, 'root');
    mkdirSync(join(root, 'sub'), { recursive: true });
    mkdirSync(join(outer, 'elsewhere'));
    writeFileSync(join(root, 'sub', 'f'), 'x', 'utf8');
    writeFileSync(join(outer, 'elsewhere', 'f'), 'x', 'utf8');

    assert.deepEqual(resolveInside(root, 'sub/f'), { path: join(root, 'sub', 'f'), kind: null, reason: null });
    assert.deepEqual(resolveInside(root, 'sub/missing'), { path: join(root, 'sub', 'missing'), kind: null, reason: null });
    assert.equal(resolveInside(root, '../elsewhere/f').kind, 'escape');
    mkdirSync(join(root, '..build'));
    for (const rel of ['..build/f', '..f', '...o']) {
      writeFileSync(join(root, rel), 'x', 'utf8');
      assert.equal(resolveInside(root, rel).reason, null, rel);
    }

    // Outside and inside alike: a link is refused, not followed and judged.
    linkDir(join(outer, 'elsewhere'), join(root, 'out'));
    linkDir(join(root, 'sub'), join(root, 'in'));
    for (const rel of ['out/f', 'in/f', 'out/missing']) {
      const r = resolveInside(root, rel);
      assert.equal(r.kind, 'link', rel);
      assert.equal(r.path, null, rel);
    }
  } finally {
    cleanup(outer);
  }
});

test('resolveInside with `from`: a climb at the front is followed as far as the root, and no further', () => {
  const outer = makeScratch('fsguard-from');
  try {
    const root = join(outer, 'root');
    const from = join(root, 'a', 'src');
    mkdirSync(from, { recursive: true });
    mkdirSync(join(root, 'a', 'build'));
    mkdirSync(join(outer, 'root2'));
    const at = (rel, start = from) => resolveInside(root, rel, { from: start });
    assert.equal(at('../build/x.o').path, join(root, 'a', 'build', 'x.o'));
    assert.equal(at('../../x.o').path, join(root, 'x.o'));
    assert.equal(at('x.o').path, join(from, 'x.o'));
    // Out, a sibling whose name starts like the root's, and every other way to
    // write a path that is not its own plainest form.
    for (const rel of ['../../../x.o', '../../../root2/x.o', '../build/../src/x.o', 'sub/../../build/x.o', './../build/x.o', '..//build/x.o', '../build/', '..\\build\\x.o', '/x.o', '']) {
      assert.equal(at(rel).kind, 'escape', JSON.stringify(rel));
    }
    // A start outside the root is not a way in to it, and not a way out of it.
    assert.equal(at('x.o', outer).kind, 'escape');
    // Without `from`, nothing climbs at all.
    assert.equal(resolveInside(root, '../root/x.o').kind, 'escape');

    // The start is itself behind a link: its parent on paper and its parent on disk
    // are two directories, so neither is used.
    linkDir(from, join(root, 'linked'));
    assert.equal(at('../x.o', join(root, 'linked')).kind, 'link');
    assert.equal(at('x.o', join(root, 'linked')).kind, 'link');
    linkDir(join(root, 'a', 'build'), join(root, 'a', 'out'));
    assert.equal(at('../out/x.o').kind, 'link');
  } finally {
    cleanup(outer);
  }
});
