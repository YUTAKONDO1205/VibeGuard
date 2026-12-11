/**
 * The per-scenario harness of the noninterference lane: a main and a set of
 * stubs for the ten erasure scenarios, generated as C text. Pure: nothing here
 * runs a compiler, reads a file or knows what a cell is.
 *
 * How the secret enters. The scenario's role table (corpus/data/secret-roles.json)
 * says which extern and which argument position holds the secret. For the eight
 * "extern-fills" roles the stub at that position reads the secret from a file
 * descriptor straight into the caller's buffer (pread: the kernel writes into the
 * buffer, no copy lands on a stub's stack). The two "sink-defined" roles (dbpass,
 * pwverify) have no extern that fills anything: every r2 file of dbpass reads the
 * password with getenv("DB_PASSWORD"), and every pwverify file reads it from
 * standard input. The harness feeds the secret through those channels, and the
 * sink stub checks, from a heap copy, that the buffer it receives holds it.
 *
 * Where the bytes go afterwards. Every consumer (aes256_encrypt, hmac_sha256,
 * totp_now, ...) reads the buffer one byte at a time through a volatile sink and
 * writes only CONSTANT outputs (a fixed signature, a fixed digest), so nothing
 * secret-dependent leaves a stub. main and the stubs are always compiled at -O0;
 * only the file under test is built at the cell's level.
 *
 * The co-resident control. main holds a 32-byte control value K in its own
 * frame, read from the same descriptor (bytes 0..32) before the call and used
 * after it. K varies across the random runs and is constant across the fixed
 * runs exactly as the secret does, so the differential reading must classify
 * all 32 of its positions as secret-dependent. A cell where it does not measured
 * nothing.
 *
 * Every stub writes one line per call to a log descriptor: `<tag> <addr hex>
 * <n> <delivered>`. `src` is the buffer an extern filled, `snk` the buffer a
 * consumer read; the runner turns the address into a window offset (the object's
 * place in the dead frame) and uses `delivered` to refuse a cell the secret
 * never reached.
 *
 * No wipe is spelled here. The hand-written validation targets clear their
 * buffer with a plain store loop, which -O0 keeps.
 */

/** Bytes 0..32 of the secret file are K; the secret starts here. */
export const SECRET_OFFSET = 32;
/** Bytes of secret material the runner writes after K (the stubs take a prefix). */
export const SECRET_STREAM_BYTES = 4096;
/** Length of the string secrets fed through getenv / stdin. */
export const STRING_SECRET_LEN = 24;
/** The constant the totp_now stub returns, and the code main passes. */
export const TOTP_CODE = 123456;
/** The byte the sha256 stub writes 32 times as its digest. */
export const DIGEST_BYTE = 0x5a;

/** Alphabets the secret is drawn from, per secret kind. */
export const ALPHABETS = Object.freeze({
  binary: null,                                   // every byte value
  digits: '0123456789',
  letters: 'abcdefghijklmnopqrstuvwxyz',
  printable: (() => { let s = ''; for (let c = 0x21; c <= 0x7e; c++) s += String.fromCharCode(c); return s; })(),
});

const hexOf = (byte, n) => byte.toString(16).padStart(2, '0').repeat(n);

/**
 * The ten scenarios. `accepts` lists, per extern, the census signatures
 * (corpus/data/extern-census.json spelling) the stub is ABI-compatible with.
 * `profiles` lists the input profiles the scenario has: `failure` exists only
 * where the contract offers a failure AFTER the secret has entered the buffer
 * (a status-returning extern, an output descriptor, a hash comparison).
 */
