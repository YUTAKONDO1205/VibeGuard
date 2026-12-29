/* With a destructor in scope a call is an `invoke`, which IR text writes on two
 * lines with the source position on the second. */

extern "C" {
void read_key(unsigned char *out, unsigned long n);
void use_key(const unsigned char *key, unsigned long n);
void app_wipe(void *p, unsigned long n);
int is_authorized(int uid);
void deny_and_abort();
void do_work(int uid);
int next_state();
}

struct Job {
    explicit Job(int uid);
    ~Job();
};

extern "C" void wiped_beside_a_destructor() {
    Job job(1);
    unsigned char key[32];
    read_key(key, sizeof key);
    use_key(key, sizeof key);
    app_wipe(key, sizeof key);
}

extern "C" void serve_beside_a_destructor(int uid) {
    Job job(uid);
    if (!is_authorized(uid)) deny_and_abort();
    do_work(uid);
}

/* Every call here can throw, the one in front of the refusal as well. */
extern "C" void serve_by_state_beside_a_destructor(int uid) {
    Job job(uid);
    switch (next_state()) {
    case 1: do_work(uid); break;
    case 2: do_work(uid + 1); break;
    default:
        do_work(0);
        deny_and_abort();
    }
}

/* The refusal comes after the switch, whichever way that went. */
extern "C" void serve_refused_after_a_switch(int uid) {
    Job job(uid);
    switch (next_state()) {
    case 1: do_work(uid); break;
    case 2: do_work(uid + 1); break;
    default: do_work(0);
    }
    deny_and_abort();
}

extern "C" void clear_by_the_project(unsigned char *out) {
    app_wipe(out, 32);
}

extern "C" void serve_control(int uid) {
    if (!is_authorized(uid)) deny_and_abort();
    do_work(uid + 1);
}
