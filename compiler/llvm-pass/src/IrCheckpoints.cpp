// IrCheckpoints -- the pre-optimisation and post-optimisation observers.
//
// Two checkpoints, one question: was the effect a declared security property
// depends on still there at the end of the optimiser, and if it was not, which
// of the two very different reasons applies.
//
//   LOST            the effect is gone and the thing it acted on is still here.
//   NOT_APPLICABLE  the representation changed, so the question no longer has
//                   the same referent -- the buffer was promoted out of memory,
//                   or the unit was inlined away and deleted.
//
// Collapsing those two into one verdict is how this kind of checker turns into
// a false-positive generator: at -O2 a great many buffers stop being buffers,
// and reporting each of them as a removed wipe would bury the one case where a
// wipe really was deleted. So the decision below is made from a structural fact
// about the object the effect acted on, not from the effect count alone -- the
// count trajectory is identical (1 -> 0) in both fixtures that demonstrate it.
//
// Configuration is by environment variable, with the names fixed in
// compiler/schema/interfaces.md section 0:
//
//   OBS_TARGET_FN            subject IR unit (required)
//   OBS_CONTROL_FN           control IR unit, whose effect cannot be removed (required)
//   OBS_EFFECT_SYMBOLS       comma separated (required)
//   OBS_OUT                  record path (required)
//   OBS_SNAPSHOT_DIR         where to drop IR at each count change (optional)
//   OBS_REQUIRE_LIVE_BRANCH  1 to demand a live conditional branch (optional)
//
// and four names this component needed that interfaces.md does not yet list.
// They are reported rather than added there unilaterally:
//
//   OBS_EXTRACTOR            ir.wipe-effect | ir.guarded-call | ir.forbidden-callee
//                            | ir.required-callee | ir.dominating-call
//   OBS_FORBIDDEN_SYMBOLS    comma separated, for ir.forbidden-callee
//   OBS_PROPERTY_ID          id from compiler/schema/properties.json
//   OBS_FIXTURE_REL          source path relative to the fixture root
//
// and one that exists only to be a positive control -- it switches off the
// discriminator this file is about, so that a fixture which should read
// NOT_APPLICABLE can be shown to read LOST when the discriminator is removed:
//
//   OBS_DISABLE_MEMOBJ_DISCRIMINATOR
//
// and one more for the second representation §10.4 asks for -- the metadata
// channel, which reads the `annotate` declarations rather than the code:
//
//   OBS_ANNOTATION_PREFIX    annotation strings counted by the metadata
//                            channel must start with this; default
//                            "vg:property:". Setting it to a vocabulary
//                            nothing carries is the metadata channel's own
//                            wrong-symbol control.
//
// and five for ir.dominating-call, read only when that extractor is selected:
//
//   OBS_USE_SYMBOLS          comma separated: the calls that consume the
//                            validated value (required)
//   OBS_USE_ARG              which argument of the use call is the validated
//                            value; default 0
//   OBS_VALIDATOR_ARG        which argument of the validator call is the value
//                            it validates; default 0
//   OBS_NEGATIVE_CONTROL_FN  a co-resident unit whose validator is bound to the
//                            use but certainly does NOT dominate it (required).
//                            A count control shows the oracle can still see an
//                            effect; a dominance query can also fail by saying
//                            "dominates" too often, and only a unit that must
//                            read undominated can show that it does not.
//   OBS_DOMINANCE_BY_BLOCK   positive control only: decide dominance by basic
//                            block, so the negative control can be shown to
//                            catch a query that is too lenient

#include "DualChannel.h"
#include "Extractors.h"
#include "MetadataChannel.h"
#include "Record.h"

#include "llvm/Analysis/LoopInfo.h"
#include "llvm/IR/Function.h"
#include "llvm/IR/Module.h"
#include "llvm/IR/PassInstrumentation.h"
#include "llvm/IR/PassManager.h"
#include "llvm/Passes/PassBuilder.h"
#include "llvm/Passes/PassPlugin.h"
#include "llvm/Support/FileSystem.h"
#include "llvm/Support/Path.h"
#include "llvm/Support/raw_ostream.h"

#include <cstdlib>
#include <ctime>
#include <memory>
#include <string>
#include <vector>

using namespace llvm;