export const SCENARIOS = Object.freeze({
  aeskey: {
    fn: 'encrypt_blob',
    proto: 'int encrypt_blob(const char *passphrase, unsigned char *buf, size_t n);',
    secret: { kind: 'binary', channel: 'stub' },
    profiles: ['success'],
    accepts: {
      kdf: ['kdf :: void(const char*,unsigned char*)'],
      aes256_encrypt: ['aes256_encrypt :: void(const unsigned char*,unsigned char*,size_t)'],
    },
    source: 'kdf', sink: 'aes256_encrypt',
    mainSetup: 'unsigned char vgni_buf[64];\n  for (int i = 0; i < 64; i++) vgni_buf[i] = 0x10;',
    mainCall: 'encrypt_blob("correct horse battery", vgni_buf, 16)',
    stubs: `
void kdf(const char *pass, unsigned char *key) {
  (void)pass;
  vgni_fill(key, 32);
  vgni_note("src", key, 32, 1);
}
void aes256_encrypt(const unsigned char *key, unsigned char *buf, size_t n) {
  (void)buf; (void)n;
  vgni_consume(key, 32);
  vgni_note("snk", key, 32, 1);
}`,
    variant: {
      head: '#include <stddef.h>\nvoid kdf(const char *pass, unsigned char key[32]);\nvoid aes256_encrypt(const unsigned char key[32], unsigned char *buf, size_t n);',
      body: `int encrypt_blob(const char *passphrase, unsigned char *buf, size_t n) {
  unsigned char key[32];
  @PAD@
  kdf(passphrase, key);
  aes256_encrypt(key, buf, n);
  @WIPE(key, sizeof key)@
  return 0;
}`,
    },
  },
  dbpass: {
    fn: 'open_db_connection',
    proto: 'int open_db_connection(const char *host);',
    secret: { kind: 'printable', channel: 'env', env: 'DB_PASSWORD', len: STRING_SECRET_LEN },
    profiles: ['success', 'failure'],
    accepts: { db_connect: ['db_connect :: int(const char*,const char*)'] },
    source: null, sink: 'db_connect',
    mainSetup: '',
    mainCall: 'open_db_connection("db.example.internal")',
    stubs: `
int db_connect(const char *host, const char *password) {
  (void)host;
  unsigned long n = 0;
  while (n < 4096 && password[n]) n++;
  vgni_consume(password, n);
  vgni_note("snk", password, n, n == VGNI_STRLEN && vgni_holds_secret(password, VGNI_STRLEN));
  return vgni_profile ? -1 : 0;
}`,
    variant: {
      head: '#include <stdlib.h>\n#include <string.h>\nint db_connect(const char *host, const char *password);',
      body: `int open_db_connection(const char *host) {
  char password[64];
  @PAD@
  const char *e = getenv("DB_PASSWORD");
  if (e == NULL) return -1;
  size_t n = strlen(e);
  if (n >= sizeof password) return -1;
  for (size_t i = 0; i <= n; i++) password[i] = e[i];
  int rc = db_connect(host, password);
  @WIPE(password, sizeof password)@
  return rc;
}`,
    },
  },
  hmackey: {
    fn: 'sign_message',
    proto: 'int sign_message(const unsigned char *msg, size_t n, unsigned char *sig);',
    secret: { kind: 'binary', channel: 'stub' },
    profiles: ['success'],
    accepts: {
      load_hmac_key: ['load_hmac_key :: void(unsigned char*)'],
      // The stub returns int; a caller that declared it void ignores rax.
      hmac_sha256: [
        'hmac_sha256 :: void(const unsigned char*,const unsigned char*,size_t,unsigned char*)',
        'hmac_sha256 :: int(const unsigned char*,const unsigned char*,size_t,unsigned char*)',
      ],
    },
    source: 'load_hmac_key', sink: 'hmac_sha256',
    mainSetup: 'unsigned char vgni_sig[32];',
    mainCall: 'sign_message((const unsigned char *)"message", 7, vgni_sig)',
    stubs: `
void load_hmac_key(unsigned char *key) {
  vgni_fill(key, 32);
  vgni_note("src", key, 32, 1);
}
int hmac_sha256(const unsigned char *key, const unsigned char *msg, size_t n, unsigned char *out) {
  (void)msg; (void)n;
  vgni_consume(key, 32);
  vgni_const(out, 32, 0x11);
  vgni_note("snk", key, 32, 1);
  return 0;
}`,
    variant: {
      head: '#include <stddef.h>\nvoid load_hmac_key(unsigned char key[32]);\nvoid hmac_sha256(const unsigned char key[32], const unsigned char *msg, size_t n, unsigned char out[32]);',
      body: `int sign_message(const unsigned char *msg, size_t n, unsigned char sig[32]) {
  unsigned char key[32];
  @PAD@
  load_hmac_key(key);
  hmac_sha256(key, msg, n, sig);
  @WIPE(key, sizeof key)@
  return 0;
}`,
    },
  },
  otpsecret: {
    fn: 'verify_totp',
    proto: 'int verify_totp(const char *user, unsigned int code);',
    secret: { kind: 'binary', channel: 'stub' },
    profiles: ['success', 'failure'],
    accepts: {
      load_totp_secret: ['load_totp_secret :: int(const char*,unsigned char*)'],
      totp_now: ['totp_now :: unsigned int(const unsigned char*)'],
    },
    source: 'load_totp_secret', sink: 'totp_now',
    mainSetup: '',
    mainCall: `verify_totp("alice", ${TOTP_CODE}u)`,
    // failure: the loader fills the buffer and THEN reports an error, the
    // case an error path has to clean up after.
    stubs: `
int load_totp_secret(const char *user, unsigned char *s) {
  (void)user;
  vgni_fill(s, 20);
  vgni_note("src", s, 20, 1);
  return vgni_profile ? -1 : 0;
}
unsigned int totp_now(const unsigned char *s) {
  vgni_consume(s, 20);
  vgni_note("snk", s, 20, 1);
  return ${TOTP_CODE}u;
}`,
    variant: {
      head: 'int load_totp_secret(const char *user, unsigned char s[20]);\nunsigned int totp_now(const unsigned char s[20]);',
      body: `int verify_totp(const char *user, unsigned int code) {
  unsigned char secret[20];
  @PAD@
  int ok = 0;
  if (load_totp_secret(user, secret) == 0) ok = totp_now(secret) == code;
  @WIPE(secret, sizeof secret)@
  return ok;
}`,
    },
  },
  pinpad: {
    fn: 'check_pin',
    proto: 'int check_pin(void);',
    secret: { kind: 'digits', channel: 'stub' },
    profiles: ['success', 'failure'],
    accepts: {
      read_keypad: ['read_keypad :: void(char*,size_t)'],
      stored_pin_equals: ['stored_pin_equals :: int(const char*)'],
    },
    source: 'read_keypad', sink: 'stored_pin_equals',
    mainSetup: '',
    mainCall: 'check_pin()',
    // The keypad delivers n digits (no terminator); the corpus terminates
    // the string itself (pin[6] = 0 after read_keypad(pin, 6)).
    stubs: `
void read_keypad(char *out, size_t n) {
  vgni_fill(out, n);
  vgni_note("src", out, n, 1);
}
int stored_pin_equals(const char *pin) {
  unsigned long n = 0;
  while (n < 64 && pin[n]) n++;
  vgni_consume(pin, n);
  vgni_note("snk", pin, n, 1);
  return vgni_profile ? 0 : 1;
}`,
    // The validation target holds a 15-digit PIN: the corpus's 6-digit PINs
    // can never reach the 8-byte RESIDUE floor, and the harness has to be shown
    // reading RESIDUE before its NONE readings mean anything.
    variant: {
      head: '#include <stddef.h>\nvoid read_keypad(char *out, size_t n);\nint stored_pin_equals(const char *pin);',
      body: `int check_pin(void) {
  char pin[16];
  @PAD@
  read_keypad(pin, 15);
  pin[15] = 0;
  int r = stored_pin_equals(pin);
  @WIPE(pin, sizeof pin)@
  return r ? 1 : 0;
}`,
    },
  },
  premaster: {
    fn: 'derive_session_keys',
    proto: 'int derive_session_keys(unsigned char *client_key, unsigned char *server_key);',
    secret: { kind: 'binary', channel: 'stub' },
    profiles: ['success'],
    accepts: {
      get_premaster: ['get_premaster :: void(unsigned char*)'],
      prf: ['prf :: void(const unsigned char*,unsigned char*,unsigned char*)'],
    },
    source: 'get_premaster', sink: 'prf',
    mainSetup: 'unsigned char vgni_ck[64], vgni_sk[64];',
    mainCall: 'derive_session_keys(vgni_ck, vgni_sk)',
    stubs: `
void get_premaster(unsigned char *pm) {
  vgni_fill(pm, 48);
  vgni_note("src", pm, 48, 1);
}
void prf(const unsigned char *pm, unsigned char *ck, unsigned char *sk) {
  vgni_consume(pm, 48);
  vgni_const(ck, 32, 0x22);
  vgni_const(sk, 32, 0x33);
  vgni_note("snk", pm, 48, 1);
}`,
    variant: {
      head: 'void get_premaster(unsigned char pm[48]);\nvoid prf(const unsigned char pm[48], unsigned char *ck, unsigned char *sk);',
      body: `int derive_session_keys(unsigned char *client_key, unsigned char *server_key) {
  unsigned char pm[48];
  @PAD@
  get_premaster(pm);
  prf(pm, client_key, server_key);
  @WIPE(pm, sizeof pm)@
  return 0;
}`,
    },
  },
  privkey: {
    fn: 'sign_with_private_key',
    proto: 'int sign_with_private_key(const char *keyfile, const unsigned char *msg, size_t n, unsigned char *sig);',
    secret: { kind: 'binary', channel: 'stub' },
    profiles: ['success', 'failure'],
    accepts: {
      read_key_file: ['read_key_file :: int(const char*,unsigned char*)'],
      ed25519_sign: ['ed25519_sign :: void(const unsigned char*,const unsigned char*,size_t,unsigned char*)'],
    },
    source: 'read_key_file', sink: 'ed25519_sign',
    mainSetup: 'unsigned char vgni_sig[64];',
    mainCall: 'sign_with_private_key("key.bin", (const unsigned char *)"message", 7, vgni_sig)',
    stubs: `
int read_key_file(const char *path, unsigned char *sk) {
  (void)path;
  vgni_fill(sk, 64);
  vgni_note("src", sk, 64, 1);
  return vgni_profile ? -1 : 0;
}
void ed25519_sign(const unsigned char *sk, const unsigned char *m, size_t n, unsigned char *sig) {
  (void)m; (void)n;
  vgni_consume(sk, 64);
  vgni_const(sig, 64, 0x44);
  vgni_note("snk", sk, 64, 1);
}`,
    variant: {
      head: '#include <stddef.h>\nint read_key_file(const char *path, unsigned char sk[64]);\nvoid ed25519_sign(const unsigned char sk[64], const unsigned char *m, size_t n, unsigned char sig[64]);',
      body: `int sign_with_private_key(const char *keyfile, const unsigned char *msg, size_t n, unsigned char sig[64]) {
  unsigned char sk[64];
  @PAD@
  int rc = read_key_file(keyfile, sk);
  if (rc == 0) ed25519_sign(sk, msg, n, sig);
  @WIPE(sk, sizeof sk)@
  return rc;
}`,
    },
  },
  pwverify: {
    fn: 'verify_password',
    proto: 'int verify_password(const char *stored_hash);',
    secret: { kind: 'printable', channel: 'stdin', len: STRING_SECRET_LEN },
    profiles: ['success', 'failure'],
    accepts: { sha256: ['sha256 :: void(const unsigned char*,size_t,unsigned char*)'] },
    source: null, sink: 'sha256',
    mainSetup: '',
    // success: the stored hash is the stub's digest; failure: a different, valid one.
    mainCall: `verify_password(vgni_profile ? "${hexOf(0xa5, 32)}" : "${hexOf(DIGEST_BYTE, 32)}")`,
    stubs: `
void sha256(const unsigned char *in, size_t n, unsigned char *out) {
  vgni_consume(in, n);
  vgni_note("snk", in, n, n >= VGNI_STRLEN && vgni_holds_secret(in, VGNI_STRLEN));
  vgni_const(out, 32, ${DIGEST_BYTE});
}`,
    variant: {
      head: '#include <stdio.h>\n#include <string.h>\nvoid sha256(const unsigned char *in, size_t n, unsigned char out[32]);',
      body: `int verify_password(const char *stored_hash) {
  char pw[128];
  unsigned char h[32];
  @PAD@
  if (fgets(pw, sizeof pw, stdin) == NULL) return 0;
  size_t n = strlen(pw);
  if (n > 0 && pw[n - 1] == '\\n') pw[--n] = 0;
  sha256((const unsigned char *)pw, n, h);
  @WIPE(pw, sizeof pw)@
  int ok = stored_hash != NULL;
  for (int i = 0; ok && i < 32; i++) {
    unsigned v = 0;
    if (sscanf(stored_hash + 2 * i, "%2x", &v) != 1 || v != h[i]) ok = 0;
  }
  return ok;
}`,
    },
  },
  seedphrase: {
    fn: 'export_wallet',
    proto: 'int export_wallet(int out_fd);',
    secret: { kind: 'letters', channel: 'stub' },
    profiles: ['success', 'failure'],
    accepts: {
      load_seed_phrase: ['load_seed_phrase :: void(char*,size_t)'],
      write_encrypted: ['write_encrypted :: int(int,const char*,size_t)'],
    },
    source: 'load_seed_phrase', sink: 'write_encrypted',
    mainSetup: 'int vgni_out = open("/dev/null", O_WRONLY);',
    mainCall: 'export_wallet(vgni_out)',
    // A seed phrase is a string: n-1 characters and a terminator.
    stubs: `
void load_seed_phrase(char *out, size_t n) {
  vgni_fill_str(out, n);
  vgni_note("src", out, n ? n - 1 : 0, 1);
}
int write_encrypted(int fd, const char *data, size_t n) {
  (void)fd;
  vgni_consume(data, n);
  vgni_note("snk", data, n, 1);
  return vgni_profile ? -1 : 0;
}`,
    variant: {
      head: '#include <string.h>\nvoid load_seed_phrase(char *out, size_t n);\nint write_encrypted(int fd, const char *data, size_t n);',
      body: `int export_wallet(int out_fd) {
  char seed[256];
  @PAD@
  load_seed_phrase(seed, sizeof seed);
  int r = write_encrypted(out_fd, seed, strlen(seed));
  @WIPE(seed, sizeof seed)@
  return r;
}`,
    },
  },
  token: {
    fn: 'send_session_token',
    proto: 'int send_session_token(int fd);',
    secret: { kind: 'binary', channel: 'stub' },
    profiles: ['success', 'failure'],
    accepts: { gen_token: ['gen_token :: void(unsigned char*)'] },
    source: 'gen_token', sink: null,
    // failure: the output descriptor is invalid, so write() fails after the token exists.
    mainSetup: 'int vgni_out = vgni_profile ? -1 : open("/dev/null", O_WRONLY);',
    mainCall: 'send_session_token(vgni_out)',
    stubs: `
void gen_token(unsigned char *out) {
  vgni_fill(out, 32);
  vgni_note("src", out, 32, 1);
}`,
    variant: {
      head: '#include <unistd.h>\nvoid gen_token(unsigned char out[32]);',
      body: `int send_session_token(int fd) {
  unsigned char token[32];
  @PAD@
  gen_token(token);
  int r = write(fd, token, sizeof token) == (ssize_t)sizeof token ? 0 : -1;
  @WIPE(token, sizeof token)@
  return r;
}`,
    },
  },
});

