/*
 * A project the size of one file, written for this lane's tests: a subject whose
 * wipe is a call to another unit, one whose wipe is a dead store, one whose dead
 * wipe has a memset beside it that stays, one that wipes through a pointer, and a
 * control whose wipe is read afterwards.
 */
#include "tiny-config.h"
#include "insecure_memzero.h"

void tiny_fill(unsigned char *, unsigned long);
void tiny_sink(const unsigned char *, unsigned long);
void tiny_wipe(unsigned char *, unsigned long);
void tiny_handle(void);
void tiny_forget(void);
void tiny_both(void);
void tiny_pointer(void);
void tiny_control(void);

void
tiny_handle(void)
{
	unsigned char secret[TINY_LEN];

	tiny_fill(secret, sizeof(secret));
	tiny_sink(secret, sizeof(secret));
	tiny_wipe(secret, sizeof(secret));
}

void
tiny_forget(void)
{
	unsigned char secret[TINY_LEN];

	tiny_fill(secret, sizeof(secret));
	tiny_sink(secret, sizeof(secret));
	__builtin_memset(secret, 0, sizeof(secret));
}

void
tiny_both(void)
{
	unsigned char secret[TINY_LEN], other[TINY_LEN];

	__builtin_memset(other, 0, sizeof(other));
	tiny_sink(other, sizeof(other));
	tiny_fill(secret, sizeof(secret));
	tiny_sink(secret, sizeof(secret));
	__builtin_memset(secret, 0, sizeof(secret));
}

void
tiny_pointer(void)
{
	unsigned char secret[TINY_LEN];

	tiny_fill(secret, sizeof(secret));
	tiny_sink(secret, sizeof(secret));
	insecure_memzero(secret, sizeof(secret));
}

void
tiny_control(void)
{
	unsigned char secret[TINY_LEN];

	tiny_fill(secret, sizeof(secret));
	__builtin_memset(secret, 0, sizeof(secret));
	tiny_sink(secret, sizeof(secret));
}
