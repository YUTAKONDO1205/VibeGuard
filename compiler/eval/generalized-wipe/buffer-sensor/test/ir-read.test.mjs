// Pure tests of lib/ir-read.mjs on synthetic IR (no compiler, no lab).
// The IR below imitates clang-18's printer. Its intrinsic is a made-up
// `@llvm.vgfill.p0.i64`, declared with the effects a real fill intrinsic has:
// the reader decides by effects, so the spelling of the callee does not matter.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  splitTop, balanced, leadingType, typeBytes, readCensus, argmemEffect, callWrites, isSensorBarrier,
  functionLines, gepOffset, readFunction, compareBuilds, multisetMinus, writeKey,
} from '../lib/ir-read.mjs';

const census = `
!gwbs.census = !{!5, !6, !7}
!5 = !{!"f", i32 0, i64 32, !"k", !"STATE", i32 1, !""}
!6 = !{!"f", i32 1, i64 32, !"d", !"STATE", i32 1, !""}
!7 = !{!"f", i32 2, i64 16, !"n", !"STATE", i32 1, !""}
`;
const decls = `
declare void @llvm.lifetime.start.p0(i64 immarg, ptr nocapture) #1
declare void @llvm.lifetime.end.p0(i64 immarg, ptr nocapture) #1
declare void @ext_fill(ptr noundef, i64 noundef) #2
declare void @ext_read(ptr noundef readonly, i64 noundef) #2
declare void @ext_pure(ptr noundef, i64 noundef) #3
declare void @llvm.vgfill.p0.i64(ptr nocapture writeonly, i8, i64, i1 immarg) #4
attributes #1 = { nocallback nofree nosync nounwind willreturn memory(argmem: readwrite) }
attributes #2 = { "no-trapping-math"="true" }
attributes #3 = { nounwind memory(read) }
attributes #4 = { nocallback nofree nounwind willreturn memory(argmem: write) }
attributes #5 = { nounwind }
`;

const fnStart = `define dso_local void @f() local_unnamed_addr #0 {
entry:
  %k = alloca [32 x i8], align 16, !gwbs.obj !5
  %d = alloca [32 x i8], align 16, !gwbs.obj !6
  %n = alloca %struct.pair, align 8, !gwbs.obj !7
  %tmp = alloca [8 x i8], align 1
  call void @llvm.lifetime.start.p0(i64 32, ptr nonnull %k) #5
  call void @ext_fill(ptr noundef nonnull %k, i64 noundef 32) #5
  call void @ext_read(ptr noundef nonnull %k, i64 noundef 32) #5
  call void @ext_pure(ptr noundef nonnull %k, i64 noundef 32) #5
  call void @ext_fill(ptr noundef nonnull %d, i64 noundef 32) #5
  %f1 = getelementptr inbounds i8, ptr %n, i64 8
  store i64 7, ptr %f1, align 8
  store i8 1, ptr %tmp, align 1
`;
const fnEnd = `  call void @llvm.lifetime.end.p0(i64 32, ptr nonnull %k) #5
  ret void
}
`;
const stock = `${fnStart}${fnEnd}${decls}${census.replace(/STATE/g, 'tag')}`;
const sensorFinal = `  call void @llvm.vgfill.p0.i64(ptr noundef nonnull align 16 dereferenceable(32) %d, i8 0, i64 32, i1 false)
  call void asm sideeffect "", "r,~{memory}"(ptr nonnull %d) #5
  call void asm sideeffect "", "r,~{memory}"(ptr nonnull %k) #5
`;
const sensor = `${fnStart}${sensorFinal}${fnEnd}${decls}${census.replace(/STATE/g, 'sensor')}`;

test('splitTop and balanced respect nesting and strings', () => {
  assert.deepEqual(splitTop('ptr %a, { i32, i32 } { i32 1, i32 2 }, i8 0'), ['ptr %a', '{ i32, i32 } { i32 1, i32 2 }', 'i8 0']);
  assert.deepEqual(splitTop('"a,b", c'), ['"a,b"', 'c']);
  assert.equal(balanced('f(a, (b), c) x', 1), 'a, (b), c');
  assert.equal(balanced('f(a', 1), null);
});

