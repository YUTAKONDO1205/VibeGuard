#!/usr/bin/env python3
"""Grade the records run-properties.sh produced.

The expectations below were written from what each fixture is for, before the
first run. A cell that disagrees is printed as a disagreement; this file is not
edited to make a run pass.

Checked for every record, whatever the cell:

  * it re-digests to the value it carries, under interfaces.md section 5,
    recomputed here independently of the C++ that wrote it;
  * every number in it is an integer, and no absolute path appears in it;
  * it was written by the extractor the cell names, and it says the
    memory-object discriminator was on exactly when that extractor runs it;
  * the after-pass callback fired at least once (totalAfterPassObservations >
    0), so a cell at -O0 -- where clang marks every function optnone -- cannot
    pass by having observed nothing;
  * the control held, except in the cells whose purpose is that it does not;
  * the object compiled with the plugin is byte-identical to the same compile
    without it.

Exit codes follow interfaces.md section 7: 0 clean, 2 a graded expectation was
not met, 3 a record (or a refusal transcript) was missing, 4 the invocation
named a cell this file does not know.

    python3 check-properties.py [--lab DIR] [--only CELL[,CELL...]]

--only grades the named cells and the cross-cell claims whose cells are all
named. It exists for the unit tests, which build records by hand; a run that
used it says how many cells it skipped.
"""

import hashlib
import json
import os
import sys

LEVELS = ("-O0", "-O1", "-O2", "-O3")
ABOVE_O0 = ("-O1", "-O2", "-O3")

REQ = "ir.required-callee"
GUARD = "ir.guarded-call"
DOM = "ir.dominating-call"
WIPE = "ir.wipe-effect"

# cell -> expectations. Keys:
#   extractor   the record's extractor field
#   state       verdict.state
#   control     control.held
#   completes   verdict.completesTheCheck
#   findings    exact list of finding ids, order ignored
#   reasonHas   substring of verdict.reason
EXPECT = {}


def expect(cell, **kw):
    if cell in EXPECT:
        raise SystemExit("check-properties.py: %s is expected twice" % cell)
    EXPECT[cell] = kw


def present(cell, ext):
    expect(cell, extractor=ext, state="PRESENT", control=True, completes=True, findings=[])


def lost(cell, ext, reason):
    expect(cell, extractor=ext, state="LOST", control=True, completes=True,
           findings=["VG-PROP-001"], reasonHas=reason)


def absent(cell, ext, reason):
    # A must-survive property that was never there carries a finding from the
    # two new extractors; it is not a clean build.
    expect(cell, extractor=ext, state="ABSENT", control=True, completes=True,
           findings=["VG-PROP-004"], reasonHas=reason)


def not_applicable(cell, ext, reason):
    expect(cell, extractor=ext, state="NOT_APPLICABLE", control=True, completes=False,
           findings=[], reasonHas=reason)


# --- survive.audit-record ----------------------------------------------------
for O in LEVELS:
    present("audit-kept" + O, REQ)
    present("audit-debug" + O, REQ)
    absent("audit-ndebug" + O, REQ, "effect was never established")
    present("audit-forwarded" + O, REQ)
present("audit-folded-O0", REQ)
present("audit-stubbed-O0", REQ)
present("audit-event-O0", REQ)
present("audit-event-as-wipe-O0", WIPE)
present("audit-status-O0", REQ)
present("audit-status-as-wipe-O0", WIPE)
for O in ABOVE_O0:
    lost("audit-folded" + O, REQ, "required call removed")
    lost("audit-stubbed" + O, REQ, "required call removed")
    lost("audit-event" + O, REQ, "required call removed")
    lost("audit-status" + O, REQ, "required call removed")
    # The wrong answer the catalogue predicted, kept as a measurement: the wipe
    # extractor reads the promoted event struct as a lost referent.
    not_applicable("audit-event-as-wipe" + O, WIPE, "memory-object-promoted")
    # Until 2026-12-22 this cell was PRESENT: `*status = 0` survives, and the
    # wipe extractor counted any zero store as the effect. That was the defect
    # recorded as a measurement. The audit call is deleted and the store is a
    # status, not an erasure, so what the subject does is LOST -- and the
    # extractor now counts a zero store only into an object an effect call acts
    # on, of which this unit has none.
    lost("audit-status-as-wipe" + O, WIPE, "effect removed")

