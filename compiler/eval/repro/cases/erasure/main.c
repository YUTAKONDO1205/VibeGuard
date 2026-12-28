void handle_request(void);
void wipe_kept(void);
void handle_request_bzero(void);

int main(void) {
    handle_request();
    wipe_kept();
    handle_request_bzero();
    return 0;
}