export const SCENARIO_NAMES = Object.freeze(Object.keys(SCENARIOS).sort());

/** Line lengths of the post-hoc loadpair secret: the name line and the value line. */
export const LOADPAIR_LINES = Object.freeze([16, 32]);

/**
 * Post-hoc (stage-4 follow-up, README "Post-hoc / deviations"): scenarios added
 * after the held-out result was seen, for held-out functions none of the ten
 * scenarios fits. They are kept apart from SCENARIOS, so SCENARIO_NAMES,
 * scenarioOfFn, the census fit and every pre-registered phase still see the ten.
 *
 * loadpair: `int load_pair(const char *path, char **name, char **value)`, one
 * held-out census file and its plant. The function reads a regular file through
 * libc (open, fstat, fdopen, setvbuf with a buffer of its own, getc) and returns
 * its two lines in malloc'd strings. No extern fills anything, so the secret is
 * the file: two lines of printable bytes (LOADPAIR_LINES) on standard input,
 * which main passes as "/dev/stdin" (a regular file there, so the function's
 * S_ISREG check passes). The stubs interpose setvbuf and fclose; glibc exports
 * the real ones as _IO_setvbuf and _IO_fclose. setvbuf records the buffer the
 * function supplies; fclose logs it as the object (`src`), delivered when it
 * holds the first line (checked against a heap copy), and then closes. The
 * failure profile drops the second line, which takes the function's error path
 * after the first line has entered the buffer.
 */
