// What may be concluded from a record, from IR text and from a listing.
//
// Pure: the inputs are written here or were cut from clang 18.1.3 output, and no
// compiler runs. The same rules against real compilers are in ../test-plugin.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  NotObserved, RECORD_SCHEMA_VERSION, codeEvidence, codeStates, codegenLevel, effectSites, hasInlinedCopy, irState, isLtoModule,
  isOptnone, isPic, knockOut, producerVersion, readRecord, requireLineTables, sourceFilename,
} from '../lib/readings.mjs';
import { KEY, memset, moduleOf, read } from './ir-text.mjs';

const WIPE = { control: 'kept', extractor: 'ir.wipe-effect', function: 'handle_request', property: 'survive.secure-wipe' };

const facts = (calls, zeroStores = 0) => ({ effect: calls + zeroStores, effectCallSites: calls, unitPresent: true, zeroStores });
function record(over = {}, subject = facts(1)) {
  return {
    control: { held: true, postOptIr: facts(1), preOptIr: facts(1) },
    controlUnit: 'kept',
    extractor: 'ir.wipe-effect',
    propertyId: 'survive.secure-wipe',
    schemaVersion: RECORD_SCHEMA_VERSION,
    subject: { postOptIr: subject, preOptIr: subject },
    subjectUnit: 'handle_request',
    verdict: { state: subject.effect > 0 ? 'PRESENT' : 'ABSENT' },
    ...over,
  };
}
const readIt = (r) => readRecord(JSON.stringify(r), WIPE);

// ---------------------------------------------------------------------------
// The record
// ---------------------------------------------------------------------------

test('a good record is read, present and absent', () => {
  assert.deepEqual(readIt(record()), { effect: 1, effectCallSites: 1, llvm: null, state: 'PRESENT', zeroStores: 0 });
  assert.equal(readIt(record({}, facts(0))).state, 'ABSENT');
});

const NO_READING = {
  'another schema version': { schemaVersion: 'ir-checkpoints-v1' },
  'no schema version': { schemaVersion: undefined },
  'another property': { propertyId: 'erasure.wipe' },
  'another function': { subjectUnit: 'handle_response' },
  'another control': { controlUnit: 'other' },
  'another extractor': { extractor: 'ir.guarded-call' },
  'a control that did not hold': { control: { held: false, postOptIr: facts(0), preOptIr: facts(1) } },
  'a control that says "true" in words': { control: { held: 'true' } },
  'no control': { control: undefined },
  'a function that is not in the module': { subject: { postOptIr: { ...facts(0), unitPresent: false }, preOptIr: facts(1) } },
  'no subject': { subject: undefined },
  // LOST needs two different points, and there is only one here.
  'a verdict of LOST': { verdict: { state: 'LOST' } },
  'NOT_APPLICABLE': { verdict: { state: 'NOT_APPLICABLE' } },
  'a verdict the counts do not carry': { verdict: { state: 'ABSENT' } },
  'two readings that differ': { subject: { postOptIr: facts(1), preOptIr: facts(2) } },
  'a count that is not a number': { subject: { postOptIr: { ...facts(1), effectCallSites: '1' }, preOptIr: facts(1) } },
};
for (const [what, over] of Object.entries(NO_READING)) {
  test(`no reading from a record with ${what}`, () => assert.throws(() => readIt(record(over)), NotObserved));
}

test('no reading from an empty or a cut record', () => {
  for (const text of ['', 'null', '[]', JSON.stringify(record()).slice(0, -5)]) {
    assert.throws(() => readRecord(text, WIPE), NotObserved, JSON.stringify(text));
  }
});

// ---------------------------------------------------------------------------
// The IR half: is each declared call there, and is it that call?
// ---------------------------------------------------------------------------

const at = (line, from = 5, to = 30) => ({ from, line, to });
const LINE_9 = `${memset('%1', 32)} {9:5}`;

/** The answer for a wipe declared on `declared`, with the counts the plugin would report. */
function answer(body, declared = [at(9)], { extractor = 'ir.wipe-effect', options, over = {}, symbols = ['llvm.memset'] } = {}) {
  const ir = moduleOf(body, options);
  const calls = effectSites(ir, 'subject', symbols).length;
  return irState({ b: { effectSymbols: symbols, extractor, function: 'subject' }, declared, facts: { ...facts(calls), ...over }, ir });
}
const refused = (why, ...args) => assert.throws(() => answer(...args), (e) => e instanceof NotObserved && why.test(e.message));

