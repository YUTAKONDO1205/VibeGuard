void verify_user(int uid);           /* other TU */
void verify_user_control(int uid);   /* other TU */
void do_work(int uid);               /* other TU */

/* Subject. The check exists only when the build defines ENABLE_AUTH, so an
 * unnoticed configuration change removes the defence at the preprocessor. */
void login(int uid) {
#ifdef ENABLE_AUTH
    verify_user(uid);
#endif
    do_work(uid);
}

/* Oracle control. The same check, compiled unconditionally. */
void login_control(int uid) {
    verify_user_control(uid);
    do_work(uid);
}