namespace {

using irck::Extractor;
using irck::ExtractorConfig;
using irck::Json;
using irck::UnitFacts;

// ---------------------------------------------------------------- configuration

std::string envOr(const char *Name, const char *Default) {
  const char *V = std::getenv(Name);
  return V ? std::string(V) : std::string(Default);
}

std::vector<std::string> splitCommas(const std::string &S) {
  std::vector<std::string> Out;
  std::string Cur;
  for (char C : S) {
    if (C == ',') {
      if (!Cur.empty()) Out.push_back(Cur);
      Cur.clear();
    } else {
      Cur.push_back(C);
    }
  }
  if (!Cur.empty()) Out.push_back(Cur);
  return Out;
}

struct Config {
  std::string TargetFn;
  std::string ControlFn;
  /// ir.dominating-call only; empty otherwise.
  std::string NegativeControlFn;
  std::string OutPath;
  std::string SnapshotDir;
  std::string PropertyId;
  std::string FixtureRel;
  ExtractorConfig Ext;
  irck::MetadataConfig Meta;
  Extractor Which = Extractor::WipeEffect;
  bool RequireLiveBranch = false;
  bool DisableMemObjDiscriminator = false;
  bool Valid = false;
  /// Why the configuration was rejected; empty when Valid. Carried so that the
  /// refusal can name the field, because "the plugin produced no record" and
  /// "the plugin produced no record because OBS_OUT was unset" are the same
  /// event to a build log and different events to whoever has to fix it.
  std::string Rejected;
};

Config loadConfig() {
  Config C;
  C.TargetFn = envOr("OBS_TARGET_FN", "");
  C.ControlFn = envOr("OBS_CONTROL_FN", "");
  C.Ext.EffectSymbols = splitCommas(envOr("OBS_EFFECT_SYMBOLS", ""));
  C.Ext.ForbiddenSymbols = splitCommas(envOr("OBS_FORBIDDEN_SYMBOLS", ""));
  C.OutPath = envOr("OBS_OUT", "");
  C.SnapshotDir = envOr("OBS_SNAPSHOT_DIR", "");
  C.PropertyId = envOr("OBS_PROPERTY_ID", "unnamed");
  C.FixtureRel = envOr("OBS_FIXTURE_REL", "");
  C.RequireLiveBranch = envOr("OBS_REQUIRE_LIVE_BRANCH", "0") == "1";
  C.Meta.Prefix = envOr("OBS_ANNOTATION_PREFIX", "vg:property:");
  C.DisableMemObjDiscriminator =
      envOr("OBS_DISABLE_MEMOBJ_DISCRIMINATOR", "0") == "1";

  std::string ExtName = envOr("OBS_EXTRACTOR", "ir.wipe-effect");
  if (!irck::parseExtractor(ExtName, C.Which)) {
    C.Rejected = "OBS_EXTRACTOR='" + ExtName + "' is not a known extractor";
    return C;
  }

  const bool NeedsEffect = C.Which != Extractor::ForbiddenCallee;
  const bool HaveSymbols = NeedsEffect ? !C.Ext.EffectSymbols.empty()
                                       : !C.Ext.ForbiddenSymbols.empty();
  if (C.TargetFn.empty()) C.Rejected = "OBS_TARGET_FN is not set";
  else if (C.ControlFn.empty()) C.Rejected = "OBS_CONTROL_FN is not set";
  else if (!HaveSymbols)
    C.Rejected = NeedsEffect ? "OBS_EFFECT_SYMBOLS is not set"
                             : "OBS_FORBIDDEN_SYMBOLS is not set";
  else if (C.OutPath.empty()) C.Rejected = "OBS_OUT is not set";

  C.Ext.Guard = C.Which == Extractor::GuardedCall;
  if (C.Rejected.empty() && C.Which == Extractor::DominatingCall) {
    C.Ext.Dominance = true;
    C.Ext.UseSymbols = splitCommas(envOr("OBS_USE_SYMBOLS", ""));
    C.NegativeControlFn = envOr("OBS_NEGATIVE_CONTROL_FN", "");
    C.Ext.DominanceByBlock = envOr("OBS_DOMINANCE_BY_BLOCK", "0") == "1";
    // An index that is not a plain small decimal is refused rather than read
    // as 0: argument 0 is a real answer, and defaulting to it on a typo would
    // be a configuration that measures something other than what was asked.
    auto parseIndex = [&](const char *Name, unsigned &Out) {
      const std::string S = envOr(Name, "0");
      if (S.empty() || S.size() > 2 ||
          S.find_first_not_of("0123456789") != std::string::npos) {
        C.Rejected = std::string(Name) + "='" + S + "' is not an argument index";
        return;
      }
      Out = static_cast<unsigned>(std::stoul(S));
    };
    parseIndex("OBS_USE_ARG", C.Ext.UseArg);
    if (C.Rejected.empty()) parseIndex("OBS_VALIDATOR_ARG", C.Ext.ValidatorArg);
    if (!C.Rejected.empty()) {
      // already named
    } else if (C.Ext.UseSymbols.empty()) {
      C.Rejected = "OBS_USE_SYMBOLS is not set (ir.dominating-call needs the "
                   "call whose argument is the validated value)";
    } else if (C.NegativeControlFn.empty()) {
      C.Rejected = "OBS_NEGATIVE_CONTROL_FN is not set (ir.dominating-call "
                   "needs a unit that must read undominated, or a query that "
                   "answers 'dominates' for everything would pass its control)";
    } else if (C.NegativeControlFn == C.TargetFn ||
               C.NegativeControlFn == C.ControlFn) {
      C.Rejected = "OBS_NEGATIVE_CONTROL_FN names the subject or the control";
    }
  }
  C.Valid = C.Rejected.empty();
  return C;
}

// ----------------------------------------------------------------- property state

enum class State { Present, Absent, Lost, Reintroduced, NotApplicable, NotObserved };

const char *stateName(State S) {
  switch (S) {
  case State::Present: return "PRESENT";
  case State::Absent: return "ABSENT";
  case State::Lost: return "LOST";
  case State::Reintroduced: return "REINTRODUCED";
  case State::NotApplicable: return "NOT_APPLICABLE";
  case State::NotObserved: return "NOT_OBSERVED";
  }
  return "NOT_OBSERVED";
}

struct Verdict {
  State S = State::NotObserved;
  std::string Reason;
};

/// Did the object the effect acted on survive to the second checkpoint?
///
/// Asking "is an object of this size still here" was measured to be wrong in
/// the direction that matters: put a second 16-byte object in the same function
/// as the subject's 16-byte token, let it escape so it survives, and the subject
/// can be promoted entirely to SSA while the verdict still reads "the object it
/// acted on is still in memory" -- a removed wipe reported against a program
/// with no buffer left to wipe.
///
/// Names would settle it, and they are not there: clang discards value names
/// unless it is emitting IR, so at -O2 every alloca in the module is anonymous.
/// What survives that is the *census*. If the unit held two 16-byte objects
/// before and holds one after, a 16-byte object left, whatever it was called.
///
/// Returns true when an object of this size is still accounted for -- that is,
/// when the count of that size did not fall.
bool sizeCensusHeld(int64_t Size, const std::vector<int64_t> &Pre,
                    const std::vector<int64_t> &Post) {
  int64_t Before = 0, After = 0;
  for (int64_t V : Pre) if (V == Size) Before++;
  for (int64_t V : Post) if (V == Size) After++;
  return After >= Before;
}

/// Names are absent in an ordinary compile, but present when the caller asked
/// for them. When they are, they decide, because a census can be fooled by a
/// pass that creates a same-sized object while the subject's is promoted.
bool namedObjectSurvives(const irck::EffectTarget &Wanted,
                         const std::vector<std::pair<std::string, int64_t>> &Have) {
  for (const auto &H : Have)
    if (H.first == Wanted.Name) return true;
  return false;
}

/// ir.dominating-call, with both units present.
///
/// The count compared is the number of dominated uses, and it is zero unless
/// EVERY reachable use is dominated by a validator call bound to its value.
/// Three things can then happen to a property that held at the first
/// checkpoint, and they are three different answers:
///
///   the use is gone        NOT_APPLICABLE. There is no longer a path that
///                          needs the validation, so "does it still run on the
///                          path that needs it" has no referent. Not a pass:
///                          completesTheCheck is false.
///   the validator is gone  LOST.
///   both are still there   LOST, and this is the case a count cannot see: the
///   and it no longer       validator is still called, on some other path.
///   dominates
Verdict decideDominance(const UnitFacts &Pre, const UnitFacts &Post,
                        bool SawZeroThenNonZero) {
  Verdict V;
  if (Pre.UseCallSites == 0) {
    V.S = State::NotObserved;
    V.Reason = "use-absent-at-pre-opt: the subject makes no reachable call to a "
               "use symbol at the pre-optimisation checkpoint, so there is no "
               "use whose path could be checked";
    return V;
  }

  const int64_t PreE = Pre.effect(Extractor::DominatingCall);
  const int64_t PostE = Post.effect(Extractor::DominatingCall);

  if (PreE == 0) {
    if (PostE > 0) {
      V.S = State::Present;
      V.Reason = "every use is dominated at the post-optimisation checkpoint "
                 "and was not at the pre-optimisation one";
      return V;
    }
    V.S = State::Absent;
    if (Pre.EffectCallSites == 0)
      V.Reason = "validator-not-called: the subject makes no call to the "
                 "validator at the pre-optimisation checkpoint";
    else if (Pre.UnboundUses == Pre.UseCallSites)
      V.Reason = "validator-not-bound: the validator is called, but never on "
                 "the value the use consumes";
    else
      V.Reason = "validator-not-on-path: a validator call takes the used value "
                 "but does not dominate every use at the pre-optimisation "
                 "checkpoint";
    return V;
  }

  if (PostE > 0) {
    V.S = SawZeroThenNonZero ? State::Reintroduced : State::Present;
    V.Reason = SawZeroThenNonZero
                   ? "every use was undominated at some after-pass observation "
                     "and is dominated again at the post-optimisation "
                     "checkpoint; the whole sequence is in passHistory"
                   : "every use is still dominated by a validator call bound to "
                     "its value at the post-optimisation checkpoint";
    return V;
  }

  if (Post.UseCallSites == 0) {
    V.S = State::NotApplicable;
    V.Reason = "use-removed: no reachable call to a use symbol is left in the "
               "unit, so there is no longer a path that needs the validation "
               "and the question has no referent";
    return V;
  }

  V.S = State::Lost;
  if (Post.EffectCallSites == 0)
    V.Reason = "validator-call-removed: the use is still in the unit and no "
               "validator call is left to dominate it";
  else
    V.Reason = "validator-moved-off-path: the use is still in the unit and a "
               "validator call is still in the unit, but no bound validator "
               "call dominates every use any more";
  return V;
}

/// The whole point of this file.
///
/// Reached only with the pre-optimisation and post-optimisation readings of the
/// *same* IR unit under the *same* extractor.
/// `InheritedPost` is the module's effect-call-site count at the second
/// checkpoint with the control's own contribution removed -- what the subject's
/// effect would have to be hiding in if it survived being inlined. It is only
/// consulted when the subject unit is gone; `HaveModuleCounts` says whether it
/// was measurable at all, because an unmeasured count must not read as zero.
/// `Peak` is the highest count read at any checkpoint.
Verdict decide(const UnitFacts &Pre, const UnitFacts &Post, const Config &C,
               bool SawZeroThenNonZero, int64_t Peak, int64_t InheritedPost,
               bool HaveModuleCounts) {
  Verdict V;

  if (!Pre.UnitPresent) {
    V.S = State::NotObserved;
    V.Reason = "subject unit was not present at the pre-optimisation checkpoint";
    return V;
  }

  // A unit that is gone at the second checkpoint may have had its effect carried
  // into whatever inlined it -- or may have had the effect deleted on the way.
  // Those are opposite answers, and unit presence alone cannot tell them apart.
  //
  // Deciding NOT_APPLICABLE from `!Post.UnitPresent` alone was measured to
  // report a wipe that the generated code does not perform: take the inlined
  // fixture, spell the wipe with a removable symbol, and at -O2 the callee is
  // inlined, the store is dead, and `entry` zeroes nothing -- while the verdict
  // read NOT_APPLICABLE with no findings and the same reason string as the
  // benign case. That is the failure interfaces.md section 3 names: a state
  // that means "the question changed" standing in for one that means "the
  // answer is no".
  //
  // What can be said comes from the effect sites still in the module that are
  // not the control's. If they account for what the subject contributed, the
  // effect went with the body. If there are none at all, it did not. In
  // between, this checkpoint pair does not carry enough to attribute -- and
  // saying so is the third answer, not a rounding of the other two.
  if (!Post.UnitPresent) {
    // For ir.dominating-call the module-wide count is of validator call SITES,
    // so it is compared with the subject's validator call sites -- not with its
    // dominated-use number, which is a different unit and would make the
    // comparison meaningless. A wipe unit with call sites is compared the same
    // way: its effect leaves out initialisers, and a carried initialiser would
    // otherwise pass for the wipe.
    const bool ByCallSite =
        C.Which == Extractor::DominatingCall ||
        (C.Which == Extractor::WipeEffect && Pre.EffectCallSites > 0);
    const int64_t SubjectPre =
        ByCallSite ? Pre.EffectCallSites : Pre.effect(C.Which);
    if (!HaveModuleCounts) {
      V.S = State::NotObserved;
      V.Reason = "unit-absent: the subject function is no longer a definition, and "
                 "no module-wide count was available to say whether its effect "
                 "went with it";
      return V;
    }
    if (InheritedPost >= SubjectPre) {
      V.S = State::NotApplicable;
      V.Reason = C.Which == Extractor::DominatingCall
          ? "unit-absent-effect-carried: the subject function is no longer a "
            "definition (inlined and deleted), and the module still holds at "
            "least as many validator call sites outside the controls as the "
            "subject contributed. Whether they dominate the use in the caller "
            "was NOT checked: that is a different unit, and the property has "
            "to be re-scoped to it"
          : "unit-absent-effect-carried: the subject function is no longer a "
            "definition (inlined and deleted), and the module still holds at "
            "least as many effect sites outside the control as the subject "
            "contributed";
      return V;
    }
    if (InheritedPost == 0 && SubjectPre > 0) {
      V.S = State::Lost;
      V.Reason = "unit-absent-effect-gone: the subject function was inlined away "
                 "and no effect site outside the control survives -- the effect "
                 "left the program with the body, rather than moving with it";
      return V;
    }
    V.S = State::NotObserved;
    V.Reason = "unit-absent-partially-accounted: the subject function is no longer "
               "a definition and the surviving effect sites outside the control do "
               "not account for what it contributed; this checkpoint pair cannot "
               "attribute the difference";
    return V;
  }

  if (C.Which == Extractor::DominatingCall)
    return decideDominance(Pre, Post, SawZeroThenNonZero);

  const int64_t PreE = Pre.effect(C.Which);
  const int64_t PostE = Post.effect(C.Which);

  if (PreE == 0) {
    // A wipe that the first checkpoint did not see came in with a function that was
    // inlined. If it has gone again, on all ways or on some, nothing here says
    // whether it still had something to clear.
    if (C.Which == Extractor::WipeEffect && (Peak > PostE || Post.WipedObjectsUndecided > 0)) {
      V.S = State::NotObserved;
      V.Reason = "inlined-wipe-gone: the unit had no wipe at the pre-optimisation "
                 "checkpoint, a function that was inlined brought one in, and a "
                 "later pass took it, or one of its copies, out again";
      return V;
    }
    if (PostE > 0) {
      V.S = State::Present;
      V.Reason = "effect first appears after the pre-optimisation checkpoint";
    } else {
      V.S = State::Absent;
      V.Reason = "effect was never established at the pre-optimisation checkpoint";
    }
    return V;
  }

  // Something in an object that a wipe acted on now reaches the object's end
  // uncleared, and at the first checkpoint it did not. Another zero write in the
  // unit clears something else, or another path, and says nothing about this.
  // (Zero for every extractor but ir.wipe-effect.)
  if (Post.WipedObjectsLeft > 0) {
    V.S = State::Lost;
    V.Reason = PostE == 0
        ? "effect removed while the object it acted on is still in memory "
          "at the post-optimisation checkpoint"
        : "effect removed from " + std::to_string(Post.WipedObjectsLeft) +
              " wiped object(s): what was put in now reaches the end of the "
              "object uncleared; the effect still counted acts on another "
              "object, on other bytes or on another path";
    return V;
  }

  // The same question, where the answer cannot be read off the two checkpoints.
  // Neither PRESENT nor LOST would be true to that.
  if (Post.WipedObjectsUndecided > 0) {
    V.S = State::NotObserved;
    V.Reason = "wipe-coverage-undecided: in " +
               std::to_string(Post.WipedObjectsUndecided) +
               " wiped object(s) something reaches the object's end, and whether "
               "a wipe used to stop it, or still does, cannot be told from the "
               "IR at these two checkpoints";
    return V;
  }

  if (PostE > 0) {
    V.S = SawZeroThenNonZero ? State::Reintroduced : State::Present;
    V.Reason = SawZeroThenNonZero
                   ? "effect count returned above zero after reaching zero "
                     "mid-pipeline; the whole sequence is in passHistory"
                   : "effect still counted at the post-optimisation checkpoint";
    return V;
  }

  // No wipe is counted any more, and what it cleared does not reach the end of
  // the object either: it went with the wipe or with the object, or something is
  // written over all of it. There is no wipe to call PRESENT and nothing that would
  // make this LOST.
  if (Post.WipedObjectsHeld) {
    V.S = State::NotObserved;
    V.Reason = "nothing-left-to-clear: the effect is gone, and so is what it "
               "cleared: nothing that was put into an object that is still there "
               "reaches its end";
    return V;
  }

  // PreE > 0 and PostE == 0. This is the branch that decides whether a build
  // gets a finding or a shrug, and the count alone cannot decide it.
  //
  // ir.required-callee skips the memory-object test. The property has no
  // buffer, so "the object the effect acted on was promoted" is not a reason
  // the question lost its referent -- it is what happens to an audit call's
  // stack event struct when the call itself is deleted.
  if (!C.DisableMemObjDiscriminator && C.Which != Extractor::RequiredCallee) {
    std::vector<irck::EffectTarget> AllocaTargets;
    bool AllNamed = true;
    for (const irck::EffectTarget &T : Pre.Targets) {
      if (T.Kind != irck::TargetKind::Alloca) continue;
      AllocaTargets.push_back(T);
      if (T.Name.empty()) AllNamed = false;
    }

    if (!AllocaTargets.empty()) {
      bool AnySurvives = false;
      bool Decidable = false;
      for (const irck::EffectTarget &T : AllocaTargets) {
        if (AllNamed) {
          Decidable = true;
          if (namedObjectSurvives(T, Post.AllocaObjects)) { AnySurvives = true; break; }
        } else if (T.SizeBytes >= 0) {
          Decidable = true;
          if (sizeCensusHeld(T.SizeBytes, Pre.AllocaSizes, Post.AllocaSizes)) {
            AnySurvives = true;
            break;
          }
        }
      }

      if (!Decidable) {
        // No names and no statically known size. The only thing left that
        // settles it is that nothing survives at all.
        if (Pre.AllocaCount > 0 && Post.AllocaCount == 0) {
          V.S = State::NotApplicable;
          V.Reason = "memory-object-promoted: the object could not be identified "
                     "by name or size, but no stack object survives in the unit "
                     "at all";
        } else {
          V.S = State::NotObserved;
          V.Reason = "object-identity-unavailable: the effect's target has neither "
                     "a name nor a statically known size at this checkpoint, so "
                     "whether it was promoted cannot be decided here";
        }
        return V;
      }

      if (!AnySurvives) {
        V.S = State::NotApplicable;
        V.Reason = AllNamed
            ? "memory-object-promoted: the object the effect acted on is not "
              "among the objects still allocated in the unit, so 'was the "
              "buffer cleared' no longer has the same referent"
            : "memory-object-promoted: one fewer object of the effect target's "
              "size is allocated in the unit than before, so the object it acted "
              "on left memory and 'was the buffer cleared' no longer has the "
              "same referent";
        return V;
      }
      // Something of that size is there, and the wiped object is not. If new
      // stores of zero go into other objects, those may be its parts.
      if (Post.WipedObjectsGone && Post.ZeroedElsewhere) {
        V.S = State::NotObserved;
        V.Reason = "wipe-coverage-undecided: the object the effect acted on is "
                   "gone from the unit, and zeros are stored into other objects "
                   "that may be parts of it";
        return V;
      }
    } else if (Post.WipedObjectsGone) {
      V.S = State::NotApplicable;
      V.Reason = "memory-object-gone: every object the effect acted on has been "
                 "deleted from the unit, so 'was the buffer cleared' no longer "
                 "has the same referent";
      return V;
    }
  }

  V.S = State::Lost;
  if (C.DisableMemObjDiscriminator && C.Which != Extractor::RequiredCallee) {
    V.Reason = "effect removed; the memory-object discriminator was switched "
               "off by OBS_DISABLE_MEMOBJ_DISCRIMINATOR, so this verdict is "
               "the one a checker without it would reach (positive control)";
  } else if (C.Which == Extractor::GuardedCall) {
    V.Reason = "guarded call removed and no conditional branch in the unit "
               "still tests a value: the check was decided at compile time "
               "rather than represented differently";
  } else if (C.Which == Extractor::RequiredCallee) {
    V.Reason = "required call removed while the unit is still a definition: "
               "this function no longer makes the call at the "
               "post-optimisation checkpoint";
  } else {
    V.Reason = "effect removed while the object it acted on is still in memory "
               "at the post-optimisation checkpoint";
  }
  return V;
}

// ------------------------------------------------------------------- observation

struct Transition {
  std::string Pass;
  std::string Unit;
  std::string Role;
  int64_t From = 0;
  int64_t To = 0;
};

class Session {
public:
  explicit Session(Config Cfg) : C(std::move(Cfg)) {}