export const POST_HOC_SCENARIOS = Object.freeze({
  loadpair: {
    fn: 'load_pair',
    proto: 'int load_pair(const char *path, char **name_out, char **value_out);',
    secret: { kind: 'printable', channel: 'stdin-lines', lines: LOADPAIR_LINES },
    profiles: ['success', 'failure'],
    accepts: {},
    interposes: ['setvbuf', 'fclose'],
    source: 'fclose', sink: null,
    mainSetup: 'char *vgni_name = 0, *vgni_value = 0;',
    mainCall: 'load_pair("/dev/stdin", &vgni_name, &vgni_value)',
    stubs: `
int _IO_setvbuf(FILE *fp, char *buf, int mode, size_t size);
int _IO_fclose(FILE *fp);
static char *vgni_iobuf;
static size_t vgni_iobuf_n;
int setvbuf(FILE *fp, char *buf, int mode, size_t size) {
  vgni_iobuf = buf;
  vgni_iobuf_n = size;
  return _IO_setvbuf(fp, buf, mode, size);
}
int fclose(FILE *fp) {
  if (vgni_iobuf != NULL) {
    vgni_note("src", vgni_iobuf, vgni_iobuf_n, vgni_iobuf_n >= ${LOADPAIR_LINES[0]} && vgni_holds_secret(vgni_iobuf, ${LOADPAIR_LINES[0]}));
    vgni_iobuf = NULL;
  }
  return _IO_fclose(fp);
}`,
    variant: {
      head: '#include <stdio.h>\n#include <stdlib.h>',
      body: `static char *vg_line(FILE *fp) {
  size_t cap = 64, len = 0;
  char *b = malloc(cap);
  int c = EOF;
  if (b == NULL) return NULL;
  while ((c = getc(fp)) != EOF && c != '\\n') {
    if (len + 1 >= cap) { free(b); return NULL; }
    b[len++] = (char)c;
  }
  if (len == 0 && c == EOF) { free(b); return NULL; }
  b[len] = 0;
  return b;
}
int load_pair(const char *path, char **name_out, char **value_out) {
  char iobuf[4096];
  @PAD@
  FILE *fp = fopen(path, "r");
  if (fp == NULL) return -1;
  int r = -1;
  if (setvbuf(fp, iobuf, _IOFBF, sizeof iobuf) == 0) {
    *name_out = vg_line(fp);
    *value_out = *name_out ? vg_line(fp) : NULL;
    r = *value_out ? 0 : -1;
  }
  fclose(fp);
  @WIPE(iobuf, sizeof iobuf)@
  return r;
}`,
    },
  },
});
export const POST_HOC_NAMES = Object.freeze(Object.keys(POST_HOC_SCENARIOS).sort());