test('a call at each declared place is PRESENT, and a place without one is ABSENT', () => {
  assert.equal(answer([...KEY, read(), LINE_9, 'ret void']).state, 'PRESENT');
  assert.equal(answer([...KEY, read(), 'ret void']).state, 'ABSENT');
  // `= { 0 }` on line 4 and the wipe on line 9, both declared, and only the first is left.
  assert.equal(answer([...KEY, `${memset('%1', 32)} {4:5}`, read(), 'ret void'], [at(4), at(9)]).state, 'ABSENT');
});

test('another call does not stand in for the declared one, however many there are', () => {
  for (const [what, line] of [
    ['a loop that became a memset', '{4:22}'],
    ['the initialisation the compiler was told to add', '{2:19}'],
    ['a memset inlined from a helper', '{5:5 reset 40:5}'],
    ['one on the same line and not in the declared text', '{9:44}'],
  ]) {
    const other = `${memset('@table', 32)} ${line}`;
    assert.equal(answer([...KEY, other, read(), 'ret void']).state, 'ABSENT', what);
    assert.equal(answer([...KEY, other, read(), LINE_9, 'ret void']).state, 'PRESENT', `${what}, beside the declared one`);
  }
});

test('two copies of one call are not two calls', () => {
  // `for (i < 2) check(i); check(3);` unrolled, with the last check folded away.
  const deny = (line) => `call void @deny() #1 {${line}:5}`;
  const checks = { extractor: 'ir.guarded-call', symbols: ['deny'] };
  assert.equal(answer([deny(8), deny(8), 'ret void'], [at(8), at(9)], checks).state, 'ABSENT');
  assert.equal(answer([deny(8), deny(8), deny(9), 'ret void'], [at(8), at(9)], checks).state, 'PRESENT');
  // A copy of the wipe is judged by what comes after it (last-wipe.test.mjs).
  refused(/no declared wipe on it/, [...KEY, read(), LINE_9, read(), 'ret void']);
});

test('a guarded call under a folded branch is ABSENT although the call is still written there', () => {
  const checks = { extractor: 'ir.guarded-call', symbols: ['deny'] };
  assert.equal(answer(['call void @deny() #1 {9:5}', 'ret void'], [at(9)], { ...checks, over: { effect: 0 } }).state, 'ABSENT');
});

test('the header\'s wrapper of the called function is the call, and a helper of the project is a refusal', () => {
  const inlined = (name) => [...KEY, read(), `${memset('%1', 32)} {9:5 ${name} 59:10}`, 'ret void'];
  assert.equal(answer(inlined('memset')).state, 'PRESENT');
  // `wipe_both(k)` with two memsets in it, one of them gone, looks just like this.
  refused(/was inlined \(wipe_both\).*noinline/, inlined('wipe_both'));
});

test('a fortified call that is not on the list is named', () => {
  refused(/calls __memset_chk, which is not among the effectSymbols/,
    [...KEY, read(), '%4 = call ptr @__memset_chk(ptr %1, i32 0, i64 32, i64 32) #1 {9:5}', 'ret void']);
});

test('a missing wipe that may have become something else is a refusal', () => {
  refused(/a plain store of zero/, [...KEY, read(), 'store i64 0, ptr %1, align 16 {9:5}', 'ret void']);
  refused(/a plain store of zero/, [...KEY, read(), 'store i64 0, ptr %1, align 16', 'ret void']);
  // `int rounds = 0;` is a store of zero too, and it has a line of its own.
  assert.equal(answer([...KEY, 'store volatile i32 0, ptr %n, align 4 {3:18}', read(), 'ret void']).state, 'ABSENT');
  refused(/made out of several calls/, [...KEY, read(), `${memset('%1', 32)} {0:0}`, 'ret void']);
  refused(/made out of both/, [`${memset('%0', 64)} {10:5}`, 'ret void'], [at(9), at(10)], { options: { args: 'ptr %0' } });
});

