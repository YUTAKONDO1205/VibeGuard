// run-repro.mjs itself, over tools and experiments that are stand-ins: a copy of
// this directory in a scratch checkout, a PATH that holds shell scripts, and
// runners that write a prepared record. Nothing is compiled. What is asserted is
// that the runner acts on what the libraries tell it: the right exit code, and
// what --record refuses to write.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { records } from './records.mjs';

const REPRO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const skip = process.platform === 'win32' ? 'the stand-in tools are shell scripts' : false;

const RUNNERS = {
  'ablation/run-ablation.mjs': ['ablation', { ablation: 'ablation.json' }],
  'comparison/run-comparison.mjs': ['comparison', { comparison: 'comparison.json' }],
  'negative-controls/run-negative-controls.mjs': ['negative-controls', { latest: 'latest.json' }],
  'second-vendor/run-controls.mjs': ['second-vendor', { controls: 'second-vendor-controls.json' }],
  'second-vendor/run-second-vendor.mjs': ['second-vendor', { envelope: 'second-vendor-envelope.json' }],
  'second-vendor/run-crosscheck.mjs': ['second-vendor', { crosscheck: 'second-vendor-crosscheck.json' }],
  'second-vendor/run-gcc-dump-probe.mjs': ['second-vendor', { probe: 'gcc-dump-probe.json' }],
  'repro/first-oracle.mjs': ['second-vendor', { first: 'first-oracle.json' }],
};
const VERSIONS = {
  'clang-18': 'Ubuntu clang version 18.1.3 (1ubuntu1)', 'clang++-18': 'Ubuntu clang version 18.1.3 (1ubuntu1)',
  'gcc-13': 'gcc-13 13.3.0', objdump: 'GNU objdump 2.42', strings: 'GNU strings 2.42', checksec: 'checksec v2.6.0',
  'llvm-readelf-18': 'Ubuntu LLVM version 18.1.3', 'alive-tv': 'LLVM version 20.1.2', 'scan-build-18': 'unknown option', 'llvm-config-18': '/cmake',
};

