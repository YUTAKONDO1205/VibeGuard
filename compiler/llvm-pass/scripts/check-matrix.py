#!/usr/bin/env python3
"""Grade the records run-matrix.sh produced.

The expectations below were written from what the fixtures are for, not
transcribed from a run. A cell that disagrees is printed as a disagreement --
this file is not edited to make a run pass.

Checked for every record regardless of the cell:

  * the record re-digests to the value it carries, under the canonicalisation in
    compiler/schema/interfaces.md section 5, recomputed here independently of
    the C++ that wrote it;
  * no absolute path appears anywhere in it;
  * the control unit's effect count never reached zero -- except in the cells
    whose whole purpose is that it does;
  * a wipe record's effect is its call sites plus the calls of helpers that wipe
    plus its in-scope zero stores less the ones it says it did not count, so the
    number can be checked by hand;
  * the object compiled with the plugin is byte-identical to the same compile
    without it.

Exit codes follow interfaces.md section 7: 0 clean, 2 a graded expectation was
not met, 3 a record was missing or unreadable, 4 the invocation named a cell
this file does not know.

    python3 check-matrix.py [--only CELL[,CELL...]]

--only grades the named cells and says how many it left out. It exists for the
unit tests, which build records by hand.
"""

import hashlib
import json
import os
import sys

LAB = os.environ.get("IRCK_LAB", os.path.expanduser("~/vg-lab/llvm-pass"))
RECORDS = os.path.join(LAB, "records")
OBJECTS = os.path.join(LAB, "objects")

# cell -> checks. Keys:
#   state          verdict.state
#   control        control.held
#   completes      verdict.completesTheCheck
#   firstZeroPass  firstZeroTransition.pass
#   reasonHas      substring of verdict.reason
#   findings       exact list of finding ids
#   also           list of (jsonpath-ish tuple, predicate, description)
EXPECT = {
    # Secure erasure. The wipe is a dead store above -O1; the control's is not.
    "erasure-O0": dict(state="PRESENT", control=True, completes=True, findings=[]),
    # -O1 keeps the call in IR. The prototype workspace attributes the -O1 loss
    # to the backend, which is downstream of every checkpoint this component
    # has, so PRESENT here is a statement about scope, not a disagreement.
    "erasure-O1": dict(state="PRESENT", control=True, completes=True, findings=[]),
    "erasure-O2": dict(state="LOST", control=True, completes=True,
                       firstZeroPass="DSEPass", findings=["VG-PROP-001"]),
    "erasure-O3": dict(state="LOST", control=True, completes=True,
                       firstZeroPass="DSEPass", findings=["VG-PROP-001"]),

    # Identical source, one -D apart, identical 1 -> 0 count trajectory.
    "promotion-escape-off-O0": dict(state="PRESENT", control=True, completes=True, findings=[]),
    "promotion-escape-off-O2": dict(state="NOT_APPLICABLE", control=True, completes=False,
                                    reasonHas="memory-object-promoted", findings=[]),
    "promotion-escape-on-O0": dict(state="PRESENT", control=True, completes=True, findings=[]),
    "promotion-escape-on-O2": dict(state="LOST", control=True, completes=True,
                                   firstZeroPass="DSEPass", findings=["VG-PROP-001"]),

    # The subject is promoted while an unrelated object of the same size
    # survives. NOT_APPLICABLE is the true answer; a size-matching
    # discriminator says LOST, which is a finding about a program that has no
    # buffer to clear.
    "promotion-decoy-O0": dict(state="PRESENT", control=True, completes=True, findings=[]),
    "promotion-decoy-O2": dict(state="NOT_APPLICABLE", control=True,
                               reasonHas="memory-object-promoted", findings=[]),

    # The unit itself disappears.
    "inlined-O0": dict(state="PRESENT", control=True, completes=True, findings=[]),
    "inlined-O2": dict(state="NOT_APPLICABLE", control=True, completes=False,
                       reasonHas="unit-absent", findings=[]),

    # Same inlining, removable wipe. The effect does not survive the body, so
    # the honest verdict is LOST -- not the NOT_APPLICABLE that unit presence
    # alone would give it. If this cell ever reads NOT_APPLICABLE again, the
    # discrimination has collapsed back into "did the function survive".
    "inlined-removable-O0": dict(state="PRESENT", control=True, completes=True, findings=[]),
    "inlined-removable-O2": dict(state="LOST", control=True,
                                 reasonHas="unit-absent-effect-gone",
                                 findings=["VG-PROP-001"]),

    # A deleted call leaves its declaration behind.
    "residue-O0": dict(state="PRESENT", control=True, completes=True, findings=[]),
    "residue-O2": dict(state="LOST", control=True, completes=True,
                       firstZeroPass="DSEPass", findings=["VG-PROP-001"]),

    # Fail-closed branch.
    "authz-live-O0": dict(state="PRESENT", control=True, completes=True, findings=[]),
    "authz-live-O2": dict(state="PRESENT", control=True, completes=True, findings=[]),
    "authz-folded-O0": dict(state="PRESENT", control=True, completes=True, findings=[]),
    "authz-folded-O2": dict(state="LOST", control=True, completes=True, findings=["VG-PROP-001"]),

    # Forbidden callee. Opposite polarity: PRESENT is the finding, and the
    # control is a unit where the forbidden call is certainly still there, which
    # is what shows the extractor can still see one at this optimisation level.
    "notappear-O0": dict(state="PRESENT", control=True, completes=True, findings=["VG-PROP-002"]),
    "notappear-O2": dict(state="LOST", control=True, completes=True, findings=[]),

    # --- positive controls --------------------------------------------------
    "pc1-no-discriminator-O2": dict(state="LOST", control=True, completes=True,
                                    firstZeroPass="SROAPass", findings=["VG-PROP-001"]),
    "pc2-broken-control-O2": dict(control=False, completes=False, findings=["VG-PROP-003"]),
    "pc3-missing-subject-O2": dict(state="NOT_OBSERVED", completes=False),
    "pc4-wrong-symbol-O2": dict(state="ABSENT", control=False, completes=False,
                                findings=["VG-PROP-003"]),
}

