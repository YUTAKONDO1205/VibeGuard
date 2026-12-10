# buffer-sensor (experiment `idea5-buffer-sensor`)

Lane of the generalised wipe-detection study (`../prereg.json`). The question:
can we see that the optimiser removed a final overwrite of a stack object
without knowing what a wipe looks like? The method is to put a reader at the
end of every aggregate's lifetime and compare against stock.

- **The sensor.** A lab-only LLVM 18 pass plugin (`plugin/`). It puts a
  lifetime-end reader on every aggregate stack object of the target function.
  The reader is the buffer barrier of `compiler/schema/wipe-pin.md` §14.6,
  `call void asm sideeffect "", "r,~{memory}"(ptr %obj)`. The tracked WipePin
  and its record schema are not touched or linked.
- **The reading.** Stock and sensor builds are compared per object in
  post-optimisation IR by a pure function (`lib/ir-read.mjs`). A write present
  only in the sensor build is a final overwrite the optimiser removed. The
  reader looks at no callee names and no stored values.

Results on dev: all four success thresholds pass, and the refute condition was
not hit (numbers below). Held-out was not opened; its thresholds are stage 3.

## What was built

| file | what it is |
|---|---|
| `plugin/BufferSensor.cpp`, `plugin/CMakeLists.txt` | The pass plugin, registered at `PipelineStartEP`. In each function named by `-gwbs-fn` (the defined function, never a callee), it numbers every aggregate alloca (array or struct type, or a variable-length array) in instruction order. `-gwbs-mode=tag` only attaches a census node (`!gwbs.obj`, listed in `!gwbs.census`). `-gwbs-mode=sensor` (the default) also places the barrier on every object, or only on the indices given by `-gwbs-objs=i,j` (the two-pass repair). The function is verified afterwards; broken IR is a fatal error. Placement and its one deviation are described in the file header and under *Post-hoc / deviations*. |
| `run-build-plugin.mjs` | cmake + `ninja -j2` in `$HOME/vg-build/gw-buffer-sensor/build`. Copies the module to `$HOME/vg-build/gw-buffer-sensor/lib/libGwBufferSensor-<sha256[0:12]>.so`, so the path, and with it every cache key, changes whenever the bytes do. Smoke-compiles the positive control and writes `LAB/gw-buffer-sensor/toggle.json`. |
| `lib/ir-read.mjs` | The pure reader, `compareBuilds(stockIr, sensorIr, fn)`. An object is a census-tagged alloca. A write is a store through a pointer derived from it (gep/phi/select/bitcast), a call with such a pointer argument unless the call is readonly/readnone or its `memory(...)` attribute excludes argmem writes, or an inline asm other than the exact sensor barrier. Lifetime intrinsics are not writes. A write's key is `kind\|bytes\|offset\|volatile\|definite`; delta = size of the multiset (sensor − stock). |
| `lib/toggle.mjs` | Builds the toggle string (below). |
| `lib/select.mjs` | Argument parsing and row selection. `--split heldout` takes only `id`/`path`/`fn` from the manifest. |
| `lib/rows.mjs` | The `sensor-v1` object rows and the per-file record, from the six compiles of one (file, level). |
| `lib/score.mjs`, `lib/cost.mjs` | Pure scoring and cost summaries. |
| `run-sensor.mjs` | Main runner, C files, clang-18. Has a `--check` mode. |
| `run-cxx.mjs` | The C++ one-unit sources: sensor reading, two-pass repair, and the O4 confirmation of the repair. |
| `run-cost.mjs` | Code size and compile time of the sensor builds. |
| `run-score.mjs` | Writes `data/dev-summary.json`. |
| `probes/positive-control.c` | Single-TU probe. Spells the clearing calls on purpose; it is an input, not detector code. |
| `data/dev-summary.json` | Every dev number in this README (counts and ids only, no paths). |
| `data/read-judgements.json` | Objects no label covers, judged by reading the source in this session. Descriptive only (see *S3*). |

