# compiler/eval/repro — measure the evaluation again, from tracked files

Until 2026-12-22 three of the experiments under `compiler/eval` could only be
run on one machine. The cases they compile, and the oracle library that decides
each cell, were in a measurement workspace outside the repository. This
directory holds those inputs, a runner that builds what the experiments need and
runs them, and `expected/`: what they came out as, one row per verdict.

```sh
npm ci && npm run build          # writes apps/cli/dist/index.js, the analyser
node compiler/eval/repro/run-repro.mjs --work /some/new/directory
```

Linux with node 18 or later, `clang-18`, `llvm-18` (`llvm-readelf-18`, for the
negative controls), `llvm-18-dev`, `libclang-18-dev`, `gcc-13`, `g++-13`,
`binutils`, `coreutils`, `tar`, `cmake`, `ninja-build`, and for three of the
comparison's arms `clang-tools-18` (`scan-build-18`), `checksec` and `alive-tv`
(`../comparison/README.md` says how that one is built). Nothing here uses the
network; the `npm ci` line above does.

| | |
|---|---|
| `--work DIR` | where everything is built and written; outside the checkout, and empty or left by an earlier run, whose files are deleted first |
| `--only a,b` | a subset of `ablation`, `comparison`, `second-vendor`, `negative-controls` |
| `--plugins DIR` | use `libPropertyObserver.so` and `libIntentGate.so` from here instead of building them |
| `--cli FILE` | an analyser other than `apps/cli/dist/index.js` |
| `--alive-tv FILE` | for arm ⑥; the default is `alive-tv` on `PATH` |
| `--jobs N` | for the plugin build (default 2) |
| `--record` | write `expected/` from this run, and compare nothing; not with `--plugins` or `--cli` |

Every flag the runners need is passed to them. Of the caller's environment they
get `PATH` and nothing else; `HOME` is a new empty directory and `TMPDIR` is one
under `--work`. So a default that still pointed at somebody's machine would find
nothing, and a variable that a compiler or the observer reads cannot move a
result.

## What the exit code says

| | |
|---|---|
| 0 | every selected experiment was measured in full, on the recorded toolchain, and equals `expected/` |
| 2 | something differs; each row is printed with both values |
| 3 | not decided: a tool was missing and its parts were skipped, or a control did not hold, or the toolchain is not the recorded one, or there is nothing recorded to compare with |
| 4 | bad arguments; nothing was written |
| 5 | a plugin did not build, or an experiment wrote no record or one that `--record` refuses, or a file in `expected/` cannot be read |

A part or an experiment that is not there is never equal. `lib/compare.mjs`
starts from the parts an experiment is defined to have, not from the ones that
arrived, and `test/compare.test.mjs` and `test/expected.test.mjs` hold it to
that: every row of every recorded file is changed in turn, and each change has
to make the exit code 2.

That is not enough by itself, because two dead detectors agree with each other.
So a run in which a control did not hold is never equal either, whatever its
rows say (`failedControls` in `lib/experiments.mjs`). For the negative controls
that is every case: a positive that stayed silent, a negative that was reported,
a negative that had no positive in its configuration. And where a count of zero
could mean "found nothing" or "did not run", the exit code of the tool is
compared next to it: arms ② and ③ of the comparison report nothing in any cell.

On another toolchain the differences are still printed, but the code is 3. They
say something about that toolchain, not about this tree. The tool versions and
the operating system release are compared; the packaging part of a banner is
not.

## What is compared

Verdicts, attributions and the counts a table is made of. Paths, times, host
names and prose are left out (`lib/experiments.mjs`). Each experiment is cut
into parts, so that a missing `checksec` leaves out what `checksec` measured and
nothing else.

| experiment | what it is | parts |
|---|---|---|
| `ablation` | components A to I over 88 cells (`../ablation`) | cells, configurations, harness controls, component F |
| `comparison` | nine arms over 48 clang cells (`../comparison`) | one per arm, the links, and the controls |
| `second-vendor` | clang-18 and gcc-13 over 80 cells with one assembly oracle (`../second-vendor`) | controls, both oracles, their agreement, the vendor table, the gcc dump probe |
| `negative-controls` | compiler output the introduction rules must not report, and positives they must (`../negative-controls`) | one row per case and level |

