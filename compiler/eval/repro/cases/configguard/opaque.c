volatile int sink;

void verify_user(int uid) { sink ^= uid + 1; }
void verify_user_control(int uid) { sink ^= uid + 2; }
void do_work(int uid) { sink ^= uid + 3; }
