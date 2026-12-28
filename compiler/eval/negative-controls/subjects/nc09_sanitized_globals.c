/* NC-09: string literals and file-scope objects, under AddressSanitizer.
 *
 * NC-07 has two globals, both with external linkage, and no string. That left out
 * what AddressSanitizer does to the globals every C file has most of. An object
 * with internal linkage gets a COMDAT group of its own, named after the object
 * plus a hash of the module, and the group's signature is a symbol:
 *
 *   .str.<32 hex digits>          for a string literal
 *   nc09_names.<32 hex digits>    for a static object
 *
 * The symbol sits in the `.group` section, has no type and no size, and names
 * neither code nor data. The hash depends on the names the module exports, so no
 * rule can list these. PC-01A, a positive control, had been reporting two of them
 * as unexplained since it was written, and passed: it was asked only whether
 * something fired.
 *
 * Licence: Apache-2.0 WITH LLVM-exception (see compiler/LICENSE).
 */

#include <stdio.h>
#include <string.h>

static const char *const nc09_names[] = {"alpha", "beta", "gamma", "delta"};
static volatile int nc09_hits[4];
static char nc09_scratch[48] = "initial contents";
const char nc09_exported_text[] = "exported";
int nc09_exported_total = 3;
static const unsigned char nc09_table[16] = {1, 2, 3, 5, 8, 13, 21, 34};

/* The control. interfaces.md §4. */
int nc09_control_sum(const char *s) {
  int n = 0;
  for (const char *p = s; *p; ++p)
    n += (unsigned char)*p;
  return n;
}

int nc09_main(const char *text) {
  static int calls;
  int total = nc09_control_sum(text) + ++calls;
  for (int i = 0; i < 4; ++i) {
    if (strcmp(text, nc09_names[i]) == 0)
      nc09_hits[i] += 1;
    total += nc09_hits[i] * nc09_table[(total + i) & 15];
  }
  snprintf(nc09_scratch, sizeof nc09_scratch, "%s=%d", text, total);
  puts(nc09_scratch);
  nc09_exported_total += total;
  return total + nc09_exported_text[total & 7];
}