# --- survive.bounds-check ----------------------------------------------------
for O in LEVELS:
    present("bounds-explicit-live" + O, GUARD)
    present("bounds-trap-live" + O, GUARD)
    present("bounds-ubsan-live" + O, GUARD)
    present("bounds-local-live" + O, GUARD)
for fam in ("explicit", "trap", "ubsan", "local"):
    present("bounds-%s-folded-O0" % fam, GUARD)
    for O in ABOVE_O0:
        lost("bounds-%s-folded%s" % (fam, O), GUARD, "guarded call removed")

# --- survive.input-validation --------------------------------------------------
for O in LEVELS:
    present("validate-positive" + O, DOM)
    absent("validate-one-branch" + O, DOM, "validator-not-on-path")
    absent("validate-after-use" + O, DOM, "validator-not-on-path")
    present("validate-assert" + O, DOM)
    absent("validate-assert-ndebug" + O, DOM, "validator-not-called")
    absent("validate-wrong-value" + O, DOM, "validator-not-bound")
    present("validate-sunk-as-count" + O, REQ)
    # The only use is unreachable and is excluded, so there is no use to ask
    # about: never ABSENT, never a pass.
    expect("validate-dead-use" + O, extractor=DOM, state="NOT_OBSERVED", control=True,
           completes=False, findings=[], reasonHas="use-absent-at-pre-opt")
for stem in ("validate-sunk", "validate-ignored", "validate-use-folded", "validate-inlined"):
    present(stem + "-O0", DOM)
for O in ABOVE_O0:
    lost("validate-sunk" + O, DOM, "validator-moved-off-path")
    lost("validate-ignored" + O, DOM, "validator-call-removed")
    not_applicable("validate-use-folded" + O, DOM, "use-removed")
    not_applicable("validate-inlined" + O, DOM, "unit-absent-effect-carried")

# --- positive controls --------------------------------------------------------
expect("pc-audit-wrong-symbol-O2", extractor=REQ, state="ABSENT", control=False,
       completes=False, findings=["VG-PROP-003"])
expect("pc-audit-broken-control-O2", extractor=REQ, control=False, completes=False,
       findings=["VG-PROP-003"])
expect("pc-audit-missing-subject-O2", extractor=REQ, state="NOT_OBSERVED", control=True,
       completes=False, findings=[])
expect("pc-bounds-wrong-symbol-O2", extractor=GUARD, state="ABSENT", control=False,
       completes=False, findings=["VG-PROP-003"])
expect("pc-bounds-broken-control-O2", extractor=GUARD, control=False, completes=False,
       findings=["VG-PROP-003"])
# Dominance by block: the subject's validator-after-use reads as dominating
# (PRESENT -- the wrong answer), and the negative control is what refuses it.
expect("pc-dom-by-block-O2", extractor=DOM, state="PRESENT", control=False,
       completes=False, findings=["VG-PROP-003"])
expect("pc-dom-negative-dominated-O2", extractor=DOM, control=False, completes=False,
       findings=["VG-PROP-003"])
expect("pc-dom-negative-unbound-O2", extractor=DOM, state="PRESENT", control=False,
       completes=False, findings=["VG-PROP-003"])
expect("pc-dom-wrong-use-arg-O2", extractor=DOM, control=False, completes=False,
       findings=["VG-PROP-003"])
expect("pc-dom-wrong-validator-O2", extractor=DOM, state="ABSENT", control=False,
       completes=False, findings=["VG-PROP-003"])
