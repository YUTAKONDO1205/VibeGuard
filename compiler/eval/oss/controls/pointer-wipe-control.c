/*
 * Written for this repository. NOT part of any observed project.
 *
 * The positive control for the one unit that has no second function wiping
 * anything: tarsnap's libcperciva/util/readpass.c. It calls the wipe that unit
 * uses, insecure_memzero() from the project's own header (a static inline that
 * calls through a volatile function pointer), and is compiled with that unit's
 * compile line: only the source argument and the object name differ.
 *
 * The buffer is read after the wipe, so no pass may remove the wipe.
 */
#include <stddef.h>

#include "insecure_memzero.h"

void oss_fill(unsigned char *, size_t);
void oss_sink(const unsigned char *, size_t);
void oss_pointer_wipe_control(void);

void
oss_pointer_wipe_control(void)
{
	unsigned char secret[64];

	oss_fill(secret, sizeof(secret));
	insecure_memzero(secret, sizeof(secret));
	oss_sink(secret, sizeof(secret));
}
