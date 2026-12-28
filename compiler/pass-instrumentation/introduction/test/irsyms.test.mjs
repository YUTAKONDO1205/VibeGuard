// What an IR dump is evidence of: definitions, not mentions, and never assembler.
//
// Assembler text reaches the object without LLVM reading it. If it also reached
// the description of what the compiler produced, an injection written in assembler
// would be the evidence for itself.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  irSymbolSets, readIrModule, withoutAssembly, withoutUseLists,
} from '../lib/irsyms.mjs';

const MODULE = String.raw`; ModuleID = 'a asm "b.c'
source_filename = "a.c"
module asm ".globl _ZTV6Forged"
module asm "@forged_global = global i32 0"
module asm "define void @forged_function() {"
module asm "  call void @forged_callee()"
$asan.module_ctor = comdat any
@llvm.global_ctors = appending global [1 x { i32, ptr, ptr }] [{ i32, ptr, ptr } { i32 1, ptr @boot, ptr null }]
@_ZTV6Remote = external unnamed_addr constant { [4 x ptr] }, align 8
@weakly = extern_weak hidden global ptr
@maybe = available_externally dso_local constant i32 4
@.str = private unnamed_addr constant [18 x i8] c"alias asm \22call x\22\00", align 1
@table = dso_local global [2 x ptr] zeroinitializer, align 16
@_ZN1AC1Ev = unnamed_addr alias void (ptr), ptr @_ZN1AC2Ev
@"odd asm " = global i32 1
@pick = dso_local ifunc i32 (), ptr @resolver

define dso_local void @_ZN1AC2Ev(ptr %0) unnamed_addr {
  tail call void asm sideeffect "call calloc@PLT", "~{memory}"() #3, !srcloc !5
  %2 = call i32 asm sideeffect alignstack inteldialect "call @evil(\22x\22)", "=a,r"(ptr @"odd asm ") #3
  call void @sink(ptr %0)
  ret void
}

define available_externally void @inlined_elsewhere() {
  ret void
}

declare void @sink(ptr)
`;

test('module asm lines are gone and inline templates are empty; the rest is untouched', () => {
  const out = withoutAssembly(MODULE);
  assert.doesNotMatch(out, /module asm|orged|calloc|evil/);
  assert.match(out, /asm sideeffect "", "~\{memory\}"\(\) #3, !srcloc !5/);
  assert.match(out, /asm sideeffect alignstack inteldialect "", "=a,r"\(ptr @"odd asm "\) #3/);
  // The word in a string constant, in a symbol and in a comment is not assembler.
  for (const kept of [/^; ModuleID = 'a asm "b\.c'$/m, /c"alias asm \\22call x\\22\\00"/, /@"odd asm " = global/]) {
    assert.match(out, kept);
  }
});

test('a memory operand keeps its reference, once per use, and nothing else of the text stays', () => {
  const twin = (template, constraints, dialect = '') => withoutAssembly(
    `  call void asm sideeffect ${dialect}"${template}", "${constraints}"(ptr elementtype(i32) @x) #1`,
  );
  const template = (line) => /asm [a-z ]*"((?:[^"\\]|\\.)*)"/.exec(line)[1];
  // `lock; incl %0` on a variable: the compiler chose the address, the text prints it.
  assert.equal(template(twin('lock; incl $0', '=*m,*m,~{memory}')), 'nopl $0');
  assert.equal(template(twin('movl ${1:k}, $$4\\0Aaddl $1, $0', '=r,*m')), 'nopl $1\\0Anopl $1');
  assert.equal(template(twin('inc dword ptr $0', '=*m', 'inteldialect ')), 'nop dword ptr $0');
  // Not printed, printed in a comment, or not a memory operand: nothing to keep. A
  // callee handed over as an immediate is one of those, so the call is still reported.
  for (const [text, constraints] of [
    ['', '*m'], ['# $0', '*m'], ['nop // $0', '*m'], ['nop /* $0 */', '*m'], ['call ${0:P}', 'i'], ['movl $0, %eax', 'r'],
  ]) assert.equal(template(twin(text, constraints)), '', text);
  assert.match(twin('call evil; incl $0', '*m'), /"nopl \$0", "\*m"\(ptr elementtype\(i32\) @x\) #1$/);
});

test('use-list orders stay for named values and go for constants', () => {
  const kept = [
    '  uselistorder ptr %3, { 1, 0 }',
    '  uselistorder label %for.body, { 1, 0 }',
    'uselistorder ptr @x, { 2, 1, 0 }',
    'uselistorder_bb @f, %5, { 1, 0 }',
  ];
  const dropped = [
    'uselistorder ptr null, { 1, 0 }',
    'uselistorder i32 1, { 2, 0, 1 }',
    String.raw`uselistorder ptr asm sideeffect "call evil", "=r,*m,~{memory}", { 1, 0 }`,
    'uselistorder ptr getelementptr (i8, ptr @x, i64 4), { 1, 0 }',
  ];
  const out = withoutAssembly([...kept, ...dropped].join('\n'));
  assert.deepEqual(out.split('\n'), kept);
  assert.equal(withoutUseLists(`define void @f() {\n${out}\n}`), 'define void @f() {\n}');
});

test('a keyword this reader has not met does not carry a template through', () => {
  const out = withoutAssembly('  call void asm sideeffect someday "call evil", "~{cc}"()');
  assert.equal(out, '  call void asm sideeffect someday "", "~{cc}"()');
});

test('a definition and a mention are different sets', () => {
  const { defined, declared } = irSymbolSets(MODULE);
  assert.deepEqual([...defined].sort(), ['.str', '_ZN1AC1Ev', '_ZN1AC2Ev', 'odd asm ', 'pick', 'table']);
  assert.deepEqual([...declared].sort(), ['_ZTV6Remote', 'inlined_elsewhere', 'maybe', 'sink', 'weakly']);
});

test('assembler text contributes no call site', () => {
  assert.deepEqual([...readIrModule(MODULE).callSites], [['sink', 1]]);
});
