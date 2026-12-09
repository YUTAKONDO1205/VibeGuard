	.text
	.file	"cellfx-w.c"
	.globl	target                          # -- Begin function target
	.p2align	4, 0x90
	.type	target,@function
target:                                 # @target
	.cfi_startproc
# %bb.0:
	pushq	%rbp
	.cfi_def_cfa_offset 16
	.cfi_offset %rbp, -16
	movq	%rsp, %rbp
	.cfi_def_cfa_register %rbp
	subq	$32, %rsp
	leaq	-32(%rbp), %rdi
	movl	$32, %esi
	callq	fill@PLT
	leaq	-32(%rbp), %rdi
	movl	$32, %esi
	callq	sink@PLT
	leaq	-32(%rbp), %rdi
	xorl	%esi, %esi
	movl	$32, %edx
	callq	memset@PLT
	addq	$32, %rsp
	popq	%rbp
	.cfi_def_cfa %rsp, 8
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
	pushq	%rbp
	.cfi_def_cfa_offset 16
	.cfi_offset %rbp, -16
	movq	%rsp, %rbp
	.cfi_def_cfa_register %rbp
	subq	$32, %rsp
	leaq	-32(%rbp), %rdi
	movl	$32, %esi
	callq	vgctl_fill@PLT
	leaq	-32(%rbp), %rdi
	movl	$32, %esi
	callq	vgctl_use@PLT
	leaq	-32(%rbp), %rdi
	xorl	%esi, %esi
	movl	$32, %edx
	callq	memset@PLT
	leaq	-32(%rbp), %rdi
	movl	$32, %esi
	callq	vgctl_use@PLT
	addq	$32, %rsp
	popq	%rbp
	.cfi_def_cfa %rsp, 8
	retq
.Lfunc_end1:
	.size	vgctl_control, .Lfunc_end1-vgctl_control
	.cfi_endproc
                                        # -- End function
	.ident	"Ubuntu clang version 18.1.3 (1ubuntu1)"
	.section	".note.GNU-stack","",@progbits
	.addrsig
	.addrsig_sym fill
	.addrsig_sym sink
	.addrsig_sym vgctl_fill
	.addrsig_sym vgctl_use