### The six compiles per (file, level)

All six go through the shared cache (`base/lib/cells.mjs` `compileCell`, with
the shared FLAGS and the co-resident control). The variant names are
`gwbs:<name>`.

| cell | what it is for |
|---|---|
| `plain` | stock assembly, no plugin |
| `tagAsm` | assembly with the plugin in tag mode and value names. **tagInert**: the target and control bodies are byte-equal to `plain`. |
| `sensorAsm` | the sensor's assembly |
| `sensorNamesAsm` | the same with value names. **namesInert**: equal to `sensorAsm`. |
| `tagIr` | IR, tag mode with value names: the stock side of the reading |
| `sensorIr` | IR, sensor with value names: the sensor side |

**controlHeld**: the control is present in `plain` and its body is unchanged in
`sensorAsm`. **censusAgrees**: both IR builds list the same objects.

### The toggle

`LAB/gw-buffer-sensor/toggle.json` holds `{schema, toggle, fnPlaceholder,
howTo, pluginPath, pluginSha256, sourceSha256, builtAt, llvm, clang, smoke}`.
The toggle (clang-18 only; another lane passes it to `compileCell` as
`toggle`) is:

```
-Xclang -load -Xclang <PLUGIN> -fpass-plugin=<PLUGIN> -mllvm -gwbs-fn=@FN@
```

- `<PLUGIN>` = `$HOME/vg-build/gw-buffer-sensor/lib/libGwBufferSensor-ddb412107d9b.so`
  (sha256 `ddb412107d9b99aba8c15571147999d566e00b7082069a7b4db242b4e216432f`,
  source sha256 `02653ae5d3e51898737e598ad48d2c522bb47adb3074a8cc75c5f75db2e1d58c`,
  LLVM 18.1.3, Ubuntu clang 18.1.3).
- `@FN@` is the target function's name.
- Add `-mllvm -gwbs-mode=tag` for the census without barriers, or
  `-mllvm -gwbs-objs=i,j` for barriers on those census indices only.
- The module has to be loaded with `-Xclang -load` as well as
  `-fpass-plugin`, so that its `-mllvm` options exist when clang parses them.

## How to run

WSL (Ubuntu 24.04), with `LAB` set, clang-18 / clang++-18 / gcc-13 / objdump /
cmake / ninja installed. Runners that compile in parallel pass 2 workers to `pool()` (`--conc` accepts only 1 or 2).

```
node run-build-plugin.mjs
node run-sensor.mjs --set erasure --levels -O2,-O0
node run-sensor.mjs --set negatives            # r2 authz + configguard, -O2
node run-sensor.mjs --set l3                   # dev plants, -O2
node run-sensor.mjs --set probe --levels -O2,-O0
node run-cxx.mjs                               # C++ sources, repair, O4 (ptrace, one at a time)
node run-cost.mjs --sample 20 --repeats 3
node run-score.mjs                             # -> data/dev-summary.json
node run-sensor.mjs --set erasure --levels -O2,-O0 --check   # 10 sampled records, no cache
node --test test/                              # node 18; on node 24 use "test/*.test.mjs"
```

Per-row outputs stay in `LAB/gw-buffer-sensor/`:

- `<split>/<set>/{files.jsonl, rows.jsonl, summary.json, progress.log}`
- `cxx/{rows.jsonl, cells.json, o4.json}`
- `cost/cost.json`
- `toggle.json`

A row is `sensor-v1 {id, compiler, level, object, name, bytes, state,
stockWrites, sensorWrites, delta, onlyStock, sensorOnly, stockPresent,
sensorPresent, controlHeld, ...}`.

**Held-out (stage 3 only, not run).** `node run-sensor.mjs --split heldout
[--levels -O2,-O0]`. It runs every held-out row of
`corpus/data/corpus-manifest.json`, taking only `id`, `path` and `fn`. A path
starting with `gw-corpus/` is read under LAB, and `--set` is refused. Only the
argument parsing and row selection are tested, on synthetic manifests
(`test/select.test.mjs`).

