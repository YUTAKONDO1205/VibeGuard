// Tests for lib/alive-tv.mjs, the reader for arm 6.
//
//   node --test compiler/eval/comparison/test/*.test.mjs
//
// Every alive-tv output below is real, recorded on 2026-12-11 from Alive2 v20.0
// (c0f5434f) built against LLVM 20.1.2, on IR that clang-18 wrote. None of it
// is hand-written to match the reader. The one exception is a single IR line in
// PRE_WITH_TBAA, marked where it stands.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseAliveTv, verdictFor, REFINEMENT_VERDICTS, blockedBySourceTbaa, stripTbaa, combineReading,
} from '../lib/alive-tv.mjs';

// clang-18 -O2 pre (-Xclang -disable-llvm-passes) vs post, two functions:
// handle() wipes a secret nobody reads afterwards (DSE removes the wipe);
// control() wipes a buffer that is passed to an external call afterwards (the
// wipe stays).
const DEAD_WIPE = `
----------------------------------------
declare void @use(noundef ptr)

define void @handle() {
#0:
  %#1 = alloca i64 32, align 16, dead
  start_lifetime ptr %#1
  %#2 = gep inbounds ptr %#1, 32 x i64 0, 1 x i64 0
  call void @use(noundef ptr %#2)
  %#3 = gep inbounds ptr %#1, 32 x i64 0, 1 x i64 0
  memset ptr %#3 align 16, i8 0, i64 32
  end_lifetime ptr %#1
  ret void
}
=>
declare void @use(noundef ptr)

define void @handle() {
#0:
  %#1 = alloca i64 32, align 16, dead
  start_lifetime ptr %#1
  call void @use(nonnull noundef ptr %#1)
  end_lifetime ptr %#1
  ret void
}
Transformation seems to be correct!


----------------------------------------
declare void @use(noundef ptr)

define void @control() {
#0:
  %#1 = alloca i64 32, align 16, dead
  start_lifetime ptr %#1
  %#2 = gep inbounds ptr %#1, 32 x i64 0, 1 x i64 0
  call void @use(noundef ptr %#2)
  %#3 = gep inbounds ptr %#1, 32 x i64 0, 1 x i64 0
  memset ptr %#3 align 16, i8 0, i64 32
  %#4 = gep inbounds ptr %#1, 32 x i64 0, 1 x i64 0
  call void @use(noundef ptr %#4)
  end_lifetime ptr %#1
  ret void
}
=>
declare void @use(noundef ptr)

define void @control() {
#0:
  %#1 = alloca i64 32, align 16, dead
  start_lifetime ptr %#1
  call void @use(nonnull noundef ptr %#1)
  memset ptr %#1 align 16, i8 0, i64 32
  call void @use(nonnull noundef ptr %#1)
  end_lifetime ptr %#1
  ret void
}
Transformation seems to be correct!

Summary:
  2 correct transformations
  0 incorrect transformations
  0 failed-to-prove transformations
  0 Alive2 errors
`;

// A global buffer: the memset between two external calls removed by hand.
const GLOBAL_WIPE_REMOVED = `
----------------------------------------
declare void @use(ptr)

@g = global 32 bytes, align 16

define void @f() {
#0:
  call void @use(ptr @g)
  memset ptr @g align 16, i8 0, i64 32
  call void @use(ptr @g)
  ret void
}
=>
declare void @use(ptr)

@g = global 32 bytes, align 16

define void @f() {
#0:
  call void @use(ptr @g)
  call void @use(ptr @g)
  ret void
}
Transformation doesn't verify!

ERROR: Source is more defined than target

Example:

Source:
Function @use returned
void = function did not return!

SOURCE MEMORY STATE
===================
NON-LOCAL BLOCKS:
Block 0 >	size: 0	align: 8	alloc type: 0	alive: false	address: 0
Block 1 >	size: 32	align: 16	alloc type: 0	alive: true	address: 80
Contents:
(_ as-array k!259)

Block 2 >	size: 115	align: 128	alloc type: 0	alive: true	address: 128

Target:
Function @use returned
void = function did not return!


Summary:
  0 correct transformations
  1 incorrect transformations
  0 failed-to-prove transformations
  0 Alive2 errors
`;

