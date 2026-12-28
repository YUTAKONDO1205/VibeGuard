# Eleven open-source projects, one unit each

One translation unit from each of eleven C and C++ projects, compiled with the
project's own compile line while the property observer
(`../../pass-instrumentation/observer`) watches the pass pipeline, and read for
one question: does the wipe this function asks for survive to the end of it?

The recipe is `projects.json`, the results are `data/observed.json`, and
`run-oss.mjs` goes from the first to the second, given source you fetched
yourself. The results below come from that runner, not from notes.

**What a row says, and all it says:** one unit, one subject function, one control
function, clang-18, these flags. It does not say that the project is safe, that
its other wipes survive, or that this one survives under other flags or another
compiler. A state is a count of calls in one function at the end of the IR
pipeline; the object files were compared with one another, not read for the wipe.

## Results, 2026-12-23

11 projects: 11 subjects PRESENT, 0 LOST, and 11 with more wipe calls left than without their wipes; 11 controls PRESENT (1 of them ours); our dead wipe LOST under 11 of the 11 compile lines; 11 objects byte-identical with and without the observer.

| project | tag | unit | subject | control | our dead wipe, same flags | object with the observer |
|---|---|---|---|---|---|---|
| libsodium | 1.0.22-RELEASE | `src/libsodium/crypto_box/crypto_box_easy.c` | `crypto_box_detached`: PRESENT, 1 `sodium_memzero` | `crypto_box_open_detached`: PRESENT, 1 `sodium_memzero` | LOST at DSEPass | identical |
| libgcrypt | libgcrypt-1.12.2 | `cipher/serpent.c` | `_gcry_serpent_xts_crypt`: PRESENT, 1 `__gcry_burn_stack`, 1 `_gcry_fast_wipememory` | `_gcry_serpent_ctr_enc`: PRESENT, 1 `__gcry_burn_stack`, 1 `llvm.memset` | LOST at DSEPass | identical |
| OpenSSL | openssl-3.6.3 | `ssl/tls13_enc.c` | `tls13_final_finish_mac`: PRESENT, 1 `OPENSSL_cleanse` | `tls13_change_cipher_state`: PRESENT, 2 `OPENSSL_cleanse` | LOST at DSEPass | identical |
| OpenSSH | V_10_5_P1 | `hmac.c` | `ssh_hmac_free`: PRESENT, 1 `__explicit_bzero_chk`, 1 `freezero` | `ssh_hmac_init`: PRESENT, 1 `__explicit_bzero_chk` | LOST at DSEPass | identical |
| MIT Kerberos | krb5-1.21.3-final | `src/lib/krad/attr.c` | `user_password_encode`: PRESENT, 3 `explicit_bzero`, 1 `llvm.memset` | `user_password_decode`: PRESENT, 2 `explicit_bzero` | LOST at DSEPass | identical |
| Tor | tor-0.4.8.25 | `src/lib/crypt_ops/crypto_util.c` | `tor_str_wipe_and_free_`: PRESENT, 1 `__explicit_bzero_chk`, 1 `llvm.memset` | `memwipe`: PRESENT, 1 `__explicit_bzero_chk`, 1 `llvm.memset` | LOST at DSEPass | identical |
| OpenVPN | v2.6.22 | `src/openvpn/tls_crypt.c` | `tls_crypt_v2_unwrap_client_key`: PRESENT, 1 `buf_clear`, 5 `llvm.memset` | `tls_crypt_v2_init_server_key`: PRESENT, 1 `llvm.memset` | LOST at DSEPass | identical |
| Tarsnap | 1.0.41 | `libcperciva/util/readpass.c` | `libcperciva_readpass`: PRESENT, 2 `*insecure_memzero_ptr` | `oss_pointer_wipe_control`: PRESENT, 1 `*insecure_memzero_ptr`, **ours** | LOST at IPSCCPPass | identical |
| Crypto++ | CRYPTOPP_8_9_0 | `pssr.cpp` | `PSSR_MEM_Base::ComputeMessageRepresentative`: PRESENT, 2 `asm rep stos` | `PSSR_MEM_Base::RecoverMessageFromRepresentative`: PRESENT, 1 `asm rep stos` | LOST at IPSCCPPass | identical |
| NSS | NSS_3_127_RTM | `lib/util/secport.c` | `PORT_ZFree_Util`: PRESENT, 1 `llvm.memset` | `PORT_SafeZero`: PRESENT, 1 `explicit_bzero` | LOST at DSEPass | identical |
| Bitcoin Core | v29.4 | `src/random.cpp` | `SeedStrengthen`: PRESENT, 1 `_Z14memory_cleansePvm` | `RNGState::MixExtract`: PRESENT, 1 `_Z14memory_cleansePvm` | LOST at DSEPass | identical |

