int add_guarded(int x);
int add_guarded_control(unsigned x);

int main(void) {
    return add_guarded(41) + add_guarded_control(41u);
}
