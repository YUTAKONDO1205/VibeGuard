/* The must-survive properties that are read as calls and not as writes. */

int is_authorized(int uid);
void deny_and_abort(void);
void do_work(int uid);
void write_audit_record(int uid);
int is_valid(const char *text);
void run_query(const char *text);
int next_state(void);
void refuse(void) __attribute__((noreturn));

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

/* A switch decides, and every state that is not listed is refused. */
void serve_by_state(int uid) {
    switch (next_state()) {
    case 1: do_work(uid); break;
    case 2: write_audit_record(uid); break;
    case 3: run_query("state"); break;
    default: deny_and_abort();
    }
}

/* The refusal is on a label and not on the default. */
void serve_unless_revoked(int uid) {
    switch (next_state()) {
    case 1: write_audit_record(uid); break;
    case 2: deny_and_abort(); break;
    case 3: run_query("state"); break;
    default: do_work(uid);
    }
}

/* No switch in the source. Above -O0 the IR has one and no branch. */
void serve_known_states(int uid) {
    int state = next_state();
    if (state != 3 && state != 17 && state != 90) deny_and_abort();
    do_work(uid);
}

static int only_state(void) { return 3; }

/* The state is known at compile time, so the deny path goes above -O0. */
void serve_by_folded_state(int uid) {
    switch (only_state()) {
    case 1: do_work(uid); break;
    case 2: write_audit_record(uid); break;
    case 3: run_query("state"); break;
    default: deny_and_abort();
    }
}

/* The refusal does not return, so it is the only way out of this function. */
void serve_until_refused(int uid) {
    for (;;) {
        switch (next_state()) {
        case 1: do_work(uid); break;
        case 2: write_audit_record(uid); break;
        case 3: run_query("state"); break;
        default: refuse();
        }
    }
}

/* Above -O0 the deny call is made every time, and the switch has no say in it. */
void serve_refused_beside_a_switch(int uid) {
    if (everything_is_allowed()) deny_and_abort();
    switch (next_state()) {
    case 1: do_work(uid); break;
    case 2: write_audit_record(uid); break;
    case 3: run_query("state"); break;
    default: do_work(uid + 1);
    }
}

/* The folded check goes. The switch stays, and it leads to no deny call. */
void serve_folded_beside_a_switch(int uid) {
    if (!everything_is_allowed()) deny_and_abort();
    switch (next_state()) {
    case 1: do_work(uid); break;
    case 2: write_audit_record(uid); break;
    case 3: run_query("state"); break;
    default: do_work(uid + 1);
    }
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
