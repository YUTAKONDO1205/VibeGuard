// Is the surviving wipe the last thing done to the buffer on every path?
//
// The IR is written here, and each refusal stands next to the nearest function
// that is accepted. What clang really makes of such functions, and what is left on
// the stack after them, is in ../test-plugin.

import test from 'node:test';
import assert from 'node:assert/strict';

import { calleeOf, parseFunction } from '../lib/ir-function.mjs';
import { doubtAboutPaths, fillOf, isRemovable, isZeroStore, mayBeMerged } from '../lib/last-wipe.mjs';
import { effectSites } from '../lib/readings.mjs';
import { KEY, memset, moduleOf, read } from './ir-text.mjs';

const WIPE = `${memset('%1', 32)} {9:5}`;

/** Why the wipes on line 9 do not settle it, or null. */
function doubt(body, options, symbols = ['llvm.memset', 'explicit_bzero', 'app_wipe']) {
  const ir = moduleOf(body, options);
  const f = parseFunction(ir, 'subject');
  const wipes = effectSites(ir, 'subject', symbols, f).filter((s) => s.line === 9);
  assert.ok(wipes.length > 0, 'no wipe was found, so nothing was asked');
  return doubtAboutPaths(ir, f, wipes, ({ text }) => calleeOf(text) ?? text);
}
const settled = (...args) => assert.equal(doubt(...args), null);
const unsettled = (why, ...args) => assert.match(doubt(...args) ?? 'settled', why);

test('a wipe after the last use settles it, and a use after the last wipe does not', () => {
  settled([...KEY, read(), WIPE, 'ret void']);
  // The second round of an unrolled loop, with its wipe deleted.
  unsettled(/after read_key .*deleted the copy/, [...KEY, read(), WIPE, read(), 'ret void']);
  unsettled(/after use_key /, [...KEY, read(), WIPE, 'call void @use_key(ptr noundef %1, i64 noundef 32) #1', 'ret void']);
  settled([...KEY, read(), WIPE, read(), WIPE, 'ret void']);
});

test('every path counts, and not only the one with the wipe on it', () => {
  const branch = (yes, no) => [...KEY, read(), 'br i1 %c, label %4, label %5',
    '>4', ...yes, 'call void @log_line() #1', 'br label %6', '>5', ...no, 'br label %6', '>6', 'ret void'];
  // Whichever way is followed first, the other is not taken to be like it.
  unsettled(/read_key/, branch([WIPE], []));
  unsettled(/read_key/, branch([], [WIPE]));
  settled(branch([WIPE], [WIPE]));
});

test('a loop is followed round', () => {
  const loop = (after) => [...KEY, 'br label %3', '>3', read(), WIPE, 'br i1 %c, label %3, label %4', '>4', ...after, 'ret void'];
  settled(loop([]));
  unsettled(/read_key/, loop([`${read()} {10:5}`]));
});

test('what does not put anything into the buffer may follow the wipe', () => {
  for (const after of [
    'call void @log_line() #1',
    'call void asm sideeffect "", "r,~{memory}"(ptr nonnull %1) #1',
    'call void @llvm.lifetime.end.p0(i64 32, ptr nonnull %1) #1',
    'store i8 0, ptr %1, align 16',
    memset('%1', 16),
    '%8 = load i8, ptr %1, align 16',
  ]) settled([...KEY, read(), WIPE, after, 'ret void']);
  for (const after of [
    'call void asm sideeffect "rep stosb", "r,~{memory}"(ptr nonnull %1) #1',
    'store i8 %x, ptr %1, align 16',
    memset('%1', 32, 'i8 -91'),
    '%8 = atomicrmw xchg ptr %1, i32 7 monotonic, align 4',
    'call void @llvm.memcpy.p0.p0.i64(ptr align 16 %1, ptr align 16 @saved, i64 32, i1 false)',
    'call void %f(ptr nonnull %1) #1',
  ]) unsettled(/end of the function/, [...KEY, read(), WIPE, after, 'ret void']);
});

