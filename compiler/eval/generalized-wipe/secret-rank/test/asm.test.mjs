// Pure. The listing is synthetic; call targets are placeholders.
import test from 'node:test';
import assert from 'node:assert/strict';
import { asmFeatures, parseBody, splitOperands, ASM_COLUMNS } from '../lib/asm-features.mjs';

const BODY = [
  'target:',
  '.LFB0:',
  '\tpushq\t%rbx',
  '\tsubq\t$48, %rsp',
  '\tmovq\t%fs:40, %rax',
  '\tmovq\t%rax, 40(%rsp)',
  '\tmovq\t%rsp, %rdi',
  '\tcall\tfill@PLT',
  '\tmovq\t(%rsp), %rax',
  '\tcall\thelper',
  '\tmovb\t$7, (%rsp)',
  '\tmovaps\t%xmm0, 16(%rsp)',
  '\tmovl\t%eax, -4(%rbp,%rcx,4)',
  '\trep stosq',
  '\ttestl\t%eax, %eax',
  '\tjne\t.L3',
  '\tjmp\t.L4',
  '.L3:',
  '\tcall\tfill@PLT',
  '.L4:',
  '\taddq\t$48, %rsp',
  '\tpopq\t%rbx',
  '\tret',
].join('\n');

const get = (row, k) => row[ASM_COLUMNS.indexOf(k)];

test('operands split at top-level commas only', () => {
  assert.deepEqual(splitOperands('%eax, -4(%rbp,%rcx,4)'), ['%eax', '-4(%rbp,%rcx,4)']);
  assert.deepEqual(splitOperands(''), []);
});

test('labels, directives and rep prefixes', () => {
  const p = parseBody(`${BODY}\n\t.p2align 4`);
  assert.equal(p.labels, 4);
  assert.ok(p.insns.some((x) => x.op === 'rep stosq'));
  assert.equal(p.insns.some((x) => x.op.startsWith('.')), false);
});

test('instruction classes and stack stores', () => {
  const f = asmFeatures(BODY);
  assert.equal(f.length, ASM_COLUMNS.length);
  assert.equal(get(f, 'nCall'), 3);
  assert.equal(get(f, 'nCallPlt'), 2);
  assert.equal(get(f, 'nCallOther'), 1);
  assert.equal(get(f, 'nDistinctTargets'), 2);
  assert.equal(get(f, 'nRet'), 1);
  assert.equal(get(f, 'nJcc'), 1);
  assert.equal(get(f, 'nJmp'), 1);
  assert.equal(get(f, 'nLabel'), 4);
  assert.equal(get(f, 'canary'), 1);
  assert.equal(get(f, 'nStrStore'), 1);
  assert.equal(get(f, 'nStackStore'), 4, 'canary slot, immediate, vector, indexed');
  assert.equal(get(f, 'nImmStackStore'), 1);
  assert.equal(get(f, 'nVecStackStore'), 1);
  assert.equal(get(f, 'nStackLoad'), 1);
  assert.equal(get(f, 'nPush'), 1);
  assert.equal(get(f, 'storesAfterLastCall'), 0, 'the last call is the third one');
  assert.equal(get(f, 'insnAfterLastCall'), 3);
  assert.equal(get(f, 'log2Frame'), Math.log2(49));
});

test('an empty body gives zeros', () => {
  assert.deepEqual(asmFeatures(''), ASM_COLUMNS.map(() => 0));
});