`expected/<experiment>.json` also holds the toolchain, and a digest per input:
the programs an experiment starts, what they import, the plugin sources, and the
runner and its projections. The digests decide nothing. Every comparison prints
which inputs changed since the file was recorded, which is where to look first
when it differs. `test/inputs.test.mjs` follows the imports and fails when a
file is in no input.

`--record` is the only thing that writes `expected/`, and it compares nothing:
a run cannot agree with a file it has just written. It refuses when a part was
skipped and when a control did not hold. It takes no plugins and no analyser
from elsewhere; it deletes the build an earlier run left, builds the plugins from
this tree, and measures `apps/cli/dist/index.js`. That file is built and not
committed, so its digest is recorded and its source is not: run `npm run build`
first. When an input is not committed it writes the file and says so in
`recordedFrom`.

## The cases and the oracle library

`cases/` are six small C programs with a manifest each: which function is the
subject, which one is the control, what the effect is, and at which levels and
with which mitigation they are compiled. They are test inputs that contain the
defect on purpose.

`lib/oracle/` is the library the ablation and the first oracle decide with.
`run-repro.mjs` copies both into `<work>/lab`, because the library writes its
builds beside its own location and would otherwise write into the checkout.

Both were ported on 2026-12-22. In the cases one string changed: the harmless
banner in `notappear` that shows the byte search can see anything at all. In the
library, `predicates.mjs` is byte-identical to the original, and the rest lost
the parts that nothing here imports. All 88 cells were then built with the
original library and cases and with these, and read at every layer: 408
readings, no difference in a verdict, a count, or a piece of evidence. In 120 of
them there was nothing to read on either side, because they are the AST and the
two IR layers of the 40 `gcc-13` cells; the other 288 had a text. Outside
`notappear` the preprocessed text, both IR files, the assembly, the object and
the executable are the same bytes. The AST dumps are not, and neither are two
dumps of the original, because clang prints addresses into them; with the
addresses numbered in order of appearance, the ten that were compared this way
are equal.

`first-oracle.mjs` stands in for an envelope that is not tracked. The
second-vendor cross-check asks whether its own assembly oracle agrees with the
first one, and it read the first one's answers from an older result file. This
script computes those answers again, from the assembly only. The older file also
held a pass name for each clang cell and a reading of the linked artefact; those
are null or absent here, and the cross-check never compared them.

## What this does not reproduce

- **The ablation's published column F.** The matrix of 2026-08-17 used a
  verifier that is not in this repository, on bundles with a file list and a
  detached signature. Here component F is `compiler/evidence/verify.mjs` on a
  bundle made in the run. That is a new measurement with its own table
  (`../ablation/README.md`, section 8), and it neither confirms nor replaces the
  old one.
- **Arms ② and ⑤ without `scan-build-18` and `checksec`, and arm ⑥ without
  `alive-tv`.** They are reported as skipped and the exit code is 3. A machine
  without them can still compare everything else.
- **Anything on another toolchain.** Which pass removes a wipe, and whether one
  does, is a property of the compiler version.
- **The times** in `../comparison/README.md` and elsewhere.
- **Experiments over other people's code**, and the ones that need a debugger or
  root. They are outside this package; their own READMEs say how they are run.
- **Independence.** A rerun shows that the numbers follow from these files. It
  is the same oracle on the same six programs, so an error in the oracle comes
  out again.

## Recorded, and run again, 2026-12-24

Ubuntu 24.04 (WSL2), clang 18.1.3, gcc 13.3.0, binutils 2.42, checksec 2.6.0,
`alive-tv` on LLVM 20.1.2. All four experiments are recorded.
`negative-controls` was the last, on 2026-12-24: 191 cases, 53 of ordinary
compiler output and 138 with something put in. The other three were recorded
again that day, after changes to the runners and to the evidence verifiers, and
every value in their `parts` is the one of the day before.

