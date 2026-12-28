volatile int sink;

void on_null(void) { sink ^= 1; }
void on_null_control(void) { sink ^= 2; }
void sink_int(int v) { sink ^= v; }