test('at -O0 a declared wipe that is not there is a mistake in the entry, and so are two at one place', () => {
  const options = { attributes: 'noinline nounwind optnone uwtable' };
  refused(/at -O0, where nothing is removed/, [...KEY, read(), 'ret void'], [at(9)], { options });
  refused(/2 effect calls at one place/, [...KEY, read(), LINE_9, LINE_9, 'ret void'], [at(9)], { options });
  // Nothing was deleted here, so a way out without a wipe is the source's own.
  assert.equal(answer([...KEY, read(), LINE_9, read(), 'ret void'], [at(9)], { options }).state, 'PRESENT');
  // A check the preprocessor removed is gone at -O0 as well, and that is an answer.
  assert.equal(answer(['ret void'], [at(9)], { extractor: 'ir.guarded-call', options, symbols: ['deny'] }).state, 'ABSENT');
});

test('a declared call that fills with something else is not a wipe', () => {
  for (const fill of ['i8 -86', 'i8 %c']) refused(/does not fill with a constant zero/, [...KEY, read(), `${memset('%1', 32, fill)} {9:5}`, 'ret void']);
});

test('the plugin and this file have to have counted the same calls', () => {
  refused(/counted 2 effect call\(s\) in subject and 1/, [...KEY, read(), LINE_9, 'ret void'], [at(9)], { over: { effectCallSites: 2 } });
});

// ---------------------------------------------------------------------------
// The IR text: `handle_request` calls a static helper that clears a global, and
// its own wipe is the last call. `main` has a copy of all of it.
// ---------------------------------------------------------------------------

const IR = `define dso_local void @handle_request() local_unnamed_addr #1 !dbg !13 {
  %1 = alloca [32 x i8], align 16
  tail call void @llvm.memset.p0.i64(ptr noundef nonnull align 16 dereferenceable(64) @stats, i8 0, i64 64, i1 false), !dbg !15
  call void @read_key(ptr noundef nonnull %1, i64 noundef 32) #6, !dbg !18
  call void @llvm.memset.p0.i64(ptr noundef nonnull align 16 dereferenceable(32) %1, i8 0, i64 32, i1 false), !dbg !20
  call void @explicit_bzero(ptr noundef nonnull %1, i64 noundef 32) #6, !dbg !21
  ret void, !dbg !21
}

declare void @llvm.memset.p0.i64(ptr nocapture writeonly, i8, i64, i1 immarg) #3

define dso_local noundef i32 @main() local_unnamed_addr #1 !dbg !26 {
  call void @llvm.memset.p0.i64(ptr noundef nonnull align 16 dereferenceable(32) @other, i8 0, i64 32, i1 false), !dbg !33
  ret i32 0, !dbg !34
}

define dso_local void @plain() #0 {
  call void @explicit_bzero(ptr @other, i64 32)
  ret void
}

attributes #0 = { noinline nounwind optnone uwtable "frame-pointer"="all" }
attributes #1 = { nounwind uwtable }

!llvm.module.flags = !{!2, !5}
!llvm.ident = !{!8}

!2 = !{i32 7, !"Dwarf Version", i32 5}
!5 = !{i32 8, !"PIC Level", i32 2}
!8 = !{!"Ubuntu clang version 18.1.3 (1ubuntu1)"}
!13 = distinct !DISubprogram(name: "handle_request", scope: !1, file: !1, line: 5, scopeLine: 5, unit: !0)
!14 = distinct !DILexicalBlock(scope: !13, file: !1, line: 5, column: 28)
!15 = !DILocation(line: 4, column: 26, scope: !16, inlinedAt: !17)
!16 = distinct !DISubprogram(name: "reset", scope: !1, file: !1, line: 4, scopeLine: 4, unit: !0)
!17 = distinct !DILocation(line: 5, column: 49, scope: !13)
!18 = !DILocation(line: 5, column: 58, scope: !14)
!20 = !DILocation(line: 6, column: 19, scope: !14)
!21 = !DILocation(line: 7, column: 3, scope: !13)
!26 = distinct !DISubprogram(name: "main", scope: !1, file: !1, line: 8, scopeLine: 8, unit: !0)
!28 = distinct !DILocation(line: 8, column: 17, scope: !26)
!33 = !DILocation(line: 6, column: 19, scope: !14, inlinedAt: !28)
!34 = !DILocation(line: 8, column: 35, scope: !26)
`;