function scratch(body) {
  const dir = mkdtempSync(path.join(tmpdir(), 'repro-wiring-'));
  try {
    const co = path.join(dir, 'co');
    const bin = path.join(dir, 'bin');
    const at = (...p) => path.join(co, 'compiler', ...p);
    const write = (p, text) => { mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, text); };
    const tool = (name, script) => { write(path.join(bin, name), `#!/bin/sh\n${script}\n`); chmodSync(path.join(bin, name), 0o755); };
    cpSync(REPRO, at('eval', 'repro'), { recursive: true });
    rmSync(at('eval', 'repro', 'expected'), { recursive: true });

    const raw = records();
    const save = () => write(path.join(dir, 'raw.json'), JSON.stringify(raw));
    save();
    for (const [file, [id, outputs]] of Object.entries(RUNNERS)) {
      write(at('eval', file), `
        import { readFileSync, writeFileSync } from 'node:fs';
        const raw = JSON.parse(readFileSync(${JSON.stringify(path.join(dir, 'raw.json'))}, 'utf8'))[${JSON.stringify(id)}];
        const a = process.argv; const to = a[a.indexOf(a.includes('--results') ? '--results' : '--out') + 1];
        for (const [k, f] of Object.entries(${JSON.stringify(outputs)})) writeFileSync(to.endsWith('.json') ? to : to + '/' + f, JSON.stringify(raw[k]));
        writeFileSync(${JSON.stringify(path.join(dir, 'env.json'))}, JSON.stringify(process.env));
        // One by one, so that ../../../schema/exit-codes.test.mjs can read them.
        if (raw.exit === 1) process.exit(1);
        if (raw.exit === 2) process.exit(2);
        if (raw.exit === 3) process.exit(3);`);
    }
    for (const [name, banner] of Object.entries(VERSIONS)) tool(name, `echo '${banner}'`);
    for (const name of ['tar', 'dirname', 'readlink', 'mkdir', 'cat', 'rm', 'tee', 'test']) tool(name, 'exit 0');
    symlinkSync('/bin/sh', path.join(bin, 'sh'));
    symlinkSync(process.execPath, path.join(bin, 'node'));
    // cmake notes the source directory, and ninja makes a plugin only when there
    // is none yet: a build that goes by what is already there, as the real one does.
    tool('cmake', 'while [ $# -gt 1 ]; do case "$1" in -S) s=$2;; -B) b=$2;; esac; shift; done; /bin/mkdir -p "$b"; echo "$s" > "$b/source"');
    tool('ninja', 'cd "$3" || exit 1; read -r s < source; for so in libPropertyObserver.so libIntentGate.so; do [ -e $so ] || /bin/cat "$s/plugin.cpp" > $so; done');
    for (const d of ['pass-instrumentation/observer', 'clang-plugin']) write(at(d, 'plugin.cpp'), 'first');
    write(path.join(co, 'apps', 'cli', 'dist', 'index.js'), '');

    body({
      dir, co, bin, at, write, tool, raw, save,
      expected: (id) => at('eval', 'repro', 'expected', `${id}.json`),
      run: (args, { env = {}, work = 'w' } = {}) => {
        const r = spawnSync(process.execPath, [at('eval', 'repro', 'run-repro.mjs'), '--work', path.join(dir, work), ...args],
          { encoding: 'utf8', cwd: dir, env: { PATH: bin, ...env } });
        return { code: r.status, out: r.stdout + r.stderr };
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('recorded and run again: every experiment is equal, exit 0', { skip }, () => scratch(({ run, expected }) => {
  const first = run(['--record']);
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, /recorded 4 of 4 experiments/);
  for (const id of ['ablation', 'comparison', 'second-vendor', 'negative-controls']) assert.ok(existsSync(expected(id)), id);
  const again = run([]);
  assert.equal(again.code, 0, again.out);
  assert.equal(again.out.match(/ EQUAL: /g).length, 4);
}));

test('one changed row is 2', { skip }, () => scratch(({ run, raw, save }) => {
  assert.equal(run(['--record']).code, 0);
  raw.ablation.ablation.cells[0].gates.sourceGate.result = 'DETECTED';
  save();
  const r = run([]);
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /cells > erasure\/clang-18__O2__mit-off > gates > sourceGate/);
}));

test('another compiler version is 3, although every row agrees', { skip }, () => scratch(({ run, tool }) => {
  assert.equal(run(['--record', '--only', 'second-vendor']).code, 0);
  tool('clang-18', "echo 'Ubuntu clang version 18.1.8'");
  const r = run(['--only', 'second-vendor']);
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /clang-18: recorded 18\.1\.3, here 18\.1\.8/);
}));

test('a missing optional tool is 3, names its parts, and does not hide the others', { skip }, () => scratch(({ run, bin, raw, save }) => {
  assert.equal(run(['--record', '--only', 'comparison']).code, 0);
  rmSync(path.join(bin, 'checksec'));
  const parts = Object.keys(JSON.parse(readFileSync(path.join(path.dirname(bin), 'w', 'repro-report.json'), 'utf8')).judgements[0].compared).length;
  let r = run(['--only', 'comparison']);
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /skipped +arm 5 checksec: no checksec/);
  assert.match(r.out, new RegExp(`SKIPPED: ${parts - 2} of ${parts} parts measured, differences: 0`));
  raw.comparison.comparison.cells[0].link.rc = 1;
  save();
  r = run(['--only', 'comparison']);
  assert.equal(r.code, 2, r.out);
}));

test('a tool the runners start by name is looked for before they start', { skip }, () => scratch(({ run, bin }) => {
  // node starts half of them, arm 9 makes a package with tar and compiles
  // through a shell wrapper that calls dirname and readlink, and llvm-readelf-18
  // reads every object of the negative controls.
  const used = {
    ablation: ['node'],
    comparison: ['tar', 'dirname', 'readlink'],
    'negative-controls': ['llvm-readelf-18', 'mkdir', 'cat', 'rm', 'tee', 'test'],
  };
  for (const [id, names] of Object.entries(used)) {
    for (const name of names) {
      rmSync(path.join(bin, name));
      const r = run(['--only', id]);
      assert.equal(r.code, 3, r.out);
      assert.match(r.out, new RegExp(`skipped +all of it: no .*\\b${name}\\b`));
    }
  }
}));

test('--alive-tv takes a file in the current directory', { skip }, () => scratch(({ run, bin, dir }) => {
  renameSync(path.join(bin, 'alive-tv'), path.join(dir, 'alive-tv'));
  assert.equal(run(['--record', '--only', 'comparison']).code, 3);
  const r = run(['--record', '--only', 'comparison', '--alive-tv', 'alive-tv']);
  assert.equal(r.code, 0, r.out);
}));

test('a runner that fails after writing its record is 5', { skip }, () => scratch(({ run, raw, save }) => {
  assert.equal(run(['--record', '--only', 'second-vendor']).code, 0);
  raw['second-vendor'].exit = 1;
  save();
  const r = run(['--only', 'second-vendor']);
  assert.equal(r.code, 5, r.out);
  assert.match(r.out, /run-controls\.mjs exited 1/);
}));

