/**
 * What the compiler read, held against the commit. git is a function here; the
 * runner's use of the real one is in run-oss.test.mjs.
 *
 * Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { checkInputs, prerequisites } from '../lib/inputs.mjs';

const root = mkdtempSync(join(tmpdir(), 'oss-inputs-'));
test.after(() => rmSync(root, { recursive: true, force: true }));

test('a dependency file: continued lines, escaped blanks, paths from the compile\'s directory', () => {
  const at = (p) => resolve(root, p);
  assert.deepEqual(prerequisites('out/x.o: a.c \\\n  ../b.h sub/with\\ blank.h \\\n /usr/include/stdio.h c$$.h\n', join(root, 'src')),
    [at('src/a.c'), at('b.h'), at('src/sub/with blank.h'), resolve('/usr/include/stdio.h'), at('src/c$.h')]);
});

test('a tracked file has to have the commit\'s name; a generated one is reported, a system header is not', () => {
  const src = join(root, 'tree');
  const build = join(root, 'build');
  for (const d of [src, build]) mkdirSync(d);
  for (const f of [join(src, 'a.c'), join(src, 'a.h'), join(src, 'config.h'), join(build, 'gen.h'), join(root, 'elsewhere.h')]) writeFileSync(f, 'x');
  const files = [join(src, 'a.c'), join(src, 'a.h'), join(src, 'config.h'), join(build, 'gen.h'), join(root, 'elsewhere.h')];
  const check = (hashes) => checkInputs({
    files, src, roots: [build], commit: 'c',
    git: (args) => (args[0] === 'ls-tree' ? ['100644 blob aaa\ta.c', '100644 blob bbb\ta.h', ''].join('\0') : hashes),
  });
  const good = check('aaa\nbbb');
  assert.deepEqual(good.wrong, []);
  assert.deepEqual(Object.keys(good.generated).map((k) => k.replaceAll('\\', '/')), ['../build/gen.h', 'config.h']);
  assert.deepEqual(check('aaa\nccc').wrong, ['a.h is not the file the commit holds']);
  assert.deepEqual(check('aaa').wrong, ['a.h is not the file the commit holds'], 'an answer that is too short');
  assert.equal(check(null).wrong.length, 1);
  assert.equal(checkInputs({ files, src, roots: [], commit: 'c', git: () => null }).wrong.length, 1);
});
