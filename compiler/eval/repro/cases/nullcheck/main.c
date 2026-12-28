struct node { int value; struct node *next; };

int process(struct node *n);
int process_control(struct node *n);

int main(void) {
    struct node n = { 5, 0 };
    return process(&n) + process_control(&n);
}