test('a call after a wipe may be to a function that kept the address, if a wipe can have followed it', () => {
  const refill = (line = 8) => `call void @read_key_again() #1 {${line}:5}`;
  // Two rounds, unrolled, with the second wipe deleted.
  unsettled(/read_key_again/, [...KEY, read(), refill(), WIPE, refill(), 'ret void']);
  settled([...KEY, read(), refill(), WIPE, refill(), WIPE, 'ret void']);
  settled([...KEY, read(), refill(), WIPE, refill(10), 'ret void']);
  // Tested before and after the wipe, and the wipe deleted where the test says no.
  const threaded = (...no) => [...KEY, read(), WIPE, refill(), 'br i1 %c, label %4, label %5', '>4', WIPE, 'call void @log_line() #1', 'br label %6',
    '>5', ...no, 'br label %6', '>6', 'ret void'];
  unsettled(/read_key_again/, threaded());
  settled(threaded(WIPE));
  // Two ways out, each with its wipe, and a call after the first.
  settled([...KEY, read(), 'br i1 %c, label %4, label %5', '>4', WIPE, refill(10), 'ret void', '>5', WIPE, 'ret void']);
  // Before anything had the address there is nobody to have kept it.
  settled([...KEY, refill(), refill(), 'br i1 %c, label %4, label %5', '>4', 'ret void', '>5', read(), WIPE, 'ret void']);
  // `while (next()) { … }` has its condition twice, once of them in the loop.
  settled([...KEY, refill(), 'br i1 %c, label %4, label %5', '>4', read(), WIPE, refill(), 'br i1 %d, label %4, label %5', '>5', 'ret void']);
});

test('the buffer is recognised under another name', () => {
  for (const [name, define] of [
    ['a pointer into it', ['%8 = getelementptr inbounds i8, ptr %1, i64 4']],
    ['one of two', ['%8 = select i1 %c, ptr %1, ptr @other']],
    ['what a function made of it', ['%8 = call ptr @skip_spaces(ptr noundef %1) #1']],
    ['an integer', ['%7 = ptrtoint ptr %1 to i64', '%8 = add i64 %7, 4']],
    ['a pointer read back from a structure', ['%7 = alloca { ptr, i64 }, align 8', 'store ptr %1, ptr %7, align 8', '%8 = load ptr, ptr %7, align 8']],
    ['the structure that holds it', ['%8 = alloca { ptr, i64 }, align 8', 'store ptr %1, ptr %8, align 8']],
  ]) assert.notEqual(doubt([...KEY, ...define, read(), WIPE, read('%8'), 'ret void']), null, name);
  // The result of a call that is no pointer is no way to the buffer.
  for (const call of ['i32 @check', 'i32 (ptr, ...) @printf', 'signext range(i32 0, 9) i32 @check']) {
    settled([...KEY, `%8 = call ${call}(ptr noundef %1) #1`, WIPE, 'call void @print_number(i32 noundef %8) #1', 'ret void']);
  }
  // Stored where any function can find it, any call may write to it.
  unsettled(/log_line/, [...KEY, 'store ptr %1, ptr @current, align 8', read(), WIPE, 'call void @log_line() #1', 'ret void']);
});

test('a wipe has to cover the whole of a buffer of this function', () => {
  unsettled(/the whole of its buffer/, [...KEY, read(), `${memset('%1', 16)} {9:5}`, 'ret void']);
  unsettled(/the whole of its buffer/, [...KEY, '%8 = getelementptr inbounds i8, ptr %1, i64 16', read(), `${memset('%8', 16)} {9:5}`, 'ret void']);
  settled([...KEY, '%8 = getelementptr inbounds [32 x i8], ptr %1, i64 0, i64 0', read(), `${memset('%8', 32)} {9:5}`, 'ret void']);
  // The size comes from the lifetime marker, and without one from an array type.
  settled(['%1 = alloca [8 x i32], align 16', read(), WIPE, 'ret void']);
  unsettled(/the whole of its buffer/, ['%1 = alloca %struct.keys, align 16', read(), WIPE, 'ret void']);
});

test('what the caller still has was never dead, unless this function frees it', () => {
  const args = { args: 'ptr noundef %0' };
  const wipe = `${memset('%0', 32)} {9:5}`;
  settled([read('%0'), wipe, read('%0'), 'ret void'], args);
  unsettled(/does free/, [read('%0'), wipe, read('%0'), 'call void @free(ptr noundef %0) #2', 'ret void'], args);
  // A structure passed by value is this function's own copy.
  assert.notEqual(doubt([wipe, 'ret void'], { args: 'ptr noundef byval(%struct.keys) align 8 %0' }), null);
});

test('a call that clears several buffers is not settled by the copy for one of them', () => {
  const shared = `${memset('@shared', 32)} {9:5}`;
  // `for (i < 2) memset(all[i], 0, 32)`, unrolled, and the copy for the local one deleted.
  unsettled(/same size is left as it was/, [...KEY, read(), shared, 'ret void']);
  settled([...KEY, read(), WIPE, shared, 'ret void']);
  // Cleared by a call that is not declared, never filled, or of another size.
  settled([...KEY, read(), `${memset('%1', 32)} {12:5}`, shared, 'ret void']);
  settled([...KEY, shared, 'ret void']);
  settled([...KEY, read(), `${memset('@shared', 64)} {9:5}`, 'ret void']);
});