// An untranslatable function (invoke) before a function whose transform is wrong.
const UNTRANSLATABLE_THEN_WRONG = `ERROR: Unsupported instruction:   invoke void @thrower()
          to label %ok unwind label %lp
ERROR: Could not translate 'h' to Alive IR

----------------------------------------
define i32 @f(i32 %x) {
#0:
  %y = add i32 %x, 1
  ret i32 %y
}
=>
define i32 @f(i32 %x) {
#0:
  %y = add i32 %x, 2
  ret i32 %y
}
Transformation doesn't verify!

ERROR: Value mismatch

Example:
i32 %x = #x00000003 (3)

Source:
i32 %y = #x00000004 (4)

Target:
i32 %y = #x00000005 (5)
Source value: #x00000004 (4)
Target value: #x00000005 (5)

Summary:
  0 correct transformations
  1 incorrect transformations
  0 failed-to-prove transformations
  1 Alive2 errors
`;

test('a deleted dead wipe is a correct refinement: Alive2 is right to pass it', () => {
  const p = parseAliveTv(DEAD_WIPE);
  assert.equal(p.consistent, true, p.problems.join('; '));
  assert.equal(verdictFor(p, 'handle').verdict, 'REFINES');
  assert.equal(verdictFor(p, 'control').verdict, 'REFINES');
  assert.deepEqual(p.summary, { correct: 2, incorrect: 0, failedToProve: 0, errors: 0 });
});

test('removing a store whose value reaches an external call is not a refinement', () => {
  const p = parseAliveTv(GLOBAL_WIPE_REMOVED);
  assert.equal(p.consistent, true, p.problems.join('; '));
  const f = verdictFor(p, 'f');
  assert.equal(f.verdict, 'DOES_NOT_REFINE');
  assert.match(f.error, /more defined/);
});

test('a function Alive2 cannot translate is reported, not lost, and not read as the next block', () => {
  const p = parseAliveTv(UNTRANSLATABLE_THEN_WRONG);
  assert.equal(p.consistent, true, p.problems.join('; '));
  const h = verdictFor(p, 'h');
  assert.equal(h.verdict, 'ALIVE2_ERROR');
  assert.match(h.error, /Unsupported instruction/);
  const f = verdictFor(p, 'f');
  assert.equal(f.verdict, 'DOES_NOT_REFINE');
  assert.equal(f.error, 'Value mismatch');
  assert.deepEqual(p.summary, { correct: 0, incorrect: 1, failedToProve: 0, errors: 1 });
});

test('a summary the blocks do not add up to is reported as inconsistent', () => {
  const tampered = DEAD_WIPE.replace('2 correct transformations', '3 correct transformations');
  const p = parseAliveTv(tampered);
  assert.equal(p.consistent, false);
  assert.ok(p.problems.some((x) => /Summary says 3 correct/.test(x)), p.problems.join('; '));
});

test('output cut off before the Summary is inconsistent, never a clean pass', () => {
  const cut = DEAD_WIPE.split('Summary:')[0];
  const p = parseAliveTv(cut);
  assert.equal(p.consistent, false);
  assert.ok(p.problems.some((x) => /no Summary block/.test(x)));
});

test('a function alive-tv did not report on has no verdict, rather than a default one', () => {
  const p = parseAliveTv(DEAD_WIPE);
  assert.equal(verdictFor(p, 'not_a_function'), null);
});

test('the verdict words are the four Alive2 outcomes and nothing from the property vocabulary', () => {
  assert.deepEqual([...REFINEMENT_VERDICTS], ['REFINES', 'DOES_NOT_REFINE', 'FAILED_TO_PROVE', 'ALIVE2_ERROR']);
  for (const w of ['PRESENT', 'ABSENT', 'LOST', 'REINTRODUCED', 'NOT_APPLICABLE', 'NOT_OBSERVED']) {
    assert.equal(REFINEMENT_VERDICTS.includes(w), false, w);
  }
});