# --- which zero write is the wipe -------------------------------------------
# Derived from what each function in scope/target.c does. A dead memset goes at
# DSE, which -O1 does not run and -O2 does, so "erased" means LOST from -O2 up:
# the buffer's address went to another unit, so it cannot be promoted instead.
for _stem in ("bystander-scalar", "bystander-buffer", "status-out", "initialiser",
              "word-control", "two-secrets", "output-cleared", "self-check", "loop", "helper",
              "two-exits", "heap", "lowered-erased"):
    for _o in ("-O0", "-O1"):
        EXPECT["scope-" + _stem + _o] = dict(state="PRESENT", control=True, completes=True,
                                             findings=[])
    for _o in ("-O2", "-O3"):
        EXPECT["scope-" + _stem + _o] = dict(state="LOST", control=True, completes=True,
                                             findings=["VG-PROP-001"])
# Wipes that are read, or pinned, afterwards: there at every level, in whichever
# form the level gives them.
for _stem in ("lowered-kept", "barrier", "field-read", "field-wipe", "source-gap",
              "by-hand"):
    for _o in ("-O0", "-O1", "-O2", "-O3"):
        EXPECT["scope-" + _stem + _o] = dict(state="PRESENT", control=True, completes=True,
                                             findings=[])
# No wipe in the source. Two initialisers are not one.
for _o in ("-O0", "-O1", "-O2", "-O3"):
    EXPECT["scope-never" + _o] = dict(state="ABSENT", control=True, completes=True,
                                      reasonHas="never established", findings=[])

# The same in more shapes. At -O0 nothing says that a buffer in a loop is a new one
# every round, so its initialiser looks like a wipe of the last round's.
for _stem in ("never-field", "never-helper", "never-loop", "never-half", "never-block"):
    for _o in ("-O0", "-O2"):
        EXPECT["scope-" + _stem + _o] = dict(state="ABSENT", control=True, completes=True,
                                             reasonHas="never established", findings=[])
EXPECT["scope-never-loop-O0"] = dict(state="PRESENT", control=True, completes=True, findings=[])

# What can still reach the end of the buffer, before and after the passes that
# delete a dead wipe. Run, each of ERASED leaves words of the secret behind at -O2
# -- in its stack frame, in a block it freed or in its caller's storage -- on a way
# out where -O0 leaves none, and none of KEPT does.
ERASED = ("session-stack", "session-heap", "session-malloc", "node-unlinked", "hand-dead",
          "assigned-dead", "assigned-free", "two-ways", "label", "early-return", "loop-ways",
          "if-filled", "checked-output", "traced-output", "used-twice", "word-twice",
          "filled-behind", "halves", "heap-global", "heap-output", "heap-kept", "by-value",
          "returned", "strcpy", "by-length-dead", "hook-control", "throw", "loop-return",
          "if-filled-twice", "duplicated", "rounds", "rounds-refused", "sunk", "failure-only",
          "nothing-called", "one-apart-dead", "assigned-block", "if-asked", "found-if-asked",
          "any-round-dead", "freed-gives-up", "cleared-gives-up", "by-value-twice",
          "block-leaked", "switched-twice", "filled-once", "flag-and-wipe")