test('a plugin that does not build is 5, and nothing is measured with it', { skip }, () => scratch(({ run, tool, dir }) => {
  tool('ninja', 'echo "ninja: build stopped"; exit 1');
  const r = run(['--only', 'ablation']);
  assert.equal(r.code, 5, r.out);
  assert.match(r.out, /ninja: build stopped/);
  assert.equal(existsSync(path.join(dir, 'env.json')), false, 'the runner was started');
}));

test('an analyser that does not start is 3, and is not recorded', { skip }, () => scratch(({ run, co, write, expected }) => {
  write(path.join(co, 'apps', 'cli', 'dist', 'index.js'), "throw new Error('broken');");
  for (const args of [['--only', 'ablation'], ['--only', 'ablation', '--record']]) {
    const r = run(args);
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /does not start/);
  }
  assert.equal(existsSync(expected('ablation')), false);
}));

test('a control that did not hold is never recorded', { skip }, () => {
  const break_ = {
    ablation: (r) => { r.ablation.harnessControls.runs[0].controls[0].held = false; },
    comparison: (r) => { r.comparison.controls.positive[0].passed = false; },
    'second-vendor': (r) => { r.probe.probes[1].p3Control.pass = false; },
    'negative-controls': (r) => { Object.assign(r.latest.cases[1], { pass: false, findings: [] }); r.exit = 2; },
  };
  scratch(({ run, raw, save, expected }) => {
    for (const [id, change] of Object.entries(break_)) {
      change(raw[id]);
      save();
      const r = run(['--record', '--only', id]);
      assert.equal(r.code, 5, `${id}: ${r.out}`);
      assert.match(r.out, /NOT RECORDED: a control did not hold/);
      assert.equal(existsSync(expected(id)), false, id);
    }
  });
});

test('a control that did not hold is not equal, even when every row agrees', { skip }, () => scratch(({ run, raw, save }) => {
  assert.equal(run(['--record', '--only', 'negative-controls']).code, 0);
  raw['negative-controls'].latest.summary.unpaired = 1;
  raw['negative-controls'].exit = 3;
  save();
  const r = run(['--only', 'negative-controls']);
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /CONTROL_FAILED: 1 of 1 parts measured, differences: 0/);
}));

test('the plugins are built again in a --work that is used again', { skip }, () => scratch(({ run, at, write, dir }) => {
  const plugin = () => readFileSync(path.join(dir, 'w', 'plugins', 'libPropertyObserver.so'), 'utf8');
  assert.equal(run(['--record', '--only', 'ablation']).code, 0);
  assert.equal(plugin(), 'first');
  write(at('pass-instrumentation', 'observer', 'plugin.cpp'), 'second');
  const r = run(['--only', 'ablation']);
  assert.equal(plugin(), 'second');
  assert.match(r.out, /inputs changed since expected\/ was recorded: compiler\/pass-instrumentation\/observer/);
}));

test('a file in expected/ that is not a record of the experiment is 5, before anything is built', { skip }, () => scratch(({ run, expected, dir, write }) => {
  assert.equal(run(['--record', '--only', 'second-vendor']).code, 0);
  const good = readFileSync(expected('second-vendor'), 'utf8');
  const { toolchain: _, ...headless } = JSON.parse(good);
  for (const text of [good.slice(0, 900), JSON.stringify(headless), '{}', 'null', good.replace('"experiment": "second-vendor"', '"experiment": "ablation"')]) {
    write(expected('second-vendor'), text);
    const r = run(['--only', 'second-vendor'], { work: 'untouched' });
    assert.equal(r.code, 5, r.out);
    assert.match(r.out, /is not a record of second-vendor/);
    assert.equal(existsSync(path.join(dir, 'untouched')), false);
  }
  assert.equal(run(['--record', '--only', 'second-vendor']).code, 0, '--record can replace it');
  assert.equal(run(['--only', 'second-vendor']).code, 0);
}));

test('the experiments get PATH, an empty HOME, a TMPDIR under --work, and nothing else of the environment', { skip }, () => scratch(({ run, dir }) => {
  const r = run(['--only', 'second-vendor'], { env: { HOME: '/nonexistent', LAB: '/nonexistent', OBS_EFFECT_POINTERS: '1', CCC_OVERRIDE_OPTIONS: 'x-O2' } });
  assert.equal(r.code, 3, r.out);
  const seen = JSON.parse(readFileSync(path.join(dir, 'env.json'), 'utf8'));
  delete seen.__CF_USER_TEXT_ENCODING; // macOS adds it to every process
  assert.deepEqual(Object.keys(seen).sort(), ['HOME', 'PATH', 'TMPDIR']);
  assert.ok(seen.HOME.endsWith(path.join('w', 'home')) && seen.TMPDIR.endsWith(path.join('w', 'tmp')));
}));
