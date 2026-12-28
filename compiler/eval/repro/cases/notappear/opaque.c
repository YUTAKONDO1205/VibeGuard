volatile unsigned long sink;

void consume_str(const char *s) {
    for (const char *p = s; *p; p++) sink += (unsigned char)*p;
}
