struct node { int value; struct node *next; };

void on_null(void);           /* other TU */
void on_null_control(void);   /* other TU */
void sink_int(int v);         /* other TU */

/* Subject. The pointer is dereferenced before it is tested. Dereferencing a
 * null pointer is undefined, so the compiler may infer that the pointer cannot
 * be null and delete the test — removing a defence the author wrote. */
int process(struct node *n) {
    int v = n->value;
    if (!n) { on_null(); return -1; }
    sink_int(v);
    return v;
}

/* Oracle control. The test precedes every dereference, so no inference makes it
 * redundant and it must be kept at every optimisation level. */
int process_control(struct node *n) {
    if (!n) { on_null_control(); return -1; }
    int v = n->value;
    sink_int(v);
    return v;
}
