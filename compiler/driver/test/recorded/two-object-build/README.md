# two-object-build

Three driver records (`compiler-evidence-v0`), as the driver wrote them on
2026-12-11. The program had two C files, built under WSL Ubuntu 24.04 with
clang-18 18.1.3. The build script was:

```sh
$CC -O2 -c target.c -o target.o
$CC -O2 -c main.c -o main.o
$CC target.o main.o -o app
```

`CC` was `compiler/driver/cli/vgcc`, and the policy set
`verification.failOnIncomplete: false`. The link record has exit 0 and also
`/checks/pluginIntegrity/complete: false`, which is what every link-only
invocation carries, because a link has no pass pipeline to check.

They are kept unedited because their `evidenceDigest` covers their content.
The files keep the names the driver gave them, which are content-addressed.

These records are read by beyond/test/beyond.test.mjs. It checks that all
three verify, that each one names the artifact it wrote with the sha256
measured at the time, and that a single changed field makes a record refused.
They live here and not under beyond/ because they carry the driver's own name,
and the directory that name belongs to is this one.