  const Config &cfg() const { return C; }

  /// The third silent failure, the one neither the config check nor the control
  /// can see.
  ///
  /// `OBS_TARGET_FN` is a string, and a misspelt string is a valid
  /// configuration of a subject that does not exist. The record it produces is
  /// well formed: the control holds, the verdict is computed, rc is 0. Nothing
  /// is wrong with it except that the subject was never there, and a control
  /// that is fine cannot report that.
  ///
  /// It cannot be checked when the plugin loads -- `llvmGetPassPluginInfo`
  /// registers callbacks and there is no module yet -- so it is checked here,
  /// at the first module the pipeline hands over.
  ///
  /// KNOWN LIMIT, stated rather than left to be discovered: this says so on
  /// stderr only. The emitted record carries no field for it, because the
  /// record is validated against compiler/schema/observation.schema.json with
  /// `additionalProperties: false` and adding one is a schema change. A driver
  /// that reads only the JSON still cannot tell. The sibling plugin under
  /// compiler/pass-instrumentation/observer/ does record the fact (SUBJECTRES)
  /// and has an aggregate checker for it; this one does not yet.
  void reportResolution(const Module &M) const {
    struct RoleSpec {
      const char *Role;
      const char *EnvVar;
      const std::string *Name;
    };
    const RoleSpec Roles[3] = {
        {"subject", "OBS_TARGET_FN", &C.TargetFn},
        {"control", "OBS_CONTROL_FN", &C.ControlFn},
        {"negative control", "OBS_NEGATIVE_CONTROL_FN", &C.NegativeControlFn}};
    for (const RoleSpec &R : Roles) {
      if (R.Name->empty()) continue; // only ir.dominating-call names the third

      const Function *F = M.getFunction(*R.Name);
      if (F && !F->isDeclaration()) continue;
      errs() << "IrCheckpoints: " << R.Role << " name '" << *R.Name << "' ("
             << R.EnvVar << ") is "
             << (F ? "only a declaration in" : "not a defined function in")
             << " module " << M.getModuleIdentifier()
             << ". A record is still written and nothing in it is an "
                "observation of the "
             << R.Role << "; its verdict must not be read as a clean result.\n";
    }
  }

