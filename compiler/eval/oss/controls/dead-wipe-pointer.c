/*
 * Written for this repository. NOT part of any observed project.
 *
 * dead-wipe-call.c for a project whose wipe is a call through a volatile
 * function pointer (tarsnap: insecure_memzero_ptr). A call through a volatile
 * pointer is never a dead store, so the deletable one is a call the optimiser
 * can prove is not reached.
 *
 * The pointer carries the project's name because the effect vocabulary matches
 * by name. Nothing here is linked with the project.
 */
#ifdef __cplusplus
extern "C" {
#endif

extern void (*volatile insecure_memzero_ptr)(volatile void *, unsigned long);

void oss_fill(unsigned char *, unsigned long);
void oss_sink(const unsigned char *, unsigned long);
void oss_dead_wipe(void);
void oss_kept_wipe(void);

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
		insecure_memzero_ptr(secret, sizeof(secret));
}

void
oss_kept_wipe(void)
{
	unsigned char secret[64];

	oss_fill(secret, sizeof(secret));
	insecure_memzero_ptr(secret, sizeof(secret));
	oss_sink(secret, sizeof(secret));
}

#ifdef __cplusplus
}
#endif
