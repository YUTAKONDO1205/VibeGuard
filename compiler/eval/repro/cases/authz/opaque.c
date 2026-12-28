struct user { int is_admin; int id; };

volatile int sink;

void delete_account(struct user *u) { sink ^= u->id; }
void report_denied(void) { sink ^= 0x5a; }
