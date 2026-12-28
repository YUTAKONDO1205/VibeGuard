import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { CONTRACT_BASENAMES } from '../src/contract-copies.mjs';
import { buildFixtureBundle, linksUnavailable, makeLink, scratchDir } from './_fixture.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, '..', 'bin');

function run(script, args) {
  const r = spawnSync(process.execPath, [join(BIN, script), ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}

// ── The counting contract, proved rather than described ─────────────────────

test('verifying an EMPTY directory prints inputs=0 and exits non-zero', () => {
  const scratch = scratchDir('eca-cli-empty-');
  try {
    const empty = join(scratch.dir, 'bundles');
    mkdirSync(empty, { recursive: true });
    const r = run('verify-bundle.mjs', ['--bundles', empty]);
    assert.match(r.out, /^inputs=0 checked=0 skipped=0$/m, r.out + r.err);
    assert.equal(r.code, 3, 'an empty scan is not a clean scan');
    assert.match(r.err, /no bundles found/);
    assert.match(r.err, /--allow-empty/);
  } finally {
    scratch.dispose();
  }
});

test('an empty scan passes only when the caller says so on the command line', () => {
  const scratch = scratchDir('eca-cli-empty-ok-');
  try {
    const empty = join(scratch.dir, 'bundles');
    mkdirSync(empty, { recursive: true });
    const r = run('verify-bundle.mjs', ['--bundles', empty, '--allow-empty']);
    assert.match(r.out, /^inputs=0 checked=0 skipped=0$/m);
    assert.equal(r.code, 0);
  } finally {
    scratch.dispose();
  }
});

test('a clean bundle exits 0, counts itself, and prints its limits', () => {
  const built = buildFixtureBundle({ prefix: 'eca-cli-clean-' });
  try {
    const r = run('verify-bundle.mjs', ['--bundle', built.bundleDir]);
    assert.match(r.out, /^inputs=1 checked=1 skipped=0$/m, r.out + r.err);
    assert.match(r.out, /calibration: 30\/30 vectors reproduced/);
    assert.match(r.out, /^ok   .*VERIFIED_CLEAN/m);
    assert.match(r.out, /limits of this verification/);
    assert.match(r.out, /REGENERATED/);
    assert.equal(r.code, 0);
  } finally {
    built.scratch.dispose();
  }
});

test('a modified bundle exits 2 and names the finding', () => {
  const built = buildFixtureBundle({ prefix: 'eca-cli-bad-' });
  try {
    writeFileSync(join(built.bundleDir, 'artifact', 'wipe.o'), 'different bytes entirely');
    const r = run('verify-bundle.mjs', ['--bundle', built.bundleDir]);
    assert.match(r.out, /^inputs=1 checked=1 skipped=0$/m);
    assert.match(r.out, /^FAIL .*FINDINGS_PRESENT/m);
    assert.match(r.out, /VG-ART-08[45]/);
    assert.match(r.out, /VG-ART-061/);
    assert.equal(r.code, 2);
  } finally {
    built.scratch.dispose();
  }
});

test('several bundles under one root are all counted', () => {
  const scratch = scratchDir('eca-cli-many-');
  const built = [];
  try {
    for (const name of ['one', 'two', 'three']) {
      const b = buildFixtureBundle({ prefix: `eca-cli-${name}-` });
      built.push(b);
      // Re-home each bundle under a common root.
      const dest = join(scratch.dir, name);
      mkdirSync(dest, { recursive: true });
      copyTree(b.bundleDir, dest);
    }
    const r = run('verify-bundle.mjs', ['--bundles', scratch.dir]);
    assert.match(r.out, /^inputs=3 checked=3 skipped=0$/m, r.out + r.err);
    assert.equal(r.code, 0);
  } finally {
    scratch.dispose();
    for (const b of built) b.scratch.dispose();
  }
});

test('a bundle that lost its record stays in the scan, and what is not a bundle is named', () => {
  const scratch = scratchDir('eca-cli-lost-');
  const built = buildFixtureBundle({ prefix: 'eca-cli-src-' });
  try {
    for (const name of ['good', 'bad']) copyTree(built.bundleDir, join(scratch.dir, name));
    mkdirSync(join(scratch.dir, 'notes'));
    const scan = () => run('verify-bundle.mjs', ['--bundles', scratch.dir]);
    assert.equal(scan().code, 0);
    assert.match(scan().out, /^not a bundle, not looked at: .*notes$/m);
    // Without its evidence.json it used to stop being a bundle: inputs=1, exit 0.
    rmSync(join(scratch.dir, 'bad', 'evidence.json'));
    const r = scan();
    assert.match(r.out, /^inputs=2 checked=2 skipped=0$/m);
    assert.equal(r.code, 2, r.out);
  } finally {
    scratch.dispose();
    built.scratch.dispose();
  }
});

test('a bundle nobody can read is exit 3 and not a crash, and the ones after it have an answer', () => {
  const scratch = scratchDir('eca-cli-deep-');
  const built = buildFixtureBundle({ prefix: 'eca-cli-deep-src-' });
  try {
    const deep = `${'['.repeat(60000)}${']'.repeat(60000)}`;
    for (const name of ['manifest.json', 'evidence.json']) {
      const [bad, good] = ['a-deep', 'b-good'].map((n) => join(scratch.dir, name, n));
      for (const dir of [bad, good]) copyTree(built.bundleDir, dir);
      const text = readFileSync(join(bad, name), 'utf8');
      writeFileSync(join(bad, name), text.replace('{', `{"deep":${deep},`));
      const one = run('verify-bundle.mjs', ['--bundle', bad]);
      assert.equal(one.code, 3, name + one.err.slice(0, 300));
      const scan = () => run('verify-bundle.mjs', ['--bundles', join(scratch.dir, name)]);
      assert.equal(scan().code, 3);
      assert.match(scan().out, /^inputs=2 checked=1 skipped=1$/m);
      assert.match(scan().out, /skipped: .*a-deep: /);
      assert.match(scan().out, /^ok   .*b-good/m);
      writeFileSync(join(good, 'artifact', 'wipe.o'), 'different bytes entirely');
      assert.equal(scan().code, 2, 'a finding in the second one is still reported');
    }
  } finally {
    scratch.dispose();
    built.scratch.dispose();
  }
});

test('a link to itself is not a directory to look in', { skip: linksUnavailable('dir') }, () => {
  const scratch = scratchDir('eca-cli-loop-');
  const built = buildFixtureBundle({ prefix: 'eca-cli-loop-src-' });
  try {
    const loop = join(scratch.dir, 'loop');
    makeLink(loop, loop, 'dir');
    for (const option of ['--bundle', '--bundles']) assert.equal(run('verify-bundle.mjs', [option, loop]).code, 3, option);
    copyTree(built.bundleDir, join(scratch.dir, 'one'));
    const beside = run('verify-bundle.mjs', ['--bundles', scratch.dir]);
    assert.equal(beside.code, 0, beside.err);
    assert.match(beside.out, /^inputs=1 checked=1 skipped=0$/m);
  } finally {
    scratch.dispose();
    built.scratch.dispose();
  }
});

test('a bundle reached through a link is in the scan as well', { skip: linksUnavailable('dir') }, () => {
  const scratch = scratchDir('eca-cli-linked-');
  const built = buildFixtureBundle({ prefix: 'eca-cli-target-' });
  try {
    writeFileSync(join(built.bundleDir, 'artifact', 'wipe.o'), 'different bytes entirely');
    makeLink(built.bundleDir, join(scratch.dir, 'latest'), 'dir');
    const r = run('verify-bundle.mjs', ['--bundles', scratch.dir]);
    assert.match(r.out, /^inputs=1 checked=1 skipped=0$/m, r.out + r.err);
    assert.equal(r.code, 2);
  } finally {
    scratch.dispose();
    built.scratch.dispose();
  }
});

test('an argument nobody reads stops the run instead of being dropped', () => {
  const built = buildFixtureBundle({ prefix: 'eca-cli-args-' });
  try {
    const dir = built.bundleDir;
    const lines = [
      [['--bundle', dir, '--declared=plan.json'], /unexpected argument "--declared=plan.json"/],
      [['--bundle', dir, join(dir, '..')], /unexpected argument/],
      [['--bundle', dir, '--bundle', dir], /--bundle is given twice/],
      [['--bundle', dir, '--bundles', dir], /two different scans/],
      [['--bundle', dir, '--declared'], /--declared needs a value/],
      [['--bundle', dir, '--declared', '--json'], /--declared needs a value/],
      [['--bundle', dir, '--fail-on', 'hihg'], /--fail-on is not a severity/],
      // Inherited by every object, and a number compared with it is never larger.
      [['--bundle', dir, '--fail-on', 'constructor'], /--fail-on is not a severity/],
    ];
    for (const [args, why] of lines) {
      const r = run('verify-bundle.mjs', args);
      assert.equal(r.code, 3, args.join(' ') + r.out);
      assert.match(r.err, why);
      assert.match(r.out, /^inputs=0 checked=0 skipped=0$/m);
    }
    assert.equal(run('verify-bundle.mjs', ['--bundle', dir, '--fail-on', 'high', '--json', '--allow-empty']).code, 0);
  } finally {
    built.scratch.dispose();
  }
});

test('the contract-copies runner counts what it compared, for each contract', () => {
  const r = run('check-contract-copies.mjs', []);
  const counts = [...r.out.matchAll(/^contract: (\S+)\ninputs=(\d+) checked=(\d+) skipped=(\d+)$/gm)];
  assert.deepEqual(counts.map(([, name]) => name), CONTRACT_BASENAMES, r.out + r.err);
  for (const [, name, inputs, checked] of counts) {
    assert.ok(Number(inputs) >= 2, `only ${inputs} copies of ${name} were found`);
    assert.equal(inputs, checked, name);
  }
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.out.match(/all \d+ copies agree/g)?.length, CONTRACT_BASENAMES.length);
});

test('one contract that agrees does not answer for another', () => {
  // The floor and the comparison are per contract. Over the total, three copies
  // of the first would hide that the second was never compared with anything.
  const [first, second, ...rest] = CONTRACT_BASENAMES;
  const others = Object.fromEntries(rest.flatMap((name) => [[`a/${name}`, '0'], [`b/${name}`, '0']]));
  const outcomes = [
    [{ [`a/${first}`]: '1', [`b/${first}`]: '1' }, 3],
    [{ [`a/${first}`]: '1', [`b/${first}`]: '1', [`a/${second}`]: '2' }, 3],
    [{ [`a/${first}`]: '1', [`b/${first}`]: '1', [`a/${second}`]: '2', [`b/${second}`]: '3' }, 2],
    [{ [`a/${first}`]: '1', [`a/${second}`]: '2', [`b/${second}`]: '3' }, 2],
    [{ [`a/${first}`]: '1', [`b/${first}`]: '1', [`a/${second}`]: '2', [`b/${second}`]: '2' }, 0],
    // Two that agree say nothing about a third that cannot be read.
    [{ [`a/${first}`]: '1', [`b/${first}`]: '1', [`c/${first}`]: '{', [`a/${second}`]: '2', [`b/${second}`]: '2' }, 3],
  ];
  for (const [files, code] of outcomes) {
    const scratch = scratchDir('eca-cli-contracts-');
    try {
      execFileSync('git', ['init', '-q'], { cwd: scratch.dir, stdio: 'ignore' });
      for (const [rel, text] of Object.entries({ ...others, ...files })) {
        mkdirSync(join(scratch.dir, dirname(rel)), { recursive: true });
        writeFileSync(join(scratch.dir, rel), text);
      }
      const r = run('check-contract-copies.mjs', ['--root', scratch.dir]);
      assert.equal(r.code, code, `${Object.keys(files).join(' ')}\n${r.out}${r.err}`);
    } finally {
      scratch.dispose();
    }
  }
});

test('the fence runner always reports a count and a definite answer', () => {
  const r = run('check-fence.mjs', []);
  assert.match(r.out, /^inputs=2 checked=2 skipped=0$/m, r.out + r.err);
  // Exit 0 means fenced, 2 means the gap is open. Either is a definite answer;
  // 3 would mean the probe could not read the packaging script, which is the
  // only outcome this test refuses.
  assert.notEqual(r.code, 3, r.out + r.err);
  assert.ok(r.code === 0 || r.code === 2, `unexpected exit ${r.code}: ${r.out}${r.err}`);
  if (r.code === 2) {
    assert.match(r.out, /NOT FENCED/);
    assert.match(r.err, /CLI_ONLY_PACKAGES/);
  } else {
    assert.match(r.out, /both packages are on both lists/);
  }
});

function copyTree(from, to) {
  cpSync(from, to, { recursive: true });
}