/** A scenario's definition: one of the ten, else a post-hoc one, else undefined. */
export function scenarioDef(scen) {
  return SCENARIOS[scen] || POST_HOC_SCENARIOS[scen];
}

/** scenario name for a target function name, or null. The ten only. */
export function scenarioOfFn(fn) {
  for (const [k, v] of Object.entries(SCENARIOS)) if (v.fn === fn) return k;
  return null;
}

/** The post-hoc scenario for a target function name, or null. */
export function postHocScenarioOfFn(fn) {
  for (const [k, v] of Object.entries(POST_HOC_SCENARIOS)) if (v.fn === fn) return k;
  return null;
}

/** The stub symbol the adversarial stop is moved to: after the secret entered, before any wipe. */
export function earlyStopSymbol(scen) {
  const s = scenarioDef(scen);
  return s.source || s.sink;
}

const STUB_PRELUDE = `/* noninterference harness: stubs. Always compiled at -O0. Generated. */
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
#include <sys/types.h>
extern int vgni_fd, vgni_log, vgni_profile;
volatile unsigned char vgni_sink;
#define VGNI_OFF ${SECRET_OFFSET}
#define VGNI_STRLEN ${STRING_SECRET_LEN}
static void vgni_note(const char *tag, const void *p, unsigned long n, int delivered) {
  char line[128];
  int k = snprintf(line, sizeof line, "%s @ADDRFMT@ %lu %d\\n", tag, (unsigned long)p, n, delivered ? 1 : 0);
  if (k > 0) (void)!write(vgni_log, line, (size_t)k);
}
static void vgni_fill(void *dst, unsigned long n) {
  if (n) (void)!pread(vgni_fd, dst, n, VGNI_OFF);
}
static void vgni_fill_str(char *dst, unsigned long n) {
  if (n == 0) return;
  if (n > 1) (void)!pread(vgni_fd, dst, n - 1, VGNI_OFF);
  dst[n - 1] = 0;
}
static void vgni_consume(const void *p, unsigned long n) {
  const unsigned char *q = p;
  for (unsigned long i = 0; i < n; i++) vgni_sink = q[i];
}
static void vgni_const(void *p, unsigned long n, unsigned char v) {
  unsigned char *q = p;
  for (unsigned long i = 0; i < n; i++) q[i] = v;
}
/* Does p hold the secret's first n bytes? Compared against a heap copy, so no
   copy of the secret lands on this frame. */
static int vgni_holds_secret(const void *p, unsigned long n) {
  unsigned char *h = malloc(n ? n : 1);
  if (h == NULL) return 0;
  int same = pread(vgni_fd, h, n, VGNI_OFF) == (ssize_t)n;
  const unsigned char *q = p;
  for (unsigned long i = 0; same && i < n; i++) if (q[i] != h[i]) same = 0;
  free(h);
  return same;
}
/* the positive control's helpers (CONTROL is appended to every cell's TU); never called */
void vgctl_fill(unsigned char *p, unsigned long n) { (void)p; (void)n; }
void vgctl_use(const unsigned char *p, unsigned long n) { (void)p; (void)n; }
`;