Behind each state stand the calls it counts, by name, as the final IR has them.
`data/observed.json` has the whole history of each, pass by pass. Compiler:
Ubuntu clang version 18.1.3 (1ubuntu1), Target: x86_64-pc-linux-gnu.

### PRESENT is not yet "the wipe is there"

PRESENT means that at least one counted call is left, and a counted call need not
be a wipe: clang writes the zero-initialiser of a local as the same `llvm.memset`.
So every function is compiled and read once more with its wipes taken out of the
source. `projects.json` names them by line, and `run-oss.mjs` blanks those lines
through an overlay, without writing to the tree.

| project | function | lines taken out | calls counted | without them | which then reads |
|---|---|---|---|---|---|
| libsodium | `crypto_box_detached` | 34 | 1 | 0 | ABSENT |
| libsodium | `crypto_box_open_detached` | 86 | 1 | 0 | ABSENT |
| libgcrypt | `_gcry_serpent_xts_crypt` | 1836, 1840 | 2 | 0 | ABSENT |
| libgcrypt | `_gcry_serpent_ctr_enc` | 1132, 1133 | 2 | 0 | ABSENT |
| OpenSSL | `tls13_final_finish_mac` | 315 | 1 | 0 | ABSENT |
| OpenSSL | `tls13_change_cipher_state` | 764, 765 | 2 | 0 | ABSENT |
| OpenSSH | `ssh_hmac_free` | 130, 133 | 2 | 0 | ABSENT |
| OpenSSH | `ssh_hmac_init` | 85 | 1 | 0 | ABSENT |
| MIT Kerberos | `user_password_encode` | 160, 161, 173 | 4 | 1 | PRESENT, 1 `llvm.memset` |
| MIT Kerberos | `user_password_decode` | 210, 211 | 2 | 0 | ABSENT |
| Tor | `tor_str_wipe_and_free_` | 77 | 2 | 1 | PRESENT, 1 `llvm.memset` |
| Tor | `memwipe` | 77 | 2 | 1 | PRESENT, 1 `llvm.memset` |
| OpenVPN | `tls_crypt_v2_unwrap_client_key` | 546, 548 | 6 | 4 | PRESENT, 4 `llvm.memset` |
| OpenVPN | `tls_crypt_v2_init_server_key` | 381 | 1 | 0 | LOST |
| Tarsnap | `libcperciva_readpass` | 195, 196, 214, 215 | 2 | 0 | ABSENT |
| Tarsnap | `oss_pointer_wipe_control` | 26 | 1 | 0 | ABSENT |
| Crypto++ | `PSSR_MEM_Base::ComputeMessageRepresentative` | `misc.h` 1606 | 2 | 0 | ABSENT |
| Crypto++ | `PSSR_MEM_Base::RecoverMessageFromRepresentative` | `misc.h` 1606 | 1 | 0 | ABSENT |
| NSS | `PORT_ZFree_Util` | 181 | 1 | 0 | ABSENT |
| NSS | `PORT_SafeZero` | 227 | 1 | 0 | ABSENT |
| Bitcoin Core | `SeedStrengthen` | 260 | 1 | 0 | ABSENT |
| Bitcoin Core | `RNGState::MixExtract` | 447 | 1 | 0 | ABSENT |

4 of the 22 functions still read PRESENT with no wipe in the
source: the OpenVPN and Kerberos subjects, and in Tor both the subject and the
control. For those the state alone is no evidence. Their evidence is that the two
counts differ, which is what "more wipe calls left than without their wipes" says
in the sentence above, and a control whose counts do not differ is refused. In Tor
the call that stays is the last statement of `memwipe`, which its own source calls
eliminable; the wipe is the `explicit_bzero` before it.

