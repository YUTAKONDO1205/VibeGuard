#!/usr/bin/env python3
"""The hook's own T3 decision, called as a function.

compiler/claude-code/hook/check_wipe.py exposes check(path, fn, ccs, opt, cflags),
which returns (res, exit). It finds the target function's wipe statements
(find_spans), and when there are any it compiles the file as written and with
them ablated, on each compiler, and compares the function's instructions.
res['result'] is one of FUNC_NOT_FOUND, NO_WIPE_FOUND, SURVIVED, ELIMINATED,
UNDECIDED. That result is the hook's decision; this script passes it on
unchanged and maps nothing (baseline/t3.mjs reads it).

The module is imported from its tracked location, hook directory first on
sys.path, as hook_spans.py does. check() compiles in its own temporary
directory (tempfile; TMPDIR is set by the caller) with its own flags.

stdin : {"ccs": [...], "opt": "-O2", "jobs": [{"id", "path", "fn"}]}
stdout: JSON list of {"id", "result", "exit", "how", "wipes", "compilers"}
        compilers: {cc: the hook's per-compiler word}; a value the hook writes
        as "COMPILE_ERROR: <first stderr line>" is cut to its word, because the
        stderr line names a temporary path.
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
HOOK = os.path.normpath(os.path.join(HERE, '..', '..', '..', '..', 'claude-code', 'hook'))
sys.path.insert(0, HOOK)
import check_wipe  # noqa: E402


def main():
    req = json.load(sys.stdin)
    ccs, opt = list(req['ccs']), req['opt']
    out = []
    for j in req['jobs']:
        try:
            res, code = check_wipe.check(j['path'], j['fn'], ccs, opt, ())
            out.append({
                'id': j['id'],
                'result': res.get('result'),
                'exit': code,
                'how': res.get('how'),
                'wipes': list(res.get('wipes') or []),
                'compilers': {cc: str(v).split(':', 1)[0] for cc, v in (res.get('compilers') or {}).items()},
            })
        except Exception as e:  # noqa: BLE001  (one file's failure is that file's row)
            out.append({'id': j['id'], 'result': 'HOOK_ERROR', 'exit': None, 'how': None, 'wipes': [],
                        'compilers': {}, 'error': e.__class__.__name__})
    json.dump(out, sys.stdout)


if __name__ == '__main__':
    main()
