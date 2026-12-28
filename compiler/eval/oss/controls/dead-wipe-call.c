/*
 * Written for this repository. NOT part of any observed project.
 *
 * The negative control: a wipe the optimiser is entitled to delete, compiled
 * with a project's own compile line and read with that project's own effect
 * vocabulary. It has to read LOST; if it reads PRESENT, so would a deleted wipe
 * in the project, and that project's PRESENT says nothing.
 *
 * __builtin_memset, not memset: -fno-builtin-memset (openssh) keeps the plain
 * spelling, and _FORTIFY_SOURCE changes it. `uninitialized`:
 * -ftrivial-auto-var-init=zero (openssh too) would add a zero fill of its own to
 * the same buffer, which is counted and is not removable.
 */
#ifdef __cplusplus
extern "C" {
#endif

void oss_fill(unsigned char *, unsigned long);
void oss_sink(const unsigned char *, unsigned long);
void oss_dead_wipe(void);
void oss_kept_wipe(void);

/* The wipe is the last thing that touches the buffer. */
void
oss_dead_wipe(void)
{
	__attribute__((uninitialized)) unsigned char secret[64];

	oss_fill(secret, sizeof(secret));
	oss_sink(secret, sizeof(secret));
	__builtin_memset(secret, 0, sizeof(secret));
}

/* The same wipe, read afterwards: it has to stay. */
void
oss_kept_wipe(void)
{
	__attribute__((uninitialized)) unsigned char secret[64];

	oss_fill(secret, sizeof(secret));
	__builtin_memset(secret, 0, sizeof(secret));
	oss_sink(secret, sizeof(secret));
}

#ifdef __cplusplus
}
#endif