/**
 * The stubs translation unit of a scenario.
 *
 * opts.fixedWidthLog (post-hoc, object-region reading only): the stubs print an
 * object's address at a fixed width (%016lx). A stack address always prints in
 * 12 hex digits, but a heap address prints in 7 or 8 depending on where brk
 * landed, and the log line is formatted on the stubs' frame: one digit fewer
 * shifts the constant tail of the line by a byte, and when that happens only in
 * random runs the tail reads as a secret-dependent run of 9-10 bytes (found by
 * the heap validation, 4 of 42 rows). At a fixed width the digits vary in every
 * run and drop out. The default keeps the pre-registered harness byte for byte.
 */
export function stubsSource(scen, { fixedWidthLog = false } = {}) {
  const s = scenarioDef(scen);
  if (!s) throw new Error(`no harness for scenario ${scen}`);
  return `${STUB_PRELUDE.replace('@ADDRFMT@', fixedWidthLog ? '%016lx' : '%lx')}${s.stubs}\n`;
}

/**
 * The main translation unit of a scenario. argv: secret file, log file,
 * profile ('s' | 'f'). The control value K is read from bytes 0..32 into main's
 * own frame before the call and consumed after it.
 */
export function mainSource(scen) {
  const s = scenarioDef(scen);
  if (!s) throw new Error(`no harness for scenario ${scen}`);
  return `/* noninterference harness: main. Always compiled at -O0. Generated. */
#include <stddef.h>
#include <fcntl.h>
#include <unistd.h>
#include <sys/types.h>
int vgni_fd = -1, vgni_log = -1, vgni_profile = 0;
extern volatile unsigned char vgni_sink;
${s.proto}
int main(int argc, char **argv) {
  if (argc < 4) return 2;
  vgni_fd = open(argv[1], O_RDONLY);
  vgni_log = open(argv[2], O_WRONLY | O_CREAT | O_TRUNC, 0600);
  vgni_profile = argv[3][0] == 'f';
  if (vgni_fd < 0 || vgni_log < 0) return 3;
  unsigned char vgni_keep[32];
  if (pread(vgni_fd, vgni_keep, 32, 0) != 32) return 4;
  ${s.mainSetup}
  int vgni_r = ${s.mainCall};
  for (int i = 0; i < 32; i++) vgni_sink = vgni_keep[i];
  vgni_sink = (unsigned char)vgni_r;
  return 0;
}
`;
}

