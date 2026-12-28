/*
 * Written for this repository. NOT part of any observed project.
 *
 * dead-wipe-call.c for a project whose wipe is an inline-asm statement
 * (Crypto++: `rep stos`). An asm statement is never a dead store -- clang 18
 * keeps even a non-volatile one whose outputs nobody reads through the whole IR
 * pipeline (measured 2026-12-22) -- so the deletable one is a statement the
 * optimiser can prove is not reached.
 */
#ifdef __cplusplus
extern "C" {
#endif

void oss_fill(unsigned char *, unsigned long);
void oss_sink(const unsigned char *, unsigned long);
void oss_dead_wipe(void);
void oss_kept_wipe(void);

#define ASM_WIPE(buf, len)                                                   \
	do {                                                                 \
		unsigned char *p_ = (buf);                                   \
		unsigned long n_ = (len);                                    \
		__asm__ volatile("rep stosb"                                 \
		    : "+c"(n_), "+D"(p_) : "a"(0) : "memory");               \
	} while (0)

static int
wipe_enabled(void)
{
	return (0);
}

void
oss_dead_wipe(void)
{
	unsigned char secret[64];

	oss_fill(secret, sizeof(secret));
	oss_sink(secret, sizeof(secret));
	if (wipe_enabled())
		ASM_WIPE(secret, sizeof(secret));
}

void
oss_kept_wipe(void)
{
	unsigned char secret[64];

	oss_fill(secret, sizeof(secret));
	ASM_WIPE(secret, sizeof(secret));
	oss_sink(secret, sizeof(secret));
}

#ifdef __cplusplus
}
#endif