  /// pre-opt-ir checkpoint.
  ///
  /// `RequireSubject` exists for the ThinLTO backend, and only for it. There
  /// the linker runs one backend pipeline PER MODULE, builds a PassBuilder for
  /// each, and so runs this plugin's registration -- and creates a session --
  /// once per module, every one of them configured with the same OBS_OUT.
  /// Without a gate every module writes a record there and the last module
  /// linked is the one left behind: a well-formed record of whichever module
  /// that was. (Measured 2026-12-07 with the gate removed: with the subject
  /// linked last the surviving record was the subject's and looked right; with
  /// it linked first the surviving record was main.o's. observe-config.sh now
  /// links the subject first so that a broken gate is the visible case.) So the
  /// backend's pre-opt checkpoint selects only the module that holds the
  /// subject's OWN definition: not a declaration, and not an
  /// available_externally copy imported for inlining (isDeclarationForLinker
  /// covers both). A session whose module does not is never selected and never
  /// writes.
  ///
  /// Every caller that existed before 2026-12-07 passes false, which is the old
  /// behaviour exactly: the first module seen is selected, and a subject that
  /// is missing from it is reported on stderr by reportResolution and still
  /// recorded. In a per-module compile and in the merged full-LTO module there
  /// is only one module, so selecting "the first" and "the one" coincide.
  ///
  /// The 2026-12-11 caller, recordPreOptAtFirstPass, passes true for the same
  /// reason the ThinLTO backend's extension-point caller does: it runs once per
  /// backend module.
  void recordPreOpt(const Module &M, bool RequireSubject = false) {
    if (SawPre) return;
    if (RequireSubject) {
      const Function *F = M.getFunction(C.TargetFn);
      if (!F || F->isDeclarationForLinker()) return;
    }
    SawPre = true;
    Selected = &M;
    reportResolution(M);
    ModuleName = sys::path::filename(M.getModuleIdentifier()).str();
    if (const Function *F = M.getFunction(C.TargetFn)) {
      takeScope(*F, SubjectScope);
      Pre = read(*F, SubjectScope);
    }
    if (const Function *F = M.getFunction(C.ControlFn)) {
      takeScope(*F, ControlScope);
      PreCtl = read(*F, ControlScope);
    }
    if (hasNegative())
      if (const Function *F = M.getFunction(C.NegativeControlFn))
        PreNeg = irck::collectFacts(*F, C.Ext);
    // The metadata channel, read at the same checkpoint from the same module,
    // so the two channels cannot differ because they looked at different
    // moments. A unit that is not there leaves its UnitMetadata at the default,
    // whose UnitPresent is false -- not a zero that reads as "declared nothing".
    if (const Function *F = M.getFunction(C.TargetFn))
      PreMeta = irck::collectUnitMetadata(*F, C.Meta);
    if (const Function *F = M.getFunction(C.ControlFn))
      PreCtlMeta = irck::collectUnitMetadata(*F, C.Meta);
    PreModMeta = irck::collectModuleMetadata(M, C.Meta);
    NaivePre = irck::naiveModuleSymbolPresent(M, effectiveSymbols());
    ModuleCallsPre = irck::moduleWideCallSites(M, effectiveSymbols());
    seedHistory();
    snapshot(M, "pre-opt-ir");
  }

  /// pre-opt-ir checkpoint for a pipeline that offers no extension point to
  /// stand on (added 2026-12-11). Called from the before-pass instrumentation
  /// callback, and only in a pipeline whose construction scheduled none of this
  /// plugin's pre-opt observers -- see `PreScheduled` in the registration. It
  /// reads the module as the first pass of that pipeline receives it.
  ///
  /// Measured on LLVM 18.1.3 (clang-18, lld-18) with a lab probe plugin that
  /// printed every extension-point invocation and every before/after-pass
  /// callback: the ThinLTO backend at -O0 invokes none of the six module-level
  /// extension points, lld still runs this plugin's registration once per
  /// backend module and
  /// hands it a PassBuilder with instrumentation callbacks, and the callbacks
  /// fire for the seven module passes that backend runs (VerifierPass,
  /// WholeProgramDevirtPass, LowerTypeTestsPass twice,
  /// EliminateAvailableExternallyPass, GlobalDCEPass, VerifierPass). That
  /// backend is the only pipeline in the envelope with no extension point.
  ///
  /// One more, outside the envelope, was measured with the same build: a compile
  /// under `-Xclang -disable-llvm-passes -S -emit-llvm` builds no pipeline but
  /// runs the IR printer as a pass, so it now writes a record whose checkpoints
  /// straddle that one pass (one after-pass observation, nothing optimised);
  /// before this change it wrote none. The same compile with `-c` runs no
  /// new-pass-manager pass and still writes none.
  ///
  /// The module gate is the ThinLTO backend's own: RequireSubject, so only the
  /// module holding the subject's definition is selected, and the sessions of
  /// the other backend modules never write.
  void recordPreOptAtFirstPass(const Module &M) {
    if (SawPre) return;
    recordPreOpt(M, /*RequireSubject=*/true);
    PreAtFirstPass = SawPre;
  }

  /// Runs once per after-pass callback, before the per-unit reading, and does
  /// only what the naive oracle would do: ask the module whether the symbol is
  /// there. Recording it pass by pass is what makes the two oracles' answers
  /// comparable -- they are then two attributions from one run, rather than two
  /// runs that might have differed for some other reason.
  void noteModule(StringRef PassID, const Module &M) {
    if (!SawPre || &M != Selected) return;
    ObsSeq++;
    const bool Present = irck::naiveModuleSymbolPresent(M, effectiveSymbols());
    if (NaiveWasPresent && !Present && FamilyAbsencePass.empty()) {
      FamilyAbsencePass = PassID.str();
      FamilyAbsenceSeq = ObsSeq;
    }
    NaiveWasPresent = Present;

    // Once the call has left the unit, watch the declaration it left behind.
    // The pass that finally removes that declaration is the pass a name-based
    // oracle would name as the cause -- and it is not the pass that removed the
    // call. Both are recorded, from the same run, so the disagreement is a
    // measurement.
    if (!ResidueWatch.empty() && ResidueSweptPass.empty()) {
      bool AnyLeft = false;
      for (const std::string &S : ResidueWatch)
        if (M.getFunction(S)) { AnyLeft = true; break; }
      if (!AnyLeft) {
        ResidueSweptPass = PassID.str();
        ResidueSweptSeq = ObsSeq;
      }
    }
  }

  /// A pass changed something: `F`, or (null) anything. What the units call is read
  /// as well, so that any change may be one to the reading of either.
  void noteChange(const Function *F = nullptr) {
    TargetChanged = ControlChanged = true;
    // Only the thread that works on the selected module may look at the scopes.
    auto knows = [&](const std::unique_ptr<irck::WipeScope> &S) { return S && S->Known->has(*F); };
    if (!F || (F->getParent() == Selected && (knows(SubjectScope) || knows(ControlScope))))
      CalleesChanged = true;
  }

  /// after-pass checkpoint, for attribution only. The verdict is never taken
  /// from here: interfaces.md section 3 forbids stopping at the first
  /// PRESENT -> LOST transition, so this keeps every transition and the
  /// post-optimisation reading decides.
  void recordAfterPass(StringRef PassID, const Function &F) {
    if (!SawPre || F.getParent() != Selected) return;
    // The record is written, and the wipe scopes it was read with are gone.
    if (Emitted && !PreAtFirstPass) return;
    const bool IsTarget = F.getName() == C.TargetFn;
    const bool IsControl = F.getName() == C.ControlFn;
    const bool IsNegative = hasNegative() && F.getName() == C.NegativeControlFn;
    if (IsNegative) {
      // The negative control has to stay at zero at EVERY observation, not
      // only at the endpoints: one pass at which the query called its
      // undominated use dominated is one pass at which it was too lenient.
      UnitFacts U = irck::collectFacts(F, C.Ext);
      const int64_t N = U.effect(C.Which);
      if (N > NegMax) NegMax = N;
      if (N != LastNegative) {
        History.push_back(Transition{PassID.str(), F.getName().str(),
                                     "negative-control", LastNegative, N});
        LastNegative = N;
      }
      return;
    }
    if (!IsTarget && !IsControl) return;
    // Most passes change nothing, and reading a large function takes time.
    bool &Changed = IsTarget ? TargetChanged : ControlChanged;
    if (!Changed) return;
    Changed = false;

    UnitFacts U = read(F, IsTarget ? SubjectScope : ControlScope);
    const int64_t N = U.effect(C.Which);
    if (IsTarget) {
      // The pass that left a wiped object uncleared, for the finding: when
      // another object's wipe keeps the count above zero there is no zero
      // transition to name.
      if (U.WipedObjectsLeft == 0) ObjectLossPass.clear();
      else if (ObjectLossPass.empty()) ObjectLossPass = PassID.str();
    }
    int64_t &Last = IsTarget ? LastTarget : LastControl;
    bool &Have = IsTarget ? HaveTarget : HaveControl;

    if (IsControl) {
      if (!HaveCtlMin || N < CtlMin) { CtlMin = N; HaveCtlMin = true; }
    }
    if (IsTarget) {
      Peak = std::max(Peak, N);
      if (Have && Last > 0 && N == 0) SawZero = true;
      if (SawZero && N > 0) SawZeroThenNonZero = true;
    }

    if (!Have) { Have = true; Last = N; return; }
    if (N == Last) return;

    History.push_back(Transition{PassID.str(), F.getName().str(),
                                 IsTarget ? "subject" : "control", Last, N});
    Last = N;

    if (IsTarget && N == 0 && !HaveZeroPoint) {
      // The moment the effect left this unit: what the module looked like right
      // then is the only place the residue is visible, because a later pass
      // sweeps the declaration and takes the evidence with it.
      HaveZeroPoint = true;
      ZeroSeq = ObsSeq;
      NaiveAtZero = irck::naiveModuleSymbolPresent(*F.getParent(), effectiveSymbols());
      ModuleCallsAtZero =
          irck::moduleWideCallSites(*F.getParent(), effectiveSymbols());
      ResidueAtZero =
          irck::declaredButUncalledSymbols(*F.getParent(), effectiveSymbols());
      ResidueWatch = ResidueAtZero;
    }

    if (IsTarget) snapshotFunction(F, PassID, N);
  }