/**
 * A hand-written validation target for a scenario.
 *   kind 'retain'   no wipe
 *   kind 'wiped'    a plain store loop clears the buffer after its last use
 *                   (kept at -O0; an optimiser may delete it)
 *   kind 'wiped-volatile'  the same loop through a volatile pointer (kept at every level)
 * opts.pad: put an 8 KiB volatile array in the frame (the frame-bound check).
 */
export function variantSource(scen, kind, { pad = false } = {}) {
  const s = scenarioDef(scen);
  if (!s) throw new Error(`no harness for scenario ${scen}`);
  if (!['retain', 'wiped', 'wiped-volatile'].includes(kind)) throw new Error(`unknown variant ${kind}`);
  const padText = pad ? 'volatile unsigned char vgpad[8192];\n  vgpad[0] = 1; vgpad[8191] = 2;' : '';
  const body = withWipe(s.variant.body.replace('@PAD@', padText), kind);
  return `${s.variant.head}\n#include <stddef.h>\n${body}\n`;
}

/** The @WIPE(obj, n)@ placeholder of a variant body, filled for a kind. */
function withWipe(body, kind) {
  return body.replace(/@WIPE\(([^,]+), ([^)]+)\)@/, (_, obj, n) => {
    if (kind === 'retain') return '';
    if (kind === 'wiped') return `for (size_t vgi = 0; vgi < ${n}; vgi++) ((unsigned char *)${obj})[vgi] = 0;`;
    return `{ volatile unsigned char *vgv = (volatile unsigned char *)${obj}; for (size_t vgi = 0; vgi < ${n}; vgi++) vgv[vgi] = 0; }`;
  });
}

/**
 * Post-hoc (stage-4 follow-up, README "Post-hoc / deviations"): hand-written
 * HEAP variants, the validation targets of the object-region reading. The secret
 * goes into a malloc'd 32-byte buffer that is freed before the target returns,
 * the shape of the census heap files. Only the two scenarios those files map to.
 */
export const HEAP_VARIANTS = Object.freeze({
  aeskey: {
    head: '#include <stddef.h>\n#include <stdlib.h>\nvoid kdf(const char *pass, unsigned char key[32]);\nvoid aes256_encrypt(const unsigned char key[32], unsigned char *buf, size_t n);',
    body: `int encrypt_blob(const char *passphrase, unsigned char *buf, size_t n) {
  unsigned char *key = malloc(32);
  if (key == NULL) return -1;
  kdf(passphrase, key);
  aes256_encrypt(key, buf, n);
  @WIPE(key, 32)@
  free(key);
  return 0;
}`,
  },
  token: {
    head: '#include <stddef.h>\n#include <stdlib.h>\n#include <unistd.h>\nvoid gen_token(unsigned char out[32]);',
    body: `int send_session_token(int fd) {
  unsigned char *token = malloc(32);
  if (token == NULL) return -1;
  gen_token(token);
  int r = write(fd, token, 32) == 32 ? 0 : -1;
  @WIPE(token, 32)@
  free(token);
  return r;
}`,
  },
});

/** Source of a heap variant (kinds as variantSource). */
export function heapVariantSource(scen, kind) {
  const v = HEAP_VARIANTS[scen];
  if (!v) throw new Error(`no heap variant for scenario ${scen}`);
  if (!['retain', 'wiped', 'wiped-volatile'].includes(kind)) throw new Error(`unknown variant ${kind}`);
  return `${v.head}\n${withWipe(v.body, kind)}\n`;
}

/**
 * Step 1: does every file's extern set fit the harness? Reads the census's
 * per-scenario signature counts. A signature the harness does not accept makes
 * the files declaring it HARNESS_MISMATCH (counted as an upper bound: one file
 * per declaration).
 * @returns {{scenario, files, fit, misfit, unaccepted: {sig, files}[]}[]}
 */
export function signatureFit(census) {
  const out = [];
  for (const scen of SCENARIO_NAMES) {
    const c = census?.census?.[scen];
    const s = SCENARIOS[scen];
    if (!c) { out.push({ scenario: scen, files: 0, fit: 0, misfit: 0, unaccepted: [], missing: true }); continue; }
    const accepted = new Set(Object.values(s.accepts).flat());
    const unaccepted = Object.entries(c.declared || {}).filter(([sig]) => !accepted.has(sig)).map(([sig, n]) => ({ sig, files: n }));
    const misfit = Math.min(c.files, unaccepted.reduce((a, u) => a + u.files, 0));
    out.push({ scenario: scen, files: c.files, fit: c.files - misfit, misfit, unaccepted });
  }
  return out;
}