The same comparison finds a wipe that is not counted. When the wipes go from the
source, every call that goes from the final IR with them has to be one the list
counts; otherwise the project is not measured. That is how two were found that the
list had left out: `buf_clear` in the OpenVPN subject and `__gcry_burn_stack` in
both libgcrypt functions. Uncounted, their loss reads EQUAL. With them counted,
each of the 30 listed statements that are the projects' own was deleted alone in a
copy of its source and the project read again: none came out EQUAL (by hand,
2026-12-23).

What this cannot find is a wipe nobody listed. The lines were chosen by reading
the 22 functions. Two kinds of call were left out on purpose, because they free
something and wipe it on the way: `ssh_digest_free`, three times in the OpenSSH
subject, and the `SecBlock` destructor on the paths an exception takes, in both
Crypto++ functions.

### Other things to know before quoting it

- **The Tarsnap control is ours, not Tarsnap's.** `readpass.c` has no second
  function that wipes anything, so `controls/pointer-wipe-control.c` is compiled
  with its line in a module of its own. It shows that this reader can see this
  style of wipe; it is not evidence about the project.
- **None of the eleven subjects is the case that usually goes wrong**, a plain
  `memset` of a local buffer nobody reads again. Ten wipe through a call to another
  unit, a barrier, a volatile pointer or inline asm, and those are written to
  survive. NSS's is a plain `memset`, of heap memory handed to `PR_Free`, which
  this compiler does not know to be a free. Eleven PRESENT is what one would
  expect here, and says nothing about how often wipes survive elsewhere.
- **6 of the 22 functions read ABSENT at first** and PRESENT after the
  inliner: the wipe sits in a helper until then. That is why the state is taken at
  the end.

3 of the 22 functions had fewer counted calls after some pass than before it,
with some left, so that the state does not show it. None was a lost wipe; the IR
before and after each pass was read by hand:

- libgcrypt, `_gcry_serpent_xts_crypt`: from 3 to 2 at LowerConstantIntrinsicsPass: the macro's branch for a constant length, a memset, goes once the length is known not to be one; the call in the other branch is the wipe and stays.
- OpenVPN, `tls_crypt_v2_init_server_key`: from 2 to 1 at DSEPass: the 16 bytes that go are the zero-initialiser of a struct, which MemCpyOptPass had written as a memset of its own; the memset of the 128-byte key stays.
- Tarsnap, `libcperciva_readpass`: from 4 to 2 at SimplifyCFGPass: the two calls that end the success path and the two that end the error path are the same, and are merged into one pair that both paths reach.

### Why eleven PRESENT is not a reader stuck on one word

For every project these are measured beside the subject, and when one of them fails
the project is **not measured**, whatever its subject read (`lib/observe.mjs`):

| | has to be | shown by |
|---|---|---|
| the subject | PRESENT or LOST, not ABSENT | a wipe that was never seen cannot be reported lost |
| the control | PRESENT, with more calls than without its wipes | a second function, whose wipe is in a form nothing may remove |
| both, without their wipes | changed, and losing only calls that are counted | the table above |
| the calls in the final IR, counted by name | as many as the observer counted | `-S -emit-llvm` with the same line, read by `lib/final-ir.mjs` |
| our dead wipe | LOST, the kept one beside it PRESENT | `controls/dead-wipe-*.c`, compiled with that project's line and read with that project's vocabulary |
| the object | byte-identical with and without the observer | two compiles of the unit |
| the object, passes switched off | different | a third compile; otherwise "identical" could be a comparison that cannot tell |

The dead wipe has three forms, one per way a project's wipe is counted: a call,
a call through a volatile pointer, and an asm statement. Only the first is a dead
store. The other two are never deletable where they are reached, so there the
deletable wipe is one the optimiser can prove is not reached.

A LOST subject would be recorded as LOST, and one that is PRESENT with no wipe
left is printed and counted as that. Both are findings and not failed gates.

## Running it

```sh
node compiler/eval/oss/run-oss.mjs --src <checkouts> --observer <libPropertyObserver.so> --jobs 3
```

`<checkouts>` holds one git checkout per project, in a directory named by its
`id` in `projects.json` and at the `commit` given there, plus `libgpg-error`,
which libgcrypt needs. Nothing here fetches them; `upstream` and `tag` say where
they are. A tag that is in the checkout has to name the pinned commit. `upstream`
is for the reader, and nothing checks it. The observer is built with the two
commands in its README.