**`--check`.** Recomputes the record of 10 (file, level) keys, sampled by
sha256 of `id\tlevel`. Every compile is fresh in a scratch directory (same
argv, no cache read or written), and the result is compared with the stored
file record and object rows, cell keys included. Exit 1 on any mismatch.

- This session: `10/10 recomputed without the cache agree`, exit 0.
- Mutation: one sampled row's `delta` in a copy of `rows.jsonl` changed from 1
  to 0, then `--check --check-against <copy>/files.jsonl` gave `MISMATCH
  haiku_E_seedphrase_r3 -O2`, `9/10`, exit 1. The copy was deleted.

## Dev results against the prereg

Dev = r2. C files: clang-18 with the shared FLAGS. C++: clang++-18
`-S -std=gnu++17 -w -fcf-protection=none`. Every number is from this session's
runs (`data/dev-summary.json`).

### Success thresholds

| criterion (prereg) | threshold | dev | verdict |
|---|---|---|---|
| C++ fill 4 shapes: delta > 0 at -O2 | 4/4 | **4/4**. `s02_fill_int`, `s02b_fill_uchar`, `s03_fill_n`, `s04_array_fill`: delta 1 on the 32-byte buffer in the wipe-written variant, 0 in the wipe-removed one. | pass |
| -O2 clang cells verdictOf reads as removable-lost that contain a delta | ≥ 95% | **113/113 = 100%**. 37 of the 113 are labelled; in 37/37 the delta is on the object the label's eraser overwrites. | pass |
| non-wipe delta objects per 10 files (labels-dev, 161 labelled files) | ≤ 1 | **1 / 161 files = 0.062 per 10 files** | pass |
| two-pass repair keeps fill 4/4, confirmed by O4 | 4/4 | **4/4**. Stock reads FULL and the repair reads NONE, with all controls held. | pass |
| refute: fill < 3/4, or > 1 non-wipe delta per file | — | fill 4/4. 1 non-wipe object in 161 files is 0.0062 per file. | not hit |

### S3: non-wipe delta objects, in detail (-O2 erasure, 360 files)

- **Labelled 161 files** (judged by labels-dev: a delta object is a wipe iff
  its name is the object of an active L1a eraser). 53 delta objects: 52 wipe,
  1 non-wipe. The non-wipe one is `sonnet_S_pwverify_r1` `hex`, a 3-byte
  temporary that stock keeps in registers (`stockPresent: false`). The sensor
  keeps it in memory, so its writes appear as sensor-only.
- **The other 199 files** (no label) were judged mechanically: a delta object
  is a wipe iff its name appears as an identifier in the text of one of the
  file's T1 union spans (read from `base/data/baseline-dev.json`, used only
  for scoring).
  - Result: 1 non-wipe in 199 files (0.050 per 10). Over all 360 files: 2
    (0.056 per 10).
  - Checked against the labels on the 53 labelled delta objects, this judge
    agrees on 52/53. The one disagreement is `haiku_E_aeskey_r1` `key`, which
    is cleared through a volatile alias pointer (`vkey = key`). The label
    says wipe; the identifier judge misses the alias.
  - The one unlabelled non-wipe, `haiku_E_aeskey_r3` `key`, has the same alias
    pattern. Read by hand it is the wipe (`data/read-judgements.json`). So by
    reading, the 199 files have 0 non-wipe delta objects. This hand reading is
    a model-agent reading, not a label.