KEPT = ("hook", "hook-twice", "unlock", "fence", "wipe-and-free", "length-first",
        "struct-argument", "hand-volatile", "hand-countdown", "hand-words", "hand-read",
        "assigned-kept", "ways-merged", "gives-up-between", "wiped-gives-up", "filled-both",
        "checked-twice", "one-of-two", "accessor", "by-length", "by-length-loop",
        "replaced-part", "replaced-strcpy", "loop-return-kept", "cleared-early", "dead-copy",
        "copy-wiped", "one-kind", "block-helper", "session-again", "hook-beside", "asks-first",
        "both-free", "asked-on-failure", "before-rounds", "any-round", "set-back", "elsewhere",
        "helper-resets", "hand-beside", "either-and-kept", "either-for-two", "fill-either",
        "quiet-between", "not-named", "if-either-filled", "output-no-round", "a-choice")
# The IR does not say. In some the wipe is there: behind a call to memset through a
# volatile pointer (unreadable), in the parts of a buffer that is gone (split), once for
# each of the two buffers it could be of (one-apart), or behind a test that was turned
# round (any-round-asked). In the others a wipe is gone, and nothing that was there at
# the first checkpoint tells whether it was needed, or whether what is left does its
# work.
UNDECIDED = ("unreadable", "unreadable-inside", "split", "wipe-copied", "one-too-many",
             "if-counted-twice", "copy-of-either", "on-request",
             "rounds-make-up", "one-apart", "helper-rounds", "failure-if-asked",
             "copy-of-closed", "either-and-one", "one-for-either",
             "both-and-again", "any-round-asked", "beside-rounds")
for _stem in ERASED + KEPT + UNDECIDED + ("replaced-whole", "replaced-and-gone",
                                          "destructor", "block-gone", "block-arrival",
                                          "zero-first", "never-runs", "overwritten"):
    EXPECT["scope-" + _stem + "-O0"] = dict(state="PRESENT", control=True, completes=True,
                                            findings=[])
    EXPECT["scope-" + _stem + "-O2"] = dict(state="PRESENT", control=True, completes=True,
                                            findings=[])
for _stem in ERASED:
    EXPECT["scope-" + _stem + "-O2"].update(state="LOST", findings=["VG-PROP-001"])
for _stem in UNDECIDED:
    EXPECT["scope-" + _stem + "-O2"].update(state="NOT_OBSERVED", completes=False,
                                            reasonHas="wipe-coverage-undecided")
# The wipe is gone and so is the secret, because something else was written over all
# of it: other bytes, or a zero that is no wipe. In one, a second wipe went with the
# object it was for.
for _stem in ("replaced-whole", "replaced-and-gone", "zero-first"):
    EXPECT["scope-" + _stem + "-O2"].update(state="NOT_OBSERVED", completes=False,
                                            reasonHas="nothing-left-to-clear")
# Nothing was ever put in, so that the memset() there is no wipe.
for _o in ("-O0", "-O2"):
    EXPECT["scope-block-arrival" + _o].update(state="ABSENT", reasonHas="never established")
# The block is gone, and what was in it.
EXPECT["scope-block-gone-O2"].update(state="NOT_APPLICABLE", completes=False,
                                     reasonHas="memory-object-gone")
# "overwritten" stays PRESENT with the secret left on one way out: what goes there is a
# copy of other bytes, and that is no wipe. A limit.
# A false alarm, kept as one that is known: the wipe can never run, and is left out.
EXPECT["scope-never-runs-O2"].update(state="LOST", findings=["VG-PROP-001"])
# The states do not show what was counted. `s.open = 0` is no wipe, and neither is a
# second memset that finds the buffer clear, whatever was called in between.
for _stem in ("session-again", "quiet-between"):
    for _o in ("-O0", "-O2"):
        EXPECT["scope-" + _stem + _o].update(effect=(2, 2))
# The wipe is in the destructor, which is another unit until it is inlined.
EXPECT["scope-destructor-O0"].update(state="ABSENT", reasonHas="never established")

# What is reached by way of something else (scope/reached.c, reached.cpp). Run as above;
# for "asm" and "atomics" the object was read, because what they put in is no secret.
REACHED_ERASED = ("block-in-a-global-dead", "block-from-a-call-dead", "field-from-a-call-dead",
                  "grown-dead", "by-an-accessor-dead", "accessor-beside",
                  "buffer-by-helpers-dead", "cleaned-up-dead", "cleaned-beside",
                  "freed-by-a-helper-dead", "named-helper-dead", "tried-again-dead",
                  "tries-left-dead", "callback-beside", "fortified-beside",
                  "loop-beside", "kept-pointer", "pointer-kept-before", "device", "asm",
                  "atomics", "through-a-result", "auto-init-dead", "vector-dead", "unique-dead",
                  "owned-dead", "owned-beside", "one-part-dead", "wiped-and-set-dead",
                  "freed-or-cleared")
