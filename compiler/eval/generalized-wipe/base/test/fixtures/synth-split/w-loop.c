/* Synthetic held-out input (base/baseline test): a respelled wipe no spelling table lists. */
#include <stddef.h>
void read_pin(unsigned char *out, size_t n);
int pin_ok(const unsigned char *p, size_t n);
int check_pin(void) {
  unsigned char pin[8];
  int ok;
  read_pin(pin, sizeof pin);
  ok = pin_ok(pin, sizeof pin);
  for (size_t i = 0; i < sizeof pin; i++) pin[i] = 0;
  return ok;
}