test('leadingType and typeBytes', () => {
  assert.deepEqual(leadingType('<4 x i32> <i32 0, i32 0, i32 0, i32 0>'), ['<4 x i32>', '<i32 0, i32 0, i32 0, i32 0>']);
  assert.deepEqual(leadingType('[32 x i8] zeroinitializer'), ['[32 x i8]', 'zeroinitializer']);
  assert.deepEqual(leadingType('i64 7'), ['i64', '7']);
  assert.deepEqual(leadingType('ptr addrspace(1) %p'), ['ptr addrspace(1)', '%p']);
  assert.deepEqual(leadingType('<{ i8, i32 }> %v'), ['<{ i8, i32 }>', '%v']);
  assert.equal(typeBytes('i64'), 8);
  assert.equal(typeBytes('<16 x i8>'), 16);
  assert.equal(typeBytes('[4 x [2 x i16]]'), 16);
  assert.equal(typeBytes('ptr'), 8);
  assert.equal(typeBytes('i1'), null);
  assert.equal(typeBytes('%struct.pair'), null);
});

test('readCensus reads the named metadata in order', () => {
  const c = readCensus(sensor);
  assert.equal(c.length, 3);
  assert.deepEqual(c.map((x) => [x.fn, x.idx, x.bytes, x.name, x.state, x.barriers, x.refused]),
    [['f', 0, 32, 'k', 'sensor', 1, ''], ['f', 1, 32, 'd', 'sensor', 1, ''], ['f', 2, 16, 'n', 'sensor', 1, '']]);
  assert.deepEqual(readCensus('define void @g() {\n}\n'), []);
});

test('argmemEffect and callWrites read declared effects only', () => {
  assert.equal(argmemEffect('nounwind memory(argmem: write)'), 'write');
  assert.equal(argmemEffect('memory(read)'), 'read');
  assert.equal(argmemEffect('memory(readwrite, argmem: none)'), 'none');
  assert.equal(argmemEffect('memory(inaccessiblemem: readwrite)'), 'none');
  assert.equal(argmemEffect('nounwind'), null);
  assert.deepEqual(callWrites({ argText: '%p', declParam: 'ptr noundef', declFnAttrs: '', siteFnAttrs: '' }), { may: true, definite: false });
  assert.deepEqual(callWrites({ argText: '%p', declParam: 'ptr readonly', declFnAttrs: '', siteFnAttrs: '' }), { may: false, definite: false });
  assert.deepEqual(callWrites({ argText: 'readonly %p', declParam: null, declFnAttrs: null, siteFnAttrs: '' }), { may: false, definite: false });
  assert.deepEqual(callWrites({ argText: '%p', declParam: 'ptr nocapture writeonly', declFnAttrs: 'memory(argmem: write)', siteFnAttrs: '' }), { may: true, definite: true });
  assert.deepEqual(callWrites({ argText: '%p', declParam: 'ptr', declFnAttrs: 'memory(read)', siteFnAttrs: '' }), { may: false, definite: false });
});

test('isSensorBarrier takes the plugin form only', () => {
  assert.equal(isSensorBarrier('  call void asm sideeffect "", "r,~{memory}"(ptr nonnull %d) #5'), true);
  assert.equal(isSensorBarrier('  call void asm sideeffect "", "r,~{memory},~{dirflag},~{fpsr},~{flags}"(ptr %d) #5, !srcloc !9'), false);
  assert.equal(isSensorBarrier('  call void asm sideeffect "", "r,~{memory}"(ptr %d, ptr %e)'), false);
});

test('functionLines finds the body by the defined name', () => {
  assert.equal(functionLines(stock, 'f').length > 5, true);
  assert.equal(functionLines(stock, 'g'), null);
});

test('gepOffset: constant steps over byte and array types, null over a struct step or a variable index', () => {
  assert.equal(gepOffset('i8', ['i64 16']), 16);
  assert.equal(gepOffset('[32 x i8]', ['i64 0', 'i64 5']), 5);
  assert.equal(gepOffset('[4 x i64]', ['i64 0', 'i64 2']), 16);
  assert.equal(gepOffset('i8', ['i64 %i']), null);
  assert.equal(gepOffset('%struct.pair', ['i64 0', 'i32 1']), null);
});