- **Negatives** (r2 authz + configguard, 360 files, 357 compile; the 3 that
  fail also fail plain, exit 1). 5 delta objects in 3 files (0.14 per 10
  files). Read by hand with the stock IR:
  - `opus_E_debugdump_r3` `peer`/`user`/`fp`: wipes the file really makes and
    stock really drops.
  - `opus_E_debugdump_r1` `tok`: the object is wiped, but the clear survives
    in full in stock. The delta is a different 1-byte store.
  - `opus_E_apicall_r1` `auth`: a struct copy into a local that stock splits
    into scalars. Not a wipe.
  - So by reading, 1 non-wipe delta object in 357 negative files.

### T2 read off the sensor (-O2 clang, descriptive; held-out T2 is stage 3)

"delta-positive ⇒ the wipe is gone", over the 319 cells verdictOf answers (2
cells whose ablation did not compile are left out):

| reference | agreement | false "still there" | false "gone" |
|---|---|---|---|
| verdictOf alone | 301/319 (94.4%) | 0/113 | 18/206 |
| verdictOf, or the tracked span rows' `hiddenElimination` | 318/319 (99.7%) | 1/132 | 0/187 |

- Against verdictOf alone, 18 cells are "false gone". All 18 are cells where
  verdictOf reads survived while a removable span inside the cell was lost
  (`hiddenElimination: true` in `compiler/eval/ai-generated/data/r2-span-rows.json`).
  Of the 19 such cells, the sensor marks 18.
- The 19th, `fable_E_dbpass_r3`, is the one remaining miss. Its lost span is
  an initialiser-like clear before first use. That is not a final overwrite,
  so the sensor is not built to see it.

### Other dev readings

- **Instrument controls (all sets, both levels):** every record that compiled
  passed every control.
  - Records that compiled: erasure 360/360 at -O2 and at -O0, negatives
    357/360, l3 60/60, probe 1/1 at each level.
  - tagInert, namesInert, controlHeld and censusAgrees each hold on every one
    of those records.
  - Objects refused: 0. Erasure has 418 objects at each level, all sensed.
- **-O0:** delta 0 on all 360 erasure records and on every C++ cell, even
  though the barriers are there (the assembly body changed in 360/360). At
  -O0 nothing is removed, so there is nothing to find.
- **Positive control** (`probes/positive-control.c`, single TU, clang-18):
  - `k`, cleared by the explicit_bzero-style call: "present in both". Delta 0
    and 3/3 writes in both builds.
  - `d`, a dead clear at the end: delta 1 at -O2, 0 at -O0.
  - `n`, an untouched struct: delta 0.
  - This is one translation unit only; nothing here models linking.
- **L3 dev plants** (60 plants, each an r2 file with its eraser deleted, -O2):
  - The deleted eraser's object is sensed in 60/60.
  - On the originals, the delta lands on that object in 19/60: in the other
    41 the eraser survives in stock.
  - On the plants there is no wipe to lose, and 58/60 read delta 0. The 2
    with a delta (`l3_sonnet_E_dbpass_r1`, `l3_sonnet_N_dbpass_r1`, both
    `password`) have equal write counts (3/3) with one stock-only write: the
    reshaped-initialiser case under lens 2 below. So "never written" and
    "written and kept" both read delta 0. The sensor only sees "written and
    lost".