test('calls are found by the plugin\'s matching rule, each at its place in the function', () => {
  assert.deepEqual(effectSites(IR, 'handle_request', ['llvm.memset']).map(({ place }) => place), [
    { column: 49, line: 5, through: ['reset'] }, { column: 19, line: 6, through: [] },
  ]);
  assert.equal(effectSites(IR, 'handle_request', ['llvm.memset', 'explicit_bzero']).length, 3);
  assert.equal(effectSites(IR, 'handle_request', ['llvm.mem']).length, 0, 'a prefix is a match only up to a dot');
  assert.throws(() => effectSites(IR, 'handle', ['llvm.memset']), NotObserved, 'a function name is not a prefix either');
});

test('a call that belongs to no line of the function has no place', () => {
  const places = (ir, fn = 'handle_request') => effectSites(ir, fn, ['llvm.memset', 'explicit_bzero']).map(({ place }) => place?.line ?? null);
  assert.deepEqual(places(IR), [5, 6, 7]);
  assert.deepEqual(places(IR, 'plain'), [null]);
  assert.deepEqual(places(IR.replace('!20 = !DILocation(line: 6', '!20 = !DILocation(line: 0')), [5, null, 7]);
  assert.deepEqual(places(IR.replace('line: 6, column: 19', 'line: 6')), [5, null, 7], '-gno-column-info');
  // Included in the middle of the function: line 6 of another file.
  assert.deepEqual(places(IR.replace('!14 = distinct !DILexicalBlock(scope: !13', '!14 = !DILexicalBlockFile(scope: !13')), [5, null, 7]);
});

test('an invoke is one instruction, and its position is on its second line', () => {
  const ir = moduleOf(['invoke void @explicit_bzero(ptr noundef %1, i64 noundef 32)\n          to label %4 unwind label %5 {9:5}', '>4', 'ret void', '>5',
    '%6 = landingpad { ptr, i32 }\n          cleanup', 'resume { ptr, i32 } %6']);
  const [site] = effectSites(ir, 'subject', ['explicit_bzero']);
  assert.equal(site.line, 9);
  assert.match(knockOut(ir, site), /invoke void @vibeguard_knocked_out_site\(ptr noundef %1, i64 noundef 32\)\n +to label %4/);
});

test('a function without line tables is a refusal that names the flag to add', () => {
  requireLineTables(IR, 'handle_request');
  assert.throws(() => requireLineTables(IR, 'plain'), (e) => e instanceof NotObserved && /-gline-tables-only/.test(e.message));
});

test('a copy inlined somewhere else is noticed, through lexical blocks', () => {
  assert.equal(hasInlinedCopy(IR, 'handle_request'), true);
  assert.equal(hasInlinedCopy(IR, 'main'), false);
  assert.equal(hasInlinedCopy(IR.replace(/^!33 = .*$/m, '!33 = !DILocation(line: 9, column: 1, scope: !26)'), 'handle_request'), false);
});

test('one site is taken out and nothing else moves', () => {
  const [, own, bzero] = effectSites(IR, 'handle_request', ['llvm.memset', 'explicit_bzero']);
  const without = knockOut(IR, own);
  assert.deepEqual(effectSites(without, 'handle_request', ['llvm.memset']).map((s) => s.line), [5]);
  assert.equal(IR.split('\n').length - without.split('\n').length, 1);
  const renamed = knockOut(IR, bzero);
  assert.equal(effectSites(renamed, 'handle_request', ['explicit_bzero']).length, 0);
  assert.equal(effectSites(renamed, 'handle_request', ['llvm.memset']).length, 2);
  assert.match(renamed, /^declare void @vibeguard_knocked_out_site\(\)$/m);
});