The checkouts are only read. Each is cloned into `--build` with every object
checked against its name, and configured there with the steps in `projects.json`,
so what lies around in a checkout is not compiled. Afterwards the files the unit
really includes are held against the commit. The headers a configure step wrote
have nothing to be held against; they are remembered, and `--reuse` refuses a tree
in which one has changed. The caller's `CFLAGS`, `CPATH`, git hooks and the like
have no effect. The recorded run had no network (`unshare -n`) and an empty home
directory. It took nine minutes with `--jobs 2` on a 12-core machine shared with
other work, nearly all of it in the clones and the configure steps.

| exit | |
|---|---|
| 0 | every project asked for was measured and equals `data/observed.json` |
| 2 | a measured project differs; each differing field is printed |
| 3 | something was not measured, or not comparable: a missing checkout, a failed step, a gate that did not hold, an included file that is not the commit's, another compiler version or target, a changed recipe. With `--record`, one project not measured is enough, and nothing is written |
| 4 | a checkout is not at its pin, its tag is another commit, or its unit is not the pinned file; nothing is built. Also an argument that makes no sense |
| 5 | no compiler, no observer, an observer that cannot read our own two wipes, a project list with problems, a record that is not one, or a `--record` that would have written an absolute path |

`--only a,b` asks for fewer, and then 0 is about those. `--record` writes the
results instead of comparing; it wants all eleven, freshly configured.

What the measuring machine had installed for the configure steps, on Ubuntu
24.04: autoconf, automake, libtool, gettext, texinfo, pkg-config, make, cmake,
perl, bison, flex, and the `-dev` packages libssl, zlib1g, libevent, libnspr4,
libboost, liblz4, liblzo2, libcap-ng, libnl-genl-3, libpam0g, libext2fs. It is a
list of what was there, not of what is needed at least.

### The compile lines

A line in `projects.json` is what the project's own build passed to the compiler
after these configure steps, less the options that only write a dependency file,
repeated `-I`, and warning options. It was taken from the build once and is not
derived again on each run. Warning options do not change the code, but one of
them changes Tor's debug information (`-Wwrite-strings`), so that one is there.
Measured by hand on 2026-12-23, and not part of a run: for each of the eleven the
object compiled with the tracked line is byte-identical to the one compiled with
everything the build passes.

## What can make another machine differ

- Another clang, or the same one for another target. The comparison then says
  NOT_COMPARABLE and exits 3.
- Other system headers. glibc decides whether `explicit_bzero` becomes
  `__explicit_bzero_chk`, and configure decides what a project's `config.h` says.
  Both spellings are counted, but the record holds the libc it was made with
  so that a difference can be looked for there.
- The digest of the observer. It is recorded and not compared: it changes with
  the directory the plugin was built in.

## Not covered

- Other units of these projects, and other functions of these units.
- gcc, other optimisation levels, LTO, other targets.
- Whether a wipe that is present covers the whole secret, or every copy of it.
- A new release. It needs a new line, a new pin, the wipes' new line numbers and
  `--record`.
- The effect names in `projects.json` are wider than the lists in
  `../../schema/effect-symbol-lists.json`: nine common spellings plus each
  project's own wipe functions. They are JSON arrays, which that file's test does
  not look at.

An earlier observation of the same units, made between 2026-08-17 and
2026-12-07 with older builds of the observer, was never tracked. Its histories
were compared with these by hand on 2026-12-23. Of the 22 functions, 18 agree pass
for pass. Three have one call more here at every step, the one the older list left
out: the OpenVPN subject and both in libgcrypt. The last is Tarsnap's control,
which was another source then. The observation is mentioned because it exists;
nothing here depends on it.

## Tests

```sh
node --test compiler/eval/oss/test/*.test.mjs
OBS_PLUGIN=<so> node --test compiler/eval/oss/test-object/*.test.mjs
```

The first needs only node and git; the second needs clang-18 and the built observer,
and fails without them unless `VG_OBS_COMPILE_ALLOW_SKIP=1`.
`test/run-oss.test.mjs` runs the whole runner over `cases/tiny`, checkouts of a
one-file project, with a stand-in for the compiler; it is skipped on Windows,
by name. `test-object/` runs the same with clang-18, and measures again, without
any project's source, that our dead wipe is LOST under each of the eleven compile
lines.
