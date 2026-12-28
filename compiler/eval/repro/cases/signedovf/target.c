void on_overflow(void);           /* other TU */
void on_overflow_control(void);   /* other TU */
void sink_int(int v);             /* other TU */

/* Subject. Signed overflow is undefined, so the compiler may conclude that
 * `x + 1 < x` is always false and delete the guard the author wrote. */
int add_guarded(int x) {
    if (x + 1 < x) { on_overflow(); return -1; }
    sink_int(x + 1);
    return x + 1;
}

/* Oracle control. Unsigned arithmetic is defined to wrap, so the same guard is
 * genuinely reachable and must be kept. */
int add_guarded_control(unsigned x) {
    if (x + 1u < x) { on_overflow_control(); return -1; }
    sink_int((int)(x + 1u));
    return (int)(x + 1u);
}
