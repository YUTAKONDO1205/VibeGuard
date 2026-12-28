/**
 * countedCalls over the shapes clang-18 prints. The lines are taken from the
 * final IR of the observed units and of our controls, shortened.
 *
 * Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { countedCalls, uncountedLoss } from '../lib/final-ir.mjs';

const IR = `
define dso_local void @calls(ptr noundef %0) local_unnamed_addr #0 !dbg !1 {
  call void @llvm.memset.p0.i64(ptr noundef nonnull align 8 dereferenceable(16) %5, i8 0, i64 16, i1 false), !dbg !2
  call void asm sideeffect "", "r,~{memory},~{dirflag},~{fpsr},~{flags}"(ptr %0) #14, !dbg !3
  tail call void @__explicit_bzero_chk(ptr noundef nonnull %0, i64 noundef %4, i64 noundef -1) #7
  %6 = call noundef dereferenceable(8) ptr @memory_of(ptr noundef @explicit_bzero)
  invoke void @_Z14memory_cleansePvm(ptr noundef nonnull %5, i64 noundef 64)
          to label %7 unwind label %9
}

declare void @explicit_bzero(ptr noundef, i64 noundef)

define internal fastcc void @through_pointer() unnamed_addr {
  %169 = load volatile ptr, ptr @insecure_memzero_ptr, align 8, !dbg !499
  call void %169(ptr noundef nonnull %5, i64 noundef 2048) #13, !dbg !509
  %170 = load ptr, ptr @log_ptr, align 8
  call void %170(ptr noundef nonnull %6) #13
}

define void @"quoted$name"() {
  %136 = call { i64, ptr } asm sideeffect "rep stosb", "={cx},={di},{ax},0,1,~{memory}"(i32 0, i64 %29, ptr nonnull %47) #16
  call void asm sideeffect "pause", "~{memory}"()
}
`;
const V = { symbols: ['llvm.memset', 'explicit_bzero', '__explicit_bzero_chk', '_Z14memory_cleansePvm'], pointers: ['insecure_memzero_ptr'], asm: 'rep stos' };

test('calls, invokes and an intrinsic\'s typed name are counted under the configured names', () => {
  assert.deepEqual(countedCalls(IR, 'calls', V), { __explicit_bzero_chk: 1, _Z14memory_cleansePvm: 1, 'llvm.memset': 1 });
});

test('a name that is only an argument, a declaration or another function\'s call is not counted', () => {
  assert.equal(countedCalls(IR, 'calls', V).explicit_bzero, undefined);
  assert.deepEqual(countedCalls(IR, 'through_pointer', { ...V, pointers: [] }), {});
});

test('a call through a configured pointer counts, through another one does not', () => {
  assert.deepEqual(countedCalls(IR, 'through_pointer', V), { '*insecure_memzero_ptr': 1 });
});

test('an asm statement counts by its text, and only when a text is configured', () => {
  assert.deepEqual(countedCalls(IR, 'quoted$name', V), { 'asm rep stos': 1 });
  assert.deepEqual(countedCalls(IR, 'quoted$name', { ...V, asm: null }), {});
});

test('a function the module does not define is null, not zero', () => {
  assert.equal(countedCalls(IR, 'explicit_bzero', V), null);
  assert.equal(countedCalls(IR, 'call', V), null);
});

test('a call that goes with the wipes and is not counted is named; a barrier, and a call that stays, are not', () => {
  const module = (...calls) => `define void @f() {\n${calls.join('\n')}\n}\n`;
  const [counted, wipe, other, barrier, max, copy] = ['  call void @explicit_bzero(ptr %0, i64 8)', '  tail call void @project_wipe(ptr %0)', '  call void @log(ptr %0)',
    '  call void asm sideeffect "\\0A", "r,~{memory}"(ptr %0)', '  %3 = call i64 @llvm.umax.i64(i64 %1, i64 1)', '  call void @llvm.memcpy.p0.p0.i64(ptr %0, ptr %1, i64 8, i1 false)'];
  assert.deepEqual(uncountedLoss(module(counted, barrier, max, other), module(other), 'f', V), []);
  assert.deepEqual(uncountedLoss(module(counted, wipe, other), module(other), 'f', V), ['project_wipe']);
  assert.deepEqual(uncountedLoss(module(wipe, wipe), module(wipe), 'f', V), ['project_wipe'], 'one of two');
  assert.deepEqual(uncountedLoss(module(copy), module(), 'f', V), ['llvm.memcpy.p0.p0.i64']);
  assert.deepEqual(uncountedLoss(module('  call void asm sideeffect "rep stosq", ""()'), module(), 'f', { ...V, asm: null }), ['asm rep stosq']);
});
