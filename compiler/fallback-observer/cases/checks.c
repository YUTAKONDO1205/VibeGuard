/* The must-survive properties that are read as calls and not as writes. */

int is_authorized(int uid);
void deny_and_abort(void);
void do_work(int uid);
void write_audit_record(int uid);
int is_valid(const char *text);
void run_query(const char *text);

static int everything_is_allowed(void) { return 1; }

/* The condition is known at compile time, so the deny path goes above -O0. */
void serve_folded(int uid) {
    if (!everything_is_allowed()) deny_and_abort();
    do_work(uid);
}

/* The condition comes from another file and nothing may remove the check. */
void serve(int uid) {
    if (!is_authorized(uid)) deny_and_abort();
    write_audit_record(uid);
    do_work(uid);
}

/* The helper has a deny path of its own. Inlined, it stands where this
 * function's folded one was. */
static void check_quota(int uid) {
    if (!is_authorized(uid + 1)) deny_and_abort();
}

void serve_folded_beside_a_check(int uid) {
    check_quota(uid);
    if (!everything_is_allowed()) deny_and_abort();
    do_work(uid);
}

/* Unrolled at -O2: the check in the loop is there twice, and the folded one after
 * it is not there. Two calls to the deny function, as in the source. */
void serve_roles_then_folded(const int *uid) {
    for (int role = 0; role < 2; role++) {
        if (!is_authorized(uid[role])) deny_and_abort();
    }
    if (!everything_is_allowed()) deny_and_abort();
    do_work(uid[0]);
}

/* Unrolled as well, and nothing is lost. */
void serve_each_role(const int *uid) {
    for (int role = 0; role < 4; role++) {
        if (!is_authorized(uid[role])) deny_and_abort();
    }
    do_work(uid[0]);
}

/* The copy inlined into `serve_debug` has no check left; this one has. */
void serve_unless_debug(int debug) {
    if (!debug) deny_and_abort();
    do_work(1);
}

void serve_debug(void) {
    serve_unless_debug(1);
}

void serve_control(int uid) {
    if (!is_authorized(uid)) deny_and_abort();
    write_audit_record(uid);
    do_work(uid + 1);
}

void query_checked(const char *text) {
    if (!is_valid(text)) return;
    run_query(text);
}

void query_control(const char *text) {
    if (!is_valid(text)) return;
    run_query(text);
    do_work(0);
}

/* The check comes after the use. */
void query_checked_late(const char *text) {
    run_query(text);
    if (!is_valid(text)) do_work(1);
}

/* The same, as the negative control: the reading must say "not dominated". */
void query_unchecked(const char *text) {
    run_query(text);
    if (!is_valid(text)) do_work(2);
}