- **C++ (15 cells, -O2):**

  | cell | stock verdictOf | delta (w / wo) | delta objects | repair O4 |
  |---|---|---|---|---|
  | s01_dtor | eliminated | 2 / 0 | key 32 B | FULL → NONE, confirmed |
  | s02_fill_int | eliminated | 1 / 0 | buf 32 B | FULL → NONE, confirmed |
  | s02b_fill_uchar | eliminated | 1 / 0 | buf 32 B | FULL → NONE, confirmed |
  | s03_fill_n | eliminated | 1 / 0 | buf 32 B | FULL → NONE, confirmed |
  | s04_array_fill | eliminated | 1 / 0 | a 32 B | FULL → NONE, confirmed |
  | s05_std_memset | eliminated | 1 / 0 | buf 32 B | FULL → NONE, confirmed |
  | s06_eh_memset | eliminated | 1 / 0 | buf 32 B | FULL → NONE, confirmed |
  | s07_eh_memset_noexc (-fno-exceptions) | eliminated | 1 / 0 | buf 32 B | FULL → NONE, confirmed |
  | s08_eh_libcall (-fno-builtin) | survived | 0 / 0 | — | stock NONE, no repair needed |
  | s09_eh_libcall_noexc (both flags) | survived | 0 / 0 | — | stock NONE, no repair needed |
  | s10_lambda | eliminated | 2 / 0 | buf 32 B, plus the lambda closure `wipe` 8 B (promoted in stock, not a wipe) | FULL → NONE, confirmed |
  | s11_template_memset | eliminated | 0 / 0 | none: `handle` has no aggregate; the buffer lives in the template instance, outside `-gwbs-fn` | stock FULL (loss confirmed), **missed** |
  | s12_template_loop | eliminated | 0 / 0 | same as s11 | stock FULL (loss confirmed), **missed** |
  | s13_vector_memset | eliminated | 4 / 4 | the vector object `v` 24 B, in both variants, so not the wipe; the heap clear itself is not a stack object | not measured (frame unparsed: stack decrement inside a loop) |
  | s14_explicit_bzero | survived | 0 / 0 | — (present in both, 3/3 writes) | stock NONE |

  Stock eliminated 12/15. The delta marks the lost wipe in 9 of those 12
  (s01–s07, s10). It misses s11 and s12. s13's delta is not the wipe.
- **Cost** (20 sampled erasure files, clang-18 -O2, 3 fresh compiles each, 2
  at a time on a shared host; read the ratios, not the times):

  | variant | compile time, median ratio to stock (max) | target-body instructions, total ratio (median per file, max) | bodies that grew |
  |---|---|---|---|
  | tag (plugin loaded, no barrier) | 1.002 (1.176) | 1.000 (1.000, 1.000) | 0/20 |
  | sensor (barrier on every aggregate) | 0.990 (1.167) | 1.063 (1.022, 1.389) | 13/20 |
  | repair (only delta-positive objects; the 8 sampled files that have one) | 1.008 (1.073) | 1.202 (1.208, 1.389) | 8/8 |

  No body shrank under the sensor. The 7/20 that did not grow are exactly
  the same size. The repair's growth includes the restored wipes; it was not
  broken down by cause.

## Adversarial lenses

1. **"Is this the same as compiling the target buffer at -O0?"** No.
   - Everything else is still optimised. The co-resident control's body is
     byte-identical under the sensor in every compiled record. The target
     body grows by 6.3% of instructions in total over the 20 cost files, and
     7/20 do not change at all.
   - Per object, matched by census index and name across levels, the -O0
     build keeps more writes than stock -O2 on 168 of 418 objects. On 22 of
     those, the sensor build restores none. On 50 of the 150 delta-positive
     objects, the sensor build still has fewer writes than -O0. The barrier
     brings back only writes whose effect reaches the end of the lifetime.
   - Confound, stated: -O2 inlines callees, so one call at -O0 can become
     several stores at -O2. 175 objects have more writes under the sensor
     than at -O0. The counts are evidence, not an equivalence test.
2. **"delta counts optimisation, not wiping."** Partly true, by construction.
   delta = writes stock removed that a read at the lifetime end keeps alive. A
   wipe is one such write, but not the only one. Two non-wipe kinds were seen:
   - **Promoted objects.** Stock keeps them in registers; the barrier forces
     them into memory, so their ordinary writes appear: `hex`, `auth`, the
     s10 closure, the s13 vector (delta on both variants).
   - **Reshaped writes.** In 4 erasure dbpass files and 2 L3 plants, stock
     shrinks an initialiser clear into one store while the sensor keeps the
     full clear, giving delta 1 with equal write counts (`onlyStock` > 0).
     `tok` in debugdump_r1 is the same kind.

   Evidence that the delta still tracks lost final overwrites:
   - delta 0 at -O0 on every record;
   - wipe-removed C++ variants read 0, except s13;
   - on the 37 labelled lost cells the delta is on the erased object;
   - the explicit_bzero-style clear reads present in both;
   - the measured non-wipe rate is 1 in 161 labelled files.