The first recording was made on 2026-12-22 and replaced the next day, after a
review of this runner and a change to `compiler/evidence/verify.mjs`. What is new
in the second one is the exit codes and the headline in arms ② and ③, their
three controls, and two rows of component F, which that verifier now detects.
Every other value is the same in both.

**From a clean copy.** The files a commit would hold were copied to a new
directory, without a `.git`, and the runner was started there in a mount
namespace in which `/root`, `/home` and `/mnt` were empty. `HOME` was an empty
directory and the environment held `PATH` and `HOME` and nothing else. So
neither the measurement workspace nor any earlier build was there to be read.
Two things were put in by hand: the analyser bundle, which `npm run build` would
have written, and the `alive-tv` binary, passed with `--alive-tv`. The recording
was made this way. Then everything was built and measured again in another
`--work`: all 25 parts were equal, exit 0. That was on 2026-12-23. What is in
`expected/` now was recorded the next day from a copy of the same kind, without
the empty namespace, and measured again from a second copy: all 26 parts were
equal, exit 0.

| 2026-12-23 | recording | measured again |
|---|---|---|
| `ablation` | 379 s | 60 s |
| `comparison` | 396 s | 2028 s |
| `second-vendor` | 28 s | 90 s |
| whole run, with the plugins | 850 s | 2210 s |

These times say more about the machine than about the package: it was running a
great deal of other work, and the same step took five times as long in one run as
in the other. On the day before, with less of it, a whole run took 404 s. On
2026-12-24 the four were run side by side, each with its own plugins: 133, 313, 41
and 87 s.

**Against the older results.** The projections in `lib/experiments.mjs` were
also applied to the result files kept from 2026-08-16 to 2026-12-11, and
compared with this run, after mapping the names two arms had in August to the
ones they have now. Every compared row is the same in all three experiments,
with these exceptions, which are all things that changed and not results that
moved:

- component F of the ablation, which is a different measurement (above);
- arms ⑥ and ⑨ and their seven controls in the comparison of 2026-08-16, which
  did not run then, and arm ⑨ and its five in the first run of 2026-12-11;
- the three controls for arms ② and ③, which were added on 2026-12-23. The exit
  codes and the `scan-build` headline that are compared since then are in the
  older files too, and are the same.

The eighty states of the first oracle are the same as in the untracked envelope
that the cross-check read before.

**Does it notice?** In a scratch copy: one verdict changed in
`expected/second-vendor.json` gives exit 2 and names the cell. An oracle that no
longer counts inline zeroing gives exit 2 with eleven differences. No `gcc-13`,
an analyser that does not start, and a `clang-18` that reports another version
give exit 3. So do no `checksec` and no `alive-tv`, with the other parts of the
comparison measured and equal. An observer that does not build and a runner that
crashes give exit 5.

It also noticed a change that nobody had made for it. Between two runs on
2026-12-23 `compiler/evidence/verify.mjs` began to refuse a file that nothing
lists and a name given twice. The next run was exit 2, with the seven values of
those two rows and the directory that had changed.

Seven ways past the first version of this runner were found by review and are
closed. An introduction detector made to report nothing was
recorded and then agreed with, exit 0; now `--record` refuses it, and against a
record of the working one it is exit 2. Arms ② and ③ were equal with a compiler
that failed on every `--analyze` and `-Wall`; that is exit 2. A `--work` used
twice kept the plugin of the first run when a source changed and kept an old
modification time; the build is deleted now. `--record` took an analyser from
anywhere. `--work` could reach into the checkout through a link. A verifier that
crashed on what it misses scored 4 of 4 in component F. And a damaged file in
`expected/` was a stack trace, or "nothing recorded".

## Tests

`node --test compiler/eval/repro/test/*.test.mjs` needs no compiler and measures
nothing. It covers the comparison, the projections, what counts as a failed
control, the inputs, the recorded files, the oracle library, and the runner
itself over stand-in tools and stand-in experiments (`test/wiring.test.mjs`,
Linux only). Whether the experiments still come out as recorded is known only
after a real run.