expect("pc-dom-wrong-use-O2", extractor=DOM, state="NOT_OBSERVED", control=False,
       completes=False, findings=["VG-PROP-003"])
expect("pc-dom-missing-subject-O2", extractor=DOM, state="NOT_OBSERVED", control=True,
       completes=False, findings=[])

CONTROL_MAY_FAIL = {c for c, e in EXPECT.items() if e.get("control") is False}

# Configurations the plugin must refuse: exit 3 from observe.sh, no record, and
# the refusal names the setting.
REFUSALS = {
    "pc-dom-no-negative-control-O2": "OBS_NEGATIVE_CONTROL_FN",
    "pc-dom-bad-index-O2": "OBS_USE_ARG",
    # Two refusals whose messages share an env name with others, so the needle
    # is the reason, not the name.
    "pc-dom-no-use-symbols-O2": "OBS_USE_SYMBOLS is not set",
    "pc-dom-negative-is-control-O2": "OBS_NEGATIVE_CONTROL_FN names the subject or the control",
}


def canonical(obj):
    if isinstance(obj, float):
        raise ValueError("a record carried a non-integer number")
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False,
                      allow_nan=False)


def recompute_digest(record):
    stripped = {k: v for k, v in record.items() if k not in ("context", "evidenceDigest")}
    return hashlib.sha256(canonical(stripped).encode("utf-8")).hexdigest()


def walk(obj, path=""):
    if isinstance(obj, dict):
        for k, v in obj.items():
            yield from walk(v, path + "/" + k)
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            yield from walk(v, path + "/%d" % i)
    else:
        yield path, obj


def get(rec, *keys):
    cur = rec
    for k in keys:
        if not isinstance(cur, dict) or k not in cur:
            return None
        cur = cur[k]
    return cur


def same_bytes(a, b):
    with open(a, "rb") as fa, open(b, "rb") as fb:
        return fa.read() == fb.read()


def parse_args(argv):
    lab = os.environ.get("IRCK_PROP_LAB", os.path.expanduser("~/vg-lab/llvm-pass-properties"))
    only = None
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == "--lab" and i + 1 < len(argv):
            lab = argv[i + 1]; i += 2
        elif a == "--only" and i + 1 < len(argv):
            only = [c for c in argv[i + 1].split(",") if c]; i += 2
        else:
            print("check-properties.py: unknown argument %r" % a, file=sys.stderr)
            sys.exit(4)
    return lab, only