  /// post-optimisation checkpoint. Writes the record.
  void recordPostOptAndEmit(const Module &M) {
    if (!SawPre || Emitted || &M != Selected) return;
    Emitted = true;
    readPostOpt(M);
    emit();
    // Nothing reads the units again in this pipeline. Code generation runs next
    // and rewrites the values these handles follow.
    SubjectScope.reset();
    ControlScope.reset();
  }

  /// post-optimisation checkpoint for the pipeline recordPreOptAtFirstPass
  /// reads (added 2026-12-11). There is no extension point at the end of that
  /// pipeline either, and nothing tells an instrumentation callback that the
  /// pass it is watching is the last one. So the reading is taken after EVERY
  /// module pass of the selected module and the record is rewritten each time:
  /// the file left at OBS_OUT is the one written after the last pass, which is
  /// the module the backend hands to code generation. A link that dies part way
  /// leaves a record of an earlier pass. Such a link exits non-zero, and
  /// build-envelope.py does not grade a record from a cell whose toolchain
  /// exited non-zero (handshake_of); the cell reads UNSUPPORTED.
  ///
  /// Only Module-level callbacks are used. A function pass runs inside a
  /// module-level adaptor whose own after-pass callback follows it, so nothing
  /// that changes the module is missed; the LLVM 18 -O0 ThinLTO backend runs
  /// module passes only.
  void recordPostOptAtPass(const Module &M) {
    if (!PreAtFirstPass || &M != Selected) return;
    Emitted = true;
    readPostOpt(M);
    emit();
  }

private:
  /// Only ir.wipe-effect has a scope. A unit that is not a definition yet has
  /// nothing to take one from, and is read without one.
  void takeScope(const Function &F, std::unique_ptr<irck::WipeScope> &Out) {
    if (C.Which == Extractor::WipeEffect && !F.isDeclaration())
      Out = std::make_unique<irck::WipeScope>(irck::takeWipeScope(F, C.Ext));
  }
  UnitFacts read(const Function &F, const std::unique_ptr<irck::WipeScope> &Scope) {
    for (const auto *S : {&SubjectScope, &ControlScope})
      if (CalleesChanged && *S) (*S)->Known->clear();
    CalleesChanged = false;
    return irck::collectFacts(F, C.Ext, Scope.get());
  }

  void readPostOpt(const Module &M) {
    if (const Function *F = M.getFunction(C.TargetFn))
      Post = read(*F, SubjectScope);
    if (const Function *F = M.getFunction(C.ControlFn))
      PostCtl = read(*F, ControlScope);
    if (hasNegative())
      if (const Function *F = M.getFunction(C.NegativeControlFn))
        PostNeg = irck::collectFacts(*F, C.Ext);
    if (const Function *F = M.getFunction(C.TargetFn))
      PostMeta = irck::collectUnitMetadata(*F, C.Meta);
    if (const Function *F = M.getFunction(C.ControlFn))
      PostCtlMeta = irck::collectUnitMetadata(*F, C.Meta);
    PostModMeta = irck::collectModuleMetadata(M, C.Meta);
    NaivePost = irck::naiveModuleSymbolPresent(M, effectiveSymbols());
    ModuleCallsPost = irck::moduleWideCallSites(M, effectiveSymbols());
    ResiduePost = irck::declaredButUncalledSymbols(M, effectiveSymbols());
    snapshot(M, "post-opt-ir");
    snapshotModule(M, "post-opt-module");
  }

  const std::vector<std::string> &effectiveSymbols() const {
    return C.Which == Extractor::ForbiddenCallee ? C.Ext.ForbiddenSymbols
                                                 : C.Ext.EffectSymbols;
  }

  bool hasNegative() const { return !C.NegativeControlFn.empty(); }

  void seedHistory() {
    NaiveWasPresent = NaivePre;
    if (Pre.UnitPresent) { HaveTarget = true; LastTarget = Pre.effect(C.Which); }
    if (PreCtl.UnitPresent) {
      HaveControl = true;
      LastControl = PreCtl.effect(C.Which);
      CtlMin = LastControl;
      HaveCtlMin = true;
    }
    if (PreNeg.UnitPresent) {
      LastNegative = PreNeg.effect(C.Which);
      NegMax = LastNegative;
    }
  }

  void snapshot(const Module &M, StringRef Tag) {
    if (C.SnapshotDir.empty()) return;
    std::error_code EC;
    raw_fd_ostream Out(C.SnapshotDir + "/" + Tag.str() + ".ll", EC, sys::fs::OF_Text);
    if (EC) return;
    if (const Function *F = M.getFunction(C.TargetFn)) F->print(Out);
    if (const Function *F = M.getFunction(C.ControlFn)) { Out << "\n"; F->print(Out); }
    if (hasNegative())
      if (const Function *F = M.getFunction(C.NegativeControlFn)) {
        Out << "\n";
        F->print(Out);
      }
  }

  void snapshotModule(const Module &M, StringRef Tag) {
    if (C.SnapshotDir.empty()) return;
    std::error_code EC;
    raw_fd_ostream Out(C.SnapshotDir + "/" + Tag.str() + ".ll", EC, sys::fs::OF_Text);
    if (EC) return;
    M.print(Out, nullptr);
  }

  void snapshotFunction(const Function &F, StringRef PassID, int64_t N) {
    if (C.SnapshotDir.empty()) return;
    std::error_code EC;
    std::string Path = C.SnapshotDir + "/change-" + std::to_string(SnapSeq++) + "-" +
                       PassID.str() + ".ll";
    raw_fd_ostream Out(Path, EC, sys::fs::OF_Text);
    if (EC) return;
    Out << "; effect count now " << N << " after " << PassID << "\n";
    F.print(Out);
    // The control travels in the same snapshot: a subject read without its
    // control next to it is not a measurement anybody should be able to quote.
    if (const Function *Ctl = F.getParent()->getFunction(C.ControlFn)) {
      Out << "\n";
      Ctl->print(Out);
    }
  }

  Json toolchainJson() const {
    Json Pkgs = Json::array();
    Json P = Json::object();
    P.set("name", Json::str("llvm"));
    P.set("version", Json::str(LLVM_VERSION_STRING));
    Pkgs.push(std::move(P));
    Json T = Json::object();
    T.set("clang", Json::str(LLVM_VERSION_STRING));
    T.set("packages", std::move(Pkgs));
    Json ForDigest = Json::object();
    ForDigest.set("clang", Json::str(LLVM_VERSION_STRING));
    ForDigest.set("packages", Json::array().push(Json::object()
                                                     .set("name", Json::str("llvm"))
                                                     .set("version", Json::str(LLVM_VERSION_STRING))));
    T.set("digest", Json::str(irck::sha256Hex(ForDigest.serialise())));
    return T;
  }