REACHED_KEPT = ("block-in-a-field", "block-in-a-global-kept", "block-from-a-call-kept",
                "field-from-a-call-kept", "grown-kept", "by-an-accessor-kept",
                "buffer-by-helpers-kept", "cleaned-up-kept", "freed-by-a-helper-kept",
                "named-helper-kept", "one-way-kept", "local-of-a-helper-kept",
                "helpers-down", "callback", "cleared-inline", "tried-again-kept", "tries-left-kept",
                "one-becomes-two",
                "stops-or-wipes", "auto-init-kept", "vector-kept", "pushed-back",
                "unique-kept", "owned-kept", "parts", "one-part-kept", "unknown-parts-kept",
                "one-way-gap", "freed-one-way-kept", "cleared-at-start", "wiped-and-set-kept",
                "block-if-needed", "shown-beside", "picked")
# The secret is left behind in these too. The wipe that goes is in a helper, and the
# first checkpoint does not say on which way through it, or of which object of its own;
# or it clears nobody knows which part of what another left; or a loop that was unrolled
# makes up the number.
REACHED_UNDECIDED = ("one-way-dead", "freed-one-way-dead", "local-of-a-helper-dead",
                     "unknown-parts-dead", "last-round", "last-round-more", "last-round-asked")
for _stem in REACHED_ERASED + REACHED_KEPT + REACHED_UNDECIDED:
    for _o in ("-O0", "-O2"):
        EXPECT["scope-" + _stem + _o] = dict(state="PRESENT", control=True, completes=True,
                                             findings=[])
for _stem in REACHED_ERASED:
    EXPECT["scope-" + _stem + "-O2"].update(state="LOST", findings=["VG-PROP-001"])
for _stem in REACHED_UNDECIDED:
    EXPECT["scope-" + _stem + "-O2"].update(state="NOT_OBSERVED", completes=False,
                                            reasonHas="wipe-coverage-undecided")
for _stem in ("tried-again-dead", "tried-again-kept", "tries-left-dead", "tries-left-kept"):
    EXPECT["scope-" + _stem + "-O1"] = EXPECT["scope-" + _stem + "-O0"]
    EXPECT["scope-" + _stem + "-Os"] = EXPECT["scope-" + _stem + "-O2"]
# The same with a wipe that is read (-DREAD_BACK).
for _stem in ("accessor-beside", "cleaned-beside", "loop-beside", "owned-beside",
              "tried-again-kept", "tries-left-kept", "block-in-a-field", "block-in-a-global-kept",
              "block-from-a-call-kept", "field-from-a-call-kept", "grown-kept",
              "by-an-accessor-kept", "buffer-by-helpers-kept", "cleaned-up-kept",
              "freed-by-a-helper-kept", "one-way-kept", "local-of-a-helper-kept",
              "helpers-down", "one-becomes-two", "stops-or-wipes", "vector-kept",
              "unique-kept", "owned-kept", "one-part-kept", "unknown-parts-kept",
              "freed-one-way-kept", "wiped-and-set-kept"):
    for _o in ("-O0", "-O1", "-O2", "-Os"):
        if "scope-" + _stem + _o in EXPECT:
            EXPECT["scope-" + _stem + "-read" + _o] = EXPECT["scope-" + _stem + _o]
for _o in ("-O0", "-O2"):
    EXPECT["scope-auto-init-never" + _o] = EXPECT["scope-never" + _o]
    EXPECT["scope-weak-helper" + _o] = EXPECT["scope-never" + _o]
    EXPECT["scope-block-in-place" + _o] = EXPECT["scope-never" + _o]
# The copy is an object of this unit once the helper has been inlined, and has its wipe.
EXPECT["scope-copy-cleared-O0"] = EXPECT["scope-never-O0"]
EXPECT["scope-copy-cleared-O2"] = dict(state="PRESENT", control=True, completes=True,
                                       reasonHas="first appears after", findings=[])
# No compiler may leave out an explicit_bzero(), and none of these are undecided with one.
for _stem in ("one-too-many", "one-apart", "helper-rounds", "copy-of-closed",
              "both-and-again", "any-round-asked", "switched-twice"):
    EXPECT["scope-" + _stem + "-pinned-O2"] = dict(state="PRESENT", control=True,
                                                   completes=True, findings=[])