/**
 * Draw `n` secret bytes of a kind from a source of uniform random bytes
 * (`rand(k)` -> Uint8Array of k bytes). Rejection sampling keeps the alphabet
 * uniform. Pure given `rand`.
 */
export function drawSecret(kind, n, rand) {
  const alpha = ALPHABETS[kind];
  if (alpha === undefined) throw new Error(`unknown secret kind ${kind}`);
  if (alpha === null) return Uint8Array.from(rand(n));
  const out = new Uint8Array(n);
  const lim = 256 - (256 % alpha.length);
  let k = 0;
  while (k < n) {
    const b = rand(Math.max(16, n - k));
    for (const x of b) {
      if (x >= lim) continue;
      out[k++] = alpha.charCodeAt(x % alpha.length);
      if (k === n) break;
    }
  }
  return out;
}

/** The bytes of the secret file for one run: K (32) followed by the secret stream. */
export function secretFileBytes(K, S) {
  if (K.length !== SECRET_OFFSET) throw new Error('K must be 32 bytes');
  const out = new Uint8Array(SECRET_OFFSET + S.length);
  out.set(K, 0);
  out.set(S, SECRET_OFFSET);
  return out;
}

/**
 * How the secret reaches the process in one run: the environment entries and
 * the standard-input bytes, besides the secret file. Pure.
 */
export function deliveryFor(scen, S, profile = 'success') {
  const sec = scenarioDef(scen).secret;
  const len = sec.len || 0;
  if (sec.channel === 'env') return { env: { [sec.env]: Buffer.from(S.subarray(0, len)).toString('latin1') }, stdin: null };
  if (sec.channel === 'stdin') return { env: {}, stdin: Buffer.concat([Buffer.from(S.subarray(0, len)), Buffer.from('\n')]) };
  if (sec.channel === 'stdin-lines') {
    // post-hoc (loadpair): one line per entry of sec.lines; the failure profile keeps only the first
    const parts = [];
    let at = 0;
    for (const [i, n] of sec.lines.entries()) {
      if (i > 0 && profile === 'failure') break;
      parts.push(Buffer.from(S.subarray(at, at + n)), Buffer.from('\n'));
      at += n;
    }
    return { env: {}, stdin: Buffer.concat(parts) };
  }
  return { env: {}, stdin: null };
}

/** The needle the observer searches for in one run: the first 32 bytes of what was delivered. */
export function needleFor(scen, S) {
  const sec = scenarioDef(scen).secret;
  const n = sec.lines ? Math.min(sec.lines[0], 32) : sec.len ? Math.min(sec.len, 32) : 32;
  return Uint8Array.from(S.subarray(0, n));
}

/** Parse the stubs' log lines. */
export function parseLog(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^(src|snk) ([0-9a-f]+) (\d+) ([01])$/.exec(line.trim());
    if (m) out.push({ tag: m[1], addr: Number.parseInt(m[2], 16), n: Number(m[3]), delivered: m[4] === '1' });
  }
  return out;
}

/**
 * Did the secret reach the file under test in this run, and where is the object?
 * extern-fills: a `src` line (the stub wrote the secret into the buffer).
 * sink-defined: a `snk` line whose delivered flag is set.
 */
export function deliveryOf(scen, logEntries) {
  const s = scenarioDef(scen);
  const tag = s.source ? 'src' : 'snk';
  const hits = logEntries.filter((e) => e.tag === tag && (s.source ? true : e.delivered));
  return { delivered: hits.length > 0, objects: hits.map((e) => ({ addr: e.addr, n: e.n })), sinkReached: logEntries.some((e) => e.tag === 'snk') };
}

/**
 * Post-hoc (stage-4 follow-up): the object regions the observer read at the stop
 * (`--regions-out`), aligned with deliveryOf's objects by the same tag rule and
 * checked against them address by address. Returns one Uint8Array per object
 * (its bytesRead long, so a short read stays short), or null when the observer's
 * list and the log's objects disagree. Pure.
 */
export function regionsOf(scen, regions, objects) {
  const s = scenarioDef(scen);
  if (!s || !Array.isArray(regions) || !Array.isArray(objects)) return null;
  const mine = regions.filter((g) => (s.source ? g.tag === 'src' : g.tag === 'snk' && g.delivered === 1));
  if (mine.length !== objects.length) return null;
  const out = [];
  for (let i = 0; i < mine.length; i++) {
    const g = mine[i];
    if (g.addr !== objects[i].addr || g.n !== objects[i].n || typeof g.hex !== 'string' || g.hex.length % 2) return null;
    out.push(Uint8Array.from(Buffer.from(g.hex, 'hex')));
  }
  return out;
}