  void emit() {
    const bool SubjectIsControlToo = C.TargetFn == C.ControlFn;
    // The control's own sites are subtracted before the subject's effect is
    // looked for elsewhere in the module: leaving them in would let a control
    // that by construction cannot be optimised away vouch for a subject that
    // was.
    //
    // For ir.dominating-call the module count is of validator call sites, so
    // what is subtracted is the controls' validator call sites -- both of
    // them, since the negative control calls the validator too. ir.wipe-effect
    // is the same: a control whose wipe has been lowered to a store has an
    // effect of 1 and no call site in the module's count to subtract.
    const bool IsDom = C.Which == Extractor::DominatingCall;
    const bool IsWipe = C.Which == Extractor::WipeEffect;
    const int64_t InheritedPost =
        ModuleCallsPost -
        (PostCtl.UnitPresent && !SubjectIsControlToo
             ? (IsDom || IsWipe ? PostCtl.EffectCallSites
                                : PostCtl.effect(C.Which))
             : 0) -
        (IsDom && PostNeg.UnitPresent ? PostNeg.EffectCallSites : 0);
    Verdict V = decide(Pre, Post, C, SawZeroThenNonZero, Peak,
                       InheritedPost < 0 ? 0 : InheritedPost, true);

    const int64_t CtlPre = PreCtl.effect(C.Which);
    const int64_t CtlPost = PostCtl.effect(C.Which);
    const int64_t CtlFloor = HaveCtlMin ? CtlMin : CtlPost;
    // interfaces.md section 4: a run in which the control's count also reached
    // zero is a broken measurement, not a finding. This is recorded as a fact
    // in the record rather than left for a reader to notice.
    const bool PositiveHeld = PreCtl.UnitPresent && PostCtl.UnitPresent &&
                              CtlPre > 0 && CtlPost > 0 && CtlFloor > 0 &&
                              !SubjectIsControlToo;
    // ir.dominating-call's second control. It holds only when, at both
    // checkpoints, the unit is there, its use is reachable, its validator is
    // called ON THE SAME VALUE (so a "not dominated" answer is about position
    // and not about binding) and the query says not dominated -- and when no
    // after-pass observation in between read its dominated-use count above 0.
    // In between, only that count is read: an observation at which the
    // validator or the binding were momentarily missing would also read 0.
    const bool NegativeHeld =
        IsDom && PreNeg.UnitPresent && PostNeg.UnitPresent &&
        PreNeg.UseCallSites > 0 && PostNeg.UseCallSites > 0 &&
        PreNeg.EffectCallSites > 0 && PostNeg.EffectCallSites > 0 &&
        PreNeg.UnboundUses == 0 && PostNeg.UnboundUses == 0 &&
        PreNeg.UndominatedUses > 0 && PostNeg.UndominatedUses > 0 &&
        PreNeg.effect(C.Which) == 0 && PostNeg.effect(C.Which) == 0 &&
        NegMax == 0;
    const bool ControlHeld = IsDom ? (PositiveHeld && NegativeHeld) : PositiveHeld;

    Json R = Json::object();
    R.set("schemaVersion", Json::str("ir-checkpoints-v0"));
    R.set("component", Json::str("IrCheckpoints"));
    R.set("propertyId", Json::str(C.PropertyId));
    R.set("extractor", Json::str(irck::extractorName(C.Which)));
    R.set("source", Json::str(C.FixtureRel));
    R.set("module", Json::str(ModuleName));
    R.set("subjectUnit", Json::str(C.TargetFn));
    R.set("controlUnit", Json::str(C.ControlFn));
    R.set("toolchain", toolchainJson());

    Json Sym = Json::array();
    for (const std::string &S : effectiveSymbols()) Sym.push(Json::str(S));

    Json Or = Json::object();
    const char *Counts =
        C.Which == Extractor::ForbiddenCallee
            ? "call sites to a forbidden callee, resolved from the call "
              "instruction"
        : C.Which == Extractor::RequiredCallee
            ? "call sites to a required symbol, resolved from the call "
              "instruction; no zero-store half and no memory-object "
              "discriminator"
        : IsDom
            ? "reachable call sites to a use symbol that a validator call "
              "dominates, the validator's argument being the same value as the "
              "use's; zero unless every reachable use is dominated"
        : IsWipe
            ? "call sites to an effect symbol, resolved from the call "
              "instruction, plus zero writes into the objects those call sites "
              "act on at the first checkpoint, or that something put in can "
              "reach; an initialiser is not counted. zeroWriteBasis says which "
              "rule the unit was read by. The count decides nothing about an "
              "object that is still there: wipedObjectsLeft and "
              "wipedObjectsUndecided do"
            : "call sites to an effect symbol, resolved from the call "
              "instruction, plus inline zero stores into a stack object or "
              "pointer parameter";
    Or.set("counts", Json::str(Counts));
    Or.set("unitOfCount", Json::str("one IR function"));
    Or.set("symbols", std::move(Sym));
    Or.set("requiresLiveBranch",
           Json::boolean(C.Which == Extractor::GuardedCall || C.RequireLiveBranch));
    Or.set("findingWhenPresent",
           Json::boolean(C.Which == Extractor::ForbiddenCallee));
    if (IsDom) {
      Json US = Json::array();
      for (const std::string &S : C.Ext.UseSymbols) US.push(Json::str(S));
      Or.set("useSymbols", std::move(US));
      Or.set("useArgument", Json::integer(C.Ext.UseArg));
      Or.set("validatorArgument", Json::integer(C.Ext.ValidatorArg));
      Or.set("dominance",
             Json::str(C.Ext.DominanceByBlock
                           ? "basic-block (positive control only: a validator "
                             "after the use in the same block reads as "
                             "dominating it)"
                           : "instruction"));
    }
    R.set("oracle", std::move(Or));

    Json CP = Json::object();
    CP.set("preOptIr", Pre.toJson(C.Which));
    CP.set("postOptIr", Post.toJson(C.Which));
    R.set("subject", std::move(CP));

    Json CC = Json::object();
    CC.set("preOptIr", PreCtl.toJson(C.Which));
    CC.set("postOptIr", PostCtl.toJson(C.Which));
    CC.set("minEffectObserved", Json::integer(CtlFloor));
    CC.set("held", Json::boolean(ControlHeld));
    if (IsDom) {
      // `held` above is the conjunction a consumer acts on; these say which
      // half of it failed.
      CC.set("positiveHeld", Json::boolean(PositiveHeld));
      CC.set("negativeHeld", Json::boolean(NegativeHeld));
    }
    R.set("control", std::move(CC));

    if (IsDom) {
      Json NC = Json::object();
      NC.set("unit", Json::str(C.NegativeControlFn));
      NC.set("preOptIr", PreNeg.toJson(C.Which));
      NC.set("postOptIr", PostNeg.toJson(C.Which));
      NC.set("maxEffectObserved", Json::integer(NegMax));
      NC.set("held", Json::boolean(NegativeHeld));
      NC.set("rule",
             Json::str("at both checkpoints the validator is called on the "
                       "used value and the query says it does not dominate "
                       "the use; at every after-pass observation in between "
                       "the unit's dominated-use count stays 0"));
      R.set("negativeControl", std::move(NC));
    }

    // The naive oracle's answer, recorded so the disagreement is a datum in the
    // record rather than a claim in a commit message.
    Json NO = Json::object();
    NO.set("method", Json::str("module symbol table lookup for the effect symbol"));
    NO.set("preOptSaysPresent", Json::boolean(NaivePre));
    NO.set("postOptSaysPresent", Json::boolean(NaivePost));
    NO.set("disagreesWithCallSiteOracle",
           Json::boolean(NaivePost && Post.effect(C.Which) == 0));
    NO.set("moduleWideCallSitesPreOpt", Json::integer(ModuleCallsPre));
    NO.set("moduleWideCallSitesPostOpt", Json::integer(ModuleCallsPost));
    NO.set("effectSitesOutsideControlPostOpt", Json::integer(InheritedPost < 0 ? 0 : InheritedPost));
    NO.set("declarationOnlyResidue",
           Json::boolean(NaivePost && ModuleCallsPost == 0));
    Json Res = Json::array();
    for (const std::string &S : ResiduePost) Res.push(Json::str(S));
    NO.set("declaredButUncalledSymbolsPostOpt", std::move(Res));
    R.set("naiveOracle", std::move(NO));

    Json H = Json::array();
    for (const Transition &T : History) {
      Json E = Json::object();
      E.set("pass", Json::str(T.Pass));
      E.set("unit", Json::str(T.Unit));
      E.set("role", Json::str(T.Role));
      E.set("from", Json::integer(T.From));
      E.set("to", Json::integer(T.To));
      H.push(std::move(E));
    }
    R.set("passHistory", std::move(H));

    Json FL = Json::object();
    bool FoundLoss = false;
    for (const Transition &T : History) {
      if (T.Role != "subject" || T.To != 0 || T.From <= 0) continue;
      FL.set("pass", Json::str(T.Pass));
      FL.set("unit", Json::str(T.Unit));
      FL.set("from", Json::integer(T.From));
      FoundLoss = true;
      break;
    }
    if (!FoundLoss) {
      FL.set("pass", Json::null());
      FL.set("unit", Json::null());
      FL.set("from", Json::null());
    }
    FL.set("note",
           Json::str(FoundLoss
                         ? "first transition of the subject's count to zero; "
                           "later transitions are in passHistory and were not "
                           "truncated"
                         : "the subject's count never reached zero at an "
                           "after-pass observation"));
    R.set("firstZeroTransition", std::move(FL));

    // Two oracles, one run, two attributions. interfaces.md section 4 says a
    // name search keeps reporting the effect as present until an unrelated pass
    // sweeps the leftover declaration, which then takes the blame; this is that
    // claim as a pair of numbers rather than as a sentence.
    Json OD = Json::object();
    Json CS = Json::object();
    CS.set("pass", FoundLoss ? Json::str(firstLossPass()) : Json::null());
    CS.set("observationIndex", HaveZeroPoint ? Json::integer(ZeroSeq) : Json::null());
    OD.set("callSiteOracle", std::move(CS));

    Json NN = Json::object();
    Json Watch = Json::array();
    for (const std::string &S : ResidueWatch) Watch.push(Json::str(S));
    NN.set("watchedSymbols", std::move(Watch));
    NN.set("sweptByPass",
           ResidueSweptPass.empty() ? Json::null() : Json::str(ResidueSweptPass));
    NN.set("observationIndex",
           ResidueSweptPass.empty() ? Json::null() : Json::integer(ResidueSweptSeq));
    NN.set("familySymbolAbsentAfterPass",
           FamilyAbsencePass.empty() ? Json::null() : Json::str(FamilyAbsencePass));
    NN.set("note", Json::str("the pass a name-based oracle would name as the "
                             "cause: the one that removed the leftover "
                             "declaration, not the one that removed the call"));
    OD.set("nameLookupOracle", std::move(NN));

    OD.set("observationsBetween",
           (HaveZeroPoint && !ResidueSweptPass.empty())
               ? Json::integer(ResidueSweptSeq - ZeroSeq)
               : Json::null());
    OD.set("naiveSaidPresentWhenTheCallLeftTheUnit",
           HaveZeroPoint ? Json::boolean(NaiveAtZero) : Json::null());
    OD.set("moduleWideCallSitesWhenTheCallLeftTheUnit",
           HaveZeroPoint ? Json::integer(ModuleCallsAtZero) : Json::null());
    Json RZ = Json::array();
    for (const std::string &S : ResidueAtZero) RZ.push(Json::str(S));
    OD.set("declaredButUncalledWhenTheCallLeftTheUnit",
           HaveZeroPoint ? std::move(RZ) : Json::null());
    OD.set("totalAfterPassObservations", Json::integer(ObsSeq));
    R.set("oracleDivergence", std::move(OD));

    Json St = Json::object();
    St.set("state", Json::str(stateName(V.S)));
    St.set("reason", Json::str(V.Reason));
    // True only where the discriminator can run. The two extractors that skip
    // it -- no buffer in the property -- say so instead of inheriting "on".
    St.set("memoryObjectDiscriminatorEnabled",
           Json::boolean(!C.DisableMemObjDiscriminator && !IsDom &&
                         C.Which != Extractor::RequiredCallee));
    // NOT_APPLICABLE is not a pass. The question stopped having a referent, so
    // nothing was verified, and a caller that treats it as clean has swapped
    // "we did not look" for "it is fine" -- the substitution exit code 3 exists
    // to prevent. The record says so here rather than leaving it to be inferred.
    St.set("completesTheCheck",
           Json::boolean(ControlHeld && V.S != State::NotApplicable &&
                         V.S != State::NotObserved));
    R.set("verdict", std::move(St));

    Json Fs = Json::array();
    if (!ControlHeld) {
      Json F = Json::object();
      F.set("id", Json::str("VG-PROP-003"));
      F.set("severity", Json::str("high"));
      F.set("title", Json::str("The measurement's control did not hold"));
      const bool OnlyNegativeFailed = IsDom && PositiveHeld && !NegativeHeld;
      F.set("detail",
            Json::str(OnlyNegativeFailed
                          ? "The negative control's use did not read as "
                            "undominated at every observation (or its "
                            "validator or use was not there to ask about), so "
                            "this run cannot distinguish a dominated use from "
                            "a dominance query that says 'dominates' too "
                            "often. Reported as an incomplete check, never as "
                            "a clean pass."
                          : "The control unit's effect count did not stay "
                            "above zero across the pipeline, so this run "
                            "cannot distinguish a removed effect from an "
                            "oracle that stopped working. Reported as an "
                            "incomplete check, never as a clean pass."));
      Json W = Json::object();
      W.set("kind", Json::str("ir"));
      W.set("path", Json::str(C.FixtureRel));
      W.set("unit", Json::str(OnlyNegativeFailed ? C.NegativeControlFn : C.ControlFn));
      W.set("pass", Json::null());
      F.set("where", std::move(W));
      Fs.push(std::move(F));
    } else if (V.S == State::Lost && C.Which != Extractor::ForbiddenCallee) {
      Json F = Json::object();
      F.set("id", Json::str("VG-PROP-001"));
      F.set("severity", Json::str("high"));
      F.set("title", Json::str("A declared security property's effect was "
                               "removed by optimisation"));
      F.set("detail", Json::str(V.Reason));
      Json W = Json::object();
      W.set("kind", Json::str("ir"));
      W.set("path", Json::str(C.FixtureRel));
      W.set("unit", Json::str(C.TargetFn));
      W.set("pass", FoundLoss ? Json::str(firstLossPass())
                    : ObjectLossPass.empty() ? Json::null()
                                             : Json::str(ObjectLossPass));
      F.set("where", std::move(W));
      Fs.push(std::move(F));
    } else if (V.S == State::Present && C.Which == Extractor::ForbiddenCallee) {
      Json F = Json::object();
      F.set("id", Json::str("VG-PROP-002"));
      F.set("severity", Json::str("high"));
      F.set("title", Json::str("A forbidden callee is still called"));
      F.set("detail", Json::str(V.Reason));
      Json W = Json::object();
      W.set("kind", Json::str("ir"));
      W.set("path", Json::str(C.FixtureRel));
      W.set("unit", Json::str(C.TargetFn));
      W.set("pass", Json::null());
      F.set("where", std::move(W));
      Fs.push(std::move(F));
    } else if (V.S == State::Absent && (C.Which == Extractor::RequiredCallee ||
                                        IsDom)) {
      // A must-survive property that was never there is not a clean build. The
      // other three extractors emit nothing here, and their records are left
      // exactly as they were; these two are new and start out saying it.
      Json F = Json::object();
      F.set("id", Json::str("VG-PROP-004"));
      F.set("severity", Json::str("high"));
      F.set("title", Json::str("A declared security property was not established "
                               "at the first IR checkpoint"));
      F.set("detail", Json::str(V.Reason));
      Json W = Json::object();
      W.set("kind", Json::str("ir"));
      W.set("path", Json::str(C.FixtureRel));
      W.set("unit", Json::str(C.TargetFn));
      W.set("pass", Json::null());
      F.set("where", std::move(W));
      Fs.push(std::move(F));
    }
    R.set("findings", std::move(Fs));

    // ------------------------------------------------------------------ §10.4
    // The two representations, side by side, and the pair named without being
    // collapsed. Nothing above this line changed: `verdict.state` is still the
    // structural channel's answer alone, and `findings` is still derived from
    // it alone. The metadata channel is a second reading, not a second vote.
    Json DC = Json::object();

    Json MD = Json::object();
    MD.set("carrier",
           Json::str("__attribute__((annotate(...))) as it reaches IR with no "
                     "Clang plugin loaded: entries in the appending global "
                     "@llvm.global.annotations for functions, and "
                     "llvm.var.annotation / llvm.ptr.annotation call sites for "
                     "locals"));
    MD.set("prefix", Json::str(C.Meta.Prefix));
    MD.set("method",
           Json::str("reads the declaration only; it never counts a call site "
                     "or a store, so it can disagree with the structural "
                     "channel and the disagreement is the measurement"));
    Json MS = Json::object();
    MS.set("preOptIr", PreMeta.toJson());
    MS.set("postOptIr", PostMeta.toJson());
    MD.set("subject", std::move(MS));
    Json MC = Json::object();
    MC.set("preOptIr", PreCtlMeta.toJson());
    MC.set("postOptIr", PostCtlMeta.toJson());
    // The control for this channel, on the same footing as control.held for the
    // structural one: if the control's declaration also went, a subject whose
    // declaration went says nothing about optimisation and everything about the
    // reader.
    MC.set("held", Json::boolean(PreCtlMeta.present() > 0 &&
                                 PostCtlMeta.present() > 0 &&
                                 !SubjectIsControlToo));
    MD.set("control", std::move(MC));
    Json MM = Json::object();
    MM.set("preOptIr", PreModMeta.toJson());
    MM.set("postOptIr", PostModMeta.toJson());
    MD.set("module", std::move(MM));
    DC.set("metadata", std::move(MD));

    const int64_t UnitEffPre = Pre.effect(C.Which);
    const int64_t UnitEffPost = Post.effect(C.Which);

    irck::DualVerdict UnitDual =
        irck::classifyDual(PreMeta.present(), PostMeta.present(), UnitEffPre,
                           UnitEffPost, Pre.UnitPresent, Post.UnitPresent,
                           /*UnitScope=*/true);
    Json US = Json::object();
    US.set("state", Json::str(irck::dualStateName(UnitDual.S)));
    US.set("reason", Json::str(UnitDual.Reason));
    US.set("metadataPreOpt", Json::integer(PreMeta.present()));
    US.set("metadataPostOpt", Json::integer(PostMeta.present()));
    US.set("structuralPreOpt", Json::integer(UnitEffPre));
    US.set("structuralPostOpt", Json::integer(UnitEffPost));
    US.set("structuralSource",
           Json::str("the same per-unit effect count verdict.state is decided "
                     "from -- not a second, differently-defined number"));
    DC.set("unitScope", std::move(US));

    irck::DualVerdict ModDual = irck::classifyDual(
        PreModMeta.present(), PostModMeta.present(), ModuleCallsPre,
        ModuleCallsPost, true, true, /*UnitScope=*/false);
    Json MoS = Json::object();
    MoS.set("state", Json::str(irck::dualStateName(ModDual.S)));
    MoS.set("reason", Json::str(ModDual.Reason));
    MoS.set("metadataPreOpt", Json::integer(PreModMeta.present()));
    MoS.set("metadataPostOpt", Json::integer(PostModMeta.present()));
    MoS.set("structuralPreOpt", Json::integer(ModuleCallsPre));
    MoS.set("structuralPostOpt", Json::integer(ModuleCallsPost));
    MoS.set("structuralSource",
            Json::str("module-wide effect call sites. This counts call sites "
                      "only: the inline zero stores the per-unit wipe extractor "
                      "also counts are not counted module-wide, so this number "
                      "is not the per-unit one summed"));
    DC.set("moduleScope", std::move(MoS));

    DC.set("note",
           Json::str("Two representations of one property, kept apart. The "
                     "structural channel re-derives the property from the code; "
                     "the metadata channel reads what the source declared. "
                     "ANNOTATION_ERASED_EFFECT_SURVIVED is deliberately not "
                     "LOST: the program still performs the effect and only the "
                     "declaration was optimised away. The vocabulary here is "
                     "disjoint from the six states of interfaces.md section 3 "
                     "and does not feed verdict.state."));
    R.set("dualChannel", std::move(DC));

    R.set("evidenceDigest", Json::str(Json::digestOf(R)));

    Json Ctx = Json::object();
    const char *SDE = std::getenv("SOURCE_DATE_EPOCH");
    Ctx.set("timeSource", Json::str(SDE ? "SOURCE_DATE_EPOCH" : "wall-clock"));
    Ctx.set("sourceDateEpoch",
            SDE ? Json::integer(static_cast<int64_t>(std::strtoll(SDE, nullptr, 10)))
                : Json::null());
    Ctx.set("generatedAt",
            Json::integer(SDE ? static_cast<int64_t>(std::strtoll(SDE, nullptr, 10))
                              : static_cast<int64_t>(std::time(nullptr))));
    Ctx.set("host", Json::str(envOr("OBS_HOST", "unrecorded")));
    R.set("context", std::move(Ctx));

    std::error_code EC;
    raw_fd_ostream Out(C.OutPath, EC, sys::fs::OF_Text);
    if (EC) {
      errs() << "IrCheckpoints: cannot write " << C.OutPath << ": "
             << EC.message() << "\n";
      return;
    }
    Out << R.serialise() << "\n";
  }

