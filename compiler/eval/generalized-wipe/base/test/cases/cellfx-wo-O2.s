	.text
	.file	"cellfx-wo.c"
	.globl	target                          # -- Begin function target
	.p2align	4, 0x90
	.type	target,@function
target:                                 # @target
	.cfi_startproc
# %bb.0:
	pushq	%rbx
	.cfi_def_cfa_offset 16
	subq	$32, %rsp
	.cfi_def_cfa_offset 48
	.cfi_offset %rbx, -16
	movq	%rsp, %rbx
	movl	$32, %esi
	movq	%rbx, %rdi
	callq	fill@PLT
	movl	$32, %esi
	movq	%rbx, %rdi
	callq	sink@PLT
	addq	$32, %rsp
	.cfi_def_cfa_offset 16
	popq	%rbx
	.cfi_def_cfa_offset 8
	retq
.Lfunc_end0:
	.size	target, .Lfunc_end0-target
	.cfi_endproc
                                        # -- End function
	.globl	vgctl_control                   # -- Begin function vgctl_control
	.p2align	4, 0x90
	.type	vgctl_control,@function
vgctl_control:                          # @vgctl_control
	.cfi_startproc
# %bb.0:
	pushq	%rbx
	.cfi_def_cfa_offset 16
	subq	$32, %rsp
	.cfi_def_cfa_offset 48
	.cfi_offset %rbx, -16
	movq	%rsp, %rbx
	movl	$32, %esi
	movq	%rbx, %rdi
	callq	vgctl_fill@PLT
	movl	$32, %esi
	movq	%rbx, %rdi
	callq	vgctl_use@PLT
	xorps	%xmm0, %xmm0
	movaps	%xmm0, 16(%rsp)
	movaps	%xmm0, (%rsp)
	movl	$32, %esi
	movq	%rbx, %rdi
	callq	vgctl_use@PLT
	addq	$32, %rsp
	.cfi_def_cfa_offset 16
	popq	%rbx
	.cfi_def_cfa_offset 8
	retq
.Lfunc_end1:
	.size	vgctl_control, .Lfunc_end1-vgctl_control
	.cfi_endproc
                                        # -- End function
	.ident	"Ubuntu clang version 18.1.3 (1ubuntu1)"
	.section	".note.GNU-stack","",@progbits
	.addrsig
