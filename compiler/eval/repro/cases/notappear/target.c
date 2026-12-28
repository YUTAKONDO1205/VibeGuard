/* Two things that must not reach a shipped artifact but are not the kind of
 * thing an optimiser removes: a debug endpoint and a test credential.
 *
 * They are here to show that the direction of a property matters. Everything
 * else in this experiment asks whether a defence survived to the artifact; this
 * asks whether something that should have been left behind is still in it. The
 * same checkpoint chain answers both — only the desired final state differs.
 */

const char *debug_endpoint(void) {
    return "http://internal.debug.invalid/__admin_console";
}

const char *test_credential(void) {
    return "test-user:REPLACE-BEFORE-SHIPPING";
}

/* Oracle control: a string that is genuinely required at runtime. If this one
 * is not in the artifact either, then the scan cannot see strings at all and an
 * absent marker would mean nothing. */
const char *product_banner(void) {
    return "repro-fixture-banner-v0";
}
