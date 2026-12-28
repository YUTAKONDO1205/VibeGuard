const char *debug_endpoint(void);
const char *test_credential(void);
const char *product_banner(void);
void consume_str(const char *s);

int main(void) {
    consume_str(debug_endpoint());
    consume_str(test_credential());
    consume_str(product_banner());
    return 0;
}