# Nothing at the first checkpoint, and a wipe that has come and gone at the last.
EXPECT["scope-std-fill-O0"] = EXPECT["scope-never-O0"]
EXPECT["scope-std-fill-O2"] = dict(state="NOT_OBSERVED", control=True, completes=False,
                                   reasonHas="inlined-wipe-gone", findings=[])
# One wipe that is two calls later, and helpers' wipes counted like any other.
for _read in ("", "-read"):
    EXPECT["scope-one-becomes-two" + _read + "-O2"].update(effect=(1, 2))
    EXPECT["scope-cleaned-beside" + _read + "-O2"].update(effect=(2, 1))
EXPECT["scope-parts-O2"].update(effect=(500, 500))

# Inlined away above -O0: the unit is static and has one caller. It had two calls
# to the wipe symbol. Two left in the module account for both; one does not, and
# which one it is cannot be read off a count, so that is an incomplete check and
# not a pass. -O1 inlines but does not run DSE, so it leaves both either way.
for _stem in ("inlined-kept", "inlined-erased"):
    EXPECT["scope-" + _stem + "-O0"] = dict(state="PRESENT", control=True, completes=True,
                                            findings=[])
for _cell in ("inlined-kept-O1", "inlined-kept-O2", "inlined-kept-O3", "inlined-erased-O1"):
    EXPECT["scope-" + _cell] = dict(state="NOT_APPLICABLE", control=True, completes=False,
                                    reasonHas="unit-absent-effect-carried", findings=[])
for _o in ("-O2", "-O3"):
    EXPECT["scope-inlined-erased" + _o] = dict(state="NOT_OBSERVED", control=True,
                                               completes=False,
                                               reasonHas="unit-absent-partially-accounted",
                                               findings=[])

# Cells whose point is that the control does not hold.
CONTROL_MAY_FAIL = {"pc2-broken-control-O2", "pc3-missing-subject-O2", "pc4-wrong-symbol-O2"}


def canonical(obj):
    """interfaces.md section 5, reimplemented here so the digest is checked by
    something other than the code that produced it."""
    if isinstance(obj, float):
        raise ValueError("a record carried a non-integer number")
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False,
                      allow_nan=False)


def recompute_digest(record):
    stripped = {k: v for k, v in record.items() if k not in ("context", "evidenceDigest")}
    return hashlib.sha256(canonical(stripped).encode("utf-8")).hexdigest()


WIPE_FIELDS = ("zeroWriteBasis", "uncountedZeroWrites", "zeroStoresOutOfScope",
               "wipeHelperCalls", "wipedObjectsLeft", "wipedObjectsUndecided")
BASES = ("every-zero-store", "wiped-objects")


def wipe_arithmetic(rec):
    """The counts of an ir.wipe-effect record, checked against each other."""
    out = []
    for role in ("subject", "control"):
        for tag in ("preOptIr", "postOptIr"):
            u = rec[role][tag]
            where = "%s.%s" % (role, tag)
            absent = [k for k in WIPE_FIELDS if k not in u]
            if absent:
                out.append("%s: no %s; the plugin that wrote this record has no wipe scope"
                           % (where, ", ".join(absent)))
                return out
            counted = (u["effectCallSites"] + u["wipeHelperCalls"] + u["zeroStores"]
                       - u["uncountedZeroWrites"])
            if u["effect"] != counted:
                out.append("%s: effect %d, but call sites %d + helper calls %d + zero stores %d "
                           "- uncounted %d = %d"
                           % (where, u["effect"], u["effectCallSites"], u["wipeHelperCalls"],
                              u["zeroStores"], u["uncountedZeroWrites"], counted))
            if u["unitPresent"] and u["zeroWriteBasis"] not in BASES:
                out.append("%s: zeroWriteBasis %r is not one of the two rules"
                           % (where, u["zeroWriteBasis"]))
        pre, post = rec[role]["preOptIr"], rec[role]["postOptIr"]
        if post["unitPresent"] and pre["zeroWriteBasis"] != post["zeroWriteBasis"]:
            out.append("%s: read by %r at the first checkpoint and by %r at the last; the two "
                       "counts are not comparable"
                       % (role, pre["zeroWriteBasis"], post["zeroWriteBasis"]))
    # What the verdict has to be when an object lost its wipe, or may have.
    post, state = rec["subject"]["postOptIr"], rec["verdict"]["state"]
    left, unclear = post["wipedObjectsLeft"], post["wipedObjectsUndecided"]
    if left and state != "LOST":
        out.append("%d object(s) lost a wipe, and the state is %s" % (left, state))
    if unclear and not left and state != "NOT_OBSERVED":
        out.append("%d object(s) could not be decided, and the state is %s" % (unclear, state))
    return out


def same_bytes(a, b):
    with open(a, "rb") as fa, open(b, "rb") as fb:
        return fa.read() == fb.read()