test('a heap buffer of this function has to be clean where it is freed', () => {
  const heap = '%1 = tail call noalias dereferenceable_or_null(32) ptr @malloc(i64 noundef 32) #2';
  const free = 'call void @free(ptr noundef %1) #2';
  settled([heap, read(), WIPE, free, 'ret void']);
  unsettled(/read_key/, [heap, read(), WIPE, `${read()} {10:5}`, free, 'ret void']);
  unsettled(/the whole of its buffer/, ['%1 = tail call ptr @malloc(i64 noundef 64) #2', read(), WIPE, free, 'ret void']);
});

test('leaving by an exception is leaving, and ending the process is not', () => {
  const guarded = (last) => [...KEY, read(), 'br i1 %c, label %4, label %5', '>4', ...last, '>5', WIPE, 'ret void'];
  settled(guarded(['call void @fails() #3', 'unreachable']));
  unsettled(/read_key/, guarded(['call void @fails() #1', 'unreachable']));
  unsettled(/read_key/, guarded(['resume { ptr, i32 } undef']));
  const invoke = (cleanup) => [...KEY, `invoke void @read_key(ptr noundef nonnull %1, i64 noundef 32)\n          to label %4 unwind label %5 {8:5}`,
    '>4', WIPE, 'ret void', '>5', '%6 = landingpad { ptr, i32 }\n          cleanup', ...cleanup, 'resume { ptr, i32 } %6'];
  unsettled(/read_key/, invoke([]));
  settled(invoke([WIPE]));
});

test('only a call that can be deleted is asked', () => {
  const site = (text, extra) => { const ir = moduleOf([`${text} {9:5}`, 'ret void'], { extra }); return { ir, site: effectSites(ir, 'subject', [calleeOf(text)])[0] }; };
  const removable = (text, extra) => { const s = site(text, extra); return isRemovable(s.ir, s.site); };
  assert.equal(removable(memset('%1', 32)), true);
  assert.equal(removable(memset('%1', 32).replace('i1 false', 'i1 true')), false, 'volatile');
  assert.equal(removable('call void @explicit_bzero(ptr %1, i64 32) #1'), false);
  assert.equal(removable('%2 = call ptr @memset(ptr %1, i32 0, i64 32) #1'), true, 'a library function LLVM knows');
  assert.equal(removable('call void @app_wipe(ptr %1, i64 32) #1', 'define void @app_wipe(ptr %0, i64 %1) #1 {\n  ret void\n}'), true, 'its body is here');
  // So a use after it, or a way out without it, is the source's own.
  settled([...KEY, read(), 'call void @explicit_bzero(ptr %1, i64 32) #1 {9:5}', read(), 'ret void']);
});

test('what a memset fills with', () => {
  const fill = (text) => fillOf({ callee: calleeOf(text), text });
  assert.equal(fill(memset('%1', 32)), 'zero');
  assert.equal(fill(memset('getelementptr inbounds (%struct.s, ptr @g, i64 0, i32 1)', 32)), 'zero');
  for (const other of ['i8 -86', 'i8 %c', 'i8 undef']) assert.equal(fill(memset('%1', 32, other)), 'other', other);
  assert.equal(fill('%2 = call ptr @memset(ptr noundef %1, i32 noundef 0, i64 noundef 32) #1'), 'zero');
  assert.equal(fill('call void @app_wipe(ptr %1, i64 32)'), null);
  for (const zero of ['store i64 0, ptr %1', 'store volatile i32 0, ptr %1', 'store <16 x i8> zeroinitializer, ptr %1', 'store ptr null, ptr %1']) assert.equal(isZeroStore(zero), true, zero);
  for (const no of ['store i64 1, ptr %1', 'store i32 %0, ptr %1', 'store i32 01, ptr %1']) assert.equal(isZeroStore(no), false, no);
});

test('a wipe that is missing may be in another that is left, when that one is the last of its object', () => {
  const merged = (body, declared) => {
    const ir = moduleOf(body, { args: 'ptr noundef %0' });
    const f = parseFunction(ir, 'subject');
    return mayBeMerged(ir, f, effectSites(ir, 'subject', ['llvm.memset'], f), (s) => declared.includes(s.line));
  };
  const both = `${memset('%0', 64)} {9:5}`;
  assert.equal(merged([both, 'ret void'], [9]), true);
  assert.equal(merged([both, 'ret void'], []), true, 'nothing else is left dirty');
  // The buffer is dirty at the end, so the missing wipe was its own.
  assert.equal(merged([...KEY, both, read(), 'ret void'], []), false);
  assert.equal(merged([...KEY, both, read(), 'ret void'], [9]), true, 'two are declared, and which one is missing from which object does not show');
  assert.equal(merged([...KEY, WIPE, read(), 'ret void'], [9]), false, 'an initialisation is not the last of anything');
  assert.equal(merged([...KEY, read(), 'ret void'], []), false);
});
