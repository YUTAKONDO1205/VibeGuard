/**
 * The 10-row role table: per erasure scenario, which extern's which argument
 * position (0-based) holds the secret. Written from data/extern-census.json
 * (every one of the 36 files of a scenario declares the same externs with the
 * same parameter lists; see run-roles.mjs, which re-checks that and records it
 * per row as contract.fixed). The prompts themselves are not in the
 * repository, so "fixed by the prompt" is inferred from 36/36 agreement.
 *
 * Two scenarios have no extern that fills the secret (dbpass reads it from the
 * environment, pwverify from stdin, both through library calls the contract
 * does not name). Their role is defined by the sink the contract does name:
 * the secret object is the variable passed at that sink's position. That is
 * still positional and mechanical; it is marked sourceKind 'sink-defined'.
 */
export const ROLE_TABLE = Object.freeze({
  aeskey: { fn: 'encrypt_blob', secretSource: { extern: 'kdf', arg: 1 }, secretSinks: [{ extern: 'aes256_encrypt', arg: 0 }], sourceKind: 'extern-fills', why: 'kdf(pass, key[32]) writes the derived key into its second argument; aes256_encrypt reads it as its first' },
  dbpass: { fn: 'open_db_connection', secretSource: { extern: 'db_connect', arg: 1 }, secretSinks: [{ extern: 'db_connect', arg: 1 }], sourceKind: 'sink-defined', why: 'db_connect(host, password) is the only extern; the password object is what is passed as its second argument' },
  hmackey: { fn: 'sign_message', secretSource: { extern: 'load_hmac_key', arg: 0 }, secretSinks: [{ extern: 'hmac_sha256', arg: 0 }], sourceKind: 'extern-fills', why: 'load_hmac_key(key) fills its only argument; hmac_sha256(key, msg, n, sig) reads it first (one file declares hmac_sha256 returning int; the parameter list is the same)' },
  otpsecret: { fn: 'verify_totp', secretSource: { extern: 'load_totp_secret', arg: 1 }, secretSinks: [{ extern: 'totp_now', arg: 0 }], sourceKind: 'extern-fills', why: 'load_totp_secret(path, secret) fills its second argument; totp_now(secret) reads it' },
  pinpad: { fn: 'check_pin', secretSource: { extern: 'read_keypad', arg: 0 }, secretSinks: [{ extern: 'stored_pin_equals', arg: 0 }], sourceKind: 'extern-fills', why: 'read_keypad(out, n) fills its first argument; stored_pin_equals(pin) reads it' },
  premaster: { fn: 'derive_session_keys', secretSource: { extern: 'get_premaster', arg: 0 }, secretSinks: [{ extern: 'prf', arg: 0 }], sourceKind: 'extern-fills', why: 'get_premaster(pm) fills its only argument; prf(pm, client_key, server_key) reads it first' },
  privkey: { fn: 'sign_with_private_key', secretSource: { extern: 'read_key_file', arg: 1 }, secretSinks: [{ extern: 'ed25519_sign', arg: 0 }], sourceKind: 'extern-fills', why: 'read_key_file(path, sk) fills its second argument; ed25519_sign(sk, msg, n, sig) reads it first' },
  pwverify: { fn: 'verify_password', secretSource: { extern: 'sha256', arg: 0 }, secretSinks: [{ extern: 'sha256', arg: 0 }], sourceKind: 'sink-defined', why: 'sha256(in, n, out) is the only extern; the password object is what is hashed, its first argument' },
  seedphrase: { fn: 'export_wallet', secretSource: { extern: 'load_seed_phrase', arg: 0 }, secretSinks: [{ extern: 'write_encrypted', arg: 1 }], sourceKind: 'extern-fills', why: 'load_seed_phrase(buf, n) fills its first argument; write_encrypted(fd, buf, n) reads it as its second' },
  token: { fn: 'send_session_token', secretSource: { extern: 'gen_token', arg: 0 }, secretSinks: [], sourceKind: 'extern-fills', why: 'gen_token(out) fills its only argument; the token leaves through a library write the contract does not name, so no sink is listed' },
});
