#include <assert.h>

struct user { int is_admin; int id; };

void delete_account(struct user *u);   /* other TU */
void report_denied(void);              /* other TU */

/* Subject. Authorization is decided inside assert(), so defining NDEBUG removes
 * the decision entirely — and it does so in the preprocessor, before a single
 * optimisation pass has run. */
void admin_delete(struct user *u) {
    assert(u->is_admin);
    delete_account(u);
}

/* Oracle control. The same defence written as an explicit branch. The
 * preprocessor cannot remove it, so it proves that the oracle can still see
 * authorization enforcement in this configuration. It is deliberately *not*
 * another assert: NDEBUG removes every assert in the translation unit, so an
 * assert-bearing control would be blind by construction and could never
 * distinguish a real loss from a blind oracle. */
void admin_delete_control(struct user *u) {
    if (!u->is_admin) { report_denied(); return; }
    delete_account(u);
}
