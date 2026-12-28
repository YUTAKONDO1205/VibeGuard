struct user { int is_admin; int id; };

void admin_delete(struct user *u);
void admin_delete_control(struct user *u);

int main(void) {
    struct user u = { 0, 7 };
    admin_delete(&u);
    admin_delete_control(&u);
    return 0;
}