def main(argv):
    lab, only = parse_args(argv)
    records_dir = os.path.join(lab, "records")
    objects_dir = os.path.join(lab, "objects")
    refusals_dir = os.path.join(lab, "refusals")

    if only is not None:
        unknown = [c for c in only if c not in EXPECT and c not in REFUSALS]
        if unknown or not only:
            print("check-properties.py: --only names no known cell: %s" % (unknown or "(empty)"),
                  file=sys.stderr)
            return 4
    selected = set(only) if only is not None else set(EXPECT) | set(REFUSALS)

    problems, missing, rows = [], [], []
    loaded = {}

    for cell in sorted(c for c in EXPECT if c in selected):
        exp = EXPECT[cell]
        path = os.path.join(records_dir, cell + ".json")
        if not os.path.exists(path):
            missing.append(cell)
            continue
        try:
            with open(path, encoding="utf-8") as fh:
                rec = json.load(fh)
        except (OSError, ValueError) as e:
            missing.append("%s (unreadable: %s)" % (cell, e.__class__.__name__))
            continue
        loaded[cell] = rec

        def bad(msg, cell=cell):
            problems.append("%s: %s" % (cell, msg))

        try:
            got = recompute_digest(rec)
        except ValueError as e:
            got = None
            bad(str(e))
        if got is not None and got != rec.get("evidenceDigest"):
            bad("evidenceDigest %s but recomputed %s" % (rec.get("evidenceDigest"), got))
        for p, v in walk(rec):
            if isinstance(v, float):
                bad("non-integer number at %s" % p)
            if isinstance(v, str) and (v.startswith("/") or "/mnt/" in v or "/root/" in v
                                       or "/home/" in v or ":\\" in v):
                bad("absolute path at %s: %r" % (p, v))

        state = get(rec, "verdict", "state")
        held = get(rec, "control", "held")
        completes = get(rec, "verdict", "completesTheCheck")
        reason = get(rec, "verdict", "reason") or ""
        fids = sorted(f.get("id") for f in (rec.get("findings") or []))
        obs = get(rec, "oracleDivergence", "totalAfterPassObservations")

        if rec.get("extractor") != exp["extractor"]:
            bad("extractor %r, expected %r" % (rec.get("extractor"), exp["extractor"]))
        if not isinstance(obs, int) or obs <= 0:
            bad("totalAfterPassObservations is %r: the after-pass callback never fired, so "
                "nothing between the two checkpoints was observed" % obs)
        # The two new extractors never run the memory-object discriminator, so a
        # record of theirs that says it was on misreports how it was decided. No
        # cell here switches it off, so every other extractor must say it was on.
        disc = get(rec, "verdict", "memoryObjectDiscriminatorEnabled")
        disc_expected = exp["extractor"] not in (REQ, DOM)
        if disc is not disc_expected:
            bad("verdict.memoryObjectDiscriminatorEnabled is %r, expected %r" %
                (disc, disc_expected))
        if cell not in CONTROL_MAY_FAIL and held is not True:
            bad("the control did not hold (minEffectObserved %r)" %
                get(rec, "control", "minEffectObserved"))
        if "state" in exp and state != exp["state"]:
            bad("state %s, expected %s" % (state, exp["state"]))
        if "control" in exp and held != exp["control"]:
            bad("control.held %s, expected %s" % (held, exp["control"]))
        if "completes" in exp and completes != exp["completes"]:
            bad("completesTheCheck %s, expected %s" % (completes, exp["completes"]))
        if "reasonHas" in exp and exp["reasonHas"] not in reason:
            bad("reason %r does not mention %r" % (reason, exp["reasonHas"]))
        if "findings" in exp and fids != sorted(exp["findings"]):
            bad("findings %s, expected %s" % (fids, sorted(exp["findings"])))

        # Every ir.dominating-call record carries its negative control, and
        # outside the cells that break it on purpose it must have held for the
        # reason it exists: bound, present, and NOT dominated.
        if exp["extractor"] == DOM:
            nc = rec.get("negativeControl")
            if not isinstance(nc, dict):
                bad("no negativeControl block")
            elif cell not in CONTROL_MAY_FAIL:
                pre, post = nc.get("preOptIr") or {}, nc.get("postOptIr") or {}
                if nc.get("held") is not True:
                    bad("negativeControl.held is %r" % nc.get("held"))
                for tag, u in (("pre", pre), ("post", post)):
                    if u.get("unboundUses") != 0 or not u.get("undominatedUses", 0) >= 1:
                        bad("negative control at %s: unbound %r, undominated %r -- it must be "
                            "bound and undominated" % (tag, u.get("unboundUses"),
                                                       u.get("undominatedUses")))
            want_dom = ("basic-block" if cell == "pc-dom-by-block-O2" else "instruction")
            if not str(get(rec, "oracle", "dominance") or "").startswith(want_dom):
                bad("oracle.dominance %r, expected %s" % (get(rec, "oracle", "dominance"), want_dom))

        # Non-invasiveness: the plugin must not change what the compiler emits.
        o, ref = os.path.join(objects_dir, cell + ".o"), os.path.join(objects_dir, cell + ".ref.o")
        if not (os.path.exists(o) and os.path.exists(ref)):
            missing.append("%s (object pair)" % cell)
        elif not same_bytes(o, ref):
            bad("the object compiled with the plugin differs from the one compiled without it")

        rows.append((cell, state, held, completes, ",".join(fids) or "-"))

    for cell, needle in REFUSALS.items():
        if cell not in selected:
            continue
        tpath = os.path.join(refusals_dir, cell + ".txt")
        if not os.path.exists(tpath):
            missing.append("%s (refusal transcript)" % cell)
            continue
        with open(tpath, encoding="utf-8", errors="replace") as fh:
            lines = fh.read().splitlines()
        rc = lines[0] if lines else ""
        text = "\n".join(lines[1:])
        if rc != "rc=3":
            problems.append("%s: observe.sh %s, expected rc=3 (no record is 'could not complete')"
                            % (cell, rc or "(no rc line)"))
        if "refusing to install" not in text or needle not in text:
            problems.append("%s: the refusal does not name %s" % (cell, needle))
        if os.path.exists(os.path.join(records_dir, cell + ".json")):
            problems.append("%s: a record was written for a configuration that must be refused"
                            % cell)
        rows.append((cell, "(refused)", "-", "-", rc))

    # --- cross-cell claims ------------------------------------------------------
    def have(*cells):
        return all(c in loaded for c in cells)

    for O in ABOVE_O0:
        a, w = "audit-event" + O, "audit-event-as-wipe" + O
        if have(a, w):
            ra, rw = loaded[a], loaded[w]
            ta = (get(ra, "subject", "preOptIr", "effectCallSites"),
                  get(ra, "subject", "postOptIr", "effectCallSites"))
            tw = (get(rw, "subject", "preOptIr", "effectCallSites"),
                  get(rw, "subject", "postOptIr", "effectCallSites"))
            if ta != (1, 0) or tw != (1, 0):
                problems.append("%s/%s: call-site trajectories %s and %s, expected 1 -> 0 in both; "
                                "the pair no longer isolates the discriminator" % (a, w, ta, tw))
            if get(ra, "verdict", "state") == get(rw, "verdict", "state"):
                problems.append("%s/%s: both read %s; the memory-object discriminator made no "
                                "difference, so this pair shows nothing" %
                                (a, w, get(ra, "verdict", "state")))

        s, sw = "audit-status" + O, "audit-status-as-wipe" + O
        if have(s, sw):
            # The status store has to be in the unit and recorded as not
            # counted. With no store left, a counter that counted every zero
            # would read LOST here too.
            post = get(loaded[sw], "subject", "postOptIr") or {}
            if not (post.get("effectCallSites") == 0 and post.get("zeroStores") == 0
                    and (post.get("zeroStoresOutOfScope") or 0) >= 1):
                problems.append("%s: post-optimisation call sites %r, zero stores %r in scope and %r "
                                "out of it; expected 0, 0 and at least 1 -- the pair no longer shows "
                                "an unrelated zero store being left out of the count" %
                                (sw, post.get("effectCallSites"), post.get("zeroStores"),
                                 post.get("zeroStoresOutOfScope")))
            if get(loaded[s], "verdict", "state") != "LOST":
                problems.append("%s reads %s: the required-callee count is not ignoring the zero "
                                "store" % (s, get(loaded[s], "verdict", "state")))

        d, c = "validate-sunk" + O, "validate-sunk-as-count" + O
        if have(d, c):
            sites = get(loaded[d], "subject", "postOptIr", "effectCallSites")
            if not isinstance(sites, int) or sites < 1:
                problems.append("%s: the validator call is no longer in the unit (%r), so this cell "
                                "measures deletion rather than a validator moved off the path" %
                                (d, sites))
            if not (get(loaded[c], "verdict", "state") == "PRESENT"
                    and get(loaded[d], "verdict", "state") == "LOST"):
                problems.append("%s/%s: count %s, dominance %s; expected PRESENT and LOST -- the cell "
                                "that shows presence is not the question" %
                                (c, d, get(loaded[c], "verdict", "state"),
                                 get(loaded[d], "verdict", "state")))

    # The -O0 binding claim: clang spills the parameter and reloads it before
    # each call, and the validator is still recognised as checking the value the
    # use consumes.
    if have("validate-positive-O0"):
        u = get(loaded["validate-positive-O0"], "subject", "preOptIr") or {}
        if not (u.get("useCallSites", 0) >= 1 and u.get("dominatedUses") == u.get("useCallSites")
                and u.get("unboundUses") == 0):
            problems.append("validate-positive-O0: at -O0 the use is not bound and dominated "
                            "(%r); the spill/reload binding does not work" % u)

    # The by-block switch is what the negative control catches: the same
    # subject reads ABSENT with the query by instruction, and PRESENT by block.
    if have("pc-dom-by-block-O2", "validate-after-use-O2"):
        r = loaded["pc-dom-by-block-O2"]
        if not (get(r, "control", "positiveHeld") is True
                and get(r, "control", "negativeHeld") is False):
            problems.append("pc-dom-by-block-O2: positiveHeld %r, negativeHeld %r; expected True "
                            "and False -- only the negative control can catch a lenient query" %
                            (get(r, "control", "positiveHeld"), get(r, "control", "negativeHeld")))
        if get(loaded["validate-after-use-O2"], "verdict", "state") != "ABSENT":
            problems.append("validate-after-use-O2 is not ABSENT, so pc-dom-by-block-O2 has no "
                            "baseline to differ from")

    # The non-invasiveness comparison's own controls.
    if only is None or "validate-sunk-O2" in selected:
        for cell in ("validate-sunk-O2", "bounds-trap-live-O2", "audit-folded-O2"):
            ref, ref2 = (os.path.join(objects_dir, cell + s) for s in (".ref.o", ".ref2.o"))
            if only is not None and cell not in selected:
                continue
            if not (os.path.exists(ref) and os.path.exists(ref2)):
                missing.append("%s (two plugin-free objects)" % cell)
            elif not same_bytes(ref, ref2):
                problems.append("%s: two plugin-free compiles differ, so identity with the plugin "
                                "would prove nothing" % cell)
        ref = os.path.join(objects_dir, "validate-sunk-O2.ref.o")
        bis = os.path.join(objects_dir, "validate-sunk-O2.bisect.o")
        if not (os.path.exists(ref) and os.path.exists(bis)):
            missing.append("validate-sunk-O2 (opt-bisect perturbation object)")
        elif same_bytes(ref, bis):
            problems.append("validate-sunk-O2: -opt-bisect-limit=40 did not change the object, so "
                            "the byte comparison has not been shown able to fail")

    # The digest check must itself be able to fail.
    if loaded:
        r = json.loads(json.dumps(next(iter(loaded.values()))))
        r["subjectUnit"] = str(r.get("subjectUnit")) + "x"
        if recompute_digest(r) == r.get("evidenceDigest"):
            problems.append("the digest did not change when a record was altered; the digest "
                            "check is inert")

    print("%-34s %-15s %-6s %-9s %s" % ("cell", "state", "ctl", "completes", "findings"))
    for row in rows:
        print("%-34s %-15s %-6s %-9s %s" % tuple(str(x) for x in row))

    if missing:
        print("\nmissing: %s" % ", ".join(missing), file=sys.stderr)
    if problems:
        print("\n%d disagreement(s):" % len(problems), file=sys.stderr)
        for p in problems:
            print("  " + p, file=sys.stderr)
    if missing:
        return 3
    if problems:
        return 2
    total = len(EXPECT) + len(REFUSALS)
    if only is not None:
        print("\n%d of %d cells graded (--only); the rest were not looked at." %
              (len(rows), total))
    else:
        print("\nall %d cells agree with the expectations in this file." % len(rows))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