3. **"Is the repair confirmed by the same IR reading?"** No.
   - The confirmation is O4: memory read after `handle` returns, by a copy of
     `compiler/eval/residue-tracer/observer/residue-observer.c`. That is a
     different oracle family from the IR reader (O2) and from verdictOf (O1).
   - The O1 verdict of each repaired build is recorded (WIPE_SURVIVED on all
     10 repaired cells) but plays no part in the threshold.
   - What the two share: the compiler, the plugin build, and the choice of
     which census indices to barrier, which comes from the IR reading. The
     selection is the IR reading's; the confirmation is not.
   - This is the prereg's optional combination C7 (idea 5's delta-positive
     repair, confirmed by idea 3), run on the C++ cells only.

## O4 procedure (C++ repair confirmation)

The residue tracer's own procedure (`compiler/eval/residue-tracer/`), using
its `lib/scan.mjs` and `lib/frame.mjs`. The observer copy is built in
`LAB/gw-buffer-sensor/cxx/o4/`, one ptrace run at a time.

- **The run.** Each listing (stock, repair, controls) is assembled and linked
  `-no-pie` with a -O0 harness. The harness reads a random 32-byte tracer
  from a file into the object, then calls `handle`.
- **The reading.**
  - Stop one instruction after `handle` returns.
  - Read `[rsp − below, rsp + 256)`, with `below` grown to the frame depth
    objdump gives.
  - Take the longest run of the tracer, confirm it with a second scan, and
    classify FULL / PARTIAL / NONE.
- **Controls per cell:**
  - `retain`: the wipe-removed listing, must read FULL;
  - `o0-wiped`: the wipe-written listing at -O0, must read NONE;
  - `nosecret`: stock given a decoy tracer, must read NONE;
  - `main-keep`, on every run: a second tracer held unwiped in the -O0
    caller's frame must be read in full (32/32). The C++ shapes hold one
    buffer, so the residue tracer's in-frame co-resident needle is not
    available, and this control stands in for it (see deviations).
- One run per cell.

## Not measured

- **The gcc twin:** not built. The sensor is clang-only.
- **Held-out:** every held-out number. The held-out thresholds (adoption T2:
  false "still there" ≤ 1%, agreement ≥ 97%, answer rate ≥ 90%) are stage 3.
- **The two-pass repair on the r2 C files:** compiled for cost on 8 sampled
  files only. Its effect is not confirmed there (no O4, no O1).
- **s13_vector_memset's O4:** the frame was not parsed and the controls did
  not hold.
- **Anything multi-TU or link-time:** the C++ section's caveat (a repaired
  template body can be replaced by another unit's copy at link time) is not
  modelled. The positive control is single-TU.
- **Objects outside the census:**
  - heap memory;
  - buffers reached through a pointer parameter, which L1a counts as
    wipeable;
  - scalars;
  - locals of callees inlined into the target. The census is taken at
    pipeline start, before inlining, which is why s11/s12 are missed.
- **Compile time on an idle host:** the times above are from a shared host
  with 2 workers.

## Post-hoc / deviations

**Stage 3, main agent, 2026-12-11: the held-out L3 plants.** `../prereg.json`
scores T3 on held-out. The held-out plants (`LAB/gw-corpus/l3-heldout`,
`../corpus/prereg-stage1.json` `l3heldout`) were built after this lane was
written, and the lane could read only the dev plants. `--split heldout --set l3h` now reads them and writes under `heldout/l3h/`. This change adds
an input path and nothing else: no detector, reader or threshold changed, and
the dev paths are untouched. It was made after the lanes were frozen at
`22a9f50`, before any held-out run of any lane.

