volatile int sink;

void on_overflow(void) { sink ^= 3; }
void on_overflow_control(void) { sink ^= 4; }
void sink_int(int v) { sink ^= v; }
