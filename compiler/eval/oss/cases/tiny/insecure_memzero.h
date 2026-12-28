/*
 * Written for this repository. The name and the shape are the ones
 * controls/pointer-wipe-control.c expects of a project it stands in for: a static
 * inline that calls through a volatile function pointer.
 */
#ifndef TINY_INSECURE_MEMZERO_H
#define TINY_INSECURE_MEMZERO_H

extern void (*volatile insecure_memzero_ptr)(volatile void *, unsigned long);

static inline void
insecure_memzero(volatile void *p, unsigned long n)
{
	insecure_memzero_ptr(p, n);
}

#endif
