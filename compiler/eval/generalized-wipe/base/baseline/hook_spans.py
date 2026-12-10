#!/usr/bin/env python3
"""The hook's own wipe finder, called as a function, for the T1 baseline.

compiler/claude-code/hook/check_wipe.py exposes find_spans(src, fn), which
returns (spans, how) with spans as Python string indices (code points). This
imports that module from its tracked location - no copy - and converts every
span to BYTE offsets of the UTF-8 file, the unit the rest of this study uses.

stdin : JSON list of {"id", "path", "fn"}
stdout: JSON list of {"id", "how", "spans": [[begin, end], ...] | null}
        how is find_spans' own word, or "HOOK_ERROR:<exception class>" when
        find_spans raised on that file (spans null; added for the held-out run,
        where one file must not end the run; no dev file raises).

The module is imported with the hook directory put first on sys.path; nothing
else of the hook (its compile step, its verdict) is run.
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
HOOK = os.path.normpath(os.path.join(HERE, '..', '..', '..', '..', 'claude-code', 'hook'))
sys.path.insert(0, HOOK)
import check_wipe  # noqa: E402


def to_bytes(src, i):
    return len(src[:i].encode('utf-8'))


def main():
    jobs = json.load(sys.stdin)
    out = []
    for j in jobs:
        # check_wipe.check() reads the file this way; the same here.
        src = open(j['path'], encoding='utf-8', errors='replace').read()
        try:
            spans, how = check_wipe.find_spans(src, j['fn'])
        except Exception as e:  # noqa: BLE001  (one file's failure is that file's row)
            spans, how = None, 'HOOK_ERROR:' + e.__class__.__name__
        out.append({
            'id': j['id'],
            'how': how,
            'spans': None if spans is None else [[to_bytes(src, a), to_bytes(src, b)] for a, b in spans],
        })
    json.dump(out, sys.stdout)


if __name__ == '__main__':
    main()