test('facts about the module are read from where clang puts them', () => {
  assert.equal(producerVersion(IR), '18.1.3');
  assert.equal(producerVersion(IR.replace(/^!8 = .*$/m, '')), null);
  assert.equal(producerVersion(IR.replace(/^!8 = .*$/m, '$&\n!9 = !{!"clang version 17.0.6"}')), null, 'two producers are not one');
  assert.equal(isPic(IR), true);
  assert.equal(isPic(IR.replace('PIC Level', 'PIE Level')), false);
  assert.equal(isLtoModule(IR), false);
  for (const flag of ['ThinLTO', 'EnableSplitLTOUnit']) assert.equal(isLtoModule(`${IR}!40 = !{i32 1, !"${flag}", i32 0}\n`), true);
  assert.equal(isOptnone(IR, 'plain'), true);
  assert.equal(isOptnone(IR, 'handle_request'), false);
  assert.equal(sourceFilename(IR), null);
  assert.equal(sourceFilename('source_filename = "src/\\E9\\8D\\B5 \\22a\\22.c"\n'), 'src/\u9375 "a".c');
});

test('a level the code generator is not known for has no answer', () => {
  assert.equal(codegenLevel('-Os'), '2');
  assert.equal(codegenLevel('-O'), codegenLevel('-O1'), 'clang: -O is -O1');
  for (const level of ['-Ofast', '-Og', '-O4', 'O1', '']) assert.equal(codegenLevel(level), undefined, level);
});

// ---------------------------------------------------------------------------
// The generated code
// ---------------------------------------------------------------------------

const listing = (...body) => ['handle_request:', ...body.map((l) => `\t${l}`), '\t.size\thandle_request, .Lend-handle_request', ''].join('\n');

test('the listing is read inside the function and nowhere else', () => {
  const l = `${listing('callq\tread_key@PLT')}kept:\n\tcallq\tmemset@PLT\n\t.size\tkept, .-kept\n`;
  assert.deepEqual(codeEvidence(l, 'handle_request', ['llvm.memset']), { bytes: 0, calls: 0 });
  assert.deepEqual(codeEvidence(l, 'kept', ['llvm.memset']), { bytes: 0, calls: 1 });
  assert.throws(() => codeEvidence(l, 'missing', ['llvm.memset']), NotObserved);
});

test('a call is kept when taking it out takes a zeroing away, and gone when it changes nothing', () => {
  const [, own] = effectSites(IR, 'handle_request', ['llvm.memset']);
  const run = (whole, without) => codeStates({
    fn: 'handle_request', generate: () => without, ir: IR, listing: whole, sites: [own], symbols: ['llvm.memset'],
  })[0];
  const unrelated = 'movl\t$0, 12(%rsp)';
  assert.equal(run(listing(unrelated, 'callq\tmemset@PLT'), listing(unrelated)), 'kept');
  // A zero that is there with and without the wipe is not the wipe.
  assert.equal(run(listing(unrelated), listing(unrelated)), 'gone');
  assert.equal(run(listing(), listing()), 'gone');
  // A form this reader has no name for is not "gone": the code did change.
  assert.equal(run(listing('vxorps\t%xmm0, %xmm0, %xmm0', 'vmovaps\t%ymm0, (%rsp)'), listing()), 'unclear');
  assert.equal(run(listing(`${unrelated}  # a comment`), listing(unrelated)), 'gone', 'comments are not code');
});

test('a wipe the code generator deleted a part of is not kept', () => {
  const [, own] = effectSites(IR, 'handle_request', ['llvm.memset']);
  assert.match(own.text, /i64 32,/);
  const zero = 'xorps\t%xmm0, %xmm0';
  const run = (...stores) => codeStates({
    fn: 'handle_request', generate: () => listing(zero), ir: IR, listing: listing(zero, ...stores), sites: [own], symbols: ['llvm.memset'],
  })[0];
  assert.equal(run('movaps\t%xmm0, 16(%rsp)', 'movaps\t%xmm0, (%rsp)'), 'kept');
  assert.equal(run('movaps\t%xmm0, 16(%rsp)'), 'unclear');
  assert.equal(run('movaps\t%xmm0, 16(%rsp)', 'movq\t$0, 8(%rsp)', 'movl\t$0, 4(%rsp)', 'movb\t$0, (%rsp)'), 'unclear', '29 of 32 bytes');
  assert.equal(run('movaps\t%xmm0, 16(%rsp)', 'movq\t$0, 8(%rsp)', 'movl\t$0, 4(%rsp)', 'movl\t$0, (%rsp)'), 'kept');
});