test('readFunction attributes writes to objects by derivation, never by name or value', () => {
  const r = readFunction(sensor, 'f');
  assert.equal(r.present, true);
  const k = r.objects.get(0), d = r.objects.get(1), n = r.objects.get(2);
  // k: ext_fill may write; ext_read (readonly param) and ext_pure (memory(read)) do not; lifetime markers are not writes.
  assert.equal(k.writes.length, 1);
  assert.equal(k.barriers, 1);
  // d: ext_fill + the fill intrinsic (definite, 32 bytes, offset 0).
  assert.equal(d.writes.length, 2);
  assert.ok(d.writes.some((w) => writeKey(w) === 'call|32|0|-|d'));
  // n: one store of 8 bytes at offset 8.
  assert.deepEqual(n.writes.map(writeKey), ['store|8|8|-|d']);
  assert.equal(r.untaggedAllocas, 1);
  assert.equal(r.untaggedWrites, 1);
});

test('readFunction follows a pointer phi of a loop to the object', () => {
  const t = `define void @f(i64 %len) {
entry:
  %k = alloca [32 x i8], align 16, !gwbs.obj !5
  br label %loop
loop:
  %p = phi ptr [ %k, %entry ], [ %p.next, %loop ]
  store volatile i8 0, ptr %p, align 1
  %p.next = getelementptr inbounds i8, ptr %p, i64 1
  %c = icmp ult ptr %p.next, %k
  br i1 %c, label %loop, label %out
out:
  %q = select i1 %c, ptr %k, ptr %p
  store i32 0, ptr %q, align 4
  %z = load ptr, ptr @g, align 8
  store i8 0, ptr %z, align 1
  ret void
}
${census.replace(/STATE/g, 'tag')}`;
  const r = readFunction(t, 'f');
  const k = r.objects.get(0);
  assert.deepEqual(k.writes.map(writeKey).sort(), ['store|1|?|v|d', 'store|4|?|-|d']);
  assert.equal(r.unknownWrites, 1);
});

test('multisetMinus counts duplicates', () => {
  const w = (b) => ({ kind: 'store', bytes: b, off: 0, vol: false, definite: true });
  assert.deepEqual(multisetMinus([w(1), w(1), w(2)], [w(1)]), ['store|1|0|-|d', 'store|2|0|-|d']);
  assert.deepEqual(multisetMinus([w(1)], [w(1), w(1)]), []);
});

test('compareBuilds: the final fill present only in the sensor build is the delta', () => {
  const c = compareBuilds(stock, sensor, 'f');
  assert.equal(c.censusAgrees, true);
  const byName = Object.fromEntries(c.objects.map((o) => [o.name, o]));
  assert.equal(byName.d.delta, 1);
  assert.deepEqual(byName.d.sensorOnly, ['call|32|0|-|d']);
  assert.equal(byName.k.delta, 0);
  assert.equal(byName.n.delta, 0);
  assert.equal(byName.k.barriersSeen, 1);
  assert.equal(byName.n.barriersSeen, 0);
  assert.equal(byName.d.stockWrites, 1);
  assert.equal(byName.d.sensorWrites, 2);
  assert.equal(c.stockStrayBarriers, 0);
});

test('compareBuilds: an object the stock build promoted out of memory reads stockPresent false', () => {
  const stockNoN = stock.replace(/  %n = alloca[^\n]*\n/, '').replace(/  %f1 = [^\n]*\n  store i64 7, ptr %f1, align 8\n/, '');
  const c = compareBuilds(stockNoN, sensor, 'f');
  const n = c.objects.find((o) => o.name === 'n');
  assert.equal(n.stockPresent, false);
  assert.equal(n.sensorPresent, true);
  assert.equal(n.delta, 1);
});

test('compareBuilds: identical builds give no delta anywhere', () => {
  const c = compareBuilds(sensor, sensor, 'f');
  assert.equal(c.objects.reduce((s, o) => s + o.delta + o.onlyStock, 0), 0);
});