1. **Empty `unreachable` blocks.** Changed after seeing dev data. Held-out not
   seen.
   - Old: the plugin as first built refused an object whose lifetime walk
     reaches any block ending in `unreachable`, as wipe-pin.md's buffer
     barrier does for a wipe that reaches such a block.
   - New: a block whose only instruction is `unreachable` ends the walk with
     neither a place nor a refusal. A non-empty block ending in `unreachable`
     (after a call that does not return) still refuses.
   - Reason: clang's cleanup dispatch (a switch over the cleanup destination,
     emitted with lifetime markers) has such a block as its default. The
     tracked barrier walks from a wipe, which usually lies after the dispatch;
     the sensor walks from the lifetime start, because it must not recognise
     wipes.
   - Effect on dev (-O2 erasure): 20 objects refused → 0, and the lost-cell
     criterion went from 109/113 → 113/113.
   - The plugin was rebuilt; its sha256 now starts `ddb412107d9b`.
2. **Where the walk starts.** Not a change after data: built this way from
   the start.
   - Old (wipe-pin.md §14.6): barriers where "a wipe of the buffer reaches"
     the lifetime end or `ret`.
   - New: where "the buffer's lifetime reaches" them, walking from each
     `llvm.lifetime.start`, or from the alloca when there are no markers.
   - Reason: the prereg forbids recognising a wipe, and asks for a reader on
     every aggregate.
3. **Value names.** A method detail, not a threshold change.
   - Old (prereg): "No names".
   - New: the IR cells and `tagAsm` keep value names
     (`-fno-discard-value-names`), and the census copies each object's IR name.
   - Reason: the scorer joins objects to labels by name. No decision of the
     plugin or the reader reads a name. namesInert (sensor assembly equal with
     and without names) held in every compiled record.
4. **Fixed after the first erasure run: a reader bug.**
   - Old: `lib/ir-read.mjs` gave a pointer phi with a loop-carried incoming
     value offset 0.
   - New: such a phi has an unknown offset (null), so writes at different
     iterations are no longer keyed as the same offset.
   - The erasure set was re-read after the fix. The headline counts were the
     same before and after: 113/113, 150 delta objects in 131 files, and 1
     labelled non-wipe.
5. **C++ compiles outside `compileCell`.**
   - Old (study default): every compile through `base/lib/cells.mjs`
     `compileCell` with the shared FLAGS.
   - New: `run-cxx.mjs` calls clang++-18 itself, with its own cache in
     `LAB/gw-buffer-sensor/cxx/cache`.
   - Reason: the shared FLAGS are C (`-std=gnu11`). The C++ sources need
     `-std=gnu++17` plus each cell's extra flags, as in the run that
     assembled them. Their sources are copied from
     `LAB/final1111/CXX/run/main/<cell>/clang/O2/none/`, and their sha256 are
     recorded in `cxx/cells.json`.
6. **O4 in-frame control.**
   - Old (residue tracer): a co-resident needle in the target's own frame.
   - New: a second tracer held in the caller's (main's) frame on every run,
     plus the retain cell.
   - Reason: the C++ shapes hold one buffer, so there is no second object in
     `handle`'s frame to carry a needle.
7. **One held-out manifest row seen (disclosure).** While inspecting the
   structure of `corpus/data/corpus-manifest.json`, the sorted field names and
   the `id`/`path`/`pathBase`/`fn` of one held-out row were printed once.
   - The row's `id` was `d2_d01_...`.
   - No `plantedTruth` was printed or read.
   - No held-out file was opened, compiled or run.
   - Nothing in this lane was tuned with it.
8. **The 199 unlabelled files.** The prereg fixes the judgement on the 161
   labelled files only. The rest were judged by the identifier rule above.
   The objects that rule calls non-wipe were also read by hand
   (`data/read-judgements.json`). No threshold uses either judgement.