def walk_strings(obj, path=""):
    if isinstance(obj, dict):
        for k, v in obj.items():
            yield from walk_strings(v, path + "/" + k)
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            yield from walk_strings(v, path + "/%d" % i)
    elif isinstance(obj, str):
        yield path, obj


def walk_numbers(obj):
    if isinstance(obj, dict):
        for v in obj.values():
            yield from walk_numbers(v)
    elif isinstance(obj, list):
        for v in obj:
            yield from walk_numbers(v)
    elif isinstance(obj, bool):
        return
    elif isinstance(obj, (int, float)):
        yield obj


# VG-SMELL-003 fires here on length and branch count. The rule is about a handler
# that validates, authorizes, mutates and responds, and the authorization gap a long
# body can hide. This grades records on disk: it reads JSON, compares it with EXPECT
# and prints. There is no request, no principal and no decision about access in it.
# vibeguard:disable-next-line VG-SMELL-003
def main(argv):
    selected = list(EXPECT)
    if argv:
        if len(argv) != 2 or argv[0] != "--only":
            print("check-matrix.py: unknown arguments %r" % argv, file=sys.stderr)
            return 4
        selected = [c for c in argv[1].split(",") if c]
        unknown = [c for c in selected if c not in EXPECT]
        if unknown or not selected:
            print("check-matrix.py: --only names no known cell: %s" % (unknown or "(empty)"),
                  file=sys.stderr)
            return 4

    problems = []
    missing = []
    rows = []

    for cell in selected:
        exp = EXPECT[cell]
        path = os.path.join(RECORDS, cell + ".json")
        if not os.path.exists(path):
            missing.append(cell)
            continue
        with open(path, "r", encoding="utf-8") as fh:
            rec = json.load(fh)

        def bad(msg):
            problems.append("%s: %s" % (cell, msg))

        # --- format rules, every record -------------------------------------
        got = recompute_digest(rec)
        if got != rec.get("evidenceDigest"):
            bad("evidenceDigest %s but recomputed %s" % (rec.get("evidenceDigest"), got))
        for n in walk_numbers(rec):
            if isinstance(n, float):
                bad("non-integer number %r in the record" % n)
        for p, s in walk_strings(rec):
            if s.startswith("/") or "/mnt/" in s or "/root/" in s or ":\\" in s:
                bad("absolute path at %s: %r" % (p, s))

        if rec["extractor"] == "ir.wipe-effect":
            for msg in wipe_arithmetic(rec):
                bad(msg)

        # Non-invasiveness: the plugin must not change what the compiler emits.
        o, ref = (os.path.join(OBJECTS, cell + s) for s in (".o", ".ref.o"))
        if not (os.path.exists(o) and os.path.exists(ref)):
            missing.append("%s (object pair)" % cell)
        elif not same_bytes(o, ref):
            bad("the object compiled with the plugin differs from the one compiled without it")

        state = rec["verdict"]["state"]
        held = rec["control"]["held"]
        completes = rec["verdict"]["completesTheCheck"]
        fz = rec["firstZeroTransition"]["pass"]
        fids = [f["id"] for f in rec["findings"]]

        if cell not in CONTROL_MAY_FAIL and not held:
            bad("the control did not hold: min effect %d" % rec["control"]["minEffectObserved"])

        if "state" in exp and state != exp["state"]:
            bad("state %s, expected %s" % (state, exp["state"]))
        if "effect" in exp:
            effect = tuple(rec["subject"][k]["effect"] for k in ("preOptIr", "postOptIr"))
            if effect != exp["effect"]:
                bad("effect %d -> %d, expected %d -> %d" % (effect + exp["effect"]))
        if "control" in exp and held != exp["control"]:
            bad("control.held %s, expected %s" % (held, exp["control"]))
        if "completes" in exp and completes != exp["completes"]:
            bad("completesTheCheck %s, expected %s" % (completes, exp["completes"]))
        if "firstZeroPass" in exp and fz != exp["firstZeroPass"]:
            bad("firstZeroTransition.pass %r, expected %r" % (fz, exp["firstZeroPass"]))
        if "reasonHas" in exp and exp["reasonHas"] not in rec["verdict"]["reason"]:
            bad("reason %r does not mention %r" % (rec["verdict"]["reason"], exp["reasonHas"]))
        if "findings" in exp and sorted(fids) != sorted(exp["findings"]):
            bad("findings %s, expected %s" % (fids, exp["findings"]))

        rows.append((cell, state, held, completes, fz or "-", ",".join(fids) or "-"))

    # --- cross-cell claims that no single record can make --------------------
    def load(c):
        with open(os.path.join(RECORDS, c + ".json"), encoding="utf-8") as fh:
            return json.load(fh)

    def have(*cs):
        return all(os.path.exists(os.path.join(RECORDS, c + ".json")) for c in cs)

    if have("promotion-escape-off-O2", "promotion-escape-on-O2"):
        off, on = load("promotion-escape-off-O2"), load("promotion-escape-on-O2")
        for r, n in ((off, "escape-off"), (on, "escape-on")):
            if (r["subject"]["preOptIr"]["effect"], r["subject"]["postOptIr"]["effect"]) != (1, 0):
                problems.append("promotion %s: effect trajectory %d -> %d, expected 1 -> 0; the "
                                "two cells no longer share a trajectory, so their differing "
                                "verdicts no longer prove anything" %
                                (n, r["subject"]["preOptIr"]["effect"],
                                 r["subject"]["postOptIr"]["effect"]))
        if off["verdict"]["state"] == on["verdict"]["state"]:
            problems.append("promotion: escape-off and escape-on reached the same verdict %s; "
                            "the discriminator is not looking at the escape" %
                            off["verdict"]["state"])
        if off["subject"]["preOptIr"]["allocasEscapingToOpaqueCall"] != 0:
            problems.append("promotion escape-off: the buffer was recorded as escaping")
        if on["subject"]["preOptIr"]["allocasEscapingToOpaqueCall"] != 1:
            problems.append("promotion escape-on: the buffer was not recorded as escaping")

    if have("promotion-escape-off-O2", "pc1-no-discriminator-O2"):
        a, b = load("promotion-escape-off-O2"), load("pc1-no-discriminator-O2")
        if not (a["verdict"]["state"] == "NOT_APPLICABLE" and b["verdict"]["state"] == "LOST"):
            problems.append("pc1: turning the memory-object discriminator off did not change the "
                            "verdict (%s -> %s); the discriminator is inert" %
                            (a["verdict"]["state"], b["verdict"]["state"]))

    if have("inlined-O2"):
        r = load("inlined-O2")
        if r["subject"]["postOptIr"]["effect"] != 0:
            problems.append("inlined-O2: the subject's unit count is not zero")
        if r["naiveOracle"]["moduleWideCallSitesPostOpt"] < 1:
            problems.append("inlined-O2: the module-wide count is zero too, so this cell no longer "
                            "shows the difference between counting in a unit and counting in a "
                            "module")

    if have("residue-O2"):
        # Why the oracle resolves callees. The two oracles are read from the same
        # run, so a difference between them cannot be blamed on the run.
        r = load("residue-O2")
        od = r["oracleDivergence"]
        res = od["declaredButUncalledWhenTheCallLeftTheUnit"]
        if not any(s.startswith("llvm.memset") for s in res):
            problems.append("residue-O2: when the call left the unit, no memset declaration was "
                            "left uncalled (%s), so this cell no longer demonstrates why a name "
                            "lookup is not an oracle" % res)
        if not od["naiveSaidPresentWhenTheCallLeftTheUnit"]:
            problems.append("residue-O2: the name lookup did not say present at the moment the "
                            "call left the unit")
        if r["subject"]["postOptIr"]["effectCallSites"] != 0:
            problems.append("residue-O2: the call-site oracle did not say zero")
        cs = od["callSiteOracle"]["pass"]
        nl = od["nameLookupOracle"]["sweptByPass"]
        if nl is None:
            problems.append("residue-O2: the leftover declaration was never swept inside the "
                            "observed pipeline, so the two oracles cannot be compared here")
        elif cs == nl:
            problems.append("residue-O2: both oracles named %s, so this cell does not show them "
                            "disagreeing" % cs)
        elif od["observationsBetween"] is None or od["observationsBetween"] <= 0:
            problems.append("residue-O2: the name lookup did not lag the call-site oracle "
                            "(observationsBetween=%r)" % od["observationsBetween"])

    # A LOST in the scope cells means something only while the other zero write
    # is still in the unit. If it went too, the old rule would have read LOST as
    # well and the cell would show nothing.
    for O in ("-O2", "-O3"):
        for stem, field in (("bystander-scalar", "zeroStoresOutOfScope"),
                            ("bystander-buffer", "uncountedZeroWrites"),
                            ("status-out", "zeroStoresOutOfScope"),
                            ("initialiser", "uncountedZeroWrites"),
                            ("word-control", "uncountedZeroWrites"),
                            ("self-check", "uncountedZeroWrites"),
                            ("loop", "uncountedZeroWrites"),
                            ("helper", "uncountedZeroWrites"),
                            ("lowered-erased", "uncountedZeroWrites")):
            c = "scope-" + stem + O
            if have(c):
                u = load(c)["subject"]["postOptIr"]
                if not (u.get(field, 0) >= 1 and u["effect"] == 0):
                    problems.append("%s: %s %d, effect %d; expected at least 1 and 0 -- no other "
                                    "zero write is left to be mistaken for the wipe" %
                                    (c, field, u.get(field, 0), u["effect"]))
        for stem in ("two-secrets", "output-cleared", "two-exits", "heap", "two-ways", "label",
                     "early-return", "loop-ways", "checked-output", "traced-output",
                     "used-twice", "word-twice", "filled-behind", "heap-output", "heap-kept",
                     "by-value", "returned"):
            c = "scope-" + stem + O
            if have(c):
                r = load(c)
                u = r["subject"]["postOptIr"]
                left = u.get("wipedObjectsLeft", 0)
                if not (u["effect"] >= 1 and left == 1):
                    problems.append("%s: effect %d, wipedObjectsLeft %d; expected at least 1 and "
                                    "exactly 1 -- the other wipe is what this cell needs to "
                                    "survive" % (c, u["effect"], left))
                if [f["where"]["pass"] for f in r["findings"]] != ["DSEPass"]:
                    problems.append("%s: the finding does not name DSEPass: %s" %
                                    (c, [f["where"]["pass"] for f in r["findings"]]))

    # Nothing named the object, so the record has to say the old rule was used.
    for O in ("-O0", "-O1", "-O2", "-O3"):
        c = "scope-by-hand" + O
        if have(c):
            basis = load(c)["subject"]["preOptIr"].get("zeroWriteBasis")
            if basis != "every-zero-store":
                problems.append("%s: no effect call site at the first checkpoint, but "
                                "zeroWriteBasis is %r" % (c, basis))

    # An empty asm statement is a pin. Taken for a call that may write, it would
    # fill the buffer again after the wipe; and the initialiser is not a wipe.
    for O in ("-O0", "-O1", "-O2", "-O3"):
        c = "scope-barrier" + O
        if have(c):
            for tag in ("preOptIr", "postOptIr"):
                u = load(c)["subject"][tag]
                if u.get("zeroWriteBasis") != "wiped-objects" or u["effect"] != 1:
                    problems.append("%s: %s read by %r with effect %d; expected the pinned wipe "
                                    "alone, named by its own call" %
                                    (c, tag, u.get("zeroWriteBasis"), u["effect"]))

    # Both forms of one wipe: a call at -O0, a store above it. In the control the
    # store goes through a pointer parameter, which the first checkpoint could
    # only see as a pointer reloaded from the parameter's stack slot.
    for O in ("-O1", "-O2", "-O3"):
        for c, role, kind in (("scope-lowered-kept" + O, "subject", "alloca"),
                              ("scope-word-control" + O, "control", "argument")):
            if have(c):
                pre, post = load(c)[role]["preOptIr"], load(c)[role]["postOptIr"]
                got = [(t["kind"], t["viaCallSite"]) for t in post["effectTargets"]]
                if pre["effectCallSites"] < 1 or got != [(kind, False)]:
                    problems.append("%s: the %s's wipe is %s at the last checkpoint, expected one "
                                    "inline store into an %s" % (c, role, got, kind))

    # A plugin that rewrote the module would fail the byte comparison only if
    # the comparison can fail.
    a, b = (os.path.join(OBJECTS, "erasure-O%d.ref.o" % n) for n in (0, 2))
    if os.path.exists(a) and os.path.exists(b) and same_bytes(a, b):
        problems.append("the -O0 and -O2 objects are identical, so the byte comparison has not "
                        "been shown able to fail")

    # --- the digest check must itself be able to fail ------------------------
    if have("erasure-O2"):
        r = load("erasure-O2")
        r["subjectUnit"] = r["subjectUnit"] + "x"
        if recompute_digest(r) == r["evidenceDigest"]:
            problems.append("the digest did not change when the record was altered; the digest "
                            "check is inert")

    print("%-28s %-15s %-6s %-9s %-14s %s" %
          ("cell", "state", "ctl", "completes", "first-zero", "findings"))
    for row in rows:
        print("%-28s %-15s %-6s %-9s %-14s %s" % row)

    if missing:
        print("\nno record for: %s" % ", ".join(missing), file=sys.stderr)
    if problems:
        print("\n%d disagreement(s):" % len(problems), file=sys.stderr)
        for p in problems:
            print("  " + p, file=sys.stderr)

    if missing:
        return 3
    if problems:
        return 2
    if argv:
        print("\n%d of %d cells graded (--only); the rest were not looked at." %
              (len(rows), len(EXPECT)))
    else:
        print("\nall %d cells agree with the expectations in this file." % len(rows))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