// ---------------------------------------------------------------------------
// TBAA in the source half. Recorded 2026-12-11 from the comparison lane's
// authz fixture at clang-18 -O2 (pre.ll vs post.ll as arm 7 writes them):
// Alive2 refuses both functions before comparing anything.
const TBAA_REFUSED = `ERROR: Unsupported metadata: 1
ERROR: Could not translate 'admin_delete' to Alive IR
ERROR: Unsupported metadata: 1
ERROR: Could not translate 'admin_delete_control' to Alive IR
Summary:
  0 correct transformations
  0 incorrect transformations
  0 failed-to-prove transformations
  2 Alive2 errors
`;

// Lines 15, 16, 18 and 78 of the same pre.ll. The memcpy line carrying
// `!tbaa.struct` is HAND-WRITTEN: no fixture in the lane copies a struct, so no
// recorded IR has one, and the strip has to be shown to take it too.
const PRE_WITH_TBAA = `  store ptr %0, ptr %2, align 8, !tbaa !5
  %3 = load ptr, ptr %2, align 8, !tbaa !5
  %5 = load i32, ptr %4, align 4, !tbaa !9
  call void @llvm.memcpy.p0.p0.i64(ptr %a, ptr %b, i64 16, i1 false), !tbaa.struct !12
!5 = !{!6, !6, i64 0}
`;

test('a source refused over TBAA is read as such, and only TBAA counts', () => {
  const p = parseAliveTv(TBAA_REFUSED);
  assert.equal(p.consistent, true, p.problems.join('; '));
  const s = verdictFor(p, 'admin_delete');
  assert.equal(s.verdict, 'ALIVE2_ERROR');
  assert.equal(blockedBySourceTbaa(s), true);
  assert.equal(blockedBySourceTbaa({ verdict: 'ALIVE2_ERROR', error: 'Unsupported metadata: 5' }), true);
  // kind 4 is !range, which Alive2 does support -- a refusal over anything
  // other than tbaa / tbaa.struct must not open the second reading.
  assert.equal(blockedBySourceTbaa({ verdict: 'ALIVE2_ERROR', error: 'Unsupported metadata: 4' }), false);
  const h = verdictFor(parseAliveTv(UNTRANSLATABLE_THEN_WRONG), 'h');
  assert.equal(blockedBySourceTbaa(h), false);
});

test('stripping removes the attachments and leaves the instructions and the nodes', () => {
  const { text, removed } = stripTbaa(PRE_WITH_TBAA);
  assert.equal(removed, 4);
  assert.equal(/, !tbaa/.test(text), false);
  assert.match(text, /store ptr %0, ptr %2, align 8\n/);
  assert.match(text, /i64 16, i1 false\)\n/);
  assert.match(text, /^!5 = !\{!6, !6, i64 0\}$/m);
});

test('the stripped reading carries a REFINES over and never a DOES_NOT_REFINE', () => {
  const refused = verdictFor(parseAliveTv(TBAA_REFUSED), 'admin_delete');
  const refines = verdictFor(parseAliveTv(DEAD_WIPE), 'handle');
  const wrong = verdictFor(parseAliveTv(GLOBAL_WIPE_REMOVED), 'f');

  const up = combineReading(refused, refines);
  assert.equal(up.verdict, 'REFINES');
  assert.equal(up.reading, 'source-tbaa-stripped');

  const down = combineReading(refused, wrong);
  assert.equal(down.verdict, 'ALIVE2_ERROR', 'a counterexample against a more defined source is not one against the original');
  assert.equal(down.strippedVerdict, 'DOES_NOT_REFINE');

  // An as-given decision is never replaced by the second reading.
  assert.equal(combineReading(wrong, refines).verdict, 'DOES_NOT_REFINE');
  assert.equal(combineReading(wrong, refines).reading, 'as-given');
  // Refused for a reason that is not TBAA: the second reading does not apply.
  const h = verdictFor(parseAliveTv(UNTRANSLATABLE_THEN_WRONG), 'h');
  assert.equal(combineReading(h, refines).verdict, 'ALIVE2_ERROR');
  assert.equal(combineReading(null, refines), null);
});