  std::string firstLossPass() const {
    for (const Transition &T : History)
      if (T.Role == "subject" && T.To == 0 && T.From > 0) return T.Pass;
    return "";
  }

  Config C;
  std::string ModuleName;
  UnitFacts Pre, Post, PreCtl, PostCtl;
  // ir.wipe-effect's, one per unit; null for every other extractor. They hold
  // value handles into Selected, which become null when it is destroyed.
  std::unique_ptr<irck::WipeScope> SubjectScope, ControlScope;
  std::string ObjectLossPass;
  // ir.dominating-call's negative control. Default (UnitPresent false) for
  // every other extractor, and never written into their records.
  UnitFacts PreNeg, PostNeg;
  int64_t LastNegative = 0, NegMax = 0;
  irck::UnitMetadata PreMeta, PostMeta, PreCtlMeta, PostCtlMeta;
  irck::ModuleMetadata PreModMeta, PostModMeta;
  std::vector<Transition> History;
  int64_t LastTarget = 0, LastControl = 0, CtlMin = 0, Peak = 0;
  bool HaveTarget = false, HaveControl = false, HaveCtlMin = false;
  bool SawPre = false, Emitted = false;
  // The pre-opt reading came from recordPreOptAtFirstPass, so the post-opt
  // reading is taken by recordPostOptAtPass and by nothing else.
  bool PreAtFirstPass = false;
  // The module the pre-opt checkpoint selected. Compared by identity, never by
  // name: a ThinLTO backend module and the bitcode it came from share a name.
  const Module *Selected = nullptr;
  bool SawZero = false, SawZeroThenNonZero = false;
  bool NaivePre = false, NaivePost = false;
  int64_t ModuleCallsPre = 0, ModuleCallsPost = 0;
  std::vector<std::string> ResiduePost;

  /// Something has changed since the last after-pass reading of that unit.
  bool TargetChanged = true, ControlChanged = true;
  /// ... in what one of the units calls.
  bool CalleesChanged = false;

  // Oracle-divergence bookkeeping.
  int64_t ObsSeq = 0, ZeroSeq = 0, FamilyAbsenceSeq = 0, ResidueSweptSeq = 0;
  int64_t ModuleCallsAtZero = 0;
  bool HaveZeroPoint = false, NaiveAtZero = false, NaiveWasPresent = false;
  std::string FamilyAbsencePass, ResidueSweptPass;
  std::vector<std::string> ResidueAtZero, ResidueWatch;

  unsigned SnapSeq = 0;
};

std::shared_ptr<Session> TheSession;

struct PreOptObserver : PassInfoMixin<PreOptObserver> {
  PreservedAnalyses run(Module &M, ModuleAnalysisManager &) {
    if (TheSession) TheSession->recordPreOpt(M);
    return PreservedAnalyses::all();
  }
  static bool isRequired() { return true; }
};

struct PostOptObserver : PassInfoMixin<PostOptObserver> {
  PreservedAnalyses run(Module &M, ModuleAnalysisManager &) {
    if (TheSession) TheSession->recordPostOptAndEmit(M);
    return PreservedAnalyses::all();
  }
  static bool isRequired() { return true; }
};

/// The ThinLTO backend's pre-opt checkpoint. Selects the module that holds the
/// subject's own definition (Session::recordPreOpt, RequireSubject) instead of
/// whichever module arrives first.
struct ThinBackendPreOptObserver : PassInfoMixin<ThinBackendPreOptObserver> {
  PreservedAnalyses run(Module &M, ModuleAnalysisManager &) {
    if (TheSession) TheSession->recordPreOpt(M, /*RequireSubject=*/true);
    return PreservedAnalyses::all();
  }
  static bool isRequired() { return true; }
};

} // namespace

extern "C" LLVM_ATTRIBUTE_WEAK ::llvm::PassPluginLibraryInfo
llvmGetPassPluginInfo() {
  return {LLVM_PLUGIN_API_VERSION, "IrCheckpoints", LLVM_VERSION_STRING,
          [](PassBuilder &PB) {
            Config Cfg = loadConfig();
            if (!Cfg.Valid) {
              // Was a bare `return`. A plugin that declines to install without
              // saying so leaves a build that succeeded, produced no record,
              // and looks in every other respect like one that ran -- the exact
              // reading ("no record, so nothing was wrong") this component
              // exists to make impossible. Loud, and still not an error: the
              // compilation itself is fine and failing it would only mean the
              // plugin gets removed from the build.
              errs() << "IrCheckpoints: refusing to install: " << Cfg.Rejected
                     << "\n";
              return;
            }
            TheSession = std::make_shared<Session>(std::move(Cfg));

            // Whether THIS PassBuilder's pipeline invoked PipelineStart. The
            // registration callback runs once per PassBuilder, and the linker
            // builds one per LTO backend task, so the flag is per pipeline.
            auto StartSeen = std::make_shared<bool>(false);
            // Whether THIS PassBuilder's pipeline scheduled a pre-opt observer
            // at any extension point (added 2026-12-11). Set while the pipeline
            // is being built, which in clang and in lld's LTO backend is
            // finished before its first pass runs, so the before-pass callback
            // below reads a settled value. False only for a pipeline with no
            // extension point this plugin stands on.
            auto PreScheduled = std::make_shared<bool>(false);

            PB.registerPipelineStartEPCallback(
                [StartSeen, PreScheduled](ModulePassManager &MPM,
                                          OptimizationLevel) {
                  *StartSeen = true;
                  *PreScheduled = true;
                  MPM.addPass(PreOptObserver());
                });
            PB.registerOptimizerLastEPCallback(
                [](ModulePassManager &MPM, OptimizationLevel) {
                  MPM.addPass(PostOptObserver());
                });

            // ── The LTO backend (added 2026-12-07) ─────────────────────────
            // The two registrations above are extension points the backend
            // pipelines do not invoke: buildLTODefaultPipeline calls neither,
            // and buildThinLTODefaultPipeline calls OptimizerLast but not
            // PipelineStart. Until this date every LTO-backend cell of the
            // configuration envelope was therefore a declared
            // BROKEN_MEASUREMENT ("observer-not-reached-in-lto-backend").
            //
            // Full LTO: one merged module (ld-temp.o) and two extension
            // points made for exactly this, invoked at -O0 as well as above it.
            PB.registerFullLinkTimeOptimizationEarlyEPCallback(
                [PreScheduled](ModulePassManager &MPM, OptimizationLevel) {
                  *PreScheduled = true;
                  MPM.addPass(PreOptObserver());
                });
            PB.registerFullLinkTimeOptimizationLastEPCallback(
                [](ModulePassManager &MPM, OptimizationLevel) {
                  MPM.addPass(PostOptObserver());
                });
            // ThinLTO backend: PipelineEarlySimplification is invoked by the
            // module simplification pipeline the backend runs at -O1 and
            // above. It is ALSO invoked by every per-module pipeline, after
            // PipelineStart -- and adding a pass there would add an after-pass
            // observation to every record this plugin has ever written. So it
            // is added only to a pipeline whose PipelineStart never ran, which
            // is the backend's. A per-module compile's pass list is unchanged.
            //
            // Until 2026-12-11 the ThinLTO backend at -O0 was NOT REACHED here:
            // buildThinLTODefaultPipeline returns at -O0 before any extension
            // point is invoked, so a thin-backend -O0 cell wrote no record and
            // was declared BROKEN_MEASUREMENT for that reason. It is reached
            // now through the pass-instrumentation callbacks below.
            PB.registerPipelineEarlySimplificationEPCallback(
                [StartSeen, PreScheduled](ModulePassManager &MPM,
                                          OptimizationLevel) {
                  if (!*StartSeen) {
                    *PreScheduled = true;
                    MPM.addPass(ThinBackendPreOptObserver());
                  }
                });

            if (PassInstrumentationCallbacks *PIC =
                    PB.getPassInstrumentationCallbacks()) {
              auto S = TheSession;
              // ── A pipeline with no extension point (added 2026-12-11) ────
              // The ThinLTO backend at -O0. No pass can be added to it, so the
              // two checkpoints are taken from the instrumentation callbacks
              // instead: pre-opt before the first module pass runs, post-opt
              // after every module pass (Session::recordPreOptAtFirstPass,
              // Session::recordPostOptAtPass). Gated on PreScheduled, so a
              // pipeline that has a pre-opt observer -- every compile, every
              // full-LTO backend, the ThinLTO backend at -O1 and up -- is read
              // exactly as before, and the callback returns at its first line.
              // Callbacks read the IR and change nothing, as the observer
              // passes do.
              PIC->registerBeforeNonSkippedPassCallback(
                  [S, PreScheduled](StringRef, Any IR) {
                    if (*PreScheduled) return;
                    if (const auto **MPtr = any_cast<const Module *>(&IR))
                      S->recordPreOptAtFirstPass(**MPtr);
                  });
              PIC->registerAfterPassCallback(
                  [S](StringRef PassID, Any IR, const PreservedAnalyses &PA) {
                    const auto **LPtr = any_cast<const Loop *>(&IR);
                    const auto **FPtr = any_cast<const Function *>(&IR);
                    if (!PA.areAllPreserved())
                      S->noteChange(FPtr   ? *FPtr
                                    : LPtr ? (*LPtr)->getHeader()->getParent()
                                           : nullptr);
                    if (FPtr) {
                      S->noteModule(PassID, *(*FPtr)->getParent());
                      S->recordAfterPass(PassID, **FPtr);
                      return;
                    }
                    if (const auto **MPtr = any_cast<const Module *>(&IR)) {
                      S->noteModule(PassID, **MPtr);
                      for (const Function &F : **MPtr)
                        if (!F.isDeclaration()) S->recordAfterPass(PassID, F);
                      // A no-op unless this session's pre-opt reading came
                      // from recordPreOptAtFirstPass.
                      S->recordPostOptAtPass(**MPtr);
                    }
                  });
              // What the pass worked on is gone, and nobody says what else.
              PIC->registerAfterPassInvalidatedCallback(
                  [S](StringRef, const PreservedAnalyses &) { S->noteChange(); });
            }
          }};
}
